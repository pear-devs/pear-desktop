// Deterministic state-machine fixture. Real Web Audio is covered separately by
// gapless.electron.test.ts; this clock exposes races without timing-dependent CI.
export async function regressionHarness(
  modules: Record<string, string>,
  order = ['A', 'B', 'C'],
  audioSampleRate = 48000,
  contentLength = 8192,
  prefixSeconds = 12,
) {
  const { createGaplessPlayback } = await import(modules.controller);
  const { concat, frame, mediaHeader } = await import(modules['gapless-ump']);
  const model = {
    id: 'A',
    order,
    paused: false,
    ended: false,
    currentSrc: 'fixture:a',
    playerState: undefined as number | undefined,
    ready: 4,
    readinessReads: 0,
    seekableStart: 0,
    seekableEnd: 300,
    seekableReads: 0,
    seeking: false,
    mediaTime: 100,
    playerTime: undefined as number | undefined,
    clock: 0,
    tail: 'matching',
    tailReads: 0,
    seeks: [] as number[],
    closes: 0,
  };
  const controller = createGaplessPlayback();
  const player = document.createElement('div');
  player.id = 'movie_player';
  const video = document.createElement('video');
  const listeners = new Map<string, Set<EventListenerOrEventListenerObject>>();
  const addEvent = video.addEventListener.bind(
    video,
  ) as EventTarget['addEventListener'];
  const removeEvent = video.removeEventListener.bind(
    video,
  ) as EventTarget['removeEventListener'];
  const addMediaEvent: EventTarget['addEventListener'] = (
    type,
    listener,
    options,
  ) => {
    if (listener) {
      const current = listeners.get(type) ?? new Set();
      current.add(listener);
      listeners.set(type, current);
    }
    addEvent(type, listener, options);
  };
  const removeMediaEvent: EventTarget['removeEventListener'] = (
    type,
    listener,
    options,
  ) => {
    if (listener) listeners.get(type)?.delete(listener);
    removeEvent(type, listener, options);
  };
  Object.defineProperties(video, {
    addEventListener: { value: addMediaEvent },
    removeEventListener: { value: removeMediaEvent },
  });
  player.append(video);
  document.body.append(player);
  const queue = document.createElement('div');
  queue.id = 'queue';
  document.body.append(queue);
  Object.defineProperties(video, {
    paused: { configurable: true, get: () => model.paused },
    ended: { configurable: true, get: () => model.ended },
    currentSrc: { configurable: true, get: () => model.currentSrc },
    readyState: {
      configurable: true,
      get: () => {
        model.readinessReads++;
        return model.ready;
      },
    },
    seekable: {
      configurable: true,
      get: () => {
        model.seekableReads++;
        return {
          length: model.seekableEnd > model.seekableStart ? 1 : 0,
          start: () => model.seekableStart,
          end: () => model.seekableEnd,
        };
      },
    },
    seeking: { configurable: true, get: () => model.seeking },
    currentTime: {
      configurable: true,
      get: () => model.mediaTime,
      set: (value: number) => {
        if (model.playerTime !== undefined)
          model.playerTime += value - model.mediaTime;
        model.mediaTime = value;
        model.seeks.push(value);
        model.seeking = true;
      },
    },
  });
  Object.assign(player, {
    getVideoData: () => ({ video_id: model.id }),
    getPlayerState: () => model.playerState,
    getDuration: () => 200,
    getCurrentTime: () =>
      model.id === 'A' ? 174 : (model.playerTime ?? model.mediaTime - 100),
    preloadVideoByPlayerVars: (vars: { video_id: string }) =>
      fetch(
        `https://r1.test.googlevideo.com/videoplayback?range=0-4095&itag=251&clen=${contentLength}&track=` +
          vars.video_id,
      ),
  });
  Object.assign(queue, {
    queue: {
      getItems: () =>
        model.order.map((videoId) => ({
          playlistPanelVideoRenderer: {
            videoId,
            selected: videoId === model.id,
          },
        })),
    },
  });
  class Param {
    events = [{ value: 1, at: -Infinity }];
    get value() {
      return this.events
        .filter((e) => e.at <= model.clock)
        .sort((a, b) => a.at - b.at)
        .at(-1)!.value;
    }
    set value(value: number) {
      this.events.push({ value, at: model.clock });
    }
    setValueAtTime(value: number, at: number) {
      this.events.push({ value, at });
      return this;
    }
    cancelScheduledValues(at: number) {
      this.events = this.events.filter((e) => e.at < at);
      return this;
    }
  }
  type ProcessEvent = {
    playbackTime: number;
    inputBuffer: { getChannelData(channel: number): Float32Array };
  };
  class Node {
    connections: Node[] = [];
    gain = new Param();
    delayTime = new Param();
    playbackRate = new Param();
    buffer: unknown;
    onended?: () => void;
    onaudioprocess?: (e: ProcessEvent) => void;
    started = false;
    startedAt?: number;
    stopped = false;
    constructor(public kind: string) {
      this.delayTime.value = 0;
    }
    connect(target: Node) {
      this.connections.push(target);
      return target;
    }
    disconnect(target?: Node) {
      if (target)
        this.connections = this.connections.filter((n) => n !== target);
    }
    start(at?: number) {
      this.started = true;
      this.startedAt = at;
    }
    stop() {
      this.stopped = true;
    }
    finish() {
      this.stopped = true;
      this.onended?.();
    }
  }
  const nodes: Node[] = [];
  const node = (kind: string) => {
    const result = new Node(kind);
    nodes.push(result);
    return result;
  };
  const samples = new Float32Array(Math.round(prefixSeconds * audioSampleRate));
  let seed = 23;
  for (let i = 0; i < samples.length; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    samples[i] = (seed / 0xffffffff - 0.5) * 0.35;
  }
  const context = {
    state: 'running',
    get currentTime() {
      return model.clock;
    },
    sampleRate: audioSampleRate,
    destination: node('destination'),
    resume: async () => {},
    close: async () => {
      model.closes++;
    },
    createGain: () => node('gain'),
    createDelay: () => node('delay'),
    createChannelSplitter: () => node('splitter'),
    createChannelMerger: () => node('merger'),
    createScriptProcessor: () => node('processor'),
    createBufferSource: () => node('buffer'),
    createAnalyser() {
      const index = nodes.filter((n) => n.kind === 'analyser').length % 2;
      return Object.assign(node('analyser'), {
        getFloatTimeDomainData(data: Float32Array) {
          model.tailReads++;
          data.fill(0);
          // The native end precedes the notification by 12 ms (80 ms for
          // the late case), before the 200 ms native output delay.
          const gap = model.tail === 'late' ? 0.08 : 0.012;
          const end = data.length - Math.round(audioSampleRate * gap);
          if (model.tail !== 'silent')
            data.set(samples.slice(-2048), end - 2048);
          if (index === 1 && model.tail === 'more audio') data[end + 1] = 0.1;
          if (index === 1 && model.tail === 'mismatch')
            data.fill(0.1, end - 1024, end);
        },
      });
    },
    decodeAudioData: async () => ({
      duration: prefixSeconds,
      numberOfChannels: 2,
      length: samples.length,
      sampleRate: audioSampleRate,
      getChannelData: () => samples,
    }),
  };
  const source = node('element');
  document.dispatchEvent(
    new CustomEvent('peard:audio-source-created', {
      detail: {
        audioContext: context,
        audioSource: source,
        mediaElement: video,
      },
    }),
  );
  source.connect(context.destination);
  const rawFetch = async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    const from = Number(url.searchParams.get('range')!.split('-')[0]);
    const bytes = new Uint8Array(4096);
    if (!from) bytes.set([26, 69, 223, 163]);
    return new Response(
      concat(
        mediaHeader(url.searchParams.get('track')!, from),
        frame(21, new Uint8Array([1, ...bytes])),
        frame(22, [1]),
      ),
      { headers: { 'content-type': 'application/vnd.yt-ump' } },
    );
  };
  window.fetch = rawFetch;
  const nativeOpen = XMLHttpRequest.prototype.open;
  const wait = (ms: number) =>
    new Promise((resolve) => setTimeout(resolve, ms));
  const deadline = Date.now() + 5000;
  while (controller.status().event !== 'ready' && Date.now() < deadline)
    await wait(20);
  if (controller.status().event !== 'ready')
    throw new Error('Regression preload not ready');
  const interval = 2048 / audioSampleRate;
  const stride = Math.max(1, Math.round(audioSampleRate / 6000));
  const toFrame = (seconds: number) =>
    Math.round((seconds * audioSampleRate) / stride) * stride;
  const block = (seconds: number) => {
    const at = toFrame(seconds);
    return samples.slice(at, at + 2048);
  };
  function emitBlock(
    prefix: Float32Array,
    native: Float32Array,
    playbackTime: number,
  ) {
    const monitor = nodes.find(
      (node) => node.kind === 'processor' && node.onaudioprocess,
    );
    if (!monitor?.onaudioprocess) throw new Error('No monitor');
    monitor.onaudioprocess({
      playbackTime,
      inputBuffer: {
        getChannelData: (channel) => (channel === 0 ? prefix : native),
      },
    });
  }
  const h = {
    controller,
    silenceTail() {
      samples.fill(0, samples.length - 1024);
    },
    repeatPassage(from: number, to: number) {
      for (let i = toFrame(from); i < toFrame(to); i++)
        samples[i] = Math.sin((2 * Math.PI * 250 * i) / audioSampleRate) * 0.15;
    },
    model,
    video,
    context,
    rawFetch,
    nativeOpen,
    nodes,
    end() {
      video.dispatchEvent(new Event('ended'));
    },
    next() {
      model.id = 'B';
      model.currentSrc = 'fixture:b';
      model.ended = false;
      model.mediaTime = 100;
    },
    pause() {
      model.paused = true;
      video.dispatchEvent(new Event('pause'));
    },
    timedEvent(type: string, ageMs: number) {
      const event = {
        type,
        isTrusted: true,
        timeStamp: performance.now() - ageMs,
      } as Event;
      for (const listener of [...(listeners.get(type) ?? [])]) {
        if (typeof listener === 'function') listener.call(video, event);
        else listener.handleEvent(event);
      }
    },
    finishSeek() {
      model.seeking = false;
      video.dispatchEvent(new Event('seeked'));
    },
    feedIdentity(
      which: 'matches' | 'other' | 'ambiguous' | 'shared-opening' = 'matches',
      count = Math.ceil(0.52 / interval) + 1,
      sharedBlocks = 3,
    ) {
      const silence = new Float32Array(2048);
      emitBlock(silence, silence, model.clock);
      model.clock += 0.55;
      for (
        let i = 0;
        i < count && !model.seeking && controller.status().active;
        i++
      ) {
        if (i) {
          model.clock += interval;
          model.mediaTime += interval;
          if (model.playerTime !== undefined) model.playerTime += interval;
        }
        const songTime = model.playerTime ?? model.mediaTime - 100;
        const delay = nodes.find((node) => node.kind === 'delay')!.delayTime
          .value;
        const native =
          which === 'other' || (which === 'shared-opening' && i >= sharedBlocks)
            ? block(Math.max(0, songTime - delay) + 4)
            : which === 'ambiguous' && i % 3 === 2
              ? silence
              : block(Math.max(0, songTime - delay));
        emitBlock(silence, native, model.clock);
      }
    },
    finishRecovery(wrongAudio: boolean | 'late mismatch' = false) {
      model.seeking = false;
      video.dispatchEvent(new Event('seeked'));
      const advance = (seconds: number) => {
        model.clock += seconds;
        model.mediaTime += seconds;
        if (model.playerTime !== undefined) model.playerTime += seconds;
      };
      advance(0.33);
      for (
        let i = 0;
        i < Math.ceil(0.65 / interval) && controller.status().active;
        i++
      ) {
        const expected = model.playerTime ?? model.mediaTime - 100;
        const wrong =
          wrongAudio === true || (wrongAudio === 'late mismatch' && i >= 7);
        const native = block(
          wrong ? expected - 4 : Math.max(0, expected - 0.04),
        );
        emitBlock(new Float32Array(native.length), native, model.clock);
        if (controller.status().active) advance(interval);
      }
    },
    feedRepeatedQuantum(nativeOnly: boolean) {
      const prefix = block(model.clock - 0.2);
      const mixed = prefix.slice();
      mixed.copyWithin(1024, 896, 1920);
      emitBlock(nativeOnly ? prefix : mixed, mixed, model.clock);
    },
    feedMatches(
      nativeOffset: number | null = 0,
      count = 24,
      playbackTime = model.clock,
      reuseBlock = false,
      nativeGain = 1,
    ) {
      const initialClock = model.clock;
      for (let i = 0; i < count; i++) {
        const elapsed = i * (reuseBlock ? interval * 0.6 : interval);
        model.clock = initialClock + elapsed;
        const at = (reuseBlock ? initialClock : model.clock) - 0.2;
        const probe = block(at);
        const native =
          nativeOffset === null
            ? new Float32Array(2048)
            : block(at + nativeOffset);
        if (nativeGain !== 1)
          for (let j = 0; j < native.length; j++) native[j] *= nativeGain;
        emitBlock(probe, native, playbackTime + elapsed);
      }
    },
    snapshot() {
      const nativeGate = nodes.find((n) => n.kind === 'gain')!.gain;
      return {
        status: controller.status(),
        prefixes: nodes
          .filter((n) => n.kind === 'buffer')
          .map((n) => ({ started: n.started, stopped: n.stopped })),
        gate: nativeGate.value,
        pendingNativeOpen: nativeGate.events.some(
          (event) => event.value === 1 && event.at > model.clock,
        ),
        prefixGate: nodes.find((n) => n.kind === 'buffer')?.connections[0]?.gain
          .value,
        delay: nodes.find((n) => n.kind === 'delay')!.delayTime.value,
        closes: model.closes,
        mediaTime: model.mediaTime,
        seeks: model.seeks,
      };
    },
  };
  Object.assign(window, { harness: h });
  return h;
}
