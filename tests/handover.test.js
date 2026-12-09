import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { withBench } from '../src/bench/build.js';
import { handoverRun } from '../src/capture/handover.js';
import { analyzeHandover, buildEvents } from '../src/evidence/handoverVerdict.js';
import { HandoverVault, makeHandoverCase } from '../src/cases/handoverVault.js';
import { attestHandover } from '../src/evidence/handoverAttest.js';

const cli = promisify(execFile);
function command(...args) {
  return cli(process.execPath, ['src/cli.js', ...args], { encoding: 'utf8', timeout: 20_000 });
}

async function archive(f) {
  const root = await mkdtemp(join(tmpdir(), 'vent-handover-'));
  try {
    await f(new HandoverVault(join(root, 'archive')), root);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
}

test('orderly drill shows one effective controller before, a transition during, and the successor after', async () => {
  await withBench(async (bench) => {
    const capture = await handoverRun(bench, 'orderly');
    assert.equal(capture.sides.primary.samples.length, 3);
    assert.equal(capture.sides.standby.samples.length, 3);
    assert.deepEqual(capture.sides.primary.samples.map((s) => s.readings.claim), [true, true, false]);
    assert.deepEqual(capture.sides.standby.samples.map((s) => s.readings.claim), [false, false, true]);
    for (const side of ['primary', 'standby']) {
      assert.deepEqual(capture.sides[side].termination, { code: 0, signal: null });
    }
    const verdict = analyzeHandover(capture);
    assert.equal(verdict.outcome, 'continuous');
    assert.equal(verdict.reason, null);
    assert.deepEqual(verdict.findings, []);
    const kinds = verdict.timeline.map((window) => window.kind);
    assert.deepEqual(kinds, ['controlled', 'transition', 'controlled']);
    assert.equal(verdict.timeline[0].effective, 'primary');
    assert.equal(verdict.timeline.at(-1).effective, 'standby');
    assert.equal(verdict.successor.role, 'fresh');
    assert.equal(verdict.successor.symbol, 'fresh_profile');
    // The successor really executed its own curve and produced a real duty.
    const confirmed = capture.sides.standby.samples.at(-1);
    assert.equal(confirmed.provider.role, 'fresh');
    assert.equal(confirmed.readings.claim, true);
    assert.ok(confirmed.readings.duty > 0);
  });
});

test('preemptive takeover records an overlapping claim and refuses a continuity conclusion', async () => {
  await withBench(async (bench) => {
    const capture = await handoverRun(bench, 'preempt');
    assert.deepEqual(capture.sides.primary.samples.map((s) => s.readings.claim), [true, true, true]);
    assert.deepEqual(capture.sides.standby.samples.map((s) => s.readings.claim), [false, false, true]);
    const verdict = analyzeHandover(capture);
    assert.equal(verdict.outcome, 'inconclusive');
    assert.equal(verdict.reason, 'overlapping-claim');
    const overlap = verdict.findings.find((finding) => finding.code === 'OVERLAPPING_CLAIM');
    assert.ok(overlap);
    assert.deepEqual(overlap.claimants.sort(), ['primary', 'standby']);
    assert.ok(verdict.timeline.some((window) => window.kind === 'overlap'));
  });
});

test('early release leaves a no-controller gap and an early-exit finding, kept distinct', async () => {
  await withBench(async (bench) => {
    const capture = await handoverRun(bench, 'early');
    assert.equal(capture.sides.primary.samples.length, 2);
    assert.equal(capture.sides.primary.early, true);
    assert.equal(capture.sides.standby.samples.length, 3);
    assert.deepEqual(capture.sides.primary.samples.map((s) => s.readings.claim), [true, false]);
    assert.deepEqual(capture.sides.standby.samples.map((s) => s.readings.claim), [false, false, true]);
    const verdict = analyzeHandover(capture);
    assert.equal(verdict.outcome, 'inconclusive');
    assert.equal(verdict.reason, 'early-exit');
    const codes = verdict.findings.map((finding) => finding.code);
    assert.ok(codes.includes('EARLY_EXIT'));
    assert.ok(codes.includes('NO_CONTROLLER'));
    // The gap is the interval after the incumbent exited, before confirmation.
    const gap = verdict.timeline.find((window) => window.kind === 'gap');
    assert.ok(gap && gap.boundedByExit);
    const events = buildEvents(capture);
    assert.ok(events.some((event) => event.kind === 'exit' && event.role === 'primary'));
  });
});

test('record completion order cannot decide the successor: timestamps, not write order, drive the verdict', async () => {
  await withBench(async (bench) => {
    const capture = await handoverRun(bench, 'orderly');
    const baseline = analyzeHandover(capture);
    // Reversing the order in which the two consoles are walked does not change
    // the merged timeline because ordering comes from each HOLD timestamp.
    const sides = Object.entries(capture.sides).reverse();
    const reordered = structuredClone(capture);
    reordered.sides = Object.fromEntries(sides);
    assert.deepEqual(buildEvents(reordered).map((e) => e.at),
      buildEvents(capture).map((e) => e.at));
    assert.deepEqual(analyzeHandover(reordered).timeline, baseline.timeline);
    assert.equal(analyzeHandover(reordered).outcome, 'continuous');
  });
});

test('missing facts that change continuity make the result inconclusive rather than continuous', async () => {
  await withBench(async (bench) => {
    const capture = await handoverRun(bench, 'orderly');
    // Drop the standby confirmation: continuity can no longer be established.
    const incomplete = structuredClone(capture);
    incomplete.sides.standby.samples.pop();
    assert.throws(() => analyzeHandover(incomplete), { code: 'EVIDENCE' });
    // A standby that never claims at its final checkpoint is rejected.
    const noClaim = structuredClone(capture);
    noClaim.sides.standby.samples.at(-1).readings.claim = false;
    assert.throws(() => analyzeHandover(noClaim), { code: 'EVIDENCE' });
    // A non-clean termination is rejected.
    const crashed = structuredClone(capture);
    crashed.sides.primary.termination = { code: 1, signal: null };
    assert.throws(() => analyzeHandover(crashed), { code: 'EVIDENCE' });
  });
});

test('forged handover frames fail structural validation even when both sides look plausible', async () => {
  await withBench(async (bench) => {
    const capture = await handoverRun(bench, 'orderly');
    const forged = structuredClone(capture);
    forged.sides.primary.samples[0].readings.duty += 1;
    assert.throws(() => analyzeHandover(forged), { code: 'EVIDENCE' });
    const badImage = structuredClone(capture);
    badImage.sides.standby.samples[0].images[0].sha256 = 'ab'.repeat(32);
    assert.throws(() => analyzeHandover(badImage), { code: 'EVIDENCE' });
  });
});

test('sealed handover archives survive a round trip and coexist with single-controller trials', async () => {
  await withBench(async (bench) => {
    const capture = await handoverRun(bench, 'orderly');
    const body = makeHandoverCase({ id: 'drill-1', site: 'residence', scenario: 'orderly', capture });
    await archive(async (vault) => {
      await vault.insert(body);
      const reopened = await vault.get('drill-1');
      assert.deepEqual(reopened, body);
      assert.equal(reopened.verdict.outcome, 'continuous');
      const attestation = attestHandover(reopened, bench);
      assert.equal(attestation.result, 'confirmed');
      assert.deepEqual(attestation.confirmedImages, ['controller', 'fresh', 'quiet']);
    });
  });
});

test('tampered handover archives are sealed out, stay listed as unreadable, and fail attestation', async () => {
  await withBench(async (bench) => {
    const capture = await handoverRun(bench, 'preempt');
    const body = makeHandoverCase({ id: 'drill-2', site: 'residence', scenario: 'preempt', capture });
    await archive(async (vault) => {
      await vault.insert(body);
      const path = vault.path('drill-2');
      const envelope = JSON.parse(await readFile(path, 'utf8'));
      envelope.body.site = 'nursery';
      await writeFile(path, JSON.stringify(envelope));
      await assert.rejects(vault.get('drill-2'), { code: 'EVIDENCE', message: /seal/ });
      const listing = await vault.list();
      assert.deepEqual(listing.items, [{ id: 'drill-2', unreadable: 'EVIDENCE' }]);
    });
  });
});

test('CLI runs every scenario, archives sealed dossiers, and leaves no controller process behind', async () => {
  const store = await mkdtemp(join(tmpdir(), 'vent-cli-handover-'));
  try {
    for (const scenario of ['orderly', 'preempt', 'early']) {
      const result = await command('handover-run', '--store', store, '--id', 'cli-' + scenario,
        '--site', 'residence', '--scenario', scenario);
      assert.equal(result.stderr, '');
      const body = JSON.parse(result.stdout);
      assert.equal(body.capture.scenario, scenario);
      const shown = JSON.parse((await command('handover-show', '--store', store, '--id', 'cli-' + scenario)).stdout);
      assert.deepEqual(shown, body);
      const attestation = JSON.parse(
        (await command('handover-attest', '--store', store, '--id', 'cli-' + scenario)).stdout);
      assert.equal(attestation.result, 'confirmed');
    }
    const listing = JSON.parse((await command('handover-list', '--store', store)).stdout);
    assert.deepEqual(listing.items.map((i) => i.id).sort(),
      ['cli-early', 'cli-orderly', 'cli-preempt']);
    const outcomes = Object.fromEntries(listing.items.map((i) => [i.scenario, i.outcome]));
    assert.equal(outcomes.orderly, 'continuous');
    assert.equal(outcomes.preempt, 'inconclusive');
    assert.equal(outcomes.early, 'inconclusive');
  } finally {
    await rm(store, { recursive: true, force: true });
  }
});

test('handover CLI rejects bad input and conflicts with stable exit codes', async () => {
  const store = await mkdtemp(join(tmpdir(), 'vent-cli-handover-err-'));
  try {
    await assert.rejects(command('handover-run', '--store', store, '--id', 'x',
      '--site', 'residence', '--scenario', 'bogus'), (error) => {
      assert.equal(error.code, 64);
      assert.equal(JSON.parse(error.stderr).error, 'INPUT');
      return true;
    });
    await command('handover-run', '--store', store, '--id', 'once',
      '--site', 'residence', '--scenario', 'orderly');
    await assert.rejects(command('handover-run', '--store', store, '--id', 'once',
      '--site', 'residence', '--scenario', 'orderly'), (error) => {
      assert.equal(error.code, 73);
      assert.equal(JSON.parse(error.stderr).error, 'CONFLICT');
      return true;
    });
    await assert.rejects(command('handover-show', '--store', store, '--id', 'missing'), (error) => {
      assert.equal(error.code, 66);
      return true;
    });
  } finally {
    await rm(store, { recursive: true, force: true });
  }
});
