import type { TallyEvent, Thread } from '@truescore/gmaps-shared';
import type { McpList, McpItem, McpSearch } from '../extension/src/mcp/types';

export type SiteReviewsRequest = { url: string; query?: string; offset?: number; rating?: number };

export type SiteReviews = { reviews: McpItem['reviews']; nextOffset: number | null; total: number; score?: Pick<McpSearch, 'truescore' | 'positivePct' | 'matches'> };

// Non-Maps results on the web client's /api/lookup stream.
export type SharedLookupEvent =
  | { type: 'item'; item: McpItem; nextOffset: number | null; reviewsTotal: number }
  | { type: 'list'; list: McpList }
  | { type: 'shared-pending' }
  | { type: 'thread'; thread: Thread; url: string }
  | { type: 'tally'; event: TallyEvent };
