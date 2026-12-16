import { netScore } from '@truescore/gmaps-shared';
import { cardScores, DM, DOCMORRIS, fetchRatingLabels, fetchReviews, fetchStats, getScoreFromStats, MEDIAMARKT, recommendOf, reviewToText, ROSSMANN, searchTerm, secondaryRatings, variantDims, type BvReview, type BvSite } from '../../shared/bazaarvoice';
import { dmUnitPrice } from '../../shared/dm';
import { MM_CARD, MM_RATING, mmCardId } from '../../shared/mediamarkt';
import { adjust, isSample, recentRatio, RECENT_REVIEWS } from '../../shared/recency';
import { SAMPLE_MAX } from '../../shared/review-summary';
import { localSearch, orSearch, queryTerms, ratingStats } from '../../shared/review-search';
import { loadPage } from '../page';
import { scoreFields, type McpItem, type McpList, type McpReview, type McpSearch, type McpSite } from '../types';

const reviewOf = (r: BvReview): McpReview => ({ rating: r.rating, title: r.title || undefined, text: r.body || undefined, meta: r.productName, date: r.date });

// The newest reviews' share, as the panel's gauge shows it, and the score it
// damps when those are a sample of the whole.
export const recentFacts = (ratings: number[], total: number, score: number) => {
  const newest = ratings.slice(0, RECENT_REVIEWS);
  const ratio = recentRatio(newest);

  const facts = new Map<string, string | number>();

  if (ratio != null && isSample(newest.length, total)) {
    facts.set(`Recent positive (newest ${newest.length})`, `${Math.round(ratio * 100)}%`);
    facts.set('Adjusted score (by the newest reviews)', adjust(score, ratio));
  }

  return Object.fromEntries(facts);
};

// A search as the worker runs one where a site has none: every review read holding any term.
export const searchAmong = (query: string, reviews: McpReview[]): McpSearch => {
  const matches = localSearch(reviews, (r) => ({ rating: r.rating, title: r.title, body: r.text, meta: r.meta }))(queryTerms(query));

  return searchResult(query, matches.length, matches);
};

const searchResult = (query: string, count: number, matches: McpReview[]): McpSearch => {
  const { nps, rated } = ratingStats(matches.map((r) => r.rating));
  const five = matches.filter((r) => r.rating === 5).length;
  const one = matches.filter((r) => r.rating === 1).length;

  return { query, matches: count, truescore: rated ? netScore(five - one, rated) : null, positivePct: rated ? Math.round(nps) : null, reviews: matches };
};

const productIdIn = (name: string, bv: BvSite, url: URL) => {
  const id = bv.productIdOf(url.pathname);

  if (!id) throw new Error(`That isn't a ${name} product page URL`);

  return id;
};

const statsOf = async (name: string, bv: BvSite, productId: string) => {
  const stats = await fetchStats(bv, productId);

  if (!stats) throw new Error(`${name} has no reviews for product ${productId}`);

  return stats;
};

type UnitPrice = (productId: string) => Promise<[string, string] | null>;

const itemOf = (name: string, bv: BvSite, unitPrice?: UnitPrice) => async (url: URL): Promise<McpItem> => {
  const productId = productIdIn(name, bv, url);
  const stats = await statsOf(name, bv, productId);
  const scored = getScoreFromStats(stats);

  if (!scored) throw new Error(`${name} has no star ratings for product ${productId}`);
  const reviews = fetchReviews(bv, productId, Promise.resolve(scored.total));

  const [all, recent, labels, price] = await Promise.all([
    reviews.all,
    reviews.recent,
    stats.SecondaryRatingsAveragesOrder?.length ? fetchRatingLabels(bv) : null,
    unitPrice?.(productId).catch(() => null),
  ]);

  const recommend = recommendOf(stats);
  const dist: { RatingValue: number; Count: number }[] = stats.RatingDistribution ?? [];

  const facts = {
    ...(recommend && { Recommend: `${recommend.pct}% (${recommend.recommended} of ${recommend.total})` }),
    ...Object.fromEntries(secondaryRatings(stats, labels).map((r) => [r.label, `${r.average.toFixed(1)} of ${r.range}${r.ends ? ` (1 = ${r.ends[0]}, ${r.range} = ${r.ends[1]})` : ''}`])),
    ...(price && { 'Unit price': `${price[0]} ${price[1]}` }),
    ...recentFacts(recent.map((r) => r.rating), scored.total, scored.score),
    ...Object.fromEntries(variantDims(all).flatMap((dim) => dim.rows.map((row) => [
      `${dim.label}: ${row.label}`,
      `${row.score > 0 ? '+' : ''}${row.score} net, ${row.score > 0 ? '+' : ''}${Math.round((row.score / (row.n || 1)) * 100)}% of ${row.n} reviews`,
    ]))),
  };

  return {
    site: name,
    url: url.href,
    name: all.find((r) => r.productId === productId)?.productName ?? all[0]?.productName,
    truescore: scored.score,
    positivePct: Math.round(scored.nps),
    reviewCount: scored.total,
    stars: dist.length ? [1, 2, 3, 4, 5].map((n) => dist.find((d) => d.RatingValue === n)?.Count ?? 0) : undefined,
    reviews: all.map(reviewOf),
    reviewsNote: all.length < scored.total
      ? `The ${all.length} newest of ${scored.total}, each text once (syndicated copies and double posts dropped). Reviews of the product's family members (meta names which) are included.`
      : undefined,
    facts,
  };
};

// The extension's review search: BazaarVoice's own past the SAMPLE_MAX reviews it
// downloads, else a match among them.
const searchOf = (name: string, bv: BvSite, item: (url: URL) => Promise<McpItem>) => async (url: URL, query: string): Promise<McpSearch> => {
  const productId = productIdIn(name, bv, url);
  const total = Number((await statsOf(name, bv, productId)).TotalReviewCount) || 0;

  if (total <= SAMPLE_MAX) return searchAmong(query, (await item(url)).reviews);
  const hit = await orSearch((term) => searchTerm(bv, productId, term), { text: reviewToText, date: (r) => r.date })(queryTerms(query));

  return searchResult(query, hit.total, hit.matches.map(reviewOf));
};

// Listings are capped: the grid scores what the shopper loads, and each card costs a BazaarVoice request.
const LIST_MAX = 300;

// A card without stars has no id: the grid leaves it unscored.
interface Card { id: string; name: string; url: string }

// A listing's cards, and how many products it holds in all.
interface Listing { cards: Card[]; count: number }

const scoredList = async (name: string, bv: BvSite, url: URL, { cards, count }: Listing): Promise<McpList> => {
  const scoreOf = cardScores(bv);

  const items = await Promise.all(cards.slice(0, LIST_MAX).map(async (c) => {
    const s = c.id ? await scoreOf(c.id).catch(() => null) : null;

    return { name: c.name, url: c.url, ...scoreFields(s), reviewCount: s?.total ?? 0 };
  }));

  return {
    site: name,
    url: url.href,
    items: items.sort((a, b) => (b.truescore ?? -Infinity) - (a.truescore ?? -Infinity)),
    note: count > Math.min(cards.length, LIST_MAX) ? `The first ${Math.min(cards.length, LIST_MAX)} of ${count} products.` : undefined,
  };
};

const site = (name: string, hosts: string[], bv: BvSite, extra: { unitPrice?: UnitPrice; list?: (url: URL) => Promise<Listing>; listBlocked?: string }): McpSite => {
  const item = itemOf(name, bv, extra.unitPrice);

  return {
    name,
    matches: (url) => hosts.includes(url.hostname),
    isList: (url) => !bv.productIdOf(url.pathname),
    item,
    search: searchOf(name, bv, item),
    list: async (url) => {
      if (!extra.list) throw new Error(extra.listBlocked);

      return scoredList(name, bv, url, await extra.list(url));
    },
  };
};

// --- dm: its listings render client-side from dm's product-search API ---

const DM_SEARCH = 'https://product-search.services.dmtech.com/de/search';
const DM_PAGE = 60;

interface DmProduct { dan: number; brandName?: string; title?: string; tileData?: { self?: string } }

// A category or brand page's query is in its content-API page: the product grid
// module names the filters ("allCategories.id:010101") the page searches by.
const dmQuery = async (url: URL) => {
  const query = url.searchParams.get('query');

  if (url.pathname === '/search') return new URLSearchParams({ query: query ?? '', sort: url.searchParams.get('sort') ?? 'relevance' });
  const res = await fetch(`https://content.services.dmtech.com/rootpage-dm-shop-de-de${url.pathname}?view=category&mrclx=false`);

  if (!res.ok) throw new Error(`dm answered ${res.status} for that page`);
  const modules: { type: string; query?: { queryTerms?: string; sort?: string; filters?: string } }[] = (await res.json())?.mainData ?? [];
  const grid = modules.find((m) => m.type === 'DMSearchProductGrid')?.query;

  if (!grid) throw new Error('That dm page shows no product grid');
  const params = new URLSearchParams({ sort: grid.sort || 'editorial_relevance' });

  if (grid.queryTerms) params.set('query', grid.queryTerms);

  for (const filter of (grid.filters ?? '').split(/;|&/).filter(Boolean)) {
    const at = filter.indexOf(':');

    params.append(filter.slice(0, at), filter.slice(at + 1));
  }

  return params;
};

const dmCards = async (url: URL): Promise<Listing> => {
  const params = await dmQuery(url);
  const cards: Card[] = [];
  let count = 0;

  params.set('pageSize', String(DM_PAGE));

  for (let page = 0, pages = 1; page < pages && cards.length < LIST_MAX; page++) {
    params.set('currentPage', String(page));
    // The token dm's own grid sends: without it the API redirects to its rate-limited crawler route.
    const res = await fetch(`${DM_SEARCH}?${params}`, { referrer: DM.referrer, headers: { 'x-dm-product-search-token': String(27 * Date.now()) } });

    if (!res.ok) throw new Error(`dm's product search answered ${res.status}`);
    const json: { products?: DmProduct[]; totalPages?: number; count?: number } = await res.json();
    pages = json.totalPages ?? 0;
    count = json.count ?? 0;

    for (const p of json.products ?? []) {
      cards.push({ id: String(p.dan), name: [p.brandName, p.title].filter(Boolean).join(' '), url: new URL(p.tileData?.self ?? `/p/d/${p.dan}/x`, 'https://www.dm.de').href });
    }
  }

  return { cards, count };
};

// --- DocMorris: its listings page through Algolia, from the query the page embeds ---

interface AlgoliaHit { lazy_id: string; slug: string; name: string }

interface AlgoliaResult { hitsPerPage: number; nbHits: number; nbPages: number; params: string; hits: AlgoliaHit[] }

// The server-rendered page holds its first page of hits, the query behind them
// and the search key; the cards past it, the page asks Algolia for as it pages.
const docmorrisCards = async (url: URL): Promise<Listing> => {
  const first = new URL(url);

  first.searchParams.delete('page');
  const doc = await loadPage(first.href);
  const data = JSON.parse(doc.querySelector('#__NEXT_DATA__')?.textContent || 'null');
  const results: AlgoliaResult[] = data?.props?.pageProps?.serverState?.initialResults?.pro_docmorris_products?.results ?? [];
  const main = results.find((r) => r.hitsPerPage > 0);
  const algolia: { appId?: string; apiKey?: string } = JSON.parse([...doc.scripts].map((script) => /"algolia":(\{[^}]*\})/.exec(script.textContent ?? '')?.[1]).find(Boolean) ?? '{}');

  if (!main) throw new Error('That DocMorris page lists no products');
  const start = Math.max(0, Number(url.searchParams.get('page') || 1) - 1);
  const pages = Array.from({ length: Math.min(main.nbPages - start, Math.ceil(LIST_MAX / main.hitsPerPage)) }, (_, i) => start + i);

  const hits = await Promise.all(pages.map(async (page) => {
    if (page === 0) return main.hits;

    if (!algolia.appId || !algolia.apiKey) throw new Error('No Algolia key on that DocMorris page');
    const params = new URLSearchParams(main.params);

    params.set('page', String(page));

    const res = await fetch(`https://${algolia.appId}-dsn.algolia.net/1/indexes/pro_docmorris_products/query`, {
      method: 'POST',
      referrer: DOCMORRIS.referrer,
      headers: { 'x-algolia-application-id': algolia.appId, 'x-algolia-api-key': algolia.apiKey, 'content-type': 'application/json' },
      body: JSON.stringify({ params: params.toString() }),
    });

    if (!res.ok) throw new Error(`DocMorris search answered ${res.status}`);

    const json: { hits?: AlgoliaHit[] } = await res.json();

    return json.hits ?? [];
  }));

  const cards = hits.flat().map((h) => ({ id: h.lazy_id, name: h.name, url: `https://www.docmorris.de/${h.slug}/${h.lazy_id}` }));

  return { cards, count: main.nbHits - start * main.hitsPerPage };
};

// --- MediaMarkt and Saturn: their pages render the grid server-side, 12 cards a page ---

// Each page is a 1.5 MB HTML read through the home relay: a few pages, one at a time.
const MM_PAGES = 5;
const MM_PAGE_SIZE = 12;

// The page the URL shows and the few after it, as the grid scores them once the
// shopper loads more. The first page's state holds how many the listing has.
const mediamarktCards = async (url: URL): Promise<Listing> => {
  const start = Math.max(1, Number(url.searchParams.get('page')) || 1);
  const cards = new Map<string, Card>();
  let count = 0;

  for (let page = start; page < start + MM_PAGES; page++) {
    const next = new URL(url);

    next.searchParams.set('page', String(page));
    const doc = await loadPage(next.href);
    const before = cards.size;

    if (page === start) count = Number(/"totalProducts":(\d+)/.exec(doc.documentElement.innerHTML)?.[1]) - (start - 1) * MM_PAGE_SIZE;

    for (const card of doc.querySelectorAll(MM_CARD)) {
      const id = mmCardId(card);

      if (!id || cards.has(id)) continue;
      cards.set(id, { id: card.querySelector(MM_RATING) ? id : '', name: card.querySelector('h3')?.textContent?.trim() ?? id, url: new URL(card.querySelector('a[href*="/product/"]')?.getAttribute('href') ?? '', url.origin).href });
    }

    if (cards.size === before || cards.size >= count) break;
  }

  if (!cards.size) throw new Error('That MediaMarkt page lists no products (a category or search page does)');

  return { cards: [...cards.values()], count: count || cards.size };
};

const BLOCKED = (shop: string) => `${shop} blocks the server from its listing pages; read its products one by one from their URLs.`;

export const BAZAARVOICE_SITES: McpSite[] = [
  site('dm', ['www.dm.de', 'dm.de'], DM, { unitPrice: dmUnitPrice, list: dmCards }),
  site('DocMorris', ['www.docmorris.de', 'docmorris.de'], DOCMORRIS, { list: docmorrisCards }),
  site('Rossmann', ['www.rossmann.de', 'rossmann.de'], ROSSMANN, { listBlocked: BLOCKED('Rossmann') }),
  site('MediaMarkt', ['www.mediamarkt.de', 'mediamarkt.de'], MEDIAMARKT, { list: mediamarktCards }),
  // Saturn's reviews are MediaMarkt's, on the same product ids, and its own client is closed: read as MediaMarkt.
  site('Saturn', ['www.saturn.de', 'saturn.de'], MEDIAMARKT, { list: mediamarktCards }),
];
