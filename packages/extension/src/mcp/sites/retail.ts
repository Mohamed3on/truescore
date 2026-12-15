import { z } from 'zod';
import { fetchEvaluation, fetchItemScore, productId as aliProductId, variationDims as aliDims, type AliReview } from '../../shared/aliexpress';
import { computeScore as hcScore, fetchReviews as hcReviews, storeCode } from '../../shared/helpfulcrowd';
import { fetchRating, fetchReviews as ikeaReviews, fetchScore as ikeaScore, getLocale, getScore as ikeaItemScore, insightsOf, variants, variationDims as ikeaDims, type IkeaReview } from '../../shared/ikea';
import { fetchReviews as printfulReviews, pageProductId, productScore, variationDims as printfulDims, type PrintfulReview } from '../../shared/printful';
import { fetchReviewData, fetchScore as uniqloScore, fitLabel, getScore as uniqloItemScore, variationDims as uniqloDims } from '../../shared/uniqlo';
import { adjust, isSample, RECENT_REVIEWS, recentRatio } from '../../shared/recency';
import { SAMPLE_MAX } from '../../shared/review-summary';
import { createThrottledFetcher } from '../../shared/throttled-fetch';
import type { VarDim } from '../../shared/variation-table';
import { loadPage } from '../page';
import { scoreFields, type McpItem, type McpListEntry, type McpSite } from '../types';

type Facts = NonNullable<McpItem['facts']>;

interface Scored { score: number; nps: number }

// The worker's location, set without loading a page: the shared code reads its locale from it.
const setLocation = (url: URL) => {
  // SAFETY: the worker registers happy-dom's window on the global, which carries its happyDOM API.
  (globalThis as typeof globalThis & { happyDOM: { setURL: (u: string) => void } }).happyDOM.setURL(url.href);
};

const pageTitle = () => document.querySelector('meta[property="og:title"]')?.getAttribute('content')?.trim() || document.querySelector('h1')?.textContent?.trim() || undefined;

const sorted = (items: McpListEntry[]) => items.sort((a, b) => (b.truescore ?? -Infinity) - (a.truescore ?? -Infinity));

const scoredItem = (s: Scored) => ({ truescore: s.score, positivePct: Math.round(s.nps) });

// The variation card's rows, one fact each: the net 5★-minus-1★ count, its share
// of the row's reviews, and the row's sub-line (review count, fit).
const variationFacts = <T>(dims: VarDim<T>[]): Facts => Object.fromEntries(dims.flatMap((d) => d.rows.map((r) => {
  const sign = r.score > 0 ? '+' : '';
  const pct = r.n ? ` (${sign}${Math.round((r.score / r.n) * 100)}%)` : '';

  return [`${d.label || 'Variant'}: ${r.label}`, [`${sign}${r.score}${pct}`, r.meta].filter(Boolean).join(' · ')];
})));

// The review panel's recent gauge and the score it damps: shown only where the
// newest reviews are a sample of more.
const recentFacts = (newestFirst: number[], total: number, score: number | null): Facts => {
  const newest = newestFirst.slice(0, RECENT_REVIEWS);
  const ratio = recentRatio(newest);

  if (ratio == null || !isSample(newest.length, total)) return {};

  return {
    [`Positive in the newest ${newest.length}`]: Math.round(ratio * 100),
    ...(score != null && { 'Adjusted TrueScore': adjust(score, ratio) }),
  };
};

// ─── AliExpress ───────────────────────────────────────────────────────────────

const aliFetch = (url: string, init?: RequestInit) => fetch(url, init);
const aliThrottled = createThrottledFetcher(8);

const aliReview = (r: AliReview) => ({ rating: r.rating, text: r.text || undefined, meta: r.skuInfo || undefined });

// A search page's cards render client-side from the data the page inlines, so
// the cards the grid would score are read from that.
const AliSearchData = z.object({
  data: z.object({
    root: z.object({
      fields: z.object({
        mods: z.object({
          itemList: z.object({ content: z.array(z.object({ productId: z.string(), title: z.object({ displayTitle: z.string() }).partial().optional() })) }),
        }),
      }),
    }),
  }),
});

const INIT_DATA = /_init_data_\s*=\s*\{\s*data:\s*([\s\S]*?)\s*\}\s*\/\*!-->init-data-end--\*\//;

const aliExpress: McpSite = {
  name: 'AliExpress',
  matches: (url) => /(^|\.)aliexpress\.(com|us)$/.test(url.hostname),
  isList: (url) => !/\/item\/\d+\.html/.test(url.pathname),
  item: async (url) => {
    setLocation(url);
    const id = aliProductId();

    if (!id) throw new Error('No AliExpress item id in that URL');

    const [{ score, reviews }, name] = await Promise.all([
      fetchEvaluation(aliFetch, id),
      loadPage(url.href).then(pageTitle, () => undefined),
    ]);

    if (!score) throw new Error('AliExpress has no ratings for that item');

    return {
      site: 'AliExpress',
      url: url.href,
      name,
      ...scoredItem(score),
      reviewCount: score.total,
      reviews: reviews.map(aliReview),
      reviewsNote: reviews.length < score.total ? `The ${reviews.length} reviews AliExpress hands over in one request (its cap), in its own order and translated to English; the score covers all ${score.total} ratings.` : undefined,
      facts: variationFacts(aliDims(reviews)),
    };
  },
  list: async (url) => {
    const res = await fetch(url.href, { headers: { accept: 'text/html', 'accept-language': 'en-US,en;q=0.9' } });

    if (!res.ok) throw new Error(`AliExpress answered ${res.status} for that page`);
    const json = (await res.text()).match(INIT_DATA)?.[1];
    const cards = json ? AliSearchData.safeParse(JSON.parse(json)).data?.data.root.fields.mods.itemList.content : undefined;

    if (!cards?.length) throw new Error('No AliExpress search results on that page');

    const items = await Promise.all(cards.map(async (c) => {
      const s = await fetchItemScore(aliThrottled, c.productId).catch(() => null);

      return { name: c.title?.displayTitle ?? c.productId, url: new URL(`/item/${c.productId}.html`, url).href, ...scoreFields(s), reviewCount: s?.total ?? 0 };
    }));

    return { site: 'AliExpress', url: url.href, items: sorted(items), note: 'The cards on this one results page; add ?page=N for more.' };
  },
};

// ─── IKEA ─────────────────────────────────────────────────────────────────────

const ikeaReview = (r: IkeaReview) => ({ rating: r.rating, title: r.title || undefined, text: r.body || undefined, date: r.date || undefined });

// The cards a listing renders come from IKEA's search service, which a category
// page and a search page both load.
const IkeaProduct = z.object({ name: z.string(), typeName: z.string().optional(), itemMeasureReferenceText: z.string().optional(), pipUrl: z.string(), itemNo: z.string(), ratingCount: z.number().optional() });

const IkeaCategory = z.object({ productListPage: z.object({ productWindow: z.array(IkeaProduct) }) });

const IkeaSearch = z.object({ searchResultPage: z.object({ products: z.object({ main: z.object({ items: z.array(z.object({ product: IkeaProduct.optional() })) }) }) }) });

const IKEA_LIST_MAX = 100;

const ikeaProducts = async (url: URL, country: string, lang: string) => {
  const base = `https://sik.search.blue.cdtapps.com/${country}/${lang}`;
  const category = url.pathname.match(/\/cat\/(?:[^/]*-)?([^/-]+)\/?$/)?.[1];
  const query = url.searchParams.get('q');

  if (category) {
    const res = await fetch(`${base}/product-list-page?category=${category}&size=${IKEA_LIST_MAX}`);

    return IkeaCategory.parse(await res.json()).productListPage.productWindow;
  }

  if (!query) throw new Error('TrueScore reads IKEA category (/cat/…) and search (?q=…) pages');
  const res = await fetch(`${base}/search-result-page?q=${encodeURIComponent(query)}&types=PRODUCT&size=${IKEA_LIST_MAX}`);

  return IkeaSearch.parse(await res.json()).searchResultPage.products.main.items.flatMap((i) => (i.product ? [i.product] : []));
};

const ikea: McpSite = {
  name: 'IKEA',
  matches: (url) => /(^|\.)ikea\.com$/.test(url.hostname),
  isList: (url) => !/\/p\//.test(url.pathname),
  item: async (url) => {
    const itemNo = url.pathname.match(/(\d{7,})\/?$/)?.[1];
    // The page's hydration data names each variant the reviews cover.
    await loadPage(url.href);
    const locale = getLocale();

    if (!locale || !itemNo) throw new Error('No IKEA item number in that URL');
    const reviews = ikeaReviews(locale.country, locale.lang, itemNo);
    const data = await fetchRating(locale.country, locale.lang, itemNo);
    const scored = data && ikeaItemScore(data);

    if (!scored) throw new Error('IKEA has no ratings for that item');
    const dist: { ratingType: number; ratingCount: number }[] = data.ratingDistribution;
    const stars = [1, 2, 3, 4, 5].map((n) => dist.find((d) => d.ratingType === n)?.ratingCount ?? 0);
    const all = await reviews.all;
    const { recommend, ratings } = insightsOf(data);

    return {
      site: 'IKEA',
      url: url.href,
      name: pageTitle(),
      ...scoredItem(scored),
      reviewCount: stars.reduce((a, b) => a + b, 0),
      stars,
      reviews: all.map(ikeaReview),
      reviewsNote: 'Every market\'s reviews of the item and its variants, as the extension reads them.',
      facts: {
        ...(recommend && { Recommend: `${recommend.pct}% (${recommend.count}/${recommend.total})` }),
        ...Object.fromEntries(ratings.map((r) => [r.label, `${r.ratingValue.toFixed(1)}/${r.ratingRange}`])),
        ...recentFacts(all.map((r) => r.rating), data.totalReviewCount ?? 0, scored.score),
        ...variationFacts(ikeaDims(all, variants(itemNo))),
      },
    };
  },
  list: async (url) => {
    setLocation(url);
    const locale = getLocale();

    if (!locale) throw new Error('No IKEA country/language in that URL');
    const products = await ikeaProducts(url, locale.country, locale.lang);

    const items = await Promise.all(products.map(async (p) => {
      const s = p.ratingCount === 0 ? null : await ikeaScore(locale.country, locale.lang, p.itemNo).catch(() => null);

      return { name: [p.name, p.typeName, p.itemMeasureReferenceText].filter(Boolean).join(' '), url: p.pipUrl, ...scoreFields(s), reviewCount: p.ratingCount ?? 0 };
    }));

    return { site: 'IKEA', url: url.href, items: sorted(items), note: `The listing's first ${IKEA_LIST_MAX} products at most.` };
  },
};

// ─── Uniqlo ───────────────────────────────────────────────────────────────────

const UniqloProducts = z.object({ result: z.object({ items: z.array(z.object({ productId: z.string(), name: z.string(), rating: z.object({ count: z.number() }).partial().optional() })) }) });

const UNIQLO_LIST_MAX = 100;

const uniqloApi = (country: string, lang: string, query: string) =>
  fetch(`https://www.uniqlo.com/${country}/api/commerce/v5/${lang}/products?${query}&httpFailure=true`, { headers: { 'x-fr-clientid': `uq.${country}.web-spa` } })
    .then(async (r) => UniqloProducts.parse(await r.json()).result.items);

interface UniqloReview { rate: number; title?: string; comment?: string; purchasedSize?: string; purchasedColorName?: string; fit?: number }

const uniqloReview = (r: UniqloReview) => ({
  rating: r.rate,
  title: r.title || undefined,
  text: r.comment || undefined,
  meta: [r.purchasedSize && `Bought size ${r.purchasedSize}`, r.purchasedColorName].filter(Boolean).join(' · ') || undefined,
});

const uniqlo: McpSite = {
  name: 'Uniqlo',
  matches: (url) => /(^|\.)uniqlo\.com$/.test(url.hostname),
  isList: (url) => !/\/products\//.test(url.pathname),
  item: async (url) => {
    setLocation(url);
    const locale = getLocale();
    const id = url.pathname.match(/\/products\/([^/]+)/)?.[1];

    if (!locale || !id) throw new Error('No Uniqlo product id in that URL');

    const [data, name] = await Promise.all([
      fetchReviewData(locale.country, locale.lang, id),
      uniqloApi(locale.country, locale.lang, `productIds=${id}`).then((items) => items[0]?.name, () => undefined),
    ]);

    const scored = data && uniqloItemScore(data.rating);

    if (!scored) throw new Error('Uniqlo has no ratings for that product');
    const reviews: UniqloReview[] = data.reviews;
    const rc = data.rating.rateCount;

    return {
      site: 'Uniqlo',
      url: url.href,
      name,
      ...scoredItem(scored),
      reviewCount: scored.total,
      stars: [rc.one ?? 0, rc.two ?? 0, rc.three ?? 0, rc.four ?? 0, rc.five ?? 0],
      reviews: reviews.map(uniqloReview),
      reviewsNote: reviews.length < scored.total ? `The ${reviews.length} newest of ${scored.total}.` : undefined,
      facts: {
        ...(data.rating.fit != null && { Fit: `${fitLabel(data.rating.fit)} (${data.rating.fit.toFixed(1)}/5)` }),
        ...recentFacts(reviews.map((r) => r.rate), scored.total, scored.score),
        ...variationFacts(uniqloDims(reviews)),
      },
    };
  },
  list: async (url) => {
    setLocation(url);
    const locale = getLocale();
    const query = url.searchParams.get('q');

    if (!locale || !query) throw new Error('TrueScore reads Uniqlo search pages (…/search?q=…) on the server: category pages need the site\'s own browser session');
    const products = await uniqloApi(locale.country, locale.lang, `q=${encodeURIComponent(query)}&limit=${UNIQLO_LIST_MAX}&offset=0`);

    const items = await Promise.all(products.map(async (p) => {
      const s = p.rating?.count === 0 ? null : await uniqloScore(locale.country, locale.lang, p.productId).catch(() => null);

      return { name: p.name, url: `${url.origin}/${locale.country}/${locale.lang}/products/${p.productId}`, ...scoreFields(s), reviewCount: p.rating?.count ?? 0 };
    }));

    return { site: 'Uniqlo', url: url.href, items: sorted(items), note: `The search's first ${UNIQLO_LIST_MAX} products at most.` };
  },
};

// ─── HelpfulCrowd (Wear The Peace) ───────────────────────────────────────────

const HC_SLOT = '[data-hc="product-rating"][data-hc-id]';

interface HcCard { id: string; name: string; href: string }

const hcCards = (doc: Document): HcCard[] => [...doc.querySelectorAll(HC_SLOT)].flatMap((slot) => {
  const link = slot.closest('a[href*="/products/"]') ?? slot.parentElement?.closest(':has(a[href*="/products/"])')?.querySelector('a[href*="/products/"]');
  const id = slot.getAttribute('data-hc-id');
  const href = link?.getAttribute('href');
  const name = link?.querySelector('[class*="title"]')?.textContent?.trim() || link?.textContent?.trim().replace(/\s+/g, ' ') || '';

  return id && href ? [{ id, name, href }] : [];
});

const helpfulCrowd: McpSite = {
  name: 'Wear The Peace',
  matches: (url) => url.hostname === 'wearthepeace.com',
  isList: (url) => !/\/products\//.test(url.pathname),
  item: async (url) => {
    await loadPage(url.href);
    const code = storeCode();
    const id = document.querySelector('[data-hc="product-tabs"][data-hc-id]')?.getAttribute('data-hc-id');

    if (!code || !id) throw new Error('No HelpfulCrowd reviews widget on that page');
    const bundle = await hcReviews(code, id);
    const scored = hcScore(bundle);

    if (!scored) throw new Error('No HelpfulCrowd reviews for that product');

    return {
      site: 'Wear The Peace',
      url: url.href,
      name: pageTitle(),
      ...scoredItem(scored),
      reviewCount: scored.total,
      reviews: bundle.reviews.map((r) => ({ rating: r.rating, text: r.body || undefined })),
      reviewsNote: bundle.reviews.length < scored.total ? `The ${bundle.reviews.length} newest of ${scored.total}; the score scales their 5★/1★ shares to the total.` : undefined,
    };
  },
  list: async (url) => {
    // The one page asked for: every card fetches up to ten review pages.
    const cards = [...new Map(hcCards(await loadPage(url.href)).map((c) => [c.id, c])).values()];
    const code = storeCode();

    if (!code) throw new Error('No HelpfulCrowd store on that page');

    const items = await Promise.all(cards.map(async (c) => {
      const s = await hcReviews(code, c.id).then(hcScore, () => null);

      return { name: c.name, url: new URL(c.href, url).href, ...scoreFields(s), reviewCount: s?.total ?? 0 };
    }));

    return { site: 'Wear The Peace', url: url.href, items: sorted(items), note: 'The cards on this one page; add ?page=N for more.' };
  },
};

// ─── Printful ─────────────────────────────────────────────────────────────────

// Printful's CSRF token is bound to the session cookie its page sets, and the
// worker's fetch keeps no cookies: for the length of `read`, requests to `origin`
// carry the cookies its responses set, as the browser's would.
const withSession = async <T>(origin: string, read: () => Promise<T>) => {
  const jar = new Map<string, string>();
  const base = globalThis.fetch;

  const sessionFetch = async (input: RequestInfo | URL, init: RequestInit = {}) => {
    if (new URL(input instanceof Request ? input.url : String(input), location.href).origin !== origin) return base(input, init);
    const headers = new Headers(init.headers);

    if (jar.size) headers.set('cookie', [...jar].map(([k, v]) => `${k}=${v}`).join('; '));
    const res = await base(input, { ...init, headers });

    for (const cookie of res.headers.getSetCookie()) {
      const [pair = ''] = cookie.split(';');
      const at = pair.indexOf('=');

      if (at > 0) jar.set(pair.slice(0, at).trim(), pair.slice(at + 1));
    }

    return res;
  };

  Object.assign(globalThis, { fetch: sessionFetch });

  try {
    return await read();
  } finally {
    Object.assign(globalThis, { fetch: base });
  }
};

const printfulReview = (r: PrintfulReview) => ({ rating: r.rating, text: r.body || undefined, date: r.date, meta: [r.color, r.size].filter(Boolean).join(' · ') || undefined });

const printful: McpSite = {
  name: 'Printful',
  matches: (url) => url.hostname === 'www.printful.com',
  item: (url) => withSession(url.origin, async (): Promise<McpItem> => {
    await loadPage(url.href);
    const id = pageProductId();
    const scored = id ? await productScore(id) : null;

    if (!id || !scored) throw new Error('No Printful reviews for that product');
    const all = await printfulReviews(id, scored.total).all;

    return {
      site: 'Printful',
      url: url.href,
      name: pageTitle(),
      ...scoredItem(scored),
      reviewCount: scored.total,
      reviews: all.map(printfulReview),
      reviewsNote: all.length < scored.total ? `The ${all.length} newest of ${scored.total} (the extension reads up to ${SAMPLE_MAX}).` : undefined,
      facts: {
        ...recentFacts(all.map((r) => r.rating), Math.min(scored.total, SAMPLE_MAX), scored.score),
        ...variationFacts(printfulDims(all)),
      },
    };
  }),
};

export const RETAIL_SITES: McpSite[] = [aliExpress, ikea, uniqlo, helpfulCrowd, printful];
