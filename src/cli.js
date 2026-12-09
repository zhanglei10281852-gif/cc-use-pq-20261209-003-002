import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { withBench } from './bench/build.js';
import { inspectInventory } from './binary/inventory.js';
import { compareCases } from './cases/compare.js';
import { coverage } from './cases/coverage.js';
import { makeCase, Vault } from './cases/vault.js';
import { HandoverVault, makeHandoverCase } from './cases/handoverVault.js';
import { captureRun, checkCondition } from './capture/session.js';
import { checkScenario, handoverRun } from './capture/handover.js';
import { attestCase } from './evidence/attest.js';
import { attestHandover } from './evidence/handoverAttest.js';
import { checkSite } from './evidence/verdict.js';
import { identifier, need } from './error.js';

const optionsByCommand = {
  run: ['store', 'id', 'site', 'condition'],
  show: ['store', 'id'],
  compare: ['store', 'baseline', 'candidate'],
  list: ['store', 'after', 'limit'],
  coverage: ['store', 'anchor', 'cap'],
  inventory: [],
  attest: ['store', 'id'],
  'handover-run': ['store', 'id', 'site', 'scenario'],
  'handover-show': ['store', 'id'],
  'handover-list': ['store', 'after', 'limit'],
  'handover-attest': ['store', 'id'],
};

const help = [
  'Usage: node src/cli.js <command> [options]',
  '  run     --store DIR --id ID --site nursery|residence --condition normal|draft|blocked',
  '  show    --store DIR --id ID',
  '  compare --store DIR --baseline ID --candidate ID',
  '  list    --store DIR [--after ID] [--limit N]',
  '  coverage --store DIR --anchor ID [--cap N]',
  '  inventory',
  '  attest  --store DIR --id ID',
  '  handover-run    --store DIR --id ID --site LABEL --scenario orderly|preempt|early',
  '  handover-show   --store DIR --id ID',
  '  handover-list   --store DIR [--after ID] [--limit N]',
  '  handover-attest --store DIR --id ID',
].join('\n');

export function parseCommand(args) {
  const [name, ...argv] = args;
  need(Object.hasOwn(optionsByCommand, name), 'INPUT', 'Unknown or missing command');
  const definitions = Object.fromEntries(optionsByCommand[name].map((option) => [option, { type: 'string' }]));
  const { values, tokens } = parseArgs({ args: argv, strict: true, options: definitions, tokens: true });
  need(new Set(tokens.map(({ name }) => name)).size === tokens.length,
    'INPUT', 'Options must appear once at most');
  const optional = new Set(['after', 'limit', 'cap']);
  const always = optionsByCommand[name].filter((option) => !optional.has(option));
  for (const option of always) {
    need(typeof values[option] === 'string' && values[option].trim(), 'INPUT', 'Missing --' + option);
  }
  return { name, values };
}

export async function execute(args) {
  const { name, values } = parseCommand(args);
  if (name === 'inventory') return withBench(inspectInventory);
  if (name.startsWith('handover-')) {
    const vault = new HandoverVault(values.store);
    if (name === 'handover-show') return vault.get(values.id);
    if (name === 'handover-list') {
      need(values.limit === undefined || /^\d{1,3}$/.test(values.limit), 'INPUT', 'Invalid list limit');
      const limit = values.limit === undefined ? undefined : Number(values.limit);
      need(limit === undefined || limit <= 100, 'INPUT', 'List limit must not exceed 100');
      return vault.list({ after: values.after, limit });
    }
    if (name === 'handover-attest') {
      const body = await vault.get(values.id);
      return withBench((bench) => attestHandover(body, bench));
    }
    const id = identifier(values.id, 'handover identifier');
    const scenario = checkScenario(values.scenario);
    need(typeof values.site === 'string' && values.site.trim().length > 0 && values.site.length <= 32,
      'INPUT', 'Missing or invalid --site');
    try {
      await vault.get(id);
      need(false, 'CONFLICT', 'Handover case already archived: ' + id);
    } catch (error) {
      if (error.code !== 'NOT_FOUND') throw error;
    }
    const capture = await withBench((bench) => handoverRun(bench, scenario));
    return vault.insert(makeHandoverCase({ id, site: values.site.trim(), scenario, capture }));
  }
  const vault = new Vault(values.store);
  if (name === 'attest') {
    const body = await vault.get(values.id);
    return withBench((bench) => attestCase(body, bench));
  }
  if (name === 'coverage') {
    need(values.cap === undefined || /^\d{1,3}$/.test(values.cap), 'INPUT', 'Invalid coverage scan limit');
    return coverage(vault, { anchor: values.anchor, maxTrials: values.cap === undefined ? undefined : Number(values.cap) });
  }
  if (name === 'show') return vault.get(values.id);
  if (name === 'compare') {
    const [baseline, candidate] = await Promise.all([vault.get(values.baseline), vault.get(values.candidate)]);
    return compareCases(baseline, candidate);
  }
  if (name === 'list') {
    need(values.limit === undefined || /^\d{1,3}$/.test(values.limit), 'INPUT', 'Invalid list limit');
    return vault.list({ after: values.after, limit: values.limit === undefined ? undefined : Number(values.limit) });
  }
  const id = identifier(values.id, 'trial identifier');
  const site = checkSite(values.site);
  const condition = checkCondition(values.condition);
  try {
    await vault.get(id);
    need(false, 'CONFLICT', 'Trial already archived: ' + id);
  } catch (error) {
    if (error.code !== 'NOT_FOUND') throw error;
  }
  const capture = await withBench((bench) => captureRun(bench, condition));
  return vault.insert(makeCase({ id, site, condition, capture }));
}

function status(code) {
  if (code === 'INPUT' || code?.startsWith('ERR_PARSE_ARGS')) return 64;
  if (code === 'NOT_FOUND') return 66;
  if (code === 'CONFLICT') return 73;
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
    process.stdout.write(help + '\n');
  } else {
    try {
      process.stdout.write(JSON.stringify(await execute(args)) + '\n');
    } catch (error) {
      process.stderr.write(JSON.stringify({ error: error.code ?? 'ERROR', message: error.message }) + '\n');
      process.exitCode = status(error.code);
    }
  }
}
