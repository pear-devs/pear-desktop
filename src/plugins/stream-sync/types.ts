/**
 * StreamSync plugin-local types and small pure helpers.
 * No sync decisions live here; the engine is in backend.ts.
 */

import {
  DIRECTORY_TAGS,
  isValidDirectoryTag,
  normalizeRoomId,
  validRoomId,
  validateRelayOrigin,
  type DirectoryTag,
  type PublishReason,
} from './protocol';

import type { PluginConfig } from '@/types/plugins';

export const PLUGIN_VERSION = '1.0.0';

/** Stream Mode plays the listener 2.5s behind the host stream. */
export const STREAM_MODE_OFFSET_S = -2.5;

/**
 * Default community relay origin (Cloudflare Worker). Used for new installs,
 * as the fallback when a saved config has no relay yet, and by invite links.
 */
export const DEFAULT_RELAY_ORIGIN =
  'https://streamsync-relay.streamsync-app.workers.dev';

export type StreamSyncMode = 'off' | 'host' | 'listener';

export interface StreamSyncConfig extends PluginConfig {
  /** Execution mode. `off` keeps the plugin loaded but makes no network calls. */
  mode: StreamSyncMode;
  room: string;
  /** Bare relay origin, e.g. https://relay.example.com */
  relay: string;
  /**
   * Optional central/community directory origin. When set and different from
   * `relay`, host listings are also checked in there with `directory_key`.
   */
  directoryRelay: string;
  /** Local-only host secret. Derived keys are sent, never this value. */
  masterSecret: string;
  streamMode: boolean;
  /** Publish as a public/verified room on the configured relay. */
  listed: boolean;
  tag: DirectoryTag;
  /** Host opt-in: let listeners suggest tracks for this room. */
  allowSuggestions: boolean;
  /** Optional listener display name sent with track suggestions (max 24 chars). */
  displayName: string;
}

export const defaultConfig: StreamSyncConfig = {
  enabled: false,
  mode: 'off',
  room: '',
  relay: DEFAULT_RELAY_ORIGIN,
  directoryRelay: DEFAULT_RELAY_ORIGIN,
  masterSecret: '',
  streamMode: false,
  listed: false,
  tag: 'variety',
  allowSuggestions: false,
  displayName: '',
};

export function normalizeConfig(
  input: Partial<StreamSyncConfig> | null | undefined,
): StreamSyncConfig {
  const raw = input ?? {};
  const mode: StreamSyncMode =
    raw.mode === 'host' || raw.mode === 'listener' || raw.mode === 'off'
      ? raw.mode
      : defaultConfig.mode;
  const tag: DirectoryTag = isValidDirectoryTag(raw.tag)
    ? raw.tag
    : defaultConfig.tag;
  return {
    enabled:
      typeof raw.enabled === 'boolean' ? raw.enabled : defaultConfig.enabled,
    mode,
    room: normalizeRoomId(raw.room),
    // Migrate configs saved before the community default existed: an empty or
    // missing relay falls back to DEFAULT_RELAY_ORIGIN. An empty directoryRelay
    // keeps its meaning ("follow the relay") and is not migrated.
    relay:
      typeof raw.relay === 'string' && raw.relay.trim().length > 0
        ? raw.relay.trim()
        : defaultConfig.relay,
    directoryRelay:
      typeof raw.directoryRelay === 'string' ? raw.directoryRelay.trim() : '',
    masterSecret:
      typeof raw.masterSecret === 'string' ? raw.masterSecret.trim() : '',
    streamMode: raw.streamMode === true,
    listed: raw.listed === true,
    tag,
    allowSuggestions: raw.allowSuggestions === true,
    displayName:
      typeof raw.displayName === 'string'
        ? raw.displayName.trim().slice(0, 24)
        : '',
  };
}

/** `{ type, snapshot }` rendered on the main <video> element. */
export interface PlayerSnapshot {
  videoId: string | null;
  title: string | null;
  artist: string | null;
  duration: number | null;
  currentTime: number;
  paused: boolean;
  playbackRate: number;
  isAd: boolean;
  at: number;
  /** Optional reason supplied by the renderer for diagnostics. */
  reason?: string;
}

export type PlayerEventType =
  | 'play'
  | 'pause'
  | 'seek'
  | 'rate'
  | 'track_change'
  | 'state';

export interface PlayerEvent {
  type: PlayerEventType;
  snapshot: PlayerSnapshot;
}

/** Actions the main-process engine asks the renderer to apply. */
export type RemoteAction =
  | { type: 'load'; videoId: string; startSeconds: number }
  | { type: 'seek'; seconds: number }
  | { type: 'rate'; rate: number }
  | { type: 'play' }
  | { type: 'pause' };

export interface ApplyRemotePayload {
  requestId: string;
  actions: RemoteAction[];
}

export interface DirectoryFetchResult {
  ok: boolean;
  origin?: string;
  payload?: import('./protocol').DirectoryPayload;
  error?: string;
}

/** IPC channel names shared by backend, renderer and menu. */
export const IPC = {
  status: 'stream-sync:status',
  getStatus: 'stream-sync:get-status',
  getDebugInfo: 'stream-sync:get-debug-info',
  fetchDirectory: 'stream-sync:fetch-directory',
  requestSnapshot: 'stream-sync:request-snapshot',
  snapshotResponse: 'stream-sync:snapshot-response',
  playerEvent: 'stream-sync:player-event',
  applyRemote: 'stream-sync:apply-remote',
  remoteApplied: 'stream-sync:remote-applied',
  openPanel: 'stream-sync:open-panel',
  snapToHost: 'stream-sync:snap-to-host',
  suggestTrack: 'stream-sync:suggest-track',
  resolveSuggestion: 'stream-sync:resolve-suggestion',
} as const;

/** A listener's track suggestion, held transiently for host review. */
export interface TrackSuggestion {
  id: string;
  videoId: string;
  title: string | null;
  /** Listener display name relayed by the sender (relay falls back to "Listener"). */
  sender: string;
  /** Wall-clock ms (Date.now()) when the relay forwarded it. */
  receivedAt: number;
}

/** Structured summary of the latest room state, for the panel's Now Playing card. */
export interface NowPlayingInfo {
  videoId: string | null;
  title: string | null;
  artist: string | null;
  /** Host playback position in seconds, captured at `updatedAt`. */
  pos: number;
  duration: number | null;
  paused: boolean;
  /** Wall-clock ms (Date.now()) when this summary was captured. */
  updatedAt: number;
}

export interface EngineStatus {
  pluginVersion: string;
  running: boolean;
  mode: StreamSyncMode;
  room: string;
  relay: string;
  directoryRelay: string;
  streamMode: boolean;
  listed: boolean;
  tag: DirectoryTag;
  /** Host: whether suggestions are enabled. Listener: whether the host allows them. */
  allowSuggestions: boolean;
  /** Pending listener suggestions (host mode only, newest last, capped at 10). */
  suggestions: TrackSuggestion[];
  connected: boolean;
  transport: 'none' | 'ws' | 'poll';
  clockSynced: boolean;
  clockOffsetMs: number;
  rttMs: number | null;
  driftS: number | null;
  /** Current local player playback rate, from the latest renderer snapshot. */
  playbackRate: number | null;
  manualPause: boolean;
  applyingRemote: boolean;
  lastSeq: number;
  lastPacketAt: number | null;
  listeners: number | null;
  /** Latest remote room state (or local mirror while hosting); null when unknown. */
  nowPlaying: NowPlayingInfo | null;
  relayVersion: string | null;
  minPluginVersion: string | null;
  error: string | null;
  inviteLink: string;
}

export type DirectorySort = 'popular' | 'new';

export function randomHex(bytes: number): string {
  const buf = new Uint8Array(Math.max(1, Math.floor(bytes)));
  crypto.getRandomValues(buf);
  return Array.from(buf, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Random lowercase room id (8 hex chars, always valid under ^[a-z0-9_-]{3,32}$). */
export function randomRoomId(): string {
  return randomHex(4);
}

/**
 * Invite link for the StreamSync join page (`docs/index.html`, served from
 * streamsync.app / GitHub Pages). The page reads `?room=` and `?relay=` and
 * falls back to the community relay when no relay is given.
 */
export function buildInviteLink(room: string, relay: string): string {
  const normalizedRoom = validRoomId(room);
  if (!normalizedRoom) return '';
  const params = new URLSearchParams();
  params.set('room', normalizedRoom);
  if (relay.trim().length > 0) {
    // Only embed a well-formed relay; an invalid one would make every invite
    // dead, so refuse to build the link instead. Omitted relay keeps the
    // join page's community-relay fallback.
    const normalizedRelay = validateRelayOrigin(relay.trim());
    if (!normalizedRelay) return '';
    params.set('relay', normalizedRelay);
  }
  return `https://marijuanjii.github.io/streamsync/?${params.toString()}`;
}

export function tagLabel(tag: string): string {
  if (tag === 'all') return 'All';
  const spaced = tag.replace(/-/g, ' ');
  return spaced.length > 0
    ? spaced.charAt(0).toUpperCase() + spaced.slice(1)
    : spaced;
}

export const ALL_DIRECTORY_TAGS: readonly DirectoryTag[] = DIRECTORY_TAGS;

export type { DirectoryTag, PublishReason };
