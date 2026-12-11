import * as z from 'zod';

export const LyricsLanguageSchema = z.enum([
  'korean',
  'japanese',
  'chinese',
  'romanized',
]);
export type LyricsLanguage = z.infer<typeof LyricsLanguageSchema>;
export const lyricsLanguages = LyricsLanguageSchema.options;

const HANGUL = /[ᄀ-ᇿ㄰-㆏가-힯]/g;
const KANA = /[぀-ヿㇰ-ㇿｦ-ﾟ]/g;
const HAN = /[㐀-䶿一-鿿豈-﫿]/g;
const LATIN = /[a-zÀ-ɏ]/gi;

const count = (text: string, regex: RegExp) =>
  text.match(regex)?.length ?? 0;

/**
 * Guesses the language of lyrics from the scripts they are written in.
 * Lyrics with (almost) no CJK characters count as romanized, which for a
 * western song simply means latin script.
 */
export const detectLyricsLanguage = (
  text: string,
): LyricsLanguage | undefined => {
  const hangul = count(text, HANGUL);
  const kana = count(text, KANA);
  const han = count(text, HAN);
  const latin = count(text, LATIN);

  const cjk = hangul + kana + han;
  if (cjk + latin === 0) return undefined;

  // A CJK character carries about as much as 2-3 latin letters, and lyrics in
  // these languages often have whole lines in English.
  if (cjk * 10 < latin) return 'romanized';

  if (hangul >= kana && hangul >= han) return 'korean';
  // Japanese is mostly kanji with some kana, Chinese has no kana at all
  if (kana * 10 >= cjk) return 'japanese';
  return 'chinese';
};

const storageKey = (videoId: string) => `ytmd-sl-language-${videoId}`;

const StoredLanguageSchema = z.object({ language: LyricsLanguageSchema });

/** The lyrics language the user picked for this song, if any */
export const getPreferredLanguage = (
  videoId: string | undefined,
): LyricsLanguage | null => {
  if (!videoId) return null;

  try {
    const value = localStorage.getItem(storageKey(videoId));
    if (!value) return null;

    const result = StoredLanguageSchema.safeParse(JSON.parse(value));
    return result.success ? result.data.language : null;
  } catch {
    return null;
  }
};

export const setPreferredLanguage = (
  videoId: string,
  language: LyricsLanguage | null,
) => {
  try {
    if (language) {
      localStorage.setItem(storageKey(videoId), JSON.stringify({ language }));
    } else {
      localStorage.removeItem(storageKey(videoId));
    }
  } catch {
    // Storage unavailable: the choice just won't be remembered
  }
};
