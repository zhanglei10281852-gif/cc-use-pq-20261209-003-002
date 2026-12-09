import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';

const cli = promisify(execFile);

function command(...args) {
  return cli(process.execPath, ['src/cli.js', ...args], { encoding: 'utf8', timeout: 10_000 });
}

test('cross-entry commissioning workflow retains runtime attribution and guards duplicated identifiers', async () => {
  const archive = await mkdtemp(join(tmpdir(), 'vent-cli-'));
  try {
    const run = async (id, condition) => {
      const result = await command('run', '--store', archive, '--id', id,
        '--site', 'nursery', '--condition', condition);
      assert.equal(result.stderr, '');
      return JSON.parse(result.stdout);
    };
    const normal = await run('first', 'normal');
    const draft = await run('second', 'draft');
    assert.equal(normal.capture.samples[1].provider.role, 'quiet');
    assert.equal(draft.capture.samples[1].provider.role, 'fresh');
    assert.equal(normal.capture.samples[1].provider.entry, draft.capture.samples[1].provider.entry);
    assert.notEqual(normal.capture.samples[1].provider.buildId, draft.capture.samples[1].provider.buildId);
    const show = JSON.parse((await command('show', '--store', archive, '--id', 'second')).stdout);
    assert.deepEqual(show, draft);
    assert.equal(JSON.parse((await command('attest', '--store', archive, '--id', 'second')).stdout).result, 'confirmed');
    const comparison = JSON.parse((await command('compare', '--store', archive, '--baseline', 'first',
      '--candidate', 'second')).stdout);
    assert.equal(comparison.result, 'incomparable');
    assert.deepEqual(comparison.incompatible, ['condition']);
    await assert.rejects(run('first', 'blocked'), (error) => {
      assert.equal(error.code, 73);
      assert.equal(JSON.parse(error.stderr).error, 'CONFLICT');
      return true;
    });
    assert.deepEqual((await readdir(archive)).sort(), ['first.json', 'second.json']);
  } finally {
    await rm(archive, { recursive: true, force: true });
  }
});

test('invalid CLI requests preserve distinct published outcomes and machine-readable errors', async () => {
  const examples = [
    { options: ['run', '--store', '/tmp', '--id', 'one'], status: 64, type: 'INPUT' },
    { options: ['inventory', '--id', 'one'], status: 64, type: 'ERR_PARSE_ARGS_UNKNOWN_OPTION' },
    { options: ['show', '--store', '/tmp', '--id', 'one', '--id', 'two'], status: 64, type: 'INPUT' },
    { options: ['show', '--store', '/tmp/vent-missing-evidence', '--id', 'trial'], status: 66, type: 'NOT_FOUND' },
  ];
  for (const { options, status, type } of examples) {
    await assert.rejects(command(...options), (error) => {
      assert.equal(error.code, status);
      assert.equal(error.stdout, '');
      assert.equal(JSON.parse(error.stderr).error, type);
      return true;
    });
  }
  const result = await command('--help');
  assert.match(result.stdout, /attest/);
  assert.equal(result.stderr, '');
});
