import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, expect, it, vi } from 'vitest';
import * as optimizer from '../src/core/terminal/structureOptimizer.js';
import { evaluateDr7ConfluenceSnapshot as evaluate, toDr7ConfluenceSnapshotDto } from '../src/core/confluence/bridge.js';
import type { Dr7ConfluenceBridgeInput } from '../src/core/confluence/types.js';
import type { Bar } from '../src/core/types.js';
import type { FetchFn } from '../src/data/types.js';
import { loadBars } from '../src/data/loader.js';
import { MarketRuntime } from '../src/server/marketRuntime.js';
import { Dr7ConfluenceRuntime } from '../src/server/confluence/dr7ConfluenceRuntime.js';
import { resolveFmpConfig } from '../src/server/fmpClient.js';

const ref = JSON.parse(readFileSync('fixtures/det_fix3_reference.json', 'utf8')) as {
  clusters: { levels: optimizer.SpatialLevelInput[]; radius: number; centroid: number; strength: number;
    expectedReaction: string; triggerAligned: boolean; triggerBonus: number }[];
  observations: { kind: string; f3: NonNullable<Dr7ConfluenceBridgeInput['f3']>; strength: number;
    direction: number; bullish: number; bearish: number }[];
  participation: { rvolZ?: number; vwmaDeltaAtr?: number; strength: number }[];
};
const base = {
  symbol: 'SPY', timeframe: '1D', marketProfile: 'US_EQUITY_OPTIONS', emitUtcSec: 1773236400,
  spot: 100, atr14: 2, f1: { emaRibbonAlignmentSigned: 0.6 },
} as const;
const near = (actual: number, expected: number): void => {
  expect(Math.abs(actual - expected)).toBeLessThanOrEqual(1e-9);
};
const web = createRequire(new URL('../web/package.json', import.meta.url));
const react = web('react') as { createElement(type: unknown, props: unknown): unknown };
const renderer = web('react-dom/server') as { renderToStaticMarkup(node: unknown): string };

describe('DET-FIX-3 · geometría', () => {
  it('normaliza 90 puntos a 100 sin bono de flujo ni dependencia del lado del spot', () => {
    for (const c of ref.clusters) {
      c.levels.forEach(level => Object.freeze(level));
      const levels = Object.freeze(c.levels);
      for (const spot of [98, 100, 102]) {
        const data = { spot, atr: 2, levels, clusterRadiusAtr: c.radius };
        const unboosted = optimizer.detectSpatialConfluenceClusters(data).strongestClusterStrength;
        for (const sign of [-1, 0, 1, NaN]) {
          const input = Object.freeze({ ...data, trigger: { cvdSlopeSign: sign, optionsDeltaFlowSign: sign } });
          const legacy = optimizer.detectSpatialConfluenceClusters(input);
          expect(legacy).toEqual(optimizer.detectSpatialConfluenceClusters({ ...input, scoringMode: 'LEGACY_DIRECTIONAL' }));
          const out = optimizer.detectSpatialConfluenceClusters({ ...input, scoringMode: 'NEUTRAL_PROXIMITY' });
          expect(out.clusters).toHaveLength(1);
          const cluster = out.clusters[0];
          if (!cluster) throw new Error('Falta el cluster');
          expect(cluster.expectedReaction).toBe(c.expectedReaction);
          expect(cluster.triggerAligned).toBe(c.triggerAligned);
          near(cluster.centroidPrice, c.centroid);
          near(cluster.clusterStrength, c.strength);
          near(cluster.clusterStrength * 0.9 - unboosted, c.triggerBonus);
          expect(cluster.clusterStrength).toBeLessThanOrEqual(100);
        }
      }
    }
  });
});

describe('DET-FIX-3 · DR-7', () => {
  it('preserva fuerzas y zonas con todas las fuentes F2/F3 en ambos sentidos', () => {
    for (const obs of ref.observations) {
      for (const { strength, ...participation } of ref.participation) {
        for (const sign of [-1, 1] as const) {
          const f2 = Object.freeze({ ...participation, participationDirection: sign,
            ...(participation.vwmaDeltaAtr === undefined ? {} : { vwmaDeltaAtr: sign * participation.vwmaDeltaAtr }) });
          const input = Object.freeze({ ...base, f2, f3: Object.freeze(obs.f3) });
          const legacy = evaluate(input);
          const snapshot = evaluate({ ...input, neutralizeUnvalidatedDirections: true });
          const vector = snapshot.familyVector;
          const entries = vector.familyResults;
          const f2Result = entries.F2_VOLUME_PARTICIPATION;
          const f3Result = entries.F3_STRUCTURE_COST_BASIS;
          expect(vector.bullishFamiliesCount).toBe(obs.bullish);
          expect(vector.bearishFamiliesCount).toBe(obs.bearish);
          expect(f2Result).toMatchObject({ availability: 'OBSERVED', direction: obs.direction });
          expect(f3Result).toMatchObject({ availability: 'OBSERVED', direction: obs.direction });
          near(f2Result.hardMaxStrength01, strength);
          near(f3Result.hardMaxStrength01, obs.strength);
          expect(snapshot.visualZones).toEqual(legacy.visualZones);
          if (obs.kind !== 'hvn') expect(snapshot.visualZones.allSelectedZones.length).toBeGreaterThan(0);
          expect(entries).toEqual({ ...legacy.familyVector.familyResults,
            F2_VOLUME_PARTICIPATION: { ...legacy.familyVector.familyResults.F2_VOLUME_PARTICIPATION, direction: 0 },
            F3_STRUCTURE_COST_BASIS: { ...legacy.familyVector.familyResults.F3_STRUCTURE_COST_BASIS, direction: 0 } });
        }
      }
    }
  });

  it('no convierte una ausencia en cobertura', () => {
    const { familyResults } = evaluate({ ...base, neutralizeUnvalidatedDirections: true,
      f2: { rvolZ: NaN }, f3: { sessionLevels: { pdh: NaN } } }).familyVector;
    for (const entry of [familyResults.F2_VOLUME_PARTICIPATION, familyResults.F3_STRUCTURE_COST_BASIS]) {
      expect(entry.availability).toBe('MISSING');
      expect(entry.hardMaxStrength01).toBeNaN();
    }
  });

  it('conserva OBSERVED y fuerza con dirección NEUTRAL en el panel', async () => {
    const snapshot = toDr7ConfluenceSnapshotDto(evaluate({ ...base,
      neutralizeUnvalidatedDirections: true, f2: { rvolZ: 2, participationDirection: 1 },
      f3: { sessionLevels: { pdh: 100.75 }, volumeProfile: { vah: 101 }, primaryAvwapPrice: 98 } }));
    const spec = '../web/src/components/stock-detail/dr7ConfluenceViewModel.ts';
    const { buildDr7ConfluenceViewModel } = await import(/* @vite-ignore */ spec) as {
      buildDr7ConfluenceViewModel: (dto: typeof snapshot) => {
        bullishFamiliesCount: number; bearishFamiliesCount: number;
        families: { family: string; hardMaxStrength01: number | null; hardMaxStrengthLabel: string }[];
      };
    };
    const vm = buildDr7ConfluenceViewModel(snapshot);
    expect([vm.bullishFamiliesCount, vm.bearishFamiliesCount]).toEqual([1, 0]);
    const name = '../web/src/components/stock-detail/Dr7ConfluencePanel.tsx';
    const mod = await import(/* @vite-ignore */ name) as { Dr7ConfluencePanel: unknown };
    const html = renderer.renderToStaticMarkup(react.createElement(mod.Dr7ConfluencePanel, { snapshot, currencySymbol: 'USD' }));
    for (const family of ['F2_VOLUME_PARTICIPATION', 'F3_STRUCTURE_COST_BASIS']) {
      const row = vm.families.find(r => r.family === family);
      expect(row).toMatchObject({ availability: 'OBSERVED', direction: 0, directionLabel: 'NEUTRAL' });
      if (!row) throw new Error(family);
      expect(row.hardMaxStrength01).toBeGreaterThan(0);
      const section = html.split(`data-qot-dr7-family="${family}"`)[1]?.split('data-qot-dr7-family=')[0];
      expect(section).toContain('data-qot-dr7-availability="OBSERVED"');
      expect(section).toContain(row.hardMaxStrengthLabel);
      expect(section).toContain('NEUTRAL');
    }
  });
});

describe('DET-FIX-3 · integración US offline', () => {
  it('activa el modo neutral en MarketRuntime incluso sin barras BVC', async () => {
    const f = JSON.parse(readFileSync('fixtures/det_fix0_reference.json', 'utf8')) as {
      fob: { bars: Bar[] }; intraday: { asOfUtcSec: number; bars: Bar[] };
    };
    const offline: FetchFn = () => Promise.resolve({ ok: true, status: 200, text: '{"status":"OK","results":[]}' });
    const bridge = vi.spyOn(Dr7ConfluenceRuntime.prototype, 'evaluate');
    const clusters = vi.spyOn(optimizer, 'detectSpatialConfluenceClusters');
    const measurements: number[][] = [];
    try {
      for (const intraday of [[], f.intraday.bars]) {
        const runtime = new MarketRuntime({
          apiKey: 'offline', enableWs: false, fetchFn: offline, fmpConfig: resolveFmpConfig({}),
          nowMsFn: () => f.intraday.asOfUtcSec * 1000, enableInstitutionalAvwapRefresh: false, oratsClient: null,
          loadBarsFn: async req => ({ ...await loadBars({ ...req, fetchFn: offline }),
            bars: req.timeframe === '1D' ? f.fob.bars : req.timeframe === '5m' ? intraday : [] }),
        });
        const snap = await runtime.getSnapshot('SPY', { prefetch: false });
        const args = bridge.mock.calls.at(-1)?.[0];
        expect(args?.neutralizeUnvalidatedDirections).toBe(true);
        const z = args?.f2?.rvolZ;
        const participation = snap.dr7Confluence?.familyVector.familyResults.F2_VOLUME_PARTICIPATION;
        expect(participation?.availability).toBe('OBSERVED');
        const strength = participation?.hardMaxStrength01;
        if (z == null || strength == null || !Number.isFinite(z) || !Number.isFinite(strength)) {
          throw new Error('RVOL diario o fuerza ausente');
        }
        expect(strength).toBeGreaterThan(0);
        measurements.push([z, strength]);
        expect(args?.f2).not.toHaveProperty('participationDirection');
        expect(snap.dr7Confluence?.familyVector.familyResults.F2_VOLUME_PARTICIPATION.direction).toBe(0);
        expect(snap.dr7Confluence?.familyVector.familyResults.F3_STRUCTURE_COST_BASIS.direction).toBe(0);
      }
      expect(measurements[0]).toEqual(measurements[1]);
      expect(clusters.mock.calls.length).toBeGreaterThan(0);
      for (const [input] of clusters.mock.calls) {
        expect(input.scoringMode).toBe('NEUTRAL_PROXIMITY');
        expect(input.trigger).toBeUndefined();
        for (const level of input.levels) {
          if (level.category !== 'OPTIONS_DEALER') expect(level.expectedReaction).toBe('MAGNET_NEUTRAL');
        }
      }
    } finally {
      bridge.mockRestore();
      clusters.mockRestore();
    }
  });

  it('renderiza el radar descriptivo sin acento verde de confirmación', async () => {
    const name = '../web/src/components/stock-detail/ExecutionBottomDeck.tsx';
    const mod = await import(/* @vite-ignore */ name) as { ExecutionBottomDeck: unknown };
    const html = renderer.renderToStaticMarkup(react.createElement(mod.ExecutionBottomDeck, {
      deck: { spot: 100, atr14: 2, market: 'US', ticker: 'SPY', currencySymbol: 'USD', orderBook24h: null },
      keyLevels: { poc: 100.1, vah: 101, val: 99, nakedPocs: [], orderBlocks: [], fvgs: [] },
    }));
    const radar = html.split('Radar de Proximidad Estructural (&lt; 0.15 ATR)')[1]?.split('Arbitraje, Catalizadores')[0];
    expect(radar).toContain('Referencia descriptiva · sin señal operativa');
    expect(radar).toContain('bg-[#93C5FD]/10');
    expect(radar).not.toContain('#2EDC7E');
  });
});
