import { expect, test } from '@playwright/test';

import { FullShuffle, type FullShufflePluginConfig } from './full-shuffle';

import type { QueueItem } from '@/types/datahost-get-state';
import type { MusicPlayer } from '@/types/music-player';
import type { MusicPlayerAppElement } from '@/types/music-player-app-element';
import type { QueueElement, Store } from '@/types/queue';

type Action = { type: string; payload?: unknown };

const item = (videoId: string, setId = `set-${videoId}`) =>
  ({
    playlistPanelVideoRenderer: {
      videoId,
      playlistSetVideoId: setId,
      selected: false,
    },
  }) as unknown as QueueItem;

const idsOf = (items: QueueItem[]) =>
  items.map((it) => it.playlistPanelVideoRenderer!.videoId);

const page = (items: QueueItem[], next?: string) => ({
  continuationContents: {
    playlistPanelContinuation: {
      contents: items,
      continuations: next
        ? [{ nextContinuationData: { continuation: next } }]
        : [],
    },
  },
});

const watchNext = (items: QueueItem[]) => ({
  contents: { playlistPanelRenderer: { contents: items } },
});

const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
};

type Setup = {
  items?: QueueItem[];
  /** The queue's continuation; null for none. */
  continuation?: string | null;
  respond?: (data: Record<string, unknown>) => Promise<unknown>;
  config?: Partial<FullShufflePluginConfig>;
};

const setup = ({
  items = [item('a'), item('b')],
  continuation = 'c1',
  respond = () => Promise.resolve({}),
  config = {},
}: Setup = {}) => {
  let state = {
    queue: {
      items,
      isGenerating: false,
      shuffleEnabled: false,
      nextQueueItemId: 100,
      shuffleEndpoints: null,
    },
  };
  const reduce = ({ type, payload }: Action) => {
    const q = state.queue;
    const p = payload as Record<string, unknown>;
    if (type === 'ADD_ITEMS') {
      const added = p.items as QueueItem[];
      const at = p.index as number;
      q.items = [...q.items.slice(0, at), ...added, ...q.items.slice(at)];
    } else if (type === 'RESET_SHUFFLE_ITEMS') {
      q.items = p.queueItems as QueueItem[];
    } else if (type === 'SET_SHUFFLE_ENABLED') {
      q.shuffleEnabled = payload as boolean;
    } else if (type === 'SET_IS_GENERATING') {
      q.isGenerating = payload as boolean;
    } else if (type === 'CLEAR') {
      q.items = [];
    }
    state = { queue: { ...q } };
  };
  const actions: Action[] = [];
  const store = {
    getState: () => state,
    dispatch: (action: Action) => {
      actions.push(action);
      reduce(action);
    },
  } as unknown as Store;
  let nativeShuffles = 0;
  let playing = 'a';
  let session = false;
  let onSession: (() => void) | undefined;
  let onPlaylistToggle: ((on: boolean, id: string | null) => void) | undefined;
  const saved: object[] = [];
  const queue = {
    store: { store },
    continuation: continuation ?? undefined,
    getItems: () => state.queue.items,
    shuffle: () => nativeShuffles++,
  };
  const queueElement = {
    queue,
    dispatch: (action: Action) => store.dispatch(action),
  } as unknown as QueueElement;
  const requests: Record<string, unknown>[] = [];
  const app = {
    networkManager: {
      fetch: (_url: string, data: Record<string, unknown>) => {
        requests.push(data);
        return respond(data);
      },
    },
  } as unknown as MusicPlayerAppElement;
  const api = {
    getPlaylistId: () => 'PL1',
    getVideoData: () => ({ video_id: playing }),
  } as unknown as MusicPlayer;
  const plugin = new FullShuffle(
    {
      enabled: true,
      loadWholePlaylist: true,
      keepShuffle: false,
      shuffleWanted: false,
      maxTracks: 5000,
      ...config,
    },
    api,
    (conf) => saved.push(conf),
    {
      queueElement: () => queueElement,
      app: () => app,
      log: () => {},
      musicTogetherSession: () => session,
      watchSession: (listener) => {
        onSession = listener;
        return () => (onSession = undefined);
      },
      watchPlaylistToggle: (listener) => {
        onPlaylistToggle = listener;
        return () => (onPlaylistToggle = undefined);
      },
      fetchTimeoutMs: 50,
    },
  );
  return {
    plugin,
    store,
    queue,
    actions,
    requests,
    items: () => idsOf(state.queue.items),
    nativeShuffles: () => nativeShuffles,
    shuffleEnabled: () => state.queue.shuffleEnabled,
    saved,
    play: (id: string) => (playing = id),
    clickPlaylistToggle: (on: boolean, id: string | null = 'PL1') =>
      onPlaylistToggle?.(on, id),
    setSession: (on: boolean) => {
      session = on;
      onSession?.();
    },
  };
};

test('loads the whole playlist and keeps a video added twice', async () => {
  const pages: Record<string, unknown> = {
    c1: page([item('c'), item('a', 'set-a-again')], 'c2'),
    c2: page([item('d')]),
  };
  const env = setup({
    respond: (data) => Promise.resolve(pages[data.continuation as string]),
  });
  env.plugin.attach();
  await settle();
  expect(env.items()).toEqual(['a', 'b', 'c', 'a', 'd']);
  expect(env.queue.continuation).toBeUndefined();
});

test('stops when the server repeats a batch', async () => {
  const env = setup({
    respond: () => Promise.resolve(page([item('c')], 'c1')),
  });
  env.plugin.attach();
  await settle();
  expect(env.requests).toHaveLength(1);
  expect(env.items()).toEqual(['a', 'b', 'c']);
  expect(env.queue.continuation).toBeUndefined();
});

test('gives the batch back when the response has no queue panel', async () => {
  const env = setup({ respond: () => Promise.resolve({ error: 'oops' }) });
  env.plugin.attach();
  await settle();
  expect(env.queue.continuation).toBe('c1');
  expect(env.items()).toEqual(['a', 'b']);
});

test('gives the batch back when a request times out', async () => {
  const env = setup({ respond: () => new Promise(() => {}) });
  env.plugin.attach();
  await new Promise((r) => setTimeout(r, 100));
  expect(env.queue.continuation).toBe('c1');
});

test('drops the next batch when cutting at the track cap', async () => {
  const env = setup({
    respond: () => Promise.resolve(page([item('c'), item('d')], 'c2')),
    config: { maxTracks: 3 },
  });
  env.plugin.attach();
  await settle();
  expect(env.items()).toEqual(['a', 'b', 'c']);
  expect(env.queue.continuation).toBeUndefined();
});

test('a shuffle that fails after the queue was replaced changes nothing', async () => {
  let fail = (_: Error) => {};
  const env = setup({
    continuation: null,
    respond: () => new Promise((_, reject) => (fail = reject)),
  });
  env.plugin.attach();
  await settle();
  env.queue.shuffle();
  await settle();
  // The user starts another playlist while the shuffle request is pending.
  env.store.dispatch({ type: 'SET_IS_GENERATING', payload: true });
  const before = env.actions.length;
  fail(new Error('network'));
  await settle();
  expect(env.nativeShuffles()).toBe(0);
  expect(env.actions.slice(before)).toEqual([]);
});

test('stays out of the way while another plugin wraps dispatch', async () => {
  const env = setup({
    continuation: null,
    respond: () => Promise.resolve(page([item('c')])),
  });
  env.plugin.attach();
  await settle();
  // Music Together starts a session and wraps dispatch on top.
  const ours = env.store.dispatch;
  env.store.dispatch = (action) => ours(action);
  env.queue.continuation = 'c1';
  env.store.dispatch({ type: 'SET_IS_GENERATING', payload: false });
  await settle();
  expect(env.requests).toHaveLength(0);
  env.queue.shuffle();
  expect(env.nativeShuffles()).toBe(1);
});

test('detaching under another wrapper keeps the chain working', async () => {
  const env = setup({ continuation: null });
  env.plugin.attach();
  await settle();
  const ours = env.store.dispatch;
  const theirs = (action: Action) => ours(action);
  env.store.dispatch = theirs;
  env.plugin.detach();
  expect(env.store.dispatch).toBe(theirs);
  // The other plugin restores what it found: our hook, now a pass-through.
  env.store.dispatch = ours;
  expect(() => env.store.dispatch({ type: 'CLEAR' })).not.toThrow();
  expect(env.items()).toEqual([]);
});

test('detach hands a batch being fetched back to the player', async () => {
  const env = setup({ respond: () => new Promise(() => {}) });
  env.plugin.attach();
  await settle();
  expect(env.queue.continuation).toBeUndefined();
  env.plugin.detach();
  expect(env.queue.continuation).toBe('c1');
});

test('stays out of the way during a session that started earlier', async () => {
  const env = setup({ continuation: null });
  env.setSession(true);
  env.plugin.attach();
  env.queue.continuation = 'c1';
  env.store.dispatch({ type: 'SET_IS_GENERATING', payload: false });
  await settle();
  expect(env.requests).toHaveLength(0);
  env.queue.shuffle();
  expect(env.nativeShuffles()).toBe(1);
});

test('takes over again when a session that started earlier ends', async () => {
  const env = setup({
    continuation: null,
    respond: () => Promise.resolve(watchNext([item('b'), item('a')])),
  });
  // Music Together wraps dispatch first, then the plugin is turned on.
  const native = env.store.dispatch;
  env.store.dispatch = (action) => native(action);
  env.setSession(true);
  env.plugin.attach();
  // The session ends: it restores the dispatch it found.
  env.store.dispatch = native;
  env.setSession(false);
  expect(env.store.dispatch).not.toBe(native);
  env.queue.shuffle();
  await settle();
  expect(env.nativeShuffles()).toBe(0);
  expect(env.requests).toHaveLength(1);
  expect(env.shuffleEnabled()).toBe(true);
});

test('the last shuffle toggle wins when responses arrive out of order', async () => {
  const pending: ((value: unknown) => void)[] = [];
  const env = setup({
    continuation: null,
    respond: () => new Promise((resolve) => pending.push(resolve)),
  });
  env.plugin.attach();
  await settle();
  env.queue.shuffle(); // on
  env.queue.shuffle(); // off
  await settle();
  expect(pending).toHaveLength(2);
  pending[0](watchNext([item('b'), item('a')]));
  await settle();
  pending[1](watchNext([item('a'), item('b')]));
  await settle();
  expect(env.shuffleEnabled()).toBe(false);
  expect(env.items()).toEqual(['a', 'b']);
});

test('the playlist page button shuffles the playing queue', async () => {
  const env = setup({
    continuation: null,
    respond: () => Promise.resolve(watchNext([item('b'), item('a')])),
  });
  env.plugin.attach();
  await settle();
  env.clickPlaylistToggle(true);
  await settle();
  expect(env.shuffleEnabled()).toBe(true);
  expect(env.items()).toEqual(['b', 'a']);
  // Already on: a button that was out of step must not turn it off.
  env.clickPlaylistToggle(true);
  await settle();
  expect(env.shuffleEnabled()).toBe(true);
  expect(env.requests).toHaveLength(1);
});

test('the button of another playlist only changes the remembered choice', async () => {
  const env = setup({ continuation: null, config: { keepShuffle: true } });
  env.plugin.attach();
  await settle();
  env.clickPlaylistToggle(true, 'PL2');
  await settle();
  expect(env.saved).toEqual([{ shuffleWanted: true }]);
  expect(env.requests).toHaveLength(0);
  expect(env.shuffleEnabled()).toBe(false);
  env.plugin.detach();
  env.clickPlaylistToggle(false, 'PL2');
  expect(env.saved).toHaveLength(1);
});

test('resumes loading when a session that started later ends', async () => {
  let answer = (_: unknown) => {};
  const env = setup({
    respond: () => new Promise((resolve) => (answer = resolve)),
  });
  env.plugin.attach();
  await settle();
  // A session starts while a batch is being fetched, wrapping our dispatch.
  const ours = env.store.dispatch;
  env.store.dispatch = (action) => ours(action);
  env.setSession(true);
  answer(page([item('c')]));
  await settle();
  expect(env.items()).toEqual(['a', 'b']);
  expect(env.queue.continuation).toBe('c1');
  // It ends and restores our dispatch.
  env.store.dispatch = ours;
  env.setSession(false);
  await settle();
  expect(env.requests).toHaveLength(2);
  answer(page([item('c')]));
  await settle();
  expect(env.items()).toEqual(['a', 'b', 'c']);
});

test('starts loading when the option is turned on during playback', async () => {
  const env = setup({
    config: { loadWholePlaylist: false },
    respond: () => Promise.resolve(page([item('c')])),
  });
  env.plugin.attach();
  await settle();
  expect(env.requests).toHaveLength(0);
  env.plugin.setConfig({
    enabled: true,
    loadWholePlaylist: true,
    keepShuffle: false,
    shuffleWanted: false,
    maxTracks: 5000,
  });
  await settle();
  expect(env.items()).toEqual(['a', 'b', 'c']);
});

test('the playlist page button cancels an automatic shuffle under way', async () => {
  const pending: ((value: unknown) => void)[] = [];
  const env = setup({
    config: { keepShuffle: true, shuffleWanted: true },
    respond: () => new Promise((resolve) => pending.push(resolve)),
  });
  env.plugin.attach();
  await settle();
  expect(pending).toHaveLength(1);
  env.clickPlaylistToggle(false);
  await settle();
  // The kept queue goes on loading.
  expect(env.requests.at(-1)).toEqual({ continuation: 'c1' });
  pending[0](watchNext([item('b'), item('a')]));
  pending[1](page([item('c')]));
  await settle();
  expect(env.shuffleEnabled()).toBe(false);
  expect(env.items()).toEqual(['a', 'b', 'c']);
  expect(env.saved).toEqual([{ shuffleWanted: false }]);
});

test('finishes a toggle that a session interrupted', async () => {
  const pending: ((value: unknown) => void)[] = [];
  const env = setup({
    continuation: null,
    respond: () => new Promise((resolve) => pending.push(resolve)),
  });
  env.plugin.attach();
  await settle();
  env.queue.shuffle();
  const ours = env.store.dispatch;
  env.store.dispatch = (action) => ours(action);
  env.setSession(true);
  pending[0](watchNext([item('b'), item('a')]));
  await settle();
  expect(env.items()).toEqual(['a', 'b']);
  env.store.dispatch = ours;
  env.setSession(false);
  await settle();
  pending[1](watchNext([item('b'), item('a')]));
  await settle();
  expect(env.shuffleEnabled()).toBe(true);
  expect(env.items()).toEqual(['b', 'a']);
  expect(env.nativeShuffles()).toBe(0);
});

test('keeps what a session added when a toggle was interrupted', async () => {
  const pending: ((value: unknown) => void)[] = [];
  const env = setup({
    continuation: null,
    respond: () => new Promise((resolve) => pending.push(resolve)),
  });
  env.plugin.attach();
  await settle();
  env.queue.shuffle();
  const ours = env.store.dispatch;
  env.store.dispatch = (action) => ours(action);
  env.setSession(true);
  env.store.dispatch({
    type: 'ADD_ITEMS',
    payload: { index: 2, items: [item('added')] },
  });
  pending[0](watchNext([item('b'), item('a')]));
  await settle();
  env.store.dispatch = ours;
  env.setSession(false);
  await settle();
  expect(env.items()).toEqual(['a', 'b', 'added']);
  expect(env.shuffleEnabled()).toBe(false);
  expect(env.requests).toHaveLength(1);
});

const pendingSetup = (options: Setup = {}) => {
  const pending: ((value: unknown) => void)[] = [];
  const env = setup({
    continuation: null,
    respond: () => new Promise((resolve) => pending.push(resolve)),
    ...options,
  });
  const add = (id: string, index: number) =>
    env.store.dispatch({
      type: 'ADD_ITEMS',
      payload: { index, items: [item(id)] },
    });
  return { ...env, pending, add };
};

test('keeps what a session added when the answer comes after it', async () => {
  const env = pendingSetup();
  env.plugin.attach();
  await settle();
  env.queue.shuffle();
  const ours = env.store.dispatch;
  env.store.dispatch = (action) => ours(action);
  env.setSession(true);
  env.add('added', 2);
  env.store.dispatch = ours;
  env.setSession(false);
  await settle();
  env.pending[0](watchNext([item('b'), item('a')]));
  await settle();
  expect(env.items()).toEqual(['a', 'b', 'added']);
  expect(env.shuffleEnabled()).toBe(false);
  expect(env.nativeShuffles()).toBe(0);
});

for (const index of [1, 2]) {
  test(`keeps a track the user added at ${index} during a shuffle`, async () => {
    const env = pendingSetup();
    env.plugin.attach();
    await settle();
    env.queue.shuffle();
    env.add('added', index);
    const edited = env.items();
    env.pending[0](watchNext([item('b'), item('a')]));
    await settle();
    expect(env.items()).toEqual(edited);
    expect(env.shuffleEnabled()).toBe(false);
    // The next click starts afresh.
    env.queue.shuffle();
    env.pending[1](watchNext([item('b'), item('a')]));
    await settle();
    expect(env.shuffleEnabled()).toBe(true);
    expect(env.items()).toEqual(['b', 'a']);
  });
}

test('an edit between two quick toggles restores the real state', async () => {
  const env = pendingSetup();
  env.plugin.attach();
  await settle();
  env.queue.shuffle(); // on
  env.add('added', 2);
  env.queue.shuffle(); // off
  env.pending[1](watchNext([item('a'), item('b')]));
  await settle();
  expect(env.items()).toEqual(['a', 'b', 'added']);
  expect(env.shuffleEnabled()).toBe(false);
});

test('a batch that loads during a shuffle does not cancel it', async () => {
  // Loaded by the plugin.
  const env = pendingSetup({ continuation: 'c1' });
  env.plugin.attach();
  await settle();
  env.queue.shuffle();
  env.pending[0](page([item('c')]));
  await settle();
  env.pending[1](watchNext([item('b'), item('a'), item('c')]));
  await settle();
  expect(env.items()).toEqual(['b', 'a', 'c']);
  expect(env.shuffleEnabled()).toBe(true);

  // Loaded by the player.
  const other = pendingSetup({
    continuation: 'c1',
    config: { loadWholePlaylist: false },
  });
  other.plugin.attach();
  await settle();
  other.queue.shuffle();
  other.add('c', 2);
  other.queue.continuation = 'c2';
  other.pending[0](watchNext([item('b'), item('a'), item('c')]));
  await settle();
  expect(other.items()).toEqual(['b', 'a', 'c']);
  expect(other.shuffleEnabled()).toBe(true);
});

test('a batch loaded by the plugin does not hide an edit', async () => {
  const env = pendingSetup({ continuation: 'c1' });
  env.plugin.attach();
  await settle();
  env.queue.shuffle();
  env.add('added', 2);
  env.pending[0](page([item('c')]));
  await settle();
  env.pending[1](watchNext([item('b'), item('a'), item('c')]));
  await settle();
  expect(env.items()).toEqual(['a', 'b', 'added', 'c']);
  expect(env.shuffleEnabled()).toBe(false);
});

test('keeps an added track when the shuffle request fails', async () => {
  const env = pendingSetup();
  env.plugin.attach();
  await settle();
  env.queue.shuffle();
  env.add('added', 2);
  await new Promise((r) => setTimeout(r, 100)); // times out
  expect(env.items()).toEqual(['a', 'b', 'added']);
  expect(env.shuffleEnabled()).toBe(false);
  expect(env.nativeShuffles()).toBe(0);
});

for (const [name, inSession, batchFirst] of [
  ['the user', false, false],
  ['the user, after the batch,', false, true],
  ['a session', true, false],
] as const) {
  test(`a batch loaded by the player does not hide a track ${name} added`, async () => {
    const env = pendingSetup({
      continuation: 'c1',
      config: { loadWholePlaylist: false },
    });
    const loadBatch = async () => {
      env.add('c', env.items().length);
      env.queue.continuation = 'c2';
      await settle();
    };
    env.plugin.attach();
    await settle();
    env.queue.shuffle();
    const ours = env.store.dispatch;
    if (inSession) {
      env.store.dispatch = (action) => ours(action);
      env.setSession(true);
    }
    if (batchFirst) await loadBatch();
    env.add('added', env.items().length);
    await settle();
    if (!batchFirst) await loadBatch();
    if (inSession) {
      env.store.dispatch = ours;
      env.setSession(false);
    }
    const edited = env.items();
    expect(edited).toHaveLength(4);
    env.pending[0](watchNext([item('b'), item('a'), item('c')]));
    await settle();
    expect(env.items()).toEqual(edited);
    expect(env.shuffleEnabled()).toBe(false);
  });
}

for (const automatic of [false, true]) {
  test(`shuffles around the song that started meanwhile (${automatic ? 'automatic' : 'toggle'})`, async () => {
    const env = pendingSetup({
      config: { keepShuffle: automatic, shuffleWanted: automatic },
    });
    env.plugin.attach();
    await settle();
    if (!automatic) env.queue.shuffle();
    const playing = env.queue.getItems()[1];
    env.play('b');
    env.pending[0](watchNext([item('a'), item('b')]));
    await settle();
    expect(env.requests.at(-1)).toMatchObject({ videoId: 'b' });
    env.pending[1](watchNext([item('b'), item('a')]));
    await settle();
    expect(env.items()).toEqual(['b', 'a']);
    // The same entry, so playback goes on.
    expect(env.queue.getItems()[0]).toBe(playing);
    expect(env.shuffleEnabled()).toBe(true);
    expect(env.nativeShuffles()).toBe(0);
  });
}

test('detaching during a toggle restores the shuffle state', async () => {
  const env = pendingSetup();
  env.plugin.attach();
  await settle();
  env.queue.shuffle();
  expect(env.shuffleEnabled()).toBe(true);
  env.plugin.detach();
  expect(env.shuffleEnabled()).toBe(false);
  env.pending[0](watchNext([item('b'), item('a')]));
  await settle();
  expect(env.shuffleEnabled()).toBe(false);
  expect(env.items()).toEqual(['a', 'b']);
  expect(env.nativeShuffles()).toBe(0);
});

for (const [name, order] of [
  ['before', ['added', 'c']],
  ['after', ['c', 'added']],
] as const) {
  test(`keeps a track added right ${name} a batch, in the same tick`, async () => {
    const env = pendingSetup({
      continuation: 'c1',
      config: { loadWholePlaylist: false },
    });
    env.plugin.attach();
    await settle();
    env.queue.shuffle();
    for (const id of order) env.add(id, env.items().length);
    env.queue.continuation = 'c2';
    env.pending[0](watchNext([item('b'), item('a'), item('c')]));
    await settle();
    expect(env.items()).toEqual(['a', 'b', ...order]);
    expect(env.shuffleEnabled()).toBe(false);
  });
}
