/**
 * StreamSync main-process sync engine.
 *
 * All timers, WebSocket/polling, RTT clock sync, keepalives and drift
 * decisions live here so Chromium renderer background throttling cannot stall
 * synchronization. The renderer only reads local player state, applies
 * remote actions, and renders the lightweight UI.
 */
import { app } from 'electron';

import { createBackend } from '@/utils';

import { takePendingInviteUrls } from './invite-buffer';
import {
  deriveDirectoryKey,
  deriveRelayKey,
  isValidDirectoryTag,
  isValidVideoId,
  roomWsUrl,
  sha256OfKey,
  stateJsonUrl,
  validRoomId,
  validateRelayOrigin,
  type DirectoryEntry,
  type DirectoryPayload,
  type HostStatePublish,
  type PublishReason,
  type RoomStatePacket,
  type RoomStatus,
} from './protocol';
import {
  IPC,
  PLUGIN_VERSION,
  STREAM_MODE_OFFSET_S,
  buildInviteLink,
  defaultConfig,
  normalizeConfig,
  randomHex,
  type ApplyRemotePayload,
  type DirectoryFetchResult,
  type EngineStatus,
  type NowPlayingInfo,
  type PlayerEvent,
  type PlayerEventType,
  type PlayerSnapshot,
  type RemoteAction,
  type StreamSyncConfig,
  type StreamSyncMode,
  type TrackSuggestion,
} from './types';

import type { BackendContext } from '@/types/contexts';

// ---------------------------------------------------------------------------
// Tunables (SPEC.md: polling fallback 3s, keepalive 45s, drift hysteresis)
// ---------------------------------------------------------------------------

const DRIFT_IGNORE_S = 1.5;
const DRIFT_HARD_SEEK_S = 4.0;
const DRIFT_SYNCED_S = 0.3;
const NUDGE_CAP_MS = 10_000;
const HOST_KEEPALIVE_MS = 45_000;
const POLL_INTERVAL_MS = 3_000;
const POLL_PING_INTERVAL_MS = 30_000;
const CLOCK_PING_INTERVAL_MS = 5 * 60 * 1_000;
const WS_RETRY_MS = 15_000;
const REMOTE_GUARD_MS = 300;
const REMOTE_ACK_TIMEOUT_MS = 1_500;
const SNAPSHOT_TIMEOUT_MS = 700;
const WS_OPEN = 1;
/** Host keeps at most this many pending listener suggestions (oldest dropped). */
const MAX_PENDING_SUGGESTIONS = 10;
/** Overall deadline for suggestTrack's optional oembed/watch metadata lookup. */
const SUGGEST_META_TIMEOUT_MS = 6_000;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isLocalDevOrigin(raw: string): boolean {
  return /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/?$/i.test(raw.trim());
}

function normalizeOrigin(raw: string): string | null {
  return validateRelayOrigin(raw, isLocalDevOrigin(raw));
}

/**
 * Extracts an 11-char YouTube video id from raw listener input: a bare id,
 * a music.youtube.com / youtube.com watch URL, or a youtu.be short link.
 */
function extractVideoId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!text) return null;
  if (isValidVideoId(text)) return text;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase().replace(/^www\./, '');
  if (host === 'youtu.be') {
    const id = (url.pathname.slice(1).split('/')[0] ?? '').trim();
    return isValidVideoId(id) ? id : null;
  }
  if (
    host === 'music.youtube.com' ||
    host === 'youtube.com' ||
    host === 'm.youtube.com'
  ) {
    const v = (url.searchParams.get('v') ?? '').trim();
    if (isValidVideoId(v)) return v;
    const parts = url.pathname.split('/').filter(Boolean);
    const kind = parts[0] ?? '';
    const candidate = (parts[1] ?? '').trim();
    if (
      (kind === 'shorts' || kind === 'embed' || kind === 'live') &&
      isValidVideoId(candidate)
    ) {
      return candidate;
    }
  }
  return null;
}

async function readResponseError(res: Response): Promise<string> {
  try {
    const text = await res.text();
    if (!text) return '';
    try {
      const parsed: unknown = JSON.parse(text);
      if (isRecord(parsed) && typeof parsed.error === 'string') {
        return ` (${parsed.error})`;
      }
    } catch {
      // Not JSON; include a short text snippet.
    }
    const trimmed = text.trim();
    return trimmed.length > 0 ? ` (${trimmed.slice(0, 120)})` : '';
  } catch {
    return '';
  }
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  controllers: Set<AbortController>,
): Promise<Response> {
  const controller = new AbortController();
  let released = false;
  // Release on the deadline path too, so an aborted request does not keep its
  // controller tracked in the set until engine stop.
  const timer = setTimeout(() => {
    controller.abort();
    released = true;
    controllers.delete(controller);
  }, timeoutMs);
  controllers.add(controller);
  const release = (): void => {
    if (released) return;
    released = true;
    clearTimeout(timer);
    controllers.delete(controller);
  };
  try {
    const res = await fetch(url, { ...init, signal: controller.signal });
    if (!res.body) {
      release();
      return res;
    }
    // Keep the abort timer armed until response bodies finish reading so a
    // stalled body cannot hang callers (json/text/error text) indefinitely.
    const keepAlive =
      <T>(read: () => Promise<T>): (() => Promise<T>) =>
      async () => {
        try {
          return await read();
        } finally {
          release();
        }
      };
    res.json = keepAlive(res.json.bind(res));
    res.text = keepAlive(res.text.bind(res));
    return res;
  } catch (err) {
    release();
    throw err;
  }
}

/** Parses a Retry-After header (delta-seconds or HTTP-date), clamped to 10min. */
function retryAfterMs(res: Response): number {
  const header = res.headers.get('retry-after') ?? '';
  const seconds = Number.parseInt(header.trim(), 10);
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.min(seconds, 600) * 1_000;
  }
  const when = Date.parse(header);
  if (Number.isFinite(when)) {
    return Math.min(Math.max(when - Date.now(), 1_000), 600_000);
  }
  return 30_000;
}

/** Fire-and-forget fetch with its own timeout for shutdown-time best effort. */
async function fetchBestEffort(
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<void> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...init, signal: controller.signal });
    res.body?.cancel().catch(() => undefined);
  } finally {
    clearTimeout(timer);
  }
}

function sanitizeSnapshot(raw: unknown): PlayerSnapshot | null {
  if (!isRecord(raw)) return null;
  const videoId =
    typeof raw.videoId === 'string' && raw.videoId.length > 0
      ? raw.videoId
      : null;
  const title =
    typeof raw.title === 'string' && raw.title.length > 0 ? raw.title : null;
  const artist =
    typeof raw.artist === 'string' && raw.artist.length > 0 ? raw.artist : null;
  const duration =
    isFiniteNumber(raw.duration) && raw.duration > 0 ? raw.duration : null;
  const currentTime = isFiniteNumber(raw.currentTime)
    ? Math.max(0, raw.currentTime)
    : 0;
  const playbackRate =
    isFiniteNumber(raw.playbackRate) && raw.playbackRate > 0
      ? raw.playbackRate
      : 1;
  const at = isFiniteNumber(raw.at) ? raw.at : Date.now();
  const snapshot: PlayerSnapshot = {
    videoId,
    title,
    artist,
    duration,
    currentTime,
    paused: raw.paused !== false,
    playbackRate,
    isAd: raw.isAd === true,
    at,
  };
  if (typeof raw.reason === 'string') snapshot.reason = raw.reason;
  return snapshot;
}

const PLAYER_EVENT_TYPES: ReadonlySet<string> = new Set([
  'play',
  'pause',
  'seek',
  'rate',
  'track_change',
  'state',
]);

function parsePlayerEvent(raw: unknown): PlayerEvent | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.type !== 'string' || !PLAYER_EVENT_TYPES.has(raw.type)) {
    return null;
  }
  const snapshot = sanitizeSnapshot(raw.snapshot);
  if (!snapshot) return null;
  return { type: raw.type as PlayerEventType, snapshot };
}

function parseRoomPacket(raw: unknown): RoomStatePacket | null {
  if (!isRecord(raw)) return null;
  if (raw.v !== 1 || !isFiniteNumber(raw.seq)) return null;
  if (typeof raw.room !== 'string' || !isFiniteNumber(raw.server_stamp)) {
    return null;
  }
  if (typeof raw.status !== 'string') return null;
  const packet = raw as unknown as RoomStatePacket;
  if (!isFiniteNumber(packet.pos)) packet.pos = 0;
  if (typeof packet.is_playing !== 'boolean') {
    packet.is_playing = packet.status === 'live';
  }
  return packet;
}

function parseDirectoryPayload(raw: unknown): DirectoryPayload | null {
  if (!isRecord(raw) || raw.v !== 1 || !Array.isArray(raw.rooms)) return null;
  const rooms: DirectoryEntry[] = [];
  for (const item of raw.rooms) {
    if (!isRecord(item)) continue;
    const room = validRoomId(item.room);
    if (!room) continue;
    if (!isValidDirectoryTag(item.tag)) continue;
    if (typeof item.relay_url !== 'string') continue;
    // Directory entries are remote input: validate strictly (no dev loopback).
    const relayUrl = validateRelayOrigin(item.relay_url);
    if (!relayUrl) continue;
    if (!isFiniteNumber(item.started_at)) continue;
    const status: RoomStatus =
      item.status === 'ad_break' || item.status === 'idle'
        ? item.status
        : 'live';
    const entry: DirectoryEntry = {
      room,
      tag: item.tag,
      verified: item.verified === true,
      started_at: item.started_at,
      status,
      now_playing: typeof item.now_playing === 'string' ? item.now_playing : '',
      relay_url: relayUrl,
    };
    if (isFiniteNumber(item.listeners)) {
      entry.listeners = Math.max(0, Math.floor(item.listeners));
    }
    rooms.push(entry);
  }
  return {
    v: 1,
    updated_at: isFiniteNumber(raw.updated_at) ? raw.updated_at : Date.now(),
    rooms,
  };
}

async function fetchDirectoryFromOrigin(
  rawOrigin: unknown,
): Promise<DirectoryFetchResult> {
  const raw = typeof rawOrigin === 'string' ? rawOrigin.trim() : '';
  const origin = normalizeOrigin(raw);
  if (!origin) {
    return {
      ok: false,
      error:
        'Set a relay or directory origin (bare https:// host; http loopback only for dev).',
    };
  }
  const controllers = new Set<AbortController>();
  try {
    const res = await fetchWithTimeout(
      `${origin}/directory.json`,
      { headers: { accept: 'application/json' } },
      8_000,
      controllers,
    );
    if (!res.ok) {
      return {
        ok: false,
        origin,
        error: `Directory request failed: HTTP ${res.status}${await readResponseError(res)}`,
      };
    }
    const payload = parseDirectoryPayload(await res.json());
    if (!payload) {
      return {
        ok: false,
        origin,
        error: 'Directory response was not a valid v1 payload.',
      };
    }
    return { ok: true, origin, payload };
  } catch (err) {
    return {
      ok: false,
      origin,
      error: `Directory request failed: ${errorMessage(err)}`,
    };
  }
}

// ---------------------------------------------------------------------------
// Engine
// ---------------------------------------------------------------------------

class SyncEngine {
  private readonly ctx: BackendContext<StreamSyncConfig>;
  private readonly config: StreamSyncConfig;
  private readonly controllers = new Set<AbortController>();

  private epoch = 0;
  private running = false;
  private mode: StreamSyncMode;
  private room = '';
  private relayOrigin = '';
  private directoryOrigin = '';

  private connected = false;
  private transport: 'none' | 'ws' | 'poll' = 'none';
  private clockSynced = false;
  private clockOffsetMs = 0;
  private rttMs: number | null = null;
  private driftS: number | null = null;
  private manualPause = false;
  private applyingRemote = false;
  private remoteInFlight = 0;
  private remoteGuardUntil = 0;
  private lastSeq = -1;
  private lastPacket: RoomStatePacket | null = null;
  private lastPacketAt: number | null = null;
  private listeners: number | null = null;
  private relayVersion: string | null = null;
  private minPluginVersion: string | null = null;
  private error: string | null = null;

  private snapshot: PlayerSnapshot | null = null;
  private readonly snapshotWaiters = new Map<
    string,
    {
      resolve: (snapshot: PlayerSnapshot | null) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  private readonly pendingRemoteAcks = new Map<
    string,
    { resolve: () => void; timer: ReturnType<typeof setTimeout> }
  >();
  private remoteChain: Promise<void> = Promise.resolve();

  // Drift correction state
  private nudgeStartedAt: number | null = null;
  private rate = 1;

  // Host state
  private relayKey: string | null = null;
  private directoryKeyPromise: Promise<string> | null = null;
  private claimed = false;
  private hasPublished = false;
  private directoryListed = false;
  private hostPublishChain: Promise<void> = Promise.resolve();
  /** Host-wide publish cooldown (set on relay 429, honors Retry-After). */
  private hostPublishBlockedUntil = 0;
  private hostCooldownTimer: ReturnType<typeof setTimeout> | null = null;
  private hostKeepaliveTimer: ReturnType<typeof setInterval> | null = null;
  private hostSeekTimer: ReturnType<typeof setTimeout> | null = null;
  /** Host's own room socket: receives listener track suggestions. */
  private hostWs: WebSocket | null = null;
  private hostWsRetryTimer: ReturnType<typeof setTimeout> | null = null;
  /** Pending listener suggestions (host mode only, oldest first). */
  private suggestions: TrackSuggestion[] = [];

  // Listener state
  private ws: WebSocket | null = null;
  private wsPingTimer: ReturnType<typeof setInterval> | null = null;
  private wsRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private pollInFlight = false;
  private relayWantsPoll = false;
  private readonly listenerId = randomHex(12);
  private lastPingAt: number | null = null;
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private tickInFlight = false;
  private lastLoadVideoId: string | null = null;
  private lastLoadAt = 0;

  private statusTimer: ReturnType<typeof setTimeout> | null = null;
  private lastStatusSentAt = 0;

  constructor(ctx: BackendContext<StreamSyncConfig>, config: StreamSyncConfig) {
    this.ctx = ctx;
    this.config = config;
    this.mode = config.mode;
  }

  start(): void {
    const epoch = ++this.epoch;
    this.mode = this.config.mode;
    this.lastSeq = -1;
    this.lastPacket = null;
    this.lastPacketAt = null;
    this.nudgeStartedAt = null;
    this.rate = 1;
    this.driftS = null;
    this.manualPause = false;
    this.clockSynced = false;
    this.clockOffsetMs = 0;
    this.rttMs = null;
    this.listeners = null;
    this.suggestions = [];

    if (this.mode === 'off') {
      this.running = false;
      this.error = null;
      this.emitStatus(true);
      return;
    }

    const room = validRoomId(this.config.room);
    if (!room) {
      this.fail(
        'Room ID must be 3-32 characters: lowercase letters, digits, _ or -.',
      );
      return;
    }
    const relay = normalizeOrigin(this.config.relay);
    if (!relay) {
      this.fail(
        'Relay must be a bare https:// origin (http://127.0.0.1 / localhost only for local dev).',
      );
      return;
    }
    let directoryRelay = '';
    if (this.config.directoryRelay.trim().length > 0) {
      const parsed = normalizeOrigin(this.config.directoryRelay);
      if (!parsed) {
        this.fail(
          'Directory relay must be a bare https:// origin (or leave it empty).',
        );
        return;
      }
      directoryRelay = parsed;
    }
    if (this.mode === 'host' && this.config.masterSecret.trim().length === 0) {
      this.fail('Host mode needs a master secret.');
      return;
    }

    this.room = room;
    this.relayOrigin = relay;
    this.directoryOrigin = directoryRelay;
    this.running = true;
    this.error = null;
    this.connected = false;
    this.transport = 'none';

    if (this.mode === 'host') {
      this.runHost(epoch).catch(() => {});
    } else {
      this.runListener(epoch);
    }
    this.emitStatus(true);
  }

  stop(signalIdle: boolean): void {
    const wasHostLive = this.mode === 'host' && this.claimed && this.relayKey;
    const idleSnapshot = this.snapshot;

    this.epoch += 1;
    this.running = false;
    this.connected = false;
    this.transport = 'none';
    this.clearHostTimers();
    this.clearListenerResources();
    for (const controller of this.controllers) {
      try {
        controller.abort();
      } catch {
        // Ignore abort errors.
      }
    }
    this.controllers.clear();

    for (const [id, waiter] of this.snapshotWaiters) {
      clearTimeout(waiter.timer);
      waiter.resolve(this.snapshot);
      this.snapshotWaiters.delete(id);
    }
    for (const [id, pending] of this.pendingRemoteAcks) {
      clearTimeout(pending.timer);
      pending.resolve();
      this.pendingRemoteAcks.delete(id);
    }

    if (this.mode === 'listener' && this.rate !== 1) {
      this.rate = 1;
      this.sendRemoteBestEffort([{ type: 'rate', rate: 1 }]);
    }
    if (signalIdle && wasHostLive && this.relayKey) {
      this.publishHostIdleBestEffort(this.relayKey, idleSnapshot).catch(
        () => {},
      );
    }

    if (this.statusTimer) {
      clearTimeout(this.statusTimer);
      this.statusTimer = null;
    }
  }

  handlePlayerEvent(raw: unknown): void {
    if (!this.running) return;
    const event = parsePlayerEvent(raw);
    if (!event) return;
    this.acceptSnapshot(event.snapshot);

    if (this.mode === 'listener') {
      if (!this.isApplyingRemote()) {
        if (event.type === 'play') this.manualPause = false;
        else if (event.type === 'pause') this.manualPause = true;
      }
      this.emitStatus();
      return;
    }

    if (this.mode !== 'host') return;
    if (!this.claimed) {
      this.emitStatus();
      return;
    }
    if (event.type === 'track_change') {
      this.cancelHostSeek();
      this.enqueueHostPublish('track_change', event.snapshot);
    } else if (event.type === 'play') {
      this.cancelHostSeek();
      this.enqueueHostPublish('play', event.snapshot);
    } else if (event.type === 'pause') {
      this.cancelHostSeek();
      this.enqueueHostPublish('pause', event.snapshot);
    } else if (event.type === 'seek') {
      this.scheduleHostSeek();
    } else if (event.type === 'state' && !this.hasPublished) {
      this.enqueueHostPublish('state', event.snapshot);
    }
    this.emitStatus();
  }

  handleSnapshotResponse(requestId: unknown, rawSnapshot: unknown): void {
    if (typeof requestId !== 'string') return;
    const waiter = this.snapshotWaiters.get(requestId);
    if (!waiter) return;
    this.snapshotWaiters.delete(requestId);
    clearTimeout(waiter.timer);
    const snapshot = sanitizeSnapshot(rawSnapshot);
    if (snapshot) this.acceptSnapshot(snapshot);
    waiter.resolve(snapshot ?? this.snapshot);
  }

  handleRemoteAck(requestId: unknown): void {
    if (typeof requestId !== 'string') return;
    const pending = this.pendingRemoteAcks.get(requestId);
    if (!pending) return;
    this.pendingRemoteAcks.delete(requestId);
    clearTimeout(pending.timer);
    this.remoteGuardUntil = Math.max(
      this.remoteGuardUntil,
      Date.now() + REMOTE_GUARD_MS,
    );
    pending.resolve();
    this.emitStatus();
  }

  getStatus(): EngineStatus {
    return {
      pluginVersion: PLUGIN_VERSION,
      running: this.running,
      mode: this.mode,
      room: this.room || this.config.room,
      relay: this.relayOrigin || this.config.relay,
      directoryRelay: this.directoryOrigin || this.config.directoryRelay,
      streamMode: this.config.streamMode,
      listed: this.config.listed,
      tag: this.config.tag,
      allowSuggestions:
        this.mode === 'host'
          ? this.config.allowSuggestions
          : this.lastPacket?.allow_suggestions === true,
      suggestions: this.mode === 'host' ? [...this.suggestions] : [],
      connected: this.connected,
      transport: this.transport,
      clockSynced: this.clockSynced,
      clockOffsetMs: this.clockOffsetMs,
      rttMs: this.rttMs,
      driftS: this.driftS,
      playbackRate: this.snapshot?.playbackRate ?? this.rate,
      manualPause: this.manualPause,
      applyingRemote: this.isApplyingRemote(),
      lastSeq: this.lastSeq,
      lastPacketAt: this.lastPacketAt,
      listeners: this.listeners,
      nowPlaying: this.nowPlayingInfo(),
      relayVersion: this.relayVersion,
      minPluginVersion: this.minPluginVersion,
      error: this.error,
      inviteLink: buildInviteLink(
        this.room || this.config.room,
        this.relayOrigin || this.config.relay,
      ),
    };
  }

  /**
   * Listener-only "Snap back to Host": clears a manual pause and immediately
   * re-applies the latest host packet (bypassing the seq guard so an
   * unchanged packet still forces a load/seek/play correction).
   */
  private forceSnapOnce = false;

  snapToHost(): void {
    if (!this.running || this.mode !== 'listener') return;
    this.manualPause = false;
    const packet = this.lastPacket;
    if (!packet) {
      this.emitStatus();
      return;
    }
    this.forceSnapOnce = true;
    this.resetNudge();
    // Step the seq guard back so applyPacket re-processes this exact packet.
    this.lastSeq = Math.min(this.lastSeq, packet.seq - 1);
    this.applyPacket(packet, this.epoch)
      .finally(() => {
        this.forceSnapOnce = false;
        this.emitStatus();
      })
      .catch(() => {});
  }

  /** Structured Now Playing summary for the panel card. */
  private nowPlayingInfo(): NowPlayingInfo | null {
    if (this.mode === 'host') {
      // Hosts do not receive room packets; mirror the local player instead.
      const snap = this.snapshot;
      if (!snap) return null;
      return {
        videoId: snap.videoId,
        title: snap.title,
        artist: snap.artist,
        pos: this.localPosNow(Date.now()) ?? snap.currentTime,
        duration: snap.duration,
        paused: snap.paused,
        updatedAt: Date.now(),
      };
    }
    const packet = this.lastPacket;
    if (!packet) return null;
    const now = Date.now();
    const paused =
      packet.is_playing === false ||
      packet.status === 'idle' ||
      packet.status === 'ad_break';
    // Report raw host progress: the Stream Mode offset only shifts local
    // playback targets (targetPosFor), not what the UI shows.
    const driftSec = (now + this.clockOffsetMs - packet.server_stamp) / 1_000;
    const livePos = paused ? packet.pos : Math.max(0, packet.pos + driftSec);
    return {
      videoId: packet.video_id,
      title: packet.title,
      artist: packet.artist,
      pos:
        packet.duration_s !== null && packet.duration_s > 0
          ? Math.min(livePos, packet.duration_s)
          : livePos,
      duration: packet.duration_s,
      paused,
      updatedAt: now,
    };
  }

  private fail(message: string): void {
    this.running = false;
    this.connected = false;
    this.error = message;
    this.emitStatus(true);
  }

  private isApplyingRemote(): boolean {
    return (
      this.applyingRemote ||
      this.remoteInFlight > 0 ||
      Date.now() < this.remoteGuardUntil
    );
  }

  private acceptSnapshot(snapshot: PlayerSnapshot): void {
    this.snapshot = snapshot;
    if (snapshot.videoId && snapshot.videoId === this.lastLoadVideoId) {
      this.lastLoadVideoId = null;
    }
  }

  private beginLoadAttempt(videoId: string): boolean {
    const now = Date.now();
    if (this.lastLoadVideoId === videoId && now - this.lastLoadAt < 5_000) {
      return false;
    }
    this.lastLoadVideoId = videoId;
    this.lastLoadAt = now;
    return true;
  }

  private emitStatus(force = false): void {
    const now = Date.now();
    if (!force && now - this.lastStatusSentAt < 100) {
      if (!this.statusTimer) {
        this.statusTimer = setTimeout(() => {
          this.statusTimer = null;
          this.emitStatus(true);
        }, 100);
      }
      return;
    }
    this.lastStatusSentAt = now;
    try {
      this.ctx.ipc.send(IPC.status, this.getStatus());
    } catch {
      // Renderer may be gone during shutdown.
    }
  }

  private requestSnapshot(
    timeoutMs = SNAPSHOT_TIMEOUT_MS,
  ): Promise<PlayerSnapshot | null> {
    if (!this.running) return Promise.resolve(this.snapshot);
    const requestId = randomHex(8);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.snapshotWaiters.delete(requestId);
        resolve(this.snapshot);
      }, timeoutMs);
      this.snapshotWaiters.set(requestId, {
        resolve: (snapshot) => resolve(snapshot ?? this.snapshot),
        timer,
      });
      try {
        this.ctx.ipc.send(IPC.requestSnapshot, requestId);
      } catch {
        clearTimeout(timer);
        this.snapshotWaiters.delete(requestId);
        resolve(this.snapshot);
      }
    });
  }

  private resetNudge(): void {
    this.nudgeStartedAt = null;
    this.rate = 1;
  }

  // -------------------------------------------------------------------------
  // Remote action dispatch (main -> renderer)
  // -------------------------------------------------------------------------

  private targetPosFor(packet: RoomStatePacket, now: number): number {
    const offsetSec = this.config.streamMode ? STREAM_MODE_OFFSET_S : 0;
    const driftSec = (now + this.clockOffsetMs - packet.server_stamp) / 1_000;
    return packet.pos + driftSec + offsetSec;
  }

  private localPosNow(now: number): number | null {
    const snap = this.snapshot;
    if (!snap) return null;
    const elapsed = Math.max(0, (now - snap.at) / 1_000);
    const rate = snap.paused ? 0 : Math.max(0.01, snap.playbackRate);
    const advanced = elapsed * rate;
    return snap.currentTime + advanced;
  }

  private computeDriftActions(
    packet: RoomStatePacket,
    now: number,
  ): RemoteAction[] {
    const localPos = this.localPosNow(now);
    if (localPos === null) return [];
    const target = this.targetPosFor(packet, now);
    const drift = target - localPos;
    this.driftS = drift;
    return this.correctDrift(drift, target, now);
  }

  /** Three-tier drift hysteresis (mirrors bridge/src/index.ts). */
  private correctDrift(
    drift: number,
    target: number,
    now: number,
  ): RemoteAction[] {
    const actions: RemoteAction[] = [];
    const abs = Math.abs(drift);

    if (this.nudgeStartedAt !== null && abs <= DRIFT_SYNCED_S) {
      this.rate = 1;
      this.nudgeStartedAt = null;
      actions.push({ type: 'rate', rate: 1 });
      return actions;
    }

    if (abs < DRIFT_IGNORE_S && this.nudgeStartedAt === null) {
      return actions;
    }

    if (abs > DRIFT_HARD_SEEK_S) {
      this.rate = 1;
      this.nudgeStartedAt = null;
      actions.push(
        { type: 'seek', seconds: Math.max(0, target) },
        { type: 'rate', rate: 1 },
      );
      return actions;
    }

    if (this.nudgeStartedAt === null) this.nudgeStartedAt = now;
    if (abs <= DRIFT_SYNCED_S || now - this.nudgeStartedAt > NUDGE_CAP_MS) {
      this.rate = 1;
      this.nudgeStartedAt = null;
      actions.push({ type: 'rate', rate: 1 });
      return actions;
    }

    const wanted = drift > 0 ? 1.05 : 0.95;
    if (wanted !== this.rate) {
      this.rate = wanted;
      actions.push({ type: 'rate', rate: wanted });
    }
    return actions;
  }

  private sendRemoteBestEffort(actions: RemoteAction[]): void {
    if (actions.length === 0) return;
    try {
      const payload: ApplyRemotePayload = {
        requestId: randomHex(8),
        actions,
      };
      this.ctx.ipc.send(IPC.applyRemote, payload);
    } catch {
      // Renderer may already be gone.
    }
  }

  private dispatchRemote(
    actions: RemoteAction[],
    epoch: number,
  ): Promise<void> {
    if (actions.length === 0 || epoch !== this.epoch || !this.running) {
      return Promise.resolve();
    }
    this.remoteChain = this.remoteChain
      .then(() => this.runRemoteDispatch(actions, epoch))
      .catch((err: unknown) => {
        if (epoch === this.epoch) {
          this.error = `Remote action failed: ${errorMessage(err)}`;
          this.emitStatus(true);
        }
      });
    return this.remoteChain;
  }

  private async runRemoteDispatch(
    actions: RemoteAction[],
    epoch: number,
  ): Promise<void> {
    if (epoch !== this.epoch || !this.running) return;
    this.remoteInFlight += 1;
    this.applyingRemote = true;
    this.remoteGuardUntil = Math.max(
      this.remoteGuardUntil,
      Date.now() + REMOTE_GUARD_MS,
    );
    const requestId = randomHex(8);
    try {
      await new Promise<void>((resolve) => {
        if (epoch !== this.epoch || !this.running) {
          resolve();
          return;
        }
        const timer = setTimeout(() => {
          this.pendingRemoteAcks.delete(requestId);
          resolve();
        }, REMOTE_ACK_TIMEOUT_MS);
        this.pendingRemoteAcks.set(requestId, {
          resolve: () => resolve(),
          timer,
        });
        try {
          const payload: ApplyRemotePayload = { requestId, actions };
          this.ctx.ipc.send(IPC.applyRemote, payload);
        } catch (err) {
          clearTimeout(timer);
          this.pendingRemoteAcks.delete(requestId);
          this.error = `Could not dispatch remote action: ${errorMessage(err)}`;
          resolve();
        }
      });
    } finally {
      this.remoteInFlight = Math.max(0, this.remoteInFlight - 1);
      if (this.remoteInFlight === 0) {
        this.applyingRemote = false;
        this.remoteGuardUntil = Math.max(
          this.remoteGuardUntil,
          Date.now() + REMOTE_GUARD_MS,
        );
      }
      this.emitStatus();
    }
  }

  // -------------------------------------------------------------------------
  // Host mode
  // -------------------------------------------------------------------------

  private async runHost(epoch: number): Promise<void> {
    try {
      const relayKey = await deriveRelayKey(this.config.masterSecret);
      if (epoch !== this.epoch) return;
      this.relayKey = relayKey;
      this.directoryKeyPromise = deriveDirectoryKey(this.config.masterSecret);
      const hostKeyHash = await sha256OfKey(relayKey);
      if (epoch !== this.epoch) return;

      // Try publishing state before claiming. A 2xx proves the room is
      // already claimed by our key, so we can skip POST /claim entirely —
      // claims are rate-limited (3/hour/IP), and burning a slot on every
      // Host switch would lock us out after a few toggles. Only an unclaimed
      // room (404) falls through to /claim; 403 means another key holds it.
      const snapshot = this.snapshot ?? (await this.requestSnapshot(1_200));
      if (epoch !== this.epoch) return;
      if (snapshot) {
        const { res, packet } = await this.postRoomState(
          this.hostStateBody(snapshot),
        );
        if (epoch !== this.epoch) return;
        if (res.ok) {
          await this.adoptHostRoom(epoch, snapshot, packet);
          return;
        }
        if (res.status === 403) {
          throw new Error('Room is already claimed by a different host key.');
        }
        if (res.status !== 404) {
          throw new Error(
            `Room state publish failed: HTTP ${res.status}${await readResponseError(res)}`,
          );
        }
      }

      const res = await fetchWithTimeout(
        `${this.relayOrigin}/rooms/${this.room}/claim`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ host_key_sha256: hostKeyHash }),
        },
        10_000,
        this.controllers,
      );
      if (epoch !== this.epoch) return;
      if (res.status === 409) {
        // The claim may have been released or replaced between our state
        // attempt and the claim call. Retry /state once with our key — it is
        // cheap and does not touch the claim rate limit.
        if (snapshot) {
          const retry = await this.postRoomState(this.hostStateBody(snapshot));
          if (epoch !== this.epoch) return;
          if (retry.res.ok) {
            await this.adoptHostRoom(epoch, snapshot, retry.packet);
            return;
          }
        }
        throw new Error('Room is already claimed by a different host key.');
      }
      if (!res.ok) {
        throw new Error(
          `Room claim failed: HTTP ${res.status}${await readResponseError(res)}`,
        );
      }
      // Drain the unread body so fetchWithTimeout releases its controller
      // instead of retaining it until engine stop.
      await res.text().catch(() => undefined);
      // Draining the body above yields to the event loop; the engine may have
      // stopped or been restarted meanwhile, so re-check before starting the
      // host session under a stale epoch.
      if (epoch !== this.epoch || !this.running) return;

      this.beginHostSession(epoch);

      const latest = this.snapshot ?? (await this.requestSnapshot(1_200));
      if (epoch !== this.epoch) return;
      if (latest) {
        this.enqueueHostPublish('track_change', latest);
      }
    } catch (err) {
      if (epoch !== this.epoch) return;
      this.fail(`Host relay error: ${errorMessage(err)}`);
    }
  }

  private beginHostSession(epoch: number): void {
    this.claimed = true;
    this.connected = true;
    this.error = null;
    this.hostKeepaliveTimer = setInterval(() => {
      this.hostKeepalive(epoch).catch(() => {});
    }, HOST_KEEPALIVE_MS);
    this.connectHostWs(epoch);
    this.emitStatus(true);
  }

  /**
   * Completes host startup after a successful state publish proved the room
   * is already claimed by our key, so no /claim call was needed.
   */
  private async adoptHostRoom(
    epoch: number,
    snapshot: PlayerSnapshot,
    packet: RoomStatePacket | null,
  ): Promise<void> {
    this.beginHostSession(epoch);
    this.hasPublished = true;
    if (packet) {
      this.relayVersion = packet.relay_version ?? null;
      this.minPluginVersion = packet.min_plugin_version ?? null;
    }
    await this.checkinExternalDirectory(
      this.roomStatusFor(snapshot),
      snapshot,
      packet,
      epoch,
    );
  }

  private async hostKeepalive(epoch: number): Promise<void> {
    if (epoch !== this.epoch || !this.running || !this.claimed) return;
    await this.requestSnapshot(800);
    if (epoch !== this.epoch || !this.claimed) return;
    this.enqueueHostPublish('keepalive');
  }

  private cancelHostSeek(): void {
    if (this.hostSeekTimer) {
      clearTimeout(this.hostSeekTimer);
      this.hostSeekTimer = null;
    }
  }

  private scheduleHostSeek(): void {
    this.cancelHostSeek();
    const epoch = this.epoch;
    // Seek events are debounced 250ms just like the Phase 1 bridge.
    this.hostSeekTimer = setTimeout(() => {
      this.hostSeekTimer = null;
      if (epoch !== this.epoch || !this.running || !this.claimed) return;
      this.enqueueHostPublish('seek');
    }, 250);
  }

  private enqueueHostPublish(
    reason: PublishReason,
    overrideSnapshot?: PlayerSnapshot,
  ): void {
    if (!this.running || !this.claimed) return;
    if (Date.now() < this.hostPublishBlockedUntil) {
      // Rate-limited: drop this publish — the trailing cooldown publish sends
      // the newest state once the relay allows again.
      return;
    }
    const epoch = this.epoch;
    this.hostPublishChain = this.hostPublishChain
      .then(async () => {
        if (epoch !== this.epoch || !this.running || !this.claimed) return;
        if (Date.now() < this.hostPublishBlockedUntil) return;
        const snapshot =
          overrideSnapshot ??
          this.snapshot ??
          (await this.requestSnapshot(SNAPSHOT_TIMEOUT_MS));
        if (!snapshot || epoch !== this.epoch) return;
        if (Date.now() < this.hostPublishBlockedUntil) return;
        await this.publishHostState(reason, snapshot, epoch);
      })
      .catch((err: unknown) => {
        if (epoch === this.epoch) {
          this.error = `Publish failed: ${errorMessage(err)}`;
          this.emitStatus(true);
        }
      });
  }

  private roomStatusFor(snapshot: PlayerSnapshot): RoomStatus {
    if (snapshot.isAd) return 'ad_break';
    if (snapshot.videoId || snapshot.title) return 'live';
    return 'idle';
  }

  private hostStateBody(snapshot: PlayerSnapshot): HostStatePublish {
    return {
      status: this.roomStatusFor(snapshot),
      video_id: snapshot.videoId,
      artist: snapshot.artist,
      title: snapshot.title,
      duration_s: snapshot.duration,
      pos: Math.max(0, snapshot.currentTime),
      is_playing: !snapshot.paused,
      listed: this.config.listed,
      tag: this.config.tag,
      allow_suggestions: this.config.allowSuggestions,
    };
  }

  /** POST /rooms/:room/state with the relay key; parses the packet on 2xx. */
  private async postRoomState(
    body: HostStatePublish,
  ): Promise<{ res: Response; packet: RoomStatePacket | null }> {
    if (!this.relayKey) throw new Error('Host relay key is not available.');
    const res = await fetchWithTimeout(
      `${this.relayOrigin}/rooms/${this.room}/state`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'authorization': `Bearer ${this.relayKey}`,
        },
        body: JSON.stringify(body),
      },
      10_000,
      this.controllers,
    );
    const rawBody: unknown = res.ok ? await res.json().catch(() => null) : null;
    if (isRecord(rawBody) && isFiniteNumber(rawBody.listeners)) {
      this.listeners = rawBody.listeners;
    }
    const packet = parseRoomPacket(rawBody);
    return { res, packet };
  }

  private async publishHostState(
    _reason: PublishReason,
    snapshot: PlayerSnapshot,
    epoch: number,
  ): Promise<void> {
    if (!this.relayKey || epoch !== this.epoch) return;
    const status = this.roomStatusFor(snapshot);
    const { res, packet } = await this.postRoomState(
      this.hostStateBody(snapshot),
    );
    if (epoch !== this.epoch) return;
    if (res.status === 429) {
      this.error = 'Relay rate-limited (429) — backing off.';
      this.startHostPublishCooldown(res, epoch);
      this.emitStatus(true);
      return;
    }
    if (!res.ok) {
      throw new Error(
        `Publish failed: HTTP ${res.status}${await readResponseError(res)}`,
      );
    }
    if (packet) {
      this.relayVersion = packet.relay_version ?? null;
      this.minPluginVersion = packet.min_plugin_version ?? null;
    }
    this.hasPublished = true;
    this.connected = true;
    this.error = null;
    this.emitStatus();

    if (epoch !== this.epoch || !this.claimed) return;
    await this.checkinExternalDirectory(status, snapshot, packet, epoch);
  }

  /** Enforces a host-wide publish cooldown after a relay 429. */
  private startHostPublishCooldown(res: Response, epoch: number): void {
    const waitMs = retryAfterMs(res);
    this.hostPublishBlockedUntil = Date.now() + waitMs;
    if (this.hostCooldownTimer) clearTimeout(this.hostCooldownTimer);
    this.hostCooldownTimer = setTimeout(() => {
      this.hostCooldownTimer = null;
      this.hostPublishBlockedUntil = 0;
      if (epoch !== this.epoch || !this.running || !this.claimed) return;
      // One trailing publish so only the newest state is sent. Fetch a fresh
      // snapshot rather than reusing a possibly stale cached one, and skip
      // the publish entirely when no fresh snapshot is available.
      (async () => {
        const fresh = await this.requestSnapshot(SNAPSHOT_TIMEOUT_MS);
        if (epoch !== this.epoch || !this.running || !this.claimed) return;
        if (fresh !== null) this.enqueueHostPublish('state', fresh);
      })().catch(() => {});
    }, waitMs);
  }

  private async checkinExternalDirectory(
    status: RoomStatus,
    snapshot: PlayerSnapshot,
    packet: RoomStatePacket | null,
    epoch: number,
  ): Promise<void> {
    if (
      !this.directoryOrigin ||
      this.directoryOrigin === this.relayOrigin ||
      !this.directoryKeyPromise ||
      !this.config.masterSecret
    ) {
      return;
    }
    const shouldList =
      this.config.listed &&
      status !== 'idle' &&
      isValidDirectoryTag(this.config.tag);
    if (!shouldList && !this.directoryListed) return;
    if (epoch !== this.epoch) return;

    try {
      const directoryKey = await this.directoryKeyPromise;
      if (epoch !== this.epoch) return;
      const nowPlaying = [snapshot.artist, snapshot.title]
        .filter(
          (part): part is string =>
            typeof part === 'string' && part.trim().length > 0,
        )
        .join(' - ');
      const res = await fetchWithTimeout(
        `${this.directoryOrigin}/directory/checkin`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'authorization': `Bearer ${directoryKey}`,
          },
          body: JSON.stringify({
            room: this.room,
            tag: this.config.tag,
            relay_url: this.relayOrigin,
            started_at: packet?.started_at ?? Date.now(),
            status: shouldList ? status : 'idle',
            now_playing: nowPlaying,
          }),
        },
        10_000,
        this.controllers,
      );
      // Drain the unread body so fetchWithTimeout releases its controller
      // instead of retaining it until engine stop.
      await res.text().catch(() => undefined);
      if (epoch !== this.epoch) return;
      if (res.ok) {
        this.directoryListed = shouldList;
      }
    } catch {
      // External directory check-in is best-effort.
    }
  }

  private async publishHostIdleBestEffort(
    relayKey: string,
    snapshot: PlayerSnapshot | null,
  ): Promise<void> {
    // Runs during stop() after engine controllers are cleared, so these use
    // fetchBestEffort with their own independent timeouts.
    try {
      await fetchBestEffort(
        `${this.relayOrigin}/rooms/${this.room}/state`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'authorization': `Bearer ${relayKey}`,
          },
          body: JSON.stringify({
            status: 'idle',
            video_id: snapshot?.videoId ?? null,
            artist: snapshot?.artist ?? null,
            title: snapshot?.title ?? null,
            duration_s: snapshot?.duration ?? null,
            pos: snapshot?.currentTime ?? 0,
            is_playing: false,
            listed: false,
          }),
        },
        8_000,
      );
    } catch {
      // Best-effort graceful host shutdown.
    }
    if (
      this.directoryOrigin &&
      this.directoryOrigin !== this.relayOrigin &&
      this.directoryKeyPromise
    ) {
      try {
        const directoryKey = await this.directoryKeyPromise;
        await fetchBestEffort(
          `${this.directoryOrigin}/directory/checkin`,
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'authorization': `Bearer ${directoryKey}`,
            },
            body: JSON.stringify({
              room: this.room,
              tag: this.config.tag,
              relay_url: this.relayOrigin,
              status: 'idle',
            }),
          },
          8_000,
        );
      } catch {
        // Best-effort directory delist.
      }
    }
  }

  private clearHostTimers(): void {
    if (this.hostKeepaliveTimer) {
      clearInterval(this.hostKeepaliveTimer);
      this.hostKeepaliveTimer = null;
    }
    if (this.hostCooldownTimer) {
      clearTimeout(this.hostCooldownTimer);
      this.hostCooldownTimer = null;
    }
    this.hostPublishBlockedUntil = 0;
    this.cancelHostSeek();
    this.closeHostWs();
  }

  private closeHostWs(): void {
    if (this.hostWsRetryTimer) {
      clearTimeout(this.hostWsRetryTimer);
      this.hostWsRetryTimer = null;
    }
    if (this.hostWs) {
      const ws = this.hostWs;
      this.hostWs = null;
      try {
        ws.close();
      } catch {
        // Ignore close failures.
      }
    }
  }

  // -------------------------------------------------------------------------
  // Host mode: suggestion socket (listener -> host track suggestions)
  // -------------------------------------------------------------------------

  /**
   * Opens the host's own room WebSocket so the relay can forward listener
   * track suggestions directly to this engine. The socket authenticates with
   * a hello carrying the relay key; state publishing stays on HTTP POST, so
   * this socket is purely best-effort and reconnects on close while live.
   */
  private connectHostWs(epoch: number): void {
    if (
      epoch !== this.epoch ||
      !this.running ||
      this.mode !== 'host' ||
      !this.claimed ||
      !this.relayKey
    ) {
      return;
    }
    let ws: WebSocket;
    try {
      ws = new WebSocket(roomWsUrl(this.relayOrigin, this.room));
    } catch {
      this.scheduleHostWsReconnect(epoch);
      return;
    }
    this.hostWs = ws;

    ws.addEventListener('open', () => {
      if (epoch !== this.epoch || this.hostWs !== ws) {
        try {
          ws.close();
        } catch {
          // Ignore.
        }
        return;
      }
      if (!this.relayKey) return;
      try {
        ws.send(
          JSON.stringify({ type: 'hello', role: 'host', key: this.relayKey }),
        );
      } catch {
        // Socket died mid-handshake; the close handler will retry.
      }
    });

    ws.addEventListener('message', (event: MessageEvent) => {
      if (epoch !== this.epoch || this.hostWs !== ws) return;
      const data = typeof event.data === 'string' ? event.data : '';
      if (!data) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(data);
      } catch {
        return;
      }
      if (!isRecord(parsed)) return;
      if (parsed.type === 'hello_ok') {
        if (isFiniteNumber(parsed.listeners)) {
          this.listeners = parsed.listeners;
          this.emitStatus();
        }
        return;
      }
      if (parsed.type !== 'suggestion') return;
      const id = parsed.id;
      const videoId = parsed.video_id;
      if (typeof id !== 'string' || !isValidVideoId(videoId)) return;
      const title =
        typeof parsed.title === 'string' && parsed.title.trim().length > 0
          ? parsed.title.trim()
          : null;
      const receivedAt = isFiniteNumber(parsed.received_at)
        ? parsed.received_at
        : Date.now();
      const sender =
        typeof parsed.sender === 'string' && parsed.sender.trim().length > 0
          ? parsed.sender.trim()
          : 'Listener';
      this.suggestions.push({ id, videoId, title, sender, receivedAt });
      while (this.suggestions.length > MAX_PENDING_SUGGESTIONS) {
        this.suggestions.shift();
      }
      this.emitStatus(true);
    });

    ws.addEventListener('close', () => {
      if (this.hostWs !== ws) return;
      this.hostWs = null;
      this.scheduleHostWsReconnect(epoch);
    });
  }

  private scheduleHostWsReconnect(epoch: number, delayMs = WS_RETRY_MS): void {
    if (
      epoch !== this.epoch ||
      !this.running ||
      this.mode !== 'host' ||
      !this.claimed
    ) {
      return;
    }
    if (this.hostWsRetryTimer) clearTimeout(this.hostWsRetryTimer);
    this.hostWsRetryTimer = setTimeout(() => {
      this.hostWsRetryTimer = null;
      if (this.hostWs) return;
      this.connectHostWs(epoch);
    }, delayMs);
  }

  /**
   * Listener "Suggest a Track": accepts a YouTube Music URL or bare 11-char
   * video id and sends it over the room socket. The relay validates,
   * rate-limits and forwards to the host only.
   */
  async suggestTrack(raw: unknown): Promise<{ ok: boolean; error?: string }> {
    if (!this.running || this.mode !== 'listener') {
      return {
        ok: false,
        error: 'Suggestions are only available in Listener mode.',
      };
    }
    const ws = this.ws;
    if (!ws || ws.readyState !== WS_OPEN) {
      return { ok: false, error: 'Not connected to the relay yet.' };
    }
    const payload = isRecord(raw) ? raw : { input: raw };
    const videoId = extractVideoId(payload.input ?? raw);
    if (!videoId) {
      return {
        ok: false,
        error: 'Enter a YouTube Music link or an 11-character video ID.',
      };
    }
    const rawSender =
      typeof payload.sender === 'string'
        ? payload.sender.trim()
        : this.config.displayName.trim();
    const displayName = rawSender.slice(0, 24);
    let title: string | undefined;
    // Bound the optional metadata lookup with one shared deadline so a slow
    // oembed/watch fetch cannot stall the suggestion indefinitely.
    const metaController = new AbortController();
    const metaTimer = setTimeout(
      () => metaController.abort(),
      SUGGEST_META_TIMEOUT_MS,
    );
    try {
      const watchUrl = `https://www.youtube.com/watch?v=${videoId}`;
      const res = await fetch(
        `https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(watchUrl)}`,
        { signal: metaController.signal },
      );
      if (res.ok) {
        const meta = (await res.json()) as {
          title?: unknown;
          author_name?: unknown;
        };
        if (typeof meta.title === 'string' && meta.title.trim().length > 0) {
          const songTitle = meta.title.trim();
          const author =
            typeof meta.author_name === 'string'
              ? meta.author_name.replace(/\s*-\s*Topic$/i, '').trim()
              : '';
          title = (
            author.length > 0 ? `${songTitle} — ${author}` : songTitle
          ).slice(0, 120);
        }
      }
      if (!title) {
        const pageRes = await fetch(watchUrl, {
          signal: metaController.signal,
        });
        if (pageRes.ok) {
          const html = await pageRes.text();
          const m = /<title>([^<]+)<\/title>/i.exec(html);
          if (m?.[1]) {
            const cleaned = m[1].replace(/\s*-\s*YouTube\s*$/i, '').trim();
            if (cleaned.length > 0 && cleaned.toLowerCase() !== 'youtube') {
              title = cleaned.slice(0, 120);
            }
          }
        }
      }
    } catch {
      // Optional metadata lookup; fall back to videoId if unavailable.
    } finally {
      clearTimeout(metaTimer);
    }
    // The socket may have closed or been replaced during the metadata lookup.
    if (this.ws !== ws || ws.readyState !== WS_OPEN) {
      return {
        ok: false,
        error: 'Relay connection closed while fetching track info.',
      };
    }
    try {
      ws.send(
        JSON.stringify({
          type: 'suggest',
          video_id: videoId,
          ...(title ? { title } : {}),
          ...(displayName.length > 0 ? { sender: displayName } : {}),
        }),
      );
    } catch {
      return { ok: false, error: 'Could not send the suggestion.' };
    }
    return { ok: true };
  }

  /**
   * Host resolves a pending suggestion: dismiss it, or load and play it now.
   * Playing reuses the normal remote-action path so the renderer loads the
   * track and the host publishes the new state like any other change.
   */
  resolveSuggestion(raw: unknown): { ok: boolean; error?: string } {
    if (!this.running || this.mode !== 'host') {
      return {
        ok: false,
        error: 'Suggestions can only be resolved in Host mode.',
      };
    }
    if (!isRecord(raw) || typeof raw.id !== 'string') {
      return { ok: false, error: 'Invalid suggestion payload.' };
    }
    const action = raw.action;
    if (action !== 'play' && action !== 'dismiss') {
      return { ok: false, error: 'Invalid suggestion action.' };
    }
    const index = this.suggestions.findIndex((s) => s.id === raw.id);
    if (index === -1) {
      return { ok: false, error: 'That suggestion is no longer pending.' };
    }
    const [suggestion] = this.suggestions.splice(index, 1);
    this.emitStatus(true);
    if (action === 'play' && suggestion) {
      const ep = this.epoch;
      const suggestedVideoId = suggestion.videoId;
      this.dispatchRemote(
        [
          { type: 'load', videoId: suggestion.videoId, startSeconds: 0 },
          { type: 'rate', rate: 1 },
          { type: 'play' },
        ],
        ep,
      )
        .then(async () => {
          await new Promise((r) => setTimeout(r, 700));
          if (ep !== this.epoch || !this.running) return;
          const snapshot = await this.requestSnapshot(500);
          this.emitStatus(true);
          // The renderer may drop player events while applying the remote
          // action, so publish only once the snapshot confirms the suggested
          // track is actually loaded and playing in this session.
          if (
            !snapshot ||
            ep !== this.epoch ||
            snapshot.videoId !== suggestedVideoId ||
            snapshot.paused
          ) {
            return;
          }
          this.enqueueHostPublish('track_change', snapshot);
        })
        .catch(() => {});
    }
    return { ok: true };
  }

  // -------------------------------------------------------------------------
  // Listener mode: WebSocket + 3s polling fallback, RTT sync, drift control
  // -------------------------------------------------------------------------

  private runListener(epoch: number): void {
    this.connectRelayWs(epoch);
    this.tickTimer = setInterval(() => {
      this.listenerTick(epoch).catch(() => {});
    }, 1_000);
    // Pull the current state immediately; the relay does not replay the last
    // packet on WebSocket connect.
    this.pollOnce(epoch).catch(() => {});
    this.emitStatus(true);
  }

  private scheduleWsReconnect(epoch: number, delayMs = WS_RETRY_MS): void {
    if (epoch !== this.epoch || !this.running || this.mode !== 'listener') {
      return;
    }
    if (this.relayWantsPoll) return;
    if (this.wsRetryTimer) clearTimeout(this.wsRetryTimer);
    this.wsRetryTimer = setTimeout(() => {
      this.wsRetryTimer = null;
      if (epoch !== this.epoch || !this.running || this.mode !== 'listener') {
        return;
      }
      if (this.relayWantsPoll || this.ws) return;
      this.connectRelayWs(epoch);
    }, delayMs);
  }

  private connectRelayWs(epoch: number): void {
    if (epoch !== this.epoch || !this.running || this.mode !== 'listener') {
      return;
    }
    let ws: WebSocket;
    try {
      ws = new WebSocket(roomWsUrl(this.relayOrigin, this.room));
    } catch (err) {
      this.error = `WebSocket unavailable (${errorMessage(err)}); polling every 3s.`;
      this.transport = 'poll';
      this.startPolling(epoch);
      this.scheduleWsReconnect(epoch);
      this.emitStatus(true);
      return;
    }
    this.ws = ws;

    ws.addEventListener('open', () => {
      if (epoch !== this.epoch || this.ws !== ws) {
        try {
          ws.close();
        } catch {
          // Ignore.
        }
        return;
      }
      this.connected = true;
      this.transport = 'ws';
      this.error = null;
      this.stopPolling();
      if (this.wsRetryTimer) {
        clearTimeout(this.wsRetryTimer);
        this.wsRetryTimer = null;
      }
      this.sendWsPing(ws);
      if (this.wsPingTimer) clearInterval(this.wsPingTimer);
      // Clock-offset refresh on join and every 5 minutes (RTT ping/pong).
      this.wsPingTimer = setInterval(() => {
        if (this.ws === ws) this.sendWsPing(ws);
      }, CLOCK_PING_INTERVAL_MS);
      this.emitStatus(true);
    });

    ws.addEventListener('message', (event: MessageEvent) => {
      if (epoch !== this.epoch || this.ws !== ws) return;
      const data = typeof event.data === 'string' ? event.data : '';
      if (!data) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(data);
      } catch {
        return;
      }
      if (!isRecord(parsed)) return;
      if (
        parsed.type === 'pong' &&
        typeof parsed.t0 === 'number' &&
        typeof parsed.server_stamp === 'number'
      ) {
        const now = Date.now();
        const rtt = Math.max(0, now - parsed.t0);
        this.rttMs = rtt;
        const halfRtt = rtt / 2;
        this.clockOffsetMs = parsed.server_stamp - (parsed.t0 + halfRtt);
        this.clockSynced = true;
        this.emitStatus();
        if (
          this.lastPacket &&
          this.lastPacket.status === 'live' &&
          this.lastPacket.is_playing === true &&
          !this.manualPause
        ) {
          const actions = this.computeDriftActions(this.lastPacket, now);
          if (actions.length > 0)
            this.dispatchRemote(actions, epoch).catch(() => {});
        }
        return;
      }
      const packet = parseRoomPacket(parsed);
      if (!packet || packet.room !== this.room) return;
      this.applyPacket(packet, epoch).catch(() => {});
    });

    ws.addEventListener('error', () => {
      if (epoch !== this.epoch || this.ws !== ws) return;
      this.error = 'Relay WebSocket error — using 3s polling fallback.';
      this.emitStatus();
      if (ws.readyState !== 2 && ws.readyState !== 3) {
        this.startPolling(epoch);
      }
    });

    ws.addEventListener('close', () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.clearWsPing();
      this.connected = false;
      if (epoch !== this.epoch || !this.running || this.mode !== 'listener') {
        return;
      }
      this.transport = 'poll';
      this.error = this.error ?? 'Relay WebSocket closed — polling every 3s.';
      this.startPolling(epoch);
      if (!this.relayWantsPoll) this.scheduleWsReconnect(epoch);
      this.emitStatus(true);
    });
  }

  private sendWsPing(ws: WebSocket): void {
    if (ws.readyState !== WS_OPEN) return;
    try {
      ws.send(JSON.stringify({ type: 'ping', t0: Date.now() }));
    } catch {
      // Socket is closing; close handler will fall back to polling.
    }
  }

  private clearWsPing(): void {
    if (this.wsPingTimer) {
      clearInterval(this.wsPingTimer);
      this.wsPingTimer = null;
    }
  }

  private startPolling(epoch: number): void {
    if (epoch !== this.epoch || !this.running || this.mode !== 'listener') {
      return;
    }
    if (this.pollTimer) return;
    this.transport = 'poll';
    this.pollTimer = setInterval(() => {
      this.pollOnce(epoch).catch(() => {});
    }, POLL_INTERVAL_MS);
    this.pollOnce(epoch).catch(() => {});
  }

  private stopPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private async pollOnce(epoch: number): Promise<void> {
    if (epoch !== this.epoch || !this.running || this.mode !== 'listener') {
      return;
    }
    if (this.pollInFlight) return;
    this.pollInFlight = true;
    try {
      if (this.ws && this.ws.readyState === WS_OPEN && !this.relayWantsPoll) {
        // WebSocket is healthy; polling is only needed while connecting or
        // after the relay requests poll mode.
        const pollTimerActive = this.pollTimer !== null;
        if (pollTimerActive) return;
      }

      const now = Date.now();
      if (
        this.lastPingAt === null ||
        now - this.lastPingAt >= POLL_PING_INTERVAL_MS
      ) {
        this.lastPingAt = now;
        try {
          const pingRes = await fetchWithTimeout(
            `${this.relayOrigin}/rooms/${this.room}/ping`,
            {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ listener_id: this.listenerId }),
            },
            5_000,
            this.controllers,
          );
          if (pingRes.ok) {
            const body: unknown = await pingRes.json().catch(() => null);
            if (isRecord(body) && isFiniteNumber(body.listeners)) {
              this.listeners = body.listeners;
              this.emitStatus();
            }
          }
        } catch {
          // Presence beacon is best-effort.
        }
      }
      if (epoch !== this.epoch) return;

      const t0 = Date.now();
      let res: Response;
      try {
        res = await fetchWithTimeout(
          stateJsonUrl(this.relayOrigin, this.room),
          { headers: { accept: 'application/json' } },
          5_000,
          this.controllers,
        );
      } catch (err) {
        if (epoch !== this.epoch) return;
        this.connected = false;
        if (this.transport === 'poll') {
          this.error = `Poll failed: ${errorMessage(err)}`;
          this.emitStatus();
        }
        return;
      }
      const t1 = Date.now();
      if (epoch !== this.epoch) return;
      if (!res.ok) {
        this.connected = false;
        this.error = `State fetch failed: HTTP ${res.status}${await readResponseError(res)}`;
        this.emitStatus();
        return;
      }
      this.connected = true;
      if (
        !(this.ws && this.ws.readyState === WS_OPEN && !this.relayWantsPoll)
      ) {
        this.transport = 'poll';
      }

      if (!this.clockSynced) {
        const dateHeader = res.headers.get('date');
        if (dateHeader) {
          const serverMs = Date.parse(dateHeader);
          if (Number.isFinite(serverMs)) {
            // HTTP-date has one-second resolution; +500ms minimizes the worst
            // case until a WebSocket pong supplies an exact RTT offset.
            const halfRtt = (t0 + t1) / 2;
            this.clockOffsetMs = serverMs + 500 - halfRtt;
            this.rttMs = Math.max(0, t1 - t0);
            this.clockSynced = true;
          }
        }
      }

      let body: unknown;
      try {
        body = await res.json();
      } catch {
        this.error = 'State response was not valid JSON.';
        this.emitStatus();
        return;
      }
      const packet = parseRoomPacket(body);
      if (!packet || packet.room !== this.room) {
        this.error = 'State response was not a valid v1 room packet.';
        this.emitStatus();
        return;
      }
      this.error = null;
      await this.applyPacket(packet, epoch);
    } finally {
      this.pollInFlight = false;
      this.emitStatus();
    }
  }

  private async applyPacket(
    packet: RoomStatePacket,
    epoch: number,
  ): Promise<void> {
    if (epoch !== this.epoch || !this.running || this.mode !== 'listener') {
      return;
    }
    if (packet.seq <= this.lastSeq) return;
    this.lastSeq = packet.seq;
    this.lastPacket = packet;
    this.lastPacketAt = Date.now();
    this.relayVersion = packet.relay_version ?? null;
    this.minPluginVersion = packet.min_plugin_version ?? null;

    if (packet.mode === 'poll') {
      const wasPoll = this.relayWantsPoll;
      this.relayWantsPoll = true;
      if (!wasPoll) {
        const ws = this.ws;
        if (ws) {
          this.ws = null;
          this.clearWsPing();
          try {
            ws.close();
          } catch {
            // Ignore close failures.
          }
        }
        this.startPolling(epoch);
      }
    } else if (packet.mode === 'ws' && this.relayWantsPoll) {
      this.relayWantsPoll = false;
      this.scheduleWsReconnect(epoch, 0);
    }

    await this.requestSnapshot(400);
    // A newer packet may have arrived while the snapshot was in flight; a
    // superseded packet (e.g. a stale idle) must not pause newer playback.
    if (epoch !== this.epoch || this.lastPacket !== packet) return;
    const snap = this.snapshot;

    if (packet.status === 'ad_break' || packet.status === 'idle') {
      this.driftS = null;
      if (!this.manualPause && snap?.paused !== true) {
        await this.dispatchRemote([{ type: 'pause' }], epoch);
      }
      this.emitStatus();
      return;
    }

    const target = this.targetPosFor(packet, Date.now());
    const videoChanged =
      packet.video_id !== null &&
      (snap === null || snap.videoId !== packet.video_id);

    if (packet.is_playing === false) {
      this.driftS = null;
      if (videoChanged && packet.video_id) {
        if (!this.beginLoadAttempt(packet.video_id)) {
          this.emitStatus();
          return;
        }
        this.resetNudge();
        await this.dispatchRemote(
          [
            {
              type: 'load',
              videoId: packet.video_id,
              startSeconds: Math.max(0, packet.pos),
            },
            { type: 'rate', rate: 1 },
            { type: 'pause' },
          ],
          epoch,
        );
      } else if (this.forceSnapOnce && snap?.videoId === packet.video_id) {
        // Snap back to the host position. The host is paused here, so pause
        // local playback too when it is still running; seek-only when both
        // sides are already paused.
        this.forceSnapOnce = false;
        const actions: RemoteAction[] = [
          { type: 'seek', seconds: Math.max(0, packet.pos) },
        ];
        if (snap?.paused !== true) actions.push({ type: 'pause' });
        await this.dispatchRemote(actions, epoch);
      } else if (
        !this.manualPause &&
        packet.video_id !== null &&
        snap?.videoId === packet.video_id &&
        Math.abs(snap.currentTime - packet.pos) > DRIFT_IGNORE_S
      ) {
        // Host seeked while paused: follow the new position. The host is
        // paused here, so pause local playback too when it is still running;
        // seek-only when both sides are already paused.
        const actions: RemoteAction[] = [
          { type: 'seek', seconds: Math.max(0, packet.pos) },
        ];
        if (snap?.paused !== true) actions.push({ type: 'pause' });
        await this.dispatchRemote(actions, epoch);
      } else if (!this.manualPause && snap?.paused !== true) {
        await this.dispatchRemote([{ type: 'pause' }], epoch);
      }
      this.emitStatus();
      return;
    }

    if (this.manualPause) {
      if (videoChanged && packet.video_id) {
        if (!this.beginLoadAttempt(packet.video_id)) {
          this.emitStatus();
          return;
        }
        this.resetNudge();
        await this.dispatchRemote(
          [
            {
              type: 'load',
              videoId: packet.video_id,
              startSeconds: Math.max(0, packet.pos),
            },
            { type: 'rate', rate: 1 },
            { type: 'pause' },
          ],
          epoch,
        );
      }
      this.emitStatus();
      return;
    }

    const actions: RemoteAction[] = [];
    if (videoChanged && packet.video_id) {
      if (!this.beginLoadAttempt(packet.video_id)) {
        this.emitStatus();
        return;
      }
      actions.push({
        type: 'load',
        videoId: packet.video_id,
        startSeconds: Math.max(0, target),
      });
      this.resetNudge();
      actions.push({ type: 'rate', rate: 1 }, { type: 'play' });
    } else {
      if (snap === null || snap.paused !== false) {
        actions.push({ type: 'play' });
      }
      if (this.forceSnapOnce) {
        this.forceSnapOnce = false;
        this.driftS = 0;
        actions.push(
          { type: 'rate', rate: 1 },
          { type: 'play' },
          { type: 'seek', seconds: Math.max(0, target) },
        );
      } else {
        actions.push(...this.computeDriftActions(packet, Date.now()));
      }
    }

    if (actions.length > 0) await this.dispatchRemote(actions, epoch);
    if (epoch !== this.epoch) return;
    this.requestSnapshot(400).catch(() => {});
    this.emitStatus();
  }

  private async listenerTick(epoch: number): Promise<void> {
    if (
      epoch !== this.epoch ||
      !this.running ||
      this.mode !== 'listener' ||
      this.tickInFlight
    ) {
      return;
    }
    this.tickInFlight = true;
    try {
      await this.requestSnapshot(450);
      if (epoch !== this.epoch || !this.running) return;
      const packet = this.lastPacket;
      if (!packet) {
        this.emitStatus();
        return;
      }
      if (packet.status !== 'live' || this.manualPause) {
        this.emitStatus();
        return;
      }
      if (packet.video_id && this.snapshot?.videoId !== packet.video_id) {
        if (!this.beginLoadAttempt(packet.video_id)) {
          this.emitStatus();
          return;
        }
        const target = this.clockSynced
          ? this.targetPosFor(packet, Date.now())
          : packet.pos;
        this.resetNudge();
        const actions: RemoteAction[] = [
          {
            type: 'load',
            videoId: packet.video_id,
            startSeconds: Math.max(0, packet.is_playing ? target : packet.pos),
          },
          { type: 'rate', rate: 1 },
          packet.is_playing === false ? { type: 'pause' } : { type: 'play' },
        ];
        await this.dispatchRemote(actions, epoch);
        this.emitStatus();
        return;
      }
      if (packet.is_playing === false) {
        this.driftS = null;
        if (this.snapshot?.paused !== true) {
          await this.dispatchRemote([{ type: 'pause' }], epoch);
        }
        this.emitStatus();
        return;
      }
      if (!this.clockSynced) {
        this.emitStatus();
        return;
      }
      const actions = this.computeDriftActions(packet, Date.now());
      if (actions.length > 0) await this.dispatchRemote(actions, epoch);
      this.emitStatus();
    } finally {
      this.tickInFlight = false;
    }
  }

  private clearListenerResources(): void {
    if (this.wsRetryTimer) {
      clearTimeout(this.wsRetryTimer);
      this.wsRetryTimer = null;
    }
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
    this.stopPolling();
    this.clearWsPing();
    if (this.ws) {
      const ws = this.ws;
      this.ws = null;
      try {
        ws.close();
      } catch {
        // Ignore close failures.
      }
    }
    this.pollInFlight = false;
    this.tickInFlight = false;
  }
}

// ---------------------------------------------------------------------------
// Backend lifecycle + IPC glue
// ---------------------------------------------------------------------------

let backendContext: BackendContext<StreamSyncConfig> | null = null;
let engine: SyncEngine | null = null;
let activeConfig: StreamSyncConfig = normalizeConfig(defaultConfig);
let eventListenersInstalled = false;

function idleStatus(config: StreamSyncConfig): EngineStatus {
  return {
    pluginVersion: PLUGIN_VERSION,
    running: false,
    mode: config.mode,
    room: config.room,
    relay: config.relay,
    directoryRelay: config.directoryRelay,
    streamMode: config.streamMode,
    listed: config.listed,
    tag: config.tag,
    allowSuggestions: config.mode === 'host' ? config.allowSuggestions : false,
    suggestions: [],
    connected: false,
    transport: 'none',
    clockSynced: false,
    clockOffsetMs: 0,
    rttMs: null,
    driftS: null,
    playbackRate: null,
    manualPause: false,
    applyingRemote: false,
    lastSeq: -1,
    lastPacketAt: null,
    listeners: null,
    nowPlaying: null,
    relayVersion: null,
    minPluginVersion: null,
    error: null,
    inviteLink: buildInviteLink(config.room, config.relay),
  };
}

function getCurrentStatus(): EngineStatus {
  return engine?.getStatus() ?? idleStatus(activeConfig);
}

function formatDebugInfo(status: EngineStatus): string {
  return [
    'StreamSync Debug Info',
    `plugin_version: ${status.pluginVersion}`,
    `running: ${status.running}`,
    `mode: ${status.mode}`,
    `room: ${status.room || '(unset)'}`,
    `relay: ${status.relay || '(unset)'}`,
    `directory_relay: ${status.directoryRelay || '(unset)'}`,
    `stream_mode: ${status.streamMode}`,
    `listed: ${status.listed}`,
    `tag: ${status.tag}`,
    `allow_suggestions: ${status.allowSuggestions}`,
    `suggestions_pending: ${status.suggestions.length}`,
    `connected: ${status.connected}`,
    `transport: ${status.transport}`,
    `clock_synced: ${status.clockSynced}`,
    `clock_offset_ms: ${status.clockOffsetMs.toFixed(1)}`,
    `rtt_ms: ${status.rttMs === null ? 'null' : status.rttMs.toFixed(1)}`,
    `drift_s: ${status.driftS === null ? 'null' : status.driftS.toFixed(3)}`,
    `playback_rate: ${status.playbackRate === null ? 'null' : status.playbackRate.toFixed(3)}`,
    `manual_pause: ${status.manualPause}`,
    `applying_remote: ${status.applyingRemote}`,
    `last_seq: ${status.lastSeq}`,
    `last_packet_at: ${status.lastPacketAt === null ? 'null' : new Date(status.lastPacketAt).toISOString()}`,
    `listeners: ${status.listeners === null ? 'null' : status.listeners}`,
    `now_playing: ${
      status.nowPlaying
        ? `${status.nowPlaying.artist ?? '?'} - ${status.nowPlaying.title ?? status.nowPlaying.videoId ?? '?'} @ ${status.nowPlaying.pos.toFixed(1)}s${status.nowPlaying.paused ? ' (paused)' : ''}`
        : 'null'
    }`,
    `relay_version: ${status.relayVersion ?? 'null'}`,
    `min_plugin_version: ${status.minPluginVersion ?? 'null'}`,
    `error: ${status.error ?? 'null'}`,
    `invite_link: ${status.inviteLink || '(unset)'}`,
  ].join('\n');
}

export function getDebugInfo(): string {
  return formatDebugInfo(getCurrentStatus());
}

function configsEqual(a: StreamSyncConfig, b: StreamSyncConfig): boolean {
  return (
    a.enabled === b.enabled &&
    a.mode === b.mode &&
    a.room === b.room &&
    a.relay === b.relay &&
    a.directoryRelay === b.directoryRelay &&
    a.masterSecret === b.masterSecret &&
    a.streamMode === b.streamMode &&
    a.listed === b.listed &&
    a.tag === b.tag &&
    a.allowSuggestions === b.allowSuggestions
  );
}

function installEventListeners(): void {
  if (eventListenersInstalled || !backendContext) return;
  eventListenersInstalled = true;
  backendContext.ipc.on(IPC.playerEvent, (raw: unknown) => {
    engine?.handlePlayerEvent(raw);
  });
  backendContext.ipc.on(
    IPC.snapshotResponse,
    (requestId: unknown, rawSnapshot: unknown) => {
      engine?.handleSnapshotResponse(requestId, rawSnapshot);
    },
  );
  backendContext.ipc.on(IPC.remoteApplied, (requestId: unknown) => {
    engine?.handleRemoteAck(requestId);
  });
}

function startEngineFor(
  ctx: BackendContext<StreamSyncConfig>,
  config: StreamSyncConfig,
): void {
  engine?.stop(false);
  engine = null;
  activeConfig = config;
  const next = new SyncEngine(ctx, config);
  engine = next;
  next.start();
}

function handleInviteUri(rawUrl: string): boolean {
  if (!backendContext) return false;
  const lower = rawUrl.toLowerCase();
  if (!lower.startsWith('pear://') && !lower.startsWith('youtubemusic://')) {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  const action = (
    parsed.hostname || parsed.pathname.replace(/^\/+/, '')
  ).toLowerCase();
  if (action !== 'join') return false;
  const room = (parsed.searchParams.get('room') ?? '').trim().toLowerCase();
  if (!validRoomId(room)) return false;
  const relayParam = (parsed.searchParams.get('relay') ?? '').trim();
  const nextPatch: Partial<StreamSyncConfig> = {
    mode: 'listener',
    room,
  };
  const validRelay = validateRelayOrigin(relayParam);
  if (validRelay !== null) {
    nextPatch.relay = validRelay;
  }
  const updated = normalizeConfig({ ...activeConfig, ...nextPatch });
  activeConfig = updated;
  Promise.resolve(backendContext.setConfig(nextPatch)).catch(() => undefined);
  startEngineFor(backendContext, activeConfig);
  if (backendContext.window && !backendContext.window.isDestroyed()) {
    if (backendContext.window.isMinimized()) backendContext.window.restore();
    backendContext.window.show();
    backendContext.window.focus();
  }
  return true;
}

// Stable module-level references so start()/stop() add/remove the exact same
// listeners (no leaked handlers across plugin restarts).
const onSecondInstance = (_event: unknown, argv: string[]): void => {
  for (const arg of argv) {
    if (handleInviteUri(arg)) break;
  }
};
const onOpenUrl = (
  event: { preventDefault?: () => void },
  url: string,
): void => {
  if (handleInviteUri(url)) {
    event.preventDefault?.();
  }
};

export const backend = createBackend<object, StreamSyncConfig>({
  async start(ctx) {
    backendContext = ctx;
    activeConfig = normalizeConfig(await ctx.getConfig());

    // Host mode persists a generated master secret so derived keys stay stable
    // across room restarts.
    if (
      activeConfig.mode === 'host' &&
      activeConfig.masterSecret.length === 0
    ) {
      activeConfig = { ...activeConfig, masterSecret: randomHex(24) };
      Promise.resolve(
        ctx.setConfig({ masterSecret: activeConfig.masterSecret }),
      ).catch(() => undefined);
    }

    installEventListeners();

    ctx.ipc.handle(IPC.getStatus, () => getCurrentStatus());
    ctx.ipc.handle(IPC.getDebugInfo, () => getDebugInfo());
    ctx.ipc.handle(IPC.snapToHost, () => {
      engine?.snapToHost();
    });
    ctx.ipc.handle(IPC.fetchDirectory, (origin: unknown) =>
      fetchDirectoryFromOrigin(origin),
    );
    ctx.ipc.handle(
      IPC.suggestTrack,
      (raw: unknown) =>
        engine?.suggestTrack(raw) ?? {
          ok: false,
          error: 'Engine is not running.',
        },
    );
    ctx.ipc.handle(
      IPC.resolveSuggestion,
      (raw: unknown) =>
        engine?.resolveSuggestion(raw) ?? {
          ok: false,
          error: 'Engine is not running.',
        },
    );

    app.on('second-instance', onSecondInstance);
    app.on('open-url', onOpenUrl);

    startEngineFor(ctx, activeConfig);
    // Replay invite URLs buffered by the early open-url listener in
    // src/index.ts (macOS cold launch), then fall back to argv scanning.
    for (const url of takePendingInviteUrls()) {
      if (handleInviteUri(url)) break;
    }
    for (const arg of process.argv) {
      if (handleInviteUri(arg)) break;
    }
  },

  stop(ctx) {
    engine?.stop(true);
    engine = null;
    backendContext = null;
    app.off('second-instance', onSecondInstance);
    app.off('open-url', onOpenUrl);
    ctx.ipc.removeHandler(IPC.getStatus);
    ctx.ipc.removeHandler(IPC.getDebugInfo);
    ctx.ipc.removeHandler(IPC.snapToHost);
    ctx.ipc.removeHandler(IPC.fetchDirectory);
    ctx.ipc.removeHandler(IPC.suggestTrack);
    ctx.ipc.removeHandler(IPC.resolveSuggestion);
  },

  onConfigChange(newConfig) {
    if (!backendContext) return;
    let normalized = normalizeConfig(newConfig);
    if (normalized.mode === 'host' && normalized.masterSecret.length === 0) {
      normalized = { ...normalized, masterSecret: randomHex(24) };
      Promise.resolve(
        backendContext.setConfig({ masterSecret: normalized.masterSecret }),
      ).catch(() => undefined);
    }
    if (configsEqual(activeConfig, normalized)) return;
    activeConfig = normalized;
    startEngineFor(backendContext, activeConfig);
  },
});
