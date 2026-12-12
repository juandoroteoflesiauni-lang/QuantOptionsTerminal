import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { averageColors, formatAveragePrice } from '../web/src/presentation/averagePrice.js';

const reference = JSON.parse(readFileSync('fixtures/chart_legend.json', 'utf8')) as {
  prices: { value: number | null; display: string }[];
  colors: string[];
};

describe('Immersive chart legend', () => {
  it.each(reference.prices)('formats $value in the original price unit', ({ value, display }) => {
    expect(formatAveragePrice(value)).toBe(display);
  });
  it('preserves the MA line colors, including when other series are disabled', () => {
    expect(averageColors).toEqual(reference.colors);
    const source = readFileSync('web/src/components/StockDetailView.tsx', 'utf8');
    const lines = source.slice(source.indexOf('const emaSeries = ['), source.indexOf('const vwap = chart.addSeries'));
    expect([...lines.matchAll(/color: '(#[0-9A-F]+)'/g)].map(m => m[1])).toEqual(reference.colors);
  });
  it('keeps all unavailable prices missing', () => {
    for (const missing of [Number.NaN, Infinity, -Infinity, undefined]) expect(formatAveragePrice(missing)).toBe('—');
  });
});
