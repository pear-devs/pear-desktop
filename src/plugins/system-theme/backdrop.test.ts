import { expect, test } from '@playwright/test';

import { backdropLuminance, luminance, wantsLightText } from './backdrop';

/** A BGRA bitmap, one grey value per pixel. */
const bitmap = (greys: number[]) =>
  new Uint8Array(greys.flatMap((v) => [v, v, v, 255]));

test('luminance runs from black to white', () => {
  expect(luminance(0, 0, 0)).toBe(0);
  expect(luminance(255, 255, 255)).toBeCloseTo(1);
});

test('dark photos get light text, bright photos dark text', () => {
  expect(wantsLightText(luminance(30, 30, 30), false)).toBe(true);
  expect(wantsLightText(luminance(220, 220, 220), true)).toBe(false);
});

test('text right at the switch point keeps its colour', () => {
  const edge = luminance(118, 118, 118);
  expect(wantsLightText(edge, true)).toBe(true);
  expect(wantsLightText(edge, false)).toBe(false);
});

test('the text itself is not read as backdrop', () => {
  // A bright backdrop with a lot of near-black text on it.
  const pixels = bitmap([240, 240, 240, 15, 15, 15, 20]);
  expect(backdropLuminance(pixels, { width: 7 })).toBeLessThan(0.1);
  expect(
    backdropLuminance(pixels, { width: 7, ignore: [15, 15, 15] }),
  ).toBeCloseTo(luminance(240, 240, 240));
});

test('opaque controls in the box are skipped', () => {
  // 4×1: a dark backdrop, then a white pill button over the right half.
  const pixels = bitmap([20, 20, 255, 255]);
  expect(
    backdropLuminance(pixels, {
      width: 4,
      holes: [{ x: 2, y: 0, width: 2, height: 1 }],
    }),
  ).toBeCloseTo(luminance(20, 20, 20));
});

test('an empty capture measures nothing', () => {
  expect(backdropLuminance(new Uint8Array(), { width: 0 })).toBeNull();
});
