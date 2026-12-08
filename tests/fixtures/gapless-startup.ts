// Real media source replacement and delayed play(), without an account/network.
// Transport decoding is synthetic here; the separate Opus test covers the codec.
export async function checkDelayedNativeStartup(
  modules: Record<string, string>,
  explicitPause: boolean,
) {
  const { createGaplessPlayback } = await import(modules.controller);
  const { concat, frame, mediaHeader } = await import(modules['gapless-ump']);
  const { wav } = await import(modules['gapless-audio']);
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
  Object.assign(player, {
    getVideoData: () => ({ video_id: model.id }),
    getPlayerState: () => model.state,
    getDuration: () => (model.id === 'A' ? 200 : 12),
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
  const buffer = context.createBuffer(
    1,
    context.sampleRate * 12,
    context.sampleRate,
  );
  const samples = buffer.getChannelData(0);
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
    const value = Math.round((seed / 0xffffffff - 0.5) * 12000);
    samples[index] = value / 32768;
    view.setInt16(44 + index * 2, value, true);
  }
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
          controller.status().successes === 1 && !controller.status().active,
        'No completed handoff',
      );
      await wait(100);
    }
    return {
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
