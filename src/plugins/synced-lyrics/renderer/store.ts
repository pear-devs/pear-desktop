import { createMemo, runWithOwner } from 'solid-js';
import { createStore } from 'solid-js/store';

import { getSongInfo } from '@/providers/song-info-front';

import { reactiveOwner } from './reactive-root';

import { alignLyricsToTimestamps, hasBrokenSpacing } from '../parsers/align';
import {
  type ProviderName,
  ProviderNames,
  providerNames,
  type ProviderState,
} from '../providers';
import { providers } from '../providers/renderer';

import type { LyricProvider } from '../types';
import type { SongInfo } from '@/providers/song-info';

type LyricsStore = {
  provider: ProviderName;
  current: ProviderState;
  lyrics: Record<ProviderName, ProviderState>;
};

const initialData = () =>
  providerNames.reduce(
    (acc, name) => {
      acc[name] = { state: 'fetching', data: null, error: null };
      return acc;
    },
    {} as LyricsStore['lyrics'],
  );

export const [lyricsStore, setLyricsStore] = createStore<LyricsStore>({
  provider: providerNames[0],
  lyrics: initialData(),
  get current(): ProviderState {
    return this.lyrics[this.provider];
  },
});

export const currentLyrics = runWithOwner(reactiveOwner, () =>
  createMemo(() => {
    const provider = lyricsStore.provider;
    return lyricsStore.lyrics[provider];
  }),
)!;

type VideoId = string;

type SearchCacheData = Record<ProviderName, ProviderState>;
interface SearchCache {
  state: 'loading' | 'done';
  data: SearchCacheData;
}

// TODO: Maybe use localStorage for the cache.
const searchCache = new Map<VideoId, SearchCache>();
export const fetchLyrics = (info: SongInfo) => {
  if (searchCache.has(info.videoId)) {
    const cache = searchCache.get(info.videoId)!;

    if (cache.state === 'loading') {
      setTimeout(() => {
        fetchLyrics(info);
      });
      return;
    }

    if (getSongInfo().videoId === info.videoId) {
      setLyricsStore('lyrics', () => {
        // weird bug with solid-js
        return JSON.parse(JSON.stringify(cache.data)) as typeof cache.data;
      });
    }

    return;
  }

  const cache: SearchCache = {
    state: 'loading',
    data: initialData(),
  };

  searchCache.set(info.videoId, cache);
  if (getSongInfo().videoId === info.videoId) {
    setLyricsStore('lyrics', () => {
      // weird bug with solid-js
      return JSON.parse(JSON.stringify(cache.data)) as typeof cache.data;
    });
  }

  const tasks: Promise<void>[] = [];

  // prettier-ignore
  for (
    const [providerName, provider] of Object.entries(providers) as [
    ProviderName,
    LyricProvider,
  ][]
    ) {
    const pCache = cache.data[providerName];

    tasks.push(
      provider
        .search(info)
        .then((res) => {
          pCache.state = 'done';
          pCache.data = res;

          if (getSongInfo().videoId === info.videoId) {
            setLyricsStore('lyrics', (old) => {
              return {
                ...old,
                [providerName]: {
                  state: 'done',
                  data: res ? { ...res } : null,
                  error: null,
                },
              };
            });
          }
        })
        .catch((error: Error) => {
          pCache.state = 'error';
          pCache.error = error;

          console.error(error);

          if (getSongInfo().videoId === info.videoId) {
            setLyricsStore('lyrics', (old) => {
              return {
                ...old,
                [providerName]: { state: 'error', error, data: null },
              };
            });
          }
        }),
    );
  }

  Promise.allSettled(tasks).then(() => {
    const ytData = cache.data[ProviderNames.YTMusic]?.data;
    const lrcData = cache.data[ProviderNames.LRCLib]?.data;

    if (ytData && !ytData.lines && ytData.lyrics && lrcData?.lines?.length) {
      const aligned = alignLyricsToTimestamps(ytData.lyrics, lrcData.lines);
      if (aligned) {
        ytData.lines = aligned;
        if (getSongInfo().videoId === info.videoId) {
          setLyricsStore('lyrics', (old) => ({
            ...old,
            [ProviderNames.YTMusic]: {
              state: 'done',
              data: { ...ytData },
              error: null,
            },
          }));
        }

        const lrcCombined = lrcData.lines.map((line) => line.text).join(' ');
        if (hasBrokenSpacing(lrcCombined) && !hasBrokenSpacing(ytData.lyrics)) {
          lrcData.lines = aligned.map((line) => ({ ...line }));
          if (getSongInfo().videoId === info.videoId) {
            setLyricsStore('lyrics', (old) => ({
              ...old,
              [ProviderNames.LRCLib]: {
                state: 'done',
                data: { ...lrcData },
                error: null,
              },
            }));
          }
        }
      }
    }

    cache.state = 'done';
    searchCache.set(info.videoId, cache);
  });
};

export const retrySearch = (provider: ProviderName, info: SongInfo) => {
  setLyricsStore('lyrics', (old) => {
    const pCache = {
      state: 'fetching',
      data: null,
      error: null,
    };

    return {
      ...old,
      [provider]: pCache,
    };
  });

  providers[provider]
    .search(info)
    .then((res) => {
      let nextRes = res;
      if (
        provider === ProviderNames.YTMusic &&
        nextRes &&
        !nextRes.lines &&
        nextRes.lyrics
      ) {
        const lrcLines = lyricsStore.lyrics[ProviderNames.LRCLib]?.data?.lines;
        if (lrcLines?.length) {
          const aligned = alignLyricsToTimestamps(nextRes.lyrics, lrcLines);
          if (aligned) {
            nextRes = { ...nextRes, lines: aligned };
          }
        }
      }

      setLyricsStore('lyrics', (old) => {
        return {
          ...old,
          [provider]: { state: 'done', data: nextRes, error: null },
        };
      });
    })
    .catch((error) => {
      setLyricsStore('lyrics', (old) => {
        return {
          ...old,
          [provider]: { state: 'error', data: null, error },
        };
      });
    });
};
