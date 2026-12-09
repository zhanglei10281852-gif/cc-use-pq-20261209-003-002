import { need } from '../error.js';

function byRole(snapshot) {
  return new Map(snapshot.images.map((entry) => [entry.role, entry]));
}

function changedImages(left, right) {
  const previous = byRole(left);
  const current = byRole(right);
  return [...previous.keys()].sort().flatMap((role) => {
    const oldImage = previous.get(role);
    const newImage = current.get(role);
    if (oldImage.buildId === newImage.buildId && oldImage.sha256 === newImage.sha256) return [];
    return [{ role, baseline: oldImage.buildId, candidate: newImage.buildId }];
  });
}

function providerKey(sample) {
  return [sample.provider.role, sample.provider.symbol, sample.provider.relative, sample.provider.buildId, sample.provider.entry].join('/');
}

function differences(before, after) {
  const result = [];
  if (providerKey(before) !== providerKey(after)) {
    result.push({ type: 'provider', baseline: before.provider, candidate: after.provider });
  }
  for (const field of ['ambient', 'inlet', 'duty', 'warmup', 'obstructed']) {
    if (before.readings[field] === after.readings[field]) continue;
    result.push({ type: field, baseline: before.readings[field], candidate: after.readings[field] });
  }
  return result;
}

export function compareCases(baseline, candidate) {
  need(baseline.id !== candidate.id, 'INPUT', 'Comparison needs two different trial identifiers');
  const incompatible = [];
  if (baseline.site !== candidate.site) incompatible.push('site');
  if (baseline.condition !== candidate.condition) incompatible.push('condition');
  if (baseline.verdict.policy !== candidate.verdict.policy) incompatible.push('policy');
  const changed = changedImages(baseline.capture.samples[0], candidate.capture.samples[0]);
  if (changed.length) incompatible.push('images');
  const identity = { baseline: baseline.id, candidate: candidate.id };
  if (incompatible.length) {
    return { ...identity, result: 'incomparable', incompatible, changedImages: changed };
  }

  const phases = baseline.capture.samples.map((sample, index) => ({
    phase: sample.phase,
    differences: differences(sample, candidate.capture.samples[index]),
  }));
  const differentOutcome = baseline.verdict.outcome !== candidate.verdict.outcome;
  return {
    ...identity,
    result: differentOutcome || phases.some((phase) => phase.differences.length) ? 'different' : 'equivalent',
    policy: baseline.verdict.policy,
    outcomes: { baseline: baseline.verdict.outcome, candidate: candidate.verdict.outcome },
    phases,
  };
}
