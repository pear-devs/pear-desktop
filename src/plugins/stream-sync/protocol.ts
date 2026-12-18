/**
 * StreamSync protocol — plugin-local mirror of `shared/protocol.ts`.
 *
 * Pear Desktop plugins are copied into `src/plugins/stream-sync/` on their
 * own, so the plugin cannot reach the repository-level `shared/` directory.
 * Keep this file byte-for-byte equivalent (apart from this header) with
 * `shared/protocol.ts`; the relay, bridge, and plugin must agree on the wire
 * format.
 */

export const PROTOCOL_VERSION = 1 as const;
export const RELAY_VERSION = '1.0.0';
export const MIN_PLUGIN_VERSION = '1.0.0';

export type RelayTier = 'free' | 'paid';
export type RoomMode = 'ws' | 'poll';
export type RoomStatus = 'live' | 'ad_break' | 'idle';

// ---------------------------------------------------------------------------
// Public directory (SPEC.md Phase 2A)
// ---------------------------------------------------------------------------

export const DIRECTORY_TAGS = [
  'chill',
  'synthwave',
  'hip-hop',
  'metal',
  'indie',
  'electronic',
  'study',
  'variety',
] as const;

export type DirectoryTag = (typeof DIRECTORY_TAGS)[number];

const DIRECTORY_TAG_SET: ReadonlySet<string> = new Set(DIRECTORY_TAGS);

/** True when `tag` is one of the allowed public-directory tags. */
export function isValidDirectoryTag(tag: unknown): tag is DirectoryTag {
  return typeof tag === 'string' && DIRECTORY_TAG_SET.has(tag);
}

/** Normalized allowed tag, or null when invalid. */
export function validDirectoryTag(tag: unknown): DirectoryTag | null {
  return isValidDirectoryTag(tag) ? tag : null;
}

export interface DirectoryEntry {
  room: string;
  tag: DirectoryTag;
  verified: boolean;
  listeners?: number;
  started_at: number;
  status: RoomStatus;
  now_playing: string;
  relay_url: string;
}

export interface DirectoryPayload {
  v: 1;
  updated_at: number;
  rooms: DirectoryEntry[];
}

/** Exact `v: 1` per-room state packet (SPEC.md §4A). */
export interface RoomStatePacket {
  v: 1;
  relay_version: string;
  min_plugin_version: string;
  seq: number;
  room: string;
  tier: RelayTier;
  mode: RoomMode;
  ws_shards: number;
  poll_url: string;
  poll_interval_ms: number;
  status: RoomStatus;
  video_id: string | null;
  next_video_id: string | null;
  artist: string | null;
  title: string | null;
  duration_s: number | null;
  pos: number;
  is_playing: boolean;
  started_at: number;
  server_stamp: number;
  /** True when the host accepts listener track suggestions (default false). */
  allow_suggestions?: boolean;
}

/** Host-published fields; the relay stamps `started_at` / `server_stamp` / `seq`. */
export interface HostStatePublish {
  status?: RoomStatus;
  video_id?: string | null;
  next_video_id?: string | null;
  artist?: string | null;
  title?: string | null;
  duration_s?: number | null;
  pos?: number;
  is_playing?: boolean;
  listed?: boolean;
  tag?: DirectoryTag;
  /** Opt-in: let listeners suggest tracks (default false). */
  allow_suggestions?: boolean;
}

// ---------------------------------------------------------------------------
// Listener track suggestions (opt-in per room via `allow_suggestions`)
// ---------------------------------------------------------------------------

/** YouTube video id shape used for suggestion validation. */
export const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

/** True when `value` is an 11-char YouTube video id. */
export function isValidVideoId(value: unknown): value is string {
  return typeof value === 'string' && VIDEO_ID_RE.test(value);
}

/** Listener WebSocket → relay: propose a track for the host to consider. */
export interface SuggestMessage {
  type: 'suggest';
  video_id: string;
  title?: string;
  /** Optional listener display name shown to the host alongside the suggestion. */
  sender?: string;
}

/** Relay → host WebSocket: a listener suggested a track (never broadcast). */
export interface SuggestionForward {
  type: 'suggestion';
  id: string;
  video_id: string;
  title?: string;
  /** Sanitized listener display name (relay falls back to "Listener"). */
  sender: string;
  received_at: number;
}

/** Reason reported to hosts on `track_change` / `play` / `pause` / `seek` / keepalive. */
export type PublishReason =
  | 'track_change'
  | 'play'
  | 'pause'
  | 'seek'
  | 'keepalive'
  | 'state';

// ---------------------------------------------------------------------------
// Room IDs (SPEC.md §2): lowercase, ^[a-z0-9_-]{3,32}$
// ---------------------------------------------------------------------------

export const ROOM_ID_RE = /^[a-z0-9_-]{3,32}$/;

/** Lowercase a room id (null/undefined/non-string -> ""). */
export function normalizeRoomId(room: unknown): string {
  return typeof room === 'string' ? room.toLowerCase() : '';
}

/** True when the lowercased id matches ^[a-z0-9_-]{3,32}$. */
export function isValidRoomId(room: unknown): boolean {
  return ROOM_ID_RE.test(normalizeRoomId(room));
}

/** Normalized room id, or null when invalid. */
export function validRoomId(room: unknown): string | null {
  const normalized = normalizeRoomId(room);
  return ROOM_ID_RE.test(normalized) ? normalized : null;
}

// ---------------------------------------------------------------------------
// Derived keys (SPEC.md §2): SHA-256, never send the master_secret itself.
//   relay_key     = sha256(master_secret + ":relay")
//   directory_key = sha256(master_secret + ":directory")
// ---------------------------------------------------------------------------

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(input),
  );
  return Array.from(new Uint8Array(digest), (b) =>
    b.toString(16).padStart(2, '0'),
  ).join('');
}

export async function deriveRelayKey(masterSecret: string): Promise<string> {
  return sha256Hex(`${masterSecret}:relay`);
}

export async function deriveDirectoryKey(
  masterSecret: string,
): Promise<string> {
  return sha256Hex(`${masterSecret}:directory`);
}

/** Hash of an already-derived key, as stored server-side (`host_key_sha256`). */
export async function sha256OfKey(key: string): Promise<string> {
  return sha256Hex(key);
}

// ---------------------------------------------------------------------------
// Relay origins (SPEC.md §2): bare https:// origin only in production.
//   - no path (beyond "/"), query, hash, userinfo
//   - no localhost / IPv4 / IPv6 literals / .local / private ranges in prod
//   - http://127.0.0.1 and http://localhost only when allowLocalDev is true
// ---------------------------------------------------------------------------

const LOCAL_HOSTNAMES = new Set(['127.0.0.1', 'localhost']);

function isPrivateOrLocalHostname(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (LOCAL_HOSTNAMES.has(host)) return true;
  if (
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.lan') ||
    host.endsWith('.home')
  ) {
    return true;
  }
  if (!host.includes('.')) return true; // single label, e.g. "intranet"
  // IPv4 literals (incl. private / loopback / link-local ranges)
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 169 && b === 254) return true;
    return true; // any https IPv4 literal is rejected (handled by caller too)
  }
  if (host.includes(':')) return true; // IPv6 literal
  return false;
}

/**
 * Validate a relay origin. Returns the bare normalized origin
 * (e.g. "https://relay.example.com") or null when invalid.
 */
export function validateRelayOrigin(
  origin: unknown,
  allowLocalDev = false,
): string | null {
  if (typeof origin !== 'string' || origin.trim() === '') return null;
  let url: URL;
  try {
    url = new URL(origin.trim());
  } catch {
    return null;
  }
  // Node preserves trailing dots in hostnames ("https://localhost./" keeps
  // "localhost."), which would slip past the local/private checks below.
  if (url.hostname.endsWith('.')) {
    url.hostname = url.hostname.replace(/\.+$/, '');
  }
  if (url.username || url.password || url.search || url.hash) return null;
  if (url.pathname !== '' && url.pathname !== '/') return null;

  if (url.protocol === 'http:') {
    if (!allowLocalDev) return null;
    if (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost')
      return null;
    return url.origin; // exactly http://127.0.0.1[:port] / http://localhost[:port]
  }

  if (url.protocol !== 'https:') return null;
  // Production https: reject IPs, localhost, .local and private names outright.
  if (isPrivateOrLocalHostname(url.hostname)) return null;
  return url.origin;
}

export function isValidRelayOrigin(
  origin: unknown,
  allowLocalDev = false,
): boolean {
  return validateRelayOrigin(origin, allowLocalDev) !== null;
}

/**
 * Directory `relay_url`: bare https:// origin only (http://127.0.0.1 and
 * http://localhost only when allowLocalDev is true). Returns the normalized
 * origin or null.
 */
export function validateDirectoryRelayUrl(
  relayUrl: unknown,
  allowLocalDev = false,
): string | null {
  return validateRelayOrigin(relayUrl, allowLocalDev);
}

export function isValidDirectoryRelayUrl(
  relayUrl: unknown,
  allowLocalDev = false,
): boolean {
  return validateDirectoryRelayUrl(relayUrl, allowLocalDev) !== null;
}

/** `https://<host>` (the bare-origin base used as `poll_url` in packets). */
export function relayOriginFromPollUrl(pollUrl: string): string | null {
  return validateRelayOrigin(pollUrl, true);
}

export function stateJsonUrl(origin: string, room: string): string {
  return `${origin}/rooms/${room}/state.json`;
}

export function roomWsUrl(origin: string, room: string): string {
  const wsOrigin = origin.startsWith('https://')
    ? `wss://${origin.slice('https://'.length)}`
    : `ws://${origin.slice('http://'.length)}`;
  return `${wsOrigin}/rooms/${room}/ws`;
}
