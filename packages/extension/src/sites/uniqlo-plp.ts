import { fetchScore, getLocale } from '../shared/uniqlo';
import { setupScoreGrid, containersBySelector } from '../shared/score-grid';

const extractProductId = (href: string) => {
  const match = href.match(/\/products\/([^/]+)/);

  return match ? match[1] : null;
};

const locale = getLocale();

if (!locale) throw new Error('unsupported locale');

setupScoreGrid({
  cardSelector: '.product-tile, .fr-ec-product-tile',
  scoreForCard: (tile) => {
    const link = tile.closest('a[href*="/products/"]') || tile.querySelector('a[href*="/products/"]');
    const productId = link && extractProductId(link.getAttribute('href')!);

    return productId ? fetchScore(locale.country, locale.lang, productId) : Promise.resolve(null);
  },
  placeBadge: (tile, badge) => {
    tile.querySelector('.fr-ec-rating-static__count-product-tile')?.after(badge);
  },
  // React-managed `display: grid` collections and flex carousel tracks — the
  // default CSS-band ranking is the only kind they don't fight.
  discover: containersBySelector(
    '.fr-ec-product-collection--ecrenewal-grid, .fr-ec-product-collection--type-grid, .fr-ec-carousel__frame'
  ),
});
