import prompt from 'custom-electron-prompt';

import promptOptions from '@/providers/prompt-options';
import { createPlugin } from '@/utils';

import { backend } from './backend';
import { renderer } from './renderer';

import type { MenuTemplate } from '@/menu';
const languages = [
  ['Chinese (Simplified)', 'zh-CN'],
  ['Chinese (Traditional)', 'zh-TW'],
  ['English', 'en'],
  ['Japanese', 'ja'],
  ['Korean', 'ko'],
  ['Spanish', 'es'],
  ['French', 'fr'],
  ['German', 'de'],
  ['Italian', 'it'],
  ['Portuguese', 'pt'],
  ['Russian', 'ru'],
  ['Arabic', 'ar'],
  ['Hindi', 'hi'],
  ['Thai', 'th'],
  ['Vietnamese', 'vi'],
  ['Indonesian', 'id'],
  ['Turkish', 'tr'],
  ['Dutch', 'nl'],
  ['Polish', 'pl'],
  ['Ukrainian', 'uk'],
] as const;
export default createPlugin({
  name: () => 'Lyrics Translator',
  description: () => 'Translate synced lyrics; lyric text is sent to Google Translate',
  authors: ['Skydive'],
  restartNeeded: true,
  config: { enabled: false, target: 'zh-CN' },
  menu: async ({ getConfig, setConfig, window }): Promise<MenuTemplate> => {
    const config = await getConfig();
    return [
      {
        label: 'Target Language',
        submenu: [
          ...languages.map(([label, target]) => ({
            label,
            type: 'radio' as const,
            checked: config.target === target,
            click: () => setConfig({ target }),
          })),
          { type: 'separator' },
          { label: `Current: ${config.target}`, enabled: false },
          {
            label: 'Other language code…',
            click: async () => {
              const result = await prompt(
                {
                  title: 'Target Language',
                  label: 'Enter a Google Translate language code, e.g. en、zh-CN',
                  value: config.target,
                  type: 'input',
                  width: 440,
                  inputAttrs: {
                    required: true,
                    pattern: '[A-Za-z]{2,3}(-[A-Za-z]{2,8})?',
                  },
                  ...promptOptions(),
                },
                window,
              );
              if (
                typeof result === 'string' &&
                /^[A-Za-z]{2,3}(?:-[A-Za-z]{2,8})?$/.test(result.trim())
              ) {
                await setConfig({ target: result.trim() });
              }
            },
          },
        ],
      },
    ];
  },
  backend,
  renderer,
});
