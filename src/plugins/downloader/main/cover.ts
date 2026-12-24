export async function getOptionalCover(
  url: string | null | undefined,
  load: (url: string) => Promise<Buffer | null>,
) {
  if (!url) return null;

  // A failed artwork request should not discard the converted MP3.
  return load(url).catch(() => null);
}
