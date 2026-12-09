import assert from 'node:assert/strict';
import { test } from 'node:test';
import { coveringMapping, deviceNumbers, locateFrame, locateImages, locateProvider, mappingEvidence, matchesFile,
  parseMaps } from '../src/binary/maps.js';

const layout = [
  '100000-101000 r--p 00000000 08:17 142 /commissioning/images/quiet.so',
  '101000-102000 r-xp 00001000 08:17 142 /commissioning/images/quiet.so',
  '102000-103000 r--p 00002000 08:17 142 /commissioning/images/quiet.so',
  '103000-104000 r--p 00002000 08:17 142 /commissioning/images/quiet.so',
  '104000-105000 rw-p 00003000 08:17 142 /commissioning/images/quiet.so',
  '105000-106000 rw-p 00000000 00:00 0',
  '201000-202000 r-xp 00001000 00:99 142 /commissioning/images/quiet.so',
  '301000-302000 r-xp 00001000 08:17 144 /commissioning/spares/quiet.so',
].join('\n') + '\n';

function artifact({ role = 'quiet', inode = 142n, device = 0x0817n, mode = 'dynamic', symbols } = {}) {
  return {
    role,
    sha256: 'ab'.repeat(32),
    stat: { ino: inode, dev: device },
    elf: {
      kind: mode,
      buildId: '06'.repeat(20),
      segments: [
        { flags: 5, offset: 0x1000n, address: 0x1000n, fileSize: 0x500n, memorySize: 0x500n },
        { flags: 6, offset: 0x2f00n, address: 0x3f00n, fileSize: 0x200n, memorySize: 0x1400n },
      ],
      symbols: symbols ?? [
        { name: 'active_profile', type: 'function', address: 0x1200n, size: 14n },
        { name: 'live_state', type: 'object', address: 0x4098n, size: 40n },
      ],
    },
  };
}

test('parse /proc address, offsets, escaped linefeeds and unnamed mappings as kernel values', () => {
  const maps = parseMaps(layout.replace('images/quiet.so', 'images/test\\012bay/quiet.so'));
  assert.equal(maps.length, 8);
  assert.equal(maps[0].start, 0x100000n);
  assert.equal(maps[0].path, '/commissioning/images/test\nbay/quiet.so');
  assert.equal(maps[3].offset, maps[2].offset);
  assert.equal(maps[4].permissions, 'rw-p');
  assert.equal(maps[5].path, '');
  assert.equal(maps[5].inode, 0n);
  assert.deepEqual(maps[6].device, [0n, 0x99n]);
  assert.deepEqual(deviceNumbers(0x0817n), [8n, 0x17n]);
  assert.deepEqual(deviceNumbers(0x13a71055589c2n), [0x13589n, 0xa71055c2n]);
});

test('bias comes from executable segment identity even when the path and inode repeat on another device', () => {
  const maps = parseMaps(layout);
  const image = artifact();
  const [located] = locateImages(maps, [image]);
  assert.equal(located.bias, 0x100000n);
  assert.equal(located.mappings.length, 5);
  assert.equal(matchesFile(maps[0], image.stat), true);
  assert.equal(matchesFile(maps[6], image.stat), false);
  assert.equal(matchesFile(maps[7], image.stat), false);
  const evidence = mappingEvidence(located);
  assert.equal(evidence.bias, '0x100000');
  assert.deepEqual(evidence.mappings[1], {
    start: '0x101000', end: '0x102000', offset: '0x1000', permissions: 'r-xp',
  });
});

test('a second actual executable mapping of the same image is ambiguous', () => {
  const additional = '401000-402000 r-xp 00001000 08:17 142 /commissioning/images/quiet.so\n';
  assert.throws(() => locateImages(parseMaps(layout + additional), [artifact()]), { code: 'MAPS' });
  assert.throws(() => locateImages(parseMaps(layout), [artifact({ inode: 99n })]), { code: 'MAPS' });
  assert.throws(() => locateImages(parseMaps(layout), [artifact({ mode: 'executable' })]), { code: 'MAPS' });
});

test('writable frame and executable provider get verified on distinct ranges', () => {
  const maps = parseMaps(layout);
  const images = locateImages(maps, [artifact()]);
  assert.deepEqual(locateFrame(images[0], maps, 40), { address: 0x104098n, relative: 0x4098n });
  assert.equal(locateProvider(images, 0x101200n).symbol, 'active_profile');
  assert.equal(locateProvider(images, 0x101200n).role, 'quiet');
  assert.throws(() => locateProvider(images, 0x101201n), { code: 'SYMBOL' });
  assert.throws(() => locateProvider(images, 0x201200n), { code: 'SYMBOL' });
  assert.throws(() => locateProvider(images, 0x101900n), { code: 'MAPS' });
  assert.throws(() => locateFrame(images[0], maps, 41), { code: 'SYMBOL' });
  assert.throws(() => coveringMapping(maps, 0x104fffn, 2n, 'w'), { code: 'MAPS' });
  assert.throws(() => coveringMapping(maps, 0x104000n, 1n, 'x'), { code: 'MAPS' });
});

test('mapping records have an ordered page-aligned extent and a fixed grammar', () => {
  const cases = [
    '',
    layout.replace('101000-102000', '100000-102000'),
    layout.replace('101000-102000', '101000-102001'),
    layout.replace('00001000', '00001004'),
    layout.replace('r--p', 'r--q'),
    layout.replace('08:17', 'xyz:17'),
    layout.replace(' 142 ', ' -142 '),
    layout.replace('100000', '1110000000000000000'),
    layout + '\n',
    layout.repeat(100_000),
  ];
  for (const value of cases) assert.throws(() => parseMaps(value), { code: 'MAPS' });
});
