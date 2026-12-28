export interface NativeGraph {
  context: AudioContext;
  delay: DelayNode;
  gate: GainNode;
  bus: GainNode;
  tapBeforeDelay(node: AudioNode): () => void;
}

// Called synchronously before Pear/plugins connect the source. Keep the original
// source identity and all connection overloads, but mix the prefix into the same
// downstream graph (including other audio plugins). Never create/close a context.
export function prepareNativeGraph(
  context: AudioContext,
  source: MediaElementAudioSourceNode,
): NativeGraph {
  const connect = source.connect.bind(source),
    disconnect = source.disconnect.bind(source);
  const priorConnect = Object.getOwnPropertyDescriptor(source, 'connect');
  const priorDisconnect = Object.getOwnPropertyDescriptor(source, 'disconnect');
  const delay = context.createDelay(1.1);
  const gate = context.createGain();
  const bus = context.createGain();
  const connectBus = bus.connect.bind(bus);
  const disconnectBus = bus.disconnect.bind(bus);
  try {
    Reflect.apply(connect, source, [delay]);
    delay.connect(gate).connect(bus);
    Object.defineProperties(source, {
      connect: {
        configurable: true,
        writable: true,
        value: (...args: unknown[]): unknown =>
          Reflect.apply(connectBus, bus, args) as unknown,
      },
      disconnect: {
        configurable: true,
        writable: true,
        value: (...args: unknown[]): void => {
          Reflect.apply(disconnectBus, bus, args);
        },
      },
    });
  } catch (error) {
    if (priorConnect) Object.defineProperty(source, 'connect', priorConnect);
    else delete (source as Partial<MediaElementAudioSourceNode>).connect;
    if (priorDisconnect)
      Object.defineProperty(source, 'disconnect', priorDisconnect);
    else delete (source as Partial<MediaElementAudioSourceNode>).disconnect;
    try {
      Reflect.apply(disconnect, source, [delay]);
    } catch {
      /* not connected */
    }
    delay.disconnect();
    gate.disconnect();
    bus.disconnect();
    throw error;
  }
  return {
    context,
    delay,
    gate,
    bus,
    tapBeforeDelay(node) {
      connect(node);
      return () => disconnect(node);
    },
  };
}

// Only a complete, aligned song has a known last frame. Verify that the
// original media stream actually ended there before shortening the delay.
export function watchTrackEnd(
  graph: NativeGraph,
  clip: AudioBuffer,
  start: number,
) {
  const { context, delay } = graph;
  const rate = context.sampleRate;
  if (
    clip.sampleRate !== rate ||
    clip.numberOfChannels > 2 ||
    !clip.numberOfChannels ||
    delay.delayTime.value < 0.02 ||
    clip.length < 1024
  )
    return;
  const frame = Math.round(start * rate) + clip.length;
  const tails = Array.from({ length: clip.numberOfChannels }, (_, i) =>
    clip.getChannelData(i).slice(-1024),
  );
  const splitter = context.createChannelSplitter(2);
  const channels = Array.from({ length: 2 }, (_, i) => {
    const analyser = context.createAnalyser();
    analyser.fftSize = 8192;
    splitter.connect(analyser, i);
    return analyser;
  });
  const detach = graph.tapBeforeDelay(splitter);
  return {
    disconnect() {
      detach();
      splitter.disconnect();
    },
    verifiedTime() {
      const now = context.currentTime;
      const remaining = frame - Math.round(now * rate);
      const padding = Math.round(delay.delayTime.value * rate) - remaining;
      if (remaining < 0.02 * rate || padding <= 0 || padding > 0.05 * rate)
        return;
      const samples = new Float32Array(channels[0].fftSize);
      let confirmed = false;
      for (const [i, analyser] of channels.entries()) {
        analyser.getFloatTimeDomainData(samples);
        const end = samples.length - padding;
        if (end < 1024 || samples.subarray(end).some((value) => value !== 0))
          return;
        const reference = tails[i];
        if (!reference) continue;
        let a = 0,
          b = 0,
          dot = 0;
        for (let j = 1; j <= 1024; j++) {
          const x = reference[reference.length - j],
            y = samples[end - j];
          a += x * x;
          b += y * y;
          dot += x * y;
        }
        if (a < 1e-6 && b < 1e-6) continue;
        if (!(a > 1e-6 && b > 1e-6 && dot > 0.999 * Math.sqrt(a * b))) return;
        confirmed = true;
      }
      if (confirmed && context.currentTime === now) return frame / rate;
      return undefined;
    },
  };
}

export function resetNativeGraph(graph: NativeGraph) {
  graph.gate.gain.cancelScheduledValues(graph.context.currentTime);
  graph.gate.gain.setValueAtTime(1, graph.context.currentTime);
  graph.delay.delayTime.value = 0;
}
