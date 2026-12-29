import { t } from '@/i18n';

import { type PlayerModesConfig } from './types';

import type { MenuTemplate } from '@/menu';
import type { MenuContext } from '@/types/contexts';

export const menu = async ({
  getConfig,
  setConfig,
}: MenuContext<PlayerModesConfig>): Promise<MenuTemplate> => {
  const config = await getConfig();

  return [
    {
      label: t('plugins.player-modes.menu.clean'),
      type: 'checkbox',
      checked: config.cleanMode,
      click(item) {
        setConfig({ cleanMode: item.checked });
      },
    },
    {
      label: t('plugins.player-modes.menu.karaoke'),
      type: 'checkbox',
      checked: config.karaokeMode,
      click(item) {
        setConfig({ karaokeMode: item.checked });
      },
    },
    {
      type: 'separator',
    },
    {
      label: t('plugins.player-modes.menu.clean-hides-title-bar'),
      type: 'checkbox',
      checked: config.cleanHidesTitleBar,
      click(item) {
        setConfig({ cleanHidesTitleBar: item.checked });
      },
    },
  ];
};
