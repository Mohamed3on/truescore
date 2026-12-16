import { animates } from '@truescore/gmaps-shared';
import { cacheEntries, storeGet, storeSet } from '../shared/cache';
import { couldReach } from '../shared/better-picks';
import { loadIgnored, saveIgnored } from '../shared/ignored-picks';
import { calculateCombinedScore, extractRuntime, extractSlugFromUrl, extractYear, fetchImdbRatings, fetchReviewPageText, findSimilarPicks, getCachedFilmData, getCachedRecentRatings, judgePick, LBX_CONFIG, lbxHooks, parseRatings, readRecentReviews, recentBar, scoreOf, setCachedFilmData, setCachedRecentRatings, tallyPages, throttledFetch, tmdbOf, type LbxReview, type RecentTally, type SharedFilm } from '../shared/letterboxd';
import { adjust, THIN_SAMPLE, trendClass } from '../shared/recency';
import { buildMediaSummary } from '../shared/review-summary';
import { buildSearchSection, quoteCards } from '../shared/review-search';
import { addCommas, el } from '../shared/utils';
import { z } from 'zod';
import { expectMount } from '../shared/breakage';

// =============================================================================
// Configuration
// =============================================================================
const CONFIG = { ...LBX_CONFIG, SUMMARY_CACHE_MS: 7 * 24 * 60 * 60 * 1000 /* 1 week */ };

// =============================================================================
// Utilities
// =============================================================================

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

// The Similar Picks crawl (shared/letterboxd.ts) shares its films and lists too, and asks the background for IMDb.
Object.assign(lbxHooks, { shareFilm, shareList, imdbHistograms: (ids: string[]) => chrome.runtime.sendMessage({ type: 'imdbHistograms', ids }) });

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

const pctText = (ratio: number) => `${Math.round(ratio * 100)}%`;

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

// One fetch per review page of this page's film per visit, however many steps read
// it: its recent % and its summary and search read the same newest pages. A similar
// pick's pages are read once, so they aren't kept.
const reviewPages = new Map<string, Promise<string>>();
const pageSlug = extractSlugFromUrl(location.href);

/** Fetches one recent-reviews page (reviews/by/added) as HTML */
const fetchReviewPage = (slug: string, page: number, priority?: number) => {
  const url = `/film/${slug}/reviews/by/added/page/${page}/`;

  if (slug !== pageSlug) return fetchReviewPageText(slug, page, priority);
  let pending = reviewPages.get(url);

  if (!pending) {
    pending = fetchReviewPageText(slug, page);
    reviewPages.set(url, pending);
    // A failed fetch shouldn't pin its failure for the rest of the visit.
    pending.catch(() => reviewPages.delete(url));
  }

  return pending;
};

// =============================================================================
// Score Calculation
// =============================================================================

/**
 * Fetches and calculates recent ratings summary
 */
async function getRecentRatingsSummary(slug: string | null = null): Promise<RecentTally | null> {
  const effectiveSlug = slug || extractSlugFromUrl(window.location.href);

  if (!effectiveSlug) return null;

  const cached = await getCachedRecentRatings(effectiveSlug);

  if (cached) return cached;

  let failed = 0;

  // A failed page costs only its own ratings, not the whole recent %.
  const pages = await Promise.all(
    Array.from({ length: CONFIG.RECENT_RATING_PAGES }, (_, i) =>
      fetchReviewPage(effectiveSlug, i + 1).catch(() => {
        failed++;

        return '';
      }))
  );

  const tally = tallyPages(pages);

  // Only a full, measured run is worth remembering. Caching a null would pin
  // "Recent: n/a" — and with it a null threshold that can't judge any pick —
  // for the whole TTL after one bad fetch. Goodreads already guarded this.
  if (tally.ratio !== null && !failed) setCachedRecentRatings(effectiveSlug, tally);

  return tally;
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

/** Fetches recent reviews with prose (skipping rating-only entries), each with its own rating, for the summary and the review search */
async function fetchRecentReviews(slug: string): Promise<LbxReview[]> {
  const pages = await Promise.all(
    Array.from({ length: CONFIG.RECENT_REVIEW_PAGES }, (_, i) => fetchReviewPage(slug, i + 1).catch(() => ''))
  );

  return readRecentReviews(pages, (url) => throttledFetch(url, { credentials: 'include' }).then((r) => r.text()));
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

  return { section, seen, found: findSimilarPicks(currentSlug, currentRuntime, (step, detail) => updateProgress(section, step, detail), seen), ignored: loadIgnored(IGNORED_KEY), minYear: loadMinYear() };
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
  const bar = recentBar(current.ratio!);

  const check = async (film: any) => {
    // Ranked by score: a higher film's next page goes ahead of a lower one's first,
    // so the rows settle top-down rather than all at once near the end.
    const { pick, recent, observed, adjusted } = await judgePick(film, current, threshold, bar, films.indexOf(film) + 1);
    const entry = items.get(film.slug)!;
    entry.adjusted = adjusted;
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
