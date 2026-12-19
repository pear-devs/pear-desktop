import { expect, test } from '@playwright/test';
import { Window } from 'happy-dom';

import { injectRm3 } from '../scripts/rm3/rm3.js';

test('RM3 reuses playlist rows but creates fresh menu actions', async () => {
  const window = new Window();
  const { HTMLElement } = window;
  const action = 'ytmusic-menu-service-item-renderer';
  const row = 'ytmusic-responsive-list-item-renderer';

  // Model YouTube Music's component factory and detach hook.
  class Renderer extends HTMLElement {
    hostElement = this;
    isAttached = false;
    detached() {}
    createComponent_(
      type: string | { component: string },
      _data?: unknown,
      _options?: unknown,
    ) {
      return document.createElement(
        typeof type === 'string' ? type : type.component,
      );
    }
  }
  for (const tag of [
    action,
    row,
    'ytmusic-menu-popup-renderer',
    'ytmusic-playlist-shelf-renderer',
  ]) {
    window.customElements.define(tag, class extends Renderer {});
  }

  const now = Date.now;
  const document = {
    body: window.document.body,
    createElement: (tag: string) =>
      window.document.createElement(tag) as Renderer,
  };
  Object.assign(globalThis, { document, HTMLElement });
  try {
    injectRm3();
    const menu = document.createElement('ytmusic-menu-popup-renderer');
    const shelf = document.createElement('ytmusic-playlist-shelf-renderer');
    const oldAction = menu.createComponent_(action);
    const oldRow = shelf.createComponent_(row);
    oldAction.detached();
    oldRow.detached();

    // Let RM3's deferred check run after the four-second reuse delay.
    Date.now = () => now() + 5000;
    await Promise.resolve();

    expect(menu.createComponent_({ component: action })).not.toBe(oldAction);
    expect(shelf.createComponent_(row)).toBe(oldRow);
  } finally {
    Date.now = now;
    Reflect.deleteProperty(globalThis, 'document');
    Reflect.deleteProperty(globalThis, 'HTMLElement');
    await window.happyDOM.close();
  }
});
