import { MIN_TALLY_PEOPLE, speakersOf, type OptionTally, type TallyCount, type TitleTally } from './wire';

// Heaviest first; level on that, the one fewer are against.
export const compareTally = (a: TallyCount, b: TallyCount): number => b.weight - a.weight || a.against - b.against || b.upFor - a.upFor;

export const netUpvotes = (count: TallyCount) => count.upFor - count.upAgainst;

// The one ranked first, and the one with the most upvotes, which can be another.
// Neither is marked when more is said against it.
export function tallyLeads<T extends { count: TallyCount }>(tallies: T[]) {
  const top = [...tallies].sort((a, b) => compareTally(a.count, b.count))[0];
  const upvoted = [...tallies].sort((a, b) => netUpvotes(b.count) - netUpvotes(a.count))[0];

  return {
    top: top && top.count.weight > 0 ? top : undefined,
    upvoted: upvoted && netUpvotes(upvoted.count) > 0 ? upvoted : undefined,
  };
}

export type TallyRow = { tally: TitleTally; titles: TitleTally[] };

export function rankTally(options: OptionTally[]) {
  const rows = options.filter((option) => speakersOf(option.count)).sort((a, b) => compareTally(a.count, b.count))
    .map((tally): TallyRow => ({ tally, titles: tally.titles.filter((title) => speakersOf(title.count)).sort((a, b) => compareTally(a.count, b.count)) }));

  return {
    ranked: rows.filter((row) => speakersOf(row.tally.count) >= MIN_TALLY_PEOPLE),
    once: rows.filter((row) => speakersOf(row.tally.count) < MIN_TALLY_PEOPLE),
  };
}
