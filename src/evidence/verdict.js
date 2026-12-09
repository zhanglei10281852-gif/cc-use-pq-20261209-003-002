import { checkCondition } from '../capture/session.js';
import { exactKeys, need } from '../error.js';
import { validateSample } from './frame.js';

const RULES = Object.freeze({
  opening: Object.freeze({ role: 'quiet', symbol: 'quiet_profile', warmup: true, obstructed: false }),
  normal: Object.freeze({ role: 'quiet', symbol: 'quiet_profile', warmup: false, obstructed: false }),
  draft: Object.freeze({ role: 'fresh', symbol: 'fresh_profile', warmup: false, obstructed: false }),
  blocked: Object.freeze({ role: 'controller', symbol: 'local_reserve', warmup: false, obstructed: true }),
});
const INSTALLATIONS = Object.freeze({
  nursery: Object.freeze({ normal: [28, 45], draft: [50, 67], blocked: [20, 32] }),
  residence: Object.freeze({ normal: [36, 52], draft: [59, 78], blocked: [20, 32] }),
});

export function checkSite(site) {
  need(typeof site === 'string' && Object.hasOwn(INSTALLATIONS, site), 'INPUT',
    'Site must be nursery or residence');
  return site;
}

function compareRule(sample, rule, [minimum, maximum], concerns) {
  const prefix = sample.phase === 1 ? 'OPENING' : 'SETTLED';
  if (sample.provider.role !== rule.role || sample.provider.symbol !== rule.symbol) {
    concerns.push({ code: prefix + '_PROVIDER', phase: sample.phase,
      expected: rule.role + '/' + rule.symbol, observed: sample.provider.role + '/' + sample.provider.symbol });
  }
  for (const field of ['warmup', 'obstructed']) {
    if (sample.readings[field] !== rule[field]) {
      concerns.push({ code: prefix + '_' + field.toUpperCase(), phase: sample.phase,
        expected: rule[field], observed: sample.readings[field] });
    }
  }
  const duty = sample.readings.duty;
  if (duty < minimum || duty > maximum) {
    concerns.push({ code: prefix + '_DUTY', phase: sample.phase, expected: [minimum, maximum], observed: duty });
  }
}

function stableImages(opening, settled) {
  return opening.images.every((first) => {
    const second = settled.images.find(({ role }) => role === first.role);
    return first.sha256 === second.sha256 && first.buildId === second.buildId &&
      first.bias === second.bias;
  });
}

export function validateCapture(capture) {
  exactKeys(capture, ['termination', 'elapsedMs', 'samples'], 'capture', 'EVIDENCE');
  exactKeys(capture.termination, ['code', 'signal'], 'termination', 'EVIDENCE');
  need(capture.termination.code === 0 && capture.termination.signal === null &&
    Number.isFinite(capture.elapsedMs) && capture.elapsedMs >= 0, 'EVIDENCE', 'Incomplete controller run');
  need(Array.isArray(capture.samples) && capture.samples.length === 2, 'EVIDENCE',
    'Expected the complete opening and settled sequence');
  const opening = validateSample(capture.samples[0], 1);
  const settled = validateSample(capture.samples[1], 2);
  need(capture.samples.every((sample) => sample.readings.claim === false),
    'EVIDENCE', 'Single-controller trial must not carry a control claim');
  need(stableImages(opening, settled), 'EVIDENCE', 'Image identity changed between checkpoints');
  return { opening, settled };
}

export function assess(capture, site, condition) {
  checkSite(site);
  checkCondition(condition);
  const { opening, settled } = validateCapture(capture);
  const concerns = [];
  compareRule(opening, RULES.opening, [26, 45], concerns);
  compareRule(settled, RULES[condition], INSTALLATIONS[site][condition], concerns);
  return {
    policy: 'vent-commissioning/1',
    outcome: concerns.length ? 'review' : condition === 'blocked' ? 'expected-reserve' : 'accepted',
    concerns,
  };
}
