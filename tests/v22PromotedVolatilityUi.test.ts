import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  V22_PRODUCTION_2026_11_24,
  type V22PromotedBundleDto as CoreBundle,
  type V22PromotedDto as CoreDto,
} from '../src/core/volatility/index.js';
import type { V22PromotedBundleDto, V22PromotedDto } from '../web/src/data/liveTypes.js';
import { buildV22PromotedViewModel } from '../web/src/components/stock-detail/v22PromotedViewModel.js';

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
