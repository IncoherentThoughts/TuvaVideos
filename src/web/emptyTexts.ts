/** The Library grid with nothing to show: an empty library is told apart from filters that match nothing. */
export function emptyGridText(videoCount: number, rootCount: number): string {
  if (videoCount > 0) return "No Videos match these filters.";
  return rootCount > 0 ? "No Videos were found in the folder yet." : "No Videos yet.";
}

/** The line about the Song at the top of its Lyrics page. Nothing while the Song loads or when it is unknown. */
export function songSourceText(song: { local: boolean; videos: unknown[] } | null): string {
  if (!song) return "";
  const local = song.local ? "A local Song: created in this library, not in the archive. " : "";
  if (song.videos.length === 0) return `${local}No Video in your library performs this Song.`;
  return song.local ? local : "Lyrics from the archive.";
}
