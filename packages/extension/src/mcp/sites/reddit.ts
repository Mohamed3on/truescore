import { countsInTally, threadFromListing, type ThreadComment } from '@truescore/gmaps-shared';
import * as z from 'zod/mini';
import { fetchRedditListing } from './reddit-thread';
import { localSearch, queryTerms } from '../../shared/review-search';
import type { McpItem, McpList, McpReview, McpSearch, McpSite } from '../types';

// --- Reddit ------------------------------------------------------------------
// A Thread as Reddit Tally reads it: the page's listing (its sort and count),
// flattened by threadFromListing. Tally and Thread Ask run paid model calls on the
// server, so Claude gets the post and its comments and tallies them itself. Reddit
// has no stars: a comment's `rating` is its points, and there's no TrueScore.
//
// The extension reads the page's `.json` signed in. Signed out, Reddit walls that
// off (old Reddit asks to log in, www answers 403, from home too), so the server
// reads the same listing from Reddit's API with an app-only token.

const THREAD_PATH = /^\/r\/[^/]+\/comments\/[a-z0-9]+/i;

// The post's fields the page shows beside the Thread: its points, % upvoted, comment count.
const POST = z.object({
  subreddit: z.string(),
  score: z.number(),
  upvote_ratio: z.optional(z.number()),
  num_comments: z.number(),
  created_utc: z.number(),
  permalink: z.string(),
});

const LISTING = <T extends z.ZodMiniType>(child: T) => z.object({ data: z.object({ children: z.array(z.object({ data: child })) }) });

const day = (utc: number) => new Date(utc * 1000).toISOString().slice(0, 10);

// How deep each comment sits: 0 for one answering the post.
const depths = (comments: ThreadComment[]) => {
  const parent = new Map(comments.map((c) => [c.id, c.parentId]));

  const depth = (id: string): number => {
    const p = parent.get(id);

    return p && parent.has(p) ? depth(p) + 1 : 0;
  };

  return new Map(comments.map((c) => [c.id, depth(c.id)]));
};

const commentsOf = (comments: ThreadComment[], op?: string): McpReview[] => {
  const depth = depths(comments);

  return comments.map((c) => ({
    rating: c.score,
    text: c.body,
    meta: [
      `[${c.id}] u/${c.author}${c.author === op ? ' (OP)' : ''}`,
      `${c.score} points`,
      c.parentId ? `replying to [${c.parentId}]` : 'answering the post',
      `depth ${depth.get(c.id)}`,
      countsInTally(c) ? '' : 'not counted in a Tally (bot, mod note or ≤0 points)',
    ].filter(Boolean).join(' · '),
  }));
};

const thread = async (url: URL): Promise<McpItem> => {
  const json = await fetchRedditListing(url);
  const t = threadFromListing(json);
  const post = LISTING(POST).parse(json[0]).data.children[0]!.data;

  return {
    site: 'Reddit',
    url: `https://www.reddit.com${post.permalink}`,
    name: t.title,
    truescore: null,
    positivePct: null,
    reviewCount: t.comments.length,
    reviews: commentsOf(t.comments, t.author),
    reviewsNote: 'Comments in page order (each followed by its replies); `rating` is the comment\'s points, not stars. Reddit has no TrueScore: tally the comments yourself.',
    facts: {
      Post: t.text || null,
      Author: t.author ? `u/${t.author}` : null,
      Subreddit: `r/${post.subreddit}`,
      Posted: day(post.created_utc),
      Points: post.score,
      Upvoted: post.upvote_ratio == null ? null : `${Math.round(post.upvote_ratio * 100)}%`,
      'Comments on Reddit': post.num_comments,
      'Comments loaded': t.comments.length,
    },
  };
};

// A subreddit or search page: its posts in Reddit's order, a hundred at most.
const posts = async (url: URL): Promise<McpList> => {
  const asked = new URL(url);

  if (!asked.searchParams.has('limit')) asked.searchParams.set('limit', '100');
  const listing = LISTING(z.object({ title: z.string(), ...POST.shape })).parse(await fetchRedditListing(asked));

  return {
    site: 'Reddit',
    url: url.href,
    items: listing.data.children.map(({ data: p }) => ({
      name: `${p.title} (r/${p.subreddit}, ${p.score} points, ${day(p.created_utc)})`,
      url: `https://www.reddit.com${p.permalink}`,
      truescore: null,
      positivePct: null,
      reviewCount: p.num_comments,
    })),
    note: 'Posts in Reddit\'s order; reviewCount is the comment count. Read a thread with truescore_item.',
  };
};

// Comments that hold any of the query's terms; points aren't stars, so no score.
const search = async (url: URL, query: string): Promise<McpSearch> => {
  const { reviews } = await thread(url);
  const matches = localSearch(reviews, (r) => ({ rating: r.rating, body: r.text, meta: r.meta }))(queryTerms(query));

  return { query, matches: matches.length, truescore: null, positivePct: null, reviews: matches };
};

const reddit: McpSite = {
  name: 'Reddit',
  matches: (url) => /(^|\.)reddit\.com$/.test(url.hostname),
  isList: (url) => !THREAD_PATH.test(url.pathname),
  item: thread,
  list: posts,
  search,
};

export const REDDIT_SITES = [reddit];
