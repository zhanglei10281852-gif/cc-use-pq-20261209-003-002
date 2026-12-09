import { need } from '../error.js';

const PT_LOAD = 1;
const SHT_SYMTAB = 2;
const SHT_STRTAB = 3;
const SHT_NOTE = 7;
const SHT_NOBITS = 8;
const SHT_DYNSYM = 11;
const ELF_MAGIC = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);

function range(bytes, start, size, name) {
  const end = BigInt(bytes.length);
  need(start >= 0n && size >= 0n && start <= end && size <= end - start,
    'ELF', name + ' exceeds image bounds');
  return [Number(start), Number(start + size)];
}

function sectionBytes(bytes, section, name) {
  const [first, last] = range(bytes, section.offset, section.size, name);
  return bytes.subarray(first, last);
}

function elfHeader(bytes) {
  need(Buffer.isBuffer(bytes) && bytes.length >= 64 && bytes.subarray(0, 4).equals(ELF_MAGIC),
    'ELF', 'Missing complete ELF header');
  need(bytes[4] === 2 && bytes[5] === 1 && bytes[6] === 1, 'ELF', 'ELF64 little-endian required');
  const kind = bytes.readUInt16LE(16);
  need((kind === 2 || kind === 3) && bytes.readUInt16LE(18) === 62 && bytes.readUInt32LE(20) === 1,
    'ELF', 'Expected x86-64 executable or shared object');
  need(bytes.readUInt16LE(52) === 64, 'ELF', 'Invalid ELF header size');
  const phWidth = bytes.readUInt16LE(54);
  const phCount = bytes.readUInt16LE(56);
  const shWidth = bytes.readUInt16LE(58);
  const shCount = bytes.readUInt16LE(60);
  const shStrings = bytes.readUInt16LE(62);
  need(phWidth === 56 && phCount > 0 && phCount <= 128, 'ELF', 'Invalid program header table shape');
  need(shWidth === 64 && shCount > 0 && shCount <= 512 && shStrings < shCount,
    'ELF', 'Invalid section header table shape');
  const [phStart] = range(bytes, bytes.readBigUInt64LE(32), BigInt(phCount * phWidth), 'Program headers');
  const [shStart] = range(bytes, bytes.readBigUInt64LE(40), BigInt(shCount * shWidth), 'Section headers');
  return { kind, phStart, phCount, shStart, shCount, shStrings };
}

function loadSegments(bytes, header) {
  const segments = [];
  for (let index = 0; index < header.phCount; index++) {
    const offset = header.phStart + index * 56;
    if (bytes.readUInt32LE(offset) !== PT_LOAD) continue;
    const segment = {
      flags: bytes.readUInt32LE(offset + 4),
      offset: bytes.readBigUInt64LE(offset + 8),
      address: bytes.readBigUInt64LE(offset + 16),
      fileSize: bytes.readBigUInt64LE(offset + 32),
      memorySize: bytes.readBigUInt64LE(offset + 40),
      alignment: bytes.readBigUInt64LE(offset + 48),
    };
    range(bytes, segment.offset, segment.fileSize, 'Load segment bytes');
    need(segment.memorySize >= segment.fileSize && segment.memorySize > 0n &&
      segment.address + segment.memorySize <= 1n << 64n, 'ELF', 'Invalid load segment sizes');
    const alignment = segment.alignment;
    need(alignment === 0n || ((alignment & (alignment - 1n)) === 0n &&
      segment.offset % alignment === segment.address % alignment), 'ELF', 'Invalid load alignment');
    segments.push(segment);
  }
  need(segments.some(({ flags }) => flags & 1), 'ELF', 'Image has no executable load segment');
  return segments;
}

function sectionHeaders(bytes, header) {
  const sections = [];
  for (let index = 0; index < header.shCount; index++) {
    const offset = header.shStart + index * 64;
    const section = {
      nameOffset: bytes.readUInt32LE(offset),
      kind: bytes.readUInt32LE(offset + 4),
      flags: bytes.readBigUInt64LE(offset + 8),
      address: bytes.readBigUInt64LE(offset + 16),
      offset: bytes.readBigUInt64LE(offset + 24),
      size: bytes.readBigUInt64LE(offset + 32),
      link: bytes.readUInt32LE(offset + 40),
      entrySize: bytes.readBigUInt64LE(offset + 56),
    };
    if (section.kind !== SHT_NOBITS) range(bytes, section.offset, section.size, 'Section bytes');
    sections.push(section);
  }
  const strings = sections[header.shStrings];
  need(strings.kind === SHT_STRTAB, 'ELF', 'Missing section name table');
  const table = sectionBytes(bytes, strings, 'Section names');
  return sections.map((section) => ({ ...section, name: stringAt(table, section.nameOffset) }));
}

function stringAt(table, offset) {
  need(offset < table.length, 'ELF', 'Invalid symbol or section name offset');
  const end = table.indexOf(0, offset);
  need(end !== -1 && end - offset <= 8_192, 'ELF', 'Invalid symbol or section name');
  return table.toString('utf8', offset, end);
}

function buildIdentifier(bytes, sections) {
  const buildIds = new Set();
  for (const section of sections.filter(({ kind }) => kind === SHT_NOTE)) {
    const notes = sectionBytes(bytes, section, 'Notes');
    for (let cursor = 0; cursor < notes.length;) {
      need(notes.length - cursor >= 12, 'ELF', 'Truncated ELF note');
      const nameSize = notes.readUInt32LE(cursor);
      const descSize = notes.readUInt32LE(cursor + 4);
      const kind = notes.readUInt32LE(cursor + 8);
      const nameOffset = cursor + 12;
      const descOffset = nameOffset + Math.ceil(nameSize / 4) * 4;
      cursor = descOffset + Math.ceil(descSize / 4) * 4;
      need(cursor <= notes.length, 'ELF', 'ELF note length exceeds section');
      if (kind !== 3 || notes.toString('latin1', nameOffset, nameOffset + nameSize) !== 'GNU\0') continue;
      need(descSize >= 8 && descSize <= 64, 'ELF', 'Invalid GNU build ID size');
      buildIds.add(notes.toString('hex', descOffset, descOffset + descSize));
    }
  }
  need(buildIds.size === 1, 'ELF', 'Expected one unambiguous GNU build ID');
  return [...buildIds][0];
}

function namedSymbols(bytes, sections) {
  const symbols = new Map();
  for (const table of sections.filter(({ kind }) => kind === SHT_SYMTAB || kind === SHT_DYNSYM)) {
    const strings = sections[table.link];
    need(strings?.kind === SHT_STRTAB, 'ELF', 'Symbol table has no linked string table');
    need(table.entrySize === 24n && table.size % 24n === 0n && table.size <= 24n * 50_000n,
      'ELF', 'Unexpected symbol table size');
    const names = sectionBytes(bytes, strings, 'Symbol names');
    const records = sectionBytes(bytes, table, 'Symbol records');
    for (let offset = 0; offset < records.length; offset += 24) {
      const index = records.readUInt16LE(offset + 6);
      const type = records[offset + 4] & 15;
      if (index === 0 || index >= sections.length || (type !== 1 && type !== 2)) continue;
      const name = stringAt(names, records.readUInt32LE(offset));
      if (!name) continue;
      const address = records.readBigUInt64LE(offset + 8);
      const size = records.readBigUInt64LE(offset + 16);
      const key = [name, type, address, size].join(':');
      symbols.set(key, { name, type: type === 1 ? 'object' : 'function', address, size });
    }
  }
  return [...symbols.values()];
}

export function parseElf(bytes) {
  const header = elfHeader(bytes);
  const segments = loadSegments(bytes, header);
  const sections = sectionHeaders(bytes, header);
  return {
    kind: header.kind === 3 ? 'dynamic' : 'executable',
    segments,
    buildId: buildIdentifier(bytes, sections),
    symbols: namedSymbols(bytes, sections),
  };
}

export function symbolByName(image, name, type) {
  const matches = image.symbols.filter((symbol) => symbol.name === name && symbol.type === type);
  need(matches.length === 1, 'SYMBOL', 'No unique ' + type + ' symbol ' + name);
  return matches[0];
}

export function functionAt(image, address) {
  const matches = image.symbols.filter((symbol) => symbol.type === 'function' && symbol.address === address);
  need(matches.length === 1, 'SYMBOL', 'No unique function entry at image address ' + hex(address));
  return matches[0];
}

export function hex(value) {
  return '0x' + value.toString(16);
}
