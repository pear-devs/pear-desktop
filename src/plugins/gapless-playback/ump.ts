// Only the active player's supported WebM/Opus preload is observed. Unknown
// response formats are left to YouTube Music's normal playback path.
export const MAX_PREFIX_BYTES = 360_000;
// Two high-bitrate ten-second SABR segments may exceed the Range budget.
export const MAX_SABR_BYTES = 512_000;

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
  private headers = new Map<number, MediaRange>();
  private decoder = new TextDecoder();
  private field = new Uint8Array(5);
  private fieldBytes = 0;
  private type: number | undefined;
  private length: number | undefined;
  private remaining = 0;
  private payload: Uint8Array<ArrayBuffer> | undefined;
  private payloadAt = 0;
  private headerId: number | undefined;
  private media: MediaRange | undefined;
  private videoId: string;
  private onRange: (range: MediaRange) => void;

  private endLimit: number;
  constructor(
    videoId: string,
    onRange: (range: MediaRange) => void,
    sabr = false,
  ) {
    this.endLimit = sabr ? MAX_SABR_BYTES : MAX_PREFIX_BYTES;
    this.videoId = videoId;
    this.onRange = onRange;
  }

  private acceptHeader(bytes: Uint8Array) {
    const fields = proto(bytes);
    const id = fields.get(2),
      format = fields.get(13);
    const itag =
      fields.get(3) ??
      (format instanceof Uint8Array ? proto(format).get(1) : undefined);
    const headerId = fields.get(1),
      byteStart = fields.get(6);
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
      return;
    if (this.headers.size >= 64) throw new Error('Too many preload headers');
    this.headers.set(headerId, { itag, byteStart, chunks: [], size: 0 });
  }

  private begin(size: number) {
    this.length = size;
    this.remaining = size;
    this.payloadAt = 0;
    this.headerId = undefined;
    this.media = undefined;
    this.payload = undefined;
    if (this.type === 20) {
      // Metadata is small. An unparsed oversized header could reuse an old ID.
      if (size > 64 * 1024) this.headers.clear();
      else this.payload = new Uint8Array(size);
    }
  }

  private selectMedia(id: number) {
    const header = this.headers.get(id),
      size = this.length! - 1;
    if (!header || size <= 0) return;
    if (
      header.size + size > MAX_PREFIX_BYTES ||
      header.byteStart + header.size + size > this.endLimit ||
      header.chunks.length >= 256
    ) {
      // A dropped middle payload must invalidate the whole contiguous range.
      this.headers.delete(id);
      return;
    }
    this.media = header;
    this.payload = new Uint8Array(size);
  }

  private finish() {
    if (this.type === 20 && this.payload) this.acceptHeader(this.payload);
    else if (this.type === 21 && this.media && this.payload) {
      this.media.chunks.push(this.payload);
      this.media.size += this.payload.length;
    } else if (this.type === 22 && this.headerId !== undefined) {
      const header = this.headers.get(this.headerId);
      this.headers.delete(this.headerId);
      if (header?.size) this.onRange(header);
    }
    this.type = undefined;
    this.length = undefined;
    this.payload = undefined;
    this.media = undefined;
  }

  feed(chunk: Uint8Array) {
    if (chunk.length > 12 * 1024 * 1024)
      throw new Error('Preload capture limit');
    let at = 0;
    while (at < chunk.length) {
      if (this.type === undefined || this.length === undefined) {
        this.field[this.fieldBytes++] = chunk[at++];
        const value = uint(this.field.subarray(0, this.fieldBytes), 0, true);
        if (!value) continue;
        this.fieldBytes = 0;
        if (this.type === undefined) this.type = value[0];
        else {
          this.begin(value[0]);
          if (!this.remaining) this.finish();
        }
        continue;
      }
      if (
        (this.type === 21 || this.type === 22) &&
        this.headerId === undefined
      ) {
        this.headerId = chunk[at++];
        this.remaining--;
        if (this.type === 21) this.selectMedia(this.headerId);
        if (!this.remaining) {
          this.finish();
          continue;
        }
      }
      const count = Math.min(this.remaining, chunk.length - at);
      if (this.payload) {
        this.payload.set(chunk.subarray(at, at + count), this.payloadAt);
        this.payloadAt += count;
      }
      at += count;
      this.remaining -= count;
      if (!this.remaining) this.finish();
    }
  }
}
