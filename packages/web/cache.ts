import { db, DB_PATH, LEGACY_JSON_PATH } from './db';
import type { ScoreResult } from './gmaps';
import type { Summary } from './llm';
import { displayScore, normalizeQuestion, PAGE_SIZE, type AskSearch, type Chip, type ChipMeta, type Histogram, type PartialScore, type PlaceMeta, type RemovedReviews, type Review, type SortStats, type StanceResult, type TermCache } from '@truescore/gmaps-shared';

const HISTOGRAM_TTL_MS = 6 * 60 * 60 * 1000;

// How long a cached review search — a whole query, or a single term — is served
// before it's re-run. Its matches only change as new reviews mention it, a
// trickle a day even on busy places, so a week holds.
const SEARCH_TTL_MS = 7 * 24 * 60 * 60 * 1000;

// A replayed Ask Answer is the model's reading of the reviews: a day.
const ANSWER_TTL_MS = 24 * 60 * 60 * 1000;
const ANSWERS_MAX = 30;

// How long a background chip-warm that came back empty is trusted as "this place
// genuinely has no topic chips" before we bother harvesting again.
const CHIP_WARM_TTL_MS = 6 * 60 * 60 * 1000;

export type CacheEntry = {
  name: string;
  resolvedUrl?: string;
  score: ScoreResult;
  scoreTs: number;
  // Total reviews on Google at the time score/highlights/summaries were last computed.
  // If the live histogram total differs from this, all review-derived caches are stale.
  totalReviewsAtCache?: number;
  summary?: Summary;
  summaryTs?: number;
  highlights?: Chip[];
  highlightsTs?: number;
  // Set when the last scoring pass lost chips to a throttle, so the cached set is
  // short. Serving it would pin the missing topics out of the panel forever.
  highlightsPartial?: boolean;
  // Unscored topic chips harvested from the preview RPC. Cached so /api/highlights
  // can score them without a second preview fetch. Last non-empty set wins.
  chipMeta?: ChipMeta[];
  // When the last background chip-warm completed (success or give-up). With an
  // empty chipMeta it marks a place as recently-confirmed topic-less, so we
  // don't re-harvest on every poll. See chipWarmedEmpty.
  chipWarmTs?: number;
  highlightSummaries?: Record<string, Summary>; // keyed by token
  searches?: Record<string, SearchResult>; // keyed by lowercase query
  histogram?: number[];
  histogramTs?: number;
  meta?: PlaceMeta;
  // A score the extension computed and contributed. Deliberately NOT `score` +
  // `scoreTs`: those mean "the server scraped this", and conflating them would
  // let a contribution suppress the scrape and be served as authoritative
  // forever. This one only ever paints a provisional number while our own
  // scrape runs.
  contributedScore?: PartialScore;
  contributedScoreTs?: number;
  // Ask Answers replayed to anyone who asks the same question of the same scope
  // within a day. Keyed by answerKey; the most recent ANSWERS_MAX kept.
  answers?: Record<string, CachedAnswer>;
  lastAccessTs?: number;
  accessCount?: number;
};

export type CachedAnswer = { answer: string; searches: AskSearch[]; ts: number };

// An Answer's key: its scope (a chip/search filter, or '' for the whole place)
// and the question, normalized so "Dogs allowed?" finds "dogs allowed".
export const answerKey = (filter: string | undefined, question: string) =>
  `${(filter ?? '').trim().toLowerCase()}|${normalizeQuestion(question)}`;

export type SearchResult = {
  query: string;
  totalReviews: number;
  trustedReviews: number;
  scorePct: number;
  reviews: Array<{ reviewId: string; stars: number; reviewerReviewCount: number; timestamp: number | null; text: string }>;
  summary?: Summary;
  ts: number;
} & Partial<StanceResult>;

db.run('CREATE TABLE IF NOT EXISTS entries (featureId TEXT PRIMARY KEY, data TEXT NOT NULL)');

// Each place's listing fields (Listable below), written beside its entry so boot
// builds the index from this small table. It used to json_extract them out of
// every full entry, reading the whole ~600MB table at each start.
db.run('CREATE TABLE IF NOT EXISTS listings (featureId TEXT PRIMARY KEY, row TEXT NOT NULL)');

// Any entry write drops its listing; write() then stores the fresh one. Code that
// predates listings (a rollback) writes only the entry, so the next boot rebuilds
// that listing instead of serving a stale one.
db.run('CREATE TRIGGER IF NOT EXISTS entry_written AFTER INSERT ON entries BEGIN DELETE FROM listings WHERE featureId = NEW.featureId; END');

const upsertStmt = db.prepare<void, [string, string]>('INSERT OR REPLACE INTO entries (featureId, data) VALUES (?, ?)');
const upsertListingStmt = db.prepare<void, [string, string]>('INSERT OR REPLACE INTO listings (featureId, row) VALUES (?, ?)');
const selectOneStmt = db.prepare<{ data: string }, [string]>('SELECT data FROM entries WHERE featureId = ?');

// Per-place, per-term search matches (cache.terms). A table of their own rather
// than the entry row: terms overlap in the reviews they hold, and a row per term
// reads and writes without rewriting the place.
db.run('CREATE TABLE IF NOT EXISTS search_terms (featureId TEXT NOT NULL, term TEXT NOT NULL, reviews TEXT NOT NULL, ts INTEGER NOT NULL, PRIMARY KEY (featureId, term))');

const selectTermStmt = db.prepare<{ reviews: string; ts: number }, [string, string]>('SELECT reviews, ts FROM search_terms WHERE featureId = ? AND term = ?');
const upsertTermStmt = db.prepare<void, [string, string, string, number]>('INSERT OR REPLACE INTO search_terms (featureId, term, reviews, ts) VALUES (?, ?, ?, ?)');
const pruneTermsStmt = db.prepare<void, [number]>('DELETE FROM search_terms WHERE ts < ?');
let termsPrunedAt = 0;

// Every entry, with its listing when one was written. Reads only the two keys'
// indexes and the listings, never an entry's data.
const selectIndexStmt = db.prepare<{ featureId: string; row: string | null }, []>('SELECT featureId, l.row FROM entries LEFT JOIN listings l USING (featureId)');

// A malformed row reads as missing rather than failing the whole load.
const parseJson = <T>(raw: string | null | undefined, featureId: string): T | undefined => {
  if (!raw) return undefined;

  try {
    // SAFETY: each caller names the type persist (or the legacy migration) wrote.
    return JSON.parse(raw) as T;
  } catch (e) {
    console.error(`[cache] skip corrupt row ${featureId}:`, e);

    return undefined;
  }
};

// sqlite is the store; `store` is a bounded LRU window over it. Entries carry full
// review text and average ~360KB, so holding every one resident cost ~1.5GB RSS and
// grew unbounded with each new place looked up. Cap the resident set and read
// through to sqlite on a miss instead. TRUESCORE_CACHE_RESIDENT overrides.
const MAX_RESIDENT = Number(process.env.TRUESCORE_CACHE_RESIDENT ?? 200);
const store = new Map<string, CacheEntry>();

// Every place's listing fields, always resident — ~100 bytes each, so /api/places
// stays an in-memory read rather than a full-table json scan on every request.
// null: the place exists but has no score to list.
type IndexRow = { name: string; scorePct: number; adjusted: boolean; resolvedUrl: string | null; lastAccessTs: number };

const index = new Map<string, IndexRow | null>();

// What the listing reads off an entry: the full CacheEntry, or its stored listing
// (listingOf) — so both paths go through one toIndexRow.
type ListedScore = Pick<SortStats, 'scorePct' | 'ratio'>;

type Listable = {
  name: string;
  resolvedUrl?: string | null;
  scoreTs?: number | null;
  score?: ListedScore | null;
  contributedScore?: ListedScore | null;
  contributedScoreTs?: number | null;
  lastAccessTs?: number | null;
  histogram?: Histogram | null;
  meta?: { canonicalName?: string | null; googleReviewCount?: number | null; removedReviews?: RemovedReviews | null } | null;
};

const toIndexRow = (e: Listable): IndexRow | null => {
  // A contribution-only stub (scoreTs 0) holds a placeholder 0 we never computed:
  // list the extension's contributed score instead, or nothing at all.
  const score = e.scoreTs === 0 ? e.contributedScore : e.score;

  if (!score) return null;

  const { pct, adjusted } = displayScore({
    score,
    histogram: e.histogram,
    googleReviewCount: e.meta?.googleReviewCount,
    removedReviews: e.meta?.removedReviews,
  });

  return {
    // A name blanked by a bare ?q=&ftid= link reads back from the preview.
    name: e.name || e.meta?.canonicalName || '',
    scorePct: pct,
    adjusted,
    resolvedUrl: e.resolvedUrl ?? null,
    lastAccessTs: e.lastAccessTs || e.scoreTs || e.contributedScoreTs || 0,
  };
};

const listedScore = (s: ListedScore | undefined): ListedScore | undefined => s && { scorePct: s.scorePct, ratio: s.ratio };

// Stored rather than the IndexRow itself, so a change to displayScore applies
// at the next boot without rewriting a row.
const listingOf = (e: CacheEntry): Listable => ({
  name: e.name,
  resolvedUrl: e.resolvedUrl,
  scoreTs: e.scoreTs,
  score: listedScore(e.score),
  contributedScore: listedScore(e.contributedScore),
  contributedScoreTs: e.contributedScoreTs,
  lastAccessTs: e.lastAccessTs,
  histogram: e.histogram,
  meta: e.meta && { canonicalName: e.meta.canonicalName, googleReviewCount: e.meta.googleReviewCount, removedReviews: e.meta.removedReviews },
});

// A search past its TTL is never served again (searchServable), and its reviews
// are free to fetch again: ~19MB of review text in prod that nothing reads. Its
// summary and stance are paid answers, so they stay.
const withoutExpiredReviews = (e: CacheEntry): CacheEntry => {
  const expired = Object.entries(e.searches ?? {}).filter(([, s]) => s.reviews?.length && Date.now() - s.ts >= SEARCH_TTL_MS);

  return expired.length
    ? { ...e, searches: { ...e.searches, ...Object.fromEntries(expired.map(([q, s]) => [q, { ...s, reviews: [] }])) } }
    : e;
};

const write = db.transaction((featureId: string, entry: CacheEntry) => {
  upsertStmt.run(featureId, JSON.stringify(entry));
  upsertListingStmt.run(featureId, JSON.stringify(listingOf(entry)));
});

// An entry from before listings existed gets its listing here, once: the one
// boot that reads every entry in full.
let backfilled = 0;

db.transaction(() => {
  for (const { featureId, row } of selectIndexStmt.all()) {
    const listing = parseJson<Listable>(row, featureId);

    if (listing) {
      index.set(featureId, toIndexRow(listing));
      continue;
    }

    const entry = parseJson<CacheEntry>(selectOneStmt.get(featureId)?.data, featureId);

    if (!entry) continue;
    const lean = withoutExpiredReviews(entry);

    if (lean === entry) upsertListingStmt.run(featureId, JSON.stringify(listingOf(entry)));
    else write(featureId, lean);
    index.set(featureId, toIndexRow(lean));
    backfilled++;
  }
})();

// The backfill's one transaction grows the WAL by every row it rewrote, and a WAL
// keeps its size until truncated.
if (backfilled) {
  db.run('PRAGMA wal_checkpoint(TRUNCATE)');
  console.log(`[cache] wrote listings for ${backfilled} entries`);
}

// Map iterates in insertion order, so delete-then-set moves a key to the newest end
// and the first key is always the least-recently-used one to drop.
const remember = (featureId: string, entry: CacheEntry): void => {
  if (MAX_RESIDENT <= 0) return;
  store.delete(featureId);
  store.set(featureId, entry);

  if (store.size > MAX_RESIDENT) store.delete(store.keys().next().value!);
};

const indexEntry = (featureId: string, entry: CacheEntry): void => {
  index.set(featureId, toIndexRow(entry));
};

// Read through the resident window to sqlite. A corrupt row is dropped rather than
// thrown, so one bad entry can't fail every lookup (as the old boot loop guarded).
const read = (featureId: string): CacheEntry | undefined => {
  const hit = store.get(featureId);

  if (hit) {
    remember(featureId, hit);

    return hit;
  }

  const entry = parseJson<CacheEntry>(selectOneStmt.get(featureId)?.data, featureId);

  if (entry) remember(featureId, entry);

  return entry;
};

// One-shot migration: legacy JSON file → sqlite. Runs only on a fresh DB so a
// stale JSON sitting next to the live DB can't clobber newer entries.
if (index.size === 0) {
  try {
    const f = Bun.file(LEGACY_JSON_PATH);

    if (await f.exists()) {
      // SAFETY: the legacy file is the old store's dump: each CacheEntry under its featureId.
      const json = await f.json() as Record<string, CacheEntry>;

      const tx = db.transaction((entries: [string, CacheEntry][]) => {
        for (const [id, entry] of entries) write(id, entry);
      });

      const list = Object.entries(json);
      tx(list);

      for (const [id, entry] of list) indexEntry(id, entry);
      console.log(`[cache] migrated ${list.length} entries from ${LEGACY_JSON_PATH} → ${DB_PATH}`);
    }
  } catch (e) {
    console.error('[cache] legacy JSON migration failed:', e);
  }
}

const persist = (featureId: string, full: CacheEntry) => {
  const entry = withoutExpiredReviews(full);
  remember(featureId, entry);
  indexEntry(featureId, entry);
  write(featureId, entry);
};

const emptyStat = { totalReviews: 0, trustedReviews: 0, scorePct: 0 };

const emptyScore = (featureId: string): ScoreResult => ({
  featureId, totalReviews: 0, trustedReviews: 0, scorePct: 0,
  relevant: emptyStat, newest: emptyStat, reviews: [],
});

// Persist a stub if the place hasn't been looked up yet, so the existing
// putX methods (which all guard `if (!existing) return`) can apply their
// patches without needing an upsert variant. Revalidate replaces the
// zero-score with real data on the next /api/lookup.
const ensureEntry = (featureId: string, name: string): void => {
  if (index.has(featureId)) return;
  persist(featureId, { name, score: emptyScore(featureId), scoreTs: 0 });
};

// A 0-review scrape is only a trustworthy "review-less place" result when the live
// histogram CONFIRMS zero (liveTotal === 0). If the histogram shows reviews
// (liveTotal > 0) the empty is a throttle — Google's 200 + empty body. If the
// histogram is unknown (null/undefined — the preview fetch failed, or the featureId
// is dead) we can't confirm the place is genuinely empty. In both cases don't trust
// the 0 — never persist or serve it — so a transient preview failure can't poison the
// cache with a false 0. A scrape with reviews but one sort empty is the same
// throttle hitting that sort — both sorts page the same reviews — and caching it
// served "Newest 0%" as authoritative. So is a sort short of one full page on a
// place with at least a page of reviews: a session Google caps serves 5 reviews and
// no next page, and those 10-review scores overwrote real ones. (Legacy rows may
// lack the sorts.)
const isThrottledScrape = (score: Pick<ScoreResult, 'totalReviews' | 'relevant' | 'newest'>, liveTotal: number | null | undefined): boolean =>
  score.totalReviews === 0
    ? liveTotal !== 0
    : score.relevant?.totalReviews === 0 || score.newest?.totalReviews === 0 ||
      (liveTotal != null && liveTotal >= PAGE_SIZE &&
        Math.min(score.relevant?.totalReviews ?? PAGE_SIZE, score.newest?.totalReviews ?? PAGE_SIZE) < PAGE_SIZE);

// A chip Google said carries reviews (count > 0) that came back with none is the
// same 200-with-empty-body throttle putScore refuses to trust — scoreHighlight
// has already retried it once on a fresh proxy exit. Persisting it freezes that
// topic at 0% (rendered red, and wrong) until the place's review count drifts
// past the 1% revalidate threshold. `fetched === 0` strictly: a producer that
// never set the field is not making a claim about a throttle.
const chipThrottled = (h: Chip): boolean => h.fetched === 0 && h.count > 0;

export const cache = {
  get(featureId: string): CacheEntry | undefined {
    return read(featureId);
  },
  // Cached entry is fresh iff the place's total review count is unchanged
  // since we last computed. If we don't know the live total (histogram fetch
  // failed), trust the cache. If we have no baseline (legacy entry), refetch.
  scoreFresh(entry: CacheEntry, currentTotal?: number | null): boolean {
    if (currentTotal == null) return true;

    if (entry.totalReviewsAtCache == null) return false;

    return entry.totalReviewsAtCache === currentTotal;
  },
  // A cached 0-review score is only usable when the live histogram confirms zero; if
  // it shows reviews (throttle) or is unknown (preview failed), treat it as unusable
  // so revalidate re-scrapes instead of serving a possibly-false 0. Same for a
  // score with one sort empty.
  scoreUsable(entry: CacheEntry, currentTotal?: number | null): boolean {
    return !isThrottledScrape(entry.score, currentTotal);
  },
  histogramFresh(entry: CacheEntry): boolean {
    return !!entry.histogramTs && Date.now() - entry.histogramTs < HISTOGRAM_TTL_MS;
  },
  // Returns false when a 0-review scrape can't be confirmed genuine (histogram shows
  // reviews = throttle, or histogram unknown = preview failed / dead featureId):
  // nothing is persisted, so the prior entry stands and the next lookup retries.
  async putScore(featureId: string, name: string, score: ScoreResult, totalReviewsAtCache: number | null, resolvedUrl?: string): Promise<boolean> {
    const existing = read(featureId);

    if (isThrottledScrape(score, totalReviewsAtCache)) return false;
    persist(featureId, {
      ...existing,
      // Never blank a name: a bare ?q=&ftid= link — the home tile of a place we
      // only know from an extension contribution — carries none.
      name: name || existing?.name || '',
      resolvedUrl: resolvedUrl ?? existing?.resolvedUrl,
      score,
      scoreTs: Date.now(),
      totalReviewsAtCache: totalReviewsAtCache ?? existing?.totalReviewsAtCache,
      lastAccessTs: existing?.lastAccessTs ?? Date.now(),
      accessCount: existing?.accessCount ?? 1,
    });

    return true;
  },
  async touch(featureId: string) {
    const existing = read(featureId);

    if (!existing) return;
    persist(featureId, {
      ...existing,
      lastAccessTs: Date.now(),
      accessCount: (existing.accessCount ?? 1) + 1,
    });
  },
  // Every place with a score to list: ours, or a stub's contributed one.
  all(): Array<{ featureId: string } & IndexRow> {
    return [...index].flatMap(([featureId, row]) => (row ? [{ featureId, ...row }] : []));
  },
  async putSummary(featureId: string, summary: Summary) {
    const existing = read(featureId);

    if (!existing) return;
    persist(featureId, { ...existing, summary, summaryTs: Date.now() });
  },
  // Cached chips are servable only when the last pass wasn't cut short. Before
  // this, `highlights` had no freshness rule at all — highlightsTs was written
  // and never read — so a throttled set was served unchanged forever.
  highlightsServable(entry: CacheEntry): boolean {
    return !!entry.highlights?.length && !entry.highlightsPartial;
  },
  async putHighlights(featureId: string, highlights: Chip[]) {
    const existing = read(featureId);

    if (!existing) return;
    const usable = highlights.filter((h) => !chipThrottled(h));

    if (!usable.length) return;
    // Short = missing any chip we know the place has: emptied by a throttle here,
    // or never scored at all — a chip that threw, or one an extension
    // contribution left out (it posts only the chips that succeeded).
    const partial = usable.length < Math.max(highlights.length, existing.chipMeta?.length ?? 0);

    // A short set never replaces a complete one: it wouldn't be served, so
    // writing it would only throw the good set away.
    if (partial && this.highlightsServable(existing)) return;
    persist(featureId, {
      ...existing,
      highlights: usable,
      highlightsTs: Date.now(),
      highlightsPartial: partial || undefined,
    });
  },
  async putHighlightSummary(featureId: string, token: string, summary: Summary) {
    const existing = read(featureId);

    if (!existing) return;
    const highlightSummaries = { ...existing.highlightSummaries, [token]: summary };
    persist(featureId, { ...existing, highlightSummaries });
  },
  // Served only while recent and non-empty: `ts` used to be written and never
  // read, so a search was served unchanged forever — and rows cached before
  // putSearch refused empties still hold them.
  searchServable(s: SearchResult | undefined): s is SearchResult {
    return !!s?.totalReviews && Date.now() - s.ts < SEARCH_TTL_MS;
  },
  // Never trust a zero: an empty search is what a credless or stale session
  // hands back (fetchAllForSearch serves [] rather than throw). Cached, it hid
  // the term — and the summary's auto-scored chip, which never forces — from
  // every visitor for good. A term that truly matches nothing costs one cheap
  // RPC to re-ask.
  async putSearch(featureId: string, query: string, result: SearchResult) {
    const existing = read(featureId);

    if (!existing || !result.totalReviews) return;
    const searches = { ...existing.searches, [query.toLowerCase()]: result };
    persist(featureId, { ...existing, searches });
  },
  answerServable(a: CachedAnswer | undefined): a is CachedAnswer {
    return !!a && Date.now() - a.ts < ANSWER_TTL_MS;
  },
  // One place's per-term search cache (see collectSearchTerms), over the
  // search_terms table. Empty results are never kept, as in putSearch; expired
  // rows are skipped on read and pruned at most once a day.
  terms(featureId: string): TermCache {
    return {
      get(term) {
        const row = selectTermStmt.get(featureId, term.toLowerCase());

        // SAFETY: set() below is the only writer, and it stores a Review[].
        return row && Date.now() - row.ts < SEARCH_TTL_MS ? JSON.parse(row.reviews) as Review[] : undefined;
      },
      set(term, reviews) {
        if (!reviews.length) return;
        const now = Date.now();
        upsertTermStmt.run(featureId, term.toLowerCase(), JSON.stringify(reviews), now);

        if (now - termsPrunedAt > 24 * 60 * 60 * 1000) {
          termsPrunedAt = now;
          pruneTermsStmt.run(now - SEARCH_TTL_MS);
        }
      },
    };
  },
  // Re-inserted so the most recent stays last, and the oldest past ANSWERS_MAX
  // drop off — a place asked a lot can't grow its row without bound.
  async putAnswer(featureId: string, key: string, answer: CachedAnswer) {
    const existing = read(featureId);

    if (!existing) return;
    const { [key]: _prior, ...rest } = existing.answers ?? {};
    const answers = Object.fromEntries([...Object.entries(rest), [key, answer]].slice(-ANSWERS_MAX));
    persist(featureId, { ...existing, answers });
  },
  async putContribution(featureId: string, name: string, patch: {
    summary?: Summary;
    highlights?: Chip[];
    highlightSummaries?: Record<string, Summary>;
    score?: PartialScore;
  }) {
    ensureEntry(featureId, name);

    if (patch.summary) await this.putSummary(featureId, patch.summary);

    if (patch.highlights) await this.putHighlights(featureId, patch.highlights);

    if (patch.highlightSummaries) {
      for (const [token, summary] of Object.entries(patch.highlightSummaries)) {
        await this.putHighlightSummary(featureId, token, summary);
      }
    }

    if (patch.score) await this.putContributedScore(featureId, patch.score);
  },
  // A 0-review contribution is the extension's own throttle/empty state, never
  // worth painting — drop it rather than flashing "0 reviews" at the next visitor.
  async putContributedScore(featureId: string, score: PartialScore) {
    const existing = read(featureId);

    if (!existing || score.totalReviews <= 0) return;
    persist(featureId, { ...existing, contributedScore: score, contributedScoreTs: Date.now() });
  },
  // Record a background chip-warm outcome: cache the harvested set (stable
  // tokens) and stamp the attempt time. An empty result stamps the time only,
  // so chipWarmedEmpty can suppress re-harvesting a topic-less place for a while.
  async recordChipWarm(featureId: string, chips: ChipMeta[]) {
    const existing = read(featureId);

    if (!existing) return;
    const next: CacheEntry = { ...existing, chipWarmTs: Date.now() };

    if (chips.length) next.chipMeta = chips;
    persist(featureId, next);
  },
  // True when a recent background warm found no chips — treat the place as
  // genuinely topic-less rather than harvesting again on every poll. Cleared
  // naturally once a warm does cache chips (chipMeta becomes non-empty).
  chipWarmedEmpty(entry: CacheEntry): boolean {
    return !entry.chipMeta?.length && entry.chipWarmTs != null && Date.now() - entry.chipWarmTs < CHIP_WARM_TTL_MS;
  },
  async putPreviewBundle(featureId: string, bundle: { histogram: number[] | null; meta: PlaceMeta; chips?: ChipMeta[] }) {
    const existing = read(featureId);

    if (!existing) return;
    const next: CacheEntry = { ...existing };

    // Keep the last non-empty meta and chip set: a later shot with no place data
    // (an A-B bucket, a throttle) mustn't wipe them — nor, with the removal
    // notice, the penalty.
    if (Object.values(bundle.meta).some((v) => v != null)) next.meta = bundle.meta;

    if (bundle.chips?.length) next.chipMeta = bundle.chips;

    // A readable histogram is a successful preview: stamp it even when unchanged,
    // or every lookup past the TTL refetches.
    if (bundle.histogram) {
      next.histogram = bundle.histogram;
      next.histogramTs = Date.now();
    }

    persist(featureId, next);
  },
};
