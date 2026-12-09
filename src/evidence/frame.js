import { hex } from '../binary/elf.js';
import { locateProvider, mappingEvidence } from '../binary/maps.js';
import { exactKeys, identifier, need, whole } from '../error.js';

export const FRAME_SIZE = 40;
const MAGIC = 0x544e4556;
const MAX_U64 = 0xffffffffffffffffn;
const ROLES = ['controller', 'quiet', 'fresh'];

export function decodeFrame(bytes) {
  need(Buffer.isBuffer(bytes) && bytes.length === FRAME_SIZE, 'FRAME', 'Invalid commissioning frame width');
  need(bytes.readUInt32LE(0) === MAGIC && bytes.readUInt16LE(4) === 1 &&
    bytes.readUInt16LE(6) === FRAME_SIZE, 'FRAME', 'Unknown commissioning frame envelope');
  const generation = whole(bytes.readUInt32LE(8), 1, 3, 'generation', 'FRAME');
  const ambient = whole(bytes.readInt32LE(12), -500, 800, 'ambient reading', 'FRAME');
  const inlet = whole(bytes.readInt32LE(16), -500, 800, 'inlet reading', 'FRAME');
  const duty = whole(bytes.readInt32LE(20), 0, 100, 'blower duty', 'FRAME');
  const flags = bytes.readUInt32LE(24);
  need((flags & ~7) === 0 && bytes.readUInt32LE(28) === 0, 'FRAME', 'Unsupported commissioning flag bits');
  const pointer = bytes.readBigUInt64LE(32);
  need(pointer !== 0n, 'FRAME', 'Controller did not select a provider');
  return {
    generation,
    ambient,
    inlet,
    duty,
    warmup: (flags & 1) !== 0,
    obstructed: (flags & 2) !== 0,
    claim: (flags & 4) !== 0,
    pointer,
  };
}

export function interpretSample({ bytes, phase, images, frame, entry }) {
  const { pointer, ...readings } = decodeFrame(bytes);
  need(readings.generation === phase, 'FRAME', 'Frame generation disagrees with held checkpoint');
  const provider = locateProvider(images, pointer);
  return {
    phase,
    raw: bytes.toString('hex'),
    frame: { address: hex(frame.address), relative: hex(frame.relative) },
    pointer: hex(pointer),
    provider: { ...provider, relative: hex(provider.relative), entry: entry.toString('hex') },
    readings,
    images: images.map(mappingEvidence),
  };
}

function address(value, field) {
  need(typeof value === 'string' && /^0x(?:0|[1-9a-f][0-9a-f]{0,15})$/.test(value),
    'EVIDENCE', 'Invalid ' + field);
  return BigInt(value);
}

function digest(value, field, shape) {
  need(typeof value === 'string' && shape.test(value), 'EVIDENCE', 'Invalid ' + field);
}

function checkImage(image) {
  exactKeys(image, ['role', 'sha256', 'buildId', 'bias', 'mappings'], 'image evidence', 'EVIDENCE');
  need(ROLES.includes(image.role), 'EVIDENCE', 'Unrecognized image role');
  digest(image.sha256, 'image SHA-256', /^[a-f0-9]{64}$/);
  digest(image.buildId, 'build ID', /^(?:[a-f0-9]{2}){8,64}$/);
  const bias = address(image.bias, 'image bias');
  need(bias % 4096n === 0n, 'EVIDENCE', 'Image bias is not page aligned');
  need(Array.isArray(image.mappings) && image.mappings.length > 0 && image.mappings.length <= 32,
    'EVIDENCE', 'Invalid stored mappings');
  let previousEnd = 0n;
  const mappings = image.mappings.map((map) => {
    exactKeys(map, ['start', 'end', 'offset', 'permissions'], 'mapping evidence', 'EVIDENCE');
    const start = address(map.start, 'mapping start');
    const end = address(map.end, 'mapping end');
    const offset = address(map.offset, 'mapping offset');
    need(start >= previousEnd && start >= bias && end > start && start % 4096n === 0n &&
      end % 4096n === 0n && offset % 4096n === 0n &&
      typeof map.permissions === 'string' && /^[r-][w-][x-][ps]$/.test(map.permissions),
    'EVIDENCE', 'Inconsistent stored address range');
    previousEnd = end;
    return { start, end, permissions: map.permissions };
  });
  need(mappings.some(({ permissions }) => permissions[2] === 'x'), 'EVIDENCE', 'No executable stored map');
  return { bias, mappings };
}

function compatibleReadings(readings, expected) {
  const fields = Object.keys(expected);
  exactKeys(readings, fields, 'sample readings', 'EVIDENCE');
  need(fields.every((field) => readings[field] === expected[field]), 'EVIDENCE', 'Readings disagree with raw frame');
}

export function validateSample(sample, expectedPhase) {
  const handoverTiming = sample.holdAtMs === undefined ? [] : ['holdAtMs', 'observedAtMs'];
  exactKeys(sample, ['phase', 'raw', 'frame', 'pointer', 'provider', 'readings', 'images', ...handoverTiming],
    'phase evidence', 'EVIDENCE');
  need(sample.phase === expectedPhase, 'EVIDENCE', 'Missing or unordered checkpoint evidence');
  digest(sample.raw, 'raw frame', /^[a-f0-9]{80}$/);
  const { pointer, ...readings } = decodeFrame(Buffer.from(sample.raw, 'hex'));
  need(readings.generation === sample.phase && pointer === address(sample.pointer, 'provider pointer'),
    'EVIDENCE', 'Pointer or generation disagrees with raw frame');
  compatibleReadings(sample.readings, readings);
  exactKeys(sample.frame, ['address', 'relative'], 'frame address', 'EVIDENCE');
  const frameAddress = address(sample.frame.address, 'frame address');
  const frameOffset = address(sample.frame.relative, 'frame image address');
  exactKeys(sample.provider, ['role', 'symbol', 'relative', 'buildId', 'entry'], 'provider identity', 'EVIDENCE');
  identifier(sample.provider.symbol, 'provider symbol', 'EVIDENCE');
  const providerOffset = address(sample.provider.relative, 'provider image address');
  digest(sample.provider.entry, 'provider entry bytes', /^(?:[a-f0-9]{2}){1,16}$/);
  const extent = BigInt(sample.provider.entry.length / 2);

  need(Array.isArray(sample.images) && sample.images.length === ROLES.length, 'EVIDENCE', 'Missing image evidence');
  const images = new Map();
  for (const image of sample.images) {
    const checked = checkImage(image);
    need(!images.has(image.role), 'EVIDENCE', 'Duplicate image role');
    images.set(image.role, { ...checked, buildId: image.buildId });
  }
  const executable = sample.images.flatMap(({ role }) =>
    images.get(role).mappings.filter(({ start, end, permissions }) =>
      start <= pointer && pointer + extent <= end && permissions[2] === 'x').map(() => role));
  const selected = images.get(sample.provider.role);
  need(executable.length === 1 && executable[0] === sample.provider.role &&
    selected && pointer === selected.bias + providerOffset &&
    sample.provider.buildId === selected.buildId, 'EVIDENCE', 'Provider attribution disagrees with maps');
  const controller = images.get('controller');
  need(frameAddress === controller.bias + frameOffset && frameAddress + BigInt(FRAME_SIZE) <= MAX_U64,
    'EVIDENCE', 'Frame does not agree with controller load address');
  need(controller.mappings.some(({ start, end, permissions }) =>
    start <= frameAddress && frameAddress + BigInt(FRAME_SIZE) <= end && permissions[1] === 'w'),
  'EVIDENCE', 'Frame has no writable controller-backed mapping in stored evidence');
  return sample;
}
