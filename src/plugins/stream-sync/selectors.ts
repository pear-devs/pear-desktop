/**
 * Isolated DOM/player selectors and HTMLVideoElement helpers.
 *
 * This file contains zero synchronization logic: no relay state, no drift
 * calculation, and no timers. The renderer composes these primitives; the
 * main-process engine decides when to call them.
 */

export const SELECTORS = {
  /**
   * YouTube Music's main playback element, in priority order. Queried as
   * separate selectors (see getVideoElement) because a comma-joined list
   * returns the first document-order match, ignoring priority.
   */
  video: ['video.html5-main-video', 'ytmusic-player video', 'video'],
  player: 'ytmusic-player',
  playerBar: 'ytmusic-player-bar',
  title:
    'ytmusic-player-bar .title, ytmusic-player-bar yt-formatted-string.title, ytmusic-player-bar #song-title',
  artist:
    'ytmusic-player-bar .byline, ytmusic-player-bar .subtitle, ytmusic-player-bar yt-formatted-string.byline',
  ad: 'ytmusic-player .ad-showing, ytmusic-player .ytp-ad-player-overlay, .ytp-ad-player-overlay, .ytp-ad-module',
} as const;

const MIN_PLAYBACK_RATE = 0.25;
const MAX_PLAYBACK_RATE = 4;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function getVideoElement(): HTMLVideoElement | null {
  if (typeof document === 'undefined') return null;
  for (const selector of SELECTORS.video) {
    const el = document.querySelector<HTMLVideoElement>(selector);
    if (el) return el;
  }
  return null;
}

export function getPlayerElement(): HTMLElement | null {
  if (typeof document === 'undefined') return null;
  return document.querySelector<HTMLElement>(SELECTORS.player);
}

/** Current `video.playbackRate` (defaults to 1 when no video exists). */
export function getPlaybackRate(): number {
  const video = getVideoElement();
  const rate = video?.playbackRate;
  return typeof rate === 'number' && Number.isFinite(rate) && rate > 0
    ? rate
    : 1;
}

/** Set `video.playbackRate`; returns false when the video is unavailable. */
export function setPlaybackRate(rate: number): boolean {
  if (!Number.isFinite(rate)) return false;
  const video = getVideoElement();
  if (!video) return false;
  video.playbackRate = clamp(rate, MIN_PLAYBACK_RATE, MAX_PLAYBACK_RATE);
  return true;
}

/** Current `video.currentTime` in seconds (0 when no video exists). */
export function getCurrentTime(): number {
  const video = getVideoElement();
  const time = video?.currentTime;
  return typeof time === 'number' && Number.isFinite(time) ? time : 0;
}

/** Set `video.currentTime`; returns false when the video is unavailable. */
export function setCurrentTime(seconds: number): boolean {
  if (!Number.isFinite(seconds)) return false;
  const video = getVideoElement();
  if (!video) return false;
  const duration =
    typeof video.duration === 'number' &&
    Number.isFinite(video.duration) &&
    video.duration > 0
      ? video.duration
      : null;
  const target = Math.max(0, seconds);
  video.currentTime = duration !== null ? Math.min(target, duration) : target;
  return true;
}

/** Start playback via `video.play()`. */
export async function playVideo(): Promise<boolean> {
  const video = getVideoElement();
  if (!video) return false;
  try {
    await video.play();
    return true;
  } catch {
    return false;
  }
}

export function isMuted(): boolean {
  const video = getVideoElement();
  return video ? video.muted : false;
}

export function toggleMuted(): boolean {
  const video = getVideoElement();
  if (!video) return false;
  video.muted = !video.muted;
  return video.muted;
}

/** Pause playback via `video.pause()`. */
export function pauseVideo(): boolean {
  const video = getVideoElement();
  if (!video) return false;
  video.pause();
  return true;
}

export function isPaused(): boolean {
  const video = getVideoElement();
  return video ? video.paused : true;
}

export function getDuration(): number {
  const video = getVideoElement();
  const duration = video?.duration;
  return typeof duration === 'number' &&
    Number.isFinite(duration) &&
    duration > 0
    ? duration
    : 0;
}

export function isSeeking(): boolean {
  return getVideoElement()?.seeking === true;
}

export function getVideoId(): string | null {
  if (typeof document !== 'undefined') {
    for (const q of ['#movie_player', 'ytmusic-player']) {
      const el = document.querySelector(q) as {
        getVideoData?: () => { video_id?: string };
      } | null;
      const id = el?.getVideoData?.()?.video_id;
      if (typeof id === 'string' && id.length > 0) return id;
    }
  }
  if (typeof location !== 'undefined') {
    try {
      const url = new URL(location.href);
      const fromQuery = url.searchParams.get('v');
      if (fromQuery && fromQuery.length > 0) return fromQuery;
      const fromPath = /\/watch\/([A-Za-z0-9_-]{6,})/.exec(url.pathname);
      if (fromPath?.[1]) return fromPath[1];
    } catch {
      // Fall through to DOM link inspection.
    }
  }
  if (typeof document === 'undefined') return null;
  const link = document.querySelector<HTMLAnchorElement>(
    'ytmusic-player-bar a[href*="watch?v="]',
  );
  const href = link?.getAttribute('href');
  if (!href) return null;
  try {
    const parsed = new URL(href, 'https://music.youtube.com');
    return parsed.searchParams.get('v');
  } catch {
    return null;
  }
}

function cleanText(value: string | null | undefined): string | null {
  const text =
    typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
  return text.length > 0 ? text : null;
}

export function getTitle(): string | null {
  if (typeof document === 'undefined') return null;
  return cleanText(document.querySelector(SELECTORS.title)?.textContent);
}

export function getArtist(): string | null {
  if (typeof document === 'undefined') return null;
  const raw = cleanText(document.querySelector(SELECTORS.artist)?.textContent);
  if (!raw) return null;
  // YouTube Music renders "Artist • Album • Year" in the byline.
  const first = raw.split(/\s*[•·]\s*/)[0];
  return cleanText(first);
}

export function isAdPlaying(): boolean {
  if (typeof document === 'undefined') return false;
  if (document.querySelector(SELECTORS.ad)) return true;
  return document.body?.classList.contains('ad-showing') === true;
}
