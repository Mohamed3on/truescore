import { MIN_TALLY_PEOPLE, speakersOf, type OptionTally, type TallyCount, type TitleTally } from './wire';

export type TallyView = 'people' | 'upvotes';

export type TallyLevel = 'makers' | 'products';

export const tallySides = (count: TallyCount, view: TallyView): [number, number] =>
  view === 'people' ? [count.for, count.against] : [count.upFor, count.upAgainst];

export function compareTally(a: TallyCount, b: TallyCount, view: TallyView): number {
  const [aFor, aAgainst] = tallySides(a, view);
  const [bFor, bAgainst] = tallySides(b, view);

  return (bFor - bAgainst) - (aFor - aAgainst) || aAgainst - bAgainst || b.upFor - a.upFor;
}

// The one most people are for, and the one with the most upvotes for it.
export function tallyLeads<T extends { count: TallyCount }>(tallies: T[]): Partial<Record<TallyView, T>> {
  const firstBy = (view: TallyView) => {
    const first = [...tallies].sort((a, b) => compareTally(a.count, b.count, view))[0];
    const [forCount, againstCount] = first ? tallySides(first.count, view) : [0, 0];

    return forCount > againstCount ? first : undefined;
  };

  return { people: firstBy('people'), upvotes: firstBy('upvotes') };
}

type TallyRow = { tally: TitleTally; titles: TitleTally[]; maker?: string };

export function rankTally(options: OptionTally[], view: TallyView, level: TallyLevel) {
  const rows = options.flatMap((option): TallyRow[] => {
    const titles = option.titles.filter((title) => speakersOf(title.count));

    if (level === 'products' && titles.length) return titles.map((tally) => ({ tally, titles: [], maker: option.name }));

    return [{ tally: option, titles: titles.sort((a, b) => compareTally(a.count, b.count, view)) }];
  }).filter((row) => speakersOf(row.tally.count));

  rows.sort((a, b) => compareTally(a.tally.count, b.tally.count, view));

  return {
    ranked: rows.filter((row) => speakersOf(row.tally.count) >= MIN_TALLY_PEOPLE),
    once: rows.filter((row) => speakersOf(row.tally.count) < MIN_TALLY_PEOPLE),
  };
}
