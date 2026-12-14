import { t } from '@/i18n';

import type {
  SoundReactiveConfig,
  SoundReactiveSource,
  SoundReactiveStyle,
} from './types';
import type { MenuTemplate } from '@/menu';
import type { MenuContext } from '@/types/contexts';

const styles: SoundReactiveStyle[] = ['wave', 'pulse', 'both'];
const sources: SoundReactiveSource[] = ['bpm', 'audio'];
const intensities = [0.5, 0.75, 1, 1.25, 1.5, 2];

export const menu = async ({
  getConfig,
  setConfig,
}: MenuContext<SoundReactiveConfig>): Promise<MenuTemplate> => {
  const config = await getConfig();

  return [
    {
      label: t('plugins.sound-reactive.menu.style.label'),
      submenu: styles.map((style) => ({
        label: t(`plugins.sound-reactive.menu.style.submenu.${style}`),
        type: 'radio' as const,
        checked: config.style === style,
        click() {
          setConfig({ style });
        },
      })),
    },
    {
      label: t('plugins.sound-reactive.menu.intensity.label'),
      submenu: intensities.map((intensity) => ({
        label: t('plugins.sound-reactive.menu.intensity.submenu.value', {
          intensity,
        }),
        type: 'radio' as const,
        checked: config.intensity === intensity,
        click() {
          setConfig({ intensity });
        },
      })),
    },
    {
      label: t('plugins.sound-reactive.menu.source.label'),
      submenu: sources.map((source) => ({
        label: t(`plugins.sound-reactive.menu.source.submenu.${source}`),
        type: 'radio' as const,
        checked: config.source === source,
        click() {
          setConfig({ source });
        },
      })),
    },
    {
      label: t('plugins.sound-reactive.menu.lyrics-pulse'),
      type: 'checkbox',
      checked: config.lyricsPulse,
      click(item) {
        setConfig({ lyricsPulse: item.checked });
      },
    },
  ];
};
