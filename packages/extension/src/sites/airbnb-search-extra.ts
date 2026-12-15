import { structuralContainers } from '../shared/score-grid';
import { expectMount, reportMount } from '../shared/breakage';

const CARD = '[data-testid="card-container"]';
const SEARCH_HASH = '721e300ca0bb1d5b980854763b64af3e53a7c2eb05bc6eb8c9cc032f835e2dfb';

// Airbnb's pages hold 18 listings, and its search pages open only at a multiple
// of 18 up to page 15 (any other cursor falls back to page one), so a search
// holds at most 270. A request returns at most 40, so 8 × 36 loads them all.
const NATIVE_PAGE = 18;
const LAST_OFFSET = 14 * NATIVE_PAGE;
const PAGE_SIZE = 2 * NATIVE_PAGE;
const PAGES = 8;
const BLOCK = PAGE_SIZE * PAGES;
const PAGER = 'nav[aria-label="Search results pagination"]';

// Airbnb's search cursor: a base64 JSON offset into the result list.
const cursorAt = (offset: number) => btoa(JSON.stringify({ section_offset: 0, items_offset: offset, version: 1 }));

const itemsOffset = (url: string): number => {
  try { return Number(JSON.parse(atob(new URL(url).searchParams.get('cursor') || '')).items_offset) || 0; }
  catch { return 0; }
};

// Strings cross into the MAIN world intact; objects in a CustomEvent's detail don't.
const pinOnMap = (spot: string | null): void => { document.dispatchEvent(new CustomEvent('ts-air-pin', { detail: spot })); };

export type SearchListing = {
  demandStayListing?: { id?: string; location?: { coordinate?: { latitude: number; longitude: number } } };
  title?: string;
  subtitle?: string;
  avgRatingLocalized?: string;
  contextualPictures?: { picture?: string; id?: string }[];
  structuredDisplayPrice?: { primaryLine?: { price?: string; discountedPrice?: string; originalPrice?: string; qualifier?: string; accessibilityLabel?: string } };
  badges?: { text?: string }[];
  structuredContent?: { primaryLine?: { body?: string }[] };
  paymentMessages?: { text?: string }[];
};

export const listingId = (listing: SearchListing): string | null => {
  try { return atob(listing.demandStayListing?.id || '').match(/:(\d+)$/)?.[1] || null; }
  catch { return null; }
};

const mainGrid = (): Element | null => {
  const nativeCards = [...document.querySelectorAll(CARD)].filter((card) => !card.closest('.ts-air-extra'));

  return [...structuralContainers(CARD)(nativeCards)]
    .sort((a, b) => b.querySelectorAll(CARD).length - a.querySelectorAll(CARD).length)[0] || null;
};

type SearchFilter = { filterName: string; filterValues: string[] };

// The page's own StaysSearch variables, sent back whole with only the filters and cursor rewritten.
type SearchRequest = { rawParams?: SearchFilter[]; cursor?: string };

type StaysSearchVariables = { staysSearchRequest?: SearchRequest; staysMapSearchRequestV2?: SearchRequest };

const deferredVariables = async (url: string, initialUrl: string): Promise<StaysSearchVariables | null> => {
  let state = document.getElementById('data-deferred-state-0')?.textContent;

  if (url !== initialUrl) {
    const response = await fetch(url, { credentials: 'same-origin' });

    if (!response.ok) return null;
    const page = new DOMParser().parseFromString(await response.text(), 'text/html');
    state = page.getElementById('data-deferred-state-0')?.textContent;
  }

  if (!state) return null;
  // SAFETY: Airbnb's deferred state lists its query cache as [query key, data] pairs;
  // any other shape throws here and the caller's catch drops the extra results.
  const entries = JSON.parse(state).niobeClientData as [string, unknown][];
  const key = entries.find(([name]) => name.startsWith('StaysSearch:'))?.[0];

  return key ? JSON.parse(key.slice('StaysSearch:'.length)) : null;
};

const loadResults = async (url: string, initialUrl: string): Promise<{ listings: SearchListing[]; nextCursor?: string } | null> => {
  const bootstrap = JSON.parse(document.getElementById('data-initializer-bootstrap')?.textContent || '{}');
  const apiKey = bootstrap['layout-init']?.api_config?.key;
  const variables = await deferredVariables(url, initialUrl);

  if (!apiKey || !variables?.staysSearchRequest?.rawParams) return null;
  // Airbnb adds its default 18-item filter before URL filters. Replace every
  // copy so each request returns the most listings it can.
  const params = variables.staysSearchRequest.rawParams;
  variables.staysSearchRequest.rawParams = [
    ...params.filter((param) => param.filterName !== 'itemsPerGrid' && param.filterName !== 'cursor'),
    { filterName: 'itemsPerGrid', filterValues: [String(PAGE_SIZE)] },
  ];

  // Every page's cursor is known up front, so all pages load at once.
  const start = itemsOffset(url);

  const page = async (index: number): Promise<SearchListing[] | null> => {
    const cursor = cursorAt(start + index * PAGE_SIZE);
    const body = structuredClone(variables);
    body.staysSearchRequest!.cursor = cursor;

    if (body.staysMapSearchRequestV2) body.staysMapSearchRequestV2.cursor = cursor;

    const response = await fetch(`/api/v3/StaysSearch/${SEARCH_HASH}?operationName=StaysSearch`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'X-Airbnb-API-Key': apiKey, 'X-CSRF-Without-Token': '1' },
      body: JSON.stringify({
        operationName: 'StaysSearch',
        variables: body,
        extensions: { persistedQuery: { version: 1, sha256Hash: SEARCH_HASH } },
      }),
    });

    if (!response.ok) return null;
    const listings = (await response.json())?.data?.presentation?.staysSearch?.results?.searchResults;

    return Array.isArray(listings) ? listings : null;
  };

  // A cursor past the last page would fall back to page one, so stop there.
  const count = Math.min(PAGES, Math.floor((LAST_OFFSET - start) / PAGE_SIZE) + 1);
  const pages = await Promise.all(Array.from({ length: count }, (_, index) => page(index).catch(() => null)));
  // A first page with no results means Airbnb changed the query (its hash, most often).
  reportMount('search-query', !!pages[0]);

  if (!pages[0]) return null;
  const seen = new Set<string>();

  const listings = pages.flatMap((listings) => listings || []).filter((listing) => {
    const id = listingId(listing);

    if (!id || seen.has(id)) return false;
    seen.add(id);

    return true;
  });

  return {
    listings,
    nextCursor: pages[count - 1]?.length === PAGE_SIZE && start + BLOCK <= LAST_OFFSET ? cursorAt(start + BLOCK) : undefined,
  };
};

const listingUrl = (id: string, photoId?: string): string => {
  const url = new URL(`/rooms/${id}`, location.origin);
  const search = new URL(location.href).searchParams;

  for (const [from, to] of [['adults', 'adults'], ['children', 'children'], ['infants', 'infants'], ['pets', 'pets'], ['checkin', 'check_in'], ['checkout', 'check_out']]) {
    const value = search.get(from);

    if (value) url.searchParams.set(to, value);
  }

  if (photoId) url.searchParams.set('photo_id', photoId);

  return url.pathname + url.search;
};

const ensureStyles = (): void => {
  if (document.getElementById('ts-air-extra-style')) return;
  const style = document.createElement('style');
  style.id = 'ts-air-extra-style';
  // Measured off Airbnb's own search cards, in its own font.
  style.textContent = `
    .ts-air-extra { display: grid; min-width: 0; align-content: start; }
    .ts-air-extra [data-testid="card-container"] { min-width: 0; font-family: inherit; font-size: 15px; line-height: 19px; font-weight: 500; color: #222; }
    .ts-air-extra-photo { position: relative; aspect-ratio: 4 / 3; overflow: hidden; border-radius: 20px; background: #ebebeb; }
    .ts-air-extra-photo > a, .ts-air-extra-photo [data-testid="listing-image"] { display: block; width: 100%; height: 100%; }
    .ts-air-extra-photo [data-testid="listing-image"] { display: flex; overflow-x: auto; scroll-snap-type: x mandatory; scrollbar-width: none; overscroll-behavior-x: contain; }
    .ts-air-extra-photo img { flex: 0 0 100%; width: 100%; height: 100%; object-fit: cover; scroll-snap-align: start; }
    .ts-air-extra-nav { position: absolute; top: 50%; width: 32px; height: 32px; margin-top: -16px; display: grid; place-items: center; padding: 0; border: 0; border-radius: 50%; background: rgb(255 255 255 / 0.9); box-shadow: 0 0 0 1px rgb(0 0 0 / 0.04), 0 2px 4px rgb(0 0 0 / 0.18); color: #222; cursor: pointer; opacity: 0; transition: opacity 0.2s, transform 0.2s; }
    .ts-air-extra-nav svg { width: 12px; height: 12px; fill: none; stroke: currentcolor; stroke-width: 4; }
    .ts-air-extra-nav[data-dir="-1"] { left: 12px; }
    .ts-air-extra-nav[data-dir="1"] { right: 12px; }
    .ts-air-extra-photo:hover .ts-air-extra-nav:not([hidden]), .ts-air-extra-nav:focus-visible { opacity: 1; }
    .ts-air-extra-nav:hover { background: #fff; transform: scale(1.04); }
    .ts-air-extra-nav:active { transform: scale(0.96); }
    .ts-air-extra-nav:focus-visible { outline: 2px solid #222; outline-offset: 2px; }
    .ts-air-extra-nav[hidden] { display: none; }
    .ts-air-extra-dots { position: absolute; bottom: 12px; left: 50%; display: flex; gap: 5px; align-items: center; transform: translateX(-50%); pointer-events: none; }
    .ts-air-extra-dots span { width: 6px; height: 6px; border-radius: 50%; background: #fff; opacity: 0.6; transition: opacity 0.2s, transform 0.2s; }
    .ts-air-extra-dots span.on { opacity: 1; }
    .ts-air-extra-dots span.edge { transform: scale(0.7); }
    .ts-air-extra-photo a:focus-visible { outline: 2px solid #222; outline-offset: -4px; border-radius: 20px; }
    .ts-air-extra-badge { position: absolute; top: 14px; left: 12px; padding: 6px 13px; border: 1px solid transparent; border-radius: 16px; background: rgb(255 255 255 / 0.925); box-shadow: 0 0 0 1px rgb(0 0 0 / 0.01), 0 2px 4px rgb(0 0 0 / 0.08); font-size: 14px; line-height: 18px; color: #000; pointer-events: none; }
    .ts-air-extra-info { display: grid; grid-template-columns: minmax(0, 1fr); gap: 2px; padding-top: 9px; }
    .ts-air-extra-title-row { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; }
    .ts-air-extra-title-row a { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: inherit; text-decoration: none; }
    @media (hover: hover) and (pointer: fine) { .ts-air-extra-title-row a:hover { text-decoration: underline; } }
    .ts-air-extra-title-row a:focus-visible { outline: 2px solid #222; outline-offset: 2px; }
    .ts-air-extra-rating { display: inline-flex; flex-shrink: 0; align-items: center; gap: 4px; white-space: nowrap; }
    .ts-air-extra-rating svg { width: 12px; height: 12px; fill: currentcolor; }
    .ts-air-extra-subtitle { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: #6a6a6a; }
    .ts-air-extra-dot { margin: 0 4px; color: #c1c1c1; }
    .ts-air-extra-price { margin-top: 6px; }
    .ts-air-extra-price s { margin-right: 4px; color: #6a6a6a; }
    .ts-air-extra-pills { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 4px; }
    .ts-air-extra-pills span { padding: 2.5px 4px; border-radius: 6px; background: rgb(242 242 242 / 0.75); font-size: 11px; line-height: 15px; color: #6a6a6a; }
  `;
  document.head.append(style);
};

const el = (tag: string, className: string, text = ''): HTMLElement => {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;

  return node;
};

// Airbnb's rating star, as its own cards draw it.
const STAR_PATH = 'm15.1 1.58-4.13 8.88-9.86 1.27a1 1 0 0 0-.54 1.74l7.3 6.57-1.97 9.85a1 1 0 0 0 1.48 1.06l8.62-5 8.63 5a1 1 0 0 0 1.48-1.06l-1.97-9.85 7.3-6.57a1 1 0 0 0-.55-1.73l-9.86-1.28-4.12-8.88a1 1 0 0 0-1.82 0z';

const star = (): SVGSVGElement => {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 32 32');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', STAR_PATH);
  svg.append(path);

  return svg;
};

// Photo arrows and dots over a scroll-snapping strip, as Airbnb's cards have:
// at most five dots, sliding with the photo and shrunk at an edge with more beyond.
const carousel = (track: HTMLElement, count: number): HTMLElement[] => {
  const button = (dir: number): HTMLElement => {
    const node = el('button', 'ts-air-extra-nav');
    node.setAttribute('type', 'button');
    node.dataset.dir = String(dir);
    node.setAttribute('aria-label', dir < 0 ? 'Previous photo' : 'Next photo');
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 32 32');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', dir < 0 ? 'M20 28 8.7 16.7a1 1 0 0 1 0-1.4L20 4' : 'm12 4 11.3 11.3a1 1 0 0 1 0 1.4L12 28');
    svg.append(path);
    node.append(svg);
    node.addEventListener('click', () => track.scrollBy({ left: dir * track.clientWidth, behavior: 'smooth' }));

    return node;
  };

  const prev = button(-1);
  const next = button(1);
  const dots = el('div', 'ts-air-extra-dots');
  dots.setAttribute('aria-hidden', 'true');
  const shown = Math.min(count, 5);
  dots.append(...Array.from({ length: shown }, () => el('span', '')));

  const update = () => {
    const index = Math.round(track.scrollLeft / (track.clientWidth || 1));
    const first = Math.max(0, Math.min(index - 2, count - shown));
    prev.hidden = index === 0;
    next.hidden = index >= count - 1;
    [...dots.children].forEach((dot, i) => {
      dot.classList.toggle('on', first + i === index);
      dot.classList.toggle('edge', (i === 0 && first > 0) || (i === shown - 1 && first + shown < count));
    });
  };

  track.addEventListener('scroll', update, { passive: true });
  update();

  return [prev, next, dots];
};

const renderListing = (listing: SearchListing): HTMLElement | null => {
  const id = listingId(listing);
  const photo = listing.contextualPictures?.[0];

  // A listing with no reviews ("New") can't score, so it isn't worth a card.
  if (!id || !photo?.picture || !/\(\d/.test(listing.avgRatingLocalized || '')) return null;
  const href = listingUrl(id, photo.id);
  const wrapper = el('div', 'ts-air-extra');
  wrapper.dataset.tsAirId = id;
  const card = document.createElement('article');
  card.setAttribute('data-testid', 'card-container');

  const frame = el('div', 'ts-air-extra-photo');
  const imageLink = document.createElement('a');
  imageLink.href = href;
  imageLink.setAttribute('aria-label', `View ${listing.subtitle || listing.title || 'listing'}`);
  const image = document.createElement('div');
  image.setAttribute('data-testid', 'listing-image');
  const pictures = listing.contextualPictures!.flatMap((entry) => entry.picture || []);

  image.append(...pictures.map((src) => {
    const img = document.createElement('img');
    img.src = src;
    img.alt = '';
    img.loading = 'lazy';

    return img;
  }));
  imageLink.append(image);
  frame.append(imageLink);

  if (pictures.length > 1) frame.append(...carousel(image, pictures.length));
  const badge = listing.badges?.find((entry) => entry.text)?.text;

  if (badge) frame.append(el('div', 'ts-air-extra-badge', badge));

  const titleRow = el('div', 'ts-air-extra-title-row');
  const title = el('a', '', listing.title || listing.subtitle || 'Stay');
  title.setAttribute('href', href);
  title.setAttribute('data-testid', 'listing-card-title');
  titleRow.append(title);

  const rating = el('span', 'ts-air-extra-rating', listing.avgRatingLocalized);
  rating.prepend(star());
  titleRow.append(rating);

  const info = el('div', 'ts-air-extra-info');
  info.append(titleRow, el('div', 'ts-air-extra-subtitle', listing.subtitle || ''));
  const facts = listing.structuredContent?.primaryLine?.flatMap((line) => line.body || []) || [];

  if (facts.length) {
    const factLine = el('div', 'ts-air-extra-subtitle');
    facts.forEach((fact, index) => factLine.append(...(index ? [el('span', 'ts-air-extra-dot', '·')] : []), fact));
    info.append(factLine);
  }

  const priceLine = listing.structuredDisplayPrice?.primaryLine;
  const amount = priceLine?.discountedPrice || priceLine?.price;
  const price = el('div', 'ts-air-extra-price', amount ? [amount, priceLine?.qualifier].filter(Boolean).join(' ') : priceLine?.accessibilityLabel || '');

  price.setAttribute('data-testid', 'price-availability-row');

  if (amount && priceLine?.originalPrice) price.prepend(el('s', '', priceLine.originalPrice));
  info.append(price);
  const pills = listing.paymentMessages?.flatMap((message) => message.text || []) || [];

  if (pills.length) {
    const row = el('div', 'ts-air-extra-pills');
    row.append(...pills.map((text) => el('span', '', text)));
    info.append(row);
  }

  card.append(frame, info);
  wrapper.append(card);
  const coordinate = listing.demandStayListing?.location?.coordinate;

  // Pin the listing on Airbnb's map while hovered, as its own cards do (airbnb-map.ts).
  if (coordinate) {
    const spot = JSON.stringify({ lat: coordinate.latitude, lng: coordinate.longitude, label: amount || '★' });
    wrapper.addEventListener('mouseenter', () => pinOnMap(spot));
    wrapper.addEventListener('mouseleave', () => pinOnMap(null));
  }

  return wrapper;
};

export const extendSearchPage = (): void => {
  const initialUrl = location.href;
  let loadedUrl = '';
  let cards: HTMLElement[] = [];
  let nextCursor: string | undefined;
  let generation = 0;

  // Airbnb's pagination click handler uses its own cursor rather than the
  // anchor href. Navigate our rewritten links directly.
  document.addEventListener('click', (event) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const target = event.target;
    const link = target instanceof Element ? target.closest<HTMLAnchorElement>('a[data-ts-air-original-href]') : null;

    if (!link) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    location.assign(link.href);
  }, true);

  const removeExtras = () => {
    document.querySelectorAll('.ts-air-extra').forEach((card) => card.remove());
    pinOnMap(null);

    for (const link of document.querySelectorAll<HTMLAnchorElement>('a[data-ts-air-original-href]')) {
      if (!link.dataset.tsAirOriginalHref) continue;
      link.href = link.dataset.tsAirOriginalHref;
      delete link.dataset.tsAirOriginalHref;
    }

    document.querySelector(PAGER)?.classList.remove('ts-air-paged', 'ts-air-last');
  };

  // Point a pager arrow at a cursor, or at the first page when there is none.
  const pointPagerLink = (label: string, cursor: string | null) => {
    const link = document.querySelector<HTMLAnchorElement>(`${PAGER} a[aria-label="${label}"]`);

    if (!link) return;
    link.dataset.tsAirOriginalHref ||= link.href;
    const url = new URL(link.dataset.tsAirOriginalHref);

    if (cursor) url.searchParams.set('cursor', cursor);
    else {
      url.searchParams.delete('cursor');
      url.searchParams.delete('pagination_search');
    }

    link.href = url.href;
  };

  const mount = (grid: Element) => {
    ensureStyles();
    const existing = new Set([...grid.querySelectorAll<HTMLElement>('.ts-air-extra')].map((card) => card.dataset.tsAirId));

    for (const card of cards) if (!existing.has(card.dataset.tsAirId)) grid.append(card);
    // Airbnb's numbered links step 18 listings at a time, inside what we show:
    // keep only the arrows, stepping a whole block.
    const start = itemsOffset(location.href);
    const pager = document.querySelector(PAGER);
    pager?.classList.add('ts-air-paged');
    pager?.classList.toggle('ts-air-last', !nextCursor);

    if (nextCursor) pointPagerLink('Next', nextCursor);

    if (start > 0) pointPagerLink('Previous', start > BLOCK ? cursorAt(start - BLOCK) : null);
  };

  const refresh = async () => {
    const url = location.href;
    const grid = mainGrid();

    if (!grid) return;

    if (url === loadedUrl) {
      if (cards.length) mount(grid);

      return;
    }

    loadedUrl = url;
    cards = [];
    nextCursor = undefined;
    removeExtras();
    const run = ++generation;
    const data = await loadResults(url, initialUrl).catch(() => null);

    if (run !== generation || url !== location.href || !data) return;
    const existingIds = new Set([...document.querySelectorAll(CARD)].map((card) => card.querySelector('a[href*="/rooms/"]')?.getAttribute('href')?.match(/\/rooms\/(\d+)/)?.[1]));
    cards = data.listings.filter((listing) => !existingIds.has(listingId(listing) || '')).map(renderListing).filter((card): card is HTMLElement => !!card);
    nextCursor = data.nextCursor;

    if (cards.length) expectMount('search-extra', '.ts-air-extra');
    const currentGrid = mainGrid();

    if (currentGrid) mount(currentGrid);
  };

  let timer: ReturnType<typeof setTimeout>;
  const schedule = () => { clearTimeout(timer); timer = setTimeout(() => { void refresh(); }, 250); };

  schedule();
  new MutationObserver(schedule).observe(document.body, { childList: true, subtree: true });
  window.addEventListener('popstate', schedule);
};
