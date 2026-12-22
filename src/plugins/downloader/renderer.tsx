import { createSignal } from 'solid-js';
import { render } from 'solid-js/web';

import { defaultConfig } from '@/config/defaults';
import { t } from '@/i18n';
import {
  isAlbumOrPlaylist,
  isMusicOrVideoTrack,
} from '@/plugins/utils/renderer/check';
import { getSongMenu } from '@/providers/dom-elements';
import { getSongInfo } from '@/providers/song-info-front';

import { DownloadButton } from './templates/download';

import type { DownloaderPluginConfig } from './index';
import type { RendererContext } from '@/types/contexts';

let download: () => void;

const [downloadButtonText, setDownloadButtonText] = createSignal<string>('');

let buttonContainer: HTMLDivElement | null = null;

const menuObserver = new MutationObserver(() => {
  const menu = getSongMenu();

  if (
    !menu ||
    menu.contains(buttonContainer) ||
    !(isMusicOrVideoTrack() || isAlbumOrPlaylist()) ||
    !buttonContainer
  ) {
    return;
  }

  menu.prepend(buttonContainer);
});

export const onRendererLoad = ({
  ipc,
}: RendererContext<DownloaderPluginConfig>) => {
  download = () => {
    const songMenu = getSongMenu();

    let videoUrl = songMenu
      ?.querySelector(
        'ytmusic-menu-navigation-item-renderer #navigation-endpoint',
      )
      ?.getAttribute('href');

    if (!videoUrl && songMenu) {
      for (const it of songMenu.querySelectorAll(
        'ytmusic-menu-navigation-item-renderer[tabindex="-1"] #navigation-endpoint',
      )) {
        if (it.getAttribute('href')?.includes('podcast/')) {
          videoUrl = it.getAttribute('href');
          break;
        }
      }
    }

    if (!videoUrl) {
      const currentUrl = new URL(window.location.href);
      videoUrl =
        (currentUrl.searchParams.get('list') ||
          currentUrl.searchParams.get('playlist')) &&
        !currentUrl.searchParams.has('v')
          ? currentUrl.href
          : getSongInfo().url || currentUrl.href;
    }

    if (videoUrl.startsWith('watch?')) {
      videoUrl = defaultConfig.url + '/' + videoUrl;
    }

    if (videoUrl.startsWith('podcast/')) {
      videoUrl =
        defaultConfig.url + '/watch?' + videoUrl.replace('podcast/', 'v=');
    }

    const resolvedUrl = new URL(videoUrl, window.location.origin);
    if (
      (resolvedUrl.searchParams.get('list') ||
        resolvedUrl.searchParams.get('playlist')) &&
      !resolvedUrl.searchParams.has('v')
    ) {
      ipc.invoke('download-playlist-request', resolvedUrl.toString());
      return;
    }

    ipc.invoke('download-song', resolvedUrl.toString());
  };

  ipc.on('downloader-feedback', (feedback: string) => {
    const targetHtml = feedback || t('plugins.downloader.templates.button');
    setDownloadButtonText(targetHtml);
  });
};

export const onPlayerApiReady = () => {
  setDownloadButtonText(t('plugins.downloader.templates.button'));

  buttonContainer = document.createElement('div');
  buttonContainer.classList.add(
    'style-scope',
    'menu-item',
    'ytmusic-menu-popup-renderer',
  );
  buttonContainer.setAttribute('aria-disabled', 'false');
  buttonContainer.setAttribute('aria-selected', 'false');
  buttonContainer.setAttribute('role', 'option');
  buttonContainer.setAttribute('tabindex', '-1');

  render(
    () => <DownloadButton onClick={download} text={downloadButtonText()} />,
    buttonContainer,
  );

  menuObserver.observe(document.querySelector('ytmusic-popup-container')!, {
    childList: true,
    subtree: true,
  });
};
