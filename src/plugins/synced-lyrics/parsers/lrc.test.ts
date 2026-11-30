import { test, expect } from '@playwright/test';

import { LRC } from './lrc';

test('empty string', () => {
  const lrc = LRC.parse('');
  expect(lrc).toStrictEqual({ lines: [], tags: [] });
});

test('chorus', () => {
  const lrc = LRC.parse(`\
[00:12.00]Line 1 lyrics
[00:17.20]Line 2 lyrics
[00:21.10][00:45.10]Repeating lyrics (e.g. chorus)
[mm:ss.xx]Last lyrics line\
`);

  expect(lrc).toStrictEqual({
    lines: [
      { duration: 12000, text: '', words: [], time: '00:00:00', timeInMs: 0 },
      {
        duration: 5200,
        text: 'Line 1 lyrics',
        words: [],
        time: '00:12:00',
        timeInMs: 12000,
      },
      {
        duration: 3900,
        text: 'Line 2 lyrics',
        words: [],
        time: '00:17:20',
        timeInMs: 17200,
      },
      {
        duration: 24000,
        text: 'Repeating lyrics (e.g. chorus)',
        words: [],
        time: '00:21:10',
        timeInMs: 21100,
      },
      {
        duration: Infinity,
        text: 'Repeating lyrics (e.g. chorus)',
        words: [],
        time: '00:45:10',
        timeInMs: 45100,
      },
    ],
    tags: [],
  });
});

test('attributes', () => {
  const lrc = LRC.parse(
    `[ar:Chubby Checker oppure  Beatles, The]
[al:Hits Of The 60's - Vol. 2 – Oldies]
[ti:Let's Twist Again]
[au:Written by Kal Mann / Dave Appell, 1961]
[length: 2:23]

[00:12.00]Naku Penda Piya-Naku Taka Piya-Mpenziwe
[00:15.30]Some more lyrics ...`,
  );

  expect(lrc).toStrictEqual({
    lines: [
      { duration: 12000, text: '', words: [], time: '00:00:00', timeInMs: 0 },
      {
        duration: 3300,
        text: 'Naku Penda Piya-Naku Taka Piya-Mpenziwe',
        words: [],
        time: '00:12:00',
        timeInMs: 12000,
      },
      {
        duration: Infinity,
        text: 'Some more lyrics ...',
        words: [],
        time: '00:15:30',
        timeInMs: 15300,
      },
    ],
    tags: [
      { tag: 'ar', value: 'Chubby Checker oppure  Beatles, The' },
      { tag: 'al', value: "Hits Of The 60's - Vol. 2 – Oldies" },
      { tag: 'ti', value: "Let's Twist Again" },
      { tag: 'au', value: 'Written by Kal Mann / Dave Appell, 1961' },
      { tag: 'length', value: '2:23' },
    ],
  });
});

test('karaoke', () => {
  const lrc = LRC.parse(
    '[00:00.00] <00:00.04> When <00:00.16> the <00:00.82> truth <00:01.29> is <00:01.63> found <00:03.09> to <00:03.37> be <00:05.92> lies',
  );

  expect(lrc).toStrictEqual({
    lines: [
      {
        duration: Infinity,
        text: 'When the truth is found to be lies',
        time: '00:00:00',
        timeInMs: 0,
        words: [
          {
            timeInMs: 40,
            word: 'When',
          },
          {
            timeInMs: 160,
            word: 'the',
          },
          {
            timeInMs: 820,
            word: 'truth',
          },
          {
            timeInMs: 1290,
            word: 'is',
          },
          {
            timeInMs: 1630,
            word: 'found',
          },
          {
            timeInMs: 3090,
            word: 'to',
          },
          {
            timeInMs: 3370,
            word: 'be',
          },
          {
            timeInMs: 5920,
            word: 'lies',
          },
        ],
      },
    ],
    tags: [],
  });
});

test('offset and KuGou/NetEase style timestamps', () => {
  const lrc = LRC.parse(
    `\uFEFF[id:$00000000]
[ar:Pitbull]
[offset:500]
[00:00.40]Girl my body don't lie
[00:02.345]Red one
[00:04:70]Let it rain over me`,
  );

  expect(lrc.lines).toStrictEqual([
    { duration: 900, text: '', words: [], time: '00:00:00', timeInMs: 0 },
    {
      duration: 1945,
      text: "Girl my body don't lie",
      words: [],
      time: '00:00:90',
      timeInMs: 900,
    },
    {
      duration: 2355,
      text: 'Red one',
      words: [],
      time: '00:02:84',
      timeInMs: 2845,
    },
    {
      duration: Infinity,
      text: 'Let it rain over me',
      words: [],
      time: '00:05:20',
      timeInMs: 5200,
    },
  ]);
});

test('NetEase and KuGou real samples produce contiguous highlightable durations', () => {
  const netEaseLrc = LRC.parse(
    `[00:00.00] 作词 : Marc Anthony
[00:00.13]Girl my body don't lie
[00:01.98]I'm outta my mind
[00:03.96]Let it rain over me`,
  );

  expect(
    netEaseLrc.lines.map((l) => [l.time, l.timeInMs, l.duration, l.text]),
  ).toStrictEqual([
    ['00:00:00', 0, 130, '作词 : Marc Anthony'],
    ['00:00:13', 130, 1850, "Girl my body don't lie"],
    ['00:01:98', 1980, 1980, "I'm outta my mind"],
    ['00:03:96', 3960, Infinity, 'Let it rain over me'],
  ]);

  const kuGouLrc = LRC.parse(
    "[id:$00000000]\r\n[ar:Pitbull]\r\n[by:]\r\n[offset:8]\r\n[00:00.40]Girl my body don't lie\r\n[00:02.34]Red one\r\n[00:02.81]I'm outta my mind",
  );

  expect(
    kuGouLrc.lines.map((l) => [l.time, l.timeInMs, l.duration, l.text]),
  ).toStrictEqual([
    ['00:00:00', 0, 408, ''],
    ['00:00:40', 408, 1940, "Girl my body don't lie"],
    ['00:02:34', 2348, 470, 'Red one'],
    ['00:02:81', 2818, Infinity, "I'm outta my mind"],
  ]);
});
