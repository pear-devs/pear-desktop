import { net } from 'electron';

import { createBackend } from '@/utils';

const DEFAULT_FETCH_TIMEOUT_MS = 15_000;

const handlers = {
  // Note: This will only be used for Forbidden headers, e.g. User-Agent, Authority, Cookie, etc.
  // See: https://developer.mozilla.org/en-US/docs/Glossary/Forbidden_request_header
  async fetch(
    url: string,
    init?: RequestInit,
  ): Promise<[number, string, Record<string, string>]> {
    const res = await net.fetch(url, {
      ...init,
      signal: init?.signal ?? AbortSignal.timeout(DEFAULT_FETCH_TIMEOUT_MS),
    });
    return [
      res.status,
      await res.text(),
      Object.fromEntries(res.headers.entries()),
    ];
  },
};

export const backend = createBackend({
  start(ctx) {
    ctx.ipc.handle('synced-lyrics:fetch', (url: string, init?: RequestInit) =>
      handlers.fetch(url, init),
    );
  },
  stop(ctx) {
    ctx.ipc.removeHandler('synced-lyrics:fetch');
  },
});
