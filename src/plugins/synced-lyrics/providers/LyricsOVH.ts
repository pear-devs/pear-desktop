import { netFetch } from '../renderer';
import { config } from '../renderer/renderer';

import type { LyricProvider, LyricResult, SearchSongInfo } from '../types';

const cleanPrimaryArtist = (artist: string): string =>
  artist.split(/\s*(?:[,&、]|feat\.?|ft\.?)\s*/i)[0]?.trim() || artist.trim();

const cleanTrackTitle = (title: string): string =>
  title
    .replace(
      /\s*[([]\s*(?:feat\.?|ft\.?|official|video|audio|lyric|remaster).*?[)\]]/gi,
      '',
    )
    .trim() || title.trim();

export class LyricsOVH implements LyricProvider {
  public name = 'LYRICS.OVH';
  public baseUrl = 'https://api.lyrics.ovh';

  public async search({
    title,
    alternativeTitle,
    artist,
  }: SearchSongInfo): Promise<LyricResult | null> {
    const queries: [string, string][] = [];
    const seen = new Set<string>();

    const addQuery = (queryArtist: string, queryTitle: string) => {
      const trimmedArtist = queryArtist.trim();
      const trimmedTitle = queryTitle.trim();
      if (!trimmedArtist || !trimmedTitle) return;

      const key = `${trimmedArtist.toLowerCase()}\0${trimmedTitle.toLowerCase()}`;
      if (seen.has(key)) return;
      seen.add(key);
      queries.push([trimmedArtist, trimmedTitle]);
    };

    addQuery(artist, title);
    if (alternativeTitle) {
      addQuery(artist, alternativeTitle);
    }

    if (config()?.showLyricsEvenIfInexact ?? true) {
      const primaryArtist = cleanPrimaryArtist(artist);
      const cleanedTitle = cleanTrackTitle(title);
      addQuery(primaryArtist, title);
      addQuery(artist, cleanedTitle);
      addQuery(primaryArtist, cleanedTitle);
      if (alternativeTitle) {
        addQuery(primaryArtist, cleanTrackTitle(alternativeTitle));
      }
    }

    for (const [queryArtist, queryTitle] of queries) {
      const url = `${this.baseUrl}/v1/${encodeURIComponent(queryArtist)}/${encodeURIComponent(queryTitle)}`;
      const [status, body] = await netFetch(url);

      if (status === 404) {
        continue;
      }

      if (status < 200 || status >= 300) {
        throw new Error(`bad HTTPStatus(${status})`);
      }

      const data = JSON.parse(body) as LyricsOVHResponse;
      const lyrics = data.lyrics?.replace(/\r\n/g, '\n').trim();
      if (!lyrics) continue;

      if (lyrics.toLowerCase().replace(/[[\]]/g, '') === 'instrumental') {
        return null;
      }

      return {
        title,
        artists: [artist],
        lyrics,
      };
    }

    return null;
  }
}

interface LyricsOVHResponse {
  lyrics?: string;
  error?: string;
}
