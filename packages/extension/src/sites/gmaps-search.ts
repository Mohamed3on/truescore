// Google Maps search results: an opt-in sort by TrueScore. ⌥Z (or a click on
// the chip beside "Results") sorts the loaded results, and again restores Maps'
// order; ⌥⇧Z (shift-click) first scrolls the list until Maps has loaded every
// result. Maps lays the feed out as a flex column, so the sort is CSS `order`
// only — Maps' nodes never move. A new search starts unsorted.
import { histogramFromPreview, netScore, overallScoreFromHistogram, type Histogram } from '@truescore/gmaps-shared';
import { cacheGet, cacheSet } from '../shared/cache';
import { parseRatingAndCount } from '../shared/locale-number';

const RESULT = '[role="article"]';

// Material Symbols' "sort": the chip is this icon alone, since Maps' header
// row wraps when full and its own "Sort by" (on some searches) leaves ~120px.
const SORT_ICON =
  '<svg viewBox="0 -960 960 960" width="18" height="18" fill="currentColor" aria-hidden="true"><path d="M120-240v-80h240v80H120Zm0-200v-80h480v80H120Zm0-200v-80h720v80H120Z"/></svg>';

let loading = false;

const findFeed = () => document.querySelector<HTMLElement>('[role="feed"]');

// "Results for <query>": a sort stays on through map moves, loaded pages and a
// place opened and closed (Maps rebuilds the feed), and drops with a new query.
const queryOf = (feed: HTMLElement) => feed.getAttribute('aria-label') ?? '';
let sortedQuery: string | null = null;

// Search results carry no star histogram, so each sorted result's comes from
// the preview RPC Maps itself calls when a place opens: a plain GET, ~13 KB, and
// a page of 20 lands in ~2 s. Any featureId slots into this pb; without its 14m1
// flag Google leaves the histogram out.
const PREVIEW_PB = '!1m15!1s{fid}!2sx!3m12!1m3!1d19418.47!2d13.43!3d52.52!2m3!1f0.0!2f0.0!3f0.0!3m2!1i1024!2i768!4f13.1!12m4!2m3!1i360!2i120!4i8!13m57!2m2!1i203!2i100!3m2!2i4!5b1!6m6!1m2!1i86!2i86!1m2!1i408!2i240!7m33!1m3!1e1!2b0!3e3!1m3!1e2!2b1!3e2!1m3!1e2!2b0!3e3!1m3!1e8!2b0!3e3!1m3!1e10!2b0!3e3!1m3!1e10!2b1!3e2!1m3!1e10!2b0!3e4!1m3!1e9!2b1!3e2!2b1!9b0!15m8!1m7!1m2!1m1!1e2!2m2!1i195!2i195!3i20!14m1!7e81!15m109!1m26!13m9!2b1!3b1!4b1!6i1!8b1!9b1!14b1!20b1!25b1!18m15!3b1!4b1!5b1!6b1!13b1!14b1!17b1!21b1!22b1!30b1!32b1!33m1!1b1!34b1!36e2!10m1!8e3!11m1!3e1!17b1!20m2!1e3!1e6!24b1!25b1!26b1!27b1!29b1!30m1!2b1!36b1!37b1!39m3!2m2!2i1!3i1!43b1!52b1!54m1!1b1!55b1!56m1!1b1!61m2!1m1!1e1!65m5!3m4!1m3!1m2!1i224!2i298!72m22!1m8!2b1!5b1!7b1!12m4!1b1!2b1!4m1!1e1!4b1!8m10!1m6!4m1!1e1!4m1!1e3!4m1!1e4!3sother_user_google_review_posts__and__hotel_and_vr_partner_review_posts!6m1!1e1!9b1!89b1!90m2!1m1!1e2!98m4!1b1!2b1!3b1!6b0!103b1!113b1!114m3!1b1!2m1!1b1!117b1!122m1!1b1!126b1!127b1!128m1!1b1!21m0!22m1!1e81!30m8!3b1!6m2!1b1!2b1!7m2!1e3!2b1!9b1!34m5!7b1!10b1!14b1!15m1!1b0!37i805';
const HISTOGRAM_KEY = 'rc_search_hist_';
const HISTOGRAM_TTL = 7 * 24 * 60 * 60 * 1000;
const PARALLEL = 6;

const scores = new Map<string, number>();
const requested = new Set<string>();
const queue: string[] = [];
let inflight = 0;

const featureIdOf = (result: Element) =>
  decodeURIComponent(result.querySelector('a[href*="/maps/place/"]')?.getAttribute('href') ?? '').match(/!1s(0x[\da-f]+:0x[\da-f]+)/i)?.[1];

const fetchHistogram = async (fid: string): Promise<Histogram | null> => {
  const cached: Histogram | null = await cacheGet(HISTOGRAM_KEY + fid, HISTOGRAM_TTL);

  if (cached) return cached;
  const res = await fetch(`/maps/preview/place?authuser=0&hl=en&pb=${encodeURIComponent(PREVIEW_PB.replace('{fid}', fid))}`);
  const histogram = histogramFromPreview(JSON.parse((await res.text()).replace(/^\)\]\}'\s*/, '')));

  if (histogram) void cacheSet(HISTOGRAM_KEY + fid, histogram);

  return histogram;
};

const pump = () => {
  while (inflight < PARALLEL && queue.length) {
    const fid = queue.shift()!;
    inflight++;
    fetchHistogram(fid)
      .then((h) => {
        if (!h) return;
        scores.set(fid, overallScoreFromHistogram(h));
        sync();
      })
      .catch(() => {})
      .finally(() => {
        inflight--;
        pump();
      });
  }
};

// The TrueScore off Google's histogram; until that lands (or if it never does),
// one guessed from "4.1 stars 6,263 Reviews" (localized, read by its numbers),
// as if every rating were a 5★ or a 1★.
const scoreOf = (result: Element) => {
  const fid = featureIdOf(result);

  if (fid && scores.has(fid)) return scores.get(fid)!;

  if (fid && !requested.has(fid)) {
    requested.add(fid);
    queue.push(fid);
    pump();
  }

  const { rating, count } = parseRatingAndCount(result.querySelector('.ZkP5Je')?.getAttribute('aria-label') ?? '');

  return netScore((count * (rating - 3)) / 2, count);
};

const setOrder = (el: HTMLElement, order: string) => {
  if (el.style.order !== order) el.style.order = order;
};

// Results permute among their own slots; the header, dividers and Maps' loading
// row keep theirs. Orders are negative so whatever Maps appends before the next
// pass lands at the bottom, where Maps put it, rather than above the header.
const applySort = (feed: HTMLElement) => {
  // SAFETY: Maps' feed is plain HTML markup (theirs, not ours); its rows are HTML elements.
  const kids = [...feed.children] as HTMLElement[];
  const slots = kids.flatMap((kid, i) => (kid.querySelector(RESULT) ? [i] : []));
  const ranked = slots.map((i) => ({ kid: kids[i], n: scoreOf(kids[i]) })).sort((a, b) => b.n - a.n);
  const slot = new Map(kids.map((kid, i) => [kid, i]));
  ranked.forEach(({ kid }, r) => slot.set(kid, slots[r]));

  for (const [kid, i] of slot) setOrder(kid, String(i - kids.length));
};

const clearSort = (feed: HTMLElement) => {
  sortedQuery = null;

  for (const kid of feed.children) {
    // SAFETY: as in applySort, the rows of Maps' feed are HTML elements.
    setOrder(kid as HTMLElement, '');
  }
};

const toggle = (feed: HTMLElement) => {
  if (sortedQuery === queryOf(feed)) clearSort(feed);
  else sortedQuery = queryOf(feed);
  sync();
};

// Maps pages results in as the feed scrolls: hold it at the bottom until Maps
// prints its end-of-list note, or adds nothing for a few seconds.
const loadAllAndSort = async (feed: HTMLElement) => {
  if (loading) return;
  loading = true;
  sync();
  const query = queryOf(feed);
  let count = 0;
  let idleSince = Date.now();

  while (feed.isConnected && queryOf(feed) === query && !feed.querySelector('.HlvSq') && Date.now() - idleSince < 6000) {
    feed.scrollTop = feed.scrollHeight;
    await new Promise((r) => setTimeout(r, 300));
    const n = feed.querySelectorAll(RESULT).length;

    if (n > count) {
      count = n;
      idleSince = Date.now();
    }
  }

  loading = false;

  if (queryOf(feed) === query) sortedQuery = query;
  feed.scrollTop = 0;
  sync();
};

const mountChip = (feed: HTMLElement) => {
  const row = feed.querySelector('h1')?.parentElement; // Maps' "Results" heading

  if (!row) return;
  let chip = row.querySelector<HTMLButtonElement>('.ts-review-sort');

  if (!chip) {
    chip = row.appendChild(document.createElement('button'));
    chip.className = 'ts-review-sort';
    chip.ariaLabel = 'Sort by TrueScore';
    chip.title = 'Highest TrueScore first (⌥Z)\nShift-click: load every result first (⌥⇧Z)';
    chip.addEventListener('click', (e) => (e.shiftKey ? loadAllAndSort(feed) : toggle(feed)));
  }

  // While ⌥⇧Z loads, the count so far stands in for the icon.
  const label = loading ? `${feed.querySelectorAll(RESULT).length}…` : '';

  if (chip.dataset.label !== label) {
    chip.dataset.label = label;

    if (label) chip.textContent = label;
    else chip.innerHTML = SORT_ICON;
  }

  const pressed = String(sortedQuery === queryOf(feed));

  if (chip.getAttribute('aria-pressed') !== pressed) chip.setAttribute('aria-pressed', pressed);
};

const sync = () => {
  const feed = findFeed();

  if (!feed) return;

  if (sortedQuery === queryOf(feed)) applySort(feed);
  else if (sortedQuery != null) clearSort(feed);
  mountChip(feed);
};

// Captured, and taken even in the search box, where focus stays after a search:
// there ⌥Z would only type Ω.
document.addEventListener(
  'keydown',
  (e) => {
    if (e.code !== 'KeyZ' || !e.altKey || e.metaKey || e.ctrlKey) return;
    const feed = findFeed();

    if (!feed) return;
    e.preventDefault();

    if (e.shiftKey) loadAllAndSort(feed);
    else toggle(feed);
  },
  true,
);

// Maps' DOM settles between interactions (a handful of mutation batches while
// panning) and a pass takes well under a millisecond, so resync on every batch:
// before paint, so a header Maps re-renders never shows without its chip.
new MutationObserver(sync).observe(document.body, { childList: true, subtree: true });
