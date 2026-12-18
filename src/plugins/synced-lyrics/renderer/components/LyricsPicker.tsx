/* oxlint-disable @stylistic/no-mixed-operators */
import { IconCheckCircle } from '@mdui/icons/check-circle.js';
import { IconChevronLeft } from '@mdui/icons/chevron-left.js';
import { IconChevronRight } from '@mdui/icons/chevron-right.js';
import { IconError } from '@mdui/icons/error.js';
import { IconStarBorder } from '@mdui/icons/star-border.js';
import { IconStar } from '@mdui/icons/star.js';
import { IconTranslate } from '@mdui/icons/translate.js';
import { IconWarning } from '@mdui/icons/warning.js';
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  Index,
  Match,
  type JSX,
  onCleanup,
  onMount,
  runWithOwner,
  type Setter,
  Show,
  Switch,
} from 'solid-js';
import { Portal } from 'solid-js/web';
import * as z from 'zod';

import { t } from '@/i18n';
import { getSongInfo } from '@/providers/song-info-front';
import { LitElementWrapper } from '@/solit';

import {
  getPreferredLanguage,
  type LyricsLanguage,
  lyricsLanguages,
  setPreferredLanguage,
} from '../../lyrics-language';
import {
  type ProviderName,
  ProviderNames,
  providerNames,
  ProviderNameSchema,
  type ProviderState,
} from '../../providers';
import { _ytAPI } from '../index';
import { reactiveOwner } from '../reactive-root';
import { config } from '../renderer';
import {
  currentLyrics,
  lyricsStore,
  retrySearch,
  setLyricsStore,
  setPickerMenuOpen,
} from '../store';

import type { PlayerAPIEvents } from '@/types/player-api-events';

const LocalStorageSchema = z.object({
  provider: ProviderNameSchema,
});

export const providerIdx = runWithOwner(reactiveOwner, () =>
  createMemo(() => providerNames.indexOf(lyricsStore.provider)),
)!;

const shouldSwitchProvider = (providerData: ProviderState) => {
  if (providerData.state === 'error') return true;
  if (providerData.state === 'fetching') return true;
  return (
    providerData.state === 'done' &&
    !providerData.data?.lines &&
    !providerData.data?.lyrics
  );
};

const providerBias = (p: ProviderName) =>
  (lyricsStore.lyrics[p].state === 'done' ? 1 : -1) +
  (lyricsStore.lyrics[p].data?.lines?.length ? 2 : -1) +
  (lyricsStore.lyrics[p].data?.lines?.length && p === ProviderNames.YTMusic
    ? 1
    : 0) +
  (lyricsStore.lyrics[p].data?.lyrics ? 1 : -1);

const pickBestProvider = () => {
  const preferred = config()?.preferredProvider;
  if (preferred) {
    const data = lyricsStore.lyrics[preferred].data;
    if (Array.isArray(data?.lines) || data?.lyrics) {
      return { provider: preferred, force: true };
    }
  }

  const providers = Array.from(providerNames);
  providers.sort((a, b) => providerBias(b) - providerBias(a));

  return { provider: providers[0], force: false };
};

const [hasManuallySwitchedProvider, setHasManuallySwitchedProvider] =
  createSignal(false);

export const LyricsPicker = (props: {
  setStickRef: Setter<HTMLElement | null>;
}) => {
  // Seeded from the current song, since the picker can mount mid-song (after
  // its videodatachange has already fired)
  const [videoId, setVideoId] = createSignal<string | null>(
    getSongInfo().videoId || null,
  );
  const [starredProvider, setStarredProvider] =
    createSignal<ProviderName | null>(null);

  createEffect(() => {
    const id = videoId();
    if (id === null) {
      setStarredProvider(null);
      return;
    }

    const key = `ytmd-sl-starred-${id}`;
    const value = localStorage.getItem(key);
    if (!value) {
      setStarredProvider(null);
      return;
    }

    const parseResult = LocalStorageSchema.safeParse(JSON.parse(value));
    if (parseResult.success) {
      setLyricsStore('provider', parseResult.data.provider);
      setStarredProvider(parseResult.data.provider);
    } else {
      setStarredProvider(null);
    }
  });

  const [preferredLanguage, setPreferredLanguageSignal] =
    createSignal<LyricsLanguage | null>(null);
  createEffect(() => {
    const id = videoId();
    setPreferredLanguageSignal(id ? getPreferredLanguage(id) : null);
  });

  const lrcLibResult = () => lyricsStore.lyrics[ProviderNames.LRCLib].data;

  // Only worth offering when LRCLib found lyrics in a CJK language
  const showLanguageMenu = () =>
    preferredLanguage() !== null ||
    !!lrcLibResult()?.languages?.some((l) => l !== 'romanized');

  const chooseLanguage = (language: LyricsLanguage | null) => {
    const id = videoId();
    if (id === null || language === preferredLanguage()) return;

    setPreferredLanguage(id, language);
    setPreferredLanguageSignal(language);

    setHasManuallySwitchedProvider(true);
    setLyricsStore('provider', ProviderNames.LRCLib);
    retrySearch(ProviderNames.LRCLib, getSongInfo());
  };

  // The picker clips and transforms its content, so the menu is rendered on
  // the body, positioned under the button (and kept there while the lyrics
  // scroll, since the picker is sticky)
  const [languageMenuAt, setLanguageMenuAt] = createSignal<{
    top: number;
    left: number;
  } | null>(null);

  let languageButton: HTMLElement | null = null;
  const placeLanguageMenu = () => {
    if (!languageButton?.isConnected) {
      setLanguageMenuAt(null);
      return;
    }

    const rect = languageButton.getBoundingClientRect();
    setLanguageMenuAt({ top: rect.bottom + 4, left: rect.left + rect.width / 2 });
  };

  const toggleLanguageMenu = (button: HTMLElement) => {
    if (languageMenuAt()) {
      setLanguageMenuAt(null);
      return;
    }

    languageButton = button;
    placeLanguageMenu();
  };

  const closeLanguageMenu = () => setLanguageMenuAt(null);
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Escape') closeLanguageMenu();
  };

  createEffect(() => {
    if (!languageMenuAt()) return;

    // Deferred so the click that opened the menu doesn't close it
    const timer = setTimeout(() => {
      document.addEventListener('click', closeLanguageMenu);
      document.addEventListener('keydown', onKeyDown);
      window.addEventListener('resize', placeLanguageMenu);
      document.addEventListener('scroll', placeLanguageMenu, true);
    });

    onCleanup(() => {
      clearTimeout(timer);
      document.removeEventListener('click', closeLanguageMenu);
      document.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('resize', placeLanguageMenu);
      document.removeEventListener('scroll', placeLanguageMenu, true);
    });
  });

  createEffect(() => setPickerMenuOpen(languageMenuAt() !== null));
  onCleanup(() => setPickerMenuOpen(false));

  // Close it when the song changes
  createEffect(() => {
    videoId();
    closeLanguageMenu();
  });

  const LanguageMenu = (): JSX.Element => (
    <Show when={languageMenuAt()}>
      {(at) => (
        <Portal mount={document.body}>
          <mdui-menu
            class="lyrics-language-menu"
            selects="single"
            style={{
              'position': 'fixed',
              'top': `${at().top}px`,
              'left': `${at().left}px`,
              'transform': 'translateX(-50%)',
              'z-index': '2200',
            }}
            value={preferredLanguage() ?? 'auto'}
          >
            <mdui-menu-item
              end-text={
                preferredLanguage() === null && lrcLibResult()?.language
                  ? languageLabel(lrcLibResult()!.language!)
                  : undefined
              }
              onClick={() => {
                closeLanguageMenu();
                chooseLanguage(null);
              }}
              value="auto"
            >
              {t('plugins.synced-lyrics.lyrics-language.auto')}
            </mdui-menu-item>
            <For each={lyricsLanguages}>
              {(language) => (
                <mdui-menu-item
                  onClick={() => {
                    closeLanguageMenu();
                    chooseLanguage(language);
                  }}
                  value={language}
                >
                  {languageLabel(language)}
                </mdui-menu-item>
              )}
            </For>
          </mdui-menu>
        </Portal>
      )}
    </Show>
  );

  const languageLabel = (language: LyricsLanguage) =>
    t(`plugins.synced-lyrics.lyrics-language.${language}`);

  const toggleStar = () => {
    const id = videoId();
    if (id === null) return;

    const key = `ytmd-sl-starred-${id}`;

    setStarredProvider((starredProvider) => {
      if (lyricsStore.provider === starredProvider) {
        localStorage.removeItem(key);
        return null;
      }

      const provider = lyricsStore.provider;
      localStorage.setItem(key, JSON.stringify({ provider }));

      return provider;
    });
  };

  const videoDataChangeHandler = (
    name: string,
    { videoId }: PlayerAPIEvents['videodatachange']['value'],
  ) => {
    setVideoId(videoId);

    if (name !== 'dataloaded') return;
    setHasManuallySwitchedProvider(false);
  };

  // prettier-ignore
  {
    onMount(() => _ytAPI?.addEventListener('videodatachange', videoDataChangeHandler));
    onCleanup(() => _ytAPI?.removeEventListener('videodatachange', videoDataChangeHandler));
  }

  createEffect(() => {
    if (!hasManuallySwitchedProvider()) {
      const starred = starredProvider();
      if (starred !== null) {
        setLyricsStore('provider', starred);
        return;
      }

      const allProvidersFailed = providerNames.every((p) =>
        shouldSwitchProvider(lyricsStore.lyrics[p]),
      );
      if (allProvidersFailed) return;

      const { provider, force } = pickBestProvider();
      if (
        force ||
        providerBias(lyricsStore.provider) < providerBias(provider)
      ) {
        setLyricsStore('provider', provider);
      }
    }
  });

  const next = () => {
    setHasManuallySwitchedProvider(true);
    setLyricsStore('provider', (prevProvider) => {
      const idx = providerNames.indexOf(prevProvider);
      return providerNames[(idx + 1) % providerNames.length];
    });
  };

  const previous = () => {
    setHasManuallySwitchedProvider(true);
    setLyricsStore('provider', (prevProvider) => {
      const idx = providerNames.indexOf(prevProvider);
      return providerNames[
        (idx + providerNames.length - 1) % providerNames.length
      ];
    });
  };

  return (
    <div class="lyrics-picker" ref={props.setStickRef}>
      <LanguageMenu />
      <div class="lyrics-picker-left">
        <mdui-button-icon>
          <LitElementWrapper
            elementClass={IconChevronLeft}
            props={{
              onClick: previous,
              role: 'button',
              style: { padding: '5px' },
            }}
          />
        </mdui-button-icon>
      </div>

      <div class="lyrics-picker-content">
        <div class="lyrics-picker-content-label">
          <Index each={providerNames}>
            {(provider) => (
              <div
                class="lyrics-picker-item"
                style={{
                  transform: `translateX(${providerIdx() * -100 - 5}%)`,
                }}
                tabindex="-1"
              >
                <Switch>
                  <Match
                    when={
                      // prettier-ignore
                      currentLyrics().state === 'fetching'
                    }
                  >
                    <tp-yt-paper-spinner-lite
                      active
                      class="loading-indicator style-scope"
                      style={{ padding: '5px', transform: 'scale(0.5)' }}
                      tabindex="-1"
                    />
                  </Match>
                  <Match when={currentLyrics().state === 'error'}>
                    <LitElementWrapper
                      elementClass={IconError}
                      props={{ style: { padding: '5px', scale: '0.8' } }}
                    />
                  </Match>
                  <Match
                    when={
                      currentLyrics().state === 'done' &&
                      (currentLyrics().data?.lines ||
                        currentLyrics().data?.lyrics)
                    }
                  >
                    <LitElementWrapper
                      elementClass={IconCheckCircle}
                      props={{ style: { padding: '5px', scale: '0.8' } }}
                    />
                  </Match>
                  <Match
                    when={
                      currentLyrics().state === 'done' &&
                      !currentLyrics().data?.lines &&
                      !currentLyrics().data?.lyrics
                    }
                  >
                    <LitElementWrapper
                      elementClass={IconWarning}
                      props={{ style: { padding: '5px', scale: '0.8' } }}
                    />
                  </Match>
                </Switch>
                <yt-formatted-string
                  class="description ytmusic-description-shelf-renderer"
                  text={{ runs: [{ text: provider() }] }}
                />
                <Show
                  when={
                    provider() === ProviderNames.LRCLib && showLanguageMenu()
                  }
                >
                  <mdui-tooltip
                    content={t('plugins.synced-lyrics.lyrics-language.tooltip')}
                  >
                    <mdui-button-icon
                      onClick={(e: MouseEvent) =>
                        toggleLanguageMenu(e.currentTarget as HTMLElement)
                      }
                      tabindex={-1}
                    >
                      <LitElementWrapper elementClass={IconTranslate} />
                    </mdui-button-icon>
                  </mdui-tooltip>
                </Show>
                <mdui-button-icon onClick={toggleStar} tabindex={-1}>
                  <Show
                    fallback={
                      <LitElementWrapper elementClass={IconStarBorder} />
                    }
                    when={starredProvider() === provider()}
                  >
                    <LitElementWrapper elementClass={IconStar} />
                  </Show>
                </mdui-button-icon>
              </div>
            )}
          </Index>
        </div>

        <ul class="lyrics-picker-content-dots">
          <For each={providerNames}>
            {(_, idx) => (
              <li
                class="lyrics-picker-dot"
                onClick={() => setLyricsStore('provider', providerNames[idx()])}
                style={{
                  background: idx() === providerIdx() ? 'white' : 'black',
                }}
              />
            )}
          </For>
        </ul>
      </div>

      <div class="lyrics-picker-left">
        <mdui-button-icon>
          <LitElementWrapper
            elementClass={IconChevronRight}
            props={{
              onClick: next,
              role: 'button',
              style: { padding: '5px' },
            }}
          />
        </mdui-button-icon>
      </div>
    </div>
  );
};
