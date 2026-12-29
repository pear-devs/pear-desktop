export const shell = {
  openExternal: async (url) => {
    try {
      window.open(url, '_blank', 'noopener,noreferrer');
    } catch {
      window.location.href = url;
    }
  },
  openPath: async () => '',
  showItemInFolder: () => {},
};

export const app = {
  getVersion: () => '3.12.1',
  getName: () => 'Pear Desktop',
  getPath: () => '',
  isPackaged: true,
  relaunch: () => window.reload?.(),
  exit: () => {},
  quit: () => {},
};

export const dialog = {
  showMessageBox: async (_win, options) => {
    const msg = typeof options === 'object' ? (options.message || options.title || '') : String(options || '');
    if (window.__pearToast) window.__pearToast(msg);
    else console.log('[PearAndroid dialog]', msg);
    return { response: 0, checkboxChecked: false };
  },
  showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
  showSaveDialog: async () => ({ canceled: true, filePath: undefined }),
  showErrorBox: (title, content) => {
    console.error('[PearAndroid error]', title, content);
    window.__pearToast?.(`${title}: ${content}`);
  },
};

export const clipboard = {
  writeText: async (text) => {
    try {
      await navigator.clipboard?.writeText(String(text));
    } catch {}
  },
  readText: async () => {
    try {
      return (await navigator.clipboard?.readText()) ?? '';
    } catch {
      return '';
    }
  },
};

export const nativeTheme = {
  shouldUseDarkColors: true,
  themeSource: 'dark',
  on: () => {},
  off: () => {},
};

export const screen = {
  getPrimaryDisplay: () => ({
    workAreaSize: { width: window.innerWidth, height: window.innerHeight },
    size: { width: window.innerWidth, height: window.innerHeight },
  }),
};

export const BrowserWindow = class {};
export const ipcMain = { handle: () => {}, on: () => {}, removeHandler: () => {} };
export const ipcRenderer = window.ipcRenderer;
export const session = { defaultSession: {} };
export const Menu = { buildFromTemplate: (t) => t, setApplicationMenu: () => {} };
export const nativeImage = {
  createFromPath: () => ({ isEmpty: () => true, toDataURL: () => '' }),
  createFromBuffer: () => ({ isEmpty: () => true, toDataURL: () => '' }),
  createFromDataURL: () => ({ isEmpty: () => true, toDataURL: () => '' }),
  createEmpty: () => ({ isEmpty: () => true, toDataURL: () => '' }),
};

export const net = {
  fetch: (...args) => globalThis.fetch(...args),
  request: () => ({ on: () => {}, write: () => {}, end: () => {}, abort: () => {} }),
};

export const Notification = class {
  constructor(opts = {}) {
    this.opts = opts;
  }
  show() {
    window.PearAndroidBridge?.notify?.(String(this.opts.title || 'Pear Desktop'), String(this.opts.body || ''));
  }
};

export default {
  shell,
  app,
  dialog,
  clipboard,
  nativeTheme,
  screen,
  BrowserWindow,
  ipcMain,
  ipcRenderer,
  session,
  Menu,
  nativeImage,
  net,
  Notification,
};
