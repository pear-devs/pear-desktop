import {
  indexOfEntry,
  isFinitePlaylist,
  type NextResponse,
  type ParsedPanel,
  parseContinuation,
  parseWatchNext,
  playingIndex,
  videoIdOf,
  withoutDuplicates,
} from './queue-tools';

import type { MusicPlayer } from '@/types/music-player';
import type { MusicPlayerAppElement } from '@/types/music-player-app-element';
import type { QueueElement, Store } from '@/types/queue';

export type FullShufflePluginConfig = {
  enabled: boolean;
  loadWholePlaylist: boolean;
  keepShuffle: boolean;
  /** Last shuffle state the user picked. */
  shuffleWanted: boolean;
  maxTracks: number;
};

type SavedConfig = Partial<Omit<FullShufflePluginConfig, 'enabled'>>;
type Action = Parameters<Store['dispatch']>[0];

export type Page = {
  queueElement: () => QueueElement | null;
  app: () => MusicPlayerAppElement | null;
  log: (...args: unknown[]) => void;
  musicTogetherSession: () => boolean;
  /** Calls the listener when a session starts or ends; returns an unwatch. */
  watchSession: (listener: () => void) => () => void;
  /** Calls the listener when the shuffle button on a playlist page is clicked. */
  watchPlaylistToggle: (
    listener: (enable: boolean, playlistId: string | null) => void,
  ) => () => void;
  fetchTimeoutMs: number;
};

export const DEFAULT_FETCH_TIMEOUT_MS = 20_000;
// The server sends about 49 tracks per batch; 40 leaves room for short ones.
const MIN_TRACKS_PER_BATCH = 40;
// Extra batches allowed for pages with few or no new tracks.
const EXTRA_BATCHES = 10;
const SHUFFLE_PARAMS = 'wAEB8gECKAE=';

type RebuildResult = 'rebuilt' | 'failed' | 'superseded' | 'edited';

/** The queue as an outstanding rebuild found it. */
type Baseline = {
  generation: number;
  shuffled: boolean;
  ids: (string | undefined)[];
  continuation: string | undefined;
  /** Someone changed the queue since; replacing it would lose that. */
  edited: boolean;
  /** Additions since the last check; the player makes one at a time. */
  additions: number;
};

const withTimeout = <T>(promise: Promise<T>, ms: number) =>
  new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`timed out after ${ms} ms`)),
      ms,
    );
    promise.then(resolve, reject).finally(() => clearTimeout(timer));
  });

export class FullShuffle {
  private queueEl: QueueElement | null = null;
  private store: Store | null = null;
  private originalDispatch: Store['dispatch'] | null = null;
  private dispatchHook: Store['dispatch'] | null = null;
  private originalShuffle: (() => unknown) | null = null;
  private shuffleHook: (() => unknown) | null = null;
  private shuffleWasOwnProperty = false;
  private detached = false;
  private hookedDuringSession = false;
  private unwatchSession: (() => void) | null = null;
  private unwatchPlaylistToggle: (() => void) | null = null;
  /** Bumped by each rebuild; an older rebuild that is still pending yields. */
  private rebuildRequest = 0;
  /** Shuffle state the rebuild being fetched will set. */
  private pendingShuffle: boolean | undefined;
  /** A toggle whose rebuild a Music Together session cut short. */
  private unfinishedToggle: { enable: boolean; generation: number } | undefined;
  private baseline: Baseline | undefined;
  private inFlight: { continuation: string; generation: number } | undefined;

  /** Bumped whenever the queue is replaced; stale async work checks it. */
  private generation = 0;
  private ownDispatch = false;
  private loadingGeneration = -1;

  constructor(
    private config: FullShufflePluginConfig,
    private readonly api: MusicPlayer,
    private readonly persistConfig: (conf: SavedConfig) => void,
    private readonly page: Page,
  ) {}

  setConfig(config: FullShufflePluginConfig) {
    const startLoading =
      config.loadWholePlaylist && !this.config.loadWholePlaylist;
    this.config = config;
    if (startLoading) this.loadRest().catch(this.page.log);
  }

  private saveConfig(conf: SavedConfig) {
    this.config = { ...this.config, ...conf };
    this.persistConfig(conf);
  }

  attach() {
    this.queueEl = this.page.queueElement();
    const store = this.queueEl?.queue.store.store;
    if (!store) {
      this.page.log('queue not found, plugin inactive');
      return;
    }
    this.store = store;

    this.originalDispatch = store.dispatch;
    this.dispatchHook = (action) => this.onDispatch(action);
    store.dispatch = this.dispatchHook;
    this.hookedDuringSession = this.page.musicTogetherSession();
    this.unwatchSession = this.page.watchSession(this.onSessionChange);

    const queue = this.queueEl!.queue;
    this.originalShuffle = queue.shuffle;
    this.shuffleWasOwnProperty = Object.hasOwn(queue, 'shuffle');
    this.shuffleHook = () => this.toggleShuffle();
    queue.shuffle = this.shuffleHook;
    this.unwatchPlaylistToggle = this.page.watchPlaylistToggle(
      this.onPlaylistToggle,
    );

    if (!this.state.isGenerating) {
      this.afterQueueGenerated().catch(this.page.log);
    }
  }

  detach() {
    if (this.detached || !this.store || !this.queueEl) return;
    this.detached = true;
    this.unwatchSession?.();
    this.unwatchSession = null;
    this.unwatchPlaylistToggle?.();
    this.unwatchPlaylistToggle = null;
    // A toggle still being fetched has set the flag but not the queue.
    if (
      this.baseline?.generation === this.generation &&
      this.baseline.shuffled !== this.state.shuffleEnabled &&
      !this.page.musicTogetherSession()
    ) {
      this.dispatch({
        type: 'SET_SHUFFLE_ENABLED',
        payload: this.baseline.shuffled,
      });
    }
    this.baseline = undefined;
    this.unfinishedToggle = undefined;
    const queue = this.queueEl.queue;

    // If another plugin (Music Together) wrapped ours, leave our hooks in its
    // chain as pass-throughs instead of removing its hook.
    if (this.store.dispatch === this.dispatchHook) {
      this.store.dispatch = this.originalDispatch!;
    }
    if (queue.shuffle === this.shuffleHook) {
      if (this.shuffleWasOwnProperty) {
        queue.shuffle = this.originalShuffle!;
      } else {
        delete (queue as Partial<typeof queue>).shuffle;
      }
    }

    // Give a batch still being fetched back to the player.
    if (this.inFlight?.generation === this.generation && !queue.continuation) {
      queue.continuation = this.inFlight.continuation;
    }
    this.inFlight = undefined;
    this.generation++;
  }

  // Loading stops during a session; pick it up again when the session ends. A
  // session that was running when we attached also restores the dispatch it
  // found, which drops our hook; put it back.
  private readonly onSessionChange = () => {
    if (this.detached || !this.store) return;
    this.noteEdits();
    if (this.page.musicTogetherSession()) return;
    const repairHook = this.hookedDuringSession;
    this.hookedDuringSession = false;
    if (repairHook && this.store.dispatch !== this.dispatchHook) {
      this.originalDispatch = this.store.dispatch;
      this.store.dispatch = this.dispatchHook!;
    }
    this.resumeAfterSession().catch(this.page.log);
  };

  private async resumeAfterSession() {
    const toggle = this.unfinishedToggle;
    this.unfinishedToggle = undefined;
    if (toggle) {
      if (
        toggle.generation === this.generation &&
        toggle.enable === this.state.shuffleEnabled &&
        this.isActive()
      ) {
        if (this.noteEdits()) return this.keepEditedQueue();
        if (await this.finishToggle(toggle.enable)) return;
      } else {
        this.baseline = undefined;
      }
    }
    return this.loadRest();
  }

  private queueIds() {
    return this.state.items.map(videoIdOf);
  }

  /** Remembers the queue, unless an outstanding rebuild already did. */
  private rememberQueue() {
    if (this.baseline?.generation === this.generation) return;
    this.baseline = {
      generation: this.generation,
      shuffled: this.state.shuffleEnabled,
      ids: this.queueIds(),
      continuation: this.queueEl!.queue.continuation,
      edited: false,
      additions: 0,
    };
  }

  /** Whether the queue was changed by anything but loading the playlist. */
  private noteEdits() {
    const base = this.baseline;
    if (!base || base.generation !== this.generation) return false;
    const ids = this.queueIds();
    const sameStart = base.ids.every((id, i) => ids[i] === id);
    // The player's own loading appends a batch and moves the continuation on.
    const batchLoaded = this.queueEl!.queue.continuation !== base.continuation;
    if (
      !sameStart ||
      base.additions > 1 ||
      (ids.length > base.ids.length && !batchLoaded)
    ) {
      base.edited = true;
    }
    return base.edited;
  }

  /**
   * Checks the queue for edits, then makes a change of our own, if any, and
   * remembers the result as the state to compare with next.
   */
  private changeQueue(change?: () => void) {
    const edited = this.noteEdits();
    change?.();
    if (this.baseline?.generation !== this.generation || edited) return;
    this.baseline.additions = 0;
    this.baseline.ids = this.queueIds();
    this.baseline.continuation = this.queueEl!.queue.continuation;
  }

  private setContinuation(continuation: string | undefined) {
    this.changeQueue(() => {
      this.queueEl!.queue.continuation = continuation;
    });
  }

  /** Gives up a rebuild that would drop the user's changes to the queue. */
  private keepEditedQueue() {
    const { shuffled } = this.baseline!;
    this.baseline = undefined;
    if (this.state.shuffleEnabled !== shuffled) {
      this.dispatch({ type: 'SET_SHUFFLE_ENABLED', payload: shuffled });
    }
    this.page.log('queue was edited meanwhile, kept it as it is');
    return this.loadRest();
  }

  // YouTube Music only saves that button as a setting for the next play, so
  // apply it to the playing queue and to the remembered choice too.
  private readonly onPlaylistToggle = (
    enable: boolean,
    playlistId: string | null,
  ) => {
    if (this.detached) return;
    const isPlaying =
      playlistId === this.api.getPlaylistId() && this.state.items.length > 0;
    if (isPlaying && this.state.shuffleEnabled !== enable) {
      this.queueEl!.queue.shuffle();
      return;
    }
    if (this.config.keepShuffle) this.saveConfig({ shuffleWanted: enable });
    // Shuffle is being turned the other way right now: keep the queue as it is.
    if (
      isPlaying &&
      this.pendingShuffle !== undefined &&
      this.pendingShuffle !== enable
    ) {
      this.rebuildRequest++;
      this.pendingShuffle = undefined;
      this.baseline = undefined;
      this.loadRest().catch(this.page.log);
    }
  };

  private get state() {
    return this.store!.getState().queue;
  }

  /** Music Together owns the queue during a session; stay out of its way. */
  private isActive() {
    return (
      !this.detached &&
      this.store?.dispatch === this.dispatchHook &&
      !this.page.musicTogetherSession()
    );
  }

  /**
   * The player's own shuffle restarts playback on the new queue's first song;
   * this keeps the playing song and builds the queue around it.
   */
  private async toggleShuffle() {
    const queue = this.queueEl!.queue;
    const nativeToggle = () => this.originalShuffle!.call(queue);
    if (this.detached) return nativeToggle();

    const enable = !this.state.shuffleEnabled;
    // Remember the choice even for radio / mixes, which the player handles.
    if (this.config.keepShuffle) this.saveConfig({ shuffleWanted: enable });
    if (!this.isActive() || !isFinitePlaylist(this.api.getPlaylistId())) {
      return nativeToggle();
    }

    if (this.unfinishedToggle) {
      this.unfinishedToggle = undefined;
      this.baseline = undefined;
    }
    this.rememberQueue();
    this.dispatch({ type: 'SET_SHUFFLE_ENABLED', payload: enable });

    if (await this.finishToggle(enable)) return undefined;
    return nativeToggle();
  }

  /** Rebuilds the queue for a flag that is already set; undoes it on failure. */
  private async finishToggle(enable: boolean): Promise<boolean> {
    let result: RebuildResult = 'failed';
    try {
      result = await this.rebuildAroundCurrent(enable);
    } catch (error) {
      this.page.log('shuffle toggle failed', error);
    }
    if (result !== 'failed') return true;
    if (!this.isActive()) {
      this.unfinishedToggle = { enable, generation: this.generation };
      return true;
    }
    this.baseline = undefined;
    this.dispatch({ type: 'SET_SHUFFLE_ENABLED', payload: !enable });
    return false;
  }

  private dispatch(action: Action) {
    this.ownDispatch = true;
    try {
      this.queueEl!.dispatch(action);
    } finally {
      this.ownDispatch = false;
    }
  }

  private onDispatch(action: Action) {
    const forward = this.originalDispatch!;
    if (this.detached || this.ownDispatch) return forward(action);

    switch (action.type) {
      case 'SET_IS_GENERATING': {
        const generating = !!action.payload;
        if (generating) this.generation++;
        const result = forward(action);
        if (!generating) {
          setTimeout(() => this.afterQueueGenerated().catch(this.page.log));
        }
        return result;
      }

      case 'CLEAR':
        this.generation++;
        return forward(action);

      case 'ADD_ITEMS': {
        const result = forward(action);
        // Judge each addition by itself, once the player had the chance to
        // move the continuation on; a later batch must not hide this one.
        if (this.baseline) {
          this.baseline.additions++;
          setTimeout(() => this.changeQueue());
        }
        return result;
      }

      default:
        return forward(action);
    }
  }

  private async afterQueueGenerated() {
    if (!this.isActive()) return;
    const { shuffleEnabled } = this.state;

    if (shuffleEnabled) {
      // "Shuffle play": the server already shuffled the whole playlist.
      if (this.config.keepShuffle && !this.config.shuffleWanted) {
        this.saveConfig({ shuffleWanted: true });
      }
      return this.loadRest();
    }

    if (
      this.config.keepShuffle &&
      this.config.shuffleWanted &&
      isFinitePlaylist(this.api.getPlaylistId())
    ) {
      if ((await this.rebuildAroundCurrent(true)) !== 'failed') return;
      this.baseline = undefined;
    }

    return this.loadRest();
  }

  private fetchNext(app: MusicPlayerAppElement, data: object) {
    return withTimeout(
      app.networkManager.fetch<NextResponse, object>('/next', data),
      this.page.fetchTimeoutMs,
    );
  }

  private async rebuildAroundCurrent(shuffle: boolean): Promise<RebuildResult> {
    const playlistId = this.api.getPlaylistId();
    const playingId = this.api.getVideoData()?.video_id;
    const app = this.page.app();
    if (!isFinitePlaylist(playlistId) || !playingId || !app) return 'failed';

    // Reusing the queue's own entry keeps playback going; a fresh copy from
    // the server would restart the song.
    const current = this.state.items[playingIndex(this.state.items, playingId)];
    const videoId = videoIdOf(current);
    if (!videoId) return 'failed';

    const generation = this.generation;
    const request = ++this.rebuildRequest;
    this.pendingShuffle = shuffle;
    this.rememberQueue();
    const superseded = () =>
      generation !== this.generation || request !== this.rebuildRequest;
    let parsed: ParsedPanel;
    try {
      const shuffleParams =
        this.state.shuffleEndpoints?.defaultServiceEndpoint
          ?.watchPlaylistEndpoint?.params;
      parsed = parseWatchNext(
        await this.fetchNext(app, {
          playlistId,
          videoId,
          ...(shuffle
            ? { params: decodeURIComponent(shuffleParams ?? SHUFFLE_PARAMS) }
            : {}),
        }),
      );
    } catch (error) {
      if (superseded()) return 'superseded';
      this.page.log('could not rebuild queue', error);
      if (!this.isActive() || !this.noteEdits()) return 'failed';
      // The player's own shuffle would drop the changes too.
      this.keepEditedQueue().catch(this.page.log);
      return 'edited';
    } finally {
      if (request === this.rebuildRequest) this.pendingShuffle = undefined;
    }

    if (superseded()) return 'superseded';
    if (!this.isActive()) return 'failed';
    if (this.noteEdits()) {
      this.keepEditedQueue().catch(this.page.log);
      return 'edited';
    }

    // Another song started meanwhile: build the queue around that one.
    if (this.api.getVideoData()?.video_id !== playingId) {
      return this.rebuildAroundCurrent(shuffle);
    }

    const index = indexOfEntry(parsed.items, current, videoId);
    if (index < 0 || !this.state.items.includes(current)) return 'failed';
    const queueItems = [...parsed.items];
    queueItems[index] = current;

    this.generation++;
    this.baseline = undefined;
    if (shuffle !== this.state.shuffleEnabled) {
      this.dispatch({ type: 'SET_SHUFFLE_ENABLED', payload: shuffle });
    }
    this.dispatch({
      type: 'RESET_SHUFFLE_ITEMS',
      payload: { currentItem: current, queueItems },
    });
    this.queueEl!.queue.continuation = parsed.continuation;
    this.page.log(
      `queue rebuilt around current song (${shuffle ? 'shuffled' : 'in order'})`,
    );

    await this.loadRest();
    return 'rebuilt';
  }

  private async loadRest() {
    if (!this.config.loadWholePlaylist || !this.isActive()) return;
    const generation = this.generation;
    if (this.loadingGeneration === generation) return;
    if (!isFinitePlaylist(this.api.getPlaylistId())) return;

    const app = this.page.app();
    const queue = this.queueEl!.queue;
    if (!app) return;

    this.loadingGeneration = generation;
    const sameQueue = () => generation === this.generation;
    const seen = new Set<string>();
    let loaded = 0;
    const maxFetches =
      Math.ceil(this.config.maxTracks / MIN_TRACKS_PER_BATCH) + EXTRA_BATCHES;
    let fetches = 0;
    try {
      while (
        sameQueue() &&
        this.isActive() &&
        this.config.loadWholePlaylist &&
        queue.continuation &&
        this.state.items.length < this.config.maxTracks
      ) {
        if (++fetches > maxFetches) {
          this.page.log(`gave up after ${maxFetches} batches`);
          break;
        }
        const continuation = queue.continuation;
        seen.add(continuation);
        // Take the token so the player can't add the same batch too.
        this.setContinuation(undefined);
        this.inFlight = { continuation, generation };

        let batch: ParsedPanel;
        try {
          batch = parseContinuation(
            await this.fetchNext(app, { continuation }),
          );
        } catch (error) {
          if (sameQueue()) this.setContinuation(continuation);
          throw error;
        } finally {
          if (this.inFlight?.continuation === continuation) {
            this.inFlight = undefined;
          }
        }
        if (!sameQueue()) return;
        if (!batch.found || !this.isActive()) {
          this.setContinuation(continuation);
          if (!batch.found) this.page.log('unexpected continuation response');
          break;
        }

        const fresh = withoutDuplicates(batch.items, this.state.items);
        const items = fresh.slice(
          0,
          this.config.maxTracks - this.state.items.length,
        );
        if (items.length) {
          const state = this.state;
          this.changeQueue(() =>
            this.dispatch({
              type: 'ADD_ITEMS',
              payload: {
                nextQueueItemId: state.nextQueueItemId,
                index: state.items.length,
                items,
                shuffleEnabled: false,
                shouldAssignIds: true,
              },
            }),
          );
          loaded += items.length;
        }

        if (items.length < fresh.length) {
          // The next token would make the player skip the rest of this batch.
          this.setContinuation(undefined);
          this.page.log(`stopped at the ${this.config.maxTracks} track cap`);
          break;
        }
        if (batch.continuation && seen.has(batch.continuation)) {
          this.setContinuation(undefined);
          this.page.log('server repeated a batch, stopped loading');
          break;
        }
        this.setContinuation(batch.continuation);
      }
    } catch (error) {
      this.page.log('stopped loading the playlist', error);
    } finally {
      if (this.loadingGeneration === generation) this.loadingGeneration = -1;
    }
    if (loaded) {
      this.page.log(
        `loaded ${loaded} more tracks (${this.state.items.length} in queue)`,
      );
    }
  }
}
