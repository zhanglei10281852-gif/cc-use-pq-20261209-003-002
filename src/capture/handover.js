import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { parseInventory } from '../binary/inventory.js';
import { contextualError, need, TraceError, whole } from '../error.js';
import { childObserver } from './linux.js';

const MAX_TRANSCRIPT = 4096;
const MAX_DIAGNOSTICS = 16384;
const SCENARIOS = new Set(['orderly', 'preempt', 'early']);
const ROLE_SCHEDULE = {
  primary: { orderly: 'orderly', preempt: 'preempt', early: 'early' },
  standby: { orderly: 'orderly', preempt: 'preempt', early: 'early' },
};

/*
 * A checkpoint channel for one handover console. Unlike the single-controller
 * channel, the number of held checkpoints depends on the schedule (an early
 * primary leaves after phase 2), and every HOLD arrival is timestamped on the
 * bench monotonic clock so the two consoles can be placed on one timeline.
 */
function handoverChannel(child, phases, timeoutMs) {
  let carry = '';
  let seen = 0;
  let pending;
  let failure;
  let closed;
  let transcriptBytes = 0;
  let diagnostics = Buffer.alloc(0);
  const queue = [];

  function fail(error) {
    failure ??= error;
    pending?.settle(failure);
  }

  function consume(line) {
    const expected = phases[seen];
    if (expected === undefined || line !== 'HOLD ' + expected) {
      fail(new TraceError('PROTOCOL', 'Unexpected handover checkpoint announcement'));
      return;
    }
    seen++;
    const arrival = { phase: expected, holdAtMs: performance.now() };
    if (pending) pending.settle(undefined, arrival);
    else queue.push(arrival);
  }

  child.stdout.on('data', (chunk) => {
    transcriptBytes += chunk.length;
    if (transcriptBytes > MAX_TRANSCRIPT) {
      fail(new TraceError('PROTOCOL', 'Checkpoint transcript exceeded its budget'));
      return;
    }
    carry += chunk.toString('latin1');
    let newline = carry.indexOf('\n');
    while (newline !== -1 && !failure) {
      const line = carry.slice(0, newline);
      carry = carry.slice(newline + 1);
      consume(line);
      newline = carry.indexOf('\n');
    }
  });

  child.stderr.on('data', (chunk) => {
    const remaining = MAX_DIAGNOSTICS - diagnostics.length;
    if (remaining > 0) diagnostics = Buffer.concat([diagnostics, chunk.subarray(0, remaining)]);
  });
  child.on('error', (error) => fail(contextualError('CAPTURE', 'Could not launch controller', error)));
  child.stdin.on('error', (error) => {
    // A broken release pipe only means the console already consumed its
    // release and exited; the close handler still verifies the exit status.
    if (error.code !== 'EPIPE') {
      fail(contextualError('PROTOCOL', 'Could not release controller', error));
    }
  });

  const closedPromise = new Promise((resolve) => {
    child.on('close', (code, signal) => {
      closed = { code, signal };
      if (pending || seen !== phases.length || carry.length) {
        const detail = diagnostics.toString('utf8').trim();
        fail(new TraceError('PROTOCOL', 'Controller ended before completing its handover protocol' +
          (detail ? ': ' + detail : '')));
      }
      resolve(closed);
    });
  });

  function next() {
    if (failure) return Promise.reject(failure);
    if (queue.length) return Promise.resolve(queue.shift());
    if (closed) return Promise.reject(new TraceError('PROTOCOL', 'Controller already closed'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => fail(new TraceError('TIMEOUT', 'Timed out waiting for next handover checkpoint')),
        timeoutMs);
      pending = {
        settle(error, result) {
          clearTimeout(timer);
          pending = undefined;
          if (error) reject(error);
          else resolve(result);
        },
      };
    });
  }

  async function finish() {
    if (!closed && !child.stdin.destroyed && !child.stdin.writableEnded) {
      child.stdin.end('continue\n');
    }
    let timer;
    try {
      const result = await Promise.race([
        closedPromise,
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(new TraceError('TIMEOUT', 'Controller did not close on release')), timeoutMs);
        }),
      ]);
      if (failure) throw failure;
      need(result.code === 0 && !result.signal, 'PROTOCOL', 'Controller exited unsuccessfully');
      return result;
    } finally {
      clearTimeout(timer);
    }
  }

  async function stop() {
    if (!closed) {
      child.stdin.destroy();
      child.kill('SIGKILL');
      await closedPromise;
    }
  }

  function release() {
    if (closed || child.stdin.destroyed || child.stdin.writableEnded) return;
    child.stdin.write('continue\n');
  }

  return { next, finish, stop, release };
}

function spawnConsole(bench, role, schedule, timeoutMs) {
  const child = spawn(bench.controller.path, ['handover', role, schedule], {
    cwd: bench.directory,
    env: { PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const phases = role === 'primary' && schedule === 'early' ? [1, 2] : [1, 2, 3];
  return { child, channel: handoverChannel(child, phases, timeoutMs) };
}

export function checkScenario(scenario) {
  need(SCENARIOS.has(scenario), 'INPUT', 'Handover scenario must be orderly, preempt or early');
  return scenario;
}

/*
 * Runs one local dual-console handover drill. Both controller processes are
 * alive at the same time, each executing its own real strategy and writing its
 * own commissioning frame. All timestamps come from one bench clock; record
 * completion order never decides who the effective successor is.
 */
export async function handoverRun(bench, scenario, { timeoutMs = 5000 } = {}) {
  checkScenario(scenario);
  whole(timeoutMs, 100, 30_000, 'checkpoint timeout');
  const artifacts = parseInventory(bench);
  const started = performance.now();
  const primary = spawnConsole(bench, 'primary', ROLE_SCHEDULE.primary[scenario], timeoutMs);
  const standby = spawnConsole(bench, 'standby', ROLE_SCHEDULE.standby[scenario], timeoutMs);
  const primaryObserver = childObserver(primary.child, bench, artifacts);
  const standbyObserver = childObserver(standby.child, bench, artifacts);

  async function observe(consoleConsole, observer) {
    const hold = await consoleConsole.channel.next();
    const observedAtMs = performance.now();
    const sample = await observer(hold.phase);
    return { ...sample, holdAtMs: Math.round(hold.holdAtMs * 1000) / 1000,
      observedAtMs: Math.round(observedAtMs * 1000) / 1000 };
  }

  const primarySamples = [];
  const standbySamples = [];
  try {
    // Both consoles reach their opening checkpoint while the primary claims.
    primarySamples.push(await observe(primary, primaryObserver));
    standbySamples.push(await observe(standby, standbyObserver));

    // Phase 2: release each console and observe its real executed strategy.
    primary.channel.release();
    primarySamples.push(await observe(primary, primaryObserver));
    standby.channel.release();
    standbySamples.push(await observe(standby, standbyObserver));

    let primaryTermination;
    let primaryExitAtMs;
    let termination;
    let exitAtMs;
    if (scenario === 'early') {
      // The incumbent releases the fan and leaves before the successor confirms.
      primary.channel.release();
      primaryTermination = await new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new TraceError('TIMEOUT', 'Early primary did not exit on release')), timeoutMs);
        primary.child.once('close', (code, signal) => {
          clearTimeout(timer);
          primaryExitAtMs = Math.round(performance.now() * 1000) / 1000;
          resolve({ code, signal });
        });
      });
      need(primaryTermination.code === 0 && !primaryTermination.signal,
        'PROTOCOL', 'Early primary exited unsuccessfully');

      // Standby confirmation checkpoint (phase 3), then its clean exit.
      standby.channel.release();
      standbySamples.push(await observe(standby, standbyObserver));
      termination = await standby.channel.finish();
      exitAtMs = Math.round(performance.now() * 1000) / 1000;
    } else {
      // Phase 3 ordering decides the handover shape. In an orderly change the
      // incumbent must reach its released checkpoint before the standby is
      // allowed to confirm, so the standby release is only issued after that
      // observation is in hand. In a preemption both confirm while still
      // claiming, so both releases are issued up front and the overlap is real.
      primary.channel.release();
      if (scenario === 'orderly') {
        primarySamples.push(await observe(primary, primaryObserver));
        standby.channel.release();
        standbySamples.push(await observe(standby, standbyObserver));
      } else {
        standby.channel.release();
        standbySamples.push(await observe(standby, standbyObserver));
        primarySamples.push(await observe(primary, primaryObserver));
      }
      const [primaryResult, standbyResult] = await Promise.all([
        primary.channel.finish(), standby.channel.finish()]);
      exitAtMs = Math.round(performance.now() * 1000) / 1000;
      termination = { primary: primaryResult, standby: standbyResult };
    }

    const elapsedMs = Math.round((performance.now() - started) * 1000) / 1000;
    return {
      scenario,
      elapsedMs,
      sides: {
        primary: {
          role: 'primary',
          pid: primary.child.pid,
          samples: primarySamples,
          ...(scenario === 'early'
            ? { termination: primaryTermination, exitAtMs: primaryExitAtMs, early: true }
            : { termination: termination.primary }),
        },
        standby: {
          role: 'standby',
          pid: standby.child.pid,
          samples: standbySamples,
          ...(scenario === 'early'
            ? { termination, exitAtMs }
            : { termination: termination.standby }),
        },
      },
    };
  } finally {
    await Promise.allSettled([primary.channel.stop(), standby.channel.stop()]);
  }
}
