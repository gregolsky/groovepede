/**
 * Background genre enrichment: MusicBrainz's crowd-voted tags for the album,
 * topped up with Deezer's genres, falling back to TheAudioDB's for the artist,
 * merged into the stored album. (Last.fm, the old source, went Pro-only on
 * 2026-12-01.)
 */
import { fetchMusicbrainzTags, fetchAudiodbArtist, fetchDeezerArtistData, audiodbTags, deezerTags } from '../infra/api.js';
import { loadAlbums, updateAlbum } from '../infra/storage.js';
import { isApiError } from '../lib/api-error.js';
import { primaryArtistOf, deezerAlbumId, needsTagEnrichment, ENOUGH_TAGS } from '../domain/albums.js';

/** Concatenate tag lists, keeping the first occurrence of each tag, in order. */
const mergeUnique = (...lists) => [...new Set(lists.flat())];

const RETRY_INTERVAL_MS = 30_000;
const MAX_RETRIES = 5;
const sleep = ms => new Promise(r => setTimeout(r, ms));

const retries = new Map(); // albumId → { artistName, onUpdate, tries }
let retrying = false;

/**
 * Fetch genre tags in the background and update the saved album.
 * onUpdate() is called after storage is written so the caller can re-render.
 * If a source failed (MusicBrainz is often busy), whatever the others gave is
 * saved now and the album is retried while the app stays open.
 */
export async function enrichTags(albumId, artistName, onUpdate) {
  if (await enrichOnce(albumId, artistName, onUpdate)) return;
  retries.set(albumId, { artistName, onUpdate, tries: 0 });
  if (!retrying) runRetries();
}

/** One loop for every failed album, so a busy source never gets a burst of retries. */
async function runRetries() {
  retrying = true;
  try {
    while (retries.size) {
      await sleep(RETRY_INTERVAL_MS);
      for (const [id, r] of [...retries]) {
        if (await enrichOnce(id, r.artistName, r.onUpdate) || ++r.tries >= MAX_RETRIES) retries.delete(id);
      }
    }
  } finally {
    retrying = false;
  }
}

/** One pass over the sources. Resolves to false when one failed and is worth retrying. */
async function enrichOnce(albumId, artistName, onUpdate) {
  if (!artistName) return true; // extraction can succeed with a title but no artist
  const primaryArtist = primaryArtistOf(artistName);

  const snapshot = loadAlbums().find(x => x.id === albumId);
  if (!snapshot) return true;
  const deezerId = deezerAlbumId(snapshot);

  // MusicBrainz first: album-specific and detailed. Deezer, usually one broad
  // genre, only tops up a thin answer; it needs the exact album (its search
  // carries no genres). TheAudioDB only when both gave nothing — its free
  // key allows 30 req/min, shared with the explore card's artist bio, so
  // boot enrichment of a whole queue must not spend it needlessly.
  const mb = snapshot.title ? await fetchMusicbrainzTags(primaryArtist, snapshot.title, snapshot.year) : [];
  let tags = isApiError(mb) ? [] : mb;
  const dz = deezerId && tags.length < ENOUGH_TAGS ? await fetchDeezerArtistData(primaryArtist, deezerId) : null;
  if (dz && !isApiError(dz)) tags = mergeUnique(tags, deezerTags(dz.genres, primaryArtist));
  const adb = tags.length ? null : await fetchAudiodbArtist(primaryArtist);
  if (adb && !isApiError(adb)) tags = audiodbTags(adb, primaryArtist);

  // Every source asked answered, so this album has been checked even if
  // nothing turned up — stamped so boot doesn't re-ask on every launch.
  // After any failure there's no stamp, so if the retries run out too, the
  // next boot asks again.
  const checked = ![mb, dz, adb].some(isApiError);
  if (!tags.length && !checked) return false;
  // Commit in one synchronous step against the record as it is NOW, not the
  // snapshot: the awaits above can take seconds under throttling, and the
  // queue may have changed meanwhile (updateAlbum is a no-op if it's gone).
  // Existing (resolver-supplied) tags stay first: enrichment, not replacement.
  const saved = updateAlbum(albumId, a => {
    a.tags = mergeUnique(a.tags || [], tags).slice(0, 7);
    if (checked) a.tagsCheckedAt = new Date().toISOString();
  });
  if (saved && tags.length) onUpdate?.();
  return checked;
}

/**
 * Enrich every queued album that still needs genre tags (see needsTagEnrichment).
 * One at a time: MusicBrainz's throttle queue is shared with the add flow's
 * fallback, which must not wait behind a whole queue's worth of lookups.
 */
export async function enrichUntagged(onUpdate) {
  for (const album of loadAlbums().filter(a => needsTagEnrichment(a))) {
    await enrichTags(album.id, album.artist, onUpdate);
  }
}
