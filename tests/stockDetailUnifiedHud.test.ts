import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

const view = readFileSync('web/src/components/StockDetailView.tsx', 'utf8');
const layout = readFileSync('web/src/components/stock-detail/immersiveChart.css', 'utf8');
const styles = readFileSync('web/src/components/stock-detail/stockDetailIndicators.css', 'utf8');

describe('Cabecera y lecturas chart-first', () => {
  it('ubica Monitor y el único selector entre instrumento y herramientas', () => {
    const start = view.indexOf('className="qot-summary"');
    const header = view.slice(start, view.indexOf('</header>', start));
    expect(header).toMatch(/qot-instrument-row[\s\S]*aria-controls="qot-day-stats"[\s\S]*Sesión[\s\S]*onBackToMonitor[\s\S]*CHART_TIMEFRAMES.map[\s\S]*qot-chart-actions/);
    expect(view.split('CHART_TIMEFRAMES.map(')).toHaveLength(2);
    expect(header).toContain('onClick={() => setTimeframe(tf.id)}');
    expect(layout).toMatch(/\.qot-chart-periods \{[^}]*overflow-x: auto/);
  });

  it.each([
    ['US', false, 6, undefined],
    ['US', true, 5, { status: 'NOT_SUPPORTED', h2: { status: 'NOT_SUPPORTED', staleness_flag: false, gauss_quantiles: [] }, h5: { status: 'NOT_SUPPORTED', staleness_flag: false, gauss_quantiles: [] } }],
    ['AR', true, 6, undefined],
  ] as const)('renderiza %s con filtro %s y %i lecturas', async (market, filter, count, v22) => {
    const path = '../web/src/components/stock-detail/StockDetailIndicators.tsx';
    const mod = await import(/* @vite-ignore */ path) as { StockDetailIndicators: unknown };
    const web = createRequire(new URL('../web/package.json', import.meta.url));
    const react = web('react') as { createElement(type: unknown, props: unknown): unknown };
    const renderer = web('react-dom/server') as { renderToStaticMarkup(node: unknown): string };
    const fixture = JSON.parse(readFileSync('fixtures/stock_detail_indicators.json', 'utf8')) as { base: object };
    const html = renderer.renderToStaticMarkup(react.createElement(mod.StockDetailIndicators, {
      ...fixture.base, ...(v22 ? { v22 } : {}), market, instrumentKey: market, compact: true, hideUnsupportedMarketReadings: filter,
    }));
    expect(html.match(/data-indicator="/g)).toHaveLength(count);
    if (market === 'AR') {
      expect(html.includes('Control de riesgo operativo')).toBe(true);
    } else {
      expect(html.includes('Volatilidad v2-2')).toBe(count === 6);
    }
    expect(html).toContain('Cotización');
    expect(html).toContain('aria-label="VRP · Prima de volatilidad');
    if (market === 'AR') {
      expect(html).toContain('Riesgo BYMA');
      expect(html).toContain('title="Guardrail pre-trade BYMA: liquidez, profundidad de libro y CCL"');
    }
  });

  it('mantiene OHLC, medias y lecturas en una fila plegable con el detalle arriba', () => {
    const hud = view.slice(view.indexOf('className="qot-price-legends"'), view.indexOf('id="qot-chart-tools"'));
    expect(hud).toMatch(/aria-controls="qot-hud-readings"[\s\S]*hidden=\{legendsCollapsed\}[\s\S]*crosshairLegendRef[\s\S]*maLegendRef[\s\S]*mtfLegendRef[\s\S]*LiveDetailIndicators compact hideUnsupportedMarketReadings=\{!isArMarket\}/);
    expect(view).not.toContain('qot-market-readings');
    expect(layout).toMatch(/\.qot-hud-scroll:not\(\[hidden\]\) \{[^}]*display: flex[^}]*overflow-x: auto/);
    expect(layout).toContain(':has(.qot-floating-indicators[data-open=true], .qot-execution-deck[data-open=true]) .qot-price-legends { visibility: hidden');
    expect(styles).toMatch(/\.qot-hud-scroll \.qot-detail-indicators \{[^}]*position: static/);
    expect(styles).toMatch(/\.qot-hud-scroll \.qot-reading-panel \{[^}]*bottom: calc\(100% \+ 6px\)[^}]*max-height:/);
  });
});
