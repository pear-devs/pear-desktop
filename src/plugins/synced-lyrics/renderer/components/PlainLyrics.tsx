import { createEffect, createMemo, createSignal, Show } from 'solid-js';

import { config } from '../renderer';
import { translate, translationEpoch } from '../translate';
import {
  canonicalize,
  convertChineseCharacter,
  romanize,
  simplifyUnicode,
} from '../utils';

interface PlainLyricsProps {
  line: string;
}

export const PlainLyrics = (props: PlainLyricsProps) => {
  const [romanization, setRomanization] = createSignal('');
  const text = createMemo(() => {
    let line = props.line;
    const convertChineseText = config()?.convertChineseCharacter;
    if (convertChineseText && convertChineseText !== 'disabled') {
      line = convertChineseCharacter(line, convertChineseText);
    }
    return line;
  });

  createEffect(() => {
    translationEpoch();
    if (!config()?.romanization) return;

    const input = canonicalize(text());
    romanize(input).then((result) => {
      setRomanization(canonicalize(result));
    });
  });

  const [translation, setTranslation] = createSignal('');
  createEffect(() => {
    translationEpoch();
    const lang = config()?.translationLanguage;
    const input = text();
    setTranslation('');
    // Skip empty lines and LRC headers like "[ar: Artist]".
    if (!lang || !input.trim() || input.match(/^\[.+\]$/s)) return;

    translate(input, lang)
      .then((result) => {
        if (config()?.translationLanguage === lang && text() === input) {
          setTranslation(result);
        }
      })
      .catch(() => setTranslation(''));
  });

  return (
    <div
      class={`${
        props.line.match(/^\[.+\]$/s) ? 'lrc-header' : ''
      } text-lyrics description ytmusic-description-shelf-renderer`}
      style={{
        'display': 'flex',
        'flex-direction': 'column',
      }}
    >
      <yt-formatted-string
        text={{
          runs: [{ text: text() }],
        }}
      />
      <Show
        when={
          config()?.romanization &&
          simplifyUnicode(text()) !== simplifyUnicode(romanization())
        }
      >
        <yt-formatted-string
          class="romaji"
          dir="ltr"
          text={{
            runs: [{ text: romanization() }],
          }}
        />
      </Show>
      <Show
        when={
          translation() &&
          simplifyUnicode(text())?.toLowerCase() !==
            simplifyUnicode(translation())?.toLowerCase()
        }
      >
        <yt-formatted-string
          class="translation"
          dir="auto"
          text={{
            runs: [{ text: translation() }],
          }}
        />
      </Show>
    </div>
  );
};
