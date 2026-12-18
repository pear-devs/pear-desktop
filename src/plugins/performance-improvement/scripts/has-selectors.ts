const FILTER_ATTR = 'show-filter-search';
const SECTION_LIST_TAG = 'ytmusic-section-list-renderer';
const SECTION_FILTER_ATTR = 'pi-filter-search';

// `:has()` parts for the embedded video player, carousel cosmetics and
// unused dialogs. Dropping them only loses minor styling YTM never shows here.
const DROPPED_PARTS = [
  /\.ytp-/,
  /ytmusicGridCarouselShelf/,
  /ytwChannelBlocks/,
  /#items\.ytmusic-carousel:has/,
  /^:has\(/,
];

const SECTION_FILTER_HAS = new RegExp(
  `${SECTION_LIST_TAG}:has\\([\\w-]+\\[${FILTER_ATTR}\\]\\)`,
  'g',
);

// Splits a selector list on top-level commas only.
const splitSelectors = (selectorText: string) => {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < selectorText.length; i++) {
    const char = selectorText[i];
    if (char === '(') depth++;
    else if (char === ')') depth--;
    else if (char === ',' && depth === 0) {
      parts.push(selectorText.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(selectorText.slice(start).trim());
  return parts;
};

const rewriteSelector = (selectorText: string) =>
  splitSelectors(selectorText)
    .filter(
      (part) =>
        !part.includes(':has(') ||
        !DROPPED_PARTS.some((pattern) => pattern.test(part)),
    )
    .map((part) =>
      part.replace(
        SECTION_FILTER_HAS,
        `${SECTION_LIST_TAG}[${SECTION_FILTER_ATTR}]`,
      ),
    );

const rewriteRules = (rules: CSSRuleList) => {
  for (let i = rules.length - 1; i >= 0; i--) {
    const rule = rules[i];
    if (rule instanceof CSSStyleRule) {
      if (!rule.selectorText.includes(':has(')) continue;
      const parts = rewriteSelector(rule.selectorText);
      const parent = rule.parentRule ?? rule.parentStyleSheet;
      if (parts.length === 0 && parent && 'deleteRule' in parent) {
        parent.deleteRule(i);
      } else {
        rule.selectorText = parts.join(', ');
      }
    } else if (rule instanceof CSSGroupingRule) {
      rewriteRules(rule.cssRules);
    }
  }
};

const rewriteSheet = (sheet: CSSStyleSheet | null) => {
  try {
    if (sheet) rewriteRules(sheet.cssRules);
  } catch {
    // Cross-origin sheets without CORS cannot be read.
  }
};

const syncSectionFilter = (shelf: Element) => {
  shelf
    .closest(SECTION_LIST_TAG)
    ?.toggleAttribute(SECTION_FILTER_ATTR, shelf.hasAttribute(FILTER_ATTR));
};

// Chromium re-checks a `:has()` subject on every matching DOM change below it.
// With thousands of list rows that turns each player update into a
// whole-document style walk.
export const injectHasSelectorFix = () => {
  for (const sheet of document.styleSheets) rewriteSheet(sheet);
  document.addEventListener(
    'load',
    (event) => {
      if (event.target instanceof HTMLLinkElement) {
        rewriteSheet(event.target.sheet);
      }
    },
    true,
  );

  new MutationObserver((records) => {
    for (const record of records) syncSectionFilter(record.target as Element);
  }).observe(document, {
    subtree: true,
    attributeFilter: [FILTER_ATTR],
  });
};
