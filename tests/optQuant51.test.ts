import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { conditionalPhysicalDensity } from '../src/core/options/conditionalPhysicalDensity.js';
import { snapshotQuantFields } from '../src/core/options/usOptionsIntelligenceExport.js';
import type { RawUsOptionsSnapshotInput } from '../src/core/options/usOptionsIntelligenceExportTypes.js';
import { usHistoricalSession } from '../src/core/usHistorical.js';

const ref = JSON.parse(readFileSync('fixtures/opt_quant51_reference.json', 'utf8')) as {
  sessions: { time: number; closeUtcSec: number }[];
  prices: number[];
  strikes: number[];
  distributions: { h: 2 | 5; sigma: number; paths: number[]; mass: number[] }[];
};
const sessions = Object.freeze(ref.sessions.map(s => Object.freeze(s)));
const bars = Object.freeze(ref.prices.map((close, i) => Object.freeze({
  time: sessions[i]?.time ?? NaN, open: close, high: close, low: close, close, volume: 1,
})));
const close = sessions.at(-1)?.closeUtcSec ?? NaN;
const capture = close + 90;
const promoted = { horizon: 2 as const, dailyVariance: .0004, asOfUtcSec: close };
const args = Object.freeze({ sessions, bars, strikes: Object.freeze(ref.strikes),
  asOfUtcSec: capture, promoted: Object.freeze(promoted), horizonSessions: 2 });
const f = { value: .0004, staleness_flag: false, as_of_utc: close,
  model_version: 'v2-2/Pool_C_C_ORATS_FULL_CLEAN' };
const snap = { v22PromotedVolatility: { status: 'VALID', h2: f, h5: f } };
const cache = { bars, asOfUtcSec: close, cachedAtUtcSec: close+1 };
const raw = { request: {}, expiries: [], usSnapshot: snap, capturedAtUtcSec: capture,
  dailyCache: cache } as unknown as RawUsOptionsSnapshotInput;

describe('OPT-QUANT-5.1 | closed session origin', () => {
  it('matches independent NY sessions through DST and the 13:00 close', () => {
    for (const s of sessions) {
      expect(usHistoricalSession(s.time)).toMatchObject({ open: s.time, close: s.closeUtcSec });
    }
    expect(snapshotQuantFields(raw, 100).conditionalPt.map(p => p.sampleSize))
      .toEqual(ref.distributions.map(d => d.paths.length));
  });

  for (const d of ref.distributions) it('matches the independent endpoint oracle H'+String(d.h), () => {
    const result = conditionalPhysicalDensity({ ...args, horizonSessions: d.h,
      promoted: { ...promoted, horizon: d.h } });
    expect(result.valid).toBe(true);
    expect(Math.abs(result.horizonSigma-d.sigma)).toBeLessThanOrEqual(1e-9);
    for (const [got, expected] of [[result.terminalPrices, d.paths], [result.binMass, d.mass]] as const) {
      expect(got).toHaveLength(expected.length);
      expected.forEach((x,i) => {
        expect(Math.abs((got[i] ?? NaN)-x)).toBeLessThanOrEqual(1e-9);
      });
    }
  });

  it('rejects earlier, intraday, invalid and future forecasts, wrong tenor and broken history', () => {
    for (const asOfUtcSec of [sessions.at(-2)?.closeUtcSec ?? NaN, close-1, close+.5,
      capture+1, close*1000, NaN]) {
      expect(conditionalPhysicalDensity({ ...args, promoted: { ...promoted, asOfUtcSec } }).valid).toBe(false);
    }
    expect(conditionalPhysicalDensity({ ...args, horizonSessions: 5 }).valid).toBe(false);
    for (const broken of [bars.filter((_,i) => i !== 5), [...bars, ...bars.slice(-1)]]) {
      expect(conditionalPhysicalDensity({ ...args, bars: broken }).valid).toBe(false);
    }
    const stale = { ...f, as_of_utc: close-1 };
    const usSnapshot = { v22PromotedVolatility: { ...snap.v22PromotedVolatility, h2: stale } };
    const result = snapshotQuantFields({ ...raw, usSnapshot } as unknown as RawUsOptionsSnapshotInput, 100);
    expect(result.conditionalPt.map(p => p.sampleSize)).toEqual([0, sessions.length-27]);
  });

  it('ignores all later data at five exact closing cuts without mutating the inputs', () => {
    for (const n of [28, 30, 33, 36, 39]) {
      const t = sessions[n-1]?.closeUtcSec ?? NaN;
      const cut = { ...args, asOfUtcSec: t, promoted: { ...promoted, asOfUtcSec: t } };
      const prefix = conditionalPhysicalDensity({ ...cut, sessions: sessions.slice(0,n), bars: bars.slice(0,n) });
      expect(prefix.valid).toBe(true);
      expect(conditionalPhysicalDensity({ ...cut, bars: bars.map((b,i) => i < n ? b : { ...b, close: NaN }) }))
        .toEqual(prefix);
    }
  });

  it('requires source and receipt to cover the close before capture', () => {
    for (const change of [{ asOfUtcSec: close-1 }, { cachedAtUtcSec: capture+1 },
      { cachedAtUtcSec: close-1 }, { asOfUtcSec: NaN }, { cachedAtUtcSec: NaN },
      { asOfUtcSec: close+2 }, { bars: bars.slice(0,-1) },
      { bars: bars.map((b,i) => i === bars.length-1 ? { ...b, time: close+30 } : b) }]) {
      const result = snapshotQuantFields({ ...raw, dailyCache: { ...cache, ...change } }, 100);
      for (const p of result.conditionalPt) {
        expect(p.horizonSigma).toBeNaN();
        expect(p.sampleSize).toBe(0);
        expect(p.binMass.every(Number.isNaN)).toBe(true);
      }
    }
  });

  it('carries passive cache provenance through the collector without requests', async () => {
    const spec: string = '../web/src/components/options/export/usOptionsSnapshotCollector.js';
    const { collectSnapshotData } = await import(/* @vite-ignore */ spec) as {
      collectSnapshotData: (req: unknown, signal: AbortSignal, deps: unknown) => Promise<RawUsOptionsSnapshotInput>;
    };
    for (const [status, stamp, valid] of [['OK',close,true], ['PARTIAL',close,false], ['OK',close-1,false]] as const) {
      const input = await collectSnapshotData({ ticker: 'SPY', expirations: [] }, new AbortController().signal, {
        getMarketSnapshot: () => ({ usSnapshotsBySymbol: { SPY: snap }, usVolSurfaceBySymbol: {},
          optionsCatalystsStatusBySymbol: { SPY: 'READY' }, optionsCatalystsBySymbol: {} }),
        getOptionsSlice: () => ({ options: null }), getAtomicQuote: () => null, nowMs: () => capture*1000,
        getBarsEntry: (symbol: string, timeframe: string) => ({ symbol, timeframe, cachedAtUtcSec: close+1,
          response: { symbol, timeframe, status, asOfUtcSec: stamp, bars } }),
      });
      expect(input.additionalRequestsCount).toBe(0);
      expect(snapshotQuantFields(input, 100).conditionalPt.every(p => p.sampleSize > 0)).toBe(valid);
    }
  });
});
