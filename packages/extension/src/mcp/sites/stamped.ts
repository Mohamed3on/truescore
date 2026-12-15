import { BJJ_FANATICS, cardScores, computeScore, getProductInfo, loadReviews, PROGRESS, tatamiStore, type ProductInfo, type ReviewBundle, type StampedReview, type StampedStore } from '../../shared/stamped';
import { loadPage, loadPages } from '../page';
import { scoreFields, type McpItem, type McpList, type McpReview, type McpSite } from '../types';

const reviewOf = (r: StampedReview): McpReview => ({
  rating: r.reviewRating,
  title: r.reviewTitle,
  text: r.reviewMessage,
  meta: [...(r.reviewOptionsList ?? []).filter((o) => o.value).map((o) => `${o.message}: ${o.value}`), r.productVariantName].filter(Boolean).join(' · ') || undefined,
});

const itemOf = async (site: string, url: URL, store: StampedStore, info: ProductInfo): Promise<McpItem> => {
  let bundle: ReviewBundle | undefined;
  // Renders the cached bundle (if any) and then the fresh one: the last is current.
  await loadReviews(store, info, (b) => { bundle = b; });
  const scored = bundle && computeScore(bundle);

  if (!bundle || !scored) throw new Error(`No Stamped reviews for ${info.name}`);

  return {
    site,
    url: url.href,
    name: info.name,
    truescore: scored.score,
    positivePct: Math.round(scored.nps),
    reviewCount: scored.total,
    stars: bundle.stars,
    reviews: bundle.reviews.map(reviewOf),
    reviewsNote: bundle.reviews.length < scored.total ? `The ${bundle.reviews.length} newest of ${scored.total}; the score scales their 5★/1★ shares to the total.` : undefined,
  };
};

// A listing's cards, as the extension's grid finds them: a product id (and, for
// a grouped store, the title Stamped pools by), the card's name and link.
interface Card { id: string; title?: string; name: string; href: string }

const listOf = async (site: string, url: URL, store: StampedStore, cards: (doc: Document) => Card[]): Promise<McpList> => {
  const found = await loadPages(url, cards, (c) => c.id);
  const scoreOf = cardScores(store);

  const items = await Promise.all(found.map(async (c) => {
    const s = await scoreOf(c.id, c.title).catch(() => null);

    return { name: c.name, url: new URL(c.href, url).href, ...scoreFields(s), reviewCount: s?.total ?? 0 };
  }));

  return { site, url: url.href, items: items.sort((a, b) => (b.truescore ?? -Infinity) - (a.truescore ?? -Infinity)) };
};

const text = (el: Element | null | undefined) => el?.textContent?.trim().replace(/\s+/g, ' ') ?? '';
const isProduct = (url: URL) => /\/products\//.test(url.pathname);

const cardsBy = (cardSelector: string, idOf: (card: Element) => Element | null, nameOf: (card: Element) => string) => (doc: Document): Card[] =>
  [...doc.querySelectorAll(cardSelector)].flatMap((card) => {
    const idEl = idOf(card);
    const id = idEl?.getAttribute('data-id') ?? idEl?.getAttribute('data-wpd-product-id');
    const href = (card.matches('a[href]') ? card : card.querySelector('a[href*="/products/"]'))?.getAttribute('href');

    return id && href ? [{ id, title: idEl?.getAttribute('data-product-title') ?? undefined, name: nameOf(card), href }] : [];
  });

const bjjFanatics: McpSite = {
  name: 'BJJ Fanatics',
  matches: (url) => url.hostname === 'bjjfanatics.com',
  isList: (url) => !isProduct(url),
  item: async (url) => {
    await loadPage(url.href);
    const info = getProductInfo();

    if (!info) throw new Error('No Stamped reviews widget on that page');

    return itemOf('BJJ Fanatics', url, BJJ_FANATICS, info);
  },
  list: (url) => listOf('BJJ Fanatics', url, BJJ_FANATICS, cardsBy(
    '.product-card__grid-item',
    (card) => card.querySelector('.stamped-product-reviews-badge[data-id]'),
    (card) => text(card.querySelector('.product-card__item-title')) || text(card.querySelector('a[href*="/products/"]')),
  )),
};

const progress: McpSite = {
  name: 'Progress Jiu Jitsu',
  matches: (url) => url.hostname === 'progressjj.co.uk',
  isList: (url) => !isProduct(url),
  item: async (url) => {
    await loadPage(url.href);
    const info = getProductInfo();

    if (!info) throw new Error('No Stamped reviews widget on that page');

    return itemOf('Progress Jiu Jitsu', url, PROGRESS, info);
  },
  list: (url) => listOf('Progress Jiu Jitsu', url, PROGRESS, cardsBy(
    '[data-pj-grid] > :has([data-wpd-product-id])',
    (card) => card.querySelector('[data-wpd-product-id]'),
    (card) => text(card.querySelector('[class*="title"]')) || text(card.querySelector('a[href*="/products/"]')),
  )),
};

const tatami: McpSite = {
  name: 'Tatami Fightwear',
  matches: (url) => !!tatamiStore(url.host),
  isList: (url) => !isProduct(url),
  item: async (url) => {
    const store = tatamiStore(url.host)!;
    // Shopify's product .js, as the product page's script reads it.
    // SAFETY: Shopify's product .js endpoint answers with the product's id, title and handle.
    const product = await fetch(`${url.origin}${url.pathname.replace(/\/$/, '')}.js`).then((r) => r.json()) as { id: number; handle: string; title: string };

    return itemOf('Tatami Fightwear', url, store, { id: String(product.id), sku: product.handle, name: product.title });
  },
  list: (url) => listOf('Tatami Fightwear', url, tatamiStore(url.host)!, cardsBy(
    'li.product[data-handle]',
    (card) => card.querySelector('.stamped-product-reviews-badge[data-id]'),
    (card) => text(card.querySelector('[class*="title"]')) || card.getAttribute('data-handle') || '',
  )),
};

export const STAMPED_SITES = [bjjFanatics, progress, tatami];
