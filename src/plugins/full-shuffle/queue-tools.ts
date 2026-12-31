import type { QueueItem } from '@/types/datahost-get-state';

export type NextResponse = Record<string, unknown>;

type Panel = {
  contents?: QueueItem[];
};

const videoRenderer = (item: QueueItem | undefined) =>
  item?.playlistPanelVideoRenderer ??
  item?.playlistPanelVideoWrapperRenderer?.primaryRenderer
    .playlistPanelVideoRenderer;

export const videoIdOf = (item: QueueItem | undefined) =>
  videoRenderer(item)?.videoId;

// A song can be switched to its music video ("Song | Video" toggle); the
// player then plays the counterpart's id while the queue keeps the song entry.
const counterpartRenderers = (item: QueueItem | undefined) =>
  (item?.playlistPanelVideoWrapperRenderer?.counterpart ?? []).map(
    (it) => it.counterpartRenderer?.playlistPanelVideoRenderer,
  );

export const hasVideo = (item: QueueItem | undefined, videoId: string) =>
  videoIdOf(item) === videoId ||
  counterpartRenderers(item).some((it) => it?.videoId === videoId);

const isSelected = (item: QueueItem) =>
  !!videoRenderer(item)?.selected ||
  counterpartRenderers(item).some((it) => it?.selected);

const findKey = <T>(obj: unknown, key: string): T | undefined => {
  if (!obj || typeof obj !== 'object') return undefined;
  if (key in obj) return (obj as Record<string, T>)[key];
  for (const value of Object.values(obj)) {
    const found = findKey<T>(value, key);
    if (found !== undefined) return found;
  }
  return undefined;
};

// Drops the automix preview the server puts after the last batch.
const trackItems = (panel: Panel | undefined): QueueItem[] =>
  (panel?.contents ?? []).filter((item) => !!videoIdOf(item));

const nextContinuation = (panel: unknown) =>
  findKey<{ continuation?: string }>(panel, 'nextContinuationData')
    ?.continuation;

export type ParsedPanel = {
  found: boolean;
  items: QueueItem[];
  continuation: string | undefined;
};

const parsePanel = (panel: Panel | undefined): ParsedPanel => ({
  found: !!panel,
  items: trackItems(panel),
  continuation: nextContinuation(panel),
});

export const parseWatchNext = (response: NextResponse) =>
  parsePanel(findKey<Panel>(response, 'playlistPanelRenderer'));

export const parseContinuation = (response: NextResponse) =>
  parsePanel(findKey<Panel>(response, 'playlistPanelContinuation'));

// Radio / mix queues ("RD…") never end.
export const isFinitePlaylist = (playlistId: string | undefined) =>
  !!playlistId && !playlistId.startsWith('RD');

// A playlist can hold the same video twice, as separate entries.
const entryKey = (item: QueueItem) => {
  const renderer = videoRenderer(item);
  return renderer?.playlistSetVideoId ?? renderer?.videoId;
};

export const withoutDuplicates = (
  items: QueueItem[],
  existing: Iterable<QueueItem>,
) => {
  const seen = new Set<string>();
  for (const item of existing) {
    const key = entryKey(item);
    if (key) seen.add(key);
  }
  return items.filter((item) => {
    const key = entryKey(item)!;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

// Matches the same playlist entry first, so a video added twice keeps both.
export const indexOfEntry = (
  items: QueueItem[],
  entry: QueueItem | undefined,
  videoId: string,
) => {
  const setId = videoRenderer(entry)?.playlistSetVideoId;
  const bySetId = setId
    ? items.findIndex((it) => videoRenderer(it)?.playlistSetVideoId === setId)
    : -1;
  if (bySetId >= 0) return bySetId;
  // Never another entry of the same video: that one would be lost.
  return items.findIndex(
    (item) =>
      hasVideo(item, videoId) &&
      !(setId && videoRenderer(item)?.playlistSetVideoId),
  );
};

// `selectedItemIndex` can be stale; the entry's `selected` flag isn't. The
// player may also play a stand-in video that isn't in the queue.
export const playingIndex = (items: QueueItem[], videoId: string) => {
  const flagged = items.flatMap((item, i) => (isSelected(item) ? [i] : []));
  const first = flagged.at(0);
  if (first !== undefined && hasVideo(items[first], videoId)) return first;
  const byId = items.findIndex((item) => hasVideo(item, videoId));
  if (byId >= 0) return byId;
  return flagged.length === 1 ? first! : -1;
};
