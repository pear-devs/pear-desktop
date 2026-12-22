import { t } from '@/i18n';
import { createPlugin } from '@/utils';

import { menu } from './menu';
import renderer from './renderer';
import style from './style.css?inline';

import type { SoundReactiveConfig } from './types';

const config: SoundReactiveConfig = {
  enabled: true,
  style: 'both',
  source: 'bpm',
  intensity: 1,
  lyricsPulse: true,
};

export default createPlugin({
  name: () => t('plugins.sound-reactive.name'),
  description: () => t('plugins.sound-reactive.description'),
  restartNeeded: false,
  config,
  stylesheets: [style],
  menu,
  renderer,
});
