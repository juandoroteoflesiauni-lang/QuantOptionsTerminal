import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import {
  V22_PRODUCTION_2026_11_24,
  type V22PromotedBundleDto as CoreBundle,
  type V22PromotedDto as CoreDto,
} from '../src/core/volatility/index.js';
import type { V22PromotedBundleDto, V22PromotedDto } from '../web/src/data/liveTypes.js';
import { buildV22ChartOverlay, buildV22PromotedViewModel } from '../web/src/components/stock-detail/v22PromotedViewModel.js';
import { PanoramicBandsPrimitive } from '../web/src/components/stock-detail/PanoramicBandsPrimitive.js';

interface Forecast {
  readonly dailyVarianceForecast: number;
  readonly annualizedVol: number;
  readonly horizonSigma: number;
  readonly bgk: number;
  readonly gauss: V22PromotedDto['gauss_quantiles'];
}

type CaseExpectation = Pick<CoreBundle, 'status' | 'reasonCode' | 'symbolLogVarLevel' | 'regimeLabel' | 'vintageKey'>
  & { readonly stalenessFlag: boolean; readonly sampleQualityBadge: string };

interface Reference {
  readonly cases: {
    readonly staleFlag: { readonly expected: CaseExpectation };
    readonly byma: { readonly expected: CaseExpectation };
    readonly short: { readonly expected: CaseExpectation };
    readonly abstain: { readonly expected: CaseExpectation };
    readonly missingOrats: { readonly expected: CaseExpectation };
  };
  readonly quantiles: readonly number[];
  readonly postCalibration: {
    readonly asOfUtc: number;
    readonly level: number;
    readonly regimeLabel: CoreBundle['regimeLabel'];
    readonly knownStatus: CoreBundle['status'];
    readonly unsupportedStatus: CoreBundle['status'];
    readonly unsupportedReason: string;
    readonly forecasts: Readonly<Record<2 | 5, Forecast>>;
    readonly regimes: readonly {
      readonly expectedRegime: CoreBundle['regimeLabel'];
      readonly forecasts: Readonly<Record<2 | 5, Forecast>>;
    }[];
  };
}

const reference = JSON.parse(readFileSync(
  new URL('../fixtures/v22_runtime_bridge_reference.json', import.meta.url), 'utf8',
)) as Reference;
const post = reference.postCalibration;
const valid: CaseExpectation = {
  status: post.knownStatus, reasonCode: 'OK', symbolLogVarLevel: post.level, regimeLabel: post.regimeLabel,
  vintageKey: 'V22_PRODUCTION_2026_11_24', stalenessFlag: false, sampleQualityBadge: 'VALID',
};
const unsupported: CaseExpectation = {
  ...valid, status: post.unsupportedStatus, reasonCode: post.unsupportedReason, regimeLabel: 'UNAVAILABLE',
  symbolLogVarLevel: null, stalenessFlag: true, sampleQualityBadge: 'NOT_SUPPORTED',
};
const labels = ['p05', 'p10', 'p25', 'p50', 'p75', 'p90', 'p95'];

function bundle(expected: CaseExpectation, forecasts?: Readonly<Record<2 | 5, Forecast>>): V22PromotedBundleDto {
  const horizon = (steps: 2 | 5): V22PromotedDto => {
    const forecast = forecasts?.[steps];
    const model = V22_PRODUCTION_2026_11_24[steps];
    const gauss = forecast?.gauss ?? reference.quantiles.map(probability => ({
      probability, log_return: null, price: null,
    }));
    const lower = gauss[0]?.price;
    const upper = gauss.at(-1)?.price;
    const band = typeof lower === 'number' && typeof upper === 'number'
      ? Object.freeze([lower, upper] as const) : null;
    return Object.freeze({
      value: forecast?.dailyVarianceForecast ?? null,
      uncertainty_band: band,
      gauss_quantiles: Object.freeze(gauss.map(point => Object.freeze({ ...point }))),
      bgk_zero_eod_p_touch: forecast?.bgk ?? null,
      regime_label: expected.regimeLabel,
      as_of_utc: post.asOfUtc,
      pit_lag_policy: 'NEXT_SESSION_OPEN_T_LAG1',
      staleness_flag: expected.stalenessFlag,
      sample_quality_badge: expected.sampleQualityBadge,
      model_version: model.modelVersion,
      governance: Object.freeze({
        stage: 'PROMOTED_SEALED_HOLDOUT', reportSha256: model.reportSha256, manifestSha256: model.manifestSha256,
      }),
    });
  };
  return Object.freeze({
    h2: horizon(2), h5: horizon(5), symbolLogVarLevel: expected.symbolLogVarLevel,
    status: expected.status, reasonCode: expected.reasonCode, regimeLabel: expected.regimeLabel,
    vintageKey: expected.vintageKey, universe: expected.reasonCode === 'BYMA_LITE' ? 'BYMA_LITE' : 'US_INDEX',
    asOfUtc: post.asOfUtc, bgkBarrierSigmaMultiplier: 1.0,
  });
}

const pct = (value: number): string => (value * 100).toFixed(2) + '%';

function expectMissing(h: ReturnType<typeof buildV22PromotedViewModel>['h2']): void {
  expect(h).toMatchObject({ annualizedVol: '—', horizonSigma: '—', gaussBand: '—', bgkTouch: '—' });
  expect(h.gaussQuantiles).toEqual(labels.map(label => ({ label, logReturn: '—', price: '—' })));
}

describe('v2-2 promoted volatility view model', () => {
  it('mirrors the core DTOs and formats both horizons from the frozen oracle without mutating the snapshot', () => {
    expectTypeOf<V22PromotedBundleDto>().toEqualTypeOf<CoreBundle>();
    expectTypeOf<V22PromotedDto>().toEqualTypeOf<CoreDto>();
    const snapshot = bundle(valid, post.forecasts);
    const before = JSON.stringify(snapshot);
    const vm = buildV22PromotedViewModel(snapshot);
    for (const [h, steps] of [[vm.h2, 2], [vm.h5, 5]] as const) {
      const expected = post.forecasts[steps];
      expect(h.annualizedVol).toBe(pct(expected.annualizedVol));
      expect(h.horizonSigma).toBe(pct(expected.horizonSigma));
      expect(h.bgkTouch).toBe(pct(expected.bgk));
      const low = expected.gauss[0]?.price;
      const high = expected.gauss.at(-1)?.price;
      if (typeof low !== 'number' || typeof high !== 'number') throw new Error('Missing GAUSS reference band');
      expect(h.gaussBand).toBe(low.toFixed(2) + ' — ' + high.toFixed(2));
      expect(h.gaussQuantiles).toEqual(expected.gauss.map((q, i) => ({
        label: labels[i], logReturn: q.log_return === null ? '—' : pct(q.log_return),
        price: q.price?.toFixed(2) ?? '—',
      })));
      expect(h).toMatchObject({
        modelVersion: snapshot.h2.model_version, stalenessFlag: false, sampleQualityBadge: 'VALID',
        pitLagPolicy: 'NEXT_SESSION_OPEN_T_LAG1', asOfUtc: String(post.asOfUtc),
      });
    }
    expect(JSON.stringify(snapshot)).toBe(before);
  });

  it('preserves all five regime labels and assigns their tones', () => {
    expect(post.regimes.map(test => {
      const vm = buildV22PromotedViewModel(bundle({ ...valid, regimeLabel: test.expectedRegime }, test.forecasts));
      return [vm.regime, vm.regimeTone];
    })).toEqual([
      ['ELEVATED_VRP', 'positive'], ['NEUTRAL_VRP', 'neutral'], ['COMPRESSED_VRP', 'warning'],
      ['STRESS_INVERTED', 'danger'], ['UNAVAILABLE', 'muted'],
    ]);
  });

  it.each([
    [reference.cases.staleFlag.expected, 'desactualizado'],
    [reference.cases.byma.expected, 'BYMA Lite'],
    [unsupported, 'nivel de varianza'],
    [reference.cases.short.expected, 'Historial RTH insuficiente'],
    [reference.cases.abstain.expected, 'primera añada'],
    [reference.cases.missingOrats.expected, 'Faltan features'],
  ] as const)('explains the unavailable metrics for $reasonCode', (expected, message) => {
    const vm = buildV22PromotedViewModel(bundle(expected));
    expect(vm).toMatchObject({
      status: expected.status, reasonCode: expected.reasonCode, stalenessFlag: expected.stalenessFlag,
    });
    expect(vm.reasonLabel).toContain(message);
    expectMissing(vm.h2);
    expectMissing(vm.h5);
  });

  it.each([null, undefined])('uses dashes when the snapshot is %s', snapshot => {
    const vm = buildV22PromotedViewModel(snapshot);
    expect(vm.status).toBe('UNAVAILABLE');
    expectMissing(vm.h2);
    expectMissing(vm.h5);
    expect(vm.h2).toMatchObject({ modelVersion: '—', pitLagPolicy: '—', sampleQualityBadge: '—', asOfUtc: '—' });
  });

  it.each([null, NaN, Infinity, -Infinity, 0, -1])('rejects invalid variance (%s) and nonfinite provider values', value => {
    const snapshot = bundle(valid, post.forecasts);
    const invalid = Object.freeze({
      ...snapshot.h2, value, bgk_zero_eod_p_touch: Infinity, as_of_utc: NaN,
      uncertainty_band: Object.freeze([1, Infinity] as const),
      gauss_quantiles: Object.freeze([{ probability: 0.05, log_return: NaN, price: Infinity }]),
    });
    const vm = buildV22PromotedViewModel(Object.freeze({ ...snapshot, h2: invalid, h5: invalid }));
    expectMissing(vm.h2);
    expectMissing(vm.h5);
    expect(vm.h2.asOfUtc).toBe('—');
    expect(JSON.stringify(vm)).not.toMatch(/\b(?:NaN|Infinity)\b/);
  });
});

describe('v2-2 chart projection view model', () => {
  // Python Decimal.exp (50 digits) from the fixture's independent p50 and horizonSigma.
  const barriers = { 2: 104.74808121662778, 5: 108.66497245057434 };

  it.each([[2, '2D'], [5, '5D']] as const)('projects the Python reference for %iD', (horizon, mode) => {
    const snapshot = bundle(valid, post.forecasts);
    const overlay = buildV22ChartOverlay(snapshot, mode);
    if (overlay === null) throw new Error('Missing projection');
    const forecast = post.forecasts[horizon];
    expect(overlay.horizon).toBe(horizon);
    expect(overlay.quantiles).toEqual(forecast.gauss.map((q, i) => ({ label: labels[i], price: q.price })));
    expect(overlay.annualizedVol).toBeCloseTo(forecast.annualizedVol, 9);
    expect(overlay.horizonSigma).toBeCloseTo(forecast.horizonSigma, 9);
    expect(overlay.pTouch).toBeCloseTo(forecast.bgk, 9);
    expect(overlay.barrierPrice).toBeCloseTo(barriers[horizon], 9);
  });

  it('uses the snapshot multiplier and preserves the frozen regimes and metadata', () => {
    const stale = reference.cases.staleFlag.expected;
    const overlays = post.regimes.map(test => buildV22ChartOverlay(
      bundle({ ...stale, regimeLabel: test.expectedRegime }, test.forecasts), '5D',
    ));
    expect(overlays.map(overlay => [overlay?.regime, overlay?.regimeTone, overlay?.regimeColor])).toEqual([
      ['ELEVATED_VRP', 'positive', '#2EDC7E'],
      ['NEUTRAL_VRP', 'neutral', '#93C5FD'],
      ['COMPRESSED_VRP', 'warning', '#F5B544'],
      ['STRESS_INVERTED', 'danger', '#FF5468'],
      ['UNAVAILABLE', 'muted', '#9CA3AF'],
    ]);
    for (const overlay of overlays) {
      expect(overlay).toMatchObject({
        status: stale.status, stalenessFlag: true, reasonLabel: 'El historial de ORATS está desactualizado.',
      });
    }
    const snapshot = Object.freeze({
      ...bundle(valid, post.forecasts),
      bgkBarrierSigmaMultiplier: 2 as V22PromotedBundleDto['bgkBarrierSigmaMultiplier'],
    });
    expect(buildV22ChartOverlay(snapshot, '2D')?.barrierPrice).toBeCloseTo(109.7216051856525, 9);
  });

  it('hides OFF and unavailable prices without borrowing from the other horizon', () => {
    const snapshot = bundle(valid, post.forecasts);
    expect(buildV22ChartOverlay(snapshot, 'OFF')).toBeNull();
    expect(buildV22ChartOverlay(null, '2D')).toBeNull();
    expect(buildV22ChartOverlay(undefined, '5D')).toBeNull();
    const mixed = Object.freeze({ ...snapshot, h2: bundle(unsupported).h2 });
    expect(buildV22ChartOverlay(mixed, '2D')).toBeNull();
    expect(buildV22ChartOverlay(mixed, '5D')?.barrierPrice).toBeCloseTo(barriers[5], 9);
  });

  it('preserves partial quantiles and rejects missing p50 and nonfinite metrics', () => {
    const snapshot = bundle(valid, post.forecasts);
    const h2 = Object.freeze({
      ...snapshot.h2, value: NaN, bgk_zero_eod_p_touch: Infinity,
      gauss_quantiles: Object.freeze([
        { probability: 0.05, log_return: NaN, price: Infinity },
        { probability: 0.10, log_return: NaN, price: 0 },
        { probability: 0.25, log_return: NaN, price: -1 },
        { probability: 0.75, log_return: NaN, price: NaN },
        { probability: 0.95, log_return: NaN, price: 110 },
      ]),
    });
    expect(buildV22ChartOverlay(Object.freeze({ ...snapshot, h2 }), '2D')).toMatchObject({
      quantiles: labels.map(label => ({ label, price: label === 'p95' ? 110 : null })),
      annualizedVol: null, horizonSigma: null, barrierPrice: null, pTouch: null,
    });
    const finiteVariance = Object.freeze({ ...h2, value: snapshot.h2.value });
    expect(buildV22ChartOverlay({ ...snapshot, h2: finiteVariance }, '2D')).toMatchObject({
      horizonSigma: post.forecasts[2].horizonSigma, barrierPrice: null,
    });
  });

  it.each([NaN, Infinity, -1, 0, Number.MAX_VALUE])('omits the barrier when multiplier %s is unusable', multiplier => {
    const snapshot = {
      ...bundle(valid, post.forecasts),
      bgkBarrierSigmaMultiplier: multiplier as V22PromotedBundleDto['bgkBarrierSigmaMultiplier'],
    };
    expect(buildV22ChartOverlay(snapshot, '2D')?.barrierPrice).toBeNull();
  });

  it.each([[-0.01, null], [0, 0], [1, 1], [1.01, null]] as const)('validates the BGK probability %s independently', (pTouch, expected) => {
    const snapshot = bundle(valid, post.forecasts);
    const h2 = { ...snapshot.h2, bgk_zero_eod_p_touch: pTouch };
    const overlay = buildV22ChartOverlay({ ...snapshot, h2 }, '2D');
    expect(overlay?.pTouch).toBe(expected);
    expect(overlay?.barrierPrice).toBeCloseTo(barriers[2], 9);
  });
});

function attachProjection(priceToCoordinate: (price: number) => number | null) {
  const primitive = new PanoramicBandsPrimitive();
  const requestUpdate = vi.fn();
  primitive.attached({
    chart: {}, series: { priceToCoordinate }, requestUpdate,
  } as unknown as Parameters<PanoramicBandsPrimitive['attached']>[0]);
  const context = {
    beginPath: vi.fn(), save: vi.fn(), restore: vi.fn(), stroke: vi.fn(),
    fillRect: vi.fn<(x: number, y: number, width: number, height: number) => void>(),
    fillText: vi.fn<(text: string, x: number, y: number, maxWidth: number) => void>(),
    moveTo: vi.fn<(x: number, y: number) => void>(),
    lineTo: vi.fn<(x: number, y: number) => void>(),
    measureText: (text: string) => ({ width: text.length * 6 }),
    setLineDash: vi.fn(),
  };
  const draw = (width = 800, height = 160) => {
    const renderer = primitive.paneViews()[0]?.renderer();
    if (renderer == null) return;
    type Target = Parameters<typeof renderer.draw>[0];
    renderer.draw({
      useMediaCoordinateSpace: (fn: (scope: { context: unknown; mediaSize: { width: number; height: number } }) => void) => {
        fn({ context, mediaSize: { width, height } });
      },
    } as unknown as Target);
  };
  return { primitive, context, draw, requestUpdate };
}

describe('v2-2 projection on PanoramicBandsPrimitive', () => {
  it('draws right-margin bands, all eight in-range horizontal levels without diagonals, and zero autoscale contribution', () => {
    const width = 900;
    const height = 280;
    const { primitive, context, draw, requestUpdate } = attachProjection(price => 165 - (price - 100) * 14);
    const snapshot = bundle(valid, post.forecasts);
    const overlay = buildV22ChartOverlay(snapshot, '2D');
    expect(primitive.autoscaleInfo()).toBeNull();
    expect(primitive.paneViews()).toHaveLength(0);
    primitive.patchState({ v22Overlay: overlay });
    expect(primitive.autoscaleInfo()).toBeNull();
    expect(primitive.paneViews()).toHaveLength(1);
    draw(width, height);

    const text = context.fillText.mock.calls.map(([label]) => label);
    for (const [i, q] of post.forecasts[2].gauss.entries()) {
      const label = labels[i];
      if (label === undefined || q.price === null) throw new Error('Missing GAUSS reference price');
      expect(text).toContain(`${label} $${q.price.toFixed(2)}`);
    }
    expect(text).toContain(`v2-2 2D +1σ BGK ${pct(post.forecasts[2].bgk)} ($104.75)`);
    expect(text).toContain(
      `v2-2 2D · VRP v2 · ELEVATED_VRP · Vol ${pct(post.forecasts[2].annualizedVol)} / σ ${pct(post.forecasts[2].horizonSigma)}`,
    );
    expect(context.setLineDash).toHaveBeenCalledWith([1, 3]);
    expect(context.setLineDash).toHaveBeenCalledWith([6, 3]);

    // Every stroked segment must be strictly horizontal (no diagonal spider-web lines).
    expect(context.moveTo.mock.calls.length).toBe(8);
    expect(context.lineTo.mock.calls.length).toBe(8);
    for (let i = 0; i < context.moveTo.mock.calls.length; i += 1) {
      const [x1, y1] = context.moveTo.mock.calls[i] ?? [];
      const [x2, y2] = context.lineTo.mock.calls[i] ?? [];
      expect(y1).toBe(y2);
      expect(x1).toBeGreaterThan(width / 2);
      expect(x2).toBeLessThan(width);
    }

    // Both probability bands sit in the slim right-margin corridor (<= 84 px wide) and never span full height.
    const bandRects = context.fillRect.mock.calls.filter(([, , w, h]) => w >= 18 && w <= 84 && h > 17);
    expect(bandRects).toHaveLength(2);
    for (const [x, y, w, h] of bandRects) {
      expect(x).toBeGreaterThan(width * 0.8);
      expect(y).toBeGreaterThan(0);
      expect(h).toBeLessThan(height);
      expect(x + w).toBeLessThanOrEqual(width);
    }

    // Header pill renders first at top-right below y=24; the 8 visible level pills stack cleanly below without overlap.
    const levelCalls = context.fillText.mock.calls.slice(1);
    expect(levelCalls).toHaveLength(8);
    const baselines = levelCalls.map(([, x, y, maxWidth]) => {
      expect(x).toBeGreaterThan(width / 2);
      expect(x + maxWidth).toBeLessThanOrEqual(width);
      return y;
    });
    for (const [i, y] of baselines.entries()) {
      expect(y).toBeGreaterThanOrEqual(54);
      expect(y).toBeLessThan(height);
      if (i > 0) expect(y - (baselines[i - 1] ?? NaN)).toBeGreaterThanOrEqual(15);
    }

    primitive.patchState({ v22Overlay: buildV22ChartOverlay(snapshot, '5D') });
    context.fillText.mockClear();
    draw(width, height);
    expect(context.fillText.mock.calls.some(([label]) => label.startsWith('v2-2 5D ·'))).toBe(true);
    expect(primitive.autoscaleInfo()).toBeNull();
    primitive.patchState({ v22Overlay: null });
    expect(primitive.paneViews()).toHaveLength(0);
    expect(primitive.autoscaleInfo()).toBeNull();
    expect(requestUpdate).toHaveBeenCalledTimes(3);
  });

  it('avoids full-height curtains and diagonal lines on tight intraday zooms, collapsing off-screen levels into ↑/↓ chips', () => {
    const width = 340;
    const height = 220;
    const { primitive, context, draw } = attachProjection(price => {
      if (price < 98.5) return height + 40;
      if (price > 101.5) return -35;
      return 110 - (price - 100) * 30;
    });
    const snapshot = bundle(valid, post.forecasts);
    primitive.patchState({ v22Overlay: buildV22ChartOverlay(snapshot, '2D') });
    draw(width, height);

    // No wide full-height curtain rectangle over candles (only <= 4px vertical range spine may span full height).
    const fullHeightWideCurtains = context.fillRect.mock.calls.filter(([, y, w, h]) => y === 0 && h === height && w > 4);
    expect(fullHeightWideCurtains).toHaveLength(0);

    // Only in-view levels draw strictly horizontal guide rays inside the compact right lane (leaving left >60% open).
    expect(context.moveTo.mock.calls.length).toBeGreaterThanOrEqual(1);
    for (let i = 0; i < context.moveTo.mock.calls.length; i += 1) {
      const [x1, y1] = context.moveTo.mock.calls[i] ?? [];
      const [x2, y2] = context.lineTo.mock.calls[i] ?? [];
      expect(y1).toBe(y2);
      expect(y1).toBeGreaterThanOrEqual(0);
      expect(y1).toBeLessThanOrEqual(height);
      expect(x1).toBeGreaterThan(width * 0.6);
      expect(x2).toBeLessThanOrEqual(width);
    }

    // Off-screen levels above and below collapse to at most one compact ↑ chip and one ↓ chip, while p50 remains visible.
    const text = context.fillText.mock.calls.map(([label]) => label);
    expect(text.filter(label => label.startsWith('↑ '))).toHaveLength(1);
    expect(text.filter(label => label.startsWith('↓ '))).toHaveLength(1);
    expect(text.some(label => label.startsWith('↑ ') && label.includes('$104.75'))).toBe(true);
    expect(text.some(label => label.startsWith('p50 $'))).toBe(true);
    expect(text.filter(label => /^p(?:05|10|25|75|90|95) \$/.test(label))).toHaveLength(0);
    for (const [, x, y, maxWidth] of context.fillText.mock.calls) {
      expect(x).toBeGreaterThanOrEqual(6);
      expect(x + maxWidth).toBeLessThanOrEqual(width);
      expect(y).toBeGreaterThanOrEqual(24);
      expect(y).toBeLessThan(height);
    }
  });

  it('skips nonfinite coordinates and keeps a valid barrier with an honest missing probability', () => {
    const { primitive, context, draw } = attachProjection(price => price < 99 ? NaN : 96);
    const snapshot = bundle(valid, post.forecasts);
    const h2 = { ...snapshot.h2, bgk_zero_eod_p_touch: NaN };
    primitive.patchState({ v22Overlay: buildV22ChartOverlay({ ...snapshot, h2 }, '2D') });
    draw(900, 240);
    const text = context.fillText.mock.calls.map(([label]) => label);
    expect(text).toContain('v2-2 2D +1σ BGK — ($104.75)');
    expect(text.some(label => label.includes('p05'))).toBe(false);
    expect(text.join(' ')).not.toMatch(/\b(?:NaN|Infinity)\b/);
    for (const args of [...context.fillRect.mock.calls, ...context.moveTo.mock.calls, ...context.lineTo.mock.calls]) {
      expect(args.every(Number.isFinite)).toBe(true);
    }
    context.fillText.mockClear();
    draw(NaN);
    draw(800, Infinity);
    expect(context.fillText).not.toHaveBeenCalled();
  });
});

const webRequire = createRequire(new URL('../web/package.json', import.meta.url));
const react = webRequire('react') as { createElement(type: unknown, props: Record<string, unknown>): unknown };
const server = webRequire('react-dom/server') as { renderToStaticMarkup(element: unknown): string };
const panelSpec = '../web/src/components/stock-detail/V22PromotedVolatilityPanel.tsx';

async function renderPanel(snapshot: V22PromotedBundleDto | null): Promise<string> {
  const panel = (await import(/* @vite-ignore */ panelSpec)) as { readonly V22PromotedVolatilityPanel: unknown };
  return server.renderToStaticMarkup(react.createElement(panel.V22PromotedVolatilityPanel, { snapshot, compact: true }));
}

describe('v2-2 promoted volatility panel SSR', () => {
  it('renders both horizons, the full GAUSS tables, governance and BGK', async () => {
    const html = await renderPanel(bundle(valid, post.forecasts));
    expect(html).toContain('data-qot-panel="v22-promoted-volatility"');
    expect(html).toContain('data-qot-v22-status="VALID"');
    expect(html).toContain('data-qot-v22-regime="ELEVATED_VRP"');
    expect(html).toContain('data-qot-v22-governance="PROMOTED_SEALED_HOLDOUT"');
    expect(html).toContain('Volatilidad Promovida v2-2');
    expect(html).toContain('BGK_ZERO EOD P(touch +1σ)');
    expect(html).toContain('GAUSS 2D');
    expect(html).toContain('GAUSS 5D');
    expect(html).toContain('NEXT_SESSION_OPEN_T_LAG1');
    for (const label of labels) expect(html.match(new RegExp('>' + label + '</th>', 'g'))).toHaveLength(2);
    expect(html).not.toMatch(/\b(?:NaN|Infinity)\b/);
  });

  it.each([null, bundle(unsupported)])('renders honest dashes for an unavailable snapshot', async snapshot => {
    const html = await renderPanel(snapshot);
    expect(html).toContain('data-qot-v22-status="' + (snapshot?.status ?? 'UNAVAILABLE') + '"');
    expect(html).toContain('—');
    expect(html).not.toMatch(/\b(?:NaN|Infinity)\b/);
    if (snapshot !== null) expect(html).toContain('Alerta de vigencia');
  });
});
