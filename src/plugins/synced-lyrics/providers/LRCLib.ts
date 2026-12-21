import { jaroWinkler } from '@skyra/jaro-winkler';

import {
  detectLyricsLanguage,
  getPreferredLanguage,
  type LyricsLanguage,
} from '../lyrics-language';
import { LRC } from '../parsers/lrc';
import { config } from '../renderer/renderer';

import type {
  LineLyrics,
  LyricProvider,
  LyricResult,
  SearchSongInfo,
} from '../types';

// How far (in seconds) a result's duration may be from the song's
const MAX_DURATION_DIFF = 15;
// Minimum artist similarity for a result to be considered
const MIN_ARTIST_RATIO = 0.9;
// Minimum title similarity for a result to count as the same title
const MIN_TITLE_RATIO = 0.85;
// Minimum album similarity for a result to count as a similar album
const MIN_ALBUM_RATIO = 0.9;
// Seconds of duration difference an album match is worth when ranking, so the
// release that was played wins over e.g. a Japanese edition or a live album,
// unless its duration is clearly further off.
const EXACT_ALBUM_BONUS = 5;
const SIMILAR_ALBUM_BONUS = 2;
// Seconds of duration difference it's worth for a result's lyrics to agree
// with all the other results. Breaks near-ties in favour of the lyrics most
// entries have (e.g. the Korean ones over a single Japanese upload).
const CONSENSUS_BONUS = 2;
// How much of each result's lyrics is compared for the consensus
const CONSENSUS_SAMPLE_LENGTH = 400;

// Words that mark a different version of a song. A result whose title has one
// of these, while the song's title doesn't, is most likely the wrong track.
const VERSION_MARKERS = [
  'instrumental',
  'karaoke',
  'remix',
  'acoustic',
  'live',
  'cover',
  'sped up',
  'slowed',
  'nightcore',
  'reverb',
  'demo',
  'a cappella',
  'acapella',
  'vip',
];

type LRCLIBItem = LRCLIBSearchResponse[number];

interface Candidate {
  item: LRCLIBItem;
  lines?: Omit<LineLyrics, 'status'>[];
  plain?: string;
  /** Start of the lyrics that would be shown, to compare results */
  sample: string;
  /** Detected language of the lyrics that would be shown */
  language?: LyricsLanguage;
  durationDiff: number;
  albumBonus: number;
  /** All lyric fields of the entry are the same lyrics */
  consistent: boolean;
  titleMatches: boolean;
  versionMismatch: boolean;
}

const splitArtists = (artists: string) =>
  artists
    .split(/[&,]|\s+(?:feat\.?|ft\.?|featuring|x|with)\s+/gi)
    .map((i) => i.trim().toLowerCase())
    .filter(Boolean);

const normalizeTitle = (title: string) =>
  title
    .toLowerCase()
    // Drop "(feat. X)", "[feat. X]" and "- feat. X" parts
    .replace(/[([]\s*(?:feat|ft|featuring|with)\b[^)\]]*[)\]]/g, '')
    .replace(/\s+-?\s*(?:feat|ft|featuring)\b.*$/g, '')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();

const versionMarkersOf = (title: string) => {
  const normalized = ` ${title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ')} `;
  return VERSION_MARKERS.filter((marker) => normalized.includes(` ${marker} `));
};

// Share of `text`'s letters that also appear in `reference`. Low when the two
// are in different languages/scripts (e.g. Japanese vs Korean lyrics).
const letterCoverage = (text: string, reference: string) => {
  const known = new Set(reference.toLowerCase().match(/[\p{L}\p{N}]/gu));
  const letters = text.toLowerCase().match(/[\p{L}\p{N}]/gu) ?? [];
  if (!letters.length) return 0;
  return letters.filter((c) => known.has(c)).length / letters.length;
};

// Some LRCLIB entries mix versions of a song across their fields (e.g.
// Japanese plainLyrics with Korean syncedLyrics). Two texts are considered the
// same lyrics when each one's letters mostly appear in the other.
const MIN_LETTER_COVERAGE = 0.8;

const sameLyrics = (a: string, b: string) =>
  letterCoverage(a, b) >= MIN_LETTER_COVERAGE &&
  letterCoverage(b, a) >= MIN_LETTER_COVERAGE;

/**
 * Timed lines of an entry, and whether its synced and plain lyrics agree.
 */
const parseTimedLines = (item: LRCLIBItem) => {
  let lines: ReturnType<typeof LRC.parse>['lines'] | undefined;
  try {
    lines = item.syncedLyrics ? LRC.parse(item.syncedLyrics).lines : undefined;
  } catch {
    // Treat unparsable synced lyrics as missing.
  }
  // Timed lyrics with no text at all are missing (so plain lyrics are used);
  // blank lines among real ones are kept as instrumental breaks
  if (!lines?.some((l) => l.text.trim())) lines = undefined;

  const lrcText = lines?.map((l) => l.text).join('\n') ?? '';
  const plainText = item.plainLyrics ?? '';
  const consistent =
    !lrcText.trim() || !plainText.trim() || sameLyrics(lrcText, plainText);

  return { lines, consistent };
};

export class LRCLib implements LyricProvider {
  name = 'LRCLib';
  baseUrl = 'https://lrclib.net';

  private async fetchResults(
    params: Record<string, string>,
  ): Promise<LRCLIBSearchResponse> {
    const query = new URLSearchParams(params);
    const response = await fetch(
      `${this.baseUrl}/api/search?${query.toString()}`,
    );

    if (!response.ok) {
      throw new Error(`bad HTTPStatus(${response.statusText})`);
    }

    const data = (await response.json()) as LRCLIBSearchResponse;
    if (!data || !Array.isArray(data)) {
      throw new Error(`Expected an array, instead got ${typeof data}`);
    }

    return data;
  }

  private artistRatio(
    artist: string,
    tags: string[] | undefined,
    itemArtistName: string,
  ) {
    const artists = splitArtists(artist);
    const itemArtists = splitArtists(itemArtistName);

    let ratio = 0;
    for (const a of artists) {
      for (const b of itemArtists) {
        ratio = Math.max(ratio, jaroWinkler(a, b), jaroWinkler(b, a));
      }
    }

    // If direct artist match is below threshold and we have tags, try matching with tags
    if (ratio <= MIN_ARTIST_RATIO && tags && tags.length > 0) {
      const filteredTags = tags
        .map((tag) => tag.toLowerCase())
        .filter((tag) => tag !== artist.toLowerCase());

      for (const tag of filteredTags) {
        for (const b of itemArtists) {
          ratio = Math.max(ratio, jaroWinkler(tag, b), jaroWinkler(b, tag));
        }
      }
    }

    return ratio;
  }

  private toCandidates(
    data: LRCLIBSearchResponse,
    {
      title,
      alternativeTitle,
      artist,
      album,
      songDuration,
      tags,
    }: SearchSongInfo,
  ): Candidate[] {
    const songAlbum = album ? normalizeTitle(album) : '';
    const titles = [title, alternativeTitle]
      .filter((t): t is string => !!t)
      .map(normalizeTitle);
    const songMarkers = new Set(
      [title, alternativeTitle]
        .filter((t): t is string => !!t)
        .flatMap(versionMarkersOf),
    );

    const candidates: Candidate[] = [];
    for (const item of data) {
      if (item.instrumental) continue;

      const durationDiff = Math.abs(item.duration - songDuration);
      if (durationDiff > MAX_DURATION_DIFF) continue;

      if (this.artistRatio(artist, tags, item.artistName) <= MIN_ARTIST_RATIO) {
        continue;
      }

      const { lines, consistent } = parseTimedLines(item);
      const plain = item.plainLyrics?.trim() ? item.plainLyrics : undefined;
      if (!lines && !plain) continue;

      const itemTitle = normalizeTitle(item.trackName);
      const titleMatches = titles.some(
        (t) => jaroWinkler(t, itemTitle) >= MIN_TITLE_RATIO,
      );
      const versionMismatch = versionMarkersOf(item.trackName).some(
        (marker) => !songMarkers.has(marker),
      );

      let albumBonus = 0;
      if (songAlbum && item.albumName) {
        const itemAlbum = normalizeTitle(item.albumName);
        if (itemAlbum === songAlbum) albumBonus = EXACT_ALBUM_BONUS;
        else if (jaroWinkler(songAlbum, itemAlbum) >= MIN_ALBUM_RATIO) {
          albumBonus = SIMILAR_ALBUM_BONUS;
        }
      }

      const shownText = lines?.map((l) => l.text).join('\n') ?? plain ?? '';

      candidates.push({
        item,
        lines,
        plain,
        sample: shownText.slice(0, CONSENSUS_SAMPLE_LENGTH),
        language: detectLyricsLanguage(shownText),
        durationDiff,
        albumBonus,
        consistent,
        titleMatches,
        versionMismatch,
      });
    }

    return candidates;
  }

  /**
   * Best first: the language the user picked for this song, then same
   * version of the song, then synced lyrics over plain ones,
   * then entries whose lyric fields agree (mixed-up entries are often the
   * wrong language), then matching title, then closest duration (with a head
   * start for results from the same album, or agreeing with most others).
   */
  private rank(candidates: Candidate[], preferred: LyricsLanguage | null) {
    const consensus = new Map<Candidate, number>();
    for (const c of candidates) {
      const others = candidates.filter((o) => o !== c && o.sample);
      const agreeing = others.filter((o) => sameLyrics(c.sample, o.sample));
      consensus.set(
        c,
        others.length ? (agreeing.length / others.length) * CONSENSUS_BONUS : 0,
      );
    }

    const score = (c: Candidate) =>
      c.durationDiff - c.albumBonus - (consensus.get(c) ?? 0);

    return candidates.sort(
      (a, b) =>
        Number(b.language === preferred) - Number(a.language === preferred) ||
        Number(a.versionMismatch) - Number(b.versionMismatch) ||
        Number(!!b.lines) - Number(!!a.lines) ||
        Number(b.consistent) - Number(a.consistent) ||
        Number(b.titleMatches) - Number(a.titleMatches) ||
        score(a) - score(b),
    );
  }

  async search(songInfo: SearchSongInfo): Promise<LyricResult | null> {
    const { title, alternativeTitle, artist, album, videoId } = songInfo;
    const preferred = getPreferredLanguage(videoId);

    // Searches from most to least specific. Each one only runs while no
    // good result (in the preferred language, if any) has been found yet.
    const searches: Record<string, string>[] = [];
    if (album) {
      searches.push({
        artist_name: artist,
        track_name: title,
        album_name: album,
      });
    }
    searches.push({ artist_name: artist, track_name: title });
    if (config()?.showLyricsEvenIfInexact) {
      searches.push({ q: alternativeTitle || title });
      if (alternativeTitle) searches.push({ q: title });
    }

    const seen = new Set<number>();
    const candidates: Candidate[] = [];
    for (const params of searches) {
      let data: LRCLIBSearchResponse;
      try {
        data = await this.fetchResults(params);
      } catch (error) {
        // A failing fallback search shouldn't throw away what was found
        if (candidates.length) break;
        throw error;
      }

      const fresh = data.filter((item) => !seen.has(item.id));
      fresh.forEach((item) => seen.add(item.id));
      candidates.push(...this.toCandidates(fresh, songInfo));

      // Stop once a result passes every check, not just any result. Without a
      // preferred language, a romanized match from the album search doesn't
      // stop the track-only one, which may find the lyrics in the song's own
      // script (and so let the user pick between them).
      const isGoodLanguage = (c: Candidate) =>
        preferred
          ? c.language === preferred
          : c.language !== 'romanized' || !params.album_name;
      if (
        candidates.some(
          (c) =>
            c.lines &&
            c.consistent &&
            c.titleMatches &&
            !c.versionMismatch &&
            isGoodLanguage(c),
        )
      ) {
        break;
      }
    }

    const best = this.rank(candidates, preferred)[0];
    if (!best) return null;

    return {
      title: best.item.trackName,
      artists: best.item.artistName.split(/[&,]/g),
      lines: best.lines?.map((l) => ({
        ...l,
        status: 'upcoming' as const,
      })),
      lyrics: best.plain,
      language: best.language,
      languages: [
        ...new Set(
          candidates
            .map((c) => c.language)
            .filter((l): l is LyricsLanguage => !!l),
        ),
      ],
    };
  }
}

type LRCLIBSearchResponse = {
  id: number;
  name: string;
  trackName: string;
  artistName: string;
  albumName: string;
  duration: number;
  instrumental: boolean;
  plainLyrics: string;
  syncedLyrics: string;
}[];
