import { identifier, need, whole } from '../error.js';

const siteOrder = ['nursery', 'residence'];
const conditions = ['normal', 'draft', 'blocked'];

function enrollmentKey(site, condition) {
  return site + '/' + condition;
}

function slots() {
  const entries = new Map();
  for (const site of siteOrder) {
    for (const condition of conditions) {
      entries.set(enrollmentKey(site, condition), {
        site,
        condition,
        completed: [],
        underReview: [],
      });
    }
  }
  return entries;
}

function inventory(body) {
  return [...body.capture.samples[0].images]
    .sort((left, right) => left.role.localeCompare(right.role))
    .map(({ role, buildId, sha256 }) => ({ role, buildId, sha256 }));
}

function sameInventory(expected, actual) {
  return expected.length === actual.length && expected.every((image, index) =>
    image.role === actual[index].role && image.buildId === actual[index].buildId &&
    image.sha256 === actual[index].sha256);
}

function expectedOutcome(condition) {
  return condition === 'blocked' ? 'expected-reserve' : 'accepted';
}

async function classify(vault, wanted, item, result, buckets) {
  if (item.unreadable) {
    result.unreadable.push({ id: item.id, error: item.unreadable });
    return;
  }
  let body;
  try {
    body = await vault.get(item.id);
  } catch (error) {
    result.unreadable.push({ id: item.id, error: error.code ?? 'STORAGE' });
    return;
  }
  if (!sameInventory(wanted.images, inventory(body))) {
    result.excluded.push({ id: body.id, reason: 'different-image-set' });
    return;
  }
  if (body.verdict.policy !== wanted.policy) {
    result.excluded.push({ id: body.id, reason: 'different-policy' });
    return;
  }
  const bucket = buckets.get(enrollmentKey(body.site, body.condition));
  need(bucket, 'EVIDENCE', 'Trial does not match a commissioning obligation');
  if (body.verdict.outcome === expectedOutcome(body.condition)) bucket.completed.push(body.id);
  else bucket.underReview.push(body.id);
}

function summarize(bucket) {
  const eligible = bucket.completed.length;
  const unresolved = bucket.underReview.length;
  let disposition = 'missing';
  if (unresolved) disposition = 'review';
  else if (eligible) disposition = 'covered';
  return { ...bucket, disposition };
}

export async function coverage(vault, { anchor, maxTrials = 400 } = {}) {
  identifier(anchor, 'anchor trial');
  whole(maxTrials, 1, 400, 'coverage scan limit');
  const base = await vault.get(anchor);
  const buckets = slots();
  const wanted = { images: inventory(base), policy: base.verdict.policy };
  const result = {
    anchor,
    ...wanted,
    scanned: 0,
    completeScan: false,
    unreadable: [],
    excluded: [],
  };
  let after = '';
  while (result.scanned < maxTrials) {
    const limit = Math.min(100, maxTrials - result.scanned);
    const batch = await vault.list({ after, limit });
    for (const item of batch.items) await classify(vault, wanted, item, result, buckets);
    result.scanned += batch.items.length;
    if (!batch.next) {
      result.completeScan = true;
      break;
    }
    need(batch.next > after, 'STORAGE', 'Coverage scan cursor did not advance');
    after = batch.next;
  }
  const obligations = [...buckets.values()].map(summarize);
  const clean = result.completeScan && result.unreadable.length === 0;
  return {
    ...result,
    disposition: !clean ? 'undetermined' :
      obligations.every(({ disposition }) => disposition === 'covered') ? 'qualified' : 'incomplete',
    obligations,
  };
}
