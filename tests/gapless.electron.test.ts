import path from 'node:path';

import {
  test,
  expect,
  _electron as electron,
  type ElectronApplication,
  type Page,
} from '@playwright/test';

import { getGaplessModules } from './fixtures/gapless-modules';

const root = path.resolve(import.meta.dirname, '..');
let modules: Record<string, string>;
let app: ElectronApplication;
let page: Page;
test.beforeAll(async () => {
  modules = await getGaplessModules();
});

test.beforeEach(async ({}, info) => {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env))
    if (value !== undefined) env[key] = value;
  env.PEAR_GAPLESS_TEST_PROFILE = info.outputPath('profile');
  delete env.ELECTRON_RUN_AS_NODE;
  app = await electron.launch({
    cwd: root,
    args: [path.join(root, 'tests/fixtures/gapless-electron.cjs')],
    env,
  });
  page = await app.firstWindow();
});
test.afterEach(async () => {
  if (test.info().status !== test.info().expectedStatus)
    console.log(
      await page
        .evaluate(
          "window.harness ? JSON.stringify({status:harness.controller.status(),duration:harness.video.duration,position:harness.video.currentTime,requests:harness.requests}) : 'No harness'",
        )
        .catch(() => 'Page unavailable'),
    );
  await app?.close();
});

test('native bus forwards connections and mixes a prefix without muting or closing the media context', async () => {
  const result = await page.evaluate(async (url) => {
    const { prepareNativeGraph, resetNativeGraph } = await import(url);
    const context = new AudioContext();
    const source = context.createBufferSource();
    const buffer = context.createBuffer(
      1,
      context.sampleRate,
      context.sampleRate,
    );
    const samples = buffer.getChannelData(0);
    for (let i = 0; i < samples.length; i++)
      samples[i] = Math.sin(i * 0.08) * 0.2;
    source.buffer = buffer;
    source.loop = true;
    // The graph's native source API is AudioNode.connect/disconnect. Using a
    // buffer source exercises those exact browser methods without a network URL.
    const graph = prepareNativeGraph(context, source);
    const analyser = context.createAnalyser();
    const originalDestination = source.connect(context.destination);
    source.disconnect(context.destination);
    source.connect(analyser);
    analyser.connect(context.destination);
    source.start();
    await context.resume();
    const wait = (ms: number) =>
      new Promise((resolve) => setTimeout(resolve, ms));
    const energy = () => {
      const data = new Float32Array(analyser.fftSize);
      analyser.getFloatTimeDomainData(data);
      return data.reduce((sum, value) => sum + value * value, 0) / data.length;
    };
    await wait(150);
    const native = energy();
    graph.gate.gain.value = 0;
    await wait(150);
    const gated = energy();
    const prefix = context.createBufferSource();
    prefix.buffer = buffer;
    prefix.loop = true;
    prefix.connect(graph.bus);
    prefix.start();
    await wait(150);
    const bridged = energy();
    prefix.stop();
    resetNativeGraph(graph);
    await wait(150);
    const restored = energy();
    const state = context.state;
    await context.close();
    return {
      native,
      gated,
      bridged,
      restored,
      state,
      connectsToDestination: originalDestination === context.destination,
    };
  }, modules['audio-graph']);
  expect(result.connectsToDestination).toBe(true);
  expect(result.native).toBeGreaterThan(0.005);
  expect(result.gated).toBeLessThan(1e-8);
  expect(result.bridged).toBeGreaterThan(0.005);
  expect(result.restored).toBeGreaterThan(0.005);
  expect(result.state).toBe('running');
});

async function prepareController() {
  await page.evaluate(async (url) => {
    const { createGaplessPlayback } = await import(url);
    const controller = createGaplessPlayback(() => model.blocked);
    const p = document.createElement('div');
    p.id = 'movie_player';
    const video = document.createElement('video');
    p.append(video);
    document.body.append(p);
    const queue = document.createElement('div');
    queue.id = 'queue';
    document.body.append(queue);
    const model = { id: 'first', position: 174, next: 'next', blocked: false };
    Object.assign(p, {
      getVideoData: () => ({ video_id: model.id }),
      getCurrentTime: () => model.position,
      getDuration: () => 200,
      preloadVideoByPlayerVars: () =>
        fetch(
          'https://r1.test.googlevideo.com/videoplayback?range=0-8191&itag=251',
        ),
    });
    const nextRow = {
      get videoId() {
        return model.next;
      },
    };
    Object.assign(queue, {
      queue: {
        getItems: () => [
          { playlistPanelVideoRenderer: { videoId: model.id, selected: true } },
          { playlistPanelVideoRenderer: nextRow },
        ],
      },
    });
    // A real local audio media element; unsupported preload data deliberately
    // exercises the safe native-playback fallback, not a mocked audio clock.
    const rate = 8000,
      frames = rate * 2,
      bytes = new ArrayBuffer(44 + frames * 2),
      view = new DataView(bytes);
    const str = (at: number, text: string) =>
      [...text].forEach((x, i) => view.setUint8(at + i, x.charCodeAt(0)));
    str(0, 'RIFF');
    view.setUint32(4, bytes.byteLength - 8, true);
    str(8, 'WAVE');
    str(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, rate, true);
    view.setUint32(28, rate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    str(36, 'data');
    view.setUint32(40, frames * 2, true);
    for (let i = 0; i < frames; i++)
      view.setInt16(44 + i * 2, Math.sin(i * 0.2) * 6000, true);
    video.src = URL.createObjectURL(new Blob([bytes], { type: 'audio/wav' }));
    video.loop = true;
    const context = new AudioContext(),
      source = context.createMediaElementSource(video);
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
    const network = {
      response: new Response(new Uint8Array([1, 2]), {
        headers: { 'content-type': 'audio/webm' },
      }),
      requests: 0,
      continuation: undefined as Response | undefined,
    };
    const rawFetch = async (input: RequestInfo | URL) => {
      network.requests++;
      if (network.continuation && String(input).includes('range=5000-'))
        return network.continuation.clone();
      return network.response.clone();
    };
    window.fetch = rawFetch;
    const nativeOpen = XMLHttpRequest.prototype.open;
    await video.play();
    await context.resume();
    Object.assign(window, {
      harness: {
        controller,
        model,
        context,
        video,
        rawFetch,
        nativeOpen,
        network,
      },
    });
  }, modules.controller);
  await expect
    .poll(() => page.evaluate('harness.controller.status().active'))
    .toBe(true);
}

for (const action of [
  'queue',
  'seek',
  'skip',
  'ad',
  'rate',
  'conflict',
  'element',
]) {
  test(`changing ${action} cancels prefetch and preserves native playback and methods`, async () => {
    await prepareController();
    await page.evaluate((action) => {
      const h = (
        window as unknown as {
          harness: {
            model: {
              next: string;
              id: string;
              blocked: boolean;
              position: number;
            };
            video: HTMLVideoElement;
          };
        }
      ).harness;
      // Keep the launcher outside the preload window while checking cleanup.
      h.model.position = 140;
      if (action === 'queue') h.model.next = 'replacement';
      if (action === 'seek') h.video.dispatchEvent(new Event('seeking'));
      if (action === 'skip') h.model.id = 'manual-skip';
      if (action === 'ad')
        document.querySelector('#movie_player')!.classList.add('ad-showing');
      if (action === 'rate') h.video.playbackRate = 1.25;
      if (action === 'conflict') h.model.blocked = true;
      if (action === 'element')
        document
          .querySelector('#movie_player')!
          .replaceChildren(document.createElement('video'));
    }, action);
    await expect
      .poll(() => page.evaluate('harness.controller.status().active'))
      .toBe(false);
    const status =
      await page.evaluate(`({playing: !harness.video.paused, muted: harness.video.muted, context: harness.context.state,
      fetchRestored: window.fetch === harness.rawFetch, xhrRestored: XMLHttpRequest.prototype.open === harness.nativeOpen})`);
    expect(status).toEqual({
      playing: action !== 'element',
      muted: false,
      context: 'running',
      fetchRestored: true,
      xhrRestored: true,
    });
    await page.evaluate('harness.controller.stop()');
  });
}

test('SABR assembles only consecutive matching audio while a decode is pending', async () => {
  await prepareController();
  await expect.poll(() => page.evaluate('harness.network.requests')).toBe(1);
  const result = await page.evaluate(async (url) => {
    const { concat, frame, mediaHeader } = (await import(
      url
    )) as typeof import('./fixtures/gapless-ump');
    const { context, network } = (
      window as unknown as {
        harness: {
          context: AudioContext;
          network: { response: Response; requests: number };
        };
      }
    ).harness;
    const decodes: number[] = [];
    context.decodeAudioData = async (buffer) => {
      decodes.push(buffer.byteLength);
      await new Promise((resolve) => setTimeout(resolve, 50));
      if (decodes.length === 2) Object.assign(window, { secondDecoded: true });
      return context.createBuffer(
        1,
        context.sampleRate * 10,
        context.sampleRate,
      );
    };
    const part = (start: number, size: number, track = 'next', itag = 251) => {
      const bytes = new Uint8Array(size);
      if (!start) bytes.set([26, 69, 223, 163]);
      return concat(
        mediaHeader(track, start, itag),
        frame(21, [1, ...bytes]),
        frame(22, [1]),
      );
    };
    // Reproduce the observed byte offsets with synthetic content. Invalid
    // ranges must not fill a gap or replace bytes from another track/format.
    const body = concat(
      part(0, 579),
      part(579, 100, 'other'),
      part(579, 200, 'next', 250),
      part(580, 300),
      part(578, 400),
      // Would become reachable after the two valid ranges if cached early.
      part(341742, 500),
      part(579, 168055),
      part(168634, 173108),
      part(341742, 19000),
    );
    network.response = new Response(body, {
      headers: { 'content-type': 'application/vnd.yt-ump' },
    });
    const request = new Request(
      'https://r1.test.googlevideo.com/videoplayback?sabr=1',
      { method: 'POST', body: 'fixture' },
    );
    let copied = false;
    request.clone = () => {
      copied = true;
      throw Error('Unexpected SABR request copy');
    };
    const response = await fetch(request);
    const intact = (await response.arrayBuffer()).byteLength === body.length;
    Object.assign(window, { decodes });
    return { intact, copied };
  }, modules['gapless-ump']);
  expect(result).toEqual({ intact: true, copied: false });
  await expect.poll(() => page.evaluate('window.secondDecoded')).toBe(true);
  expect(await page.evaluate('window.decodes')).toEqual([168634, 341742]);
  expect(await page.evaluate('harness.network.requests')).toBe(2);
  await page.evaluate('harness.controller.stop()');
});

for (const scenario of [
  'batch',
  'large second segment',
  'oversized second segment',
  'cluster retry',
  'successive clusters',
  'tie with complete first',
  'tie with complete last',
  'SABR then range',
  'range then SABR',
  'mutated row',
  'replaced queue',
  'mutated row at end',
  'replaced queue at end',
] as const) {
  test(`SABR prefix integrity: ${scenario}`, async () => {
    await prepareController();
    await expect.poll(() => page.evaluate('harness.network.requests')).toBe(1);
    await page.evaluate(
      async ({ url, scenario }) => {
        const { concat, frame, mediaHeader } = (await import(
          url
        )) as typeof import('./fixtures/gapless-ump');
        const { context, network, model, video } = (
          window as unknown as {
            harness: {
              context: AudioContext;
              network: { response: Response; continuation?: Response };
              model: { next: string; position: number };
              video: HTMLVideoElement;
            };
          }
        ).harness;
        const decodes: number[] = [];
        Object.assign(window, { decodes });
        let full: AudioBuffer | undefined;
        const release = new Promise<void>((resolve) =>
          Object.assign(window, { releaseDecode: resolve }),
        );
        if (scenario.startsWith('tie')) {
          const create = context.createBufferSource.bind(context);
          let source: AudioBufferSourceNode | undefined;
          context.createBufferSource = () => (source = create());
          Object.assign(window, {
            usesCompleteClip: () => {
              video.dispatchEvent(new Event('ended'));
              return !!full && source?.buffer === full;
            },
          });
        }
        context.decodeAudioData = async (buffer) => {
          const length = buffer.byteLength;
          if (
            (scenario === 'tie with complete last' && length === 12000) ||
            (scenario === 'tie with complete first' && length === 11000)
          )
            await release;
          // Leave the decoder busy while the parser receives the rest of the batch.
          await new Promise((resolve) => setTimeout(resolve, 20));
          decodes.push(length);
          if (scenario === 'cluster retry' && length === 24000)
            throw Error('Incomplete cluster');
          if (
            scenario === 'successive clusters' &&
            [120000, 220000, 225000].includes(length)
          )
            throw Error('Incomplete cluster');
          const seconds = scenario.endsWith('second segment')
            ? length === 190000
              ? 9.993
              : 19.993
            : scenario === 'successive clusters'
              ? length / 10000
              : scenario === 'batch'
                ? length / 8000
                : length === 6500
                  ? 6.5
                  : 10;
          const decoded = context.createBuffer(
            1,
            Math.round(context.sampleRate * seconds),
            context.sampleRate,
          );
          if (length === 12000) full = decoded;
          return decoded;
        };
        const part = (start: number, end: number, itag = 251, id = 'next') => {
          const bytes = new Uint8Array(end - start);
          if (!start) bytes.set([26, 69, 223, 163]);
          if (scenario === 'cluster retry' && start === 579)
            bytes.set([0x1f, 0x43, 0xb6, 0x75], 6500 - start);
          if (scenario === 'successive clusters') {
            for (const marker of [60000, 200000])
              if (marker >= start && marker < end)
                bytes.set([0x1f, 0x43, 0xb6, 0x75], marker - start);
          }
          return concat(
            mediaHeader(id, start, itag),
            frame(21, [1, ...bytes]),
            frame(22, [1]),
          );
        };
        const response = (body: Uint8Array<ArrayBuffer>) =>
          new Response(body, {
            headers: { 'content-type': 'application/vnd.yt-ump' },
          });
        const send = async (
          body: Uint8Array<ArrayBuffer>,
          query = 'sabr=1',
        ) => {
          network.response = response(body);
          const reply = await fetch(
            'https://r1.test.googlevideo.com/videoplayback?' + query,
          );
          await reply.arrayBuffer();
        };
        const head = part(0, 579);
        const range = 'range=0-4999&itag=251&clen=12000';
        if (scenario === 'batch') {
          await send(
            concat(
              head,
              part(579, 40000),
              part(40000, 120000),
              part(120000, 240000),
            ),
          );
        } else if (scenario.endsWith('second segment')) {
          await send(
            concat(
              head,
              part(579, 190000),
              part(
                190000,
                scenario === 'large second segment' ? 512000 : 512001,
              ),
            ),
          );
        } else if (scenario === 'cluster retry') {
          await send(concat(head, part(579, 12000), part(12000, 24000)));
        } else if (scenario === 'successive clusters') {
          await send(
            concat(
              head,
              part(579, 40000),
              part(40000, 120000),
              part(120000, 220000),
              part(220000, 225000),
            ),
          );
        } else if (scenario.startsWith('tie')) {
          network.continuation = response(part(5000, 12000));
          await send(part(0, 5000), range);
          await send(concat(head, part(579, 11000)));
        } else if (scenario === 'SABR then range') {
          network.continuation = response(part(5000, 12000));
          await send(head);
          await send(part(0, 5000), range);
        } else if (scenario === 'range then SABR') {
          network.continuation = new Response(null, { status: 503 });
          await send(part(0, 5000), range);
        } else {
          await send(concat(head, part(579, 12000)));
          model.position = 140;
        }
        Object.assign(window, {
          async finish() {
            if (scenario === 'range then SABR') {
              await send(concat(part(0, 579, 250), part(579, 16000, 250)));
              return;
            }
            if (scenario.startsWith('mutated')) model.next = 'changed';
            else
              Object.assign(document.querySelector('#queue')!, {
                queue: {
                  getItems: () => [
                    {
                      playlistPanelVideoRenderer: {
                        videoId: 'first',
                        selected: true,
                      },
                    },
                    { playlistPanelVideoRenderer: { videoId: 'changed' } },
                  ],
                },
              });
            if (scenario.endsWith('at end'))
              video.dispatchEvent(new Event('ended'));
            else await send(part(12000, 16000, 251, 'changed'));
          },
        });
      },
      { url: modules['gapless-ump'], scenario },
    );
    const read = () =>
      page.evaluate<{
        decodes: number[];
        status: { event: string; seconds?: number; reason?: string };
        requests: number;
      }>(
        '({decodes:window.decodes,status:harness.controller.status(),requests:harness.network.requests})',
      );
    if (scenario === 'batch') {
      await expect
        .poll(async () => (await read()).decodes)
        .toEqual([40000, 120000, 240000]);
      expect((await read()).status.seconds).toBe(15);
    } else if (scenario.endsWith('second segment')) {
      const extended = scenario === 'large second segment';
      await expect
        .poll(async () => (await read()).status.seconds)
        .toBeCloseTo(extended ? 19.993 : 9.993, 4);
      const result = await read();
      expect(result.decodes).toEqual(extended ? [190000, 512000] : [190000]);
      expect(result.requests).toBe(2);
      expect(result.status).toMatchObject({
        transport: 'sabr',
        bytes: extended ? 512000 : 190000,
      });
    } else if (scenario === 'cluster retry') {
      await expect
        .poll(async () => (await read()).decodes)
        .toEqual([12000, 24000, 6500]);
      expect((await read()).status.seconds).toBe(10);
    } else if (scenario === 'successive clusters') {
      await expect
        .poll(async () => (await read()).decodes)
        .toEqual([40000, 120000, 60000, 220000, 200000, 225000]);
      expect((await read()).status.seconds).toBe(20);
    } else if (scenario.startsWith('tie')) {
      await expect.poll(async () => (await read()).status.event).toBe('ready');
      await page.evaluate('window.releaseDecode()');
      await expect
        .poll(async () => (await read()).decodes)
        .toEqual(
          scenario === 'tie with complete first'
            ? [12000, 11000]
            : [11000, 12000],
        );
      expect(await page.evaluate('window.usesCompleteClip()')).toBe(true);
    } else if (scenario.endsWith('range') || scenario.endsWith('SABR')) {
      if (scenario === 'range then SABR') {
        await expect.poll(async () => (await read()).requests).toBe(3);
        await page.evaluate('window.finish()');
      }
      await expect.poll(async () => (await read()).status.event).toBe('ready');
      const result = await read();
      expect(result.decodes).toEqual([
        scenario === 'SABR then range' ? 12000 : 16000,
      ]);
      expect(result.requests).toBe(4);
    } else {
      await expect.poll(async () => (await read()).status.event).toBe('ready');
      await page.evaluate('window.finish()');
      await expect
        .poll(async () => (await read()).status.reason, { timeout: 1500 })
        .toBe('next item changed');
      expect((await read()).decodes).toEqual([12000]);
    }
    await page.evaluate('harness.controller.stop()');
  });
}

test('real Opus prefixes bridge consecutive natural media ends through the original audio context', async () => {
  await checkConsecutiveTransitions(26);
});

test('real Opus prefixes bridge both sides of a 13-second interlude', async () => {
  await checkConsecutiveTransitions(13);
});

test('SABR preloads bridge consecutive real Opus tracks without range requests', async () => {
  await checkConsecutiveTransitions(13, true);
});

async function checkConsecutiveTransitions(seconds: number, sabr = false) {
  test.setTimeout(90000);
  const options = { modules, seconds, sabr };
  await page.evaluate(async (options) => {
    const { modules, seconds, sabr } = options;
    type Audio = typeof import('./fixtures/gapless-audio');
    type Ump = typeof import('./fixtures/gapless-ump');
    const { opus, wav } = (await import(modules['gapless-audio'])) as Audio;
    const ump = (await import(modules['gapless-ump'])) as Ump;
    const { mediaHeader, frame, concat } = ump;
    const { createGaplessPlayback } = (await import(modules.controller)) as {
      createGaplessPlayback: () => {
        status(): { event: string; successes: number };
      };
    };
    const encoded: Uint8Array<ArrayBuffer> = await opus(seconds);
    const boundary = Math.min(50000, encoded.length - 1);
    const requests: string[] = [];
    const rawFetch = async (input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.searchParams.get('sabr') === '1') {
        requests.push('sabr');
        // Deliver the complete response after a slow transfer.
        await new Promise((resolve) => setTimeout(resolve, 3695));
        const track = url.searchParams.get('track')!;
        const part = (from: number, to: number) =>
          concat(
            mediaHeader(track, from),
            frame(21, new Uint8Array([1, ...encoded.slice(from, to)])),
            frame(22, [1]),
          );
        return new Response(
          concat(
            part(0, 579),
            part(579, boundary),
            part(boundary, encoded.length),
          ),
          { headers: { 'content-type': 'application/vnd.yt-ump' } },
        );
      }
      requests.push(url.searchParams.get('range')!);
      const from = Number(url.searchParams.get('range')!.split('-')[0]);
      const to = Number(url.searchParams.get('range')!.split('-')[1]);
      const bytes = encoded.slice(from, to + 1);
      const result = concat(
        mediaHeader(url.searchParams.get('track')!, from),
        frame(21, new Uint8Array([1, ...bytes])),
        frame(22, [1]),
      );
      return new Response(result, {
        headers: { 'content-type': 'application/vnd.yt-ump' },
      });
    };
    window.fetch = rawFetch;
    // oxlint-disable-next-line typescript/unbound-method -- Compare identity after cleanup.
    const nativeOpen = XMLHttpRequest.prototype.open;
    const controller = createGaplessPlayback();
    const player = document.createElement('div');
    player.id = 'movie_player';
    const video = document.createElement('video');
    video.volume = 0.4;
    player.append(video);
    document.body.append(player);
    const queue = document.createElement('div');
    queue.id = 'queue';
    document.body.append(queue);
    const model = { id: 'first' };
    const preloads: { id: string; remaining: number; successes: number }[] = [];
    const controls = Object.assign(player, {
      getVideoData: () => ({ video_id: model.id }),
      getCurrentTime: () =>
        model.id === 'first' ? 174 + video.currentTime : video.currentTime,
      getDuration: () => (model.id === 'first' ? 200 : seconds),
      preloadVideoByPlayerVars: (vars: { video_id: string }) => {
        preloads.push({
          id: vars.video_id,
          remaining: controls.getDuration() - controls.getCurrentTime(),
          successes: controller.status().successes,
        });
        const query = sabr
          ? 'sabr=1'
          : `range=0-${boundary - 1}&itag=251&clen=${encoded.length}&rn=1`;
        return fetch(
          `https://r1.test.googlevideo.com/videoplayback?${query}&track=${vars.video_id}`,
        );
      },
    });
    Object.assign(queue, {
      queue: {
        getItems: () =>
          ['first', 'next', 'third'].map((videoId) => ({
            playlistPanelVideoRenderer: {
              videoId,
              selected: videoId === model.id,
            },
          })),
      },
    });
    const context = new AudioContext(),
      source = context.createMediaElementSource(video);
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
    video.src = URL.createObjectURL(
      new Blob([wav(sabr ? 8 : 4)], { type: 'audio/wav' }),
    );
    await video.play();
    await context.resume();
    while (controller.status().event !== 'ready') {
      if (video.ended)
        throw Error('Preload did not complete before the first song ended');
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    video.addEventListener('ended', () => {
      if (model.id === 'third') return;
      model.id = model.id === 'first' ? 'next' : 'third';
      video.src = URL.createObjectURL(
        new Blob([encoded], { type: 'audio/webm' }),
      );
      video.play().catch(console.error);
    });
    Object.assign(window, {
      harness: {
        controller,
        context,
        video,
        requests,
        rawFetch,
        nativeOpen,
        preloads,
      },
    });
  }, options);
  await expect
    .poll(() => page.evaluate('harness.preloads.map(p => p.id)'), {
      timeout: 18000,
    })
    .toEqual(['next', 'third']);
  const third = await page.evaluate<{ remaining: number; successes: number }>(
    'harness.preloads[1]',
  );
  expect(third.successes).toBe(1);
  expect(third.remaining).toBeGreaterThan(2);
  if (seconds === 13) expect(third.remaining).toBeLessThan(10);
  await expect
    .poll(() => page.evaluate('harness.controller.status().successes'), {
      timeout: 50000,
    })
    .toBe(2);
  await expect
    .poll(() => page.evaluate('harness.controller.status().active'))
    .toBe(false);
  const result = await page.evaluate<{
    status: { fallbacks: number; differenceMs: number };
    playing: boolean;
    muted: boolean;
    context: string;
    requests: string[];
    fetchRestored: boolean;
    xhrRestored: boolean;
  }>(`({status: harness.controller.status(), playing: !harness.video.paused,
    muted: harness.video.muted, context: harness.context.state, requests: harness.requests,
    fetchRestored: window.fetch === harness.rawFetch, xhrRestored: XMLHttpRequest.prototype.open === harness.nativeOpen})`);
  expect(result.status.fallbacks).toBe(0);
  expect(Math.abs(result.status.differenceMs)).toBeLessThan(1.5);
  if (sabr) expect(result.requests).toEqual(['sabr', 'sabr']);
  else expect(result.requests).toHaveLength(4);
  expect(result.playing).toBe(true);
  expect(result.muted).toBe(false);
  expect(result.context).toBe('running');
  expect(result.fetchRestored).toBe(true);
  expect(result.xhrRestored).toBe(true);
  await page.evaluate('harness.controller.stop()');
}

for (const [variation, seconds] of [
  ['late alignment', 10.233],
  ['short prefix', 8.853],
  ['extended periodic prefix', 12.633],
  ['delayed opening', 12.633],
  ['sparse opening', 12.633],
  ['quiet opening', 12.633],
] as const) {
  test(`${variation} keeps PCM continuous across the ${seconds}-second prefix`, async () => {
    const fixture = 'http://127.0.0.1/gapless-audio-fixture';
    await page.route(fixture, (route) =>
      route.fulfill({
        contentType: 'text/html',
        body: '<title>Late alignment</title>',
      }),
    );
    await page.goto(fixture);
    const result = await page.evaluate(
      async ({ modules, variation }) => {
        type Startup = typeof import('./fixtures/gapless-startup');
        const url = modules['gapless-startup'];
        const { checkDelayedNativeStartup } = (await import(url)) as Startup;
        return (
          await checkDelayedNativeStartup(modules, false, undefined, variation)
        ).continuity;
      },
      { modules, variation },
    );
    await test.info().attach('boundary-pcm', {
      body: JSON.stringify(result),
      contentType: 'application/json',
    });
    expect(result).toMatchObject({
      silentFrames: 0,
      status: { event: 'native-handoff', fallbacks: 0 },
    });
    expect(Math.abs(result!.extraFrames)).toBeLessThan(72);
    expect(result!.status.proactiveBlocks).toBeUndefined();
    if (variation === 'extended periodic prefix')
      expect(result!.lowCorrelationBlocks).toBe(0);
    if (variation === 'short prefix') {
      expect(result!.seeks).toHaveLength(1);
      expect(Math.abs(result!.seeks[0] - 4.212)).toBeLessThan(0.2);
    }
  });
}

for (const variation of [
  'periodic exhaustion',
  'interrupted periodic verification',
] as const)
  test(`proactive recovery PCM: ${variation}`, async () => {
    const fixture = 'http://127.0.0.1/gapless-audio-fixture';
    await page.route(fixture, (route) =>
      route.fulfill({
        contentType: 'text/html',
        body: '<title>Periodic recovery</title>',
      }),
    );
    await page.goto(fixture);
    const result = await page.evaluate(
      async ({ modules, variation }) => {
        type Startup = typeof import('./fixtures/gapless-startup');
        const { checkDelayedNativeStartup } = (await import(
          modules['gapless-startup']
        )) as Startup;
        return (
          await checkDelayedNativeStartup(modules, false, undefined, variation)
        ).continuity!;
      },
      { modules, variation },
    );
    await test.info().attach('recovery-pcm', {
      body: JSON.stringify(result),
      contentType: 'application/json',
    });
    if (variation === 'interrupted periodic verification') {
      expect(result.status).toMatchObject({
        event: 'fallback',
        reason: 'native position fallback',
        recoveryCheck: 'settled',
        restoreSeconds: null,
      });
      expect(result.seeks).toHaveLength(2);
      expect(result.seeks[1]).toBeCloseTo(9.193, 2);
      expect(result.lastSeconds).toBeGreaterThan(13);
      expect(result.silentFrames).toBeGreaterThan(0);
      expect(Math.abs(result.extraFrames - result.silentFrames)).toBeLessThan(
        0.15 * 48000,
      );
      return;
    }
    expect(result.status).toMatchObject({
      event: 'native-handoff',
      fallbacks: 0,
      proactiveBlocks: expect.any(Number),
    });
    expect(result.seeks).toHaveLength(1);
    expect(result.lastSeconds).toBeGreaterThan(14);
    expect(result.silentFrames).toBe(0);
    expect(Math.abs(result.extraFrames)).toBeLessThan(72);
    expect(result.lowCorrelationBlocks).toBe(0);
  });

for (const explicitPause of [false, true]) {
  test(`delayed native source startup preserves the audible prefix and honors player pause (${explicitPause})`, async () => {
    const fixture = 'http://127.0.0.1/gapless-audio-fixture';
    await page.route(fixture, (route) =>
      route.fulfill({
        contentType: 'text/html',
        body: '<title>Gapless loading PCM fixture</title>',
      }),
    );
    await page.goto(fixture);
    const result = await page.evaluate(
      async ({ modules, explicitPause }) => {
        const { checkDelayedNativeStartup } = await import(
          modules['gapless-startup']
        );
        return (await checkDelayedNativeStartup(modules, explicitPause)) as {
          nativePausedDuringLoading: boolean;
          bridgeActiveDuringLoading: boolean;
          bridgeEnergy: number;
          nativeEnergyAfter: number;
          successes: number;
          fallbacks: number;
          pausedAfter: boolean;
          state: string;
          differenceMs: number;
        };
      },
      { modules, explicitPause },
    );
    expect(result.nativePausedDuringLoading).toBe(true);
    expect(result.bridgeActiveDuringLoading).toBe(true);
    expect(result.bridgeEnergy).toBeGreaterThan(1e-5);
    expect(result.state).toBe('running');
    if (explicitPause) {
      expect(result.successes).toBe(0);
      expect(result.fallbacks).toBe(1);
      expect(result.pausedAfter).toBe(true);
    } else {
      expect(result.successes).toBe(1);
      expect(result.fallbacks).toBe(0);
      expect(result.pausedAfter).toBe(false);
      expect(result.nativeEnergyAfter).toBeGreaterThan(1e-5);
      expect(Math.abs(result.differenceMs)).toBeLessThan(1.5);
    }
  });
}

for (const variation of [
  'player pause before native pause',
  'seek during player pause',
  'seek on resume from player pause',
  'rate change during player pause',
] as const) {
  test(`player pause mutes the prefix and native PCM (${variation})`, async () => {
    const fixture = 'http://127.0.0.1/gapless-audio-fixture';
    await page.route(fixture, (route) =>
      route.fulfill({
        contentType: 'text/html',
        body: '<title>Gapless logical pause PCM fixture</title>',
      }),
    );
    await page.goto(fixture);
    const result = await page.evaluate(
      async ({ modules, variation }) => {
        const { checkDelayedNativeStartup } = await import(
          modules['gapless-startup']
        );
        return (
          await checkDelayedNativeStartup(modules, false, undefined, variation)
        ).pauseBeforeNativePause as {
          prefixWasActive: boolean;
          nativeWasPlaying: boolean;
          mutedBlocks: number;
          audibleSamples: number;
          firstResumed?: number;
          lastHeard?: number;
          completionBlock?: number;
          audibleBlock?: number;
          rateAfterResume: number;
          resumed: boolean;
        };
      },
      { modules, variation },
    );
    expect(result.prefixWasActive).toBe(true);
    expect(result.nativeWasPlaying).toBe(true);
    expect(result.mutedBlocks).toBeGreaterThan(20);
    expect(result.audibleSamples).toBe(0);
    expect(result.resumed).toBe(true);
    expect(result.rateAfterResume).toBe(
      variation === 'rate change during player pause' ? 1.5 : 1,
    );
    if (variation === 'seek during player pause')
      expect(result.firstResumed).toBeCloseTo(4.25, 2);
    if (variation === 'seek on resume from player pause') {
      expect(result.firstResumed).toBeCloseTo(4.75, 2);
      expect(result.audibleBlock).toBeGreaterThanOrEqual(
        result.completionBlock!,
      );
    }
    if (variation === 'rate change during player pause')
      expect(Math.abs(result.firstResumed! - result.lastHeard!)).toBeLessThan(
        0.08,
      );
  });
}

for (const { pauseMs, variation } of [
  { pauseMs: 100, variation: undefined },
  { pauseMs: 600, variation: undefined },
  { pauseMs: 100, variation: 'faster' },
  { pauseMs: 100, variation: 'slower' },
  { pauseMs: 100, variation: 'batched rates' },
  { pauseMs: 150, variation: 'batched pauses' },
  { pauseMs: 600, variation: 'late pause' },
  { pauseMs: 55, variation: 'pause with a stale event timestamp' },
  { pauseMs: 100, variation: 'zero-delay player pause' },
  { pauseMs: 100, variation: 'zero-delay player pause without native pause' },
  { pauseMs: 100, variation: 'zero-delay player pause with a seek on resume' },
  { pauseMs: 80, variation: 'rapid resume' },
] as const) {
  test(`committed native output resumes from the last audible PCM (${variation ?? `${pauseMs}ms pause`})`, async () => {
    const fixture = 'http://127.0.0.1/gapless-audio-fixture';
    await page.route(fixture, (route) =>
      route.fulfill({
        contentType: 'text/html',
        body: '<title>Gapless PCM fixture</title>',
      }),
    );
    await page.goto(fixture);
    const result = await page.evaluate(
      async ({ modules, pauseMs, variation }) => {
        const { checkDelayedNativeStartup } = await import(
          modules['gapless-startup']
        );
        return (
          await checkDelayedNativeStartup(modules, false, pauseMs, variation)
        ).pauseContinuity as {
          lastHeard: number;
          firstResumed: number;
          silence: number;
          delayAfter: number;
          firstAudibleBlock: number;
          completionBlock?: number;
        };
      },
      { modules, pauseMs, variation },
    );
    if (variation !== 'rapid resume') expect(result.silence).toBeLessThan(1e-6);
    if (variation === 'zero-delay player pause with a seek on resume') {
      expect(result.firstResumed).toBeCloseTo(9.25, 2);
      expect(result.firstAudibleBlock).toBeGreaterThanOrEqual(
        result.completionBlock!,
      );
    } else {
      expect(Math.abs(result.firstResumed - result.lastHeard)).toBeLessThan(
        0.045,
      );
    }
    expect(result.delayAfter).toBe(0);
  });
}

for (const { variation, selected } of [
  { variation: 'held reload', selected: 115 },
  { variation: 'held reload with delayed seeked', selected: 115 },
  { variation: 'held reload superseded during seek', selected: 118.25 },
  { variation: 'held reload superseded without track id', selected: 118.25 },
  { variation: 'held reload after paused seek completion', selected: 118.25 },
  { variation: 'held reload first seek without track id', selected: 115 },
  { variation: 'held reload restarted during seek', selected: 115 },
  { variation: 'held reload replaced by another track', selected: 0 },
  { variation: 'newer held seek', selected: 118.25 },
  { variation: 'seek before playing', selected: 168 },
  { variation: 'seek before playing without startup seek', selected: 168 },
  { variation: 'seek during startup', selected: 168 },
  { variation: 'seek without track id', selected: 168 },
  { variation: 'fragment startup', selected: 115 },
  { variation: 'return to startup position', selected: 114.65 },
  { variation: 'seek before startup position is observed', selected: 168 },
  { variation: 'clamped startup position', selected: 115 },
  { variation: 'manual zero after clamp', selected: 0 },
  { variation: 'seek before metadata and play', selected: 168 },
  { variation: 'decimal fragment startup', selected: 115 },
  { variation: 'repeated fragment startup', selected: 115 },
] as const) {
  test(`reload resumes audible PCM at ${selected}s (${variation})`, async () => {
    const fixture = 'http://127.0.0.1/gapless-audio-fixture';
    await page.route(fixture, (route) =>
      route.fulfill({
        contentType: 'text/html',
        body: '<title>Gapless seek PCM fixture</title>',
      }),
    );
    await page.goto(fixture);
    const result = await page.evaluate(
      async ({ modules, variation }) => {
        const { checkDelayedNativeStartup } = await import(
          modules['gapless-startup']
        );
        return (await checkDelayedNativeStartup(modules, false, 80, variation))
          .pauseContinuity as {
          selected: number;
          beforeResume: number;
          eventsBeforeMetadata: string[];
          playsBeforeResume: number;
          pausedBeforeResume: boolean;
          firstResumed: number;
          silence: number;
          firstAudibleBlock: number;
          resumeBlock: number;
          completionBlock?: number;
          positionWhileNotificationDelayed?: number;
          pauseAfterSeek?: { rate: number; position: number; trusted: boolean };
          playbackRateAfterResume: number;
        };
      },
      { modules, variation },
    );
    expect(result.selected).toBe(selected);
    if (variation === 'seek before metadata and play') {
      expect(result.eventsBeforeMetadata).toEqual(['play', 'waiting']);
      expect(result.beforeResume - selected).toBeGreaterThan(0.15);
    } else if (variation === 'clamped startup position') {
      expect(result.playsBeforeResume).toBe(0);
      expect(result.pausedBeforeResume).toBe(true);
      expect(result.beforeResume).toBeCloseTo(173, 6);
    } else if (variation === 'held reload replaced by another track') {
      expect(result.beforeResume).toBeGreaterThan(115.15);
    } else if (selected === 168 || selected === 114.65 || selected === 0) {
      expect(result.playsBeforeResume).toBe(0);
      expect(result.pausedBeforeResume).toBe(true);
      expect(result.beforeResume).toBeCloseTo(selected, 6);
    } else if (variation.endsWith('fragment startup')) {
      const fragmentPosition =
        variation === 'repeated fragment startup' ? 25 : 15;
      expect(result.beforeResume).toBeGreaterThan(fragmentPosition);
      expect(result.beforeResume).toBeLessThan(fragmentPosition + 1);
    } else if (variation === 'held reload first seek without track id') {
      expect(result.beforeResume).toBeGreaterThan(0.15);
      expect(result.beforeResume).toBeLessThan(1);
    } else if (
      variation.startsWith('held reload superseded') ||
      variation === 'held reload after paused seek completion'
    ) {
      expect(result.beforeResume).toBeGreaterThan(115.15);
      expect(result.beforeResume).toBeLessThan(selected);
    } else expect(result.beforeResume - selected).toBeGreaterThan(0.15);
    expect(result.silence).toBeLessThan(1e-6);
    expect(result.firstAudibleBlock).toBeGreaterThanOrEqual(result.resumeBlock);
    if (
      variation === 'held reload with delayed seeked' ||
      variation.startsWith('held reload superseded')
    ) {
      expect(result.completionBlock).toBeGreaterThan(result.resumeBlock);
      expect(result.firstAudibleBlock).toBeGreaterThanOrEqual(
        result.completionBlock!,
      );
      expect(result.positionWhileNotificationDelayed).toBeCloseTo(selected, 6);
    }
    if (variation === 'held reload after paused seek completion') {
      expect(result.pauseAfterSeek).toEqual({
        position: selected,
        rate: 0,
        trusted: true,
      });
      expect(result.firstAudibleBlock).toBeGreaterThanOrEqual(
        result.completionBlock!,
      );
    }
    expect(result.playbackRateAfterResume).toBe(1);
    expect(Math.abs(result.firstResumed - selected)).toBeLessThan(0.015);
  });
}

for (const [outcome, preparationDelay] of [
  ['pause', 0],
  ['rate', 0],
  ['complete', 0],
  ['complete', 1200],
  ['pause-after-handoff', 0],
] as const) {
  test(`native analysis input is removed after ${outcome} (${preparationDelay}ms preparation delay), preserving native output`, async () => {
    const result = await page.evaluate(
      async ({ modules, outcome, preparationDelay }) => {
        const { checkAnalysisCleanup } = await import(
          modules['gapless-cleanup']
        );
        return (await checkAnalysisCleanup(
          modules,
          outcome,
          preparationDelay,
        )) as {
          connectedBefore: boolean;
          inputRemained: boolean;
          energy: number;
          energyBeforePause: number;
          contextState: string;
          delayBefore: number;
          delayAfter: number;
          successes: number;
          fallbacks: number;
        };
      },
      { modules, outcome, preparationDelay },
    );
    expect(result.connectedBefore).toBe(true);
    expect(result.inputRemained).toBe(false);
    expect(result.contextState).toBe('running');
    if (outcome === 'complete' || outcome === 'pause-after-handoff') {
      expect(result.successes).toBe(1);
      expect(result.fallbacks).toBe(0);
      expect(result.delayBefore).toBeGreaterThan(0.01);
      if (outcome === 'complete')
        expect(result.delayAfter).toBeCloseTo(result.delayBefore, 5);
      else expect(result.delayAfter).toBe(0);
    } else {
      expect(result.successes).toBe(0);
      expect(result.fallbacks).toBe(outcome === 'pause' ? 0 : 1);
      expect(result.delayAfter).toBe(0);
    }
    if (outcome === 'pause-after-handoff') {
      expect(result.energyBeforePause).toBeGreaterThan(1e-5);
      expect(result.energy).toBeLessThan(1e-6);
    } else if (outcome !== 'pause') expect(result.energy).toBeGreaterThan(1e-5);
  });
}
