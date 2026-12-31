import { t } from '@/i18n';
import { createPlugin, LoggerPrefix } from '@/utils';

import { backdropLuminance, wantsLightText } from './backdrop';
import {
  collectThemedVariables,
  DARK_ATTR,
  DARK_SELECTOR,
  LIGHT_ATTR,
  lightRules,
  parseColor,
  readRules,
  type RuleData,
} from './light-css';

export type ThemeMode = 'system' | 'light' | 'dark';

export type SystemThemePluginConfig = {
  enabled: boolean;
  mode: ThemeMode;
};

const STYLE_ID = 'pear-system-theme';
// Only artist photos and channel banners; other backdrops (home) turn light
// with the page.
const PHOTO_HEADER =
  ':is(ytmusic-immersive-header-renderer, ytmusic-visual-header-renderer)';
// Text on the photo that follows how bright the photo is behind it.
const PHOTO_TEXT = `${PHOTO_HEADER} h1, ${PHOTO_HEADER} .subtitle-container`;
// Darkens the top of the photo behind the see-through top bar.
const PHOTO_SHADE = `${PHOTO_HEADER}:has(> ytmusic-fullbleed-thumbnail-renderer)::before{content:"";position:absolute;inset:0 0 auto;height:180px;z-index:1;pointer-events:none;background:linear-gradient(rgba(0,0,0,0.55),rgba(0,0,0,0))}`;
const PHOTO_SEARCH = ['.search-box', 'input', 'input::placeholder']
  .map((el) => `html[${LIGHT_ATTR}] [${DARK_ATTR}] ytmusic-search-box ${el}`)
  .join(',');
// YouTube covers a hovered card, title included, with a 60% black layer; only
// shade the top, behind the pin and the menu button.
const CARD_HOVER =
  '.ytLockupViewModelMetadataOnThumbnail .ytThumbnailHoverOverlayViewModelHostActionButton{background:linear-gradient(rgba(0,0,0,0.5),rgba(0,0,0,0) 45%)}';
const MEASURE = 'system-theme:measure';

type Box = {
  x: number;
  y: number;
  width: number;
  height: number;
  /** The part's own text colour, so its text is not read as backdrop. */
  ignore?: [number, number, number];
  /** Opaque controls in the box (a pill button, the avatar), box-relative. */
  holes: Rect[];
};
type Rect = { x: number; y: number; width: number; height: number };
type Measure = (boxes: Box[]) => Promise<(number | null)[]>;

// Album Color Theme paints the app in dark album colours; light mode yields.
const albumColorActive = () =>
  !!document.documentElement.style.getPropertyValue('--ytmusic-album-color');

const isOpaque = (el: Element) => {
  if (el instanceof HTMLImageElement) return true;
  const style = getComputedStyle(el);
  const alpha = parseColor(style.backgroundColor)?.[3] ?? 0;
  return style.opacity !== '0' && alpha > 0.5;
};

const overPhoto = (part: Element) => {
  const box = part.getBoundingClientRect();
  if (!box.width || !box.height) return false;
  const behind = document
    .elementsFromPoint(
      box.left + (box.width / 2),
      box.top + Math.min(box.height / 2, 150),
    )
    .find((el) => !part.contains(el) && isOpaque(el));
  return !!behind?.closest(PHOTO_HEADER);
};

/** Area covered by the part's own text, not the full width of its row. */
const textArea = (part: Element) => {
  const area = {
    left: Infinity,
    top: Infinity,
    right: -Infinity,
    bottom: -Infinity,
  };
  const walker = document.createTreeWalker(part, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!node.textContent?.trim()) continue;
    range.selectNodeContents(node);
    for (const rect of Array.from(range.getClientRects())) {
      area.left = Math.min(area.left, rect.left);
      area.top = Math.min(area.top, rect.top);
      area.right = Math.max(area.right, rect.right);
      area.bottom = Math.max(area.bottom, rect.bottom);
    }
  }
  return area.left < area.right ? area : null;
};

/** Where the part's text and icons are, plus their colour to look past. */
const boxOf = (part: Element): Box | null => {
  const box = textArea(part);
  if (!box) return null;
  const x = Math.max(0, Math.round(box.left));
  const y = Math.max(0, Math.round(box.top));
  const width = Math.min(window.innerWidth, Math.round(box.right)) - x;
  const height = Math.min(window.innerHeight, Math.round(box.bottom)) - y;
  if (width < 1 || height < 1) return null;
  const color = parseColor(getComputedStyle(part).color);
  const holes: Rect[] = [];
  for (const el of Array.from(part.querySelectorAll('*'))) {
    if (!isOpaque(el) || !el.checkVisibility()) continue;
    const r = el.getBoundingClientRect();
    if (r.width && r.height) {
      holes.push({
        x: r.left - x,
        y: r.top - y,
        width: r.width,
        height: r.height,
      });
    }
  }
  return {
    x,
    y,
    width,
    height,
    ignore: color ? [color[0], color[1], color[2]] : undefined,
    holes,
  };
};

const log = (...args: unknown[]) =>
  console.log(LoggerPrefix, '[system-theme]', ...args);

class LightTheme {
  private readonly style = document.createElement('style');
  private readonly sheets = new WeakMap<
    CSSStyleSheet,
    { rules: RuleData[]; light?: string; rootVariables?: string[] }
  >();
  private readonly themed = new Set<string>();
  private readonly darkValues = new Map<string, string>();
  /** Not set on the page root; only a new stylesheet can change that. */
  private readonly withoutDarkValue = new Set<string>();
  private logoRule = '';
  private logoState: 'idle' | 'loading' | 'done' = 'idle';
  private light = false;
  private readonly darkQuery = window.matchMedia(
    '(prefers-color-scheme: dark)',
  );
  private observer: MutationObserver | null = null;
  private headerObserver: MutationObserver | null = null;
  private albumColor = albumColorActive();
  private readonly albumColorObserver = new MutationObserver(() => {
    if (albumColorActive() === this.albumColor) return;
    this.albumColor = !this.albumColor;
    this.apply();
  });
  private topBarTimer: ReturnType<typeof setTimeout> | undefined;
  private scanTimer: ReturnType<typeof setTimeout> | undefined;
  private measureRun = 0;

  constructor(
    private mode: ThemeMode,
    private readonly measure: Measure,
  ) {
    this.style.id = STYLE_ID;
  }

  start() {
    this.darkQuery.addEventListener('change', this.apply);
    this.albumColorObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['style'],
    });
    this.apply();
  }

  stop() {
    // A logo fetch that finishes later must not scan again.
    this.light = false;
    this.darkQuery.removeEventListener('change', this.apply);
    this.albumColorObserver.disconnect();
    this.observer?.disconnect();
    this.observer = null;
    this.headerObserver?.disconnect();
    this.headerObserver = null;
    window.removeEventListener('resize', this.updateTopBarSoon);
    clearTimeout(this.topBarTimer);
    document.removeEventListener('load', this.onLoad, true);
    clearTimeout(this.scanTimer);
    this.setLight(false);
    this.style.remove();
  }

  setMode(mode: ThemeMode) {
    this.mode = mode;
    this.apply();
  }

  private readonly apply = () => {
    this.light =
      !this.albumColor &&
      (this.mode === 'light' ||
        (this.mode === 'system' && !this.darkQuery.matches));
    if (this.light) {
      this.prepare();
      this.scan();
    }
    this.setLight(this.light);
  };

  private setLight(light: boolean) {
    const html = document.documentElement;
    // Without html[dark], YouTube's shared components use their light colours.
    if (light) {
      html.setAttribute(LIGHT_ATTR, '');
      html.removeAttribute('dark');
    } else if (html.hasAttribute(LIGHT_ATTR)) {
      html.removeAttribute(LIGHT_ATTR);
      html.setAttribute('dark', 'true');
    }
    this.updateTopBar();
  }

  /**
   * The top bar and narrow side menu are see-through until the page scrolls;
   * over the artist photo they get light text on a shade (PHOTO_SHADE). The
   * title sits where the photo fades out, so it gets light or dark text from
   * how bright the photo is right behind it.
   */
  private readonly updateTopBar = () => {
    const run = ++this.measureRun;
    const layout = document.querySelector('ytmusic-app-layout');
    const bar = document.querySelector('ytmusic-nav-bar');
    if (!layout || !bar) return;
    const light = document.documentElement.hasAttribute(LIGHT_ATTR);
    const photoPage =
      light &&
      Array.from(document.querySelectorAll(PHOTO_HEADER)).some((header) =>
        header.checkVisibility(),
      );
    // The bar and side menu turn solid once the page scrolls.
    const chromeSeeThrough = !layout.classList.contains('content-scrolled');
    const chrome = [
      ...Array.from(bar.children),
      document.querySelector('#mini-guide'),
    ].filter((part) => part !== null);
    const parts = [
      ...chrome.map((part) => ({ part, seeThrough: chromeSeeThrough })),
      ...Array.from(document.querySelectorAll(PHOTO_TEXT), (part) => ({
        part,
        seeThrough: true,
      })),
    ];

    const onPhoto: Element[] = [];
    const boxes: Box[] = [];
    for (const { part, seeThrough } of parts) {
      const onTop = photoPage && seeThrough && overPhoto(part);
      if (onTop && !part.matches(PHOTO_TEXT)) {
        part.setAttribute(DARK_ATTR, '');
        continue;
      }
      const box = onTop ? boxOf(part) : null;
      if (box) {
        onPhoto.push(part);
        boxes.push(box);
      } else {
        part.removeAttribute(DARK_ATTR);
      }
    }
    if (!boxes.length) return;

    this.measure(boxes)
      .then((values) => {
        if (run !== this.measureRun) return;
        onPhoto.forEach((part, i) => {
          const value = values[i];
          // No screenshot (e.g. hidden window): keep what it has.
          if (value === null || value === undefined) return;
          const lightText = wantsLightText(value, part.hasAttribute(DARK_ATTR));
          part.toggleAttribute(DARK_ATTR, lightText);
        });
      })
      .catch(log);
  };

  // The side menu animates open and closed.
  private readonly updateTopBarSoon = () => {
    this.updateTopBar();
    clearTimeout(this.topBarTimer);
    this.topBarTimer = setTimeout(this.updateTopBar, 300);
  };

  private watchTopBar() {
    if (this.headerObserver) return;
    this.headerObserver = new MutationObserver(this.updateTopBarSoon);
    const layout = document.querySelector('ytmusic-app-layout');
    if (layout) {
      this.headerObserver.observe(layout, {
        attributes: true,
        attributeFilter: ['class'],
      });
    }
    const app = document.querySelector('ytmusic-app');
    if (app) this.headerObserver.observe(app, { attributes: true });
    window.addEventListener('resize', this.updateTopBarSoon);
    this.headerObserver.observe(document.body, {
      subtree: true,
      attributes: true,
      attributeFilter: ['immersive-mode', 'hidden'],
    });
    this.updateTopBar();
  }

  private prepare() {
    if (this.observer) return;
    document.head.append(this.style);
    this.observer = new MutationObserver(() => this.scheduleScan());
    this.observer.observe(document.head, { childList: true, subtree: true });
    document.addEventListener('load', this.onLoad, true);
    this.watchTopBar();
  }

  // A <link> stylesheet can only be read once it has loaded; the artist photo
  // has to be there before it can be measured.
  private readonly onLoad = (event: Event) => {
    const target = event.target;
    if (target instanceof HTMLLinkElement) this.scheduleScan();
    if (target instanceof HTMLImageElement && target.closest(PHOTO_HEADER)) {
      this.updateTopBarSoon();
    }
  };

  private scheduleScan() {
    if (!this.light) return;
    clearTimeout(this.scanTimer);
    this.scanTimer = setTimeout(() => this.scan(), 50);
  }

  private scan() {
    if (!this.light) return;
    const live: {
      rules: RuleData[];
      light?: string;
      rootVariables?: string[];
    }[] = [];
    const themedBefore = this.themed.size;
    for (const sheet of Array.from(document.styleSheets)) {
      if (sheet.ownerNode === this.style) continue;
      let entry = this.sheets.get(sheet);
      if (!entry) {
        let rules: CSSRuleList;
        try {
          rules = sheet.cssRules;
        } catch {
          continue; // Cross-origin sheet that is not readable (yet).
        }
        entry = { rules: readRules(rules) };
        collectThemedVariables(entry.rules, this.themed);
        this.sheets.set(sheet, entry);
        this.withoutDarkValue.clear();
      }
      live.push(entry);
    }

    const themedGrew = this.themed.size > themedBefore;
    const rootVariables = new Set(this.themed);
    const generated: string[] = [];
    for (const entry of live) {
      if (entry.light === undefined || themedGrew) {
        const output = lightRules(entry.rules, this.themed);
        entry.light = output.rules.join('\n');
        entry.rootVariables = output.rootVariables;
      }
      if (entry.light) generated.push(entry.light);
      for (const name of entry.rootVariables!) rootVariables.add(name);
    }
    this.readDarkValues(rootVariables);

    const darkVariables = Array.from(
      this.darkValues,
      ([name, value]) => `${name}:${value}`,
    ).join(';');
    const css = [
      ...generated,
      this.logoRule,
      `html[${LIGHT_ATTR}] ${PHOTO_SHADE}`,
      `html[${LIGHT_ATTR}] ${CARD_HOVER}`,
      // A soft halo in the opposite colour keeps photo text readable on busy
      // photos; on a plain backdrop it is the backdrop colour and invisible.
      `html[${LIGHT_ATTR}] :is(${PHOTO_TEXT}){text-shadow:0 0 12px rgba(255,255,255,0.7)}`,
      `html[${LIGHT_ATTR}] :is(${PHOTO_TEXT})[${DARK_ATTR}]{text-shadow:0 0 12px rgba(0,0,0,0.6)}`,
      // `color` too: text that inherits it from a light parent.
      `html[${LIGHT_ATTR}] ${DARK_SELECTOR}{${darkVariables};color:var(--ytmusic-text-primary)}`,
      `${PHOTO_SEARCH}{color:rgba(255,255,255,0.85)}`,
    ].join('\n');
    if (this.style.textContent !== css) this.style.textContent = css;
    if (document.head.lastElementChild !== this.style) {
      document.head.append(this.style);
    }
    this.recolorLogo().catch(log);
  }

  /** Reads variables as the dark page computes them. */
  private readDarkValues(names: Set<string>) {
    const missing = Array.from(names).filter(
      (name) => !this.darkValues.has(name) && !this.withoutDarkValue.has(name),
    );
    if (!missing.length) return;
    const html = document.documentElement;
    const wasLight = html.hasAttribute(LIGHT_ATTR);
    if (wasLight) {
      html.removeAttribute(LIGHT_ATTR);
      html.setAttribute('dark', 'true');
    }
    const style = getComputedStyle(html);
    for (const name of missing) {
      const value = style.getPropertyValue(name).trim();
      if (value) this.darkValues.set(name, value);
      else this.withoutDarkValue.add(name);
    }
    if (wasLight) {
      html.setAttribute(LIGHT_ATTR, '');
      html.removeAttribute('dark');
    }
  }

  /** The wordmark is a white-on-transparent image; make a dark copy. */
  private async recolorLogo() {
    if (this.logoState !== 'idle') return;
    const img = document.querySelector<HTMLImageElement>(
      'img[src*="logo_dark"]',
    );
    if (!img) return;
    this.logoState = 'loading';
    try {
      const svg = await (await fetch(img.src)).text();
      const dark = svg.replace(/(<g[^>]*fill=")#fff(f{3})?"/i, '$1#0f0f0f"');
      this.logoState = 'done';
      if (dark === svg) return;
      const url = `data:image/svg+xml,${encodeURIComponent(dark)}`;
      this.logoRule = `html[${LIGHT_ATTR}] img[src*="logo_dark"]:not([${DARK_ATTR}] *){content:url("${url}")}`;
      this.scan();
    } catch (error) {
      this.logoState = 'idle';
      throw error;
    }
  }
}

export default createPlugin<
  unknown,
  unknown,
  {
    theme: LightTheme | null;
    lifecycle: number;
  },
  SystemThemePluginConfig
>({
  name: () => t('plugins.system-theme.name'),
  description: () => t('plugins.system-theme.description'),
  restartNeeded: false,
  config: {
    enabled: false,
    mode: 'system',
  },
  menu: async ({ getConfig, setConfig }) => {
    const config = await getConfig();
    const modes: ThemeMode[] = ['system', 'light', 'dark'];
    return modes.map((mode) => ({
      label: t(`plugins.system-theme.menu.${mode}`),
      type: 'radio' as const,
      checked: config.mode === mode,
      click() {
        setConfig({ mode });
      },
    }));
  },
  backend: {
    start({ ipc, window }) {
      ipc.handle(MEASURE, (boxes: Box[]) =>
        Promise.all(
          boxes.map(async ({ ignore, holes, ...rect }) => {
            // Page zoom is not applied to the capture area.
            const zoom = window.webContents.getZoomFactor();
            const shot = await window.webContents.capturePage({
              x: Math.round(rect.x * zoom),
              y: Math.round(rect.y * zoom),
              width: Math.round(rect.width * zoom),
              height: Math.round(rect.height * zoom),
            });
            if (shot.isEmpty()) return null;
            const small = shot.resize({ width: Math.min(rect.width, 64) });
            const { width, height } = small.getSize();
            return backdropLuminance(small.toBitmap(), {
              width,
              ignore,
              // Scaled to the small copy.
              holes: holes.map((hole) => ({
                x: (hole.x * width) / rect.width,
                y: (hole.y * height) / rect.height,
                width: (hole.width * width) / rect.width,
                height: (hole.height * height) / rect.height,
              })),
            });
          }),
        ),
      );
    },
    stop({ ipc }) {
      ipc.removeHandler(MEASURE);
    },
  },
  renderer: {
    theme: null,
    lifecycle: 0,
    async start({ getConfig, ipc }) {
      const lifecycle = this.lifecycle;
      const config = await getConfig();
      if (lifecycle !== this.lifecycle) return;
      this.theme = new LightTheme(
        config.mode,
        (boxes) => ipc.invoke(MEASURE, boxes) as Promise<(number | null)[]>,
      );
      this.theme.start();
    },
    onConfigChange(newConfig) {
      this.theme?.setMode(newConfig.mode);
    },
    stop() {
      this.lifecycle++;
      this.theme?.stop();
      this.theme = null;
    },
  },
});
