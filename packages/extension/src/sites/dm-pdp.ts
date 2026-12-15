import { DM, setupBazaarvoicePdp } from '../shared/bazaarvoice';
import { dmUnitPrice } from '../shared/dm';

const resolvePanelAnchor = () => {
  const ratingSummary = document.querySelector('[data-dmid="product-detail-rating-summary"]');
  const ratingBlock = ratingSummary?.closest('a')?.parentElement?.parentElement;

  if (ratingBlock) return { node: ratingBlock, position: 'after' as const };

  const buybox = document.querySelector('[data-dmid="buybox"]');

  if (buybox) return { node: buybox, position: 'before' as const };

  const reviewAnchor =
    document.querySelector('#dm_bv_container') ||
    document.querySelector('[data-bv-show="reviews"]');

  if (reviewAnchor) return { node: reviewAnchor, position: 'before' as const };

  const title = document.querySelector('[data-dmid="detail-page-headline-product-title"], h1');

  if (title) return { node: title, position: 'after' as const };

  return null;
};

setupBazaarvoicePdp(DM, {
  productId: () => DM.productIdOf(location.pathname),
  ratingLine: () => document.querySelector('[data-dmid="product-detail-rating-summary"]'),
  panelAnchor: resolvePanelAnchor,
  exampleQuery: 'Qualität OR Preis',
  unitPrice: dmUnitPrice,
});
