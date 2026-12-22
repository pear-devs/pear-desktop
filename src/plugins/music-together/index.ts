import prompt from 'custom-electron-prompt';

import { t } from '@/i18n';
import { createAddToToastAction } from '@/plugins/utils/renderer';
import promptOptions from '@/providers/prompt-options';
import { createPlugin } from '@/utils';
import { waitForElement } from '@/utils/wait-for-element';

import { Connection, type ConnectionEventUnion } from './connection';
import {
  holdMediaPaused,
  PreloadCoordinator,
  shouldPreloadNext,
  waitForMediaReady,
  warmNextTrack,
} from './preload-sync';
import { Queue } from './queue';
import style from './style.css?inline';
import settingHTML from './templates/setting.html?raw';
import { validTurnUrl } from './turn';
import {
  getDefaultProfile,
  type Permission,
  type Profile,
  type VideoData,
} from './types';
import { createGuestPopup } from './ui/guest';
import { createHostPopup } from './ui/host';
import { createSettingPopup } from './ui/setting';

import type { RendererContext } from '@/types/contexts';
import type { MusicPlayer } from '@/types/music-player';
import type { AppElement } from '@/types/queue';
import type { VideoDataChanged } from '@/types/video-data-changed';
import type { DataConnection } from 'peerjs';

type RawAccountData = {
  accountName: {
    runs: { text: string }[];
  };
  accountPhoto: {
    thumbnails: { url: string; width: number; height: number }[];
  };
  settingsEndpoint: unknown;
  manageAccountTitle: unknown;
  trackingParams: string;
  channelHandle: {
    runs: { text: string }[];
  };
};

export default createPlugin<
  unknown,
  unknown,
  {
    connection?: Connection;
    preloadCoordinator?: PreloadCoordinator;
    preloadHoldRelease?: () => void;
    preloadSafetyTimer?: ReturnType<typeof setTimeout>;
    holdingVideoId?: string;
    prepareGeneration: number;
    lastPreloadedNextId?: string;
    turn?: RTCIceServer;
    ipc?: RendererContext<never>['ipc'];
    api: AppElement | null;
    queue?: Queue;
    playerApi?: MusicPlayer;
    showPrompt: (title: string, label: string) => Promise<string>;
    popups: {
      host: ReturnType<typeof createHostPopup>;
      guest: ReturnType<typeof createGuestPopup>;
      setting: ReturnType<typeof createSettingPopup>;
    };
    elements: {
      setting: HTMLElement;
      icon: SVGElement;
      spinner: HTMLElement;
    };
    stateInterval?: number;
    sendProgress: (playing?: boolean) => void;
    onMediaPlaying: (event: Event) => void;
    lastCorrection?: number;
    lastTrack?: string;
    updateNext: boolean;
    ignoreChange: boolean;
    startPreloadBarrier: (
      videoId: string,
      index: number,
      startAt: number,
      autoPlay: boolean,
    ) => Promise<void>;
    releasePreloadHold: () => void;
    jumpToVideo: (
      videoId?: string,
      index?: number,
      startAt?: number,
      cueOnly?: boolean,
    ) => void;
    rollbackInjector?: () => void;
    me?: Omit<Profile, 'id'>;
    profiles: Record<string, Profile>;
    permission: Permission;
    videoChangeListener: (
      event: CustomEvent<VideoDataChanged>,
    ) => Promise<void>;
    videoStateChangeListener: () => Promise<void>;
    onHost: () => Promise<boolean>;
    onJoin: () => Promise<boolean>;
    onStop: () => void;
    putProfile: (id: string, profile?: Profile) => void;
    showSpinner: () => void;
    hideSpinner: () => void;
    initMyProfile: () => void;
  }
>({
  name: () => t('plugins.music-together.name'),
  description: () => t('plugins.music-together.description'),
  restartNeeded: false,
  addedVersion: '3.2.X',
  config: {
    enabled: false,
  },
  stylesheets: [style],
  backend({ ipc }) {
    ipc.handle('music-together:turn', async (url: string, username: string) =>
      prompt({
        title: t('plugins.music-together.menu.turn'),
        label: t('plugins.music-together.dialog.turn-url'),
        type: 'multiInput',
        width: 480,
        height: 310,
        multiInputOptions: [
          {
            value: url,
            inputAttrs: {
              type: 'text',
              placeholder: 'turn:relay.example.org:3478',
            },
          },
          {
            value: username,
            inputAttrs: {
              type: 'text',
              placeholder: t('plugins.music-together.dialog.turn-user'),
            },
          },
          {
            inputAttrs: {
              type: 'password',
              placeholder: t('plugins.music-together.dialog.turn-password'),
            },
          },
        ],
        ...promptOptions(),
      }),
    );
    ipc.handle('music-together:prompt', async (title: string, label: string) =>
      prompt({
        title,
        label,
        type: 'input',
        ...promptOptions(),
      }),
    );
  },
  renderer: {
    updateNext: false,
    ignoreChange: false,
    prepareGeneration: 0,
    permission: 'playlist',
    popups: {} as {
      host: ReturnType<typeof createHostPopup>;
      guest: ReturnType<typeof createGuestPopup>;
      setting: ReturnType<typeof createSettingPopup>;
    },
    elements: {} as {
      setting: HTMLElement;
      icon: SVGElement;
      spinner: HTMLElement;
    },
    profiles: {},
    showPrompt: () => Promise.resolve(''),
    api: null,

    /* events */
    async videoChangeListener(event: CustomEvent<VideoDataChanged>) {
      if (event.detail.name === 'dataloaded' || this.updateNext) {
        if (this.connection?.mode === 'host') {
          const videoList: VideoData[] =
            this.queue?.flatItems.map(
              (it, index) =>
                ({
                  videoId: it!.videoId,
                  ownerId:
                    this.queue?.videoList[index]?.ownerId ??
                    this.connection!.id,
                }) satisfies VideoData,
            ) ?? [];

          this.queue?.setVideoList(videoList, false);
          this.queue?.syncQueueOwner();
          await this.connection.broadcast('SYNC_QUEUE', {
            videoList,
          });

          this.updateNext = event.detail.name === 'dataloaded';

          if (event.detail.name === 'dataloaded') {
            const currentVideoId = this.playerApi?.getVideoData()?.video_id;
            const conns = this.connection.getConnections();
            if (currentVideoId && conns.length > 0 && currentVideoId !== this.lastTrack) {
              this.lastTrack = currentVideoId;
              await this.startPreloadBarrier(
                currentVideoId,
                this.queue?.selectedIndex ?? 0,
                0,
                true,
              );
            }
          }
        }
      }
    },

    releasePreloadHold() {
      if (this.preloadSafetyTimer) {
        clearTimeout(this.preloadSafetyTimer);
        this.preloadSafetyTimer = undefined;
      }
      if (this.preloadHoldRelease) {
        this.preloadHoldRelease();
        this.preloadHoldRelease = undefined;
      }
      this.holdingVideoId = undefined;
    },

    jumpToVideo(
      videoId?: string,
      index?: number,
      startAt = 0,
      cueOnly = false,
    ) {
      const player = this.playerApi;
      if (!player) return;

      const currentId = player.getVideoData()?.video_id;
      if (videoId && currentId === videoId) return;

      const openPlayerPage = () => {
        const queueEl = document.querySelector<
          HTMLElement & {
            queue?: {
              store?: {
                store?: { dispatch: (action: unknown) => void };
              };
            };
          }
        >('#queue');
        queueEl?.queue?.store?.store?.dispatch({
          type: 'SET_PLAYER_PAGE_INFO',
          payload: { open: true },
        });
      };

      // 1. Prefer matching by videoId inside the synced queue (never trust a stale index alone)
      if (videoId && this.queue) {
        const listIdx = this.queue.videoList.findIndex(
          (item) => item?.videoId === videoId,
        );
        if (listIdx >= 0) {
          this.queue.setIndex(listIdx);
          openPlayerPage();
          return;
        }
        const flatIdx = this.queue.flatItems.findIndex(
          (item) => item?.videoId === videoId,
        );
        if (flatIdx >= 0) {
          this.queue.setIndex(flatIdx);
          openPlayerPage();
          return;
        }
      }

      // 2. Fallback to explicit index if it matches videoId (or if videoId wasn't provided)
      if (
        typeof index === 'number' &&
        index >= 0 &&
        this.queue &&
        (!videoId || this.queue.videoList[index]?.videoId === videoId)
      ) {
        if (this.queue.selectedIndex !== index) {
          this.queue.setIndex(index);
          openPlayerPage();
          return;
        }
      }

      // 3. Direct player API teleport when queue doesn't contain the video yet
      if (videoId) {
        const extPlayer = player as MusicPlayer & {
          cueVideoById?: (id: string, startSeconds?: number) => void;
          loadVideoById?: (id: string, startSeconds?: number) => void;
        };
        if (cueOnly && typeof extPlayer.cueVideoById === 'function') {
          extPlayer.cueVideoById(videoId, startAt);
        } else if (typeof extPlayer.loadVideoById === 'function') {
          extPlayer.loadVideoById(videoId, startAt);
        }
        openPlayerPage();
      }
    },

    async startPreloadBarrier(
      videoId: string,
      index: number,
      startAt: number,
      autoPlay: boolean,
    ) {
      if (this.connection?.mode !== 'host' || !this.playerApi) return;
      const peerIds = this.connection
        .getConnections()
        .filter((c) => c.open)
        .map((c) => c.peer);
      if (peerIds.length === 0) return;

      if (!this.preloadCoordinator) {
        this.preloadCoordinator = new PreloadCoordinator();
      }

      const player = this.playerApi;
      this.ignoreChange = true;
      this.releasePreloadHold();
      this.holdingVideoId = videoId;
      this.preloadHoldRelease = holdMediaPaused(
        () => player.pauseVideo(),
        () => document.querySelector<HTMLVideoElement>('#movie_player video'),
      );

      const notify = (msg: string) =>
        this.api?.handleAddToToastAction?.(createAddToToastAction(msg));

      notify(
        t('plugins.music-together.toast.preload-progress', {
          ready: 0,
          total: peerIds.length + 1,
        }),
      );

      const prepareId = this.preloadCoordinator.start(
        videoId,
        peerIds,
        5000,
        async (status) => {
          if (this.connection?.mode !== 'host') {
            this.releasePreloadHold();
            return;
          }
          this.releasePreloadHold();
          const sentAt = Date.now();
          await this.connection.broadcast('START_SYNC', {
            prepareId,
            videoId: status.videoId,
            index,
            startAt,
            sentAt,
            autoPlay,
          });
          const media = document.querySelector<HTMLVideoElement>(
            '#movie_player video',
          );
          if (media && Math.abs(media.currentTime - startAt) > 0.1) {
            player.seekTo(startAt);
          }
          if (autoPlay) {
            player.playVideo();
          }
          setTimeout(() => {
            this.ignoreChange = false;
          }, 120);
          notify(
            t(
              status.timedOut
                ? 'plugins.music-together.toast.preload-timeout'
                : 'plugins.music-together.toast.preload-complete',
              {
                ready: status.readyCount,
                total: status.totalCount,
              },
            ),
          );
        },
      );

      await this.connection.broadcast('PREPARE_TRACK', {
        prepareId,
        videoId,
        index,
        startAt,
        autoPlay,
      });

      const hostReady = await waitForMediaReady(
        videoId,
        () => this.playerApi?.getVideoData()?.video_id,
        () => document.querySelector<HTMLVideoElement>('#movie_player video'),
        4500,
      );
      if (hostReady) {
        this.preloadCoordinator.markHostReady(videoId, prepareId);
      }
    },

    onMediaPlaying(event: Event) {
      // YouTube can report buffering for a while after the media clock resumes.
      if (event.target === document.querySelector('#movie_player video'))
        this.sendProgress(true);
    },

    sendProgress(playing = false) {
      if (this.connection?.mode !== 'host' || !this.playerApi) return;
      const media = document.querySelector<HTMLVideoElement>(
        '#movie_player video',
      );
      const reported = this.playerApi.getPlayerState();
      const running =
        media && !media.paused && !media.seeking && media.readyState >= 3;
      const state = playing || (reported === 3 && running) ? 1 : reported;
      const currentTime = media?.currentTime ?? this.playerApi.getCurrentTime();
      const duration = media?.duration ?? 0;
      const currentIndex = this.queue?.selectedIndex ?? 0;
      const currentVideoId = this.playerApi.getVideoData()?.video_id;

      this.connection.broadcast('SYNC_PROGRESS', {
        index: currentIndex,
        videoId: currentVideoId,
        progress: currentTime,
        state,
        sentAt: Date.now(),
      });

      // Near the end of the current track, speculatively preload the next track for everyone
      if (state === 1 && shouldPreloadNext(currentTime, duration, 15)) {
        const nextVideoId =
          this.queue?.videoList[currentIndex + 1]?.videoId ??
          this.queue?.flatItems[currentIndex + 1]?.videoId;
        if (nextVideoId && nextVideoId !== this.lastPreloadedNextId) {
          this.lastPreloadedNextId = nextVideoId;
          warmNextTrack(nextVideoId);
          void this.connection.broadcast('PRELOAD_NEXT', {
            videoId: nextVideoId,
          });
        }
      }
    },

    async videoStateChangeListener() {
      if (this.connection?.mode === 'host') {
        this.sendProgress();
        return;
      }
      if (this.connection?.mode !== 'guest') return;
      if (this.ignoreChange) return;
      if (this.permission !== 'all') return;

      const state = this.playerApi?.getPlayerState();
      if (state !== 1 && state !== 2) return;

      await this.connection.broadcast('SYNC_PROGRESS', {
        // progress: this.playerApi?.getCurrentTime(),
        state: this.playerApi?.getPlayerState(),
        // index: this.queue?.selectedIndex ?? 0,
      });
    },

    /* connection */
    async onHost() {
      this.popups.host.showManualCopy('');
      this.connection = new Connection(this.turn);
      const wait = await this.connection.waitForReady().catch(() => null);
      if (!wait) return false;

      if (!this.me) this.me = getDefaultProfile(this.connection.id);

      this.profiles = {};
      this.putProfile(this.connection.id, {
        ...this.me,
        id: this.connection.id,
      });

      this.queue?.setOwner({
        ...this.me,
        id: this.connection.id,
      });
      const rawItems =
        this.queue?.flatItems?.map(
          (it) =>
            ({
              videoId: it!.videoId,
              ownerId: this.connection!.id,
            }) satisfies VideoData,
        ) ?? [];
      this.queue?.setVideoList(rawItems, false);
      this.queue?.syncQueueOwner();
      this.queue?.initQueue();
      this.queue?.injection();

      this.connection.onConnections((connection) => {
        if (!connection) {
          this.api?.handleAddToToastAction?.(
            createAddToToastAction(
              t('plugins.music-together.toast.disconnected'),
            ),
          );
          this.onStop();
          return;
        }

        if (!connection.open) {
          this.preloadCoordinator?.removePeer(connection.peer);
          this.api?.handleAddToToastAction?.(
            createAddToToastAction(
              t('plugins.music-together.toast.user-disconnected', {
                name: this.profiles[connection.peer]?.name,
              }),
            ),
          );
          this.putProfile(connection.peer, undefined);
        }
      });

      const listener = async (
        event: ConnectionEventUnion,
        conn?: DataConnection | null,
      ) => {
        this.ignoreChange = true;

        switch (event.type) {
          case 'CLEAR_QUEUE': {
            if (conn && this.permission === 'host-only') {
              await this.connection?.broadcast('SYNC_QUEUE', {
                videoList: this.queue?.videoList ?? [],
              });
              return;
            }

            this.queue?.clear();
            await this.connection?.broadcast('CLEAR_QUEUE', null);
            break;
          }
          case 'SET_INDEX': {
            this.queue?.setIndex(event.payload.index);
            await this.connection?.broadcast('SET_INDEX', {
              index: event.payload.index,
            });
            break;
          }
          case 'ADD_SONGS': {
            if (conn && this.permission === 'host-only') {
              await this.connection?.broadcast('SYNC_QUEUE', {
                videoList: this.queue?.videoList ?? [],
              });
              return;
            }

            const videoList: VideoData[] = event.payload.videoList.map(
              (it) => ({
                ...it,
                ownerId: it.ownerId ?? conn?.peer ?? this.connection!.id,
              }),
            );

            await this.queue?.addVideos(videoList, event.payload.index);
            await this.connection?.broadcast(
              'ADD_SONGS',
              {
                ...event.payload,
                videoList,
              },
              event.after,
            );

            const afterevent = event.after?.at(0);
            if (afterevent?.type === 'SET_INDEX') {
              this.queue?.setIndex(afterevent.payload.index);
            }

            break;
          }
          case 'REMOVE_SONG': {
            if (conn && this.permission === 'host-only') {
              await this.connection?.broadcast('SYNC_QUEUE', {
                videoList: this.queue?.videoList ?? [],
              });
              return;
            }

            this.queue?.removeVideo(event.payload.index);
            await this.connection?.broadcast('REMOVE_SONG', event.payload);
            break;
          }
          case 'MOVE_SONG': {
            if (conn && this.permission === 'host-only') {
              await this.connection?.broadcast('SYNC_QUEUE', {
                videoList: this.queue?.videoList ?? [],
              });
              break;
            }

            this.queue?.moveItem(
              event.payload.fromIndex,
              event.payload.toIndex,
            );
            await this.connection?.broadcast('MOVE_SONG', event.payload);
            break;
          }
          case 'IDENTIFY': {
            if (!event.payload || !conn) {
              console.warn(
                'Music Together [Host]: Received "IDENTIFY" event without payload or connection',
              );
              break;
            }

            this.api?.handleAddToToastAction?.(
              createAddToToastAction(
                t('plugins.music-together.toast.user-connected', {
                  name: event.payload.profile.name,
                }),
              ),
            );
            this.putProfile(conn.peer, event.payload.profile);
            break;
          }
          case 'SYNC_PROFILE': {
            await this.connection?.broadcast('SYNC_PROFILE', {
              profiles: this.profiles,
            });

            break;
          }
          case 'PERMISSION': {
            await this.connection?.broadcast('PERMISSION', this.permission);
            this.popups.guest.setPermission(this.permission);
            this.popups.host.setPermission(this.permission);
            this.popups.setting.setPermission(this.permission);
            break;
          }
          case 'SYNC_QUEUE': {
            await this.connection?.broadcast('SYNC_QUEUE', {
              videoList: this.queue?.videoList ?? [],
            });
            // Late-joiner catch-up: immediately send current track & timestamp to the joining peer only
            if (conn && this.playerApi) {
              const videoId = this.playerApi.getVideoData()?.video_id;
              if (videoId) {
                const media = document.querySelector<HTMLVideoElement>(
                  '#movie_player video',
                );
                const state = this.playerApi.getPlayerState();
                this.connection?.sendTo(conn, 'SYNC_PROGRESS', {
                  index: this.queue?.selectedIndex ?? 0,
                  videoId,
                  progress:
                    media?.currentTime ?? this.playerApi.getCurrentTime(),
                  state: state === 2 ? 2 : 1,
                  sentAt: Date.now(),
                });
              }
            }
            break;
          }
          case 'SYNC_PROGRESS': {
            let permissionLevel = 0;
            if (this.permission === 'all') permissionLevel = 2;
            if (this.permission === 'playlist') permissionLevel = 1;
            if (this.permission === 'host-only') permissionLevel = 0;
            if (!conn) permissionLevel = 3;

            if (permissionLevel >= 2) {
              if (typeof event.payload?.progress === 'number') {
                const currentTime = this.playerApi?.getCurrentTime() ?? 0;
                if (Math.abs(event.payload.progress - currentTime) > 3)
                  this.playerApi?.seekTo(event.payload.progress);
              }
              if (this.playerApi?.getPlayerState() !== event.payload?.state) {
                if (event.payload?.state === 2) this.playerApi?.pauseVideo();
                if (event.payload?.state === 1) this.playerApi?.playVideo();
              }
            }
            if (permissionLevel >= 1) {
              if (typeof event.payload?.index === 'number') {
                const nowIndex = this.queue?.selectedIndex ?? 0;

                if (nowIndex !== event.payload.index) {
                  this.queue?.setIndex(event.payload.index);
                }
              }
            }

            break;
          }
          case 'PRELOAD_NEXT': {
            if (event.payload?.videoId) {
              warmNextTrack(event.payload.videoId);
            }
            break;
          }
          case 'TRACK_READY': {
            if (conn && event.payload?.videoId && event.payload.ready) {
              this.preloadCoordinator?.markPeerReady(
                conn.peer,
                event.payload.videoId,
                event.payload.prepareId,
              );
              const progress = this.preloadCoordinator?.getProgress();
              if (
                progress &&
                this.preloadCoordinator?.isPendingFor(
                  event.payload.videoId,
                  event.payload.prepareId,
                )
              ) {
                this.api?.handleAddToToastAction?.(
                  createAddToToastAction(
                    t('plugins.music-together.toast.preload-progress', {
                      ready: progress.readyCount,
                      total: progress.totalCount,
                    }),
                  ),
                );
              }
            }
            break;
          }
          case 'PREPARE_TRACK':
          case 'START_SYNC':
            break;
          case 'CONNECTION_CLOSED': {
            this.preloadCoordinator?.cancel();
            this.queue?.off(listener);
            break;
          }
          default: {
            console.warn('Music Together [Host]: Unknown Event', event);
            break;
          }
        }

        if (event.after) {
          const now = event.after.shift();
          if (now) {
            now.after = event.after;
            await listener(now, conn);
          }
        }
      };
      this.connection.on(listener);
      this.queue?.on(listener);

      setTimeout(() => {
        this.ignoreChange = false;
      }, 16); // wait 1 frame
      return true;
    },

    async onJoin() {
      this.connection = new Connection(this.turn);
      const wait = await this.connection.waitForReady().catch(() => null);
      if (!wait) return false;

      this.profiles = {};

      const id = await this.showPrompt(
        t('plugins.music-together.name'),
        t('plugins.music-together.dialog.enter-host'),
      );
      if (typeof id !== 'string') return false;

      const connection = await this.connection.connect(id).catch(() => false);
      if (!connection) return false;
      this.connection.onConnections((connection) => {
        if (!connection?.open) {
          this.api?.handleAddToToastAction?.(
            createAddToToastAction(
              t('plugins.music-together.toast.disconnected'),
            ),
          );
          this.onStop();
        }
      });

      let resolveIgnore: number | null = null;
      const queueListener = async (event: ConnectionEventUnion) => {
        this.ignoreChange = true;
        switch (event.type) {
          case 'CLEAR_QUEUE': {
            await this.connection?.broadcast('CLEAR_QUEUE', null);
            break;
          }
          case 'SET_INDEX': {
            await this.connection?.broadcast('SET_INDEX', {
              index: event.payload.index,
            });
            break;
          }
          case 'ADD_SONGS': {
            await this.connection?.broadcast(
              'ADD_SONGS',
              {
                ...event.payload,
                videoList: event.payload.videoList.map((it) => ({
                  ...it,
                  ownerId: it.ownerId ?? this.connection!.id,
                })),
              },
              event.after,
            );
            break;
          }
          case 'REMOVE_SONG': {
            await this.connection?.broadcast('REMOVE_SONG', event.payload);
            break;
          }
          case 'MOVE_SONG': {
            await this.connection?.broadcast('MOVE_SONG', event.payload);
            break;
          }
          case 'SYNC_PROGRESS': {
            if (this.permission === 'host-only')
              await this.connection?.broadcast('SYNC_QUEUE', undefined);
            else
              await this.connection?.broadcast('SYNC_PROGRESS', event.payload);
            break;
          }
        }

        if (typeof resolveIgnore === 'number') clearTimeout(resolveIgnore);
        resolveIgnore = window.setTimeout(() => {
          this.ignoreChange = false;
        }, 16); // wait 1 frame
      };
      const listener = async (event: ConnectionEventUnion) => {
        this.ignoreChange = true;
        switch (event.type) {
          case 'CLEAR_QUEUE': {
            this.queue?.clear();
            break;
          }
          case 'SET_INDEX': {
            this.queue?.setIndex(event.payload.index);
            break;
          }
          case 'ADD_SONGS': {
            const videoList: VideoData[] = event.payload.videoList.map(
              (it) => ({
                ...it,
                ownerId: it.ownerId ?? this.connection!.id,
              }),
            );

            await this.queue?.addVideos(videoList, event.payload.index);

            const afterevent = event.after?.at(0);
            if (afterevent?.type === 'SET_INDEX') {
              this.queue?.setIndex(afterevent.payload.index);
            }

            break;
          }
          case 'REMOVE_SONG': {
            this.queue?.removeVideo(event.payload.index);
            break;
          }
          case 'MOVE_SONG': {
            this.queue?.moveItem(
              event.payload.fromIndex,
              event.payload.toIndex,
            );
            break;
          }
          case 'IDENTIFY': {
            console.warn(
              'Music Together [Guest]: Received "IDENTIFY" event from guest',
            );
            break;
          }
          case 'SYNC_QUEUE': {
            if (Array.isArray(event.payload?.videoList)) {
              await this.queue?.setVideoList(event.payload.videoList);
            }
            break;
          }
          case 'SYNC_PROFILE': {
            if (!event.payload) {
              console.warn(
                'Music Together [Guest]: Received "SYNC_PROFILE" event without payload',
              );
              break;
            }

            Object.entries(event.payload.profiles).forEach(([id, profile]) => {
              this.putProfile(id, profile);
            });
            break;
          }
          case 'SYNC_PROGRESS': {
            const update = event.payload;
            const player = this.playerApi;
            if (!update || !player) break;
            const { index, videoId, progress, state, sentAt } = update;

            // If we are holding playback for a synchronized preload, do not let SYNC_PROGRESS start us early.
            if (this.holdingVideoId) {
              if (videoId && player.getVideoData()?.video_id !== videoId) {
                this.jumpToVideo(videoId, index, 0, true);
              }
              break;
            }

            if (videoId && player.getVideoData()?.video_id !== videoId) {
              this.jumpToVideo(videoId, index, progress ?? 0, false);
              break;
            }
            if (
              typeof index === 'number' &&
              index >= 0 &&
              this.queue &&
              this.queue.selectedIndex !== index
            ) {
              this.queue.setIndex(index);
              break;
            }
            if (state !== 1 && state !== 2) break;
            if (this.lastTrack !== videoId) {
              this.lastTrack = videoId;
              this.lastCorrection = undefined;
            }
            const media = document.querySelector<HTMLVideoElement>(
              '#movie_player video',
            );
            if (state === 2 && player.getPlayerState() !== 2)
              player.pauseVideo();
            if (
              typeof progress === 'number' &&
              Number.isFinite(progress) &&
              progress >= 0 &&
              media &&
              media.readyState >= 2 &&
              !media.seeking
            ) {
              const now = performance.now();
              const age = Date.now() - (sentAt ?? Date.now());
              // Ignore large wall-clock differences between devices.
              const target =
                progress +
                (state === 1 && age > 0 && age < 100 ? age / 1000 : 0);
              if (
                Math.abs(target - media.currentTime) > 0.065 &&
                (state === 2 || now - (this.lastCorrection ?? -Infinity) > 600)
              ) {
                this.lastCorrection = now;
                // Allow a short decoder restart when seeking a playing track.
                player.seekTo(target + (state === 1 ? 0.025 : 0));
              }
            }
            if (
              state === 1 &&
              player.getPlayerState() !== 1 &&
              player.getPlayerState() !== 3
            )
              player.playVideo();
            break;
          }
          case 'PREPARE_TRACK': {
            const payload = event.payload;
            const player = this.playerApi;
            if (!payload || !player) break;
            const { prepareId, videoId, index, startAt } = payload;

            this.lastTrack = videoId;
            this.lastCorrection = undefined;

            // Block YouTube Music auto-play immediately until START_SYNC arrives.
            this.releasePreloadHold();
            const generation = ++this.prepareGeneration;
            this.holdingVideoId = videoId;
            this.preloadHoldRelease = holdMediaPaused(
              () => player.pauseVideo(),
              () =>
                document.querySelector<HTMLVideoElement>('#movie_player video'),
            );
            this.preloadSafetyTimer = setTimeout(() => {
              if (generation === this.prepareGeneration) {
                this.releasePreloadHold();
              }
            }, 6500);

            this.jumpToVideo(videoId, index, startAt ?? 0, true);

            // If queue navigation didn't switch the video within 300ms, force-load it directly.
            setTimeout(() => {
              if (
                generation === this.prepareGeneration &&
                this.holdingVideoId === videoId &&
                this.playerApi?.getVideoData()?.video_id !== videoId
              ) {
                const extPlayer = this.playerApi as (MusicPlayer & {
                  cueVideoById?: (id: string, startSeconds?: number) => void;
                  loadVideoById?: (id: string, startSeconds?: number) => void;
                }) | null;
                if (typeof extPlayer?.cueVideoById === 'function') {
                  extPlayer.cueVideoById(videoId, startAt ?? 0);
                } else if (typeof extPlayer?.loadVideoById === 'function') {
                  extPlayer.loadVideoById(videoId, startAt ?? 0);
                } else {
                  this.api?.navigate?.(
                    `/watch?v=${encodeURIComponent(videoId)}`,
                  );
                }
              }
            }, 300);

            this.api?.handleAddToToastAction?.(
              createAddToToastAction(
                t('plugins.music-together.toast.preload-guest'),
              ),
            );

            const ready = await waitForMediaReady(
              videoId,
              () => this.playerApi?.getVideoData()?.video_id,
              () =>
                document.querySelector<HTMLVideoElement>('#movie_player video'),
              4500,
            );

            // Abort if a newer preparation started or Music Together stopped while buffering.
            if (
              generation !== this.prepareGeneration ||
              this.connection?.mode !== 'guest'
            ) {
              break;
            }

            const media = document.querySelector<HTMLVideoElement>(
              '#movie_player video',
            );
            if (
              ready &&
              media &&
              Math.abs(media.currentTime - (startAt ?? 0)) > 0.1
            ) {
              player.seekTo(startAt ?? 0);
            }

            await this.connection?.broadcast('TRACK_READY', {
              prepareId,
              videoId,
              ready,
            });
            break;
          }
          case 'START_SYNC': {
            const payload = event.payload;
            const player = this.playerApi;
            if (!payload || !player) break;
            const { videoId, index, startAt, sentAt, autoPlay } = payload;

            // Invalidate a pending PREPARE_TRACK so its readiness seek cannot rewind playback.
            this.prepareGeneration += 1;
            this.releasePreloadHold();

            if (videoId && player.getVideoData()?.video_id !== videoId) {
              this.jumpToVideo(videoId, index, startAt ?? 0, false);
              if (autoPlay) player.playVideo();
              break;
            }

            const media = document.querySelector<HTMLVideoElement>(
              '#movie_player video',
            );
            const age = Date.now() - (sentAt ?? Date.now());
            const target =
              (startAt ?? 0) +
              (autoPlay && age > 0 && age < 150 ? age / 1000 : 0);

            if (media && Math.abs(target - media.currentTime) > 0.05) {
              player.seekTo(target);
            }
            if (autoPlay) {
              player.playVideo();
            }
            break;
          }
          case 'PRELOAD_NEXT': {
            if (event.payload?.videoId) {
              warmNextTrack(event.payload.videoId);
            }
            break;
          }
          case 'TRACK_READY':
            break;
          case 'PERMISSION': {
            if (!event.payload) {
              console.warn(
                'Music Together [Guest]: Received "PERMISSION" event without payload',
              );
              break;
            }

            this.permission = event.payload;
            this.popups.guest.setPermission(this.permission);
            this.popups.host.setPermission(this.permission);
            this.popups.setting.setPermission(this.permission);

            const permissionLabel = t(
              `plugins.music-together.menu.permission.${this.permission}`,
            );

            this.api?.handleAddToToastAction?.(
              createAddToToastAction(
                t('plugins.music-together.toast.permission-changed', {
                  permission: permissionLabel,
                }),
              ),
            );
            break;
          }
          case 'CONNECTION_CLOSED': {
            this.queue?.off(queueListener);
            break;
          }
          default: {
            console.warn('Music Together [Guest]: Unknown Event', event);
            break;
          }
        }

        if (typeof resolveIgnore === 'number') clearTimeout(resolveIgnore);
        resolveIgnore = window.setTimeout(() => {
          this.ignoreChange = false;
        }, 16); // wait 1 frame
      };

      this.connection.on(listener);
      this.queue?.on(queueListener);

      if (!this.me) this.me = getDefaultProfile(this.connection.id);
      this.queue?.injection();
      this.queue?.setOwner({
        ...this.me,
        id: this.connection.id,
      });

      const progress = Array.from(
        document.querySelectorAll<
          HTMLElement & {
            _update: (...args: unknown[]) => void;
          }
        >('tp-yt-paper-progress'),
      );
      const rollbackList = progress.map((progress) => {
        const original = progress._update;
        progress._update = (...args) => {
          const now = args[0];

          if (this.permission === 'all' && typeof now === 'number') {
            const currentTime = this.playerApi?.getCurrentTime() ?? 0;
            if (Math.abs(now - currentTime) > 3)
              this.connection?.broadcast('SYNC_PROGRESS', {
                progress: now,
                state: this.playerApi?.getPlayerState(),
              });
          }

          original.call(progress, ...args);
        };

        return () => {
          progress._update = original;
        };
      });
      this.rollbackInjector = () => {
        rollbackList.forEach((rollback) => rollback());
      };

      await this.connection.broadcast('IDENTIFY', {
        profile: {
          id: this.connection.id,
          handleId: this.me.handleId,
          name: this.me.name,
          thumbnail: this.me.thumbnail,
        },
      });

      await this.connection.broadcast('SYNC_PROFILE', undefined);
      await this.connection.broadcast('PERMISSION', undefined);

      this.queue?.clear();
      this.queue?.syncQueueOwner();
      this.queue?.initQueue();

      await this.connection.broadcast('SYNC_QUEUE', undefined);

      return true;
    },

    onStop() {
      this.prepareGeneration += 1;
      this.releasePreloadHold();
      this.popups.host.showManualCopy('');
      this.preloadCoordinator?.cancel();
      this.lastPreloadedNextId = undefined;
      this.lastTrack = undefined;
      this.lastCorrection = undefined;
      if (this.connection?.mode !== 'disconnected') {
        this.connection?.disconnect();
      }
      this.queue?.rollbackInjection();
      this.queue?.removeQueueOwner();
      if (this.rollbackInjector) {
        this.rollbackInjector();
        this.rollbackInjector = undefined;
      }

      this.profiles = {};
      this.popups.host.setUsers(Object.values(this.profiles));
      this.popups.guest.setUsers(Object.values(this.profiles));

      this.popups.host.dismiss();
      this.popups.guest.dismiss();
      this.popups.setting.dismiss();
    },

    /* methods */
    putProfile(id: string, profile?: Profile) {
      if (profile === undefined) {
        delete this.profiles[id];
      } else {
        this.profiles[id] = profile;
      }

      this.popups.host.setUsers(Object.values(this.profiles));
      this.popups.guest.setUsers(Object.values(this.profiles));
    },

    showSpinner() {
      this.elements.icon.style.setProperty('display', 'none');
      this.elements.spinner.removeAttribute('hidden');
      this.elements.spinner.setAttribute('active', '');
    },

    hideSpinner() {
      this.elements.icon.style.removeProperty('display');
      this.elements.spinner.removeAttribute('active');
      this.elements.spinner.setAttribute('hidden', '');
    },

    async initMyProfile() {
      const session = window as Window & {
        yt?: { config_?: { LOGGED_IN?: boolean } };
        ytcfg?: { get?: (key: string) => unknown };
      };
      if (
        !(session.ytcfg?.get?.('LOGGED_IN') ?? session.yt?.config_?.LOGGED_IN)
      ) {
        const { handleId, name, thumbnail } = getDefaultProfile('');
        this.me = { handleId, name, thumbnail };
        this.popups.setting.setProfile(thumbnail);
        this.popups.host.setProfile(thumbnail);
        this.popups.guest.setProfile(thumbnail);
        return;
      }
      const accountButton = await waitForElement<HTMLElement>(
        '#right-content > ytmusic-settings-button *:where(tp-yt-paper-icon-button,yt-icon-button,.ytmusic-settings-button)',
        {
          maxRetry: 10000,
        },
      );

      accountButton?.click();
      setTimeout(async () => {
        const renderer = await waitForElement<HTMLElement & { data: unknown }>(
          'ytd-active-account-header-renderer',
          {
            maxRetry: 10000,
          },
        );
        if (!accountButton || !renderer) {
          console.warn('Music Together: Cannot find account');
          this.me = getDefaultProfile(this.connection?.id ?? '');
          return;
        }

        const accountData = renderer.data as RawAccountData;
        this.me = {
          handleId:
            accountData.channelHandle.runs[0].text ??
            accountData.accountName.runs[0].text,
          name: accountData.accountName.runs[0].text,
          thumbnail: accountData.accountPhoto.thumbnails[0].url,
        };

        if (this.me.thumbnail) {
          this.popups.host.setProfile(this.me.thumbnail);
          this.popups.guest.setProfile(this.me.thumbnail);
          this.popups.setting.setProfile(this.me.thumbnail);
        }
        accountButton?.click(); // close menu
      }, 0);
    },
    /* hooks */

    start({ ipc }) {
      this.ipc = ipc;
      this.showPrompt = (title: string, label: string) =>
        ipc.invoke('music-together:prompt', title, label) as Promise<string>;
      this.api = document.querySelector<AppElement>('ytmusic-app');

      /* setup */
      const nav =
        document.querySelector('ytmusic-nav-bar #right-content') ??
        document.querySelector('#right-content');
      const account = nav?.querySelector(':scope > ytmusic-settings-button');
      if (account) account.insertAdjacentHTML('beforebegin', settingHTML);
      else nav?.insertAdjacentHTML('afterbegin', settingHTML);
      const setting = document.querySelector<HTMLElement>(
        '#music-together-setting-button',
      );
      const icon = document.querySelector<SVGElement>(
        '#music-together-setting-button > svg',
      );
      const spinner = document.querySelector<HTMLElement>(
        '#music-together-setting-button > tp-yt-paper-spinner-lite',
      );
      if (!setting || !icon || !spinner) {
        console.warn('Music Together: Cannot inject html');
        console.log(setting, icon, spinner);
        return;
      }

      this.elements = {
        setting,
        icon,
        spinner,
      };

      document.addEventListener('playing', this.onMediaPlaying, true);
      this.stateInterval = window.setInterval(() => this.sendProgress(), 150);

      /* UI */
      const hostPopup = createHostPopup({
        onItemClick: (id) => {
          if (id === 'music-together-close') {
            this.onStop();
            this.api?.handleAddToToastAction?.(
              createAddToToastAction(t('plugins.music-together.toast.closed')),
            );
            hostPopup.dismiss();
          }

          if (id === 'music-together-copy-id') {
            navigator.clipboard
              .writeText(this.connection?.id ?? '')
              .then(() => {
                this.api?.handleAddToToastAction?.(
                  createAddToToastAction(
                    t('plugins.music-together.toast.id-copied'),
                  ),
                );
                hostPopup.dismiss();
              })
              .catch(() => {
                this.api?.handleAddToToastAction?.(
                  createAddToToastAction(
                    t('plugins.music-together.toast.id-copy-failed'),
                  ),
                );
                hostPopup.showManualCopy(this.connection?.id ?? '');
              });
          }

          if (id === 'music-together-permission') {
            if (this.permission === 'all') this.permission = 'host-only';
            else if (this.permission === 'playlist') this.permission = 'all';
            else if (this.permission === 'host-only')
              this.permission = 'playlist';
            this.connection?.broadcast('PERMISSION', this.permission);

            hostPopup.setPermission(this.permission);
            guestPopup.setPermission(this.permission);
            settingPopup.setPermission(this.permission);

            const permissionLabel = t(
              `plugins.music-together.menu.permission.${this.permission}`,
            );
            this.api?.handleAddToToastAction?.(
              createAddToToastAction(
                t('plugins.music-together.toast.permission-changed', {
                  permission: permissionLabel,
                }),
              ),
            );
            const item = hostPopup.items.find((it) => it?.element.id === id);
            if (item?.type === 'item') {
              item.setText(t('plugins.music-together.menu.set-permission'));
            }
          }
        },
      });
      const guestPopup = createGuestPopup({
        onItemClick: (id) => {
          if (id === 'music-together-disconnect') {
            this.onStop();
            this.api?.handleAddToToastAction?.(
              createAddToToastAction(
                t('plugins.music-together.toast.disconnected'),
              ),
            );
            guestPopup.dismiss();
          }
        },
      });
      const settingPopup = createSettingPopup({
        onItemClick: async (id) => {
          if (id === 'music-together-turn') {
            settingPopup.dismiss();
            const fields = (await ipc.invoke(
              'music-together:turn',
              this.turn?.urls ?? '',
              this.turn?.username ?? '',
            )) as string[] | null;
            if (!fields) return;
            const urls = fields[0].trim();
            const username = fields[1].trim();
            const credential = fields[2];
            const notify = (message: string) =>
              this.api?.handleAddToToastAction?.(
                createAddToToastAction(message),
              );
            if (!urls) {
              this.turn = undefined;
              notify(t('plugins.music-together.toast.turn-reset'));
              return;
            }
            if (!validTurnUrl(urls) || !username || !credential) {
              notify(t('plugins.music-together.toast.turn-invalid'));
              return;
            }
            this.turn = { urls, username, credential };
            notify(t('plugins.music-together.toast.turn-set'));
            return;
          }
          if (id === 'music-together-host') {
            settingPopup.dismiss();
            this.showSpinner();
            const result = await this.onHost();
            this.hideSpinner();

            if (result) {
              navigator.clipboard
                .writeText(this.connection?.id ?? '')
                .then(() => {
                  this.api?.handleAddToToastAction?.(
                    createAddToToastAction(
                      t('plugins.music-together.toast.id-copied'),
                    ),
                  );
                  hostPopup.showAtAnchor(setting);
                })
                .catch(() => {
                  this.api?.handleAddToToastAction?.(
                    createAddToToastAction(
                      t('plugins.music-together.toast.id-copy-failed'),
                    ),
                  );
                  hostPopup.showManualCopy(this.connection?.id ?? '');
                  hostPopup.showAtAnchor(setting);
                });
            } else {
              this.api?.handleAddToToastAction?.(
                createAddToToastAction(
                  t('plugins.music-together.toast.host-failed'),
                ),
              );
            }
          }

          if (id === 'music-together-join') {
            settingPopup.dismiss();
            this.showSpinner();
            const result = await this.onJoin();
            this.hideSpinner();

            if (result) {
              this.api?.handleAddToToastAction?.(
                createAddToToastAction(
                  t('plugins.music-together.toast.joined'),
                ),
              );
              guestPopup.showAtAnchor(setting);
            } else {
              this.api?.handleAddToToastAction?.(
                createAddToToastAction(
                  t('plugins.music-together.toast.join-failed'),
                ),
              );
            }
          }
        },
      });
      this.popups = {
        host: hostPopup,
        guest: guestPopup,
        setting: settingPopup,
      };
      setting.addEventListener('click', () => {
        let popup = settingPopup;
        if (this.connection?.mode === 'host') popup = hostPopup;
        if (this.connection?.mode === 'guest') popup = guestPopup;

        if (popup.isShowing()) popup.dismiss();
        else popup.showAtAnchor(setting);
      });

      /* account data getter */
      this.initMyProfile();
    },
    onPlayerApiReady(playerApi) {
      this.queue = new Queue({
        owner: {
          id: this.connection?.id ?? '',
          ...this.me!,
        },
        getProfile: (id) => this.profiles[id],
      });
      this.playerApi = playerApi;

      this.playerApi.addEventListener(
        'onStateChange',
        this.videoStateChangeListener,
      );
      document.addEventListener('videodatachange', this.videoChangeListener);
    },
    stop() {
      document.removeEventListener('playing', this.onMediaPlaying, true);
      this.turn = undefined;
      const dividers = Array.from(
        document.querySelectorAll('.music-together-divider'),
      );
      dividers.forEach((divider) => divider.remove());

      this.elements?.setting?.remove();
      this.onStop();
      if (typeof this.stateInterval === 'number')
        clearInterval(this.stateInterval);
      if (this.playerApi)
        this.playerApi.removeEventListener(
          'onStateChange',
          this.videoStateChangeListener,
        );
      if (this.videoChangeListener)
        document.removeEventListener(
          'videodatachange',
          this.videoChangeListener,
        );
    },
  },
});
