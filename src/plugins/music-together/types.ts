export type Profile = {
  id: string;
  handleId: string;
  name: string;
  thumbnail: string;
};
export type VideoData = {
  videoId: string;
  ownerId: string;
};
export type Permission = 'host-only' | 'playlist' | 'all';

export const getDefaultProfile = (
  connectionID: string,
  id: string = crypto.randomUUID(),
): Profile => {
  const name = `Guest ${id.slice(0, 4)}`;

  return {
    id: connectionID,
    handleId: `#music-together:${id}`,
    name,
    thumbnail:
      'data:image/svg+xml,' +
      encodeURIComponent(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40"><circle cx="20" cy="20" r="20" fill="#43507c"/><circle cx="20" cy="14" r="7" fill="white"/><path d="M7 35a13 13 0 0 1 26 0" fill="white"/></svg>',
      ),
  };
};
