// MediaMarkt and Saturn's search and category pages show one of two cards (Saturn
// the older), each linking its product by id. A card without stars has no reviews to fetch.
export const MM_CARD = 'article[data-test="mms-cofr-product-card"], article[data-test="mms-product-card"]';
export const MM_RATING = '[data-test="mms-customer-rating-container"]';
export const mmCardId = (card: Element) => card.querySelector('a[href*="/product/"]')?.getAttribute('href')?.match(/-(\d+)\.html/)?.[1];
