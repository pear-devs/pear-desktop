import { t } from '@/i18n';

import type { PlayerModesConfig } from './types';
import type { RendererContext } from '@/types/contexts';

const CLEAN_CLASS = 'ytmd-player-modes-clean';
const KARAOKE_CLASS = 'ytmd-player-modes-karaoke';
const HIDE_TITLE_BAR_CLASS = 'ytmd-player-modes-hide-title-bar';
const CLEAN_BUTTON_ID = 'ytmd-player-modes-clean-toggle';
const KARAOKE_BUTTON_ID = 'ytmd-player-modes-karaoke-toggle';
const EXIT_BUTTON_ID = 'ytmd-player-modes-exit';
const RIGHT_CONTROLS_SELECTOR = '.right-controls-buttons';
const VOLUME_BUTTON_SELECTOR = 'yt-icon-button.volume';
const VIDEO_BACKGROUND_TOGGLE_ID = 'ytmd-video-background-toggle';
const MOUNT_INTERVAL_MS = 1000;

// Material icons: open_in_full, mic, close.
const CLEAN_ICON =
  'M7 14H5v5h5v-2H7v-3zm-2-4h2V7h3V5H5v5zm12 7h-3v2h5v-5h-2v3zM14 5v2h3v3h2V5h-5z';
const KARAOKE_ICON =
  'M12 14c1.66 0 2.99-1.34 2.99-3L15 5c0-1.66-1.34-3-3-3S9 3.34 9 5v6c0 1.66 1.34 3 3 3zm5.3-3c0 3-2.54 5.1-5.3 5.1S6.7 14 6.7 11H5c0 3.41 2.72 6.23 6 6.72V21h2v-3.28c3.28-.48 6-3.3 6-6.72h-1.7z';
const EXIT_ICON =
  'M19 6.41 17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z';
type ModeKind = 'clean' | 'karaoke';
type ModeKey = `${ModeKind}Mode`;

const isEditableTarget = (target: EventTarget | null) =>
  target instanceof HTMLElement &&
  target.closest(
    'input, textarea, select, [contenteditable]:not([contenteditable="false"])',
  ) !== null;

const iconMarkup = (path: string) => `
  <span class="yt-icon-shape style-scope yt-icon yt-spec-icon-shape">
    <div style="width: 100%; height: 100%; display: block; fill: currentcolor;">
      <svg
        class="style-scope yt-icon"
        preserveAspectRatio="xMidYMid meet"
        style="pointer-events: none; display: block; width: 100%; height: 100%;"
        viewBox="0 0 24 24"
      >
        <g class="style-scope yt-icon">
          <path class="style-scope yt-icon" d="${path}"></path>
        </g>
      </svg>
    </div>
  </span>
`;

export class PlayerModesRenderer {
  config: PlayerModesConfig | null = null;
  setConfig: RendererContext<PlayerModesConfig>['setConfig'] | null = null;

  cleanButton: HTMLElement | null = null;
  karaokeButton: HTMLElement | null = null;
  exitButton: HTMLButtonElement | null = null;

  stopped = false;
  mountTicker: ReturnType<typeof setInterval> | null = null;
  escapeHandler: ((event: KeyboardEvent) => void) | null = null;
  keyHandler: ((event: KeyboardEvent) => void) | null = null;

  constructor() {
    // The module loads before the app installs its player shortcuts, so this
    // window listener gets Space before YT Music claims it for play/pause
    this.bindKeys();
  }

  async start({ getConfig, setConfig }: RendererContext<PlayerModesConfig>) {
    this.stopped = false;
    this.setConfig = setConfig;

    const config = await getConfig();
    if (this.stopped) {
      return;
    }
    this.config = config;

    this.mountExitButton();
    this.bindEscape();
    this.bindKeys();
    this.applyConfig();
    this.mountButtons();

    this.clearTicker();
    this.mountTicker = setInterval(() => {
      this.mountButtons();
    }, MOUNT_INTERVAL_MS);
  }

  onConfigChange(newConfig: PlayerModesConfig) {
    this.config = newConfig;
    this.applyConfig();
  }

  stop() {
    this.stopped = true;
    this.clearTicker();

    if (this.escapeHandler) {
      document.removeEventListener('keydown', this.escapeHandler, {
        capture: true,
      });
    }

    if (this.keyHandler) {
      window.removeEventListener('keydown', this.keyHandler, {
        capture: true,
      });
    }

    this.cleanButton?.remove();
    this.karaokeButton?.remove();
    this.exitButton?.remove();

    const root = document.documentElement;
    root.classList.remove(CLEAN_CLASS, KARAOKE_CLASS, HIDE_TITLE_BAR_CLASS);

    this.config = null;
    this.setConfig = null;
    this.cleanButton = null;
    this.karaokeButton = null;
    this.exitButton = null;
    this.escapeHandler = null;
    this.keyHandler = null;
  }

  private clearTicker() {
    if (this.mountTicker) {
      clearInterval(this.mountTicker);
      this.mountTicker = null;
    }
  }

  private applyConfig() {
    const config = this.config;
    if (!config) {
      return;
    }

    const root = document.documentElement;
    root.classList.toggle(CLEAN_CLASS, config.cleanMode);
    root.classList.toggle(KARAOKE_CLASS, config.karaokeMode);
    root.classList.toggle(
      HIDE_TITLE_BAR_CLASS,
      config.cleanMode && config.cleanHidesTitleBar,
    );

    this.updateModeButton(this.cleanButton, 'clean', config.cleanMode);
    this.updateModeButton(this.karaokeButton, 'karaoke', config.karaokeMode);

    if (this.exitButton) {
      const title = t('plugins.player-modes.exit.title');
      this.exitButton.setAttribute('aria-label', title);
      this.exitButton.title = title;
    }
  }

  private updateModeButton(
    button: HTMLElement | null,
    kind: ModeKind,
    pressed: boolean,
  ) {
    if (!button) {
      return;
    }

    const label = t(
      `plugins.player-modes.button.${kind}.${pressed ? 'on' : 'off'}`,
    );
    button.setAttribute('aria-pressed', String(pressed));
    button.setAttribute('aria-label', label);
    button.title = label;
  }

  private bindKeys() {
    if (this.keyHandler) {
      return;
    }

    // YT Music swallows Space at window level to toggle playback, so the
    // focused mode button has to claim it earlier to stay operable
    this.keyHandler = (event: KeyboardEvent) => {
      if (event.key !== ' ' && event.key !== 'Enter') {
        return;
      }

      const target = document.activeElement;
      if (target !== this.cleanButton && target !== this.karaokeButton) {
        return;
      }

      event.preventDefault();
      event.stopImmediatePropagation();
      this.toggleMode(target === this.cleanButton ? 'clean' : 'karaoke');
    };

    window.addEventListener('keydown', this.keyHandler, { capture: true });
  }

  private bindEscape() {
    this.escapeHandler = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) {
        return;
      }
      if (!this.config?.cleanMode || isEditableTarget(event.target)) {
        return;
      }

      // YT Music also listens for Escape and leaves the track page on it
      event.preventDefault();
      event.stopImmediatePropagation();
      this.setMode('cleanMode', false);
    };

    document.addEventListener('keydown', this.escapeHandler, { capture: true });
  }

  private mountExitButton() {
    if (this.exitButton || !document.body) {
      return;
    }

    const button = document.createElement('button');
    button.id = EXIT_BUTTON_ID;
    button.className = 'ytmd-player-modes-exit';
    button.type = 'button';
    button.innerHTML = `
      <svg
        class="ytmd-player-modes-exit-icon"
        aria-hidden="true"
        preserveAspectRatio="xMidYMid meet"
        viewBox="0 0 24 24"
      >
        <path d="${EXIT_ICON}"></path>
      </svg>
    `;
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      this.setMode('cleanMode', false);
    });

    document.body.append(button);
    this.exitButton = button;
  }

  private mountButtons() {
    if (this.stopped || !this.config) {
      return;
    }

    const rightControls = document.querySelector<HTMLElement>(
      RIGHT_CONTROLS_SELECTOR,
    );
    const anchor = this.findAnchor(rightControls);
    if (!rightControls || !anchor) {
      return;
    }

    this.cleanButton ??= this.createModeButton('clean');
    this.karaokeButton ??= this.createModeButton('karaoke');

    if (this.karaokeButton.nextElementSibling !== anchor) {
      rightControls.insertBefore(this.karaokeButton, anchor);
    }
    if (this.cleanButton.nextElementSibling !== this.karaokeButton) {
      rightControls.insertBefore(this.cleanButton, this.karaokeButton);
    }

    this.updateModeButton(this.cleanButton, 'clean', this.config.cleanMode);
    this.updateModeButton(
      this.karaokeButton,
      'karaoke',
      this.config.karaokeMode,
    );
  }

  private findAnchor(rightControls: HTMLElement | null): HTMLElement | null {
    if (!rightControls) {
      return null;
    }

    const videoToggle = document.querySelector<HTMLElement>(
      `#${VIDEO_BACKGROUND_TOGGLE_ID}`,
    );
    if (videoToggle && rightControls.contains(videoToggle)) {
      return videoToggle;
    }

    const volume = rightControls.querySelector<HTMLElement>(
      VOLUME_BUTTON_SELECTOR,
    );
    if (volume) {
      return volume;
    }

    const firstChild = rightControls.firstElementChild;
    if (
      firstChild instanceof HTMLElement &&
      firstChild !== this.cleanButton &&
      firstChild !== this.karaokeButton
    ) {
      return firstChild;
    }

    return null;
  }

  private createModeButton(kind: ModeKind): HTMLElement {
    // A real <button>: `yt-icon-button` has no internal button here, so Enter
    // and Space never activate it and the app's shortcuts swallow the keys
    const button = document.createElement('button');
    button.type = 'button';
    button.id = kind === 'clean' ? CLEAN_BUTTON_ID : KARAOKE_BUTTON_ID;
    button.className =
      'ytmd-player-modes-toggle style-scope ytmusic-player-bar';
    button.setAttribute('aria-pressed', 'false');
    button.innerHTML = iconMarkup(kind === 'clean' ? CLEAN_ICON : KARAOKE_ICON);

    button.addEventListener('click', (event) => {
      event.stopPropagation();
      this.toggleMode(kind);
    });

    return button;
  }

  private toggleMode(kind: ModeKind) {
    const config = this.config;
    if (!config) {
      return;
    }

    if (kind === 'clean') {
      this.setMode('cleanMode', !config.cleanMode);
      return;
    }

    this.setMode('karaokeMode', !config.karaokeMode);
  }

  private setMode(key: ModeKey, value: boolean) {
    const config = this.config;
    if (!config || config[key] === value) {
      return;
    }

    this.config = { ...config, [key]: value };
    this.applyConfig();

    const patch =
      key === 'cleanMode' ? { cleanMode: value } : { karaokeMode: value };
    Promise.resolve(this.setConfig?.(patch)).catch((error: unknown) => {
      console.error('[player-modes] failed to save the mode state', error);
    });
  }
}

export default new PlayerModesRenderer();
