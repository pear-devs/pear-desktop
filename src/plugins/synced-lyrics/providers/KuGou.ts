import { jaroWinkler } from '@skyra/jaro-winkler';

import { LRC } from '../parsers/lrc';
import { netFetch } from '../renderer';
import { config } from '../renderer/renderer';

import type { LyricProvider, LyricResult, SearchSongInfo } from '../types';

const KUGOU_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64)',
};

const MAX_LYRIC_CANDIDATES = 3;

const decodeBase64Utf8 = (base64: string): string => {
  const binary = atob(base64.replace(/\s+/g, ''));
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  return new TextDecoder('utf-8').decode(bytes).replace(/^\uFEFF/, '');
};

const stripHtmlTags = (value: string): string =>
  value.replace(/<\/?[^>]+(>|$)/g, '').trim();

const scoreCandidate = (
  candidate: KuGouLyricCandidate,
  songDuration: number,
  title: string,
  alternativeTitle?: string,
): number => {
  const candidateTitle = candidate.song?.toLowerCase() ?? '';
  const titleSim = Math.max(
    jaroWinkler(title.toLowerCase(), candidateTitle),
    alternativeTitle
      ? jaroWinkler(alternativeTitle.toLowerCase(), candidateTitle)
      : 0,
  );
  const apiScore = (candidate.score ?? 0) / 100;

  let durationScore = 0;
  if (songDuration > 0 && candidate.duration > 0) {
    const candidateDurationSec = candidate.duration / 1000;
    const diffSec = Math.abs(candidateDurationSec - songDuration);
    const penalty = diffSec / 30;
    durationScore = Math.max(0, 1 - penalty);
  }

  const weightedTitle = titleSim * 2;
  return weightedTitle + durationScore + apiScore;
};

export class KuGou implements LyricProvider {
  public name = 'KuGou Music';
  public baseUrl = 'https://lyrics.kugou.com';

  private async lookupTrackHash(
    artist: string,
    title: string,
    songDuration: number,
  ): Promise<{ hash: string; durationMs: number }> {
    let hash = '';
    let durationMs = Math.max(0, Math.round(songDuration * 1000));

    try {
      const songSearchUrl = new URL(
        'https://songsearch.kugou.com/song_search_v2',
      );
      songSearchUrl.searchParams.set('keyword', `${artist} ${title}`);
      songSearchUrl.searchParams.set('page', '1');
      songSearchUrl.searchParams.set('pagesize', '5');

      const [status, body] = await netFetch(songSearchUrl.toString(), {
        method: 'GET',
        headers: KUGOU_HEADERS,
      });

      if (status >= 200 && status < 300) {
        const songData = JSON.parse(body) as KuGouSongSearchResponse;
        const tracks = songData.data?.lists ?? [];
        if (tracks.length > 0) {
          const sortedTracks = [...tracks].sort((a, b) => {
            const diffA =
              songDuration > 0 && a.Duration
                ? Math.abs(a.Duration - songDuration)
                : 0;
            const diffB =
              songDuration > 0 && b.Duration
                ? Math.abs(b.Duration - songDuration)
                : 0;
            if (Math.abs(diffA - diffB) > 2) {
              return diffA - diffB;
            }
            const simA = jaroWinkler(
              title.toLowerCase(),
              stripHtmlTags(a.SongName ?? '').toLowerCase(),
            );
            const simB = jaroWinkler(
              title.toLowerCase(),
              stripHtmlTags(b.SongName ?? '').toLowerCase(),
            );
            return simB - simA;
          });

          const bestTrack = sortedTracks[0];
          if (bestTrack) {
            hash = bestTrack.FileHash ?? '';
            if (bestTrack.Duration) {
              durationMs = bestTrack.Duration * 1000;
            }
          }
        }
      }
    } catch {
      // Fall back to keyword + songDuration when song_search_v2 fails
    }

    return { hash, durationMs };
  }

  private async searchCandidates(
    keyword: string,
    durationMs: number,
    hash?: string,
  ): Promise<KuGouLyricCandidate[]> {
    const searchUrl = new URL(`${this.baseUrl}/search`);
    searchUrl.searchParams.set('ver', '1');
    searchUrl.searchParams.set('man', 'yes');
    searchUrl.searchParams.set('client', 'pc');
    searchUrl.searchParams.set('keyword', keyword);
    if (durationMs > 0) {
      searchUrl.searchParams.set('duration', String(durationMs));
    }
    if (hash) {
      searchUrl.searchParams.set('hash', hash);
    }

    const [status, body] = await netFetch(searchUrl.toString(), {
      method: 'GET',
      headers: KUGOU_HEADERS,
    });

    if (status < 200 || status >= 300) {
      throw new Error(`bad HTTPStatus(${status})`);
    }

    const data = JSON.parse(body) as KuGouLyricSearchResponse;
    return data.candidates ?? [];
  }

  private async downloadLyric(
    candidate: KuGouLyricCandidate,
  ): Promise<string | null> {
    const downloadUrl = new URL(`${this.baseUrl}/download`);
    downloadUrl.searchParams.set('ver', '1');
    downloadUrl.searchParams.set('client', 'pc');
    downloadUrl.searchParams.set('id', candidate.id);
    downloadUrl.searchParams.set('accesskey', candidate.accesskey);
    downloadUrl.searchParams.set('fmt', 'lrc');
    downloadUrl.searchParams.set('charset', 'utf8');

    const [status, body] = await netFetch(downloadUrl.toString(), {
      method: 'GET',
      headers: KUGOU_HEADERS,
    });

    if (status < 200 || status >= 300) {
      throw new Error(`bad HTTPStatus(${status})`);
    }

    const data = JSON.parse(body) as KuGouDownloadResponse;
    if (!data.content) return null;

    return decodeBase64Utf8(data.content);
  }

  public async search({
    title,
    alternativeTitle,
    artist,
    songDuration,
  }: SearchSongInfo): Promise<LyricResult | null> {
    const { hash, durationMs } = await this.lookupTrackHash(
      artist,
      title,
      songDuration,
    );

    let candidates = await this.searchCandidates(
      `${artist} - ${title}`,
      durationMs,
      hash,
    );

    if (candidates.length === 0 && hash) {
      candidates = await this.searchCandidates(
        `${artist} - ${title}`,
        durationMs,
      );
    }

    if (candidates.length === 0 && alternativeTitle) {
      candidates = await this.searchCandidates(
        `${artist} - ${alternativeTitle}`,
        durationMs,
      );
    }

    if (candidates.length === 0) {
      return null;
    }

    const allowInexact = config()?.showLyricsEvenIfInexact ?? true;
    let filtered = [...candidates];

    if (!allowInexact && songDuration > 0) {
      filtered = filtered.filter((candidate) => {
        if (!candidate.duration) return true;
        const candidateDurationSec = candidate.duration / 1000;
        return Math.abs(candidateDurationSec - songDuration) <= 15;
      });
    }

    filtered.sort(
      (a, b) =>
        scoreCandidate(b, songDuration, title, alternativeTitle) -
        scoreCandidate(a, songDuration, title, alternativeTitle),
    );

    for (const candidate of filtered.slice(0, MAX_LYRIC_CANDIDATES)) {
      const decodedLrc = await this.downloadLyric(candidate);
      if (!decodedLrc?.trim()) continue;

      const parsed = LRC.parse(decodedLrc);
      const artists = candidate.singer
        ? candidate.singer
            .split(/[&,、/]/g)
            .map((s) => s.trim())
            .filter(Boolean)
        : [artist];

      if (
        parsed.lines.length > 0 &&
        parsed.lines.some((line) => line.text.trim().length > 0)
      ) {
        return {
          title: candidate.song || title,
          artists,
          lines: parsed.lines.map((line) => ({
            ...line,
            status: 'upcoming' as const,
          })),
        };
      }

      const plainLines = decodedLrc
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && !/^\[.+\]$/.test(line));

      if (plainLines.length > 0) {
        return {
          title: candidate.song || title,
          artists,
          lyrics: plainLines.join('\n'),
        };
      }
    }

    return null;
  }
}

interface KuGouSongItem {
  SongName?: string;
  SingerName?: string;
  FileHash?: string;
  Duration?: number;
}

interface KuGouSongSearchResponse {
  data?: {
    lists?: KuGouSongItem[];
  };
}

interface KuGouLyricCandidate {
  id: string;
  accesskey: string;
  song?: string;
  singer?: string;
  duration: number;
  score?: number;
}

interface KuGouLyricSearchResponse {
  candidates?: KuGouLyricCandidate[];
}

interface KuGouDownloadResponse {
  content?: string;
}
