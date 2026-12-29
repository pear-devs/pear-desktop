import type { WebFrame } from 'electron';

const mainWorldPrunerScript = `(() => {
  if (window.__dntPrunerLoaded) return;
  window.__dntPrunerLoaded = true;

  const AD_KEYS = new Set([
    'adPlacements',
    'playerAds',
    'adSlots',
    'adBreakHeartbeatParams',
  ]);

  const prune = (obj, depth = 0, seen = new WeakSet()) => {
    if (!obj || typeof obj !== 'object' || depth > 5) return obj;
    if (seen.has(obj)) return obj;
    if (obj instanceof Node || obj === window || obj === document) return obj;
    seen.add(obj);

    if (Array.isArray(obj)) {
      for (let i = 0; i < obj.length; i++) {
        prune(obj[i], depth + 1, seen);
      }
      return obj;
    }

    for (const key of AD_KEYS) {
      if (key in obj) {
        try {
          delete obj[key];
        } catch {
          obj[key] = undefined;
        }
      }
    }

    if (obj.playerResponse && typeof obj.playerResponse === 'object') {
      prune(obj.playerResponse, depth + 1, seen);
    }
    if (
      obj.ytInitialPlayerResponse &&
      typeof obj.ytInitialPlayerResponse === 'object'
    ) {
      prune(obj.ytInitialPlayerResponse, depth + 1, seen);
    }

    return obj;
  };

  let initialPlayerResponse = prune(window.ytInitialPlayerResponse);
  try {
    Object.defineProperty(window, 'ytInitialPlayerResponse', {
      configurable: true,
      enumerable: true,
      get() {
        return initialPlayerResponse;
      },
      set(value) {
        initialPlayerResponse = prune(value);
      },
    });
  } catch {
    // Ignore if ytInitialPlayerResponse was already locked non-configurable
  }

  const origJsonParse = JSON.parse;
  JSON.parse = function (text, reviver) {
    return prune(origJsonParse.call(this, text, reviver));
  };

  const origResponseJson = Response.prototype.json;
  Response.prototype.json = function () {
    return origResponseJson.call(this).then((data) => prune(data));
  };

  try {
    const xhrDesc = Object.getOwnPropertyDescriptor(
      XMLHttpRequest.prototype,
      'response',
    );
    if (xhrDesc && xhrDesc.get) {
      const prunedXhr = new WeakMap();
      Object.defineProperty(XMLHttpRequest.prototype, 'response', {
        configurable: true,
        enumerable: xhrDesc.enumerable,
        get() {
          const value = xhrDesc.get.call(this);
          if (value && typeof value === 'object') {
            if (prunedXhr.has(this)) return prunedXhr.get(this);
            const pruned = prune(value);
            prunedXhr.set(this, pruned);
            return pruned;
          }
          return value;
        },
      });
    }
  } catch {
    // Ignore if XHR response descriptor cannot be wrapped
  }
})(); 0`;

let injected = false;

export const isInjected = (): boolean => injected;

export const inject = async (webFrame: WebFrame): Promise<void> => {
  injected = true;
  await webFrame.executeJavaScriptInIsolatedWorld(
    0,
    [{ code: mainWorldPrunerScript }],
    true,
  );
};
