import { z } from 'zod';
import { airbnbStats, type AirbnbStats } from '../shared/airbnb-stats';
import { cacheGetMaybe, cacheSetMaybe } from '../shared/cache';
import { setupScoreGrid, structuralContainers } from '../shared/score-grid';
import { extendSearchPage } from './airbnb-search-extra';

const CARD = '[data-testid="card-container"]';
const cache = new Map<string, Promise<AirbnbStats | null>>();
const STATS_TTL = 7 * 24 * 60 * 60 * 1000;

// Airbnb took ~120 listing requests at once, then refused a burst of ~200.
const MAX_ACTIVE = 24;
const queue: { priority: number; start: () => void }[] = [];
let active = 0;
const PDP_SECTIONS_HASH = 'e684d30a625b62ffc44534b933a39e82ca704d9176de1e27eaffa02dd68df990';

// Search data has no per-star shares, so each card costs a listing request.
// Requests queue for a slot, and the highest priority waiting goes next.
const pump = () => {
  while (active < MAX_ACTIVE && queue.length) {
    const best = queue.reduce((top, entry, i) => (entry.priority > queue[top].priority ? i : top), 0);
    active++;
    queue.splice(best, 1)[0].start();
  }
};

const withFetchSlot = async <T>(priority: number, work: () => Promise<T>): Promise<T> => {
  // Pump on the next task, so cards that ask together are ordered together.
  await new Promise<void>((start) => {
    queue.push({ priority, start });
    setTimeout(pump);
  });

  try { return await work(); }
  finally {
    active--;
    pump();
  }
};

// The host's "4.92 (123)" rating line; our extra cards carry the same text.
const ratingLine = (card: Element): Element | undefined => [...card.querySelectorAll('span[aria-hidden="true"], .ts-air-extra-rating')]
  .find((span) => /^\d[\d.,]*\s*\(\d/.test(span.textContent?.trim() || ''));

// Score the likeliest leaders first: many reviews at a high rating.
const priorityOf = (card: Element): number => {
  const [, rating = '0', count = '0'] = ratingLine(card)?.textContent?.trim().match(/^([\d.,]+)\s*\(([\d.,\s]+)\)/) || [];

  return Number(rating.replace(',', '.')) * Math.log1p(Number(count.replace(/\D/g, '')));
};

// A card's current price: the lowest currency amount in its price row, which
// also shows the original price of a discount. Null without a currency symbol.
const priceOf = (card: Element): number | null => {
  const row = card.querySelector('[data-testid="price-availability-row"]')?.textContent || '';

  const amounts = [...row.matchAll(/\p{Sc}\s?(\d[\d.,]*)|(\d[\d.,]*)\s?\p{Sc}/gu)]
    .map((match) => Number((match[1] ?? match[2]).replace(/[.,](?=\d{3}(?!\d))/g, '').replace(',', '.')));

  return amounts.length ? Math.min(...amounts) : null;
};

// A dated search prices each stay in total; show its nightly rate beside it, as
// a pseudo-element so the host's DOM and `priceOf` never see the extra amount.
const nightCount = (): number => {
  const params = new URLSearchParams(location.search);
  const nights = Math.round((Date.parse(params.get('checkout') || '') - Date.parse(params.get('checkin') || '')) / 86_400_000);

  return nights > 1 ? nights : 0;
};

const showNightlyRates = () => {
  const nights = nightCount();

  for (const card of document.querySelectorAll(CARD)) {
    const row = card.querySelector('[data-testid="price-availability-row"]');
    const total = priceOf(card);
    const text = row?.textContent || '';

    if (!row || /night/i.test(text)) continue;
    // The visible price line, beside the price-breakdown button; our own cards' row is the line.
    const line = row.querySelector('button')?.closest('[aria-hidden="true"]') || row;
    const symbol = text.match(/\p{Sc}/u)?.[0];
    const rate = total !== null && nights ? Math.round(total / nights).toLocaleString(document.documentElement.lang || undefined) : '';
    const label = rate && symbol ? `· ${/\p{Sc}\s?\d/u.test(text) ? symbol + rate : `${rate} ${symbol}`} night` : '';

    if (label) line.setAttribute('data-ts-night', label);
    else line.removeAttribute('data-ts-night');
  }
};

// A minimum net-loved ratio, beside the results heading: scored listings below it
// are hidden; unscored ones stay. User intent, kept across searches.
const MIN_RATIO_KEY = 'airbnb_min_ratio';
let minRatio: number | null = null;
const ratioHidden = new WeakSet<HTMLElement>();

const minRatioInput = Object.assign(document.createElement('input'), { type: 'number', min: '-100', max: '100', placeholder: 'any' });
const hiddenCount = document.createElement('span');
const minRatioControl = Object.assign(document.createElement('label'), { className: 'ts-air-min' });

minRatioControl.append('Min ratio', minRatioInput, '%', hiddenCount);

const filterByRatio = () => {
  // The heading's column sits alone in a row: join it there, on the same line.
  const headingColumn = document.querySelector('[data-testid="stays-page-heading"]')?.closest('section')?.parentElement;

  if (headingColumn && minRatioControl.previousElementSibling !== headingColumn) headingColumn.after(minRatioControl);
  let hidden = 0;
  let scored = 0;

  for (const container of structuralContainers(CARD)([...document.querySelectorAll(CARD)])) {
    for (const child of container.children) {
      if (!(child instanceof HTMLElement)) continue;
      const ratio = child.querySelector('.nps-score-badge[data-nps-ratio]')?.getAttribute('data-nps-ratio');
      const single = ratio != null && child.querySelectorAll(CARD).length === 1;
      const hide = minRatio !== null && single && Number(ratio) < minRatio;

      if (single) scored++;

      if (hide) {
        child.style.display = 'none';
        ratioHidden.add(child);
        hidden++;
      } else if (ratioHidden.delete(child)) child.style.display = '';
    }
  }

  const label = hidden ? `${hidden} hidden (${Math.round((hidden / scored) * 100)}%)` : '';

  if (hiddenCount.textContent !== label) hiddenCount.textContent = label;
};

minRatioInput.addEventListener('input', () => {
  minRatio = minRatioInput.value.trim() === '' ? null : minRatioInput.valueAsNumber;
  (minRatio === null ? chrome.storage.local.remove(MIN_RATIO_KEY) : chrome.storage.local.set({ [MIN_RATIO_KEY]: minRatio })).catch(() => {});
  filterByRatio();
});

chrome.storage.local.get(MIN_RATIO_KEY).then(({ [MIN_RATIO_KEY]: stored }) => {
  minRatio = z.number().safeParse(stored).data ?? null;
  minRatioInput.value = minRatio === null ? '' : String(minRatio);
  filterByRatio();
}).catch(() => {});

const nightStyle = document.createElement('style');

nightStyle.textContent = `
  [data-ts-night]::after { content: attr(data-ts-night); align-self: baseline; margin-left: 4px; font-weight: 400; color: #6a6a6a; white-space: nowrap; }
  .ts-air-min { display: inline-flex; align-items: center; gap: 6px; margin-left: 16px; font-size: 14px; line-height: 18px; color: #6a6a6a; white-space: nowrap; }
  .ts-air-min input { width: 7ch; height: 32px; padding: 0 8px; border: 1px solid #b0b0b0; border-radius: 8px; font: inherit; color: #222; background: #fff; }
  .ts-air-min input:focus-visible { outline: 2px solid #222; outline-offset: 1px; }
  .ts-air-min span:not(:empty) { margin-left: 4px; }
`;

document.head.append(nightStyle);

const refreshPage = () => {
  showNightlyRates();
  filterByRatio();
};

refreshPage();

let nightTimer: ReturnType<typeof setTimeout>;

new MutationObserver(() => {
  clearTimeout(nightTimer);
  nightTimer = setTimeout(refreshPage, 200);
}).observe(document.body, { childList: true, subtree: true, characterData: true });

const listingId = (card: Element): string | null => {
  const href = card.querySelector<HTMLAnchorElement>('a[href*="/rooms/"]')?.getAttribute('href');

  return href?.match(/\/rooms\/(\d+)/)?.[1] ?? null;
};

const statsFromApi = async (id: string): Promise<AirbnbStats | null | undefined> => {
  const bootstrap = JSON.parse(document.getElementById('data-initializer-bootstrap')?.textContent || '{}');
  const apiKey = bootstrap['layout-init']?.api_config?.key;

  if (!apiKey) return undefined;

  const variables = {
    id: btoa(`StayListing:${id}`),
    demandStayListingId: btoa(`DemandStayListing:${id}`),
    pdpSectionsRequest: { adults: '1', layouts: ['SIDEBAR', 'SINGLE_COLUMN'], sectionIds: ['REVIEWS_DEFAULT'] },
    includePdpLayoutPipelineInputs: false,
    includePdpMigrationBookItNavFragment: false,
    includeGpBookItFragment: true,
    includePdpMigrationBookItFloatingFooterFragment: false,
    includePdpMigrationBookItSidebarFragment: false,
    includePdpMigrationBookItCalendarSheetFragment: false,
    includePdpMigrationBookItNonExperiencedGuestFragment: false,
    includeGpBookItNonExperiencedGuestFragment: true,
    includePdpMigrationPropertyAvailableRoomsFragment: false,
    includeGpPropertyAvailableRoomsFragment: true,
    includeRecentAskPdpQuestions: false,
    includePdpOffers: false,
  };

  const response = await fetch(`/api/v3/StaysPdpSections/${PDP_SECTIONS_HASH}?operationName=StaysPdpSections`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', 'X-Airbnb-API-Key': apiKey, 'X-CSRF-Without-Token': '1' },
    body: JSON.stringify({
      operationName: 'StaysPdpSections',
      variables,
      extensions: { persistedQuery: { version: 1, sha256Hash: PDP_SECTIONS_HASH } },
    }),
  });

  if (!response.ok) return undefined;
  const body = await response.text();
  const data = JSON.parse(body);

  // A missing quality object usually means Airbnb changed the private query;
  // a quality object with no reviews is a definitive unscored listing.
  if (!data?.data?.node?.pdpPresentation?.quality) return undefined;

  return airbnbStats(body);
};

const statsFromPage = async (id: string): Promise<AirbnbStats | null> => {
  const response = await fetch(`/rooms/${id}`, { credentials: 'same-origin' });

  if (!response.ok) throw new Error(`Airbnb listing ${id}: ${response.status}`);
  const page = new DOMParser().parseFromString(await response.text(), 'text/html');

  return airbnbStats(page.getElementById('data-deferred-state-0')?.textContent || 'null');
};

const statsForListing = (id: string, priority: number): Promise<AirbnbStats | null> => {
  const cached = cache.get(id);

  if (cached) return cached;

  const pending = (async () => {
    const key = `airbnb_stats_${id}`;
    const stored = await cacheGetMaybe(key, STATS_TTL);

    if (stored) return stored.value;

    const stats = await withFetchSlot(priority, async () => {
      const apiStats = await statsFromApi(id).catch(() => undefined);

      return apiStats !== undefined ? apiStats : statsFromPage(id);
    });

    void cacheSetMaybe(key, stats);

    return stats;
  })().catch(() => {
    cache.delete(id); // Let the grid's backoff retry a transient failure.

    return null;
  });

  cache.set(id, pending);

  return pending;
};

setupScoreGrid({
  cardSelector: CARD,
  idOf: listingId,
  scoreForCard: async (card) => {
    const id = listingId(card);

    if (!id) return null;
    const stats = await statsForListing(id, priorityOf(card));

    return stats && { score: stats.score, nps: stats.nps, total: stats.count };
  },
  placeBadge: (card, badge) => {
    badge.prepend(' · TrueScore ');
    badge.title = `${badge.title}. Net loved: 5★ minus 1★, over all reviews`;
    const extraRating = card.querySelector('.ts-air-extra-rating');

    if (extraRating) {
      extraRating.append(badge);

      return;
    }

    // The visible host rating has no stable test ID. Its hidden spoken label
    // sits next to this numeric span; fall back to the listing title if absent.
    (ratingLine(card)?.parentElement || card.querySelector('[data-testid="listing-card-title"]') || card).append(badge);
  },
  // A search grid can contain a "similar dates" carousel as one child. Rank
  // its cards in their own row, but never treat the entire carousel as a card.
  rankableChild: (child) => child.querySelectorAll(CARD).length <= 1,
  priceOf,
});

extendSearchPage();
