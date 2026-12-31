// Every rule that sets a colour gets a twin under `html[pear-light]` with the
// colour flipped. Brand colours stay; pale accents get darker.
//
// A twin is exactly as strong as its original and comes later in the document,
// so rules that need no twin (`:hover { background: var(--x) }`) still win over
// the twins of more general ones.

export const LIGHT_ATTR = 'pear-light';

type Rgba = [number, number, number, number];

const clamp = (x: number) => Math.min(1, Math.max(0, x));

export const parseColor = (input: string): Rgba | null => {
  const s = input.trim().toLowerCase();
  if (s === 'white') return [255, 255, 255, 1];
  if (s === 'black') return [0, 0, 0, 1];

  const hex = /^#([0-9a-f]{3,8})$/.exec(s);
  if (hex) {
    let h = hex[1];
    if (h.length <= 4) h = h.replace(/./g, (c) => c + c);
    if (h.length !== 6 && h.length !== 8) return null;
    const n = (i: number) => parseInt(h.slice(i, i + 2), 16);
    return [n(0), n(2), n(4), h.length === 8 ? n(6) / 255 : 1];
  }

  const rgb =
    /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:[\s,/]+([\d.]+%?))?\s*\)$/.exec(
      s,
    );
  if (rgb) {
    const alpha = rgb[4];
    const a =
      alpha === undefined
        ? 1
        : alpha.endsWith('%')
          ? parseFloat(alpha) / 100
          : parseFloat(alpha);
    return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3]), a];
  }
  return null;
};

const toHsl = (r: number, g: number, b: number) => {
  r /= 255;
  g /= 255;
  b /= 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h =
    max === r
      ? ((g - b) / d) + (g < b ? 6 : 0)
      : max === g
        ? ((b - r) / d) + 2
        : ((r - g) / d) + 4;
  h /= 6;
  return [h, s, l];
};

const fromHsl = (h: number, s: number, l: number): [number, number, number] => {
  if (!s) {
    const v = Math.round(l * 255);
    return [v, v, v];
  }
  const q = l < 0.5 ? l * (1 + s) : l + s - (l * s);
  const p = (2 * l) - q;
  const channel = (t: number) => {
    t = (t + 1) % 1;
    if (t < 1 / 6) return p + ((q - p) * 6 * t);
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + ((q - p) * ((2 / 3) - t) * 6);
    return p;
  };
  return [h + (1 / 3), h, h - (1 / 3)].map((t) => Math.round(channel(t) * 255)) as [
    number,
    number,
    number,
  ];
};

const format = ([r, g, b]: [number, number, number], a: number) =>
  a >= 1
    ? `rgb(${r},${g},${b})`
    : `rgba(${r},${g},${b},${Number(a.toFixed(3))})`;

/** @param fade part of a gradient that fades into the page background. */
export const lightColor = (input: string, fade = false): string => {
  const color = parseColor(input);
  if (!color) return input;
  const [r, g, b, a] = color;
  const [h, s, l] = toHsl(r, g, b);
  const neutral = s < 0.25;

  if (neutral && a < 1) {
    if (l > 0.5) return format([0, 0, 0], a);
    // Black veils are shadows; they work on light too.
    return fade ? format([255, 255, 255], Math.min(1, a + 0.3)) : input;
  }
  if (neutral) {
    const nl = l < 0.5 ? 1 - (l * 0.6) : 0.06 + ((1 - l) * 0.95);
    return format(fromHsl(h, s, clamp(nl)), a);
  }
  if (l > 0.6) return format(fromHsl(h, s, 0.42), a);
  return input;
};

const COLOR_RE =
  /#[0-9a-f]{3,8}\b|rgba?\([^)]*\)|(?<![-\w])(?:white|black)(?![-\w])/gi;
const COLOR_PROPS =
  /^(--|color$|background|border|outline(-color)?$|fill$|stroke$|caret-color$|text-decoration(-color)?$|column-rule(-color)?$)/;
// Things drawn over pictures or video keep their dark look.
const SKIP_SELECTOR =
  /overlay|ytp-|html5-|thumbnail|#movie_player|ytmusic-player(?![-\w])|(^|[\s>+~(,])video(?![-\w])|scrim/i;
const SKIP_VARIABLE =
  /overlay|static|scrim|shadow|-alpha0|play-pause-button-background/i;
const FADE_TARGET =
  /var\(--ytmusic-(background|player-page-background|general-background)/;

// Parts of the page that stay dark in light mode.
export const DARK_ATTR = 'pear-dark';
// Text and icons drawn on artwork: speed dial cards, badges and play icons.
const ON_ARTWORK = [
  '.ytLockupViewModelMetadataOnThumbnail',
  'yt-thumbnail-view-model',
];
const DARK_PARTS = [`[${DARK_ATTR}]`, ...ON_ARTWORK];
export const DARK_SELECTOR = `:is(${DARK_PARTS.join(', ')})`;
// Wrapped in :where() so it adds no specificity.
const NOT_DARK = `:where(:not(${DARK_PARTS.flatMap((part) => [part, `${part} *`]).join(', ')}))`;

// The "overlay" button style is meant for buttons over pictures, but the
// player bar uses it on a plain surface.
const OVERLAY_BUTTON = /ytSpecButtonShapeNextOverlay/g;
const OVERLAY_BUTTON_SURFACES = 'ytmusic-miniplayer';

const ROOT = /^(html|:root)(?![-\w])/;
const DARK_THEME = /\[dark\]/;
// A pseudo-element has to stay at the end of a selector.
const PSEUDO_ELEMENT = /::|:(?:before|after|first-line|first-letter)(?![-\w])/;

export type RuleData =
  | {
      kind: 'style';
      selector: string;
      /** [property, value, important] */
      declarations: [string, string, boolean][];
    }
  | { kind: 'media' | 'supports'; condition: string; rules: RuleData[] };

type Declarations = RuleData & { kind: 'style' };
type StyleSource = ArrayLike<string> &
  Pick<CSSStyleDeclaration, 'getPropertyValue' | 'getPropertyPriority'>;

const shorthandsOf = (prop: string) => {
  const parts = prop.split('-');
  const names = parts.slice(1).map((_, i) => parts.slice(0, i + 1).join('-'));
  return prop.startsWith('border-') && prop.endsWith('-color')
    ? ['border-color', ...names]
    : names;
};

export const readDeclarations = (
  style: StyleSource,
): Declarations['declarations'] => {
  const out = new Map<string, [string, string, boolean]>();
  for (const prop of Array.from(style)) {
    let name = prop;
    // The parts of `background: var(--x)` read as empty; only the shorthand
    // itself has the value.
    if (!prop.startsWith('--') && !style.getPropertyValue(prop)) {
      const shorthand = shorthandsOf(prop).find((it) =>
        style.getPropertyValue(it),
      );
      if (!shorthand) continue;
      name = shorthand;
    }
    if (out.has(name)) continue;
    out.set(name, [
      name,
      style.getPropertyValue(name),
      !!style.getPropertyPriority(name),
    ]);
  }
  return [...out.values()];
};

export function readRules(list: CSSRuleList): RuleData[] {
  const out: RuleData[] = [];
  for (const rule of Array.from(list)) {
    if (rule instanceof CSSStyleRule) {
      out.push({
        kind: 'style',
        selector: rule.selectorText,
        declarations: readDeclarations(rule.style),
      });
    } else if (
      rule instanceof CSSMediaRule ||
      rule instanceof CSSSupportsRule
    ) {
      out.push({
        kind: rule instanceof CSSMediaRule ? 'media' : 'supports',
        condition: rule.conditionText,
        rules: readRules(rule.cssRules),
      });
    }
  }
  return out;
}

/** Splits at top-level commas only (not inside `:is()`, `[a="b,c"]`). */
export const splitSelectors = (text: string): string[] => {
  const parts: string[] = [];
  let depth = 0;
  let quote = '';
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '\\') {
      i++;
    } else if (quote) {
      if (c === quote) quote = '';
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === '(' || c === '[') {
      depth++;
    } else if (c === ')' || c === ']') {
      depth--;
    } else if (c === ',' && depth === 0) {
      parts.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(text.slice(start).trim());
  return parts.filter(Boolean);
};

const scopePart = (selector: string, within?: string) => {
  if (ROOT.test(selector)) {
    return selector.replace(ROOT, `$1:where([${LIGHT_ATTR}])`);
  }
  const pseudo = PSEUDO_ELEMENT.exec(selector);
  const at = pseudo ? pseudo.index : selector.length;
  const scoped = `${selector.slice(0, at)}${NOT_DARK}${selector.slice(at)}`;
  const light = `:where(html[${LIGHT_ATTR}])`;
  const prefix = within ? `${light} ${within}` : light;
  return `${prefix} ${scoped}`;
};

export const scopeSelector = (selectorText: string, within?: string) =>
  splitSelectors(selectorText)
    .map((part) => scopePart(part, within))
    .join(', ');

/** Variables also set under `[dark]` already have a light value; no twin. */
export const collectThemedVariables = (
  rules: RuleData[],
  into: Set<string>,
) => {
  for (const rule of rules) {
    if (rule.kind !== 'style') {
      collectThemedVariables(rule.rules, into);
    } else if (DARK_THEME.test(rule.selector)) {
      for (const [prop] of rule.declarations) {
        if (prop.startsWith('--')) into.add(prop);
      }
    }
  }
};

const lightDeclarations = (
  declarations: [string, string, boolean][],
  themed: ReadonlySet<string>,
) => {
  const out: string[] = [];
  const variables: string[] = [];
  for (const [prop, value, important] of declarations) {
    if (!COLOR_PROPS.test(prop)) continue;
    if (prop.startsWith('--')) {
      if (SKIP_VARIABLE.test(prop) || themed.has(prop)) continue;
    }
    const fade = value.includes('gradient') && FADE_TARGET.test(value);
    const light = value.replace(COLOR_RE, (m) => lightColor(m, fade));
    const changed = light !== value;
    // Unchanged values are repeated too: at equal strength, the twin of an
    // earlier rule would win over a later original.
    out.push(`${prop}:${light}${important ? ' !important' : ''}`);
    if (changed && prop.startsWith('--')) variables.push(prop);
  }
  return { text: out.join(';'), variables };
};

export type LightOutput = {
  rules: string[];
  /** Page-wide variables the light rules change, directly or by reference. */
  rootVariables: string[];
};

export const lightRules = (
  rules: RuleData[],
  themed: ReadonlySet<string>,
): LightOutput => {
  const out: LightOutput = { rules: [], rootVariables: [] };
  for (const rule of rules) {
    if (rule.kind !== 'style') {
      const inner = lightRules(rule.rules, themed);
      if (inner.rules.length) {
        out.rules.push(
          `@${rule.kind} ${rule.condition}{${inner.rules.join('\n')}}`,
        );
      }
      out.rootVariables.push(...inner.rootVariables);
      continue;
    }

    const plain: string[] = [];
    const overlayButtons: string[] = [];
    for (const part of splitSelectors(rule.selector)) {
      if (DARK_THEME.test(part)) continue;
      const stripped = part.replace(OVERLAY_BUTTON, '');
      if (SKIP_SELECTOR.test(stripped)) continue;
      (stripped === part ? plain : overlayButtons).push(part);
    }
    if (!plain.length && !overlayButtons.length) continue;

    // `--text: var(--white)` is resolved on the page root, so parts that stay
    // dark would inherit its light value.
    if (plain.some((part) => ROOT.test(part))) {
      for (const [prop, value] of rule.declarations) {
        if (prop.startsWith('--') && value.includes('var(')) {
          out.rootVariables.push(prop);
        }
      }
    }

    const { text, variables } = lightDeclarations(rule.declarations, themed);
    if (!text) continue;
    if (plain.length) {
      out.rules.push(`${scopeSelector(plain.join(', '))}{${text}}`);
    }
    if (overlayButtons.length) {
      const selector = scopeSelector(
        overlayButtons.join(', '),
        OVERLAY_BUTTON_SURFACES,
      );
      out.rules.push(`${selector}{${text}}`);
    }
    if (plain.some((part) => ROOT.test(part))) {
      out.rootVariables.push(...variables);
    }
  }
  return out;
};
