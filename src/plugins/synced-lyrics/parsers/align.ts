import type { LineLyrics } from '../types';

const normalizeText = (text: string): string =>
  text.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');

const formatTime = (ms: number): string => {
  const minutes = Math.floor(ms / 60000);
  const seconds = Math.floor((ms % 60000) / 1000);
  const centiseconds = Math.floor((ms % 1000) / 10);
  return `${minutes.toString().padStart(2, '0')}:${seconds
    .toString()
    .padStart(2, '0')}.${centiseconds.toString().padStart(2, '0')}`;
};

const bigramSimilarity = (a: string, b: string): number => {
  const x = normalizeText(a);
  const y = normalizeText(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  if (x.length === 1 && y.length === 1) return x === y ? 1 : 0;

  const bigrams = (s: string) => {
    const map = new Map<string, number>();
    for (let i = 0; i < s.length - 1; i++) {
      const pair = s.slice(i, i + 2);
      map.set(pair, (map.get(pair) ?? 0) + 1);
    }
    return map;
  };

  const mx = bigrams(x);
  const my = bigrams(y);
  let overlap = 0;
  for (const [pair, count] of mx) {
    const other = my.get(pair);
    if (other) overlap += Math.min(count, other);
  }

  const total = Math.max(1, x.length - 1) + Math.max(1, y.length - 1);
  return (2 * overlap) / total;
};

/**
 * Detects Latin lyrics that are missing word spaces (e.g. malformed LRCLib uploads).
 */
export const hasBrokenSpacing = (text: string): boolean => {
  const trimmed = text.replace(/\[\d+:\d+(?:\.\d+)?\]/g, '').trim();
  const latinCount = (trimmed.match(/[A-Za-z]/g) ?? []).length;
  if (latinCount <= 30) return false;
  const spaceCount = (trimmed.match(/ /g) ?? []).length;
  return spaceCount < trimmed.length / 20;
};

/**
 * Aligns plain lyric lines against timestamped lines from another provider.
 * Returns null if too few lines match.
 */
export const alignLyricsToTimestamps = (
  plainLyrics: string,
  timedLines: LineLyrics[],
): LineLyrics[] | null => {
  const plain = plainLyrics
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const timed = timedLines.filter((line) => line.text.trim().length > 0);
  const m = plain.length;
  const n = timed.length;
  if (!m || !n) return null;

  // DP ops: 1 = 1:1, 2 = 2 plain : 1 timed, 3 = 1 plain : 2 timed, 4 = skip plain, 5 = skip timed
  const dp = Array.from({ length: m + 1 }, () =>
    new Float64Array(n + 1).fill(-1e9),
  );
  const op = Array.from({ length: m + 1 }, () => new Uint8Array(n + 1));
  dp[0][0] = 0;
  for (let i = 1; i <= m; i++) {
    dp[i][0] = dp[i - 1][0] - 0.15;
    op[i][0] = 4;
  }
  for (let j = 1; j <= n; j++) {
    dp[0][j] = dp[0][j - 1] - 0.15;
    op[0][j] = 5;
  }

  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      let best = dp[i - 1][j] - 0.15;
      let bestOp = 4;
      if (dp[i][j - 1] - 0.15 > best) {
        best = dp[i][j - 1] - 0.15;
        bestOp = 5;
      }

      const s11 = bigramSimilarity(plain[i - 1], timed[j - 1].text);
      const bonus11 = s11 * 2;
      const score11 = dp[i - 1][j - 1] + bonus11;
      if (s11 >= 0.45 && score11 > best) {
        best = score11;
        bestOp = 1;
      }

      if (
        i >= 2 &&
        normalizeText(plain[i - 2]).length >= 4 &&
        normalizeText(plain[i - 1]).length >= 4
      ) {
        const s21 = bigramSimilarity(
          `${plain[i - 2]} ${plain[i - 1]}`,
          timed[j - 1].text,
        );
        const maxSingle = Math.max(
          s11,
          bigramSimilarity(plain[i - 2], timed[j - 1].text),
        );
        const bonus21 = s21 * 2.4;
        const score21 = dp[i - 2][j - 1] + bonus21;
        if (s21 >= 0.55 && s21 > maxSingle + 0.08 && score21 > best) {
          best = score21;
          bestOp = 2;
        }
      }

      if (
        j >= 2 &&
        normalizeText(timed[j - 2].text).length >= 4 &&
        normalizeText(timed[j - 1].text).length >= 4
      ) {
        const s12 = bigramSimilarity(
          plain[i - 1],
          `${timed[j - 2].text} ${timed[j - 1].text}`,
        );
        const maxSingle = Math.max(
          s11,
          bigramSimilarity(plain[i - 1], timed[j - 2].text),
        );
        const bonus12 = s12 * 2.4;
        const score12 = dp[i - 1][j - 2] + bonus12;
        if (s12 >= 0.55 && s12 > maxSingle + 0.08 && score12 > best) {
          best = score12;
          bestOp = 3;
        }
      }

      dp[i][j] = best;
      op[i][j] = bestOp;
    }
  }

  const times: (number | null)[] = new Array<number | null>(m).fill(null);
  let matched = 0;
  let i = m;
  let j = n;
  while (i > 0 || j > 0) {
    const step = op[i][j];
    if (step === 1) {
      times[i - 1] = timed[j - 1].timeInMs;
      matched++;
      i--;
      j--;
    } else if (step === 2) {
      const start = timed[j - 1].timeInMs;
      const rawDuration = Number.isFinite(timed[j - 1].duration)
        ? timed[j - 1].duration
        : 4000;
      const dur = Math.max(500, Math.min(rawDuration, 10000));
      const len1 = Math.max(1, normalizeText(plain[i - 2]).length);
      const len2 = Math.max(1, normalizeText(plain[i - 1]).length);
      const splitOffset = dur * (len1 / (len1 + len2));
      times[i - 2] = start;
      times[i - 1] = Math.round(start + splitOffset);
      matched += 2;
      i -= 2;
      j--;
    } else if (step === 3) {
      times[i - 1] = timed[j - 2].timeInMs;
      matched++;
      i--;
      j -= 2;
    } else if (step === 4) {
      i--;
    } else {
      j--;
    }
  }

  if (matched / m < 0.35) return null;

  let lastMatched = -1;
  for (let k = 0; k < m; k++) {
    const currentTime = times[k];
    if (currentTime !== null) {
      if (lastMatched === -1 && k > 0) {
        for (let x = 0; x < k; x++) {
          const leadOffset = (k - x) * 1500;
          times[x] = Math.max(0, currentTime - leadOffset);
        }
      } else if (lastMatched !== -1 && k - lastMatched > 1) {
        const prevTime = times[lastMatched]!;
        const span = currentTime - prevTime;
        for (let x = lastMatched + 1; x < k; x++) {
          const offset = span * ((x - lastMatched) / (k - lastMatched));
          times[x] = Math.round(prevTime + offset);
        }
      }
      lastMatched = k;
    }
  }
  if (lastMatched !== -1 && lastMatched < m - 1) {
    const tailBase = times[lastMatched]!;
    for (let x = lastMatched + 1; x < m; x++) {
      const tailOffset = (x - lastMatched) * 2000;
      times[x] = tailBase + tailOffset;
    }
  }

  const aligned: LineLyrics[] = plain.map((text, idx) => {
    const timeInMs = times[idx] ?? 0;
    const nextTime =
      idx + 1 < m ? (times[idx + 1] ?? timeInMs + 4000) : timeInMs + 4000;
    return {
      time: formatTime(timeInMs),
      timeInMs,
      duration: Math.max(200, nextTime - timeInMs),
      text: text === '♪' ? '' : text,
      status: 'upcoming',
    };
  });

  if (aligned.length && aligned[0].timeInMs > 300) {
    aligned.unshift({
      duration: aligned[0].timeInMs,
      text: '',
      time: '00:00.00',
      timeInMs: 0,
      status: 'upcoming',
    });
  }

  return aligned;
};
