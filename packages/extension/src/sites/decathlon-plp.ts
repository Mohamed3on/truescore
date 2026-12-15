import { afterHydration } from '../shared/utils';
import { APAC_RATING, extractDecathlonIds, fetchScore, getDecathlonSite } from '../shared/decathlon';
import { createThrottledFetcher } from '../shared/throttled-fetch';
import { setupScoreGrid, containersBySelector } from '../shared/score-grid';

const throttledFetch = createThrottledFetcher(8);
const site = getDecathlonSite();

if (!site) throw new Error('unsupported locale');

const CONTAINERS = 'ul.product-grid, ul.carousel-slides-wrapper';

// The Asia-Pacific shops' tiles that show a rating. Their grid places each one
// absolutely, where CSS `order` can't rank it, so there they keep the host's order
// and ] / [ walk them by score instead.
const CARD = site.apac ? `[data-testid="producthit-tile-box"]:has(${APAC_RATING})` : `:is(${CONTAINERS}) .product-card`;
const LINK = 'a[href*="/p/"]';

// Decathlon lists the same product once per colourway; hide the repeats so the
// grid ranks distinct products. This is genuinely per-site (one grid does it),
// so it stays here with its own observer rather than in the shared ranker.
const dedupGrid = () => {
  const seen = new Set<string>();

  for (const li of document.querySelectorAll(`:is(${CONTAINERS}) > li`)) {
    const link = li.querySelector(LINK);

    if (!link) continue;
    const ids = extractDecathlonIds(link.getAttribute('href')!);

    if (!ids) continue;
    // SAFETY: the selector only matches <li> elements.
    (li as HTMLElement).style.display = seen.has(ids.productId) ? 'none' : '';
    seen.add(ids.productId);
  }
};

// One fetch per product, shared by the early prefetch below and the grid.
const scores = new Map<string, Promise<any>>();

const scoreFor = (link: Element | null) => {
  const ids = link && extractDecathlonIds(link.getAttribute('href')!);

  if (!ids) return Promise.resolve(null);
  let score = scores.get(ids.productId);

  if (!score) scores.set(ids.productId, (score = fetchScore(site, ids.sku, ids.productId, throttledFetch)));

  return score;
};

// Scores for the cards on the page — and any that render before the grid starts —
// start fetching at once; only the badges wait until React has hydrated the
// server-rendered grid (see afterHydration).
const prefetch = () => { for (const link of document.querySelectorAll(`${CARD} ${LINK}`)) scoreFor(link); };

prefetch();

const prefetchObs = new MutationObserver(prefetch);

prefetchObs.observe(document.body, { childList: true, subtree: true });

const startGrid = () => setupScoreGrid({
  cardSelector: CARD,
  scoreForCard: (card) => scoreFor(card.querySelector(LINK)),
  placeBadge: (card, badge) => {
    if (site.apac) card.querySelector(APAC_RATING)?.append(badge);
    else card.querySelector('.review__fullstars__votes')?.after(badge);
  },
  // The PLP grid is React-reconciled (fiber keys on its `li`s) and `display:
  // grid`; the default CSS-band ranking is the only kind it doesn't fight, and
  // it also can't corrupt the carousel tracks the way node moves could.
  discover: site.apac ? undefined : containersBySelector(CONTAINERS),
  unrankedLayout: site.apac,
});

afterHydration().then(() => {
  prefetchObs.disconnect();
  startGrid();
});

let dedupFrame: number;

const scheduleDedup = () => {
  cancelAnimationFrame(dedupFrame);
  dedupFrame = requestAnimationFrame(dedupGrid);
};

scheduleDedup();

new MutationObserver(scheduleDedup).observe(document.body, { childList: true, subtree: true });
