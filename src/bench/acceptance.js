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
  console.log(JSON.stringify({ trials: [normal, draft, reserve, review].map(snapshot), comparisons, attestation, coverage, index }));
} finally {
  await rm(directory, { recursive: true, force: true });
}
