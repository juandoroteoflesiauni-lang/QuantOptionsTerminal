import { loadBars } from '../src/data/loader.js';
import { MarketRuntime } from '../src/server/marketRuntime.js';
import { resolveFmpConfig } from '../src/server/fmpClient.js';
import type { FetchFn } from '../src/data/types.js';
import { bvcReading, stockDetailIndicators } from '../web/src/presentation/stockDetailIndicators.js';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { normCdf } from '../src/core/options/math.js';
import type { Bar } from '../src/core/types.js';
import {
  advanceEffort, EMPTY_EFFORT, computeBulkVolumeClassification,
} from '../src/core/microstructure/bulkVolumeClassification.js';
import {
  computeIntradayTriggers, createIntradayTriggersLiveState, advanceIntradayTriggersLiveOnClosed1m,
  serializeIntradayTriggersResult,
} from '../src/core/microstructure/intradayTriggers.js';
import { visibleAxisLabels } from '../web/src/components/stock-detail/axisLabels.js';
import { PanoramicBandsPrimitive } from '../web/src/components/stock-detail/PanoramicBandsPrimitive.js';

type Row = ReturnType<typeof computeBulkVolumeClassification>['rows'][number];
const f = JSON.parse(readFileSync('fixtures/det_fix1_reference.json', 'utf8')) as {
  bars: Bar[]; rows: (Row & { priorAtr: number })[]; alignment: number; absorptionScore: number;
  cdf: [number, number][]; history: Bar[]; gap: Bar[]; flip: Bar; sweep: Bar; gapBounds: number[];
  atr: number; axis: (number | null)[]; visible: boolean[];
};
const asOfUtcSec = f.flip.time + 60;
const options = { asOfUtcSec, barSeconds: 300, levels: [{ price: 101, activeFromUtcSec: 0 }] };
const config = { timeframe: '1m', asOfUtcSec, rthOnly: true };
const near = (x: number | undefined, y: number): void => {
  expect(Math.abs((x ?? Number.NaN) - y)).toBeLessThanOrEqual(1e-9);
};

describe('DET-FIX-1 · BVC / VSA', () => {
  it('contrasta Cody con erf, ATR con pesos explícitos y cada prefijo BVC con Python', () => {
    f.cdf.forEach(([x, y]) => { near(normCdf(x), y); });
    f.bars.forEach(b => Object.freeze(b));
    const out = computeBulkVolumeClassification(Object.freeze(f.bars), options);
    let state = EMPTY_EFFORT;
    for (const [i, b] of f.bars.entries()) {
      const step = advanceEffort(state, b, [101]);
      state = step.next;
      const expected = f.rows[i - 20];
      const actual = out.rows[i];
      if (!expected) {
        expect(actual?.buyFraction).toBeNaN();
        expect(actual?.cvdBvc).toBeNaN();
        continue;
      }
      near(step.priorAtr, expected.priorAtr);
      for (const k of ['buyFraction', 'sellFraction', 'barDeltaBvc', 'cvdBvc', 'effortVsResultScore', 'rvolZ'] as const) {
        near(actual?.[k], expected[k]);
      }
      expect(actual?.absorption).toBe(expected.absorption);
      expect(computeBulkVolumeClassification(f.bars, { ...options, asOfUtcSec: b.time + 300 }).rows)
        .toEqual(out.rows.slice(0, i + 1));
    }
    near(out.alignment, f.alignment);
    near(out.absorptionScore, f.absorptionScore);
    expect(out.rows.at(-1)?.absorption).toBe(true);
  });

  it('distingue ventanas inválidas de flujo neutral y filtra niveles futuros', () => {
    const unavailable = computeBulkVolumeClassification(f.bars.map((b, i) => i === 40 ? { ...b, volume: 0 } : b), options);
    expect(unavailable.alignment).toBeNaN();
    expect(unavailable.rows.at(-1)?.buyFraction).toBeNaN();
    const noLevel = computeBulkVolumeClassification(f.bars, { ...options, levels: [{ price: 101, activeFromUtcSec: asOfUtcSec }] });
    expect(noLevel.absorptionScore).toBeNaN();
    const flat = computeBulkVolumeClassification(f.bars.map(b => ({ ...b, volume: 100, open: 100, close: 100.25 })), options);
    expect(flat.rows.at(-1)?.rvolZ).toBeNaN();
    expect(flat.rows.at(-1)?.barDeltaBvc).toBeNaN();
    expect(() => computeBulkVolumeClassification(f.bars, { ...options, asOfUtcSec: asOfUtcSec * 1000 })).toThrow();
  });
});

describe('DET-FIX-1 · umbrales ATR y horarios NY', () => {
  it('admite apertura tras DST, excluye ETH y registra direct flip sin fingir penetración previa', () => {
    const bars = [...f.history, ...f.gap];
    const eth = { ...f.sweep, time: f.sweep.time - 60 };
    const initial = computeIntradayTriggers([...bars, eth, { ...eth, time: 1900000000 }], config);
    const gap = initial.activeZones[0];
    expect(initial.excludedFormingOrFutureCount).toBe(1);
    expect([gap?.gapLow, gap?.gapHigh]).toEqual(f.gapBounds);
    expect(computeIntradayTriggers([...f.history.slice(0, -1), ...f.gap], config).allZones).toEqual([]);
    expect(computeIntradayTriggers(bars, { ...config, minGapAtr: 2 }).allZones).toEqual([]);
    expect(computeIntradayTriggers(bars, { ...config, minGapAtr: 2, minGapRatio: 0 }).allZones).toHaveLength(1);
    expect(computeIntradayTriggers(bars, { ...config, referencePrice: 150 }).activeZones).toEqual([]);
    const seed = createIntradayTriggersLiveState(bars, config);
    if (!seed) throw new Error('Sin semilla');
    const live = advanceIntradayTriggersLiveOnClosed1m(seed, f.flip, asOfUtcSec);
    const batch = computeIntradayTriggers([...bars, f.flip], config);
    expect(live.result).toEqual(batch);
    expect(serializeIntradayTriggersResult(batch).activeZones[0]).toMatchObject({
      flipType: 'DIRECT_FLIP_IFVG', priorMitigationRatio: 0,
    });
    const filled = { ...f.flip, low: 102, high: 104, open: 103, close: 103 };
    const later = { ...f.flip, time: f.flip.time + 60 };
    expect(computeIntradayTriggers([...bars, filled, later], { ...config, asOfUtcSec: asOfUtcSec + 60 })
      .allZones[0]).toMatchObject({ flipType: 'MITIGATED_FLIP_IFVG', priorMitigationRatio: 0.5 });
  });

  it('mantiene los límites del gap al pasar de 1m a 5m y espera el cierre', () => {
    const bars = [
      ...f.history.map((b, i) => ({ ...b, time: b.time - 240 * (20 - i) })),
      ...f.gap.map((b, i) => ({ ...b, time: b.time + i * 240 })),
    ];
    const end = f.sweep.time + 600;
    const params = { ...config, timeframe: '5m', asOfUtcSec: end };
    expect(computeIntradayTriggers(bars, { ...params, asOfUtcSec: end - 1 }).allZones).toEqual([]);
    const zone = computeIntradayTriggers(bars, params).activeZones[0];
    expect([zone?.gapLow, zone?.gapHigh]).toEqual(f.gapBounds);
  });

  it('requiere esfuerzo o volumen en barridas y respeta la disponibilidad causal del nivel', () => {
    const referenceLevels = (['VAH', 'NPOC_0', 'NPOC_1'] as const).map(id => ({
      id, side: 'HIGH' as const, price: 101, activeFromUtcSec: f.sweep.time,
    }));
    const params = { ...config, referenceLevels };
    const bars = [...f.history, f.sweep];
    expect(computeIntradayTriggers(bars, params).allSweeps.map(e => e.levelId)).toEqual(referenceLevels.map(l => l.id));
    expect(computeIntradayTriggers(bars, { ...params, minSweepExcursionAtr: 0.26 }).allSweeps).toEqual([]);
    expect(computeIntradayTriggers(bars, { ...params, minSweepRecoveryAtr: 0.41 }).allSweeps).toEqual([]);
    expect(computeIntradayTriggers([...f.history, { ...f.sweep, volume: 105 }], params).allSweeps).toEqual([]);
    expect(computeIntradayTriggers(bars, { ...params, asOfUtcSec: f.sweep.time + 59 }).allSweeps).toEqual([]);
    expect(computeIntradayTriggers(bars, { ...params, referenceLevels: referenceLevels.map(l => ({
      ...l, activeFromUtcSec: f.sweep.time + 1,
    })) }).allSweeps).toEqual([]);
  });
});

describe('DET-FIX-1 · integración offline', () => {
  it('transmite el flujo continuo de las barras 5m al snapshot', async () => {
    const offline: FetchFn = () => Promise.resolve({ ok: true, status: 200, text: '{"status":"OK","results":[]}' });
    const runtime = new MarketRuntime({
      apiKey: 'offline', fetchFn: offline, enableWs: false, nowMsFn: () => asOfUtcSec * 1000,
      fmpConfig: resolveFmpConfig({}), enableInstitutionalAvwapRefresh: false, oratsClient: null,
      loadBarsFn: async req => ({
        ...await loadBars({ ...req, fetchFn: offline }), bars: req.timeframe === '5m' ? f.bars : [],
      }),
    });
    const snap = await runtime.getSnapshot('SPY', { prefetch: false });
    near(snap.terminalEngines?.bvc?.alignment ?? Number.NaN, f.alignment);
    const [regular, extended] = await Promise.all([true, false].map(vpRthOnly =>
      runtime.getBars('SPY', '5m', { includeVpHorizons: true, vpRthOnly })));
    expect(regular?.volumeProfilesByHorizon?.sessionScope).toBe('RTH_ONLY');
    expect(extended?.volumeProfilesByHorizon?.sessionScope).toBe('RTH_PLUS_ETH');
    expect(extended?.bars).toEqual(regular?.bars);
  });

  it('respeta prioridad del eje y dibuja nPOC desde el ancla hasta el borde', () => {
    expect(visibleAxisLabels(f.axis)).toEqual(f.visible);
    const primitive = new PanoramicBandsPrimitive();
    primitive.patchState({ nakedPocs: [{ time: asOfUtcSec, price: 101 }] });
    primitive.attached({
      series: { priceToCoordinate: (price: number) => price === 101 ? 25 : null },
      chart: { timeScale: () => ({ timeToCoordinate: (t: number) => t === asOfUtcSec ? 17 : null }) },
      requestUpdate: () => {},
    } as unknown as Parameters<typeof primitive.attached>[0]);
    const renderer = primitive.paneViews()[0]?.renderer();
    if (!renderer) throw new Error('Sin renderer');
    const path: number[][] = [];
    const labels: [string, number, number][] = [];
    renderer.draw({
      useMediaCoordinateSpace: (draw: (params: unknown) => void) => { draw({
        context: {
          save() {}, restore() {}, beginPath() {}, stroke() {},
          setLineDash: (dash: number[]) => path.push(dash),
          fillText: (text: string, x: number, y: number) => labels.push([text, x, y]),
          moveTo: (...xy: number[]) => path.push(xy), lineTo: (...xy: number[]) => path.push(xy),
        }, mediaSize: { width: 420, height: 200 },
      }); },
    } as unknown as Parameters<typeof renderer.draw>[0]);
    expect(path).toEqual([[2, 3], [17, 25], [420, 25]]);
    expect(labels).toEqual([['nPOC · 101.00', 22, 22]]);
    primitive.patchState({ nakedPocs: [] });
    expect(primitive.paneViews()).toHaveLength(0);
  });

  it('muestra BVC sin cobertura ficticia y advierte sobre la escala de confluencia', async () => {
    const rows = stockDetailIndicators({
      market: 'US', loading: false, dr7: null, dr1: null,
      institutional: { available: false, gammaBadge: { kind: 'NA' }, dominantConfluence: 'BALANCED',
        bounceScore: null, breakoutScore: null },
      guardrail: null, netGamma: null, gammaAsOf: null, feed: undefined, asOf: asOfUtcSec, bvc: null,
    });
    expect(rows.find(row => row.id === 'risk')).toMatchObject({
      label: 'Volatilidad v2-2', value: '—', panel: 'dr1', tone: 'muted',
    });
    expect(bvcReading(null)).toMatchObject({ label: 'BVC / VSA', value: '— / —', tone: 'muted' });
    const web = createRequire(new URL('../web/package.json', import.meta.url));
    const { createElement } = web('react') as { createElement: (type: unknown, props: Record<string, unknown>) => unknown };
    const { renderToStaticMarkup } = web('react-dom/server') as { renderToStaticMarkup: (x: unknown) => string };
    const spec: string = '../web/src/components/stock-detail/InstitutionalAvwapContextPanel.tsx';
    const mod = await import(/* @vite-ignore */ spec) as { InstitutionalAvwapContextPanel: unknown };
    const html = renderToStaticMarkup(createElement(mod.InstitutionalAvwapContextPanel, {
      activeTimeframe: '1D', context: {
        role: 'INSTITUTIONAL_CONTEXT_ONLY', bounceConfluenceScore: 72, breakoutConfluenceScore: 44,
        netGexNormalizedG: 0.48, gammaRegime: 'POSITIVE_GAMMA', volRegime: 'MID_VOL',
        meanReversionContextActive: true, alignedLevels: [], hazardFlags: [], flags: [], anchors: [],
      },
    }));
    expect(html).toContain('Índice Espacial (0–100, No Calibrado)');
  });
});
