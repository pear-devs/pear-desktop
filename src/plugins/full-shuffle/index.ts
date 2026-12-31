import { t } from '@/i18n';
import { createPlugin, LoggerPrefix } from '@/utils';

import {
  DEFAULT_FETCH_TIMEOUT_MS,
  FullShuffle,
  type FullShufflePluginConfig,
  type Page,
} from './full-shuffle';

import type { MusicPlayerAppElement } from '@/types/music-player-app-element';
import type { QueueElement } from '@/types/queue';

export type { FullShufflePluginConfig };

type ToggleButtonElement = HTMLElement & {
  data?: { isToggled?: boolean; defaultIcon?: { iconType?: string } };
};

const log = (...args: unknown[]) =>
  console.log(LoggerPrefix, '[full-shuffle]', ...args);

const page: Page = {
  queueElement: () => document.querySelector<QueueElement>('#queue'),
  app: () => document.querySelector<MusicPlayerAppElement>('ytmusic-app'),
  log,
  // Set by Music Together while a session runs (music-together/queue/queue.ts).
  musicTogetherSession: () =>
    document.documentElement.hasAttribute('music-together-session'),
  watchSession: (listener) => {
    const observer = new MutationObserver(listener);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['music-together-session'],
    });
    return () => observer.disconnect();
  },
  watchPlaylistToggle: (listener) => {
    const onClick = (event: MouseEvent) => {
      if (!(event.target instanceof Element)) return;
      const data = event.target.closest<ToggleButtonElement>(
        'ytmusic-responsive-header-renderer ytmusic-toggle-button-renderer',
      )?.data;
      if (data?.defaultIcon?.iconType !== 'MUSIC_SHUFFLE') return;
      listener(
        !data.isToggled,
        new URLSearchParams(location.search).get('list'),
      );
    };
    // Capture: read the state before the button flips it.
    document.addEventListener('click', onClick, true);
    return () => document.removeEventListener('click', onClick, true);
  },
  fetchTimeoutMs: DEFAULT_FETCH_TIMEOUT_MS,
};

export default createPlugin<
  unknown,
  unknown,
  {
    instance: FullShuffle | null;
    lifecycle: number;
    getConfig:
      | (() => Promise<FullShufflePluginConfig> | FullShufflePluginConfig)
      | null;
    setConfig:
      | ((conf: Partial<Omit<FullShufflePluginConfig, 'enabled'>>) => void)
      | null;
  },
  FullShufflePluginConfig
>({
  name: () => t('plugins.full-shuffle.name'),
  description: () => t('plugins.full-shuffle.description'),
  restartNeeded: false,
  config: {
    enabled: false,
    loadWholePlaylist: true,
    keepShuffle: true,
    shuffleWanted: false,
    maxTracks: 5000,
  },
  menu: async ({ getConfig, setConfig }) => {
    const config = await getConfig();
    return [
      {
        label: t('plugins.full-shuffle.menu.load-whole-playlist'),
        type: 'checkbox',
        checked: config.loadWholePlaylist,
        click(item) {
          setConfig({ loadWholePlaylist: item.checked });
        },
      },
      {
        label: t('plugins.full-shuffle.menu.keep-shuffle'),
        type: 'checkbox',
        checked: config.keepShuffle,
        click(item) {
          setConfig({ keepShuffle: item.checked });
        },
      },
    ];
  },
  renderer: {
    instance: null,
    lifecycle: 0,
    getConfig: null,
    setConfig: null,
    start({ getConfig, setConfig }) {
      this.getConfig = getConfig;
      this.setConfig = (conf) => {
        Promise.resolve(setConfig(conf)).catch(log);
      };
    },
    async onPlayerApiReady(api) {
      const lifecycle = this.lifecycle;
      const config = await this.getConfig!();
      if (lifecycle !== this.lifecycle) return;
      this.instance = new FullShuffle(config, api, this.setConfig!, page);
      this.instance.attach();
    },
    onConfigChange(newConfig) {
      this.instance?.setConfig(newConfig);
    },
    stop() {
      this.lifecycle++;
      this.instance?.detach();
      this.instance = null;
    },
  },
});
