import { createRenderer } from '@/utils';
type Config = { enabled: boolean; target: string };
const selector =
  '.synced-line .text-lyrics, .text-lyrics.description:not(.lrc-header)';
const labelClass = 'lyrics-translation-result';
const original = (box: Element) =>
  box.firstElementChild?.textContent?.trim() ?? '';
function chunks(source: string): string[] {
  const parts: string[] = [];
  let part = '';
  for (const line of source.split('\n')) {
    if (line.length > 500) throw new Error('Lyric line too long');
    if (part && part.length + line.length + 1 > 500) {
      parts.push(part);
      part = '';
    }
    part += (part ? '\n' : '') + line;
  }
  if (part) parts.push(part);
  return parts;
}
let stopActive: (() => void) | undefined;
export const renderer = createRenderer<object, Config>({
  start(ctx) {
    const style = document.createElement('style');
    style.textContent = `.${labelClass} { opacity: 0.9; }
.synced-line .text-lyrics > .${labelClass} { opacity: var(--lyrics-inactive-opacity); transition: opacity var(--lyrics-opacity-transition); }
.synced-line.current .text-lyrics > .${labelClass} { opacity: var(--lyrics-active-opacity); animation: var(--lyrics-animations); }`;
    document.head.appendChild(style);
    let active = true;
    const cache = new Map<string, string>();
    const pending = new Set<string>();
    const failures = new Map<string, number>();
    let queue: Promise<void> = Promise.resolve();
    const scan = async () => {
      const { target } = await ctx.getConfig();
      if (!active) return;
      for (const box of document.querySelectorAll<HTMLElement>(selector)) {
        const source = original(box);
        const key = JSON.stringify([target, source]);
        let label = box.querySelector<HTMLElement>(`:scope > .${labelClass}`);
        if (label && label.dataset.key !== key) {
          label.remove();
          label = null;
        }
        if (!source || source.length > 6000 || !/\p{L}/u.test(source)) continue;
        const failed = (failures.get(key) ?? 0) > Date.now();
        if (!failed && label?.dataset.error === 'true') {
          label.remove();
          label = null;
        }
        const output = failed ? 'Translation unavailable, try again later' : cache.get(key);
        if (output && output !== source && !label) {
          label = document.createElement('div');
          label.className = labelClass;
          label.dataset.key = key;
          label.dataset.error = String(failed);
          label.textContent = output;
          label.style.cssText =
            'display:block;font-size:1em;line-height:1.4;white-space:pre-wrap;pointer-events:none';
          box.appendChild(label);
        }
        if (cache.has(key) || failed || pending.has(key)) continue;
        pending.add(key);
        queue = queue.then(async () => {
          try {
            const current = await ctx.getConfig();
            const visible = [...document.querySelectorAll(selector)].some(
              (el) => original(el) === source,
            );
            if (!active || current.target !== target || !visible) return;
            const translated: string[] = [];
            for (const part of chunks(source)) {
              if (!active || (await ctx.getConfig()).target !== target) return;
              const result: unknown = await ctx.ipc.invoke(
                'lyrics-translation:translate',
                part,
                target,
              );
              if (typeof result !== 'string' || !result)
                throw new Error('Empty translation');
              translated.push(result);
            }
            if (active) {
              if (cache.size > 500) cache.clear();
              cache.set(key, translated.join('\n'));
              failures.delete(key);
            }
          } catch (error) {
            if (active) {
              failures.set(key, Date.now() + 60000);
              console.warn('Lyrics translation failed', error);
            }
          } finally {
            pending.delete(key);
          }
        });
      }
    };
    const tick = () => {
      scan().catch((error) =>
        console.warn('Lyrics translation scan failed', error),
      );
    };
    tick();
    const timer = setInterval(tick, 1200);
    stopActive = () => {
      active = false;
      clearInterval(timer);
      style.remove();
      document.querySelectorAll(`.${labelClass}`).forEach((el) => el.remove());
    };
  },
  stop() {
    stopActive?.();
    stopActive = undefined;
  },
});
