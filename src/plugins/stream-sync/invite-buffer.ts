/**
 * Early invite URL buffer for StreamSync.
 *
 * On macOS a cold launch via a custom scheme (pear://, youtubemusic://)
 * delivers the URL through app.on('open-url') before the app is ready and
 * before any plugin backend has registered its own listener. src/index.ts
 * buffers those URLs here (this module deliberately has no electron imports
 * so it can be loaded from both the app entry and the plugin backend), and
 * the StreamSync backend drains the buffer once it registers, replaying each
 * URL through handleInviteUri.
 */

const INVITE_SCHEME_PREFIXES = ['pear://', 'youtubemusic://'];

let pendingInviteUrls: string[] = [];
let drained = false;

/** Buffer an early open-url value. Returns true if it looked like an invite. */
export function bufferEarlyInviteUrl(url: string): boolean {
  if (drained) return false;
  const lower = url.toLowerCase();
  if (!INVITE_SCHEME_PREFIXES.some((prefix) => lower.startsWith(prefix))) {
    return false;
  }
  pendingInviteUrls.push(url);
  return true;
}

/**
 * Take (and clear) the buffered URLs. Disables further buffering: after this
 * point the backend's own open-url listener owns invite handling, so a later
 * URL must not be double-buffered alongside it.
 */
export function takePendingInviteUrls(): string[] {
  drained = true;
  const urls = pendingInviteUrls;
  pendingInviteUrls = [];
  return urls;
}
