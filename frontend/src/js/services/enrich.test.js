import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { enrichTags, enrichUntagged } from './enrich.js';
import { _setThrottles } from '../infra/api.js';
import { loadAlbums } from '../infra/storage.js';

/** No-op throttles, so pacing never slows or bleeds between tests. */
const noopThrottle = () => ({ run: fn => fn(), coolingDown: () => false });
function resetThrottles() {
  _setThrottles({ resolver: noopThrottle(), musicbrainz: noopThrottle(), audiodb: noopThrottle(), deezer: noopThrottle() });
}

const DEEZER_LINK = { deezer: { url: 'https://www.deezer.com/album/302127', nativeUri: null } };

describe('enrichTags', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.useFakeTimers();
    resetThrottles();
    vi.stubGlobal('localStorage', {
      _store: {},
      getItem(k) { return this._store[k] ?? null; },
      setItem(k, v) { this._store[k] = v; },
      removeItem(k) { delete this._store[k]; },
    });
  });
  afterEach(async () => {
    await vi.runAllTimersAsync(); // let any retry loop finish, it is module state
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function seed(...records) {
    localStorage.setItem('gp_albums', JSON.stringify(records.map(r => ({
      sourceUrl: 'https://open.spotify.com/album/x', title: 'OK Computer', artist: 'Radiohead',
      cover: null, year: null, tags: [], addedAt: '2024-01-01T00:00:00.000Z', links: DEEZER_LINK, ...r,
    }))));
  }

  /**
   * Answer by host — the sources are asked in turn. A source given as
   * a number fails with that status; `onCall` runs before each answer.
   */
  function route({ musicbrainz = { 'release-groups': [] }, audiodb = { artists: [] }, deezer = { image: null, genres: [] }, onCall } = {}) {
    return vi.spyOn(globalThis, 'fetch').mockImplementation(async url => {
      onCall?.(String(url));
      const body = String(url).includes('musicbrainz.org') ? musicbrainz : String(url).includes('theaudiodb.com') ? audiodb : deezer;
      return typeof body === 'number' ? { ok: false, status: body } : { ok: true, status: 200, json: async () => body };
    });
  }
  const mbTags = (...names) => ({ 'release-groups': [{
    title: 'OK Computer', 'artist-credit': [{ name: 'Radiohead' }], tags: names.map(name => ({ name, count: 1 })),
  }] });
  const hosts = spy => spy.mock.calls.map(([url]) => new URL(url).hostname);

  it('asks nobody else when MusicBrainz has enough tags', async () => {
    seed({ id: 'album-1' });
    const spy = route({ musicbrainz: mbTags('art rock', 'electronic', 'experimental') });
    await enrichTags('album-1', 'Radiohead');
    expect(loadAlbums()[0].tags).toEqual(['art rock', 'electronic', 'experimental']);
    expect(loadAlbums()[0].tagsCheckedAt).toBeDefined();
    expect(hosts(spy)).toEqual(['musicbrainz.org']);
  });

  it('tops up a thin MusicBrainz answer with Deezer genres', async () => {
    seed({ id: 'album-1' });
    route({ musicbrainz: mbTags('art rock'), deezer: { genres: ['Alternative'] } });
    await enrichTags('album-1', 'Radiohead');
    expect(loadAlbums()[0].tags).toEqual(['art rock', 'alternative']);
  });

  it('saves Deezer genres without a stamp when MusicBrainz failed, so the next boot retries', async () => {
    seed({ id: 'album-1' });
    route({ musicbrainz: 503, deezer: { genres: ['Electro'] } });
    await enrichTags('album-1', 'Radiohead');
    expect(loadAlbums()[0].tags).toEqual(['electro']);
    expect(loadAlbums()[0].tagsCheckedAt).toBeUndefined();

    route({ musicbrainz: mbTags('bitpop', 'electropunk', 'chiptune') });
    await enrichUntagged();
    expect(loadAlbums()[0].tags).toEqual(['electro', 'bitpop', 'electropunk', 'chiptune']);
  });

  it('retries a failed album while the app is open, until every source answers', async () => {
    seed({ id: 'album-1' });
    route({ musicbrainz: 503, deezer: { genres: ['Electro'] } });
    const onUpdate = vi.fn();
    await enrichTags('album-1', 'Radiohead', onUpdate);
    expect(loadAlbums()[0].tags).toEqual(['electro']); // fallback shows at once

    const spy = route({ musicbrainz: mbTags('bitpop', 'electropunk', 'chiptune') });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(loadAlbums()[0].tags).toEqual(['electro', 'bitpop', 'electropunk', 'chiptune']);
    expect(loadAlbums()[0].tagsCheckedAt).toBeDefined();
    expect(onUpdate).toHaveBeenCalledTimes(2);

    spy.mockClear();
    await vi.runAllTimersAsync();
    expect(spy).not.toHaveBeenCalled(); // done, no further asking
  });

  it('gives up after 5 retries, and drops an album that left the queue', async () => {
    seed({ id: 'album-1', links: {} }, { id: 'album-2', links: {} });
    const spy = route({ audiodb: 500 }); // one MusicBrainz + one TheAudioDB call per pass
    await enrichTags('album-1', 'Radiohead');
    await enrichTags('album-2', 'Radiohead');
    localStorage.setItem('gp_albums', JSON.stringify(loadAlbums().filter(a => a.id === 'album-1')));
    spy.mockClear();
    await vi.runAllTimersAsync();
    expect(spy).toHaveBeenCalledTimes(5 * 2);
  });

  const adb = (fields) => ({ artists: [{ strArtist: 'Radiohead', ...fields }] });

  it('uses the album\'s Deezer genres and leaves TheAudioDB\'s rate limit alone', async () => {
    seed({ id: 'album-1' });
    const spy = route({ audiodb: adb({ strGenre: 'Alternative Rock' }), deezer: { genres: ['Rock', 'Alternative'] } });
    const onUpdate = vi.fn();
    await enrichTags('album-1', 'Radiohead', onUpdate);
    expect(loadAlbums()[0].tags).toEqual(['rock', 'alternative']);
    expect(hosts(spy)).not.toContain('www.theaudiodb.com');
    expect(onUpdate).toHaveBeenCalledOnce();
  });

  it('falls back to TheAudioDB\'s artist genres when Deezer has none', async () => {
    seed({ id: 'album-1' });
    route({ audiodb: adb({ strGenre: 'Alternative Rock', strStyle: 'Rock/Pop' }), deezer: { genres: [] } });
    await enrichTags('album-1', 'Radiohead');
    expect(loadAlbums()[0].tags).toEqual(['alternative rock', 'rock', 'pop']);
    expect(loadAlbums()[0].tagsCheckedAt).toBeDefined();
  });

  it('keeps existing resolver-supplied tags first, collapsing case-only duplicates', async () => {
    seed({ id: 'album-1', tags: ['Rock', 'Post-Rock'] });
    route({ deezer: { genres: ['rock', 'Electronic'] } });
    await enrichTags('album-1', 'Radiohead');
    expect(loadAlbums()[0].tags).toEqual(['rock', 'post-rock', 'electronic']);
  });

  it('caps merged tags at 7', async () => {
    seed({ id: 'album-1' });
    route({ deezer: { genres: [1, 2, 3, 4, 5, 6, 7, 8].map(n => `genre-${n}`) } });
    await enrichTags('album-1', 'Radiohead');
    expect(loadAlbums()[0].tags).toHaveLength(7);
  });

  it('stamps tagsCheckedAt when every source answered, even with nothing to add', async () => {
    seed({ id: 'album-1' });
    route();
    const onUpdate = vi.fn();
    await enrichTags('album-1', 'Radiohead', onUpdate);
    const album = loadAlbums()[0];
    expect(album.tags).toEqual([]);
    expect(Date.parse(album.tagsCheckedAt)).not.toBeNaN();
    expect(onUpdate).not.toHaveBeenCalled(); // nothing visible changed
  });

  it('saves what it got but leaves no stamp when a source failed, so the next boot retries', async () => {
    seed({ id: 'album-1' });
    route({ audiodb: adb({ strGenre: 'Rock' }), deezer: 503 });
    await enrichTags('album-1', 'Radiohead');
    expect(loadAlbums()[0].tags).toEqual(['rock']);
    expect(loadAlbums()[0].tagsCheckedAt).toBeUndefined();
  });

  it('leaves no stamp when TheAudioDB failed after Deezer found nothing', async () => {
    seed({ id: 'album-1' });
    route({ audiodb: 500, deezer: { genres: [] } });
    await enrichTags('album-1', 'Radiohead');
    expect(loadAlbums()[0].tagsCheckedAt).toBeUndefined();
  });

  it('skips Deezer when the album has no Deezer link', async () => {
    seed({ id: 'album-1', links: {} });
    const spy = route({ audiodb: adb({ strGenre: 'Alternative Rock' }) });
    await enrichTags('album-1', 'Radiohead');
    expect(hosts(spy)).toEqual(['musicbrainz.org', 'www.theaudiodb.com']);
    expect(loadAlbums()[0].tags).toEqual(['alternative rock']);
    expect(loadAlbums()[0].tagsCheckedAt).toBeDefined();
  });

  it('does not undo queue changes made while it was awaiting the network (lost update)', async () => {
    seed({ id: 'album-1' }, { id: 'album-2' });
    route({
      deezer: { genres: ['Rock'] },
      onCall: url => {
        if (!url.includes('/v1/artist')) return;
        // Mid-enrichment: album-2 marked Done, album-3 added.
        const now = JSON.parse(localStorage.getItem('gp_albums')).filter(a => a.id !== 'album-2');
        now.push({ ...now[0], id: 'album-3', tags: [] });
        localStorage.setItem('gp_albums', JSON.stringify(now));
      },
    });
    await enrichTags('album-1', 'Radiohead');
    expect(loadAlbums().map(a => a.id)).toEqual(['album-1', 'album-3']);
    expect(loadAlbums()[0].tags).toEqual(['rock']);
  });

  it('returns early without fetching when artistName is falsy', async () => {
    seed({ id: 'album-1' });
    const spy = vi.spyOn(globalThis, 'fetch');
    const onUpdate = vi.fn();
    await enrichTags('album-1', '', onUpdate);
    expect(spy).not.toHaveBeenCalled();
    expect(onUpdate).not.toHaveBeenCalled();
  });

  it('does nothing when the album id is not in storage', async () => {
    const spy = route({ deezer: { genres: ['Rock'] } });
    const onUpdate = vi.fn();
    await enrichTags('missing-id', 'Radiohead', onUpdate);
    expect(spy).not.toHaveBeenCalled();
    expect(onUpdate).not.toHaveBeenCalled();
    expect(loadAlbums()).toEqual([]);
  });
});
