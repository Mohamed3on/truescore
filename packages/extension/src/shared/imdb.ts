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

// The query's answer: a title IMDb doesn't know comes back null, and one that
// doesn't read as a title is left out like it.
const IMDB_TITLE = z.object({
  id: z.string(),
  aggregateRatingsBreakdown: IMDB_BREAKDOWN,
});

const IMDB_TITLES = z.object({ data: z.object({ titles: z.array(z.catch(z.nullable(IMDB_TITLE), null)) }) });

// Each title's histogram (index 0 = 1★ … 9 = 10★) by id, in one query; null on failure.
export const fetchImdbHistograms = async (ids: string[], fetcher: (url: string, init: RequestInit) => Promise<Response> = fetch): Promise<Record<string, number[]> | null> => {
  try {
    const r = await fetcher('https://caching.graphql.imdb.com/', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-imdb-client-name': 'imdb-web-next-localized' },
      body: JSON.stringify({
        query: 'query($ids: [ID!]!) { titles(ids: $ids) { id aggregateRatingsBreakdown { histogram { histogramValues { rating voteCount } } } } }',
        variables: { ids },
      }),
    });

    if (!r.ok) return null;
    const answer = IMDB_TITLES.safeParse(await r.json());

    if (!answer.success) return null;
    const histograms: Record<string, number[]> = {};

    for (const title of answer.data.data.titles) {
      if (title) histograms[title.id] = histogramCounts(title.aggregateRatingsBreakdown);
    }

    return histograms;
  } catch {
    return null;
  }
};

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
