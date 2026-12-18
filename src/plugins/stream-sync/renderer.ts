/**
 * StreamSync renderer: lightweight UI panel, local player state reporting and
 * remote action execution. No network/timers/drift logic lives here; the
 * main-process backend owns the sync engine.
 */
import { createRenderer } from '@/utils';

import {
  DIRECTORY_TAGS,
  type DirectoryEntry,
  type DirectoryPayload,
  type DirectoryTag,
} from './protocol';
import {
  getArtist,
  getCurrentTime,
  getDuration,
  getPlaybackRate,
  getTitle,
  getVideoElement,
  getVideoId,
  isAdPlaying,
  isMuted,
  isPaused,
  toggleMuted,
  pauseVideo,
  playVideo,
  setCurrentTime,
  setPlaybackRate,
} from './selectors';
import {
  IPC,
  STREAM_MODE_OFFSET_S,
  buildInviteLink,
  defaultConfig,
  normalizeConfig,
  randomHex,
  randomRoomId,
  tagLabel,
  type DirectoryFetchResult,
  type DirectorySort,
  type EngineStatus,
  type NowPlayingInfo,
  type PlayerEvent,
  type PlayerEventType,
  type PlayerSnapshot,
  type RemoteAction,
  type StreamSyncConfig,
} from './types';

import type { RendererContext } from '@/types/contexts';
import type { MusicPlayer } from '@/types/music-player';

// ---------------------------------------------------------------------------
// Module state (single plugin instance)
// ---------------------------------------------------------------------------

let ctx: RendererContext<StreamSyncConfig> | null = null;
let playerApi: MusicPlayer | null = null;
let config: StreamSyncConfig = normalizeConfig(defaultConfig);
let status: EngineStatus | null = null;
let applyingRemote = false;
// Monotonic dispatch id. Incremented by teardown and by a genuine local
// pause so an in-flight remote dispatch can cancel its remaining actions.
let remoteDispatchId = 0;
let remoteGuardUntil = 0;
let remoteReleaseTimer: ReturnType<typeof setTimeout> | null = null;
// Number of handleApplyRemote dispatches currently running. Only the last
// dispatch to finish may schedule the suppression release, so an older
// timed-out dispatch cannot clear applyingRemote while a newer dispatch is
// still running.
let remoteDispatchInFlight = 0;
let activeEchoTypes: Set<PlayerEventType> = new Set();
// Explicitly queued manual toggle type (latest wins). Deriving the type from
// snapshot.paused at flush time could mislabel a remote play echo as a manual
// pause (or vice versa) when state changed during the suppression window.
let pendingManualToggle: 'pause' | 'play' | null = null;
let manualFlushTimer: ReturnType<typeof setTimeout> | null = null;
let manualFlushAttempts = 0;
let rateAdjusted = false;
let pendingLoad: { videoId: string; startSeconds: number } | null = null;

let hasTrackIdentity = false;
let lastVideoId: string | null = null;
let lastTitle: string | null = null;

let domListeners: Array<{ type: string; listener: EventListener }> = [];
let apiListenersAttached = false;
let videoDataListener: (() => void) | null = null;

let panel: HTMLElement | null = null;
let ui: PanelUI | null = null;
let directory: DirectoryPayload | null = null;
let directoryRequestId = 0;
let directoryOrigin = '';
let directoryLoading = false;
let directoryError: string | null = null;
let directorySort: DirectorySort = 'popular';
let directoryTag: DirectoryTag | 'all' = 'all';
let feedbackTimer: ReturnType<typeof setTimeout> | null = null;
let nowPlayingTimer: number | null = null;

interface PanelUI {
  root: HTMLElement;
  body: HTMLElement;
  collapse: HTMLButtonElement;
  dot: HTMLElement;
  modeButtons: HTMLButtonElement[];
  nowCard: HTMLElement;
  npThumb: HTMLImageElement;
  npTitle: HTMLElement;
  npArtist: HTMLElement;
  npBadge: HTMLElement;
  npProgressFill: HTMLElement;
  npTime: HTMLElement;
  npPlayPause: HTMLButtonElement;
  npMute: HTMLButtonElement;
  npInvite: HTMLButtonElement;
  npSnap: HTMLButtonElement;
  statusSummary: HTMLElement;
  statusDetails: HTMLElement;
  errorLine: HTMLElement;
  relayInput: HTMLInputElement;
  directoryInput: HTMLInputElement;
  roomInput: HTMLInputElement;
  generateRoom: HTMLButtonElement;
  secretField: HTMLElement;
  secretInput: HTMLInputElement;
  generateSecret: HTMLButtonElement;
  copyInvite: HTMLButtonElement;
  inviteText: HTMLElement;
  hostOptions: HTMLElement;
  streamMode: HTMLInputElement;
  listed: HTMLInputElement;
  allowSuggestions: HTMLInputElement;
  tagSelect: HTMLSelectElement;
  directoryOriginText: HTMLElement;
  refreshDirectory: HTMLButtonElement;
  joinRandom: HTMLButtonElement;
  sortButtons: HTMLButtonElement[];
  tagPills: HTMLButtonElement[];
  directoryList: HTMLElement;
  suggestionsCard: HTMLElement;
  suggestionsList: HTMLElement;
  suggestCard: HTMLElement;
  suggestInput: HTMLInputElement;
  displayNameInput: HTMLInputElement;
  suggestSend: HTMLButtonElement;
  copyDebug: HTMLButtonElement;
  feedback: HTMLElement;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isApplyingRemote(): boolean {
  return applyingRemote || Date.now() < remoteGuardUntil;
}

// ---------------------------------------------------------------------------
// Local snapshot + event reporting
// ---------------------------------------------------------------------------

function buildSnapshot(reason?: string): PlayerSnapshot {
  const video = getVideoElement();
  const data = playerApi?.getVideoData();
  const apiVideoId =
    typeof data?.video_id === 'string' && data.video_id.length > 0
      ? data.video_id
      : null;
  const apiTitle =
    typeof data?.title === 'string' && data.title.length > 0
      ? data.title
      : null;
  const apiArtist =
    typeof data?.author === 'string' && data.author.length > 0
      ? data.author
      : null;

  const videoId = getVideoId() ?? apiVideoId;
  const title = getTitle() ?? apiTitle;
  const artist = getArtist() ?? apiArtist;

  let currentTime = getCurrentTime();
  if (!video && playerApi && typeof playerApi.getCurrentTime === 'function') {
    const fromApi = playerApi.getCurrentTime();
    if (Number.isFinite(fromApi) && fromApi >= 0) currentTime = fromApi;
  }

  let duration = getDuration();
  if (duration <= 0) {
    let fromApi = 0;
    if (playerApi && typeof playerApi.getDuration === 'function') {
      fromApi = playerApi.getDuration();
    }
    if (!Number.isFinite(fromApi) || fromApi <= 0) {
      const parsed = Number(
        (data as Record<string, unknown> | undefined)?.lengthSeconds,
      );
      fromApi = Number.isFinite(parsed) ? parsed : 0;
    }
    if (Number.isFinite(fromApi) && fromApi > 0) duration = fromApi;
  }

  let paused = video ? isPaused() : true;
  if (!video && playerApi && typeof playerApi.getPlayerState === 'function') {
    paused = playerApi.getPlayerState() !== 1;
  }

  let playbackRate = getPlaybackRate();
  if (!video && playerApi && typeof playerApi.getPlaybackRate === 'function') {
    const fromApi = playerApi.getPlaybackRate();
    if (Number.isFinite(fromApi) && fromApi > 0) playbackRate = fromApi;
  }

  const snapshot: PlayerSnapshot = {
    videoId,
    title,
    artist,
    duration: duration > 0 && Number.isFinite(duration) ? duration : null,
    currentTime: Number.isFinite(currentTime) ? Math.max(0, currentTime) : 0,
    paused,
    playbackRate:
      Number.isFinite(playbackRate) && playbackRate > 0 ? playbackRate : 1,
    isAd: isAdPlaying(),
    at: Date.now(),
  };
  if (reason) snapshot.reason = reason;
  return snapshot;
}

/** Returns true when this is the first identity or the track changed. */
function updateTrackIdentity(snapshot: PlayerSnapshot): {
  changed: boolean;
  first: boolean;
} {
  const first = !hasTrackIdentity;
  const changed =
    hasTrackIdentity &&
    (snapshot.videoId !== lastVideoId || snapshot.title !== lastTitle);
  hasTrackIdentity = true;
  lastVideoId = snapshot.videoId;
  lastTitle = snapshot.title;
  return { changed, first };
}

function emitPlayerEvent(requestedType: PlayerEventType): void {
  if (!ctx) return;
  const snapshot = buildSnapshot(requestedType);
  const { changed } = updateTrackIdentity(snapshot);
  const type: PlayerEventType =
    changed && requestedType !== 'track_change'
      ? 'track_change'
      : requestedType;
  if (applyingRemote || Date.now() < remoteGuardUntil) {
    // A remote dispatch is in flight. Echoes of that dispatch are dropped,
    // but a genuine play/pause toggle by the user must not be lost: queue it
    // and flush once the suppression window closes.
    if ((type === 'play' || type === 'pause') && !activeEchoTypes.has(type)) {
      if (type === 'pause') {
        // A genuine local pause overrides any in-flight remote play: cancel
        // the dispatch so it cannot resume playback afterwards.
        remoteDispatchId += 1;
      }
      queueManualToggle(type);
    }
    return;
  }
  const event: PlayerEvent = { type, snapshot };
  try {
    ctx.ipc.send(IPC.playerEvent, event);
  } catch {
    // Renderer shutting down.
  }
}

function handleSnapshotRequest(requestId: unknown): void {
  if (!ctx || typeof requestId !== 'string') return;
  const snapshot = buildSnapshot('snapshot');
  const { changed } = updateTrackIdentity(snapshot);
  ctx.ipc.send(IPC.snapshotResponse, requestId, snapshot);
  if (changed && !isApplyingRemote()) {
    const event: PlayerEvent = { type: 'track_change', snapshot };
    ctx.ipc.send(IPC.playerEvent, event);
  }
}

function attachDomListeners(): void {
  const onEvent =
    (type: PlayerEventType): EventListener =>
    (event: Event) => {
      const target = event.target;
      if (!(target instanceof HTMLVideoElement)) return;
      emitPlayerEvent(type);
    };

  const map: Array<[string, PlayerEventType]> = [
    ['play', 'play'],
    ['pause', 'pause'],
    ['seeking', 'seek'],
    ['seeked', 'seek'],
    ['ratechange', 'rate'],
    ['loadedmetadata', 'state'],
    ['durationchange', 'state'],
    ['emptied', 'state'],
  ];
  for (const [domEvent, playerType] of map) {
    const listener = onEvent(playerType);
    document.addEventListener(domEvent, listener, true);
    domListeners.push({ type: domEvent, listener });
  }
}

function detachDomListeners(): void {
  for (const { type, listener } of domListeners) {
    document.removeEventListener(type, listener, true);
  }
  domListeners = [];
}

// ---------------------------------------------------------------------------
// Remote action execution
// ---------------------------------------------------------------------------

function sanitizeRemoteActions(raw: unknown): RemoteAction[] {
  if (!Array.isArray(raw)) return [];
  const actions: RemoteAction[] = [];
  for (const item of raw) {
    if (!isRecord(item) || typeof item.type !== 'string') continue;
    if (item.type === 'load' && typeof item.videoId === 'string') {
      actions.push({
        type: 'load',
        videoId: item.videoId,
        startSeconds:
          typeof item.startSeconds === 'number' &&
          Number.isFinite(item.startSeconds)
            ? Math.max(0, item.startSeconds)
            : 0,
      });
    } else if (
      item.type === 'seek' &&
      typeof item.seconds === 'number' &&
      Number.isFinite(item.seconds)
    ) {
      actions.push({ type: 'seek', seconds: Math.max(0, item.seconds) });
    } else if (
      item.type === 'rate' &&
      typeof item.rate === 'number' &&
      Number.isFinite(item.rate) &&
      item.rate > 0
    ) {
      actions.push({ type: 'rate', rate: item.rate });
    } else if (item.type === 'play') {
      actions.push({ type: 'play' });
    } else if (item.type === 'pause') {
      actions.push({ type: 'pause' });
    }
  }
  return actions;
}

async function executeRemoteAction(
  action: RemoteAction,
  dispatchId: number,
): Promise<void> {
  if (action.type === 'load') {
    const watchHref = `/watch?v=${encodeURIComponent(action.videoId)}`;
    const ytApp = document.querySelector('ytmusic-app');
    if (ytApp) {
      const link = document.createElement('a');
      link.href = watchHref;
      link.style.display = 'none';
      ytApp.appendChild(link);
      link.click();
      link.remove();
    }
    if (playerApi && typeof playerApi.loadVideoById === 'function') {
      playerApi.loadVideoById(action.videoId, action.startSeconds, 'default');
      pendingLoad = null;
    } else {
      pendingLoad = {
        videoId: action.videoId,
        startSeconds: action.startSeconds,
      };
    }
    return;
  }
  if (action.type === 'seek') {
    if (!setCurrentTime(action.seconds)) {
      playerApi?.seekTo?.(action.seconds);
    }
    return;
  }
  if (action.type === 'rate') {
    rateAdjusted = Math.abs(action.rate - 1) > 0.001;
    if (!setPlaybackRate(action.rate)) {
      playerApi?.setPlaybackRate?.(action.rate);
    }
    return;
  }
  if (action.type === 'play') {
    const ok = await playVideo();
    // A local pause or teardown during the await cancels this dispatch; do
    // not resume playback through the player API fallback.
    if (!ok && dispatchId === remoteDispatchId) playerApi?.playVideo?.();
    // Suppress a local 'play' echo only when playback actually started, so
    // a failed remote play cannot swallow a genuine local play event.
    if (dispatchId === remoteDispatchId && (ok || !isPaused())) {
      activeEchoTypes.add('play');
    }
    return;
  }
  if (action.type === 'pause') {
    if (!pauseVideo()) playerApi?.pauseVideo?.();
  }
}

async function handleApplyRemote(rawPayload: unknown): Promise<void> {
  if (!ctx || !isRecord(rawPayload)) return;
  const requestId = rawPayload.requestId;
  if (typeof requestId !== 'string') return;
  const actions = sanitizeRemoteActions(rawPayload.actions);
  const dispatchId = ++remoteDispatchId;
  remoteDispatchInFlight += 1;
  applyingRemote = true;
  remoteGuardUntil = Math.max(remoteGuardUntil, Date.now() + 250);
  activeEchoTypes = echoTypesForActions(actions);
  if (remoteReleaseTimer) clearTimeout(remoteReleaseTimer);
  try {
    for (const action of actions) {
      // A teardown or a genuine local pause cancels the remaining actions.
      if (dispatchId !== remoteDispatchId) break;
      await executeRemoteAction(action, dispatchId);
    }
  } finally {
    remoteDispatchInFlight -= 1;
    if (remoteReleaseTimer) clearTimeout(remoteReleaseTimer);
    if (!ctx) {
      // Teardown won the race; stopRenderer already reset the suppression
      // state, so do not resurrect timers or report back.
      applyingRemote = false;
    } else {
      remoteGuardUntil = Math.max(remoteGuardUntil, Date.now() + 250);
      // Only the last in-flight dispatch owns the suppression release: an
      // older timed-out dispatch must not clear applyingRemote while a newer
      // dispatch is still running. A dispatch cancelled by a genuine local
      // pause also lands here with nothing else in flight, so the state
      // cannot stay stuck suppressed.
      if (remoteDispatchInFlight === 0) {
        remoteReleaseTimer = setTimeout(() => {
          remoteReleaseTimer = null;
          applyingRemote = false;
          remoteGuardUntil = Date.now() + 150;
        }, 200);
      }
      try {
        ctx.ipc.send(IPC.remoteApplied, requestId);
      } catch {
        // Ignore shutdown races.
      }
    }
  }
}

/** Player event types a dispatch is expected to echo back from the DOM. */
function echoTypesForActions(actions: RemoteAction[]): Set<PlayerEventType> {
  const types = new Set<PlayerEventType>();
  for (const action of actions) {
    if (action.type === 'load') {
      types.add('state');
      types.add('track_change');
    } else if (action.type !== 'play') {
      // 'play' is registered only once playback actually starts (see
      // executeRemoteAction), so a failed remote play cannot suppress a
      // genuine local play event.
      types.add(action.type);
    }
  }
  return types;
}

/**
 * Queues a genuine play/pause toggle that was suppressed while a remote
 * dispatch was being applied, and schedules a flush once the suppression
 * window closes.
 */
function queueManualToggle(toggle: 'pause' | 'play'): void {
  // Latest toggle wins: a pause following a play during the window (or vice
  // versa) should only report the last one.
  pendingManualToggle = toggle;
  if (manualFlushTimer) return;
  manualFlushAttempts = 0;
  manualFlushTimer = setTimeout(flushPendingManualToggle, 150);
}

function flushPendingManualToggle(): void {
  manualFlushTimer = null;
  const queued = pendingManualToggle;
  if (!ctx || queued === null) return;
  if (isApplyingRemote()) {
    // Suppression window still open (or a new dispatch started); retry with
    // a bound so a stuck state cannot spin forever.
    if (manualFlushAttempts >= 20) {
      pendingManualToggle = null;
      manualFlushAttempts = 0;
      return;
    }
    manualFlushAttempts += 1;
    manualFlushTimer = setTimeout(flushPendingManualToggle, 150);
    return;
  }
  pendingManualToggle = null;
  manualFlushAttempts = 0;
  // Report the live player state at flush time so a toggle made during the
  // window cannot go stale (e.g. the user already toggled back), but send the
  // explicitly queued type: deriving it from snapshot.paused could mislabel a
  // remote play echo as a manual pause when state changed mid-window.
  const snapshot = buildSnapshot('manual_toggle');
  try {
    ctx.ipc.send(IPC.playerEvent, { type: queued, snapshot });
  } catch {
    // Renderer shutting down.
  }
}

// ---------------------------------------------------------------------------
// Panel DOM + interactions
// ---------------------------------------------------------------------------

function requireEl<T extends Element>(root: ParentNode, selector: string): T {
  const el = root.querySelector<T>(selector);
  if (!el) throw new Error(`StreamSync panel element missing: ${selector}`);
  return el;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function showFeedback(message: string): void {
  if (!ui) return;
  ui.feedback.textContent = message;
  if (feedbackTimer) clearTimeout(feedbackTimer);
  feedbackTimer = setTimeout(() => {
    feedbackTimer = null;
    if (ui) ui.feedback.textContent = '';
  }, 2_600);
}

async function copyText(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    if (
      navigator.clipboard &&
      typeof navigator.clipboard.writeText === 'function'
    ) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to textarea fallback.
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.style.position = 'fixed';
    area.style.opacity = '0';
    area.style.pointerEvents = 'none';
    document.body.appendChild(area);
    area.focus();
    area.select();
    const ok =
      typeof document.execCommand === 'function' &&
      document.execCommand('copy');
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

function activeDirectoryOrigin(): string {
  return (config.directoryRelay.trim() || config.relay.trim()).trim();
}

function updateConfig(patch: Partial<Omit<StreamSyncConfig, 'enabled'>>): void {
  if (!ctx) return;
  const previousOrigin = activeDirectoryOrigin();
  const wasOff = config.mode === 'off';
  config = normalizeConfig({ ...config, ...patch });
  syncConfigUI();
  // The directory is fetched per origin; reload (or clear) when the effective
  // origin changes so the list never shows rooms from a stale relay. Also
  // load on an off→active transition (Off-mode startup stays free of network
  // requests) or whenever an active mode has no directory loaded yet.
  const nextOrigin = activeDirectoryOrigin();
  if (
    nextOrigin !== previousOrigin ||
    (config.mode !== 'off' && (wasOff || directory === null))
  ) {
    loadDirectory().catch(() => {});
  }
  Promise.resolve(ctx.setConfig(patch)).catch((err: unknown) => {
    showFeedback(
      `Could not save settings: ${err instanceof Error ? err.message : String(err)}`,
    );
  });
}

function syncConfigUI(): void {
  if (!ui) return;
  for (const button of ui.modeButtons) {
    const active = button.dataset.mode === config.mode;
    button.classList.toggle('ss-active', active);
    button.setAttribute('aria-pressed', active ? 'true' : 'false');
  }
  if (document.activeElement !== ui.relayInput)
    ui.relayInput.value = config.relay;
  if (document.activeElement !== ui.directoryInput)
    ui.directoryInput.value = config.directoryRelay;
  if (document.activeElement !== ui.roomInput) ui.roomInput.value = config.room;
  if (document.activeElement !== ui.secretInput)
    ui.secretInput.value = config.masterSecret;
  if (document.activeElement !== ui.displayNameInput) {
    ui.displayNameInput.value = config.displayName;
  }
  ui.hostOptions.style.display = config.mode === 'host' ? '' : 'none';
  ui.secretField.style.display = config.mode === 'host' ? '' : 'none';
  ui.streamMode.checked = config.streamMode;
  ui.listed.checked = config.listed;
  ui.allowSuggestions.checked = config.allowSuggestions;
  ui.tagSelect.value = config.tag;
  const invite = buildInviteLink(config.room, config.relay);
  ui.inviteText.textContent =
    invite || 'Set a valid room and relay to create an invite link.';
  ui.copyInvite.disabled = invite.length === 0;
  ui.inviteText.title = invite;
  ui.root.classList.toggle('ss-mode-off', config.mode === 'off');
  if (!config.mode || config.mode === 'off') {
    // Keep the panel visible so the mode can be changed back.
  }
}

function formatPlaybackRate(rate: number): string {
  const label = `${rate.toFixed(2)}x`;
  if (rate > 1.001) return `${label} (catch-up)`;
  if (rate < 0.999) return `${label} (slow-down)`;
  return label;
}

function formatClock(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const total = Math.floor(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${minutes}:${String(secs).padStart(2, '0')}`;
}

/** Interpolates the host position forward while playback is not paused. */
function nowPlayingPos(np: NowPlayingInfo): number {
  if (np.paused) return np.pos;
  const elapsed = Math.max(0, (Date.now() - np.updatedAt) / 1_000);
  let pos = np.pos + elapsed;
  if (np.duration !== null && np.duration > 0) {
    pos = Math.min(pos, np.duration);
  }
  return pos;
}

function ensureNowPlayingTimer(): void {
  if (nowPlayingTimer) return;
  nowPlayingTimer = window.setInterval(() => {
    if (ui && status?.nowPlaying) updateNowProgress();
  }, 500);
}

/** Refreshes only the ticking progress bar + time label. */
function updateNowProgress(): void {
  if (!ui) return;
  const np = status?.nowPlaying ?? null;
  if (!np) return;
  const pos = nowPlayingPos(np);
  const duration = np.duration !== null && np.duration > 0 ? np.duration : null;
  ui.npProgressFill.style.width = duration
    ? `${Math.min(100, Math.max(0, (pos / duration) * 100)).toFixed(2)}%`
    : '0%';
  ui.npTime.textContent = duration
    ? `${formatClock(pos)} / ${formatClock(duration)}`
    : formatClock(pos);
  ui.npPlayPause.textContent = isPaused() ? '▶ Play' : '⏸ Pause';
  ui.npMute.textContent = isMuted() ? '🔇 Unmute' : '🔊 Mute';
}

/** Listener: send the typed track (URL or video id) to the host via the backend. */
function sendTrackSuggestion(): void {
  if (!ctx || !ui) return;
  const value = ui.suggestInput.value.trim();
  if (!value) return;
  const sender = ui.displayNameInput.value.trim();
  if (sender !== config.displayName) {
    updateConfig({ displayName: sender });
  }
  Promise.resolve(ctx.ipc.invoke(IPC.suggestTrack, { input: value, sender }))
    .then((raw: unknown) => {
      if (!ui) return;
      const result = isRecord(raw) ? raw : null;
      if (result && result.ok === true) {
        ui.suggestInput.value = '';
        showFeedback('Suggestion sent to the host.');
      } else {
        showFeedback(
          typeof result?.error === 'string'
            ? result.error
            : 'Could not send the suggestion.',
        );
      }
    })
    .catch((err: unknown) => {
      showFeedback(
        `Suggest failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
}

/** Host: play or dismiss a pending listener suggestion. */
function resolveSuggestionRemote(id: string, action: 'play' | 'dismiss'): void {
  if (!ctx) return;
  if (action === 'play') showFeedback('Loading suggested track…');
  Promise.resolve(ctx.ipc.invoke(IPC.resolveSuggestion, { id, action }))
    .then((raw: unknown) => {
      const result = isRecord(raw) ? raw : null;
      if (!result || result.ok !== true) {
        showFeedback(
          typeof result?.error === 'string'
            ? result.error
            : 'Could not resolve that suggestion.',
        );
      }
    })
    .catch((err: unknown) => {
      showFeedback(
        `Suggestion failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
}

/** Host suggestions card + listener suggest input; both driven purely by status. */
function renderSuggestions(s: EngineStatus | null): void {
  if (!ui) return;

  const suggestions = s !== null && s.mode === 'host' ? s.suggestions : [];
  ui.suggestionsCard.style.display = suggestions.length > 0 ? '' : 'none';
  if (suggestions.length === 0) {
    ui.suggestionsList.innerHTML = '';
  } else {
    ui.suggestionsList.innerHTML = suggestions
      .map((item) => {
        const label =
          item.title && item.title.length > 0 ? item.title : item.videoId;
        const senderLabel =
          item.sender && item.sender.length > 0 && item.sender !== 'Listener'
            ? `<span class="ss-suggestion-sender" title="Suggested by ${escapeHtml(item.sender)}">from ${escapeHtml(item.sender)}</span>`
            : '';
        const thumbUrl = `https://i.ytimg.com/vi/${encodeURIComponent(item.videoId)}/default.jpg`;
        return (
          '<div class="ss-suggestion-row">' +
          `<img class="ss-suggestion-thumb" src="${thumbUrl}" alt="" referrerpolicy="no-referrer" onerror="this.style.display='none'" />` +
          '<div class="ss-suggestion-body">' +
          `<div class="ss-suggestion-title" title="${escapeHtml(label)}">${escapeHtml(label)}</div>` +
          '<div class="ss-suggestion-foot">' +
          senderLabel +
          '<div class="ss-suggestion-btns">' +
          `<button type="button" class="ss-button ss-small ss-suggestion-play" data-id="${escapeHtml(item.id)}" title="Load and play this track now">▶ Play Now</button>` +
          `<button type="button" class="ss-button ss-small ss-suggestion-dismiss" data-id="${escapeHtml(item.id)}" title="Dismiss this suggestion" aria-label="Dismiss suggestion">✕</button>` +
          '</div>' +
          '</div>' +
          '</div>' +
          '</div>'
        );
      })
      .join('');
    for (const button of Array.from(
      ui.suggestionsList.querySelectorAll<HTMLButtonElement>('button[data-id]'),
    )) {
      button.addEventListener('click', () => {
        const id = button.dataset.id;
        if (!id) return;
        resolveSuggestionRemote(
          id,
          button.classList.contains('ss-suggestion-play') ? 'play' : 'dismiss',
        );
      });
    }
  }

  const showSuggestInput =
    s !== null && s.mode === 'listener' && s.allowSuggestions === true;
  ui.suggestCard.style.display = showSuggestInput ? '' : 'none';
}

function renderNowPlaying(s: EngineStatus | null): void {
  if (!ui) return;
  const live = s !== null && s.running && s.mode !== 'off';
  ui.nowCard.style.display = live ? '' : 'none';
  if (!live) return;
  ensureNowPlayingTimer();

  const np = s?.nowPlaying ?? null;
  const listeners = s?.listeners ?? null;

  // Active listener badge.
  if (listeners !== null && listeners > 0) {
    ui.npBadge.textContent = `🎧 ${listeners} listening`;
    ui.npBadge.style.display = '';
  } else {
    ui.npBadge.style.display = 'none';
  }

  // Thumbnail + track identity.
  if (np && np.videoId) {
    const thumbSrc = `https://i.ytimg.com/vi/${encodeURIComponent(np.videoId)}/mqdefault.jpg`;
    if (ui.npThumb.getAttribute('src') !== thumbSrc) {
      ui.npThumb.style.visibility = '';
      ui.npThumb.setAttribute('src', thumbSrc);
    }
    ui.npThumb.style.display = '';
    ui.npTitle.textContent = np.title ?? 'Unknown title';
    ui.npArtist.textContent = np.artist ?? '';
  } else {
    ui.npThumb.style.display = 'none';
    ui.npTitle.textContent = np?.title ?? 'Waiting for host…';
    ui.npArtist.textContent = np?.artist ?? '';
  }

  // Snap-back button: listener mode only; shown when paused, drifted, or >1.5s off.
  const trackDrifted =
    np !== null &&
    np.videoId !== null &&
    lastVideoId !== null &&
    lastVideoId !== np.videoId;
  const timeDrifted =
    s?.driftS !== null && s?.driftS !== undefined && Math.abs(s.driftS) > 1.5;
  const outOfSync = (s?.manualPause ?? false) || trackDrifted || timeDrifted;
  if (config.mode === 'listener' && outOfSync) {
    ui.npSnap.style.display = '';
    ui.npSnap.classList.add('ss-snap-highlight');
  } else {
    ui.npSnap.style.display = 'none';
    ui.npSnap.classList.remove('ss-snap-highlight');
  }

  updateNowProgress();
}

function renderStatus(): void {
  if (!ui) return;
  const s = status;
  const modeLabel =
    config.mode === 'host'
      ? 'Host'
      : config.mode === 'listener'
        ? 'Listener'
        : 'Off';
  if (!s) {
    ui.statusSummary.textContent = `${modeLabel} — waiting for backend status…`;
    ui.dot.className = 'ss-dot ss-dot-idle';
    ui.statusDetails.innerHTML = '';
    ui.errorLine.textContent = '';
    renderNowPlaying(null);
    renderSuggestions(null);
    return;
  }
  const stateLabel = s.running ? 'running' : 'stopped';
  const connectedLabel = s.connected ? 'connected' : 'disconnected';
  ui.statusSummary.textContent = `${modeLabel} ${stateLabel} · ${connectedLabel} · ${s.transport}`;
  ui.dot.className = `ss-dot ${
    s.error
      ? 'ss-dot-error'
      : s.running && s.connected
        ? 'ss-dot-live'
        : s.running
          ? 'ss-dot-warn'
          : 'ss-dot-idle'
  }`;
  const rows: Array<[string, string]> = [
    ['Room', s.room || '(unset)'],
    ['Relay', s.relay || '(unset)'],
    ['Directory relay', s.directoryRelay || '(unset)'],
    ['Transport', `${s.transport}${s.connected ? '' : ' (offline)'}`],
    [
      'Clock',
      s.clockSynced
        ? `synced · offset ${s.clockOffsetMs >= 0 ? '+' : ''}${s.clockOffsetMs.toFixed(0)}ms${s.rttMs !== null ? ` · rtt ${s.rttMs.toFixed(0)}ms` : ''}`
        : 'not synced',
    ],
    [
      'Drift',
      s.driftS === null
        ? '—'
        : `${s.driftS >= 0 ? '+' : ''}${s.driftS.toFixed(2)}s`,
    ],
    [
      'Playback rate',
      s.playbackRate === null ? '—' : formatPlaybackRate(s.playbackRate),
    ],
    [
      'Stream Mode',
      s.streamMode ? `on (${STREAM_MODE_OFFSET_S.toFixed(1)}s offset)` : 'off',
    ],
    ['Manual pause', s.manualPause ? 'yes' : 'no'],
    [
      'Seq / packet',
      `${s.lastSeq}${s.lastPacketAt ? ` · ${new Date(s.lastPacketAt).toLocaleTimeString()}` : ''}`,
    ],
    ['Listeners', s.listeners === null ? '—' : String(s.listeners)],
    [
      'Relay version',
      s.relayVersion
        ? `${s.relayVersion}${s.minPluginVersion ? ` (min plugin ${s.minPluginVersion})` : ''}`
        : '—',
    ],
    ['Applying remote', s.applyingRemote ? 'yes' : 'no'],
  ];
  ui.statusDetails.innerHTML = rows
    .map(
      ([label, value]) =>
        `<div class="ss-status-row"><span>${escapeHtml(label)}</span><strong>${escapeHtml(value)}</strong></div>`,
    )
    .join('');
  ui.errorLine.textContent = s.error ?? '';
  ui.errorLine.style.display = s.error ? 'block' : 'none';
  renderNowPlaying(s);
  renderSuggestions(s);
}

function renderDirectory(): void {
  if (!ui) return;
  const origin = activeDirectoryOrigin();
  ui.directoryOriginText.textContent = origin
    ? `Browsing ${directoryOrigin || origin}`
    : 'Set a relay or directory origin to browse.';

  for (const button of ui.sortButtons) {
    button.classList.toggle('ss-active', button.dataset.sort === directorySort);
    button.setAttribute(
      'aria-pressed',
      button.dataset.sort === directorySort ? 'true' : 'false',
    );
  }
  for (const pill of ui.tagPills) {
    const active = (pill.dataset.tag ?? 'all') === directoryTag;
    pill.classList.toggle('ss-active', active);
    pill.setAttribute('aria-pressed', active ? 'true' : 'false');
  }

  // Random join is only possible when the loaded directory has a live room
  // matching the active genre filter.
  ui.joinRandom.disabled =
    directoryLoading || liveDirectoryEntries().length === 0;

  const list = ui.directoryList;
  list.textContent = '';
  if (directoryLoading) {
    const loading = document.createElement('div');
    loading.className = 'ss-empty';
    loading.textContent = 'Loading public directory…';
    list.appendChild(loading);
    return;
  }
  if (directoryError) {
    const error = document.createElement('div');
    error.className = 'ss-empty ss-empty-error';
    error.textContent = directoryError;
    list.appendChild(error);
    return;
  }
  if (!directory) {
    const empty = document.createElement('div');
    empty.className = 'ss-empty';
    empty.textContent = origin
      ? 'Press Refresh to load the public directory.'
      : 'Enter a relay or directory origin first.';
    list.appendChild(empty);
    return;
  }

  const rooms = directory.rooms.filter(
    (entry) => directoryTag === 'all' || entry.tag === directoryTag,
  );
  const sorted = [...rooms].sort((a, b) => {
    if (directorySort === 'popular') {
      const diff = (b.listeners ?? 0) - (a.listeners ?? 0);
      if (diff !== 0) return diff;
    }
    if (b.started_at !== a.started_at) return b.started_at - a.started_at;
    return a.room.localeCompare(b.room);
  });

  if (sorted.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'ss-empty';
    empty.textContent =
      directory.rooms.length === 0
        ? 'No live rooms listed right now.'
        : 'No rooms match this genre filter.';
    list.appendChild(empty);
    return;
  }

  for (const entry of sorted) {
    const card = document.createElement('div');
    card.className = 'ss-directory-card';

    const head = document.createElement('div');
    head.className = 'ss-directory-head';
    const roomName = document.createElement('strong');
    roomName.textContent = entry.room;
    const badge = document.createElement('span');
    badge.className = `ss-badge ${entry.verified ? 'ss-badge-verified' : 'ss-badge-community'}`;
    badge.textContent = entry.verified ? 'Verified' : 'Community Relay';
    head.append(roomName, badge);

    const meta = document.createElement('div');
    meta.className = 'ss-directory-meta';
    const bits = [
      tagLabel(entry.tag),
      entry.status === 'live' ? 'live' : entry.status,
    ];
    if (typeof entry.listeners === 'number') {
      bits.push(
        `${entry.listeners} listener${entry.listeners === 1 ? '' : 's'}`,
      );
    }
    try {
      bits.push(new URL(entry.relay_url).host);
    } catch {
      bits.push(entry.relay_url);
    }
    meta.textContent = bits.join(' · ');

    const nowPlaying = document.createElement('div');
    nowPlaying.className = 'ss-directory-now';
    nowPlaying.textContent = entry.now_playing || 'Nothing playing';
    nowPlaying.title = entry.now_playing || 'Nothing playing';

    const actions = document.createElement('div');
    actions.className = 'ss-directory-actions';
    const join = document.createElement('button');
    join.type = 'button';
    join.className = 'ss-button ss-button-primary ss-small';
    join.textContent = 'Join as Listener';
    join.addEventListener('click', () => {
      joinDirectoryEntry(entry).catch(() => {});
    });
    actions.appendChild(join);

    card.append(head, meta, nowPlaying, actions);
    list.appendChild(card);
  }
}

async function joinDirectoryEntry(entry: DirectoryEntry): Promise<void> {
  const origin = activeDirectoryOrigin();
  config = normalizeConfig({
    ...config,
    mode: 'listener',
    room: entry.room,
    relay: entry.relay_url,
    directoryRelay: config.directoryRelay.trim() || origin,
  });
  syncConfigUI();
  if (ctx) {
    try {
      await ctx.setConfig({
        mode: 'listener',
        room: entry.room,
        relay: entry.relay_url,
        directoryRelay: config.directoryRelay,
      });
      showFeedback(`Joining ${entry.room} as listener…`);
    } catch (err) {
      showFeedback(
        `Could not join room: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}

/** Live rooms in the loaded directory that match the active genre filter. */
function liveDirectoryEntries(): DirectoryEntry[] {
  if (!directory) return [];
  return directory.rooms.filter(
    (entry) =>
      entry.status === 'live' &&
      (directoryTag === 'all' || entry.tag === directoryTag),
  );
}

/** Pick a random live room (respecting the genre filter) and join it as listener. */
async function joinRandomRoom(): Promise<void> {
  const hasOrigin = activeDirectoryOrigin().length > 0;
  if (!directory && !directoryLoading && hasOrigin) {
    await loadDirectory();
  }
  const entries = liveDirectoryEntries();
  if (entries.length === 0) {
    showFeedback(
      directoryError
        ? directoryError
        : directory
          ? 'No live rooms match the current genre filter.'
          : hasOrigin
            ? 'Public directory is not loaded yet — press Refresh and try again.'
            : 'Set a relay or directory origin first.',
    );
    return;
  }
  const pick = entries[Math.floor(Math.random() * entries.length)];
  if (pick) {
    await joinDirectoryEntry(pick);
  }
}

async function loadDirectory(): Promise<void> {
  if (!ctx) return;
  const chosen = activeDirectoryOrigin();
  const requestId = ++directoryRequestId;
  if (!chosen) {
    directoryOrigin = '';
    directory = null;
    directoryError = null;
    directoryLoading = false;
    renderDirectory();
    return;
  }
  directoryOrigin = chosen;
  directoryLoading = true;
  directoryError = null;
  renderDirectory();
  try {
    const result = (await ctx.ipc.invoke(
      IPC.fetchDirectory,
      chosen,
    )) as DirectoryFetchResult;
    // A newer loadDirectory() call may have superseded this one while the
    // invoke was in flight; drop stale responses.
    if (requestId !== directoryRequestId) return;
    if (result.ok && result.payload) {
      directory = result.payload;
      directoryOrigin = result.origin ?? chosen;
      directoryError = null;
    } else {
      directory = null;
      directoryError = result.error ?? 'Directory request failed.';
    }
  } catch (err) {
    if (requestId !== directoryRequestId) return;
    directory = null;
    directoryError = `Directory request failed: ${err instanceof Error ? err.message : String(err)}`;
  } finally {
    if (requestId === directoryRequestId) {
      directoryLoading = false;
      renderDirectory();
    }
  }
}

function createPanel(): void {
  if (panel) panel.remove();
  panel = document.createElement('div');
  panel.id = 'stream-sync-panel';
  panel.className = 'stream-sync-panel';

  const tagOptions = DIRECTORY_TAGS.map(
    (tag) => `<option value="${tag}">${escapeHtml(tagLabel(tag))}</option>`,
  ).join('');
  const pills = [
    '<button type="button" class="ss-pill ss-active" data-tag="all" aria-pressed="true">All</button>',
    ...DIRECTORY_TAGS.map(
      (tag) =>
        `<button type="button" class="ss-pill" data-tag="${tag}" aria-pressed="false">${escapeHtml(tagLabel(tag))}</button>`,
    ),
  ].join('');

  panel.innerHTML = `
    <div class="ss-header">
      <div class="ss-title-wrap">
        <span class="ss-dot ss-dot-idle" data-el="dot"></span>
        <div>
          <div class="ss-title">StreamSync</div>
          <div class="ss-summary" data-el="statusSummary">Initializing…</div>
        </div>
      </div>
      <button type="button" class="ss-icon-button" data-el="collapse" aria-label="Collapse StreamSync panel" title="Collapse panel">−</button>
    </div>
    <div class="ss-body" data-el="body">
      <div class="ss-section ss-now-card" data-el="nowCard" style="display:none">
        <div class="ss-label">Now Playing</div>
        <div class="ss-now-row">
          <img class="ss-now-thumb" data-el="npThumb" alt="" referrerpolicy="no-referrer" />
          <div class="ss-now-meta">
            <div class="ss-now-title" data-el="npTitle"></div>
            <div class="ss-now-artist" data-el="npArtist"></div>
            <div class="ss-now-progress"><div class="ss-now-progress-fill" data-el="npProgressFill"></div></div>
            <div class="ss-now-time" data-el="npTime">0:00</div>
          </div>
        </div>
        <div class="ss-now-actions">
          <span class="ss-now-badge" data-el="npBadge"></span>
          <button type="button" class="ss-button ss-small" data-el="npPlayPause" title="Play or pause local playback">⏸ Pause</button>
          <button type="button" class="ss-button ss-small" data-el="npMute" title="Mute or unmute local audio without losing sync">🔊 Mute</button>
          <button type="button" class="ss-button ss-small" data-el="npInvite" title="Copy room invite link">🔗 Invite</button>
          <button type="button" class="ss-button ss-small ss-snap" data-el="npSnap" title="Clear manual pause and re-sync to the host immediately" style="display:none">⏪ Snap back to Host</button>
        </div>
      </div>

      <div class="ss-section ss-suggestions-card" data-el="suggestionsCard" style="display:none">
        <div class="ss-label">Listener Suggestions</div>
        <div class="ss-suggestions-list" data-el="suggestionsList"></div>
      </div>

      <div class="ss-section ss-suggest-card" data-el="suggestCard" style="display:none">
        <div class="ss-label">Suggest a Track</div>
        <div class="ss-row">
          <input type="text" data-el="suggestInput" placeholder="YouTube Music link or video ID" spellcheck="false" autocomplete="off" maxlength="300" />
          <button type="button" class="ss-button ss-small" data-el="suggestSend" title="Send this track to the host as a suggestion">Suggest</button>
        </div>
        <div class="ss-row ss-suggest-name-row">
          <input type="text" data-el="displayNameInput" placeholder="Your name (optional)" spellcheck="false" autocomplete="off" maxlength="24" title="Shown to the host next to your suggestion; leave blank to appear as Listener." />
        </div>
      </div>

      <div class="ss-section">
        <div class="ss-label">Mode</div>
        <div class="ss-segmented" role="group" aria-label="StreamSync mode">
          <button type="button" class="ss-mode" data-mode="off" aria-pressed="false">Off</button>
          <button type="button" class="ss-mode" data-mode="host" aria-pressed="false">Host</button>
          <button type="button" class="ss-mode" data-mode="listener" aria-pressed="false">Listener</button>
        </div>
      </div>

      <div class="ss-section">
        <label class="ss-field"><span>Relay origin</span>
          <input type="url" data-el="relayInput" placeholder="https://relay.example.com" spellcheck="false" autocomplete="off" />
          <span class="ss-hint">Shared free relay by default · <a href="https://github.com/MarijuanJii/streamsync#self-hosting-your-own-cloudflare-relay-free-or-paid" target="_blank" rel="noopener noreferrer">Self-host your own free/paid relay</a> for large streams</span>
        </label>
        <label class="ss-field"><span>Directory relay <em>(optional)</em></span>
          <input type="url" data-el="directoryInput" placeholder="https://directory.example.com" spellcheck="false" autocomplete="off" />
        </label>
        <label class="ss-field"><span>Room ID <small style="opacity:.7">(3–32 lowercase: a-z, 0-9, _, -)</small></span>
          <div class="ss-row">
            <input type="text" data-el="roomInput" placeholder="chill-room" maxlength="32" spellcheck="false" autocomplete="off" />
            <button type="button" class="ss-button ss-small" data-el="generateRoom">Generate</button>
          </div>
        </label>
        <div class="ss-invite-row">
          <button type="button" class="ss-button ss-small" data-el="copyInvite">Copy Invite Link</button>
          <code class="ss-invite-text" data-el="inviteText"></code>
        </div>
        <label class="ss-field" data-el="secretField"><span>Master secret <em>(host only, never sent)</em></span>
          <div class="ss-row">
            <input type="password" data-el="secretInput" placeholder="local host secret" spellcheck="false" autocomplete="off" />
            <button type="button" class="ss-button ss-small" data-el="generateSecret">Generate</button>
          </div>
        </label>
      </div>

      <div class="ss-section">
        <label class="ss-check">
          <input type="checkbox" data-el="streamMode" />
          <span><strong>Stream Mode</strong> (-2.5s offset)</span>
        </label>
        <div class="ss-host-options" data-el="hostOptions">
          <label class="ss-check">
            <input type="checkbox" data-el="listed" />
            <span>List in Public Directory</span>
          </label>
          <label class="ss-check">
            <input type="checkbox" data-el="allowSuggestions" />
            <span>Allow Listener Suggestions</span>
          </label>
          <label class="ss-field ss-inline-field"><span>Genre tag</span>
            <select data-el="tagSelect">${tagOptions}</select>
          </label>
        </div>
      </div>

      <div class="ss-section">
        <div class="ss-section-head">
          <div class="ss-label">Public Directory</div>
          <div class="ss-row">
            <button type="button" class="ss-button ss-small" data-el="joinRandom" title="Join a random live room matching the current genre filter">Join Random Room</button>
            <button type="button" class="ss-button ss-small" data-el="refreshDirectory">Refresh</button>
          </div>
        </div>
        <div class="ss-directory-origin" data-el="directoryOriginText"></div>
        <div class="ss-pills-row">
          <div class="ss-pills" role="group" aria-label="Directory sort">
            <button type="button" class="ss-pill ss-active" data-sort="popular" aria-pressed="true">Popular</button>
            <button type="button" class="ss-pill" data-sort="new" aria-pressed="false">New</button>
          </div>
        </div>
        <div class="ss-pills ss-pills-wrap" role="group" aria-label="Genre filter">${pills}</div>
        <div class="ss-directory-list" data-el="directoryList"></div>
      </div>

      <div class="ss-section">
        <div class="ss-label">Status</div>
        <div class="ss-details" data-el="statusDetails"></div>
        <div class="ss-error" data-el="errorLine" style="display:none"></div>
      </div>

      <div class="ss-footer">
        <button type="button" class="ss-button ss-small" data-el="copyDebug">Copy Debug Info</button>
        <span class="ss-feedback" data-el="feedback"></span>
      </div>
    </div>
  `;

  document.body.appendChild(panel);
  const root = panel;
  const modeButtons = Array.from(
    root.querySelectorAll<HTMLButtonElement>('.ss-mode'),
  );
  const sortButtons = Array.from(
    root.querySelectorAll<HTMLButtonElement>('[data-sort]'),
  );
  const tagPills = Array.from(
    root.querySelectorAll<HTMLButtonElement>('.ss-pill[data-tag]'),
  );
  ui = {
    root,
    body: requireEl<HTMLElement>(root, '[data-el="body"]'),
    collapse: requireEl<HTMLButtonElement>(root, '[data-el="collapse"]'),
    dot: requireEl<HTMLElement>(root, '[data-el="dot"]'),
    modeButtons,
    nowCard: requireEl<HTMLElement>(root, '[data-el="nowCard"]'),
    npThumb: requireEl<HTMLImageElement>(root, '[data-el="npThumb"]'),
    npTitle: requireEl<HTMLElement>(root, '[data-el="npTitle"]'),
    npArtist: requireEl<HTMLElement>(root, '[data-el="npArtist"]'),
    npBadge: requireEl<HTMLElement>(root, '[data-el="npBadge"]'),
    npProgressFill: requireEl<HTMLElement>(root, '[data-el="npProgressFill"]'),
    npTime: requireEl<HTMLElement>(root, '[data-el="npTime"]'),
    npPlayPause: requireEl<HTMLButtonElement>(root, '[data-el="npPlayPause"]'),
    npMute: requireEl<HTMLButtonElement>(root, '[data-el="npMute"]'),
    npInvite: requireEl<HTMLButtonElement>(root, '[data-el="npInvite"]'),
    npSnap: requireEl<HTMLButtonElement>(root, '[data-el="npSnap"]'),
    statusSummary: requireEl<HTMLElement>(root, '[data-el="statusSummary"]'),
    statusDetails: requireEl<HTMLElement>(root, '[data-el="statusDetails"]'),
    errorLine: requireEl<HTMLElement>(root, '[data-el="errorLine"]'),
    relayInput: requireEl<HTMLInputElement>(root, '[data-el="relayInput"]'),
    directoryInput: requireEl<HTMLInputElement>(
      root,
      '[data-el="directoryInput"]',
    ),
    roomInput: requireEl<HTMLInputElement>(root, '[data-el="roomInput"]'),
    generateRoom: requireEl<HTMLButtonElement>(
      root,
      '[data-el="generateRoom"]',
    ),
    secretField: requireEl<HTMLElement>(root, '[data-el="secretField"]'),
    secretInput: requireEl<HTMLInputElement>(root, '[data-el="secretInput"]'),
    generateSecret: requireEl<HTMLButtonElement>(
      root,
      '[data-el="generateSecret"]',
    ),
    copyInvite: requireEl<HTMLButtonElement>(root, '[data-el="copyInvite"]'),
    inviteText: requireEl<HTMLElement>(root, '[data-el="inviteText"]'),
    hostOptions: requireEl<HTMLElement>(root, '[data-el="hostOptions"]'),
    streamMode: requireEl<HTMLInputElement>(root, '[data-el="streamMode"]'),
    listed: requireEl<HTMLInputElement>(root, '[data-el="listed"]'),
    allowSuggestions: requireEl<HTMLInputElement>(
      root,
      '[data-el="allowSuggestions"]',
    ),
    tagSelect: requireEl<HTMLSelectElement>(root, '[data-el="tagSelect"]'),
    directoryOriginText: requireEl<HTMLElement>(
      root,
      '[data-el="directoryOriginText"]',
    ),
    refreshDirectory: requireEl<HTMLButtonElement>(
      root,
      '[data-el="refreshDirectory"]',
    ),
    joinRandom: requireEl<HTMLButtonElement>(root, '[data-el="joinRandom"]'),
    sortButtons,
    tagPills,
    directoryList: requireEl<HTMLElement>(root, '[data-el="directoryList"]'),
    suggestionsCard: requireEl<HTMLElement>(
      root,
      '[data-el="suggestionsCard"]',
    ),
    suggestionsList: requireEl<HTMLElement>(
      root,
      '[data-el="suggestionsList"]',
    ),
    suggestCard: requireEl<HTMLElement>(root, '[data-el="suggestCard"]'),
    suggestInput: requireEl<HTMLInputElement>(root, '[data-el="suggestInput"]'),
    displayNameInput: requireEl<HTMLInputElement>(
      root,
      '[data-el="displayNameInput"]',
    ),
    suggestSend: requireEl<HTMLButtonElement>(root, '[data-el="suggestSend"]'),
    copyDebug: requireEl<HTMLButtonElement>(root, '[data-el="copyDebug"]'),
    feedback: requireEl<HTMLElement>(root, '[data-el="feedback"]'),
  };

  for (const button of modeButtons) {
    button.addEventListener('click', () => {
      const mode = button.dataset.mode;
      if (mode === 'off' || mode === 'host' || mode === 'listener') {
        updateConfig({ mode });
      }
    });
  }
  ui.npThumb.addEventListener('error', () => {
    if (ui) ui.npThumb.style.visibility = 'hidden';
  });
  ui.npPlayPause.addEventListener('click', () => {
    if (isPaused()) {
      playVideo()
        .then(() => {
          if (ui) ui.npPlayPause.textContent = '⏸ Pause';
        })
        .catch(() => {});
    } else {
      pauseVideo();
      if (ui) ui.npPlayPause.textContent = '▶ Play';
    }
  });
  ui.npMute.addEventListener('click', () => {
    const muted = toggleMuted();
    if (ui) ui.npMute.textContent = muted ? '🔇 Unmute' : '🔊 Mute';
  });
  ui.npInvite.addEventListener('click', () => {
    ui?.copyInvite.click();
  });
  ui.npSnap.addEventListener('click', () => {
    if (!ctx) return;
    showFeedback('Snapping back to host…');
    Promise.resolve(ctx.ipc.invoke(IPC.snapToHost)).catch((err: unknown) => {
      showFeedback(
        `Snap failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
  });
  ui.relayInput.addEventListener('change', () => {
    updateConfig({ relay: ui?.relayInput.value.trim() ?? '' });
  });
  ui.directoryInput.addEventListener('change', () => {
    updateConfig({ directoryRelay: ui?.directoryInput.value.trim() ?? '' });
  });
  ui.roomInput.addEventListener('change', () => {
    updateConfig({ room: (ui?.roomInput.value ?? '').trim().toLowerCase() });
  });
  ui.generateRoom.addEventListener('click', () => {
    updateConfig({ room: randomRoomId() });
  });
  ui.secretInput.addEventListener('change', () => {
    updateConfig({ masterSecret: ui?.secretInput.value.trim() ?? '' });
  });
  ui.generateSecret.addEventListener('click', () => {
    updateConfig({ masterSecret: randomHex(24) });
  });
  ui.copyInvite.addEventListener('click', () => {
    const link = buildInviteLink(config.room, config.relay);
    if (!link) {
      showFeedback('Set a valid room and relay first.');
      return;
    }
    copyText(link)
      .then((ok) =>
        showFeedback(
          ok ? 'Invite link copied.' : 'Could not copy invite link.',
        ),
      )
      .catch(() => {});
  });
  ui.streamMode.addEventListener('change', () => {
    updateConfig({ streamMode: ui?.streamMode.checked ?? false });
  });
  ui.listed.addEventListener('change', () => {
    updateConfig({ listed: ui?.listed.checked ?? false });
  });
  ui.allowSuggestions.addEventListener('change', () => {
    updateConfig({ allowSuggestions: ui?.allowSuggestions.checked ?? false });
  });
  ui.suggestSend.addEventListener('click', () => {
    sendTrackSuggestion();
  });
  ui.displayNameInput.addEventListener('change', () => {
    updateConfig({ displayName: ui?.displayNameInput.value.trim() ?? '' });
  });
  ui.suggestInput.addEventListener('keydown', (event: KeyboardEvent) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      sendTrackSuggestion();
    }
  });
  ui.tagSelect.addEventListener('change', () => {
    const value = ui?.tagSelect.value ?? '';
    if (DIRECTORY_TAGS.includes(value as DirectoryTag)) {
      updateConfig({ tag: value as DirectoryTag });
    }
  });
  ui.refreshDirectory.addEventListener('click', () => {
    loadDirectory().catch(() => {});
  });
  ui.joinRandom.addEventListener('click', () => {
    joinRandomRoom().catch(() => {});
  });
  for (const button of sortButtons) {
    button.addEventListener('click', () => {
      const sort = button.dataset.sort;
      if (sort === 'popular' || sort === 'new') {
        directorySort = sort;
        renderDirectory();
      }
    });
  }
  for (const pill of tagPills) {
    pill.addEventListener('click', () => {
      const tag = pill.dataset.tag ?? 'all';
      directoryTag =
        tag === 'all'
          ? 'all'
          : DIRECTORY_TAGS.includes(tag as DirectoryTag)
            ? (tag as DirectoryTag)
            : 'all';
      renderDirectory();
    });
  }
  ui.copyDebug.addEventListener('click', () => {
    (async () => {
      if (!ctx) return;
      let info: string;
      try {
        info = String(await ctx.ipc.invoke(IPC.getDebugInfo));
      } catch {
        info = status ? JSON.stringify(status, null, 2) : 'No status available';
      }
      const ok = await copyText(info);
      showFeedback(ok ? 'Debug info copied.' : 'Could not copy debug info.');
    })().catch(() => {});
  });
  ui.collapse.addEventListener('click', () => {
    const collapsed = root.classList.toggle('ss-collapsed');
    ui!.collapse.textContent = collapsed ? '+' : '−';
    ui!.collapse.setAttribute(
      'aria-label',
      collapsed ? 'Expand StreamSync panel' : 'Collapse StreamSync panel',
    );
  });

  syncConfigUI();
  renderStatus();
  renderDirectory();
}

function openPanel(): void {
  if (!ui) return;
  ui.root.classList.remove('ss-collapsed');
  ui.root.style.display = '';
  ui.collapse.textContent = '−';
  ui.collapse.setAttribute('aria-label', 'Collapse StreamSync panel');
}

// ---------------------------------------------------------------------------
// Renderer lifecycle
// ---------------------------------------------------------------------------

async function startRenderer(
  context: RendererContext<StreamSyncConfig>,
): Promise<void> {
  ctx = context;
  config = normalizeConfig(await context.getConfig());
  status = null;
  applyingRemote = false;
  remoteGuardUntil = 0;
  rateAdjusted = false;
  pendingLoad = null;
  hasTrackIdentity = false;
  lastVideoId = null;
  lastTitle = null;
  directory = null;
  directoryOrigin = '';
  directoryLoading = false;
  directoryError = null;

  attachDomListeners();
  createPanel();

  context.ipc.on(IPC.status, (raw: unknown) => {
    if (!isRecord(raw)) return;
    status = raw as unknown as EngineStatus;
    renderStatus();
  });
  context.ipc.on(IPC.requestSnapshot, (requestId: unknown) => {
    handleSnapshotRequest(requestId);
  });
  context.ipc.on(IPC.applyRemote, (raw: unknown) => {
    handleApplyRemote(raw).catch(() => {});
  });
  context.ipc.on(IPC.openPanel, (section: unknown) => {
    openPanel();
    if (section === 'directory') {
      ui?.directoryList.scrollIntoView?.({ block: 'nearest' });
    } else if (section === 'random') {
      // Menu action: join a random live room from the directory filter.
      joinRandomRoom().catch(() => {});
    }
  });

  try {
    const initial = (await context.ipc.invoke(IPC.getStatus)) as unknown;
    if (isRecord(initial)) status = initial as unknown as EngineStatus;
  } catch {
    // Backend not ready yet; status events will populate the panel.
  }

  syncConfigUI();
  renderStatus();
  renderDirectory();
  emitPlayerEvent('state');
  // Skip the directory fetch when sync is off (and there is no origin to
  // load anyway); switching modes re-triggers it via updateConfig.
  if (config.mode !== 'off' && activeDirectoryOrigin())
    loadDirectory().catch(() => {});
}

function stopRenderer(context: RendererContext<StreamSyncConfig>): void {
  if (remoteReleaseTimer) {
    clearTimeout(remoteReleaseTimer);
    remoteReleaseTimer = null;
  }
  if (feedbackTimer) {
    clearTimeout(feedbackTimer);
    feedbackTimer = null;
  }
  if (nowPlayingTimer) {
    clearInterval(nowPlayingTimer);
    nowPlayingTimer = null;
  }
  detachDomListeners();
  for (const channel of [
    IPC.status,
    IPC.requestSnapshot,
    IPC.applyRemote,
    IPC.openPanel,
  ]) {
    context.ipc.removeAllListeners(channel);
  }
  if (rateAdjusted) {
    setPlaybackRate(1);
    rateAdjusted = false;
  }
  if (videoDataListener && playerApi) {
    try {
      playerApi.removeEventListener('videodatachange', videoDataListener);
    } catch {
      // Player API may already be torn down.
    }
  }
  videoDataListener = null;
  if (panel) {
    panel.remove();
    panel = null;
  }
  ui = null;
  playerApi = null;
  apiListenersAttached = false;
  pendingLoad = null;
  applyingRemote = false;
  // Invalidate any in-flight remote dispatch so its remaining actions are
  // skipped instead of running against a torn-down renderer.
  remoteDispatchId += 1;
  remoteGuardUntil = 0;
  activeEchoTypes.clear();
  pendingManualToggle = null;
  manualFlushAttempts = 0;
  if (manualFlushTimer) {
    clearTimeout(manualFlushTimer);
    manualFlushTimer = null;
  }
  status = null;
  // Invalidate in-flight directory responses so a reply from an earlier
  // session cannot populate state after a restart.
  directoryRequestId += 1;
  directory = null;
  directoryOrigin = '';
  directoryLoading = false;
  directoryError = null;
  hasTrackIdentity = false;
  lastVideoId = null;
  lastTitle = null;
  ctx = null;
}

function onConfigChange(newConfig: StreamSyncConfig): void {
  const previousOrigin = activeDirectoryOrigin();
  const wasOff = config.mode === 'off';
  config = normalizeConfig(newConfig);
  syncConfigUI();
  renderStatus();
  const nextOrigin = activeDirectoryOrigin();
  if (
    (nextOrigin && nextOrigin !== previousOrigin) ||
    (config.mode !== 'off' && (wasOff || directory === null) && nextOrigin)
  ) {
    loadDirectory().catch(() => {});
  } else if (!nextOrigin && directory !== null) {
    directory = null;
    directoryOrigin = '';
    directoryError = null;
    renderDirectory();
  }
}

function onPlayerApiReady(api: MusicPlayer): void {
  playerApi = api;
  if (!apiListenersAttached && typeof api.addEventListener === 'function') {
    apiListenersAttached = true;
    videoDataListener = () => {
      window.setTimeout(() => emitPlayerEvent('state'), 0);
    };
    api.addEventListener('videodatachange', videoDataListener);
  }
  if (pendingLoad && typeof api.loadVideoById === 'function') {
    const load = pendingLoad;
    pendingLoad = null;
    try {
      api.loadVideoById(load.videoId, load.startSeconds, 'default');
    } catch {
      // Ignore player API load errors; the backend will correct on next tick.
    }
  }
  window.setTimeout(() => emitPlayerEvent('state'), 0);
}

export const renderer = createRenderer<object, StreamSyncConfig>({
  start: startRenderer,
  stop: stopRenderer,
  onConfigChange,
  onPlayerApiReady,
});
