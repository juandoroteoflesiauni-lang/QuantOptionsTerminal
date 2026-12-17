import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';

const path = '../web/src/components/options/optionsDerived';
type Values = Record<string, number | boolean | string>;
const { buildEnrichedChainForExpiry: build } = (await import(/* @vite-ignore */ path)) as {
  readonly buildEnrichedChainForExpiry: (input: object) => { summary: Values; rows: Values[] };
};

const json = readFileSync('fixtures/chain_summary.json');
const reference = JSON.parse(json.toString('utf8')) as Record<string, Record<string, number | boolean | null>>;

interface Quote {
  lots: number;
  oi: number;
  last?: number;
  mark?: number;
  bid?: number;
  ask?: number;
  bidSize?: number;
  askSize?: number;
  volumeArs?: number;
  contractMultiplier?: number;
  changePct?: number;
  theoreticalPrice?: number;
}

type Pair = readonly [strike: number, call: Quote | null, put: Quote | null];
const both: Quote = { lots: 2, oi: 2 };
const direct: Quote = { ...both, volumeArs: 0 };
const first: Quote = { lots: 11, oi: 4, volumeArs: 19875.45, last: 15 };
const firstPut: Quote = { ...both, bid: 1.5, ask: 1.9 };
const complete: Pair[] = [
  [90, first, { ...firstPut, oi: 5 }],
  [100,
    { lots: 9, oi: 6, contractMultiplier: 10, last: 4, bidSize: 0, askSize: 7, changePct: 0, theoreticalPrice: 4.45 },
    { lots: 20, oi: 5, mark: 3.1, changePct: -2.5, theoreticalPrice: 0 }],
  [110, { lots: 3, oi: 1, ask: 1.2 }, { lots: 5, oi: 2, bid: 12 }],
];

function book(input: readonly Pair[], options: {
  atmIV?: number; maxPainStrike?: number; lotSize?: number; wrongTerm?: boolean;
  feedStatus?: string; days?: number; contractIv?: number; spot?: number; dividend?: number;
} = {}) {
  const quotes = (side: 'call' | 'put') => Object.freeze(input.flatMap(([strike, call, put]) => {
    const quote = side === 'call' ? call : put;
    return quote ? [Object.freeze({
      symbol: side + String(strike), strike, expiryCode: 'F', contractType: side,
      quoteSource: 'BMB_HOMEBROKER_BRIDGE', ...quote,
    })] : [];
  }));
  const rows = Object.freeze(input.map(([strike, c, p]) => Object.freeze({
    strike, callTicker: 'call' + String(strike), putTicker: 'put' + String(strike),
    callLast: c?.last ?? c?.mark ?? NaN, putLast: p?.last ?? p?.mark ?? NaN,
    callOpenInterest: c?.oi ?? NaN, putOpenInterest: p?.oi ?? NaN,
    callVolumeLots: c?.lots ?? NaN, putVolumeLots: p?.lots ?? NaN,
    callIV: options.contractIv ?? NaN, putIV: options.contractIv ?? NaN,
  })));
  return build(Object.freeze({
    exp: Object.freeze({
      id: 'F', label: 'F', expiryDate: '2026-03-20', rows, daysToExpiry: options.days ?? 45,
      atmIV: options.atmIV ?? NaN, oneSigmaLow: NaN, oneSigmaHigh: NaN,
    }),
    rawExpiry: Object.freeze({
      expiryCode: options.wrongTerm ? 'L' : 'F', calls: quotes('call'), puts: quotes('put'),
      maxPainStrike: options.maxPainStrike, maxPainDistPct: 77,
    }),
    liveOptions: Object.freeze({
      underlying: options.days === 365 ? 'SPX' : 'GGAL', market: options.days === 365 ? 'US' : 'AR',
      lotSize: options.lotSize ?? 25, dividendYield: options.dividend ?? 0,
      feedStatus: options.feedStatus ?? 'LIVE',
    }),
    holdingsBySymbol: new Map([['CALL100', -2], ['PUT100', 3], ['PUT90', 9]]),
    rateDec: 0, marketStateLabel: 'Abierto', spot: options.spot ?? 103.75,
  }));
}

function compare(actual: Values | undefined, key: string) {
  const expected = reference[key];
  if (!actual || !expected) throw new Error('Missing ' + key);
  for (const [field, target] of Object.entries(expected)) {
    const label = key + '.' + field;
    const value = actual[field];
    if (target === null) expect(value, label).toBeNaN();
    else if (typeof target === 'boolean') expect(value, label).toBe(target);
    else {
      expect(value, label).toBeTypeOf('number');
      expect(Math.abs(Number(value) - target), label).toBeLessThanOrEqual(1e-9);
    }
  }
}

describe('Cadena completa · resumen por vencimiento', () => {
  it('reproduces the independent ledger byte for byte', () => {
    expect(execFileSync('python', ['tools/gen_chain_summary.py', '--stdout'])).toEqual(json);
  });
  it('distinguishes a last trade from a mark and values each side in its own units', () => {
    const result = book(complete, { atmIV: 24 });
    compare(result.summary, 'full');
    compare(result.rows[1], 'book');
    expect(book(complete, { atmIV: 24, dividend: NaN }).rows[1]?.['callTheoreticalPrice']).toBeNaN();
    expect(result.summary['flowLeaderLabel']).toContain('29 lotes');
    expect(result.summary['statusText']).toBe('Operando');
  });
  it('matches distance to the supplied level even when the server distance refers to another spot', () => {
    compare(book(complete, { atmIV: 24, maxPainStrike: 110 }).summary, 'server');
  });
  it('never produces 100% calls, model quotes or phantom holdings when puts are absent', () => {
    const result = book([[90, first, null]], { contractIv: 20, feedStatus: 'PARTIAL', maxPainStrike: 90 });
    compare(result.summary, 'absent');
    expect(result.summary['statusText']).toBe('Cobertura parcial');
    expect(result.rows[0]?.['callPresent']).toBe(true);
    expect(result.rows[0]?.['putPresent']).toBe(false);
    expect(result.rows[0]?.['putHoldings']).toBeNaN();
    expect(result.rows[0]?.['putTheoreticalPrice']).toBeNaN();
  });
  it('rejects crossed books and missing multipliers without discarding lot observations', () => {
    compare(book([[90, { ...both, bid: 2, ask: 1 }, firstPut]]).summary, 'crossed');
    compare(book([[90, firstPut, firstPut]], { lotSize: NaN }).summary, 'noMultiplier');
  });
  it('preserves reported zeroes, including turnover with no quotes, independently of coverage', () => {
    const zero = { lots: 0, oi: 0 };
    compare(book([[90, zero, zero]]).summary, 'zero');
    compare(book([[90, direct, { ...direct, oi: NaN }]], { maxPainStrike: 90 }).summary, 'missingOi');
  });
  it('keeps the active expiry isolated from contracts in another expiry or an empty chain', () => {
    compare(book([], { feedStatus: 'NO_DATA' }).summary, 'unknown');
    compare(book(complete, { wrongTerm: true }).summary, 'unknown');
    compare(book([[90, { lots: -1, oi: -1 }, { lots: Infinity, oi: NaN }]]).summary, 'unknown');
  });
  it('reports a volume tie and selects the nearest settlement when max-pain payouts tie', () => {
    const { summary } = book([[90, direct, direct], [100, direct, direct]]);
    compare(summary, 'ties');
    expect(summary['flowLeaderLabel']).toContain('Empate');
  });
  it('uses the contract IV for pricing only and requires all pricing inputs', () => {
    const options = { spot: 100, days: 365, contractIv: 20 };
    const result = book([[100, both, both]], options);
    compare(result.rows[0], 'european');
    expect(result.summary['atmIvPct']).toBeNaN();
    expect(book([[100, both, both]], { ...options, dividend: NaN }).rows[0]?.['callTheoreticalPrice']).toBeNaN();
  });
});
