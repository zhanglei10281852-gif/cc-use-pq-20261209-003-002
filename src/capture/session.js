import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { parseInventory } from '../binary/inventory.js';
import { contextualError, need, TraceError, whole } from '../error.js';
import { childObserver } from './linux.js';

const EXPECTED_PHASES = [1, 2];
const CONDITIONS = new Set(['normal', 'draft', 'blocked']);
const MAX_TRANSCRIPT = 4096;
const MAX_DIAGNOSTICS = 16384;

export function checkCondition(condition) {
  need(CONDITIONS.has(condition), 'INPUT', 'Condition must be normal, draft or blocked');
  return condition;
}

function checkpointChannel(child, timeoutMs) {
  let carry = '';
  let seen = 0;
  let pending;
  let failure;
  let closed;
  let transcriptBytes = 0;
  let diagnostics = Buffer.alloc(0);

  function fail(error) {
    failure ??= error;
    pending?.settle(failure);
  }

  function consume(line) {
    const expected = EXPECTED_PHASES[seen];
    if (expected === undefined || line !== 'HOLD ' + expected || !pending) {
      fail(new TraceError('PROTOCOL', 'Unexpected controller checkpoint announcement'));
      return;
    }
    seen++;
    pending.settle(undefined, expected);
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
  child.stdin.on('error', (error) => fail(contextualError('PROTOCOL', 'Could not release controller', error)));

  const closedPromise = new Promise((resolve) => {
    child.on('close', (code, signal) => {
      closed = { code, signal };
      if (pending || seen !== EXPECTED_PHASES.length || carry.length) {
        const detail = diagnostics.toString('utf8').trim();
        fail(new TraceError('PROTOCOL', 'Controller ended before completing its checkpoint protocol' +
          (detail ? ': ' + detail : '')));
      }
      resolve(closed);
    });
  });

  function next() {
    if (failure) return Promise.reject(failure);
    if (closed) return Promise.reject(new TraceError('PROTOCOL', 'Controller already closed'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => fail(new TraceError('TIMEOUT', 'Timed out waiting for next checkpoint')), timeoutMs);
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
    child.stdin.end('continue\n');
    let timer;
    try {
      const result = await Promise.race([
        closedPromise,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new TraceError('TIMEOUT', 'Controller did not close on release')), timeoutMs);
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

  return { next, finish, stop, release: () => child.stdin.write('continue\n') };
}

function elapsed(start) {
  return Math.round((performance.now() - start) * 1000) / 1000;
}

export async function captureRun(bench, condition, { timeoutMs = 3000 } = {}) {
  checkCondition(condition);
  whole(timeoutMs, 100, 30_000, 'checkpoint timeout');
  const artifacts = parseInventory(bench);
  const started = performance.now();
  const child = spawn(bench.controller.path, [condition], {
    cwd: bench.directory,
    env: { PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const channel = checkpointChannel(child, timeoutMs);
  try {
    const first = await channel.next();
    const observe = childObserver(child, bench, artifacts);
    const opening = await observe(first);
    const waiting = channel.next();
    channel.release();
    const second = await waiting;
    const settled = await observe(second);
    const termination = await channel.finish();
    return { termination, elapsedMs: elapsed(started), samples: [opening, settled] };
  } finally {
    await channel.stop();
  }
}
