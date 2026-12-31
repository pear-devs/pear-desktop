import { expect, test } from '@playwright/test';

import {
  collectThemedVariables,
  lightColor,
  lightRules,
  parseColor,
  readDeclarations,
  type RuleData,
  scopeSelector,
  splitSelectors,
} from './light-css';

test('parses hex, rgb(a) and named colours', () => {
  expect(parseColor('#fff')).toEqual([255, 255, 255, 1]);
  expect(parseColor('#03030380')).toEqual([3, 3, 3, 128 / 255]);
  expect(parseColor('rgba(255, 255, 255, 0.1)')).toEqual([255, 255, 255, 0.1]);
  expect(parseColor('rgb(0 0 0 / 50%)')).toEqual([0, 0, 0, 0.5]);
  expect(parseColor('black')).toEqual([0, 0, 0, 1]);
  expect(parseColor('transparent')).toBeNull();
});

test('dark surfaces turn light and white text turns dark', () => {
  expect(lightColor('#030303')).toBe('rgb(253,253,253)');
  expect(lightColor('#212121')).toBe('rgb(235,235,235)');
  expect(lightColor('#fff')).toBe('rgb(15,15,15)');
  expect(lightColor('#aaa')).toBe('rgb(96,96,96)');
});

test('white veils become black veils, shadows stay', () => {
  expect(lightColor('rgba(255,255,255,0.1)')).toBe('rgba(0,0,0,0.1)');
  expect(lightColor('rgba(0,0,0,0.6)')).toBe('rgba(0,0,0,0.6)');
  // ...unless the veil fades into the page background.
  expect(lightColor('rgba(0,0,0,0.6)', true)).toBe('rgba(255,255,255,0.9)');
});

test('brand colours stay, pale accents get darker', () => {
  expect(lightColor('#f00')).toBe('#f00');
  expect(lightColor('#3ea6ff')).toBe('rgb(0,115,214)');
});

const notDark =
  ':where(:not([pear-dark], [pear-dark] *, ' +
  '.ytLockupViewModelMetadataOnThumbnail, ' +
  '.ytLockupViewModelMetadataOnThumbnail *, ' +
  'yt-thumbnail-view-model, yt-thumbnail-view-model *))';

test('scopes selectors under the light attribute', () => {
  expect(scopeSelector('html, :root, a.b > c')).toBe(
    `html:where([pear-light]), :root:where([pear-light]), :where(html[pear-light]) a.b > c${notDark}`,
  );
  expect(scopeSelector('html[dark] x')).toBe('html:where([pear-light])[dark] x');
  expect(scopeSelector('html5-video')).toBe(
    `:where(html[pear-light]) html5-video${notDark}`,
  );
});

test('keeps pseudo-elements at the end of a selector', () => {
  expect(scopeSelector('a:hover::before')).toBe(
    `:where(html[pear-light]) a:hover${notDark}::before`,
  );
  expect(scopeSelector('p:first-line')).toBe(
    `:where(html[pear-light]) p${notDark}:first-line`,
  );
});

test('scopes rules to a container when asked', () => {
  expect(scopeSelector('.a, .b', 'ytmusic-miniplayer')).toBe(
    `:where(html[pear-light]) ytmusic-miniplayer .a${notDark}, ` +
      `:where(html[pear-light]) ytmusic-miniplayer .b${notDark}`,
  );
});

test('splits selector lists only at top-level commas', () => {
  expect(splitSelectors('a, b')).toEqual(['a', 'b']);
  expect(splitSelectors(':is(.a, .b) x, [t="a,b"], .c\\,d')).toEqual([
    ':is(.a, .b) x',
    '[t="a,b"]',
    '.c\\,d',
  ]);
  expect(scopeSelector('a:has(> .x, > .y)')).toBe(
    `:where(html[pear-light]) a:has(> .x, > .y)${notDark}`,
  );
});

const style = (
  selector: string,
  declarations: [string, string, boolean?][],
): RuleData => ({
  kind: 'style',
  selector,
  declarations: declarations.map(([p, v, i]) => [p, v, !!i]),
});

test('places each part of a selector list on its own', () => {
  const { rules } = lightRules(
    [
      style('.foo, .ytSpecButtonShapeNextOverlay.x, .x-thumbnail', [
        ['color', '#fff'],
      ]),
    ],
    new Set(),
  );
  expect(rules).toEqual([
    `:where(html[pear-light]) .foo${notDark}{color:rgb(15,15,15)}`,
    `:where(html[pear-light]) ytmusic-miniplayer .ytSpecButtonShapeNextOverlay.x${notDark}{color:rgb(15,15,15)}`,
  ]);
});

test('leaves variables the page themes itself alone', () => {
  const sheet = [
    style('html[dark]', [['--yt-text', '#fff']]),
    style('[light], html', [
      ['--yt-text', '#030303'],
      ['--ytmusic-bg', '#030303'],
    ]),
  ];
  const themed = new Set<string>();
  collectThemedVariables(sheet, themed);
  expect([...themed]).toEqual(['--yt-text']);
  const { rules, rootVariables } = lightRules(sheet, themed);
  // No twin for the dark branch or for the themed variable.
  expect(rules).toEqual([
    `:where(html[pear-light]) [light]${notDark}, html:where([pear-light]){--ytmusic-bg:rgb(253,253,253)}`,
  ]);
  expect(rootVariables).toEqual(['--ytmusic-bg']);
});

test('keeps @media conditions and !important', () => {
  const { rules } = lightRules(
    [
      {
        kind: 'media',
        condition: '(min-width: 600px)',
        rules: [style('.a', [['background', '#212121', true]])],
      },
    ],
    new Set(),
  );
  expect(rules).toEqual([
    `@media (min-width: 600px){:where(html[pear-light]) .a${notDark}{background:rgb(235,235,235) !important}}`,
  ]);
});

test('repeats unchanged colours so an earlier twin does not win', () => {
  const { rules } = lightRules(
    [
      style('.button', [['background-color', '#fff']]),
      style('.playing .button', [['background-color', 'rgba(0, 0, 0, 0)']]),
      style('.off .button', [['background-color', 'transparent']]),
      style('.named .button', [['background-color', 'red']]),
      style('.reset .button', [['background-image', 'none']]),
      style('.button:hover', [['background-color', 'var(--hover)']]),
      style('.plain', [['display', 'none']]),
    ],
    new Set(),
  );
  expect(rules).toEqual([
    `:where(html[pear-light]) .button${notDark}{background-color:rgb(15,15,15)}`,
    `:where(html[pear-light]) .playing .button${notDark}{background-color:rgba(0, 0, 0, 0)}`,
    `:where(html[pear-light]) .off .button${notDark}{background-color:transparent}`,
    `:where(html[pear-light]) .named .button${notDark}{background-color:red}`,
    `:where(html[pear-light]) .reset .button${notDark}{background-image:none}`,
    `:where(html[pear-light]) .button:hover${notDark}{background-color:var(--hover)}`,
  ]);
});

test('reports page variables that only refer to a changed one', () => {
  const { rootVariables } = lightRules(
    [
      style('html', [
        ['--white', '#fff'],
        ['--text', 'var(--white)'],
      ]),
      style('.a', [['--local', 'var(--white)']]),
    ],
    new Set(),
  );
  expect(rootVariables.sort()).toEqual(['--text', '--white']);
});

test('reads a shorthand whose parts are empty because of a variable', () => {
  // What Chromium reports for `background: var(--x) !important; color: red`.
  const values: Record<string, string> = {
    'background': 'var(--x)',
    'background-image': '',
    'background-color': '',
    'color': 'red',
  };
  const style = Object.assign(['background-image', 'background-color', 'color'], {
    getPropertyValue: (name: string) => values[name] ?? '',
    getPropertyPriority: (name: string) =>
      name.startsWith('background') ? 'important' : '',
  });
  expect(readDeclarations(style)).toEqual([
    ['background', 'var(--x)', true],
    ['color', 'red', false],
  ]);
});
