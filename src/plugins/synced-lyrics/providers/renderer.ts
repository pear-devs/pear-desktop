import { ProviderNames } from './index';
import { KuGou } from './KuGou';
import { LRCLib } from './LRCLib';
import { LyricsGenius } from './LyricsGenius';
import { LyricsOVH } from './LyricsOVH';
import { NetEase } from './NetEase';
import { YTMusic } from './YTMusic';

export const providers = {
  [ProviderNames.YTMusic]: new YTMusic(),
  [ProviderNames.LRCLib]: new LRCLib(),
  [ProviderNames.LyricsGenius]: new LyricsGenius(),
  [ProviderNames.NetEase]: new NetEase(),
  [ProviderNames.KuGou]: new KuGou(),
  [ProviderNames.LyricsOVH]: new LyricsOVH(),
  // [ProviderNames.Megalobiz]: new Megalobiz(), // Disabled because it is too unstable and slow
} as const;
