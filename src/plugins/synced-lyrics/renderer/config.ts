import { createSignal } from 'solid-js';

import type { SyncedLyricsPluginConfig } from '../types';

export const [config, setConfig] =
  createSignal<SyncedLyricsPluginConfig | null>(null);
