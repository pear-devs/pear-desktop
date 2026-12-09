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
async function setup(order = ['A', 'B', 'C']) {
  await page.evaluate(
    async ({ modules, order }) => {
      const { regressionHarness } = await import(modules['gapless-regression']);
      await regressionHarness(modules, order);
    },
    { modules, order },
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
async function prepareSwitch() {
  await setup();
  await page.evaluate('harness.end();harness.next();harness.model.clock=6.4');
  await expect.poll(() => page.evaluate('harness.model.seeks.length')).toBe(1);
  await page.evaluate('harness.model.clock=7;harness.finishSeek()');
  await expect
    .poll(() => page.evaluate("harness.nodes.some(n=>n.kind==='processor')"))
    .toBe(true);
  await page.evaluate('harness.feedMatches()');
  expect(await page.evaluate('harness.controller.status().event')).toBe(
    'bridge-start',
  );
  await page.evaluate(
    "harness.model.clock=7.4;harness.nodes.find(n=>n.kind==='delay').delayTime.value=.2;harness.feedMatches()",
  );
  expect(await page.evaluate('harness.controller.status().event')).toBe(
    'handoff-scheduled',
  );
  expect(await page.evaluate('harness.controller.status().successes')).toBe(0);
}
for (const action of ['rate', 'pause'])
  test(`interrupting the 75ms handoff window (${action}) cancels gates and never reports success`, async () => {
    await prepareSwitch();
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
      delay: number;
      prefixes: { stopped: boolean }[];
    }>('harness.snapshot()');
    expect(result.status.successes).toBe(0);
    expect(result.status.active).toBe(false);
    expect(result.gate).toBe(1);
    expect(result.delay).toBe(0);
    expect(result.prefixes[0].stopped).toBe(true);
  });
test('only a completed handoff reports success and preserves the aligned delay', async () => {
  await prepareSwitch();
  await page.evaluate('harness.model.clock=7.7');
  await expect
    .poll(() => page.evaluate('harness.controller.status().active'))
    .toBe(false);
  expect(await page.evaluate('harness.controller.status().successes')).toBe(1);
  expect(await page.evaluate('harness.snapshot().delay')).toBe(0.2);
  expect(await page.evaluate('harness.snapshot().gate')).toBe(1);
});
for (const completion of ['seeked', 'timeout'])
  test(`failed alignment reconciles the cumulative media position before native fallback (${completion})`, async () => {
    await setup();
    await page.evaluate(
      "harness.model.ready=0;harness.end();harness.next();harness.model.mediaTime=112.38;harness.model.clock=12;harness.nodes.find(n=>n.kind==='buffer').finish()",
    );
    expect(await page.evaluate('harness.snapshot().mediaTime')).toBeCloseTo(
      112,
      6,
    );
    expect(await page.evaluate('harness.snapshot().gate')).toBe(0);
    if (completion === 'seeked')
      await page.evaluate('harness.model.ready=4;harness.finishSeek()');
    await expect
      .poll(() => page.evaluate('harness.controller.status().active'), {
        timeout: completion === 'seeked' ? 500 : 3000,
      })
      .toBe(false);
    expect(await page.evaluate('harness.snapshot().gate')).toBe(1);
    expect(await page.evaluate('harness.snapshot().delay')).toBe(0);
    expect(await page.evaluate('harness.snapshot().closes')).toBe(0);
  });
test('an actual pause is honored even while the internal alignment seek is pending', async () => {
  await setup();
  await page.evaluate('harness.end();harness.next();harness.model.clock=6.4');
  await expect.poll(() => page.evaluate('harness.model.seeks.length')).toBe(1);
  await page.evaluate('harness.pause()');
  expect(await page.evaluate('harness.controller.status().active')).toBe(false);
  expect(await page.evaluate('harness.snapshot().gate')).toBe(1);
});

async function prepareAlignmentSeek() {
  await setup();
  await page.evaluate('harness.end();harness.next();harness.model.clock=6.4');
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
    await page.evaluate('harness.model.clock=7;harness.finishSeek()');
    await expect
      .poll(() => page.evaluate("harness.nodes.some(n=>n.kind==='processor')"))
      .toBe(true);
    await page.evaluate('harness.feedMatches()');
    expect(await page.evaluate('harness.controller.status().event')).toBe(
      'bridge-start',
    );
    await page.evaluate(
      "harness.model.clock=7.4;harness.nodes.find(n=>n.kind==='delay').delayTime.value=.2;harness.feedMatches();harness.model.clock=7.7",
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
  await page.evaluate('harness.model.clock=7;harness.finishSeek()');
  await expect
    .poll(() => page.evaluate("harness.nodes.some(n=>n.kind==='processor')"))
    .toBe(true);
  await page.evaluate('harness.model.clock=7.4;harness.feedMatches(-0.25)');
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
    "harness.model.clock=8;harness.nodes.find(n=>n.kind==='delay').delayTime.value=.2;harness.feedMatches();harness.model.clock=8.4",
  );
  await expect
    .poll(() => page.evaluate('harness.controller.status().successes'))
    .toBe(1);
  expect(await page.evaluate('harness.controller.status().fallbacks')).toBe(0);
});

for (const gap of ['short', 'long', 'mismatched'] as const) {
  test(`only recent consistent waveform evidence authorizes a handoff (${gap})`, async () => {
    await prepareAlignmentSeek();
    await page.evaluate('harness.model.clock=7;harness.finishSeek()');
    await expect
      .poll(() => page.evaluate("harness.nodes.some(n=>n.kind==='processor')"))
      .toBe(true);
    const events = await page.evaluate((gap) => {
      const step = (offset: number | null) => {
        harness.model.clock += 0.043;
        harness.feedMatches(offset, 1);
      };
      harness.model.clock = 7.4;
      harness.nodes.find((n) => n.kind === 'delay')!.delayTime.value = 0.2;
      for (let i = 0; i < 23; i++) {
        if (i % 3 === 0) step(null);
        step(0);
      }
      const before = harness.controller.status().event;
      if (gap === 'long') harness.model.clock += 0.4;
      else if (gap === 'mismatched') {
        step(0.04);
        harness.model.clock += 0.31;
      }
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
      'harness.model.paused=false;harness.model.ready=4;harness.model.playerState=1;harness.model.clock=6.4',
    );
    await expect
      .poll(() => page.evaluate('harness.model.seeks.length'))
      .toBe(1);
    await page.evaluate('harness.model.clock=7;harness.finishSeek()');
    await expect
      .poll(() => page.evaluate("harness.nodes.some(n=>n.kind==='processor')"))
      .toBe(true);
    await page.evaluate(
      "harness.model.clock=7.4;harness.nodes.find(n=>n.kind==='delay').delayTime.value=.2;harness.feedMatches()",
    );
    await page.evaluate('harness.model.clock=7.7');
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
        await page.evaluate('harness.model.clock=6.4');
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
] as const) {
  test(`external seek superseding alignment preserves the user position (${notification}, ${nearby ? 'nearby' : 'distant'})`, async () => {
    await prepareAlignmentSeek();
    if (nearby) {
      // Make the assignment old enough that elapsed time alone could accept a
      // nearby user seek. The original target was still pending just before it.
      await page.waitForTimeout(120);
    }
    const target = await page.evaluate(
      ({ notification, nearby }) => {
        const target = nearby ? harness.model.mediaTime + 0.1 : 160;
        if (nearby) harness.video.dispatchEvent(new Event('seeking'));
        harness.video.currentTime = target;
        if (notification === 'seeking')
          harness.video.dispatchEvent(new Event('seeking'));
        else if (notification === 'seeked') harness.finishSeek();
        else if (notification === 'prefix-ended') {
          harness.model.clock = 12;
          harness.nodes.find((node) => node.kind === 'buffer')!.finish();
        }
        return target;
      },
      { notification, nearby },
    );
    await expect
      .poll(() => page.evaluate('harness.controller.status().active'))
      .toBe(false);
    // Exhaustion after cancellation must not reconcile back to the heard prefix.
    await page.evaluate(
      "harness.model.clock=12;harness.nodes.find(n=>n.kind==='buffer').finish()",
    );
    const result = await page.evaluate(() => harness.snapshot());
    expect(result.mediaTime).toBe(target);
    expect(result.seeks).toHaveLength(2);
    expect(result.status.successes).toBe(0);
    expect(result.status.fallbacks).toBe(1);
    expect(result.prefixes[0].stopped).toBe(true);
    expect(result.gate).toBe(1);
    expect(result.delay).toBe(0);
    expect(result.closes).toBe(0);
  });
}

for (const notification of ['seeking', 'seeked'] as const) {
  test(`external seek superseding fallback recovery preserves the user position (${notification})`, async () => {
    await setup();
    await page.evaluate(
      "harness.model.ready=0;harness.end();harness.next();harness.model.mediaTime=112.38;harness.model.clock=12;harness.nodes.find(n=>n.kind==='buffer').finish()",
    );
    expect(await page.evaluate('harness.snapshot().mediaTime')).toBe(112);
    expect(await page.evaluate('harness.snapshot().gate')).toBe(0);
    await page.evaluate((notification) => {
      harness.video.currentTime = 160;
      if (notification === 'seeking')
        harness.video.dispatchEvent(new Event('seeking'));
      else harness.finishSeek();
    }, notification);
    await expect
      .poll(() => page.evaluate('harness.controller.status().active'))
      .toBe(false);
    const result = await page.evaluate(() => harness.snapshot());
    expect(result.mediaTime).toBe(160);
    expect(result.seeks).toEqual([112, 160]);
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
  await page.evaluate('harness.feedMatches()');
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
