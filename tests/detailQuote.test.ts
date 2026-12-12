import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { selectDetailQuote } from '../web/src/presentation/detailQuote.js';

type Source = Parameters<typeof selectDetailQuote>[number];
const cases = JSON.parse(readFileSync('fixtures/detail_quote.json', 'utf8')) as {
  stream: Source; snapshot: Source; bars: Source; expected: Source; source: string | null;
}[];

describe('Stock detail price provenance', () => {
  it.each(cases)('preserves $source price, change and ET source instant together', ({ stream, snapshot, bars, source, expected }) => {
    expect(selectDetailQuote(Object.freeze(stream), Object.freeze(snapshot), Object.freeze(bars)))
      .toStrictEqual({ ...expected, source: source ?? undefined });
  });
  it('rejects missing quotes even with a recent timestamp', () => {
    const bad = { price: NaN, asOf: 1779824700 };
    expect(selectDetailQuote(bad, bad, bad).price).toBeNull();
  });
});
