// Real media source replacement and delayed play(), without an account/network.
// Transport decoding is synthetic here; the separate Opus test covers the codec.
export async function checkDelayedNativeStartup(
  modules: Record<string, string>,
  explicitPause: boolean,
  pauseMs?: number,
  variation?:
    | 'faster'
    | 'slower'
    | 'late pause'
    | 'rapid resume'
    | 'batched rates'
    | 'batched pauses'
    | 'held reload'
    | 'newer held seek',
) {
  const { createGaplessPlayback } = await import(modules.controller);
  const { concat, frame, mediaHeader } = await import(modules['gapless-ump']);
  const { wav } = await import(modules['gapless-audio']);
  const { matchWaveform } = await import(modules.waveform);
  const controller = createGaplessPlayback();
  const player = document.createElement('div');
  player.id = 'movie_player';
  const video = document.createElement('video');
  player.append(video);
  document.body.append(player);
  const queue = document.createElement('div');
  queue.id = 'queue';
  document.body.append(queue);
  const model = { id: 'A', state: 1, loading: false };
  const heldReload =
    variation === 'held reload' || variation === 'newer held seek';
  const nativeDuration = heldReload ? 123 : 12;
  Object.assign(player, {
    getVideoData: () => ({ video_id: model.id }),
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
  const context = new AudioContext();
  const createDelay = context.createDelay.bind(context);
  let delay: DelayNode | undefined;
  context.createDelay = (maximum) => (delay = createDelay(maximum));
  const buffer = context.createBuffer(
    1,
    context.sampleRate * 12,
    context.sampleRate,
  );
  const samples = heldReload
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
    const noise = (seed / 0xffffffff - 0.5) * 12000;
    const value = Math.round(
      pauseMs == null
        ? noise
        : noise * 0.4 + (samples[index - 1] ?? 0) * 32768 * 0.6,
    );
    samples[index] = value / 32768;
    view.setInt16(44 + index * 2, value, true);
  }
  if (heldReload) buffer.copyToChannel(samples.subarray(0, buffer.length), 0);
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
  const urls = [
    URL.createObjectURL(new Blob([wav(2)], { type: 'audio/wav' })),
    URL.createObjectURL(new Blob([nextBytes], { type: 'audio/wav' })),
  ];
  const wait = (ms: number) =>
    new Promise((resolve) => setTimeout(resolve, ms));
  const until = async (check: () => boolean, label: string) => {
    const deadline = Date.now() + 12000;
    while (!check() && Date.now() < deadline) await wait(15);
    if (!check())
      throw Error(label + ': ' + JSON.stringify(controller.status()));
  };
  const energy = () => {
    const data = new Float32Array(analyser.fftSize);
    analyser.getFloatTimeDomainData(data);
    return data.reduce((sum, value) => sum + value * value, 0) / data.length;
  };
  async function measurePause(ms: number) {
    // Exercise a known nonzero delay on the real, already committed route.
    delay!.delayTime.value = 0.32;
    await wait(450);
    // Capture in the audio render thread, including while the page thread is busy.
    const recorder = URL.createObjectURL(
      new Blob(
        [
          `
      class Recorder extends AudioWorkletProcessor {
        constructor() {
          super();
          this.blocks = [];
          this.port.onmessage = () => {
            const joined = new Float32Array(this.blocks.length * 128);
            this.blocks.forEach((block, i) => joined.set(block, i * 128));
            this.port.postMessage({ pcm: joined, firstFrame: this.firstFrame }, [joined.buffer]);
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
      const availableAt = performance.now() + 45;
      const nativeSeekable = Object.getOwnPropertyDescriptor(
        HTMLMediaElement.prototype,
        'seekable',
      )!.get!;
      Object.defineProperty(video, 'seekable', {
        get: () =>
          performance.now() < availableAt
            ? { length: 0 }
            : nativeSeekable.call(video),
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
    if (heldReload) {
      const nativeSeek = Object.getOwnPropertyDescriptor(
        HTMLMediaElement.prototype,
        'currentTime',
      )!.set!;
      model.state = 2;
      selected = 115;
      const seekCompleted = new Promise<void>((resolve) =>
        video.addEventListener('seeked', () => resolve(), { once: true }),
      );
      nativeSeek.call(video, selected);
      await seekCompleted;
      video.load();
      // The same source's native startup seek must not replace the user anchor.
      nativeSeek.call(video, selected - 0.35);
      await video.play();
      await until(
        () => !video.seeking && video.currentTime >= 115.18,
        'Reload did not advance while paused',
      );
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
      video.pause();
    }
    if (variation === 'late pause') blockMainThread(360);
    await wait(ms);
    if (variation === 'rapid resume')
      await until(
        () => resumed != null,
        'No rapid resume during seeked dispatch',
      );
    const silence = energy();
    const beforeResume = video.currentTime;
    const resumeAt = context.currentTime;
    model.state = 1;
    if (variation === 'faster' || variation === 'slower')
      video.playbackRate = 1;
    await (resumed ?? video.play());
    await wait(480);
    const { pcm, firstFrame } = await new Promise<{
      pcm: Float32Array;
      firstFrame: number;
    }>((resolve) => {
      capture.port.onmessage = ({ data }) => resolve(data);
      capture.port.postMessage(null);
    });
    analyser.disconnect(capture);
    capture.disconnect();
    capture.port.close();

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
      const result = matchWaveform(
        samples,
        Float32Array.from(pcm.slice(start * block, end * block)),
        near,
        context.sampleRate,
      );
      if (!result) throw Error('Unrecognized pause/resume output');
      return result.at;
    };
    const lastHeard =
      (match(silenceAt - 4, silenceAt - 1, nativeBeforePause - 0.32) +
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
      firstAudioAt: (firstFrame + audibleAgain * block) / context.sampleRate,
      resumeAt,
    };
  }
  let resumeTimer: ReturnType<typeof setTimeout> | undefined;
  try {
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
      model.loading = true;
      resumeTimer = setTimeout(() => {
        if (model.state !== 2)
          video
            .play()
            .then(() => {
              model.state = 1;
            })
            .catch(console.error);
      }, 1200);
    });
    await until(() => model.loading, 'No native source replacement');
    await wait(250);
    const nativePausedDuringLoading = video.paused;
    const bridgeActiveDuringLoading = controller.status().active;
    const bridgeEnergy = energy();
    if (explicitPause) {
      // The element is already paused. A real player pause must be detected
      // from state 2 even when there is no second HTML `pause` event.
      model.state = 2;
      await until(() => !controller.status().active, 'Player pause ignored');
    } else {
      await until(
        () =>
          !controller.status().active &&
          (controller.status().successes === 1 ||
            (pauseMs != null &&
              controller.status().reason === 'native handoff interrupted')),
        'Native output did not take over',
      );
      await wait(100);
    }
    const pauseContinuity =
      pauseMs == null ? undefined : await measurePause(pauseMs);
    return {
      pauseContinuity,
      nativePausedDuringLoading,
      bridgeActiveDuringLoading,
      bridgeEnergy,
      nativeEnergyAfter: energy(),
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
