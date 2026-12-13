import { app, screen } from 'electron';

import type { PictureInPicturePluginConfig } from './index';
import type { BackendContext } from '@/types/contexts';

let config: PictureInPicturePluginConfig;

// The mini player borrows the fullscreen player page. Narrower than 325px
// (page CSS pixels) the player bar buttons overlap, and above a 615px wide page
// YouTube Music switches the player bar back to its desktop layout (buttons
// overlap and the "exit" button is hidden again).
const PIP_MIN_SIDE = 325;
const PIP_MAX_SIDE = 614;
// Linux has no `resized` event: treat a pause in resizing as its end.
const RESIZE_SETTLE_MS = 300;

const delay = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

export const onMainLoad = async ({
  window,
  getConfig,
  setConfig,
  ipc: { send, on },
}: BackendContext<PictureInPicturePluginConfig>) => {
  let isInPiP = false;
  let originalPosition: number[];
  let originalSize: number[];
  let originalFullScreen: boolean;
  let originalMaximized: boolean;
  let originalMinimumSize: number[];
  let originalMaximumSize: number[];
  // true while this plugin moves/resizes the window itself (synchronous calls)
  let isSettingBounds = false;
  // true while fitMiniPlayer runs (it awaits between its own resizes)
  let isFitting = false;
  // last side the mini player was fitted to, in window units
  let lastSide = 0;
  let resizeSettleTimer: ReturnType<typeof setTimeout> | undefined;

  const setBoundsSilently = <T>(apply: () => T): T => {
    isSettingBounds = true;
    try {
      return apply();
    } finally {
      isSettingBounds = false;
    }
  };

  // Size limits of the mini player in window units (DIP): the page limits
  // scaled by the zoom factor, capped by the work area on small displays.
  const applyLimits = () => {
    const zoom = window.webContents.getZoomFactor();
    const area = screen.getDisplayMatching(window.getBounds()).workArea;
    const max = Math.min(
      Math.floor(PIP_MAX_SIDE * zoom),
      area.width,
      area.height,
    );
    const min = Math.min(Math.ceil(PIP_MIN_SIDE * zoom), max);
    window.setMinimumSize(min, min);
    window.setMaximumSize(max, max);
    return { zoom, min, max };
  };

  const pipPosition = () =>
    (config.savePosition && config['pip-position']) || [10, 10];
  const pipSize = () => (config.saveSize && config['pip-size']) || [450, 275];

  const togglePiP = () => {
    isInPiP = !isInPiP;
    setConfig({ isInPiP });

    if (isInPiP) {
      originalFullScreen = window.isFullScreen();
      if (originalFullScreen) {
        window.setFullScreen(false);
      }

      originalMaximized = window.isMaximized();
      if (originalMaximized) {
        window.unmaximize();
      }

      originalPosition = window.getPosition();
      originalSize = window.getSize();
      // the size limits are applied by fitMiniPlayer, once the page is in
      // fullscreen: shrinking the window before that switches the page to its
      // narrow layout, which has no fullscreen button to enter the mini player
      originalMinimumSize = window.getMinimumSize();
      originalMaximumSize = window.getMaximumSize();

      window.webContents.addListener('before-input-event', blockShortcutsInPiP);

      window.setMaximizable(false);
      window.setFullScreenable(false);

      send('peard:pip-toggle', true);

      app.dock?.hide();
      window.setVisibleOnAllWorkspaces(true, {
        visibleOnFullScreen: true,
      });
      app.dock?.show();
      if (config.alwaysOnTop) {
        window.setAlwaysOnTop(true, 'screen-saver', 1);
      }
    } else {
      clearTimeout(resizeSettleTimer);
      setBoundsSilently(() => {
        window.setMinimumSize(originalMinimumSize[0], originalMinimumSize[1]);
        window.setMaximumSize(originalMaximumSize[0], originalMaximumSize[1]);
      });
      window.webContents.removeListener(
        'before-input-event',
        blockShortcutsInPiP,
      );
      window.setMaximizable(true);
      window.setFullScreenable(true);

      send('peard:pip-toggle', false);

      window.setVisibleOnAllWorkspaces(false);
      window.setAlwaysOnTop(false);

      if (originalFullScreen) {
        window.setFullScreen(true);
      }

      if (originalMaximized) {
        window.maximize();
      }
    }

    const [x, y] = isInPiP ? pipPosition() : originalPosition;
    const [w, h] = isInPiP ? pipSize() : originalSize;
    setBoundsSilently(() => {
      window.setPosition(x, y);
      window.setSize(w, h);
    });

    window.setWindowButtonVisibility?.(!isInPiP);

    if (isInPiP) {
      setTimeout(() => fitMiniPlayer(false), 150);
    }
  };

  const getPage = () =>
    window.webContents.executeJavaScript(
      `(() => {
        const video = document.querySelector('video');
        return [innerWidth, innerHeight, !!video?.videoWidth];
      })()`,
    ) as Promise<[number, number, boolean]>;

  // Songs without a video show the square album art: make the page square
  // (the cover is cut or gets side bars otherwise), within the size limits and
  // the screen, and keep the whole window on the screen. The page size is
  // measured because the content size of this frameless window does not match
  // it, and a few passes are needed for rounding at fractional scaling.
  // Only the plugin's own resizes are not saved; a move by the user while this
  // waits is saved as usual.
  const fitMiniPlayer = async (afterUserResize: boolean) => {
    if (!isInPiP || isFitting) return;
    isFitting = true;
    try {
      const { zoom, min, max } = setBoundsSilently(applyLimits);
      let [pageWidth, pageHeight, hasVideo] = await getPage();
      // right after the window was resized the page can still report the old
      // size: wait until it roughly matches the window
      for (let i = 0; i < 10; i++) {
        const [contentWidth, contentHeight] = window.getContentSize();
        if (
          Math.abs((pageWidth * zoom) - contentWidth) < 20 &&
          Math.abs((pageHeight * zoom) - contentHeight) < 20
        ) {
          break;
        }
        await delay(50);
        [pageWidth, pageHeight, hasVideo] = await getPage();
      }

      if (!hasVideo) {
        // the page reports CSS pixels, the window uses DIPs
        let width = pageWidth * zoom;
        let height = pageHeight * zoom;
        let side = Math.max(width, height);
        if (afterUserResize && lastSide) {
          // follow the side the user changed the most
          side =
            Math.abs(width - lastSide) >= Math.abs(height - lastSide)
              ? width
              : height;
        }
        side = Math.max(min, Math.min(side, max));

        for (let i = 0; i < 3 && isInPiP; i++) {
          const dw = Math.round(side - width);
          const dh = Math.round(side - height);
          if (!dw && !dh) break;
          const [windowWidth, windowHeight] = window.getSize();
          setBoundsSilently(() =>
            window.setSize(windowWidth + dw, windowHeight + dh),
          );
          await delay(150);
          [pageWidth, pageHeight] = await getPage();
          width = pageWidth * zoom;
          height = pageHeight * zoom;
        }
        lastSide = width;
      }

      if (!isInPiP) return;
      const bounds = window.getBounds();
      const area = screen.getDisplayMatching(bounds).workArea;
      const x = Math.max(
        area.x,
        Math.min(bounds.x, area.x + area.width - bounds.width),
      );
      const y = Math.max(
        area.y,
        Math.min(bounds.y, area.y + area.height - bounds.height),
      );
      if (x !== bounds.x || y !== bounds.y) {
        setBoundsSilently(() => window.setPosition(x, y));
      }
    } catch {
      // the page may be reloading; keep the window as it is
    } finally {
      isFitting = false;
    }
  };

  // After a resize by the user, make it square again and save the result.
  const onUserResizeEnd = async () => {
    if (!isInPiP || isFitting) return;
    await fitMiniPlayer(true);
    if (isInPiP) {
      const [width, height] = window.getSize();
      const [x, y] = window.getPosition();
      setConfig({ 'pip-size': [width, height], 'pip-position': [x, y] });
    }
  };

  const blockShortcutsInPiP = (
    event: Electron.Event,
    input: Electron.Input,
  ) => {
    const key = input.key.toLowerCase();

    if (key === 'f') {
      event.preventDefault();
    } else if (key === 'escape') {
      togglePiP();
      event.preventDefault();
    }
  };

  config ??= await getConfig();
  setConfig({ isInPiP });
  on('plugin:toggle-picture-in-picture', () => {
    togglePiP();
  });

  // Save only what the user does while the app window itself is the mini
  // player. `isInPiP` is the live state of this run: `config.isInPiP` was read
  // once at startup (stale after a crash while in PiP) and `useNativePiP` only
  // decides how videos are shown, the window still shrinks for songs without a
  // video. Bounds set by this plugin are skipped: the size reported back is
  // rounded at fractional scaling, so saving it grew the window on every open.
  window.on('move', () => {
    if (isInPiP && !isSettingBounds) {
      const [x, y] = window.getPosition();
      setConfig({ 'pip-position': [x, y] });
    }
  });

  // `resized` (end of a resize by the user) exists on macOS and Windows only
  window.on('resized', onUserResizeEnd);

  window.on('resize', () => {
    if (isInPiP && !isSettingBounds) {
      const [width, height] = window.getSize();
      setConfig({ 'pip-size': [width, height] });
      if (process.platform === 'linux') {
        clearTimeout(resizeSettleTimer);
        resizeSettleTimer = setTimeout(onUserResizeEnd, RESIZE_SETTLE_MS);
      }
    }
  });
};

export const onConfigChange = (newConfig: PictureInPicturePluginConfig) => {
  config = newConfig;
};
