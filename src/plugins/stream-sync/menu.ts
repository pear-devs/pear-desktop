import { clipboard, type MenuItemConstructorOptions } from 'electron';

import { getDebugInfo } from './backend';
import { DIRECTORY_TAGS } from './protocol';
import {
  IPC,
  buildInviteLink,
  normalizeConfig,
  tagLabel,
  type StreamSyncConfig,
  type StreamSyncMode,
} from './types';

import type { MenuContext } from '@/types/contexts';

export const menu = async (
  ctx: MenuContext<StreamSyncConfig>,
): Promise<MenuItemConstructorOptions[]> => {
  const config = normalizeConfig(await ctx.getConfig());
  const invite = buildInviteLink(config.room, config.relay);

  const update = (patch: Partial<Omit<StreamSyncConfig, 'enabled'>>): void => {
    Promise.resolve(ctx.setConfig(patch))
      .then(() => ctx.refresh())
      .catch((err: unknown) => {
        console.error('[stream-sync] set config failed:', err);
      });
  };
  const setMode = (mode: StreamSyncMode): void => update({ mode });

  const tagItems: MenuItemConstructorOptions[] = DIRECTORY_TAGS.map((tag) => ({
    label: tagLabel(tag),
    type: 'radio',
    checked: config.tag === tag,
    click() {
      update({ tag });
    },
  }));

  return [
    {
      label: 'Open StreamSync Panel',
      click() {
        ctx.window.webContents.send(IPC.openPanel);
      },
    },
    {
      label: 'Browse Public Directory',
      click() {
        ctx.window.webContents.send(IPC.openPanel, 'directory');
      },
    },
    {
      label: 'Join Random Room',
      click() {
        // The renderer picks a random live room from the loaded directory
        // (respecting the active genre filter) and joins it as listener.
        ctx.window.webContents.send(IPC.openPanel, 'random');
      },
    },
    { type: 'separator' },
    {
      label: 'Mode',
      type: 'submenu',
      submenu: [
        {
          label: 'Off',
          type: 'radio',
          checked: config.mode === 'off',
          click() {
            setMode('off');
          },
        },
        {
          label: 'Host',
          type: 'radio',
          checked: config.mode === 'host',
          click() {
            setMode('host');
          },
        },
        {
          label: 'Listener',
          type: 'radio',
          checked: config.mode === 'listener',
          click() {
            setMode('listener');
          },
        },
      ],
    },
    {
      label: config.room ? `Room ID: ${config.room}` : 'Room ID: (not set)',
      enabled: false,
    },
    {
      label: invite ? 'Copy Invite Link' : 'Copy Invite Link (set room first)',
      enabled: invite.length > 0,
      async click() {
        // Recompute from fresh config: this template can outlive a room or
        // relay change made elsewhere (settings panel, another window).
        const fresh = normalizeConfig(await ctx.getConfig());
        const link = buildInviteLink(fresh.room, fresh.relay);
        if (link) clipboard.writeText(link);
      },
    },
    {
      label: 'Stream Mode (-2.5s offset)',
      type: 'checkbox',
      checked: config.streamMode,
      click(item) {
        update({ streamMode: item.checked });
      },
    },
    {
      label: 'List in Public Directory',
      type: 'checkbox',
      checked: config.listed,
      click(item) {
        update({ listed: item.checked });
      },
    },
    {
      label: `Directory Tag: ${tagLabel(config.tag)}`,
      type: 'submenu',
      submenu: tagItems,
    },
    { type: 'separator' },
    {
      label: 'Copy Debug Info',
      click() {
        clipboard.writeText(getDebugInfo());
      },
    },
  ];
};
