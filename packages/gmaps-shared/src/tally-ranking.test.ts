import { expect, test } from 'bun:test';
import { rankTally, tallyLead } from './tally-ranking';
import type { OptionTally, TitleTally } from './wire';

const tally = (name: string, people: number, upvotes: number): TitleTally => ({
  key: name.toLowerCase(), name, count: { for: people, against: 0, mixed: 0, upFor: upvotes, upAgainst: 0 }, reads: {},
});

const options: OptionTally[] = [
  { ...tally('Acme', 6, 8), titles: [tally('Alpha', 4, 5), tally('Beta', 1, 3)] },
  { ...tally('Cedar', 3, 21), titles: [] },
];

test('people and upvotes can lead to different recommendations', () => {
  expect(rankTally(options, 'people', 'makers').ranked.map(({ tally }) => tally.name)).toEqual(['Acme', 'Cedar']);
  expect(rankTally(options, 'upvotes', 'makers').ranked.map(({ tally }) => tally.name)).toEqual(['Cedar', 'Acme']);
});

test('an option leads only when people and upvotes agree on it, in its favour', () => {
  expect(tallyLead(options)).toBeUndefined();
  expect(tallyLead([tally('Acme', 6, 30), tally('Cedar', 3, 21)])?.name).toBe('Acme');
  expect(tallyLead([{ ...tally('Acme', 0, 0), count: { for: 0, against: 2, mixed: 0, upFor: 0, upAgainst: 9 } }])).toBeUndefined();
});

test('products rank individually and an option without products stays visible', () => {
  const { ranked, once } = rankTally(options, 'upvotes', 'products');
  expect(ranked.map(({ tally, maker }) => [tally.name, maker])).toEqual([['Cedar', undefined], ['Alpha', 'Acme']]);
  expect(once.map(({ tally }) => tally.name)).toEqual(['Beta']);
});
