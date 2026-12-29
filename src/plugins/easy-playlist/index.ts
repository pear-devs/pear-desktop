import { t } from '@/i18n';
import { createPlugin } from '@/utils';

import { onConfigChange, onUnload, start } from './renderer';
import style from './style.css?inline';

export type EasyPlaylistConfig = {
  'enabled': boolean;
  'buttonPosition': 'left' | 'right';
  'queueButtonEnabled': boolean;
  'playerBarButtonEnabled': boolean;
};

export default createPlugin({
  name: () => t('plugins.easy-playlist.name'),
  description: () => t('plugins.easy-playlist.description'),
  restartNeeded: false,
  config: {
    'enabled': false,
    'buttonPosition': 'right',
    'queueButtonEnabled': true,
    'playerBarButtonEnabled': true,
  },
  stylesheets: [style],
  menu: async ({ getConfig, setConfig }) => {
    const config = await getConfig();
    const queueButtonPosition = config.buttonPosition ?? 'right';

    return [
      {
        label: t('plugins.easy-playlist.menu.enable-queue-button'),
        type: 'checkbox',
        checked: config.queueButtonEnabled ?? true,
        click(item) {
          setConfig({ queueButtonEnabled: item.checked });
        },
      },
      {
        label: t('plugins.easy-playlist.menu.enable-player-bar-button'),
        type: 'checkbox',
        checked: config.playerBarButtonEnabled ?? true,
        click(item) {
          setConfig({ playerBarButtonEnabled: item.checked });
        },
      },
      {
        label: t('plugins.easy-playlist.menu.queue-position'),
        submenu: [
          {
            label: t('plugins.easy-playlist.menu.left'),
            type: 'radio',
            checked: queueButtonPosition === 'left',
            click() {
              setConfig({ buttonPosition: 'left' });
            },
          },
          {
            label: t('plugins.easy-playlist.menu.right'),
            type: 'radio',
            checked: queueButtonPosition === 'right',
            click() {
              setConfig({ buttonPosition: 'right' });
            },
          },
        ],
      },
    ];
  },
  renderer: {
    start,
    stop: onUnload,
    onConfigChange,
  },
});
