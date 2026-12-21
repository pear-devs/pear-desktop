import { t } from '@/i18n';
import { IconType } from '@/types/datahost-get-state';

import type { EasyPlaylistConfig } from './index';
import type { RendererContext } from '@/types/contexts';
import type { MenuNavigationItemElement } from '@/types/menu-navigation-item-element';

const BUTTON_CLASS = 'easy-playlist-button';
const QUEUE_BUTTON_CLASS = 'easy-playlist-queue-button';
const PLAYER_BAR_BUTTON_CLASS = 'easy-playlist-player-bar-button';

let queueObserver: MutationObserver | undefined;
let menuObserver: MutationObserver | undefined;
let menuTimeout: ReturnType<typeof setTimeout> | undefined;
let queueButtonPosition: EasyPlaylistConfig['buttonPosition'] = 'right';
let queueButtonEnabled = true;
let playerBarButtonEnabled = true;

const clearMenuObserver = () => {
  menuObserver?.disconnect();
  menuObserver = undefined;

  if (menuTimeout) {
    clearTimeout(menuTimeout);
    menuTimeout = undefined;
  }
};

const findSaveToPlaylistItem = (popup: HTMLElement) =>
  Array.from(
    popup.querySelectorAll<MenuNavigationItemElement>(
      'ytmusic-menu-navigation-item-renderer',
    ),
  ).find(
    (item) =>
      item.data?.icon?.iconType === IconType.AddToPlaylist &&
      item.getClientRects().length > 0,
  );

const saveToPlaylist = (menuOwner: HTMLElement) => {
  clearMenuObserver();

  const popup = document.querySelector<HTMLElement>('ytmusic-popup-container');
  const menuButton = menuOwner.querySelector<HTMLButtonElement>(
    '.menu #button-shape button',
  );

  if (!popup || !menuButton) {
    console.error('[YTMusic] Easy Playlist: unable to open the action menu');
    return;
  }

  menuObserver = new MutationObserver(() => {
    const saveItem = findSaveToPlaylistItem(popup);
    if (!saveItem) return;

    clearMenuObserver();
    saveItem.click();
  });
  menuObserver.observe(popup, {
    attributes: true,
    childList: true,
    subtree: true,
  });

  menuTimeout = setTimeout(() => {
    clearMenuObserver();
    console.error(
      '[YTMusic] Easy Playlist: Save to playlist menu item was not found',
    );
  }, 5000);

  menuButton.click();
};

const createButton = (
  className: string,
  onClick: () => void,
): HTMLButtonElement => {
  const button = document.createElement('button');
  button.classList.add(BUTTON_CLASS, className);
  button.type = 'button';
  button.title = t('plugins.easy-playlist.button');
  button.setAttribute('aria-label', button.title);

  const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  icon.setAttribute('viewBox', '0 0 18 18');
  icon.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute(
    'd',
    'M14.25 11.25A.75.75 0 0115 12v1.5h1.5a.75.75 0 010 1.5H15v1.5a.75.75 0 01-1.5 0V15H12a.75.75 0 010-1.5h1.5V12a.75.75 0 01.75-.75Zm-4.5 3H3a.75.75 0 010-1.5h6.75v1.5Zm5.25-6a.75.75 0 010 1.5H3a.75.75 0 010-1.5h12Zm0-4.5a.75.75 0 010 1.5H3a.75.75 0 010-1.5h12Z',
  );
  icon.append(path);
  button.append(icon);

  button.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    onClick();
  });

  return button;
};

const addQueueButtons = () => {
  if (!queueButtonEnabled) {
    document
      .querySelectorAll(`.${QUEUE_BUTTON_CLASS}`)
      .forEach((button) => button.remove());
    return;
  }

  for (const queueItem of document.querySelectorAll<HTMLElement>(
    'ytmusic-player-queue-item',
  )) {
    const positionTarget =
      queueButtonPosition === 'left'
        ? queueItem.querySelector<HTMLElement>('.ytmusic-reorder-handle')
        : queueItem.querySelector<HTMLElement>('.menu');
    if (!positionTarget) continue;

    const button =
      queueItem.querySelector<HTMLButtonElement>(`.${QUEUE_BUTTON_CLASS}`) ??
      createButton(QUEUE_BUTTON_CLASS, () => saveToPlaylist(queueItem));

    if (positionTarget.previousElementSibling !== button) {
      positionTarget.before(button);
    }
  }
};

const addPlayerBarButton = () => {
  if (!playerBarButtonEnabled) {
    document
      .querySelectorAll(`.${PLAYER_BAR_BUTTON_CLASS}`)
      .forEach((button) => button.remove());
    return;
  }

  const controls = document.querySelector<HTMLElement>(
    '.middle-controls-buttons',
  );
  const actionMenu = controls?.querySelector<HTMLElement>('.menu');
  if (!controls || !actionMenu) {
    document
      .querySelectorAll(`.${PLAYER_BAR_BUTTON_CLASS}`)
      .forEach((button) => button.remove());
    return;
  }

  const button =
    controls.querySelector<HTMLButtonElement>(`.${PLAYER_BAR_BUTTON_CLASS}`) ??
    createButton(PLAYER_BAR_BUTTON_CLASS, () => {
      const currentMiddleControls = document.querySelector<HTMLElement>(
        '.middle-controls-buttons',
      );
      if (!currentMiddleControls) {
        console.error(
          '[YTMusic] Easy Playlist: unable to find the player bar controls',
        );
        return;
      }

      saveToPlaylist(currentMiddleControls);
    });

  if (actionMenu.previousElementSibling !== button) {
    actionMenu.before(button);
  }
};

const addButtons = () => {
  addQueueButtons();
  addPlayerBarButton();
};

export const start = async ({
  getConfig,
}: RendererContext<EasyPlaylistConfig>) => {
  queueObserver?.disconnect();
  queueObserver = new MutationObserver(addButtons);
  queueObserver.observe(document.body, {
    childList: true,
    subtree: true,
  });

  const config = await getConfig();
  queueButtonPosition = config.buttonPosition ?? 'right';
  queueButtonEnabled = config.queueButtonEnabled ?? true;
  playerBarButtonEnabled = config.playerBarButtonEnabled ?? true;
  addButtons();
};

export const onConfigChange = (config: EasyPlaylistConfig) => {
  queueButtonPosition = config.buttonPosition ?? 'right';
  queueButtonEnabled = config.queueButtonEnabled ?? true;
  playerBarButtonEnabled = config.playerBarButtonEnabled ?? true;
  addButtons();
};

export const onUnload = () => {
  queueObserver?.disconnect();
  queueObserver = undefined;
  clearMenuObserver();

  document
    .querySelectorAll(`.${QUEUE_BUTTON_CLASS}, .${PLAYER_BAR_BUTTON_CLASS}`)
    .forEach((button) => {
      button.remove();
    });
};
