// Real media source replacement and delayed play(), without an account/network.
// Transport decoding is synthetic here; the separate Opus test covers the codec.
export async function checkDelayedNativeStartup(
  modules: Record<string, string>,
  explicitPause: boolean,
  pauseMs?: number,
  variation?:
    | 'late alignment'
    | 'short prefix'
    | 'periodic exhaustion'
    | 'interrupted periodic verification'
    | 'extended periodic prefix'
    | 'delayed opening'
    | 'sparse opening'
    | 'quiet opening'
    | 'faster'
    | 'slower'
    | 'late pause'
    | 'pause with a stale event timestamp'
    | 'rapid resume'
    | 'batched rates'
    | 'batched pauses'
    | 'held reload'
    | 'held reload with delayed seeked'
    | 'held reload superseded during seek'
    | 'held reload superseded without track id'
    | 'held reload after paused seek completion'
    | 'held reload first seek without track id'
    | 'held reload restarted during seek'
    | 'held reload replaced by another track'
    | 'player pause before native pause'
    | 'seek during player pause'
    | 'seek on resume from player pause'
    | 'rate change during player pause'
    | 'zero-delay player pause'
    | 'zero-delay player pause without native pause'
    | 'zero-delay player pause with a seek on resume'
    | 'newer held seek'
    | 'seek before playing'
    | 'seek before playing without startup seek'
    | 'seek during startup'
    | 'seek without track id'
    | 'return to startup position'
    | 'seek before startup position is observed'
    | 'clamped startup position'
    | 'manual zero after clamp'
    | 'seek before metadata and play'
    | 'fragment startup'
    | 'decimal fragment startup'
    | 'repeated fragment startup',
) {
  type Waveform = typeof import('../../src/plugins/gapless-playback/waveform');
  const { createGaplessPlayback } = await import(modules.controller);
  const { concat, frame, mediaHeader } = await import(modules['gapless-ump']);
  const { wav } = await import(modules['gapless-audio']);
  const { matchWaveform } = (await import(modules.waveform)) as Waveform;
  const controller = createGaplessPlayback() as {
    status(): {
      event: string;
      active: boolean;
      successes: number;
      fallbacks: number;
      [key: string]: unknown;
    };
    stop(): void;
  };
  const player = document.createElement('div');
  player.id = 'movie_player';
  const video = document.createElement('video');
  player.append(video);
  document.body.append(player);
  const queue = document.createElement('div');
  queue.id = 'queue';
  document.body.append(queue);
  const model = { id: 'A', state: 1, hasTrackId: true };
  const seekBeforePlaying =
    variation === 'seek before playing' ||
    variation === 'seek before playing without startup seek' ||
    variation === 'seek during startup' ||
    variation === 'seek without track id' ||
    variation === 'return to startup position' ||
    variation === 'seek before startup position is observed' ||
    variation === 'clamped startup position' ||
    variation === 'manual zero after clamp';
  const seekDuringLoad = variation === 'seek before metadata and play';
  const supersededWithoutId =
    variation === 'held reload superseded without track id';
  const reloadAfterPausedSeek =
    variation === 'held reload after paused seek completion';
  const firstSeekWithoutId =
    variation === 'held reload first seek without track id';
  const supersededCorrection =
    variation === 'held reload superseded during seek' ||
    supersededWithoutId ||
    reloadAfterPausedSeek;
  const replacedCorrection =
    variation === 'held reload replaced by another track';
  const restartedCorrection =
    variation === 'held reload restarted during seek' || replacedCorrection;
  const fragment =
    variation === 'fragment startup'
      ? '#t=15'
      : variation === 'decimal fragment startup'
        ? '#t=15.'
        : variation === 'repeated fragment startup'
          ? '#t=15&t=25'
          : undefined;
  const fragmentPosition = variation === 'repeated fragment startup' ? 25 : 15;
  const heldReload =
    seekBeforePlaying ||
    seekDuringLoad ||
    variation === 'held reload' ||
    firstSeekWithoutId ||
    variation === 'held reload with delayed seeked' ||
    supersededCorrection ||
    restartedCorrection ||
    variation === 'newer held seek' ||
    fragment != null;
  const lateAlignment = variation === 'late alignment';
  const delayedOpening =
    variation === 'delayed opening' ||
    variation === 'sparse opening' ||
    variation === 'quiet opening';
  const shortPrefix = variation === 'short prefix';
  const periodic =
    variation === 'periodic exhaustion' ||
    variation === 'interrupted periodic verification' ||
    variation === 'extended periodic prefix';
  const measureBoundary =
    lateAlignment || delayedOpening || shortPrefix || periodic;
  const nativeDuration =
    seekBeforePlaying || seekDuringLoad
      ? 173
      : heldReload
        ? 123
        : measureBoundary
          ? 16
          : 12;
  Object.assign(player, {
    getVideoData: () => ({ video_id: model.hasTrackId ? model.id : undefined }),
    getPlayerState: () => model.state,
    getDuration: () => (model.id === 'A' ? 200 : nativeDuration),
    getCurrentTime: () =>
      model.id === 'A' ? 174 + video.currentTime : video.currentTime,
    preloadVideoByPlayerVars: () =>
      fetch(
        'https://r1.test.googlevideo.com/videoplayback?range=0-4095&itag=251&clen=8192',
      ),
  });
  Object.assign(queue, {
    queue: {
      getItems: () =>
        ['A', 'B'].map((videoId) => ({
          playlistPanelVideoRenderer: {
            videoId,
            selected: videoId === model.id,
          },
        })),
    },
  });
  const context = new AudioContext(
    measureBoundary ? { sampleRate: 48000 } : {},
  );
  const createDelay = context.createDelay.bind(context);
  let delay: DelayNode | undefined;
  context.createDelay = (maximum) => (delay = createDelay(maximum));
  const buffer = context.createBuffer(
    1,
    Math.round(
      context.sampleRate *
        (periodic
          ? variation === 'extended periodic prefix'
            ? 12.633
            : 9.993
          : shortPrefix
            ? 8.853
            : delayedOpening
              ? 12.633
              : lateAlignment
                ? 10.233
                : 12),
    ),
    context.sampleRate,
  );
  const samples =
    heldReload || measureBoundary
      ? new Float32Array(context.sampleRate * nativeDuration)
      : buffer.getChannelData(0);
  let seed = 23;
  const nextBytes = new ArrayBuffer(44 + samples.length * 2),
    view = new DataView(nextBytes);
  const word = (at: number, value: string) =>
    [...value].forEach((character, index) =>
      view.setUint8(at + index, character.charCodeAt(0)),
    );
  word(0, 'RIFF');
  view.setUint32(4, nextBytes.byteLength - 8, true);
  word(8, 'WAVE');
  word(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, context.sampleRate, true);
  view.setUint32(28, context.sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  word(36, 'data');
  view.setUint32(40, samples.length * 2, true);
  for (let index = 0; index < samples.length; index++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const level =
      variation === 'rate change during player pause' &&
      index < context.sampleRate * 0.6
        ? 0.2
        : 1;
    // Allow initial alignment, then make individual blocks ambiguous until
    // the last second of the prefix. Both sources contain the same signal.
    const time = index / context.sampleRate;
    let noise = (seed / 0xffffffff - 0.5) * 12000 * level;
    if (
      (lateAlignment && time >= 4 && time < 9.14) ||
      (periodic && time >= 4 && time < 9.993)
    )
      noise = 5000 * Math.sin(2 * Math.PI * 250 * time);
    if (shortPrefix && (time < 0.92 || (time >= 5.2 && time < 8.23)))
      noise = 5000 * Math.sin(2 * Math.PI * 250 * time);
    // Short identifiable bursts separated by ambiguous audio. Both the
    // prefix and the delayed native source play the exact same samples.
    if (time < 7.55 && time % 0.85 >= 0.2) {
      if (variation === 'sparse opening')
        noise = 5000 * Math.sin(2 * Math.PI * 250 * time);
      if (variation === 'quiet opening') noise = 0;
    }
    const value = Math.round(
      pauseMs == null
        ? noise
        : noise * 0.4 + (samples[index - 1] ?? 0) * 32768 * 0.6,
    );
    samples[index] = value / 32768;
    view.setInt16(44 + index * 2, value, true);
  }
  if (heldReload || measureBoundary)
    buffer.copyToChannel(samples.subarray(0, buffer.length), 0);
  context.decodeAudioData = async () => buffer;
  window.fetch = async (input) => {
    const from = Number(
      new URL(String(input)).searchParams.get('range')!.split('-')[0],
    );
    const bytes = new Uint8Array(4096);
    if (!from) bytes.set([26, 69, 223, 163]);
    return new Response(
      concat(
        mediaHeader('B', from),
        frame(21, new Uint8Array([1, ...bytes])),
        frame(22, [1]),
      ),
      {
        headers: { 'content-type': 'application/vnd.yt-ump' },
      },
    );
  };
  const source = context.createMediaElementSource(video);
  document.dispatchEvent(
    new CustomEvent('peard:audio-source-created', {
      detail: {
        audioContext: context,
        audioSource: source,
        mediaElement: video,
      },
    }),
  );
  const analyser = context.createAnalyser();
  source.connect(analyser).connect(context.destination);
  const analyserWindow = analyser.fftSize / context.sampleRate;
  const urls = [
    URL.createObjectURL(new Blob([wav(2)], { type: 'audio/wav' })),
    URL.createObjectURL(new Blob([nextBytes], { type: 'audio/wav' })),
  ];
  const wait = (ms: number) =>
    new Promise((resolve) => setTimeout(resolve, ms));
  const until = async (check: () => boolean, label: string) => {
    const deadline = Date.now() + (delayedOpening || periodic ? 16000 : 12000);
    while (!check() && Date.now() < deadline) await wait(15);
    if (!check())
      throw Error(label + ': ' + JSON.stringify(controller.status()));
  };
  const energy = () => {
    const data = new Float32Array(analyser.fftSize);
    analyser.getFloatTimeDomainData(data);
    return data.reduce((sum, value) => sum + value * value, 0) / data.length;
  };
  async function recordOutput() {
    // Capture in the audio render thread, including while the page thread is busy.
    const recorder = URL.createObjectURL(
      new Blob(
        [
          `
      class Recorder extends AudioWorkletProcessor {
        constructor() {
          super();
          this.blocks = [];
          this.port.onmessage = ({ data }) => {
            if (data === 'mark') {
              this.port.postMessage(this.blocks.length);
              return;
            }
            const firstFrame = this.firstFrame ?? currentFrame;
            const start = typeof data === 'number'
              ? Math.min(this.blocks.length, Math.max(0, Math.ceil(
                  (Math.round(data * sampleRate) - firstFrame) / 128
                )))
              : 0;
            const joined = new Float32Array((this.blocks.length - start) * 128);
            for (let i = start; i < this.blocks.length; i++)
              joined.set(this.blocks[i], (i - start) * 128);
            this.port.postMessage(joined, [joined.buffer]);
          };
        }
        process(inputs) {
          this.firstFrame ??= currentFrame;
          const channel = inputs[0][0];
          this.blocks.push(channel ? channel.slice() : new Float32Array(128));
          return true;
        }
      }
      registerProcessor('pause-test-recorder', Recorder);
    `,
        ],
        { type: 'text/javascript' },
      ),
    );
    try {
      await context.audioWorklet.addModule(recorder);
    } finally {
      URL.revokeObjectURL(recorder);
    }
    const capture = new AudioWorkletNode(context, 'pause-test-recorder');
    analyser.connect(capture).connect(context.destination);
    const mark = () =>
      new Promise<number>((resolve) => {
        capture.port.onmessage = ({ data }) => resolve(data);
        capture.port.postMessage('mark');
      });
    const read = async (fromAudioTime?: number) => {
      const pcm = await new Promise<Float32Array>((resolve) => {
        capture.port.onmessage = ({ data }) => resolve(data);
        capture.port.postMessage(fromAudioTime ?? null);
      });
      analyser.disconnect(capture);
      capture.disconnect();
      capture.port.close();
      return pcm;
    };
    return { mark, read };
  }
  async function measurePause(ms: number) {
    const seekOnResume =
      variation === 'zero-delay player pause with a seek on resume';
    const onlyPlayerPause =
      variation === 'zero-delay player pause without native pause' ||
      seekOnResume;
    const lateNativePause =
      variation === 'zero-delay player pause' || onlyPlayerPause;
    const nativeDelay = lateNativePause ? 0 : 0.32;
    delay!.delayTime.value = nativeDelay;
    await wait(450);
    const { mark, read } = await recordOutput();
    await wait(160);
    const blockMainThread = (duration: number) => {
      const end = performance.now() + duration;
      while (performance.now() < end) {
        /* Simulate a busy renderer. */
      }
    };
    let resumed: Promise<void> | undefined;
    if (variation === 'rapid resume') {
      // Briefly withhold a seekable range so the audio around the pause can be
      // identified independently of how fast the native decoder seeks.
      let availableAt: number | undefined;
      const nativeSeekable = Object.getOwnPropertyDescriptor(
        HTMLMediaElement.prototype,
        'seekable',
      )!.get!;
      Object.defineProperty(video, 'seekable', {
        get: () => {
          const now = performance.now();
          availableAt ??= now + 45;
          return now < availableAt ? { length: 0 } : nativeSeekable.call(video);
        },
      });
      video.addEventListener(
        'seeked',
        () => {
          model.state = 1;
          resumed = video.play();
          blockMainThread(210);
        },
        { capture: true, once: true },
      );
    }
    const nativeBeforePause = video.currentTime;
    let selected: number | undefined;
    let playingAfterReload = 0;
    const eventsBeforeMetadata: string[] = [];
    if (heldReload) {
      const nativeSeek = Object.getOwnPropertyDescriptor(
        HTMLMediaElement.prototype,
        'currentTime',
      )!.set!;
      model.state = 2;
      selected = 115;
      const nextEvent = (event: 'seeked' | 'loadedmetadata') =>
        new Promise<void>((resolve) =>
          video.addEventListener(event, () => resolve(), { once: true }),
        );
      const seekCompleted = nextEvent('seeked');
      if (firstSeekWithoutId) model.hasTrackId = false;
      nativeSeek.call(video, selected);
      await seekCompleted;
      if (firstSeekWithoutId) model.hasTrackId = true;
      if (fragment) video.src = urls[1] + fragment;
      else video.load();
      video.addEventListener('playing', () => playingAfterReload++);
      const startupEvent =
        variation === 'seek before playing without startup seek' ||
        firstSeekWithoutId
          ? 'loadedmetadata'
          : 'seeked';
      const returnToStartup = variation === 'return to startup position';
      const startupComplete = returnToStartup
        ? undefined
        : nextEvent(startupEvent);
      // The same source's native startup seek must not replace the user anchor.
      if (
        startupEvent === 'seeked' &&
        !fragment &&
        variation !== 'seek before startup position is observed'
      )
        nativeSeek.call(
          video,
          variation === 'clamped startup position' ||
            variation === 'manual zero after clamp'
            ? 200
            : selected - 0.35,
        );
      if (seekBeforePlaying) {
        if (variation === 'seek during startup' || returnToStartup) {
          video.addEventListener(
            'seeking',
            () => {
              if (
                (!returnToStartup && !video.seeking) ||
                Math.abs(video.currentTime - 114.65) > 0.01
              )
                return;
              selected = 168;
              nativeSeek.call(video, selected);
            },
            { capture: true, once: true },
          );
          if (returnToStartup) {
            let returnCompleted = false;
            video.addEventListener(
              'seeked',
              function onReturnSeeked(event) {
                if (!event.isTrusted || video.seeking) return;
                if (
                  selected === 168 &&
                  Math.abs(video.currentTime - 168) < 0.01
                ) {
                  // Returning to the startup target while both native seeks
                  // are pending can leave Chromium without a completion.
                  // Capture keeps the return ahead of the controller's
                  // observation of the intermediate seek's completion.
                  selected = 114.65;
                  nativeSeek.call(video, selected);
                } else if (
                  selected === 114.65 &&
                  Math.abs(video.currentTime - 114.65) < 0.01
                ) {
                  returnCompleted = true;
                  video.removeEventListener('seeked', onReturnSeeked, true);
                }
              },
              true,
            );
            await until(
              () => returnCompleted,
              'The return to the startup position did not settle',
            );
          } else await startupComplete;
          if (selected !== (returnToStartup ? 114.65 : 168))
            throw Error('The user seek did not overlap the startup seek');
        } else if (variation === 'seek before startup position is observed') {
          video.addEventListener(
            'durationchange',
            () => {
              selected = 168;
              nativeSeek.call(video, selected);
            },
            { capture: true, once: true },
          );
          await startupComplete;
        } else if (
          variation === 'clamped startup position' ||
          variation === 'manual zero after clamp'
        ) {
          await startupComplete;
          if (variation === 'manual zero after clamp') {
            if (!video.paused || video.currentTime !== nativeDuration)
              throw Error('The media did not settle paused at the end');
            model.state = 1;
            selected = 0;
            const newestSeekComplete = nextEvent('seeked');
            nativeSeek.call(video, selected);
            await newestSeekComplete;
          }
        } else {
          await startupComplete;
          const newestSeekComplete = nextEvent('seeked');
          if (variation === 'seek without track id') model.hasTrackId = false;
          selected = 168;
          nativeSeek.call(video, selected);
          await newestSeekComplete;
          model.hasTrackId = true;
        }
      } else if (seekDuringLoad) {
        video.addEventListener(
          'loadstart',
          () => {
            selected = 168;
            nativeSeek.call(video, selected);
            void video.play().catch(() => {});
          },
          { once: true },
        );
        for (const type of ['play', 'waiting']) {
          video.addEventListener(
            type,
            (event) => {
              if (
                event.isTrusted &&
                video.readyState === 0 &&
                video.currentTime === 168
              )
                eventsBeforeMetadata.push(type);
            },
            { once: true },
          );
        }
        await until(
          () => !video.seeking && video.currentTime >= 168.18,
          'The native seek did not advance during held reload',
        );
      } else {
        await video.play();
        await until(
          () =>
            !video.seeking &&
            video.currentTime >=
              (fragment
                ? fragmentPosition + 0.18
                : firstSeekWithoutId
                  ? 0.18
                  : 115.18),
          'Reload did not advance while paused',
        );
      }
      if (variation === 'newer held seek') {
        selected = 118.25;
        nativeSeek.call(video, selected);
        await until(
          () => !video.seeking && video.currentTime >= 118.43,
          'Newer seek did not advance while paused',
        );
      }
    }
    if (variation === 'faster') video.playbackRate = 2;
    if (variation === 'slower') video.playbackRate = 0.5;
    if (variation === 'batched rates') {
      video.playbackRate = 2;
      blockMainThread(115);
      video.playbackRate = 1;
    }
    if (variation === 'batched pauses') {
      model.state = 3;
      video.pause();
      blockMainThread(115);
      void video.play().catch(() => {});
      blockMainThread(65);
    }
    if (!heldReload) {
      model.state = 2;
      if (variation === 'pause with a stale event timestamp') {
        video.addEventListener(
          'pause',
          (event) => {
            Object.defineProperty(event, 'timeStamp', {
              value: event.timeStamp - 180,
            });
          },
          { capture: true, once: true },
        );
      }
      if (lateNativePause) {
        await until(() => energy() < 1e-8, 'No output mute for player pause');
        const positionAtMute = video.currentTime;
        await until(
          () => video.currentTime >= positionAtMute + 0.16,
          'Native media did not advance while the output was muted',
        );
      }
      if (!onlyPlayerPause) video.pause();
    }
    if (variation === 'late pause') blockMainThread(360);
    await wait(ms);
    if (variation === 'rapid resume')
      await until(
        () => resumed != null,
        'No rapid resume during seeked dispatch',
      );
    const silence = energy();
    // Mark the captured PCM stream before asking the renderer to resume.
    const resumeBlock = heldReload || seekOnResume ? await mark() : undefined;
    const beforeResume = video.currentTime;
    const playsBeforeResume = playingAfterReload;
    const pausedBeforeResume = video.paused;
    let completionBlock: number | undefined;
    let positionWhileNotificationDelayed: number | undefined;
    let pauseAfterSeek:
      | { rate: number; position: number; trusted: boolean }
      | undefined;
    let restarted: Promise<void> | undefined;
    if (restartedCorrection) {
      video.addEventListener(
        'seeking',
        () => {
          if (video.playbackRate !== 0) return;
          if (replacedCorrection) {
            model.hasTrackId = false;
            video.addEventListener(
              'loadedmetadata',
              () => {
                selected = 0;
                model.id = 'C';
                model.hasTrackId = true;
              },
              { capture: true, once: true },
            );
          }
          video.load();
          restarted = video.play();
        },
        { capture: true, once: true },
      );
    }
    const delaySeeked =
      variation === 'held reload with delayed seeked' ||
      supersededCorrection ||
      seekOnResume;
    const correctionCompleted = delaySeeked
      ? new Promise<void>((resolve) => {
          if (supersededCorrection) {
            video.addEventListener(
              'seeking',
              () => {
                selected = 118.25;
                if (supersededWithoutId) model.hasTrackId = false;
                video.currentTime = selected;
              },
              { capture: true, once: true },
            );
          }
          const delayNotification = (event: Event) => {
            if (video.seeking) return;
            video.removeEventListener('seeked', delayNotification, true);
            if (reloadAfterPausedSeek) {
              model.state = 2;
              video.pause();
              void (async () => {
                await mark();
                pauseAfterSeek = {
                  rate: video.playbackRate,
                  position: video.currentTime,
                  trusted: event.isTrusted,
                };
                const loaded = new Promise<void>((loadedMetadata) => {
                  video.addEventListener(
                    'loadedmetadata',
                    () => loadedMetadata(),
                    {
                      once: true,
                    },
                  );
                });
                video.load();
                await loaded;
                completionBlock = await mark();
                model.state = 1;
                await video.play();
                resolve();
              })();
              return;
            }
            event.stopImmediatePropagation();
            void (async () => {
              // Chromium has settled the seek. Only its notification to the
              // controller is delayed, meanwhile the audio thread keeps rendering.
              await wait(225);
              positionWhileNotificationDelayed = video.currentTime;
              completionBlock = await mark();
              if (supersededWithoutId) model.hasTrackId = true;
              video.dispatchEvent(new Event('seeked'));
              resolve();
            })();
          };
          video.addEventListener('seeked', delayNotification, true);
        })
      : undefined;
    model.state = 1;
    if (seekOnResume) {
      selected = 9.25;
      video.currentTime = selected;
    }
    if (variation === 'faster' || variation === 'slower')
      video.playbackRate = 1;
    await (resumed ?? video.play());
    if (restartedCorrection) {
      await until(
        () => restarted != null,
        'Reload did not interrupt the held seek',
      );
      await restarted;
    }
    await correctionCompleted;
    await wait(480);
    const pcm = await read();

    // Locate the two sides of the muted interval, then match actual PCM back
    // to the WAV. Keep the correlation windows clear of either gate edge.
    const block = 128;
    const active = Array.from(
      { length: Math.floor(pcm.length / block) },
      (_, i) =>
        pcm
          .slice(i * block, (i + 1) * block)
          .some((value) => Math.abs(value) > 1e-4),
    );
    const first = active.indexOf(true);
    const silenceAt = active.findIndex(
      (flag, i) => !flag && i > first && !active[i + 1] && !active[i + 2],
    );
    const audibleAgain = active.findIndex((flag, i) => flag && i > silenceAt);
    if (first < 0 || silenceAt < first + 4 || audibleAgain < silenceAt + 3)
      throw Error('Missing the muted interval in the output PCM');
    const match = (start: number, end: number, near: number) => {
      const probe = pcm.slice(start * block, end * block);
      const result =
        matchWaveform(samples, probe, near, context.sampleRate) ??
        (heldReload && near === selected
          ? matchWaveform(
              samples,
              probe,
              variation === 'return to startup position'
                ? 168
                : variation === 'clamped startup position' ||
                    firstSeekWithoutId ||
                    reloadAfterPausedSeek ||
                    (restartedCorrection && !replacedCorrection)
                  ? 0
                  : fragment
                    ? fragmentPosition
                    : 115,
              context.sampleRate,
            )
          : undefined);
      if (!result) throw Error('Unrecognized pause/resume output');
      return result.at;
    };
    const lastHeard =
      (match(silenceAt - 4, silenceAt - 1, nativeBeforePause - nativeDelay) +
        4 * block) /
      context.sampleRate;
    const firstResumed =
      (match(
        audibleAgain + 1,
        audibleAgain + 4,
        selected ?? nativeBeforePause,
      ) -
        block) /
      context.sampleRate;
    return {
      lastHeard,
      firstResumed,
      silence,
      delayAfter: delay!.delayTime.value,
      selected,
      beforeResume,
      playsBeforeResume,
      pausedBeforeResume,
      eventsBeforeMetadata,
      firstAudibleBlock: audibleAgain,
      resumeBlock,
      completionBlock,
      positionWhileNotificationDelayed,
      pauseAfterSeek,
      playbackRateAfterResume: video.playbackRate,
    };
  }
  async function measurePauseBeforeNativePause() {
    const { mark, read } = await recordOutput();
    await until(
      () => !video.paused && video.currentTime >= 0.08,
      'Native playback did not start behind the prefix',
    );
    const beforePause = controller.status();
    model.state = 2;
    await until(
      () =>
        controller.status().event === 'pause-recovery' ||
        controller.status().reason === 'paused',
      'Player pause was not observed',
    );
    const seekOnResume = variation === 'seek on resume from player pause';
    const seekWhilePaused =
      variation === 'seek during player pause' || seekOnResume;
    const changeRateWhilePaused =
      variation === 'rate change during player pause';
    const heard = Number(controller.status().heardSeconds);
    const nativeAtPause = video.currentTime;
    const selectedPosition = 4.25;
    const mutedFrom = await mark();
    if (seekWhilePaused || changeRateWhilePaused) {
      const event = seekWhilePaused ? 'seeked' : 'ratechange';
      const changed = new Promise<void>((resolve) => {
        video.addEventListener(event, () => resolve(), { once: true });
      });
      if (seekWhilePaused) video.currentTime = selectedPosition;
      else video.playbackRate = 1.5;
      await changed;
    }
    const untilAudioTime = context.currentTime + 0.14;
    await until(
      () => context.currentTime >= untilAudioTime,
      'No audio rendered during the logical pause',
    );
    const mutedTo = await mark();
    const nativeWasPlaying = !video.paused;
    video.pause();
    const resumeBlock = await mark();
    let selection = selectedPosition;
    let completionBlock: number | undefined;
    const completion = seekOnResume
      ? new Promise<void>((resolve) => {
          const defer = (event: Event) => {
            if (video.seeking) return;
            video.removeEventListener('seeked', defer, true);
            event.stopImmediatePropagation();
            void (async () => {
              await wait(225);
              completionBlock = await mark();
              video.dispatchEvent(new Event('seeked'));
              resolve();
            })();
          };
          video.addEventListener('seeked', defer, true);
        })
      : undefined;
    model.state = 1;
    if (seekOnResume) {
      selection = 4.75;
      video.currentTime = selection;
    }
    await video.play();
    await completion;
    await until(
      () => !controller.status().active && energy() > 1e-5,
      'Native audio did not resume after the player pause',
    );
    let firstResumed: number | undefined;
    if (seekWhilePaused)
      await until(
        () => video.currentTime >= selection + 0.08,
        'Selected media did not resume',
      );
    const pcm = await read();
    let audibleBlock: number | undefined;
    let lastHeard: number | undefined;
    const active = (block: number) =>
      pcm
        .subarray(block * 128, (block + 1) * 128)
        .some((sample) => Math.abs(sample) > 1e-4);
    if (seekWhilePaused || changeRateWhilePaused) {
      let block = resumeBlock;
      while (block * 128 < pcm.length && !active(block)) block++;
      const matchBlocks = (start: number, end: number, near: number) =>
        matchWaveform(
          samples,
          pcm.subarray(start * 128, end * 128),
          near,
          context.sampleRate,
        );
      const match =
        matchBlocks(
          block + 1,
          block + 4,
          seekWhilePaused ? selection : heard,
        ) ??
        (changeRateWhilePaused
          ? matchBlocks(block + 1, block + 4, nativeAtPause)
          : undefined);
      if (match) firstResumed = (match.at - 128) / context.sampleRate;
      audibleBlock = block;
      if (changeRateWhilePaused) {
        let tail = mutedFrom - 1;
        while (tail >= 4 && !active(tail)) tail--;
        const match = matchBlocks(tail - 3, tail, heard);
        if (match) lastHeard = (match.at + 4 * 128) / context.sampleRate;
      }
    }
    return {
      prefixWasActive: beforePause.event === 'bridge-start',
      nativeWasPlaying,
      mutedBlocks: mutedTo - mutedFrom,
      audibleSamples: pcm
        .subarray(mutedFrom * 128, mutedTo * 128)
        .filter((sample) => Math.abs(sample) > 1e-4).length,
      firstResumed,
      lastHeard,
      completionBlock,
      audibleBlock,
      rateAfterResume: video.playbackRate,
      resumed: !video.paused,
    };
  }
  let resumeTimer: ReturnType<typeof setTimeout> | undefined;
  let loadingStarted: { wallTime: number; audioTime: number } | undefined;
  try {
    const boundaryOutput = measureBoundary ? await recordOutput() : undefined;
    const seeks: number[] = [];
    if (shortPrefix || periodic)
      video.addEventListener('seeking', () => seeks.push(video.currentTime));
    const loadingOutput =
      !explicitPause && pauseMs == null && variation == null
        ? await recordOutput()
        : undefined;
    video.src = urls[0];
    await video.play();
    await context.resume();
    await until(
      () => controller.status().event === 'ready',
      'No prepared prefix',
    );
    video.addEventListener('ended', () => {
      if (model.id !== 'A') return;
      model.id = 'B';
      model.state = 3;
      video.src = urls[1];
      loadingStarted = {
        wallTime: performance.now(),
        audioTime: context.currentTime,
      };
    });
    await until(() => loadingStarted != null, 'No native source replacement');
    const nativeStartAt =
      loadingStarted!.wallTime +
      (shortPrefix || periodic ? 2320 : delayedOpening ? 6250 : 1200);
    // Discard the preceding track's samples from the analyser window.
    const freshBridgeAudioAt = context.currentTime + analyserWindow;
    let bridgeEnergy = 0;
    await until(
      () =>
        video.paused &&
        controller.status().active &&
        context.currentTime >= freshBridgeAudioAt &&
        (bridgeEnergy = energy()) > 1e-5,
      'No audible prefix during native loading',
    );
    const nativePausedDuringLoading = video.paused;
    const bridgeActiveDuringLoading = controller.status().active;
    if (loadingOutput) {
      // Keep native playback blocked for the simulated load while the render
      // thread records bridge PCM, including gaps between page observations.
      await wait(Math.max(0, nativeStartAt - performance.now()));
      // Use the render clock at source replacement, even if this page was
      // busy when the bridge began. Give the preceding PCM one window to drain.
      const pcm = await loadingOutput.read(
        loadingStarted!.audioTime + analyserWindow,
      );
      const block = 128;
      if (pcm.length < 3 * block)
        throw Error('No bridge PCM recorded during loading');
      let silentBlocks = 0;
      for (let offset = 0; offset + block <= pcm.length; offset += block) {
        if (
          pcm
            .subarray(offset, offset + block)
            .some((sample) => Math.abs(sample) > 1e-4)
        ) {
          silentBlocks = 0;
        } else if (++silentBlocks >= 3) {
          throw Error('Bridge PCM went silent during native loading');
        }
      }
    }
    // Sample the loading state before allowing the simulated native startup,
    // even when the renderer runs the observation later than intended.
    resumeTimer = setTimeout(
      () => {
        if (model.state !== 2)
          video
            .play()
            .then(() => {
              model.state = 1;
            })
            .catch(console.error);
      },
      Math.max(0, nativeStartAt - performance.now()),
    );
    let continuity;
    if (boundaryOutput) {
      const start = loadingStarted!.audioTime;
      // Include both the earliest possible handoff after the sparse intro
      // and the end of the decoded prefix.
      const from = shortPrefix || periodic ? 3.6 : delayedOpening ? 7.75 : 9.25;
      const to = shortPrefix ? 10.3 : delayedOpening || periodic ? 14.45 : 11.5;
      if (variation === 'interrupted periodic verification') {
        await until(
          () => context.currentTime >= start + 9.4,
          'No recovery window',
        );
        video.dispatchEvent(new Event('waiting'));
      }
      await until(() => context.currentTime >= start + to, 'No boundary PCM');
      const pcm = await boundaryOutput.read(start + from);
      const first = matchWaveform(
        samples,
        pcm.slice(0, 512),
        from,
        context.sampleRate,
      );
      const last = matchWaveform(
        samples,
        pcm.slice(-512),
        delayedOpening || shortPrefix || periodic ? video.currentTime : 11,
        context.sampleRate,
      );
      if (!first || !last)
        throw Error('Missing PCM on either side of the prefix end');
      let silentFrames = 0;
      for (let i = 0; i + 128 <= pcm.length; i += 128)
        if (pcm.subarray(i, i + 128).every((v) => v === 0)) silentFrames += 128;
      // Compare every rendered block with the reference, including the
      // handoff itself. Endpoint offsets alone can hide a short repeated run.
      let lowCorrelationBlocks = 0;
      if (periodic) {
        for (let i = 0; i + 128 <= pcm.length; i += 128) {
          let xx = 0,
            yy = 0,
            xy = 0;
          for (let j = 0; j < 128; j++) {
            const x = pcm[i + j],
              y = samples[first.at + i + j];
            xx += x * x;
            yy += y * y;
            xy += x * y;
          }
          if (!(xx > 0 && yy > 0 && xy >= 0.99 * Math.sqrt(xx * yy)))
            lowCorrelationBlocks++;
        }
      }
      continuity = {
        lowCorrelationBlocks,
        seeks,
        lastSeconds: last.at / context.sampleRate,
        silentFrames,
        extraFrames: pcm.length - 512 - (last.at - first.at),
        status: controller.status(),
      };
    }
    const logicalPause =
      variation === 'player pause before native pause' ||
      variation === 'seek during player pause' ||
      variation === 'seek on resume from player pause' ||
      variation === 'rate change during player pause';
    const pauseBeforeNativePause = logicalPause
      ? await measurePauseBeforeNativePause()
      : undefined;
    let nativeEnergyAfter: number | undefined;
    if (!logicalPause && explicitPause) {
      // The element is already paused. A real player pause must be detected
      // from state 2 even when there is no second HTML `pause` event.
      model.state = 2;
      await until(() => !controller.status().active, 'Player pause ignored');
    } else if (!logicalPause) {
      await until(
        () =>
          !controller.status().active &&
          (measureBoundary ||
            controller.status().successes === 1 ||
            (pauseMs != null &&
              controller.status().reason === 'native handoff interrupted')),
        'Native output did not take over',
      );
      // Make sure the analyser is measuring native output after the handoff.
      const freshNativeAudioAt = context.currentTime + analyserWindow;
      await until(
        () =>
          !video.paused &&
          !video.seeking &&
          video.readyState >= 3 &&
          context.currentTime >= freshNativeAudioAt &&
          (nativeEnergyAfter = energy()) > 1e-5,
        'No audible native output after handoff',
      );
    }
    const pauseContinuity =
      pauseMs == null ? undefined : await measurePause(pauseMs);
    return {
      continuity,
      pauseContinuity,
      pauseBeforeNativePause,
      nativePausedDuringLoading,
      bridgeActiveDuringLoading,
      bridgeEnergy,
      nativeEnergyAfter: nativeEnergyAfter ?? energy(),
      successes: controller.status().successes,
      fallbacks: controller.status().fallbacks,
      pausedAfter: video.paused,
      state: context.state,
      differenceMs: Number(controller.status().differenceMs),
    };
  } finally {
    clearTimeout(resumeTimer);
    controller.stop();
    video.pause();
    for (const url of urls) URL.revokeObjectURL(url);
    await context.close();
  }
}
