import { t } from '@/i18n';
import { createPlugin } from '@/utils';

import { createGaplessPlayback } from './controller';

export default createPlugin<
  unknown,
  unknown,
  {
    controller?: ReturnType<typeof createGaplessPlayback>;
  }
>({
  name: () => t('plugins.gapless-playback.name'),
  description: () => t('plugins.gapless-playback.description'),
  restartNeeded: true,
  config: { enabled: false },
  renderer: {
    start() {
      let reportedConflict = false;
      this.controller = createGaplessPlayback(() => {
        const blocked =
          window.mainConfig.plugins.getPlugins().crossfade?.enabled ?? false;
        if (blocked && !reportedConflict)
          console.warn(
            '[gapless-playback] Disabled while Crossfade is enabled',
          );
        reportedConflict = blocked;
        return blocked;
      });
    },
    stop() {
      this.controller?.stop();
      this.controller = undefined;
    },
  },
});
