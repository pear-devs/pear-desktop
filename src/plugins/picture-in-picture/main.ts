import { app, screen } from 'electron';

import type { PictureInPicturePluginConfig } from './index';
import type { BackendContext } from '@/types/contexts';

let config: PictureInPicturePluginConfig;

// The mini player borrows the fullscreen player page. Narrower than 325px the
// player bar buttons overlap, and above a 615px wide page YouTube Music
// switches the player bar back to its desktop layout (buttons overlap and the
// "exit" button is hidden again).
const PIP_MIN_SIDE = 325;
const PIP_MAX_SIDE = 614;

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
  // true while this plugin moves/resizes the window itself
  let isSettingBounds = false;
  // last page width the mini player was fitted to
  let lastSide = 0;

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
      originalMinimumSize = window.getMinimumSize();
      originalMaximumSize = window.getMaximumSize();
      window.setMinimumSize(PIP_MIN_SIDE, PIP_MIN_SIDE);
      window.setMaximumSize(PIP_MAX_SIDE, PIP_MAX_SIDE);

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
      window.setMinimumSize(originalMinimumSize[0], originalMinimumSize[1]);
      window.setMaximumSize(originalMaximumSize[0], originalMaximumSize[1]);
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
    isSettingBounds = true;
    window.setPosition(x, y);
    window.setSize(w, h);
    isSettingBounds = false;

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
  const fitMiniPlayer = async (afterUserResize: boolean) => {
    if (!isInPiP) return;
    isSettingBounds = true;
    try {
      let [pageWidth, pageHeight, hasVideo] = await getPage();
      const workArea = screen.getDisplayMatching(window.getBounds()).workArea;

      if (!hasVideo) {
        let side = Math.max(pageWidth, pageHeight);
        if (afterUserResize && lastSide) {
          // follow the side the user changed the most
          side =
            Math.abs(pageWidth - lastSide) >= Math.abs(pageHeight - lastSide)
              ? pageWidth
              : pageHeight;
        }
        side = Math.max(
          PIP_MIN_SIDE,
          Math.min(side, PIP_MAX_SIDE, workArea.width, workArea.height),
        );

        for (let i = 0; i < 3 && isInPiP; i++) {
          const dw = side - pageWidth;
          const dh = side - pageHeight;
          if (!dw && !dh) break;
          const [width, height] = window.getSize();
          window.setSize(width + dw, height + dh);
          await delay(150);
          [pageWidth, pageHeight] = await getPage();
        }
        lastSide = pageWidth;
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
        window.setPosition(x, y);
      }
    } catch {
      // the page may be reloading; keep the window as it is
    } finally {
      isSettingBounds = false;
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

  // When the user finishes resizing, make it square again and save the result.
  window.on('resized', async () => {
    if (!isInPiP || isSettingBounds) return;
    await fitMiniPlayer(true);
    if (isInPiP) {
      const [width, height] = window.getSize();
      const [x, y] = window.getPosition();
      setConfig({ 'pip-size': [width, height], 'pip-position': [x, y] });
    }
  });

  window.on('resize', () => {
    if (isInPiP && !isSettingBounds) {
      const [width, height] = window.getSize();
      setConfig({ 'pip-size': [width, height] });
    }
  });
};

export const onConfigChange = (newConfig: PictureInPicturePluginConfig) => {
  config = newConfig;
};
