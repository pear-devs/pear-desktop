import { net } from 'electron';

import { createBackend } from '@/utils';
export const backend = createBackend({
  start(ctx) {
    ctx.ipc.handle(
      'lyrics-translation:translate',
      async (input: string, target: string) => {
        if (typeof input !== 'string' || !input.trim() || input.length > 500)
          return '';
        if (
          typeof target !== 'string' ||
          !/^[A-Za-z]{2,3}(?:-[A-Za-z]{2,8})?$/.test(target)
        )
          throw new Error('Invalid target language');
        const url = new URL(
          'https://translate.googleapis.com/translate_a/single',
        );
        url.search = new URLSearchParams({
          client: 'gtx',
          sl: 'auto',
          tl: target,
          dt: 't',
          q: input,
        }).toString();
        const response = await net.fetch(url.toString(), {
          signal: AbortSignal.timeout(10000),
        });
        if (!response.ok)
          throw new Error(`Translation HTTP ${response.status}`);
        const data: unknown = await response.json();
        if (!Array.isArray(data) || !Array.isArray(data[0]))
          throw new Error('Invalid translation response');
        return data[0]
          .map((part: unknown) =>
            Array.isArray(part) && typeof part[0] === 'string' ? part[0] : '',
          )
          .join('');
      },
    );
  },
  stop(ctx) {
    ctx.ipc.removeHandler('lyrics-translation:translate');
  },
});
