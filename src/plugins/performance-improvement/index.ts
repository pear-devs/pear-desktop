import { t } from '@/i18n';
import { createPlugin } from '@/utils';

import { injectCpuTamer } from './scripts/cpu-tamer';
import { injectHasSelectorFix } from './scripts/has-selectors';
import { injectListItemPaddingFix } from './scripts/list-item-padding';
import { injectOffscreenReduxFix } from './scripts/offscreen-redux';
import { injectRm3 } from './scripts/rm3';
import { injectVisibilityLoggingFix } from './scripts/visibility-logging';
import style from './style.css?inline';

export default createPlugin({
  name: () => t('plugins.performance-improvement.name'),
  description: () => t('plugins.performance-improvement.description'),
  restartNeeded: true,
  addedVersion: '3.9.X',
  config: {
    enabled: true,
  },
  stylesheets: [style],
  renderer() {
    injectRm3();
    injectCpuTamer();
    injectListItemPaddingFix();
    injectVisibilityLoggingFix();
    injectOffscreenReduxFix();
    injectHasSelectorFix();
  },
});
