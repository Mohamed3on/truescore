import { CARD_LINK, type DecathlonSite, EU_CARD, extractDecathlonIds, fetchReviews, fetchScore, fetchStats, fitOf, getDecathlonSite, getScoreFromStats, pageDecathlonIds, type DktReview } from '../../shared/decathlon';
import { createThrottledFetcher } from '../../shared/throttled-fetch';
import * as z from 'zod/mini';
import { loadPage } from '../page';
import { scoreFields, type McpItem, type McpList, type McpReview, type McpSite } from '../types';
import { recentFacts } from './bazaarvoice';

// The Asia-Pacific shops' storefront, as shared/decathlon.ts lists them; the rest of decathlon.* is the EU one, but Malta.
const APAC = /(^|\.)decathlon\.(co\.th|sg|my|ph|co\.id|vn|com\.hk|tw|co\.kr|co\.jp|com\.au|com\.kh)$/;
const MALTA = /(^|\.)decathlon\.mt$/;

// An EU shop's page language, which picks the review route's locale (its own
// language's reviews first): a path's locale prefix (decathlon.be/fr/…), else the country's language.
const EU_LANGUAGES = new Map(Object.entries({
  de: 'de', at: 'de', ch: 'de', fr: 'fr', be: 'fr', lu: 'fr', es: 'es', it: 'it', nl: 'nl', pl: 'pl', pt: 'pt', uk: 'en', ie: 'en',
  cz: 'cs', sk: 'sk', hu: 'hu', ro: 'ro', se: 'sv', dk: 'da', fi: 'fi', hr: 'hr', si: 'sl', gr: 'el', bg: 'bg', lt: 'lt', lv: 'lv', ee: 'et',
}));

const euLocale = (url: URL) => {
  const country = url.hostname.split('.').at(-1) ?? '';
  const prefix = /^\/([a-z]{2})(?:[-_][a-z]{2})?\//i.exec(url.pathname)?.[1]?.toLowerCase();

  return `${prefix ?? EU_LANGUAGES.get(country) ?? 'en'}-${country === 'uk' ? 'GB' : country.toUpperCase()}`;
};

interface HappyDomApi { setURL: (url: string) => void }

// The extension reads its shop and locale off the page: an Asia-Pacific or Malta
// page loads (Malta's through the home relay; its page alone names the model code);
// an EU one is Cloudflare-walled to the server, so only its URL and language are
// set, which is all the review route needs.
const enter = async (url: URL): Promise<DecathlonSite> => {
  if (APAC.test(url.hostname) || MALTA.test(url.hostname)) await loadPage(url.href);
  else {
    // SAFETY: the worker registers happy-dom's window on the global, which carries its happyDOM API.
    (globalThis as typeof globalThis & { happyDOM: HappyDomApi }).happyDOM.setURL(url.href);
    document.documentElement.lang = euLocale(url);
  }

  const site = getDecathlonSite();

  if (!site) throw new Error(`TrueScore doesn't read ${url.host}`);

  return site;
};

const reviewOf = (r: DktReview): McpReview => ({ rating: r.rating, title: r.title || undefined, text: r.body || undefined, date: r.date });

// The product's name, as its reviews file it.
const nameOf = async (site: DecathlonSite, sku: string) => {
  const json = await fetch(site.statsUrl(sku)).then((r) => r.json(), () => null);

  return z.string().safeParse((json?.data ?? json)?.reviews?.[0]?.subject?.label).data || undefined;
};

const item = async (url: URL): Promise<McpItem> => {
  if (isList(url)) throw new Error('That isn\'t a Decathlon product URL (…/p/…)');
  const site = await enter(url);
  const ids = pageDecathlonIds();

  if (!ids) throw new Error('That Decathlon page names no product model');
  const stats = await fetchStats(site, ids.sku, ids.productId);
  const scored = stats && getScoreFromStats(stats);

  if (!scored) throw new Error(`Decathlon has no ratings for model ${ids.sku}`);
  const dist: { code: string; value: number }[] = stats.ratingDistribution;
  const total = dist.reduce((sum, d) => sum + d.value, 0);
  const reviews = fetchReviews(site, ids.sku, ids.productId, Promise.resolve(stats.count ?? 0));
  const [all, recent, name] = await Promise.all([reviews.all, reviews.recent, nameOf(site, ids.sku)]);
  const fit = fitOf(stats);
  const attributes: { label: string; value: number }[] = stats.averageAttributeRating ?? [];

  const facts = {
    // The insights panel shows the recommend share beside the sub-ratings, and only with them.
    ...(attributes.length && stats.count && { Recommend: `${Math.round((stats.recommendedCount / stats.count) * 100)}% (${stats.recommendedCount}/${stats.count})` }),
    ...Object.fromEntries(attributes.map((a) => [a.label, `${a.value.toFixed(1)} of 5`])),
    ...(fit && { Fit: `${fit.asExpectedPct}% as expected, of ${fit.total}`, ...Object.fromEntries(fit.rows.map((r) => [`Fit: ${r.label}`, `${r.pct}%`])) }),
    ...recentFacts(recent.map((r) => r.rating), stats.count ?? total, scored.score),
  };

  return {
    site: 'Decathlon',
    url: url.href,
    name,
    truescore: scored.score,
    positivePct: Math.round(scored.nps),
    reviewCount: total,
    stars: [1, 2, 3, 4, 5].map((n) => dist.find((d) => d.code === String(n))?.value ?? 0),
    reviews: all.map(reviewOf),
    reviewsNote: [
      'Reviews from every Decathlon country,',
      site.newestFirst ? 'the shop\'s own country first, then newest first.' : 'newest first.',
      all.length < total ? `The ${all.length} TrueScore reads of ${total}.` : '',
    ].join(' ').trim(),
    facts,
  };
};

// --- Asia-Pacific listings: the page's grid pages through the shop's Algolia index ---

const LIST_MAX = 300;
const HITS_PAGE = 100;

interface NextData {
  locale?: string;
  defaultLocale?: string;
  runtimeConfig?: Record<string, string>;
  props?: { pageProps?: { categoryId?: string; keyword?: string } };
}

type Hit = Record<string, string | number | undefined> & { objectID: string };

const apacCards = async (url: URL) => {
  await loadPage(url.href);
  const next: NextData = JSON.parse(document.querySelector('#__NEXT_DATA__')?.textContent || '{}');
  const config = next.runtimeConfig ?? {};
  const { categoryId, keyword } = next.props?.pageProps ?? {};
  const appId = config.NEXT_PUBLIC_ALGOLIA_APP_ID;
  const lang = (next.locale ?? '').split('-')[0];

  if (!appId || !(categoryId || keyword)) throw new Error('That Decathlon page lists no products (a category or search page does)');
  const hits: Hit[] = [];
  let count = 0;

  for (let page = 0, pages = 1; page < pages && hits.length < LIST_MAX; page++) {
    const params = new URLSearchParams({ hitsPerPage: String(HITS_PAGE), page: String(page), attributesToHighlight: '[]', attributesToSnippet: '[]' });

    if (categoryId) params.set('filters', `categoryIds:"${categoryId}"`);
    else params.set('query', keyword ?? '');

    const res = await fetch(`https://${appId}-dsn.algolia.net/1/indexes/${config.NEXT_PUBLIC_ALGOLIA_DEFAULT_INDEX}/query`, {
      method: 'POST',
      referrer: url.origin + '/',
      headers: { 'x-algolia-application-id': appId, 'x-algolia-api-key': config.NEXT_PUBLIC_ALGOLIA_APP_KEY ?? '', 'content-type': 'application/json' },
      body: JSON.stringify({ params: params.toString() }),
    });

    if (!res.ok) throw new Error(`Decathlon's product search answered ${res.status}`);
    const json: { hits?: Hit[]; nbPages?: number; nbHits?: number } = await res.json();
    pages = json.nbPages ?? 0;
    count = json.nbHits ?? 0;
    hits.push(...(json.hits ?? []));
  }

  const base = url.origin + (next.locale && next.locale !== next.defaultLocale ? `/${next.locale}` : '');

  // The grid scores only the tiles that show stars: the rated ones.
  const cards = hits.flatMap((h) => (Number(h.rating) > 0 ? [{
    sku: h.objectID,
    productId: h.objectID,
    name: String(h[`name_${lang}`] ?? h.name ?? h.objectID),
    url: base + String(h[`url_${lang}`] ?? h.url ?? ''),
  }] : []));

  return { cards, count };
};

// --- EU listings: the server-rendered grid, 40 cards a page (?from=…&size=…) ---

// Each page is a 700 KB HTML read through the home relay, and Cloudflare challenges
// a quick run of them: a few pages, one at a time.
const EU_PAGES = 3;
const EU_PAGE_SIZE = 40;

// The grid's cards from the URL's page on, each product once (the grid hides a
// colourway's repeats), and the count the filter bar states. Marketplace cards name
// no model code, so the grid leaves them unscored and they're left out.
const euCards = async (url: URL) => {
  const start = Number(url.searchParams.get('from')) || 0;
  const cards = new Map<string, { sku: string; productId: string; name: string; url: string }>();
  let count = 0;

  for (let page = 0; page < EU_PAGES; page++) {
    const next = new URL(url);

    next.searchParams.set('from', String(start + page * EU_PAGE_SIZE));
    next.searchParams.set('size', String(EU_PAGE_SIZE));
    const doc = await loadPage(next.href);
    const links = [...doc.querySelectorAll(`${EU_CARD} ${CARD_LINK}`)];

    if (!page) count = Number(doc.querySelector('.filter-bar__top-info')?.textContent?.replace(/\D/g, '')) || 0;

    for (const card of doc.querySelectorAll(EU_CARD)) {
      const href = card.querySelector(CARD_LINK)?.getAttribute('href');
      const ids = href && extractDecathlonIds(href);

      if (!ids || cards.has(ids.productId)) continue;
      cards.set(ids.productId, { ...ids, name: card.querySelector('h2')?.textContent?.trim() ?? ids.sku, url: new URL(href, url.origin).href });
    }

    if (links.length < EU_PAGE_SIZE) break;
  }

  return { cards: [...cards.values()], count: count - start };
};

const list = async (url: URL): Promise<McpList> => {
  if (MALTA.test(url.hostname)) throw new Error('TrueScore doesn\'t score Decathlon Malta\'s listings; read products one by one from their URLs.');
  const apac = APAC.test(url.hostname);
  // Both load the listing's page, whose own language picks the review locale, as on the live page.
  const { cards, count } = apac ? await apacCards(url) : await euCards(url);
  const site = getDecathlonSite();

  if (!site) throw new Error(`TrueScore doesn't read ${url.host}`);
  const throttled = createThrottledFetcher(8);

  const items = await Promise.all(cards.slice(0, LIST_MAX).map(async (c) => {
    const s = await fetchScore(site, c.sku, c.productId, throttled).catch(() => null);

    return { name: c.name, url: c.url, ...scoreFields(s), reviewCount: s?.total ?? 0 };
  }));

  return {
    site: 'Decathlon',
    url: url.href,
    items: items.sort((a, b) => (b.truescore ?? -Infinity) - (a.truescore ?? -Infinity)),
    note: apac
      ? `The rated products${count > LIST_MAX ? ` among the first ${LIST_MAX} of ${count}` : ''}: the grid scores only the tiles showing stars.`
      : `Decathlon's own products, each once (its colourways hide, as on the grid)${count > EU_PAGES * EU_PAGE_SIZE ? `, from the first ${EU_PAGES * EU_PAGE_SIZE} cards of ${count}; the next page is ?from=${(Number(url.searchParams.get('from')) || 0) + EU_PAGES * EU_PAGE_SIZE}` : ''}.`,
  };
};

// A Malta product URL (/p/{supermodel}-{attribute}-{slug}.html) carries no model code.
const isList = (url: URL) => (MALTA.test(url.hostname) ? !url.pathname.startsWith('/p/') : !extractDecathlonIds(url.href));

const matches = (url: URL) => {
  const store = /^(?:www\.)?decathlon\.([a-z.]+)$/.exec(url.hostname)?.[1];

  return !!store && (EU_LANGUAGES.has(store) || store === 'co.uk' || store === 'com' || MALTA.test(url.hostname) || APAC.test(url.hostname));
};

export const DECATHLON_SITES: McpSite[] = [{
  name: 'Decathlon',
  matches,
  isList,
  item,
  list,
}];
