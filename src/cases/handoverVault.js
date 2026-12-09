import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, mkdir, open, readdir, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { contextualError, exactKeys, identifier, need, TraceError } from '../error.js';
import { analyzeHandover, HANDOVER_POLICY } from '../evidence/handoverVerdict.js';

const SCHEMA = 'vent-trace/handover-1';
const MAX_BYTES = 262_144;
const HANDOVER_SUFFIX = '.handover.json';

function ordered(value) {
  if (Array.isArray(value)) return value.map(ordered);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, ordered(value[key])]));
  }
  return value;
}

function canonical(value) {
  return JSON.stringify(ordered(value));
}

function checksum(body) {
  return createHash('sha256').update(canonical(body)).digest('hex');
}

function validateTime(time) {
  need(typeof time === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(time),
    'EVIDENCE', 'Invalid handover timestamp');
  const parsed = new Date(time);
  need(Number.isFinite(parsed.getTime()) && parsed.toISOString() === time, 'EVIDENCE', 'Invalid handover timestamp');
}

function validateBody(body, expectedId) {
  exactKeys(body, ['schema', 'id', 'site', 'scenario', 'recordedAt', 'capture', 'verdict'],
    'handover case', 'EVIDENCE');
  need(body.schema === SCHEMA && body.id === expectedId, 'EVIDENCE', 'Handover schema or identity mismatch');
  identifier(body.id, 'handover identifier');
  validateTime(body.recordedAt);
  need(typeof body.site === 'string' && body.site.length > 0 && body.site.length <= 32,
    'EVIDENCE', 'Invalid handover site label');
  const observedVerdict = analyzeHandover(body.capture);
  need(canonical(observedVerdict) === canonical(body.verdict),
    'EVIDENCE', 'Stored handover verdict disagrees with observations');
  need(body.verdict.policy === HANDOVER_POLICY, 'EVIDENCE', 'Handover policy mismatch');
  need(body.capture.scenario === body.scenario, 'EVIDENCE', 'Handover scenario disagrees with capture');
  return body;
}

export function makeHandoverCase({ id, site, scenario, capture, recordedAt = new Date().toISOString() }) {
  identifier(id, 'handover identifier');
  const body = { schema: SCHEMA, id, site, scenario, recordedAt, capture, verdict: analyzeHandover(capture) };
  validateTime(recordedAt);
  return body;
}

export function encodeHandover(body) {
  validateBody(body, body.id);
  const text = JSON.stringify({ body, sha256: checksum(body) }, null, 2) + '\n';
  need(Buffer.byteLength(text) <= MAX_BYTES, 'EVIDENCE', 'Handover case exceeds archive size budget');
  return text;
}

export function decodeHandover(text, expectedId) {
  need(Buffer.byteLength(text) <= MAX_BYTES, 'EVIDENCE', 'Stored handover case exceeds archive size budget');
  let envelope;
  try {
    envelope = JSON.parse(text);
  } catch (error) {
    throw new TraceError('EVIDENCE', 'Stored handover case is not valid JSON', { cause: error });
  }
  exactKeys(envelope, ['body', 'sha256'], 'handover envelope', 'EVIDENCE');
  need(typeof envelope.sha256 === 'string' && /^[a-f0-9]{64}$/.test(envelope.sha256),
    'EVIDENCE', 'Invalid handover archive seal');
  const body = validateBody(envelope.body, expectedId);
  need(timingSafeEqual(Buffer.from(envelope.sha256, 'hex'), Buffer.from(checksum(body), 'hex')),
    'EVIDENCE', 'Handover archive seal did not match case contents');
  return body;
}

export class HandoverVault {
  constructor(root) {
    need(typeof root === 'string' && root.trim().length > 0, 'INPUT', 'Case directory is required');
    this.root = resolve(root);
  }

  path(id) {
    return join(this.root, identifier(id, 'handover identifier') + HANDOVER_SUFFIX);
  }

  async checkRoot(create = false) {
    if (create) await mkdir(this.root, { recursive: true, mode: 0o700 });
    const info = await lstat(this.root);
    need(info.isDirectory() && !info.isSymbolicLink(), 'STORAGE', 'Case path must be a directory');
  }

  async insert(body) {
    const destination = this.path(body.id);
    const text = encodeHandover(body);
    const temp = join(this.root, '.pending-handover-' + randomUUID());
    let handle;
    let created = false;
    try {
      await this.checkRoot(true);
      handle = await open(temp, 'wx', 0o600);
      created = true;
      await handle.writeFile(text, 'utf8');
      await handle.sync();
      await handle.close();
      handle = undefined;
      try {
        await link(temp, destination);
      } catch (error) {
        if (error.code === 'EEXIST') throw new TraceError('CONFLICT', 'Handover case already archived: ' + body.id);
        throw error;
      }
      const directory = await open(this.root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try {
        await directory.sync();
      } finally {
        await directory.close();
      }
      return body;
    } catch (error) {
      throw contextualError('STORAGE', 'Could not archive handover ' + body.id, error);
    } finally {
      try {
        if (handle) await handle.close();
      } finally {
        if (created) await unlink(temp);
      }
    }
  }

  async get(id) {
    const path = this.path(id);
    try {
      await this.checkRoot();
      const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const info = await file.stat();
        need(info.isFile() && info.size <= MAX_BYTES, 'EVIDENCE', 'Handover case is not a bounded regular file');
        const data = Buffer.alloc(info.size + 1);
        let offset = 0;
        while (offset < data.length) {
          const { bytesRead } = await file.read(data, offset, data.length - offset);
          if (bytesRead === 0) break;
          offset += bytesRead;
        }
        need(offset === info.size, 'EVIDENCE', 'Handover case length changed during read');
        return decodeHandover(new TextDecoder('utf8', { fatal: true }).decode(data.subarray(0, offset)), id);
      } finally {
        await file.close();
      }
    } catch (error) {
      if (error.code === 'ENOENT') throw new TraceError('NOT_FOUND', 'Handover case not found: ' + id);
      throw contextualError('STORAGE', 'Could not read handover ' + id, error);
    }
  }

  async list({ after = '', limit = 100 } = {}) {
    if (after) identifier(after, 'cursor');
    let entries;
    try {
      await this.checkRoot();
      entries = await readdir(this.root, { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOENT') return { items: [], next: null };
      throw contextualError('STORAGE', 'Could not list handover cases', error);
    }
    const visible = entries
      .filter(({ name }) => /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}\.handover\.json$/.test(name))
      .map(({ name }) => name.slice(0, -HANDOVER_SUFFIX.length))
      .filter((id) => id > after)
      .sort();
    const ids = visible.slice(0, limit);
    const items = [];
    for (const id of ids) {
      try {
        const { site, scenario, recordedAt, verdict } = await this.get(id);
        items.push({ id, site, scenario, recordedAt, outcome: verdict.outcome, reason: verdict.reason });
      } catch (error) {
        items.push({ id, unreadable: error.code ?? 'STORAGE' });
      }
    }
    return { items, next: visible.length > ids.length ? ids.at(-1) : null };
  }
}
