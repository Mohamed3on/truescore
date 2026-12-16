import { test, expect } from 'bun:test';
import { Database } from 'bun:sqlite';
import { rmSync } from 'fs';
import type { Chip } from '@truescore/gmaps-shared';
import { answerKey, cache, type CacheEntry } from './cache';
import type { ScoreResult } from './gmaps';

// scoreUsable reads only the score's review counts.
const entry = (totalReviews: number): CacheEntry => {
  const counts = { totalReviews, trustedReviews: 0, scorePct: 0 };

  return { name: 'x', scoreTs: 1, score: { featureId: 'x', ...counts, relevant: counts, newest: counts, reviews: [] } };
};

test('scoreUsable: a cached 0-review score is usable only when the histogram confirms 0', () => {
  expect(cache.scoreUsable(entry(0), 0)).toBe(true); // histogram confirms genuinely empty
  expect(cache.scoreUsable(entry(0), 500)).toBe(false); // histogram shows reviews → throttle
  expect(cache.scoreUsable(entry(0), null)).toBe(false); // histogram unknown (preview failed / dead FID) → don't trust
  expect(cache.scoreUsable(entry(0), undefined)).toBe(false);
});

test('scoreUsable: a cached non-empty score is always usable, whatever the histogram', () => {
  for (const t of [null, undefined, 0, 9999]) {
    expect(cache.scoreUsable(entry(42), t)).toBe(true);
  }
});

// --- read-through store: sqlite is the store, the resident Map is a bounded window ---

const scoreOf = (featureId: string, reviews: number): ScoreResult => ({
  featureId,
  totalReviews: reviews,
  trustedReviews: reviews,
  scorePct: 90,
  relevant: { totalReviews: reviews, trustedReviews: reviews, scorePct: 90 },
  newest: { totalReviews: reviews, trustedReviews: reviews, scorePct: 90 },
  reviews: [],
});

// More entries than the resident cap (200), so the earliest ones are guaranteed to
// have been evicted from the in-memory window by the time we read them back.
const IDS = Array.from({ length: 205 }, (_, i) => `read-through-test-${i}`);

for (const [i, id] of IDS.entries()) await cache.putScore(id, `Place ${i}`, scoreOf(id, 10), 10);

test('get() reads through to sqlite for entries evicted from the resident window', () => {
  const first = cache.get(IDS[0]!);
  expect(first?.name).toBe('Place 0');
  expect(first?.score.totalReviews).toBe(10);
});

test('all() lists every place, not just the resident window', () => {
  const listed = cache.all().filter((p) => p.featureId.startsWith('read-through-test-'));
  expect(listed).toHaveLength(IDS.length);
  expect(listed.find((p) => p.featureId === IDS[0])).toMatchObject({ name: 'Place 0', scorePct: 90 });
});

test('a patch applied to an evicted entry preserves the data still on disk', async () => {
  await cache.putSummary(IDS[1]!, { verdict: 'x', highlights: [] });
  const entry = cache.get(IDS[1]!);
  expect(entry?.name).toBe('Place 1'); // survived the read-modify-write
  expect(entry?.summary).toBeDefined();
});

// Chips got the "never trust a 0" rule the score path already had.
const chip = (label: string, count: number, fetched?: number): Chip =>
  ({ label, token: `t-${label}`, count, fetched, score: { totalReviews: fetched ?? 0, trustedReviews: 0, scorePct: 0 } });

test('putHighlights drops chips a throttle emptied, and marks the set short', async () => {
  const fid = 'thr-1';
  await cache.putScore(fid, 'Test Place', { featureId: fid, totalReviews: 10, trustedReviews: 5, scorePct: 40, relevant: { totalReviews: 10, trustedReviews: 5, scorePct: 40 }, newest: { totalReviews: 10, trustedReviews: 5, scorePct: 40 }, reviews: [] }, 10);

  await cache.putHighlights(fid, [chip('good', 12, 12), chip('throttled', 8, 0)]);
  const entry = cache.get(fid)!;

  expect(entry.highlights?.map((h) => h.label)).toEqual(['good']);
  expect(entry.highlightsPartial).toBe(true);
  // Short sets aren't served — the missing topic comes back on the next request
  // instead of rendering red at 0% until the review count drifts.
  expect(cache.highlightsServable(entry)).toBe(false);
});

test('a chip Google itself says is empty is kept — count 0 is not a throttle', async () => {
  const fid = 'thr-2';
  await cache.putScore(fid, 'Test Place', { featureId: fid, totalReviews: 10, trustedReviews: 5, scorePct: 40, relevant: { totalReviews: 10, trustedReviews: 5, scorePct: 40 }, newest: { totalReviews: 10, trustedReviews: 5, scorePct: 40 }, reviews: [] }, 10);

  await cache.putHighlights(fid, [chip('good', 12, 12), chip('genuinely-empty', 0, 0)]);
  const entry = cache.get(fid)!;

  expect(entry.highlights?.map((h) => h.label)).toEqual(['good', 'genuinely-empty']);
  expect(entry.highlightsPartial).toBeUndefined();
  expect(cache.highlightsServable(entry)).toBe(true);
});

test('an all-throttled pass persists nothing rather than blanking the panel', async () => {
  const fid = 'thr-3';
  await cache.putScore(fid, 'Test Place', { featureId: fid, totalReviews: 10, trustedReviews: 5, scorePct: 40, relevant: { totalReviews: 10, trustedReviews: 5, scorePct: 40 }, newest: { totalReviews: 10, trustedReviews: 5, scorePct: 40 }, reviews: [] }, 10);

  await cache.putHighlights(fid, [chip('a', 5, 12)]);
  await cache.putHighlights(fid, [chip('a', 5, 0), chip('b', 9, 0)]);

  expect(cache.get(fid)!.highlights?.map((h) => h.label)).toEqual(['a']);
});

const stat = (n: number, pct = 80) => ({ totalReviews: n, trustedReviews: n, scorePct: pct });

const scrape = (fid: string, relevant: number, newest: number): ScoreResult =>
  ({ featureId: fid, ...stat(relevant + newest), relevant: stat(relevant), newest: stat(newest), reviews: [] });

test('a scrape with one sort empty is a throttle, not a score', async () => {
  expect(await cache.putScore('part-1', 'P', scrape('part-1', 200, 0), 5000)).toBe(false);
  expect(cache.get('part-1')).toBeUndefined();
  expect(cache.scoreUsable({ name: 'x', scoreTs: 1, score: scrape('x', 200, 0) }, 5000)).toBe(false);
  expect(await cache.putScore('part-1', 'P', scrape('part-1', 200, 150), 5000)).toBe(true);
});

test('a sort short of a full page on a place with more is a capped session, not a score', async () => {
  expect(await cache.putScore('cap-1', 'C', scrape('cap-1', 5, 5), 4254)).toBe(false);
  expect(cache.scoreUsable({ name: 'x', scoreTs: 1, score: scrape('x', 5, 5) }, 4254)).toBe(false);
  expect(await cache.putScore('cap-1', 'C', scrape('cap-1', 12, 12), 12)).toBe(true); // a small place, fully read
});

test('putScore never blanks a stored name', async () => {
  await cache.putScore('name-1', 'Kept Name', scrape('name-1', 10, 10), 10);
  await cache.putScore('name-1', '', scrape('name-1', 10, 10), 10); // a bare ?q=&ftid= link
  expect(cache.get('name-1')?.name).toBe('Kept Name');
});

test('searches: an empty result is never cached, and a cached one expires', async () => {
  const search = (n: number, ts = Date.now()) => ({ query: 'pho', totalReviews: n, trustedReviews: n, scorePct: 50, reviews: [], ts });
  await cache.putScore('search-1', 'S', scrape('search-1', 10, 10), 10);
  await cache.putSearch('search-1', 'Pho', search(0)); // what a credless / stale session returns
  expect(cache.get('search-1')?.searches?.pho).toBeUndefined();
  await cache.putSearch('search-1', 'Pho', search(4));
  expect(cache.searchServable(cache.get('search-1')?.searches?.pho)).toBe(true);
  expect(cache.searchServable(search(4, Date.now() - 6 * 24 * 3600_000))).toBe(true); // a week holds
  expect(cache.searchServable(search(4, Date.now() - 8 * 24 * 3600_000))).toBe(false);
  expect(cache.searchServable(search(0))).toBe(false); // a legacy cached empty
});

test('search terms: kept per place in sqlite, any case, never empty', () => {
  const review = { reviewId: 'r1', stars: 5, reviewerReviewCount: 9, timestamp: 1, text: 'dog friendly' };
  cache.terms('term-1').set('Dog', [review]);
  cache.terms('term-1').set('cat', []);
  expect(cache.terms('term-1').get('dog')).toEqual([review]);
  expect(cache.terms('term-2').get('dog')).toBeUndefined();
  expect(cache.terms('term-1').get('cat')).toBeUndefined();
});

test('answers: keyed by scope + normalized question, served for a day, the newest 30 kept', async () => {
  await cache.putScore('ans-1', 'A', scrape('ans-1', 10, 10), 10);
  const answer = (text: string, ts = Date.now()) => ({ answer: text, searches: [{ query: 'dog', found: 3, done: true }], ts });
  await cache.putAnswer('ans-1', answerKey(undefined, 'Dogs allowed?'), answer('Yes.'));
  const hit = cache.get('ans-1')?.answers?.[answerKey('', '  dogs   ALLOWED ')];
  expect(hit?.answer).toBe('Yes.');
  expect(cache.answerServable(hit)).toBe(true);
  expect(cache.get('ans-1')?.answers?.[answerKey('wifi', 'Dogs allowed?')]).toBeUndefined(); // another scope
  expect(cache.answerServable(answer('old', Date.now() - 25 * 3600_000))).toBe(false);

  for (let i = 0; i < 35; i++) await cache.putAnswer('ans-1', answerKey(undefined, `q${i}`), answer(`a${i}`));
  const kept = Object.keys(cache.get('ans-1')?.answers ?? {});
  expect(kept).toHaveLength(30);
  expect(kept.at(-1)).toBe(answerKey(undefined, 'q34'));
});

test('a preview with no place data keeps the good meta, and a readable one re-stamps the histogram', async () => {
  const fid = 'preview-1';
  await cache.putScore(fid, 'P', scrape(fid, 150, 150), 300);
  const meta = { canonicalName: 'P', removedReviews: { text: '21 to 50 reviews removed', min: 21, max: 50 } };
  await cache.putPreviewBundle(fid, { histogram: [200, 40, 20, 10, 30], meta, chips: [] });
  const stamped = cache.get(fid)!.histogramTs!;
  await cache.putPreviewBundle(fid, { histogram: null, meta: {}, chips: [] });
  expect(cache.get(fid)!.meta).toEqual(meta);
  const realNow = Date.now;
  Date.now = () => realNow() + 7 * 3600_000; // past the 6h TTL

  try {
    await cache.putPreviewBundle(fid, { histogram: [200, 40, 20, 10, 30], meta, chips: [] }); // unchanged
    expect(cache.get(fid)!.histogramTs).toBeGreaterThan(stamped);
    expect(cache.histogramFresh(cache.get(fid)!)).toBe(true);
  } finally {
    Date.now = realNow;
  }
});

test('a set missing a known chip is short, and never replaces a complete one', async () => {
  const fid = 'chips-1';
  await cache.putScore(fid, 'C', scrape(fid, 10, 10), 10);
  const metas = ['a', 'b', 'c', 'd', 'e'].map((l) => ({ token: `t-${l}`, label: l, count: 5 }));
  await cache.recordChipWarm(fid, metas);
  // Two chips threw, so only three were scored: short, not served.
  await cache.putHighlights(fid, ['a', 'b', 'c'].map((l) => chip(l, 5, 5)));
  expect(cache.highlightsServable(cache.get(fid)!)).toBe(false);
  await cache.putHighlights(fid, ['a', 'b', 'c', 'd', 'e'].map((l) => chip(l, 5, 5)));
  expect(cache.highlightsServable(cache.get(fid)!)).toBe(true);
  // A later short set — a throw, or an extension contribution — keeps the full one.
  await cache.putContribution(fid, 'C', { highlights: [chip('a', 5, 5)] });
  expect(cache.get(fid)!.highlights).toHaveLength(5);
});

test('a contribution-only stub lists its contributed score, not a placeholder 0', async () => {
  const score = { featureId: 'stub-1', ...stat(412, 87), ratio: 0.87, relevant: stat(300, 85), newest: stat(200, 90) };
  await cache.putContribution('stub-1', 'Extension Place', { score });
  const row = cache.all().find((p) => p.featureId === 'stub-1')!;
  expect(row.scorePct).toBe(87);
  expect(Date.now() - row.lastAccessTs).toBeLessThan(60_000);
  // A stub with no score of any kind has nothing to list.
  await cache.putContribution('stub-2', 'Summary Only', { summary: { verdict: 'x', highlights: [] } });
  expect(cache.all().find((p) => p.featureId === 'stub-2')).toBeUndefined();
});

test('an expired search drops its reviews on the next write, and keeps its paid summary and stance', async () => {
  const review = { reviewId: 'r1', stars: 5, reviewerReviewCount: 9, timestamp: 1, text: 'great pho' };
  const search = (ts: number) => ({ query: 'pho', totalReviews: 1, trustedReviews: 1, scorePct: 100, reviews: [review], ts, summary: { verdict: 'v', highlights: [] }, stance: { praise: 1, complain: 0, mixed: 0, off: 0 }, stances: { r1: 'praise' as const } });
  await cache.putScore('prune-1', 'P', scrape('prune-1', 10, 10), 10);
  await cache.putSearch('prune-1', 'pho', search(Date.now() - 8 * 24 * 3600_000));
  await cache.putSearch('prune-1', 'ramen', { ...search(Date.now()), query: 'ramen' });
  const { pho, ramen } = cache.get('prune-1')!.searches!;
  expect(pho).toMatchObject({ reviews: [], summary: { verdict: 'v' }, stance: { praise: 1 }, stances: { r1: 'praise' } });
  expect(ramen!.reviews).toHaveLength(1);
});

test('boot lists a place from before listings existed, and writes its listing', () => {
  // A fresh process on its own db, seeded the old way: an entry with no listing.
  const path = `${process.env.TRUESCORE_CACHE_DB_PATH}-boot`;
  const old = new Database(path, { create: true });
  // What code from before listings writes: the entry alone.
  const oldWrite = (name: string) => old.run('INSERT OR REPLACE INTO entries VALUES (?, ?)', ['old-1', JSON.stringify({ name, score: scrape('old-1', 30, 30), scoreTs: 1 })]);
  old.run('CREATE TABLE entries (featureId TEXT PRIMARY KEY, data TEXT NOT NULL)');
  oldWrite('Old Place');

  const bootListsName = () => {
    const out = Bun.spawnSync([process.execPath, '-e', "const { cache } = await import('./cache'); console.log(JSON.stringify(cache.all()))"], {
      cwd: import.meta.dir, env: { ...process.env, TRUESCORE_CACHE_DB_PATH: path },
    }).stdout.toString().trim().split('\n').at(-1)!;

    return JSON.parse(out).map((p: { name: string }) => p.name);
  };

  expect(bootListsName()).toEqual(['Old Place']);
  expect(old.query('SELECT COUNT(*) AS n FROM listings').get()).toEqual({ n: 1 });
  // After a rollback, old code rewrites the entry: its stored listing must not outlive it.
  oldWrite('Renamed');
  expect(bootListsName()).toEqual(['Renamed']);
  old.close();

  for (const f of [path, `${path}-wal`, `${path}-shm`]) rmSync(f, { force: true });
});
