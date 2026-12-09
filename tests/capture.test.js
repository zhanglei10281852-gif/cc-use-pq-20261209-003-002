import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { withBench } from '../src/bench/build.js';
import { captureRun } from '../src/capture/session.js';
import { validateSample } from '../src/evidence/frame.js';
import { assess, validateCapture } from '../src/evidence/verdict.js';

function stateless(phase) {
  const { readings, provider } = phase;
  return { readings, provider };
}

test('same ELF and same mapped plug-ins choose different providers across synthetic conditions', async () => {
  await withBench(async (bench) => {
    const [normal, draft, obstructed] = await Promise.all(
      ['normal', 'draft', 'blocked'].map((condition) => captureRun(bench, condition)),
    );
    const expected = ['quiet', 'fresh', 'controller'];
    const trials = [normal, draft, obstructed];
    for (const [index, trial] of trials.entries()) {
      assert.deepEqual(trial.termination, { code: 0, signal: null });
      const { opening, settled } = validateCapture(trial);
      assert.equal(opening.provider.role, 'quiet');
      assert.equal(opening.readings.warmup, true);
      assert.equal(settled.provider.role, expected[index]);
      assert.equal(settled.readings.warmup, false);
      assert.equal(opening.frame.address, settled.frame.address);
      assert.equal(opening.frame.relative, settled.frame.relative);
      assert.deepEqual(opening.images.map(({ sha256 }) => sha256), settled.images.map(({ sha256 }) => sha256));
      assert.deepEqual(opening.images.map(({ sha256 }) => sha256), normal.samples[0].images.map(({ sha256 }) => sha256));
      assert.equal(trial.elapsedMs > 0 && trial.elapsedMs < 2000, true);
    }
    assert.deepEqual(stateless(normal.samples[0]), stateless(draft.samples[0]));
    assert.equal(draft.samples[1].readings.inlet, 141);
    assert.equal(draft.samples[1].readings.duty, 61);
    assert.equal(obstructed.samples[1].readings.obstructed, true);
    assert.equal(obstructed.samples[1].readings.duty, 24);
    assert.deepEqual(normal.samples[1].provider.entry, draft.samples[1].provider.entry);
    assert.notEqual(normal.samples[1].provider.buildId, draft.samples[1].provider.buildId);
  });
});

test('actual physical reading and installed site threshold affect the verdict independently', async () => {
  await withBench(async (bench) => {
    const normal = await captureRun(bench, 'normal');
    assert.equal(assess(normal, 'nursery', 'normal').outcome, 'accepted');
    const out = assess(normal, 'residence', 'normal');
    assert.equal(out.outcome, 'review');
    assert.deepEqual(out.concerns, [{
      code: 'SETTLED_DUTY', phase: 2, expected: [36, 52], observed: 35,
    }]);
    const blocked = await captureRun(bench, 'blocked');
    assert.equal(assess(blocked, 'nursery', 'blocked').outcome, 'expected-reserve');
    const unsafe = assess(blocked, 'residence', 'normal');
    assert.equal(unsafe.outcome, 'review');
    assert.deepEqual(unsafe.concerns.map(({ code }) => code),
      ['SETTLED_PROVIDER', 'SETTLED_OBSTRUCTED', 'SETTLED_DUTY']);
  });
});

test('raw byte, ownership, build and sequence inconsistencies are independent hard failures', async () => {
  await withBench(async (bench) => {
    const capture = await captureRun(bench, 'draft');
    const phase = capture.samples[1];
    assert.equal(validateSample(phase, 2), phase);
    const changes = [
      (copy) => { copy.readings.duty++; },
      (copy) => { copy.pointer = '0x1'; },
      (copy) => { copy.provider.role = 'quiet'; },
      (copy) => { copy.provider.buildId = copy.images[0].buildId; },
      (copy) => { copy.frame.address = '0x40'; },
      (copy) => { copy.images[0].role = copy.images[1].role; },
      (copy) => { copy.provider.entry = 'fail'; },
    ];
    for (const change of changes) {
      const forged = structuredClone(phase);
      change(forged);
      assert.throws(() => validateSample(forged, 2), { code: 'EVIDENCE' });
    }
    const swapped = { ...capture, samples: [...capture.samples].reverse() };
    assert.throws(() => validateCapture(swapped), { code: 'EVIDENCE' });
    const drift = structuredClone(capture);
    drift.samples[1].images[0].sha256 = 'cd'.repeat(32);
    assert.throws(() => validateCapture(drift), { code: 'EVIDENCE' });
  });
});

test('invalid requests do not change the created bench or obstruct the next capture', async () => {
  await withBench(async (bench) => {
    await assert.rejects(captureRun(bench, 'remote'), { code: 'INPUT' });
    await assert.rejects(captureRun(bench, 'normal', { timeoutMs: 0 }), { code: 'INPUT' });
    await assert.rejects(captureRun(bench, 'normal', { timeoutMs: Infinity }), { code: 'INPUT' });
    const next = await captureRun(bench, 'normal');
    assert.equal(next.samples.length, 2);
    assert.deepEqual((await readdir(bench.directory)).sort(), ['controller', 'fresh.so', 'quiet.so']);
    assert.deepEqual(await readFile(bench.controller.path), bench.controller.bytes);
  });
});
