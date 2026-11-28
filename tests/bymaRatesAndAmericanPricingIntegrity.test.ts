import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import fixture from '../fixtures/byma_rates_pricing_reference.json' with { type: 'json' };
import {
  buildCanonicalArsRateCurve,
  interpolateContinuousRate,
  tnaToContinuousRate,
  usdAct360ToContinuousAct365,
  usdOvernightAct360ToContinuousAct365,
  type ContinuousRateCurvePoint,
} from '../src/core/ggal/types.js';
import {
  computeIndividualOptionRepricingAmerican,
  computeIndividualOptionRepricingBsm,
  evaluateParityGap,
  type ParityGapInput,
} from '../src/core/ggal/parityGap.js';
import {
  computeBymaOptionEvalParams,
  greeksBymaAmericanBs02,
  priceBymaAmericanBs02,
} from '../src/core/ggal/volTriangle.js';
import {
  greeksAmericanFiniteDiffOrAnalytical,
  priceAmericanBjerksund2002,
  priceAmericanCrrDiscrete,
  solveImpliedVolAmerican,
  solveImpliedVolAmericanDetailed,
} from '../src/core/options/american.js';
import { priceBsm } from '../src/core/options/blackScholes.js';
import { solveImpliedVolBsm } from '../src/core/options/impliedVol.js';
import {
  ArgentinaMarketRuntime,
  computeSyntheticUsdFuturesCurve,
  type ArHttpFn,
} from '../src/server/argentinaMarketLoader.js';
import { GgalSpecialistRuntime } from '../src/server/ggalSpecialistRuntime.js';
import { MarketRuntime } from '../src/server/marketRuntime.js';

vi.mock('../src/server/envBootstrap.js', () => ({}));

function parseNumericInput(raw: number | string): number {
  if (typeof raw === 'number') {
    return raw;
  }
  if (raw === 'NaN') {
    return Number.NaN;
  }
  if (raw === 'Infinity') {
    return Number.POSITIVE_INFINITY;
  }
  if (raw === '-Infinity') {
    return Number.NEGATIVE_INFINITY;
  }
  return Number(raw);
}

function resolvePythonExecutable(): string {
  for (const candidate of process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python']) {
    try {
      const out = execFileSync(candidate, ['--version'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      if (out.includes('Python 3')) {
        return candidate;
      }
    } catch {
      // Try next candidate
    }
  }
  throw new Error('No working Python 3 interpreter found in PATH');
}

describe('P0-2 · Grupo A — Integridad matemática (ARS ACT/365, USD ACT/360, GV-08 y BS2002)', () => {
  const tol = fixture.metadata.predefinedTolerances;

  it('convierte TNA ARS ACT/365 a continua ACT/365 preservando plazo nativo y rechazando log(1 + TNA)', () => {
    for (const item of fixture.arsRates.cartesian) {
      const actual = tnaToContinuousRate(item.tnaDecimal, item.nativeTenorDays);
      expect(Math.abs(actual - item.continuousRateAct365)).toBeLessThanOrEqual(tol.ratesAbsTol);
      expect(Math.abs(actual - item.buggyLog1pTnaDiagnostic)).toBeGreaterThan(0.05);
    }
  });

  it('preserva estabilidad numérica con log1p, cero exacto, tasas negativas válidas y NaN fuera de dominio', () => {
    for (const edge of fixture.arsRates.edgeValid) {
      const actual = tnaToContinuousRate(edge.tnaDecimal, edge.nativeTenorDays);
      if (edge.tnaDecimal === 0) {
        expect(Object.is(actual, 0)).toBe(true);
      } else {
        const relErr = Math.abs(actual - edge.continuousRateAct365) / Math.abs(edge.continuousRateAct365);
        expect(relErr).toBeLessThanOrEqual(1e-12);
      }
      const grossReconstructed = Math.exp(actual * (edge.nativeTenorDays / 365));
      expect(Math.abs(grossReconstructed - edge.expectedGrossPeriodFactor)).toBeLessThanOrEqual(1e-15);
    }

    for (const inv of fixture.arsRates.invalid) {
      const actual = tnaToContinuousRate(
        parseNumericInput(inv.tnaInput),
        parseNumericInput(inv.tenorInput),
      );
      expect(Number.isNaN(actual), inv.id).toBe(true);
    }
  });

  it('convierte USD SOFR ACT/360 overnight y simple a continua ACT/365 verificando identidad de capitalización', () => {
    for (const c of fixture.usdRates.overnightValid) {
      const actual = usdOvernightAct360ToContinuousAct365(c.rateDecimalAct360);
      if (c.rateDecimalAct360 === 0) {
        expect(Object.is(actual, 0)).toBe(true);
      } else {
        expect(Math.abs(actual - c.continuousRateAct365)).toBeLessThanOrEqual(tol.ratesAbsTol);
      }
      expect(Math.abs(Math.exp(actual / 365) - c.dailyFactorAct360)).toBeLessThanOrEqual(1e-15);
      expect(Math.abs(Math.exp(actual) - c.annual365CompoundedFactor)).toBeLessThanOrEqual(1e-12);
    }

    for (const c of fixture.usdRates.simpleTenorValid) {
      const actual = usdAct360ToContinuousAct365(c.rateDecimalAct360, c.calendarDays);
      expect(Math.abs(actual - c.continuousRateAct365)).toBeLessThanOrEqual(tol.ratesAbsTol);
      expect(
        Math.abs(Math.exp(actual * (c.calendarDays / 365)) - c.horizonFactorAct360),
      ).toBeLessThanOrEqual(1e-14);
    }

    for (const inv of fixture.usdRates.invalid) {
      expect(Number.isNaN(usdOvernightAct360ToContinuousAct365(parseNumericInput(inv.rateInput))), inv.id).toBe(true);
    }
  });

  it('reproduce exactamente el Golden Test Vector GV-08 (r_c_exact, IV_BS_escrowed e IV_CRR400_Am)', () => {
    const { inputs, goldenTargets, tolerances, oracleComputed } = fixture.gv08;
    const tau = inputs.calendarDays / 365;
    const tauDiv = inputs.dividendDay / 365;

    const rC = tnaToContinuousRate(inputs.tnaDecimal, inputs.calendarDays);
    expect(Math.abs(rC - goldenTargets.r_c_exact)).toBeLessThanOrEqual(tolerances.r_c_exact);
    expect(Math.abs(rC - oracleComputed.r_c)).toBeLessThanOrEqual(1e-14);

    const pvDiv = inputs.discreteDividend * Math.exp(-rC * tauDiv);
    const spotEscrowed = inputs.S0 - pvDiv;
    expect(Math.abs(spotEscrowed - oracleComputed.spotEscrowed)).toBeLessThanOrEqual(1e-11);

    const ivBsEscrowed = solveImpliedVolBsm({
      spot: spotEscrowed,
      strike: inputs.K,
      timeToExpiry: tau,
      rate: rC,
      dividendYield: 0,
      price: inputs.marketPrice,
      contractType: 'call',
      options: { tolerance: 1e-12, maxIterations: 150 },
    });
    expect(Math.abs(ivBsEscrowed - goldenTargets.IV_BS_escrowed)).toBeLessThanOrEqual(
      tolerances.IV_BS_escrowed,
    );

    // Árbol CRR-400 construido sobre spot escrowed sin reintroducir el dividendo discreto
    const ivCrr400Am = solveImpliedVolAmerican({
      spot: spotEscrowed,
      strike: inputs.K,
      timeToExpiry: tau,
      rate: rC,
      dividendYield: 0,
      contractType: 'call',
      marketPrice: inputs.marketPrice,
      steps: inputs.crrSteps,
      tolerance: 1e-12,
      maxIterations: 150,
    });
    expect(Math.abs(ivCrr400Am - goldenTargets.IV_CRR400_Am)).toBeLessThanOrEqual(
      tolerances.IV_CRR400_Am,
    );

    const repricedCrr = priceAmericanCrrDiscrete({
      spot: spotEscrowed,
      strike: inputs.K,
      timeToExpiry: tau,
      rate: rC,
      dividendYield: 0,
      volatility: ivCrr400Am,
      contractType: 'call',
      steps: inputs.crrSteps,
    });
    expect(Math.abs(repricedCrr - inputs.marketPrice)).toBeLessThanOrEqual(1e-9);
  });

  it('valida independientemente BS2002 (precio, IV, griegas FD, cotas y monotonicidad) con tolerancias predefinidas', () => {
    for (const c of fixture.americanPricing.bs2002Validation) {
      const contractType = c.contractType === 'call' ? 'call' : 'put';
      const tsPrice = priceAmericanBjerksund2002({
        spot: c.spot,
        strike: c.strike,
        timeToExpiry: c.timeToExpiry,
        rate: c.rate,
        dividendYield: c.dividendYield,
        volatility: c.volatility,
        contractType,
      });
      const priceAllowed = Math.max(
        tol.bs2002PriceAbsFloorTol,
        tol.bs2002PriceRelTol * Math.max(1, c.americanBs2002Price),
      );
      expect(Math.abs(tsPrice - c.americanBs2002Price), c.id).toBeLessThanOrEqual(priceAllowed);
      expect(tsPrice).toBeGreaterThanOrEqual(c.europeanBsPrice - 1e-12);
      expect(tsPrice).toBeGreaterThanOrEqual(c.bounds.lower - 1e-12);
      expect(tsPrice).toBeLessThanOrEqual(c.bounds.upper + 1e-12);

      const pLowVol = priceAmericanBjerksund2002({
        spot: c.spot,
        strike: c.strike,
        timeToExpiry: c.timeToExpiry,
        rate: c.rate,
        dividendYield: c.dividendYield,
        volatility: c.volatility * 0.8,
        contractType,
      });
      const pHighVol = priceAmericanBjerksund2002({
        spot: c.spot,
        strike: c.strike,
        timeToExpiry: c.timeToExpiry,
        rate: c.rate,
        dividendYield: c.dividendYield,
        volatility: c.volatility * 1.2,
        contractType,
      });
      expect(pLowVol).toBeLessThanOrEqual(tsPrice + 1e-12);
      expect(pHighVol).toBeGreaterThanOrEqual(tsPrice - 1e-12);

      const tsIv = solveImpliedVolAmerican({
        spot: c.spot,
        strike: c.strike,
        timeToExpiry: c.timeToExpiry,
        rate: c.rate,
        dividendYield: c.dividendYield,
        contractType,
        marketPrice: c.americanBs2002Price,
        tolerance: 1e-12,
      });
      expect(Math.abs(tsIv - c.invertedIvBs2002), `${c.id} iv`).toBeLessThanOrEqual(tol.bs2002IvAbsTol);

      const g = greeksAmericanFiniteDiffOrAnalytical(
        {
          spot: c.spot,
          strike: c.strike,
          timeToExpiry: c.timeToExpiry,
          rate: c.rate,
          dividendYield: c.dividendYield,
          volatility: c.volatility,
          contractType,
        },
        { adaptiveSpotStep: false, deepAsymptotic: false },
      );
      expect(Math.abs(g.delta - c.deltaFd)).toBeLessThanOrEqual(
        Math.max(1e-6, tol.bs2002GreeksFdRelTol * Math.abs(c.deltaFd)),
      );
      expect(Math.abs(g.gamma - c.gammaFd)).toBeLessThanOrEqual(
        Math.max(1e-8, tol.bs2002GreeksFdRelTol * Math.max(1e-4, Math.abs(c.gammaFd))),
      );
    }
  });
});

describe('P0-2 · Grupo B — Integridad de curva ARS, plazos nativos, fallbacks y futuros sintéticos CIP', () => {
  it('respeta plazo nativo != tenor de destino en buildArsRateCurveAndBenchmarks, reconstruye options.rateTna y preserva cero genuino', () => {
    for (const sc of fixture.benchmarkFallbacks) {
      const res = buildCanonicalArsRateCurve(sc.inputs);
      if ('curveLength' in sc.expected && sc.expected.curveLength === 0) {
        expect(res.rateCurveArs).toHaveLength(0);
        const interp = interpolateContinuousRate(res.rateCurveArs, 30);
        expect(Number.isNaN(interp)).toBe(true);
        continue;
      }
      if ('node1d' in sc.expected) {
        const pt1 = res.rateCurveArs.find((p) => p.days === 1);
        expect(pt1, `${sc.id} node 1d`).toBeDefined();
        expect(res.node1dCandidate?.nativeTenorDays, `${sc.id} 1d nativeTenorDays`).toBe(
          sc.expected.node1d.nativeTenorDays,
        );
        expect(res.node1dCandidate?.isFallback, `${sc.id} 1d isFallback`).toBe(
          sc.expected.node1d.isFallback,
        );
        expect(
          Math.abs((pt1?.continuousRateAnnual ?? Number.NaN) - sc.expected.node1d.continuousRateAnnual),
        ).toBeLessThanOrEqual(1e-12);
        if ('forbiddenWrong1dConversion' in sc.expected) {
          expect(
            Math.abs((pt1?.continuousRateAnnual ?? Number.NaN) - sc.expected.forbiddenWrong1dConversion),
          ).toBeGreaterThan(1e-4);
        }
        if ('forbiddenPollutedTeaRate' in sc.expected) {
          expect(
            Math.abs((pt1?.continuousRateAnnual ?? Number.NaN) - sc.expected.forbiddenPollutedTeaRate),
          ).toBeGreaterThan(1e-2);
        }
      }
      if ('node60d' in sc.expected) {
        const pt60 = res.rateCurveArs.find((p) => p.days === 60);
        expect(pt60, `${sc.id} node 60d`).toBeDefined();
        expect(res.node60dCandidate?.nativeTenorDays, `${sc.id} 60d nativeTenorDays`).toBe(
          sc.expected.node60d.nativeTenorDays,
        );
        expect(
          Math.abs((pt60?.continuousRateAnnual ?? Number.NaN) - sc.expected.node60d.continuousRateAnnual),
        ).toBeLessThanOrEqual(1e-12);
        if ('forbiddenWrong60dConversion' in sc.expected) {
          expect(
            Math.abs((pt60?.continuousRateAnnual ?? Number.NaN) - sc.expected.forbiddenWrong60dConversion),
          ).toBeGreaterThan(1e-4);
        }
      }
    }
  });

  it('calcula futuros sintéticos USD por CIP con r_ARS ACT/365 por plazo nativo y r_USD SOFR ACT/360->ACT/365, admitiendo tasa 0 válida', () => {
    const fixedNow = Date.UTC(2026, 10, 14, 18, 0, 0) / 1_000;
    for (const cip of fixture.americanPricing.syntheticUsdFuturesCip) {
      const curve = computeSyntheticUsdFuturesCurve({
        nowSec: fixedNow,
        a3500: cip.spotA3500,
        arsRateTnaPct: cip.arsRateTnaPct,
        arsRateSource: cip.arsRateSource,
        usdRatePct: cip.usdRatePct,
        usdRateSource: cip.usdRateSource,
        ccl: 1180,
      });
      expect(curve.length, cip.id).toBe(6);
      for (const row of curve) {
        const expectedFwd =
          cip.spotA3500 *
          Math.exp((cip.rArsContinuousAct365 - cip.rUsdContinuousAct365) * (row.days / 365));
        expect(Math.abs(row.forwardPrice - expectedFwd), `${cip.id} ${row.contract}`).toBeLessThanOrEqual(
          1e-9,
        );
      }
    }

    expect(
      computeSyntheticUsdFuturesCurve({
        nowSec: fixedNow,
        a3500: 1005.5,
        arsRateTnaPct: null,
        arsRateSource: 'BCRA TAMAR',
        usdRatePct: 4.5,
        usdRateSource: 'NY Fed SOFR',
        ccl: 1180,
      }),
    ).toEqual([]);
  });

  it('convierte options.continuousRate en ArgentinaMarketRuntime con ACT/365 nativo (nunca Math.log(1 + TNA/100)) y conserva TNA = 0', async () => {
    const nowSec = fixture.gv08T1.inputs.asOfUtcSec;
    const makeFetch = (badlarVal: number | null): ArHttpFn => (url) => {
      const u = new URL(url);
      if (u.hostname.includes('bcra.gob.ar')) {
        const results =
          badlarVal === null
            ? []
            : [{ idVariable: 7, descripcion: 'BADLAR TNA', valor: badlarVal, fecha: '2026-11-18' }];
        return Promise.resolve({
          ok: true,
          status: 200,
          text: JSON.stringify({ status: 200, results }),
          headers: {},
        });
      }
      if (u.hostname.includes('data912') && u.pathname === '/live/arg_stocks') {
        return Promise.resolve({
          ok: true,
          status: 200,
          text: JSON.stringify([
            { symbol: 'GGAL', c: 6000, px_bid: 5995, px_ask: 6005, prev_close: 5950, v: 100_000, date: nowSec },
          ]),
          headers: {},
        });
      }
      return Promise.resolve({ ok: true, status: 200, text: JSON.stringify([]), headers: {} });
    };

    const rt6375 = new ArgentinaMarketRuntime({
      env: {},
      nowMsFn: () => nowSec * 1_000,
      fetchFn: makeFetch(63.75),
      minData912IntervalMs: 0,
    });
    const chain6375 = await rt6375.getOptionsChain('GGAL', true);
    expect(chain6375.rateTna).toBeCloseTo(63.75, 9);
    expect(Math.abs((chain6375.continuousRate ?? Number.NaN) - fixture.gv08.goldenTargets.r_c_exact)).toBeLessThanOrEqual(
      1e-9,
    );

    const rtZero = new ArgentinaMarketRuntime({
      env: {},
      nowMsFn: () => nowSec * 1_000,
      fetchFn: makeFetch(0),
      minData912IntervalMs: 0,
    });
    const chainZero = await rtZero.getOptionsChain('GGAL', true);
    expect(chainZero.rateTna).toBe(0);
    expect(chainZero.continuousRate).toBe(0);
  });
});

describe('P0-2 · Grupo C — Integridad liquidatoria BYMA T+1 -> T+0 y GV-08-T1 sin doble descuento', () => {
  it('valida GV-08-T1 contra computeBymaOptionEvalParams sin doble descuento de spot ni doble resta de dividendos', () => {
    const { inputs, expected } = fixture.gv08T1;
    const flatCurve: readonly ContinuousRateCurvePoint[] = [
      { days: 1, continuousRateAnnual: inputs.flatContinuousRate },
      { days: 30, continuousRateAnnual: inputs.flatContinuousRate },
      { days: 60, continuousRateAnnual: inputs.flatContinuousRate },
    ];

    const evalFlat = computeBymaOptionEvalParams({
      asOfUtcSec: inputs.asOfUtcSec,
      spot24hArs: inputs.spot24hArs,
      expiryDateKey: inputs.expiryDateKey,
      expiry1530UtcSec: inputs.expiry1530UtcSec,
      deltaAr1Days: 1,
      deltaExDays: 0,
      rateCurve: flatCurve,
      dividends: [
        {
          exDivUtcSec: inputs.dividendExUtcSec,
          payDateUtcSec: inputs.dividendPayUtcSec,
          amountArs: inputs.dividendAmountArs,
        },
      ],
    });
    expect(evalFlat).not.toBeNull();
    if (evalFlat === null) return;

    expect(Math.abs(evalFlat.pvDividendsArs - expected.pvDividendsArs)).toBeLessThanOrEqual(1e-11);
    expect(Math.abs(evalFlat.adjustedSpotArs - expected.adjustedSpotArs)).toBeLessThanOrEqual(1e-11);
    expect(Math.abs(evalFlat.forwardArs - expected.flatExpirySettlement.forwardArs)).toBeLessThanOrEqual(1e-9);

    const resFlat = solveImpliedVolAmericanDetailed({
      instrumentId: 'GFGC6200DI',
      spot: evalFlat.adjustedSpotArs,
      strike: inputs.K,
      rate: evalFlat.rEff,
      dividendYield: 0,
      contractType: 'call',
      asOfUtcSec: inputs.asOfUtcSec,
      expiryUtcSec: inputs.expiry1530UtcSec,
      last: inputs.marketPrice,
      bypassStaleness: true,
    });
    expect(resFlat.modelStatus).toBe('SOLVED_AMERICAN');
    expect(
      Math.abs((resFlat.impliedVol ?? Number.NaN) - expected.flatExpirySettlement.IV_BS2002_Am_adjusted),
    ).toBeLessThanOrEqual(1e-9);
    // GV-08-T1 (spot T+1 descontado) difiere legítimamente de GV-08 (spot ya escrowed)
    expect(Math.abs((resFlat.impliedVol ?? Number.NaN) - fixture.gv08.goldenTargets.IV_BS_escrowed)).toBeGreaterThan(
      5e-3,
    );

    // Liquidación estándar BYMA con entrega T+1 al ejercicio (deltaExDays = 1)
    const evalEx1 = computeBymaOptionEvalParams({
      asOfUtcSec: inputs.asOfUtcSec,
      spot24hArs: inputs.spot24hArs,
      expiryDateKey: inputs.expiryDateKey,
      expiry1530UtcSec: inputs.expiry1530UtcSec,
      deltaAr1Days: 1,
      deltaExDays: 1,
      rateCurve: flatCurve,
      dividends: [
        {
          exDivUtcSec: inputs.dividendExUtcSec,
          payDateUtcSec: inputs.dividendPayUtcSec,
          amountArs: inputs.dividendAmountArs,
        },
      ],
    });
    expect(evalEx1).not.toBeNull();
    if (evalEx1 === null) return;
    expect(Math.abs(evalEx1.rEff - expected.bymaExerciseT1Settlement.rEff)).toBeLessThanOrEqual(1e-12);
    expect(Math.abs(evalEx1.forwardArs - expected.bymaExerciseT1Settlement.forwardArs)).toBeLessThanOrEqual(
      1e-9,
    );

    const resEx1 = solveImpliedVolAmericanDetailed({
      instrumentId: 'GFGC6200DI',
      spot: evalEx1.adjustedSpotArs,
      strike: inputs.K,
      rate: evalEx1.rEff,
      dividendYield: 0,
      contractType: 'call',
      asOfUtcSec: inputs.asOfUtcSec,
      expiryUtcSec: inputs.expiry1530UtcSec,
      last: inputs.marketPrice,
      bypassStaleness: true,
    });
    expect(resEx1.modelStatus).toBe('SOLVED_AMERICAN');
    expect(
      Math.abs((resEx1.impliedVol ?? Number.NaN) - expected.bymaExerciseT1Settlement.IV_BS2002_Am),
    ).toBeLessThanOrEqual(1e-9);
  });

  it('alinea la inversión de IV y griegas en ArgentinaMarketRuntime.getOptionsChain con computeBymaOptionEvalParams', async () => {
    const { inputs } = fixture.gv08T1;
    const flatRate = inputs.flatContinuousRate;
    const evalExpected = computeBymaOptionEvalParams({
      asOfUtcSec: inputs.asOfUtcSec,
      spot24hArs: inputs.spot24hArs,
      expiryDateKey: inputs.expiryDateKey,
      expiry1530UtcSec: inputs.expiry1530UtcSec,
      rateCurve: [{ days: 30, continuousRateAnnual: flatRate }],
    });
    expect(evalExpected).not.toBeNull();
    if (evalExpected === null) return;

    const targetIv = 0.56;
    const marketMid = priceBymaAmericanBs02(evalExpected, inputs.K, targetIv, 'call');
    const expectedGreeks = greeksBymaAmericanBs02(evalExpected, inputs.K, targetIv, 'call');

    const fetchFn: ArHttpFn = (url) => {
      const u = new URL(url);
      if (u.hostname.includes('bcra.gob.ar')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          text: JSON.stringify({
            status: 200,
            results: [{ idVariable: 7, descripcion: 'BADLAR TNA', valor: 63.75, fecha: '2026-11-18' }],
          }),
          headers: {},
        });
      }
      if (u.hostname.includes('data912') && u.pathname === '/live/arg_stocks') {
        return Promise.resolve({
          ok: true,
          status: 200,
          text: JSON.stringify([
            {
              symbol: 'GGAL',
              c: inputs.spot24hArs,
              px_bid: inputs.spot24hArs - 2,
              px_ask: inputs.spot24hArs + 2,
              prev_close: inputs.spot24hArs,
              v: 250_000,
              date: inputs.asOfUtcSec,
            },
          ]),
          headers: {},
        });
      }
      if (u.hostname.includes('data912') && u.pathname === '/live/arg_options') {
        return Promise.resolve({
          ok: true,
          status: 200,
          text: JSON.stringify([
            {
              symbol: 'GFGC6200DI',
              underlying: 'GGAL',
              px_bid: marketMid - 1,
              px_ask: marketMid + 1,
              c: marketMid,
              v: 120,
              open_interest: 500,
              expiration: inputs.expiryDateKey,
              date: inputs.asOfUtcSec,
            },
          ]),
          headers: {},
        });
      }
      return Promise.resolve({ ok: true, status: 200, text: JSON.stringify([]), headers: {} });
    };

    const rt = new ArgentinaMarketRuntime({
      env: {},
      nowMsFn: () => inputs.asOfUtcSec * 1_000,
      fetchFn,
      minData912IntervalMs: 0,
    });
    const chain = await rt.getOptionsChain('GGAL', true);
    expect(chain.settlement).toBe('T+0');
    expect(chain.exerciseCutoffArt).toBe('15:30 ART');
    const callDto = chain.expiries[0]?.calls.find((c) => c.strike === inputs.K);
    expect(callDto).toBeDefined();
    expect(callDto?.ivStatus).toBe('SOLVED_AMERICAN');
    expect(Math.abs((callDto?.iv ?? Number.NaN) - targetIv)).toBeLessThanOrEqual(1e-7);
    expect(Math.abs((callDto?.delta ?? Number.NaN) - expectedGreeks.delta)).toBeLessThanOrEqual(1e-6);
    expect(Math.abs((callDto?.gamma ?? Number.NaN) - expectedGreeks.gamma)).toBeLessThanOrEqual(1e-8);
  });
});

describe('P0-2 · Grupo D — Integridad del pricing americano, Put ITM detector y escenarios Spot/CCL', () => {
  const tol = fixture.metadata.predefinedTolerances;

  it('cumple round-trip precio -> IV -> precio y detecta regresión europea mediante Put profundamente ITM', () => {
    const deep = fixture.americanPricing.deepItmPutDetector;
    const amPrice = priceAmericanBjerksund2002({
      spot: deep.spot,
      strike: deep.strike,
      timeToExpiry: deep.timeToExpiry,
      rate: deep.rateCont,
      dividendYield: deep.dividendYield,
      volatility: deep.volatility,
      contractType: 'put',
    });
    const euPrice = priceBsm({
      spot: deep.spot,
      strike: deep.strike,
      timeToExpiry: deep.timeToExpiry,
      rate: deep.rateCont,
      dividendYield: deep.dividendYield,
      volatility: deep.volatility,
      contractType: 'put',
    });

    expect(Math.abs(amPrice - deep.americanBs2002Price)).toBeLessThanOrEqual(
      Math.max(tol.bs2002PriceAbsFloorTol, tol.bs2002PriceRelTol * deep.americanBs2002Price),
    );
    expect(amPrice - euPrice).toBeGreaterThan(150);

    const solvedIv = solveImpliedVolAmerican({
      spot: deep.spot,
      strike: deep.strike,
      timeToExpiry: deep.timeToExpiry,
      rate: deep.rateCont,
      dividendYield: deep.dividendYield,
      contractType: 'put',
      marketPrice: amPrice,
      tolerance: 1e-12,
    });
    expect(Math.abs(solvedIv - deep.volatility)).toBeLessThanOrEqual(tol.bs2002IvAbsTol);
    const reconstructed = priceAmericanBjerksund2002({
      spot: deep.spot,
      strike: deep.strike,
      timeToExpiry: deep.timeToExpiry,
      rate: deep.rateCont,
      dividendYield: deep.dividendYield,
      volatility: solvedIv,
      contractType: 'put',
    });
    expect(Math.abs(reconstructed - amPrice)).toBeLessThanOrEqual(tol.roundTripPriceAbsTol);
  });

  it('ejecuta repricing americano y griegas americanas en parityGap.ts para GFGC* y GFGV* ante variaciones de Spot y CCL', () => {
    for (const sc of fixture.americanPricing.scenarioRepricing) {
      const contractType = sc.contractType === 'call' ? 'call' : 'put';
      const out = computeIndividualOptionRepricingAmerican({
        tickerByma: sc.tickerByma,
        prevSpotArs: sc.prevSpotArs,
        projectedSpotArs: sc.projectedSpotArs,
        strikeArs: sc.strikeArs,
        contractType,
        timeToExpiryYears: sc.timeToExpiryYears,
        dtYears: sc.dtYears,
        iv: sc.iv,
        rateCont: sc.rateCont,
        prevCloseArs: sc.prevCloseArs,
      });
      const outCompat = computeIndividualOptionRepricingBsm({
        tickerByma: sc.tickerByma,
        prevSpotArs: sc.prevSpotArs,
        projectedSpotArs: sc.projectedSpotArs,
        strikeArs: sc.strikeArs,
        contractType,
        timeToExpiryYears: sc.timeToExpiryYears,
        dtYears: sc.dtYears,
        iv: sc.iv,
        rateCont: sc.rateCont,
        prevCloseArs: sc.prevCloseArs,
      });
      expect(outCompat).toEqual(out);

      const allowedPx = Math.max(
        tol.bs2002PriceAbsFloorTol,
        tol.bs2002PriceRelTol * Math.max(1, sc.expectedAmerican.fairOpenArs),
      );
      expect(Math.abs(out.fairOpenArs - sc.expectedAmerican.fairOpenArs), sc.tickerByma).toBeLessThanOrEqual(
        allowedPx,
      );
      expect(
        Math.abs((out.bsmFairPrevArs ?? Number.NaN) - sc.expectedAmerican.modelFairPrevArs),
        `${sc.tickerByma} prev`,
      ).toBeLessThanOrEqual(allowedPx);
      expect(
        Math.abs((out.bsmFairProjectedArs ?? Number.NaN) - sc.expectedAmerican.modelFairProjectedArs),
        `${sc.tickerByma} proj`,
      ).toBeLessThanOrEqual(allowedPx);
      expect(
        Math.abs((out.deltaAtClose ?? Number.NaN) - sc.expectedAmerican.deltaAtClose),
        `${sc.tickerByma} delta`,
      ).toBeLessThanOrEqual(Math.max(1e-5, tol.bs2002GreeksFdRelTol * Math.abs(sc.expectedAmerican.deltaAtClose)));
      expect(
        Math.abs((out.gammaAtClose ?? Number.NaN) - sc.expectedAmerican.gammaAtClose),
        `${sc.tickerByma} gamma`,
      ).toBeLessThanOrEqual(1e-6);

      if (contractType === 'put') {
        expect(
          Math.abs(out.fairOpenArs - sc.diagnosticEuropeanWrong.fairOpenArsWrong),
          `${sc.tickerByma} must differ from European BSM`,
        ).toBeGreaterThan(5);
      }
    }
  });
});

describe('P0-2 · Grupo E — Datos inválidos, cotas de no arbitraje, cero iteraciones y ausencia de fallbacks a cero', () => {
  it('rechaza primas fuera de cotas americanas e inputs inválidos con 0 iteraciones del solver', () => {
    const asOfUtcSec = 1795026600;
    for (const c of fixture.americanPricing.invalidAndArbitrage) {
      if (!('marketPrice' in c)) {
        continue;
      }
      const contractType = c.contractType === 'call' ? 'call' : 'put';
      const rateVal = c.rate ?? Number.NaN;
      const expiryUtcSec = asOfUtcSec + c.days * 86_400;

      const sqrtSpy = vi.spyOn(Math, 'sqrt');
      try {
        const coreIv = solveImpliedVolAmerican({
          spot: c.spot,
          strike: c.strike,
          timeToExpiry: c.days / 365,
          rate: rateVal,
          dividendYield: 0,
          contractType,
          marketPrice: c.marketPrice,
        });
        expect(Number.isNaN(coreIv), `${c.id} core NaN`).toBe(true);
        expect(sqrtSpy, `${c.id} core 0 pricer evaluations`).toHaveBeenCalledTimes(0);

        const detailed = solveImpliedVolAmericanDetailed({
          instrumentId: 'GFGV7200FE',
          spot: c.spot,
          strike: c.strike,
          rate: rateVal,
          dividendYield: 0,
          contractType,
          asOfUtcSec,
          expiryUtcSec,
          last: c.marketPrice,
          bypassStaleness: true,
        });
        expect(detailed.impliedVol, `${c.id} DTO null`).toBeNull();
        expect(detailed.modelStatus, `${c.id} status`).toBe(c.expectedStatus);
        expect(detailed.reasonCode, `${c.id} reason`).toBe(c.expectedReason);
        expect(sqrtSpy, `${c.id} detailed 0 pricer evaluations`).toHaveBeenCalledTimes(0);
      } finally {
        sqrtSpy.mockRestore();
      }
    }
  });

  it('no sustituye tasa faltante por 0 en parityGap.ts (repricing pre-open devuelve NaN en core)', () => {
    const baseInput: ParityGapInput = {
      asOfUtcSec: 1784118600,
      data912TimestampSec: 1784118596,
      massiveTimestampSec: 1784118598,
      marketMode: 'LIVE',
      byma24h: { bid: 5995, ask: 6005 },
      adr: { bid: 48.0, ask: 48.1 },
      sofrRateAnnual: 0.045,
      caucionArsRateTna: Number.NaN,
      sovereignBonds: [
        {
          ticker: 'AL30',
          ars24h: { bid: 72000, ask: 72100 },
          usdC24h: { bid: 60, ask: 60.1 },
        },
      ],
      spreadHistory: [],
      preOpen: {
        bymaPrevClose24hArs: 6000,
        adrPrev1700ArtUsd: 50.0,
        overnightDays: 1,
      },
      preOpenOptions: [
        {
          tickerByma: 'GFGV6800DI',
          prevCloseArs: 910,
          delta: Number.NaN,
          gamma: Number.NaN,
          vega: Number.NaN,
          theta: Number.NaN,
          strikeArs: 6800,
          contractType: 'put',
          timeToExpiryYears: 45 / 365,
          iv: 0.55,
          // rateCont omitido deliberadamente: nunca debe sustituirse por 0
        },
      ],
    };

    const out = evaluateParityGap(baseInput);
    expect(out.preOpenOptionRepricing).toHaveLength(1);
    expect(Number.isNaN(out.preOpenOptionRepricing[0]?.fairOpenArs ?? 0)).toBe(true);
    expect(Number.isNaN(out.preOpenOptionRepricing[0]?.deltaRepricePct ?? 0)).toBe(true);
  });

  it('degrada limpiamente smile, cono y estructuras a null/NO_DATA cuando falta la tasa ARS sin inventar rateForSmile = 0, preservando RV histórica', async () => {
    const nowSec = 1795026600;
    const dailyBars = Array.from({ length: 90 }, (_, idx) => ({
      date: new Date((nowSec - (90 - idx) * 86_400) * 1_000).toISOString().slice(0, 10),
      o: 5800 + idx * 5,
      h: 5840 + idx * 5,
      l: 5770 + idx * 5,
      c: 5810 + idx * 5,
      v: 300_000,
    }));

    const fetchNoRates: ArHttpFn = (url) => {
      const u = new URL(url);
      if (u.hostname.includes('data912') && u.pathname === '/live/arg_stocks') {
        return Promise.resolve({
          ok: true,
          status: 200,
          text: JSON.stringify([
            { symbol: 'GGAL', c: 6000, px_bid: 5995, px_ask: 6005, prev_close: 5950, v: 200_000, date: nowSec },
          ]),
          headers: {},
        });
      }
      if (u.hostname.includes('data912') && u.pathname === '/live/arg_options') {
        return Promise.resolve({
          ok: true,
          status: 200,
          text: JSON.stringify([
            { symbol: 'GFGC6000DI', px_bid: 410, px_ask: 420, c: 415, v: 100, open_interest: 400, date: nowSec },
            { symbol: 'GFGC6400DI', px_bid: 250, px_ask: 260, c: 255, v: 90, open_interest: 350, date: nowSec },
            { symbol: 'GFGV5600DI', px_bid: 180, px_ask: 190, c: 185, v: 80, open_interest: 300, date: nowSec },
            { symbol: 'GFGV6000DI', px_bid: 320, px_ask: 330, c: 325, v: 110, open_interest: 450, date: nowSec },
          ]),
          headers: {},
        });
      }
      if (u.hostname.includes('data912') && u.pathname.startsWith('/historical/')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          text: JSON.stringify(dailyBars),
          headers: {},
        });
      }
      if (u.hostname.includes('bcra.gob.ar')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          text: JSON.stringify({ status: 200, results: [] }),
          headers: {},
        });
      }
      return Promise.resolve({ ok: true, status: 200, text: JSON.stringify([]), headers: {} });
    };

    const rt = new ArgentinaMarketRuntime({
      env: {},
      nowMsFn: () => nowSec * 1_000,
      fetchFn: fetchNoRates,
      minData912IntervalMs: 0,
    });
    const chain = await rt.getOptionsChain('GGAL', true);
    expect(chain.rateTna).toBeNull();
    expect(chain.continuousRate).toBeNull();
    // Métricas independientes de tasa (RV histórica) siguen calculándose
    expect(chain.realizedVol20d).not.toBeNull();
    expect(chain.realizedVol60d).not.toBeNull();
    // Contratos sin tasa válida no deben invertir IV con tasa ficticia 0
    for (const exp of chain.expiries) {
      for (const c of [...exp.calls, ...exp.puts]) {
        expect(c.iv).toBeNull();
      }
    }
    const wire = JSON.stringify(chain);
    expect(wire).not.toMatch(/(?<=[:,[])\s*(?:NaN|-?Infinity|undefined)\b/);
  });

  it('no inventa localRateCont = 0 en GgalSpecialistRuntime.getParityGap cuando faltan todos los benchmarks ARS', async () => {
    const nowSec = 1795005000; // Pre-open 09:30 ART
    const nowMs = nowSec * 1_000;
    const usFetch: ArHttpFn = (url) => {
      const u = new URL(url);
      if (u.pathname.includes('/v2/aggs/ticker/')) {
        const bars = Array.from({ length: 40 }, (_, i) => ({
          t: (nowSec - (40 - i) * 86_400) * 1_000,
          o: 50,
          h: 51,
          l: 49,
          c: i === 39 ? 47.0 : 50.0,
          v: 200_000,
          vw: 50,
        }));
        return Promise.resolve({
          ok: true,
          status: 200,
          text: JSON.stringify({ results: bars, status: 'OK' }),
          headers: {},
        });
      }
      if (u.pathname.includes('/v2/snapshot/locale/us/markets/stocks/tickers/GGAL')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          text: JSON.stringify({
            status: 'OK',
            ticker: {
              ticker: 'GGAL',
              day: { o: 47, h: 47.5, l: 46.5, c: 47, v: 150_000, vw: 47 },
              prevDay: { o: 50, h: 50.5, l: 49.5, c: 50, v: 200_000, vw: 50 },
              lastTrade: { p: 47, s: 100, t: nowMs * 1_000_000 },
              lastQuote: { p: 46.95, s: 10, P: 47.05, S: 10, t: nowMs * 1_000_000 },
            },
          }),
          headers: {},
        });
      }
      return Promise.resolve({ ok: true, status: 200, text: JSON.stringify({ status: 'OK', tickers: [] }), headers: {} });
    };

    const arFetch: ArHttpFn = (url) => {
      const u = new URL(url);
      if (u.hostname.includes('data912') && u.pathname === '/live/arg_stocks') {
        return Promise.resolve({
          ok: true,
          status: 200,
          text: JSON.stringify([{ symbol: 'GGAL', c: 6000, prev_close: 6000, v: 200_000, date: nowSec }]),
          headers: {},
        });
      }
      if (u.hostname.includes('data912') && u.pathname === '/live/arg_bonds') {
        return Promise.resolve({
          ok: true,
          status: 200,
          text: JSON.stringify([
            { symbol: 'AL30', px_bid: 72000, px_ask: 72100, c: 72050, v: 500_000, date: nowSec },
            { symbol: 'AL30C', px_bid: 60, px_ask: 60.1, c: 60.05, v: 500_000, date: nowSec },
          ]),
          headers: {},
        });
      }
      if (u.hostname.includes('markets.newyorkfed.org')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          text: JSON.stringify({ refRates: [{ percentRate: 4.5 }] }),
          headers: {},
        });
      }
      // BCRA, cauciones y notas vacías -> ninguna tasa ARS disponible
      return Promise.resolve({ ok: true, status: 200, text: JSON.stringify([]), headers: {} });
    };

    const runtime = new MarketRuntime({
      apiKey: 'TEST_KEY_P02',
      secrets: ['TEST_KEY_P02'],
      fetchFn: usFetch,
      nowMsFn: () => nowMs,
      tradierHistoricalBars: false,
      oratsClient: null,
    });
    const arRuntime = new ArgentinaMarketRuntime({
      env: {},
      fetchFn: arFetch,
      secrets: ['TEST_KEY_P02'],
      nowMsFn: () => nowMs,
      minData912IntervalMs: 0,
      usRuntime: runtime,
    });
    const ggalRuntime = new GgalSpecialistRuntime({
      runtime,
      arRuntime,
      fetchFn: arFetch,
      secrets: ['TEST_KEY_P02'],
      nowMsFn: () => nowMs,
    });

    const parity = await ggalRuntime.getParityGap(true);
    expect(parity.rateInputs.caucion1dTnaPct).toBeNull();
    const wire = JSON.stringify(parity);
    expect(wire).not.toMatch(/(?<=[:,[])\s*(?:NaN|-?Infinity|undefined)\b/);
  });
});

describe('P0-2 · Grupo F — Reproducibilidad determinista e independencia del oráculo Python', () => {
  it('regenera fixtures/byma_rates_pricing_reference.json byte a byte idéntico sin NaN/Infinity ni dependencias TypeScript', () => {
    const repoRoot = resolve(import.meta.dirname, '..');
    const fixturePath = resolve(repoRoot, 'fixtures', 'byma_rates_pricing_reference.json');
    const scriptPath = resolve(repoRoot, 'tools', 'gen_byma_rates_pricing_fixture.py');

    const scriptSource = readFileSync(scriptPath, 'utf8');
    expect(scriptSource).toContain('allow_nan=False');
    expect(scriptSource).not.toMatch(/^\s*(?:import|from)\s+(?!__future__|json|math|pathlib|typing)\w+/m);
    expect(scriptSource).not.toMatch(/subprocess|os\.system|src\/core|src\/server/);

    const beforeBytes = readFileSync(fixturePath);
    const beforeHash = createHash('sha256').update(beforeBytes).digest('hex');

    const py = resolvePythonExecutable();
    execFileSync(py, [scriptPath], { cwd: repoRoot, stdio: 'pipe' });

    const afterBytes = readFileSync(fixturePath);
    const afterHash = createHash('sha256').update(afterBytes).digest('hex');
    expect(afterHash).toBe(beforeHash);

    const rawText = afterBytes.toString('utf8');
    expect(rawText).not.toMatch(/(?<=[:,[])\s*(?:NaN|-?Infinity)(?=\s*[,\]}])/);
    const parsed = JSON.parse(rawText) as typeof fixture;
    expect(parsed.piece).toBe('P0-2');
    expect(parsed.gv08.goldenTargets.r_c_exact).toBe(0.621359780229);
    expect(parsed.gv08.goldenTargets.IV_BS_escrowed).toBe(0.578576163214);
    expect(parsed.gv08.goldenTargets.IV_CRR400_Am).toBe(0.578612748767);
  });
});
