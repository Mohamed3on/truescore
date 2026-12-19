import type { TitleTally } from '@truescore/gmaps-shared';
import type { McpItem } from '../extension/src/mcp/types';

// Non-Maps results on the web client's /api/lookup stream.
export type SharedLookupEvent =
  | { type: 'item'; item: McpItem }
  | { type: 'thread'; title: string; url: string; comments: number }
  | { type: 'tally-question'; question: string }
  | { type: 'tally-option'; option: Omit<TitleTally, 'reads'> }
  | { type: 'tally-reason'; key: string; text: string }
  | { type: 'tally-done' };
