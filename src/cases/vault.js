import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, mkdir, open, readdir, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { contextualError, exactKeys, identifier, need, TraceError, whole } from '../error.js';
import { assess } from '../evidence/verdict.js';

const SCHEMA = 'vent-trace/case-1';
const MAX_BYTES = 131_072;
const CASE_SUFFIX = '.json';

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
    'EVIDENCE', 'Invalid archive timestamp');
  const parsed = new Date(time);
  need(Number.isFinite(parsed.getTime()) && parsed.toISOString() === time, 'EVIDENCE', 'Invalid archive timestamp');
}

function validateBody(body, expectedId) {
  exactKeys(body, ['schema', 'id', 'site', 'condition', 'recordedAt', 'capture', 'verdict'], 'case', 'EVIDENCE');
  need(body.schema === SCHEMA && body.id === expectedId, 'EVIDENCE', 'Archive schema or identity mismatch');
  identifier(body.id, 'trial identifier', 'EVIDENCE');
  validateTime(body.recordedAt);
  const observedVerdict = assess(body.capture, body.site, body.condition);
  need(canonical(observedVerdict) === canonical(body.verdict), 'EVIDENCE', 'Stored verdict disagrees with observations');
  return body;
}

export function makeCase({ id, site, condition, capture, recordedAt = new Date().toISOString() }) {
  identifier(id, 'trial identifier');
  const body = { schema: SCHEMA, id, site, condition, recordedAt, capture, verdict: assess(capture, site, condition) };
  validateTime(recordedAt);
  return body;
}

export function encodeCase(body) {
  validateBody(body, body.id);
  const text = JSON.stringify({ body, sha256: checksum(body) }, null, 2) + '\n';
  need(Buffer.byteLength(text) <= MAX_BYTES, 'EVIDENCE', 'Trial exceeds archive size budget');
  return text;
}

export function decodeCase(text, expectedId) {
  need(Buffer.byteLength(text) <= MAX_BYTES, 'EVIDENCE', 'Stored trial exceeds archive size budget');
  let envelope;
  try {
    envelope = JSON.parse(text);
  } catch (error) {
    throw new TraceError('EVIDENCE', 'Stored trial is not valid JSON', { cause: error });
  }
  exactKeys(envelope, ['body', 'sha256'], 'archive envelope', 'EVIDENCE');
  need(typeof envelope.sha256 === 'string' && /^[a-f0-9]{64}$/.test(envelope.sha256),
    'EVIDENCE', 'Invalid archive seal');
  const body = validateBody(envelope.body, expectedId);
  need(timingSafeEqual(Buffer.from(envelope.sha256, 'hex'), Buffer.from(checksum(body), 'hex')),
    'EVIDENCE', 'Archive seal did not match trial contents');
  return body;
}

export class Vault {
  constructor(root) {
    need(typeof root === 'string' && root.trim().length > 0, 'INPUT', 'Case directory is required');
    this.root = resolve(root);
  }

  path(id) {
    return join(this.root, identifier(id, 'trial identifier') + CASE_SUFFIX);
  }

  async checkRoot(create = false) {
    if (create) await mkdir(this.root, { recursive: true, mode: 0o700 });
    const info = await lstat(this.root);
    need(info.isDirectory() && !info.isSymbolicLink(), 'STORAGE', 'Case path must be a directory');
  }

  async insert(body) {
    const destination = this.path(body.id);
    const text = encodeCase(body);
    const temp = join(this.root, '.pending-' + randomUUID());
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
        if (error.code === 'EEXIST') throw new TraceError('CONFLICT', 'Trial already archived: ' + body.id);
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
      throw contextualError('STORAGE', 'Could not archive ' + body.id, error);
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
        need(info.isFile() && info.size <= MAX_BYTES, 'EVIDENCE', 'Trial is not a bounded regular file');
        const data = Buffer.alloc(info.size + 1);
        let offset = 0;
        while (offset < data.length) {
          const { bytesRead } = await file.read(data, offset, data.length - offset);
          if (bytesRead === 0) break;
          offset += bytesRead;
        }
        need(offset === info.size, 'EVIDENCE', 'Trial length changed during read');
        return decodeCase(new TextDecoder('utf-8', { fatal: true }).decode(data.subarray(0, offset)), id);
      } finally {
        await file.close();
      }
    } catch (error) {
      if (error.code === 'ENOENT') throw new TraceError('NOT_FOUND', 'Trial not found: ' + id);
      throw contextualError('STORAGE', 'Could not read ' + id, error);
    }
  }

  async list({ after = '', limit = 100 } = {}) {
    if (after) identifier(after, 'cursor');
    whole(limit, 1, 100, 'list limit');
    let entries;
    try {
      await this.checkRoot();
      entries = await readdir(this.root, { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOENT') return { items: [], next: null };
      throw contextualError('STORAGE', 'Could not list cases', error);
    }
    const visible = entries
      .filter(({ name }) => /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}\.json$/.test(name))
      .map(({ name }) => name.slice(0, -CASE_SUFFIX.length))
      .filter((id) => id > after)
      .sort();
    const ids = visible.slice(0, limit);
    const items = [];
    for (const id of ids) {
      try {
        const { site, condition, recordedAt, verdict } = await this.get(id);
        items.push({ id, site, condition, recordedAt, outcome: verdict.outcome });
      } catch (error) {
        items.push({ id, unreadable: error.code ?? 'STORAGE' });
      }
    }
    return { items, next: visible.length > limit ? ids.at(-1) : null };
  }
}
