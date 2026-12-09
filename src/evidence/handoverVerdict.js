import { exactKeys, need, whole } from '../error.js';
import { validateSample } from './frame.js';

export const HANDOVER_POLICY = 'vent-handover/1';
const SCENARIOS = new Set(['orderly', 'preempt', 'early']);
export const SIDE_KEYS = ['primary', 'standby'];

/*
 * A handover sample reuses the full single-controller frame evidence and adds
 * bench-monotonic HOLD arrival and observation completion timestamps.
 */
function validateHandoverSample(sample, expectedPhase) {
  exactKeys(sample, ['phase', 'raw', 'frame', 'pointer', 'provider', 'readings', 'images',
    'holdAtMs', 'observedAtMs'], 'handover sample', 'EVIDENCE');
  validateSample(sample, expectedPhase);
  for (const field of ['holdAtMs', 'observedAtMs']) {
    need(Number.isFinite(sample[field]) && sample[field] >= 0, 'EVIDENCE', 'Invalid handover timestamp: ' + field);
  }
  need(sample.observedAtMs >= sample.holdAtMs, 'EVIDENCE', 'Observation completed before its checkpoint was held');
  need(typeof sample.readings.claim === 'boolean', 'EVIDENCE', 'Frame is missing the control claim bit');
  return sample;
}

function sameImageSet(primarySamples, standbySamples) {
  // Identity is the file digest and build ID. The load bias differs between
  // two PIE processes and is relocation noise, not a different image.
  const digest = (samples) => samples[0].images
    .map(({ role, sha256, buildId }) => [role, sha256, buildId].join(':'))
    .sort();
  const left = digest(primarySamples);
  const right = digest(standbySamples);
  need(left.length === 3 && JSON.stringify(left) === JSON.stringify(right),
    'EVIDENCE', 'The two consoles did not observe the same commissioned images');
}

function validateSide(side, expectedRole, scenario) {
  const earlyPrimary = scenario === 'early' && side.role === 'primary';
  const earlyStandby = scenario === 'early' && side.role === 'standby';
  const expectedKeys = ['role', 'pid', 'samples', 'termination'];
  if (earlyPrimary) expectedKeys.push('exitAtMs', 'early');
  else if (earlyStandby) expectedKeys.push('exitAtMs');
  exactKeys(side, expectedKeys, 'handover side', 'EVIDENCE');
  need(side.role === expectedRole, 'EVIDENCE', 'Handover side role mismatch');
  whole(side.pid, 2, Number.MAX_SAFE_INTEGER, 'controller process identity', 'EVIDENCE');
  const expectedPhases = earlyPrimary ? [1, 2] : [1, 2, 3];
  need(Array.isArray(side.samples) && side.samples.length === expectedPhases.length,
    'EVIDENCE', 'Incomplete checkpoint evidence for ' + side.role);
  let previousHold = -1;
  side.samples.forEach((sample, index) => {
    validateHandoverSample(sample, expectedPhases[index]);
    need(sample.holdAtMs > previousHold, 'EVIDENCE', 'Checkpoint timestamps are not ordered on ' + side.role);
    previousHold = sample.holdAtMs;
  });
  exactKeys(side.termination, ['code', 'signal'], 'handover termination', 'EVIDENCE');
  need(Number.isSafeInteger(side.termination.code) && side.termination.signal === null,
    'EVIDENCE', 'Invalid handover termination record on ' + side.role);
  need(side.termination.code === 0,
    'EVIDENCE', 'Controller run did not terminate cleanly on ' + side.role);
  if (earlyPrimary) {
    need(side.early === true && Number.isFinite(side.exitAtMs) && side.exitAtMs >= 0,
      'EVIDENCE', 'Early primary exit fact is missing');
    need(side.exitAtMs >= side.samples.at(-1).holdAtMs, 'EVIDENCE', 'Primary exit predates its final checkpoint');
  }
}

/*
 * Reconstructs the shared bench timeline. Each checkpoint contributes the
 * claim state observed at its HOLD arrival; an early primary also contributes
 * the moment it stopped claiming and exited. Later record completion never
 * decides ordering: equal timestamps break by side role, never by write time.
 */
export function buildEvents(capture) {
  const events = [];
  for (const role of SIDE_KEYS) {
    for (const sample of capture.sides[role].samples) {
      events.push({ at: sample.holdAtMs, role, phase: sample.phase, claim: sample.readings.claim, kind: 'checkpoint' });
    }
  }
  if (capture.scenario === 'early') {
    const primary = capture.sides.primary;
    events.push({ at: primary.exitAtMs, role: 'primary', phase: null, claim: false, kind: 'exit' });
  }
  return events.sort((left, right) =>
    (left.at - right.at) ||
    SIDE_KEYS.indexOf(left.role) - SIDE_KEYS.indexOf(right.role) ||
    (left.phase ?? 0) - (right.phase ?? 0));
}

function claimantsOf(states) {
  return SIDE_KEYS.filter((role) => states[role] === true);
}

/*
 * Walks the ordered events and emits one interval per event boundary, so an
 * overlap (two claimants) and a gap (none) are first-class intervals rather
 * than inferred from the last writer. A clean release-then-confirm handover
 * appears as a zero-width no-controller gap between the two observations; that
 * gap is kept because the ordered facts prove control never overlapped. Only
 * adjacent intervals with an identical claimant set are merged. The interval
 * before the first observation is not evidence and is dropped.
 */
function reconstruct(capture) {
  const events = buildEvents(capture);
  const states = { primary: false, standby: false };
  const exited = { primary: false, standby: false };
  const intervals = [];
  let since = 0;
  let started = false;
  let openedByExit = false;
  for (const event of events) {
    if (started) {
      intervals.push({ from: since, to: event.at, claimants: claimantsOf(states), boundedByExit: openedByExit });
    }
    const hadClaimants = claimantsOf(states).length !== 0;
    if (event.kind === 'exit') exited[event.role] = true;
    states[event.role] = event.claim;
    const nowEmpty = claimantsOf(states).length === 0;
    since = event.at;
    started = true;
    // An empty interval is a genuine no-controller window when a console has
    // already left the run (exit) while no successor claims. An empty interval
    // produced only by a release while both consoles are still active is an
    // ordered transition into the successor's confirmation.
    openedByExit = nowEmpty && (exited.primary || exited.standby);
  }
  if (started) {
    intervals.push({ from: since, to: null, claimants: claimantsOf(states), boundedByExit: openedByExit });
  }
  const merged = [];
  for (const window of intervals) {
    const previous = merged.at(-1);
    if (previous && previous.claimants.join('|') === window.claimants.join('|') &&
      previous.boundedByExit === window.boundedByExit && previous.to === window.from) {
      previous.to = window.to;
    } else {
      merged.push({ ...window });
    }
  }
  return merged;
}

function classify(window) {
  if (window.claimants.length > 1) return 'overlap';
  if (window.claimants.length === 1) return 'controlled';
  return window.boundedByExit ? 'gap' : 'transition';
}

/*
 * Continuity analysis. Three failure shapes stay distinguishable even when
 * they co-occur:
 *   overlap    - two consoles claim control during the same interval;
 *   gap        - an interval where neither console claims control;
 *   early-exit - the incumbent leaves before the successor confirms.
 * Any missing fact that changes the continuity judgement makes the result
 * inconclusive rather than a continuity conclusion.
 */
export function analyzeHandover(capture) {
  need(capture && typeof capture === 'object', 'EVIDENCE', 'Missing handover capture');
  exactKeys(capture, ['scenario', 'elapsedMs', 'sides'], 'handover capture', 'EVIDENCE');
  need(SCENARIOS.has(capture.scenario), 'EVIDENCE', 'Unknown handover scenario');
  need(Number.isFinite(capture.elapsedMs) && capture.elapsedMs >= 0, 'EVIDENCE', 'Invalid handover elapsed time');
  exactKeys(capture.sides, SIDE_KEYS, 'handover sides', 'EVIDENCE');
  validateSide(capture.sides.primary, 'primary', capture.scenario);
  validateSide(capture.sides.standby, 'standby', capture.scenario);
  sameImageSet(capture.sides.primary.samples, capture.sides.standby.samples);

  const standbyFinal = capture.sides.standby.samples.at(-1);
  need(standbyFinal.phase === 3 && standbyFinal.readings.claim === true,
    'EVIDENCE', 'Standby never confirmed control at its final checkpoint');

  const events = buildEvents(capture);
  need(events.every((event, index) => index === 0 || event.at >= events[index - 1].at),
    'EVIDENCE', 'Handover timeline is not ordered');

  const windows = reconstruct(capture).map((window) => ({
    from: window.from,
    to: window.to,
    kind: classify(window),
    effective: window.claimants.length === 1 ? window.claimants[0] : null,
    claimants: window.claimants,
    boundedByExit: window.boundedByExit,
  }));

  const findings = [];
  if (capture.scenario === 'early') {
    findings.push({
      code: 'EARLY_EXIT',
      side: 'primary',
      at: capture.sides.primary.exitAtMs,
      message: 'Incumbent released the fan and exited before the standby confirmed control',
    });
  }
  for (const window of windows) {
    if (window.kind === 'overlap') {
      findings.push({
        code: 'OVERLAPPING_CLAIM', from: window.from, to: window.to, claimants: window.claimants,
        message: 'Both consoles claimed control during the same interval',
      });
    } else if (window.kind === 'gap') {
      findings.push({
        code: 'NO_CONTROLLER', from: window.from, to: window.to,
        message: 'Neither console claimed control during this interval',
      });
    }
  }

  // Dossier grouping: before the handover (incumbent only), the handover
  // window itself, and after the handover (successor only).
  const phases = { before: [], during: [], after: [] };
  for (const window of windows) {
    const onlyPrimary = window.kind === 'controlled' && window.claimants[0] === 'primary';
    const onlyStandby = window.kind === 'controlled' && window.claimants[0] === 'standby';
    if (onlyPrimary) phases.before.push(window);
    else if (onlyStandby) phases.after.push(window);
    else phases.during.push(window);
  }

  const earlyExit = capture.scenario === 'early';
  const overlap = windows.some((window) => window.kind === 'overlap');
  const gap = windows.some((window) => window.kind === 'gap');
  let outcome = 'continuous';
  let reason = null;
  if (earlyExit) {
    outcome = 'inconclusive';
    reason = 'early-exit';
  } else if (overlap) {
    outcome = 'inconclusive';
    reason = 'overlapping-claim';
  } else if (gap) {
    outcome = 'inconclusive';
    reason = 'no-controller';
  }

  return {
    policy: HANDOVER_POLICY,
    outcome,
    reason,
    findings,
    timeline: windows,
    phases,
    successor: capture.sides.standby.samples.at(-1).provider,
  };
}

export function validateHandoverCapture(capture) {
  return analyzeHandover(capture);
}
