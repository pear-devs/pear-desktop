import { test, expect } from '@playwright/test';

import {
  UmpParser,
  MAX_PREFIX_BYTES,
  type MediaRange,
} from '../src/plugins/gapless-playback/ump';
import {
  downsample,
  matchWaveform,
} from '../src/plugins/gapless-playback/waveform';

import { concat, frame, mediaHeader } from './fixtures/gapless-ump';

test('UMP framing accepts fragmented supported audio for the expected track only', () => {
  const ranges: MediaRange[] = [];
  const parser = new UmpParser('next', (range) => ranges.push(range));
  const data = concat(
    mediaHeader('other'),
    frame(21, [1, 8]),
    frame(22, [1]),
    mediaHeader('next'),
    frame(21, [1, 26, 69, 223, 163]),
    frame(22, [1]),
  );
  for (const byte of data) parser.feed(new Uint8Array([byte]));
  expect(ranges).toHaveLength(1);
  expect(ranges[0].byteStart).toBe(0);
  expect([...ranges[0].chunks[0]]).toEqual([26, 69, 223, 163]);
});

test('reused header IDs cannot attach another track or format to accepted audio', () => {
  const ranges: MediaRange[] = [];
  const parser = new UmpParser('next', (range) => ranges.push(range));
  parser.feed(
    concat(
      mediaHeader('next'),
      mediaHeader('other'),
      frame(21, [1, 8]),
      frame(22, [1]),
    ),
  );
  parser.feed(
    concat(
      mediaHeader('next'),
      mediaHeader('next', 0, 140),
      frame(21, [1, 8]),
      frame(22, [1]),
    ),
  );
  expect(ranges).toHaveLength(0);
});

test('extended frame lengths, range offsets and size limits are enforced', () => {
  const ranges: MediaRange[] = [];
  const parser = new UmpParser('next', (range) => ranges.push(range));
  parser.feed(
    concat(
      mediaHeader('next', 4096),
      frame(21, new Uint8Array(8193).fill(1)),
      frame(22, [1]),
    ),
  );
  expect(ranges[0].byteStart).toBe(4096);
  expect(ranges[0].size).toBe(8192);
  parser.feed(
    concat(
      mediaHeader('next'),
      frame(21, new Uint8Array(MAX_PREFIX_BYTES + 2).fill(1)),
      frame(22, [1]),
    ),
  );
  expect(ranges).toHaveLength(1);
  expect(() => parser.feed(new Uint8Array(12 * 1024 * 1024 + 1))).toThrow(
    'capture limit',
  );
});

test('waveform matching measures a known offset and rejects silence', () => {
  const rate = 6000;
  const reference = new Float32Array(rate * 8);
  let seed = 23;
  for (let i = 0; i < reference.length; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    reference[i] = (seed / 0xffffffff - 0.5) * 0.35;
  }
  const a = matchWaveform(reference, reference.slice(36000, 36256), 6.4, rate);
  const b = matchWaveform(reference, reference.slice(36060, 36316), 6.4, rate);
  expect(a?.quality).toBeGreaterThan(0.99);
  expect(b?.quality).toBeGreaterThan(0.99);
  expect((b!.at - a!.at) / rate).toBeCloseTo(0.01, 6);
  expect(
    matchWaveform(reference, new Float32Array(256), 6.4, rate),
  ).toBeUndefined();
  expect([...downsample(new Float32Array([1, 3, 5, 7]), 2)]).toEqual([2, 6]);
});
