interface LRCTag {
  tag: string;
  value: string;
}

interface LRCLine {
  time: string;
  timeInMs: number;
  duration: number;
  text: string;
  words: { timeInMs: number; word: string }[];
}

interface ParsedLRC {
  tags: LRCTag[];
  lines: LRCLine[];
}

const tagRegex = /^\[(?<tag>\w+):\s*(?<value>.+?)\s*\]$/;
// prettier-ignore
const timestampRegex = /^\[(?<minutes>\d+):(?<seconds>\d+)(?:[.:](?<centiseconds>\d+))?\]/m;

// prettier-ignore
const wordRegex = /<(?<minutes>\d+):(?<seconds>\d+)\.(?<centiseconds>\d+)> *(?<word>\w+)/g;

const formatLrcTime = (timeInMs: number): string => {
  const totalSeconds = Math.floor(timeInMs / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  const centiseconds = Math.floor((timeInMs % 1000) / 10);

  return `${minutes.toString().padStart(2, '0')}:${seconds
    .toString()
    .padStart(2, '0')}:${centiseconds.toString().padStart(2, '0')}`;
};

export const LRC = {
  parse: (text: string): ParsedLRC => {
    const lrc: ParsedLRC = {
      tags: [],
      lines: [],
    };

    let offset = 0;

    for (let line of text.replace(/^\uFEFF/, '').split('\n')) {
      line = line.trim();
      if (!line.startsWith('[')) continue;

      const timestamps = [];
      let match: Record<string, string | undefined> | undefined;
      while ((match = line.match(timestampRegex)?.groups)) {
        const minutes = match.minutes!;
        const seconds = match.seconds!;
        const centiseconds = match.centiseconds ?? '00';
        const milliseconds = centiseconds.padEnd(3, '0').slice(0, 3);
        const minutesMs = parseInt(minutes, 10) * 60_000;
        const secondsMs = parseInt(seconds, 10) * 1000;
        const timeInMs = minutesMs + secondsMs + parseInt(milliseconds, 10);

        timestamps.push({
          time: `${minutes.padStart(2, '0')}:${seconds.padStart(2, '0')}:${centiseconds.padEnd(2, '0').slice(0, 2)}`,
          timeInMs,
        });

        line = line.replace(timestampRegex, '');
      }

      if (!timestamps.length) {
        const tag = line.match(tagRegex)?.groups;
        if (tag) {
          if (tag.tag === 'offset') {
            const parsedOffset = parseInt(tag.value, 10);
            if (!Number.isNaN(parsedOffset)) {
              offset = parsedOffset;
            }
            continue;
          }

          lrc.tags.push({
            tag: tag.tag,
            value: tag.value,
          });
        }
        continue;
      }

      let lineText = line.trim();
      const words = Array.from(lineText.matchAll(wordRegex), ({ groups }) => {
        const { minutes, seconds, centiseconds, word } = groups!;
        const milliseconds = centiseconds.padEnd(3, '0').slice(0, 3);
        const minutesMs = parseInt(minutes, 10) * 60_000;
        const secondsMs = parseInt(seconds, 10) * 1000;
        const timeInMs = minutesMs + secondsMs + parseInt(milliseconds, 10);

        return { timeInMs, word };
      });

      if (words.length) {
        lineText = words.map(({ word }) => word).join(' ');
      }

      for (const { time, timeInMs } of timestamps) {
        lrc.lines.push({
          time,
          timeInMs,
          text: lineText,
          words,
          duration: Infinity,
        });
      }
    }

    lrc.lines.sort(({ timeInMs: timeA }, { timeInMs: timeB }) => timeA - timeB);

    if (offset !== 0) {
      for (const line of lrc.lines) {
        line.timeInMs = Math.max(0, line.timeInMs + offset);
        line.time = formatLrcTime(line.timeInMs);
        for (const word of line.words) {
          word.timeInMs = Math.max(0, word.timeInMs + offset);
        }
      }
      lrc.lines.sort(
        ({ timeInMs: timeA }, { timeInMs: timeB }) => timeA - timeB,
      );
    }

    for (let i = 0; i < lrc.lines.length; i++) {
      const current = lrc.lines[i];
      const next = lrc.lines[i + 1];

      if (next) {
        current.duration = next.timeInMs - current.timeInMs;
      }
    }

    const first = lrc.lines.at(0);
    if (first && first.timeInMs > 300) {
      lrc.lines.unshift({
        time: '00:00:00',
        timeInMs: 0,
        duration: first.timeInMs,
        text: '',
        words: [],
      });
    }

    return lrc;
  },
};
