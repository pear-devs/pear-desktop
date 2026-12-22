const LIST_ITEM_TAG = 'ytmusic-responsive-list-item-renderer';

// Per-item components that subscribe to the store. Each class has its own
// copy of updateReduxProperties, so each one is patched separately.
const ITEM_TAGS = [
  LIST_ITEM_TAG,
  'ytmusic-like-button-renderer',
  'ytmusic-play-button-renderer',
  'ytmusic-player-queue',
  'ytmusic-player-queue-item',
  'ytmusic-playlist-panel-video-wrapper-renderer',
];

type ReduxController = {
  hostElement?: Element;
  updateReduxProperties: (this: ReduxController) => void;
};

type Original = ReduxController['updateReduxProperties'];

const targets = new WeakMap<ReduxController, Element | null>();
const nearTargets = new WeakSet<Element>();
const knownTargets = new WeakSet<Element>();
const pending = new WeakMap<Element, Map<ReduxController, Original>>();

const observer = new IntersectionObserver(
  (entries) => {
    for (const { target, isIntersecting } of entries) {
      if (!isIntersecting) {
        nearTargets.delete(target);
        continue;
      }
      nearTargets.add(target);
      const controllers = pending.get(target);
      pending.delete(target);
      controllers?.forEach((original, controller) => original.call(controller));
    }
  },
  { rootMargin: '150% 0px' },
);

// Store updates for items far from the viewport (or hidden) wait until the
// item comes near, so a dispatch only recomputes what the user can see.
const patchTag = (tag: string) => {
  const element = document.createElement(tag) as HTMLElement & {
    polymerController?: ReduxController;
  };

  let proto: ReduxController | null = element.polymerController ?? null;
  while (proto && !Object.hasOwn(proto, 'updateReduxProperties')) {
    proto = Object.getPrototypeOf(proto) as ReduxController | null;
  }
  if (!proto) return;

  const original = proto.updateReduxProperties;
  proto.updateReduxProperties = function () {
    const host = this.hostElement;
    let target = targets.get(this);
    // rm3 recycles components into other rows, so the cached row can go stale.
    if (!target || !host || !target.contains(host)) {
      target = host?.closest(LIST_ITEM_TAG) ?? host ?? null;
      targets.set(this, target);
    }
    if (!target || nearTargets.has(target)) return original.call(this);

    if (!knownTargets.has(target)) {
      knownTargets.add(target);
      observer.observe(target);
      return original.call(this);
    }

    let controllers = pending.get(target);
    if (!controllers) pending.set(target, (controllers = new Map()));
    controllers.set(this, original);
  };
};

export const injectOffscreenReduxFix = () => {
  for (const tag of ITEM_TAGS) {
    customElements
      .whenDefined(tag)
      .then(() => patchTag(tag))
      .catch(console.error);
  }
};
