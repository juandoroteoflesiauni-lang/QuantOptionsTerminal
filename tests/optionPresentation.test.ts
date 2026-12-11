import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { metricCatalog, type MetricKey } from '../web/src/presentation/metricCatalog.js';
import {
  buildActiveExpiryVolatilityViewModel,
  buildBymaVolatilityViewModel,
  buildOptionQuoteViewModel,
  buildOptionsExposureViewModel,
  buildOptionsFlowViewModel,
  buildOratsVolatilityViewModel,
  buildStructureRiskViewModel,
} from '../web/src/presentation/optionsViewModels.js';
import { presentMetric, type MetricEvidence, type MetricView } from '../web/src/presentation/metricViewModel.js';

type SerializedRaw = number | null | 'nan' | 'infinity' | 'overflow' | 'negative-zero' | 'undefined';
type FixtureCase = readonly [
  key: MetricKey, raw: SerializedRaw, evidence: MetricEvidence, status: MetricView['status'],
  value: number | null, text: string, sign: MetricView['sign'], currency: MetricView['currency'],
];

const fixturePath = new URL('../fixtures/option_presentation_reference.json', import.meta.url);
const bytes = readFileSync(fixturePath);
const fixture = JSON.parse(bytes.toString('utf8')) as {
  cases: FixtureCase[];
  utc: { sec: number; iso: string; expirySec: number };
  flows: { ar: { input: number; equivalent: number; display: string }; us: { input: number; display: string } };
  active: { iv: number; rv: number; spread: number };
  byma: { vrp: number; rv20: number; rv60: number; expected: [number, number, number] };
  orats: { rawIv: number; iv: number; rank: number; percentile: number };
  quotes: { bid: number; ask: number; multiplier: number; openInterest: number };
  risk: { debit: number; commission: number; loss: number; pop: number; equilibrium: number; moveAbs: number; movePct: number };
};
const special = {
  nan: Number.NaN, infinity: Number.POSITIVE_INFINITY, overflow: Number.MAX_VALUE,
  'negative-zero': -0, undefined,
} as const;

function checkValue(actual: number, expected: number | null): void {
  if (expected === null) expect(actual).toBeNaN();
  else expect(Math.abs(actual - expected)).toBeLessThanOrEqual(1e-9);
}

describe('catálogo y formateador de métricas', () => {
  it.each(fixture.cases)('%s: %s', (key, raw, metadata, status, expected, text, sign, currency) => {
    const view = presentMetric(key, typeof raw === 'string' ? special[raw] : raw, Object.freeze(metadata));
    checkValue(view.value, expected);
    expect(view).toMatchObject({ status, text, sign, currency });
    expect(view.badge).toBe(status === 'stale' ? 'STALE' : status === 'available' ? null : 'N/A');
    if (status === 'stale') {
      checkValue(view.staleValue ?? Number.NaN, fixture.orats.iv);
      expect(view.tooltip).toContain(fixture.utc.iso);
      expect(view.tooltip).toContain('timeout');
    } else {
      expect(view.staleValue).toBeNull();
    }
    if (metadata.asOfUtcSec === fixture.utc.sec * 1000) expect(view.evidence.asOfUtcSec).toBeNull();
  });

  it('genera el fixture byte por byte con Python fuera del repositorio', () => {
    const dir = mkdtempSync(join(tmpdir(), 'qot-presentation-'));
    try {
      const regenerated = join(dir, 'reference.json');
      const oracle = fileURLToPath(new URL('../tools/gen_option_presentation_fixture.py', import.meta.url));
      execFileSync('python', [oracle, regenerated]);
      expect(readFileSync(regenerated).equals(bytes)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('exige metadatos completos en todas las definiciones', () => {
    for (const definition of Object.values(metricCatalog)) {
      for (const field of ['label', 'shortLabel', 'category', 'unit', 'signConvention', 'description', 'priorityTier'] as const) {
        expect(definition[field].length).toBeGreaterThan(0);
      }
      expect(Number.isInteger(definition.decimals)).toBe(true);
    }
  });
});

describe('View-Models de opciones', () => {
  it('preserva fracciones BYMA y porcentajes de la expiración activa, incluido 0DTE', () => {
    const byma = buildBymaVolatilityViewModel({
      asOfUtcSec: fixture.utc.sec, feedStatus: 'DIFERIDO_20M', primaryLiquidExpiryCode: 'JUN',
      vrpSpread: fixture.byma.vrp, realizedVol20d: fixture.byma.rv20, realizedVol60d: fixture.byma.rv60,
    });
    checkValue(byma.spread.value, fixture.byma.expected[0]);
    checkValue(byma.rv20.value, fixture.byma.expected[1]);
    checkValue(byma.rv60.value, fixture.byma.expected[2]);
    expect(byma.spread.evidence).toMatchObject({ expiryCode: 'JUN', sourceStatus: 'DIFERIDO_20M' });
    const active = buildActiveExpiryVolatilityViewModel({
      status: 'OK', expiryCode: 'MAY', daysToExpiry: 0, ivAtmActiveExpiryPct: fixture.active.iv,
      ivSource: 'INTERPOLATED_ATM', rvReferencePct: fixture.active.rv, rvReferenceLabel: 'RV23d',
      vrpActiveExpiryPts: fixture.active.spread, ivRankActiveExpiry: 0, ivPercentileActiveExpiry: 75,
      operativeRegime: { code: 'NO_DATA', label: '—', rationale: '' },
    }, { expiryUtcSec: fixture.utc.expirySec });
    checkValue(active.ivAtm.value, fixture.active.iv);
    checkValue(active.rv.value, fixture.active.rv);
    checkValue(active.spread.value, fixture.active.spread);
    expect(active.dte.value).toBe(0);
    expect(active.rank.value).toBe(0);
    expect(active.ivAtm.evidence).toMatchObject({ expiryCode: 'MAY', expiryUtcSec: fixture.utc.expirySec, source: 'INTERPOLATED_ATM' });
  });

  it('preserva monedas, ausencia y alcance del snapshot de flujo', () => {
    const ar = buildOptionsFlowViewModel({
      orderFlowArs: {
        evaluatedPrints: 3, callBuyPremiumUsd: null, callSellPremiumUsd: null, callNetPremiumCvdUsd: null,
        putBuyPremiumUsd: null, putSellPremiumUsd: null, putNetPremiumCvdUsd: null,
        netDirectionalPremiumUsd: fixture.flows.ar.input, netDeltaShares: null, netVegaUsd: null,
      },
      netDirectionalPremiumUsdCcl: fixture.flows.ar.equivalent, volOiAnomalies: null,
    }, { market: 'AR', expiryCode: 'JUN' });
    expect(ar.netPremium.text).toBe(fixture.flows.ar.display);
    checkValue(ar.usdEquivalent?.value ?? Number.NaN, fixture.flows.ar.equivalent);
    expect(ar.usdEquivalent?.currency).toBe('USD equivalente');
    expect(ar.anomalyCount.status).toBe('missing');
    expect(ar.netPremium.evidence.expiryCode).toBe('JUN');
    const us = buildOptionsFlowViewModel({
      orderFlowArs: {
        evaluatedPrints: 3, callBuyPremiumUsd: null, callSellPremiumUsd: null, callNetPremiumCvdUsd: null,
        putBuyPremiumUsd: null, putSellPremiumUsd: null, putNetPremiumCvdUsd: null,
        netDirectionalPremiumUsd: fixture.flows.us.input, netDeltaShares: null, netVegaUsd: null,
      },
      netDirectionalPremiumUsdCcl: fixture.flows.us.input, volOiAnomalies: { evaluatedContracts: 3, anomalies: [] },
    }, { market: 'US' });
    expect(us.netPremium.text).toBe(fixture.flows.us.display);
    expect(us.usdEquivalent).toBeNull();
    expect(us.anomalyCount.value).toBe(0);
  });

  it('mantiene Vanna y Charm en moneda nativa y conserva el alcance de cada resumen', () => {
    const exposure = { netGex: 0, gammaFlipSpot: null, netVex: -1_000, netCex: 1_250 };
    const ar = buildOptionsExposureViewModel(exposure, { market: 'AR', expiryCode: 'MAY' }, { expiryCode: 'JUN' });
    const us = buildOptionsExposureViewModel(exposure, { market: 'US' }, {});
    expect(ar.gammaFlip.status).toBe('missing');
    expect(ar.netGex.evidence.expiryCode).toBe('MAY');
    expect(ar.netVex.evidence.expiryCode).toBe('JUN');
    expect(ar.netVex.text).toBe('−ARS 1,0 K delta / 1 pp IV');
    expect(us.netCex.text).toBe('+USD 1,3 K delta / día');
  });

  it('no propaga la vigencia de ORATS entre subfuentes', () => {
    const model = buildOratsVolatilityViewModel({
      symbol: 'SPY', status: 'PARTIAL', asOfUtcSec: fixture.utc.sec + 60,
      cacheState: 'STALE', stale: true, reason: 'cache',
      surface: { status: 'STALE_CACHE', source: 'ORATS_DELAYED_CORE', ticker: 'SPY',
        tradeDate: '2026-05-25', iv20d: fixture.orats.rawIv, reason: 'timeout' },
      ivRank: { status: 'OPERATIONAL', source: 'ORATS_IV_RANK', row: {
        ticker: 'SPY', tradeDate: '2026-05-26', iv: fixture.orats.rawIv, ivRank1m: 22, ivPct1m: 20,
        ivRank1y: fixture.orats.rank, ivPct1y: fixture.orats.percentile, updatedAtUtcSec: fixture.utc.sec,
      } },
    });
    expect(model.iv20).toMatchObject({ status: 'stale', staleValue: fixture.orats.iv });
    checkValue(model.rank.value, fixture.orats.rank);
    checkValue(model.percentile.value, fixture.orats.percentile);
    expect(model.rank.tooltip).toContain(fixture.utc.iso);
    expect(model.nodes.status).toBe('stale');
    expect(buildOratsVolatilityViewModel(undefined).exEarningsIv30.status).toBe('missing');
  });

  it('no multiplica BBO por contrato ni hereda la hora BBO para el OI', () => {
    const { bid, ask, multiplier, openInterest } = fixture.quotes;
    const ar = buildOptionQuoteViewModel({ market: 'AR', quote: {
      bid, ask, openInterest, contractMultiplier: multiplier, quoteSource: 'OPEN_BYMA',
      quoteAsOfUtcSec: fixture.utc.sec, expiryCode: 'MAY', expiryUtcSec: fixture.utc.expirySec,
    } });
    checkValue(ar.bid.value, bid);
    checkValue(ar.ask.value, ask);
    expect(ar.multiplier?.value).toBe(multiplier);
    expect(ar.bid.evidence).toMatchObject({
      source: 'OPEN_BYMA', contractMultiplier: multiplier, asOfUtcSec: fixture.utc.sec, expiryUtcSec: fixture.utc.expirySec,
    });
    expect(ar.openInterest.value).toBe(0);
    expect(ar.openInterest.evidence.asOfUtcSec).toBeNull();
    const us = buildOptionQuoteViewModel({ market: 'US', quote: {
      bid, ask, openInterest: null, quoteQuality: 'STALE_QUOTE',
      quoteTimestampUtcSec: fixture.utc.sec, expiryUtcSec: fixture.utc.expirySec,
    } });
    expect(us.bid).toMatchObject({ status: 'stale', currency: 'USD', staleValue: bid, badge: 'STALE' });
    expect(us.openInterest.status).toBe('missing');
    expect(us.multiplier).toBeNull();
  });

  it('preserva bruto, fricción, pérdida ilimitada y la medida ℚ', () => {
    const { debit, commission, loss, pop, equilibrium, moveAbs, movePct } = fixture.risk;
    const risk = buildStructureRiskViewModel(Object.freeze({
      netCash: -debit, totalCommission: commission, maxLoss: loss,
      maxGain: Number.NaN, unlimitedLoss: false, unlimitedGain: true, pop, popMeasure: 'RISK_NEUTRAL_Q',
      breakevens: Object.freeze([equilibrium]), expectedMoveAbs: moveAbs, expectedMovePct: movePct,
    }), 'USD', { expiryCode: 'MAY' });
    checkValue(risk.netCash.value, -debit);
    checkValue(risk.commission.value, commission);
    checkValue(risk.maxLoss.value, loss);
    expect(risk.maxGain.evidence.reason).toBe('Beneficio ilimitado');
    expect(risk.pop.evidence.source).toBe('RISK_NEUTRAL_Q');
    expect(risk.pop.text).toBe('61,5%');
    expect(risk.breakevens[0]?.value).toBe(equilibrium);
    expect(risk.expectedMove.value).toBe(moveAbs);
    expect(risk.expectedMovePct.value).toBe(movePct);
  });
});
