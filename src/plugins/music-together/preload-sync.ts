export type PrepareTrackPayload = {
  prepareId?: string;
  videoId: string;
  index?: number;
  startAt: number;
  autoPlay: boolean;
};

export type TrackReadyPayload = {
  prepareId?: string;
  videoId: string;
  ready: boolean;
};

export type StartSyncPayload = {
  prepareId?: string;
  videoId: string;
  index?: number;
  startAt: number;
  sentAt: number;
  autoPlay: boolean;
};

export type PreloadStatus = {
  videoId: string;
  readyCount: number;
  totalCount: number;
  timedOut: boolean;
};

export class PreloadCoordinator {
  private prepareId = '';
  private videoId = '';
  private expectedPeers = new Set<string>();
  private readyPeers = new Set<string>();
  private hostReady = false;
  private finished = true;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private onComplete: ((status: PreloadStatus) => void) | null = null;

  start(
    videoId: string,
    peerIds: string[],
    timeoutMs: number,
    onComplete: (status: PreloadStatus) => void,
    prepareId = `${videoId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  ) {
    this.cancel();
    this.prepareId = prepareId;
    this.videoId = videoId;
    this.expectedPeers = new Set(peerIds);
    this.readyPeers = new Set();
    this.hostReady = false;
    this.finished = false;
    this.onComplete = onComplete;

    this.timer = setTimeout(() => {
      this.finish(true);
    }, timeoutMs);
    return this.prepareId;
  }

  get currentPrepareId() {
    return this.prepareId;
  }

  markHostReady(videoId: string, prepareId?: string) {
    if (this.finished || videoId !== this.videoId) return;
    if (prepareId !== undefined && prepareId !== this.prepareId) return;
    this.hostReady = true;
    this.check();
  }

  markPeerReady(peerId: string, videoId: string, prepareId?: string) {
    if (this.finished || videoId !== this.videoId) return;
    if (prepareId !== undefined && prepareId !== this.prepareId) return;
    if (!this.expectedPeers.has(peerId)) return;
    this.readyPeers.add(peerId);
    this.check();
  }

  removePeer(peerId: string) {
    if (this.finished) return;
    if (this.expectedPeers.delete(peerId)) {
      this.readyPeers.delete(peerId);
      this.check();
    }
  }

  getProgress(): PreloadStatus {
    const total = this.expectedPeers.size + 1;
    const ready = this.readyPeers.size + (this.hostReady ? 1 : 0);
    return {
      videoId: this.videoId,
      readyCount: ready,
      totalCount: total,
      timedOut: false,
    };
  }

  isPendingFor(videoId: string, prepareId?: string) {
    if (this.finished || this.videoId !== videoId) return false;
    if (prepareId !== undefined && prepareId !== this.prepareId) return false;
    return true;
  }

  cancel() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.finished = true;
    this.onComplete = null;
  }

  private check() {
    if (this.finished) return;
    if (this.hostReady && this.readyPeers.size >= this.expectedPeers.size) {
      this.finish(false);
    }
  }

  private finish(timedOut: boolean) {
    if (this.finished) return;
    this.finished = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const status: PreloadStatus = {
      videoId: this.videoId,
      readyCount: this.readyPeers.size + (this.hostReady ? 1 : 0),
      totalCount: this.expectedPeers.size + 1,
      timedOut,
    };
    const cb = this.onComplete;
    this.onComplete = null;
    cb?.(status);
  }
}

export async function waitForMediaReady(
  videoId: string,
  getCurrentVideoId: () => string | undefined,
  getMedia: () => HTMLVideoElement | null,
  timeoutMs = 4500,
): Promise<boolean> {
  const isReady = () => {
    const media = getMedia();
    if (!media) return false;
    if (videoId && getCurrentVideoId() !== videoId) return false;
    // HAVE_FUTURE_DATA (3) or HAVE_ENOUGH_DATA (4)
    return media.readyState >= 3;
  };

  if (isReady()) return true;

  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearInterval(poll);
      clearTimeout(timer);
      const media = getMedia();
      media?.removeEventListener('canplay', onEvent);
      media?.removeEventListener('canplaythrough', onEvent);
      resolve(ok);
    };
    const onEvent = () => {
      if (isReady()) finish(true);
    };

    const media = getMedia();
    media?.addEventListener('canplay', onEvent);
    media?.addEventListener('canplaythrough', onEvent);

    const poll = setInterval(() => {
      if (isReady()) finish(true);
    }, 80);

    const timer = setTimeout(() => finish(false), timeoutMs);
  });
}

/**
 * Prevents YouTube Music from auto-playing during a synchronized preload barrier.
 * Returns a release() function that cleanly removes all listeners and timers.
 */
export function holdMediaPaused(
  pausePlayer: () => void,
  getMedia: () => HTMLVideoElement | null,
): () => void {
  let released = false;
  let boundMedia: HTMLVideoElement | null = null;

  const enforcePause = () => {
    if (released) return;
    try {
      pausePlayer();
    } catch {
      // ignore
    }
    const media = getMedia();
    if (media && !media.paused) {
      try {
        media.pause();
      } catch {
        // ignore
      }
    }
  };

  const rebind = () => {
    if (released) return;
    const media = getMedia();
    if (media === boundMedia) return;
    if (boundMedia) {
      boundMedia.removeEventListener('play', enforcePause);
      boundMedia.removeEventListener('playing', enforcePause);
    }
    boundMedia = media;
    if (boundMedia) {
      boundMedia.addEventListener('play', enforcePause);
      boundMedia.addEventListener('playing', enforcePause);
    }
  };

  rebind();
  enforcePause();
  const interval = setInterval(() => {
    rebind();
    enforcePause();
  }, 100);

  return () => {
    if (released) return;
    released = true;
    clearInterval(interval);
    if (boundMedia) {
      boundMedia.removeEventListener('play', enforcePause);
      boundMedia.removeEventListener('playing', enforcePause);
      boundMedia = null;
    }
  };
}

export function shouldPreloadNext(
  currentTime: number,
  duration: number,
  leadSeconds = 15,
): boolean {
  if (!Number.isFinite(currentTime) || !Number.isFinite(duration)) return false;
  if (duration <= 0) return false;
  const remaining = duration - currentTime;
  return remaining > 0 && remaining <= leadSeconds;
}

const warmedVideoIds = new Set<string>();

/**
 * Lightly warms the browser cache for an upcoming track without interrupting
 * current playback or consuming significant CPU/bandwidth.
 */
export function warmNextTrack(videoId: string): void {
  if (!videoId || warmedVideoIds.has(videoId)) return;
  warmedVideoIds.add(videoId);
  if (warmedVideoIds.size > 32) {
    const first = warmedVideoIds.values().next().value;
    if (first) warmedVideoIds.delete(first);
  }

  try {
    if (typeof Image !== 'undefined') {
      const img = new Image();
      img.decoding = 'async';
      img.src = `https://i.ytimg.com/vi/${encodeURIComponent(videoId)}/hqdefault.jpg`;
    }
  } catch {
    // ignore
  }

  try {
    if (typeof fetch !== 'undefined') {
      void fetch(
        `https://music.youtube.com/watch?v=${encodeURIComponent(videoId)}`,
        {
          method: 'GET',
          credentials: 'include',
          mode: 'no-cors',
        },
      ).catch(() => {});
    }
  } catch {
    // ignore
  }
}
