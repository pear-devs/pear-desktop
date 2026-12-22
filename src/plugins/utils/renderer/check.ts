import type { MenuNavigationItemRendererNavigationEndpoint } from '@/types/datahost-get-state';

const getMenuEndpoints = (menu: ParentNode) =>
  menu.querySelectorAll<
    HTMLAnchorElement & { data?: MenuNavigationItemRendererNavigationEndpoint }
  >('#navigation-endpoint');

export const getMenuVideoId = (menu: ParentNode) => {
  let watchVideoId: string | undefined;
  for (const { data } of getMenuEndpoints(menu)) {
    if (data?.addToPlaylistEndpoint?.videoId) {
      return data.addToPlaylistEndpoint.videoId;
    }
    watchVideoId ||= data?.watchEndpoint?.videoId;
  }
  return watchVideoId;
};

export const isMusicOrVideoTrack = () =>
  Array.from(document.querySelectorAll('tp-yt-paper-listbox')).some(
    getMenuVideoId,
  );

export const isAlbumOrPlaylist = (menu: ParentNode) => {
  for (const { data } of getMenuEndpoints(menu)) {
    if (data?.addToPlaylistEndpoint?.playlistId) {
      return true;
    }
  }
  return false;
};

export const isPlayerMenu = (menu?: HTMLElement | null) => {
  return (
    menu?.parentElement as
      | (HTMLElement & {
          ytEventForwardingBehavior: {
            forwarder_: {
              eventSink: HTMLElement;
            };
          };
        })
      | null
  )?.ytEventForwardingBehavior?.forwarder_?.eventSink?.matches(
    'ytmusic-menu-renderer.ytmusic-player-bar',
  );
};
