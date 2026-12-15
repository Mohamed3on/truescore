import * as z from 'zod/mini';
import { netScore } from '@truescore/gmaps-shared';

// A listing's star shares, read only as far as they're used: a share per star
// label, and a count Number() reads.
const QUALITY = z.object({
  ratingDistribution: z.array(z.object({ label: z.unknown(), percentage: z.unknown() })),
  listingRatingStats: z.object({ overallRatingStats: z.nullish(z.object({ ratingCount: z.unknown() })) }),
});

type Quality = z.infer<typeof QUALITY>;

export type AirbnbStats = { count: number; five: number; one: number; score: number; nps: number };

// Airbnb keeps the listing's star shares in its deferred page data. The host's
// headline review count can include other listings, so use this count instead.
// The parse collects every object holding a rating distribution; the first that
// reads as one wins.
const findQuality = (deferredState: string): Quality | null => {
  const holders: unknown[] = [];

  JSON.parse(deferredState, function (key, value) {
    if (key === 'ratingDistribution') holders.push(this);

    return value;
  });

  for (const holder of holders) {
    const quality = QUALITY.safeParse(holder);

    if (quality.success) return quality.data;
  }

  return null;
};

export const airbnbStats = (deferredState: string): AirbnbStats | null => {
  let quality: Quality | null = null;

  try { quality = findQuality(deferredState); } catch { return null; }

  const count = Number(quality?.listingRatingStats?.overallRatingStats?.ratingCount);

  if (!count || !quality?.ratingDistribution) return null;
  const stars = (label: string) => Math.round(Number(quality.ratingDistribution.find((rating) => rating.label === label)?.percentage ?? 0) * count);
  const five = stars('5');
  const one = stars('1');

  return { count, five, one, score: netScore(five - one, count), nps: ((five - one) / count) * 100 };
};

const PDP_SECTIONS_HASH = 'e684d30a625b62ffc44534b933a39e82ca704d9176de1e27eaffa02dd68df990';

// A listing's stats off Airbnb's page-sections query, with the page's API key:
// undefined when the query can't answer (no key, or Airbnb changed it).
export const statsFromApi = async (id: string): Promise<AirbnbStats | null | undefined> => {
  const bootstrap = JSON.parse(document.getElementById('data-initializer-bootstrap')?.textContent || '{}');
  const apiKey = bootstrap['layout-init']?.api_config?.key;

  if (!apiKey) return undefined;

  const variables = {
    id: btoa(`StayListing:${id}`),
    demandStayListingId: btoa(`DemandStayListing:${id}`),
    pdpSectionsRequest: { adults: '1', layouts: ['SIDEBAR', 'SINGLE_COLUMN'], sectionIds: ['REVIEWS_DEFAULT'] },
    includePdpLayoutPipelineInputs: false,
    includePdpMigrationBookItNavFragment: false,
    includeGpBookItFragment: true,
    includePdpMigrationBookItFloatingFooterFragment: false,
    includePdpMigrationBookItSidebarFragment: false,
    includePdpMigrationBookItCalendarSheetFragment: false,
    includePdpMigrationBookItNonExperiencedGuestFragment: false,
    includeGpBookItNonExperiencedGuestFragment: true,
    includePdpMigrationPropertyAvailableRoomsFragment: false,
    includeGpPropertyAvailableRoomsFragment: true,
    includeRecentAskPdpQuestions: false,
    includePdpOffers: false,
  };

  const response = await fetch(`/api/v3/StaysPdpSections/${PDP_SECTIONS_HASH}?operationName=StaysPdpSections`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', 'X-Airbnb-API-Key': apiKey, 'X-CSRF-Without-Token': '1' },
    body: JSON.stringify({
      operationName: 'StaysPdpSections',
      variables,
      extensions: { persistedQuery: { version: 1, sha256Hash: PDP_SECTIONS_HASH } },
    }),
  });

  if (!response.ok) return undefined;
  const body = await response.text();
  const data = JSON.parse(body);

  // A missing quality object usually means Airbnb changed the private query;
  // a quality object with no reviews is a definitive unscored listing.
  if (!data?.data?.node?.pdpPresentation?.quality) return undefined;

  return airbnbStats(body);
};

export const statsFromPage = async (id: string): Promise<AirbnbStats | null> => {
  const response = await fetch(`/rooms/${id}`, { credentials: 'same-origin' });

  if (!response.ok) throw new Error(`Airbnb listing ${id}: ${response.status}`);
  const page = new DOMParser().parseFromString(await response.text(), 'text/html');

  return airbnbStats(page.getElementById('data-deferred-state-0')?.textContent || 'null');
};
