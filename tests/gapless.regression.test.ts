import path from 'node:path';
import {
  test,
  expect,
  _electron as electron,
  type ElectronApplication,
  type Page,
} from '@playwright/test';
import { getGaplessModules } from './fixtures/gapless-modules';
import type { regressionHarness } from './fixtures/gapless-regression';
declare const harness: Awaited<ReturnType<typeof regressionHarness>>;
const root = path.resolve(import.meta.dirname, '..');
let modules: Record<string, string>, app: ElectronApplication, page: Page;
test.beforeAll(async () => {
  modules = await getGaplessModules();
});
test.beforeEach(async ({}, info) => {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env))
    if (value !== undefined) env[key] = value;
  delete env.ELECTRON_RUN_AS_NODE;
  env.PEAR_GAPLESS_TEST_PROFILE = info.outputPath('profile');
  app = await electron.launch({
    cwd: root,
    args: [path.join(root, 'tests/fixtures/gapless-electron.cjs')],
    env,
  });
  page = await app.firstWindow();
});
test.afterEach(async () => {
  await app?.close();
});
async function setup(
  order = ['A', 'B', 'C'],
  audioSampleRate = 48000,
  contentLength?: number,
  prefixSeconds?: number,
) {
  await page.evaluate(
    async ({
      modules,
      order,
      audioSampleRate,
      contentLength,
      prefixSeconds,
    }) => {
      type Fixture = typeof import('./fixtures/gapless-regression');
      const fixture = (await import(modules['gapless-regression'])) as Fixture;
      await fixture.regressionHarness(
        modules,
        order,
        audioSampleRate,
        contentLength,
        prefixSeconds,
      );
    },
    { modules, order, audioSampleRate, contentLength, prefixSeconds },
  );
}
for (const timing of ['poll', 'at-end'])
  test(`live successor cancels a reorder missed by the saved index (${timing})`, async () => {
    await setup(['X', 'A', 'B', 'C']);
    await page.evaluate((timing) => {
      harness.model.order = ['A', 'X', 'B', 'C'];
      if (timing === 'at-end') harness.end();
    }, timing);
    await expect
      .poll(() => page.evaluate('harness.controller.status().fallbacks'))
      .toBe(1);
    expect(await page.evaluate('harness.snapshot().prefixes')).toEqual([]);
    expect(await page.evaluate('harness.snapshot().gate')).toBe(1);
    await page.evaluate('harness.controller.stop()');
  });
test('reordering earlier rows without changing the actual successor still permits the bridge', async () => {
  await setup(['X', 'A', 'B', 'C']);
  await page.evaluate("harness.model.order=['A','B','X','C']");
  await page.waitForTimeout(250);
  expect(await page.evaluate('harness.controller.status().active')).toBe(true);
  await page.evaluate('harness.end()');
  expect(await page.evaluate('harness.snapshot().prefixes')).toEqual([
    { started: true, stopped: false },
  ]);
});
test('pause while the next track is buffering stops the independent prefix immediately', async () => {
  await setup();
  await page.evaluate(
    'harness.model.ready=0;harness.end();harness.next();harness.pause()',
  );
  const result = await page.evaluate<{
    status: { active: boolean };
    prefixes: { stopped: boolean }[];
    gate: number;
    delay: number;
    closes: number;
  }>('harness.snapshot()');
  expect(result.status.active).toBe(false);
  expect(result.prefixes[0].stopped).toBe(true);
  expect(result.gate).toBe(1);
  expect(result.delay).toBe(0);
  expect(result.closes).toBe(0);
});
async function prepareSwitch(contentLength?: number) {
  await prepareAlignmentSeek(undefined, contentLength);
  await page.evaluate(
    'harness.model.clock=7;harness.finishSeek();harness.feedMatches(0,1)',
  );
  await expect
    .poll(() => page.evaluate("harness.nodes.some(n=>n.kind==='processor')"))
    .toBe(true);
  await page.evaluate('harness.feedMatches(0, 1)');
  expect(await page.evaluate('harness.controller.status().event')).toBe(
    'bridge-start',
  );
  await page.evaluate(() => {
    const interval = 2048 / harness.context.sampleRate;
    harness.model.clock += 0.4;
    harness.model.mediaTime += 0.4;
    harness.nodes.find((node) => node.kind === 'delay')!.delayTime.value = 0.2;
    for (let i = 0; i < 24; i++) {
      if (i) {
        harness.model.clock += interval;
        harness.model.mediaTime += interval;
      }
      harness.feedMatches(0, 1);
    }
  });
  expect(await page.evaluate('harness.controller.status().event')).toBe(
    'handoff-scheduled',
  );
  expect(await page.evaluate('harness.controller.status().successes')).toBe(0);
}
for (const action of ['rate', 'pause'])
  test(`interrupting the 75ms handoff window (${action}) cancels gates and never reports success`, async () => {
    await prepareSwitch();
    expect(await page.evaluate('harness.snapshot().pendingNativeOpen')).toBe(
      true,
    );
    await page.evaluate((action) => {
      if (action === 'pause') harness.pause();
      else {
        harness.video.playbackRate = 1.25;
        harness.video.dispatchEvent(new Event('ratechange'));
      }
    }, action);
    const result = await page.evaluate<{
      status: { active: boolean; successes: number };
      gate: number;
      pendingNativeOpen: boolean;
      delay: number;
      prefixes: { stopped: boolean }[];
    }>('harness.snapshot()');
    expect(result.status.successes).toBe(0);
    expect(result.status.active).toBe(false);
    expect(result.gate).toBe(1);
    expect(result.pendingNativeOpen).toBe(false);
    expect(result.delay).toBe(0);
    expect(result.prefixes[0].stopped).toBe(true);
  });
test('only a completed handoff reports success and preserves the aligned delay', async () => {
  await prepareSwitch();
  await page.evaluate('harness.model.clock+=.3');
  await expect
    .poll(() => page.evaluate('harness.controller.status().active'))
    .toBe(false);
  expect(await page.evaluate('harness.controller.status().successes')).toBe(1);
  expect(await page.evaluate('harness.snapshot().delay')).toBe(0.2);
  expect(await page.evaluate('harness.snapshot().gate')).toBe(1);
});

async function prepareInterlude(tail = 'matching') {
  await prepareSwitch(tail === 'partial' ? 100000 : undefined);
  await page.evaluate((tail) => {
    harness.model.tail = tail;
    if (tail === 'silent') harness.silenceTail();
    Object.assign(document.querySelector('#movie_player')!, {
      getDuration: () => 13,
    });
    harness.model.clock += 0.3;
  }, tail);
  await expect
    .poll(() => page.evaluate('harness.controller.status().event'))
    .toBe('ready');
  expect(await page.evaluate('harness.snapshot().delay')).toBe(0.2);
}

for (const tail of [
  'matching',
  'more audio',
  'mismatch',
  'silent',
  'waiting',
  'ratechange',
  'late',
  'partial',
]) {
  test(`interlude end scheduling preserves the last native frame (${tail})`, async () => {
    await prepareInterlude(tail);
    const result = await page.evaluate((tail) => {
      const h = harness;
      if (tail === 'waiting' || tail === 'ratechange')
        h.video.dispatchEvent(new Event(tail));
      h.model.clock = tail === 'late' ? 11.88 : 11.812;
      h.model.ended = true;
      h.end();
      const start = h.nodes
        .filter((n) => n.kind === 'buffer')
        .at(-1)?.startedAt;
      const gate = h.nodes.find((n) => n.kind === 'gain')!.gain.events.at(-1);
      const source = h.nodes.find((n) => n.kind === 'element')!;
      return {
        start,
        gate,
        reads: h.model.tailReads,
        taps: source.connections.filter((n) => n.kind === 'splitter').length,
      };
    }, tail);
    const expected =
      tail === 'matching' ? 12 : tail === 'late' ? 12.08 : 12.012;
    expect(result.start).toBeCloseTo(expected, 7);
    expect(result.gate?.at).toBe(result.start);
    expect(result.gate?.value).toBe(0);
    expect(result.taps).toBe(0);
    if (tail === 'matching' || tail === 'silent') expect(result.reads).toBe(2);
    if (
      tail === 'waiting' ||
      tail === 'ratechange' ||
      tail === 'partial' ||
      tail === 'late'
    )
      expect(result.reads).toBe(0);
  });
}

test('the final interlude releases its end analysis even without a successor', async () => {
  await prepareSwitch();
  await page.evaluate(() => {
    harness.model.order = ['A', 'B'];
    harness.model.clock += 0.3;
  });
  await expect
    .poll(() => page.evaluate('harness.controller.status().successes'))
    .toBe(1);
  const result = await page.evaluate(() => {
    const element = harness.nodes.find((n) => n.kind === 'element')!;
    const taps = () =>
      element.connections.filter((n) => n.kind === 'splitter').length;
    const before = taps();
    harness.model.ended = true;
    harness.model.paused = true;
    harness.end();
    return { before, after: taps(), delay: harness.snapshot().delay };
  });
  expect(result).toEqual({ before: 1, after: 0, delay: 0.2 });
});

test('replacing the successor during interlude preload preserves the audible delay', async () => {
  await prepareInterlude();
  const result = await page.evaluate(() => {
    harness.model.order = ['A', 'B', 'D'];
    harness.end();
    return harness.snapshot();
  });
  expect(result.status).toMatchObject({ reason: 'next item changed' });
  expect(result.delay).toBe(0.2);
  expect(result.gate).toBe(1);
  expect(result.prefixes).toHaveLength(1);
});

test('a paused seek during interlude preload keeps the selection muted until resume', async () => {
  await prepareInterlude();
  const paused = await page.evaluate(() => {
    harness.model.playerState = 2;
    harness.video.currentTime = 106;
    harness.video.dispatchEvent(new Event('seeking'));
    harness.finishSeek();
    return harness.snapshot();
  });
  expect(paused.status).toMatchObject({ reason: 'external seek' });
  expect(paused.gate).toBe(0);
  const resumed = await page.evaluate(() => {
    harness.model.playerState = 1;
    harness.video.dispatchEvent(new Event('playing'));
    return harness.snapshot();
  });
  expect(resumed.gate).toBe(1);
  expect(resumed.mediaTime).toBe(106);
});

test('an explicit player pause at the interlude end prevents a new bridge', async () => {
  await prepareInterlude();
  const paused = await page.evaluate(() => {
    harness.model.playerState = 2;
    harness.model.ended = true;
    harness.model.clock += 0.1;
    harness.model.mediaTime += 0.1;
    harness.end();
    return harness.snapshot();
  });
  expect(paused.prefixes).toHaveLength(1);
  expect(paused.status).toMatchObject({ active: false, reason: 'paused' });
  expect(paused.gate).toBe(0);
  expect(paused.delay).toBe(0);
});

for (const [duration, minimum] of [
  [13, 2],
  [42, 2],
  [43, 10],
  [200, 10],
]) {
  test(`preload cutoff after handoff for a ${duration}-second track`, async () => {
    await prepareSwitch();
    await page.evaluate(
      ({ duration, minimum }) => {
        const h = harness;
        h.model.playerTime = duration - minimum;
        let reads = 0;
        Object.assign(document.querySelector('#movie_player')!, {
          getDuration: () => {
            reads++;
            return duration;
          },
        });
        Object.assign(window, { durationReads: () => reads });
        h.model.clock += 0.3;
      },
      { duration, minimum },
    );
    await expect
      .poll(() => page.evaluate('durationReads()'))
      .toBeGreaterThan(0);
    expect(await page.evaluate('harness.controller.status().attempts')).toBe(1);
    await page.evaluate('harness.model.playerTime -= 0.1');
    await expect
      .poll(() => page.evaluate('harness.controller.status().event'))
      .toBe('ready');
    expect(await page.evaluate('harness.controller.status().attempts')).toBe(2);
    await page.evaluate('harness.controller.stop()');
  });
}

for (const action of ['pause', 'rate', 'disable'] as const) {
  test(`the audio gate owns the position before success is recorded (${action})`, async () => {
    await prepareSwitch();
    const outcome = await page.evaluate((action) => {
      harness.model.clock += 0.1;
      const before = harness.snapshot();
      const writeCount = before.seeks.length;
      if (action === 'pause') harness.pause();
      else if (action === 'rate') {
        harness.video.playbackRate = 1.25;
        harness.video.dispatchEvent(new Event('ratechange'));
      } else harness.controller.stop();
      return { before, writeCount, after: harness.snapshot() };
    }, action);
    expect(outcome.before.gate).toBe(1);
    expect(outcome.before.prefixGate).toBe(0);
    expect(outcome.before.status.successes).toBe(0);
    const correction = action === 'pause' ? 0.2 : 0;
    expect(outcome.after.mediaTime).toBeCloseTo(
      outcome.before.mediaTime - correction,
      6,
    );
    expect(outcome.after.seeks).toHaveLength(
      outcome.writeCount + Number(action === 'pause'),
    );
    expect(outcome.after.delay).toBe(action === 'rate' ? 0.2 : 0);
    expect(outcome.after.gate).toBe(action === 'pause' ? 0 : 1);
  });
}

for (const audio of ['matching', 'wrong source'] as const) {
  test(`pausing before fresh alignment verifies the heard position on resume (${audio})`, async () => {
    await prepareAlignmentSeek();
    const result = await page.evaluate(() => {
      const position = harness.model.mediaTime;
      harness.model.clock = position - 100;
      harness.finishSeek();
      harness.pause();
      return { position, after: harness.snapshot() };
    });
    expect(result.after.status.event).toBe('pause-recovery');
    expect(result.after.prefixes[0].stopped).toBe(true);
    expect(result.after.gate).toBe(0);
    expect(result.after.mediaTime).toBe(result.position);
    expect(result.after.seeks).toHaveLength(1);
    await page.evaluate(() => {
      harness.model.paused = false;
      harness.model.playerState = 1;
    });
    await expect
      .poll(() => page.evaluate('harness.model.seeks.length'))
      .toBe(2);
    await page.evaluate(
      (wrong) => harness.finishRecovery(wrong),
      audio === 'wrong source',
    );
    const resumed = await page.evaluate(() => harness.snapshot());
    expect(resumed.gate).toBe(1);
    if (audio === 'matching') {
      expect(resumed.status.reason).toBe('native position fallback');
      expect(resumed.mediaTime).toBeCloseTo(result.position, 1);
    } else {
      expect(resumed.status.reason).toBe('native position unverified');
      expect(resumed.mediaTime).toBeLessThan(101);
    }
  });
}

for (const completion of [
  'pending',
  'seeked',
  'user seek',
  'reload',
] as const) {
  test(`pausing during resume verification keeps the original heard position (${completion})`, async () => {
    await prepareAlignmentSeek();
    const heard = await page.evaluate(() => {
      const position = harness.model.mediaTime;
      harness.model.clock = position - 100;
      harness.finishSeek();
      harness.pause();
      harness.model.paused = false;
      harness.model.playerState = 1;
      return position;
    });
    await expect
      .poll(() => page.evaluate('harness.model.seeks.length'))
      .toBe(2);
    const paused = await page.evaluate((completion) => {
      const probe = harness.model.mediaTime;
      if (completion !== 'pending') harness.finishSeek();
      if (completion === 'reload') {
        harness.model.ready = 0;
        harness.model.mediaTime = 0;
        harness.model.playerTime = 0;
        harness.video.dispatchEvent(new Event('emptied'));
      }
      harness.model.playerState = 2;
      harness.pause();
      return { probe, ...harness.snapshot() };
    }, completion);
    expect(paused.gate).toBe(0);
    expect(paused.status.event).toBe('pause-recovery');
    expect(paused.mediaTime).toBe(completion === 'reload' ? 0 : paused.probe);
    expect(paused.seeks).toHaveLength(2);
    if (completion === 'user seek') {
      const userSeek = await page.evaluate(() => {
        harness.video.currentTime = 160;
        return harness.snapshot();
      });
      expect(userSeek.status.reason).toBe('external seek');
      expect(userSeek.mediaTime).toBe(160);
      expect(userSeek.seeks).toEqual([...paused.seeks, 160]);
      expect(userSeek.gate).toBe(1);
      return;
    }
    await page.evaluate(() => {
      if (harness.model.seeking) harness.finishSeek();
      harness.model.clock += 2;
      harness.model.paused = false;
      harness.model.ready = 4;
      harness.model.playerState = 1;
    });
    if (completion === 'reload') {
      await expect
        .poll(() =>
          page.evaluate('harness.nodes.some(node=>node.onaudioprocess)'),
        )
        .toBe(true);
      await page.evaluate('harness.feedIdentity()');
    }
    await expect
      .poll(() => page.evaluate('harness.model.seeks.length'))
      .toBe(3);
    await page.evaluate(() => harness.finishRecovery());
    const resumed = await page.evaluate(() => harness.snapshot());
    expect(resumed.gate).toBe(1);
    expect(resumed.status.reason).toBe('native position fallback');
    expect(resumed.mediaTime).toBeCloseTo(
      completion === 'reload' ? heard - 100 : heard,
      1,
    );
  });
}

test('pausing an aligned prefix preserves the heard position before the native delay', async () => {
  await prepareAlignmentSeek();
  const result = await page.evaluate(() => {
    harness.model.clock = 7;
    harness.finishSeek();
    harness.feedMatches(0, 1);
    harness.model.clock = 8.2;
    harness.model.mediaTime = 108.35;
    harness.nodes.find((node) => node.kind === 'delay')!.delayTime.value = 0.2;
    harness.feedMatches(0, 1);
    harness.pause();
    return harness.snapshot();
  });
  expect(result.status.reason).toBe('paused');
  expect(result.mediaTime).toBeCloseTo(108.2, 6);
  expect(result.seeks).toHaveLength(2);
});

for (const audio of ['different', 'silent'] as const) {
  test(`fresh ${audio} audio cancels the scheduled handoff before the gate opens`, async () => {
    await prepareSwitch();
    const result = await page.evaluate((audio) => {
      harness.model.clock += 2048 / harness.context.sampleRate;
      harness.feedMatches(audio === 'silent' ? null : 0.3, 1);
      harness.model.clock += 0.1;
      return harness.snapshot();
    }, audio);
    expect(result.gate).toBe(0);
    expect(result.prefixGate).toBe(1);
    expect(result.status.active).toBe(true);
    expect(result.status.successes).toBe(0);
  });
  test(`fresh ${audio} audio after the gate opens cannot be recorded as success`, async () => {
    await prepareSwitch();
    const result = await page.evaluate((audio) => {
      harness.model.clock += 0.1;
      harness.feedMatches(audio === 'silent' ? null : 0.3, 1);
      return harness.snapshot();
    }, audio);
    expect(result.gate).toBe(1);
    expect(result.delay).toBe(0.2);
    expect(result.prefixes[0].stopped).toBe(true);
    expect(result.status.reason).toBe('native handoff interrupted');
    expect(result.status.successes).toBe(0);
  });
}

for (const notification of ['waiting', 'poll'] as const) {
  test(`buffering after scheduling cancels both gates and allows a fresh handoff (${notification})`, async () => {
    await prepareSwitch();
    await page.evaluate((notification) => {
      harness.model.clock += 0.02;
      harness.model.ready = 2;
      harness.model.playerState = 3;
      if (notification === 'waiting')
        harness.video.dispatchEvent(new Event('waiting'));
    }, notification);
    await expect
      .poll(() => page.evaluate('harness.snapshot().pendingNativeOpen'))
      .toBe(false);
    await page.evaluate('harness.model.clock+=.28');
    const restored = await page.evaluate(() => harness.snapshot());
    expect(restored.gate).toBe(0);
    expect(restored.prefixGate).toBe(1);
    expect(restored.status.active).toBe(true);
    expect(restored.status.successes).toBe(0);
    expect(restored.prefixes[0].stopped).toBe(false);
    await page.evaluate(() => {
      harness.model.ready = 4;
      harness.model.playerState = 1;
      harness.model.clock += 0.4;
      harness.feedMatches(0, 1);
    });
    expect(
      await page.evaluate(
        () =>
          harness.controller
            .status()
            .events?.filter(
              (e: { event: string }) => e.event === 'handoff-scheduled',
            ).length,
      ),
    ).toBe(1);
    await page.evaluate(() => {
      harness.model.clock += 0.4;
      harness.feedMatches();
      harness.model.clock += 0.3;
    });
    await expect
      .poll(() => page.evaluate('harness.controller.status().successes'))
      .toBe(1);
    expect(await page.evaluate('harness.controller.status().fallbacks')).toBe(
      0,
    );
  });
}

for (const notification of ['waiting', 'pause', 'poll'] as const) {
  test(`buffering before a switch discards old waveform matches (${notification})`, async () => {
    await prepareAlignmentSeek();
    await page.evaluate(
      'harness.model.clock=7;harness.finishSeek();harness.feedMatches(0,1)',
    );
    await expect
      .poll(() => page.evaluate("harness.nodes.some(n=>n.kind==='processor')"))
      .toBe(true);
    const stalled = await page.evaluate((notification) => {
      harness.model.clock = 7.4;
      harness.nodes.find((node) => node.kind === 'delay')!.delayTime.value =
        0.2;
      harness.feedMatches(0, 23);
      harness.model.ready = 2;
      harness.model.playerState = 3;
      if (notification === 'pause') harness.pause();
      if (notification === 'waiting')
        harness.video.dispatchEvent(new Event('waiting'));
      return {
        clock: harness.model.clock,
        reads: harness.model.readinessReads,
      };
    }, notification);
    if (notification === 'poll') {
      await expect
        .poll(() => page.evaluate('harness.model.readinessReads'))
        .toBeGreaterThan(stalled.reads);
    }
    const states = await page.evaluate((beforeBuffering) => {
      harness.model.ready = 4;
      harness.model.paused = false;
      harness.model.playerState = 1;
      harness.model.clock += 0.1;
      harness.feedMatches(0, 1, beforeBuffering);
      const whileDraining = harness.controller.status().event;
      harness.model.clock += 0.4;
      harness.feedMatches(0, 1, beforeBuffering + 0.05);
      harness.feedMatches(0, 23);
      const oneShort = harness.controller.status().event;
      harness.model.clock += 2048 / harness.context.sampleRate;
      harness.feedMatches(0, 1);
      return [whileDraining, oneShort, harness.controller.status().event];
    }, stalled.clock);
    expect(states).toEqual([
      'bridge-start',
      'bridge-start',
      'handoff-scheduled',
    ]);
  });
}

for (const stamps of ['identical', 'advancing'] as const) {
  test(`a burst reusing one audio block counts once (${stamps} timestamps)`, async () => {
    await prepareAlignmentSeek();
    await page.evaluate(
      'harness.model.clock=7;harness.finishSeek();harness.feedMatches(0,1)',
    );
    await expect
      .poll(() => page.evaluate("harness.nodes.some(n=>n.kind==='processor')"))
      .toBe(true);
    const states = await page.evaluate((stamps) => {
      harness.model.clock = 7.4;
      harness.nodes.find((node) => node.kind === 'delay')!.delayTime.value =
        0.2;
      if (stamps === 'identical') {
        for (let i = 0; i < 24; i++) harness.feedMatches(0, 1);
      } else harness.feedMatches(0, 24, harness.model.clock, true);
      const burst = harness.controller.status().event;
      const interval = 2048 / harness.context.sampleRate;
      harness.model.clock += interval;
      harness.feedMatches(0, 22);
      const oneShort = harness.controller.status().event;
      harness.model.clock += interval;
      harness.feedMatches(0, 3);
      return [burst, oneShort, harness.controller.status().event];
    }, stamps);
    expect(states).toEqual([
      'bridge-start',
      'bridge-start',
      'handoff-scheduled',
    ]);
  });
}

test('a queued waiting event cancels the switch even if readyState has recovered', async () => {
  await prepareSwitch();
  const state = await page.evaluate(() => {
    harness.model.clock += 0.02;
    harness.video.dispatchEvent(new Event('waiting'));
    harness.model.clock += 0.28;
    return harness.snapshot();
  });
  expect(state.gate).toBe(0);
  expect(state.prefixGate).toBe(1);
  expect(state.status.successes).toBe(0);
});

test('a stall observed before the audio gate uses prefix recovery on exhaustion', async () => {
  await prepareSwitch();
  const status = await page.evaluate(() => {
    harness.model.clock += 0.02;
    harness.model.ready = 2;
    harness.model.playerState = 3;
    harness.video.dispatchEvent(new Event('waiting'));
    harness.model.clock = 12;
    harness.nodes.find((node) => node.kind === 'buffer')!.finish();
    return harness.snapshot();
  });
  expect(status.status.successes).toBe(0);
  expect(status.status.event).toBe('fallback-seek');
  expect(status.gate).toBe(0);
});

test('a stall first observed after the audio gate does not reclaim native position', async () => {
  await prepareSwitch();
  const result = await page.evaluate(() => {
    const position = harness.model.mediaTime;
    const writeCount = harness.model.seeks.length;
    harness.model.ready = 2;
    harness.model.playerState = 3;
    harness.model.clock = 12;
    harness.nodes.find((node) => node.kind === 'buffer')!.finish();
    return { position, writeCount, after: harness.snapshot() };
  });
  expect(result.after.status.successes).toBe(0);
  expect(result.after.status.reason).toBe('native playback resumed');
  expect(result.after.gate).toBe(1);
  expect(result.after.mediaTime).toBe(result.position);
  expect(result.after.seeks).toHaveLength(result.writeCount);
});

for (const notification of ['waiting', 'poll'] as const) {
  test(`rebuffering after the audio gate never resumes the prefix (${notification})`, async () => {
    await prepareSwitch();
    const before = await page.evaluate((notification) => {
      harness.model.clock += 0.1;
      const state = harness.snapshot();
      harness.model.ready = 2;
      harness.model.playerState = 3;
      harness.model.paused = true;
      if (notification === 'waiting')
        harness.video.dispatchEvent(new Event('waiting'));
      return state;
    }, notification);
    expect(before.gate).toBe(1);
    expect(before.prefixGate).toBe(0);
    expect(before.status.successes).toBe(0);
    await expect
      .poll(() => page.evaluate('harness.controller.status().active'))
      .toBe(false);
    const resumed = await page.evaluate(() => {
      harness.model.clock = 12;
      harness.model.ready = 4;
      harness.model.playerState = 1;
      harness.model.paused = false;
      return harness.snapshot();
    });
    expect(resumed.status.reason).toBe('native handoff interrupted');
    expect(resumed.status.successes).toBe(0);
    expect(resumed.gate).toBe(1);
    expect(resumed.prefixGate).toBe(0);
    expect(resumed.prefixes[0].stopped).toBe(true);
    expect(resumed.delay).toBe(before.delay);
    expect(resumed.mediaTime).toBe(before.mediaTime);
    expect(resumed.seeks).toEqual(before.seeks);

    const userSeek = await page.evaluate(() => {
      harness.model.mediaTime = 160;
      harness.model.seeking = true;
      harness.video.dispatchEvent(new Event('seeking'));
      harness.finishSeek();
      return harness.snapshot();
    });
    expect(userSeek.mediaTime).toBe(160);
    expect(userSeek.delay).toBe(0);
    expect(userSeek.seeks).toEqual(before.seeks);
  });
}

for (const notification of ['emptied', 'poll'] as const) {
  test(`a same-track reload after post-gate rebuffering drops the old delay without a seek event (${notification})`, async () => {
    await prepareSwitch();
    const buffered = await page.evaluate(() => {
      harness.model.clock += 0.1;
      harness.model.ready = 2;
      harness.model.playerState = 3;
      harness.video.dispatchEvent(new Event('waiting'));
      return harness.snapshot();
    });
    expect(buffered.status.active).toBe(false);
    expect(buffered.delay).toBe(0.2);
    await page.evaluate((notification) => {
      if (notification === 'emptied') {
        harness.model.ready = 0;
        harness.video.dispatchEvent(new Event('emptied'));
      } else harness.model.currentSrc = 'fixture:b-reloaded';
      harness.model.ready = 4;
      harness.model.playerState = 1;
      harness.model.mediaTime = 0;
    }, notification);
    await expect.poll(() => page.evaluate('harness.snapshot().delay')).toBe(0);
    const restarted = await page.evaluate(() => harness.snapshot());
    expect(restarted.mediaTime).toBe(0);
    expect(restarted.gate).toBe(1);
    expect(restarted.prefixes[0].stopped).toBe(true);
    expect(restarted.seeks).toEqual(buffered.seeks);
  });
}

for (const state of [
  'queued',
  'drained',
  'manual seek',
  'late seek notification',
  'rapid resume',
] as const) {
  test(`a user pause after post-gate rebuffering resumes at the owned position (${state})`, async () => {
    await prepareSwitch();
    const result = await page.evaluate((state) => {
      harness.model.clock += 0.1;
      harness.model.ready = 2;
      harness.model.playerState = 3;
      harness.video.dispatchEvent(new Event('waiting'));
      harness.pause();
      const buffering = harness.snapshot();
      const writes = [...buffering.seeks];
      if (state === 'drained') harness.model.clock += 0.25;
      if (state === 'late seek notification') harness.model.mediaTime = 160;
      harness.model.playerState = 2;
      harness.pause();
      const paused = harness.snapshot();
      if (harness.model.seeking) {
        harness.video.dispatchEvent(new Event('seeking'));
        if (state === 'manual seek') harness.video.currentTime = 160;
        if (state !== 'rapid resume') harness.finishSeek();
      }
      harness.model.clock += 0.05;
      harness.model.paused = false;
      harness.model.ready = 4;
      harness.model.playerState = 1;
      harness.video.dispatchEvent(new Event('playing'));
      const beforeSeeked = harness.snapshot();
      if (state === 'rapid resume') harness.finishSeek();
      return {
        buffering,
        writes,
        paused,
        beforeSeeked,
        resumed: harness.snapshot(),
      };
    }, state);
    expect(result.buffering.gate).toBe(1);
    expect(result.paused.gate).toBe(0);
    expect(result.resumed.gate).toBe(1);
    if (state === 'rapid resume') expect(result.beforeSeeked.gate).toBe(1);
    expect(result.resumed.delay).toBe(0);
    const heard = result.buffering.mediaTime - (state === 'drained' ? 0 : 0.2);
    expect(result.resumed.mediaTime).toBeCloseTo(
      state === 'manual seek' || state === 'late seek notification'
        ? 160
        : heard,
      6,
    );
    if (state !== 'drained' && state !== 'late seek notification')
      result.writes.push(heard);
    if (state === 'manual seek') result.writes.push(160);
    expect(result.resumed.seeks).toEqual(result.writes);
  });
}

for (const userSeek of [
  'none',
  'late notification',
  'while held',
  'reload while held',
  'newer seek after reload',
  'native seek after replacement starts',
  'seek during restore',
  'different track after reload',
] as const) {
  test(`a logical re-pause preserves the resumed position (${userSeek})`, async () => {
    await prepareSwitch();
    const result = await page.evaluate((userSeek) => {
      harness.model.clock += 0.3;
      harness.nodes.find((node) => node.kind === 'buffer')!.finish();
      const before = harness.snapshot();
      harness.model.playerState = 2;
      harness.video.dispatchEvent(new Event('pause'));
      harness.model.playerState = 1;
      harness.video.dispatchEvent(new Event('play'));
      harness.video.dispatchEvent(new Event('seeking'));
      harness.model.clock += 0.01;
      const armed = harness.snapshot();
      harness.model.playerState = 2;
      harness.video.dispatchEvent(new Event('pause'));
      const paused = harness.snapshot();
      harness.finishSeek();
      if (userSeek !== 'none' && userSeek !== 'late notification') {
        harness.video.currentTime = 160;
        harness.finishSeek();
      }
      if (
        userSeek === 'reload while held' ||
        userSeek === 'newer seek after reload' ||
        userSeek === 'native seek after replacement starts' ||
        userSeek === 'seek during restore' ||
        userSeek === 'different track after reload'
      ) {
        harness.model.paused = true;
        harness.model.ready = 0;
        harness.video.dispatchEvent(new Event('emptied'));
        harness.model.ready = 1;
        if (userSeek !== 'native seek after replacement starts')
          harness.video.dispatchEvent(new Event('seeked'));
        harness.model.ready = 4;
        harness.model.paused = false;
        if (userSeek === 'native seek after replacement starts')
          harness.model.currentSrc = 'fixture:b-replacement';
        harness.video.dispatchEvent(new Event('playing'));
        if (userSeek === 'newer seek after reload') {
          harness.video.currentTime = 165;
          harness.finishSeek();
        }
        if (userSeek === 'native seek after replacement starts') {
          harness.model.mediaTime = 165;
          harness.model.seeking = true;
          harness.video.dispatchEvent(new Event('seeking'));
          harness.finishSeek();
        }
        if (userSeek === 'different track after reload') {
          harness.model.id = '';
          harness.model.mediaTime = 165;
          harness.model.seeking = true;
          harness.video.dispatchEvent(new Event('seeking'));
          harness.finishSeek();
          harness.model.id = 'C';
          harness.model.currentSrc = 'fixture:c';
          harness.model.mediaTime = 180;
          harness.video.dispatchEvent(new Event('playing'));
        }
        harness.model.clock += 0.185;
        harness.model.mediaTime += 0.185;
      }
      const completed = harness.snapshot();
      if (userSeek === 'late notification') harness.model.mediaTime = 160;
      harness.model.playerState = 1;
      harness.video.dispatchEvent(new Event('play'));
      let rateDuringSeek: number | undefined;
      if (userSeek === 'seek during restore') {
        harness.video.playbackRate = 1.25;
        rateDuringSeek = harness.video.playbackRate;
        harness.video.currentTime = 165;
      }
      if (harness.model.seeking) {
        harness.model.clock += 0.01;
        harness.finishSeek();
      }
      return {
        before,
        armed,
        paused,
        completed,
        resumed: harness.snapshot(),
        rateDuringSeek,
        resumedRate: harness.video.playbackRate,
      };
    }, userSeek);
    expect(result.armed.gate).toBe(1);
    expect(result.paused.gate).toBe(0);
    expect(result.completed.gate).toBe(0);
    expect(result.resumed.gate).toBe(1);
    if (userSeek === 'seek during restore') {
      expect(result.rateDuringSeek).toBe(0);
      expect(result.resumedRate).toBe(1.25);
    }
    expect(result.resumed.mediaTime).toBeCloseTo(
      userSeek === 'none'
        ? result.before.mediaTime - 0.2
        : userSeek === 'different track after reload'
          ? 180.185
          : userSeek === 'newer seek after reload' ||
              userSeek === 'native seek after replacement starts' ||
              userSeek === 'seek during restore'
            ? 165
            : 160,
      6,
    );
  });
}

test('resuming at metadata readiness waits for the reload to finish its initial seek', async () => {
  await prepareSwitch();
  const result = await page.evaluate(() => {
    harness.model.clock += 0.3;
    harness.nodes.find((node) => node.kind === 'buffer')!.finish();
    harness.model.playerState = 2;
    harness.video.currentTime = 160;
    harness.finishSeek();
    harness.model.ready = 0;
    harness.model.mediaTime = 0;
    harness.video.dispatchEvent(new Event('emptied'));
    // Chromium exposes the requested default while there is still no metadata.
    harness.model.mediaTime = 114.65;
    harness.timedEvent('loadstart', 0);
    const writes = harness.model.seeks.length;
    harness.model.ready = 1;
    harness.model.playerState = 1;
    harness.video.dispatchEvent(new Event('play'));
    const beforeStartup = {
      gate: harness.snapshot().gate,
      writes: harness.model.seeks.length,
    };
    harness.model.seeking = true;
    harness.model.mediaTime = 114.65;
    harness.video.dispatchEvent(new Event('loadedmetadata'));
    harness.video.dispatchEvent(new Event('seeking'));
    harness.model.ready = 4;
    harness.finishSeek();
    harness.video.dispatchEvent(new Event('seeking'));
    harness.model.clock += 0.01;
    harness.finishSeek();
    return { writes, beforeStartup, resumed: harness.snapshot() };
  });
  expect(result.beforeStartup).toEqual({ gate: 0, writes: result.writes });
  expect(result.resumed.seeks).toHaveLength(result.writes + 1);
  expect(result.resumed.mediaTime).toBe(160);
  expect(result.resumed.gate).toBe(1);
});

test('a delegated media setter cannot release the next output after its watcher is retired', async () => {
  await prepareSwitch();
  await page.evaluate(() => {
    harness.model.clock += 0.3;
    harness.nodes.find((node) => node.kind === 'buffer')!.finish();
    const prior = Object.getOwnPropertyDescriptor(
      harness.video,
      'currentTime',
    )!;
    Object.defineProperty(harness.video, 'currentTime', {
      configurable: true,
      get: () => prior.get!.call(harness.video),
      set: (value) => prior.set!.call(harness.video, value),
    });
    harness.model.mediaTime = 274;
    harness.model.playerTime = 174;
  });
  await expect
    .poll(() => page.evaluate('harness.controller.status().event'))
    .toBe('ready');
  const result = await page.evaluate(() => {
    const start = harness.model.clock;
    const writes = harness.model.seeks.length;
    harness.end();
    harness.model.id = 'C';
    harness.model.currentSrc = 'fixture:c';
    harness.model.mediaTime = 200;
    harness.model.playerTime = 0;
    harness.model.clock = start + 5.9;
    harness.feedIdentity();
    return { writes, after: harness.snapshot() };
  });
  expect(result.after.seeks).toHaveLength(result.writes + 1);
  expect(result.after.status.active).toBe(true);
  expect(result.after.gate).toBe(0);
});

test('rates are captured before post-gate handoff bookkeeping', async () => {
  await prepareSwitch();
  const result = await page.evaluate(() => {
    harness.model.clock += 0.1;
    harness.model.mediaTime += 0.1;
    harness.video.playbackRate = 2;
    harness.model.clock += 0.13;
    harness.model.mediaTime += 0.26;
    harness.video.playbackRate = 1;
    const before = harness.snapshot();
    harness.pause();
    return { before, paused: harness.snapshot() };
  });
  expect(result.before.status.successes).toBe(0);
  expect(result.before.gate).toBe(1);
  expect(result.paused.mediaTime).toBeCloseTo(
    result.before.mediaTime - 0.33,
    6,
  );
  expect(result.paused.gate).toBe(0);
});

test('a brief faster rate cannot disguise a completed user seek as playback', async () => {
  await prepareSwitch();
  const result = await page.evaluate(() => {
    harness.model.clock += 0.3;
    harness.nodes.find((node) => node.kind === 'buffer')!.finish();
    const writes = [...harness.model.seeks];
    harness.model.playerState = 2;
    harness.video.dispatchEvent(new Event('pause'));
    harness.video.playbackRate = 4;
    harness.model.clock += 0.01;
    harness.video.playbackRate = 1;
    harness.model.clock += 0.07;
    harness.model.mediaTime += 0.29;
    const requested = harness.model.mediaTime;
    harness.pause();
    return { requested, writes, paused: harness.snapshot() };
  });
  expect(result.paused.mediaTime).toBe(result.requested);
  expect(result.paused.seeks).toEqual(result.writes);
});

test('a late stop event mutes the current pause without using its stale position', async () => {
  await prepareSwitch();
  await page.evaluate(() => {
    harness.model.clock += 0.3;
    harness.nodes.find((node) => node.kind === 'buffer')!.finish();
    harness.model.clock += 0.169;
    harness.model.mediaTime += 0.054;
  });
  const beforePoll = await page.evaluate(() => harness.model.readinessReads);
  await expect
    .poll(() => page.evaluate('harness.model.readinessReads'))
    .toBeGreaterThan(beforePoll);
  const result = await page.evaluate(() => {
    harness.model.clock += 0.011;
    harness.model.mediaTime += 0.011;
    harness.model.playerState = 2;
    harness.model.paused = true;
    const position = harness.model.mediaTime;
    harness.timedEvent('pause', 180);
    const stale = harness.snapshot();
    harness.timedEvent('playing', 65);
    harness.timedEvent('pause', 0);
    return { position, stale, paused: harness.snapshot() };
  });
  expect(result.stale.gate).toBe(0);
  expect(result.stale.mediaTime).toBe(result.position);
  expect(result.paused.mediaTime).toBeCloseTo(result.position - 0.085, 2);
});

test('pause polling before queued media events preserves the last audible position', async () => {
  await prepareSwitch();
  const position = await page.evaluate(() => {
    harness.model.clock += 0.3;
    harness.nodes.find((node) => node.kind === 'buffer')!.finish();
    harness.model.clock += 0.7;
    harness.model.mediaTime += 0.2;
    harness.model.playerState = 2;
    harness.model.paused = true;
    return harness.model.mediaTime;
  });
  await expect.poll(() => page.evaluate('harness.snapshot().gate')).toBe(0);
  const result = await page.evaluate(() => {
    const parked = harness.snapshot();
    harness.timedEvent('pause', 700);
    harness.timedEvent('playing', 200);
    harness.timedEvent('pause', 0);
    return { parked, corrected: harness.snapshot() };
  });
  expect(result.parked.mediaTime).toBe(position);
  expect(result.corrected.mediaTime).toBeCloseTo(position - 0.2, 2);
});

for (const completion of ['seeked', 'timeout'])
  test(`failed alignment reconciles the cumulative media position before native fallback (${completion})`, async () => {
    await setup();
    await page.evaluate(
      "harness.end();harness.next();harness.model.clock=10.65;harness.feedIdentity();harness.model.ready=1;harness.model.mediaTime=112.38;harness.model.clock=12;harness.nodes.find(n=>n.kind==='buffer').finish()",
    );
    expect(await page.evaluate('harness.snapshot().mediaTime')).toBeCloseTo(
      111.2,
      6,
    );
    expect(await page.evaluate('harness.snapshot().gate')).toBe(0);
    if (completion === 'seeked')
      await page.evaluate('harness.model.ready=4;harness.finishRecovery()');
    await expect
      .poll(() => page.evaluate('harness.controller.status().active'), {
        timeout: completion === 'seeked' ? 500 : 3000,
      })
      .toBe(false);
    expect(await page.evaluate('harness.snapshot().gate')).toBe(1);
    expect(await page.evaluate('harness.snapshot().delay')).toBe(0);
    expect(await page.evaluate('harness.snapshot().closes')).toBe(0);
  });

test('prefix exhaustion waits for a late native seekable range and resumes at the heard position', async () => {
  await setup();
  const waiting = await page.evaluate(() => {
    harness.end();
    harness.next();
    harness.model.ready = 0;
    harness.model.seekableEnd = 0;
    harness.model.playerState = 3;
    harness.pause();
    harness.model.clock = 12;
    harness.nodes.find((node) => node.kind === 'buffer')!.finish();
    return harness.snapshot();
  });
  expect(waiting.status.active).toBe(true);
  expect(waiting.gate).toBe(0);
  expect(waiting.seeks).toEqual([]);
  await page.evaluate(() => {
    harness.model.ready = 4;
    harness.model.paused = false;
    harness.model.playerState = 1;
    harness.model.seekableEnd = 111;
    harness.feedIdentity();
  });
  await expect
    .poll(() => page.evaluate('harness.model.seekableReads'))
    .toBeGreaterThan(0);
  expect(await page.evaluate('harness.snapshot().gate')).toBe(0);
  expect(await page.evaluate('harness.model.seeks')).toEqual([]);
  await page.evaluate(() => {
    harness.model.seekableEnd = 300;
  });
  await expect
    .poll(() => page.evaluate('harness.model.seeks'))
    .toEqual([111.2]);
  await page.evaluate(() => {
    harness.model.paused = false;
    harness.model.playerState = 1;
    harness.model.ready = 4;
    harness.finishRecovery();
  });
  await expect.poll(() => page.evaluate('harness.snapshot().gate')).toBe(1);
  expect(await page.evaluate('harness.snapshot().mediaTime')).toBeCloseTo(
    112,
    1,
  );
  expect(await page.evaluate('harness.controller.status().successes')).toBe(0);
});

test('a next track ID does not turn the outgoing media into a recovery target', async () => {
  await setup();
  const outgoing = await page.evaluate(() => {
    harness.end();
    harness.model.id = 'B';
    harness.model.playerState = 3;
    harness.model.clock = 12;
    harness.nodes.find((node) => node.kind === 'buffer')!.finish();
    return harness.snapshot();
  });
  expect(outgoing.status.active).toBe(true);
  expect(outgoing.gate).toBe(0);
  expect(outgoing.seeks).toEqual([]);
  await page.evaluate(() => {
    harness.next();
    harness.feedIdentity();
  });
  await expect
    .poll(() => page.evaluate('harness.model.seeks'))
    .toEqual([111.2]);
  await page.evaluate(() => harness.finishRecovery());
  await expect.poll(() => page.evaluate('harness.snapshot().gate')).toBe(1);
});

for (const url of ['same', 'different'] as const) {
  test(`outgoing audio cannot authorize a seek after a ${url} URL reload`, async () => {
    await setup();
    const state = await page.evaluate((url) => {
      harness.end();
      harness.model.id = 'B';
      harness.model.ready = 0;
      harness.model.mediaTime = 0;
      if (url === 'different') harness.model.currentSrc = 'fixture:alias-of-a';
      harness.video.dispatchEvent(new Event('emptied'));
      harness.model.ready = 4;
      harness.model.playerTime = 0;
      harness.model.playerState = 1;
      harness.model.clock = 12;
      harness.nodes.find((node) => node.kind === 'buffer')!.finish();
      harness.feedIdentity('other');
      return harness.snapshot();
    }, url);
    expect(state.seeks).toEqual([]);
    expect(state.gate).toBe(0);
    await expect
      .poll(() => page.evaluate('harness.snapshot().gate'), { timeout: 2200 })
      .toBe(1);
    expect(await page.evaluate('harness.model.seeks')).toEqual([]);
    expect(await page.evaluate('harness.controller.status()')).toMatchObject({
      reason: 'native position unavailable',
      nativeConfirmed: false,
      seekPending: false,
      heardSeconds: 12,
      nativeSeconds: expect.any(Number),
    });
  });
}

test('a cumulative MediaSource can advance into the next track without replacing its URL', async () => {
  await setup();
  const state = await page.evaluate(() => {
    harness.end();
    harness.model.id = 'B';
    harness.model.mediaTime = 104;
    harness.model.clock = 12;
    harness.nodes.find((node) => node.kind === 'buffer')!.finish();
    harness.feedIdentity();
    return harness.snapshot();
  });
  expect(state.seeks).toEqual([111.2]);
  expect(state.gate).toBe(0);
  await page.evaluate(() => harness.finishRecovery());
  await expect.poll(() => page.evaluate('harness.snapshot().gate')).toBe(1);
});

test('the next track can be confirmed by audio after restarting the same URL at zero', async () => {
  await setup();
  const result = await page.evaluate(() => {
    harness.end();
    harness.model.id = 'B';
    harness.model.ready = 0;
    harness.model.mediaTime = 0;
    harness.video.dispatchEvent(new Event('emptied'));
    harness.model.ready = 4;
    harness.model.playerTime = 0;
    harness.model.clock = 12;
    harness.nodes.find((node) => node.kind === 'buffer')!.finish();
    harness.feedIdentity();
    return harness.snapshot();
  });
  expect(result.seeks).toEqual([11.2]);
  expect(result.gate).toBe(0);
  await page.evaluate(() => harness.finishRecovery());
  await expect.poll(() => page.evaluate('harness.snapshot().gate')).toBe(1);
});

test('a short shared opening cannot authorize recovery on an unrelated source', async () => {
  await setup();
  const result = await page.evaluate(() => {
    harness.end();
    harness.next();
    harness.model.clock = 12;
    harness.nodes.find((node) => node.kind === 'buffer')!.finish();
    // Six genuine matches meet the count threshold while their time span is
    // still too short to prove the resource.
    harness.feedIdentity('shared-opening', 14, 6);
    return harness.snapshot();
  });
  expect(result.seeks).toEqual([]);
  expect(result.gate).toBe(0);
});

for (const [variation, rate] of [
  ['consistent', 48000],
  ['consistent', 24000],
  ['short first run', 48000],
  ['short second run', 48000],
  ['drift', 48000],
  ['drift', 24000],
  ['expired', 48000],
  ['mismatch', 48000],
  ['waiting', 48000],
  ['replacement', 48000],
] as const) {
  test(`sparse opening needs two consistent bursts before seeking (${variation}, ${rate} Hz)`, async () => {
    await setup(undefined, rate);
    const result = await page.evaluate((variation) => {
      harness.end();
      harness.next();
      const { model } = harness;
      model.clock = 6.25;
      harness.feedIdentity('matches', variation === 'short first run' ? 2 : 3);
      const before = harness.snapshot().seeks.length;
      if (variation === 'waiting')
        harness.video.dispatchEvent(new Event('waiting'));
      if (variation === 'replacement') model.currentSrc = 'fixture:replaced';
      if (variation === 'mismatch') {
        const interval = 2048 / harness.context.sampleRate;
        model.clock += interval;
        model.mediaTime += interval;
        harness.feedMatches(0, 1);
      }
      if (variation === 'expired') {
        model.clock += 1.4;
        model.mediaTime += 1.4;
      }
      // feedIdentity starts with 550 ms of inconclusive audio.
      model.mediaTime += variation === 'drift' ? 0.6 : 0.55;
      harness.feedIdentity('matches', variation === 'short second run' ? 2 : 3);
      return { before, after: harness.snapshot() };
    }, variation);
    expect(result.before).toBe(0);
    expect(result.after.seeks).toHaveLength(variation === 'consistent' ? 1 : 0);
    expect(result.after.gate).toBe(0);
    expect(result.after.pendingNativeOpen).toBe(false);
  });
}

test('brief inconclusive windows do not erase advancing source evidence', async () => {
  await setup();
  await page.evaluate(() => {
    harness.end();
    harness.next();
    harness.model.clock = 4;
    harness.feedIdentity('ambiguous', 24);
  });
  expect(await page.evaluate('harness.model.seeks.length')).toBe(1);
});

for (const variation of [
  'periodic',
  'missing blocks',
  'silent probe',
  'stall without waiting',
  'waiting after seek',
  'mismatch',
  'user seek',
  'clock drift',
] as const) {
  test(`exhausted prefix after an alignment seek: ${variation}`, async () => {
    await setup(undefined, 48000, undefined, 9.993);
    await page.evaluate((variation) => {
      const { model, nodes } = harness;
      const step = 2048 / 48000;
      if (variation === 'periodic') harness.repeatPassage(4, 9.993);
      harness.end();
      harness.next();
      // A distinct opening identifies the incoming media. The first seek
      // moves it ahead while the listener still hears the cached prefix.
      model.clock = 4.450833 - 0.55 - 12 * step;
      model.mediaTime = model.playerTime = 2.957399 - 12 * step;
      harness.feedIdentity();
      harness.finishSeek();
      if (variation === 'periodic') {
        nodes.find((n) => n.kind === 'delay')!.delayTime.value = 0.2;
        model.clock += 0.4;
        model.mediaTime += 0.4;
        model.playerTime += 0.4;
        while (model.clock + step < 9.993) {
          harness.feedMatches(0, 1);
          model.clock += step;
          model.mediaTime += step;
          model.playerTime += step;
        }
      }
      model.mediaTime += 9.993 - model.clock;
      model.playerTime = model.mediaTime;
      model.clock = 9.993;
      nodes.find((n) => n.kind === 'buffer')!.finish();
      if (variation === 'user seek') harness.video.currentTime = 32;
      else if (
        variation === 'missing blocks' ||
        variation === 'silent probe' ||
        variation === 'stall without waiting' ||
        variation === 'clock drift' ||
        variation === 'waiting after seek'
      ) {
        if (variation === 'missing blocks')
          harness.video.dispatchEvent(new Event('waiting'));
        harness.finishSeek();
        if (variation === 'waiting after seek')
          harness.video.dispatchEvent(new Event('waiting'));
        if (variation === 'stall without waiting') {
          model.ready = 2;
          return;
        }
        if (variation === 'silent probe') {
          model.clock += 0.45;
          model.mediaTime += 0.45;
          model.playerTime = model.mediaTime;
          harness.feedMatches(null, 1);
        }
        const remaining = variation === 'silent probe' ? 0.413 : 0.863;
        model.clock += remaining;
        model.mediaTime += variation === 'clock drift' ? 0.4 : remaining;
        model.playerTime = 10.056;
      } else harness.finishRecovery(variation === 'mismatch');
    }, variation);
    if (variation === 'stall without waiting') {
      const reads = await page.evaluate(() => harness.model.readinessReads);
      await expect
        .poll(() => page.evaluate(() => harness.model.readinessReads))
        .toBeGreaterThan(reads);
      await page.evaluate(() => {
        const { model } = harness;
        model.ready = 4;
        model.clock += 0.863;
        model.mediaTime += 0.863;
        model.playerTime = model.mediaTime;
      });
    }
    await expect
      .poll(() => page.evaluate(() => harness.controller.status().active))
      .toBe(false);
    const state = await page.evaluate(() => harness.snapshot());
    expect(state.gate).toBe(1);
    expect(state.seeks[0]).toBeCloseTo(4.830833, 5);
    expect(state.seeks[1]).toBeCloseTo(9.193, 5);
    expect(state.status.successes).toBe(0);
    if (variation === 'user seek') {
      expect(state.mediaTime).toBe(32);
      expect(state.status.reason).toBe('external seek');
    } else if (
      variation === 'mismatch' ||
      variation === 'clock drift' ||
      variation === 'stall without waiting' ||
      variation === 'waiting after seek'
    ) {
      expect(state.mediaTime).toBeCloseTo(2.957399, 5);
      expect(state.status).toMatchObject({
        reason: 'native position unverified',
        recoveryCheck: variation === 'mismatch' ? 'mismatch' : 'inconclusive',
        restoreSeconds: expect.closeTo(2.957399, 5),
      });
    } else {
      expect(state.seeks).toHaveLength(2);
      expect(state.mediaTime).toBeGreaterThanOrEqual(9.993);
      expect(state.mediaTime).toBeLessThan(10.1);
      expect(state.status).toMatchObject({
        reason: 'native position fallback',
        recoveryCheck: 'settled',
        heardSeconds: 9.993,
        nativeConfirmed: true,
        seekPending: false,
        restoreSeconds: null,
      });
      expect(state.status.events).toContainEqual(
        expect.objectContaining({
          event: 'fallback-seek',
          targetSeconds: expect.closeTo(9.193, 5),
          ambiguousBlocks: variation === 'periodic' ? expect.any(Number) : 0,
        }),
      );
      if (variation === 'periodic') {
        expect(state.status.ambiguousBlocks).toBeGreaterThan(10);
        expect(state.status.probeAmbiguousBlocks).toBeGreaterThan(0);
      } else {
        const expected = variation === 'silent probe' ? 1 : 0;
        expect(state.status).toMatchObject({
          probeBlocks: expected,
          probeSilentBlocks: expected,
          probeAmbiguousBlocks: 0,
        });
      }
    }
  });
}

for (const action of [
  'pause before mismatch',
  'pause at boundary',
  'reload before recovery',
  'reload during recovery',
  'first boundary block',
  'early end callback',
] as const) {
  test(`recovery callback ordering: ${action}`, async () => {
    await setup(undefined, 48000, undefined, 9.993);
    const state = await page.evaluate((action) => {
      const { model, nodes, video } = harness;
      harness.end();
      harness.next();
      model.clock = 3.388833;
      model.mediaTime = model.playerTime = 2.445399;
      harness.feedIdentity();
      harness.finishSeek();
      model.mediaTime += 9.993 - model.clock;
      model.playerTime = model.mediaTime;
      model.clock = 9.993 - (action === 'early end callback' ? 1 / 48000 : 0);
      // The same URL may already have metadata again before emptied arrives.
      if (action === 'reload before recovery')
        video.dispatchEvent(new Event('emptied'));
      nodes.find((n) => n.kind === 'buffer')!.finish();
      if (action === 'reload before recovery') return harness.snapshot();
      harness.finishSeek();
      if (action === 'reload during recovery')
        video.dispatchEvent(new Event('emptied'));
      const elapsed =
        action === 'pause before mismatch'
          ? 0.45
          : action === 'first boundary block'
            ? 0.805
            : 0.863;
      model.mediaTime += elapsed;
      model.playerTime = model.mediaTime;
      model.clock += elapsed;
      if (action.startsWith('pause')) model.playerState = 2;
      // Deliver analysis before the next 28 ms control tick.
      harness.feedMatches(-4, 1);
      return harness.snapshot();
    }, action);
    if (action.startsWith('pause')) {
      expect(state.status.event).toBe('pause-recovery');
      expect(state.gate).toBe(0);
      expect(state.seeks).toHaveLength(2);
      await page.evaluate(() => {
        harness.model.playerState = 1;
      });
      await expect
        .poll(() => page.evaluate(() => harness.model.seeks.length))
        .toBe(3);
      await page.evaluate(() => harness.finishRecovery());
      const resumed = await page.evaluate(() => harness.snapshot());
      expect(resumed.gate).toBe(1);
      expect(resumed.mediaTime).toBeCloseTo(9.993, 1);
    } else if (action.startsWith('reload')) {
      expect(state.seeks).toHaveLength(
        action === 'reload before recovery' ? 1 : 2,
      );
      expect(state.status.active).toBe(true);
      expect(state.gate).toBe(0);
    } else {
      expect(state.status.recoveryCheck).toBe('settled');
      expect(state.gate).toBe(1);
      expect(state.seeks).toHaveLength(2);
    }
  });
}

for (const variation of [
  'continuous',
  'no anchor',
  'bad correction',
  'one cycle ahead',
  'two cycles behind',
  'quiet native',
  'early slip',
  'timer drift',
  'single clock step',
  'late callback',
  'phase shift',
  'silence',
  'drift',
  'waiting',
  'seek',
  'pause',
  'cancel silence',
  'late normal',
  'late start',
  'callback gap',
] as const) {
  test(`proactive recovery preserves verified playback (${variation})`, async () => {
    await setup(undefined, 48000, undefined, 9.993);
    const result = await page.evaluate(async (variation) => {
      const { model, video, nodes } = harness;
      const step = 2048 / 48000;
      harness.repeatPassage(
        variation === 'no anchor'
          ? 3
          : variation === 'bad correction'
            ? 3.9
            : 4.25,
        variation === 'late normal' ? 9 : 9.993,
      );
      harness.end();
      harness.next();
      model.clock = 2.2;
      harness.feedIdentity();
      harness.finishSeek();
      const advance = (amount: number) => {
        model.clock += amount;
        model.mediaTime += amount;
      };
      advance(0.4);
      if (variation === 'no anchor')
        nodes.find((n) => n.kind === 'delay')!.delayTime.value = 0.38;
      else
        harness.feedMatches(variation === 'bad correction' ? 0.364 : 0.38, 1);
      advance(0.4);
      let offset = variation === 'bad correction' ? 0.016 : 0;
      if (variation === 'late callback') {
        const player = document.querySelector('#movie_player')!;
        Object.assign(player, {
          getPlayerState: () => {
            if (model.clock >= 9.993 - 0.22) advance(0.175);
            return 1;
          },
        });
      }
      let interrupted = false;
      while (model.clock < 9.91 && !harness.snapshot().pendingNativeOpen) {
        const disturb =
          !interrupted &&
          model.clock > (variation === 'early slip' ? 4.32 : 9.45);
        if (disturb) {
          interrupted = true;
          if (variation === 'drift') model.mediaTime -= 0.032;
          if (
            variation === 'early slip' ||
            variation === 'one cycle ahead' ||
            variation === 'two cycles behind'
          ) {
            offset = variation === 'one cycle ahead' ? 0.004 : -0.008;
            model.mediaTime += offset;
          }
          if (variation === 'callback gap') advance(0.12);
        }
        if (variation !== 'late start' || model.clock > 9.4)
          harness.feedMatches(
            disturb && variation === 'phase shift'
              ? 0.002
              : disturb && variation === 'silence'
                ? null
                : offset,
            1,
            model.clock,
            false,
            variation === 'quiet native' && interrupted ? 0.25 : 1,
          );
        if (!harness.snapshot().pendingNativeOpen) advance(step);
      }
      const scheduled = harness.snapshot().pendingNativeOpen;
      const at = model.clock;
      const event = harness.controller.status();
      if (variation === 'waiting') video.dispatchEvent(new Event('waiting'));
      if (variation === 'seek') video.currentTime = 151;
      if (variation === 'pause') harness.pause();
      if (variation === 'cancel silence') {
        advance(step);
        harness.feedMatches(null, 1);
      }
      if (variation === 'single clock step') {
        advance(step);
        model.mediaTime -= 256 / 48000;
        harness.feedMatches(0, 1);
        model.mediaTime += 256 / 48000;
      }
      if (variation === 'timer drift') {
        model.clock += 0.04;
        model.mediaTime += 0.008;
        const before = model.readinessReads;
        const deadline = performance.now() + 1000;
        while (model.readinessReads === before && performance.now() < deadline)
          await new Promise((resolve) => setTimeout(resolve, 5));
        if (model.readinessReads === before) throw Error('No readiness poll');
      }
      model.clock += 0.08;
      return { event, at, scheduled, after: harness.snapshot() };
    }, variation);
    const expectSwitch = [
      'continuous',
      'late normal',
      'timer drift',
      'single clock step',
      'waiting',
      'seek',
      'pause',
      'cancel silence',
    ].includes(variation);
    expect(result.scheduled).toBe(expectSwitch);
    if (variation === 'late normal') {
      expect(result.at).toBeLessThan(9.993 - 0.22);
      expect(result.event.proactiveBlocks).toBeUndefined();
    } else if (expectSwitch) {
      expect(result.at).toBeGreaterThanOrEqual(9.993 - 0.22);
      expect(result.event.proactiveBlocks).toBeGreaterThanOrEqual(19);
    }
    if (variation === 'seek') {
      expect(result.after.mediaTime).toBe(151);
      expect(result.after.status.reason).toBe('external seek');
    } else {
      expect(result.after.seeks).toHaveLength(1);
      expect(result.after.gate).toBe(
        variation === 'continuous' ||
          variation === 'single clock step' ||
          variation === 'late normal'
          ? 1
          : 0,
      );
      expect(result.after.pendingNativeOpen).toBe(false);
    }
  });
}

for (const wrong of [true, 'late mismatch'] as const) {
  test(`recovery restores the old position when the destination contradicts the prefix (${wrong})`, async () => {
    await setup();
    const result = await page.evaluate((wrong) => {
      harness.end();
      harness.next();
      harness.model.clock = 12;
      harness.nodes.find((node) => node.kind === 'buffer')!.finish();
      harness.feedIdentity();
      harness.finishRecovery(wrong);
      return harness.snapshot();
    }, wrong);
    expect(result.seeks).toHaveLength(2);
    expect(result.seeks[0]).toBe(111.2);
    expect(result.mediaTime).toBeLessThan(101);
    expect(result.status.reason).toBe('native position unverified');
  });
}

for (const action of ['pause', 'speed', 'disable', 'timeout'] as const) {
  test(`cancelling a provisional recovery restores its original position (${action})`, async () => {
    await setup();
    const original = await page.evaluate(() => {
      harness.end();
      harness.next();
      harness.model.clock = 12;
      harness.nodes.find((node) => node.kind === 'buffer')!.finish();
      harness.feedIdentity();
      harness.finishSeek();
      return 100 + 12 * (2048 / harness.context.sampleRate);
    });
    await page.evaluate((action) => {
      if (action === 'pause') harness.pause();
      else if (action === 'speed') {
        harness.video.playbackRate = 1.25;
        harness.video.dispatchEvent(new Event('ratechange'));
      } else if (action === 'disable') harness.controller.stop();
      else {
        const now = performance.now.bind(performance);
        Object.defineProperty(performance, 'now', {
          value: () => now() + 151000,
        });
      }
    }, action);
    await expect
      .poll(() => page.evaluate('harness.controller.status().active'))
      .toBe(false);
    const result = await page.evaluate(() => harness.snapshot());
    expect(result.gate).toBe(1);
    expect(result.seeks).toHaveLength(2);
    expect(result.seeks[0]).toBe(111.2);
    expect(result.mediaTime).toBeCloseTo(original, 5);
  });
}

for (const action of ['disable', 'pause'] as const) {
  test(`a completed native user seek takes priority before its queued event (${action})`, async () => {
    await setup();
    const result = await page.evaluate((action) => {
      harness.end();
      harness.next();
      harness.model.clock = 12;
      harness.nodes.find((node) => node.kind === 'buffer')!.finish();
      harness.feedIdentity();
      harness.finishSeek();
      // The browser controls can change the native clock before JavaScript
      // receives the event and without calling the watched property setter.
      harness.model.mediaTime = 160;
      harness.model.seeking = false;
      if (action === 'pause') harness.pause();
      else harness.controller.stop();
      return harness.snapshot();
    }, action);
    expect(result.status.active).toBe(false);
    expect(result.mediaTime).toBe(160);
    expect(result.seeks).toEqual([111.2]);
  });
}

test('wall time does not make a short native user seek during buffering look like playback', async () => {
  await setup();
  const result = await page.evaluate(() => {
    harness.end();
    harness.next();
    harness.model.clock = 12;
    harness.nodes.find((node) => node.kind === 'buffer')!.finish();
    harness.feedIdentity();
    harness.model.paused = true;
    harness.model.playerState = 3;
    harness.finishSeek();
    const now = performance.now.bind(performance);
    Object.defineProperty(performance, 'now', { value: () => now() + 100 });
    harness.model.mediaTime += 0.08;
    const desired = harness.model.mediaTime;
    harness.controller.stop();
    return { desired, after: harness.snapshot() };
  });
  expect(result.after.status.active).toBe(false);
  expect(result.after.mediaTime).toBe(result.desired);
  expect(result.after.seeks).toEqual([111.2]);
});

test('a failed alignment returns to the position before the first automatic seek', async () => {
  await setup();
  const original = await page.evaluate(() => {
    harness.end();
    harness.next();
    harness.model.clock = 5.7;
    harness.feedIdentity();
    harness.finishSeek();
    harness.feedIdentity('other');
    harness.model.clock = 12;
    harness.nodes.find((node) => node.kind === 'buffer')!.finish();
    return 100 + 12 * (2048 / harness.context.sampleRate);
  });
  await expect
    .poll(() => page.evaluate('harness.snapshot().gate'), { timeout: 2500 })
    .toBe(1);
  const state = await page.evaluate(() => harness.snapshot());
  expect(state.seeks).toHaveLength(2);
  expect(state.mediaTime).toBeCloseTo(original, 5);
});

test('unverified native audio already at the heard boundary is not muted for another second', async () => {
  await setup();
  const result = await page.evaluate(() => {
    harness.end();
    harness.next();
    harness.model.mediaTime = 112;
    harness.model.clock = 12;
    harness.nodes.find((node) => node.kind === 'buffer')!.finish();
    return harness.snapshot();
  });
  expect(result.gate).toBe(1);
  expect(result.seeks).toEqual([]);
});

for (const range of ['past target', 'empty'] as const) {
  test(`an unreachable recovery target does not leave playable native audio muted (${range})`, async () => {
    await setup();
    await page.evaluate((range) => {
      harness.end();
      harness.next();
      harness.model.playerState = 1;
      if (range === 'past target') {
        harness.model.mediaTime = 125;
        harness.model.seekableStart = 125;
      } else harness.model.seekableEnd = 0;
      harness.model.clock = 12;
      harness.nodes.find((node) => node.kind === 'buffer')!.finish();
    }, range);
    await expect
      .poll(() => page.evaluate('harness.snapshot().gate'), { timeout: 2200 })
      .toBe(1);
    expect(await page.evaluate('harness.model.seeks')).toEqual([]);
    expect(await page.evaluate('harness.controller.status().reason')).toBe(
      'native position unavailable',
    );
  });
}

test('a playing source can recover if its range opens within the grace period', async () => {
  await setup();
  const initial = await page.evaluate(() => {
    harness.end();
    harness.next();
    harness.model.playerState = 1;
    harness.model.seekableEnd = 0;
    harness.model.clock = 12;
    harness.nodes.find((node) => node.kind === 'buffer')!.finish();
    harness.feedIdentity();
    return harness.snapshot();
  });
  expect(initial.gate).toBe(0);
  expect(initial.seeks).toEqual([]);
  await expect
    .poll(() => page.evaluate('harness.model.seekableReads'))
    .toBeGreaterThan(1);
  expect(await page.evaluate('harness.snapshot().gate')).toBe(0);
  await page.evaluate(() => {
    harness.model.seekableEnd = 300;
  });
  await expect
    .poll(() => page.evaluate('harness.model.seeks'))
    .toEqual([111.2]);
  await page.evaluate(() => harness.finishRecovery());
  await expect.poll(() => page.evaluate('harness.snapshot().gate')).toBe(1);
});

for (const action of ['pause', 'seek'] as const) {
  test(`user ${action} takes priority while prefix recovery is waiting for native data`, async () => {
    await setup();
    const initial = await page.evaluate(() => {
      harness.end();
      harness.next();
      harness.model.ready = 0;
      harness.model.playerState = 3;
      harness.pause();
      harness.model.clock = 12;
      harness.nodes.find((node) => node.kind === 'buffer')!.finish();
      return harness.snapshot();
    });
    expect(initial.status.active).toBe(true);
    await page.evaluate((action) => {
      if (action === 'pause') harness.model.playerState = 2;
      else harness.video.currentTime = 160;
    }, action);
    await expect
      .poll(() => page.evaluate('harness.controller.status().active'))
      .toBe(false);
    expect(await page.evaluate('harness.model.seeks')).toEqual(
      action === 'pause' ? [] : [160],
    );
    expect(await page.evaluate('harness.snapshot().gate')).toBe(1);
  });
}

test('prefix recovery waits for all notifications from the pending alignment seek', async () => {
  await prepareAlignmentSeek();
  const pending = await page.evaluate(() => {
    harness.model.clock = 12;
    harness.nodes.find((node) => node.kind === 'buffer')!.finish();
    harness.video.dispatchEvent(new Event('seeking'));
    return harness.snapshot();
  });
  expect(pending.status.active).toBe(true);
  expect(pending.seeks).toHaveLength(1);
  expect(pending.gate).toBe(0);
  await page.evaluate(() => harness.finishSeek());
  await expect.poll(() => page.evaluate('harness.model.seeks.length')).toBe(2);
  const recovering = await page.evaluate(() => {
    harness.video.dispatchEvent(new Event('seeking'));
    return harness.snapshot();
  });
  expect(recovering.status.active).toBe(true);
  expect(recovering.mediaTime).toBe(111.2);
  expect(recovering.gate).toBe(0);
  await page.evaluate(() => harness.finishRecovery());
  await expect.poll(() => page.evaluate('harness.snapshot().gate')).toBe(1);
});

for (const phase of ['alignment', 'recovery'] as const) {
  test(`a same-element resource reset preserves the heard position during ${phase}`, async () => {
    await prepareAlignmentSeek();
    if (phase === 'recovery') {
      await page.evaluate(() => {
        harness.finishSeek();
        harness.model.clock = 12;
        harness.nodes.find((node) => node.kind === 'buffer')!.finish();
      });
      expect(await page.evaluate('harness.model.seeks.length')).toBe(2);
    }
    const reset = await page.evaluate((phase) => {
      harness.model.ready = 0;
      harness.model.mediaTime = 0;
      harness.model.seeking = false;
      harness.model.playerState = 3;
      harness.model.paused = true;
      harness.video.dispatchEvent(new Event('emptied'));
      if (phase === 'alignment') {
        harness.model.clock = 12;
        harness.nodes.find((node) => node.kind === 'buffer')!.finish();
      }
      return harness.snapshot();
    }, phase);
    expect(reset.status.active).toBe(true);
    expect(reset.gate).toBe(0);

    await page.evaluate(() => {
      harness.model.ready = 4;
      harness.model.mediaTime = 0;
      harness.model.playerTime = 0;
      harness.model.paused = false;
      harness.feedIdentity();
    });
    await expect
      .poll(() => page.evaluate('harness.model.seeks.at(-1)'))
      .toBe(11.2);
    await page.evaluate(() => {
      harness.model.ready = 4;
      harness.model.playerState = 1;
      harness.finishRecovery();
    });
    await expect.poll(() => page.evaluate('harness.snapshot().gate')).toBe(1);
    expect(await page.evaluate('harness.controller.status().reason')).toBe(
      'native position fallback',
    );
  });
}

test('a manual position write takes priority as soon as the new source is identified', async () => {
  await setup();
  const result = await page.evaluate(() => {
    harness.end();
    harness.next();
    harness.model.ready = 0;
    harness.model.mediaTime = 0;
    harness.model.seeking = false;
    harness.video.dispatchEvent(new Event('emptied'));
    harness.model.currentSrc = 'fixture:b/replacement';
    harness.model.ready = 4;
    harness.model.mediaTime = 100;
    harness.video.currentTime = 160;
    return harness.snapshot();
  });
  expect(result.status.active).toBe(false);
  expect(result.status.reason).toBe('external seek');
  expect(result.seeks).toEqual([160]);
  expect(result.mediaTime).toBe(160);
});

test('player PAUSED prevents a recovery seek before video.paused changes', async () => {
  await setup();
  const initial = await page.evaluate(() => {
    harness.end();
    harness.next();
    harness.model.ready = 0;
    harness.model.playerState = 3;
    harness.model.clock = 12;
    harness.nodes.find((node) => node.kind === 'buffer')!.finish();
    return harness.snapshot();
  });
  expect(initial.status.active).toBe(true);
  await page.evaluate(() => {
    harness.model.playerState = 2;
    harness.model.ready = 4;
  });
  await expect
    .poll(() => page.evaluate('harness.controller.status().event'))
    .toBe('pause-recovery');
  expect(await page.evaluate('harness.video.paused')).toBe(false);
  expect(await page.evaluate('harness.model.seeks')).toEqual([]);
  expect(await page.evaluate('harness.snapshot().gate')).toBe(0);
});
test('an actual pause is honored even while the internal alignment seek is pending', async () => {
  await prepareAlignmentSeek();
  await page.evaluate('harness.pause()');
  const paused = await page.evaluate(() => harness.snapshot());
  expect(paused.status.event).toBe('pause-recovery');
  expect(paused.prefixes[0].stopped).toBe(true);
  expect(paused.gate).toBe(0);
  expect(paused.seeks).toHaveLength(1);
});

async function prepareAlignmentSeek(
  audioSampleRate = 48000,
  contentLength?: number,
) {
  await setup(undefined, audioSampleRate, contentLength);
  await page.evaluate(
    'harness.end();harness.next();harness.model.clock=5.7;harness.feedIdentity()',
  );
  await expect.poll(() => page.evaluate('harness.model.seeks.length')).toBe(1);
  expect(await page.evaluate('harness.model.seeking')).toBe(true);
}

for (const completion of ['poll', 'seeked'] as const) {
  test(`playback advancing before seek completion keeps the bridge (${completion})`, async () => {
    await prepareAlignmentSeek();
    await page.evaluate(() => {
      harness.video.dispatchEvent(new Event('seeking'));
    });
    if (completion === 'poll') {
      // The media clock advances while the player still reports the seek target.
      await page.waitForTimeout(730);
      await page.evaluate(() => {
        harness.model.playerTime = harness.model.mediaTime - 100;
        harness.model.mediaTime += 0.709;
        harness.model.seeking = false;
      });
      await expect
        .poll(() =>
          page.evaluate("harness.nodes.some(n=>n.kind==='processor')"),
        )
        .toBe(true);
    } else {
      // Playback resumes before a delayed seeked handler reads both clocks.
      await page.evaluate(() => {
        harness.model.seeking = false;
      });
      await page.waitForTimeout(120);
      await page.evaluate(() => {
        harness.model.mediaTime += 0.096;
      });
    }
    await page.evaluate(
      'harness.model.clock=7;harness.finishSeek();harness.feedMatches(0,1)',
    );
    await expect
      .poll(() => page.evaluate("harness.nodes.some(n=>n.kind==='processor')"))
      .toBe(true);
    await page.evaluate('harness.feedMatches(0, 1)');
    expect(await page.evaluate('harness.controller.status().event')).toBe(
      'bridge-start',
    );
    await page.evaluate(
      "harness.model.clock=7.4;harness.nodes.find(n=>n.kind==='delay').delayTime.value=.2;harness.feedMatches();harness.model.clock+=.3",
    );
    await expect
      .poll(() => page.evaluate('harness.controller.status().successes'))
      .toBe(1);
    expect(await page.evaluate('harness.controller.status().fallbacks')).toBe(
      0,
    );
    expect(await page.evaluate('harness.model.seeks.length')).toBe(1);
  });
}

test('a corrective seek can complete with both clocks already advancing', async () => {
  await prepareAlignmentSeek();
  await page.evaluate(
    'harness.model.clock=7;harness.finishSeek();harness.feedMatches(0,1)',
  );
  await expect
    .poll(() => page.evaluate("harness.nodes.some(n=>n.kind==='processor')"))
    .toBe(true);
  await page.evaluate('harness.model.clock=7.4;harness.feedMatches(-0.25, 1)');
  expect(await page.evaluate('harness.model.seeks.length')).toBe(2);
  await page.evaluate(() => harness.video.dispatchEvent(new Event('seeking')));
  // The last poll still sees the requested target. Chromium can report most of
  // the whole seek interval as playback progress in the completion callback.
  await page.waitForTimeout(105);
  await page.evaluate(() => {
    harness.model.mediaTime += 0.08;
    harness.model.clock = 7.6;
    harness.finishSeek();
  });
  expect(await page.evaluate('harness.controller.status().active')).toBe(true);
  await page.evaluate(
    "harness.model.clock=8;harness.nodes.find(n=>n.kind==='delay').delayTime.value=.2;harness.feedMatches(0,1);harness.model.clock=8.5;harness.feedMatches();harness.model.clock+=.3",
  );
  await expect
    .poll(() => page.evaluate('harness.controller.status().successes'))
    .toBe(1);
  expect(await page.evaluate('harness.controller.status().fallbacks')).toBe(0);
});

for (const variation of [
  'continuous',
  'early',
  'offset',
  'silence',
  'jump',
  'stalled',
  'too late',
] as const) {
  test(`late alignment requires a fresh uninterrupted run (${variation})`, async () => {
    await prepareAlignmentSeek();
    const result = await page.evaluate((variation) => {
      harness.model.clock = 7;
      harness.finishSeek();
      harness.feedMatches(0, 1);
      harness.model.clock =
        variation === 'early' ? 9 : variation === 'too late' ? 11.4 : 10.8;
      const interval = 2048 / harness.context.sampleRate;
      const offset = variation === 'offset' ? 0.001 : 0;
      harness.feedMatches(offset, 11);
      const before = harness.snapshot().pendingNativeOpen;
      harness.model.clock += interval;
      if (variation === 'silence') {
        harness.feedMatches(null, 1);
        harness.model.clock += interval;
      }
      if (variation === 'jump') harness.model.clock += 0.15;
      harness.feedMatches(offset, 1);
      const scheduled = harness.snapshot().pendingNativeOpen;
      if (variation === 'stalled')
        harness.video.dispatchEvent(new Event('waiting'));
      harness.model.clock += 0.1;
      return { before, scheduled, after: harness.snapshot() };
    }, variation);
    expect(result.before).toBe(false);
    expect(result.scheduled).toBe(
      variation === 'continuous' || variation === 'stalled',
    );
    expect(result.after.gate).toBe(variation === 'continuous' ? 1 : 0);
    expect(result.after.prefixGate).toBe(variation === 'continuous' ? 0 : 1);
  });
}

for (const variation of [
  'verified',
  'repetition only',
  'short run',
  'phase shift',
  'silent after scheduling',
  'inverted after scheduling',
  'matching after scheduling',
  'shared discontinuity',
  'native discontinuity',
  'two discontinuities',
  'silence',
  'callback gap',
  'stall',
  'seek',
] as const) {
  test(`paired alignment at the end of a repeated passage (${variation})`, async () => {
    await setup();
    const result = await page.evaluate((variation) => {
      const interval = 2048 / harness.context.sampleRate;
      const start = 10.8;
      const repeat = variation === 'short run' ? 5 : 8;
      const checkNext = variation.endsWith('after scheduling');
      harness.repeatPassage(
        10,
        variation === 'repetition only' ? 12 : start - 0.2 + repeat * interval,
      );
      if (checkNext)
        harness.repeatPassage(start - 0.2 + (repeat + 6) * interval, 12);
      harness.end();
      harness.next();
      harness.model.clock = 5.7;
      harness.feedIdentity();
      harness.model.clock = 7;
      harness.finishSeek();
      harness.feedMatches(0, 1);
      harness.nodes.find((node) => node.kind === 'delay')!.delayTime.value =
        0.2;
      const glitches =
        variation === 'two discontinuities'
          ? [2, 5]
          : variation === 'shared discontinuity' ||
              variation === 'native discontinuity'
            ? [2]
            : [];
      const unique = 6 + glitches.length;
      for (let i = 0; i < repeat + unique; i++) {
        harness.model.clock =
          start +
          i * interval +
          (variation === 'callback gap' && i >= repeat ? 0.1 : 0);
        harness.model.playerTime = harness.model.clock;
        if (glitches.includes(i - repeat)) {
          harness.feedRepeatedQuantum(variation === 'native discontinuity');
          continue;
        }
        const offset =
          i === repeat - 2 && variation === 'silence'
            ? null
            : i < repeat && variation === 'phase shift'
              ? 0.001
              : 0;
        harness.feedMatches(offset, 1);
      }
      const scheduled = harness.snapshot().pendingNativeOpen;
      if (checkNext) {
        harness.model.clock += interval;
        harness.model.playerTime = harness.model.clock;
        harness.feedMatches(
          variation === 'silent after scheduling'
            ? null
            : variation === 'inverted after scheduling'
              ? 0.002
              : 0,
          1,
        );
      }
      if (variation === 'stall')
        harness.video.dispatchEvent(new Event('waiting'));
      if (variation === 'seek') harness.video.currentTime = 153;
      harness.model.clock += 0.1;
      return { scheduled, after: harness.snapshot() };
    }, variation);
    expect(result.scheduled).toBe(
      variation.endsWith('after scheduling') ||
        ['verified', 'shared discontinuity', 'stall', 'seek'].includes(
          variation,
        ),
    );
    expect(result.after.pendingNativeOpen).toBe(false);
    if (variation === 'seek') {
      expect(result.after.mediaTime).toBe(153);
      expect(result.after.status.reason).toBe('external seek');
    } else {
      const switched =
        variation === 'verified' ||
        variation === 'shared discontinuity' ||
        variation === 'matching after scheduling';
      expect(result.after.gate).toBe(switched ? 1 : 0);
      expect(result.after.prefixGate).toBe(switched ? 0 : 1);
    }
  });
}

test('late alignment waits for renewed source identity after a mismatch', async () => {
  await prepareAlignmentSeek();
  const gates = await page.evaluate(() => {
    harness.model.clock = 7;
    harness.finishSeek();
    harness.feedMatches(0, 1);
    harness.model.clock = 10.7;
    harness.model.playerTime = 10.5;
    harness.feedMatches(-4, 1);
    const gates = [];
    for (let i = 0; i < 13; i++) {
      harness.model.clock += 2048 / harness.context.sampleRate;
      harness.model.playerTime = harness.model.clock - 0.2;
      harness.feedMatches(0, 1);
      gates.push(harness.snapshot().pendingNativeOpen);
    }
    return gates;
  });
  // Twelve blocks pass the continuity check but their start positions only
  // span 469 ms. The thirteenth also proves the required 480 ms of identity.
  expect(gates.slice(0, 12)).not.toContain(true);
  expect(gates[12]).toBe(true);
});

test('24 kHz playback has enough time to accumulate 24 valid processor blocks', async () => {
  const audioSampleRate = 24000;
  await prepareAlignmentSeek(audioSampleRate);
  await page.evaluate(
    'harness.model.clock=7;harness.finishSeek();harness.feedMatches(0,1)',
  );
  await expect
    .poll(() => page.evaluate("harness.nodes.some(n=>n.kind==='processor')"))
    .toBe(true);
  const statuses = await page.evaluate((audioSampleRate) => {
    const interval = 2048 / audioSampleRate;
    harness.model.clock = 7.4;
    harness.nodes.find((node) => node.kind === 'delay')!.delayTime.value = 0.2;
    for (let i = 0; i < 23; i++) {
      harness.feedMatches(0, 1);
      harness.model.clock += interval;
    }
    const before = harness.controller.status().event;
    harness.feedMatches(0, 1);
    return [before, harness.controller.status().event];
  }, audioSampleRate);
  expect(statuses).toEqual(['bridge-start', 'handoff-scheduled']);
});

for (const gap of ['short', 'long', 'mismatched'] as const) {
  test(`only recent consistent waveform evidence authorizes a handoff (${gap})`, async () => {
    await prepareAlignmentSeek();
    await page.evaluate(
      'harness.model.clock=7;harness.finishSeek();harness.feedMatches(0,1)',
    );
    await expect
      .poll(() => page.evaluate("harness.nodes.some(n=>n.kind==='processor')"))
      .toBe(true);
    const events = await page.evaluate((gap) => {
      const step = (offset: number | null) => {
        harness.model.clock += 0.043;
        harness.feedMatches(offset, 1);
      };
      harness.model.clock = 7.4;
      harness.nodes.find((n) => n.kind === 'delay')!.delayTime.value =
        gap === 'mismatched' ? 0.99 : 0.2;
      for (let i = 0; i < 23; i++) {
        if (i % 3 === 0) step(null);
        step(0);
      }
      const before = harness.controller.status().event;
      if (gap === 'long') harness.model.clock += 0.4;
      // The delay is already near its maximum, so the mismatch does not
      // schedule a correction or trip the separate long-gap reset.
      else if (gap === 'mismatched') step(0.04);
      step(0);
      return [before, harness.controller.status().event];
    }, gap);
    expect(events).toEqual([
      'bridge-start',
      gap === 'short' ? 'handoff-scheduled' : 'bridge-start',
    ]);
  });
}

for (const playerState of [-1, 0, 1, 3, 5]) {
  test(`native loading pause retains the prefix and later completes handoff (player state ${playerState})`, async () => {
    await setup();
    await page.evaluate((state) => {
      harness.end();
      harness.next();
      harness.model.ready = 0;
      harness.model.paused = true;
      harness.model.playerState = state;
      harness.model.clock = 0.01;
      harness.video.dispatchEvent(new Event('pause'));
    }, playerState);
    await page.waitForTimeout(120);
    expect(await page.evaluate('harness.controller.status().active')).toBe(
      true,
    );
    expect(await page.evaluate('harness.snapshot().prefixes[0].stopped')).toBe(
      false,
    );
    await page.evaluate(
      'harness.model.paused=false;harness.model.ready=4;harness.model.playerState=1;harness.model.clock=5.7;harness.feedIdentity()',
    );
    await expect
      .poll(() => page.evaluate('harness.model.seeks.length'))
      .toBe(1);
    await page.evaluate(
      'harness.model.clock=7;harness.finishSeek();harness.feedMatches(0,1)',
    );
    await expect
      .poll(() => page.evaluate("harness.nodes.some(n=>n.kind==='processor')"))
      .toBe(true);
    await page.evaluate(
      "harness.model.clock=7.4;harness.nodes.find(n=>n.kind==='delay').delayTime.value=.2;harness.feedMatches()",
    );
    await page.evaluate('harness.model.clock+=.3');
    await expect
      .poll(() => page.evaluate('harness.controller.status().successes'))
      .toBe(1);
    expect(await page.evaluate('harness.controller.status().fallbacks')).toBe(
      0,
    );
  });
}

for (const pendingSeek of [false, true])
  for (const notification of ['event', 'poll']) {
    test(`an explicit player pause cancels the bridge even during native loading (owned seek ${pendingSeek}, ${notification})`, async () => {
      await setup();
      await page.evaluate(
        'harness.end();harness.next();harness.model.playerState=3',
      );
      if (pendingSeek) {
        await page.evaluate('harness.model.clock=5.7;harness.feedIdentity()');
        await expect
          .poll(() => page.evaluate('harness.model.seeks.length'))
          .toBe(1);
      }
      await page.evaluate(() => {
        harness.model.ready = 0;
        harness.model.playerState = 3;
        harness.model.paused = true;
        harness.video.dispatchEvent(new Event('pause'));
      });
      await page.waitForTimeout(100);
      expect(await page.evaluate('harness.controller.status().active')).toBe(
        true,
      );
      await page.evaluate((notification) => {
        harness.model.ready = 0;
        harness.model.playerState = 2;
        if (notification === 'event') harness.pause();
      }, notification);
      await expect
        .poll(() => page.evaluate('harness.controller.status().active'))
        .toBe(false);
      const result = await page.evaluate(() => harness.snapshot());
      expect(result.status.active).toBe(false);
      expect(result.prefixes[0].stopped).toBe(true);
      expect(result.gate).toBe(1);
      expect(result.delay).toBe(0);
    });
  }

for (const [notification, nearby] of [
  ['seeking', false],
  ['seeked', false],
  ['prefix-ended', false],
  ['poll', false],
  ['seeking', true],
  ['seeked', true],
  ['write', true],
] as const) {
  test(`external seek superseding alignment preserves the user position (${notification}, ${nearby ? 'nearby' : 'distant'})`, async () => {
    await prepareAlignmentSeek();
    if (nearby) {
      // Make the assignment old enough that elapsed time alone could accept a
      // nearby user seek. The original target was still pending just before it.
      await page.waitForTimeout(120);
    }
    const seek = await page.evaluate(
      ({ notification, nearby }) => {
        const offset = notification === 'seeked' ? -0.1 : 0.1;
        const target = nearby ? harness.model.mediaTime + offset : 160;
        if (nearby) harness.video.dispatchEvent(new Event('seeking'));
        if (notification === 'write') harness.video.currentTime = target;
        else {
          // A native change can bypass the JavaScript currentTime property.
          harness.model.mediaTime = target;
          harness.model.seeking = true;
        }
        const activeBeforeNotification = harness.controller.status().active;
        if (notification === 'seeking')
          harness.video.dispatchEvent(new Event('seeking'));
        else if (notification === 'seeked') harness.finishSeek();
        else if (notification === 'prefix-ended') {
          harness.model.clock = 12;
          harness.nodes.find((node) => node.kind === 'buffer')!.finish();
        }
        return {
          target,
          activeBeforeNotification,
          activeAfterNotification: harness.controller.status().active,
        };
      },
      { notification, nearby },
    );
    expect(seek.activeBeforeNotification).toBe(notification !== 'write');
    expect(seek.activeAfterNotification).toBe(notification === 'poll');
    await expect
      .poll(() => page.evaluate('harness.controller.status().active'))
      .toBe(false);
    // Exhaustion after cancellation must not reconcile back to the heard prefix.
    await page.evaluate(
      "harness.model.clock=12;harness.nodes.find(n=>n.kind==='buffer').finish()",
    );
    const result = await page.evaluate(() => harness.snapshot());
    expect(result.mediaTime).toBe(seek.target);
    expect(result.seeks).toHaveLength(notification === 'write' ? 2 : 1);
    expect(result.status.successes).toBe(0);
    expect(result.status.fallbacks).toBe(1);
    expect(result.prefixes[0].stopped).toBe(true);
    expect(result.gate).toBe(1);
    expect(result.delay).toBe(0);
    expect(result.closes).toBe(0);
  });
}

for (const notification of ['seeking', 'seeked', 'write'] as const) {
  test(`external seek superseding fallback recovery preserves the user position (${notification})`, async () => {
    await setup();
    await page.evaluate(
      "harness.end();harness.next();harness.model.clock=10.65;harness.feedIdentity();harness.model.ready=1;harness.model.mediaTime=112.38;harness.model.clock=12;harness.nodes.find(n=>n.kind==='buffer').finish()",
    );
    expect(await page.evaluate('harness.snapshot().mediaTime')).toBe(111.2);
    expect(await page.evaluate('harness.snapshot().gate')).toBe(0);
    const status = await page.evaluate((notification) => {
      if (notification === 'write') harness.video.currentTime = 160;
      else {
        harness.model.mediaTime = 160;
        harness.model.seeking = true;
      }
      const activeBeforeNotification = harness.controller.status().active;
      if (notification === 'seeking')
        harness.video.dispatchEvent(new Event('seeking'));
      else if (notification === 'seeked') harness.finishSeek();
      return {
        activeBeforeNotification,
        activeAfterNotification: harness.controller.status().active,
      };
    }, notification);
    expect(status.activeBeforeNotification).toBe(notification !== 'write');
    expect(status.activeAfterNotification).toBe(false);
    await expect
      .poll(() => page.evaluate('harness.controller.status().active'))
      .toBe(false);
    const result = await page.evaluate(() => harness.snapshot());
    expect(result.mediaTime).toBe(160);
    expect(result.seeks).toEqual(
      notification === 'write' ? [111.2, 160] : [111.2],
    );
    expect(result.status.successes).toBe(0);
    expect(result.gate).toBe(1);
    expect(result.delay).toBe(0);
  });
}

test('an owned seek tolerates media-time rounding and still waits for post-seek input to drain', async () => {
  await prepareAlignmentSeek();
  await page.evaluate(() => {
    harness.model.mediaTime += 0.005;
    harness.video.dispatchEvent(new Event('seeking'));
    harness.model.clock = 7;
    harness.finishSeek();
  });
  await expect
    .poll(() => page.evaluate("harness.nodes.some(n=>n.kind==='processor')"))
    .toBe(true);
  await page.evaluate('harness.feedMatches(0, 1)');
  expect(await page.evaluate('harness.controller.status().event')).toBe(
    'bridge-start',
  );
  await page.evaluate(
    "harness.model.clock=7.4;harness.nodes.find(n=>n.kind==='delay').delayTime.value=.2;harness.feedMatches()",
  );
  expect(await page.evaluate('harness.controller.status().event')).toBe(
    'handoff-scheduled',
  );
  expect(await page.evaluate('harness.model.seeks.length')).toBe(1);
});
