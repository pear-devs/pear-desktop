import { expect, test } from '@playwright/test';

import { alignLyricsToTimestamps, hasBrokenSpacing } from './align';

import type { LineLyrics } from '../types';

test('hasBrokenSpacing detects spaceless Latin lyrics', () => {
  expect(
    hasBrokenSpacing(
      "[00:09.18]Satan'sonourside,whynotjoinusfortheride?\n[00:14.98]Let'sdrinkuntilwedie",
    ),
  ).toBe(true);

  expect(
    hasBrokenSpacing(
      "[00:09.54] Satan's on our side\n[00:10.98] Why not join us for the ride?",
    ),
  ).toBe(false);
});

test('alignLyricsToTimestamps maps spaced plain lyrics onto spaceless synced lines', () => {
  const timed: LineLyrics[] = [
    {
      time: '00:09.18',
      timeInMs: 9180,
      duration: 3970,
      text: "Satan'sonourside,whynotjoinusfortheride?",
      status: 'upcoming',
    },
    {
      time: '00:13.15',
      timeInMs: 13150,
      duration: 1830,
      text: 'Ride,ride,ride,ride,ride',
      status: 'upcoming',
    },
    {
      time: '00:14.98',
      timeInMs: 14980,
      duration: 4000,
      text: "Let'sdrinkuntilwedie",
      status: 'upcoming',
    },
  ];

  const plain = [
    "(Here's)",
    "Satan's on our side",
    'Why not join us for the ride? (Ride, ride, ride, ride, ride)',
    "Let's drink until we die!",
  ].join('\n');

  const aligned = alignLyricsToTimestamps(plain, timed);
  expect(aligned).not.toBeNull();
  expect(aligned!.map((l) => l.text)).toStrictEqual([
    '',
    "(Here's)",
    "Satan's on our side",
    'Why not join us for the ride? (Ride, ride, ride, ride, ride)',
    "Let's drink until we die!",
  ]);
  expect(aligned![2].timeInMs).toBe(9180);
  expect(aligned![4].timeInMs).toBe(14980);
});

test('alignLyricsToTimestamps returns null for unrelated lyrics', () => {
  const timed: LineLyrics[] = [
    {
      time: '00:05.00',
      timeInMs: 5000,
      duration: 3000,
      text: 'Completely different song lyrics here',
      status: 'upcoming',
    },
    {
      time: '00:08.00',
      timeInMs: 8000,
      duration: 3000,
      text: 'Nothing matches at all in this verse',
      status: 'upcoming',
    },
  ];

  const aligned = alignLyricsToTimestamps(
    'Unrelated line one\nUnrelated line two',
    timed,
  );
  expect(aligned).toBeNull();
});
