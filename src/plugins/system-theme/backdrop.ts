// How dark a photo is behind a piece of text, from a screenshot of that spot.

const linear = (c: number) => {
  c /= 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
};

/** WCAG relative luminance, 0 (black) to 1 (white). */
export const luminance = (r: number, g: number, b: number) =>
  (0.2126 * linear(r)) + (0.7152 * linear(g)) + (0.0722 * linear(b));

// White and #0f0f0f text have the same contrast on this backdrop.
const SWITCH = Math.sqrt(1.05 * (luminance(15, 15, 15) + 0.05)) - 0.05;
// Keeps a choice unless the backdrop is clearly on the other side, so text
// that sits right at the switch point does not flip back and forth.
const MARGIN = 0.04;

type Rect = { x: number; y: number; width: number; height: number };

/**
 * Median luminance of a BGRA bitmap, without what is drawn on top of the
 * backdrop: pixels in `holes` (opaque controls) and pixels close to `ignore`
 * (the text's own colour).
 */
export const backdropLuminance = (
  bgra: Uint8Array,
  {
    width,
    ignore,
    holes = [],
  }: { width: number; ignore?: [number, number, number]; holes?: Rect[] },
): number | null => {
  const all: number[] = [];
  const kept: number[] = [];
  for (let i = 0; i + 3 < bgra.length; i += 4) {
    const px = (i / 4) % width;
    const py = Math.floor(i / 4 / width);
    const covered = holes.some(
      (h) =>
        px + 1 > h.x &&
        px < h.x + h.width &&
        py + 1 > h.y &&
        py < h.y + h.height,
    );
    if (covered) continue;
    const [b, g, r] = [bgra[i], bgra[i + 1], bgra[i + 2]];
    const l = luminance(r, g, b);
    all.push(l);
    const distance = ignore
      ? Math.abs(r - ignore[0]) + Math.abs(g - ignore[1]) + Math.abs(b - ignore[2])
      : Infinity;
    if (distance >= 90) kept.push(l);
  }
  // Mostly text (or nothing left): use every pixel.
  const pool = kept.length >= all.length * 0.2 ? kept : all;
  if (!pool.length) return null;
  pool.sort((x, y) => x - y);
  return pool[Math.floor(pool.length / 2)];
};

/** Whether light text reads better on a backdrop of this luminance. */
export const wantsLightText = (backdrop: number, lightNow: boolean) =>
  backdrop < SWITCH + (lightNow ? MARGIN : -MARGIN);
