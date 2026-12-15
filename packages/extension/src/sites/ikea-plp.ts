import { fetchScore, getLocale } from '../shared/ikea';
import { setupScoreGrid } from '../shared/score-grid';

const extractItemNo = (href: string) => {
  const match = href.match(/(\d{7,})\/?$/);

  return match ? match[1] : null;
};

const getItemNo = (card: Element) => {
  // Use data-product-number attribute first, strip 's' prefix
  const num = card.getAttribute('data-product-number');

  if (num) return num.replace(/^s/, '');
  // Fallback to URL extraction
  const link = card.querySelector('a[href*="/p/"]');

  return link ? extractItemNo(link.getAttribute('href')!) : null;
};

const locale = getLocale();

if (!locale) throw new Error('unsupported locale');

setupScoreGrid({
  cardSelector: '.plp-mastercard, .listing-mastercard',
  scoreForCard: (card) => {
    const itemNo = getItemNo(card);

    return itemNo ? fetchScore(locale.country, locale.lang, itemNo) : Promise.resolve(null);
  },
  placeBadge: (card, badge) => {
    const target = card.querySelector('.plp-rating__label') || card.querySelector('.listing-rating__label');

    if (target) target.after(badge);
  },
  // IKEA ranks two surfaces: the main product grid and any listing carousels.
  discover: () => [
    ...document.querySelectorAll('.plp-product-list__products'),
    ...document.querySelectorAll('.listing-carousel__content'),
  ],
});
