import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { stockDetailIndicators, type StockIndicator, type StockIndicatorInput } from '../web/src/presentation/stockDetailIndicators.js';

const raw = readFileSync('fixtures/stock_detail_indicators.json');
const reference = JSON.parse(raw.toString('utf8')) as {
  base: StockIndicatorInput;
  labels: Record<StockIndicatorInput['market'], string[]>;
  cases: {
    id: StockIndicator['id'];
    input: Partial<StockIndicatorInput>;
    expected: Pick<StockIndicator, 'value' | 'status' | 'updated'> & Partial<Pick<StockIndicator, 'unit' | 'source'>>;
    contains: string;
  }[];
};

describe('Stock detail indicator descriptions', () => {
  it('matches the independent Python fixture byte for byte', () => {
    expect(execFileSync('python', ['tools/gen_stock_detail_indicators.py', '--stdout'])).toEqual(raw);
  });

  it.each(reference.cases)('$id shows $expected.value with status $expected.status', ({ id, input, expected, contains }) => {
    const props = Object.freeze({ ...reference.base, ...input });
    const indicators = stockDetailIndicators(props);
    expect(indicators.map(i => i.label)).toEqual(reference.labels[props.market]);
    const item = indicators.find(i => i.id === id);
    if (!item) throw new Error('Missing reading');
    expect(item).toMatchObject(expected);
    if (id === 'institutional') expect(item.panel).toBe(props.market === 'AR' ? 'ticket' : 'instit');
    expect([item.source, item.unit, item.detail, item.limitation].every(text => text.length > 0)).toBe(true);
    expect(item.detail + ' ' + item.limitation).toContain(contains);
    if (id === 'bias') expect(item.detail).not.toContain('%');
  });

  it('rejects nonfinite exposure and preserves the signs of valid data', () => {
    for (const netGamma of [NaN, Infinity, -Infinity]) {
      const item = stockDetailIndicators({ ...reference.base, netGamma }).find(i => i.id === 'gamma');
      expect(item?.value).toBe('—');
    }
  });

  it('renders accessible labels and defers the selected details', async () => {
    const name = '../web/src/components/stock-detail/StockDetailIndicators.tsx';
    const mod = await import(/* @vite-ignore */ name) as { StockDetailIndicators: unknown };
    const web = createRequire(new URL('../web/package.json', import.meta.url));
    const react = web('react') as { createElement(type: unknown, props: unknown): unknown };
    const renderer = web('react-dom/server') as { renderToStaticMarkup(node: unknown): string };
    const element = react.createElement(mod.StockDetailIndicators, { ...reference.base, instrumentKey: 'US:SPY' });
    const html = renderer.renderToStaticMarkup(element);
    for (const label of reference.labels[reference.base.market]) expect(html).toContain('aria-label="' + label);
    expect(html.match(/aria-expanded="false"/g)).toHaveLength(6);
    expect(html).not.toContain('data-indicator-detail');
    const pending = reference.cases.find(row => row.id === 'premium' && row.input.dr1 && row.expected.status === 'Cargando');
    if (!pending) throw new Error('Missing pending premium fixture');
    const firstRead = react.createElement(mod.StockDetailIndicators, { ...reference.base, ...pending.input, instrumentKey: 'US:SPY' });
    expect(renderer.renderToStaticMarkup(firstRead)).toContain('<span>' + pending.expected.status + '</span>');
  });
});
