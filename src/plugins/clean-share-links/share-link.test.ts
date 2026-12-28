import { test, expect } from '@playwright/test';

import {
  cleanCopyEvent,
  cleanSharedLink,
  enableShareLinkCleaner,
  patchClipboardWriteText,
  stripMusicSubdomain,
  type ClipboardLike,
  type CopyEventLike,
} from './share-link';

const YT = '\u0079\u006f\u0075\u0074\u0075\u0062\u0065';
const MUSIC = `https://music.${YT}.com`;
const PLAIN = `https://${YT}.com`;

// [copied text, expected text when the toggle is on]
const REWRITTEN: [string, string][] = [
  [`${MUSIC}/watch?v=abc123&si=XyZ_-1`, `${PLAIN}/watch?v=abc123&si=XyZ_-1`],
  [
    `${MUSIC}/watch?v=abc123&list=RDAMVMabc123`,
    `${PLAIN}/watch?v=abc123&list=RDAMVMabc123`,
  ],
  [`${MUSIC}/playlist?list=PL123#top`, `${PLAIN}/playlist?list=PL123#top`],
  [`${MUSIC}/channel/UC123`, `${PLAIN}/channel/UC123`],
  [MUSIC, PLAIN],
  [`${MUSIC}/`, `${PLAIN}/`],
  [`${MUSIC}?v=abc123`, `${PLAIN}?v=abc123`],
  [`${MUSIC}#fragment`, `${PLAIN}#fragment`],
  [`${MUSIC}:443/watch?v=abc123`, `${PLAIN}:443/watch?v=abc123`],
  [`http://music.${YT}.com/browse/x`, `http://${YT}.com/browse/x`],
  [
    `HTTPS://MUSIC.${YT.toUpperCase()}.COM/watch?v=ABC`,
    `HTTPS://${YT.toUpperCase()}.COM/watch?v=ABC`,
  ],
  // Only the host changes, even when the rest mentions the music host again
  [`${MUSIC}/search?q=music.${YT}.com`, `${PLAIN}/search?q=music.${YT}.com`],
  [`${MUSIC}/redirect?to=${MUSIC}/x`, `${PLAIN}/redirect?to=${MUSIC}/x`],
  [`${MUSIC}/music.html`, `${PLAIN}/music.html`],
  // The rest of the link is kept byte for byte
  [`${MUSIC}/search?q=%E3%81%82+b%20c`, `${PLAIN}/search?q=%E3%81%82+b%20c`],
  [`${MUSIC}/search?q=\u3042\u{1F3B5}`, `${PLAIN}/search?q=\u3042\u{1F3B5}`],
  [`${MUSIC}/watch?v=a&t=$1$&`, `${PLAIN}/watch?v=a&t=$1$&`],
  // Surrounding whitespace is kept
  [`  ${MUSIC}/watch?v=abc123\r\n`, `  ${PLAIN}/watch?v=abc123\r\n`],
];

const UNTOUCHED: string[] = [
  // Not links
  '',
  '   ',
  'some lyrics',
  'f3a9c1d2-music-together-id',
  'javascript:alert(1)',
  // Other hosts
  `https://www.${YT}.com/watch?v=abc123`,
  `https://${YT}.com/watch?v=abc123`,
  'https://youtu.be/abc123',
  `https://notmusic.${YT}.com/watch?v=abc123`,
  `https://www.music.${YT}.com/watch?v=abc123`,
  `https://music.music.${YT}.com/watch?v=abc123`,
  `https://music.${YT}.co/watch?v=abc123`,
  `https://music.${YT}-nocookie.com/watch?v=abc123`,
  'https://music.example.org/watch?v=abc123',
  // Lookalikes
  `https://music.${YT}.com.example.org/watch?v=abc123`,
  `https://music.${YT}.com@example.org/watch?v=abc123`,
  'https://music.user:secret@example.org/',
  `https://music.${YT}.com./watch?v=abc123`,
  `https://example.org/?next=${MUSIC}/watch?v=abc123`,
  `https://example.org/${MUSIC}/watch?v=abc123`,
  // Not a plain http(s) link to the host
  `music.${YT}.com/watch?v=abc123`,
  `//music.${YT}.com/watch?v=abc123`,
  `ftp://music.${YT}.com/file`,
  `intent://music.${YT}.com/watch?v=abc123`,
  `https:/music.${YT}.com/watch?v=abc123`,
  `https://user@music.${YT}.com/watch?v=abc123`,
  `${MUSIC}:99999/watch?v=abc123`,
  `${MUSIC}:port/watch?v=abc123`,
  // More than a single link
  `Listen to this: ${MUSIC}/watch?v=abc123`,
  `${MUSIC}/watch?v=abc123 is great`,
  `${MUSIC}/watch?v=abc123 ${MUSIC}/watch?v=def456`,
  `${MUSIC}/watch?v=abc123\n${MUSIC}/watch?v=def456`,
  `${MUSIC}/watch?v=a\tb`,
  `${MUSIC}/watch?v=a\u00a0b`,
  `<${MUSIC}/watch?v=abc123>`,
  `"${MUSIC}/watch?v=abc123"`,
];

const createClipboard = () => {
  const written: string[] = [];
  const clipboard: ClipboardLike & { written: string[] } = {
    written,
    writeText: (text) => {
      written.push(text);
      return Promise.resolve();
    },
  };
  return clipboard;
};

type FakeCopyEvent = CopyEventLike & { selection: string };

const createCopyEvent = (selection = '', prevented = false, data = '') => {
  const state = { prevented, data };
  const event: FakeCopyEvent = {
    selection,
    get defaultPrevented() {
      return state.prevented;
    },
    clipboardData: {
      getData: () => state.data,
      setData: (_, value) => {
        state.data = value;
      },
    },
    preventDefault: () => {
      state.prevented = true;
    },
  };
  return { event, state };
};

// Stands in for the page the plugin's renderer runs in
const createPage = () => {
  const clipboard = createClipboard();
  const originalWriteText = clipboard.writeText;
  const listeners = new Set<(event: FakeCopyEvent) => void>();

  return {
    clipboard,
    originalWriteText,
    listeners,
    enable: () =>
      enableShareLinkCleaner<FakeCopyEvent>({
        clipboard,
        addCopyListener: (listener) => listeners.add(listener),
        removeCopyListener: (listener) => listeners.delete(listener),
        getSelectedText: (event) => event.selection,
      }),
    // What ends up on the clipboard when `selection` is copied
    copy: (selection: string) => {
      const { event, state } = createCopyEvent(selection);
      listeners.forEach((listener) => listener(event));
      return state.prevented ? state.data : selection;
    },
  };
};

test.describe('enabled', () => {
  test('strips "music." from links to the music host', () => {
    for (const [link, expected] of REWRITTEN) {
      expect(cleanSharedLink(link, true), link).toBe(expected);
      expect(stripMusicSubdomain(link), link).toBe(expected);
    }
  });

  test('leaves everything that is not a single music link alone', () => {
    for (const text of UNTOUCHED) {
      expect(cleanSharedLink(text, true), text).toBe(text);
    }
  });

  test('does not rewrite a cleaned link again', () => {
    for (const [, expected] of REWRITTEN) {
      expect(cleanSharedLink(expected, true), expected).toBe(expected);
    }
  });

  test('cleans links written through clipboard.writeText', async () => {
    const clipboard = createClipboard();
    patchClipboardWriteText(clipboard);

    await clipboard.writeText(`${MUSIC}/watch?v=abc123`);
    await clipboard.writeText('not a link');

    expect(clipboard.written).toStrictEqual([
      `${PLAIN}/watch?v=abc123`,
      'not a link',
    ]);
  });

  test('cleans a selected link on copy', () => {
    const { event, state } = createCopyEvent();

    expect(cleanCopyEvent(event, () => `${MUSIC}/watch?v=abc123`)).toBe(true);
    expect(state).toStrictEqual({
      prevented: true,
      data: `${PLAIN}/watch?v=abc123`,
    });
  });

  test('cleans a link the page already put on the clipboard', () => {
    const { event, state } = createCopyEvent(
      'unrelated selection',
      true,
      `${MUSIC}/watch?v=abc123`,
    );

    expect(cleanCopyEvent(event, () => event.selection)).toBe(true);
    expect(state.data).toBe(`${PLAIN}/watch?v=abc123`);
  });

  test('does not interfere with copying other text', () => {
    for (const text of UNTOUCHED) {
      const { event, state } = createCopyEvent(text);

      expect(
        cleanCopyEvent(event, () => event.selection),
        text,
      ).toBe(false);
      expect(state, text).toStrictEqual({ prevented: false, data: '' });
    }
  });

  test('ignores copy events without clipboard data', () => {
    const { event, state } = createCopyEvent(`${MUSIC}/watch?v=abc123`);
    event.clipboardData = null;

    expect(cleanCopyEvent(event, () => event.selection)).toBe(false);
    expect(state.prevented).toBe(false);
  });

  test('turning the toggle on cleans both ways of copying', async () => {
    const page = createPage();
    page.enable();

    for (const [link, expected] of REWRITTEN) {
      expect(page.copy(link), link).toBe(expected);
      await page.clipboard.writeText(link);
    }
    for (const text of UNTOUCHED) {
      expect(page.copy(text), text).toBe(text);
      await page.clipboard.writeText(text);
    }

    expect(page.clipboard.written).toStrictEqual([
      ...REWRITTEN.map(([, expected]) => expected),
      ...UNTOUCHED,
    ]);
  });
});

test.describe('disabled', () => {
  test('returns every link unchanged', () => {
    for (const text of [...REWRITTEN.map(([link]) => link), ...UNTOUCHED]) {
      expect(cleanSharedLink(text, false), text).toBe(text);
    }
  });

  test('leaves a page alone when the toggle was never on', async () => {
    const page = createPage();

    expect(page.listeners.size).toBe(0);
    expect(page.clipboard.writeText).toBe(page.originalWriteText);
    for (const [link] of REWRITTEN) {
      expect(page.copy(link), link).toBe(link);
      await page.clipboard.writeText(link);
    }
    expect(page.clipboard.written).toStrictEqual(
      REWRITTEN.map(([link]) => link),
    );
  });

  test('turning the toggle off restores the page', async () => {
    const page = createPage();
    const disable = page.enable();
    expect(page.listeners.size).toBe(1);
    expect(page.clipboard.writeText).not.toBe(page.originalWriteText);

    disable();

    expect(page.listeners.size).toBe(0);
    expect(page.clipboard.writeText).toBe(page.originalWriteText);
    for (const [link] of REWRITTEN) {
      expect(page.copy(link), link).toBe(link);
      await page.clipboard.writeText(link);
    }
    expect(page.clipboard.written).toStrictEqual(
      REWRITTEN.map(([link]) => link),
    );
  });

  test('turning the toggle off twice is harmless', () => {
    const page = createPage();
    const disable = page.enable();

    disable();
    disable();

    expect(page.listeners.size).toBe(0);
    expect(page.clipboard.writeText).toBe(page.originalWriteText);
  });

  test('the toggle can be turned back on', async () => {
    const page = createPage();
    page.enable()();
    const disable = page.enable();

    expect(page.copy(`${MUSIC}/watch?v=abc123`)).toBe(
      `${PLAIN}/watch?v=abc123`,
    );
    await page.clipboard.writeText(`${MUSIC}/watch?v=abc123`);
    disable();
    await page.clipboard.writeText(`${MUSIC}/watch?v=abc123`);

    expect(page.clipboard.written).toStrictEqual([
      `${PLAIN}/watch?v=abc123`,
      `${MUSIC}/watch?v=abc123`,
    ]);
    expect(page.clipboard.writeText).toBe(page.originalWriteText);
  });

  test('passes links through a wrapper that outlived the toggle', async () => {
    const clipboard = createClipboard();
    const restore = patchClipboardWriteText(clipboard);

    const ours = clipboard.writeText;
    clipboard.writeText = (text: string) => ours(text);
    restore();

    await clipboard.writeText(`${MUSIC}/watch?v=abc123`);
    expect(clipboard.written).toStrictEqual([`${MUSIC}/watch?v=abc123`]);
  });
});
