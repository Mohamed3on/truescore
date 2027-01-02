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

// The one first by people and by upvotes alike, if one is and both are for it.
export function tallyLead<T extends { count: TallyCount }>(tallies: T[]): T | undefined {
  const firstBy = (view: TallyView) => [...tallies].sort((a, b) => compareTally(a.count, b.count, view))[0];
  const lead = firstBy('people');
  const { for: forCount, against, upFor, upAgainst } = lead?.count ?? { for: 0, against: 0, upFor: 0, upAgainst: 0 };

  return lead === firstBy('upvotes') && forCount > against && upFor > upAgainst ? lead : undefined;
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
