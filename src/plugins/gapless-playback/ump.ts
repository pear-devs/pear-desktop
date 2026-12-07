// Only the active player's supported WebM/Opus preload is observed. Unknown
// response formats are left to YouTube Music's normal playback path.
export const MAX_PREFIX_BYTES = 360_000;

export interface MediaRange {
  itag: number;
  byteStart: number;
  chunks: Uint8Array<ArrayBuffer>[];
  size: number;
}

function uint(
  bytes: Uint8Array,
  at: number,
  ump: boolean,
): [number, number] | null {
  if (at >= bytes.length) return null;
  const first = bytes[at];
  if (ump) {
    const n =
      first < 128 ? 1 : first < 192 ? 2 : first < 224 ? 3 : first < 240 ? 4 : 5;
    if (at + n > bytes.length) return null;
    if (n === 1) return [first, at + 1];
    if (n === 5) {
      return [
        new DataView(bytes.buffer, bytes.byteOffset + at + 1, 4).getUint32(
          0,
          true,
        ),
        at + n,
      ];
    }
    const shift = 8 - n;
    let value = first & ((1 << shift) - 1);
    for (let i = 1; i < n; i++) {
      const extraShift = 8 * (i - 1);
      const weight = 2 ** (shift + extraShift);
      value += bytes[at + i] * weight;
    }
    return [value, at + n];
  }
  let value = 0;
  for (let i = 0; i < 10 && at + i < bytes.length; i++) {
    const byte = bytes[at + i];
    const weight = 2 ** (7 * i);
    value += (byte & 127) * weight;
    if (byte < 128) return [value, at + i + 1];
  }
  return null;
}

function proto(bytes: Uint8Array) {
  const fields = new Map<number, number | Uint8Array>();
  let at = 0;
  while (at < bytes.length) {
    const tag = uint(bytes, at, false);
    if (!tag) break;
    const [key, offset] = tag;
    at = offset;
    const wire = key & 7;
    if (wire === 0 || wire === 2) {
      const data = uint(bytes, at, false);
      if (!data) break;
      const [size, start] = data;
      at = start + (wire === 2 ? size : 0);
      if (at > bytes.length) break;
      fields.set(key >> 3, wire === 2 ? bytes.subarray(start, at) : size);
    } else if (wire === 1 || wire === 5) {
      at += wire === 1 ? 8 : 4;
    } else break;
  }
  return fields;
}

export class UmpParser {
  private rest = new Uint8Array();
  private headers = new Map<number, MediaRange>();
  private decoder = new TextDecoder();

  private videoId: string;
  private onRange: (range: MediaRange) => void;

  constructor(videoId: string, onRange: (range: MediaRange) => void) {
    this.videoId = videoId;
    this.onRange = onRange;
  }

  feed(chunk: Uint8Array) {
    if (this.rest.length + chunk.length > 12 * 1024 * 1024)
      throw new Error('Preload capture limit');
    const data = new Uint8Array(this.rest.length + chunk.length);
    data.set(this.rest);
    data.set(chunk, this.rest.length);
    let offset = 0;
    while (offset < data.length) {
      const part = uint(data, offset, true);
      const length = part && uint(data, part[1], true);
      if (!length || length[1] + length[0] > data.length) break;
      const [type] = part;
      const [size, start] = length;
      const end = start + size;
      offset = end;
      if (type === 20) {
        const fields = proto(data.subarray(start, end));
        const id = fields.get(2),
          format = fields.get(13);
        const itag =
          fields.get(3) ??
          (format instanceof Uint8Array ? proto(format).get(1) : undefined);
        const headerId = fields.get(1),
          byteStart = fields.get(6);
        // A header ID can be reused for another track/format. Never append its
        // bytes to an older accepted header if the new header is unsupported.
        if (typeof headerId === 'number') this.headers.delete(headerId);
        if (
          typeof itag !== 'number' ||
          ![249, 250, 251].includes(itag) ||
          !(id instanceof Uint8Array) ||
          this.decoder.decode(id) !== this.videoId ||
          typeof headerId !== 'number' ||
          typeof byteStart !== 'number' ||
          !Number.isSafeInteger(byteStart) ||
          byteStart < 0 ||
          byteStart > MAX_PREFIX_BYTES
        )
          continue;
        if (this.headers.size >= 64)
          throw new Error('Too many preload headers');
        this.headers.set(headerId, { itag, byteStart, chunks: [], size: 0 });
      } else if (type === 21 && size > 1) {
        const header = this.headers.get(data[start]);
        if (header && header.size + size - 1 <= MAX_PREFIX_BYTES) {
          header.chunks.push(data.slice(start + 1, end));
          header.size += size - 1;
        }
      } else if (type === 22 && size) {
        const header = this.headers.get(data[start]);
        if (header?.size) this.onRange(header);
        this.headers.delete(data[start]);
      }
    }
    this.rest = data.slice(offset);
  }
}
