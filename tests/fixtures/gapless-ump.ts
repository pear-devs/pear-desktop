function varint(value: number): number[] {
  const result: number[] = [];
  do {
    const byte = value & 127;
    value = Math.floor(value / 128);
    result.push(byte | (value ? 128 : 0));
  } while (value);
  return result;
}
export function umpUint(value: number): number[] {
  if (value < 128) return [value];
  for (let n = 2; n <= 4; n++) {
    const shift = 8 - n;
    if (value < 2 ** (shift + 8 * (n - 1))) {
      const result = [
        ((0xff << (9 - n)) & 0xff) | (value & ((1 << shift) - 1)),
      ];
      for (let j = 1; j < n; j++)
        result.push(Math.floor(value / 2 ** (shift + 8 * (j - 1))) & 255);
      return result;
    }
  }
  return [
    240,
    value & 255,
    (value >>> 8) & 255,
    (value >>> 16) & 255,
    (value >>> 24) & 255,
  ];
}
export function frame(type: number, bytes: number[] | Uint8Array) {
  return new Uint8Array([...umpUint(type), ...umpUint(bytes.length), ...bytes]);
}
export function mediaHeader(id: string, start = 0, itag = 251, headerId = 1) {
  const name = new TextEncoder().encode(id);
  return frame(20, [
    ...varint(8),
    ...varint(headerId),
    ...varint(18),
    ...varint(name.length),
    ...name,
    ...varint(24),
    ...varint(itag),
    ...varint(48),
    ...varint(start),
  ]);
}
export function concat(...chunks: Uint8Array[]) {
  return new Uint8Array(chunks.flatMap((x) => [...x]));
}
