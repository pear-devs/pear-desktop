const LIST_ITEM_TAG = 'ytmusic-responsive-list-item-renderer';

type Badge = Record<string, { icon?: { iconType?: string } } | undefined>;
type ComputePadding = (data?: { badges?: Badge[] }) => boolean;
type ListItemController = { computeShouldAddPaddingToMenu: ComputePadding };

const hasRssBadge = (badges?: Badge[]) =>
  !!badges?.some((badge) =>
    Object.values(badge ?? {}).some((value) => value?.icon?.iconType === 'RSS'),
  );

// YTM reads the menu's clientWidth for every list row, forcing a full style
// recalc per row. The result can only be true for RSS (podcast) rows.
const patchController = () => {
  const element = document.createElement(LIST_ITEM_TAG) as HTMLElement & {
    polymerController?: ListItemController;
  };

  let proto: ListItemController | null = element.polymerController ?? null;
  while (proto && !Object.hasOwn(proto, 'computeShouldAddPaddingToMenu')) {
    proto = Object.getPrototypeOf(proto) as ListItemController | null;
  }
  if (!proto) return;

  const original = proto.computeShouldAddPaddingToMenu;
  proto.computeShouldAddPaddingToMenu = function (data) {
    return hasRssBadge(data?.badges) ? original.call(this, data) : false;
  };
};

export const injectListItemPaddingFix = () => {
  customElements
    .whenDefined(LIST_ITEM_TAG)
    .then(patchController)
    .catch(console.error);
};
