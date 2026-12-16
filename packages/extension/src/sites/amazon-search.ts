// Amazon search page - sort by rating score
import { addCommas } from '../shared/utils';
import { markBestRatios, cycleBestRatios, orderByCssBand } from '../shared/score-grid';
import { reportMount } from '../shared/breakage';
import { storeGet, storeSet } from '../shared/cache';
import { cardRatingEl, gridCards, parsePopover, popoverUrl, RESULT_ITEMS, shareScore } from '../shared/amazon';

const CACHE_KEY = 'amz-rating-cache';
const CACHE_TTL = 30 * 24 * 60 * 60 * 1000;

// Definitive zero-parses are cached too, short-lived, so no-review products
// don't refetch on every sort pass; transport failures throw and stay uncached.
const NEG_TTL = 6 * 60 * 60 * 1000;

// Result grids: search (current and legacy), browse/promo pages, brand stores.
const RESULT_LISTS = '.s-result-list.s-search-results, #mainResults .s-result-list, .dcl-html-grid, [data-testid="product-grid-container"] > ul';

// The score grids' three bands: loved (≥ 0, best first), then the unknown — no
// rating on the card, or a failed popover fetch — in page order, then the hated.
// Unknown is not a net 0, so it never ranks among the zeros.
const band = (score: number | null) => (score == null ? 1 : score < 0 ? 2 : 0);

const sortFunction = ([a]: [number | null, Element], [b]: [number | null, Element]) =>
  band(a) - band(b) || (b ?? 0) - (a ?? 0);

const getCache = async () => {
  const cache = (await storeGet(CACHE_KEY)) ?? {};
  const now = Date.now();

  for (const key in cache) {
    if (now - cache[key].ts > (cache[key].totalReviews > 0 ? CACHE_TTL : NEG_TTL)) delete cache[key];
  }

  return cache;
};

const saveCache = (cache: any) => storeSet(CACHE_KEY, cache);

// One popover request per ASIN at a time, so overlapping sort passes share it.
const popovers = new Map<string, Promise<any>>();

const fetchRatings = (productSIN: string) => {
  let ratings = popovers.get(productSIN);

  if (!ratings) {
    ratings = fetch(
      popoverUrl(productSIN),
      { method: 'GET', mode: 'cors', credentials: 'include' }
    )
      .then(async (resp) => {
        if (!resp.ok) throw new Error('Failed to fetch ratings');

        return { ...parsePopover(await resp.text()), ts: Date.now() };
      })
      .finally(() => popovers.delete(productSIN));
    popovers.set(productSIN, ratings);
  }

  return ratings;
};

const getRatingScores = async (productSIN: string, elementToReplace: Element, cache: any) => {
  try {
    const now = Date.now();
    let ratings = cache[productSIN];

    if (!ratings || now - ratings.ts > CACHE_TTL) {
      ratings = await fetchRatings(productSIN);
      cache[productSIN] = ratings;
    }

    const scorePercentage = ratings.fiveStars - ratings.oneStars;
    const calculatedScore = shareScore(ratings.fiveStars, ratings.oneStars, ratings.totalReviews) || 0;
    elementToReplace.textContent = ` ${addCommas(calculatedScore)} ratio: (${scorePercentage}%)`;
    elementToReplace.setAttribute('data-nps', String(calculatedScore));
    elementToReplace.setAttribute('data-nps-ratio', String(scorePercentage));

    return { calculatedScore };
  } catch (e) {
    console.error(`Failed to get rating for ${productSIN}:`, e);

    return { calculatedScore: null };
  }
};

// Amazon empties far-off result cards as you scroll (their contents detached,
// the card kept), so a re-sort — say, infinite scroll appending the next page —
// can't find the rating inside them and would sink them as unrated. The detached
// rating node keeps its score, so each card remembers it.
const ratingEls = new WeakMap<Element, Element>();
let picks: (Element | null)[] = [];
let resultObs: MutationObserver | null = null;
let observedContainer: Element | null = null;
const pauseObs = () => { if (resultObs) resultObs.disconnect(); };

const resumeObs = () => {
  if (resultObs && observedContainer?.isConnected)
    resultObs.observe(observedContainer, { childList: true });
};

// Sort passes overlap — new cards start their fetches at once instead of waiting
// out the previous pass — and only the newest pass, which saw the most cards,
// applies its order.
let latestSort = 0;

const sortAmazonResults = async () => {
  const pass = ++latestSort;
  const items = document.querySelectorAll(RESULT_ITEMS);
  const fetchPromises: Promise<[number | null, Element]>[] = [];
  const cache = await getCache();

  // The scan loop is synchronous, so pausing here blinds the observer only to
  // our own dedup removals — host mutations can't interleave with it.
  pauseObs();

  for (const { item, asin, ratingEl, duplicate } of gridCards(items, (item) => cardRatingEl(item) || ratingEls.get(item) || null)) {
    if (duplicate) { item.remove(); continue; }

    if (!ratingEl) { fetchPromises.push(Promise.resolve([null, item])); continue; }

    ratingEls.set(item, ratingEl);

    fetchPromises.push(
      getRatingScores(asin, ratingEl, cache).then(({ calculatedScore }): [number | null, Element] => [calculatedScore, item])
    );
  }

  resumeObs();

  const results = await Promise.allSettled(fetchPromises);
  // Merged into what's stored now: an overlapping pass may have saved meanwhile.
  void saveCache({ ...(await getCache()), ...cache });

  if (pass !== latestSort) return;

  const itemsArr: [number | null, Element][] = results
    .filter((r): r is PromiseFulfilledResult<[number | null, Element]> => r.status === 'fulfilled')
    .map(r => r.value);

  // A grid of 8+ results none of which scored means the cards or their rating lines moved.
  if (itemsArr.length >= 8) reportMount('grid', itemsArr.some(([score]) => score !== null));

  itemsArr.sort(sortFunction);

  const searchResults = document.querySelector(RESULT_LISTS);

  if (searchResults && itemsArr.length > 0) {
    // Rank by CSS `order`, never by moving cards: Amazon doesn't refill an emptied
    // card once it has been moved, so a re-sort after infinite scroll left every
    // card that was emptied at the time blank for good.
    orderByCssBand(searchResults, itemsArr.map(([, item]) => item));
    const tinted = markBestRatios(itemsArr.map(([, item]) => ratingEls.get(item) ?? null));
    picks = itemsArr.flatMap(([, item]) => (tinted.some((el) => el === ratingEls.get(item)) ? [item] : []));
  }
};

(async function main() {
  const isSearchPage = () => /s\?k|s\?i|s\?|\/b\/|browse\.html|\/stores\//.test(location.href);

  const debouncedSort = (() => {
    let timer: ReturnType<typeof setTimeout>;

    return () => {
      clearTimeout(timer);
      timer = setTimeout(() => void sortAmazonResults(), 300);
    };
  })();

  const watchResults = () => {
    const container = document.querySelector(RESULT_LISTS);

    if (!container || container === observedContainer) return;
    pauseObs();
    observedContainer = container;
    resultObs = new MutationObserver(debouncedSort);
    resultObs.observe(container, { childList: true });
  };

  cycleBestRatios(() => picks);

  if (isSearchPage()) { await sortAmazonResults(); watchResults(); }

  let navObs: MutationObserver | null = null;

  const onNavigate = () => {
    if (!isSearchPage()) return;
    debouncedSort();
    navObs?.disconnect(); // one live slot — pushState bursts must not stack 10s body observers

    const bodyObs = new MutationObserver(() => {
      const container = document.querySelector(RESULT_LISTS);

      if (container && container !== observedContainer) {
        bodyObs.disconnect();
        watchResults();
        debouncedSort();
      }
    });

    navObs = bodyObs;
    bodyObs.observe(document.body, { childList: true, subtree: true });
    setTimeout(() => bodyObs.disconnect(), 10000);
  };

  const origPush = history.pushState;
  history.pushState = function (...args: Parameters<History['pushState']>) { origPush.apply(this, args); onNavigate(); };

  const origReplace = history.replaceState;
  history.replaceState = function (...args: Parameters<History['replaceState']>) { origReplace.apply(this, args); onNavigate(); };

  window.addEventListener('popstate', onNavigate);
})();
