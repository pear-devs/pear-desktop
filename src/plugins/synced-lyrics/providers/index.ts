import * as z from 'zod';

import type { LyricResult, SyncedLyricsPluginConfig } from '../types';

export enum ProviderNames {
  YTMusic = 'YTMusic',
  LRCLib = 'LRCLib',
  LyricsGenius = 'LyricsGenius',
  NetEase = 'NetEase',
  KuGou = 'KuGou',
  LyricsOVH = 'LyricsOVH',
  // Megalobiz = 'Megalobiz',
}

export const ProviderNameSchema = z.enum(ProviderNames);
export type ProviderName = z.infer<typeof ProviderNameSchema>;
export const providerNames = ProviderNameSchema.options;

export const providerLabels: Record<ProviderName, string> = {
  [ProviderNames.YTMusic]: 'YTMusic',
  [ProviderNames.LRCLib]: 'LRCLib',
  [ProviderNames.LyricsGenius]: 'LyricsGenius',
  [ProviderNames.NetEase]: 'NetEase',
  [ProviderNames.KuGou]: 'KuGou Music',
  [ProviderNames.LyricsOVH]: 'LYRICS.OVH',
};

export const defaultEnabledProviders: Record<ProviderName, boolean> = {
  [ProviderNames.YTMusic]: true,
  [ProviderNames.LRCLib]: true,
  [ProviderNames.LyricsGenius]: true,
  [ProviderNames.NetEase]: false,
  [ProviderNames.KuGou]: false,
  [ProviderNames.LyricsOVH]: false,
};

export const isProviderEnabled = (
  provider: ProviderName,
  cfg?: Pick<SyncedLyricsPluginConfig, 'enabledProviders'> | null,
): boolean => {
  return cfg?.enabledProviders?.[provider] ?? defaultEnabledProviders[provider];
};

export const getEnabledProviders = (
  cfg?: Pick<SyncedLyricsPluginConfig, 'enabledProviders'> | null,
): ProviderName[] => {
  return providerNames.filter((provider) => isProviderEnabled(provider, cfg));
};

export type ProviderState = {
  state: 'fetching' | 'done' | 'error';
  data: LyricResult | null;
  error: Error | null;
};
