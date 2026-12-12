import prompt from 'custom-electron-prompt';

import { t } from '@/i18n';
import promptOptions from '@/providers/prompt-options';
import { createPlugin } from '@/utils';

import type { MusicPlayer } from '@/types/music-player';
import type { BrowserWindow } from 'electron';

export type CrossfadePluginConfig = {
  enabled: boolean;
  fadeInDuration: number;
  fadeOutDuration: number;
  secondsBeforeEnd: number;
  fadeScaling: 'linear' | 'logarithmic' | number;
  disableOnSkip: boolean;
  disableSameAlbum: boolean;
};

type MseChunk =
  | { type: 'buffer'; data: Uint8Array<ArrayBuffer> }
  | { type: 'abort' };

interface MseRecord {
  ms: MediaSource;
  mimeType: string;
  blobUrl: string | null;
  chunks: MseChunk[];
  totalBytes: number;
}

interface QueueBylineRun {
  text?: string;
  navigationEndpoint?: {
    browseEndpoint?: {
      browseId?: string;
      browseEndpointContextSupportedConfigs?: {
        browseEndpointContextMusicConfig?: {
          pageType?: string;
        };
      };
    };
  };
}

interface QueueVideoRenderer {
  videoId?: string;
  selected?: boolean;
  longBylineText?: { runs?: QueueBylineRun[] };
  shortBylineText?: { runs?: QueueBylineRun[] };
  navigationEndpoint?: {
    watchEndpoint?: {
      playlistId?: string;
    };
  };
}

interface RawQueueItem extends QueueVideoRenderer {
  playlistPanelVideoRenderer?: QueueVideoRenderer;
  playlistPanelVideoWrapperRenderer?: {
    primaryRenderer?: {
      playlistPanelVideoRenderer?: QueueVideoRenderer;
    };
    counterpart?: {
      counterpartRenderer?: {
        playlistPanelVideoRenderer?: QueueVideoRenderer;
      };
    }[];
  };
}

interface QueueState {
  items?: RawQueueItem[];
  automixItems?: RawQueueItem[];
  selectedItemIndex?: number;
  repeatMode?: string;
}

interface QueueStore {
  getState?: () => QueueState & { queue?: QueueState };
}

interface QueueElement extends HTMLElement {
  queue?: {
    store?: QueueStore & { store?: QueueStore };
  };
  store?: QueueStore & { store?: QueueStore };
}

const MAX_CAPTURE_BYTES = 32 * 1024 * 1024;
const MAX_CAPTURE_RECORDS = 5;

const internalMediaSources = new WeakSet<MediaSource>();
const msToBlobUrl = new WeakMap<MediaSource, string>();
const msToRecord = new WeakMap<MediaSource, MseRecord>();
const sbToRecord = new WeakMap<SourceBuffer, MseRecord>();
const mseRecords: MseRecord[] = [];
const mseByUrl = new Map<string, MseRecord>();
let mseHooked = false;

const ensureMseHook = () => {
  if (mseHooked) {
    return;
  }
  mseHooked = true;

  const origCreateObjectUrl = URL.createObjectURL.bind(URL);
  URL.createObjectURL = function (obj: Blob | MediaSource): string {
    const url = origCreateObjectUrl(obj);
    if (
      typeof MediaSource !== 'undefined' &&
      obj instanceof MediaSource &&
      !internalMediaSources.has(obj)
    ) {
      msToBlobUrl.set(obj, url);
      const rec = msToRecord.get(obj);
      if (rec) {
        rec.blobUrl = url;
        mseByUrl.set(url, rec);
      }
    }
    return url;
  };

  const origAddSourceBuffer = Object.getOwnPropertyDescriptor(
    MediaSource.prototype,
    'addSourceBuffer',
  )?.value as ((this: MediaSource, type: string) => SourceBuffer) | undefined;
  if (origAddSourceBuffer) {
    MediaSource.prototype.addSourceBuffer = function (
      this: MediaSource,
      type: string,
    ): SourceBuffer {
      const sb = origAddSourceBuffer.call(this, type);
      if (
        !internalMediaSources.has(this) &&
        typeof type === 'string' &&
        type.startsWith('audio/')
      ) {
        const blobUrl = msToBlobUrl.get(this) ?? null;
        const rec: MseRecord = {
          ms: this,
          mimeType: type,
          blobUrl,
          chunks: [],
          totalBytes: 0,
        };
        msToRecord.set(this, rec);
        sbToRecord.set(sb, rec);
        if (blobUrl) {
          mseByUrl.set(blobUrl, rec);
        }
        mseRecords.push(rec);
        while (mseRecords.length > MAX_CAPTURE_RECORDS) {
          const evicted = mseRecords.shift();
          if (evicted?.blobUrl) {
            mseByUrl.delete(evicted.blobUrl);
          }
        }
      }
      return sb;
    };
  }

  const origAppendBuffer = Object.getOwnPropertyDescriptor(
    SourceBuffer.prototype,
    'appendBuffer',
  )?.value as ((this: SourceBuffer, data: BufferSource) => void) | undefined;
  if (origAppendBuffer) {
    SourceBuffer.prototype.appendBuffer = function (
      this: SourceBuffer,
      data: BufferSource,
    ): void {
      const rec = sbToRecord.get(this);
      const snapshot =
        rec && data
          ? data instanceof ArrayBuffer
            ? new Uint8Array(data).slice()
            : ArrayBuffer.isView(data)
              ? new Uint8Array(
                  data.buffer,
                  data.byteOffset,
                  data.byteLength,
                ).slice()
              : null
          : null;
      origAppendBuffer.call(this, data);
      if (
        rec &&
        snapshot &&
        snapshot.byteLength > 0 &&
        rec.totalBytes + snapshot.byteLength <= MAX_CAPTURE_BYTES
      ) {
        rec.chunks.push({ type: 'buffer', data: snapshot });
        rec.totalBytes += snapshot.byteLength;
      }
    };
  }

  const origAbort = Object.getOwnPropertyDescriptor(
    SourceBuffer.prototype,
    'abort',
  )?.value as ((this: SourceBuffer) => void) | undefined;
  if (origAbort) {
    SourceBuffer.prototype.abort = function (this: SourceBuffer): void {
      const rec = sbToRecord.get(this);
      if (rec) {
        rec.chunks.push({ type: 'abort' });
      }
      origAbort.call(this);
    };
  }
};

const isInitSegment = (data: Uint8Array): boolean =>
  data.byteLength >= 8 &&
  ((data[0] === 26 && data[1] === 69 && data[2] === 223 && data[3] === 163) ||
    (data[4] === 102 && data[5] === 116 && data[6] === 121 && data[7] === 112));

const createScaler = (
  scaling: CrossfadePluginConfig['fadeScaling'] | undefined,
) => {
  if (scaling === 'linear') {
    return {
      toVolume: (level: number) => level,
      toInternal: (level: number) => level,
    };
  }
  const dynamicRange =
    scaling === undefined || scaling === 'logarithmic'
      ? 3
      : Number.isNaN(scaling) || scaling <= 0
        ? 3
        : scaling / 20;

  return {
    toVolume: (level: number) =>
      level === 0 ? 0 : 10 ** ((level - 1) * dynamicRange),
    toInternal: (level: number) => {
      if (level === 0) {
        return 0;
      }
      const offset = Math.log10(level) / dynamicRange;
      return Math.max(1 + offset, 0);
    },
  };
};

const appendChunks = async (
  sb: SourceBuffer,
  ms: MediaSource,
  ops: MseChunk[],
): Promise<void> => {
  const waitEnd = () =>
    new Promise<void>((resolve) => {
      let tid: ReturnType<typeof setTimeout>;
      const done = () => {
        clearTimeout(tid);
        sb.removeEventListener('updateend', done);
        resolve();
      };
      sb.addEventListener('updateend', done);
      tid = setTimeout(done, 2000);
    });

  let appended = false;
  let justAborted = false;

  for (const op of ops) {
    if (ms.readyState !== 'open') {
      return;
    }
    if (op.type === 'abort') {
      if (appended && !justAborted) {
        try {
          if (sb.updating) {
            await waitEnd();
          }
          sb.abort();
        } catch {}
        justAborted = true;
      }
      continue;
    }
    const { data } = op;
    if (!data.byteLength) {
      continue;
    }
    if (appended && !justAborted && isInitSegment(data)) {
      try {
        if (sb.updating) {
          await waitEnd();
        }
        sb.abort();
      } catch {}
    }
    justAborted = false;
    try {
      if (sb.updating) {
        await waitEnd();
      }
      const pending = waitEnd();
      sb.appendBuffer(data);
      await pending;
      appended = true;
    } catch {
      if (sb.updating) {
        await waitEnd();
      }
    }
  }

  if (sb.updating) {
    await waitEnd();
  }
};

export default createPlugin<
  unknown,
  unknown,
  {
    config?: CrossfadePluginConfig;
  },
  CrossfadePluginConfig
>({
  name: () => t('plugins.crossfade.name'),
  description: () => t('plugins.crossfade.description'),
  restartNeeded: true,
  config: {
    enabled: false,
    /**
     * The duration of the fade in and fade out in milliseconds.
     *
     * @default 1500ms
     */
    fadeInDuration: 1500,
    /**
     * The duration of the fade in and fade out in milliseconds.
     *
     * @default 5000ms
     */
    fadeOutDuration: 5000,
    /**
     * The duration of the fade in and fade out in seconds.
     *
     * @default 10s
     */
    secondsBeforeEnd: 10,
    /**
     * The scaling algorithm to use for the fade.
     * (or a positive number in dB)
     *
     * @default 'linear'
     */
    fadeScaling: 'linear',
    disableOnSkip: false,
    disableSameAlbum: false,
  },
  async menu({ window, getConfig, setConfig }) {
    const promptCrossfadeValues = async (
      win: BrowserWindow,
      options: CrossfadePluginConfig,
    ): Promise<Partial<Omit<CrossfadePluginConfig, 'enabled'>> | undefined> => {
      const res = await prompt(
        {
          title: t('plugins.crossfade.prompt.options'),
          type: 'multiInput',
          multiInputOptions: [
            {
              label: t(
                'plugins.crossfade.prompt.options.multi-input.fade-in-duration',
              ),
              value: options.fadeInDuration,
              inputAttrs: {
                type: 'number',
                required: true,
                min: '0',
                step: '100',
              },
            },
            {
              label: t(
                'plugins.crossfade.prompt.options.multi-input.fade-out-duration',
              ),
              value: options.fadeOutDuration,
              inputAttrs: {
                type: 'number',
                required: true,
                min: '0',
                step: '100',
              },
            },
            {
              label: t(
                'plugins.crossfade.prompt.options.multi-input.seconds-before-end',
              ),
              value: options.secondsBeforeEnd,
              inputAttrs: {
                type: 'number',
                required: true,
                min: '0',
              },
            },
            {
              label: t(
                'plugins.crossfade.prompt.options.multi-input.fade-scaling.label',
              ),
              selectOptions: {
                linear: t(
                  'plugins.crossfade.prompt.options.multi-input.fade-scaling.linear',
                ),
                logarithmic: t(
                  'plugins.crossfade.prompt.options.multi-input.fade-scaling.logarithmic',
                ),
              },
              value: options.fadeScaling,
            },
          ],
          resizable: true,
          height: 360,
          ...promptOptions(),
        },
        win,
      ).catch(console.error);

      if (!res) {
        return undefined;
      }

      let fadeScaling: 'linear' | 'logarithmic' | number;
      if (res[3] === 'linear' || res[3] === 'logarithmic') {
        fadeScaling = res[3];
      } else if (isFinite(Number(res[3]))) {
        fadeScaling = Number(res[3]);
      } else {
        fadeScaling = options.fadeScaling;
      }

      return {
        fadeInDuration: Number(res[0]),
        fadeOutDuration: Number(res[1]),
        secondsBeforeEnd: Number(res[2]),
        fadeScaling,
      };
    };

    const config = await getConfig();

    return [
      {
        label: t('plugins.crossfade.menu.advanced'),
        async click() {
          const newOptions = await promptCrossfadeValues(
            window,
            await getConfig(),
          );
          if (newOptions) {
            setConfig(newOptions);
          }
        },
      },
      {
        label: t('plugins.crossfade.menu.disable-on-skip'),
        type: 'checkbox',
        checked: Boolean(config?.disableOnSkip),
        click(item) {
          setConfig({ disableOnSkip: item.checked });
        },
      },
      {
        label: t('plugins.crossfade.menu.disable-same-album'),
        type: 'checkbox',
        checked: Boolean(config?.disableSameAlbum),
        click(item) {
          setConfig({ disableSameAlbum: item.checked });
        },
      },
    ];
  },

  renderer: {
    async start({ getConfig }) {
      ensureMseHook();
      this.config = await getConfig();
    },
    onConfigChange(newConfig) {
      this.config = newConfig;
    },
    onPlayerApiReady(playerApi: MusicPlayer) {
      ensureMseHook();

      const getConfig = () => this.config;

      let curId: string | null = null;
      let curAlbum: string | null = null;
      let curUrl: string | null = null;
      let lastTime = 0;
      let lastTimeTs = 0;
      let lastPaused = false;

      let outEl: HTMLAudioElement | null = null;
      let outUrl: string | null = null;
      let outTimer: ReturnType<typeof setInterval> | null = null;
      let inTimer: ReturnType<typeof setInterval> | null = null;
      let fbTimer: ReturnType<typeof setTimeout> | null = null;

      let fadingIn = false;
      let pendingIn = false;
      let waitingNewTrack = false;
      let handoffFromId: string | null = null;
      let handoffMutingSeq: number | null = null;
      let handoffBlendVid: HTMLVideoElement | null = null;
      let handoffBlendVol = 0;
      let internalWrite = false;
      let savedVol: number | null = null;
      let autoId: string | null = null;
      let seq = 0;
      let inSeq = 0;
      let boundVid: HTMLVideoElement | null = null;

      const isHandoffMuting = () => handoffMutingSeq !== null;
      const clearHandoffMutingIfOwned = (ownerSeq: number) => {
        if (handoffMutingSeq === ownerSeq) {
          handoffMutingSeq = null;
          handoffBlendVid = null;
          handoffBlendVol = 0;
        }
      };

      const guardedVideos = new WeakSet<HTMLVideoElement>();

      const getVideo = () => document.querySelector<HTMLVideoElement>('video');
      const getVideoId = () =>
        playerApi?.getVideoData?.()?.video_id ||
        new URLSearchParams(location.search).get('v');

      const rawVolumeSet = (el: HTMLMediaElement, val: number) => {
        const descriptor = Object.getOwnPropertyDescriptor(
          HTMLMediaElement.prototype,
          'volume',
        );
        descriptor?.set?.call(el, val);
      };

      const rawVolumeGet = (el: HTMLMediaElement): number => {
        const descriptor = Object.getOwnPropertyDescriptor(
          HTMLMediaElement.prototype,
          'volume',
        );
        return typeof descriptor?.get === 'function'
          ? (descriptor.get.call(el) as number)
          : 1;
      };

      const setVideoVolume = (el: HTMLMediaElement, val: number) => {
        internalWrite = true;
        try {
          el.volume = val;
        } finally {
          internalWrite = false;
        }
      };

      const getVolume = (vid: HTMLVideoElement | null): number => {
        if (
          !fadingIn &&
          !pendingIn &&
          !isHandoffMuting() &&
          vid &&
          vid.volume > 0
        ) {
          savedVol = vid.volume;
          return savedVol;
        }
        if (playerApi?.isMuted?.()) {
          return 0;
        }
        if (typeof savedVol === 'number' && savedVol > 0) {
          return savedVol;
        }
        const apiVol = playerApi?.getVolume?.();
        if (typeof apiVol === 'number' && !Number.isNaN(apiVol)) {
          return Math.max(0, Math.min(1, apiVol / 100));
        }
        return 1;
      };

      const normalizeAlbum = (
        renderer: QueueVideoRenderer | undefined,
      ): string | null => {
        if (!renderer) {
          return null;
        }
        const runs =
          renderer.longBylineText?.runs ?? renderer.shortBylineText?.runs ?? [];
        for (const run of runs) {
          const browse = run?.navigationEndpoint?.browseEndpoint;
          const browseId = browse?.browseId;
          const pageType =
            browse?.browseEndpointContextSupportedConfigs
              ?.browseEndpointContextMusicConfig?.pageType;
          if (
            pageType === 'MUSIC_PAGE_TYPE_ALBUM' ||
            browseId?.startsWith('MPREb_')
          ) {
            return browseId || run.text?.trim().toLowerCase() || null;
          }
        }
        const playlistId =
          renderer.navigationEndpoint?.watchEndpoint?.playlistId;
        if (playlistId?.startsWith('OLAK5uy_')) {
          return `pl:${playlistId}`;
        }
        return null;
      };

      const unwrapQueueItem = (
        item: RawQueueItem,
      ): QueueVideoRenderer | undefined =>
        item.playlistPanelVideoRenderer ??
        item.playlistPanelVideoWrapperRenderer?.primaryRenderer
          ?.playlistPanelVideoRenderer ??
        item.playlistPanelVideoWrapperRenderer?.counterpart?.[0]
          ?.counterpartRenderer?.playlistPanelVideoRenderer ??
        item;

      const getQueueList = () => {
        const queueEl = document.querySelector<QueueElement>('#queue');
        const rawState =
          queueEl?.queue?.store?.store?.getState?.() ??
          queueEl?.queue?.store?.getState?.() ??
          queueEl?.store?.store?.getState?.() ??
          queueEl?.store?.getState?.();
        const queueObj = rawState?.queue ?? rawState;
        if (!queueObj) {
          return { items: [] as QueueVideoRenderer[], idx: -1, repeat: 'NONE' };
        }
        const rawItems = [
          ...(Array.isArray(queueObj.items) ? queueObj.items : []),
          ...(Array.isArray(queueObj.automixItems)
            ? queueObj.automixItems
            : []),
        ];
        const rawIdx =
          typeof queueObj.selectedItemIndex === 'number'
            ? queueObj.selectedItemIndex
            : -1;
        const items: QueueVideoRenderer[] = [];
        let mappedIdx = -1;
        for (let i = 0; i < rawItems.length; i++) {
          const item = unwrapQueueItem(rawItems[i]);
          if (item?.videoId) {
            if (i === rawIdx) {
              mappedIdx = items.length;
            }
            items.push(item);
          }
        }
        const idx =
          mappedIdx >= 0 ? mappedIdx : items.findIndex((x) => x.selected);
        return {
          items,
          idx,
          repeat: queueObj.repeatMode ?? 'NONE',
        };
      };

      const getDomAlbum = (): string | null => {
        const anchor = document.querySelector<HTMLAnchorElement>(
          'ytmusic-player-bar .byline a[href*="browse/MPREb_"]',
        );
        if (!anchor) {
          return null;
        }
        const match = /browse\/(MPREb_[^/?&#]+)/.exec(
          anchor.getAttribute('href') ?? '',
        );
        if (match) {
          return match[1];
        }
        const text = anchor.textContent?.trim();
        return text ? text.toLowerCase() : null;
      };

      const getAlbumForId = (
        videoId: string | null,
        allowDom: boolean,
      ): string | null => {
        if (!videoId) {
          return null;
        }
        const { items } = getQueueList();
        for (const item of items) {
          if (item.videoId === videoId) {
            const album = normalizeAlbum(item);
            if (album) {
              return album;
            }
          }
        }
        return allowDom ? getDomAlbum() : null;
      };

      const getNextInfo = () => {
        const { items, idx: rawIdx, repeat } = getQueueList();
        if (!items.length) {
          return null;
        }
        const idx =
          rawIdx >= 0 ? rawIdx : items.findIndex((x) => x.videoId === curId);
        if (idx < 0) {
          return null;
        }
        const nextItem =
          items[idx + 1] ?? (repeat === 'ALL' ? items[0] : undefined);
        return nextItem?.videoId
          ? { videoId: nextItem.videoId, album: normalizeAlbum(nextItem) }
          : null;
      };

      const ramp = (
        el: HTMLMediaElement,
        fromVol: number,
        toVol: number | (() => number),
        durationMs: number,
        scaling: CrossfadePluginConfig['fadeScaling'] | undefined,
        onDone?: () => void,
        isVideo = false,
      ) => {
        const scaler = createScaler(scaling);
        const startInternal = scaler.toInternal(fromVol);
        const startTime = Date.now();
        const dur = Math.max(50, Number(durationMs) || 1000);

        const timerId = setInterval(() => {
          const targetVol = typeof toVol === 'function' ? toVol() : toVol;
          const endInternal = scaler.toInternal(targetVol);
          const progress = Math.min(1, (Date.now() - startTime) / dur);
          const delta = progress * (endInternal - startInternal);
          const nextVol = Math.max(
            0,
            Math.min(1, scaler.toVolume(startInternal + delta)),
          );
          try {
            if (isVideo) {
              setVideoVolume(el, nextVol);
            } else {
              el.volume = nextVol;
            }
          } catch {}
          if (progress >= 1) {
            clearInterval(timerId);
            onDone?.();
          }
        }, 20);

        return timerId;
      };

      const stopOut = () => {
        if (outTimer) {
          clearInterval(outTimer);
          outTimer = null;
        }
        if (outEl) {
          try {
            outEl.pause();
            outEl.removeAttribute('src');
            outEl.load();
          } catch {}
          outEl = null;
        }
        if (outUrl) {
          try {
            URL.revokeObjectURL(outUrl);
          } catch {}
          outUrl = null;
        }
      };

      const stopIn = () => {
        if (inTimer) {
          clearInterval(inTimer);
          inTimer = null;
        }
        fadingIn = false;
      };

      const clearFallbackTimer = () => {
        if (fbTimer) {
          clearTimeout(fbTimer);
          fbTimer = null;
        }
      };

      const clickNext = () => {
        const btn = document.querySelector<HTMLButtonElement>('.next-button');
        if (
          btn &&
          !btn.disabled &&
          btn.getAttribute('aria-disabled') !== 'true'
        ) {
          btn.click();
        } else {
          playerApi?.nextVideo?.();
        }
      };

      const findRecord = (
        blobUrl: string | null | undefined,
      ): MseRecord | null => {
        if (!blobUrl) {
          return null;
        }
        const matched = mseByUrl.get(blobUrl);
        return matched && matched.chunks.length > 0 ? matched : null;
      };

      const findBufferedSeekTime = (
        audio: HTMLAudioElement,
        targetTime: number,
      ): number | null => {
        for (let i = 0; i < audio.buffered.length; i++) {
          const start = audio.buffered.start(i);
          const end = audio.buffered.end(i);
          if (start <= targetTime + 0.5 && end >= targetTime + 0.1) {
            return Math.max(start, Math.min(targetTime, end - 0.05));
          }
        }
        return null;
      };

      const beginFadeOut = (
        audio: HTMLAudioElement,
        vol: number,
        mySeq: number,
      ) => {
        if (mySeq !== seq || outEl !== audio) {
          return;
        }
        const cfg = getConfig();
        const dur = Math.max(50, Number(cfg?.fadeOutDuration) || 5000);
        outTimer = ramp(audio, vol, 0, dur, cfg?.fadeScaling, () => {
          if (mySeq === seq && outEl === audio) {
            stopOut();
          }
        });
      };

      const startOutImmediate = (
        rec: MseRecord,
        seekTime: number,
        vol: number,
        onFail?: () => void,
      ) => {
        const mySeq = ++seq;
        stopOut();
        let failed = false;
        const fail = () => {
          if (failed) {
            return;
          }
          failed = true;
          onFail?.();
        };
        if (!rec.chunks.length || vol <= 0) {
          fail();
          return;
        }

        const ops = rec.chunks.slice();
        const audio = new Audio();
        audio.preload = 'auto';
        audio.volume = vol;

        const ms = new MediaSource();
        internalMediaSources.add(ms);
        const url = URL.createObjectURL(ms);

        outEl = audio;
        outUrl = url;
        audio.src = url;

        let started = false;
        let playStarted = false;
        const tryPlay = () => {
          if (started || mySeq !== seq || outEl !== audio) {
            return;
          }
          const bufferedSeek = findBufferedSeekTime(audio, seekTime);
          if (bufferedSeek !== null) {
            started = true;
            try {
              audio.currentTime = bufferedSeek;
            } catch {}
            audio
              .play()
              .then(() => {
                playStarted = true;
                beginFadeOut(audio, vol, mySeq);
              })
              .catch(() => {
                if (mySeq === seq && outEl === audio) {
                  stopOut();
                  fail();
                }
              });
          }
        };

        ms.addEventListener(
          'sourceopen',
          async () => {
            if (mySeq !== seq || outEl !== audio) {
              return;
            }
            try {
              const sb = ms.addSourceBuffer(rec.mimeType);
              sb.addEventListener('updateend', tryPlay);
              await appendChunks(sb, ms, ops);
              if (mySeq !== seq || outEl !== audio) {
                return;
              }
              if (ms.readyState === 'open' && !sb.updating) {
                try {
                  ms.endOfStream();
                } catch {}
              }
              tryPlay();
              if (!started && mySeq === seq && outEl === audio) {
                stopOut();
                fail();
              }
            } catch {
              if (mySeq === seq && outEl === audio) {
                stopOut();
                fail();
              }
            }
          },
          { once: true },
        );

        audio.addEventListener(
          'ended',
          () => {
            if (mySeq === seq && outEl === audio) {
              stopOut();
            }
          },
          { once: true },
        );

        audio.addEventListener(
          'error',
          () => {
            if (mySeq === seq && outEl === audio) {
              stopOut();
              if (!playStarted) {
                fail();
              }
            }
          },
          { once: true },
        );
      };

      const handoffOut = async (
        rec: MseRecord,
        vid: HTMLVideoElement,
        fromId: string,
      ) => {
        const vol = getVolume(vid);
        if (!rec.chunks.length || vol <= 0) {
          return;
        }

        const mySeq = ++seq;
        stopOut();

        const ops = rec.chunks.slice();
        const audio = new Audio();
        audio.preload = 'auto';
        audio.volume = 0;

        const ms = new MediaSource();
        internalMediaSources.add(ms);
        const url = URL.createObjectURL(ms);

        outEl = audio;
        outUrl = url;
        audio.src = url;

        let videoVolumeReduced = false;

        const releaseOwnOut = () => {
          if (mySeq === seq && outEl === audio) {
            stopOut();
            return;
          }
          try {
            audio.pause();
            audio.removeAttribute('src');
            audio.load();
          } catch {}
          if (outUrl !== url) {
            try {
              URL.revokeObjectURL(url);
            } catch {}
          }
        };

        const restoreVideoVolume = () => {
          if (!videoVolumeReduced) {
            return;
          }
          videoVolumeReduced = false;
          if (
            getVideo() === vid &&
            curId === fromId &&
            !pendingIn &&
            !fadingIn
          ) {
            const restoreVol =
              typeof savedVol === 'number' && savedVol > 0 ? savedVol : vol;
            if (restoreVol > 0) {
              setVideoVolume(vid, restoreVol);
            }
          }
        };

        const isNearEnd = () => {
          const sec = Number(getConfig()?.secondsBeforeEnd ?? 0);
          if (sec <= 0 || !(vid.duration > 0) || Number.isNaN(vid.duration)) {
            return false;
          }
          const trig = Math.max(0.25, sec + 0.45);
          return vid.currentTime >= vid.duration - trig;
        };

        const isHandoffValid = () =>
          mySeq === seq &&
          outEl === audio &&
          curId === fromId &&
          !vid.paused &&
          isNearEnd();

        const abortHandoff = () => {
          clearHandoffMutingIfOwned(mySeq);
          releaseOwnOut();
          restoreVideoVolume();
          if (
            curId === fromId &&
            autoId === fromId &&
            (vid.paused || !isNearEnd())
          ) {
            autoId = null;
          }
        };

        audio.addEventListener(
          'ended',
          () => {
            if (mySeq === seq && outEl === audio) {
              stopOut();
            }
          },
          { once: true },
        );

        audio.addEventListener(
          'error',
          () => {
            if (mySeq === seq && outEl === audio) {
              stopOut();
            }
          },
          { once: true },
        );

        try {
          await new Promise<void>((resolve, reject) => {
            let tid: ReturnType<typeof setTimeout>;
            const onOpen = () => {
              clearTimeout(tid);
              resolve();
            };
            ms.addEventListener('sourceopen', onOpen, { once: true });
            tid = setTimeout(() => {
              ms.removeEventListener('sourceopen', onOpen);
              reject(new Error('sourceopen timeout'));
            }, 3000);
          });

          if (!isHandoffValid()) {
            abortHandoff();
            return;
          }

          const sb = ms.addSourceBuffer(rec.mimeType);
          await appendChunks(sb, ms, ops);

          if (!isHandoffValid()) {
            abortHandoff();
            return;
          }

          if (ms.readyState === 'open' && !sb.updating) {
            try {
              ms.endOfStream();
            } catch {}
          }

          const targetTime = Math.max(0, vid.currentTime + 0.04);
          const seekTime = findBufferedSeekTime(audio, targetTime);
          if (seekTime === null) {
            abortHandoff();
            return;
          }

          audio.currentTime = seekTime;
          await audio.play();
          await new Promise((resolve) => setTimeout(resolve, 40));

          if (!isHandoffValid()) {
            abortHandoff();
            return;
          }

          const drift = vid.currentTime - audio.currentTime;
          if (Math.abs(drift) > 0.015 && Math.abs(drift) < 0.5) {
            audio.playbackRate = drift > 0 ? 1.08 : 0.92;
            const lockMs = Math.min(
              240,
              Math.max(40, Math.round((Math.abs(drift) / 0.08) * 1000)),
            );
            await new Promise((resolve) => setTimeout(resolve, lockMs));
            audio.playbackRate = 1;
            if (!isHandoffValid()) {
              abortHandoff();
              return;
            }
          }

          stopIn();
          clearFallbackTimer();
          handoffMutingSeq = mySeq;
          handoffBlendVid = vid;
          handoffBlendVol = vol;

          await new Promise<void>((resolve) => {
            const t0 = Date.now();
            const dur = 80;
            const iv = setInterval(() => {
              if (!isHandoffValid()) {
                clearInterval(iv);
                resolve();
                return;
              }
              const p = Math.min(1, (Date.now() - t0) / dur);
              try {
                videoVolumeReduced = true;
                setVideoVolume(vid, vol * (1 - p));
                audio.volume = vol * p;
              } catch {}
              if (p >= 1) {
                clearInterval(iv);
                resolve();
              }
            }, 16);
          });

          clearHandoffMutingIfOwned(mySeq);

          if (!isHandoffValid()) {
            abortHandoff();
            return;
          }

          const cfg = getConfig();
          if (cfg?.disableSameAlbum) {
            const currentAlb = curAlbum ?? getAlbumForId(fromId, true);
            const nextInfo = getNextInfo();
            if (
              !nextInfo ||
              (currentAlb && nextInfo.album && currentAlb === nextInfo.album)
            ) {
              releaseOwnOut();
              restoreVideoVolume();
              return;
            }
          }

          inSeq++;
          pendingIn = true;
          waitingNewTrack = true;
          handoffFromId = fromId;
          videoVolumeReduced = true;
          setVideoVolume(vid, 0);
          audio.volume = vol;
          beginFadeOut(audio, vol, mySeq);

          fbTimer = setTimeout(() => {
            if (pendingIn) {
              pendingIn = false;
              waitingNewTrack = false;
              handoffFromId = null;
              const currentVid = getVideo();
              if (currentVid && currentVid.volume === 0) {
                const restoreVol =
                  typeof savedVol === 'number' && savedVol > 0 ? savedVol : vol;
                if (restoreVol > 0) {
                  setVideoVolume(currentVid, restoreVol);
                }
              }
            }
          }, 5000);

          clickNext();
        } catch {
          clearHandoffMutingIfOwned(mySeq);
          releaseOwnOut();
          restoreVideoVolume();
        }
      };

      const startIn = (vid: HTMLVideoElement, vol: number) => {
        stopIn();
        if (vol <= 0) {
          setVideoVolume(vid, 0);
          return;
        }
        const cfg = getConfig();
        fadingIn = true;
        setVideoVolume(vid, 0);
        const dur = Math.max(50, Number(cfg?.fadeInDuration) || 1500);
        inTimer = ramp(
          vid,
          0,
          () => (typeof savedVol === 'number' && savedVol > 0 ? savedVol : vol),
          dur,
          cfg?.fadeScaling,
          () => {
            fadingIn = false;
            inTimer = null;
          },
          true,
        );
      };

      const onTrack = (newId: string | null) => {
        if (!newId || newId === curId) {
          return;
        }

        const vid = getVideo();
        const prevId = curId;
        const prevAlbum = curAlbum ?? getAlbumForId(prevId, false);
        const newAlbum = getAlbumForId(newId, false);
        const oldUrl = curUrl ?? vid?.src;

        if (handoffFromId && handoffFromId === prevId) {
          handoffFromId = null;
          waitingNewTrack = false;
          curId = newId;
          curAlbum = newAlbum;
          curUrl = vid?.src || null;
          lastTime = 0;
          lastTimeTs = 0;
          lastPaused = false;
          autoId = null;
          if (
            pendingIn &&
            vid &&
            !vid.paused &&
            vid.readyState >= 3 &&
            vid.src &&
            vid.src !== oldUrl
          ) {
            pendingIn = false;
            clearFallbackTimer();
            startIn(vid, getVolume(vid));
          }
          return;
        }

        handoffFromId = null;
        waitingNewTrack = false;

        const cfg = getConfig();
        const hadActiveBlend =
          handoffMutingSeq !== null && handoffBlendVid === vid;
        const activeBlendVol = hadActiveBlend
          ? typeof savedVol === 'number' && savedVol > 0
            ? savedVol
            : handoffBlendVol
          : 0;
        handoffMutingSeq = null;
        handoffBlendVid = null;
        handoffBlendVol = 0;

        const vol = getVolume(vid);
        const skipCrossfade =
          Boolean(cfg?.disableOnSkip) ||
          Boolean(
            cfg?.disableSameAlbum &&
            prevAlbum &&
            newAlbum &&
            prevAlbum === newAlbum,
          );

        if (prevId && skipCrossfade) {
          inSeq++;
          pendingIn = false;
          clearFallbackTimer();
          stopIn();
          stopOut();
          if (vid) {
            if (hadActiveBlend && activeBlendVol > 0) {
              setVideoVolume(vid, activeBlendVol);
            } else if (vol > 0 && vid.volume === 0) {
              setVideoVolume(vid, vol);
            }
          }
        } else if (prevId) {
          const rec = findRecord(oldUrl);
          const seekTime =
            vid && vid.src === oldUrl && vid.currentTime > 0
              ? vid.currentTime
              : lastTime +
                (lastPaused || !lastTimeTs
                  ? 0
                  : Math.min(0.6, (Date.now() - lastTimeTs) / 1000));

          if (rec && rec.chunks.length > 0 && vol > 0) {
            const myInSeq = ++inSeq;
            if (vid) {
              stopIn();
              clearFallbackTimer();
              pendingIn = true;
              setVideoVolume(vid, 0);
              fbTimer = setTimeout(() => {
                if (pendingIn) {
                  pendingIn = false;
                  const currentVid = getVideo();
                  if (currentVid && currentVid.volume === 0) {
                    const restoreVol =
                      typeof savedVol === 'number' && savedVol > 0
                        ? savedVol
                        : vol;
                    if (restoreVol > 0) {
                      setVideoVolume(currentVid, restoreVol);
                    }
                  }
                }
              }, 5000);
            }
            startOutImmediate(rec, seekTime, vol, () => {
              if (myInSeq !== inSeq) {
                return;
              }
              pendingIn = false;
              clearFallbackTimer();
              stopIn();
              const currentVid = getVideo();
              const restoreVol =
                typeof savedVol === 'number' && savedVol > 0 ? savedVol : vol;
              if (currentVid && restoreVol > 0) {
                setVideoVolume(currentVid, restoreVol);
              }
            });
          } else if (hadActiveBlend && vid && activeBlendVol > 0) {
            setVideoVolume(vid, activeBlendVol);
          }
        }

        curId = newId;
        curAlbum = newAlbum;
        curUrl = vid?.src || null;
        lastTime = 0;
        lastTimeTs = 0;
        lastPaused = false;
        autoId = null;
      };

      const bindVideo = (vid: HTMLVideoElement | null) => {
        if (!vid || boundVid === vid) {
          return;
        }
        boundVid = vid;

        if (!guardedVideos.has(vid)) {
          guardedVideos.add(vid);
          Object.defineProperty(vid, 'volume', {
            configurable: true,
            get(this: HTMLMediaElement) {
              return rawVolumeGet(this);
            },
            set(this: HTMLMediaElement, val: number) {
              if (internalWrite) {
                rawVolumeSet(this, val);
                return;
              }
              if (typeof val === 'number' && !Number.isNaN(val) && val > 0) {
                savedVol = val;
              }
              if (pendingIn || fadingIn || isHandoffMuting()) {
                if (pendingIn) {
                  rawVolumeSet(this, 0);
                }
                return;
              }
              rawVolumeSet(this, val);
            },
          });
        }

        vid.addEventListener('volumechange', () => {
          if (pendingIn && vid.volume > 0) {
            setVideoVolume(vid, 0);
            return;
          }
          if (!fadingIn && !pendingIn && !isHandoffMuting() && vid.volume > 0) {
            savedVol = vid.volume;
          }
        });

        vid.addEventListener('playing', () => {
          if (vid.src) {
            curUrl = vid.src;
          }
          if (!curAlbum && curId) {
            curAlbum = getAlbumForId(curId, true);
          }
          if (pendingIn && !waitingNewTrack) {
            pendingIn = false;
            clearFallbackTimer();
            startIn(vid, getVolume(vid));
          }
        });

        vid.addEventListener('timeupdate', () => {
          if (vid.src) {
            curUrl = vid.src;
          }
          if (!curAlbum && curId) {
            curAlbum = getAlbumForId(curId, true);
          }
          if (vid.currentTime > 0) {
            lastTime = vid.currentTime;
            lastTimeTs = Date.now();
            lastPaused = vid.paused;
          }

          const cfg = getConfig();
          const sec = Number(cfg?.secondsBeforeEnd ?? 0);
          if (
            sec > 0 &&
            vid.duration > 0 &&
            !Number.isNaN(vid.duration) &&
            !vid.paused &&
            curId &&
            autoId !== curId
          ) {
            const trig = Math.max(0.25, sec + 0.45);
            if (vid.currentTime >= vid.duration - trig) {
              const rec = findRecord(curUrl ?? vid.src);
              if (rec && rec.chunks.length > 0) {
                const currentAlb = curAlbum ?? getAlbumForId(curId, true);
                const nextInfo = getNextInfo();
                if (
                  cfg?.disableSameAlbum &&
                  (!nextInfo ||
                    (currentAlb &&
                      nextInfo.album &&
                      currentAlb === nextInfo.album))
                ) {
                  autoId = curId;
                } else {
                  autoId = curId;
                  handoffOut(rec, vid, curId);
                }
              }
            }
          }
        });

        vid.addEventListener('peard:src-changed', () => {
          onTrack(getVideoId());
        });
      };

      bindVideo(getVideo());
      document.addEventListener('videodatachange', () => {
        bindVideo(getVideo());
        onTrack(getVideoId());
      });

      const initId = getVideoId();
      if (initId) {
        onTrack(initId);
      }
    },
  },
});
