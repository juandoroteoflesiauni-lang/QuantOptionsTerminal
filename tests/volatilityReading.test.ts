import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { expect, describe, it } from 'vitest';

// The web target and its DOM dependencies are compiled by web/tsconfig.json.
const modulePath = '../web/src/components/options/volatilityReading';
type Leg = { side: number; K: number; type: string; ratio: number };
const { scopeVolatilityEngines, readExpiryVolatility, coneSamples, nearestVolPoint, structureLegs, ratioLegs, quotedStructure } =
  await import(/* @vite-ignore */ modulePath) as {
    scopeVolatilityEngines: (us: boolean, code: string, front: string, base: object, local?: object) => {
      context: string; reference: { qDistribution: { meanQ: number } }; rates: {
        syntheticRates: { medianImpliedRate: number } | null;
        conversionReversal: { netEdgeVsRiskFreeBps: number } | null;
        buyWrite: { breakevenPrice: number } | null;
      } | null;
    };
    readExpiryVolatility: (input: object) => {
      result: { ivRankActiveExpiry: number; ivPercentileActiveExpiry: number; daysToExpiry: number };
      valuationSpot: number; atmSource: string;
      expiry: { expiryCode: string } | null; quintile?: string;
    };
    coneSamples: (spot: number, bounds: object) => { x: number; values: number[] }[];
    nearestVolPoint: (grid: readonly number[], value: number) => number;
    structureLegs: (item: object) => Leg[];
    ratioLegs: (item: object) => Leg[];
    quotedStructure: (legs: Leg[], expiry: object, active: object) => { price: number }[];
  };

const file = readFileSync('fixtures/volatility_reading.json');
const oracle = JSON.parse(file.toString()) as {
  quotes: Record<string, Record<string, number | string | null>>;
  curve: number[][];
  nearest: [number, number][];
  revalued: [number, string, number];
  scopes: (string | number | null)[][];
  premiums: number[];
  tickets: Record<string, [string, number, number][]>;
};
const history = Object.freeze([10,20,30,40,50].map(rvPct => Object.freeze({ rvPct })));
const hist = {
  status: 'OK', latestRv23Pct: 24, latestRv20Pct: 21, historySeries: history,
  currentEvalVolPct: 30, ivRank: 90, ivPercentile: 95,
  quantiles: { minPct: 10, p20Pct: 15, p40Pct: 20, p60Pct: 30, p80Pct: 40, maxPct: 50 },
};
const term = { daysToExpiry: 10, expirationDate: '2026-02-20', expiryCode: 'A', smileOtmOnly: { status: 'OK', atmIvPct: 30 }, smileAll: { status: 'OK', atmIvPct: 12 } };
const source = { status: 'OK', activeExpiryCode: 'A', historicalConditional: hist, expiriesByCode: { A: term } };
const scenarios = [
  ['active', 'A', 38, source], ['all', 'A', 38, source], ['absent', 'B', 40, source],
  ['flat', 'B', 24, source], ['empty', 'B', NaN, { ...source, status: 'NO_DATA' }],
  ['chainOnly', 'B', 35, null], ['noHistory', 'B', 35, { ...source, historicalConditional: { ...hist, status: 'NO_DATA' } }],
  ['rv20', 'B', 35, { ...source, historicalConditional: { ...hist, latestRv23Pct: null } }],
] as const;

describe('Volatilidad por vencimiento', () => {
  it('reproduce el registro Python byte por byte', () => {
    expect(execFileSync('python', ['tools/gen_volatility_reading.py', '--stdout'])).toEqual(file);
  });
  it.each(scenarios)('%s · separa sonrisa, cadena y referencia realizada', (label, id, atmIV, suite) => {
    const input = Object.freeze({ suite, onlyOtm: label !== 'all',
      active: Object.freeze({ id, atmIV, daysToExpiry: 10, expiryDate: '2026-02-20' }), spot: 100, rv20: label === 'chainOnly' ? 0.2 : null,
      putWallStrike: null, netGex: null });
    const { result, expiry, quintile } = readExpiryVolatility(input);
    expect(readExpiryVolatility({ ...input, active: { ...input.active, expiryDate: '2025-02-20' } }).expiry).toBeNull();
    expect(readExpiryVolatility({ ...input, active: { ...input.active, daysToExpiry: 8 } }).expiry).toBeNull();
    expect(expiry?.expiryCode).toBe(id === 'A' ? 'A' : undefined);
    const expected = oracle.quotes[label];
    if (!expected) throw Error(label);
    const fields: Record<string, unknown> = { ...result, quintile: quintile ?? null };
    for (const [key, value] of Object.entries(expected)) {
      if (key === 'quintile') expect(fields[key]).toBe(value);
      else if (value === null) expect(fields[key]).toBeNaN();
      else expect(Math.abs(Number(fields[key]) - Number(value)), key).toBeLessThanOrEqual(1e-9);
    }
  });
  it('rechaza una fecha mal indexada y el ranking de otra fecha', () => {
    const wrong = { ...source, expiriesByCode: { B: term }, historicalConditional: { ...hist, historySeries: [], quantiles: {} } };
    const model = readExpiryVolatility({ suite: wrong,
      active: { id: 'B', daysToExpiry: 0, atmIV: 30 }, onlyOtm: true, spot: 100, rv20: null, putWallStrike: null, netGex: null });
    expect(model.expiry).toBeNull();
    expect(model.result.ivRankActiveExpiry).toBeNaN();
    expect(model.result.ivPercentileActiveExpiry).toBeNaN();
    expect(model.result.daysToExpiry).toBe(0);
  });
  it('reproduce bandas asimétricas y descarta datos faltantes, invertidos o vencidos', () => {
    const cone = Object.freeze({ status: 'OK', lower2Sigma: 80, lower1Sigma: 88, upper1Sigma: 114, upper2Sigma: 135 });
    const samples = coneSamples(100, cone);
    expect(samples.length).toBe(oracle.curve.length);
    samples.forEach(({ x, values }, i) => {
      expect(x).toBe(i / 32);
      expect(values).toHaveLength(4);
      values.forEach((n,j) => { expect(Math.abs(n - Number(oracle.curve[i]?.[j]))).toBeLessThanOrEqual(1e-9); });
    });
    for (const lower1Sigma of [null, NaN, 79, 110]) expect(coneSamples(100, { ...cone, lower1Sigma })).toEqual([]);
    expect(coneSamples(100, { ...cone, status: 'NO_DATA' })).toEqual([]);
    expect(coneSamples(0, cone)).toEqual([]);
  });
  it.each(oracle.nearest)('ubica %s en una grilla irregular', (target, index) => {
    expect(nearestVolPoint(Object.freeze([-3,-2,0,6,7,18]), target)).toBe(index);
  });
  it('sin punto disponible', () => {
    expect(nearestVolPoint([], 10)).toBe(-1);
    expect(nearestVolPoint([1], NaN)).toBe(-1);
  });
  it('envía las cantidades con signo de cada estructura y del ratio a Planificación', () => {
    const strikes = Object.freeze([90, 100]);
    const quote = { longStrike: 100, shortStrike: 90, longPrice: 1, shortPrice: 0.3, side: 'PUT' } as const;
    const trades = {
      bull: structureLegs({ id: 'BULL_CALL_5', strikes }),
      bear: structureLegs({ id: 'BEAR_PUT_5', strikes }),
      fly: structureLegs({ id: 'BUTTERFLY_SYM', strikes: [...strikes, 110] }),
      ratio: ratioLegs(quote),
    };
    for (const [key, legs] of Object.entries(trades)) {
      expect(legs.map(l => [l.type, l.K, l.side * l.ratio])).toEqual(oracle.tickets[key]);
    }
    const raw = {
      expiryCode: 'A', days: 10, expirationDate: '2026-02-20',
      puts: [{ expiryCode: 'A', symbol: 'PH', strike: 100, ask: 4.5, bid: 4 }, { expiryCode: 'A', symbol: 'PL', strike: 90, bid: 1.8, ask: 2 }],
    };
    const active = { id: 'A', daysToExpiry: 10, expiryDate: '2026-02-20', rows: [{ strike: 90, putTicker: 'PL' }, { strike: 100, putTicker: 'PH' }] };
    expect(quotedStructure(trades.bear, raw, active).map(t => t.price)).toEqual(oracle.premiums);
    expect(quotedStructure(trades.bear, raw, { ...active, expiryDate: '2025-02-20' })).toEqual([]);
    expect(quotedStructure(trades.bear, raw, { ...active, daysToExpiry: 1 })).toEqual([]);
    expect(quotedStructure(trades.bear, raw, { ...active, id: 'B' })).toEqual([]);
    expect(quotedStructure(trades.bear, { ...raw, puts: raw.puts.slice(0,1) }, active)).toEqual([]);
    expect(quotedStructure(trades.bear, { ...raw, puts: raw.puts.map(p => ({ ...p, ask: 1 })) }, active)).toEqual([]);
    expect(structureLegs({ id: 'BEAR_PUT_5', strikes: [100,90] })).toEqual(trades.bear);
    expect(structureLegs({ id: 'BUTTERFLY_SYM', strikes })).toEqual([]);
    expect(structureLegs({ id: 'BULL_CALL_5', strikes: [NaN, 10] })).toEqual([]);
    for (const shortPrice of [null, 0, 0.01, NaN]) expect(ratioLegs({ ...quote, shortPrice })).toEqual([]);
  });
});

it('separa las tasas y la venta cubierta de la distribución del primer vencimiento', () => {
  const front = Object.freeze({ qDistribution: { meanQ: 100 }, buyWrite: { breakevenPrice: 95 },
    syntheticRates: { medianImpliedRate: 0.06 }, conversionReversal: { netEdgeVsRiskFreeBps: 3 } });
  const partial = Object.freeze({ ...front, syntheticRates: { medianImpliedRate: 0.07 } });
  const extra = Object.freeze({ ...partial, buyWrite: { breakevenPrice: 96 }, conversionReversal: { netEdgeVsRiskFreeBps: 0 } });
  const cases = [
    scopeVolatilityEngines(true, 'A', 'A', front),
    scopeVolatilityEngines(true, 'B', 'A', front),
    scopeVolatilityEngines(true, 'B', 'A', front, partial),
    scopeVolatilityEngines(true, 'B', 'A', front, extra),
    scopeVolatilityEngines(false, 'B', 'A', front, { ...extra, qDistribution: { meanQ: 102 } }),
  ];
  expect(cases.map(({ context, reference, rates }) => [
    context, reference.qDistribution.meanQ, rates?.syntheticRates?.medianImpliedRate ?? null,
    rates?.conversionReversal?.netEdgeVsRiskFreeBps ?? null, rates?.buyWrite?.breakevenPrice ?? null,
  ])).toEqual(oracle.scopes);
});

it('usa el spot del cono de la fecha consultada y atribuye la IV a la curva que la aporta', () => {
  const active = { id: 'A', expiryDate: '2026-02-20', daysToExpiry: 10, atmIV: 30 };
  const slice = { ...term, smileOtmOnly: { status: 'NO_DATA', atmIvPct: 90 },
    expectedCone: { status: 'OK', lower1Sigma: 104, upper1Sigma: 106 } };
  const value = readExpiryVolatility({ active, suite: { ...source, expiriesByCode: { A: slice } },
    onlyOtm: true, spot: 100, rv20: null, putWallStrike: null, netGex: null });
  const [spot, sourceName, iv] = oracle.revalued;
  expect(Math.abs(value.valuationSpot - spot)).toBeLessThanOrEqual(1e-9);
  expect(value.atmSource).toBe(sourceName);
  expect(value.result).toMatchObject({ ivAtmActiveExpiryPct: iv });
});
