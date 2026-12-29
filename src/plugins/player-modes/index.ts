import { t } from '@/i18n';
import { createPlugin } from '@/utils';

import { menu } from './menu';
import renderer, { type PlayerModesRenderer } from './renderer';
import style from './style.css?inline';

import type { PlayerModesConfig } from './types';

export default createPlugin<
  unknown,
  unknown,
  PlayerModesRenderer,
  PlayerModesConfig
>({
  name: () => t('plugins.player-modes.name'),
  description: () => t('plugins.player-modes.description'),
  restartNeeded: false,
  config: {
    enabled: true,
    cleanMode: false,
    karaokeMode: false,
    cleanHidesTitleBar: true,
  },
  stylesheets: [style],
  menu,
  renderer,
});
