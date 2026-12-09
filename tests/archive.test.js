import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { after, before, test } from 'node:test';
import { withBench } from '../src/bench/build.js';
import { coverage } from '../src/cases/coverage.js';
import { compareCases } from '../src/cases/compare.js';
import { decodeCase, encodeCase, makeCase, Vault } from '../src/cases/vault.js';
import { captureRun } from '../src/capture/session.js';
import { attestCase } from '../src/evidence/attest.js';

let bench;
let release;
let lifetime;
const cases = {};
const day = '2026-12-09T00:00:00.000Z';

before(async () => {
  const ready = Promise.withResolvers();
  const done = Promise.withResolvers();
  release = done.resolve;
  lifetime = withBench(async (built) => {
    bench = built;
    for (const [id, site, condition] of [
      ['baseline', 'nursery', 'normal'],
      ['another', 'nursery', 'normal'],
      ['draft', 'nursery', 'draft'],
      ['reserve', 'nursery', 'blocked'],
      ['review', 'residence', 'normal'],
    ]) {
      const capture = await captureRun(bench, condition);
      cases[id] = makeCase({ id, site, condition, capture, recordedAt: day });
    }
    ready.resolve();
    await done.promise;
  });
  lifetime.catch(ready.reject);
  await ready.promise;
});

after(async () => {
  release();
  await lifetime;
});

async function archive(f) {
  const root = await mkdtemp(join(tmpdir(), 'vent-test-'));
  try {
    await f(new Vault(join(root, 'archive')), root);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
}

test('no-overwrite publication remains stable when two records use the same identifier', async () => {
  await archive(async (vault) => {
    const [first, competing] = [cases.baseline, { ...cases.another, id: 'baseline' }];
    const filings = await Promise.allSettled([vault.insert(first), vault.insert(competing)]);
    const passed = filings.filter(({ status }) => status === 'fulfilled');
    const rejected = filings.filter(({ status }) => status === 'rejected');
    assert.equal(passed.length, 1);
    assert.equal(rejected.length, 1);
    assert.equal(rejected[0].reason.code, 'CONFLICT');
    assert.deepEqual(await vault.get('baseline'), passed[0].value);
    assert.deepEqual(await readdir(vault.root), ['baseline.json']);
    const reopened = new Vault(vault.root);
    assert.equal((await reopened.get('baseline')).verdict.outcome, 'accepted');
  });
});

test('invalid sealed trials stay visible but are excluded from qualification', async () => {
  await archive(async (vault) => {
    await vault.insert(cases.baseline);
    await vault.insert(cases.draft);
    await vault.insert(cases.reserve);
    const path = vault.path('draft');
    const text = await readFile(path, 'utf8');
    const changed = JSON.parse(text);
    changed.body.recordedAt = '2026-12-09T00:00:01.000Z';
    await writeFile(path, JSON.stringify(changed));
    await assert.rejects(vault.get('draft'), { code: 'EVIDENCE', message: /seal/ });
    const listing = await vault.list({ limit: 3 });
    assert.equal(listing.items[0].outcome, 'accepted');
    assert.deepEqual(listing.items[1], { id: 'draft', unreadable: 'EVIDENCE' });
    assert.equal(listing.items[2].outcome, 'expected-reserve');
    const report = await coverage(vault, { anchor: 'baseline' });
    assert.equal(report.disposition, 'undetermined');
    assert.deepEqual(report.unreadable, [{ id: 'draft', error: 'EVIDENCE' }]);
    assert.equal(report.obligations.find(({ site, condition }) => site === 'nursery' && condition === 'draft').disposition,
      'missing');
  });
});

test('sealed documents distinguish structural failure, copied identity and substantive misattribution', () => {
  const text = encodeCase(cases.draft);
  assert.deepEqual(decodeCase(text, 'draft'), cases.draft);
  assert.throws(() => decodeCase(text, 'baseline'), { code: 'EVIDENCE', message: /identity/ });
  assert.throws(() => decodeCase(text.slice(0, 60), 'draft'), { code: 'EVIDENCE', message: /JSON/ });
  const forged = structuredClone(cases.draft);
  forged.verdict.outcome = 'review';
  assert.throws(() => encodeCase(forged), { code: 'EVIDENCE', message: /verdict/ });
  const implausible = structuredClone(cases.draft);
  implausible.recordedAt = '2026-02-29T00:00:00.000Z';
  assert.throws(() => encodeCase(implausible), { code: 'EVIDENCE', message: /timestamp/ });
});

test('store listing advances in stable identifier order and refuses links to other trials', async () => {
  await archive(async (vault, root) => {
    assert.deepEqual(await vault.list(), { items: [], next: null });
    await assert.rejects(vault.get('missing'), { code: 'NOT_FOUND' });
    await vault.insert(cases.review);
    await vault.insert(cases.draft);
    await vault.insert(cases.baseline);
    await symlink(vault.path('baseline'), vault.path('alias'));
    await writeFile(join(vault.root, '.pending-orphan'), 'partial');
    await writeFile(join(root, 'outside'), 'external');
    await assert.rejects(vault.get('alias'), { code: 'STORAGE' });
    await assert.rejects(vault.get('../outside'), { code: 'INPUT' });
    const first = await vault.list({ limit: 2 });
    assert.deepEqual(first.items.map(({ id }) => id), ['alias', 'baseline']);
    assert.equal(first.next, 'baseline');
    const second = await vault.list({ after: first.next, limit: 2 });
    assert.deepEqual(second.items.map(({ id }) => id), ['draft', 'review']);
    assert.equal(second.next, null);
    await assert.rejects(vault.list({ limit: 101 }), { code: 'INPUT' });
  });
});

test('comparisons remove relocation noise but reject incomparable enrollment and builds', () => {
  const normal = compareCases(cases.baseline, cases.another);
  assert.equal(normal.result, 'equivalent');
  assert.deepEqual(normal.phases.map(({ differences }) => differences), [[], []]);
  assert.deepEqual(compareCases(cases.baseline, cases.draft).incompatible, ['condition']);
  assert.deepEqual(compareCases(cases.baseline, cases.review).incompatible, ['site']);
  assert.throws(() => compareCases(cases.baseline, cases.baseline), { code: 'INPUT' });
  const modified = structuredClone(cases.another);
  for (const sample of modified.capture.samples) {
    const image = sample.images.find(({ role }) => role === 'fresh');
    image.sha256 = '34'.repeat(32);
    image.buildId = '67'.repeat(20);
  }
  const changed = compareCases(cases.baseline, modified);
  assert.equal(changed.result, 'incomparable');
  assert.deepEqual(changed.incompatible, ['images']);
  assert.equal(changed.changedImages[0].role, 'fresh');
});

test('artifact attestation independently checks the entry bytes associated with a saved report', () => {
  assert.equal(attestCase(cases.draft, bench).result, 'confirmed');
  const wrong = structuredClone(cases.draft);
  const compromised = wrong.capture.samples[1];
  compromised.provider.entry = 'de'.repeat(16);
  const frozenFile = encodeCase(wrong);
  const restored = decodeCase(frozenFile, 'draft');
  const report = attestCase(restored, bench);
  assert.equal(report.result, 'unconfirmed');
  assert.equal(report.findings[0].status, 'entry-mismatch');
  assert.equal(report.findings[0].role, 'fresh');
  assert.equal(report.findings[0].phase, 2);
});

test('coverage preserves review evidence and cannot certify a truncated archive scan', async () => {
  await archive(async (vault) => {
    for (const record of Object.values(cases)) await vault.insert(record);
    const full = await coverage(vault, { anchor: 'baseline' });
    assert.equal(full.scanned, 5);
    assert.equal(full.completeScan, true);
    assert.equal(full.disposition, 'incomplete');
    assert.equal(full.obligations.filter(({ disposition }) => disposition === 'covered').length, 3);
    const residence = full.obligations.find(({ site, condition }) => site === 'residence' && condition === 'normal');
    assert.deepEqual(residence.underReview, ['review']);
    assert.equal(residence.disposition, 'review');
    const partial = await coverage(vault, { anchor: 'baseline', maxTrials: 1 });
    assert.equal(partial.completeScan, false);
    assert.equal(partial.disposition, 'undetermined');
    assert.equal(partial.scanned, 1);
  });
});

test('closed controller protocol leaves no ledger and a later trial can succeed', async () => {
  await withBench(async (privateBench) => {
    const path = privateBench.images.find(({ role }) => role === 'quiet').path;
    const moved = join(privateBench.directory, basename(path) + '.moved');
    await rename(path, moved);
    try {
      await assert.rejects(captureRun(privateBench, 'normal'), { code: 'PROTOCOL' });
    } finally {
      await rename(moved, path);
    }
    const completed = await captureRun(privateBench, 'blocked');
    const decision = makeCase({ id: 'recovered', condition: 'blocked', site: 'residence', capture: completed });
    assert.equal(decision.verdict.outcome, 'expected-reserve');
    assert.equal(decision.capture.samples[1].provider.symbol, 'local_reserve');
  });
});
