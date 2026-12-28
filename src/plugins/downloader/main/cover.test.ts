import { expect, test } from '@playwright/test';

import { getOptionalCover } from './cover';

test('keeps the artwork when loading succeeds', async () => {
  const image = Buffer.from('image');
  const cover = await getOptionalCover('cover.png', async (url) =>
    url === 'cover.png' ? image : null,
  );
  expect(cover).toBe(image);
});

test('skips the request when the artwork URL is missing', async () => {
  let calls = 0;
  const load = async () => {
    calls++;
    return null;
  };
  for (const url of [undefined, null, '']) {
    expect(await getOptionalCover(url, load)).toBeNull();
  }
  expect(calls).toBe(0);
});

test('omits artwork when the image request fails', async () => {
  const cover = await getOptionalCover('cover.png', async () => {
    throw new Error('net::ERR_FAILED');
  });
  expect(cover).toBeNull();
});
