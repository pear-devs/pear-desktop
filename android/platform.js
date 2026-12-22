import { deepmergeCustom } from 'deepmerge-ts';

const mergeConfig = deepmergeCustom({ mergeArrays: false });

const DEFAULT_CONFIG = {
  options: {
    language: 'en',
    startingPage: '',
    removeUpgradeButton: false,
    likeButtons: '',
    swapLikeButtonsOrder: false,
    hideVideoPlayer: false,
  },
  plugins: {},
};

const DESKTOP_ONLY_PLUGINS = new Set([
  'amuse',
  'auth-proxy-adapter',
  'custom-output-device',
  'discord',
  'in-app-menu',
  'touchbar',
]);

const ANDROID_PORTED_PLUGINS = new Set([
  'api-server',
  'crossfade',
  'do-not-track',
  'downloader',
  'lumiastream',
  'music-together',
  'notifications',
  'picture-in-picture',
  'scrobbler',
  'shortcuts',
  'sponsorblock',
  'taskbar-mediacontrol',
  'tuna-obs',
]);

let pluginDefs = {};
let pluginStubs = {};
let getLoadedPluginsFn = () => ({});
let configState = structuredClone(DEFAULT_CONFIG);
let lastSongInfo = null;
let lastNotifiedVideoId = '';
let lastScrobbledVideoId = '';
let trackEndedPendingRestart = false;
let lastMediaSignature = '';
let lastSponsorBlockVideoId = '';
let modalOpen = false;
let settingsOverlay = null;
let styleInjected = false;
const expandedPlugins = new Set();

const listeners = new Map();
const ipcHandlers = new Map();
const syncHandlers = new Map();

function getBridge() {
  return window.PearAndroidBridge ?? null;
}

function getByPath(obj, path) {
  if (!path) return obj;
  const parts = String(path).split('.');
  let current = obj;
  for (const part of parts) {
    if (current == null || typeof current !== 'object') return undefined;
    current = current[part];
  }
  return current;
}

function setByPath(obj, path, value) {
  const parts = String(path).split('.');
  let current = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i];
    if (current[part] == null || typeof current[part] !== 'object') {
      current[part] = {};
    }
    current = current[part];
  }
  current[parts[parts.length - 1]] = value;
}

function loadConfig() {
  try {
    const bridge = getBridge();
    const raw = bridge?.getConfigJson?.() ?? localStorage.getItem('pear-android-config');
    if (raw) {
      const parsed = JSON.parse(raw);
      configState = mergeConfig(DEFAULT_CONFIG, parsed);
    }
  } catch (err) {
    console.error('[PearAndroid] Failed to load config:', err);
    configState = structuredClone(DEFAULT_CONFIG);
  }
  if (!configState.options || typeof configState.options !== 'object') {
    configState.options = { ...DEFAULT_CONFIG.options };
  }
  if (!configState.plugins || typeof configState.plugins !== 'object') {
    configState.plugins = {};
  }
  if (!configState.options.language) {
    configState.options.language = navigator.language?.startsWith('fr') ? 'fr' : 'en';
  }
}

function saveConfig() {
  const json = JSON.stringify(configState);
  try {
    const bridge = getBridge();
    if (bridge?.saveConfigJson) {
      bridge.saveConfigJson(json);
    } else {
      localStorage.setItem('pear-android-config', json);
    }
  } catch (err) {
    console.error('[PearAndroid] Failed to save config:', err);
  }
}

function getMergedPluginConfig(id) {
  const defaults = pluginStubs[id]?.config ?? pluginDefs[id]?.config ?? { enabled: false };
  const saved = configState.plugins[id] ?? {};
  return mergeConfig(defaults, saved);
}

function syncNativePluginStates(changedId = null) {
  const bridge = getBridge();
  if (!bridge) return;

  if (!changedId || changedId === 'do-not-track') {
    const dnt = getMergedPluginConfig('do-not-track');
    const enabled = Boolean(dnt?.enabled);
    bridge.setDoNotTrack?.(enabled);
    setAndroidAdBlockerEnabled(enabled);
  }
  if (!changedId || changedId === 'api-server') {
    const api = getMergedPluginConfig('api-server');
    const hasSuppliedPort =
      api?.port !== undefined &&
      api?.port !== null &&
      String(api.port).trim() !== '';
    const rawPort = Number(api?.port);
    const port =
      Number.isInteger(rawPort) && rawPort >= 1024 && rawPort <= 65535
        ? rawPort
        : 26538;
    const enabled = Boolean(api?.enabled);
    if (enabled && hasSuppliedPort && port !== rawPort) {
      showToast?.(`API Android : port hors plage (1024–65535), utilisation de ${port}.`);
    }
    const host = String(api?.hostname || '127.0.0.1').trim();
    if (enabled && host && host !== '127.0.0.1' && host !== 'localhost') {
      showToast?.('API Android : écoute limitée à 127.0.0.1 (loopback uniquement).');
    }
    const strategy = api?.authStrategy;
    const requireAuth = strategy !== 'NONE';
    const token = requireAuth ? String(api?.authToken || api?.secret || '') : '';
    if (bridge.setApiServerWithAuth) {
      bridge.setApiServerWithAuth(enabled, port, token, requireAuth);
    } else {
      bridge.setApiServer?.(enabled, port);
    }
  }
}

function emitIpc(channel, ...args) {
  const list = listeners.get(channel);
  if (!list || list.length === 0) return;
  const event = { sender: window.ipcRenderer, channel };
  for (const entry of [...list]) {
    try {
      entry.wrapped(event, ...args);
    } catch (err) {
      console.error(`[PearAndroid] IPC listener error on "${channel}":`, err);
    }
  }
}

function emitLocal(channel, ...args) {
  emitIpc(channel, ...args);
}

function playerResponseToSongInfo(data) {
  const details = data?.videoDetails;
  if (!details || !details.videoId) return null;
  const thumbs = details.thumbnail?.thumbnails;
  const imageSrc =
    Array.isArray(thumbs) && thumbs.length > 0
      ? thumbs[thumbs.length - 1]?.url || ''
      : '';
  const video = document.querySelector('video');
  const songDuration = Number(details.lengthSeconds) || (Number.isFinite(video?.duration) ? video.duration : 0);
  const elapsedSeconds = Number.isFinite(video?.currentTime) ? video.currentTime : 0;
  return {
    videoId: String(details.videoId),
    title: String(details.title || ''),
    artist: String(details.author || ''),
    album: details.album ? String(details.album) : '',
    imageSrc,
    songDuration,
    elapsedSeconds,
    mediaType: details.musicVideoType ? String(details.musicVideoType) : '',
    isPaused: video ? video.paused : false,
    url: `https://music.youtube.com/watch?v=${encodeURIComponent(details.videoId)}`,
  };
}

function handleSendSideEffects(channel, args) {
  if (channel === 'peard:update-song-info') {
    const info = args[0];
    if (info && typeof info === 'object') {
      const prevVideoId = lastSongInfo?.videoId;
      lastSongInfo = { ...info };
      window.__pearLastSongInfo = lastSongInfo;
      pushMediaState();
      if (info.videoId && info.videoId !== lastSponsorBlockVideoId) {
        lastSponsorBlockVideoId = info.videoId;
        maybeFetchSponsorBlock(info.videoId);
      }
      if (info.videoId && info.videoId !== prevVideoId) {
        maybeSendSongNotification(info);
        maybeScrobbleListenBrainz(info, 'playing_now');
      }
      maybeForwardTunaObs(info);
      maybeForwardLumiaStream(info);
    }
    return;
  }
  if (channel === 'peard:video-src-changed') {
    const normalized = playerResponseToSongInfo(args[0]);
    if (normalized) {
      const prevVideoId = lastSongInfo?.videoId;
      lastSongInfo = { ...normalized };
      window.__pearLastSongInfo = lastSongInfo;
      emitLocal('peard:update-song-info', lastSongInfo);
      pushMediaState(true);
      if (normalized.videoId !== lastSponsorBlockVideoId) {
        lastSponsorBlockVideoId = normalized.videoId;
        maybeFetchSponsorBlock(normalized.videoId);
      }
      // Reset scrobble suppression for each new playthrough (including repeat-one)
      lastScrobbledVideoId = '';
      trackEndedPendingRestart = false;
      if (normalized.videoId !== prevVideoId) {
        maybeSendSongNotification(lastSongInfo);
        maybeScrobbleListenBrainz(lastSongInfo, 'playing_now');
      }
      maybeForwardTunaObs(lastSongInfo);
      maybeForwardLumiaStream(lastSongInfo);
    }
    return;
  }
  if (channel === 'peard:time-changed' && lastSongInfo) {
    const elapsed = Number(args[0]) || 0;
    const duration = Number(lastSongInfo.songDuration) || 0;
    lastSongInfo.elapsedSeconds = elapsed;
    if (trackEndedPendingRestart && elapsed <= 2) {
      // Genuine restart after track ended (cannot be triggered by late post-end progress or backward seeks)
      trackEndedPendingRestart = false;
      lastScrobbledVideoId = '';
    }
    if (
      lastSongInfo.videoId &&
      lastSongInfo.videoId !== lastScrobbledVideoId &&
      duration >= 30 &&
      (elapsed >= duration * 0.5 || elapsed >= 240)
    ) {
      lastScrobbledVideoId = lastSongInfo.videoId;
      maybeScrobbleListenBrainz(lastSongInfo, 'single');
    }
    return;
  }
  if (channel === 'peard:player-api-loaded') {
    getBridge()?.onPlayerReady?.();
    emitLocal('peard:setup-time-changed-listener');
    attachVideoMediaBridge();
    syncNativePluginStates();
    return;
  }
  if (channel === 'peard:reload') {
    window.reload();
    return;
  }
  if (channel === 'changeVolume' || channel === 'setVolume') {
    const volume = Number(args[0]);
    if (Number.isFinite(volume)) {
      emitLocal('peard:volume-changed', volume);
    }
    return;
  }
}

let adBlockerInstalled = false;
let adBlockerEnabled = false;
let adBlockerTimer = null;
let mutedByAdSkip = false;

function stripAdFields(data) {
  if (!data || typeof data !== 'object') return data;
  if ('adPlacements' in data) data.adPlacements = [];
  if ('playerAds' in data) data.playerAds = [];
  if ('adSlots' in data) data.adSlots = [];
  return data;
}

function setAndroidAdBlockerEnabled(enabled) {
  adBlockerEnabled = Boolean(enabled);

  // Cosmetic hiding of promo/ad banners
  const styleId = 'pear-android-dnt-css';
  let style = document.getElementById(styleId);
  if (adBlockerEnabled) {
    if (!style && (document.head || document.documentElement)) {
      style = document.createElement('style');
      style.id = styleId;
      style.textContent = `
        ytmusic-mealbar-promo-renderer,
        ytmusic-statement-banner-renderer,
        .ytp-ad-overlay-container,
        .ytp-ad-message-container,
        .video-ads,
        .ytp-ad-module,
        ytd-display-ad-renderer { display: none !important; }
      `;
      (document.head || document.documentElement).appendChild(style);
    }
  } else if (style) {
    style.remove();
  }

  if (!adBlockerEnabled && mutedByAdSkip) {
    const video = document.querySelector('#movie_player video');
    if (video) video.muted = false;
    mutedByAdSkip = false;
  }

  if (adBlockerEnabled && !adBlockerInstalled) {
    adBlockerInstalled = true;
    const origFetch = window.fetch;
    if (typeof origFetch === 'function') {
      window.fetch = async function (...args) {
        const resp = await origFetch.apply(this, args);
        if (!adBlockerEnabled) return resp;
        try {
          const url = typeof args[0] === 'string' ? args[0] : (args[0]?.url || '');
          if (url.includes('/youtubei/v1/player')) {
            const clone = resp.clone();
            const json = await clone.json();
            if (json && ('adPlacements' in json || 'playerAds' in json || 'adSlots' in json)) {
              stripAdFields(json);
              return new Response(JSON.stringify(json), {
                status: resp.status,
                statusText: resp.statusText,
                headers: resp.headers,
              });
            }
          }
        } catch {
          // ignore
        }
        return resp;
      };
    }
  }

  if (adBlockerEnabled && !adBlockerTimer) {
    adBlockerTimer = setInterval(() => {
      if (!adBlockerEnabled) return;
      const player = document.querySelector('#movie_player');
      if (!player) return;
      const video = player.querySelector('video');
      if (player.classList.contains('ad-showing') || player.classList.contains('ad-interrupting')) {
        const skipBtn = document.querySelector(
          '.ytp-skip-ad-button, .ytp-ad-skip-button, .ytp-ad-skip-button-modern',
        );
        if (skipBtn) {
          skipBtn.click();
          return;
        }
        if (video && Number.isFinite(video.duration) && video.duration > 0) {
          if (!video.muted) {
            mutedByAdSkip = true;
            video.muted = true;
          }
          video.currentTime = video.duration;
        }
      } else if (mutedByAdSkip && video) {
        mutedByAdSkip = false;
        video.muted = false;
      }
    }, 250);
  }
}

function maybeSendSongNotification(info) {
  const notifCfg = getMergedPluginConfig('notifications');
  if (!notifCfg?.enabled) return;
  if (!info.title || info.videoId === lastNotifiedVideoId) return;
  lastNotifiedVideoId = info.videoId || info.title;
  const bridge = getBridge();
  if (bridge?.notify) {
    bridge.notify(String(info.title), String(info.artist || 'YouTube Music'));
  }
}

async function maybeScrobbleListenBrainz(info, listenType) {
  const cfg = getMergedPluginConfig('scrobbler');
  if (!cfg?.enabled) return;
  const lb = cfg?.scrobblers?.listenbrainz;
  const token = lb?.token || cfg?.listenbrainzToken;
  if (!lb?.enabled || !token || !info?.title || !info?.artist) return;

  // Respect user's scrobbleOtherMedia preference (exclude non-music media when false)
  if (!cfg.scrobbleOtherMedia && info.mediaType) {
    const isMusic =
      info.mediaType === 'MUSIC_VIDEO_TYPE_ATV' ||
      info.mediaType === 'MUSIC_VIDEO_TYPE_OMV' ||
      info.mediaType === 'Audio' ||
      info.mediaType === 'OriginalMusicVideo';
    if (!isMusic) return;
  }

  const trackMetadata = {
    artist_name: String(info.artist),
    track_name: String(info.title),
    release_name: info.album ? String(info.album) : undefined,
  };
  const payload =
    listenType === 'playing_now'
      ? { listen_type: 'playing_now', payload: [{ track_metadata: trackMetadata }] }
      : {
          listen_type: 'single',
          payload: [
            {
              listened_at: Math.floor(Date.now() / 1000),
              track_metadata: trackMetadata,
            },
          ],
        };

  try {
    const apiRoot = (lb.apiRoot || 'https://api.listenbrainz.org/1/').replace(/\/+$/, '');
    const submitUrl = apiRoot.endsWith('/1')
      ? `${apiRoot}/submit-listens`
      : `${apiRoot}/1/submit-listens`;
    await fetch(submitUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Token ${token}`,
      },
      body: JSON.stringify(payload),
    });
  } catch (err) {
    console.warn('[PearAndroid] ListenBrainz scrobble error:', err);
  }
}

async function maybeForwardTunaObs(info) {
  const cfg = getMergedPluginConfig('tuna-obs');
  if (!cfg?.enabled || !info?.title) return;
  const endpoint = cfg?.endpoint || 'http://127.0.0.1:1608/';
  try {
    await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        data: {
          title: info.title,
          artists: info.artist ? [info.artist] : [],
          cover_url: info.imageSrc || '',
          status: info.isPaused ? 'stopped' : 'playing',
          progress: Math.round((Number(info.elapsedSeconds) || 0) * 1000),
          duration: Math.round((Number(info.songDuration) || 0) * 1000),
        },
        hostname: 'pear-android',
      }),
    });
  } catch {
    // Expected if no local Tuna server is listening
  }
}

async function maybeForwardLumiaStream(info) {
  const cfg = getMergedPluginConfig('lumiastream');
  if (!cfg?.enabled || !info?.title) return;
  const endpoint = cfg?.endpoint || 'http://127.0.0.1:39231/api/send';
  try {
    await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'pear-desktop',
        title: info.title,
        artist: info.artist || '',
        album: info.album || '',
        isPaused: Boolean(info.isPaused),
      }),
    });
  } catch {
    // Expected if no LumiaStream endpoint is reachable
  }
}

function pushMediaState(force = false) {
  const bridge = getBridge();
  if (!bridge?.updateMediaState) return;
  const video = document.querySelector('video');
  const title = lastSongInfo?.title || document.querySelector('.title.ytmusic-player-bar')?.textContent?.trim() || '';
  const artist = lastSongInfo?.artist || document.querySelector('.byline.ytmusic-player-bar')?.textContent?.trim() || '';
  const album = lastSongInfo?.album || '';
  const artwork = lastSongInfo?.imageSrc || document.querySelector('#song-image img, .image.ytmusic-player-bar')?.getAttribute('src') || '';
  const isPaused = video ? video.paused : Boolean(lastSongInfo?.isPaused);
  const duration = Number.isFinite(video?.duration) && video.duration > 0 ? video.duration : (Number(lastSongInfo?.songDuration) || 0);
  const position = Number.isFinite(video?.currentTime) ? video.currentTime : (Number(lastSongInfo?.elapsedSeconds) || 0);

  if (!title && !artist) return;

  const videoId = lastSongInfo?.videoId || '';
  const signature = `${videoId}|${title}|${artist}|${artwork}|${isPaused}|${Math.round(duration)}|${Math.floor(position)}`;
  if (!force && signature === lastMediaSignature) return;
  lastMediaSignature = signature;

  try {
    bridge.updateMediaState(
      JSON.stringify({
        videoId,
        title,
        artist,
        album,
        artwork,
        isPaused,
        duration: Math.round(duration * 1000),
        position: Math.round(position * 1000),
      }),
    );
  } catch (err) {
    console.error('[PearAndroid] updateMediaState error:', err);
  }
}

let mediaBridgeAttached = false;
function attachVideoMediaBridge() {
  if (mediaBridgeAttached) return;
  const video = document.querySelector('video');
  if (!video) return;
  mediaBridgeAttached = true;

  const sync = () => pushMediaState(true);
  video.addEventListener('play', sync, { passive: true });
  video.addEventListener('pause', sync, { passive: true });
  video.addEventListener('loadedmetadata', sync, { passive: true });
  video.addEventListener('emptied', () => {
    lastMediaSignature = '';
  }, { passive: true });
  video.addEventListener('ended', () => {
    // Wait for playback to actually restart near 0s before clearing scrobble suppression
    trackEndedPendingRestart = true;
  }, { passive: true });
  video.addEventListener('seeked', () => pushMediaState(true), { passive: true });
  setInterval(() => {
    if (!video.paused) pushMediaState(false);
  }, 4000);
}

async function maybeFetchSponsorBlock(videoId) {
  if (!videoId) return;
  const sbConfig = getMergedPluginConfig('sponsorblock');
  if (!sbConfig?.enabled) return;

  const apiURL = (sbConfig.apiURL || 'https://sponsor.ajay.app').replace(/\/+$/, '');
  const categories = Array.isArray(sbConfig.categories)
    ? sbConfig.categories
    : ['sponsor', 'intro', 'outro', 'interaction', 'selfpromo', 'music_offtopic'];

  const url = `${apiURL}/api/skipSegments?videoID=${encodeURIComponent(videoId)}&categories=${encodeURIComponent(JSON.stringify(categories))}`;
  try {
    const resp = await fetch(url, { method: 'GET' });
    if (resp.status !== 200) {
      if (videoId === lastSponsorBlockVideoId) emitLocal('sponsorblock-skip', []);
      return;
    }
    const data = await resp.json();
    const segments = Array.isArray(data)
      ? data
          .map((item) => item.segment)
          .filter((seg) => Array.isArray(seg) && seg.length === 2)
          .sort((a, b) => a[0] - b[0])
      : [];
    if (videoId === lastSponsorBlockVideoId) emitLocal('sponsorblock-skip', segments);
  } catch (err) {
    console.warn('[PearAndroid] SponsorBlock fetch failed:', err);
  }
}

function showToast(message) {
  injectStyles();
  let el = document.querySelector('#pear-android-toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'pear-android-toast';
    document.body.appendChild(el);
  }
  el.textContent = String(message);
  el.classList.add('visible');
  clearTimeout(el.__timer);
  el.__timer = setTimeout(() => el.classList.remove('visible'), 2600);
}

function showInputModal({ title, label, fields }) {
  injectStyles();
  if (modalOpen) return Promise.resolve(null);
  modalOpen = true;

  return new Promise((resolve) => {
    const backdrop = document.createElement('div');
    backdrop.className = 'pear-modal-backdrop';

    const card = document.createElement('div');
    card.className = 'pear-modal-card';

    const heading = document.createElement('h3');
    heading.className = 'pear-modal-title';
    heading.textContent = title || 'Pear Desktop';
    card.appendChild(heading);

    if (label) {
      const desc = document.createElement('p');
      desc.className = 'pear-modal-label';
      desc.textContent = label;
      card.appendChild(desc);
    }

    const inputs = [];
    for (const f of fields) {
      const input = document.createElement('input');
      input.className = 'pear-modal-input';
      input.type = f.type || 'text';
      input.value = f.value ?? '';
      input.placeholder = f.placeholder || '';
      if (f.min !== undefined) input.min = String(f.min);
      if (f.max !== undefined) input.max = String(f.max);
      if (f.step !== undefined) input.step = String(f.step);
      input.autocapitalize = 'off';
      input.autocomplete = 'off';
      input.spellcheck = false;
      card.appendChild(input);
      inputs.push(input);
    }

    const actions = document.createElement('div');
    actions.className = 'pear-modal-actions';

    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'pear-btn pear-btn-ghost';
    cancelBtn.textContent = 'Annuler';

    const okBtn = document.createElement('button');
    okBtn.type = 'button';
    okBtn.className = 'pear-btn pear-btn-primary';
    okBtn.textContent = 'OK';

    actions.appendChild(cancelBtn);
    actions.appendChild(okBtn);
    card.appendChild(actions);
    backdrop.appendChild(card);
    document.body.appendChild(backdrop);

    const close = (result) => {
      modalOpen = false;
      backdrop.remove();
      resolve(result);
    };

    cancelBtn.addEventListener('click', () => close(null));
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) close(null);
    });
    okBtn.addEventListener('click', () => {
      const values = inputs.map((i) => i.value);
      close(fields.length === 1 ? values[0] : values);
    });
    card.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') close(null);
      if (e.key === 'Enter') {
        e.preventDefault();
        okBtn.click();
      }
    });

    setTimeout(() => inputs[0]?.focus(), 40);
  });
}

function registerDefaultHandlers() {
  ipcHandlers.set('peard:get-config', async (id) => getMergedPluginConfig(id));
  ipcHandlers.set('peard:set-config', async (id, newConfig) => {
    const merged = mergeConfig(getMergedPluginConfig(id), newConfig ?? {});
    configState.plugins[id] = merged;
    saveConfig();
    syncNativePluginStates(id);
    emitLocal('config-changed', id, merged);
    return merged;
  });

  ipcHandlers.set('music-together:prompt', async (title, label) =>
    showInputModal({
      title: title || 'Music Together',
      label: label || '',
      fields: [{ type: 'text', value: '', placeholder: '' }],
    }),
  );

  ipcHandlers.set('music-together:turn', async (url, username) =>
    showInputModal({
      title: 'Serveur TURN personnalisé',
      label: 'Laisser vide pour réinitialiser les relais par défaut.',
      fields: [
        { type: 'text', value: url || '', placeholder: 'turn:relay.example.org:3478' },
        { type: 'text', value: username || '', placeholder: 'Nom d’utilisateur' },
        { type: 'password', value: '', placeholder: 'Mot de passe' },
      ],
    }),
  );

  ipcHandlers.set('peard:pip-toggle', async () => togglePictureInPicture());
  ipcHandlers.set('plugin:toggle-picture-in-picture', async () => togglePictureInPicture());

  ipcHandlers.set('peard:captions-selector', async () => {
    const btn = document.querySelector('.ytp-subtitles-button');
    if (btn) btn.click();
  });

  ipcHandlers.set('peard:quality-changer', async () => {
    const player = document.querySelector('#movie_player');
    return player?.getPlaybackQuality?.() ?? 'auto';
  });

  ipcHandlers.set('download-song', async (url) => {
    const bridge = getBridge();
    const video = document.querySelector('video');
    const candidate = typeof url === 'string' && url.startsWith('http') ? url : video?.currentSrc;
    const isDirectMedia =
      typeof candidate === 'string' &&
      /^https?:\/\//i.test(candidate) &&
      (candidate.includes('googlevideo.com/videoplayback') || /\.(mp4|m4a|webm|mp3|opus)(\?|$)/i.test(candidate));
    if (bridge?.downloadUrl && isDirectMedia) {
      const safeTitle = (lastSongInfo?.title || 'pear-track').replace(/[^\w\- ]+/g, '').trim() || 'pear-track';
      bridge.downloadUrl(candidate, `${safeTitle}.mp4`);
      return;
    }
    showToast('Flux protégé/blob : téléchargement direct impossible sur Android.');
  });
  ipcHandlers.set('download-playlist-request', async () => {
    showToast('Le téléchargement de playlist complète nécessite ffmpeg desktop.');
  });

  ipcHandlers.set('get-menu', async () => []);
  ipcHandlers.set('get-menu-by-id', async () => null);
  ipcHandlers.set('window-is-maximized', async () => false);
  ipcHandlers.set('window-maximize', async () => {});
  ipcHandlers.set('window-unmaximize', async () => {});
  ipcHandlers.set('window-minimize', async () => {});
  ipcHandlers.set('window-close', async () => {});
  ipcHandlers.set('close-all-in-app-menu-panel', async () => {});
  ipcHandlers.set('refresh-in-app-menu', async () => {});
  ipcHandlers.set('toggle-in-app-menu', async () => {});

  syncHandlers.set('get-renderer-script', () => [null, '']);
}

async function togglePictureInPicture() {
  const bridge = getBridge();
  if (bridge?.enterPip) {
    bridge.enterPip();
    return true;
  }
  const video = document.querySelector('video');
  if (video && document.pictureInPictureEnabled) {
    if (document.pictureInPictureElement) {
      await document.exitPictureInPicture();
    } else {
      await video.requestPictureInPicture();
    }
    return true;
  }
  return false;
}

function installGlobals() {
  loadConfig();
  registerDefaultHandlers();

  const mainConfig = {
    get: (key) => getByPath(configState, key),
    set: (key, value) => {
      setByPath(configState, key, value);
      saveConfig();
      if (typeof key === 'string' && key.startsWith('plugins.')) {
        const pluginId = key.split('.')[1];
        if (pluginId) {
          syncNativePluginStates(pluginId);
          emitLocal('config-changed', pluginId, getMergedPluginConfig(pluginId));
        }
      }
    },
    setMenuOption: (key, value) => mainConfig.set(key, value),
    edit: (key, value) => mainConfig.set(key, value),
    plugins: {
      getPlugins: () => ({ ...configState.plugins }),
      getOptions: (id) => getMergedPluginConfig(id),
      setOptions: (id, opts) => {
        const merged = mergeConfig(getMergedPluginConfig(id), opts ?? {});
        configState.plugins[id] = merged;
        saveConfig();
        syncNativePluginStates(id);
        emitLocal('config-changed', id, merged);
      },
      setMenuOptions: (id, opts) => mainConfig.plugins.setOptions(id, opts),
      isEnabled: (id) => Boolean(getMergedPluginConfig(id)?.enabled),
      enable: (id) => {
        mainConfig.plugins.setOptions(id, { enabled: true });
        emitLocal('plugin:enable', id);
      },
      disable: (id) => {
        mainConfig.plugins.setOptions(id, { enabled: false });
        emitLocal('plugin:unload', id);
      },
      toggle: (id) => {
        if (mainConfig.plugins.isEnabled(id)) {
          mainConfig.plugins.disable(id);
        } else {
          mainConfig.plugins.enable(id);
        }
      },
    },
  };

  window.mainConfig = mainConfig;
  window.electronIs = {
    osx: () => false,
    macOS: () => false,
    mac: () => false,
    windows: () => false,
    linux: () => false,
    freebsd: () => false,
    sunos: () => false,
    x86: () => false,
    x64: () => false,
    dev: () => false,
    production: () => true,
    main: () => false,
    renderer: () => true,
    android: () => true,
  };

  window.ipcRenderer = {
    on: (channel, listener) => {
      if (typeof listener !== 'function') return window.ipcRenderer;
      if (!listeners.has(channel)) listeners.set(channel, []);
      listeners.get(channel).push({ original: listener, wrapped: listener });
      return window.ipcRenderer;
    },
    once: (channel, listener) => {
      if (typeof listener !== 'function') return window.ipcRenderer;
      const wrapped = (event, ...args) => {
        window.ipcRenderer.removeListener(channel, listener);
        listener(event, ...args);
      };
      if (!listeners.has(channel)) listeners.set(channel, []);
      listeners.get(channel).push({ original: listener, wrapped });
      return window.ipcRenderer;
    },
    off: (channel, listener) => window.ipcRenderer.removeListener(channel, listener),
    removeListener: (channel, listener) => {
      const list = listeners.get(channel);
      if (!list) return window.ipcRenderer;
      const next = list.filter((e) => e.original !== listener && e.wrapped !== listener);
      if (next.length > 0) listeners.set(channel, next);
      else listeners.delete(channel);
      return window.ipcRenderer;
    },
    removeAllListeners: (channel) => {
      if (channel) listeners.delete(channel);
      else listeners.clear();
      return window.ipcRenderer;
    },
    send: (channel, ...args) => {
      handleSendSideEffects(channel, args);
    },
    invoke: async (channel, ...args) => {
      const handler = ipcHandlers.get(channel);
      if (handler) return handler(...args);
      return undefined;
    },
    sendSync: (channel, ...args) => {
      const handler = syncHandlers.get(channel);
      if (handler) return handler(...args);
      return undefined;
    },
    sendToHost: () => {},
  };

  window.reload = () => {
    const bridge = getBridge();
    if (bridge?.reload) bridge.reload();
    else window.location.reload();
  };

  window.__pearEmit = emitLocal;
  window.__pearToast = showToast;
  window.__pearPrompt = showCustomPrompt;
  window.__pearLastSongInfo = null;
  window.__pearOpenSettings = openSettingsPanel;
  window.__pearToggleSettings = () => {
    if (settingsOverlay?.classList.contains('open')) closeSettingsPanel();
    else openSettingsPanel();
  };
  window.__pearGetPluginSummary = () => getPluginList();
  window.__pearPushMediaState = () => pushMediaState(true);

  syncNativePluginStates();
}

function showCustomPrompt(options = {}) {
  const type = options.type || 'input';
  if (type === 'multiInput' && Array.isArray(options.multiInputOptions)) {
    return showInputModal({
      title: options.title || 'Pear Desktop',
      label: options.label || '',
      fields: options.multiInputOptions.map((opt) => ({
        type: opt?.inputAttrs?.type || 'text',
        value: opt?.value ?? '',
        placeholder: opt?.inputAttrs?.placeholder || opt?.label || '',
      })),
    });
  }
  if (type === 'select' && options.selectOptions && typeof options.selectOptions === 'object') {
    injectStyles();
    if (modalOpen) return Promise.resolve(null);
    modalOpen = true;
    return new Promise((resolve) => {
      const backdrop = document.createElement('div');
      backdrop.className = 'pear-modal-backdrop';
      const card = document.createElement('div');
      card.className = 'pear-modal-card';
      const heading = document.createElement('h3');
      heading.className = 'pear-modal-title';
      heading.textContent = options.title || 'Pear Desktop';
      card.appendChild(heading);
      if (options.label) {
        const desc = document.createElement('p');
        desc.className = 'pear-modal-label';
        desc.textContent = options.label;
        card.appendChild(desc);
      }
      const select = document.createElement('select');
      select.className = 'pear-modal-input';
      for (const [val, label] of Object.entries(options.selectOptions)) {
        const o = document.createElement('option');
        o.value = val;
        o.textContent = String(label);
        if (String(options.value ?? '') === val) o.selected = true;
        select.appendChild(o);
      }
      card.appendChild(select);
      const actions = document.createElement('div');
      actions.className = 'pear-modal-actions';
      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'pear-btn pear-btn-ghost';
      cancelBtn.textContent = 'Annuler';
      const okBtn = document.createElement('button');
      okBtn.type = 'button';
      okBtn.className = 'pear-btn pear-btn-primary';
      okBtn.textContent = 'OK';
      actions.appendChild(cancelBtn);
      actions.appendChild(okBtn);
      card.appendChild(actions);
      backdrop.appendChild(card);
      document.body.appendChild(backdrop);
      const close = (res) => {
        modalOpen = false;
        backdrop.remove();
        resolve(res);
      };
      cancelBtn.addEventListener('click', () => close(null));
      backdrop.addEventListener('click', (e) => { if (e.target === backdrop) close(null); });
      okBtn.addEventListener('click', () => close(select.value));
    });
  }
  if (type === 'counter') {
    const min = options.counterOptions?.minimum;
    const max = options.counterOptions?.maximum;
    return showInputModal({
      title: options.title || 'Pear Desktop',
      label: options.label || '',
      fields: [
        {
          type: 'number',
          value: options.value ?? '',
          placeholder: options.inputAttrs?.placeholder || '',
          min,
          max,
          step: options.counterOptions?.step,
        },
      ],
    }).then((raw) => {
      if (raw === null) return null;
      const num = Number(raw);
      if (!Number.isFinite(num)) return null;
      if (typeof min === 'number' && num < min) {
        showToast(`Valeur minimale : ${min}`);
        return null;
      }
      if (typeof max === 'number' && num > max) {
        showToast(`Valeur maximale : ${max}`);
        return null;
      }
      return num;
    });
  }
  return showInputModal({
    title: options.title || 'Pear Desktop',
    label: options.label || '',
    fields: [
      {
        type: options.inputAttrs?.type || 'text',
        value: options.value ?? '',
        placeholder: options.inputAttrs?.placeholder || '',
      },
    ],
  });
}

function getSafeText(value, fallback = '') {
  try {
    if (typeof value === 'function') return String(value() ?? fallback);
    if (typeof value === 'string') return value;
    return fallback;
  } catch {
    return fallback;
  }
}

function getPluginStatus(id, contexts) {
  if (ANDROID_PORTED_PLUGINS.has(id)) {
    return { label: 'Porté Android', cls: 'badge-android' };
  }
  if (DESKTOP_ONLY_PLUGINS.has(id)) {
    return { label: 'Desktop only', cls: 'badge-desktop' };
  }
  if (contexts.includes('renderer')) {
    return { label: 'Web/Renderer', cls: 'badge-ready' };
  }
  return { label: contexts.join('/') || 'Plugin', cls: 'badge-neutral' };
}

function getPluginList() {
  const ids = new Set([
    ...Object.keys(pluginStubs),
    ...Object.keys(pluginDefs),
  ]);
  const loaded = getLoadedPluginsFn?.() ?? {};
  return [...ids]
    .filter((id) => !DESKTOP_ONLY_PLUGINS.has(id))
    .sort((a, b) => a.localeCompare(b))
    .map((id) => {
      const stub = pluginStubs[id] ?? pluginDefs[id] ?? {};
      const contexts = Array.isArray(stub.contexts) ? stub.contexts : [];
      const enabled = window.mainConfig.plugins.isEnabled(id);
      return {
        id,
        name: getSafeText(stub.name, id),
        description: getSafeText(stub.description, ''),
        contexts,
        restartNeeded: Boolean(stub.restartNeeded),
        enabled,
        loaded: Boolean(loaded[id]),
        config: getMergedPluginConfig(id),
        status: getPluginStatus(id, contexts),
      };
    });
}

function injectStyles() {
  if (styleInjected) return;
  styleInjected = true;
  const style = document.createElement('style');
  style.id = 'pear-android-styles';
  style.textContent = `
    #pear-android-settings {
      position: fixed;
      inset: 0;
      z-index: 2147483500;
      background: rgba(0,0,0,0.68);
      backdrop-filter: blur(6px);
      display: none;
      align-items: flex-end;
      justify-content: center;
      font-family: Roboto, system-ui, -apple-system, sans-serif;
    }
    #pear-android-settings.open { display: flex; }
    .pear-sheet {
      width: 100%;
      max-width: 680px;
      max-height: 86vh;
      background: #141418;
      color: #f4f4f6;
      border-radius: 20px 20px 0 0;
      border: 1px solid rgba(255,255,255,0.1);
      display: flex;
      flex-direction: column;
      overflow: hidden;
      box-shadow: 0 -10px 40px rgba(0,0,0,0.6);
    }
    .pear-sheet-header {
      padding: 16px 18px 12px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      border-bottom: 1px solid rgba(255,255,255,0.08);
    }
    .pear-sheet-title {
      font-size: 18px;
      font-weight: 700;
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .pear-sheet-subtitle {
      font-size: 12px;
      color: #a1a1aa;
      margin-top: 2px;
    }
    .pear-sheet-toolbar {
      padding: 10px 16px;
      display: flex;
      gap: 8px;
      align-items: center;
      border-bottom: 1px solid rgba(255,255,255,0.06);
    }
    .pear-search {
      flex: 1;
      background: #202026;
      color: #f4f4f6;
      border: 1px solid rgba(255,255,255,0.12);
      border-radius: 10px;
      padding: 9px 12px;
      font-size: 14px;
      outline: none;
    }
    .pear-sheet-body {
      overflow-y: auto;
      padding: 8px 14px 28px;
      -webkit-overflow-scrolling: touch;
    }
    .pear-plugin-card {
      border-bottom: 1px solid rgba(255,255,255,0.06);
      padding: 10px 6px;
    }
    .pear-plugin-row {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 10px;
    }
    .pear-plugin-info { flex: 1; min-width: 0; }
    .pear-plugin-name {
      font-size: 14px;
      font-weight: 600;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px;
    }
    .pear-plugin-desc {
      font-size: 12px;
      color: #a1a1aa;
      margin-top: 3px;
      line-height: 1.35;
    }
    .pear-plugin-actions {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-shrink: 0;
    }
    .pear-cfg-btn {
      background: rgba(255,255,255,0.08);
      color: #e4e4e7;
      border: 1px solid rgba(255,255,255,0.12);
      border-radius: 8px;
      padding: 4px 8px;
      font-size: 12px;
      cursor: pointer;
    }
    .pear-cfg-panel {
      margin-top: 8px;
      padding: 10px;
      background: #1b1b22;
      border: 1px solid rgba(255,255,255,0.08);
      border-radius: 10px;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .pear-cfg-field {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      font-size: 12px;
      color: #d4d4d8;
    }
    .pear-cfg-input {
      background: #25252e;
      color: #f4f4f6;
      border: 1px solid rgba(255,255,255,0.14);
      border-radius: 8px;
      padding: 5px 8px;
      font-size: 12px;
      max-width: 55%;
      outline: none;
    }
    .pear-badge {
      font-size: 10px;
      font-weight: 600;
      padding: 2px 6px;
      border-radius: 999px;
      letter-spacing: 0.02em;
    }
    .badge-ready { background: rgba(74,222,128,0.16); color: #86efac; }
    .badge-android { background: rgba(163,230,53,0.22); color: #d9f99d; }
    .badge-desktop { background: rgba(148,163,184,0.16); color: #cbd5e1; }
    .badge-neutral { background: rgba(255,255,255,0.1); color: #d4d4d8; }
    .pear-switch {
      position: relative;
      width: 44px;
      height: 24px;
      flex-shrink: 0;
    }
    .pear-switch input { opacity: 0; width: 0; height: 0; }
    .pear-slider {
      position: absolute;
      inset: 0;
      border-radius: 999px;
      background: #3f3f46;
      transition: background 0.18s ease;
      cursor: pointer;
    }
    .pear-slider::before {
      content: '';
      position: absolute;
      width: 18px;
      height: 18px;
      left: 3px;
      top: 3px;
      border-radius: 50%;
      background: #fff;
      transition: transform 0.18s ease;
    }
    .pear-switch input:checked + .pear-slider { background: #84cc16; }
    .pear-switch input:checked + .pear-slider::before { transform: translateX(20px); }
    .pear-btn {
      border: none;
      border-radius: 10px;
      padding: 8px 14px;
      font-size: 13px;
      font-weight: 600;
      cursor: pointer;
    }
    .pear-btn-ghost { background: rgba(255,255,255,0.08); color: #f4f4f6; }
    .pear-btn-primary { background: #a3e635; color: #111827; }
    .pear-options-box {
      background: #1b1b21;
      border: 1px solid rgba(255,255,255,0.08);
      border-radius: 14px;
      padding: 12px;
      margin: 6px 0 12px;
      display: flex;
      flex-wrap: wrap;
      gap: 10px;
      align-items: center;
      justify-content: space-between;
    }
    .pear-option-label {
      font-size: 13px;
      color: #e4e4e7;
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .pear-modal-backdrop {
      position: fixed;
      inset: 0;
      z-index: 2147483600;
      background: rgba(0,0,0,0.72);
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 16px;
      font-family: Roboto, system-ui, -apple-system, sans-serif;
    }
    .pear-modal-card {
      width: 100%;
      max-width: 420px;
      background: #18181d;
      color: #f4f4f6;
      border-radius: 16px;
      border: 1px solid rgba(255,255,255,0.12);
      padding: 18px;
      box-shadow: 0 20px 50px rgba(0,0,0,0.65);
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .pear-modal-title { margin: 0; font-size: 16px; font-weight: 700; }
    .pear-modal-label { margin: 0; font-size: 13px; color: #a1a1aa; line-height: 1.4; }
    .pear-modal-input {
      background: #23232a;
      color: #f4f4f6;
      border: 1px solid rgba(255,255,255,0.14);
      border-radius: 10px;
      padding: 10px 12px;
      font-size: 14px;
      outline: none;
    }
    .pear-modal-actions {
      display: flex;
      justify-content: flex-end;
      gap: 8px;
      margin-top: 6px;
    }
    .pear-menu-group {
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    .pear-menu-item {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 8px 10px;
      border-radius: 8px;
      background: rgba(255,255,255,0.03);
      color: #e4e4e7;
      font-size: 13px;
      cursor: pointer;
    }
    .pear-menu-item:active { background: rgba(255,255,255,0.09); }
    .pear-menu-item.disabled { opacity: 0.45; pointer-events: none; }
    .pear-menu-sep {
      height: 1px;
      background: rgba(255,255,255,0.08);
      margin: 4px 2px;
    }
    .pear-menu-submenu {
      border-left: 2px solid rgba(163,230,53,0.45);
      margin-left: 8px;
      padding-left: 8px;
      margin-top: 4px;
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    .pear-menu-check {
      font-size: 14px;
      color: #a3e635;
      min-width: 18px;
      text-align: center;
    }
    #pear-android-toast {
      position: fixed;
      left: 50%;
      bottom: 96px;
      transform: translateX(-50%) translateY(10px);
      background: rgba(24,24,28,0.94);
      color: #f4f4f6;
      padding: 9px 14px;
      border-radius: 999px;
      font-size: 13px;
      border: 1px solid rgba(255,255,255,0.14);
      z-index: 2147483640;
      opacity: 0;
      pointer-events: none;
      transition: opacity 0.2s ease, transform 0.2s ease;
      max-width: 90vw;
      text-align: center;
      font-family: Roboto, system-ui, -apple-system, sans-serif;
    }
    #pear-android-toast.visible { opacity: 1; transform: translateX(-50%) translateY(0); }
  `;
  (document.head || document.documentElement).appendChild(style);
}

const openSubmenus = new Set();

function makeDummyWindow() {
  return {
    webContents: {
      send: (channel, ...args) => emitLocal(channel, ...args),
      reload: () => window.reload(),
      getURL: () => window.location.href,
    },
    isDestroyed: () => false,
    isMaximized: () => false,
    isFullScreen: () => false,
    setFullScreen: () => {},
    reload: () => window.reload(),
    focus: () => {},
    show: () => {},
    close: () => {},
  };
}

function createMenuContext(id, refreshFn) {
  return {
    getConfig: async () => getMergedPluginConfig(id),
    setConfig: async (newConfig) => {
      const merged = mergeConfig(getMergedPluginConfig(id), newConfig ?? {});
      configState.plugins[id] = merged;
      saveConfig();
      syncNativePluginStates(id);
      emitLocal('config-changed', id, merged);
      return merged;
    },
    ipc: {
      send: (ch, ...a) => window.ipcRenderer.send(ch, ...a),
      invoke: (ch, ...a) => window.ipcRenderer.invoke(ch, ...a),
      on: (ch, l) => window.ipcRenderer.on(ch, l),
      handle: () => {},
      removeAllListeners: (ch) => window.ipcRenderer.removeAllListeners(ch),
    },
    window: makeDummyWindow(),
    refresh: () => refreshFn?.(),
  };
}

function renderElectronMenuItems(container, items, pluginId, pathPrefix, onRefresh) {
  const group = document.createElement('div');
  group.className = 'pear-menu-group';
  const dummyWin = makeDummyWindow();

  items.forEach((item, idx) => {
    if (!item || item.visible === false) return;
    if (item.type === 'separator') {
      const sep = document.createElement('div');
      sep.className = 'pear-menu-sep';
      group.appendChild(sep);
      return;
    }

    const key = `${pluginId}:${pathPrefix}:${idx}:${item.label || ''}`;
    const hasSubmenu = item.type === 'submenu' || Array.isArray(item.submenu);

    const row = document.createElement('div');
    row.className = 'pear-menu-item' + (item.enabled === false ? ' disabled' : '');

    const labelSpan = document.createElement('span');
    labelSpan.textContent = item.label || item.id || 'Option';
    labelSpan.style.flex = '1';

    const indicator = document.createElement('span');
    indicator.className = 'pear-menu-check';
    if (hasSubmenu) {
      indicator.textContent = openSubmenus.has(key) ? '▾' : '▸';
      indicator.style.color = '#a1a1aa';
    } else if (item.type === 'checkbox') {
      indicator.textContent = item.checked ? '☑' : '☐';
    } else if (item.type === 'radio') {
      indicator.textContent = item.checked ? '◉' : '○';
    }

    row.appendChild(labelSpan);
    if (indicator.textContent) row.appendChild(indicator);
    group.appendChild(row);

    if (hasSubmenu && Array.isArray(item.submenu)) {
      const subWrap = document.createElement('div');
      subWrap.className = 'pear-menu-submenu';
      subWrap.style.display = openSubmenus.has(key) ? 'flex' : 'none';
      renderElectronMenuItems(subWrap, item.submenu, pluginId, `${pathPrefix}.${idx}`, onRefresh);
      group.appendChild(subWrap);

      row.addEventListener('click', () => {
        if (openSubmenus.has(key)) openSubmenus.delete(key);
        else openSubmenus.add(key);
        const isOpen = openSubmenus.has(key);
        subWrap.style.display = isOpen ? 'flex' : 'none';
        indicator.textContent = isOpen ? '▾' : '▸';
      });
    } else if (typeof item.click === 'function') {
      row.addEventListener('click', async () => {
        try {
          const nextChecked = item.type === 'checkbox' ? !item.checked : true;
          const menuItemArg = { ...item, checked: nextChecked };
          await item.click(menuItemArg, dummyWin, undefined);
          if (item.type === 'checkbox') {
            item.checked = nextChecked;
            indicator.textContent = nextChecked ? '☑' : '☐';
          }
          setTimeout(() => onRefresh?.(), 80);
        } catch (err) {
          console.error(`[PearAndroid] Menu click error (${pluginId}):`, err);
          showToast(`Erreur: ${String(err?.message || err).slice(0, 60)}`);
        }
      });
    }
  });

  container.appendChild(group);
}

function buildOptionsEditor(plugin, refreshPanel) {
  const panel = document.createElement('div');
  panel.className = 'pear-cfg-panel';

  const menuFn =
    typeof pluginDefs[plugin.id]?.menu === 'function'
      ? pluginDefs[plugin.id].menu
      : typeof pluginStubs[plugin.id]?.menu === 'function'
        ? pluginStubs[plugin.id].menu
        : null;
  if (menuFn) {
    const loading = document.createElement('div');
    loading.className = 'pear-plugin-desc';
    loading.textContent = 'Chargement du menu Desktop…';
    panel.appendChild(loading);

    const ctx = createMenuContext(plugin.id, refreshPanel);
    Promise.resolve(menuFn(ctx))
      .then((menuItems) => {
        panel.innerHTML = '';
        if (Array.isArray(menuItems) && menuItems.length > 0) {
          renderElectronMenuItems(panel, menuItems, plugin.id, 'root', refreshPanel);
        } else {
          renderFallbackConfigFields(panel, plugin);
        }
      })
      .catch((err) => {
        console.warn(`[PearAndroid] Real menu() failed for ${plugin.id}, falling back:`, err);
        panel.innerHTML = '';
        renderFallbackConfigFields(panel, plugin);
      });
    return panel;
  }

  renderFallbackConfigFields(panel, plugin);
  return panel;
}

function renderFallbackConfigFields(panel, plugin) {

  const cfg = { ...(plugin.config || {}) };
  if (plugin.id === 'api-server' && cfg.port == null) cfg.port = 26538;
  if (plugin.id === 'tuna-obs' && !cfg.endpoint) cfg.endpoint = 'http://127.0.0.1:1608/';
  if (plugin.id === 'lumiastream' && !cfg.endpoint) cfg.endpoint = 'http://127.0.0.1:39231/api/send';
  if (plugin.id === 'scrobbler' && !cfg.listenbrainzToken) cfg.listenbrainzToken = '';

  const entries = Object.entries(cfg).filter(([key, val]) => {
    if (key === 'enabled') return false;
    const t = typeof val;
    return t === 'boolean' || t === 'number' || t === 'string' || (Array.isArray(val) && val.every((x) => typeof x === 'string'));
  });

  if (entries.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'pear-plugin-desc';
    empty.textContent = 'Aucune option simple configurable pour ce plugin.';
    panel.appendChild(empty);
    return panel;
  }

  for (const [key, value] of entries) {
    const row = document.createElement('label');
    row.className = 'pear-cfg-field';
    row.appendChild(document.createTextNode(key));

    if (typeof value === 'boolean') {
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = value;
      cb.addEventListener('change', () => {
        window.mainConfig.plugins.setOptions(plugin.id, { [key]: cb.checked });
        showToast(`${plugin.id}.${key} mis à jour`);
      });
      row.appendChild(cb);
    } else if (typeof value === 'number') {
      const input = document.createElement('input');
      input.type = 'number';
      input.className = 'pear-cfg-input';
      input.value = String(value);
      input.addEventListener('change', () => {
        const num = Number(input.value);
        if (Number.isFinite(num)) {
          window.mainConfig.plugins.setOptions(plugin.id, { [key]: num });
          showToast(`${plugin.id}.${key} = ${num}`);
        }
      });
      row.appendChild(input);
    } else if (Array.isArray(value)) {
      const input = document.createElement('input');
      input.type = 'text';
      input.className = 'pear-cfg-input';
      input.value = value.join(', ');
      input.addEventListener('change', () => {
        const arr = input.value.split(',').map((s) => s.trim()).filter(Boolean);
        window.mainConfig.plugins.setOptions(plugin.id, { [key]: arr });
        showToast(`${plugin.id}.${key} mis à jour`);
      });
      row.appendChild(input);
    } else {
      const input = document.createElement('input');
      input.type = key.toLowerCase().includes('token') || key.toLowerCase().includes('password') ? 'password' : 'text';
      input.className = 'pear-cfg-input';
      input.value = String(value ?? '');
      input.addEventListener('change', () => {
        window.mainConfig.plugins.setOptions(plugin.id, { [key]: input.value });
        showToast(`${plugin.id}.${key} mis à jour`);
      });
      row.appendChild(input);
    }

    panel.appendChild(row);
  }

  return panel;
}

function renderPluginRows(container, filter = '') {
  const q = filter.trim().toLowerCase();
  const list = getPluginList().filter(
    (p) =>
      !q ||
      p.id.toLowerCase().includes(q) ||
      p.name.toLowerCase().includes(q) ||
      p.description.toLowerCase().includes(q),
  );

  container.innerHTML = '';

  const optionsBox = document.createElement('div');
  optionsBox.className = 'pear-options-box';

  const langLabel = document.createElement('label');
  langLabel.className = 'pear-option-label';
  langLabel.textContent = 'Langue: ';
  const langSelect = document.createElement('select');
  langSelect.className = 'pear-search';
  langSelect.style.flex = '0 0 auto';
  langSelect.style.padding = '5px 8px';
  for (const [code, label] of [
    ['fr', 'Français'],
    ['en', 'English'],
  ]) {
    const opt = document.createElement('option');
    opt.value = code;
    opt.textContent = label;
    opt.selected = window.mainConfig.get('options.language') === code;
    langSelect.appendChild(opt);
  }
  langSelect.addEventListener('change', () => {
    window.mainConfig.set('options.language', langSelect.value);
    showToast('Recharge pour appliquer la langue.');
  });
  langLabel.appendChild(langSelect);

  const upgLabel = document.createElement('label');
  upgLabel.className = 'pear-option-label';
  const upgCheck = document.createElement('input');
  upgCheck.type = 'checkbox';
  upgCheck.checked = Boolean(window.mainConfig.get('options.removeUpgradeButton'));
  upgCheck.addEventListener('change', () => {
    window.mainConfig.set('options.removeUpgradeButton', upgCheck.checked);
    showToast('Recharge pour appliquer.');
  });
  upgLabel.appendChild(upgCheck);
  upgLabel.appendChild(document.createTextNode('Masquer Upgrade'));

  optionsBox.appendChild(langLabel);
  optionsBox.appendChild(upgLabel);
  container.appendChild(optionsBox);

  for (const plugin of list) {
    const card = document.createElement('div');
    card.className = 'pear-plugin-card';

    const row = document.createElement('div');
    row.className = 'pear-plugin-row';

    const info = document.createElement('div');
    info.className = 'pear-plugin-info';

    const nameEl = document.createElement('div');
    nameEl.className = 'pear-plugin-name';
    nameEl.appendChild(document.createTextNode(plugin.name));

    const statusBadge = document.createElement('span');
    statusBadge.className = `pear-badge ${plugin.status.cls}`;
    statusBadge.textContent = plugin.status.label;
    nameEl.appendChild(statusBadge);

    if (plugin.restartNeeded) {
      const rBadge = document.createElement('span');
      rBadge.className = 'pear-badge badge-neutral';
      rBadge.textContent = 'Recharge';
      nameEl.appendChild(rBadge);
    }

    info.appendChild(nameEl);

    if (plugin.description) {
      const desc = document.createElement('div');
      desc.className = 'pear-plugin-desc';
      desc.textContent = plugin.description;
      info.appendChild(desc);
    }

    const actions = document.createElement('div');
    actions.className = 'pear-plugin-actions';

    const cfgBtn = document.createElement('button');
    cfgBtn.type = 'button';
    cfgBtn.className = 'pear-cfg-btn';
    cfgBtn.textContent = '⚙';
    cfgBtn.title = 'Options';
    cfgBtn.addEventListener('click', () => {
      if (expandedPlugins.has(plugin.id)) expandedPlugins.delete(plugin.id);
      else expandedPlugins.add(plugin.id);
      renderPluginRows(container, filter);
    });
    actions.appendChild(cfgBtn);

    const switchWrap = document.createElement('label');
    switchWrap.className = 'pear-switch';
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.checked = plugin.enabled;
    checkbox.addEventListener('change', () => {
      if (checkbox.checked) {
        window.mainConfig.plugins.enable(plugin.id);
        showToast(`${plugin.name} activé${plugin.restartNeeded ? ' (recharge conseillée)' : ''}`);
      } else {
        window.mainConfig.plugins.disable(plugin.id);
        showToast(`${plugin.name} désactivé`);
      }
    });
    const slider = document.createElement('span');
    slider.className = 'pear-slider';
    switchWrap.appendChild(checkbox);
    switchWrap.appendChild(slider);
    actions.appendChild(switchWrap);

    row.appendChild(info);
    row.appendChild(actions);
    card.appendChild(row);

    if (expandedPlugins.has(plugin.id)) {
      card.appendChild(buildOptionsEditor(plugin, () => renderPluginRows(container, filter)));
    }

    container.appendChild(card);
  }
}

function ensureSettingsUi() {
  if (!document.body) return;
  injectStyles();

  if (!settingsOverlay) {
    settingsOverlay = document.createElement('div');
    settingsOverlay.id = 'pear-android-settings';

    const sheet = document.createElement('div');
    sheet.className = 'pear-sheet';

    const header = document.createElement('div');
    header.className = 'pear-sheet-header';

    const titleWrap = document.createElement('div');
    const title = document.createElement('div');
    title.className = 'pear-sheet-title';
    const iconSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    iconSvg.setAttribute('width', '22');
    iconSvg.setAttribute('height', '22');
    iconSvg.setAttribute('viewBox', '0 0 1024 1024');
    iconSvg.setAttribute('fill', 'none');
    const defs = document.createElementNS('http://www.w3.org/2000/svg', 'defs');
    const grad = document.createElementNS('http://www.w3.org/2000/svg', 'linearGradient');
    grad.setAttribute('id', 'pearLogoGrad');
    grad.setAttribute('x1', '102');
    grad.setAttribute('y1', '102');
    grad.setAttribute('x2', '922');
    grad.setAttribute('y2', '922');
    grad.setAttribute('gradientUnits', 'userSpaceOnUse');
    const s1 = document.createElementNS('http://www.w3.org/2000/svg', 'stop');
    s1.setAttribute('stop-color', '#FF632F');
    const s2 = document.createElementNS('http://www.w3.org/2000/svg', 'stop');
    s2.setAttribute('offset', '1');
    s2.setAttribute('stop-color', '#DC148C');
    grad.appendChild(s1);
    grad.appendChild(s2);
    defs.appendChild(grad);
    iconSvg.appendChild(defs);
    const circle = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
    circle.setAttribute('cx', '512');
    circle.setAttribute('cy', '512');
    circle.setAttribute('r', '460');
    circle.setAttribute('fill', 'url(#pearLogoGrad)');
    const play = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    play.setAttribute('d', 'M675 505.072C680.333 508.152 680.333 515.849 675 518.928L436.5 656.626C431.167 659.705 424.5 655.857 424.5 649.698V374.302C424.5 368.24 430.96 364.415 436.249 367.234L436.5 367.374L675 505.072Z');
    play.setAttribute('fill', '#ffffff');
    iconSvg.appendChild(circle);
    iconSvg.appendChild(play);
    title.appendChild(iconSvg);
    title.appendChild(document.createTextNode('Pear Desktop Plugins'));
    const subtitle = document.createElement('div');
    subtitle.className = 'pear-sheet-subtitle';
    subtitle.textContent = `${getPluginList().length} plugins issus de Pear Desktop`;
    titleWrap.appendChild(title);
    titleWrap.appendChild(subtitle);

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'pear-btn pear-btn-ghost';
    closeBtn.textContent = 'Fermer';
    closeBtn.addEventListener('click', closeSettingsPanel);

    header.appendChild(titleWrap);
    header.appendChild(closeBtn);

    const toolbar = document.createElement('div');
    toolbar.className = 'pear-sheet-toolbar';
    const search = document.createElement('input');
    search.type = 'search';
    search.className = 'pear-search';
    search.placeholder = 'Filtrer les plugins (api-server, music-together, do-not-track…)';

    const reloadBtn = document.createElement('button');
    reloadBtn.type = 'button';
    reloadBtn.className = 'pear-btn pear-btn-primary';
    reloadBtn.textContent = 'Recharger';
    reloadBtn.addEventListener('click', () => window.reload());

    toolbar.appendChild(search);
    toolbar.appendChild(reloadBtn);

    const body = document.createElement('div');
    body.className = 'pear-sheet-body';

    search.addEventListener('input', () => renderPluginRows(body, search.value));

    sheet.appendChild(header);
    sheet.appendChild(toolbar);
    sheet.appendChild(body);
    settingsOverlay.appendChild(sheet);

    settingsOverlay.addEventListener('click', (e) => {
      if (e.target === settingsOverlay) closeSettingsPanel();
    });

    document.body.appendChild(settingsOverlay);
    settingsOverlay.__body = body;
    settingsOverlay.__search = search;
    settingsOverlay.__subtitle = subtitle;
  }
}

function openSettingsPanel() {
  ensureSettingsUi();
  if (!settingsOverlay) return;
  const total = getPluginList().length;
  const enabled = getPluginList().filter((p) => p.enabled).length;
  settingsOverlay.__subtitle.textContent = `${enabled} / ${total} plugins activés`;
  renderPluginRows(settingsOverlay.__body, settingsOverlay.__search.value || '');
  settingsOverlay.classList.add('open');
}

function closeSettingsPanel() {
  settingsOverlay?.classList.remove('open');
}

installGlobals();

export function start(plugins, stubs, getAllLoadedRendererPlugins) {
  pluginDefs = plugins || {};
  pluginStubs = stubs || {};
  if (typeof getAllLoadedRendererPlugins === 'function') {
    getLoadedPluginsFn = getAllLoadedRendererPlugins;
  }

  const mountUi = () => {
    ensureSettingsUi();
    attachVideoMediaBridge();
    syncNativePluginStates();
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mountUi, { once: true });
  } else {
    mountUi();
  }
}
