import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { defineConfig, withFilter } from 'vite';
import viteResolve from 'vite-plugin-resolve';
import solid from 'vite-plugin-solid';
import { i18nImporter } from '../vite-plugins/i18n-importer.mjs';
import { pluginVirtualModuleGenerator } from '../vite-plugins/plugin-importer.mjs';
import pluginLoader from '../vite-plugins/plugin-loader.mjs';

function readShim(file: string) {
  return readFileSync(resolve('android/shims', file), 'utf8');
}

const NODE_BUILTIN_RE =
  /^(?:node:)?(fs|fs\/promises|path|crypto|util|util\/types|url|vm|os|events|stream|stream\/web|buffer|http|https|net|tls|zlib|child_process|module|worker_threads|assert|tty|readline|string_decoder|querystring|perf_hooks|constants|dns|dgram|inspector|v8|async_hooks|process)$/;

function androidBackendStubs() {
  const nodePrefix = '\0pear-node-stub:';
  const modPrefix = '\0pear-mod-stub:';
  return {
    name: 'pear-android-backend-stubs',
    enforce: 'pre' as const,
    resolveId(id: string, importer?: string) {
      if (NODE_BUILTIN_RE.test(id)) return nodePrefix + id;
      const norm = id.replace(/\\/g, '/');
      if (norm === '@/config' || norm.endsWith('/src/config') || norm.endsWith('/src/config/index.ts')) {
        return modPrefix + 'config';
      }
      if (norm === '@/providers/song-info' || norm.endsWith('/src/providers/song-info.ts')) {
        return modPrefix + 'song-info';
      }
      if (norm.endsWith('/plugins/downloader/main') || (importer?.includes('/plugins/downloader/') && norm === './main')) {
        return modPrefix + 'downloader-main';
      }
      if (norm.endsWith('/plugins/notifications/main') || (importer?.includes('/plugins/notifications/') && norm === './main')) {
        return modPrefix + 'notifications-main';
      }
      if (norm.endsWith('/plugins/notifications/utils') || (importer?.includes('/plugins/notifications/') && norm === './utils')) {
        return modPrefix + 'notifications-utils';
      }
      if (norm.endsWith('/plugins/scrobbler/main') || (importer?.includes('/plugins/scrobbler/') && norm === './main')) {
        return modPrefix + 'scrobbler-main';
      }
      if (norm.endsWith('/plugins/discord/main') || (importer?.includes('/plugins/discord/') && norm === './main')) {
        return modPrefix + 'discord-main';
      }
      if (norm.endsWith('/plugins/picture-in-picture/main') || (importer?.includes('/plugins/picture-in-picture/') && norm === './main')) {
        return modPrefix + 'pip-main';
      }
      if (norm.endsWith('/plugins/shortcuts/main') || (importer?.includes('/plugins/shortcuts/') && norm === './main')) {
        return modPrefix + 'shortcuts-main';
      }
      if (norm.endsWith('/plugins/in-app-menu/main') || (importer?.includes('/plugins/in-app-menu/') && norm === './main')) {
        return modPrefix + 'in-app-menu-main';
      }
      if (norm.endsWith('/plugins/api-server/backend') || (importer?.includes('/plugins/api-server/') && norm === './backend')) {
        return modPrefix + 'api-server-backend';
      }
      if (norm.endsWith('/plugins/auth-proxy-adapter/backend') || (importer?.includes('/plugins/auth-proxy-adapter/') && norm === './backend')) {
        return modPrefix + 'auth-proxy-backend';
      }
      if (norm.endsWith('/plugins/utils/main/fetch') || norm.endsWith('@/plugins/utils/main')) {
        return modPrefix + 'utils-main';
      }
      if (norm === 'chamdom' || norm === 'electron-store' || norm === 'conf' || norm === 'node-id3') {
        return modPrefix + 'empty';
      }
      return null;
    },
    load(id: string) {
      if (id.startsWith(modPrefix)) {
        const key = id.slice(modPrefix.length);
        if (key === 'config') {
          return `
            export const get = (k) => window.mainConfig.get(k);
            export const set = (k, v) => window.mainConfig.set(k, v);
            export const setMenuOption = (k, v) => window.mainConfig.setMenuOption(k, v);
            export const edit = (k, v) => window.mainConfig.edit(k, v);
            export const plugins = new Proxy({}, { get: (_, prop) => (...args) => window.mainConfig.plugins[prop]?.(...args) });
            export const defaults = {};
            export default { get, set, setMenuOption, edit, plugins, defaults };
          `;
        }
        if (key === 'utils-main') {
          return `
            export const getNetFetchAsFetch = () => (...args) => globalThis.fetch(...args);
            export const netFetch = (...args) => globalThis.fetch(...args);
            export const getSongInfo = () => window.__pearLastSongInfo ?? null;
            export default { getNetFetchAsFetch, netFetch, getSongInfo };
          `;
        }
        if (key === 'downloader-main') {
          return `
            export const onMainLoad = () => {};
            export const onConfigChange = () => {};
            export const downloadSong = () => window.ipcRenderer.invoke('download-song');
            export const downloadPlaylist = () => window.ipcRenderer.invoke('download-playlist-request');
            export default { onMainLoad, onConfigChange, downloadSong, downloadPlaylist };
          `;
        }
        if (key === 'scrobbler-main') {
          return `
            export const onMainLoad = () => {};
            export const onConfigChange = () => {};
            export const backend = {
              toggleScrobblers: () => {},
              init: () => {},
              register: () => {},
              unregister: () => {},
            };
            export default { onMainLoad, onConfigChange, backend };
          `;
        }
        if (key === 'notifications-main' || key === 'notifications-utils' || key === 'discord-main' || key === 'pip-main' || key === 'shortcuts-main' || key === 'in-app-menu-main' || key === 'api-server-backend' || key === 'auth-proxy-backend' || key === 'song-info') {
          return `
            export const onMainLoad = () => {};
            export const onConfigChange = () => {};
            export const backend = () => {};
            export const registerCallback = () => {};
            export const unregisterCallback = () => {};
            export const getSongInfo = () => window.__pearLastSongInfo ?? null;
            export const SongInfoEvent = { VideoSrcChanged: 'video-src-changed', TimeChanged: 'time-changed', PlayOrPaused: 'play-or-paused' };
            export const ToastStyles = { logo: 1, bottom_left_crop: 2, default: 3 };
            export const urgencyLevels = [{ name: 'low', value: 'low' }, { name: 'normal', value: 'normal' }, { name: 'critical', value: 'critical' }];
            export const snakeToCamel = (s = '') => String(s).replace(/[_-](\\w)/g, (_, c) => c.toUpperCase());
            export const discordService = { connect: () => {}, disconnect: () => {}, isConnected: () => false, registerRefreshOnce: () => {}, clearActivity: () => {}, updateActivity: () => {} };
            export const notify = (t, b) => window.PearAndroidBridge?.notify?.(String(t || ''), String(b || ''));
            export const defaultConfig = {};
            export default { onMainLoad, onConfigChange, backend, registerCallback, unregisterCallback, getSongInfo, SongInfoEvent, notify, discordService };
          `;
        }
        return `
          export class Store {
            get(k) { return window.mainConfig?.get(k); }
            set(k, v) { window.mainConfig?.set(k, v); }
            delete() {}
            has(k) { return window.mainConfig?.get(k) !== undefined; }
          }
          export default Store;
        `;
      }

      if (!id.startsWith(nodePrefix)) return null;
      const mod = id.slice(nodePrefix.length).replace(/^node:/, '');
      if (mod === 'path') {
        return `
          export const join = (...a) => a.filter(Boolean).join('/').replace(/\\/+/g, '/');
          export const resolve = (...a) => join(...a);
          export const dirname = (p = '') => String(p).replace(/\\/[^/]*$/, '') || '/';
          export const basename = (p = '', ext = '') => { const b = String(p).split('/').pop() || ''; return ext && b.endsWith(ext) ? b.slice(0, -ext.length) : b; };
          export const extname = (p = '') => { const b = basename(p); const i = b.lastIndexOf('.'); return i > 0 ? b.slice(i) : ''; };
          export const normalize = (p = '') => String(p);
          export const sep = '/';
          export default { join, resolve, dirname, basename, extname, normalize, sep };
        `;
      }
      if (mod === 'util') {
        return `
          export const promisify = (fn) => (...args) => Promise.resolve(typeof fn === 'function' ? fn(...args) : undefined);
          export const inspect = (v) => String(v);
          export const deprecate = (fn) => fn;
          export const inherits = () => {};
          export const types = { isPromise: (v) => Boolean(v && typeof v.then === 'function'), isNativeError: (v) => v instanceof Error };
          export default { promisify, inspect, deprecate, inherits, types };
        `;
      }
      if (mod === 'util/types') {
        return `
          export const isPromise = (v) => Boolean(v && typeof v.then === 'function');
          export const isNativeError = (v) => v instanceof Error;
          export default { isPromise, isNativeError };
        `;
      }
      if (mod === 'fs' || mod === 'fs/promises') {
        return `
          const noop = () => undefined;
          export const existsSync = () => false;
          export const readFileSync = () => '';
          export const writeFileSync = noop;
          export const mkdirSync = noop;
          export const renameSync = noop;
          export const rmSync = noop;
          export const unlinkSync = noop;
          export const realpathSync = (p) => String(p ?? '');
          export const lstatSync = () => ({ isFile: () => false, isDirectory: () => false, isSymbolicLink: () => false });
          export const statSync = lstatSync;
          export const readdirSync = () => [];
          export const readFile = async () => '';
          export const writeFile = async () => {};
          export const mkdir = async () => {};
          export const promises = { readFile, writeFile, mkdir };
          export default { existsSync, readFileSync, writeFileSync, mkdirSync, renameSync, rmSync, unlinkSync, realpathSync, lstatSync, statSync, readdirSync, readFile, writeFile, mkdir, promises };
        `;
      }
      if (mod === 'buffer') {
        return `
          export const Blob = globalThis.Blob;
          export const Buffer = globalThis.Buffer ?? { from: (x) => x, isBuffer: () => false, alloc: (n) => new Uint8Array(n) };
          export default { Blob, Buffer };
        `;
      }
      if (mod === 'process') {
        return `
          export const env = {};
          export const platform = 'android';
          export const arch = 'arm64';
          export const cwd = () => '/';
          export const versions = {};
          export default { env, platform, arch, cwd, versions };
        `;
      }
      if (mod === 'events') {
        return `
          export class EventEmitter { on() { return this; } off() { return this; } emit() { return false; } once() { return this; } removeListener() { return this; } removeAllListeners() { return this; } }
          export default EventEmitter;
        `;
      }
      if (mod === 'crypto') {
        return `
          export const createHash = () => ({ update() { return this; }, digest() { return ''; } });
          export const randomBytes = (n = 16) => new Uint8Array(n);
          export const randomUUID = () => globalThis.crypto?.randomUUID?.() ?? String(Date.now());
          export default { createHash, randomBytes, randomUUID };
        `;
      }
      return `
        const noop = () => undefined;
        const stub = new Proxy({}, { get: () => noop });
        export const URL = globalThis.URL;
        export const URLSearchParams = globalThis.URLSearchParams;
        export const ReadableStream = globalThis.ReadableStream;
        export const WritableStream = globalThis.WritableStream;
        export const TransformStream = globalThis.TransformStream;
        export const homedir = () => '';
        export const tmpdir = () => '/tmp';
        export const platform = () => 'android';
        export const arch = () => 'arm64';
        export const fileURLToPath = (u) => String(u ?? '');
        export const pathToFileURL = (p) => new globalThis.URL('file://' + String(p ?? ''));
        export default stub;
      `;
    },
  };
}

export default defineConfig({
  plugins: [
    androidBackendStubs(),
    pluginLoader('renderer', true, true),
    viteResolve({
      'virtual:i18n': i18nImporter(),
      'virtual:plugins': pluginVirtualModuleGenerator('renderer'),
      electron: readShim('electron.js'),
      'custom-electron-prompt': readShim('custom-electron-prompt.js'),
      'electron-is': readShim('electron-is.js'),
    }),
    withFilter(solid(), { load: { id: [/\.(tsx|jsx)$/] } }),
  ],
  publicDir: false,
  resolve: {
    alias: {
      '@': resolve('src'),
      '@assets': resolve('assets'),
    },
  },
  build: {
    target: 'chrome120',
    lib: {
      entry: resolve('android/main.js'),
      formats: ['iife'],
      name: 'PearAndroid',
      fileName: () => 'pear.js',
      cssFileName: 'pear',
    },
    outDir: resolve('pear-android/app/src/main/assets/desktop'),
    emptyOutDir: true,
  },
});
