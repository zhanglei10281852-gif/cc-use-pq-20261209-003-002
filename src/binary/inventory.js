import { functionAt, hex, parseElf, symbolByName } from './elf.js';
import { need } from '../error.js';

const commissionSymbols = {
  controller: [
    { name: 'live_state', type: 'object' },
    { name: 'local_reserve', type: 'function' },
  ],
  fresh: [{ name: 'fresh_profile', type: 'function' }],
  quiet: [{ name: 'quiet_profile', type: 'function' }],
};

export function parseInventory(bench) {
  need(Array.isArray(bench.images) && bench.images.length === Object.keys(commissionSymbols).length,
    'ELF', 'Unexpected commissioning artifact inventory');
  const roles = new Set();
  const inventory = bench.images.map((artifact) => {
    need(Object.hasOwn(commissionSymbols, artifact.role) && !roles.has(artifact.role),
      'ELF', 'Unknown or repeated commissioning image role');
    roles.add(artifact.role);
    const elf = parseElf(artifact.bytes);
    need(elf.kind === 'dynamic', 'ELF', 'Commissioning artifact must be position-independent');
    return { ...artifact, elf };
  });
  need(new Set(inventory.map(({ elf }) => elf.buildId)).size === inventory.length,
    'ELF', 'Two commissioning images share a build identifier');
  return inventory;
}

export function codeAt(artifact, relative) {
  const symbol = functionAt(artifact.elf, relative);
  need(symbol.size > 0n, 'SYMBOL', 'Provider function has no declared extent');
  const width = symbol.size > 16n ? 16n : symbol.size;
  const segment = artifact.elf.segments.find(({ address, fileSize, flags }) =>
    relative >= address && relative + width <= address + fileSize && (flags & 1));
  need(segment, 'SYMBOL', 'Provider entry bytes exceed file-backed executable content');
  const offset = segment.offset + (relative - segment.address);
  const bytes = artifact.bytes.subarray(Number(offset), Number(offset + width));
  need(bytes.length === Number(width), 'SYMBOL', 'Incomplete provider entry bytes');
  return { offset, bytes, width };
}

function segmentDetails(segment) {
  const flags = [
    segment.flags & 4 ? 'r' : '-',
    segment.flags & 2 ? 'w' : '-',
    segment.flags & 1 ? 'x' : '-',
  ];
  return {
    address: hex(segment.address),
    offset: hex(segment.offset),
    fileSize: hex(segment.fileSize),
    memorySize: hex(segment.memorySize),
    permissions: flags.join(''),
  };
}

export function inspectInventory(bench) {
  return {
    architecture: 'x86-64',
    images: parseInventory(bench).map((entry) => {
      const { role, sha256, elf } = entry;
      const symbols = commissionSymbols[role].map(({ name, type }) => {
        const symbol = symbolByName(elf, name, type);
        const detail = {
          name,
          type,
          relative: hex(symbol.address),
          size: hex(symbol.size),
        };
        if (type === 'function') {
          const signature = codeAt(entry, symbol.address);
          detail.entry = { offset: hex(signature.offset), bytes: signature.bytes.toString('hex') };
        }
        return detail;
      });
      return {
        role,
        sha256,
        buildId: elf.buildId,
        kind: elf.kind,
        segments: elf.segments.map(segmentDetails),
        symbols,
      };
    }),
  };
}
