import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import type { Bar } from '../src/core/types.js';
import {
  detectFreshOrderBlocks, detectQuantitativeFvgs, type InstitutionalFlowBar,
} from '../src/core/microstructure/fvgFobEngine.js';
import {
  computeVolumeProfileAmt, conserveHybridVolume, trackNakedPocs,
} from '../src/core/microstructure/volumeProfileAmt.js';
import {
  DailySessionHistogramCache, advanceMultiHorizonVpLiveOnClosed1m, appendClosedBarToSessionHistogram,
  buildSessionVolumeHistogram, computeMultiHorizonVolumeProfile, createMultiHorizonVpLiveState,
  serializeMultiHorizonVolumeProfile, type SessionVolumeHistogram,
} from '../src/core/microstructure/multiHorizonVolumeProfile.js';
import { loadBars } from '../src/data/loader.js';
import type { FetchFn } from '../src/data/types.js';
import { MarketRuntime } from '../src/server/marketRuntime.js';
import { InstitutionalAvwapRuntime, InstitutionalCatalystProvider } from '../src/server/avwap/index.js';
import { resolveFmpConfig } from '../src/server/fmpClient.js';

interface Histogram { bins: number[]; totalVolume: number; poc: number }
interface Reference {
  fvg: { bars: Bar[]; gaps: Array<{ formedAtTime: number; rangeZScore: number; gapLow: number;
    gapHigh: number; lvnPercentile: number; averageGapBinVolume: number }> };
  fob: { bars: Bar[]; displacementZScore: number; baseVolumePercentile: number; anchorPrice: number;
    darkPoolShare: null; darkPoolVolume: null; reportedShare: number };
  intraday: { bars: Bar[]; asOfUtcSec: number; tickSize: number; active: number[];
    rthBars: number; recentTotal: number; rthToday: Histogram;
    sessions: Array<{ sessionDate: string; sessionPoc: number; sessionVolume: number; testedAtTime: number | null }> };
  allocation: { bars: Bar[]; hybrid: Histogram; uniform: Histogram; prefixes: Histogram[]; revised: Histogram };
  contango: Array<{ summary: number | null; cores: number; expected: number | null }>;
}

const ref = JSON.parse(readFileSync('fixtures/det_fix0_reference.json', 'utf8')) as Reference;
const { fvg, fob, intraday: intr, allocation: alloc } = ref;
for (const bars of [fvg.bars, fob.bars, intr.bars, alloc.bars]) {
  bars.forEach(b => Object.freeze(b));
  Object.freeze(bars);
}
const hybrid = 'TRIANGULAR_VW_HYBRID';
const { asOfUtcSec, tickSize } = intr;
const nowMsFn = () => asOfUtcSec * 1000;
const npOptions = { barSeconds: 300, asOfUtcSec, tickSize, allocationMode: hybrid } as const;
const fobOptions = {
  barSeconds: 86_400, asOfUtcSec, minDisplacementZScore: 1, minAbsorptionVolumePercentile: 60,
  minDarkPoolShare: 0, darkPoolFilterMode: 'OPTIONAL_OR_OHLCV_ONLY', anchorMode: 'HLC3', maxBaseSearchBars: 1,
} as const;
const vpInput = {
  market: 'US', symbol: 'SPY', asOfUtcSec, allocationMode: hybrid, bars1m: intr.bars, bars5m: intr.bars,
} as const;

function near(actual: number | undefined | null, expected: number): void {
  expect(typeof actual).toBe('number');
  if (typeof actual === 'number') expect(Math.abs(actual - expected)).toBeLessThanOrEqual(1e-9);
}
function checkBins(bins: readonly number[], expected: Histogram): void {
  expect(bins).toHaveLength(expected.bins.length);
  expected.bins.forEach((v, i) => { near(bins[i], v); });
  near(bins.reduce((sum, v) => sum + v, 0), expected.totalVolume);
}

describe('DET-FIX-0 · microestructura causal', () => {
  it('iguala los nueve perfiles de fuerza bruta, sus empates y cada corte antes/después del cierre', () => {
    const run = (bars: readonly Bar[], cutoff: number) => detectQuantitativeFvgs(bars, {
      asOfUtcSec: cutoff, barSeconds: 300, tickSize: 1, zScoreWindow: 3, minRangeZScore: 1,
      minDeltaImbalanceRatio: 0, maxLvnPercentile: 100,
    }).fvgs;
    const all = run(fvg.bars, asOfUtcSec);
    expect(all).toHaveLength(fvg.gaps.length);
    fvg.gaps.forEach((gap, i) => {
      const cutoff = gap.formedAtTime + 300;
      const truncated = run(fvg.bars.filter(b => b.time < cutoff), cutoff);
      expect(run(fvg.bars, cutoff)).toEqual(truncated);
      expect(run(fvg.bars, cutoff - 1)).toHaveLength(i);
      for (const k of Object.keys(gap) as Array<keyof typeof gap>) {
        near(all[i]?.[k], gap[k]);
        near(truncated.at(-1)?.[k], gap[k]);
      }
    });
  });

  it('omite rangos constantes decimales y desvíos no finitos, rechaza high < low', () => {
    for (const high of [1.2, 1e200]) {
      const bars = fob.bars.map((b, i) => i === 20 ? b : {
        ...b, open: 1, close: 1, low: 1, high: high === 1.2 ? high : high * (i + 1),
      });
      expect(detectFreshOrderBlocks(bars, fobOptions).orderBlocks).toEqual([]);
    }
    expect(() => detectFreshOrderBlocks(fob.bars.map(b => ({ ...b, high: b.low - 1 })), fobOptions))
      .toThrow(/high/);
  });

  it('distingue ausencia, cero medido y TRF, con umbrales inclusivos y sin rescate por divergencia', () => {
    const run = (extra: Partial<InstitutionalFlowBar>, required = false, pct = 60) =>
      detectFreshOrderBlocks(fob.bars.map((b, i) => i === 19 ? { ...b, ...extra } : b), {
        ...fobOptions, minAbsorptionVolumePercentile: pct,
        ...(required ? { darkPoolFilterMode: 'REQUIRED_MIN_SHARE' as const, minDarkPoolShare: 0.25 } : {}),
      }).freshOrderBlocks;
    const [base] = run({});
    near(base?.displacementZScore, fob.displacementZScore);
    near(base?.anchorPrice, fob.anchorPrice);
    near(base?.baseVolumePercentile, fob.baseVolumePercentile);
    expect(base?.darkPoolVolume).toBeNaN();
    expect(base?.darkPoolShare).toBeNaN();
    expect(base?.darkPoolFootprint).toBe(false);
    expect(run({ darkPoolVolume: 0 })[0]?.darkPoolShare).toBe(0);
    expect(run({ darkPoolVolume: 0 })[0]?.darkPoolFootprint).toBe(false);
    expect(run({ delta: 500, exchange: 4 }, false, 100)).toEqual([]);
    expect(run({}, true)).toEqual([]);
    expect(run({ darkPoolVolume: 249 }, true)).toEqual([]);
    expect(run({ darkPoolVolume: 1001 }, true)).toEqual([]);
    near(run({ darkPoolVolume: 250 }, true)[0]?.darkPoolShare, fob.reportedShare);
    expect(run({ exchange: 4 }, true)[0]?.darkPoolShare).toBe(1);
    for (const minDarkPoolShare of [0, -0.1, 1.01, Number.NaN]) {
      expect(detectFreshOrderBlocks(fob.bars, { ...fobOptions, darkPoolFilterMode: 'REQUIRED_MIN_SHARE',
        minDarkPoolShare }).status).toBe('NO_DATA');
    }
    if (base === undefined) throw new Error('Sin bloque de referencia');
    expect(detectFreshOrderBlocks(fob.bars, {
      ...fobOptions, minDisplacementZScore: base.displacementZScore,
      minAbsorptionVolumePercentile: fob.baseVolumePercentile,
    }).freshOrderBlocks).toEqual([base]);
  });

  it('nPOC por fecha NY, cierre anticipado, DST, barra abierta, mitigación y límite de activos', () => {
    const result = trackNakedPocs(intr.bars, npOptions);
    expect(result.status).toBe('OK');
    expect(result.closedBarCount).toBe(intr.rthBars);
    expect(result.sessions).toHaveLength(intr.sessions.length);
    intr.sessions.forEach((expected, i) => {
      const session = result.sessions[i];
      expect(session?.sessionDate).toBe(expected.sessionDate);
      near(session?.sessionPoc, expected.sessionPoc);
      near(session?.sessionVolume, expected.sessionVolume);
      expect(session?.mitigatedAtTime).toBe(expected.testedAtTime);
    });
    const limited = trackNakedPocs(intr.bars, { ...npOptions, maxActiveNakedPocs: 2 });
    expect(limited.activeNakedPocs).toHaveLength(2);
    intr.active.slice(-2).forEach((p, i) => { near(limited.activeNakedPocs[i]?.sessionPoc, p); });
    expect(trackNakedPocs(intr.bars, { ...npOptions, asOfUtcSec: asOfUtcSec - 301 })
      .sessions[1]?.isNaked).toBe(true);
    expect(trackNakedPocs(intr.bars.slice(0, 2), npOptions).status).toBe('NO_DATA');
    expect(trackNakedPocs(fob.bars, { ...npOptions, barSeconds: 86_400 }).status).toBe('NO_DATA');
    expect(() => trackNakedPocs([...intr.bars].reverse(), npOptions)).toThrow(/increasing/);
  });

  it('incluye el borde decimal de un tick y excluye un cruce que queda afuera', () => {
    const run = (high: number) => trackNakedPocs(intr.bars.slice(-6, -2).map((b, i) => {
      const price = i < 3 ? 100.1 : high;
      return { time: b.time, volume: 100, low: price, high: price, open: price, close: price };
    }), npOptions).sessions[0]?.isMitigated;
    expect(run(100)).toBe(true);
    expect(run(99.999)).toBe(false);
  });
});

describe('DET-FIX-0 · perfiles intradía', () => {
  it('conserva volumen en ambos motores, cada prefijo incremental y cada entrada de caché', () => {
    const cache = new DailySessionHistogramCache();
    const day = '2026-02-04';
    for (const mode of [hybrid, 'UNIFORM_BIN'] as const) {
      const expected = mode === hybrid ? alloc.hybrid : alloc.uniform;
      const raw = computeVolumeProfileAmt(alloc.bars, { asOfUtcSec, barSeconds: 60, tickSize: 1, allocationMode: mode });
      checkBins(raw.bins.map(b => b.volume), expected);
      near(raw.poc, expected.poc);
      const hist = buildSessionVolumeHistogram(day, alloc.bars, 60, 1, true, mode);
      checkBins(hist?.binVolumes ?? [], expected);
      near(hist?.totalVolume, expected.totalVolume);
      expect(cache.getOrComputeClosedSession('SPY', 60, true, 1, day, alloc.bars, mode)).toEqual(hist);
      expect(cache.get('SPY', 60, true, 1, day, mode)).toEqual(hist);
    }
    expect(cache.stats().size).toBe(2);
    const revised = alloc.bars.map((b, i) => i === 0 ? { ...b, vw: 105 } : b);
    checkBins(cache.getOrComputeClosedSession('SPY', 60, true, 1, day, revised, hybrid)?.binVolumes ?? [], alloc.revised);
    let prev: SessionVolumeHistogram | null = null;
    for (const [i, b] of alloc.bars.entries()) {
      prev = appendClosedBarToSessionHistogram(prev, b, day, 60, 1, true, hybrid);
      const expected = alloc.prefixes[i];
      if (expected === undefined) throw new Error('Falta prefijo');
      checkBins(prev?.binVolumes ?? [], expected);
    }
    expect(conserveHybridVolume([Number.NaN], 10)[0]).toBeNaN();
    const large = buildSessionVolumeHistogram(day, alloc.bars.map(b => ({ ...b, volume: b.volume * 1e6 })),
      60, 1, true, hybrid);
    near(large?.binVolumes.reduce((s, v) => s + v, 0), alloc.hybrid.totalVolume * 1e6);
  });

  it('declara RTH por defecto, permite ETH, excluye outliers del tick y conserva cobertura parcial', () => {
    const result = computeMultiHorizonVolumeProfile(vpInput);
    const dto = serializeMultiHorizonVolumeProfile(result);
    expect(dto.sessionScope).toBe('RTH_ONLY');
    expect(dto.tickSize).toBe(tickSize);
    expect(dto.methodology).toBe('OHLCV_TRIANGULAR_VW_HYBRID');
    expect(dto.horizons['252R'].methodology).toBe('OHLCV_UNIFORM_BIN');
    near(dto.horizons['1D'].poc, intr.rthToday.poc);
    for (const k of ['5D', '20D'] as const) {
      expect(dto.horizons[k].coverageStatus).toBe('PARTIAL');
      expect(dto.horizons[k].sessionsCovered).toBe(4);
      near(dto.horizons[k].totalVolume, intr.recentTotal);
    }
    const ext = computeMultiHorizonVolumeProfile({ ...vpInput, rthOnly: false });
    expect(ext.sessionScope).toBe('RTH_PLUS_ETH');
    expect(ext.horizons['20D'].totalVolume).toBeGreaterThan(intr.recentTotal);
    const outlier = { open: 2, high: 2, low: 2, close: 2, volume: 1 };
    const after = intr.bars.slice(0, -1).concat([{ ...outlier, time: asOfUtcSec }]);
    expect(computeMultiHorizonVolumeProfile({ ...vpInput, bars1m: after, bars5m: after })).toEqual(result);
    const prior = intr.bars.slice(0, -4);
    const eth = [...prior, { ...outlier, time: asOfUtcSec - 1200 }];
    expect(computeMultiHorizonVolumeProfile({ ...vpInput, bars1m: eth, bars5m: eth }).tickSize).toBe(tickSize);
    const today = intr.bars.slice(-3);
    const sparse = computeMultiHorizonVolumeProfile({ ...vpInput, bars1m: today, bars5m: today });
    expect(sparse.horizons['5D'].coverageStatus).toBe('UNAVAILABLE');
    expect(sparse.horizons['20D'].coverageStatus).toBe('UNAVAILABLE');
    expect(result.liveSeed).not.toBeNull();
    if (result.liveSeed === null) throw new Error('Falta semilla');
    checkBins(result.liveSeed.current1dHistogram?.binVolumes ?? [], intr.rthToday);
    const next = advanceMultiHorizonVpLiveOnClosed1m(createMultiHorizonVpLiveState(result.liveSeed),
      { ...outlier, time: asOfUtcSec, open: 115, close: 115, high: 115, low: 115 }, asOfUtcSec + 60);
    expect(next.profile5d?.coverageStatus).toBe('PARTIAL');
    near(next.profile5d?.totalVolume, intr.recentTotal + 1);
  });

  it('al abrir NY solo agrega la sesión al 20D con cinco minutos consecutivos', () => {
    const open = asOfUtcSec - 600;
    const minutes = Array.from({ length: 5 }, (_, i) => ({
      time: open + 60 * i, open: 115, high: 116, low: 115, close: 115, volume: 180,
    }));
    for (const missing of [false, true]) {
      const seed = computeMultiHorizonVolumeProfile({ ...vpInput, asOfUtcSec: open + 120,
        bars1m: [...intr.bars.slice(0, -3), ...minutes.slice(0, missing ? 1 : 2)],
      }).liveSeed;
      if (seed === null) throw new Error('Falta semilla al abrir');
      let state = createMultiHorizonVpLiveState(seed);
      for (const b of minutes.slice(2)) state = advanceMultiHorizonVpLiveOnClosed1m(state, b, b.time + 60);
      if (missing) {
        expect(state.profile20d).toBeNull();
      } else {
        expect(state.profile20d?.sessionsCovered).toBe(4);
        expect(state.profile20d?.coverageStatus).toBe('PARTIAL');
        near(state.profile20d?.totalVolume, intr.recentTotal - 300);
      }
    }
  });
});

const offline: FetchFn = () => Promise.resolve({ ok: true, status: 200, text: '{"status":"OK","results":[]}' });

async function hydrated(summary: number | null, cores: number): Promise<InstitutionalAvwapRuntime> {
  const provider = new InstitutionalCatalystProvider({
    nowMsFn, env: {}, oratsApiKeys: ['offline'], stocksMassiveFetchFn: offline, optionsMassiveFetchFn: offline,
    fmpApiKey: null,
    oratsFetchFn: url => {
      const path = new URL(url).pathname;
      const row = { ticker: 'SPY', tradeDate: '2026-03-10', iv30d: 0.2 };
      const data = path.endsWith('/live/summaries') ? [{ ...row, contango: summary }]
        : path.endsWith('/cores') ? [{ ...row, contango: cores }] : [];
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ data }),
        text: () => Promise.resolve(JSON.stringify({ data })) });
    },
  });
  const runtime = new InstitutionalAvwapRuntime({ nowMsFn, catalystProvider: provider, historicalService: null });
  await runtime.hydrateSymbol('SPY', { bars1d: fob.bars });
  return runtime;
}

describe('DET-FIX-0 · integración offline', () => {
  it('respeta ±1e6, pone el centinela en cuarentena y no lo sustituye con cores o contexto anterior', async () => {
    for (const { summary, cores, expected } of ref.contango) {
      const runtime = await hydrated(summary, cores);
      expect(runtime.getCachedSummaryContango('SPY', 0.56)).toBe(expected);
    }
    const empty = new InstitutionalAvwapRuntime({ nowMsFn, catalystProvider: null, historicalService: null });
    expect(empty.getCachedSummaryContango('SPY')).toBeNull();
    expect(empty.getCachedSummaryContango('SPY', Number.POSITIVE_INFINITY)).toBeNull();
    expect(empty.getCachedSummaryContango('SPY', Number.NaN)).toBeNull();
  });

  it('usa el mismo contango saneado en snapshot y exportación, aun con gamma positiva', async () => {
    const scores: number[] = [];
    for (const summary of [0, 3.4028234663852886e40, 0.21]) {
      const rt = await hydrated(summary, 0.7);
      rt.updateMarketContext('SPY', {
        asOfUtcSec, spot: 105, atr14: 4, dollarVol20d: 100_000_000, netGex: 1_000_000,
        callWallStrike: 105, putWallStrike: 100, zeroGamma: 99, vpPoc: 105, vpVah: 108, vpVal: 100,
        vpHvns: [105], vpLvns: [], cvdAbsorptionScore: 0.35, cvdDirectionalAlignment: 0.6, bucketRvolZ: 1,
        contango: null, spyIv30dDec: 0.18, bars1d: fob.bars,
      });
      const ctx = rt.getSnapshotContext('SPY');
      const exported = rt.getOptionsExportPayload('SPY');
      expect(ctx?.gammaRegime).toBe('POSITIVE_GAMMA');
      expect(exported?.activeAnchors.length).toBeGreaterThan(0);
      const s = ctx?.bounceConfluenceScore;
      const a = exported?.activeAnchors[0]?.confluence.bounceConfluenceScore;
      if (s === undefined || s === null || a === undefined) throw new Error('Falta confluencia');
      scores.push(s, a);
    }
    expect(scores.slice(2, 4)).toEqual(scores.slice(0, 2));
    expect(scores[4]).toBeGreaterThan(scores[0] ?? Number.NaN);
    expect(scores[5]).toBeGreaterThan(scores[1] ?? Number.NaN);
  });

  it('MarketRuntime alimenta nPOC 5m, FOB diario, VP RTH y AVWAP sin red ni TRF inventado', async () => {
    const avwap = await hydrated(0.21, 0.7);
    const update = vi.spyOn(avwap, 'updateMarketContext');
    const runtime = new MarketRuntime({
      apiKey: 'offline', fetchFn: offline, enableWs: false, nowMsFn, fmpConfig: resolveFmpConfig({}),
      institutionalAvwapRuntime: avwap, enableInstitutionalAvwapRefresh: false, oratsClient: null,
      loadBarsFn: async req => {
        const empty = await loadBars({ ...req, fetchFn: offline });
        const bars = req.timeframe === '1D' ? fob.bars : req.timeframe === '5m' ? intr.bars : [];
        return { ...empty, bars };
      },
    });
    const snap = await runtime.getSnapshot('SPY', { prefetch: false });
    const engines = snap.terminalEngines;
    expect(update.mock.calls.find(([symbol]) => symbol === 'SPY')?.[1].contango).toBe(0.21);
    expect(engines?.nakedPocs?.barSeconds).toBe(300);
    expect(engines?.nakedPocs?.status).toBe('OK');
    expect(engines?.nakedPocs?.tickSize).toBe(tickSize);
    expect(engines?.nakedPocs?.activeNakedPocs.length).toBe(intr.active.length);
    intr.active.forEach((p, i) => { near(engines?.nakedPocs?.activeNakedPocs[i]?.sessionPoc, p); });
    expect(engines?.orderBlocks?.barSeconds).toBe(86_400);
    expect(engines?.orderBlocks?.status).toBe('OK');
    expect(engines?.orderBlocks?.freshOrderBlocks[0]?.darkPoolShare).toBe(fob.darkPoolShare);
    expect(engines?.orderBlocks?.freshOrderBlocks[0]?.darkPoolVolume).toBe(fob.darkPoolVolume);
    expect(engines?.volumeProfilesByHorizon?.sessionScope).toBe('RTH_ONLY');
    expect(engines?.volumeProfilesByHorizon?.horizons['20D'].coverageStatus).toBe('PARTIAL');
    expect(engines?.volumeProfilesByHorizon?.horizons['20D'].methodology).toBe('OHLCV_TRIANGULAR_VW_HYBRID');
    near(engines?.volumeProfilesByHorizon?.horizons['20D'].totalVolume, intr.recentTotal);
  });
});
