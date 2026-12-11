import { createMemo, runWithOwner } from 'solid-js';
import { createStore } from 'solid-js/store';

import { getSongInfo } from '@/providers/song-info-front';

import { config } from './config';
import { reactiveOwner } from './reactive-root';

import {
  getEnabledProviders,
  type ProviderName,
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

const cloneProviderState = (state: ProviderState): ProviderState => ({
  state: state.state,
  data: state.data
    ? {
        ...state.data,
        artists: [...state.data.artists],
        lines: state.data.lines?.map((line) => ({ ...line })),
      }
    : null,
  error: state.error,
});

const cloneSearchCacheData = (data: SearchCacheData): SearchCacheData => {
  const cloned = {} as SearchCacheData;
  for (const name of providerNames) {
    cloned[name] = cloneProviderState(data[name]);
  }
  return cloned;
};

export const [lyricsStore, setLyricsStore] = createStore<LyricsStore>({
  provider: providerNames[0],
  lyrics: initialData(),
  get current(): ProviderState {
    return this.lyrics[this.provider];
  },
});

export const activeProviderNames = runWithOwner(reactiveOwner, () =>
  createMemo(() => getEnabledProviders(config())),
)!;

export const currentLyrics = runWithOwner(reactiveOwner, () =>
  createMemo((): ProviderState | null => {
    const enabled = activeProviderNames();
    if (enabled.length === 0) return null;

    const provider = lyricsStore.provider;
    if (!enabled.includes(provider)) {
      return lyricsStore.lyrics[enabled[0]];
    }

    return lyricsStore.lyrics[provider];
  }),
)!;

type VideoId = string;

type SearchCacheData = Record<ProviderName, ProviderState>;
interface SearchCache {
  fetched: Set<ProviderName>;
  data: SearchCacheData;
}

// TODO: Maybe use localStorage for the cache.
const searchCache = new Map<VideoId, SearchCache>();
let lastSongInfo: SongInfo | null = null;

export const fetchLyrics = (info: SongInfo) => {
  lastSongInfo = info;

  const enabled = getEnabledProviders(config());
  let cache = searchCache.get(info.videoId);
  if (!cache) {
    cache = {
      fetched: new Set<ProviderName>(),
      data: initialData(),
    };
    searchCache.set(info.videoId, cache);
  }

  const providersToFetch = enabled.filter((name) => !cache.fetched.has(name));

  for (const providerName of providersToFetch) {
    cache.fetched.add(providerName);
    cache.data[providerName] = { state: 'fetching', data: null, error: null };
  }

  if (getSongInfo().videoId === info.videoId) {
    setLyricsStore('lyrics', () => cloneSearchCacheData(cache.data));
  }

  if (providersToFetch.length === 0) {
    return;
  }

  for (const providerName of providersToFetch) {
    const provider: LyricProvider = providers[providerName];
    const pCache = cache.data[providerName];

    provider
      .search(info)
      .then((res) => {
        pCache.state = 'done';
        pCache.data = res;
        pCache.error = null;

        if (getSongInfo().videoId === info.videoId) {
          setLyricsStore('lyrics', (old) => ({
            ...old,
            [providerName]: cloneProviderState(pCache),
          }));
        }
      })
      .catch((error: Error) => {
        pCache.state = 'error';
        pCache.data = null;
        pCache.error = error;

        console.error(error);

        if (getSongInfo().videoId === info.videoId) {
          setLyricsStore('lyrics', (old) => ({
            ...old,
            [providerName]: cloneProviderState(pCache),
          }));
        }
      });
  }
};

export const syncEnabledProviders = () => {
  if (lastSongInfo) {
    fetchLyrics(lastSongInfo);
  }
};

export const retrySearch = (provider: ProviderName, info: SongInfo) => {
  const cache = searchCache.get(info.videoId);
  if (cache) {
    cache.fetched.add(provider);
    cache.data[provider] = { state: 'fetching', data: null, error: null };
  }

  setLyricsStore('lyrics', (old) => ({
    ...old,
    [provider]: {
      state: 'fetching',
      data: null,
      error: null,
    },
  }));

  providers[provider]
    .search(info)
    .then((res) => {
      const nextState: ProviderState = {
        state: 'done',
        data: res,
        error: null,
      };
      if (cache) {
        cache.data[provider] = nextState;
      }

      if (getSongInfo().videoId === info.videoId) {
        setLyricsStore('lyrics', (old) => ({
          ...old,
          [provider]: cloneProviderState(nextState),
        }));
      }
    })
    .catch((error: Error) => {
      const nextState: ProviderState = {
        state: 'error',
        data: null,
        error,
      };
      if (cache) {
        cache.data[provider] = nextState;
      }

      if (getSongInfo().videoId === info.videoId) {
        setLyricsStore('lyrics', (old) => ({
          ...old,
          [provider]: cloneProviderState(nextState),
        }));
      }
    });
};
