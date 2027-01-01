/**
 * Genre tags from MusicBrainz, looked up in the background. /v1/tags adds a
 * job and answers "pending"; one worker sends MusicBrainz at most one request
 * a second for the whole Pi (its limit is per IP), retries while it is busy,
 * and puts the answer in the shared cache, where the next /v1/tags finds it.
 * Jobs live in SQLite, so a restart or deploy loses none.
 */

import { createHmac, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { normalizeArtist, normalizeAlbumTitle, stripEdition } from './crosslink.mjs';
import { MUSICBRAINZ_BASE, fetchUpstream } from './upstream.mjs';
import { NOOP_LOGGER } from './logger.mjs';

export const TAGS_TTL_S    = 60 * 60 * 24 * 60; // 60 days
export const NO_TAGS_TTL_S = 60 * 60 * 24 * 7;  // a week — people keep tagging albums
export const MAX_JOBS            = 500;
export const MAX_JOBS_PER_CLIENT = 50;

const STEP_GAP_MS  = 1100;                 // just over MusicBrainz's 1 request/s
const RETRY_WAIT_S = [5, 30, 120, 600, 3600]; // the last one repeats
const GIVE_UP_S    = 60 * 60 * 24;
const WARN_JOBS    = MAX_JOBS * 0.8;
const STATS_MS     = 60 * 60 * 1000;

// Lucene phrase: only \ and " are special inside the quotes.
const phrase = s => `"${s.replace(/[\\"]/g, '\\$&')}"`;

/** Ask MusicBrainz for one album's tags, most votes first. Throws on any failure. */
async function fetchTags({ artist, title, year }, fetchImpl) {
  const params = new URLSearchParams({
    query: `releasegroup:${phrase(stripEdition(title))} AND artist:${phrase(artist)}`, fmt: 'json', limit: '10',
  });
  const groups = JSON.parse(await fetchUpstream(`${MUSICBRAINZ_BASE}/release-group?${params}`, fetchImpl))?.['release-groups'];
  if (!Array.isArray(groups)) throw new Error('no release-groups in the answer');

  const wantArtist = normalizeArtist(artist);
  const wantTitle  = normalizeAlbumTitle(title);
  const matches = groups.filter(g =>
    normalizeAlbumTitle(g?.title) === wantTitle &&
    (g['artist-credit'] || []).some(c => [c?.name, c?.artist?.name].some(n => normalizeArtist(n) === wantArtist)));
  const match = matches.find(g => year && g['first-release-date']?.startsWith(String(year))) || matches[0];
  return (match?.tags || []).filter(t => t?.count > 0).sort((a, b) => b.count - a.count).map(t => t.name);
}

/** An IPv6 address's /64, since one home connection has all of it; anything else unchanged. */
function network(ip) {
  if (!ip.includes(':') || ip.includes('.')) return ip;
  const [head, tail] = ip.split('::').map(half => half.split(':').filter(Boolean));
  const groups = tail ? [...head, ...Array(Math.max(0, 8 - head.length - tail.length)).fill('0'), ...tail] : head;
  return groups.slice(0, 4).join(':');
}

/**
 * @param {string} dbPath  the cache's database file, or ':memory:' in tests
 * @param {{put(k,body,ttlS):Promise<void>}} p.cache  where finished tags go
 */
export function createTagQueue(dbPath, { cache, fetchImpl = fetch, logger = NOOP_LOGGER, now = () => Math.floor(Date.now() / 1000) }) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS tag_jobs (
      k       TEXT PRIMARY KEY,
      artist  TEXT    NOT NULL,
      title   TEXT    NOT NULL,
      year    INTEGER,
      client  TEXT    NOT NULL,
      tries   INTEGER NOT NULL DEFAULT 0,
      next_at INTEGER NOT NULL,
      created INTEGER NOT NULL
    );
  `);
  const has    = db.prepare('SELECT 1 FROM tag_jobs WHERE k = ?');
  const counts = db.prepare('SELECT count(*) AS total, coalesce(sum(client = ?), 0) AS mine, min(created) AS oldest FROM tag_jobs');
  const insert = db.prepare('INSERT INTO tag_jobs (k, artist, title, year, client, next_at, created) VALUES (?, ?, ?, ?, ?, ?, ?)');
  const remove = db.prepare('DELETE FROM tag_jobs WHERE k = ?');
  const expire = db.prepare('DELETE FROM tag_jobs WHERE created < ?');
  const retry  = db.prepare('UPDATE tag_jobs SET tries = tries + 1, next_at = ? WHERE k = ?');
  // Each client's first due job, then one client at random, so a long list
  // can't hold everyone else up. Within a client, new jobs go before retries.
  const next = db.prepare(`
    SELECT * FROM (
      SELECT *, row_number() OVER (PARTITION BY client ORDER BY tries > 0, next_at, created) AS turn
      FROM tag_jobs WHERE next_at <= ?
    ) WHERE turn = 1 ORDER BY random() LIMIT 1`);

  // Clients are only told apart, never identified: the address is hashed with
  // a key that is never written down and changes on every start.
  const salt = randomBytes(32);
  const clientId = ip => createHmac('sha256', salt).update(network(ip || '')).digest('base64url');

  const stats = { found: 0, empty: 0, failed: 0, givenUp: 0, rejected: 0 };

  /** @returns {'queued'|'client-full'|'full'}  'queued' also when it already was */
  function add({ key, artist, title, year, ip }) {
    if (has.get(key)) return 'queued';
    const client = clientId(ip);
    const { total, mine } = counts.get(client);
    if (total >= MAX_JOBS || mine >= MAX_JOBS_PER_CLIENT) {
      stats.rejected++;
      return total >= MAX_JOBS ? 'full' : 'client-full';
    }
    insert.run(key, artist, title, year || null, client, now(), now());
    if (total + 1 === WARN_JOBS) logger.warn({ jobs: total + 1, max: MAX_JOBS }, 'tag queue nearly full');
    return 'queued';
  }

  /** Do one due job, if there is one: at most one MusicBrainz request. Never throws. */
  async function step() {
    try {
      const givenUp = Number(expire.run(now() - GIVE_UP_S).changes);
      if (givenUp) {
        stats.givenUp += givenUp;
        logger.warn({ jobs: givenUp }, 'tag jobs given up');
      }
      const job = next.get(now());
      if (!job) return;
      let tags;
      try {
        tags = await fetchTags(job, fetchImpl);
        await cache.put(job.k, { tags }, tags.length ? TAGS_TTL_S : NO_TAGS_TTL_S);
      } catch (err) {
        stats.failed++;
        retry.run(now() + RETRY_WAIT_S[Math.min(job.tries, RETRY_WAIT_S.length - 1)], job.k);
        logger.warn({ artist: job.artist, title: job.title, tries: job.tries + 1, status: err.status, err: err.message, cause: err.cause?.message },
          'tag lookup failed, will retry');
        return;
      }
      remove.run(job.k);
      stats[tags.length ? 'found' : 'empty']++;
    } catch (err) {
      logger.error({ err: err.message, stack: err.stack }, 'tag worker error');
    }
  }

  function logStats() {
    if (!Object.values(stats).some(Boolean)) return;
    const { total, oldest } = counts.get('');
    logger.info({ ...stats, jobs: total, oldestS: oldest == null ? 0 : now() - oldest }, 'tag queue, last hour');
    for (const k of Object.keys(stats)) stats[k] = 0;
  }

  return {
    add,
    step,
    /** Start the one worker. Each step is timed from the end of the last, so they never overlap. */
    start() {
      const loop = async () => { await step(); setTimeout(loop, STEP_GAP_MS).unref(); };
      loop();
      setInterval(logStats, STATS_MS).unref();
    },
    // Test-only.
    _rows: () => db.prepare('SELECT * FROM tag_jobs').all(),
    _close: () => db.close(),
  };
}
