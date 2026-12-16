/**
 * Background genre enrichment: Deezer's genres for the album, falling back to
 * TheAudioDB's for the artist, merged into the stored album. (Last.fm, the
 * old source, went Pro-only on 2026-12-01.)
 */
import { fetchAudiodbArtist, fetchDeezerArtistData, audiodbTags, deezerTags } from '../infra/api.js';
import { loadAlbums, updateAlbum } from '../infra/storage.js';
import { isApiError } from '../lib/api-error.js';
import { primaryArtistOf, deezerAlbumId, needsTagEnrichment } from '../domain/albums.js';

/** Concatenate tag lists, keeping the first occurrence of each tag, in order. */
const mergeUnique = (...lists) => [...new Set(lists.flat())];

// Fetch genre tags in the background and update the saved album.
// onUpdate() is called after storage is written so the caller can re-render.
export async function enrichTags(albumId, artistName, onUpdate) {
  if (!artistName) return; // extraction can succeed with a title but no artist
  const primaryArtist = primaryArtistOf(artistName);

  const snapshot = loadAlbums().find(x => x.id === albumId);
  if (!snapshot) return;
  const deezerId = deezerAlbumId(snapshot);

  // Deezer first: album-specific, and its genres need the exact album (its
  // search carries none). TheAudioDB only when Deezer gave nothing — its free
  // key allows 30 req/min, shared with the explore card's artist bio, so
  // boot enrichment of a whole queue must not spend it needlessly.
  const dz = deezerId ? await fetchDeezerArtistData(primaryArtist, deezerId) : null;
  let tags = dz && !isApiError(dz) ? deezerTags(dz.genres, primaryArtist) : [];
  const adb = tags.length ? null : await fetchAudiodbArtist(primaryArtist);
  if (adb && !isApiError(adb)) tags = audiodbTags(adb, primaryArtist);

  // Every source asked answered, so this album has been checked even if
  // nothing turned up — stamped so boot doesn't re-ask on every launch.
  // After any failure there's no stamp, and the next boot retries.
  const checked = !isApiError(adb) && !isApiError(dz);
  if (!tags.length && !checked) return;
  // Commit in one synchronous step against the record as it is NOW, not the
  // snapshot: the awaits above can take seconds under throttling, and the
  // queue may have changed meanwhile (updateAlbum is a no-op if it's gone).
  // Existing (resolver-supplied) tags stay first: enrichment, not replacement.
  const saved = updateAlbum(albumId, a => {
    a.tags = mergeUnique(a.tags || [], tags).slice(0, 7);
    if (checked) a.tagsCheckedAt = new Date().toISOString();
  });
  if (saved && tags.length) onUpdate?.();
}

/** Enrich every queued album that still needs genre tags (see needsTagEnrichment). */
export function enrichUntagged(onUpdate) {
  for (const album of loadAlbums().filter(a => needsTagEnrichment(a))) {
    enrichTags(album.id, album.artist, onUpdate);
  }
}
