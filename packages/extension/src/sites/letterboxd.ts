import { animates, netScore } from '@truescore/gmaps-shared';
import { cacheEntries, cacheGet, cacheSet, storeGet, storeSet } from '../shared/cache';
import { couldReach, rankPicks } from '../shared/better-picks';
import { loadIgnored, saveIgnored } from '../shared/ignored-picks';
import { adjust, ratioFromTally, TEN_POINT, THIN_SAMPLE, trendClass } from '../shared/recency';
import { buildMediaSummary } from '../shared/review-summary';
import { buildSearchSection, quoteCards } from '../shared/review-search';
import { createThrottledFetcher } from '../shared/throttled-fetch';
import { addCommas, el } from '../shared/utils';
import { z } from 'zod';
import { expectMount } from '../shared/breakage';

// =============================================================================
// Configuration
// =============================================================================
const CONFIG = {
  CACHE_EXPIRY_MS: 7 * 24 * 60 * 60 * 1000, // 1 week
  RECENT_RATINGS_CACHE_MS: 12 * 60 * 60 * 1000, // 12 hours
  SIMILAR_PICKS_CACHE_MS: 7 * 24 * 60 * 60 * 1000, // 1 week
  SUMMARY_CACHE_MS: 7 * 24 * 60 * 60 * 1000, // 1 week
  RUNTIME_TOLERANCE: 10, // ±10 minutes
  MAX_SIMILAR_PAGES: 3,
  RECENT_RATING_PAGES: 15, // reviews/by/added pages tallied for the recent %
  RECENT_REVIEW_PAGES: 8, // reviews/by/added pages scanned for AI summary text
  RECENT_MARGIN: 5, // points a better pick's recent % may trail this film's and still be highlighted (~180 ratings are that noisy)
  MAX_CONCURRENCY: 10,
  IMDB_BATCH: 100, // titles per background IMDb query
  DEBUG: false,
};

// =============================================================================
// Utilities
// =============================================================================

/** Debug logger - only logs when CONFIG.DEBUG is true */
const debug = (...args: any[]) => CONFIG.DEBUG && console.log('[LBX]', ...args);

/** Extracts runtime in minutes from a document */
function extractRuntime(doc: Document) {
  const footer = doc.querySelector('p.text-footer');

  if (!footer) return null;
  const match = footer.textContent!.match(/(\d+)\s*mins?/);

  return match ? parseInt(match[1], 10) : null;
}

/** Extracts release year from a document */
function extractYear(doc: Document) {
  const yearLink = doc.querySelector('.releasedate a');

  return yearLink ? yearLink.textContent!.trim() : null;
}

/** Extracts film slug from URL */
function extractSlugFromUrl(url: string) {
  const match = url.match(/\/film\/([^/]+)/);

  return match ? match[1] : null;
}

/** Parses 10 rating-bucket counts from .barcolumn bars (title= before tooltip init, data-original-title= after) */
function parseRatings(root: Document | Element): number[] {
  const barcolumns = root.querySelectorAll('.barcolumn[title], .barcolumn[data-original-title]');

  return Array.from(barcolumns).map((el) => {
    const attr = el.getAttribute('title') || el.getAttribute('data-original-title') || '';
    const match = attr.match(/([\d,]+)/);

    return match ? parseInt(match[1].replace(/,/g, ''), 10) : 0;
  });
}

/** A film page's TMDB id, when it is a movie (a show's id would collide with a movie's) */
const tmdbOf = (doc: Document) =>
  doc.body?.dataset.tmdbType === 'movie' ? Number(doc.body.dataset.tmdbId) || undefined : undefined;

// adjusted: the score on the newest reviews (shared/recency's adjust), over recentTotal of them.
type SharedFilm = { h?: number[]; score?: number; ratio?: number; adjusted?: number; recentTotal?: number; tmdb?: number };

// Every histogram parsed and TrueScore had goes to the truescore server for the owner's
// IPTV app, a few seconds' worth at a time, through the background (which holds the password).
const shared = new Map<string, SharedFilm & { slug: string }>();
let shareTimer: ReturnType<typeof setTimeout> | undefined;

const flushShared = () => {
  clearTimeout(shareTimer);
  shareTimer = undefined;
  const films = [...shared.values()];
  shared.clear();

  for (let i = 0; i < films.length; i += 200) chrome.runtime.sendMessage({ type: 'lbxHistograms', films: films.slice(i, i + 200) }).catch(() => {});
};

function shareFilm(slug: string, { h, score, ratio, adjusted, recentTotal, tmdb }: SharedFilm) {
  const film = { ...shared.get(slug), slug, ...(h?.length === 10 && { h }), ...(score !== undefined && { score, ratio }), ...(adjusted !== undefined && { adjusted, recentTotal }), ...(tmdb && { tmdb }) };

  if (!film.h && film.score === undefined && film.adjusted === undefined) return;
  shared.set(slug, film);

  if (shared.size >= 200) flushShared();
  else shareTimer ??= setTimeout(flushShared, 3000);
}

/** A list the picks were read from (its films in the order read, its likes), for the IPTV app's list rows. */
const shareList = (link: string, name: string, slugs: string[], likes?: number) =>
  chrome.runtime.sendMessage({ type: 'lbxList', list: { link, name, slugs: slugs.slice(0, 500), ...(likes !== undefined && { likes }) } }).catch(() => {});

/** A list summary's like count, from its link to the list's likes ("54K", "1.2M", "312"); undefined when it has none. */
export function listLikes(summary: Element): number | undefined {
  const label = summary.querySelector('a[href$="/likes/"]')?.textContent?.trim().replace(/,/g, '').match(/^([\d.]+)\s*([KkMm]?)/);

  if (!label) return undefined;
  const n = Number(label[1]) * ({ k: 1e3, m: 1e6 }[label[2].toLowerCase()] ?? 1);

  return Number.isFinite(n) ? Math.round(n) : undefined;
}

/** A cached film's TrueScore to share, adjusted by its cached recent tally if any; none for an unscored placeholder. */
const scoreOf = (cached: any, recent?: RecentTally) => (cached?.scored
  ? { score: cached.score, ratio: cached.ratio, ...(recent && { adjusted: adjust(cached.score, recent.ratio!), recentTotal: recent.total }) }
  : {});

// Once per install: every film already in the cache (v5 on; older scores were on
// another scale), so the IPTV app has the films seen before sharing scores began.
async function backfillShared() {
  if (await storeGet('lbx_shared_backfill_v2')) return;
  const recent = new Map<string, RecentTally>(); // a full tally over a partial one

  for (const prefix of ['lbx_recent_part_v3_', 'lbx_recent_v3_']) {
    for (const [key, tally] of await cacheEntries(prefix)) if (tally?.ratio != null) recent.set(key.slice(prefix.length), tally);
  }

  for (const [key, cached] of await cacheEntries('lbx_film_v')) {
    const [, version, slug] = key.match(/^lbx_film_v(\d+)_(.+)$/) ?? [];

    if (slug && Number(version) >= 5) shareFilm(slug, { h: cached?.ratings, tmdb: cached?.tmdb, ...scoreOf(cached, recent.get(slug)) });
  }

  flushShared();
  void storeSet('lbx_shared_backfill_v2', true);
}

/**
 * A running tally of recent ratings on Letterboxd's 10-point half-star scale.
 * `ratio` is the shared −1..1 unit from shared/recency; null means we have no
 * evidence, which is not the same as "hated" and must never become a 0.
 */
type RecentTally = { total: number; net: number; ratio: number | null };

const emptyTally = (): RecentTally => ({ total: 0, net: 0, ratio: null });
const pctText = (ratio: number) => `${Math.round(ratio * 100)}%`;

/** A candidate's recent run: the bound its verdict rests on, and the ratings actually tallied. */
type CandidateRecent = { ratio: number | null; tally: RecentTally };

/**
 * Row meta: the year to tell films apart, and the adjusted score — the number the
 * comparison turns on. A pick that reaches it has its recent % appended as its own
 * span (see check); runtime and raw score live in the row's tooltip.
 */
function filmMeta(film: any, adjustedText = '…') {
  return film.year ? `${film.year} · ${adjustedText}` : adjustedText;
}

function filmTooltip(film: any) {
  return `${film.runtime}m · ${film.fetchFailed ? 'score unavailable' : `score ${addCommas(film.score)}`}`;
}

function debugDetails(stats: any) {
  const toggle = el('div', 'lbx-debug-toggle', '▶ Debug info');
  const content = el('div', 'lbx-debug-content');
  content.style.display = 'none';
  const selectorMismatch = stats.totalInList === 0 && stats.lastPageItemCount > 0;

  const lines = [
    `Found on page: ${stats.foundOnPage || 'not found'} (searched ${stats.pagesSearched || '?'} of max ${CONFIG.MAX_SIMILAR_PAGES})`,
    `Candidates from list: ${stats.totalInList}${stats.totalInList === 0 && stats.lastPageItemCount != null ? ` (last page had ${stats.lastPageItemCount} posteritems)` : ''}`,
    `Runtime matched (≤${stats.currentRuntime ? stats.currentRuntime + CONFIG.RUNTIME_TOLERANCE : '?'}m): ${stats.runtimeMatched}`,
    `Scored: ${stats.scored}`,
    `Current film score: ${addCommas(stats.currentScore)}`,
  ];

  if (selectorMismatch) lines.push('⚠ Selector mismatch — Letterboxd markup may have changed');

  if (stats.parseEmptyCount > 0) lines.push(`⚠ Histogram parse empty: ${stats.parseEmptyCount}/${stats.freshlyFetched} freshly fetched (CSI markup likely changed)`);

  if (stats.currentAdjusted != null) lines.push(`Adjusted threshold: ${addCommas(stats.currentAdjusted)}`);

  if (stats.allScored?.length) {
    lines.push('');
    lines.push('All runtime-matched films (✓ = score reaches the threshold, so recent reviews were checked):');

    for (const f of stats.allScored) {
      let status: string;

      if (f.fetchFailed) status = '(fetch failed)';
      else if (f.parseEmpty) status = '⚠ parse empty';
      else status = stats.currentAdjusted != null && couldReach(stats.currentAdjusted, f.score) ? '✓' : '✗';
      lines.push(`  ${status} ${f.name} — ${f.runtime}m — ${f.fetchFailed ? '?' : addCommas(f.score)}`);
    }
  }

  lines.forEach(line => {
    content.append(document.createTextNode(line), document.createElement('br'));
  });
  toggle.addEventListener('click', () => {
    const open = content.style.display !== 'none';
    content.style.display = open ? 'none' : 'block';
    toggle.textContent = (open ? '▶' : '▼') + ' Debug info';
  });
  const wrap = el('div');
  wrap.append(toggle, content);

  return wrap;
}

const winnerMsg = (since = '') => `★ Nothing similar${since} scores higher.`;

type ListRating = { stars: number; count: number } | null | undefined;

/** The user's average rating of the list's rated films, to sit beside its name; nothing until they've rated one. */
const listRatingNote = (rating: ListRating) => {
  if (!rating) return [];
  const note = el('span', 'lbx-list-rating', `your avg ${rating.stars.toFixed(1)}★`);
  note.title = `Your average rating of the ${rating.count} films on this list you've rated`;

  return [note];
};

function winnerBanner(message: string, listName?: string | null, listLink?: string | null, listRating?: ListRating) {
  const winner = el('div', 'lbx-winner');
  winner.append(el('span', 'lbx-winner-text', message));

  if (listName && listLink) {
    // SAFETY: el creates the tag it's given, here an <a>.
    const src = el('a', 'lbx-winner-source', listName) as HTMLAnchorElement;
    src.href = listLink;
    // One flex item, so the user's average wraps with the list's name rather than alone.
    const source = el('span');
    source.append(src, ...listRatingNote(listRating));
    winner.append(' ', source);
  }

  return winner;
}

// =============================================================================
// Cache
// =============================================================================

// Per-film accumulators: one entry per candidate film during similar-picks.
// v3: v2 scores lost their sign (see netScore), so hated films read positive.
// v4: v3 placeholders lacked ratings, so a later runtime match was scored — and cached — as 0.
// v5: v4 cached a Letterboxd-only score whenever the IMDb fetch failed (see fetchImdbRatings).
// v6: keeps the rating histogram, so a cached film is still shared with the IPTV app.
const getCachedFilmData = (slug: string) => cacheGet(`lbx_film_v6_${slug}`, CONFIG.CACHE_EXPIRY_MS);
const setCachedFilmData = (slug: string, data: any) => cacheSet(`lbx_film_v6_${slug}`, data);

// v3: v2 tallies counted the review pages' icon sprite as ratings (see tallyRatings).
const getCachedRecentRatings = (slug: string): Promise<RecentTally | null> => cacheGet(`lbx_recent_v3_${slug}`, CONFIG.RECENT_RATINGS_CACHE_MS);
const setCachedRecentRatings = (slug: string, data: RecentTally) => cacheSet(`lbx_recent_v3_${slug}`, data);

// A tally abandoned early by getCandidateRecentRatings — kept apart from the full
// one so the film's own page never mistakes a ceiling for its real recent %.
const getCachedRecentPartial = (slug: string): Promise<(RecentTally & { room: number }) | null> => cacheGet(`lbx_recent_part_v3_${slug}`, CONFIG.RECENT_RATINGS_CACHE_MS);
const setCachedRecentPartial = (slug: string, data: RecentTally & { room: number }) => cacheSet(`lbx_recent_part_v3_${slug}`, data);

// v3: holds every scored runtime match; the comparison against the current film
// happens at display time, so the cache no longer bakes in a threshold.
// v4: candidate scores keep their sign. v5: drops candidates v4 scored as 0 from placeholders.
// v6: candidates carry their uid for the watched re-check; v5's re-check read only list
// page 1, so it dropped — and saved without — every candidate found on a later page.
// v7: recomputed once so its films' histograms reach the IPTV app (v6 picks were cached before sharing existed).
// v8: keeps the list's films and likes, so a cached film shares its list with the IPTV app too.
// v9: keeps the list's uids, so a cached film's list still shows the user's average rating of it.
const getCachedSimilarPicks = (slug: string) => cacheGet(`lbx_similar_v9_${slug}`, CONFIG.SIMILAR_PICKS_CACHE_MS);
const setCachedSimilarPicks = (slug: string, data: any) => cacheSet(`lbx_similar_v9_${slug}`, data);

// Films the user has muted from Similar Picks, by slug (see shared/ignored-picks).
const IGNORED_KEY = 'lbx_ignored';

// The oldest release year Similar Picks shows, or null for any — user intent too,
// kept beside the ignored films.
const MIN_YEAR_KEY = 'lbx_min_year';

const loadMinYear = () =>
  chrome.storage.local.get(MIN_YEAR_KEY).then(({ [MIN_YEAR_KEY]: year }) => z.number().safeParse(year).data ?? null).catch(() => null);

const saveMinYear = (year: number | null) =>
  (year ? chrome.storage.local.set({ [MIN_YEAR_KEY]: year }) : chrome.storage.local.remove(MIN_YEAR_KEY)).catch(() => {});

// =============================================================================
// Fetching
// =============================================================================

/**
 * Fetch with exponential backoff retry
 */
async function fetchWithRetry(url: string, options: RequestInit = {}, maxRetries = 5, retryDelay = 500): Promise<Response> {
  const retryable = new Set([429, 502, 503, 504]);

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const response = await fetch(url, options);

      if (response.ok) return response;

      if (retryable.has(response.status) && attempt < maxRetries) {
        const retryAfter = response.headers.get('Retry-After');
        const wait = retryAfter ? parseInt(retryAfter, 10) * 1000 : retryDelay * 2 ** (attempt - 1);
        debug(`${response.status} on ${url}, retry #${attempt} in ${wait}ms`);
        await new Promise((r) => setTimeout(r, wait));
        continue;
      }

      throw new Error(`HTTP ${response.status}`);
    } catch (error: any) {
      if (attempt < maxRetries && (error.message?.startsWith('HTTP') === false)) {
        debug(`Network error on ${url}, retry #${attempt}`);
        await new Promise((r) => setTimeout(r, retryDelay * 2 ** (attempt - 1)));
        continue;
      }

      throw error;
    }
  }

  throw new Error(`Failed after ${maxRetries} retries`);
}

const throttledFetch = createThrottledFetcher(CONFIG.MAX_CONCURRENCY, fetchWithRetry);
// IMDb's calls don't use it: they go to the background (see fetchImdbRatings), whose
// own queue keeps the current film's from waiting behind Letterboxd's.

// One fetch per review page of this page's film per visit, however many steps read
// it: its recent % and its summary and search read the same newest pages. A similar
// pick's pages are read once, so they aren't kept.
const reviewPages = new Map<string, Promise<string>>();
const pageSlug = extractSlugFromUrl(location.href);

/** Fetches one recent-reviews page (reviews/by/added) as HTML */
const fetchReviewPage = (slug: string, page: number, priority?: number) => {
  const url = `/film/${slug}/reviews/by/added/page/${page}/`;

  if (slug !== pageSlug) return throttledFetch(url, { credentials: 'include' }, priority).then((r) => r.text());
  let pending = reviewPages.get(url);

  if (!pending) {
    pending = throttledFetch(url, { credentials: 'include' }).then((r) => r.text());
    reviewPages.set(url, pending);
    // A failed fetch shouldn't pin its failure for the rest of the visit.
    pending.catch(() => reviewPages.delete(url));
  }

  return pending;
};

/**
 * IMDb rating data for each of `imdbLinks`, in order. Null where the fetch failed,
 * which is not the same as a film without IMDb ratings: a score built without them
 * sits on another scale than every score that has them.
 */
async function fetchImdbRatings(imdbLinks: (string | null)[]): Promise<({ imdbScore: number; imdbTotal: number } | null)[]> {
  const ids = imdbLinks.map((link) => link?.match(/\/title\/(tt\d+)/)?.[1]);
  const asked = [...new Set(ids.filter((id): id is string => !!id))];

  // Fetched by the background (see imdbHistograms there): IMDb walls off pages
  // fetched through a proxy, and this is a cross-origin call a content script can't
  // make. One query answers a whole list of titles, so a list's films go a hundred
  // to a message rather than one each.
  const answers: (Record<string, number[]> | null)[] = await Promise.all(
    Array.from({ length: Math.ceil(asked.length / CONFIG.IMDB_BATCH) }, (_, i) =>
      chrome.runtime.sendMessage({ type: 'imdbHistograms', ids: asked.slice(i * CONFIG.IMDB_BATCH, (i + 1) * CONFIG.IMDB_BATCH) })
        .catch(() => null)),
  );

  const histograms: Record<string, number[]> = Object.assign({}, ...answers);

  return ids.map((id) => {
    if (!id) return { imdbScore: 0, imdbTotal: 0 };
    const counts = histograms[id];

    if (!counts) {
      debug(`IMDb histogram unavailable for ${id}`);

      return null;
    }

    return {
      imdbScore: counts[8] + counts[9] - counts[0] - counts[1],
      imdbTotal: counts.reduce((a, b) => a + b, 0),
    };
  });
}

/**
 * Fetches letterboxd page + stats histogram in parallel
 */
async function getFilmBasicData(slug: string) {
  const filmUrl = `/film/${slug}/`;
  const statsUrl = `/csi/film/${slug}/rating-histogram/`;

  // The film page never carries the histogram — it arrives by CSI — so a failed
  // histogram fetch is a failed film (unknown), never a film with no ratings (0).
  const [pageResponse, statsResponse] = await Promise.all([
    throttledFetch(filmUrl),
    throttledFetch(statsUrl, { credentials: 'include', headers: { 'Referer': filmUrl } }),
  ]);

  const html = await pageResponse.text();
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const runtime = extractRuntime(doc);
  const year = extractYear(doc);
  const filmName = doc.querySelector('h1.headline-1')?.textContent?.trim() || slug;
  const imdbLink = doc.querySelector('a[href*="imdb.com/title"]')?.getAttribute('href') || null;

  const statsHtml = await statsResponse.text();
  const ratings = parseRatings(new DOMParser().parseFromString(statsHtml, 'text/html'));
  const parseEmpty = ratings.length === 0 && statsHtml.length > 500;
  const tmdb = tmdbOf(doc);
  shareFilm(slug, { h: ratings, tmdb });

  debug(`${slug}: runtime=${runtime}, year=${year}, ratings=${ratings.join(',') || 'none'}`);

  return { runtime, year, filmName, imdbLink, ratings, parseEmpty, tmdb };
}

// =============================================================================
// Score Calculation
// =============================================================================

/**
 * Calculates combined score from Letterboxd and IMDB ratings
 */
function calculateCombinedScore(lbRatings: number[], imdbScore = 0, imdbTotal = 0) {
  if (!lbRatings?.length) return { score: 0, ratio: 0 };

  const lbAbsolute = lbRatings[9] + lbRatings[8] - lbRatings[0] - lbRatings[1];
  const lbTotal = lbRatings.reduce((a, b) => a + b, 0);

  const totalScore = lbAbsolute + imdbScore;
  const totalRatings = lbTotal + imdbTotal;
  const ratio = totalRatings > 0 ? totalScore / totalRatings : 0;

  return { score: netScore(totalScore, totalRatings), ratio };
}

/** A rating label on the 10-point half-star scale ("★★★½" → 7); 0 when there is none */
const ratingValue = (label: string) => (label.match(/★/g) || []).length * 2 + (label.includes('½') ? 1 : 0);

/**
 * Tallies ratings from review page for recent reviews calculation. Scoped to
 * review entries: every page also inlines an icon sprite with one `svg.-rating`
 * per star value, which would add 10 phantom ratings per page — even past the
 * last page of reviews.
 */
function tallyRatings(doc: Document, tally: RecentTally) {
  doc.querySelectorAll('.production-viewing svg.-rating[aria-label]').forEach((svg) => {
    const value = ratingValue(svg.getAttribute('aria-label')!);

    if (value <= 0) return;
    tally.total += 1;

    if (value >= TEN_POINT.positive) tally.net += 1;
    else if (value <= TEN_POINT.negative) tally.net -= 1;
  });

  return tally;
}

/**
 * Fetches and calculates recent ratings summary
 */
async function getRecentRatingsSummary(slug: string | null = null): Promise<RecentTally | null> {
  const effectiveSlug = slug || extractSlugFromUrl(window.location.href);

  if (!effectiveSlug) return null;

  const cached = await getCachedRecentRatings(effectiveSlug);

  if (cached) return cached;

  const tally = emptyTally();
  const parser = new DOMParser();
  let failed = 0;

  // A failed page costs only its own ratings, not the whole recent %.
  const pages = await Promise.all(
    Array.from({ length: CONFIG.RECENT_RATING_PAGES }, (_, i) =>
      fetchReviewPage(effectiveSlug, i + 1).catch(() => {
        failed++;

        return '';
      }))
  );

  pages.forEach((html) => tallyRatings(parser.parseFromString(html, 'text/html'), tally));

  tally.ratio = ratioFromTally(tally.net, tally.total);

  // Only a full, measured run is worth remembering. Caching a null would pin
  // "Recent: n/a" — and with it a null threshold that can't judge any pick —
  // for the whole TTL after one bad fetch. Goodreads already guarded this.
  if (tally.ratio !== null && !failed) setCachedRecentRatings(effectiveSlug, tally);

  return tally;
}

/**
 * Recent ratings for a similar-pick candidate, fetched a page at a time and
 * stopped as soon as the unfetched pages can no longer change what its row says:
 * hopeless once even a perfect run of 5★s couldn't lift `score` × recent % to
 * `threshold`, assured once even a run of ½★s couldn't drop it below — and, for a
 * pick, which shows its recent % and is marked against `bar`, once the tally is
 * also two standard errors clear of that bar. Verdicts match a full fetch exactly,
 * so every candidate can be checked — that is what keeps a long list affordable.
 * The bounds are the verdict's alone; the row shows the tally that came back.
 * Only complete tallies enter the shared recent cache; a stopped one is kept apart
 * so a revisit can re-check it without refetching.
 */
async function getCandidateRecentRatings(slug: string, score: number, threshold: number | null, bar: number, priority: number): Promise<CandidateRecent> {
  const [full, partial] = await Promise.all([getCachedRecentRatings(slug), getCachedRecentPartial(slug)]);

  if (full) return { ratio: full.ratio, tally: full };

  // Far enough from the bar that the pages left can only move the tally within the
  // noise CONFIG.RECENT_MARGIN already allows for — taking the widest spread a ±1
  // tally can have (variance ≤ 1 − p²), so this never claims more than it knows.
  const clearOfBar = ({ ratio, total }: RecentTally) =>
    ratio != null && Math.abs(ratio - bar) > 2 * Math.sqrt((1 - ratio * ratio) / total);

  // `room` = the most ratings the unfetched pages could still add. With no
  // threshold there is nothing to settle, so every page is fetched.
  const settle = (tally: RecentTally, room: number): CandidateRecent | null => {
    if (threshold == null) return null;
    const ceiling = ratioFromTally(tally.net + room, tally.total + room);
    const best = adjust(score, ceiling);

    // A film that can't reach the threshold shows no recent % at all, so it needs no sample.
    if (best != null && best < threshold) return { ratio: ceiling, tally };
    const floor = ratioFromTally(tally.net - room, tally.total + room);
    const worst = adjust(score, floor);

    return worst != null && worst >= threshold && clearOfBar(tally) ? { ratio: floor, tally } : null;
  };

  const known = partial && settle(partial, partial.room);

  if (known) return known;

  const parser = new DOMParser();
  const tally = emptyTally();
  let perPage = 0;

  for (let page = 1; page <= CONFIG.RECENT_RATING_PAGES; page++) {
    const doc = parser.parseFromString(await fetchReviewPage(slug, page, priority), 'text/html');
    tallyRatings(doc, tally);
    tally.ratio = ratioFromTally(tally.net, tally.total); // kept current: the bar check and the row both read it
    const entries = doc.querySelectorAll('.js-review-body').length;

    if (page === 1) perPage = entries;

    if (!perPage) continue; // unrecognised markup: no bound, fetch every page as before

    if (entries < perPage) break; // a short page is the last one, so the tally is already exact
    const room = perPage * (CONFIG.RECENT_RATING_PAGES - page);
    const verdict = room && settle(tally, room);

    if (verdict) {
      setCachedRecentPartial(slug, { ...tally, room });

      return verdict;
    }
  }

  if (tally.ratio !== null) setCachedRecentRatings(slug, tally);

  return { ratio: tally.ratio, tally };
}

// =============================================================================
// Recent-review AI summary
// =============================================================================

const SUMMARY_PROMPT = `Write the review digest for a Letterboxd film page, for someone deciding whether to watch the film. They can already see the synopsis, cast and rating, so don't retell the plot or premise: tell them what reviewers make of it.

Give a one-sentence verdict, then the most common points, merging points that overlap. Choose points by how many reviewers make them, not to balance praise against complaints: a film nearly everyone loves may have no complaint worth listing, and one nearly everyone dislikes may have no praise worth listing. Leave out what only a few say, Letterboxd in-jokes and contentless one-liners.

Keep each point specific and short: the thing reviewers single out (a scene, a performance, a line, a craft choice) in **bold**, then its effect in a short sentence — "**The single-take dinner scene** ratchets up the dread", not "tense", "stunning" or "masterful". State points outright, not as "reviewers praise…", and say each only once.

A plot spoiler many reviewers discuss (who dies, a twist, how it ends) is fine: put **SPOILER:** right before it. No preamble.`;

const QUESTION_PROMPT = `Answer this question using ONLY evidence from the film reviews below, newest first. Quote or paraphrase the concrete details reviewers give. If reviewers disagree, surface the tension. Plot spoilers are fine: put **SPOILER:** right before each one (who dies, a twist, how it ends). Be direct and practical.`;

const SEARCH_SUMMARY_PROMPT = `Summarize what these film reviews say about the searched topic. Lead with the bottom line and keep it specific to what reviewers actually wrote. Plot spoilers are fine: put **SPOILER:** right before each one (who dies, a twist, how it ends). A short paragraph or a few bullets.`;

type LbxReview = { text: string; rating: number; date: string };

/** Fetches recent reviews with prose (skipping rating-only entries), each with its own rating, for the summary and the review search */
async function fetchRecentReviews(slug: string): Promise<LbxReview[]> {
  const parser = new DOMParser();

  const pages = await Promise.all(
    Array.from({ length: CONFIG.RECENT_REVIEW_PAGES }, (_, i) => fetchReviewPage(slug, i + 1).catch(() => ''))
  );

  // The list cuts a review past ~450 characters at "…" (the page's own script adds
  // its "more"); its full text is at the body's data-full-text-url, fetched only
  // for the ones cut.
  const fullText = async (body: HTMLElement | null): Promise<string> => {
    const url = body?.textContent?.trim().endsWith('…') ? body.dataset.fullTextUrl : undefined;
    const html = url ? await throttledFetch(url, { credentials: 'include' }).then((r) => r.text()).catch(() => '') : '';

    return (html ? parser.parseFromString(html, 'text/html').body : body)?.textContent?.trim().replace(/\s+/g, ' ') ?? '';
  };

  const entries = pages.flatMap((html) => [...parser.parseFromString(html, 'text/html').querySelectorAll('.production-viewing')]);

  const read = await Promise.all(entries.map(async (entry) => ({
    text: await fullText(entry.querySelector<HTMLElement>('.js-review-body')),
    rating: ratingValue(entry.querySelector('svg.-rating[aria-label]')?.getAttribute('aria-label') ?? ''),
    date: entry.querySelector('time[datetime]')?.getAttribute('datetime') ?? '',
  })));

  const seen = new Set<string>();

  return read.filter(({ text }) => text.length >= 20 && !seen.has(text) && seen.add(text));
}

// =============================================================================
// Similar Picks
// =============================================================================

/** Updates progress indicator UI */
function updateProgress(element: HTMLElement, step: number, detail = '') {
  const steps = ['Finding lists', 'Loading list', 'Fetching films', 'Scoring matches'];
  const progress = el('div', 'lbx-progress');
  const dots = el('div', 'lbx-progress-dots');

  steps.forEach((_, i) => {
    const dot = el('span', `lbx-dot lbx-dot-${i < step ? 'done' : i === step ? 'active' : 'pending'}`);
    dots.append(dot);
  });

  progress.append(dots, document.createTextNode(detail || steps[step] + '...'));
  element.textContent = '';
  element.append(progress);
}

/**
 * Which of `uids` the user has watched, and their rating (out of 10) of those
 * they rated, asked in batches of a list page's 100 posters — the call
 * Letterboxd's own posters make — all at once. Empty when logged out or on
 * failure, so nothing is hidden.
 */
async function fetchWatched(uids: (string | null | undefined)[]) {
  const ids = uids.filter((uid): uid is string => !!uid);
  const watched = new Set<string>();
  const ratings = new Map<string, number>();
  const batches = Array.from({ length: Math.ceil(ids.length / 100) }, (_, b) => b * 100);
  await Promise.all(batches.map(async (i) => {
    try {
      const res = await fetch('/ajax/letterboxd-metadata/', {
        method: 'POST', credentials: 'include',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(ids.slice(i, i + 100).map((uid) => ['productions', uid])),
      });

      const meta = await res.json();

      for (const uid of meta.watched ?? []) watched.add(uid);

      for (const { uid, rating } of meta.ratings ?? []) ratings.set(uid, rating);
    } catch (e: any) {
      debug('Failed to fetch metadata:', e.message);
    }
  }));

  return { watched, ratings };
}

/**
 * Finds candidate films from the most popular list containing this film: same or
 * shorter runtime, each with its combined score. Comparing them against the
 * current film is the display layer's job.
 */
async function findSimilarPicks(currentSlug: string, currentRuntime: number, statusElement: HTMLElement, seen: Set<string>) {
  // Earlier versions hid watched films through a filmFilter cookie on .letterboxd.com:
  // a second cookie beside the user's own (host-only) one, shadowing it site-wide.
  document.cookie = 'filmFilter=; path=/; domain=.letterboxd.com; max-age=0';

  // Films the user has seen stay out of the picks — unless they've seen this one
  // too, when only those they rated below it do — asked per film rather than
  // through that cookie, the user's own setting.
  const productionUid = document.querySelector('#backdrop[data-production-uid]')?.getAttribute('data-production-uid');

  // The same ask also gives the user's average rating, in stars, of the list's films they've rated.
  const unseen = async <T extends { uid?: string }>(films: T[], listUids: (string | undefined)[] = films.map((f) => f.uid)) => {
    const { watched, ratings } = await fetchWatched([productionUid, ...listUids]);

    for (const uid of watched) seen.add(uid);

    const rated = listUids.flatMap((uid) => ratings.get(uid ?? '') ?? []);
    const listRating = rated.length ? { stars: rated.reduce((a, b) => a + b, 0) / rated.length / 2, count: rated.length } : null;

    if (!productionUid || !watched.has(productionUid)) return { films: films.filter((f) => !watched.has(f.uid ?? '')), listRating };
    const bar = ratings.get(productionUid) ?? 0; // unrated: nothing to fall below

    return { films: films.filter((f) => (ratings.get(f.uid ?? '') ?? bar) >= bar), listRating };
  };

  try {
    const cached = await getCachedSimilarPicks(currentSlug);

    // Checked by uid, so a film watched since drops out whichever list page it came from.
    if (cached) {
      if (cached.listLink && cached.listSlugs) shareList(cached.listLink, cached.listName, cached.listSlugs, cached.listLikes);

      return { ...cached, ...await unseen(cached.films, cached.listUids) };
    }

    updateProgress(statusElement, 0);
    const listsUrl = `/film/${currentSlug}/lists/by/popular/`;
    const listsResponse = await throttledFetch(listsUrl, { credentials: 'include' });
    const listsDoc = new DOMParser().parseFromString(await listsResponse.text(), 'text/html');

    const firstList = listsDoc.querySelector('article.list-summary');

    if (!firstList) return { films: [], listName: null, listLink: null };

    const listLink = firstList.querySelector('h2.name a')?.getAttribute('href');

    if (!listLink) return { films: [], listName: null, listLink: null };

    const listName = firstList.querySelector('h2.name a')?.textContent?.trim() || 'Unknown List';

    // Paginate until we find the page containing the current film (sorted by rating).
    // Collects all films on the same page or higher — films after it on the same page are included.
    const listBaseUrl = `${listLink}by/rating/`;
    const listed: { slug: string; link: string; uid?: string }[] = [];
    let foundCurrentFilm = false;
    let foundOnPage = 0;
    let pagesSearched = 0;
    let lastPageItemCount = 0;
    const listPages: Promise<string>[] = [];

    const listPage = (page: number) => (listPages[page] ??=
      throttledFetch(page === 1 ? listBaseUrl : `${listBaseUrl}page/${page}/`, { credentials: 'include' }).then((r) => r.text()));

    for (let page = 1; page <= CONFIG.MAX_SIMILAR_PAGES; page++) {
      // Page 1 alone, where the film usually is; once it isn't, every page left loads
      // at once. A page past the one the film turns up on goes unread, failure and all.
      if (page === 2) for (let rest = page; rest <= CONFIG.MAX_SIMILAR_PAGES; rest++) listPage(rest).catch(() => {});
      updateProgress(statusElement, 1, `Loading "${listName}"${page > 1 ? ` (page ${page})` : ''}...`);
      const listDoc = new DOMParser().parseFromString(await listPage(page), 'text/html');

      pagesSearched = page;
      const pageItems = Array.from(listDoc.querySelectorAll('li.posteritem'));
      lastPageItemCount = pageItems.length;

      if (!pageItems.length) break;

      const pageSlugs: { slug: string; link: string; uid?: string }[] = [];

      for (const item of pageItems) {
        const div = item.querySelector('[data-item-slug], [data-item-link], a[href^="/film/"]');

        if (!div) continue;
        const link = div.getAttribute('data-item-link') || div.getAttribute('href') || '';
        const slug = div.getAttribute('data-item-slug') || extractSlugFromUrl(link) || '';

        if (!slug) continue;

        if (slug === currentSlug) { foundCurrentFilm = true; foundOnPage = page; continue; }

        const uid = div.getAttribute('data-postered-identifier')?.match(/"uid":"([^"]+)"/)?.[1];
        pageSlugs.push({ slug, link, uid });
      }

      listed.push(...pageSlugs);
      debug(`Page ${page}: ${pageSlugs.length} films (${pageItems.length} posteritems)${foundCurrentFilm ? ' (current film found)' : ''}`);

      if (pageItems.length > 0 && pageSlugs.length === 0 && !foundCurrentFilm) {
        console.warn(`[LBX] Selector mismatch: ${pageItems.length} posteritems on page ${page} but 0 slugs extracted — Letterboxd markup may have changed`);
      }

      if (foundCurrentFilm) break;
    }

    const listSlugs = [...listed.map((f) => f.slug), ...(foundCurrentFilm ? [currentSlug] : [])];
    const likes = listLikes(firstList);

    shareList(listLink, listName, listSlugs, likes);

    const { films: allFilmSlugs, listRating } = await unseen(listed);

    if (!allFilmSlugs.length) return { films: [], listName, listLink, listRating, stats: { totalInList: 0, runtimeMatched: 0, scored: 0, currentRuntime, foundOnPage, pagesSearched, lastPageItemCount, allScored: [] } };

    debug(`Total films across pages: ${allFilmSlugs.length}`);
    updateProgress(statusElement, 2, `Fetching ${allFilmSlugs.length} films...`);

    const allBasicData = await Promise.all(
      allFilmSlugs.map(async ({ slug, link, uid }) => {
        try {
          const cached = await getCachedFilmData(slug);

          if (cached) {
            shareFilm(slug, { h: cached.ratings, tmdb: cached.tmdb, ...scoreOf(cached) });

            return { slug, link, uid, ...cached, fromCache: true };
          }

          const basic = await getFilmBasicData(slug);

          return { slug, link, uid, ...basic, fromCache: false };
        } catch (e: any) {
          debug(`Failed to fetch ${slug}: ${e.message}, keeping as fetchFailed`);

          return { slug, link, uid, runtime: currentRuntime, year: null, filmName: slug, imdbLink: null, ratings: [], fromCache: false, fetchFailed: true };
        }
      })
    );

    allBasicData.forEach((f: any) => {
      if (!f.fromCache && !f.fetchFailed && f.runtime) {
        // Carry what scoring needs, so a later runtime match scores from here — not from nothing.
        setCachedFilmData(f.slug, { score: 0, ratio: 0, scored: false, runtime: f.runtime, year: f.year, filmName: f.filmName, ratings: f.ratings, imdbLink: f.imdbLink, tmdb: f.tmdb });
      }
    });

    // Allow any shorter film + up to TOLERANCE mins longer (no lower bound — a 90m film can beat a 200m one)
    const runtimeMatches = allBasicData.filter(
      (f: any) => f.runtime && f.runtime <= currentRuntime + CONFIG.RUNTIME_TOLERANCE
    );

    debug(`Runtime matches (≤${currentRuntime + CONFIG.RUNTIME_TOLERANCE}m): ${runtimeMatches.length}`);

    if (!runtimeMatches.length) return { films: [], listName, listLink, listRating, stats: { totalInList: allFilmSlugs.length, runtimeMatched: 0, scored: 0, currentRuntime, foundOnPage, pagesSearched, allScored: [] } };

    const uncached = runtimeMatches.filter((f: any) => !f.fromCache).length;
    updateProgress(statusElement, 3, `Scoring ${runtimeMatches.length} matches${uncached ? ` (${uncached} new)` : ''}...`);

    // The IMDb half of every match still unscored, all asked at once (see fetchImdbRatings).
    const imdbRatings = await fetchImdbRatings(runtimeMatches.map((film: any) =>
      (film.fromCache && film.scored !== false) || film.fetchFailed ? null : film.imdbLink));

    const scoredFilms = runtimeMatches.map((film: any, i) => {
      if (film.fromCache && film.scored !== false) return film;

      if (film.fetchFailed) return { ...film, score: 0, ratio: 0 };

      const imdb = imdbRatings[i];

      // Without its IMDb half the score is on another scale: the film goes unscored,
      // and its placeholder stays for the next visit to retry.
      if (!imdb) return { ...film, score: 0, ratio: 0, fetchFailed: true };
      const { score, ratio } = calculateCombinedScore(film.ratings, imdb.imdbScore, imdb.imdbTotal);

      setCachedFilmData(film.slug, { score, ratio, scored: true, runtime: film.runtime, year: film.year, filmName: film.filmName, ratings: film.ratings, tmdb: film.tmdb });
      shareFilm(film.slug, { score, ratio, tmdb: film.tmdb });

      return { ...film, score, ratio };
    });

    scoredFilms.sort((a: any, b: any) => b.score - a.score);
    const candidates: any[] = [];
    const allScored: any[] = [];
    let freshlyFetched = 0;
    let parseEmptyCount = 0;

    for (const f of scoredFilms) {
      allScored.push({ name: f.filmName, score: f.score, runtime: f.runtime, fetchFailed: f.fetchFailed, parseEmpty: f.parseEmpty });
      candidates.push({ slug: f.slug, uid: f.uid, name: f.filmName, link: f.link, score: f.score, runtime: f.runtime, year: f.year, fetchFailed: f.fetchFailed });

      if (!f.fromCache && !f.fetchFailed) {
        freshlyFetched++;

        if (f.parseEmpty) parseEmptyCount++;
      }
    }

    if (freshlyFetched >= 5 && parseEmptyCount / freshlyFetched >= 0.5) {
      console.warn(`[LBX] Histogram parser returned empty for ${parseEmptyCount}/${freshlyFetched} freshly-fetched films — Letterboxd CSI markup may have changed. Inspect /csi/film/<slug>/rating-histogram/ and update parseRatings().`);
    }

    const stats = { totalInList: allFilmSlugs.length, runtimeMatched: runtimeMatches.length, scored: scoredFilms.length, currentRuntime, foundOnPage, pagesSearched, allScored, parseEmptyCount, freshlyFetched };

    debug(`Candidate films: ${candidates.length}`);
    const result = { films: candidates, stats, listName, listLink, listRating };

    // Only a fully resolved crawl is worth a week: caching the survivors of a
    // partial one would drop every film that failed from the picks until expiry.
    if (candidates.length && !candidates.some((f: any) => f.fetchFailed)) {
      setCachedSimilarPicks(currentSlug, { films: candidates, listName, listLink, listSlugs, listUids: listed.map((f) => f.uid), listLikes: likes, stats });
    }

    return result;
  } catch (error) {
    console.error('findSimilarPicks error:', error);

    return { films: [], listName: null, listLink: null, error: true };
  }
}

// =============================================================================
// UI Display
// =============================================================================

const EASE = 'cubic-bezier(0.16, 1, 0.3, 1)';

/**
 * Places `element` in `target` right after `after` (first when null), touching the
 * DOM only when it isn't there already, and fades it in when it changed lists.
 */
function moveTo(element: HTMLElement, target: HTMLElement, after: Element | null) {
  if (element.parentElement === target && element.previousElementSibling === after) return;
  const moved = element.parentElement !== target;
  // Re-inserting a node blurs whatever inside it had focus — hand it back so the
  // ignore/restore button stays keyboard-reachable after it flips or its list
  // re-sorts under a landing check. Without preventScroll, focus() scrolls the
  // row's new list into view, jumping the page.
  // SAFETY: inside a row only its link and ignore button take focus, both HTML elements.
  const focused = element.contains(document.activeElement) ? (document.activeElement as HTMLElement) : null;

  if (after) after.after(element);
  else target.prepend(element);
  focused?.focus({ preventScroll: true });

  // A script animation, unlike a CSS one, survives the row being placed again mid-way.
  if (moved && animates(element)) element.animate([{ opacity: 0, transform: 'translateY(-3px)' }, {}], { duration: 280, easing: EASE });
}

/**
 * Starts finding similar picks — they need only the film and its runtime — with
 * their progress in a section displaySimilarPicks places once the page is ready.
 */
function startSimilarPicks(currentSlug: string, currentRuntime: number) {
  const section = el('section', 'lbx-similar');
  section.append(el('span', 'lbx-progress', 'Finding similar picks...'));
  // Filled as the picks are found, so a row can show the user has seen its film.
  const seen = new Set<string>();

  return { section, seen, found: findSimilarPicks(currentSlug, currentRuntime, section, seen), ignored: loadIgnored(IGNORED_KEY), minYear: loadMinYear() };
}

/**
 * Displays similar picks section: a candidate beats the current film when its
 * adjusted score (score × recent %) is equal or higher. Recent ratings are
 * fetched lazily, only for candidates whose score could reach the threshold,
 * and only as far as needed to settle each one. Each row is judged as soon as
 * its own ratings land, so a long list checks off film by film. A better pick
 * whose recent % also holds up against the current film's is highlighted.
 * Films the user has ignored move to a collapsed drawer and stop counting
 * towards the winner check; restoring one from the drawer undoes that. Films
 * released before the user's minimum year are left out altogether, unchecked.
 */
async function displaySimilarPicks(picks: ReturnType<typeof startSimilarPicks>, currentPromise: Promise<{ score: number; ratio: number | null; adjusted: number | null }>, anchor: HTMLElement) {
  const similarSection = picks.section;
  anchor.after(similarSection);

  const [result, ignored, current] = await Promise.all([picks.found, picks.ignored, currentPromise]);
  let minYear = await picks.minYear;

  similarSection.textContent = '';

  if (result.error) {
    similarSection.remove();

    return;
  }

  // Null when the current film's own adjusted score is unknown (no recent ratings,
  // or a score missing its IMDb half). Without a reference there is nothing to
  // beat, so every candidate is left unjudged rather than compared against a
  // fabricated 0 — which would pass them all.
  const threshold = current.adjusted;
  const stats = result.stats && { ...result.stats, currentScore: current.score, currentAdjusted: threshold };
  // Skip the review fetch for films the threshold already rules out (see couldReach).
  // The rest are all checked; getCandidateRecentRatings stops each one's fetch as
  // soon as its verdict is settled, which is what keeps that affordable.
  const films = result.films.filter((f: any) => couldReach(threshold, f.score, f.fetchFailed));

  if (threshold == null || films.length === 0) {
    // No reference means no verdict, which is not the same as nothing beating it.
    similarSection.append(films.length
      ? el('span', 'lbx-progress', 'Not enough data on this film to compare similar picks.')
      : winnerBanner(winnerMsg(), result.listName, result.listLink, result.listRating));

    if (stats) similarSection.append(debugDetails(stats));

    return;
  }

  const banner = winnerBanner('', result.listName, result.listLink, result.listRating);
  // SAFETY: winnerBanner always appends its .lbx-winner-text <span>.
  const bannerText = banner.querySelector('.lbx-winner-text') as HTMLElement;
  banner.hidden = true;
  const header = el('h3', 'lbx-similar-header', 'Similar Picks');
  // SAFETY: el creates the tag it's given, here an <a>.
  const sourceLink = el('a', 'lbx-similar-source', `From: ${result.listName}`) as HTMLAnchorElement;
  sourceLink.href = result.listLink;
  // The minimum year shares the source's line: "since [1990] · 6 hidden".
  const yearInput = document.createElement('input');
  yearInput.className = 'lbx-year-input';
  yearInput.type = 'number';
  yearInput.placeholder = 'any';
  yearInput.value = minYear ? String(minYear) : '';
  const hiddenNote = el('span');
  const yearFilter = el('label', 'lbx-year', 'since ');
  yearFilter.append(yearInput, hiddenNote);
  const sourceRow = el('div', 'lbx-similar-source-row');
  const source = el('span', 'lbx-similar-source-list');
  source.append(sourceLink, ...listRatingNote(result.listRating));
  sourceRow.append(source, yearFilter);
  const list = el('ul', 'lbx-similar-list');
  const belowToggle = el('div', 'lbx-fold-toggle');
  const below = el('ul', 'lbx-similar-list lbx-below-list');
  const drawerToggle = el('div', 'lbx-fold-toggle');
  const drawer = el('ul', 'lbx-similar-list lbx-ignored-list');
  similarSection.append(banner, header, sourceRow, list, belowToggle, below, drawerToggle, drawer);

  type Entry = { element: HTMLElement; meta: HTMLElement; button: HTMLButtonElement; film: any; passes: boolean; adjusted: number | null; settled: boolean; checking?: Promise<void> };

  const items = new Map<string, Entry>();
  let belowOpen = false;
  let drawerOpen = false;
  let drawerRevealed = false;
  // A film whose year never loaded stays in.
  const shown = (film: any) => !minYear || !film.year || +film.year >= minYear;

  /** Re-entrant render — reruns as each film's check lands and on every ignore or year change. */
  const paint = () => {
    let passCount = 0;
    let ignoredCount = 0;
    let pendingCount = 0;
    let hiddenCount = 0;
    // Placing in adjusted order re-sorts both lists; an entry still being checked
    // carries its score, so unchecked films keep the initial score order.
    const ordered = [...items.values()].sort((a, b) => (b.adjusted ?? -Infinity) - (a.adjusted ?? -Infinity));
    // Where each main-list row sat, so the ones that stay glide to their new
    // place instead of jumping when a film leaves or re-sorts.
    const top = (row: Element) => row.getBoundingClientRect().top - list.getBoundingClientRect().top;
    const was = new Map([...list.children].map((row) => [row, top(row)]));
    const last = new Map<HTMLElement, Element>();

    for (const entry of ordered) {
      // Too old: off every list and out of every count but its own.
      if (!shown(entry.film)) { hiddenCount++; entry.element.remove(); continue; }

      const isIgnored = ignored.has(entry.film.slug);

      if (isIgnored) ignoredCount++;
      else if (entry.passes) passCount++;
      else if (!entry.settled) pendingCount++;
      entry.button.textContent = isIgnored ? '↺' : '×';
      const label = isIgnored ? 'Restore — count this as a better pick again' : 'Ignore — don’t count this as a better pick';
      entry.button.title = label;
      entry.button.setAttribute('aria-label', `${label}: ${entry.film.name}`);
      // Until its own recents settle nothing has disproved a film yet, so it
      // stays in the main list rather than flickering through the fold.
      const target = isIgnored ? drawer : entry.passes || !entry.settled ? list : below;
      moveTo(entry.element, target, last.get(target) ?? null);
      last.set(target, entry.element);
    }

    // SAFETY: list only ever holds the film <li> rows moveTo places in it.
    for (const row of list.children as HTMLCollectionOf<HTMLElement>) {
      if (!was.has(row)) continue;

      // From where it shows now, a glide already under way included.
      for (const a of row.getAnimations()) if (a.id === 'glide') a.cancel();
      const dy = was.get(row)! - top(row);

      if (Math.abs(dy) > 0.5 && animates(row)) row.animate([{ transform: `translateY(${dy}px)` }, { transform: 'none' }], { id: 'glide', duration: 220, easing: EASE });
    }

    // The films that lost are receipts, not results: one folded line each way.
    const belowCount = items.size - hiddenCount - ignoredCount - passCount - pendingCount;
    belowToggle.hidden = belowCount === 0;

    if (!belowToggle.hidden) belowToggle.textContent = `${belowOpen ? '▼' : '▶'} ${belowCount} didn’t reach ${addCommas(threshold!)}`;
    below.hidden = belowToggle.hidden || !belowOpen;

    drawerToggle.hidden = ignoredCount === 0;
    drawerToggle.textContent = `${drawerOpen ? '▼' : '▶'} ${ignoredCount} ignored`;
    drawer.hidden = !drawerOpen || ignoredCount === 0;

    hiddenNote.textContent = hiddenCount ? ` · ${hiddenCount} hidden` : '';

    const isWinner = pendingCount === 0 && passCount === 0;
    banner.hidden = !isWinner;
    header.hidden = isWinner;
    sourceLink.hidden = isWinner;
    // The banner names the list; the year stays while it hides films to bring back.
    sourceRow.hidden = isWinner && !hiddenCount;

    if (isWinner) {
      const since = hiddenCount ? ` since ${minYear}` : '';
      bannerText.textContent = ignoredCount && ignoredCount === items.size - hiddenCount
        ? `★ Every similar film${since} is ignored.` : winnerMsg(since);
    } else {
      // The heading carries the count, so no row has to repeat the threshold.
      header.textContent = pendingCount ? 'Similar Picks'
        : passCount === 1 ? '1 similar film scores higher' : `${passCount} similar films score higher`;
    }
  };

  belowToggle.addEventListener('click', () => { belowOpen = !belowOpen; paint(); });
  drawerToggle.addEventListener('click', () => { drawerOpen = !drawerOpen; paint(); });
  yearInput.addEventListener('change', () => {
    minYear = parseInt(yearInput.value, 10) || null;
    saveMinYear(minYear);
    paint();
    checkShown();
  });

  const toggleIgnored = (slug: string) => {
    if (ignored.has(slug)) {
      ignored.delete(slug);
    } else {
      ignored.add(slug);

      // First ignore of the visit springs the drawer open once, so undo is discoverable.
      if (!drawerRevealed) { drawerRevealed = true; drawerOpen = true; }
    }

    saveIgnored(IGNORED_KEY, slug, ignored.has(slug));
    paint();
  };

  films.forEach((film: any) => {
    const item = el('li', 'lbx-similar-item');
    item.classList.toggle('lbx-watched', picks.seen.has(film.uid));
    // SAFETY: el creates the tag it's given, here an <a>.
    const link = el('a', 'lbx-similar-link', film.name) as HTMLAnchorElement;
    link.href = film.link;
    const meta = el('span', 'lbx-similar-meta', filmMeta(film));
    item.title = filmTooltip(film);
    const button = document.createElement('button');
    button.className = 'lbx-ignore';
    button.type = 'button';
    button.addEventListener('click', () => toggleIgnored(film.slug));
    item.append(link, meta, button);
    items.set(film.slug, { element: item, meta, button, film, passes: false, adjusted: film.score, settled: false });
  });
  paint();

  const refPct = Math.round(current.ratio! * 100);
  // What a pick's recent % has to clear to count as holding up against this film's:
  // its own, less the margin a few hundred ratings can't resolve anyway.
  const bar = current.ratio! - CONFIG.RECENT_MARGIN / 100;

  const check = async (film: any) => {
    const recent = film.fetchFailed
      ? null
      // Ranked by score: a higher film's next page goes ahead of a lower one's first,
      // so the rows settle top-down rather than all at once near the end.
      : await getCandidateRecentRatings(film.slug, film.score, threshold, bar, films.indexOf(film) + 1).catch(() => null);

    // One verdict, shared with Goodreads (shared/better-picks.ts). A film with no
    // tally at all — unscored, or its fetch out of retries — was never measured, so
    // it keeps the benefit of the doubt instead of counting as one that didn't reach.
    const [pick] = rankPicks(
      { score: current.score, ratio: current.ratio },
      [{ key: film.slug, item: film, score: film.score, ratio: recent?.ratio ?? null, unresolved: !recent }],
    ).ranked;

    const entry = items.get(film.slug)!;
    // Shown and sorted on what the reviews fetched actually ran at. The bound the
    // verdict rests on assumes every unfetched page hates the film, so it ordered the
    // list by how early each check stopped rather than by how good the pick is — and
    // it never crosses the threshold, so this can't disagree with the verdict.
    const observed = recent?.tally.ratio ?? null;
    entry.adjusted = observed == null ? pick.adjusted : adjust(film.score, observed);

    if (observed != null) shareFilm(film.slug, { adjusted: entry.adjusted!, recentTotal: recent!.tally.total });
    entry.passes = pick.passes;
    entry.settled = true;
    entry.meta.textContent = filmMeta(film, entry.adjusted == null || pick.unresolved ? '?' : addCommas(entry.adjusted));

    // Only a pick carries a recent %: a film that didn't reach the threshold is a
    // receipt, and what its check saw before giving up says little about how it runs now.
    // Amber marks the one thing worth a second look — a pick this film still beats
    // on its newest reviews, however big the score that got it here.
    if (pick.passes && observed != null) {
      const trails = observed < bar;
      entry.meta.append(el('span', trails ? 'lbx-recent lbx-trails' : 'lbx-recent', ` · recent ${pctText(observed)}`));
      entry.element.title = `${filmTooltip(film)} · ${recent!.tally.total} recent ratings${trails ? `, short of this film’s ${refPct}%` : ''}`;
    }

    if (!entry.passes) entry.element.classList.add('lbx-excluded');
    paint();
  };

  // A hidden film's check — a run of review-page fetches — waits until it's shown.
  // Two passes, so every film's shown verdict is read before any check starts.
  const checkShown = () => {
    const due = [...items.values()].filter((e) => shown(e.film));

    return Promise.all(due.map((e) => (e.checking ??= check(e.film))));
  };

  await checkShown();

  if (stats) similarSection.append(debugDetails(stats));
}

// =============================================================================
// Main
// =============================================================================

/**
 * Main entry point - orchestrates score calculation and display. The fetches start
 * at once on what the page's own HTML names — the film, its runtime, its IMDb link;
 * the score, and the display around it, wait for `histogram`: Letterboxd's ratings
 * chart, which renders later from an include of its own.
 */
async function run(histogram: Promise<number[]>) {
  const currentSlug = extractSlugFromUrl(window.location.href);
  const currentRuntime = extractRuntime(document);
  const currentYear = extractYear(document);
  const currentFilmName = document.querySelector('h1.headline-1')?.textContent?.trim() || currentSlug;
  const imdbLink = document.querySelector('a[href*="imdb.com/title"]')?.getAttribute('href') || null;

  // The picks start first: their lists page heads a long chain, and started after
  // the recent pages it would queue behind them.
  const picks = currentSlug && currentRuntime ? startSimilarPicks(currentSlug, currentRuntime) : null;
  // Similar Picks caches unscored placeholders; a hated film's real score is below 0.
  const cachedFilmPromise = currentSlug ? getCachedFilmData(currentSlug).then((raw) => (raw?.scored ? raw : null)) : Promise.resolve(null);
  // Only a score the cache lacks needs the IMDb half.
  const imdbPromise = cachedFilmPromise.then((cached) => (cached ? null : fetchImdbRatings([imdbLink]).then(([imdb]) => imdb)));
  const recentRatingsRaw = getRecentRatingsSummary().catch(() => null);

  const ratings = await histogram;
  const cachedFilm = await cachedFilmPromise;

  const reviewSection = document.querySelector<HTMLElement>('.review.body-text');
  // Anchor on the histogram container, not Letterboxd's average — films below
  // the site's own-average threshold render the histogram without one.
  const scoreAnchor = document.querySelector('.ratings-histogram-chart .rating-histogram');

  if (!scoreAnchor || !reviewSection) return;

  // One line under Letterboxd's own ratings chart: the adjusted score, as the similar picks
  // compare it, and the all-time net loved share; the working sits in a card on hover.
  const figure = el('b', undefined, '…');
  const cardFigure = el('b', undefined, '…');
  // " · 34% net loved" once scored; " · 34% → 40% net loved" once the newest reviews are in.
  const loved = el('span');
  const lovedTail = document.createTextNode(' net loved');
  const working = el('span', undefined, 'Calculating…');
  const basis = el('span');
  const cardHead = el('span', 'lbx-card-head', 'TrueScore ');
  cardHead.append(cardFigure);
  const card = el('span', 'lbx-card');
  card.append(cardHead, working, basis);
  const item = el('span', 'lbx-score-item', 'TrueScore ');
  item.append(figure, loved, card);
  const scoreLine = el('div', 'lbx-score');
  scoreLine.append(item);
  scoreAnchor.after(scoreLine);

  const showAllTime = (score: number, ratio: number, imdbFailed = false) => {
    loved.replaceChildren(` · ${pctText(ratio)}`, lovedTail);
    working.textContent = `${addCommas(Math.abs(score))} all-time`;
    basis.textContent = imdbFailed
      ? 'Net loved: 4½–5★ minus ½–1★, over Letterboxd’s ratings (IMDb’s didn’t load)'
      : 'Net loved: 4½–5★ minus ½–1★ (9–10 minus 1–2 on IMDb), over both sites’ ratings';
  };

  let scorePromise: Promise<{ score: number; ratio: number; imdbFailed?: boolean }>;

  if (cachedFilm) {
    showAllTime(cachedFilm.score, cachedFilm.ratio);
    scorePromise = Promise.resolve({ score: cachedFilm.score, ratio: cachedFilm.ratio });
  } else {
    scorePromise = imdbPromise.then((imdb) => {
      const { score, ratio } = calculateCombinedScore(ratings, imdb?.imdbScore, imdb?.imdbTotal);
      showAllTime(score, ratio, !imdb);

      // A failed IMDb fetch leaves a Letterboxd-only score: shown, but never cached,
      // so the next visit retries.
      if (imdb && currentSlug && currentRuntime) {
        setCachedFilmData(currentSlug, { score, ratio, scored: true, runtime: currentRuntime, year: currentYear, filmName: currentFilmName, tmdb: tmdbOf(document) });
      }

      return { score, ratio, imdbFailed: !imdb };
    });
  }

  // A Letterboxd-only score is on another scale: not shared.
  scorePromise.then(({ score, ratio, imdbFailed }) => {
    if (!imdbFailed && currentSlug) shareFilm(currentSlug, { score, ratio, tmdb: tmdbOf(document) });
  });

  const currentPromise = Promise.all([scorePromise, recentRatingsRaw]).then(([{ score, ratio: allTime, imdbFailed }, recentRatings]) => {
    const ratio = recentRatings?.ratio ?? null;
    const adjusted = adjust(score, ratio);
    figure.textContent = cardFigure.textContent = adjusted == null ? '—' : addCommas(adjusted);
    working.append(adjusted == null ? ' · recent unknown' : ` × ${pctText(ratio!)} in the newest ${recentRatings!.total} reviews`);

    if (ratio != null) {
      lovedTail.before(' → ', el('strong', trendClass(allTime, ratio), pctText(ratio)));

      if (recentRatings!.total < THIN_SAMPLE) loved.append(` (${recentRatings!.total} reviews)`);
    }

    if (!imdbFailed && currentSlug && adjusted != null) shareFilm(currentSlug, { adjusted, recentTotal: recentRatings!.total });

    // Nor is a Letterboxd-only score a reference for picks scored with IMDb votes.
    return imdbFailed ? { score, ratio: null, adjusted: null } : { score, ratio, adjusted };
  });

  // One fetch of the recent reviews, shared by the summary and the review search.
  let recentReviews: Promise<LbxReview[]> | undefined;
  const getRecentReviews = (slug: string) => (recentReviews ??= fetchRecentReviews(slug));
  // A review as a card, in the search and in a summary point's receipts. Halves round
  // up, so 4½★ and 5★ land on 5 (loved) and ½★ and 1★ on 1 (hated): TEN_POINT's cut.
  const reviewFields = (r: LbxReview) => ({ rating: Math.round(r.rating / 2), body: r.text, meta: r.date });

  // AI summary of recent reviews sits between the synopsis and Similar Picks.
  const summaryAnchor = currentSlug
    ? buildMediaSummary({
        anchor: reviewSection,
        classPrefix: 'lbx-summary',
        heading: 'Recent Reviews',
        summaryPrompt: SUMMARY_PROMPT,
        summaryCacheKey: `lbx_summary_${currentSlug}`,
        summaryTtl: CONFIG.SUMMARY_CACHE_MS,
        initialButtonLabel: '✦ Summarize recent reviews',
        fetchReviews: () => getRecentReviews(currentSlug).then((reviews) => reviews.map((r) => r.text)),
        renderQuote: quoteCards(() => getRecentReviews(currentSlug), (r) => r.text, reviewFields, (r) => r.date),
        // No searchAsk: the Ask already reads every review the page fetched.
        ask: { placeholder: 'Ask about this film…', questionPrompt: QUESTION_PROMPT, qaCacheKey: `lbx_summary_${currentSlug}` },
      })
    : reviewSection;

  const similarPicksPromise = picks ? displaySimilarPicks(picks, currentPromise, summaryAnchor) : Promise.resolve();

  // A search over the same recent reviews, under the summary. Fetched once the
  // picks are done, so its pages never queue ahead of theirs.
  if (currentSlug) {
    Promise.allSettled([currentPromise, similarPicksPromise])
      .then(() => getRecentReviews(currentSlug))
      .then((reviews) => {
        if (reviews.length < 5) return;
        summaryAnchor.appendChild(buildSearchSection({
          reviews,
          fields: reviewFields,
          toText: (r) => r.text,
          summaryPrompt: SEARCH_SUMMARY_PROMPT,
          exampleQuery: 'ending OR score',
        }));
      });
  }

  await Promise.all([currentPromise, similarPicksPromise]);
}

// =============================================================================
// Observer
// =============================================================================

let observer: MutationObserver | null = null;

function initObserver() {
  if (observer) observer.disconnect();

  const histogram = new Promise<number[]>((resolve) => {
    const tryResolve = () => {
      const ratings = parseRatings(document);

      if (!ratings.length) return;
      observer?.disconnect();

      if (pageSlug) shareFilm(pageSlug, { h: ratings, tmdb: tmdbOf(document) });
      resolve(ratings);
    };

    observer = new MutationObserver(tryResolve);
    observer.observe(document.body, { childList: true, subtree: true });
    tryResolve();
  });

  // A film with ratings says so in the page's own HTML (its average, in a meta tag):
  // only then do the fetches start before the ratings chart renders. An unreleased
  // film's never does, and its picks crawl would be for nothing.
  const rated = !!document.querySelector('meta[name="twitter:data2"]');

  // run() needs the synopsis too, so a rated film with one always gets its score line.
  if (rated && document.querySelector('.review.body-text')) expectMount('pdp-badge', '.lbx-score');
  (rated ? run(histogram) : histogram.then(() => run(histogram)))
    .catch((error) => console.error('LBX Extension error:', error));
}

initObserver();

void backfillShared();
