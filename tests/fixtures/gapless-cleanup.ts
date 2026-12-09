// Real AudioNodes, with a synthetic media API so analysis cleanup can be reached
// quickly without encoding or contacting a service. The Opus test covers actual
// MediaElementAudioSourceNode playback separately.
export async function checkAnalysisCleanup(
  modules: Record<string, string>,
  outcome: 'pause' | 'rate' | 'complete' | 'pause-after-handoff',
  preparationDelay = 0,
) {
  const { createGaplessPlayback } = await import(modules.controller);
  const { concat, frame, mediaHeader } = await import(modules['gapless-ump']);
  const controller = createGaplessPlayback();
  const player = document.createElement('div');
  player.id = 'movie_player';
  const video = document.createElement('video');
  player.append(video);
  document.body.append(player);
  const queue = document.createElement('div');
  queue.id = 'queue';
  document.body.append(queue);
  const model = {
    id: 'A',
    paused: false,
    seeking: false,
    time: 0,
    timeAt: 0,
    seeks: 0,
  };
  const mediaTime = () =>
    model.id === 'B' && !model.seeking && !model.paused
      ? model.time + Math.max(0, context.currentTime - model.timeAt)
      : model.time;
  Object.defineProperties(video, {
    currentSrc: { get: () => `fixture:${model.id}` },
    paused: { get: () => model.paused },
    readyState: { get: () => 4 },
    seeking: { get: () => model.seeking },
    currentTime: {
      get: mediaTime,
      set: (value: number) => {
        model.time = value;
        model.timeAt = context.currentTime;
        model.seeking = true;
        model.seeks++;
      },
    },
  });
  Object.assign(player, {
    getVideoData: () => ({ video_id: model.id }),
    getDuration: () => 200,
    getCurrentTime: () => (model.id === 'A' ? 174 : mediaTime()),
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
  let delay: DelayNode | undefined;
  const splitters: ChannelSplitterNode[] = [],
    tracedInputs = new Set<AudioNode>();
  const createDelay = context.createDelay.bind(context),
    createSplitter = context.createChannelSplitter.bind(context);
  context.createDelay = (maximum?: number) => {
    delay = createDelay(maximum);
    const connect = delay.connect.bind(delay);
    Object.defineProperty(delay, 'connect', {
      value: (...args: unknown[]) => {
        if (args[0] instanceof ChannelSplitterNode) tracedInputs.add(args[0]);
        return Reflect.apply(connect, delay, args) as unknown;
      },
    });
    return delay;
  };
  context.createChannelSplitter = (channels?: number) => {
    const node = createSplitter(channels);
    splitters.push(node);
    return node;
  };
  const buffer = context.createBuffer(
      1,
      context.sampleRate * 12,
      context.sampleRate,
    ),
    data = buffer.getChannelData(0);
  let seed = 23;
  for (let i = 0; i < data.length; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    data[i] = (seed / 0xffffffff - 0.5) * 0.2;
  }
  context.decodeAudioData = async () => buffer;
  const native = context.createBufferSource();
  native.buffer = buffer;
  native.loop = true;
  document.dispatchEvent(
    new CustomEvent('peard:audio-source-created', {
      detail: {
        audioContext: context,
        audioSource: native,
        mediaElement: video,
      },
    }),
  );
  native.connect(context.destination);
  const analyser = context.createAnalyser();
  native.connect(analyser);
  analyser.connect(context.destination);
  await context.resume();
  let nativeStarted = false;
  window.fetch = async (input: RequestInfo | URL) => {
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
      { headers: { 'content-type': 'application/vnd.yt-ump' } },
    );
  };
  const wait = (ms: number) =>
    new Promise((resolve) => setTimeout(resolve, ms));
  const until = async (
    condition: () => boolean,
    label: string,
    timeout = 8000,
  ) => {
    const deadline = Date.now() + timeout;
    while (!condition() && Date.now() < deadline) await wait(15);
    if (!condition())
      throw new Error(label + ': ' + JSON.stringify(controller.status()));
  };
  try {
    await until(() => controller.status().event === 'ready', 'No prefix');
    await wait(preparationDelay);
    // The mocked seek changes only model.time, not this real audio source.
    // Give it a fixed lead over the bridge, independent of preload/startup time.
    native.start(context.currentTime, 0.2);
    nativeStarted = true;
    video.dispatchEvent(new Event('ended'));
    model.id = 'B';
    model.time = 0.2;
    model.timeAt = context.currentTime;
    await until(() => model.seeks > 0, 'No alignment seek');
    model.seeking = false;
    video.dispatchEvent(new Event('seeked'));
    await until(() => splitters.length === 2, 'No native analysis input');
    const input = splitters[1];
    const connectedBefore = tracedInputs.has(input);
    let delayBefore: number;
    const completed =
      outcome === 'complete' || outcome === 'pause-after-handoff';
    if (completed) {
      await until(
        () =>
          controller.status().event === 'handoff-scheduled' ||
          controller.status().successes === 1,
        'No scheduled switch',
      );
      delayBefore = delay!.delayTime.value;
      await until(
        () =>
          controller.status().successes === 1 && !controller.status().active,
        'No completed switch',
      );
    } else {
      delay!.delayTime.value = 0.1;
      delayBefore = delay!.delayTime.value;
      if (outcome === 'pause') {
        model.paused = true;
        video.dispatchEvent(new Event('pause'));
        await until(
          () => controller.status().event === 'pause-recovery',
          'Unverified pause did not retain a recovery position',
        );
      } else {
        video.playbackRate = 1.25;
        video.dispatchEvent(new Event('ratechange'));
        await until(
          () => !controller.status().active,
          'Attempt did not cancel',
        );
      }
    }
    const samples = new Float32Array(analyser.fftSize);
    const energy = () => {
      analyser.getFloatTimeDomainData(samples);
      return (
        samples.reduce((sum, value) => sum + value * value, 0) / samples.length
      );
    };
    const energyBeforePause = energy();
    if (outcome === 'pause-after-handoff') {
      model.paused = true;
      video.dispatchEvent(new Event('pause'));
      native.stop();
      nativeStarted = false;
      // Allow the analyser history to drain, but measure within the old delay.
      await wait(65);
    } else await wait(150);
    let inputRemained = false;
    try {
      delay!.disconnect(input);
      inputRemained = true;
    } catch (error) {
      if (
        !(error instanceof DOMException) ||
        error.name !== 'InvalidAccessError'
      )
        throw error;
    }
    return {
      connectedBefore,
      inputRemained,
      energy: energy(),
      energyBeforePause,
      contextState: context.state,
      delayBefore,
      delayAfter: delay!.delayTime.value,
      successes: controller.status().successes,
      fallbacks: controller.status().fallbacks,
    };
  } finally {
    controller.stop();
    if (nativeStarted) native.stop();
    await context.close();
  }
}
