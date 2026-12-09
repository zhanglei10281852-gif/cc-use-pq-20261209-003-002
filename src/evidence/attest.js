import { hex, symbolByName } from '../binary/elf.js';
import { codeAt, parseInventory } from '../binary/inventory.js';

function finding(status, role, expected, observed, phase) {
  const entry = { status, role, expected, observed };
  if (phase !== undefined) entry.phase = phase;
  return entry;
}

function sameContents(recorded, current) {
  return current && recorded.buildId === current.elf.buildId && recorded.sha256 === current.sha256;
}

function mapOffset(provider, artifact, mappings) {
  const pointer = BigInt(provider.relative);
  const { offset, width } = codeAt(artifact, pointer);
  const bias = BigInt(mappings.bias);
  const virtual = bias + pointer;
  const map = mappings.mappings.find((range) => range.permissions[2] === 'x' &&
    BigInt(range.start) <= virtual && virtual + width <= BigInt(range.end));
  if (!map) return null;
  return {
    expected: hex(offset),
    observed: hex(BigInt(map.offset) + virtual - BigInt(map.start)),
  };
}

export function attestCase(body, bench) {
  const inventory = new Map(parseInventory(bench).map((artifact) => [artifact.role, artifact]));
  const findings = [];
  const confirmed = [];
  const opening = body.capture.samples[0];
  for (const recorded of opening.images) {
    const artifact = inventory.get(recorded.role);
    if (!sameContents(recorded, artifact)) {
      findings.push(finding('image-mismatch', recorded.role,
        artifact ? { buildId: artifact.elf.buildId, sha256: artifact.sha256 } : null,
        { buildId: recorded.buildId, sha256: recorded.sha256 }));
    } else {
      confirmed.push(recorded.role);
    }
  }
  for (const sample of body.capture.samples) {
    if (confirmed.includes('controller')) {
      const controller = inventory.get('controller');
      const symbol = symbolByName(controller.elf, 'live_state', 'object');
      if (sample.frame.relative !== hex(symbol.address)) {
        findings.push(finding('frame-offset-mismatch', 'controller', hex(symbol.address),
          sample.frame.relative, sample.phase));
      }
    }
    const { role, symbol, relative, entry } = sample.provider;
    if (!confirmed.includes(role)) continue;
    const artifact = inventory.get(role);
    const expectedSymbol = artifact.elf.symbols.find((candidate) =>
      candidate.type === 'function' && candidate.name === symbol && hex(candidate.address) === relative);
    if (!expectedSymbol) {
      findings.push(finding('symbol-mismatch', role, 'named function at recorded image address',
        { symbol, relative }, sample.phase));
      continue;
    }
    const expectedEntry = codeAt(artifact, expectedSymbol.address).bytes.toString('hex');
    if (expectedEntry !== entry) {
      findings.push(finding('entry-mismatch', role, expectedEntry, entry, sample.phase));
    }
    const attribution = mapOffset(sample.provider, artifact, sample.images.find((image) => image.role === role));
    if (!attribution || attribution.expected !== attribution.observed) {
      findings.push(finding('file-offset-mismatch', role, attribution?.expected ?? null,
        attribution?.observed ?? null, sample.phase));
    }
  }
  return {
    id: body.id,
    grounds: 'commissioned artifact bytes',
    result: findings.length ? 'unconfirmed' : 'confirmed',
    confirmedImages: confirmed.sort(),
    findings,
  };
}
