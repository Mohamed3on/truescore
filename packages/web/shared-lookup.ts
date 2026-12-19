import type { TitleTally } from '@truescore/gmaps-shared';
import type { McpLookup } from '../extension/src/mcp/types';

// Non-Maps results on the web client's /api/lookup stream.
export type SharedLookupEvent =
  | McpLookup
  | { type: 'shared-pending' }
  | { type: 'thread'; title: string; url: string; comments: number }
  | { type: 'tally-question'; question: string }
  | { type: 'tally-option'; option: Omit<TitleTally, 'reads'> }
  | { type: 'tally-reason'; key: string; text: string }
  | { type: 'tally-done' };
