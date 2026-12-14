import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { visibleAxisLabels } from '../web/src/components/stock-detail/axisLabels.js';
import { PanoramicBandsPrimitive } from '../web/src/components/stock-detail/PanoramicBandsPrimitive.js';
import { bvcReading, stockDetailIndicators, type StockIndicatorInput } from '../web/src/presentation/stockDetailIndicators.js';
import type { V22PromotedDto, V22PromotedBundleDto } from '../web/src/data/liveTypes.js';

type Coord = number | null | string;
const ref = JSON.parse(readFileSync('fixtures/det_fix2b_reference.json', 'utf8')) as {
  axis: { values: Coord[]; spacing: number; visible: boolean[] }[];
  priority: string[];
  paths: [number, Coord, Coord, [number, number] | null][];
  header: string;
  bvc: [string, string, string][];
};
const view = readFileSync('web/src/components/StockDetailView.tsx', 'utf8');
const coord = (v: Coord) => v === null ? null : Number(v);

describe('DET-FIX-2b · prioridades y defaults', () => {
  it('respeta el orden del gráfico, incluidos strikes y BE al final', () => {
    const order = view.match(/const order: SlotKey\[\] = \[([^\]]+)\]/)?.[1];
    expect(order?.match(/\w+/g)).toEqual(ref.priority.slice(1, -2));
    expect(view).toContain('visibleAxisLabels([spot, ...order.map');
    expect(view).toContain('...projected.map(line => candles.priceToCoordinate(line.options().price))');
    expect(view).toContain('visible[1 + order.length + i]');
    expect(view).toContain('...new Set(desk.strikes), ...new Set(desk.breakevens)');
    for (const { values, spacing, visible } of ref.axis) {
      const input = Object.freeze(values.map(coord));
      expect(visibleAxisLabels(input, spacing)).toEqual(visible);
      if (spacing === 16) expect(visibleAxisLabels(input)).toEqual(visible);
    }
    for (const d of [0, -1, NaN, Infinity, -Infinity]) {
      expect(() => visibleAxisLabels([], d)).toThrow(RangeError);
    }
  });

  it('abre sin bandas ni capas opcionales y mantiene 2D', () => {
    for (const text of ['setShowVpNodes] = useState<boolean>(false)', 'nakedPocs: false',
      'setSessionLevelsEnabled] = useState(false)', 'setIntradayTriggersEnabled] = useState<boolean>(false)',
      "setV22HorizonMode] = useState<V22OverlayMode>('2D')"]) expect(view).toContain(text);
    expect(view).not.toMatch(/\bfvgFob\b/);
    expect(view).toContain('v22={activeV22Snapshot}');
    expect(view).toContain('data-tone={bvc.tone}');
  });
});

describe('DET-FIX-2b · nPOC', () => {
  it('recorta solo las anclas válidas y conserva el autoscale', () => {
    for (const [time, x, y, start] of ref.paths) {
      const primitive = new PanoramicBandsPrimitive();
      primitive.patchState({ nakedPocs: [{ time, price: 101 }] });
      primitive.attached({
        series: { priceToCoordinate: () => coord(y) },
        chart: { timeScale: () => ({ timeToCoordinate: () => coord(x), getVisibleRange: () => ({ from: 120, to: 180 }) }) },
        requestUpdate() {},
      } as unknown as Parameters<typeof primitive.attached>[0]);
      const views = primitive.paneViews();
      expect(primitive.paneViews()).toBe(views);
      const renderer = views[0]?.renderer();
      if (!renderer) throw new Error('Falta la vista nPOC');
      const path: number[][] = [];
      const labels: string[] = [];
      renderer.draw({
        useMediaCoordinateSpace: (draw: (p: unknown) => void) => { draw({
          mediaSize: { width: 420, height: 200 },
          context: {
            save() {}, restore() {}, beginPath() {}, stroke() {}, setLineDash() {},
            moveTo: (...xy: number[]) => path.push(xy), lineTo: (...xy: number[]) => path.push(xy),
            fillText: (label: string) => labels.push(label),
          },
        }); },
      } as unknown as Parameters<typeof renderer.draw>[0]);
      expect(path).toEqual(start ? [start, [420, start[1]]] : []);
      expect(labels).toEqual(start ? ['nPOC · 101.00'] : []);
      expect(primitive.autoscaleInfo()).toBeNull();
      const signature = () => (primitive as unknown as { cachedSignature: string }).cachedSignature;
      const signatures = new Set([signature()]);
      for (const nakedPocs of [[{ time: time + 1, price: 101 }], [{ time, price: 101.000000001 }],
        [{ time, price: 101 }, { time, price: 101 }]]) {
        primitive.patchState({ nakedPocs });
        expect(primitive.paneViews()).not.toBe(views);
        signatures.add(signature());
      }
      expect(signatures.size).toBe(4);
    }
  });
});

const h2: V22PromotedDto = {
  value: 0.0002, uncertainty_band: null, gauss_quantiles: [], bgk_zero_eod_p_touch: 0.315,
  regime_label: 'NEUTRAL_VRP', as_of_utc: 1779800000, pit_lag_policy: 'NEXT_SESSION_OPEN_T_LAG1',
  staleness_flag: false, sample_quality_badge: 'VALID', model_version: 'test',
  governance: { stage: 'PROMOTED_SEALED_HOLDOUT', reportSha256: '', manifestSha256: '' },
};
const v22: V22PromotedBundleDto = {
  h2, h5: { ...h2, value: 0.005 }, symbolLogVarLevel: null, status: 'VALID', reasonCode: 'OK',
  universe: 'US_FULL', asOfUtc: h2.as_of_utc, vintageKey: null, regimeLabel: 'NEUTRAL_VRP', bgkBarrierSigmaMultiplier: 1,
};
const base = (JSON.parse(readFileSync('fixtures/stock_detail_indicators.json', 'utf8')) as { base: StockIndicatorInput }).base;

describe('DET-FIX-2b · header', () => {
  it('muestra seis lecturas, sigma 2D y BGK en US, conserva el control AR', async () => {
    const props = { ...base, v22, instrumentKey: 'US:SPY' };
    expect(stockDetailIndicators(props)[4]).toMatchObject({ label: 'Volatilidad v2-2', panel: 'dr1',
      status: 'Promovida · Holdout sellado', value: ref.header });
    expect(stockDetailIndicators({ ...props, market: 'AR' })[4]?.label).toBe('Control de riesgo operativo');
    const name = '../web/src/components/stock-detail/StockDetailIndicators.tsx';
    const mod = await import(/* @vite-ignore */ name) as { StockDetailIndicators: unknown };
    const web = createRequire(new URL('../web/package.json', import.meta.url));
    const react = web('react') as { createElement(type: unknown, props: unknown): unknown };
    const renderer = web('react-dom/server') as { renderToStaticMarkup(el: unknown): string };
    const html = renderer.renderToStaticMarkup(react.createElement(mod.StockDetailIndicators, props));
    expect(html.match(/aria-expanded="false"/g)).toHaveLength(6);
    expect(html).toContain('Volatilidad v2-2 · ' + ref.header + ' · Promovida · Holdout sellado');
    expect(html).not.toContain('BVC / VSA');
  });

  it('no sustituye un pronóstico ausente, degradado, vencido o no finito', () => {
    const read = (bundle: StockIndicatorInput['v22']) => stockDetailIndicators({ ...base, v22: bundle })[4];
    for (const status of ['DEGRADED', 'UNAVAILABLE', 'PRE_HOLDOUT_ABSTAIN', 'INSUFFICIENT_HISTORY', 'NOT_SUPPORTED'] as const) {
      expect(read({ ...v22, status })?.value).toBe('—');
    }
    for (const patch of [{ value: NaN }, { value: null }, { staleness_flag: true },
      { bgk_zero_eod_p_touch: Infinity }, { bgk_zero_eod_p_touch: -1 }]) {
      expect(read({ ...v22, h2: { ...h2, ...patch } })?.value).toBe('—');
    }
    const missing = { ...v22, h2: { ...h2, value: null, staleness_flag: true } };
    expect(read({ ...missing, status: 'NOT_SUPPORTED', reasonCode: 'SYMBOL_LEVEL_UNAVAILABLE' }))
      .toMatchObject({ status: 'Sin cobertura', value: '—' });
    expect(read({ ...missing, status: 'INSUFFICIENT_HISTORY', reasonCode: 'MISSING_RV_HISTORY' }))
      .toMatchObject({ status: 'Sin datos suficientes', detail: 'Historial RTH insuficiente para el pronóstico.' });
    expect(read({ ...missing, status: 'DEGRADED', reasonCode: 'STALE_ORATS' }))
      .toMatchObject({ status: 'Vencido', detail: 'El historial de ORATS está desactualizado.' });
    expect(read(null)?.value).toBe('—');
    expect(read(undefined)?.value).toBe('—');
    expect(read({ ...v22, h2: { ...h2, bgk_zero_eod_p_touch: 0 } })?.value).toContain('BGK +1σ 0.00%');
  });

  it('mantiene BVC / VSA neutro a ambos lados del 50%', () => {
    for (const [flow, score, value] of ref.bvc) {
      const reading = bvcReading({ alignment: Number(flow), absorptionScore: Number(score) });
      expect(reading.value).toBe(value);
      expect(['plain', 'muted']).toContain(reading.tone);
    }
    expect(bvcReading(null)).toMatchObject({ tone: 'muted', value: '— / —' });
  });
});
