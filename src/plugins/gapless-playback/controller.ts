import {
  prepareNativeGraph,
  resetNativeGraph,
  watchTrackEnd,
  type NativeGraph,
} from './audio-graph';
import { consumeMediaBody } from './stream';
import {
  MAX_PREFIX_BYTES,
  MAX_SABR_BYTES,
  UmpParser,
  type MediaRange,
} from './ump';
import { downsample, inspectWaveform } from './waveform';

import type { MusicPlayer } from '@/types/music-player';

type GaplessPlayer = HTMLElement &
  Pick<
    MusicPlayer,
    | 'getVideoData'
    | 'getDuration'
    | 'getCurrentTime'
    | 'preloadVideoByPlayerVars'
  > &
  Partial<Pick<MusicPlayer, 'getPlayerState'>>;
interface Track {
  videoId: string;
  selected?: boolean;
  navigationEndpoint?: {
    watchEndpoint?: { playlistId?: string; playerParams?: string };
  };
}
interface QueueRow {
  playlistPanelVideoRenderer?: Track;
  playlistPanelVideoWrapperRenderer?: {
    primaryRenderer?: { playlistPanelVideoRenderer?: Track };
  };
}
interface QueueAPI {
  getItems(): QueueRow[];
}
interface QueueView extends HTMLElement {
  queue?: QueueAPI;
}
interface Selection {
  p: GaplessPlayer;
  video: HTMLVideoElement;
  currentId: string;
  next: Track;
}
interface Diagnostic {
  event: string;
  [key: string]: unknown;
}
interface Output {
  ctx: AudioContext;
  video: HTMLVideoElement;
  master: GainNode;
  delay: DelayNode;
  gate: GainNode;
  setTrack(id: string): void;
  watchEnd(clip: AudioBuffer, start: number): void;
  verifiedEnd(id: string): number | undefined;
  retain(
    p: GaplessPlayer,
    options: { cursor?: NativePosition; event?: Event; heldPosition?: number },
  ): void;
  setRecoveryRate(active: boolean): void;
  updateRetained(p: GaplessPlayer, event: Event): void;
  refresh(): void;
  update(): void;
  release(): void;
}
interface PendingSeek {
  mediaTarget: number;
  playerTarget: number;
  requestedAt: number;
  lastSeekingAt: number;
  sawSeeking: boolean;
}
interface NativeResource {
  url: string;
  provider: HTMLMediaElement['srcObject'];
}
interface NativePause {
  heard: number;
  settled: boolean;
  armed?: boolean;
  held?: boolean;
  seek?: { target: number; at: number; sawSeeking: boolean };
}
interface HeldNativePosition {
  position?: number;
  reloading: boolean;
  startupRequest?: number;
  startupReplaced?: boolean;
  restartPosition?: number;
  resumeDeadline?: number;
}
interface NativePosition {
  position: number;
  wallTime: number;
  audioTime: number;
  rate: number;
  advancing: boolean;
}
interface NativeSeekTransaction {
  resource: NativeResource;
  origin: number;
  cursor: NativePosition;
}
interface ScheduledHandoff {
  at: number;
  diagnostic: Record<string, number>;
}
interface PrefixRecovery {
  heard: number;
  playableDeadline?: number;
  probe?: {
    deadline: number;
    verifiedAt?: number;
    target: number;
    playerTarget: number;
    alignedSource: boolean;
    blocks: number;
    silentBlocks: number;
    ambiguousBlocks: number;
  };
  paused?: boolean;
  resumedAt?: number;
}
interface SourceEvidence {
  firstAt: number;
  at: number;
  time: number;
  count: number;
  strongRun: number;
}
interface CapturedRequest {
  url: string;
  init?: RequestInit;
  body: BodyInit | Promise<BodyInit | undefined> | undefined;
  bodyType?: string;
}
interface Continuation {
  continuation: true;
  from: number;
  to: number;
}
type MediaRequest = CapturedRequest | Continuation;

const seekTolerance = 0.02;
const analysisFrames = 2048;
const transitionTimeoutMs = 150000;
const recoveryTimeoutMs = 1000;
const preloadWindow = 42;

// Compare the two live paths at zero lag. A periodic block can agree here
// without uniquely identifying a position in the cached track.
function coincidentAudio(a: Float32Array, b: Float32Array) {
  let aa = 0,
    bb = 0,
    ab = 0;
  for (let i = 1; i < a.length; i++) {
    const x = a[i] - a[i - 1];
    const y = b[i] - b[i - 1];
    aa += x * x;
    bb += y * y;
    ab += x * y;
  }
  return aa > 0.00002 && bb > 0.00002 && ab >= 0.999 * Math.sqrt(aa * bb);
}

// Correlation by itself also accepts a nearly muted copy of the signal.
function comparableLevel(a: Float32Array, b: Float32Array) {
  let power = 0,
    residual = 0;
  for (let i = 0; i < a.length; i++) {
    power += a[i] * a[i];
    residual += (a[i] - b[i]) ** 2;
  }
  return power > 0 && residual <= power * 0.002;
}

function canPrepare(duration: number, position: number, windowSeconds: number) {
  // A short track may spend its first five seconds or more in the previous
  // handoff. Give it a late chance to preload, without changing long tracks.
  const minimum = duration <= preloadWindow ? 2 : 10;
  const remaining = duration - position;
  return remaining > minimum && remaining <= windowSeconds;
}

function atSeekTarget(position: number, target: number) {
  // Allow ordinary media-time rounding, not a different requested position.
  return Math.abs(position - target) <= seekTolerance;
}

function readNativeResource(video: HTMLVideoElement): NativeResource {
  return { url: video.currentSrc, provider: video.srcObject };
}

function sameNativeResource(a: NativeResource, b: NativeResource) {
  return a.url === b.url && a.provider === b.provider;
}

function fragmentTime(time: string) {
  if (!/^(?:(?:\d+:)?[0-5]\d:[0-5]\d|\d+)(?:\.\d*)?$/.test(time)) return;
  const parts = time.split(':');
  if (Number(parts[0].split('.')[0]) > 2147483647) return;
  return parts.reduce((seconds, part) => {
    const shifted = seconds * 60;
    return shifted + Number(part);
  }, 0);
}

function fragmentStart(url: string) {
  const hash = url.indexOf('#');
  if (hash === -1) return 0;
  // Chromium uses the last valid temporal range, including a trailing decimal.
  const times = new URLSearchParams(url.slice(hash + 1)).getAll('t').reverse();
  for (const time of times) {
    const range = time.replace(/^npt:/, '').split(',');
    if (range.length > 2) continue;
    const start =
      range[0] === '' && range.length === 2 ? 0 : fragmentTime(range[0]);
    if (start == null) continue;
    if (range.length === 1) return start;
    const end = fragmentTime(range[1]);
    if (end != null && start < end) return start;
  }
  return 0;
}

function seekableStartupPosition(video: HTMLVideoElement, requested: number) {
  const position = Number.isFinite(video.duration)
    ? Math.min(requested, video.duration)
    : requested;
  const ranges = video.seekable;
  let closest = position;
  let distance = Infinity;
  for (let i = 0; i < ranges.length; i++) {
    const candidate = Math.max(
      ranges.start(i),
      Math.min(position, ranges.end(i)),
    );
    const offset = Math.abs(candidate - position);
    if (offset >= distance) continue;
    closest = candidate;
    distance = offset;
  }
  return closest;
}

function sampleNativePosition(
  video: HTMLVideoElement,
  ctx: AudioContext,
): NativePosition {
  return {
    position: video.currentTime,
    wallTime: performance.now() / 1000,
    audioTime: ctx.currentTime,
    rate: video.playbackRate,
    advancing:
      !video.paused && !video.ended && !video.seeking && video.readyState >= 3,
  };
}

function playerPaused(p: GaplessPlayer, video: HTMLVideoElement) {
  const mediaPaused = video.paused && !video.ended;
  // Buffering and source replacement can pause the media element while the
  // player still intends to play. An explicit player PAUSED state wins.
  let playerState: number | undefined;
  try {
    playerState = p.getPlayerState?.();
  } catch {
    return mediaPaused;
  }
  if (playerState === 2) return true;
  if (!mediaPaused || playerState === 1 || playerState === 3) return false;
  return !(
    video.readyState < 3 &&
    (playerState === -1 || playerState === 0 || playerState === 5)
  );
}

function watchMediaProperty(
  video: HTMLVideoElement,
  property: 'currentTime' | 'playbackRate',
  onWrite: (value: number) => void,
) {
  const own = Object.getOwnPropertyDescriptor(video, property);
  const descriptor:
    | {
        get?: (this: HTMLMediaElement) => number;
        set?: (this: HTMLMediaElement, value: number) => void;
        enumerable?: boolean;
      }
    | undefined =
    own ??
    Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, property);
  const get = descriptor?.get;
  const set = descriptor?.set;
  if (!get || !set || own?.configurable === false) return;

  let observing = true;
  const observedSet = function (this: HTMLMediaElement, value: number) {
    set.call(this, value);
    if (this === video && observing) onWrite(value);
  };

  try {
    Object.defineProperty(video, property, {
      configurable: true,
      enumerable: descriptor?.enumerable,
      get,
      set: observedSet,
    });
  } catch {
    return;
  }

  return {
    write: (time: number) => set.call(video, time),
    isWatching: () =>
      observing &&
      Object.getOwnPropertyDescriptor(video, property)?.set === observedSet,
    restore() {
      const installed = this.isWatching();
      observing = false;
      if (!installed) return;
      if (own) Object.defineProperty(video, property, own);
      else Reflect.deleteProperty(video, property);
    },
  };
}

function successor(currentId: string) {
  const queue = document.querySelector<QueueView>('#queue')?.queue;
  const rows = (queue?.getItems() ?? []).map(
    (row) =>
      row.playlistPanelVideoRenderer ??
      row.playlistPanelVideoWrapperRenderer?.primaryRenderer
        ?.playlistPanelVideoRenderer,
  );
  const index = rows.findIndex(
    (row) => row?.selected && row.videoId === currentId,
  );
  return index < 0 ? undefined : rows[index + 1];
}

export function createGaplessPlayback(isBlocked: () => boolean = () => false) {
  const state: {
    active: boolean;
    last: Diagnostic;
    attempts: number;
    successes: number;
    fallbacks: number;
    endedEpoch?: number;
  } = {
    active: false,
    last: { event: 'installed' },
    attempts: 0,
    successes: 0,
    fallbacks: 0,
  };
  let cancelActive: ((reason: string) => void) | undefined;
  let output: Output | undefined;
  const nativeGraphs = new WeakMap<HTMLVideoElement, NativeGraph>();
  const onAudioSource = ({
    detail,
  }: DocumentEventMap['peard:audio-source-created']) => {
    if (
      !(detail.mediaElement instanceof HTMLVideoElement) ||
      nativeGraphs.has(detail.mediaElement)
    )
      return;
    try {
      nativeGraphs.set(
        detail.mediaElement,
        prepareNativeGraph(detail.audioContext, detail.audioSource),
      );
    } catch (error) {
      console.warn('[gapless-playback] Native audio setup failed', error);
    }
  };
  document.addEventListener('peard:audio-source-created', onAudioSource);
  function makeOutput(video: HTMLVideoElement, ctx: AudioContext) {
    const graph = nativeGraphs.get(video);
    if (!graph || graph.context !== ctx || ctx.state === 'closed')
      throw Error('Native audio graph unavailable');
    const { gate, delay } = graph;
    const master = ctx.createGain();
    master.connect(graph.bus);
    let released = false;
    let target: string | undefined;
    let endWatch: ReturnType<typeof watchTrackEnd>;
    function forgetEnd() {
      try {
        endWatch?.disconnect();
      } catch {
        // The media source may already be disconnected during teardown.
      }
      endWatch = undefined;
    }
    let retained:
      | {
          resource: NativeResource;
          cursor?: NativePosition;
          pause?: NativePause;
          pendingPause?: NativePosition & { staleStopAt?: number };
          heldPosition?: HeldNativePosition;
        }
      | undefined;
    let pauseTimeWatch: ReturnType<typeof watchMediaProperty>;
    let rateWatch: ReturnType<typeof watchMediaProperty>;
    let nativeRateHold: { rate: number; resumeRate: number } | undefined;
    let writingRate = false;
    let activity: { at: number; value: number }[] = [];
    let rates: { at: number; value: number }[] = [];
    const controlEvents = [
      'volumechange',
      'seeking',
      'seeked',
      'emptied',
      'loadstart',
      'loadedmetadata',
      'pause',
      'play',
      'playing',
      'waiting',
      'ratechange',
    ];
    const result: Output = {
      ctx,
      video,
      master,
      delay,
      gate,
      watchEnd(clip, start) {
        if (
          released ||
          video.ended ||
          !retained ||
          retained.pause ||
          retained.heldPosition ||
          retained.pendingPause
        )
          return;
        try {
          endWatch = watchTrackEnd(graph, clip, start);
        } catch {
          // End verification is optional. Keep the ordinary delayed tail.
        }
      },
      verifiedEnd(id) {
        if (
          endWatch &&
          id === target &&
          retained &&
          !resourceChanged(retained) &&
          video.ended &&
          !video.seeking &&
          video.playbackRate === 1
        ) {
          try {
            return endWatch.verifiedTime();
          } catch {
            // An unavailable analyser must not cancel a prepared bridge.
          }
        }
        return undefined;
      },
      setTrack(id: string) {
        forgetEnd();
        restoreNativeRate();
        target = id;
        retained = undefined;
        activity = [];
        rates = [{ at: ctx.currentTime, value: video.playbackRate }];
        pauseTimeWatch?.restore();
        pauseTimeWatch = undefined;
      },
      retain(p, { cursor, event, heldPosition }) {
        retained = { resource: readNativeResource(video), cursor };
        const start = ctx.currentTime - delay.delayTime.value;
        activity = [{ at: start, value: 1 }];
        if (!rates.length || rates[0].at > start)
          rates.unshift({ at: start, value: 1 });
        pauseTimeWatch = watchMediaProperty(
          video,
          'currentTime',
          releasePositionControl,
        );
        if (heldPosition == null) updateRetained(p, event);
        else holdRetainedPosition(retained, heldPosition);
      },
      setRecoveryRate(active) {
        if (active && video.playbackRate !== 1) holdNativeRate(1);
        else if (!active && nativeRateHold?.rate === 1) restoreNativeRate();
      },
      updateRetained,
      refresh() {
        result.update();
      },
      update() {
        if (!released) master.gain.value = video.muted ? 0 : video.volume;
      },
      release() {
        if (released) return;
        released = true;
        forgetEnd();
        clearInterval(watch);
        pauseTimeWatch?.restore();
        master.gain.value = 0;
        master.disconnect();
        resetNativeGraph(graph);
        for (const type of controlEvents)
          video.removeEventListener(type, onControl);
        video.removeEventListener('ended', forgetEnd);
        if (output === result) output = undefined;
        restoreNativeRate();
        rateWatch?.restore();
      },
    };
    function audioEventTime(now: number, event?: Event) {
      if (!event?.isTrusted) return now;
      const elapsed = Math.max(0, performance.now() - event.timeStamp) / 1000;
      return now - elapsed;
    }

    function recordChange(
      timeline: { at: number; value: number }[],
      at: number,
      value: number,
    ) {
      const next = timeline.findIndex((point) => point.at >= at);
      if (next < 0) {
        if (timeline.at(-1)?.value !== value) timeline.push({ at, value });
      } else if (timeline[next].at === at) timeline[next].value = value;
      else if (timeline[next - 1]?.value !== value)
        timeline.splice(next, 0, { at, value });
    }

    function recordRateChange(at: number) {
      const rate = video.playbackRate;
      if (rates.at(-1)?.value !== rate) recordChange(rates, at, rate);
    }

    function rateElapsed(start: number, end: number) {
      let duration = 0;
      for (const [i, point] of rates.entries()) {
        const from = Math.max(start, point.at);
        const until = Math.min(end, rates[i + 1]?.at ?? end);
        duration += Math.max(0, until - from) * point.value;
      }
      return duration;
    }

    function mediaElapsed(start: number, end: number) {
      let sum = 0;
      for (const [i, state] of activity.entries()) {
        if (!state.value) continue;
        const from = Math.max(start, state.at);
        const until = Math.min(end, activity[i + 1]?.at ?? end);
        if (from >= until) continue;
        sum += rateElapsed(from, until);
      }
      return sum;
    }

    function trackMotion(
      position: NativePosition,
      previous?: NativePosition,
      event?: Event,
    ) {
      const now = position.audioTime;
      const type = event?.isTrusted ? event.type : undefined;
      const playing =
        type === 'playing' ||
        (type !== 'pause' && type !== 'waiting' && position.advancing);
      let at = audioEventTime(now, event);
      if (!event && !playing && previous?.advancing && previous.rate > 0) {
        const played = Math.max(0, position.position - previous.position);
        const elapsed = played / previous.rate;
        at = Math.min(now, previous.audioTime + elapsed);
      }
      recordChange(activity, at, Number(playing));
      const cutAt = retained?.pendingPause?.audioTime ?? now;
      const start = Math.min(
        cutAt - delay.delayTime.value,
        previous?.audioTime ?? now,
      );
      for (const timeline of [activity, rates]) {
        while (timeline.length > 1 && timeline[1].at <= start) timeline.shift();
      }
    }

    function pauseOutput(
      position: NativePosition,
      blocked: boolean,
    ): NativePause {
      const start = position.audioTime - delay.delayTime.value;
      // Only media that entered the delay during this window is still unheard.
      const queued = mediaElapsed(start, position.audioTime);
      const heard = Math.max(0, position.position - queued);
      const now = ctx.currentTime;
      gate.gain.cancelScheduledValues(now);
      gate.gain.setValueAtTime(0, now);
      delay.delayTime.value = 0;
      const settled = queued < 1 / ctx.sampleRate;
      return { heard, settled, held: blocked && settled };
    }

    function armPauseOutput(pause: NativePause, armed: boolean) {
      if (pause.armed === armed) return;
      pause.armed = armed;
      const now = ctx.currentTime;
      gate.gain.cancelScheduledValues(now);
      gate.gain.setValueAtTime(0, now);
      if (armed) {
        const renderQuantum = 128 / ctx.sampleRate;
        gate.gain.setValueAtTime(1, now + renderQuantum);
      }
    }

    function writeNativeRate(rate: number) {
      writingRate = true;
      try {
        if (rateWatch?.isWatching()) rateWatch.write(rate);
        else video.playbackRate = rate;
      } finally {
        writingRate = false;
      }
    }

    function restoreNativeRate() {
      const hold = nativeRateHold;
      nativeRateHold = undefined;
      if (hold && video.playbackRate === hold.rate)
        writeNativeRate(hold.resumeRate);
    }

    function holdNativeRate(rate: number) {
      nativeRateHold ??= { rate, resumeRate: video.playbackRate };
      nativeRateHold.rate = rate;
      if (video.playbackRate !== rate) writeNativeRate(rate);
    }

    function rememberRequestedRate(hold: NonNullable<typeof nativeRateHold>) {
      hold.resumeRate = video.playbackRate;
      if (video.playbackRate !== hold.rate) writeNativeRate(hold.rate);
    }

    function resourceChanged(retainedOutput: NonNullable<typeof retained>) {
      return (
        video.readyState === 0 ||
        !sameNativeResource(retainedOutput.resource, readNativeResource(video))
      );
    }

    function restoreHeardPosition(
      pause: NativePause,
      holdNativePlayback = false,
    ) {
      const ranges = video.seekable;
      for (let i = 0; i < ranges.length; i++) {
        if (pause.heard < ranges.start(i) || pause.heard > ranges.end(i))
          continue;
        const seek = {
          target: pause.heard,
          at: performance.now(),
          sawSeeking: false,
        };
        pause.seek = seek;
        try {
          if (holdNativePlayback) {
            // Native audio can still render the old stream during a seek. Pin
            // the playhead so new samples also wait for the output gate.
            holdNativeRate(0);
            if (released || retained?.pause !== pause || pause.seek !== seek)
              return true;
          }
          if (pauseTimeWatch?.isWatching()) pauseTimeWatch.write(pause.heard);
          else video.currentTime = pause.heard;
          if (!holdNativePlayback) armPauseOutput(pause, true);
        } catch {
          result.release();
        }
        return true;
      }
      return false;
    }

    function releasePositionControl(position?: number, reloading = false) {
      forgetEnd();
      const p = document.querySelector<GaplessPlayer>('#movie_player');
      const id = p?.getVideoData?.()?.video_id;
      const pinnedPause =
        nativeRateHold?.rate === 0 ? retained?.pause : undefined;
      const sameResource = retained && !resourceChanged(retained);
      const sameTrack =
        id === target ||
        (!id && !!(retained?.heldPosition || pinnedPause || sameResource));
      if (pinnedPause && !sameResource) reloading = true;
      const reloadPosition =
        sameTrack && reloading
          ? (pinnedPause?.seek?.target ?? pinnedPause?.heard)
          : undefined;
      const requested =
        sameTrack && position != null && Number.isFinite(position)
          ? Math.max(0, position)
          : undefined;
      if (
        p &&
        retained &&
        !reloading &&
        requested != null &&
        video.seeking &&
        (pinnedPause ||
          (sameResource &&
            (retained.pause?.held ||
              (retained.heldPosition && !retained.heldPosition.reloading)))) &&
        !playerPaused(p, video)
      ) {
        // A new user seek is already underway. Wait for it, without issuing
        // another seek or exposing the previous stream during the change.
        const target = video.currentTime;
        const resumePause: NativePause = { heard: target, settled: false };
        resumePause.seek = {
          target,
          at: performance.now(),
          sawSeeking: false,
        };
        retained.heldPosition = undefined;
        retained.pause = resumePause;
        try {
          if (!pinnedPause) holdNativeRate(0);
        } catch {
          result.release();
        }
        return;
      }
      if (
        !retained ||
        !p ||
        (reloadPosition == null &&
          ((!retained.heldPosition &&
            requested == null &&
            video.paused &&
            video.readyState > 0) ||
            !playerPaused(p, video)))
      ) {
        result.release();
        return;
      }
      // Once held, only the player's resume may release the mute. A replacement
      // resource can be paused at loadedmetadata and then start playing again.
      if (retained.heldPosition) {
        if (requested != null) {
          retained.heldPosition.position = requested;
          retained.heldPosition.restartPosition = undefined;
        }
        if (reloading) retained.heldPosition.reloading = true;
        return;
      }
      holdRetainedPosition(retained, requested ?? reloadPosition, reloading);
    }

    function holdRetainedPosition(
      retainedOutput: NonNullable<typeof retained>,
      position: number | undefined,
      reloading = false,
    ) {
      retainedOutput.heldPosition = { position, reloading };
      retainedOutput.pause = undefined;
      retainedOutput.pendingPause = undefined;
      const now = ctx.currentTime;
      gate.gain.cancelScheduledValues(now);
      gate.gain.setValueAtTime(0, now);
      delay.delayTime.value = 0;
      restoreNativeRate();
    }

    function resumeHeldPosition(
      p: GaplessPlayer,
      retainedOutput: NonNullable<typeof retained>,
      held: HeldNativePosition,
      event?: Event,
    ) {
      const resource = readNativeResource(video);
      const loadBoundary =
        event?.type === 'emptied' || event?.type === 'loadstart';
      const empty = loadBoundary || video.readyState === 0;
      if (empty || !sameNativeResource(retainedOutput.resource, resource)) {
        if (event?.type === 'emptied' || !held.reloading) {
          held.startupRequest = undefined;
          held.startupReplaced = undefined;
          held.restartPosition = undefined;
        }
        if (
          loadBoundary &&
          event.isTrusted &&
          video.readyState === 0 &&
          held.startupRequest == null
        )
          held.startupRequest = video.currentTime;
        held.reloading = true;
        retainedOutput.resource = resource;
      }

      const id = p.getVideoData?.()?.video_id;
      const paused = playerPaused(p, video);
      const position = video.currentTime;
      // Derive the startup target from the unloaded resource. A metadata
      // listener can already have changed currentTime by the time we run.
      const replacedStartup =
        held.reloading &&
        (event?.type === 'seeking' || event?.type === 'seeked') &&
        !atSeekTarget(
          position,
          seekableStartupPosition(
            video,
            held.startupRequest || fragmentStart(resource.url),
          ),
        );
      const newerSeek = held.startupReplaced || replacedStartup;
      const automaticRestart =
        !paused &&
        !video.paused &&
        held.restartPosition != null &&
        atSeekTarget(position, held.restartPosition);
      if (id && id !== target) held.position = undefined;
      else if (
        !automaticRestart &&
        ((event?.type === 'seeking' &&
          video.seeking &&
          (!held.reloading || newerSeek)) ||
          (event?.type === 'seeked' &&
            video.paused &&
            newerSeek &&
            held.reloading))
      ) {
        held.position = position;
        if (held.reloading) held.startupReplaced = true;
        held.restartPosition = undefined;
      }
      // play() from a decoder-clamped end performs a native seek to the
      // beginning. That seek is still part of startup, not a new selection.
      if (
        held.reloading &&
        !newerSeek &&
        event?.type === 'seeked' &&
        paused &&
        Number.isFinite(video.duration) &&
        atSeekTarget(position, video.duration)
      )
        held.restartPosition = video.seekable.length
          ? video.seekable.start(0)
          : 0;

      // The decoder's initial seek can finish while the media is still paused.
      // The first playing event can also be our first sight of the new URL.
      if (
        event?.type === 'playing' ||
        (video.readyState > 0 &&
          !video.seeking &&
          (event?.type === 'loadedmetadata' || event?.type === 'seeked'))
      )
        held.reloading = false;

      if (paused) {
        held.resumeDeadline = undefined;
        return;
      }
      if (held.position == null) {
        result.release();
        return;
      }
      held.resumeDeadline ??= performance.now() + recoveryTimeoutMs;
      if (
        id === target &&
        !held.reloading &&
        video.readyState > 0 &&
        !video.seeking
      ) {
        if (
          Math.abs(video.currentTime - held.position) <=
          128 / ctx.sampleRate
        ) {
          result.release();
          return;
        }
        const pause: NativePause = { heard: held.position, settled: false };
        retainedOutput.heldPosition = undefined;
        retainedOutput.pause = pause;
        if (restoreHeardPosition(pause, true)) return;
        retainedOutput.pause = undefined;
        retainedOutput.heldPosition = held;
      }
      if (performance.now() >= held.resumeDeadline) result.release();
    }

    function mutePendingPause(
      retainedOutput: NonNullable<typeof retained>,
      position: NativePosition,
      staleStopAt?: number,
    ) {
      retainedOutput.pendingPause = { ...position, staleStopAt };
      gate.gain.cancelScheduledValues(position.audioTime);
      gate.gain.setValueAtTime(0, position.audioTime);
    }

    function updateRetained(p: GaplessPlayer, event?: Event) {
      if (!retained) return;
      if (retained.heldPosition) {
        resumeHeldPosition(p, retained, retained.heldPosition, event);
        return;
      }
      const id = p.getVideoData?.()?.video_id;
      const reloading = resourceChanged(retained);
      if (reloading || (id && target && id !== target)) {
        releasePositionControl(undefined, reloading);
        return;
      }
      if (video.seeking && !retained.pause?.seek) {
        releasePositionControl(video.currentTime);
        return;
      }
      const paused = playerPaused(p, video);
      const pendingPause = retained.pendingPause;
      if (paused || (!video.ended && video.readyState < 3)) forgetEnd();
      if (
        !retained.pause?.seek &&
        (!retained.pause?.settled || retained.pause.held)
      ) {
        const position = sampleNativePosition(video, ctx);
        const previous = retained.cursor;
        if (previous) {
          const elapsedWall = position.wallTime - previous.wallTime;
          const elapsedAudio = position.audioTime - previous.audioTime;
          const clockDifference = Math.max(0, elapsedWall - elapsedAudio);
          const advance = position.position - previous.position;
          const clockAllowance =
            clockDifference * Math.max(previous.rate, position.rate);
          const possible =
            previous.advancing || position.advancing
              ? rateElapsed(previous.audioTime, position.audioTime) +
                clockAllowance
              : 0;
          if (advance < -seekTolerance || advance > possible + seekTolerance) {
            releasePositionControl(position.position);
            return;
          }
        }
        if (!retained.pause) {
          if (
            !event &&
            paused &&
            video.paused &&
            previous?.advancing &&
            !pendingPause
          ) {
            const elapsed = position.audioTime - previous.audioTime;
            const advance = position.position - previous.position;
            const expected = mediaElapsed(
              previous.audioTime,
              position.audioTime,
            );
            if (
              elapsed > delay.delayTime.value &&
              advance > seekTolerance &&
              expected - advance > seekTolerance
            ) {
              // The raw clock cannot place a stall inside this interval. Mute
              // now and let queued media events describe the unheard window.
              mutePendingPause(retained, position);
              return;
            }
          }
          if (
            pendingPause &&
            !event &&
            position.wallTime - pendingPause.wallTime < 0.12
          )
            return;
          const timedStop =
            event?.isTrusted &&
            (event.type === 'pause' || event.type === 'waiting');
          const stopAt = audioEventTime(position.audioTime, event);
          const priorPlayback =
            previous?.advancing && previous.audioTime > stopAt;
          const staleStop =
            timedStop &&
            previous &&
            (priorPlayback ||
              (pendingPause ?? position).position - previous.position >
                mediaElapsed(previous.audioTime, stopAt) + seekTolerance);
          if (event?.isTrusted && event.type === 'play') return;
          if (staleStop && paused && video.paused) {
            // Silence the current pause. A historical stop only counts
            // toward the unheard delay once a matching resume is observed.
            if (!pendingPause) mutePendingPause(retained, position, stopAt);
            return;
          }
          if (
            pendingPause?.staleStopAt != null &&
            event?.isTrusted &&
            event.type === 'playing' &&
            stopAt > pendingPause.staleStopAt &&
            stopAt <= pendingPause.audioTime
          ) {
            recordChange(activity, pendingPause.staleStopAt, 0);
            pendingPause.staleStopAt = undefined;
          }
          trackMotion(
            pendingPause && !event ? pendingPause : position,
            previous,
            event,
          );
          if (staleStop && priorPlayback)
            recordChange(activity, previous.audioTime, 1);
          if (
            staleStop ||
            (event?.isTrusted &&
              event.type === 'playing' &&
              (paused || pendingPause)) ||
            (pendingPause && event && event.type !== 'pause')
          )
            return;
          retained.cursor = position;
          if (!paused && !pendingPause) return;
        } else retained.cursor = position;
      }
      const blocked = paused && !video.paused;
      const pause = (retained.pause ??= pauseOutput(
        pendingPause ?? sampleNativePosition(video, ctx),
        blocked,
      ));
      retained.pendingPause = undefined;
      if (blocked && pause.armed) {
        if (!video.seeking && video.readyState >= 3)
          pause.heard = Math.max(pause.heard, video.currentTime);
        pause.held = true;
        armPauseOutput(pause, false);
      }
      if (pause.seek) {
        if (nativeRateHold?.rate === 0) {
          if (
            video.seeking ||
            video.readyState < 3 ||
            performance.now() - pause.seek.at < recoveryTimeoutMs
          )
            return;
          // A settled seek can outlive a lost notification. The native clock
          // is still pinned, so releasing here cannot skip its first samples.
          pause.heard = video.currentTime;
          pause.seek = undefined;
          pause.settled = true;
        } else {
          if (
            pause.held &&
            !blocked &&
            (video.seeking || atSeekTarget(video.currentTime, pause.heard))
          ) {
            pause.held = false;
            armPauseOutput(pause, true);
          }
          if (
            !blocked &&
            performance.now() - pause.seek.at >= recoveryTimeoutMs
          )
            result.release();
          return;
        }
      }
      if (nativeRateHold?.rate === 0 && pause.settled) {
        if (!paused) result.release();
        return;
      }
      const wasHeld = pause.held;
      if (wasHeld) {
        if (blocked) return;
        pause.held = false;
        pause.settled = atSeekTarget(video.currentTime, pause.heard);
        if (pause.settled && paused) armPauseOutput(pause, true);
      }
      if (!pause.settled && (video.paused || !paused)) {
        if (
          restoreHeardPosition(
            pause,
            !video.paused && (wasHeld || !!pendingPause),
          )
        )
          return;
        if (!paused) result.release();
      } else if (!paused && !video.paused) result.release();
    }

    function onControl(event: Event) {
      if (
        endWatch &&
        (event.type === 'waiting' ||
          event.type === 'seeking' ||
          event.type === 'emptied' ||
          event.type === 'loadstart' ||
          event.type === 'ratechange' ||
          (event.type === 'pause' && !video.ended))
      )
        forgetEnd();
      if (event.type === 'volumechange') result.update();
      else if (
        event.type === 'ratechange' &&
        nativeRateHold &&
        video.playbackRate !== nativeRateHold.rate
      )
        rememberRequestedRate(nativeRateHold);
      else if (retained) {
        if (retained.heldPosition) {
          const p = document.querySelector<GaplessPlayer>('#movie_player');
          if (p) updateRetained(p, event);
          return;
        }
        if (
          event.type === 'emptied' ||
          (nativeRateHold?.rate === 0 &&
            (event.type === 'loadstart' || resourceChanged(retained)))
        ) {
          const wasPinned = nativeRateHold?.rate === 0;
          releasePositionControl(undefined, true);
          if (wasPinned && retained?.heldPosition) {
            const p = document.querySelector<GaplessPlayer>('#movie_player');
            if (p) updateRetained(p, event);
          }
          return;
        }
        const pause = retained.pause;
        if (event.type === 'ratechange') {
          if (!pause) {
            recordRateChange(audioEventTime(ctx.currentTime, event));
            return;
          }
        }
        if (event.type === 'seeking') {
          if (
            pause?.seek &&
            !pause.seek.sawSeeking &&
            atSeekTarget(video.currentTime, pause.seek.target)
          )
            pause.seek.sawSeeking = true;
          else releasePositionControl(video.currentTime);
          return;
        }
        if (event.type === 'seeked' && !pause?.seek) {
          releasePositionControl(video.currentTime);
          return;
        }
        if (event.type === 'seeked' && pause?.seek && !video.seeking) {
          // The native element may already have advanced by the time its event runs.
          const elapsed = (performance.now() - pause.seek.at) / 1000;
          const advance = video.currentTime - pause.seek.target;
          const maxAdvance = elapsed * video.playbackRate;
          if (
            !atSeekTarget(video.currentTime, pause.seek.target) &&
            (video.paused ||
              advance < 0 ||
              advance > maxAdvance + seekTolerance)
          ) {
            releasePositionControl(video.currentTime);
            return;
          }
          if (nativeRateHold?.rate === 0) pause.heard = video.currentTime;
          pause.seek = undefined;
          pause.settled = true;
          retained.cursor = sampleNativePosition(video, ctx);
        }
        const p = document.querySelector<GaplessPlayer>('#movie_player');
        if (p) updateRetained(p, event);
      }
    }
    rateWatch = watchMediaProperty(video, 'playbackRate', () => {
      if (writingRate) return;
      forgetEnd();
      if (nativeRateHold) rememberRequestedRate(nativeRateHold);
      else recordRateChange(ctx.currentTime);
    });
    for (const type of controlEvents) video.addEventListener(type, onControl);
    // The bridge reads the tail in capture phase. Release it here even when
    // this is the final item or no successor was ready.
    video.addEventListener('ended', forgetEnd);
    const watch = setInterval(() => {
      const p = document.querySelector<GaplessPlayer>('#movie_player');
      if (
        p?.querySelector('video') !== video ||
        p?.classList.contains('ad-showing')
      ) {
        cancelActive?.('native player changed');
        result.release();
        return;
      }
      updateRetained(p);
      result.refresh();
    }, 80);
    result.refresh();
    return result;
  }

  let lastVideo: string | undefined;
  let lastPosition = 0;
  let attemptedNext: string | undefined;
  const launcher = setInterval(() => {
    if (
      output &&
      (output.video !== document.querySelector('#movie_player video') ||
        output.ctx.state === 'closed')
    )
      output.release();
    if (isBlocked()) {
      cancelActive?.('another transition plugin is enabled');
      output?.release();
      return;
    }
    if (state.active) return;
    const p = document.querySelector<GaplessPlayer>('#movie_player');
    const video = p?.querySelector('video');
    const info = p?.getVideoData?.();
    const position = p?.getCurrentTime?.() ?? 0;
    if (info?.video_id !== lastVideo || position + 10 < lastPosition)
      attemptedNext = undefined;
    lastVideo = info?.video_id;
    lastPosition = position;
    if (
      !p ||
      !info?.video_id ||
      !video ||
      video.paused ||
      video.ended ||
      video.muted ||
      video.playbackRate !== 1 ||
      typeof p.preloadVideoByPlayerVars !== 'function' ||
      p?.classList.contains('ad-showing')
    )
      return;
    if (!nativeGraphs.has(video)) return;
    if (!canPrepare(p.getDuration?.(), position, preloadWindow + 2)) return;
    if (playerPaused(p, video)) return;
    const next = successor(info.video_id);
    if (
      !next?.videoId ||
      next.videoId === info.video_id ||
      next.videoId === attemptedNext
    )
      return;
    attemptedNext = next.videoId;
    state.active = true;
    state.endedEpoch = undefined;
    state.attempts++;
    state.last = { event: 'armed' };
    try {
      // The player can reuse a row and mutate its videoId in place.
      arm({
        p,
        video,
        currentId: info.video_id,
        next: {
          videoId: next.videoId,
          navigationEndpoint: next.navigationEndpoint,
        },
      });
    } catch {
      state.active = false;
      state.fallbacks++;
      state.last = { event: 'fallback', reason: 'setup failed' };
    }
  }, 350);

  function arm(selected: Selection) {
    const { p, video, currentId, next } = selected;
    const t0 = performance.now();
    const time = () => Math.round(performance.now() - t0);
    const audio = new Set([249, 250, 251]);
    const maxPrefixBytes = MAX_PREFIX_BYTES;
    let preload: number | undefined,
      ended: number | undefined,
      boundary: number | undefined;
    let adSeen = false,
      preloadAd = false;
    let continuationStarted = false,
      nextQueueCheck = 0;
    let continuationController: AbortController | undefined;
    // Keep the two transports' WebM headers and ranges separate. Only
    // decoded clips for the selected successor compete for playback.
    const sabrPrefix = createPrefix(true);
    const rangePrefix = createPrefix(false);
    let clip: AudioBuffer | undefined,
      source: AudioBufferSourceNode | undefined,
      gain: GainNode | undefined;
    let totalBytes: number | undefined;
    let completeClip = false;
    let clipInfo: { transport: string; bytes: number } | undefined;
    let decodeFailures = 0;
    let comparedBlocks = 0,
      ambiguousBlocks = 0,
      silentBlocks = 0,
      mismatches = 0;
    let recoveryCheck:
      | 'waveform'
      | 'settled'
      | 'mismatch'
      | 'inconclusive'
      | undefined;
    let bridgeAt = 0;
    let nativeResource: NativeResource | undefined;
    let nativeEmpty = false;
    let nativeConfirmed = false;
    let sourceEvidence: SourceEvidence | undefined;
    let openingAnchor: { at: number; time: number } | undefined;
    let seekAt: number | undefined;
    let pendingSeek: PendingSeek | undefined;
    let nativeSeek: NativeSeekTransaction | undefined;
    let mediaTimeWatch: ReturnType<typeof watchMediaProperty>;
    let seekDone = false,
      terminal = false;
    let handoffCompleted = false;
    let nativeOutputStarted = false;
    let nativeGateCursor: NativePosition | undefined;
    const alignedWindows: number[] = [];
    let pairedRun = 0,
      pairedSince = 0,
      pairedMatches = 0;
    let lastAlignedBlock:
      | { prefix: number; native: number; tightRun: number }
      | undefined;
    let sampleRate = 6000,
      stride = 1;
    let reference = new Float32Array();
    let analysis:
      | { nativeSplitter: ChannelSplitterNode; delay: DelayNode }
      | undefined;
    let monitor: ScriptProcessorNode | undefined,
      splitter: ChannelSplitterNode | undefined;
    let merger: ChannelMergerNode | undefined,
      mutedSink: GainNode | undefined,
      bridgeGate: GainNode | undefined;
    let handoff: ScheduledHandoff | undefined;
    let recovery: PrefixRecovery | undefined;
    // Keep the native path running under the prefix. A unique post-seek
    // waveform match calibrates the delay before a repetitive ending.
    let calibration:
      | {
          delay: number;
          leads: number[];
          anchorLeads: number[];
          clockOutlier: boolean;
          baseline?: number;
        }
      | undefined;
    let proactiveBlocks = 0,
      proactiveSince = 0;
    let analysisReady = false;
    let lastAnalysisBlock = -Infinity;
    let drainOnResume = false;
    let drainUntil = -Infinity;
    let lastAdjust = -Infinity,
      corrections = 0;
    const events: Diagnostic[] = [];
    if (output && output.video !== video) output.release();
    let ownsOutput = false;
    const ctx = nativeGraphs.get(video)!.context;
    const analysisInterval = analysisFrames / ctx.sampleRate;
    const evidenceWindow = Math.max(1.8, 42 * analysisInterval);
    const evidenceGap = Math.max(0.35, 8 * analysisInterval);
    ctx.resume().catch(() => {});
    let bridging = false;
    const readers = new Set<ReadableStreamDefaultReader<Uint8Array>>();
    const xhrListeners = new Map<XMLHttpRequest, () => void>();
    const label = (id: string | undefined) =>
      id === currentId ? 'current' : id === next.videoId ? 'next' : 'other';
    function add(event: string, data?: Record<string, unknown>) {
      if (
        [
          'ready',
          'bridge-start',
          'native-handoff',
          'handoff-scheduled',
          'fallback-seek',
          'pause-recovery',
          'fallback',
          'extension-response',
        ].includes(event)
      ) {
        const item = { event, epoch: Date.now(), ...data };
        events.push(item);
        state.last = { ...item, events: events.slice(-7) };
        console.info('[gapless-playback]', event, data ?? '');
      }
    }

    function acceptClip(
      result: AudioBuffer,
      complete: boolean,
      sabr: boolean,
      bytes: number,
    ) {
      if (
        !terminal &&
        ended == null &&
        result.duration >= 6 &&
        result.duration <= 27 &&
        (result.duration > (clip?.duration ?? 0) ||
          (complete && !completeClip && result.duration === clip?.duration))
      ) {
        clip = result;
        completeClip = complete;
        clipInfo = { transport: sabr ? 'sabr' : 'range', bytes };
        add('ready', { seconds: result.duration, ...clipInfo });
      }
    }

    function createPrefix(sabr: boolean) {
      const limit = sabr ? MAX_SABR_BYTES : maxPrefixBytes;
      let first: { bytes: Uint8Array<ArrayBuffer>; itag: number } | undefined;
      let sabrEnd = 0,
        decodedBytes = 0,
        decoding = false,
        lastRetriedCut = 0;
      const parts = new Map<number, Uint8Array<ArrayBuffer>>();

      function retain(header: MediaRange) {
        if (
          !header.chunks.length ||
          !audio.has(header.itag) ||
          terminal ||
          source ||
          ended != null ||
          !Number.isSafeInteger(header.byteStart) ||
          header.byteStart + header.size > limit ||
          // Only the second consecutive media segment following the WebM
          // header can cross the normal limit. Never request missing SABR data.
          (header.byteStart + header.size > maxPrefixBytes &&
            parts.size !== 1) ||
          (first && first.itag !== header.itag) ||
          (sabr && header.byteStart !== sabrEnd)
        )
          return;
        const bytes = new Uint8Array(header.size);
        let offset = 0;
        for (const chunk of header.chunks) {
          bytes.set(chunk, offset);
          offset += chunk.length;
        }
        if (header.byteStart === 0) {
          if (
            bytes[0] !== 0x1a ||
            bytes[1] !== 0x45 ||
            bytes[2] !== 0xdf ||
            bytes[3] !== 0xa3
          )
            return;
          if (first) return;
          first = { bytes, itag: header.itag };
          if (sabr) sabrEnd = bytes.length;
          return true;
        }
        if (!first || header.byteStart < first.bytes.length) return;
        if (parts.size >= 64) return;
        if (sabr) sabrEnd = header.byteStart + bytes.length;
        parts.set(header.byteStart, bytes);
        decodeContiguous().catch(() => {});
        return true;
      }

      async function decodeContiguous() {
        if (decoding || !first || terminal || ended != null) return;
        const chunks = [first.bytes];
        let length = first.bytes.length;
        while (parts.has(length) && parts.get(length)!.length > 0) {
          const chunk = parts.get(length)!;
          chunks.push(chunk);
          length += chunk.length;
          // Keep every SABR boundary: the whole batch can exceed 27 seconds
          // even when an intermediate prefix is usable.
          if (sabr && length > decodedBytes) break;
        }
        if (chunks.length < 2 || length <= decodedBytes || length > limit)
          return;
        decodedBytes = length;
        decoding = true;
        const joined = new Uint8Array(length);
        let pos = 0;
        for (const chunk of chunks) {
          joined.set(chunk, pos);
          pos += chunk.length;
        }
        try {
          const result = await ctx.decodeAudioData(joined.buffer);
          acceptClip(result, !sabr && length === totalBytes, sabr, length);
        } catch {
          decodeFailures++;
          // A byte range can end inside a Cluster. Retry at the last Cluster boundary.
          if (!terminal && ended == null) {
            const complete = new Uint8Array(length);
            let offset = 0;
            for (const chunk of chunks) {
              complete.set(chunk, offset);
              offset += chunk.length;
            }
            let cut = 0;
            // A later boundary can recover a longer clip. Never retry the
            // same truncated bytes twice, even if more of that Cluster arrives.
            const minimum = Math.max(first.bytes.length, lastRetriedCut + 1);
            for (let i = complete.length - 5; i >= minimum; i--) {
              if (
                complete[i] === 0x1f &&
                complete[i + 1] === 0x43 &&
                complete[i + 2] === 0xb6 &&
                complete[i + 3] === 0x75
              ) {
                cut = i;
                break;
              }
            }
            if (cut) {
              lastRetriedCut = cut;
              try {
                const result = await ctx.decodeAudioData(
                  complete.slice(0, cut).buffer,
                );
                acceptClip(result, false, sabr, cut);
              } catch {
                decodeFailures++;
              }
            }
          }
        } finally {
          decoding = false;
          if (parts.has(length)) decodeContiguous().catch(() => {});
        }
      }

      return {
        retain,
        get contiguousBytes() {
          return sabrEnd;
        },
        clear() {
          first = undefined;
          parts.clear();
        },
      };
    }

    async function requestContinuation(
      request: CapturedRequest | undefined,
      header: MediaRange,
    ) {
      if (
        !request ||
        continuationStarted ||
        terminal ||
        source ||
        preloadAd ||
        (clip && clip.duration >= 7)
      )
        return;
      const url = new URL(request.url);
      const range = /^0-(\d+)$/.exec(url.searchParams.get('range') ?? '');
      const from = header.size;
      if (
        !range ||
        Number(range[1]) + 1 !== from ||
        url.searchParams.get('itag') !== String(header.itag) ||
        header.byteStart !== 0 ||
        from < 4096 ||
        from > 140000
      )
        return;
      const total = Number(url.searchParams.get('clen'));
      const upperBound =
        Number.isSafeInteger(total) && total > 0
          ? total - 1
          : maxPrefixBytes - 1;
      const to = Math.min(
        upperBound,
        maxPrefixBytes - 1,
        from + Math.max(76000, Math.round(from * 2.1)) - 1,
      );
      if (to < from || !rangePrefix.retain(header)) return;
      if (Number.isSafeInteger(total) && to + 1 === total) totalBytes = total;
      continuationStarted = true;
      const body = await request.body;
      if (
        terminal ||
        ended != null ||
        (clip && clip.duration >= 7) ||
        (request.init?.method === 'POST' && !body)
      )
        return;
      url.searchParams.set('range', from + '-' + to);
      const rn = url.searchParams.get('rn');
      if (rn != null && /^\d+$/.test(rn))
        url.searchParams.set('rn', String(Number(rn) + 1));
      try {
        continuationController = new AbortController();
        const response = await rawFetch.call(window, url.href, {
          ...request.init,
          ...(body ? { body } : {}),
          signal: continuationController.signal,
        });
        if (terminal || ended != null) {
          response.body?.cancel().catch(() => {});
          return;
        }
        add('extension-response', { status: response.status });
        if (response.ok)
          await observeFetch(response, 'cdn', { continuation: true, from, to });
      } catch {}
    }

    function parser(
      sabr: boolean,
      request?: MediaRequest,
      accepted?: (range: MediaRange) => void,
    ) {
      const consume = new UmpParser(
        next.videoId,
        (header) => {
          if (terminal || ended != null) return;
          // SABR supplies the WebM header and media as separate UMP ranges.
          // Only consume consecutive bytes from the player's own responses.
          if (sabr) {
            sabrPrefix.retain(header);
            return;
          }
          if (request && 'continuation' in request) {
            if (
              header.byteStart >= request.from &&
              header.byteStart + header.size <= request.to + 1 &&
              rangePrefix.retain(header)
            )
              accepted?.(header);
          } else if (header.byteStart === 0) {
            requestContinuation(request, header).catch(() => {});
          }
        },
        sabr,
      );
      return (chunk: Uint8Array) => consume.feed(chunk);
    }

    function route(input: RequestInfo | URL) {
      try {
        const url = new URL(
          typeof input === 'string' || input instanceof URL
            ? input
            : input?.url,
          location.href,
        );
        if (
          url.hostname.endsWith('.googlevideo.com') &&
          url.pathname === '/videoplayback'
        )
          return url.searchParams.get('sabr') === '1' &&
            !url.searchParams.has('range')
            ? 'sabr'
            : 'cdn';
        if (
          url.hostname === location.hostname &&
          url.pathname === '/youtubei/v1/player'
        )
          return 'player';
      } catch {}
      return null;
    }

    function playerResponse(value: unknown) {
      if (!value || typeof value !== 'object') return;
      const response = value as {
        videoDetails?: { videoId?: string };
        playerAds?: unknown;
        adPlacements?: unknown;
      };
      if (
        response.videoDetails?.videoId === next.videoId &&
        ((Array.isArray(response.playerAds) && response.playerAds.length) ||
          (Array.isArray(response.adPlacements) &&
            response.adPlacements.length))
      )
        preloadAd = true;
    }

    async function observeFetch(
      response: Response,
      kind: 'cdn' | 'sabr' | 'player',
      request?: MediaRequest,
    ) {
      if (kind === 'player') {
        const value: unknown = await response.clone().json();
        playerResponse(value);
        return;
      }
      if (!response.ok) return;
      if (!response.headers.get('content-type')?.includes('ump')) return;
      const owned = request && 'continuation' in request ? request : undefined;
      let covered = owned?.from ?? 0,
        complete = false;
      const ranges = new Map<number, number>();
      const consume = parser(kind === 'sabr', request, (range) => {
        if (!owned) return;
        ranges.set(range.byteStart, range.size);
        while ((ranges.get(covered) ?? 0) > 0) {
          const size = ranges.get(covered)!;
          ranges.delete(covered);
          covered += size;
        }
        complete = covered > owned.to;
      });
      const framingAllowance = 64 * 1024;
      const budget =
        (owned
          ? owned.to - owned.from + 1
          : kind === 'sabr'
            ? MAX_SABR_BYTES
            : MAX_PREFIX_BYTES) + framingAllowance;
      await consumeMediaBody(
        response,
        !!owned,
        budget,
        consume,
        () => terminal || ended != null || complete,
        readers,
      );
    }

    const rawFetch = window.fetch;
    const fetchWrapper: typeof fetch = function (input, init) {
      if (terminal) return rawFetch.call(window, input, init);
      const kind = route(input);
      let request: CapturedRequest | undefined;
      const observing =
        ((kind === 'cdn' && !continuationStarted) || kind === 'sabr') &&
        preload != null &&
        label(p.getVideoData?.()?.video_id) === 'current';
      if (observing && kind === 'cdn') {
        const req = input instanceof Request ? input : null;
        const body = init?.body;
        let bodyCopy: BodyInit | Promise<BodyInit | undefined> | undefined;
        if (body instanceof ArrayBuffer)
          bodyCopy = new Uint8Array(body.slice(0));
        else if (ArrayBuffer.isView(body))
          bodyCopy = new Uint8Array(
            body.buffer,
            body.byteOffset,
            body.byteLength,
          ).slice();
        else if (body instanceof Blob)
          bodyCopy = body.arrayBuffer().then(
            (a) => new Uint8Array(a),
            () => undefined,
          );
        else if (!body && req?.body && req.method === 'POST') {
          try {
            bodyCopy = req
              .clone()
              .arrayBuffer()
              .then(
                (a) => new Uint8Array(a),
                () => undefined,
              );
          } catch {}
        }
        request = {
          url:
            typeof input === 'string'
              ? input
              : input instanceof URL
                ? input.href
                : input.url,
          init: req
            ? {
                method: req.method,
                headers: req.headers,
                credentials: req.credentials,
                ...init,
              }
            : init,
          body: bodyCopy,
          bodyType:
            body?.constructor?.name ?? (req?.body ? 'Request body' : 'none'),
        };
      }
      const promise = rawFetch.call(window, input, init);
      if (kind === 'player' || observing)
        promise.then(
          (response) => {
            observeFetch(response, kind, request).catch(() => {});
          },
          () => {
            add(kind + '-failed');
          },
        );
      return promise;
    };
    // oxlint-disable-next-line typescript/unbound-method -- Applied to each requesting XHR via call().
    const rawOpen = XMLHttpRequest.prototype.open;
    const openWrapper: XMLHttpRequest['open'] = function (
      this: XMLHttpRequest,
      method: string,
      url: string | URL,
      async: boolean = true,
      username?: string | null,
      password?: string | null,
    ) {
      const old = xhrListeners.get(this);
      if (old) this.removeEventListener('loadend', old);
      rawOpen.call(this, method, url, async, username, password);
      if (terminal) return;
      const kind = route(url);
      if (kind === 'player') {
        const onEnd = () => {
          xhrListeners.delete(this);
          try {
            if (kind === 'player') {
              const value: unknown =
                this.responseType === 'json'
                  ? this.response
                  : JSON.parse(this.responseText);
              playerResponse(value);
            }
          } catch {}
        };
        xhrListeners.set(this, onEnd);
        this.addEventListener('loadend', onEnd, { once: true });
      }
    };

    const eventNames = [
      'ended',
      'pause',
      'seeking',
      'ratechange',
      'waiting',
      'emptied',
    ];
    const sample = (data: Float32Array) => downsample(data, stride);

    function ownsSeek() {
      if (!pendingSeek) return false;
      const position = video.currentTime;
      const now = performance.now();
      if (atSeekTarget(position, pendingSeek.mediaTarget)) {
        if (video.seeking) pendingSeek.lastSeekingAt = now;
        return true;
      }
      if (video.seeking || video.paused || video.playbackRate !== 1)
        return false;

      // Chromium can clear `seeking` and advance its media clock before the
      // completion event runs. The player clock may still report the target.
      const advance = position - pendingSeek.mediaTarget;
      const sinceRequest = (now - pendingSeek.requestedAt) / 1000;
      if (!(advance > 0 && advance <= sinceRequest + seekTolerance))
        return false;
      const playerPosition = p.getCurrentTime();
      const sinceSeeking = (now - pendingSeek.lastSeekingAt) / 1000;
      return (
        atSeekTarget(playerPosition, pendingSeek.playerTarget) ||
        ((mediaTimeWatch?.isWatching() ||
          advance <= sinceSeeking + seekTolerance) &&
          atSeekTarget(playerPosition, pendingSeek.playerTarget + advance))
      );
    }

    function watchNativeSeek() {
      mediaTimeWatch ??= watchMediaProperty(video, 'currentTime', () => {
        syncNativeResource();
        if (
          pendingSeek ||
          recovery ||
          (video.readyState >= 1 &&
            label(p.getVideoData()?.video_id) === 'next')
        )
          stop('external seek');
      });
    }

    function readNativePosition(): NativePosition {
      return sampleNativePosition(video, ctx);
    }

    function positionStillOwned(position: NativePosition) {
      if (pendingSeek) return ownsSeek();
      if (!nativeSeek) return true;
      if (video.seeking) return false;
      const previous = nativeSeek.cursor;
      const elapsed = Math.max(
        0,
        position.wallTime - previous.wallTime,
        position.audioTime - previous.audioTime,
      );
      const advance = position.position - previous.position;
      if (!previous.advancing && !position.advancing)
        return Math.abs(advance) <= seekTolerance;
      const tolerance = Math.max(0.04, analysisInterval);
      const played = elapsed * Math.max(previous.rate, position.rate);
      // A native seek can complete before its queued event, including writes
      // from browser controls that bypass the element's JavaScript setter.
      return advance >= -tolerance && advance <= played + tolerance;
    }

    function observeNativePosition() {
      if (!nativeSeek && !pendingSeek) return true;
      const position = readNativePosition();
      if (!positionStillOwned(position)) {
        stop('external seek');
        return false;
      }
      if (nativeSeek) nativeSeek.cursor = position;
      return true;
    }

    function seekNative(target: number) {
      if (
        !output ||
        terminal ||
        pendingSeek ||
        !nativeConfirmed ||
        nativeOutputStarted ||
        !observeNativePosition()
      )
        return false;
      if (shouldStopForPause()) {
        pauseTransition();
        return false;
      }
      calibration = undefined;
      proactiveBlocks = 0;
      const mediaTarget = Math.max(0, target);
      const playerTarget =
        p.getCurrentTime() + (mediaTarget - video.currentTime);
      const requestedAt = performance.now();
      pendingSeek = {
        mediaTarget,
        playerTarget,
        requestedAt,
        lastSeekingAt: requestedAt,
        sawSeeking: false,
      };
      try {
        const cursor = readNativePosition();
        if (nativeResource)
          nativeSeek ??= {
            resource: nativeResource,
            origin: cursor.position,
            cursor,
          };
        watchNativeSeek();
        if (mediaTimeWatch?.isWatching()) mediaTimeWatch.write(mediaTarget);
        else video.currentTime = mediaTarget;
        if (nativeSeek) nativeSeek.cursor = readNativePosition();
        return true;
      } catch {
        stop('native seek unavailable');
        return false;
      }
    }

    function compare({ inputBuffer, playbackTime }: AudioProcessingEvent) {
      if (terminal) return;
      syncNativeResource();
      if (terminal) return;
      observeNativeOutput();
      if (!observeNativePosition()) return;
      // The player may report PAUSED before the element or the next poll.
      // A queued analysis callback must not finish recovery and open the gate.
      if (
        (recovery || handoff?.diagnostic.proactiveBlocks) &&
        shouldStopForPause()
      ) {
        pauseTransition();
        return;
      }
      const ready = observeNativeReadiness();
      if (
        pendingSeek ||
        !output ||
        !clip ||
        !bridgeGate ||
        !ready ||
        terminal ||
        recovery?.paused
      )
        return;
      if (drainOnResume) {
        drainOnResume = false;
        const queuedAnalysis = 2 * analysisInterval;
        drainUntil =
          ctx.currentTime +
          Math.max(0.3, output.delay.delayTime.value + queuedAnalysis);
      }
      if (
        ctx.currentTime < drainUntil ||
        playbackTime < drainUntil ||
        Math.min(ctx.currentTime, playbackTime) - lastAdjust < 0.3 ||
        !Number.isFinite(playbackTime) ||
        playbackTime - lastAnalysisBlock < analysisInterval / 2
      )
        return;
      // ScriptProcessor dispatch can batch several callbacks stamped with the
      // same playback time and backed by a reused audio block.
      const spacing = playbackTime - lastAnalysisBlock;
      lastAnalysisBlock = playbackTime;
      const near = ctx.currentTime - bridgeAt;
      if (near < 0.1) return;
      const nativeProbe = sample(inputBuffer.getChannelData(1));
      if (recovery?.probe) {
        // Stop evaluating before the input block straddles the end of the
        // cached waveform, but require fresh evidence at that boundary.
        if (
          seekDone &&
          p.getCurrentTime() <= recovery.heard - analysisInterval
        ) {
          const previousEvidence = sourceEvidence;
          const result = measureNativeAudio(nativeProbe, playbackTime, 0);
          if (result === 'mismatch') {
            recoveryCheck = 'mismatch';
            stop('native position unverified');
            return;
          }
          if (
            sourceEvidence &&
            sourceEvidence !== previousEvidence &&
            sourceEvidence.count >= 3 &&
            sourceEvidence.at / sampleRate >= recovery.heard - 0.3
          ) {
            recovery.probe.verifiedAt = ctx.currentTime;
          }
        }
        recoverPosition();
        return;
      }
      const remaining = clip.duration - near;
      const rechecking = seekDone && !recovery && !handoff && remaining <= 1.6;
      if (!nativeConfirmed) {
        // A repeated render quantum at the edge of a periodic block can
        // masquerade as a unique onset. Use the interior for initial identity
        // only. Alignment and recovery still check the full block.
        const edge = seekAt == null && !recovery ? Math.ceil(128 / stride) : 0;
        measureNativeAudio(
          nativeProbe.subarray(edge, nativeProbe.length - edge),
          playbackTime,
          output.delay.delayTime.value,
        );
        nativeConfirmed = Boolean(
          sourceEvidence &&
          ((sourceEvidence.count >= 6 &&
            sourceEvidence.at - sourceEvidence.firstAt >= 0.48 * sampleRate) ||
            confirmsSparseOpening(sourceEvidence)),
        );
        // After an alignment seek, re-check identity and alignment together
        // near the end. Only compare fresh, independently verified blocks.
        if (!rechecking) {
          if (nativeConfirmed) {
            if (recovery) recoverPosition();
            else startAlignmentSeek(near);
          }
          return;
        }
        if (sourceEvidence?.time !== playbackTime) {
          lastAlignedBlock = undefined;
          alignedWindows.length = 0;
          return;
        }
      }
      if (recovery || startAlignmentSeek(near)) return;
      const prefixProbe = sample(inputBuffer.getChannelData(0));
      const prefixAudio = inspectWaveform(
        reference,
        prefixProbe,
        near,
        sampleRate,
      );
      const a = prefixAudio?.match;
      const nativeAudio = inspectWaveform(
        reference,
        nativeProbe,
        near,
        sampleRate,
      );
      const b = nativeAudio?.match;
      comparedBlocks++;
      if (!nativeAudio || !prefixAudio) ambiguousBlocks++;
      if (nativeAudio?.silent || prefixAudio?.silent) silentBlocks++;
      // A discontinuity in the analyser can spoil both copies of a block.
      // If even the cached path cannot locate it, identical live signals
      // are inconclusive about position, not a change of native source.
      const sameSignal =
        nativeConfirmed &&
        seekDone &&
        coincidentAudio(prefixProbe, nativeProbe);
      const ambiguousPair = !a && !b && sameSignal;
      if (
        !b &&
        !ambiguousPair &&
        measureNativeAudio(
          nativeProbe,
          playbackTime,
          output.delay.delayTime.value,
        ) === 'mismatch'
      ) {
        nativeConfirmed = false;
        // A waveform mismatch invalidates all evidence but doesn't itself
        // queue stale audio like a seek, stall or source replacement.
        invalidateAlignment(undefined, !rechecking);
      }
      const delay = output.delay.delayTime.value;
      const located =
        !!a && !!b && a.at === b.at && Math.min(a.quality, b.quality) >= 0.95;
      // A delay correction is only a prediction. Require a fresh unique
      // match at the corrected position before trusting repeated audio.
      if (
        !calibration &&
        !handoff &&
        located &&
        sameSignal &&
        nativeSeek &&
        Math.abs(p.getCurrentTime() - near - delay) <= seekTolerance
      ) {
        calibration = {
          delay,
          leads: [],
          anchorLeads: [],
          clockOutlier: false,
        };
      }
      if (calibration) {
        const lead = video.currentTime - near;
        if (!Number.isFinite(lead) || calibration.delay !== delay)
          calibration = undefined;
        else {
          const { leads } = calibration;
          if (located && sameSignal && calibration.baseline == null)
            calibration.anchorLeads.push(lead);
          leads.push(lead);
          if (leads.length > 15) leads.shift();
          if (leads.length === 15 && calibration.baseline == null) {
            const baseline = medianLead(leads);
            // A render-quantum step can affect the first clock read. Only
            // use observations backed by a distinctive waveform as anchors.
            if (
              calibration.anchorLeads.some(
                (value) => Math.abs(value - baseline) < 0.0035,
              )
            )
              calibration.baseline = baseline;
            else calibration = undefined;
          }
        }
      }
      const continuous =
        !!calibration &&
        sameSignal &&
        (rechecking || !!handoff?.diagnostic.proactiveBlocks) &&
        (located || (!prefixAudio && !nativeAudio)) &&
        Math.abs(p.getCurrentTime() - near - delay) <= seekTolerance &&
        comparableLevel(prefixProbe, nativeProbe);
      if (handoff) {
        if (
          handoff.diagnostic.proactiveBlocks &&
          (!continuous ||
            (!nativeOutputStarted && !stableClocks(ctx.currentTime)))
        ) {
          invalidateAlignment();
          return;
        }
        // Through bookkeeping, reject a fresh contradiction. After the gate
        // has opened, rejection leaves playback with the native player.
        // Queued copies of the last aligned prefix block provide no evidence.
        // A new repeated block may have no unique location. It still
        // contradicts the switch if the two live signals no longer agree.
        if (
          (!prefixAudio && !sameSignal) ||
          (a &&
            lastAlignedBlock &&
            advancesByBlock(lastAlignedBlock.prefix, a.at) &&
            (nativeAudio?.silent ||
              (b && Math.abs(b.at - a.at) >= 0.0015 * sampleRate)))
        )
          invalidateAlignment();
        return;
      }
      // A repeated passage can hide the absolute position until just before
      // exhaustion. Count simultaneous waveform agreement only after the
      // seek, and require unique advancing matches again before switching.
      if (
        rechecking &&
        (ambiguousPair || (pairedRun && sameSignal && a && b && a.at === b.at))
      ) {
        pairedRun =
          Math.abs(spacing - analysisInterval) <= analysisInterval / 4
            ? pairedRun + 1
            : ambiguousPair
              ? 1
              : 0;
        if (pairedRun === 1) {
          pairedSince = playbackTime;
          pairedMatches = 0;
        }
      } else pairedRun = 0;
      // Pre-verify the already delayed native stream in parallel. Do not
      // seek, change the delay or reserve either gate in the normal window.
      if (rechecking && continuous) {
        if (
          !proactiveBlocks ||
          Math.abs(spacing - analysisInterval) >= analysisInterval / 2
        ) {
          proactiveSince = near;
          proactiveBlocks = 0;
        }
        proactiveBlocks++;
        const covered = near - proactiveSince + analysisInterval;
        if (
          remaining <= 0.22 &&
          remaining >= 0.1 &&
          near >= 5 &&
          proactiveBlocks >= 12 &&
          proactiveBlocks * analysisInterval >= 0.8 &&
          covered >= 0.8 &&
          !shouldStopForPause() &&
          ctx.state === 'running'
        ) {
          scheduleHandoff({
            proactiveBlocks,
            verifiedMs: Math.round(covered * 1000),
            delayMs: Math.round(delay * 1000),
          });
          return;
        }
      } else proactiveBlocks = 0;
      if (!a || !b) return;
      const delta = (b.at - a.at) / sampleRate;
      if (Math.abs(delta) < 0.0015) {
        if (
          lastAlignedBlock &&
          (!advancesByBlock(lastAlignedBlock.prefix, a.at) ||
            !advancesByBlock(lastAlignedBlock.native, b.at))
        ) {
          pairedRun = 0;
          return;
        }
        // Repeated notes can give a block several equally plausible positions.
        // Count recent unique matches across short gaps, with a fresh match at
        // the switch. A confirmed mismatch below clears the entire run.
        const lastAligned = alignedWindows.at(-1);
        if (
          lastAligned !== undefined &&
          playbackTime - lastAligned > evidenceGap
        )
          alignedWindows.length = 0;
        while (
          alignedWindows.length &&
          playbackTime - alignedWindows[0] > evidenceWindow
        )
          alignedWindows.shift();
        // If unique audio returns late, verify continuity while the prefix
        // still covers the native output. Require both probes to advance by
        // one block (within one render quantum) with a tighter offset.
        const previousRun =
          lastAlignedBlock &&
          lastAligned != null &&
          playbackTime - lastAligned < 1.5 * analysisInterval &&
          followsBlock(a.at - lastAlignedBlock.prefix) &&
          followsBlock(b.at - lastAlignedBlock.native)
            ? lastAlignedBlock.tightRun
            : 0;
        const tightRun = Math.abs(delta) < 0.0005 ? previousRun + 1 : 0;
        // Permit one unlocatable block inside otherwise uninterrupted live
        // agreement. Both reference positions must advance across it.
        if (pairedRun) {
          if (previousRun) pairedMatches++;
          else if (
            lastAlignedBlock &&
            lastAligned != null &&
            playbackTime - lastAligned > 1.5 * analysisInterval &&
            playbackTime - lastAligned < 2.5 * analysisInterval &&
            followsBlock((a.at - lastAlignedBlock.prefix) / 2) &&
            followsBlock((b.at - lastAlignedBlock.native) / 2)
          )
            pairedMatches =
              Math.min(pairedMatches, lastAlignedBlock.tightRun) + 1;
          else pairedMatches = 1;
        }
        alignedWindows.push(playbackTime);
        lastAlignedBlock = { prefix: a.at, native: b.at, tightRun };
        if (!nativeConfirmed || near < 5 || remaining <= 0.22) return;
        const distinct = tightRun >= 12 && tightRun * analysisInterval >= 0.48;
        const paired =
          pairedRun >= 12 &&
          pairedRun * analysisInterval >= 0.48 &&
          playbackTime - pairedSince + analysisInterval >= 0.48 &&
          tightRun >= 2 &&
          pairedMatches >= 6 &&
          pairedMatches * analysisInterval >= 0.24;
        if (
          alignedWindows.length < 24 &&
          (remaining > 1 || (!distinct && !paired))
        )
          return;
        scheduleHandoff({
          differenceMs: Math.round(delta * 10000) / 10,
          quality: Math.round(Math.min(a.quality, b.quality) * 100),
          matches: alignedWindows.length,
          tightRun,
          pairedRun,
          pairedMatches: pairedRun ? pairedMatches : 0,
        });
        return;
      }
      alignedWindows.length = 0;
      lastAlignedBlock = undefined;
      if (!nativeConfirmed || ++corrections > 10) return;
      const requestedDelay = output.delay.delayTime.value + delta;
      if (requestedDelay >= 0 && requestedDelay < 1) {
        output.delay.delayTime.value = requestedDelay;
        calibration = undefined;
        lastAdjust = ctx.currentTime;
      } else if (
        !nativeOutputStarted &&
        delta < 0 &&
        near + 1 < clip.duration
      ) {
        seekAt = time();
        seekDone = false;
        output.delay.delayTime.value = 0;
        if (!seekNative(video.currentTime - delta + 0.38)) return;
        lastAdjust = ctx.currentTime + 0.15;
      }
    }

    // A whole cycle of a periodic signal can be inaudible to a phase
    // comparison. Compare recent clock leads with the first calibrated
    // window, filtering the occasional one-quantum clock reading jitter.
    function medianLead(leads: number[]) {
      return [...leads].sort((a, b) => a - b)[Math.floor(leads.length / 2)];
    }

    function stableClocks(now: number) {
      if (
        calibration?.baseline == null ||
        !output ||
        output.delay.delayTime.value !== calibration.delay
      )
        return false;
      const elapsed = now - bridgeAt;
      const drift = Math.abs(
        video.currentTime - elapsed - calibration.baseline,
      );
      // A single outlying read during the 75 ms reservation can be caused
      // by the audio clock ticking between the two reads. Never start on
      // an outlier, accept consecutive ones or ignore a shifted median.
      const outlier = drift >= 0.0035;
      const stable =
        drift < 0.006 &&
        (!outlier || (!!handoff && !calibration.clockOutlier)) &&
        Math.abs(medianLead(calibration.leads) - calibration.baseline) <
          0.0015 &&
        Math.abs(p.getCurrentTime() - elapsed - calibration.delay) <=
          seekTolerance;
      calibration.clockOutlier = outlier;
      return stable;
    }

    function scheduleHandoff(diagnostic: Record<string, number>) {
      if (!bridgeGate || !output || !clip) return;
      const now = ctx.currentTime;
      if (
        diagnostic.proactiveBlocks &&
        (bridgeAt + clip.duration - now < 0.1 || !stableClocks(now))
      )
        return;
      const at = now + 0.075;
      handoff = {
        at,
        diagnostic: { ...diagnostic, handoffEpoch: Date.now() + 75 },
      };
      bridgeGate.gain.setValueAtTime(0, at);
      output.gate.gain.setValueAtTime(1, at);
      add('handoff-scheduled', handoff.diagnostic);
    }

    function advancesByBlock(previous: number, next: number) {
      return next - previous >= analysisFrames / (2 * stride);
    }

    function followsBlock(frames: number) {
      const advance = frames * stride;
      return Math.abs(advance - analysisFrames) <= 128;
    }

    // A delayed start may expose only short, distinctive bursts before the
    // prefix ends. Require two runs of three strong matches on the same
    // timeline. This can start alignment, never authorize the output gate.
    function confirmsSparseOpening(evidence: SourceEvidence) {
      if (seekAt != null || recovery || evidence.strongRun < 3) return false;
      const { at, time } = evidence;
      if (!openingAnchor || time - openingAnchor.time > evidenceWindow) {
        openingAnchor = { at, time };
        return false;
      }
      const progress = (at - openingAnchor.at) / sampleRate;
      return (
        progress >= Math.max(0.48, 3 * analysisInterval) &&
        // Allow one render quantum of timestamp jitter at either end.
        Math.abs(progress - (time - openingAnchor.time)) <= 256 / ctx.sampleRate
      );
    }

    function measureNativeAudio(
      probe: Float32Array,
      playbackTime: number,
      delay: number,
    ): 'mismatch' | void {
      const expected = Math.max(0, p.getCurrentTime() - delay);
      const result = Number.isFinite(expected)
        ? inspectWaveform(reference, probe, expected, sampleRate)
        : undefined;
      if (recovery?.probe) {
        recovery.probe.blocks++;
        if (!result) recovery.probe.ambiguousBlocks++;
        else if (result.silent) recovery.probe.silentBlocks++;
      }
      const matching = result?.match;
      const matchedTime = matching ? matching.at / sampleRate : Infinity;
      if (
        result?.mismatch ||
        (matching && Math.abs(matchedTime - expected) > 0.45)
      ) {
        mismatches++;
        sourceEvidence = undefined;
        openingAnchor = undefined;
        return 'mismatch';
      }
      // At low sample rates eight blocks can span most of a second. Keep
      // separated opening bursts on the stricter clock-checked path.
      const maxGap = seekAt == null && !recovery ? 0.35 : evidenceGap;
      if (sourceEvidence && playbackTime - sourceEvidence.time > maxGap)
        sourceEvidence = undefined;
      if (
        !matching ||
        (sourceEvidence && !advancesByBlock(sourceEvidence.at, matching.at))
      )
        return;
      const previousRun =
        sourceEvidence &&
        playbackTime - sourceEvidence.time < 1.5 * analysisInterval &&
        followsBlock(matching.at - sourceEvidence.at)
          ? sourceEvidence.strongRun
          : 0;
      sourceEvidence = {
        firstAt: sourceEvidence?.firstAt ?? matching.at,
        at: matching.at,
        time: playbackTime,
        count: (sourceEvidence?.count ?? 0) + 1,
        strongRun: matching.quality >= 0.95 ? previousRun + 1 : 0,
      };
    }

    function startAlignmentSeek(near: number) {
      if (
        !output ||
        !clip ||
        nativeOutputStarted ||
        seekAt != null ||
        near + 0.8 >= clip.duration
      )
        return false;
      seekAt = time();
      lastAdjust = ctx.currentTime;
      output.delay.delayTime.value = 0;
      seekNative(video.currentTime + near - p.getCurrentTime() + 0.38);
      return true;
    }

    function monitorNative() {
      if (!output || !source || monitor || terminal) return;
      output.refresh();
      splitter = ctx.createChannelSplitter(2);
      const nativeSplitter = ctx.createChannelSplitter(2);
      merger = ctx.createChannelMerger(2);
      source.connect(splitter).connect(merger, 0, 0);
      output.delay.connect(nativeSplitter).connect(merger, 0, 1);
      monitor = ctx.createScriptProcessor(analysisFrames, 2, 1);
      mutedSink = ctx.createGain();
      mutedSink.gain.value = 0;
      merger.connect(monitor).connect(mutedSink).connect(ctx.destination);
      monitor.onaudioprocess = compare;
      analysis = { nativeSplitter, delay: output.delay };
    }

    function disconnectAnalysis() {
      if (monitor) monitor.onaudioprocess = null;
      // Remove the owned native input before changing or releasing the route.
      try {
        if (analysis) analysis.delay.disconnect(analysis.nativeSplitter);
      } catch {}
      try {
        if (splitter) source?.disconnect(splitter);
      } catch {}
      try {
        monitor?.disconnect();
        splitter?.disconnect();
        merger?.disconnect();
        mutedSink?.disconnect();
        analysis?.nativeSplitter.disconnect();
      } catch {}
      analysis = undefined;
      monitor = undefined;
      splitter = undefined;
      merger = undefined;
      mutedSink = undefined;
    }

    function startBridge(event: Event) {
      const queuedId = successor(currentId)?.videoId;
      if (source || terminal) return;
      if (playerPaused(p, video)) {
        // The player can pause before the media element reports it. Mute the
        // previous handoff's delayed tail now, without waiting for a poll.
        output?.updateRetained(p, event);
        stop('paused');
        return;
      }
      if (queuedId !== next.videoId) {
        stop('next item changed');
        return;
      }
      if (
        !clip ||
        clip.duration < 7 ||
        ctx.state !== 'running' ||
        video.muted ||
        adSeen ||
        preloadAd
      ) {
        add('bridge-skipped', {
          decoded: clip?.duration ?? 0,
          context: ctx.state,
          preloadAd,
        });
        return;
      }
      const tail = output?.delay.delayTime.value ?? 0;
      const exactEnd = output?.verifiedEnd(currentId);
      if (!output) {
        output = makeOutput(video, ctx);
      }
      ownsOutput = true;
      output.setTrack(next.videoId);
      gain = output.master;
      source = ctx.createBufferSource();
      source.buffer = clip;
      source.playbackRate.value = 1;
      bridgeGate = ctx.createGain();
      source.connect(bridgeGate).connect(gain);
      stride = Math.max(1, Math.round(clip.sampleRate / 6000));
      sampleRate = ctx.sampleRate / stride;
      reference = sample(clip.getChannelData(0));
      bridgeAt =
        exactEnd != null && exactEnd > ctx.currentTime + 0.01
          ? exactEnd
          : ctx.currentTime + tail;
      nativeResource = readNativeResource(video);
      nativeEmpty = video.readyState === 0;
      output.gate.gain.cancelScheduledValues(ctx.currentTime);
      output.gate.gain.setValueAtTime(0, bridgeAt);
      source.onended = () => {
        if (terminal) return;
        syncNativeResource();
        observeNativeOutput();
        if (handoff && ctx.currentTime >= handoff.at && nativeReady())
          completeHandoff();
        else reconcileNative();
      };
      bridging = true;
      watchNativeSeek();
      source.start(bridgeAt);
      monitorNative();
      state.endedEpoch =
        Date.now() + Math.round((bridgeAt - ctx.currentTime) * 1000);
      add('bridge-start', {
        seconds: clip.duration,
        ...clipInfo,
        sabrBytes: sabrPrefix.contiguousBytes,
        decodeFailures,
        verifiedEnd: bridgeAt === exactEnd,
      });
    }

    function completeHandoff() {
      if (terminal || handoffCompleted) return;
      handoffCompleted = true;
      state.successes++;
      add('native-handoff', handoff?.diagnostic);
      stop('waveform transition complete');
    }

    function hasNextMedia() {
      return nativeConfirmed && label(p.getVideoData()?.video_id) === 'next';
    }

    function nativePlayable(requireNormalRate = true) {
      return (
        !video.paused &&
        !video.ended &&
        !video.seeking &&
        video.readyState >= 3 &&
        (!requireNormalRate || video.playbackRate === 1) &&
        p.querySelector('video') === video &&
        label(p.getVideoData()?.video_id) === 'next'
      );
    }

    function nativeReady() {
      return nativePlayable();
    }

    function observeNativeReadiness() {
      const ready = nativeReady();
      if (!ready && (analysisReady || (recovery?.probe && !pendingSeek)))
        invalidateAlignment();
      analysisReady = ready;
      return ready;
    }

    function observeNativeOutput() {
      // The Web Audio clock controls the gates. Bookkeeping can run later,
      // but the controller relinquishes position ownership at the gate time.
      if (!nativeOutputStarted && handoff && ctx.currentTime >= handoff.at) {
        nativeGateCursor = nativeSeek?.cursor;
        nativeOutputStarted = true;
        nativeSeek = undefined;
      }
    }

    function invalidateAlignment(event?: Event, drain = true) {
      analysisReady = false;
      pairedRun = 0;
      calibration = undefined;
      proactiveBlocks = 0;
      sourceEvidence = undefined;
      openingAnchor = undefined;
      if (recovery?.probe) {
        recovery.probe.verifiedAt = undefined;
        // The recovery seek itself may temporarily lower readiness.
        if (!pendingSeek) recovery.probe.alignedSource = false;
      }
      alignedWindows.length = 0;
      lastAlignedBlock = undefined;
      if (monitor && drain) drainOnResume = true;
      if (!handoff) return;
      observeNativeOutput();
      if (nativeOutputStarted) {
        stop('native handoff interrupted', event);
        return;
      }
      const now = ctx.currentTime;
      bridgeGate?.gain.cancelScheduledValues(now);
      bridgeGate?.gain.setValueAtTime(1, now);
      output?.gate.gain.cancelScheduledValues(now);
      output?.gate.gain.setValueAtTime(0, now);
      handoff = undefined;
    }

    function retireNativeOperations() {
      observeNativeOutput();
      if (nativeOutputStarted) {
        stop('native player changed');
        return;
      }
      nativeConfirmed = false;
      pendingSeek = undefined;
      nativeSeek = undefined;
      seekAt = undefined;
      seekDone = false;
      corrections = 0;
      if (recovery) {
        recovery.probe = undefined;
        recoveryCheck = undefined;
        recovery.playableDeadline = undefined;
      }
      invalidateAlignment();
    }

    function syncNativeResource() {
      if (!nativeResource) return;
      const current = readNativeResource(video);
      const empty = video.readyState === 0;
      if (
        !sameNativeResource(nativeResource, current) ||
        (empty && !nativeEmpty)
      ) {
        nativeResource = current;
        retireNativeOperations();
      }
      nativeEmpty = empty;
    }

    function reconcileNative() {
      if (terminal || recovery || !output) return;
      // A newer seek can supersede ours without a second `seeking` event.
      // Never use prefix recovery to overwrite that newer playback position.
      if (video.seeking && !pendingSeek) {
        stop('external seek');
        return;
      }
      if (!observeNativePosition()) return;
      if (shouldStopForPause()) {
        pauseTransition();
        return;
      }
      if (nativeOutputStarted) {
        stop('native playback resumed');
        return;
      }
      startRecovery(false);
    }

    function startRecovery(paused: boolean) {
      if (!output) return;
      recovery ??= { heard: heardPrefixPosition() };
      recovery.paused = paused;
      handoff = undefined;
      output.gate.gain.cancelScheduledValues(ctx.currentTime);
      output.gate.gain.setValueAtTime(0, ctx.currentTime);
      output.delay.delayTime.value = 0;
      if (!nativeConfirmed || paused) invalidateAlignment();
      watchNativeSeek();
      if (paused) {
        output.setRecoveryRate(false);
        recovery.probe = undefined;
        recoveryCheck = undefined;
        recovery.playableDeadline = undefined;
        source?.stop();
        disconnectAnalysis();
        add('pause-recovery', { heardSeconds: recovery.heard });
      } else recoverPosition();
    }

    function recoverPosition() {
      if (!recovery) return;
      if (recovery.paused) {
        if (shouldStopForPause() || !nativePlayable(false)) return;
        // Waveform verification runs at the original speed under the mute.
        // Release restores the latest rate without changing the heard position.
        output?.setRecoveryRate(true);
        recovery.paused = false;
        recovery.resumedAt = time();
        monitorNative();
      }
      if (time() - (recovery.resumedAt ?? 0) > transitionTimeoutMs) {
        stop('transition timed out');
        return;
      }
      if (!hasNextMedia()) {
        const position = p.getCurrentTime();
        releasePlayableNative(
          recovery,
          Math.abs(position - recovery.heard) <= analysisInterval,
        );
        return;
      }
      if (recovery.probe) {
        const probe = recovery.probe;
        const position = p.getCurrentTime();
        const reached = nativeReady() && position >= recovery.heard;
        const expired = time() >= probe.deadline;
        if (
          reached &&
          probe.verifiedAt != null &&
          ctx.currentTime - probe.verifiedAt <=
            Math.max(0.18, 3 * analysisInterval)
        ) {
          recoveryCheck = 'waveform';
          stop('native position fallback');
        } else if (
          // Repeated audio may have no unique position. Release an identified
          // source on the first settled boundary tick, without waiting an
          // extra analysis block. A contradictory waveform exits earlier.
          reached &&
          !expired &&
          probe.alignedSource &&
          seekDone &&
          !pendingSeek &&
          !shouldStopForPause() &&
          position - recovery.heard <= Math.max(0.12, 2 * analysisInterval) &&
          atSeekTarget(
            video.currentTime - probe.target,
            position - probe.playerTarget,
          )
        ) {
          recoveryCheck = 'settled';
          stop('native position fallback');
        } else if (
          expired ||
          (reached && position > recovery.heard + analysisInterval)
        ) {
          stop('native position unverified');
        }
        return;
      }
      // The native player may still be buffering, or finishing an earlier
      // alignment seek. Do not overwrite that request while it is pending.
      if (pendingSeek) {
        releasePlayableNative(recovery);
        return;
      }
      const nativeTime = p.getCurrentTime();
      if (!Number.isFinite(nativeTime) || !Number.isFinite(video.currentTime)) {
        if (nativeReady()) stop('native position unavailable');
        return;
      }
      const { heard } = recovery;
      if (!nativeSeek && Math.abs(nativeTime - heard) <= analysisInterval) {
        if (nativeReady()) stop('native position fallback');
        return;
      }
      // Verify actual audio just before the heard boundary, while it is still
      // covered by the prefix. A shared opening alone cannot approve output.
      const lead = Math.min(heard, Math.max(0.8, 13 * analysisInterval));
      const target = Math.max(
        0,
        video.currentTime + (heard - lead) - nativeTime,
      );
      const ranges = video.seekable;
      for (let i = 0; i < ranges.length; i++) {
        if (target < ranges.start(i) || target > ranges.end(i)) continue;
        const alignedSource =
          !!nativeSeek &&
          seekAt != null &&
          seekDone &&
          recovery.resumedAt == null &&
          nativeReady() &&
          !shouldStopForPause() &&
          !!clip &&
          clip.duration - heard <= 128 / ctx.sampleRate;
        seekDone = false;
        sourceEvidence = undefined;
        recoveryCheck = 'inconclusive';
        recovery.probe = {
          target,
          playerTarget: heard - lead,
          alignedSource,
          blocks: 0,
          silentBlocks: 0,
          ambiguousBlocks: 0,
          deadline: time() + recoveryTimeoutMs + Math.ceil(lead * 1000),
        };
        if (!seekNative(target)) return;
        add('fallback-seek', {
          heardSeconds: heard,
          nativeSeconds: nativeTime,
          targetSeconds: target,
          ...alignmentDiagnostics(),
        });
        return;
      }
      // Do not mute a playable source for the transition timeout when the
      // heard position cannot be reached by a seek.
      releasePlayableNative(recovery, nativeTime >= heard);
    }

    function restoreNativePosition(reason: string) {
      const transaction = nativeSeek;
      if (
        !transaction ||
        nativeOutputStarted ||
        reason === 'native position fallback' ||
        reason === 'external seek' ||
        !sameNativeResource(transaction.resource, readNativeResource(video)) ||
        p.querySelector('video') !== video ||
        label(p.getVideoData()?.video_id) !== 'next'
      )
        return;
      const position = readNativePosition();
      if (!positionStillOwned(position)) return;

      const target = heardNativeTarget(position) ?? transaction.origin;
      if (atSeekTarget(position.position, target)) return;
      try {
        const ranges = video.seekable;
        for (let i = 0; i < ranges.length; i++) {
          if (target < ranges.start(i) || target > ranges.end(i)) continue;
          if (mediaTimeWatch?.isWatching()) mediaTimeWatch.write(target);
          else video.currentTime = target;
          return target;
        }
      } catch {
        // The resource may no longer accept the previous position.
      }
      return undefined;
    }

    function heardNativeTarget(position: NativePosition) {
      if (
        !nativeConfirmed ||
        recovery?.probe ||
        pendingSeek ||
        !lastAlignedBlock
      )
        return;
      const heard = recovery?.heard ?? heardPrefixPosition();
      const songTime = p.getCurrentTime();
      const lastMatch = lastAlignedBlock.prefix / sampleRate;
      const alignedThrough = lastMatch + analysisInterval;
      const recent = Math.max(0.2, 4 * analysisInterval);
      const delay = output?.delay.delayTime.value ?? 0;
      // Agreement between clocks alone is insufficient after a tentative seek.
      if (
        !Number.isFinite(songTime) ||
        Math.abs(heard - alignedThrough) > recent ||
        Math.abs(songTime - delay - heard) > recent
      )
        return;
      return position.position + heard - songTime;
    }

    function pauseTransition(event?: Event) {
      if (recovery?.paused) return;
      observeNativeOutput();
      const position = readNativePosition();
      if (
        !nativeOutputStarted &&
        positionStillOwned(position) &&
        ((!video.paused && !video.ended) ||
          recovery?.resumedAt != null ||
          (!recovery &&
            nativeSeek &&
            nativeConfirmed &&
            heardNativeTarget(position) == null))
      ) {
        // Neither committing nor rolling back a tentative seek is justified
        // until we can listen at the heard position. Stop the audible prefix
        // now and verify the resume point when the user starts playback again.
        startRecovery(true);
      } else stop('paused', event);
    }

    function heardPrefixPosition() {
      return Math.min(
        clip?.duration ?? 0,
        Math.max(0, ctx.currentTime - bridgeAt),
      );
    }

    function releasePlayableNative(
      request: PrefixRecovery,
      positionReached = false,
    ) {
      if (nativePlayable()) {
        const now = time();
        request.playableDeadline ??= now + recoveryTimeoutMs;
        if (
          positionReached &&
          Math.abs(p.getCurrentTime() - request.heard) <= analysisInterval
        )
          stop('native position fallback');
        else if (positionReached || now >= request.playableDeadline)
          stop('native position unavailable');
      }
    }

    function shouldStopForPause() {
      return bridging ? playerPaused(p, video) : video.paused && !video.ended;
    }

    const onMedia = (event: Event) => {
      const { type } = event;
      const track = label(p.getVideoData?.()?.video_id);
      syncNativeResource();
      if (type === 'emptied') {
        // A same-URL reload may already have metadata when the event arrives.
        // Neither seek ownership nor source identity survives that boundary.
        retireNativeOperations();
        return;
      }
      if (type === 'waiting') invalidateAlignment(event);
      if (type === 'seeking') {
        if (!pendingSeek || pendingSeek.sawSeeking || !ownsSeek()) {
          stop('external seek');
          return;
        }
        pendingSeek.sawSeeking = true;
      }
      if (type === 'ratechange' && video.playbackRate !== 1) {
        observeNativeOutput();
        if (bridging && !nativeOutputStarted) {
          if (recovery?.paused) return;
          if (shouldStopForPause()) {
            pauseTransition(event);
            return;
          }
          if (recovery?.resumedAt != null) {
            output?.setRecoveryRate(true);
            return;
          }
        }
        stop('playback rate changed', event);
        return;
      }
      // Honor an actual player pause without confusing media startup/buffering
      // with a user request to stop the independently playing prefix.
      if (
        type === 'pause' &&
        shouldStopForPause() &&
        (track === 'current' || (track === 'next' && bridging))
      ) {
        pauseTransition(event);
        return;
      }
      if (type === 'pause' && bridging) invalidateAlignment(event);
      if (type === 'ended' && track === 'current' && ended == null) {
        ended = time();
        try {
          startBridge(event);
        } catch {
          stop('bridge could not start');
        }
      }
    };
    const onSeeked = () => {
      syncNativeResource();
      if (!pendingSeek && bridging && nativeEmpty) return;
      if (!ownsSeek()) {
        stop('external seek');
        return;
      }
      seekDone = true;
      // A seek can complete while ScriptProcessor still holds pre-seek input.
      // Let those blocks drain before using them for another correction.
      lastAdjust = ctx.currentTime;
      pendingSeek = undefined;
      if (nativeSeek) nativeSeek.cursor = readNativePosition();
    };
    const onVolume = () => {
      output?.update();
    };

    function alignmentDiagnostics() {
      return {
        ...clipInfo,
        sabrBytes: sabrPrefix.contiguousBytes,
        decodeFailures,
        nativeConfirmed,
        seekPending: Boolean(pendingSeek),
        comparedBlocks,
        ambiguousBlocks,
        silentBlocks,
        mismatches,
        corrections,
        matches: alignedWindows.length,
        tightRun: lastAlignedBlock?.tightRun ?? 0,
        pairedRun,
        pairedMatches,
      };
    }

    function stop(reason: string, event?: Event) {
      if (terminal) return;
      terminal = true;
      observeNativeOutput();
      const diagnostics =
        recovery && reason.startsWith('native position')
          ? {
              heardSeconds: recovery.heard,
              nativeSeconds: p.getCurrentTime(),
              mediaSeconds: video.currentTime,
              recoveryCheck,
              probeBlocks: recovery.probe?.blocks ?? 0,
              probeSilentBlocks: recovery.probe?.silentBlocks ?? 0,
              probeAmbiguousBlocks: recovery.probe?.ambiguousBlocks ?? 0,
              ...alignmentDiagnostics(),
            }
          : undefined;
      const restored = restoreNativePosition(reason);
      nativeSeek = undefined;
      pendingSeek = undefined;
      mediaTimeWatch?.restore();
      if (!handoffCompleted) {
        state.fallbacks++;
        add('fallback', {
          reason,
          ...diagnostics,
          restoreSeconds: restored ?? null,
        });
      }

      try {
        source?.stop();
      } catch {}
      disconnectAnalysis();
      continuationController?.abort();
      clearInterval(timer);
      for (const name of eventNames)
        video.removeEventListener(name, onMedia, name === 'ended');
      video.removeEventListener('seeked', onSeeked);
      video.removeEventListener('volumechange', onVolume);
      // A cancelled preload must not drop the previous handoff's remaining
      // audio delay or unmute a position held during a player pause.
      if (output && ownsOutput) {
        if (
          nativeOutputStarted &&
          reason !== 'external seek' &&
          reason !== 'native player changed' &&
          reason !== 'queue changed' &&
          reason !== 'disabled'
        ) {
          output.retain(p, { cursor: nativeGateCursor, event });
          if (handoffCompleted && completeClip && clip)
            output?.watchEnd(clip, bridgeAt);
        } else if (
          bridging &&
          reason === 'external seek' &&
          !video.paused &&
          !video.ended &&
          p.querySelector('video') === video &&
          !p.classList.contains('ad-showing') &&
          playerPaused(p, video)
        ) {
          const id = p.getVideoData()?.video_id;
          if (!id || id === next.videoId)
            // Keep the user's new position muted until the player resumes.
            output.retain(p, { heldPosition: video.currentTime });
          else output.release();
        } else output.release();
      }
      try {
        source?.disconnect();
        bridgeGate?.disconnect();
      } catch {}
      // Pear owns this AudioContext; never close it during patch cleanup.
      sabrPrefix.clear();
      rangePrefix.clear();
      clip = undefined;
      if (window.fetch === fetchWrapper) window.fetch = rawFetch;
      if (XMLHttpRequest.prototype.open === openWrapper)
        XMLHttpRequest.prototype.open = rawOpen;
      for (const [xhr, listener] of xhrListeners)
        xhr.removeEventListener('loadend', listener);
      xhrListeners.clear();
      for (const reader of readers) reader.cancel().catch(() => {});
      readers.clear();
      state.active = false;
      cancelActive = undefined;
    }

    window.fetch = fetchWrapper;
    XMLHttpRequest.prototype.open = openWrapper;
    // Observe the end before the player's normal target listeners advance the
    // queue and change the per-song ID used to validate this prepared prefix.
    for (const name of eventNames)
      video.addEventListener(name, onMedia, name === 'ended');
    video.addEventListener('seeked', onSeeked);
    video.addEventListener('volumechange', onVolume);
    const timer = setInterval(() => {
      const track = label(p.getVideoData?.()?.video_id);
      adSeen ||= p?.classList.contains('ad-showing');
      if (track === 'next' && boundary == null) boundary = time();
      if (adSeen || p.querySelector('video') !== video) {
        stop('native player changed');
        output?.release();
        return;
      }
      if (output) output.refresh();
      syncNativeResource();
      observeNativeOutput();
      if (recovery && video.seeking && !pendingSeek) {
        stop('external seek');
        return;
      }
      if (!observeNativePosition()) return;
      if (track === 'other' && p.getVideoData?.()?.video_id) {
        stop('queue changed');
        output?.release();
        return;
      }
      if (!ended && track === 'current' && time() >= nextQueueCheck) {
        nextQueueCheck = time() + 200;
        const actualNext = successor(currentId)?.videoId;
        if (actualNext !== next.videoId) {
          stop('next item changed');
          return;
        }
      }

      if (bridging && ctx.state !== 'running') {
        stop('audio context stopped');
        return;
      }
      if (bridging && shouldStopForPause()) {
        pauseTransition();
        return;
      }
      if (bridging && (!recovery || recovery.probe)) observeNativeReadiness();
      if (recovery) {
        recoverPosition();
        return;
      }
      if (
        handoff?.diagnostic.proactiveBlocks &&
        !nativeOutputStarted &&
        !stableClocks(ctx.currentTime)
      )
        invalidateAlignment();
      if (handoff && ctx.currentTime >= handoff.at + 0.12) {
        completeHandoff();
        return;
      }
      if (
        preload == null &&
        track === 'current' &&
        ended == null &&
        !playerPaused(p, video) &&
        canPrepare(p.getDuration(), p.getCurrentTime(), preloadWindow)
      ) {
        const endpoint = next.navigationEndpoint?.watchEndpoint;
        const vars: {
          video_id: string;
          start: number;
          external_list: boolean;
          list?: string;
          player_params?: string;
        } = { video_id: next.videoId, start: 0, external_list: true };
        if (endpoint?.playlistId) vars.list = endpoint.playlistId;
        if (endpoint?.playerParams) vars.player_params = endpoint.playerParams;
        preload = time();
        try {
          p.preloadVideoByPlayerVars(vars);
        } catch {
          stop('preload unavailable');
        }
      }
      if (boundary != null && !bridging) stop('normal playback resumed');
      else if (time() > transitionTimeoutMs && !handoffCompleted)
        stop('transition timed out');
    }, 28);
    cancelActive = stop;
  }

  return {
    status: () => ({
      active: state.active,
      attempts: state.attempts,
      successes: state.successes,
      fallbacks: state.fallbacks,
      ...state.last,
    }),
    stop: () => {
      clearInterval(launcher);
      document.removeEventListener('peard:audio-source-created', onAudioSource);
      cancelActive?.('disabled');
      output?.release();
    },
  };
}
