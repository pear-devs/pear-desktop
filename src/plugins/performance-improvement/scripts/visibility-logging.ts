const PROBE_TAG = 'yt-formatted-string';
const LIST_ITEM_TAG = 'ytmusic-responsive-list-item-renderer';

// Components whose visibility callbacks only report impressions.
const LOGGING_ONLY_TAGS = new Set([
  'yt-formatted-string',
  'ytmusic-menu-renderer',
  'ytmusic-like-button-renderer',
  'ytmusic-thumbnail-renderer',
  'ytmusic-item-thumbnail-overlay-renderer',
  'ytmusic-play-button-renderer',
]);

type VisibilityOption = { state?: string };
type VisibilityKey = { element: Element; option: VisibilityOption };
type VisibilityMonitor = {
  handlers: Map<Element, Map<VisibilityOption, unknown>>;
  observe: (
    this: VisibilityMonitor,
    element: Element,
    callback: unknown,
    option: VisibilityOption,
  ) => VisibilityKey;
  unobserveByKey: (key: VisibilityKey) => void;
};

// List rows also use the prescan state to mark themselves as rendered.
const isLoggingOnly = (element: Element, option: VisibilityOption) =>
  LOGGING_ONLY_TAGS.has(element.localName) ||
  (element.localName === LIST_ITEM_TAG && option?.state !== 'prescan');

// YTM registers ~20 IntersectionObserver targets per list row just to log
// impressions, and Chromium checks all of them on every rendered frame.
const patchMonitor = () => {
  const element = document.createElement(PROBE_TAG) as HTMLElement & {
    polymerController?: { visibilityObserver?: VisibilityMonitor };
  };
  const monitor = element.polymerController?.visibilityObserver;
  if (!monitor) return;

  const proto = Object.getPrototypeOf(monitor) as VisibilityMonitor;
  const original = proto.observe;
  proto.observe = function (target, callback, option) {
    return isLoggingOnly(target, option)
      ? { element: target, option }
      : original.call(this, target, callback, option);
  };

  for (const [target, options] of monitor.handlers) {
    for (const option of [...options.keys()]) {
      if (isLoggingOnly(target, option)) {
        monitor.unobserveByKey({ element: target, option });
      }
    }
  }
};

export const injectVisibilityLoggingFix = () => {
  customElements.whenDefined(PROBE_TAG).then(patchMonitor).catch(console.error);
};
