// IMDb's rating histograms and what the extension makes of them, read alike by the
// title page's script (sites/imdb.ts), the background's fetch and the MCP server's
// reader (mcp/sites/media.ts).
import * as z from 'zod/mini';
import { npsStats } from './utils';

// A title's per-rating vote counts as IMDb's GraphQL answers them.
export const IMDB_BREAKDOWN = z.nullish(z.object({
  histogram: z.nullish(z.object({
    histogramValues: z.nullish(z.array(z.object({ rating: z.number(), voteCount: z.nullish(z.number()) }))),
  })),
}));

// Index 0 = 1★ … 9 = 10★; a title without ratings is all zeros.
export const histogramCounts = (breakdown: z.infer<typeof IMDB_BREAKDOWN>): number[] => {
  const counts: number[] = Array(10).fill(0);

  for (const { rating, voteCount } of breakdown?.histogram?.histogramValues ?? []) {
    if (rating >= 1 && rating <= 10) counts[rating - 1] = voteCount || 0;
  }

  return counts;
};

// 9★ and 10★ against 1★ and 2★, over every rating. Null with none.
export const scoreOf = (histogram: number[] | undefined) => {
  const total = histogram?.reduce((sum, c) => sum + c, 0) ?? 0;

  return total ? { ...npsStats(histogram![8] + histogram![9], histogram![0] + histogram![1], total), total } : null;
};

export type Score = NonNullable<ReturnType<typeof scoreOf>>;

// Is there something similar that scores as well? A pick has to match this
// title on both the Score and its ratio, each with the slack a few hundred
// ratings can't resolve: the Score may trail by SCORE_SLACK of this one's, the
// ratio by RATIO_SLACK points. Best Score first.
const SCORE_SLACK = 0.05;
const RATIO_SLACK = 2;

export const similarPicks = <T extends { id: string }>(current: Score, similar: T[], all: Record<string, Score | null>) => similar
  .flatMap((s) => {
    const score = all[s.id];

    return score ? [{ ...s, ...score }] : [];
  })
  .filter((s) => s.score >= current.score - Math.abs(current.score) * SCORE_SLACK && s.nps >= current.nps - RATIO_SLACK)
  .sort((a, b) => b.score - a.score);
