import { jaroWinkler } from '@skyra/jaro-winkler';

import { LRC } from '../parsers/lrc';
import { netFetch } from '../renderer';
import { config } from '../renderer/renderer';

import type { LyricProvider, LyricResult, SearchSongInfo } from '../types';

const NETEASE_HEADERS = {
  'Referer': 'https://music.163.com/',
  'Cookie': 'appver=1.5.0.75771; os=pc',
  'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36',
};

const MAX_LYRIC_CANDIDATES = 3;

const splitArtists = (value: string): string[] =>
  value
    .split(/[&,、/]/g)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

const computeArtistSimilarity = (
  targetArtist: string,
  candidateArtists: string[],
  tags?: string[],
): number => {
  const targets = splitArtists(targetArtist);
  if (tags?.length) {
    for (const tag of tags) {
      const normalized = tag.trim().toLowerCase();
      if (normalized && !targets.includes(normalized)) {
        targets.push(normalized);
      }
    }
  }

  const candidates = candidateArtists.flatMap(splitArtists);
  if (!targets.length || !candidates.length) return 0;

  let best = 0;
  for (const a of targets) {
    for (const b of candidates) {
      best = Math.max(best, jaroWinkler(a, b), jaroWinkler(b, a));
    }
  }
  return best;
};

const scoreSong = (
  song: NetEaseSong,
  { title, alternativeTitle, artist, songDuration, tags }: SearchSongInfo,
): number => {
  const candidateTitle = song.name.toLowerCase();
  const titleSimilarity = Math.max(
    jaroWinkler(title.toLowerCase(), candidateTitle),
    alternativeTitle
      ? jaroWinkler(alternativeTitle.toLowerCase(), candidateTitle)
      : 0,
  );
  const artistSimilarity = computeArtistSimilarity(
    artist,
    song.artists?.map((a) => a.name) ?? [],
    tags,
  );

  let durationScore = 0;
  if (songDuration > 0 && song.duration > 0) {
    const candidateDurationSec = song.duration / 1000;
    const diffSec = Math.abs(candidateDurationSec - songDuration);
    const penalty = diffSec / 30;
    durationScore = Math.max(0, 1 - penalty);
  }

  const weightedTitle = titleSimilarity * 2;
  const weightedArtist = artistSimilarity * 2;
  return weightedTitle + weightedArtist + durationScore;
};

export class NetEase implements LyricProvider {
  public name = 'NetEase';
  public baseUrl = 'https://music.163.com';

  private async searchSongs(query: string): Promise<NetEaseSong[]> {
    const searchUrl = new URL(`${this.baseUrl}/api/search/get`);
    searchUrl.searchParams.set('s', query);
    searchUrl.searchParams.set('type', '1');
    searchUrl.searchParams.set('limit', '5');
    searchUrl.searchParams.set('offset', '0');

    const [status, body] = await netFetch(searchUrl.toString(), {
      method: 'GET',
      credentials: 'omit',
      headers: NETEASE_HEADERS,
    });

    if (status < 200 || status >= 300) {
      throw new Error(`bad HTTPStatus(${status})`);
    }

    const data = JSON.parse(body) as NetEaseSearchResponse;
    return data.result?.songs ?? [];
  }

  private async fetchSongLyric(songId: number): Promise<NetEaseLyricResponse> {
    const lyricUrl = `${this.baseUrl}/api/song/lyric?id=${songId}&lv=1&kv=1&tv=-1`;
    const [status, body] = await netFetch(lyricUrl, {
      method: 'GET',
      credentials: 'omit',
      headers: NETEASE_HEADERS,
    });

    if (status < 200 || status >= 300) {
      throw new Error(`bad HTTPStatus(${status})`);
    }

    return JSON.parse(body) as NetEaseLyricResponse;
  }

  public async search(songInfo: SearchSongInfo): Promise<LyricResult | null> {
    const { title, alternativeTitle, artist, songDuration, tags } = songInfo;

    let songs = await this.searchSongs(`${artist} ${title}`);
    if (songs.length === 0 && alternativeTitle) {
      songs = await this.searchSongs(`${artist} ${alternativeTitle}`);
    }

    if (songs.length === 0) {
      return null;
    }

    const allowInexact = config()?.showLyricsEvenIfInexact ?? true;
    let candidates = [...songs];

    if (!allowInexact) {
      candidates = candidates.filter((song) => {
        const artistSim = computeArtistSimilarity(
          artist,
          song.artists?.map((a) => a.name) ?? [],
          tags,
        );
        const titleSim = Math.max(
          jaroWinkler(title.toLowerCase(), song.name.toLowerCase()),
          alternativeTitle
            ? jaroWinkler(
                alternativeTitle.toLowerCase(),
                song.name.toLowerCase(),
              )
            : 0,
        );
        const candidateDurationSec = song.duration / 1000;
        const withinDuration =
          songDuration <= 0 ||
          !song.duration ||
          Math.abs(candidateDurationSec - songDuration) <= 15;

        return artistSim > 0.7 && titleSim > 0.7 && withinDuration;
      });
    }

    candidates.sort((a, b) => scoreSong(b, songInfo) - scoreSong(a, songInfo));

    for (const song of candidates.slice(0, MAX_LYRIC_CANDIDATES)) {
      const lyricData = await this.fetchSongLyric(song.id);
      if (lyricData.nolyric || lyricData.uncollected) continue;

      const raw = lyricData.lrc?.lyric;
      if (!raw?.trim()) continue;

      const parsed = LRC.parse(raw);
      const artists = song.artists?.map((a) => a.name).filter(Boolean) ?? [
        artist,
      ];

      if (
        parsed.lines.length > 0 &&
        parsed.lines.some((line) => line.text.trim().length > 0)
      ) {
        return {
          title: song.name || title,
          artists,
          lines: parsed.lines.map((line) => ({
            ...line,
            status: 'upcoming' as const,
          })),
        };
      }

      const plainLines = raw
        .replace(/^\uFEFF/, '')
        .split('\n')
        .map((line) => line.trim())
        .filter(
          (line) =>
            line.length > 0 && !(line.startsWith('{') && line.endsWith('}')),
        );

      if (plainLines.length > 0) {
        return {
          title: song.name || title,
          artists,
          lyrics: plainLines.join('\n'),
        };
      }
    }

    return null;
  }
}

interface NetEaseArtist {
  id: number;
  name: string;
}

interface NetEaseSong {
  id: number;
  name: string;
  duration: number;
  artists?: NetEaseArtist[];
}

interface NetEaseSearchResponse {
  code?: number;
  result?: {
    songs?: NetEaseSong[];
  };
}

interface NetEaseLyricResponse {
  code?: number;
  nolyric?: boolean;
  uncollected?: boolean;
  lrc?: {
    version?: number;
    lyric?: string;
  };
}
