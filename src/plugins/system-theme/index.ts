import { t } from '@/i18n';
import { createPlugin, LoggerPrefix } from '@/utils';

import {
  collectThemedVariables,
  DARK_ATTR,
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
// Only the artist photo; other backdrops (home) turn light with the page.
const PHOTO_HEADER = 'ytmusic-immersive-header-renderer';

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

  constructor(private mode: ThemeMode) {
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
   * The top bar and the narrow side menu are see-through until the page
   * scrolls; the parts of them over an artist photo stay dark.
   */
  private readonly updateTopBar = () => {
    const layout = document.querySelector('ytmusic-app-layout');
    const bar = document.querySelector('ytmusic-nav-bar');
    if (!layout || !bar) return;
    const photoPage =
      document.documentElement.hasAttribute(LIGHT_ATTR) &&
      !layout.classList.contains('content-scrolled') &&
      Array.from(document.querySelectorAll(PHOTO_HEADER)).some((header) =>
        header.checkVisibility(),
      );
    const parts = [
      ...Array.from(bar.children),
      document.querySelector('#mini-guide'),
    ];
    for (const part of parts) {
      part?.toggleAttribute(DARK_ATTR, photoPage && overPhoto(part));
    }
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

  // A <link> stylesheet can only be read once it has loaded.
  private readonly onLoad = (event: Event) => {
    if (event.target instanceof HTMLLinkElement) this.scheduleScan();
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
      `html[${LIGHT_ATTR}] [${DARK_ATTR}]{${darkVariables}}`,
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
      (name) => !this.darkValues.has(name),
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
  renderer: {
    theme: null,
    lifecycle: 0,
    async start({ getConfig }) {
      const lifecycle = this.lifecycle;
      const config = await getConfig();
      if (lifecycle !== this.lifecycle) return;
      this.theme = new LightTheme(config.mode);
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
