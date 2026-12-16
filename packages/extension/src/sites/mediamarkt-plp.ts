import { afterHydration } from '../shared/utils';
import { setupScoreGrid } from '../shared/score-grid';
import { cardScores, MEDIAMARKT, SATURN } from '../shared/bazaarvoice';
import { MM_CARD, MM_RATING, mmCardId } from '../shared/mediamarkt';

const scoreOf = cardScores(location.hostname.endsWith('saturn.de') ? SATURN : MEDIAMARKT);

afterHydration().then(() => setupScoreGrid({
  cardSelector: MM_CARD,
  idOf: mmCardId,
  scoreForCard: (card) => {
    const id = card.querySelector(MM_RATING) && mmCardId(card);

    return id ? scoreOf(id) : Promise.resolve(null);
  },
  // On the stars and review count's line.
  placeBadge: (card, badge) => card.querySelector(MM_RATING)?.append(badge),
}));
