// Shared helpers for the production smoke suite.
// Keep these dependency-free of the app's own ESM modules: src/js/infra/config.js
// reads `import.meta.env.VITE_GP_PRIVATE_KEY`, which throws under plain Node
// (Playwright's config/test files aren't run through Vite), so storage keys
// below are copied literals — see src/js/infra/config.js for the source of truth.
import { WIDE_TAG_ALBUMS } from '../tests-lib/albums.js';

const STORAGE_KEY = 'gp_albums';
const DONE_KEY = 'gp_done';

// A resolver origin distinct from the app origin — errors/4xx here matter
// just as much as app-origin ones (it's the signal for signing-key drift or
// a dead Pi), everything else (MusicBrainz, cover art CDNs, Spotify) is ignored
// so third-party flakiness never reddens a deploy.
const RESOLVER_ORIGIN = 'https://api-groovepede.gregolsky.pl';

/**
 * Watches a page for the failure signals this suite cares about and returns
 * a live array of human-readable strings. Call once per test, right after
 * the page is created, then assert `expect(errors).toEqual([])`.
 *
 * Deliberately ignored:
 *  - console.warn (the known "Manifest: Enctype…" warning on every load)
 *  - failed requests (MusicBrainz is often busy: 503) to any origin other than the app itself or the resolver
 */
export function watchForErrors(page, baseURL) {
  const errors = [];
  const appOrigin = new URL(baseURL).origin;
  const isOurs = url => {
    try { return [appOrigin, RESOLVER_ORIGIN].includes(new URL(url).origin); } catch { return false; }
  };

  page.on('pageerror', (err) => {
    errors.push(`pageerror: ${err.message}`);
  });

  page.on('console', (msg) => {
    if (msg.type() !== 'error') return;
    // Chrome logs every failed request here too, located at the request's URL.
    if (msg.text().startsWith('Failed to load resource') && !isOurs(msg.location().url)) return;
    errors.push(`console.error: ${msg.text()}`);
  });

  page.on('response', (res) => {
    if (res.status() < 400 || !isOurs(res.url())) return;
    errors.push(`http ${res.status()}: ${res.request().method()} ${res.url()}`);
  });

  return errors;
}

/**
 * Seeds localStorage with WIDE_TAG_ALBUMS before the app boots, so the test
 * lands on the populated view (not the empty-queue landing) with zero API
 * calls — tagsCheckedAt is fresh, so boot enrichment skips them.
 * Must be called before page.goto().
 */
export async function seedAlbums(page, { done = 2 } = {}) {
  await page.addInitScript(
    ({ albums, storageKey, doneKey, done }) => {
      localStorage.setItem(storageKey, JSON.stringify(albums));
      localStorage.setItem(doneKey, String(done));
    },
    { albums: WIDE_TAG_ALBUMS.map(a => ({ ...a, tagsCheckedAt: new Date().toISOString() })), storageKey: STORAGE_KEY, doneKey: DONE_KEY, done }
  );
}
