import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { withBench } from '../src/bench/build.js';
import { checkInventory } from '../src/bench/reference.js';
import { functionAt, parseElf, symbolByName } from '../src/binary/elf.js';
import { codeAt, inspectInventory, parseInventory } from '../src/binary/inventory.js';

let bench;
let close;
let lifetime;

before(async () => {
  const available = Promise.withResolvers();
  const stopped = Promise.withResolvers();
  close = stopped.resolve;
  lifetime = withBench(async (workspace) => {
    available.resolve(workspace);
    await stopped.promise;
  });
  lifetime.catch(available.reject);
  bench = await available.promise;
});

after(async () => {
  close();
  await lifetime;
});

test('native builds expose three distinct roles, build IDs and expected symbol types', () => {
  const report = inspectInventory(bench);
  assert.equal(report.architecture, 'x86-64');
  assert.deepEqual(report.images.map(({ role }) => role).sort(), ['controller', 'fresh', 'quiet']);
  assert.equal(new Set(report.images.map(({ buildId }) => buildId)).size, 3);
  assert.equal(new Set(report.images.map(({ sha256 }) => sha256)).size, 3);
  const controller = report.images.find(({ role }) => role === 'controller');
  assert.equal(controller.kind, 'dynamic');
  assert.equal(controller.symbols.find(({ name }) => name === 'live_state').size, '0x28');
  assert.equal(controller.symbols.find(({ name }) => name === 'local_reserve').type, 'function');
  assert.ok(controller.segments.some(({ permissions }) => permissions === 'r-x'));
  assert.ok(controller.segments.some(({ permissions }) => permissions === 'rw-'));
});

test('ELF observations agree with independent binutils reference', async () => {
  const report = await checkInventory(bench);
  assert.equal(report.reference, 'binutils readelf');
  assert.equal(report.images.length, 3);
  const controller = report.images.find(({ role }) => role === 'controller');
  assert.deepEqual(controller.symbolsChecked.map(({ name }) => name), ['live_state', 'local_reserve']);
  const quiet = report.images.find(({ role }) => role === 'quiet');
  assert.equal(quiet.symbolsChecked[0].name, 'quiet_profile');
  assert.match(quiet.symbolsChecked[0].relative, /^0x[1-9a-f]/);
});

test('relocatable symbol inventory and code bytes are anchored to file extents', () => {
  const loaded = parseInventory(bench);
  for (const [role, label] of [['quiet', 'quiet_profile'], ['fresh', 'fresh_profile'], ['controller', 'local_reserve']]) {
    const artifact = loaded.find((item) => item.role === role);
    const symbol = symbolByName(artifact.elf, label, 'function');
    const signature = codeAt(artifact, symbol.address);
    assert.equal(functionAt(artifact.elf, symbol.address).name, label);
    assert.ok(signature.width > 0n && signature.width <= 16n);
    assert.equal(signature.bytes.length, Number(signature.width));
    assert.deepEqual(artifact.bytes.subarray(Number(signature.offset), Number(signature.offset + signature.width)),
      signature.bytes);
    assert.throws(() => functionAt(artifact.elf, symbol.address + 1n), { code: 'SYMBOL' });
  }
});

test('rejects short, unknown architecture and inconsistent program headers', () => {
  const pristine = bench.controller.bytes;
  const badMachine = Buffer.from(pristine);
  badMachine.writeUInt16LE(183, 18);
  const badTable = Buffer.from(pristine);
  badTable.writeBigUInt64LE(0xffffffffffffffffn, 32);
  const badSection = Buffer.from(pristine);
  badSection.writeUInt16LE(0, 60);
  const load = Buffer.from(pristine);
  const start = Number(load.readBigUInt64LE(32));
  const headers = load.readUInt16LE(56);
  const entry = Array.from({ length: headers }, (_, idx) => start + idx * 56)
    .find((position) => load.readUInt32LE(position) === 1);
  load.writeBigUInt64LE(0n, entry + 40);
  for (const bad of [pristine.subarray(0, 32), badMachine, badTable, badSection, load]) {
    assert.throws(() => parseElf(bad), { code: 'ELF' });
  }
  assert.equal(parseElf(pristine).kind, 'dynamic');
});

test('inventory rejects unknown roles, duplicates and two identical ELF builds', () => {
  const [quiet, fresh, controller] = bench.images;
  assert.throws(() => parseInventory({ images: [quiet] }), { code: 'ELF' });
  assert.throws(() => parseInventory({ images: [quiet, quiet, controller] }), { code: 'ELF' });
  assert.throws(() => parseInventory({ images: [quiet, { ...fresh, role: 'stranger' }, controller] }), { code: 'ELF' });
  assert.throws(() => parseInventory({ images: [quiet, { ...fresh, bytes: quiet.bytes }, controller] }), { code: 'ELF' });
});

test('rebuilding in a different private working directory reproduces artifact identity', async () => {
  await withBench(async (other) => {
    assert.notEqual(bench.directory, other.directory);
    for (const artifact of bench.images) {
      const sibling = other.images.find(({ role }) => role === artifact.role);
      assert.notEqual(artifact.stat.ino, sibling.stat.ino);
      assert.equal(artifact.sha256, sibling.sha256);
      assert.equal(parseElf(artifact.bytes).buildId, parseElf(sibling.bytes).buildId);
    }
  });
});
