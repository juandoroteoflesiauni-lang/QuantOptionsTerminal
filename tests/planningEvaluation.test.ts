import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

type Leg = {
  type: 'Call' | 'Put' | 'Subyacente'; side: 'Compra' | 'Venta';
  strike: number; qty: number; premium: number; iv: number;
  expiryCode?: string; days?: number;
};
type Position = {
  name: string; legs: Leg[]; elapsed: number;
  cash: number; commission: number; gain: number;
};
type FixedPosition = Position & {
  maxLoss: number | null; maxGain: number | null;
  breakeven: number; pop: number; popHist: number; winsAbove: boolean; expectedMoveAbs: number;
};
type Projection = {
  cash: number; commission: number; gainAtTarget: number;
  breakevens: number[]; zones: { lo: number; hi: number }[];
  pop: number; popHist: number; maxGain: number | null; maxLoss: number | null;
  pnl: (price: number) => number; pnlAt: (price: number, elapsed: number) => number;
};
const source = readFileSync('fixtures/planning_evaluation.json');
const oracle = JSON.parse(source.toString('utf8')) as {
  spot: number; days: number; ratePct: number; yieldDec: number; target: number;
  atm: number; historical: number; ivShift: number;
  fixed: FixedPosition[];
  usPut: { maxGain: number; maxLoss: number };
  rankings: { rate: number; gain: number; expiryGain: number }[];
  dates: { label: string; code: string; asOf: number; iso: string; elapsed: number; expected: string }[];
  calendar: Position & { earlier: number; atSpot: number; atSpotEarlier: number };
  before: Position;
};
const { spot, days, ratePct, yieldDec, target, atm, historical, ivShift, calendar, before } = oracle;
const market = Object.freeze({ spot, days, expiryCode: 'FRONT' });
const engineModule = '../web/src/components/options/engine';
type TestMarket = { expiryDate: Date; rate: number; dividendYield?: number };
type Goal = { mode: 'precio'; price: number; range: null; move: null };
type Ranked = Projection & { strategy: { id: string } };
const { makeMarket, dateAt, createMarketSnapshot, evaluatePlanningCandidates, evaluate } = (await import(/* @vite-ignore */ engineModule)) as {
  makeMarket: (ticker: string, spot: number, days: number, rate: number, label: string,
    code: string, strikes: number[], market: 'US', asOf?: number) => TestMarket;
  createMarketSnapshot: (data: object, days0: number) => object;
  evaluatePlanningCandidates: (mkt: TestMarket, goal: Goal, horizon: number) => Ranked[];
  evaluate: (mkt: TestMarket, strategy: Ranked['strategy'], target: number, horizon: number) => Ranked;
  dateAt: (market: { expiryDate: Date }, elapsed: number) => string;
};
const planningModule = '../web/src/components/options/planningEvaluation';
const builderModule = '../web/src/components/options/optionsDerived';
const { evaluatePlanningLegs } = (await import(/* @vite-ignore */ planningModule)) as {
  evaluatePlanningLegs: (
    mkt: typeof market, legs: readonly Leg[], target: number, elapsed: number, ivShift: number,
    rate: number, dividend: number, style: 'EUROPEAN' | 'AMERICAN', atm: number, historical: number,
  ) => Projection | null;
};
const { computeBuilderAnalytics } = (await import(/* @vite-ignore */ builderModule)) as {
  computeBuilderAnalytics: (
    legs: readonly Leg[], spot: number, remaining: number, shift: number, rate: number,
    original: number, days: number, rows: readonly never[], floor: number,
    opts: { dividendYield: number; probabilitySpot?: number; atmIvDec?: number },
  ) => { pop: number; expectedMoveAbs: number; stressRows: { stepPct: number; finishPnl: number; theoNow: number }[] };
};

function check(actual: number | null | undefined, expected: number | null) {
  if (expected === null) {
    expect(actual).toBeNull();
    return;
  }
  expect(actual).toBeTypeOf('number');
  expect(Math.abs(Number(actual) - expected)).toBeLessThanOrEqual(1e-9);
}

function project(legs: readonly Leg[], elapsed = days, rate = ratePct) {
  const frozen = Object.freeze(legs.map((leg, i) =>
    Object.freeze({ ...leg, id: String(i), delta: NaN, theta: NaN })));
  return evaluatePlanningLegs(market, frozen, target, elapsed, ivShift, rate, yieldDec, 'EUROPEAN', atm, historical);
}

describe('Planificación · cantidades totales y plazos del editor en el mapa', () => {
  it('reproduce el oráculo independiente byte a byte', () => {
    expect(execFileSync('python', ['tools/gen_planning_evaluation.py', '--stdout'])).toEqual(source);
  });
  it.each([...oracle.fixed, before, calendar])('respeta primas, cantidades y comisiones de $name', c => {
    const ev = project(c.legs, c.elapsed);
    check(ev?.cash, c.cash);
    check(ev?.commission, c.commission);
    check(ev?.gainAtTarget, c.gain);
    check(ev?.pnl(target), c.gain);
    check(ev?.pnlAt(target, c.elapsed), c.gain);
  });
  it.each(oracle.fixed)('proyecta límites, zonas y probabilidades de $name', c => {
    const ev = project(c.legs);
    check(ev?.maxLoss, c.maxLoss);
    check(ev?.maxGain, c.maxGain);
    check(ev?.pop, c.pop);
    check(ev?.popHist, c.popHist);
    expect(ev?.breakevens).toHaveLength(1);
    check(ev?.breakevens[0], c.breakeven);
    expect(ev?.zones).toHaveLength(1);
    check(c.winsAbove ? ev?.zones[0]?.lo : ev?.zones[0]?.hi, c.breakeven);
  });
  it.each(oracle.fixed)('ancla POP y movimiento al precio de origen para $name', c => {
    const analytics = (origin: number, impliedVol: number) => computeBuilderAnalytics(
      c.legs, target, 15, ivShift, ratePct, spot, days, [], 0,
      { dividendYield: yieldDec, probabilitySpot: origin, atmIvDec: impliedVol },
    );
    const editor = analytics(spot, atm);
    check(editor.pop, c.pop);
    check(editor.expectedMoveAbs, c.expectedMoveAbs);
    expect(analytics(NaN, atm).pop).toBeNaN();
    expect(analytics(0, atm).expectedMoveAbs).toBeNaN();
    if (c.legs.every(leg => leg.type === 'Subyacente')) expect(analytics(spot, NaN).pop).toBeNaN();
  });
  it('mantiene valor temporal en la pata lejana tanto en editor como en mapa', () => {
    const ev = project(calendar.legs);
    check(ev?.pnlAt(target, 15), calendar.earlier);
    check(ev?.pnlAt(spot, 15), calendar.atSpotEarlier);
    check(ev?.pnlAt(spot, days), calendar.atSpot);
    const rows = computeBuilderAnalytics(
      calendar.legs, spot, 15, ivShift, ratePct, spot, days, [], 0, { dividendYield: yieldDec, atmIvDec: atm },
    ).stressRows;
    const center = rows.find(row => row.stepPct === 0);
    check(center?.finishPnl, calendar.atSpot);
    check(center?.theoNow, calendar.atSpotEarlier);
  });
  it('no cruza vencimientos sin datos de plazo ni acepta cantidades inválidas', () => {
    const [put] = before.legs;
    if (!put) throw new Error('Falta la pata de referencia');
    for (const change of [
      { expiryCode: 'BACK' }, { expiryCode: 'BACK', days: days - 1 }, { days: 90 },
      { days: NaN }, { strike: NaN }, { premium: NaN }, { qty: 0 }, { qty: 1.5 },
    ]) expect(project([{ ...put, ...change }])).toBeNull();
    expect(project([])).toBeNull();
    expect(project([put], days + 1)).toBeNull();
    expect(project([put], NaN)).toBeNull();
    expect(project([put], 15, NaN)).toBeNull();
    expect(project([put])?.pnlAt(spot, -1)).toBeNaN();
  });
  it('si falta IV conserva el pago intrínseco y omite la valuación anterior y la POP', () => {
    const missing = before.legs.map(leg => ({ ...leg, iv: NaN }));
    expect(project(missing, 15)).toBeNull();
    expect(project(missing)?.pnlAt(spot, 15)).toBeNaN();
    expect(project(missing)?.pop).toBeNaN();
    expect(project(missing)?.pnl(spot)).toBe(project(before.legs)?.pnl(spot));
  });
});

describe('Planificación · fechas civiles del objetivo', () => {
  it.each(oracle.dates)('conserva $label incluso con cambio de horario de verano', c => {
    const mkt = makeMarket('SPY', spot, days, 0, c.label, c.code, [95, 100], 'US', c.asOf);
    expect(mkt.expiryDate.toISOString().slice(0, 10)).toBe(c.iso);
    expect(dateAt(mkt, c.elapsed)).toBe(c.expected);
  });
  it.each(['2026-02-30', '31 abr', '—'])('deja %s sin fecha en lugar de inventarla', label => {
    const mkt = makeMarket('SPY', spot, days, 0, label, 'FRONT', [95, 100], 'US');
    expect(dateAt(mkt, 1)).toBe('—');
  });
});

it('comparte precios solo dentro de un mismo cálculo sin modificar las propuestas', () => {
  const goal: Goal = Object.freeze({ mode: 'precio', price: target, range: null, move: null });
  const snapshot = createMarketSnapshot({
    asOfUtcSec: 1771423200, lotSize: 100,
    underlying: 'SPX', market: 'US', spot, dividendYield: yieldDec, realizedVol20d: historical,
    termStructure: [{ days, label: '20 mar', atm }],
    expiries: [{ days, expiryCode: 'FRONT', puts: [
      { strike: 105, iv: .23, bid: 6.15, ask: 6.3 },
    ], calls: [
      { strike: 100, iv: .22, bid: 7.9, ask: 8 },
      { strike: 111, iv: .18, bid: 3.25, ask: 3.4 },
    ] }],
  }, NaN);
  for (const scenario of oracle.rankings) {
    const mkt = Object.freeze({
      ...makeMarket('SPX', spot, days, scenario.rate, '2026-03-20', 'FRONT', [100, 111], 'US'),
      dividendYield: yieldDec, snapshot,
    });
    for (const elapsed of [15, days]) {
      const batch = evaluatePlanningCandidates(mkt, goal, elapsed);
      const spread = batch.find(row => row.strategy.id === 'bcs-100-111');
      check(spread?.gainAtTarget, elapsed === days ? scenario.expiryGain : scenario.gain);
      check(spread?.pnlAt(target, 15), scenario.gain);
      check(spread?.pnlAt(target, days), scenario.expiryGain);
      for (const item of batch) {
        const direct = evaluate(mkt, item.strategy, target, elapsed);
        expect(JSON.stringify(item)).toBe(JSON.stringify(direct));
        expect(item.pnl(spot)).toBe(direct.pnl(spot));
      }
    }
  }
  const bearish = { ...goal, price: 95 };
  const mkt = { ...makeMarket('SPX', spot, days, .04, '2026-03-20', 'FRONT', [100, 105], 'US'), snapshot, dividendYield: yieldDec };
  const ranked = evaluatePlanningCandidates(mkt, bearish, days);
  const put = ranked.find(row => row.strategy.id === 'lp-105');
  const expected = oracle.usPut;
  check(put?.maxGain, expected.maxGain);
  check(put?.maxLoss, expected.maxLoss);
  check(put?.pnl(0), expected.maxGain);
});
