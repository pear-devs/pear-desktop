import { createPlugin } from '@/utils';

import { backend } from './backend';
import { menu } from './menu';
import { renderer } from './renderer';
import style from './style.css?inline';
import { defaultConfig, type StreamSyncConfig } from './types';

export default createPlugin<
  typeof backend,
  unknown,
  typeof renderer,
  StreamSyncConfig
>({
  name: () => 'StreamSync',
  description: () =>
    'Synchronized music listening rooms over a StreamSync relay with a public directory browser.',
  authors: ['StreamSync'],
  addedVersion: '3.12.1',
  restartNeeded: false,
  config: defaultConfig,
  stylesheets: [style],
  menu,
  backend,
  renderer,
});
