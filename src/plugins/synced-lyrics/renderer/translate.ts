import { createSignal } from 'solid-js';

import { netFetch } from '.';
import { config } from './renderer';

const ENDPOINT =
  'https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&dt=t&dt=rm';

// Google rejects very large requests, so lines are sent in chunks.
const MAX_CHARS_PER_REQUEST = 3000;
// Lines that mount at the same time (one song) are collected into one request.
const BATCH_DELAY_MS = 50;
// After a failed request (e.g. Google's "unusual traffic" block) no requests
// are sent for a while; the pause doubles on repeated failures.
const MIN_COOLDOWN_MS = 5 * 60 * 1000;
const MAX_COOLDOWN_MS = 60 * 60 * 1000;
// Results are kept across restarts so songs are only requested once.
const STORAGE_KEY = 'synced-lyrics:google-translate-cache';
const MAX_STORED_ENTRIES = 5000;

type Result = { translation: string; transliteration: string };

type Pending = {
  text: string;
  resolve: (value: Result) => void;
  reject: (reason: unknown) => void;
};

type Segment = [string | null, string | null, unknown, string | null];

/** True while Google is refusing requests; the UI shows a notice. */
export const [translationBlocked, setTranslationBlocked] = createSignal(false);
/** Increases when a block ends, so lines can request again. */
export const [translationEpoch, setTranslationEpoch] = createSignal(0);

let blockedUntil = 0;
let cooldown = MIN_COOLDOWN_MS;

const pendingResults = new Map<string, Promise<Result>>();
const queues = new Map<string, Pending[]>();
let timer: ReturnType<typeof setTimeout> | null = null;

// --- persistent cache -------------------------------------------------------

const stored = new Map<string, Result>();
try {
  const raw = localStorage.getItem(STORAGE_KEY);
  if (raw) {
    for (const [key, value] of JSON.parse(raw) as [string, Result][]) {
      stored.set(key, value);
    }
  }
} catch {
  // Corrupt or unavailable storage: start empty.
}

let saveTimer: ReturnType<typeof setTimeout> | null = null;
const save = () => {
  saveTimer ??= setTimeout(() => {
    saveTimer = null;
    while (stored.size > MAX_STORED_ENTRIES) {
      stored.delete(stored.keys().next().value!);
    }
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify([...stored]));
    } catch {
      // Storage full or unavailable: keep the in-memory cache only.
    }
  }, 2000);
};

// --- requests ---------------------------------------------------------------

const normalize = (text: string) => text.replaceAll(/\s*\n\s*/g, ' ').trim();

const block = () => {
  blockedUntil = Date.now() + cooldown;
  setTimeout(() => {
    setTranslationBlocked(false);
    setTranslationEpoch((n) => n + 1);
  }, cooldown);
  cooldown = Math.min(cooldown * 2, MAX_COOLDOWN_MS);
  setTranslationBlocked(true);
};

/** One request returns both the translation and the source transliteration. */
const request = async (text: string, lang: string) => {
  const [status, body] = await netFetch(
    `${ENDPOINT}&tl=${encodeURIComponent(lang)}`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
      },
      body: `q=${encodeURIComponent(text)}`,
    },
  );
  if (status !== 200) throw new Error(`Google Translate: HTTP ${status}`);

  // A block page is HTML, which fails here as well.
  const segments = ((JSON.parse(body) as [Segment[]])?.[0] ?? []).filter(
    Array.isArray,
  );

  const translation = segments
    .filter((segment) => segment[0] !== null)
    .map((segment) => segment[0])
    .join('');
  // The transliteration segment has no translation and the source
  // transliteration in its 4th slot. Missing = already Latin script.
  const transliteration =
    segments.find(
      (segment) => segment[0] === null && typeof segment[3] === 'string',
    )?.[3] ?? text;

  return { translation, transliteration };
};

const processChunk = async (items: Pending[], lang: string) => {
  let result: Result;
  try {
    result = await request(items.map((item) => item.text).join('\n'), lang);
  } catch (error) {
    // Do not retry line by line: that only deepens a block.
    block();
    for (const item of items) item.reject(error);
    return;
  }
  cooldown = MIN_COOLDOWN_MS;

  const translations = result.translation.split('\n').map((l) => l.trim());
  const transliterations = result.transliteration
    .split('\n')
    .map((l) => l.trim());

  items.forEach((item, idx) =>
    item.resolve({
      // If Google merged or split lines, leave that part empty rather than
      // showing it under the wrong line.
      translation:
        translations.length === items.length ? translations[idx] : '',
      transliteration:
        transliterations.length === items.length ? transliterations[idx] : '',
    }),
  );
};

const flush = () => {
  timer = null;
  const batches = [...queues];
  queues.clear();

  for (const [lang, items] of batches) {
    let chunk: Pending[] = [];
    let size = 0;
    for (const item of items) {
      if (chunk.length && size + item.text.length > MAX_CHARS_PER_REQUEST) {
        processChunk(chunk, lang).catch(() => undefined);
        chunk = [];
        size = 0;
      }
      chunk.push(item);
      size += item.text.length + 1;
    }
    if (chunk.length) processChunk(chunk, lang).catch(() => undefined);
  }
};

const lookup = (line: string): Promise<Result> => {
  const text = normalize(line);
  if (!text) return Promise.resolve({ translation: '', transliteration: '' });

  // Translation and transliteration share one request per line; the target
  // language only matters for the translation part.
  const lang = config()?.translationLanguage || 'en';
  const key = `${lang}\u0000${text}`;

  const cached = stored.get(key);
  if (cached) return Promise.resolve(cached);

  const running = pendingResults.get(key);
  if (running) return running;

  if (Date.now() < blockedUntil) {
    return Promise.reject(new Error('Google Translate is paused'));
  }

  const promise = new Promise<Result>((resolve, reject) => {
    const queue = queues.get(lang) ?? [];
    queue.push({ text, resolve, reject });
    queues.set(lang, queue);
    timer ??= setTimeout(flush, BATCH_DELAY_MS);
  });
  pendingResults.set(key, promise);
  promise
    .then((result) => {
      if (result.translation || result.transliteration) {
        stored.set(key, result);
        save();
      }
    })
    .catch(() => undefined)
    .finally(() => pendingResults.delete(key));

  return promise;
};

/** Translates one lyrics line into `lang` (Google Translate code). */
export const translate = async (line: string, lang: string) =>
  lang ? (await lookup(line)).translation : '';

/**
 * Writes one lyrics line in Latin letters (e.g. Arabic, Persian, Urdu,
 * Hebrew, Cyrillic, Greek).
 */
export const transliterate = async (line: string) =>
  (await lookup(line)).transliteration || line;
