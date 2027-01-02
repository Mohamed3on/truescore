import { expect, test } from 'bun:test';
import { rankTally, tallyLeads } from './tally-ranking';
import type { OptionTally, TallyCount } from './wire';

const option = (name: string, count: Partial<TallyCount>, titles: OptionTally['titles'] = []): OptionTally => ({
  key: name.toLowerCase(), name, count: { for: 0, against: 0, mixed: 0, upFor: 0, upAgainst: 0, weight: 0, ...count }, reads: {}, titles,
});

const cedar = option('Cedar', { for: 3, upFor: 21, weight: 6 });
const acme = option('Acme', { for: 6, upFor: 8, weight: 8 }, [option('Beta', { for: 1, weight: 1 }), option('Alpha', { for: 4, weight: 5 }), option('Unsaid', {})]);

test('options and the products under them rank by weight, one person\'s apart', () => {
  const { ranked, once } = rankTally([cedar, option('Lone', { for: 1, weight: 9 }), acme]);
  expect(ranked.map(({ tally }) => tally.name)).toEqual(['Acme', 'Cedar']);
  expect(ranked[0]!.titles.map((t) => t.name)).toEqual(['Alpha', 'Beta']);
  expect(once.map(({ tally }) => tally.name)).toEqual(['Lone']);
});

test('the first and the most upvoted can differ, and one with more against it is neither', () => {
  const leads = tallyLeads([cedar, acme]);
  expect([leads.top?.name, leads.upvoted?.name]).toEqual(['Acme', 'Cedar']);
  expect(tallyLeads([option('Dud', { against: 2, upAgainst: 9, weight: -3 })])).toEqual({ top: undefined, upvoted: undefined });
});
