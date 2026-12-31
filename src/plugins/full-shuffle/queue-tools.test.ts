import { expect, test } from '@playwright/test';

import {
  hasVideo,
  indexOfEntry,
  isFinitePlaylist,
  parseContinuation,
  parseWatchNext,
  playingIndex,
  withoutDuplicates,
} from './queue-tools';

import type { QueueItem } from '@/types/datahost-get-state';

const track = (videoId: string, selected = false) =>
  ({
    playlistPanelVideoRenderer: { videoId, selected },
  }) as unknown as QueueItem;

const wrapped = (videoId: string) =>
  ({
    playlistPanelVideoWrapperRenderer: {
      primaryRenderer: { playlistPanelVideoRenderer: { videoId } },
    },
  }) as unknown as QueueItem;

test('parses the first batch and its continuation', () => {
  const response = {
    contents: {
      singleColumnMusicWatchNextResultsRenderer: {
        playlistPanelRenderer: {
          contents: [track('a'), wrapped('b')],
          continuations: [{ nextContinuationData: { continuation: 'c1' } }],
        },
      },
    },
  };
  const parsed = parseWatchNext(response);
  expect(parsed.items).toHaveLength(2);
  expect(parsed.continuation).toBe('c1');
});

test('drops the automix preview after the last batch', () => {
  const response = {
    continuationContents: {
      playlistPanelContinuation: {
        contents: [track('a'), { automixPreviewVideoRenderer: {} }],
      },
    },
  };
  const parsed = parseContinuation(response);
  expect(parsed.items).toHaveLength(1);
  expect(parsed.continuation).toBeUndefined();
});

test('skips tracks already in the queue and repeats within a batch', () => {
  const items = withoutDuplicates(
    [track('a'), track('b'), track('b'), track('c')],
    [track('a')],
  );
  expect(items.map((it) => it.playlistPanelVideoRenderer?.videoId)).toEqual([
    'b',
    'c',
  ]);
});

test('finds the playing track by its selected flag, not a stale index', () => {
  const items = [track('a'), track('b'), track('c', true)];
  expect(playingIndex(items, 'c')).toBe(2);
  // Flag on another track (e.g. a duplicate) falls back to the video id.
  expect(playingIndex(items, 'b')).toBe(1);
  // A stand-in video the queue doesn't know: trust the single flagged entry.
  expect(playingIndex(items, 'x')).toBe(2);
  expect(playingIndex([track('a'), track('b')], 'x')).toBe(-1);
  expect(playingIndex([track('a', true), track('b', true)], 'x')).toBe(-1);
});

test('matches a song switched to its music video', () => {
  const song = {
    playlistPanelVideoWrapperRenderer: {
      primaryRenderer: { playlistPanelVideoRenderer: { videoId: 'song' } },
      counterpart: [
        {
          counterpartRenderer: {
            playlistPanelVideoRenderer: { videoId: 'video', selected: true },
          },
        },
      ],
    },
  } as unknown as QueueItem;
  expect(hasVideo(song, 'video')).toBe(true);
  expect(hasVideo(song, 'song')).toBe(true);
  expect(playingIndex([track('a'), song], 'video')).toBe(1);
});

test('only finite playlists are loaded in full', () => {
  expect(isFinitePlaylist('LM')).toBe(true);
  expect(isFinitePlaylist('PLdshE9Fnm-qyACgmWRd9pRE3EzKDK1u0X')).toBe(true);
  expect(isFinitePlaylist('RDAMVMIvfsfS6NVUc')).toBe(false);
  expect(isFinitePlaylist(undefined)).toBe(false);
});

test('finds the same entry of a video added twice', () => {
  const entry = (setId: string) =>
    ({
      playlistPanelVideoRenderer: { videoId: 'a', playlistSetVideoId: setId },
    }) as unknown as QueueItem;
  const items = [entry('s1'), track('b'), entry('s2')];
  expect(indexOfEntry(items, entry('s2'), 'a')).toBe(2);
  expect(indexOfEntry(items, track('a'), 'a')).toBe(0);
  // The playing entry is not in this batch; its double must not be replaced.
  expect(indexOfEntry([entry('s1')], entry('s2'), 'a')).toBe(-1);
});
