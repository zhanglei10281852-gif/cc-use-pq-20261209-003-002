import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execute } from '../cli.js';

const directory = await mkdtemp(join(tmpdir(), 'vent-acceptance-'));

async function trial(id, condition, site = 'nursery') {
  return execute(['run', '--store', directory, '--id', id, '--site', site, '--condition', condition]);
}

function snapshot(body) {
  return {
    condition: body.condition,
    site: body.site,
    outcome: body.verdict.outcome,
    concerns: body.verdict.concerns,
    elapsedMs: body.capture.elapsedMs,
    phases: body.capture.samples.map(({ phase, provider, readings, images, frame, pointer }) => ({
      phase, provider, readings, frame, pointer,
      builds: images.map(({ role, buildId }) => ({ role, buildId })),
    })),
  };
}

function handoverSnapshot(body) {
  const { verdict, capture } = body;
  return {
    scenario: body.scenario,
    site: body.site,
    outcome: verdict.outcome,
    reason: verdict.reason,
    findings: verdict.findings.map(({ code }) => code),
    timeline: verdict.timeline.map(({ kind, claimants, effective }) => ({ kind, claimants, effective })),
    successor: { role: verdict.successor.role, symbol: verdict.successor.symbol },
    sides: Object.fromEntries(Object.entries(capture.sides).map(([name, side]) => [name, {
      pid: side.pid,
      termination: side.termination,
      claims: side.samples.map((sample) => sample.readings.claim),
      providers: side.samples.map((sample) => sample.provider.role + '/' + sample.provider.symbol),
      duties: side.samples.map((sample) => sample.readings.duty),
    }])),
  };
}

async function handoverTrial(id, scenario) {
  return execute(['handover-run', '--store', directory, '--id', id, '--site', 'residence', '--scenario', scenario]);
}

try {
  const normal = await trial('normal', 'normal');
  const draft = await trial('draft', 'draft');
  const reserve = await trial('blocked', 'blocked');
  const review = await trial('review', 'normal', 'residence');
  await trial('repeat', 'normal');
  assert.equal(normal.verdict.outcome, 'accepted');
  assert.equal(draft.verdict.outcome, 'accepted');
  assert.equal(reserve.verdict.outcome, 'expected-reserve');
  assert.equal(review.verdict.outcome, 'review');
  assert.equal(draft.capture.samples[1].provider.role, 'fresh');
  assert.equal(reserve.capture.samples[1].provider.role, 'controller');
  assert.equal(normal.capture.samples[1].images[0].sha256, draft.capture.samples[1].images[0].sha256);
  const recover = await execute(['show', '--store', directory, '--id', 'draft']);
  assert.deepEqual(recover, draft);
  const comparisons = [];
  for (const candidate of ['repeat', 'draft', 'review']) {
    comparisons.push(await execute(['compare', '--store', directory, '--baseline', 'normal', '--candidate', candidate]));
  }
  assert.deepEqual(comparisons.map(({ result }) => result), ['equivalent', 'incomparable', 'incomparable']);
  const attestation = await execute(['attest', '--store', directory, '--id', 'draft']);
  assert.equal(attestation.result, 'confirmed');
  const coverage = await execute(['coverage', '--store', directory, '--anchor', 'normal']);
  assert.equal(coverage.disposition, 'incomplete');
  assert.equal(coverage.obligations.filter(({ disposition }) => disposition === 'covered').length, 3);
  const index = await execute(['list', '--store', directory, '--limit', '2']);
  assert.equal(index.items.length, 2);
  assert.equal(index.next, 'draft');
  await assert.rejects(trial('normal', 'blocked'), { code: 'CONFLICT' });

  // Dual-console handover drills: one orderly replacement that stays
  // continuous, one preemptive takeover and one early release that do not.
  const orderly = await handoverTrial('handover-orderly', 'orderly');
  const preempt = await handoverTrial('handover-preempt', 'preempt');
  const early = await handoverTrial('handover-early', 'early');
  assert.equal(orderly.verdict.outcome, 'continuous');
  assert.equal(orderly.verdict.reason, null);
  assert.deepEqual(orderly.verdict.findings, []);
  assert.equal(preempt.verdict.outcome, 'inconclusive');
  assert.equal(preempt.verdict.reason, 'overlapping-claim');
  assert.ok(preempt.verdict.findings.some(({ code }) => code === 'OVERLAPPING_CLAIM'));
  assert.equal(early.verdict.outcome, 'inconclusive');
  assert.equal(early.verdict.reason, 'early-exit');
  const earlyCodes = early.verdict.findings.map(({ code }) => code);
  assert.ok(earlyCodes.includes('EARLY_EXIT') && earlyCodes.includes('NO_CONTROLLER'));
  // Both consoles really ran their own strategies and terminated cleanly.
  for (const body of [orderly, preempt, early]) {
    for (const side of ['primary', 'standby']) {
      assert.deepEqual(body.capture.sides[side].termination, { code: 0, signal: null });
      assert.ok(body.capture.sides[side].samples.every((sample) => sample.readings.duty >= 0));
    }
    const shown = await execute(['handover-show', '--store', directory, '--id', body.id]);
    assert.deepEqual(shown, body);
    const attested = await execute(['handover-attest', '--store', directory, '--id', body.id]);
    assert.equal(attested.result, 'confirmed');
  }
  // The handover dossiers are queryable separately from single-controller trials.
  const handoverIndex = await execute(['handover-list', '--store', directory]);
  assert.deepEqual(handoverIndex.items.map(({ id }) => id).sort(),
    ['handover-early', 'handover-orderly', 'handover-preempt']);

  console.log(JSON.stringify({
    trials: [normal, draft, reserve, review].map(snapshot),
    comparisons, attestation, coverage, index,
    handovers: [orderly, preempt, early].map(handoverSnapshot),
    handoverIndex,
  }));
} finally {
  await rm(directory, { recursive: true, force: true });
}
