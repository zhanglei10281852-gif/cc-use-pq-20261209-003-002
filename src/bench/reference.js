import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { inspectInventory } from '../binary/inventory.js';
import { contextualError, need, TraceError } from '../error.js';
import { withBench } from './build.js';

const REFERENCE_TOOL = '/usr/bin/readelf';
const OUTPUT_LIMIT = 262_144;

function readTool(args, path) {
  return new Promise((resolve, reject) => {
    const child = spawn(REFERENCE_TOOL, [...args, path], {
      env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let bytes = 0;
    let exceeded = false;
    let expired = false;
    const chunks = [];
    const timer = setTimeout(() => {
      expired = true;
      child.kill('SIGKILL');
    }, 3000);
    child.stdout.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes <= OUTPUT_LIMIT) chunks.push(chunk);
      else {
        exceeded = true;
        child.kill('SIGKILL');
      }
    });
    child.stderr.resume();
    child.once('error', (error) => reject(contextualError('BUILD', 'Could not start ELF reference tool', error)));
    child.once('close', (code) => {
      clearTimeout(timer);
      if (exceeded || expired || code !== 0) {
        reject(new TraceError('BUILD', 'ELF reference tool failed within the output or time budget'));
      } else {
        resolve(Buffer.concat(chunks).toString('utf8'));
      }
    });
  });
}

function referenceSymbols(output) {
  const pattern = /^\s*\d+:\s+([\da-f]+)\s+(\d+)\s+(FUNC|OBJECT)\s+\S+\s+\S+\s+(\d+)\s+(\S+)\s*$/i;
  const result = new Map();
  for (const line of output.split('\n')) {
    const match = pattern.exec(line);
    if (!match) continue;
    const [, address, size, type, , name] = match;
    const item = {
      relative: '0x' + BigInt('0x' + address).toString(16),
      size: '0x' + BigInt(size).toString(16),
      type: type === 'FUNC' ? 'function' : 'object',
    };
    const values = result.get(name) ?? [];
    if (!values.some((prior) => prior.relative === item.relative && prior.size === item.size &&
      prior.type === item.type)) values.push(item);
    result.set(name, values);
  }
  return result;
}

function referenceBuildId(notes) {
  const ids = new Set([...notes.matchAll(/Build ID:\s+([a-f0-9]+)\b/g)].map((match) => match[1]));
  need(ids.size === 1, 'BUILD', 'ELF reference tool did not identify exactly one build ID');
  return [...ids][0];
}

function verifyImage(artifact, notes, symbols) {
  const buildId = referenceBuildId(notes);
  need(buildId === artifact.buildId, 'BUILD', 'ELF build ID disagrees with independent reference for ' + artifact.role);
  const catalog = referenceSymbols(symbols);
  for (const expected of artifact.symbols) {
    const definitions = (catalog.get(expected.name) ?? []).filter(({ type }) => type === expected.type);
    need(definitions.length === 1, 'BUILD', 'ELF reference could not identify ' + expected.name);
    const [observed] = definitions;
    need(observed.relative === expected.relative && observed.size === expected.size,
      'BUILD', 'ELF symbol disagrees with independent reference for ' + expected.name);
  }
  return {
    role: artifact.role,
    sha256: artifact.sha256,
    buildId,
    symbolsChecked: artifact.symbols.map(({ name, relative }) => ({ name, relative })),
  };
}

export async function checkInventory(bench) {
  await access(REFERENCE_TOOL, constants.X_OK);
  const expected = inspectInventory(bench);
  const confirmed = [];
  for (const image of expected.images) {
    const { path } = bench.images.find(({ role }) => role === image.role);
    const notes = await readTool(['--wide', '--notes'], path);
    const symbols = await readTool(['--wide', '--syms'], path);
    confirmed.push(verifyImage(image, notes, symbols));
  }
  return { reference: 'binutils readelf', images: confirmed };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    process.stdout.write(JSON.stringify(await withBench(checkInventory)) + '\n');
  } catch (error) {
    process.stderr.write(error.message + '\n');
    process.exitCode = 1;
  }
}
