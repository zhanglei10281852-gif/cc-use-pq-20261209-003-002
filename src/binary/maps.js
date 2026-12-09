import { need } from '../error.js';
import { functionAt, hex, symbolByName } from './elf.js';

const PAGE = 4096n;
const MAX_ADDRESS = 1n << 64n;
const linePattern = /^([\da-f]+)-([\da-f]+) ([r-][w-][x-][ps]) ([\da-f]+) ([\da-f]+):([\da-f]+) (\d+)(?:\s+(.*))?$/i;

function nativeHex(value, description) {
  need(value.length <= 16, 'MAPS', description + ' exceeds x86-64 address space');
  return BigInt('0x' + value);
}

function decodedPath(value) {
  return (value ?? '').replace(/\\012/g, '\n');
}

export function parseMaps(text) {
  need(typeof text === 'string' && text.length <= 524_288, 'MAPS', 'Process map exceeds evidence budget');
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  need(lines.length > 0 && lines.length <= 4096, 'MAPS', 'Unexpected process map length');
  const maps = [];
  for (const line of lines) {
    const match = linePattern.exec(line);
    need(match, 'MAPS', 'Invalid process mapping row');
    const [, first, last, permissions, position, major, minor, inodeText, pathText] = match;
    const start = nativeHex(first, 'Mapping start');
    const end = nativeHex(last, 'Mapping end');
    const offset = nativeHex(position, 'File offset');
    need(inodeText.length <= 20 && start < end && offset % PAGE === 0n && start % PAGE === 0n &&
      end % PAGE === 0n && (!maps.length || maps.at(-1).end <= start),
    'MAPS', 'Unordered, overlapping or unaligned mappings');
    maps.push({
      start, end, permissions, offset,
      device: [nativeHex(major, 'Device major'), nativeHex(minor, 'Device minor')],
      inode: BigInt(inodeText),
      path: decodedPath(pathText),
    });
  }
  return maps;
}

export function deviceNumbers(device) {
  const major = ((device & 0x00000000000fff00n) >> 8n) | ((device & 0xfffff00000000000n) >> 32n);
  const minor = (device & 0xffn) | ((device & 0x00000ffffff00000n) >> 12n);
  return [major, minor];
}

export function matchesFile(mapping, stat) {
  const [major, minor] = deviceNumbers(stat.dev);
  return mapping.inode !== 0n && mapping.inode === stat.ino &&
    mapping.device[0] === major && mapping.device[1] === minor;
}

function pageDown(value) {
  return value - value % PAGE;
}

function pageUp(value) {
  return pageDown(value + PAGE - 1n);
}

function possibleBiases(mappings, image) {
  const candidates = new Set();
  const codeSegments = image.elf.segments.filter(({ flags, fileSize }) => (flags & 1) && fileSize > 0n);
  for (const mapping of mappings) {
    if (mapping.permissions[2] !== 'x') continue;
    for (const segment of codeSegments) {
      const fileStart = pageDown(segment.offset);
      const fileEnd = pageUp(segment.offset + segment.fileSize);
      if (mapping.offset < fileStart || mapping.offset >= fileEnd) continue;
      const mappedAddress = pageDown(segment.address) + mapping.offset - fileStart;
      const bias = mapping.start - mappedAddress;
      const segmentStart = bias + pageDown(segment.address);
      const segmentEnd = bias + pageUp(segment.address + segment.fileSize);
      if (bias >= 0n && (image.elf.kind !== 'executable' || bias === 0n) &&
          mapping.start >= segmentStart && mapping.end <= segmentEnd) candidates.add(bias);
    }
  }
  return candidates;
}

export function locateImages(maps, artifacts) {
  return artifacts.map((artifact) => {
    const mappings = maps.filter((mapping) => matchesFile(mapping, artifact.stat));
    const biases = possibleBiases(mappings, artifact);
    need(biases.size === 1, 'MAPS', 'Missing or ambiguous load address for ' + artifact.role);
    const [bias] = biases;
    return { ...artifact, bias, mappings };
  });
}

function segmentCovers(image, address, size, flags) {
  const relative = address - image.bias;
  return image.elf.segments.some((segment) =>
    (segment.flags & flags) === flags && relative >= segment.address &&
    relative + size <= segment.address + segment.memorySize);
}

export function coveringMapping(mappings, address, size, permission) {
  need(address >= 0n && size > 0n && address + size <= MAX_ADDRESS, 'MAPS', 'Invalid observation address range');
  const index = 'rwx'.indexOf(permission);
  need(index !== -1, 'MAPS', 'Unknown memory permission');
  const mapping = mappings.find((candidate) => candidate.start <= address &&
    candidate.end >= address + size && candidate.permissions[index] === permission);
  need(mapping, 'MAPS', 'No ' + permission + ' mapping covers ' + hex(address));
  return mapping;
}

export function locateFrame(image, maps, frameSize) {
  const symbol = symbolByName(image.elf, 'live_state', 'object');
  const width = BigInt(frameSize);
  need(symbol.size === width, 'SYMBOL', 'Commissioning frame width disagrees with ELF symbol');
  const address = image.bias + symbol.address;
  need(segmentCovers(image, address, width, 2), 'MAPS', 'Frame is outside the writable controller segment');
  const mapping = coveringMapping(maps, address, width, 'w');
  need(matchesFile(mapping, image.stat),
    'MAPS', 'Frame resides in a different image');
  return { address, relative: symbol.address };
}

export function locateProvider(images, address) {
  const candidates = images.filter((image) => image.mappings.some(({ start, end, permissions }) =>
    start <= address && address < end && permissions[2] === 'x'));
  need(candidates.length === 1, 'SYMBOL', 'Pointer is outside a unique commissioned image: ' + hex(address));
  const [image] = candidates;
  need(segmentCovers(image, address, 1n, 1), 'MAPS', 'Provider pointer is outside executable ELF content');
  const relative = address - image.bias;
  const symbol = functionAt(image.elf, relative);
  return { role: image.role, symbol: symbol.name, relative, buildId: image.elf.buildId };
}

export function mappingEvidence(image) {
  return {
    role: image.role,
    sha256: image.sha256,
    buildId: image.elf.buildId,
    bias: hex(image.bias),
    mappings: image.mappings.map(({ start, end, offset, permissions }) =>
      ({ start: hex(start), end: hex(end), offset: hex(offset), permissions })),
  };
}
