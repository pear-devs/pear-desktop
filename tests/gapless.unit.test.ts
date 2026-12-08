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

import { concat, frame, mediaHeader, umpUint } from './fixtures/gapless-ump';
import { consumeMediaBody } from '../src/plugins/gapless-playback/stream';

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

test('an oversized middle payload invalidates the range, while an exact limit is accepted', () => {
  const ranges: MediaRange[] = [];
  const parser = new UmpParser('next', (range) => ranges.push(range));
  parser.feed(
    concat(
      mediaHeader('next'),
      frame(21, new Uint8Array(100001).fill(1)),
      frame(21, new Uint8Array(300001).fill(1)),
      frame(21, new Uint8Array(1001).fill(1)),
      frame(22, [1]),
    ),
  );
  expect(ranges).toHaveLength(0);
  parser.feed(
    concat(
      mediaHeader('next'),
      frame(21, new Uint8Array(100001).fill(1)),
      frame(21, new Uint8Array(260001).fill(1)),
      frame(22, [1]),
    ),
  );
  expect(ranges.map((range) => range.size)).toEqual([MAX_PREFIX_BYTES]);
});

test('large unknown fragmented frames are skipped without repeatedly copying their pending bytes', () => {
  const ranges: MediaRange[] = [];
  const parser = new UmpParser('next', (range) => ranges.push(range));
  const set = Uint8Array.prototype.set,
    slice = Uint8Array.prototype.slice;
  let copied = 0;
  try {
    Uint8Array.prototype.set = function (
      array: ArrayLike<number>,
      offset?: number,
    ) {
      copied += array.length;
      set.call(this, array, offset);
    };
    Uint8Array.prototype.slice = function (start?: number, end?: number) {
      const result = slice.call(this, start, end);
      copied += result.length;
      return result;
    };
    const size = 8 * 1024 * 1024;
    parser.feed(new Uint8Array([...umpUint(99), ...umpUint(size)]));
    const chunk = new Uint8Array(16 * 1024);
    for (let n = 0; n < size; n += chunk.length) parser.feed(chunk);
  } finally {
    Uint8Array.prototype.set = set;
    Uint8Array.prototype.slice = slice;
  }
  expect(copied).toBeLessThan(1024);
  parser.feed(concat(mediaHeader('next'), frame(21, [1, 8]), frame(22, [1])));
  expect(ranges.map((range) => range.size)).toEqual([1]);
});

test('waveform search finds off-grid impulses and rejects periodic competing peaks', () => {
  const reference = new Float32Array(48000);
  reference[36129] = 1;
  expect(
    matchWaveform(reference, reference.slice(36000, 36256), 6.4, 6000)?.at,
  ).toBe(36000);
  expect(
    matchWaveform(reference, reference.slice(36001, 36257), 6.4, 6000)?.at,
  ).toBe(36001);
  const periodic = Float32Array.from(
    { length: 48000 },
    (_, i) => Math.sin(i % 60) + Math.cos((i % 60) * 0.43),
  );
  expect(
    matchWaveform(periodic, periodic.slice(36000, 36256), 6.4, 6000),
  ).toBeUndefined();
  expect(
    matchWaveform(periodic, periodic.slice(36060, 36316), 6.4, 6000),
  ).toBeUndefined();
});

test('owned continuation reading stops at completion, cancels the body, and never clones it', async () => {
  let cancelled = false,
    complete = false,
    clones = 0;
  const response = new Response(
    new ReadableStream({
      pull(controller) {
        controller.enqueue(new Uint8Array(100));
      },
      cancel() {
        cancelled = true;
      },
    }),
  );
  response.clone = () => {
    clones++;
    throw new Error('Owned body must not be cloned');
  };
  const readers = new Set<ReadableStreamDefaultReader<Uint8Array>>();
  const bytes = await consumeMediaBody(
    response,
    true,
    1000,
    () => {
      complete = true;
    },
    () => complete,
    readers,
  );
  expect(bytes).toBe(100);
  expect(cancelled).toBe(true);
  expect(clones).toBe(0);
  expect(readers.size).toBe(0);
});

test('owned reading cannot exceed its wire budget even if the server returns oversized chunks', async () => {
  let consumed = 0,
    cancelled = false;
  const response = new Response(
    new ReadableStream({
      pull(controller) {
        controller.enqueue(new Uint8Array(2000));
      },
      cancel() {
        cancelled = true;
      },
    }),
  );
  const bytes = await consumeMediaBody(
    response,
    true,
    123,
    (chunk) => {
      consumed += chunk.length;
    },
    () => false,
    new Set(),
  );
  expect(bytes).toBe(123);
  expect(consumed).toBe(123);
  expect(cancelled).toBe(true);
});

test('initial preload observation leaves the complete original response readable by the player', async () => {
  const response = new Response(new Uint8Array([1, 2, 3, 4, 5, 6]));
  let consumed = 0;
  await consumeMediaBody(
    response,
    false,
    2,
    (chunk) => {
      consumed += chunk.length;
    },
    () => false,
    new Set(),
  );
  expect(consumed).toBe(2);
  expect(response.bodyUsed).toBe(false);
  expect([...new Uint8Array(await response.arrayBuffer())]).toEqual([
    1, 2, 3, 4, 5, 6,
  ]);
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
