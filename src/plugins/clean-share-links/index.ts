import { t } from '@/i18n';
import { createPlugin } from '@/utils';

import { enableShareLinkCleaner } from './share-link';

export type CleanShareLinksPluginConfig = {
  enabled: boolean;
};

const getSelectedText = (event: ClipboardEvent): string => {
  const target = event.composedPath()[0] ?? event.target;
  if (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement
  ) {
    return target.value.slice(
      target.selectionStart ?? 0,
      target.selectionEnd ?? 0,
    );
  }

  return document.getSelection()?.toString() ?? '';
};

export default createPlugin<
  unknown,
  unknown,
  {
    disable: (() => void) | null;
  },
  CleanShareLinksPluginConfig
>({
  name: () => t('plugins.clean-share-links.name'),
  description: () => t('plugins.clean-share-links.description'),
  restartNeeded: false,
  config: {
    enabled: false,
  },
  renderer: {
    disable: null,
    start() {
      this.disable ??= enableShareLinkCleaner<ClipboardEvent>({
        clipboard: navigator.clipboard,
        addCopyListener: (listener) =>
          document.addEventListener('copy', listener),
        removeCopyListener: (listener) =>
          document.removeEventListener('copy', listener),
        getSelectedText,
      });
    },
    stop() {
      this.disable?.();
      this.disable = null;
    },
  },
});
