const MUSIC_HOST = 'music.\u0079\u006f\u0075\u0074\u0075\u0062\u0065.com';
const MUSIC_PREFIX = /^(https?:\/\/)music\./i;

/**
 * Drops the "music." subdomain when `text` is a single link to the music host.
 * Any other text is returned untouched, so non-link clipboard content is safe.
 */
export const stripMusicSubdomain = (text: string): string => {
  const link = text.trim();
  // URL parsing accepts inner whitespace, which would let whole sentences through
  if (!link || /\s/.test(link) || !MUSIC_PREFIX.test(link)) return text;

  const url = URL.parse(link);
  if (url?.hostname !== MUSIC_HOST) return text;

  const start = text.indexOf(link);
  return (
    text.slice(0, start) +
    link.replace(MUSIC_PREFIX, '$1') +
    text.slice(start + link.length)
  );
};

export const cleanSharedLink = (text: string, enabled: boolean): string =>
  enabled ? stripMusicSubdomain(text) : text;

export interface ClipboardLike {
  writeText: (text: string) => Promise<void>;
}

/**
 * Makes `clipboard.writeText` clean shared links.
 * @returns a function that restores the previous behaviour
 */
export const patchClipboardWriteText = (
  clipboard: ClipboardLike,
): (() => void) => {
  const original = clipboard.writeText;
  let active = true;

  const patched = (text: string) =>
    original.call(clipboard, cleanSharedLink(text, active));
  clipboard.writeText = patched;

  return () => {
    // Stays inert if someone else wrapped writeText after us
    active = false;
    if (clipboard.writeText === patched) {
      clipboard.writeText = original;
    }
  };
};

export interface CopyEventLike {
  defaultPrevented: boolean;
  clipboardData: {
    getData: (format: string) => string;
    setData: (format: string, data: string) => void;
  } | null;
  preventDefault: () => void;
}

/**
 * Cleans a shared link that is being copied through a `copy` event.
 * @returns whether the clipboard content was replaced
 */
export const cleanCopyEvent = (
  event: CopyEventLike,
  getSelectedText: () => string,
): boolean => {
  const { clipboardData } = event;
  if (!clipboardData) return false;

  // A prevented event means the page already chose what to copy
  const text = event.defaultPrevented
    ? clipboardData.getData('text/plain')
    : getSelectedText();
  const cleaned = stripMusicSubdomain(text);
  if (cleaned === text) return false;

  clipboardData.setData('text/plain', cleaned);
  event.preventDefault();
  return true;
};

export interface ShareLinkCleanerHost<E extends CopyEventLike> {
  clipboard: ClipboardLike;
  addCopyListener: (listener: (event: E) => void) => void;
  removeCopyListener: (listener: (event: E) => void) => void;
  getSelectedText: (event: E) => string;
}

/**
 * Turns link cleaning on for a page.
 * @returns a function that turns it off again
 */
export const enableShareLinkCleaner = <E extends CopyEventLike>(
  host: ShareLinkCleanerHost<E>,
): (() => void) => {
  const restoreClipboard = patchClipboardWriteText(host.clipboard);
  const copyListener = (event: E) => {
    cleanCopyEvent(event, () => host.getSelectedText(event));
  };
  host.addCopyListener(copyListener);

  return () => {
    restoreClipboard();
    host.removeCopyListener(copyListener);
  };
};
