import { describe, expect, it } from 'vitest';
import { atrGaussianKernel, computeConfluenceContext } from '../src/core/avwap/confluence.js';
import { InstitutionalAvwapRuntime } from '../src/server/avwap/institutionalAvwapRuntime.js';

const base = { avwapPrice: 100, spotPrice: 100, atr14: 2, dollarVol20d: 1_000_000 };

describe('institutional AVWAP confluence', () => {
  it.each([0, Number.NaN])('propagates invalid ATR %s even with a level at the anchor', (atr14) => {
    const result = computeConfluenceContext({ ...base, atr14, putWall: 100, spyIv30dDec: 0.2 });
    expect(atrGaussianKernel(100, 100, atr14)).toBeNaN();
    expect(result.bounceConfluenceScore).toBeNaN();
    expect(result.breakoutConfluenceScore).toBeNaN();
    expect(result.netGexNormalizedG).toBeNaN();
    expect(result.g0DollarVolScale).toBeNaN();
    expect(result.bounceMultiplier).toBeNaN();
    expect(result.breakoutMultiplier).toBeNaN();
    expect(Object.values(result.spatialKernels)).toHaveLength(8);
    for (const kernel of Object.values(result.spatialKernels)) expect(kernel).toBeNaN();
    expect(result.alignedLevels).toEqual([]);
    expect(result.gammaRegime).toBe('UNKNOWN');
    expect(result.volRegime).toBe('MID_VOL');
    expect(result.meanReversionContextActive).toBe(false);
  });

  it('counts a coincident profile once and retains weights of absent structural levels', () => {
    const result = computeConfluenceContext({
      ...base, vpPoc: 100, vpHvns: [100, 100], vpLvns: [100, 100],
    });
    // All present kernels are exactly one. The only contributions are VP and LVN.
    expect(result.bounceConfluenceScore).toBeCloseTo(100 * 35 / 75, 10);
    expect(result.breakoutConfluenceScore).toBeCloseTo(100 * 25 / 60, 10);
    expect(result.spatialKernels.putWall).toBe(0);
    expect(result.spatialKernels.zeroGamma).toBe(0);
  });

  it('drops the snapshot when a previously valid market context receives zero or NaN ATR', () => {
    const runtime = new InstitutionalAvwapRuntime({ historicalService: null, catalystProvider: null });
    const market = {
      asOfUtcSec: 1_700_000_000, spot: 100, atr14: 2, dollarVol20d: base.dollarVol20d,
      netGex: null, callWallStrike: null, putWallStrike: null, zeroGamma: null,
      vpPoc: null, vpVah: null, vpVal: null, vpHvns: [], vpLvns: [],
      cvdAbsorptionScore: null, cvdDirectionalAlignment: null, bucketRvolZ: null,
      contango: null, spyIv30dDec: null,
    };
    for (const atr14 of [0, Number.NaN]) {
      runtime.updateMarketContext('SPY', market);
      expect(runtime.getSnapshotContext('SPY')).not.toBeNull();
      runtime.updateMarketContext('SPY', { ...market, atr14 });
      expect(runtime.getSnapshotContext('SPY')).toBeNull();
    }
  });

  it('includes a band-only alignment in the reversion flag while preserving both scores', () => {
    const inputs = { ...base, callWall: 104, netGex: 10_000, contango: 0.1 };
    const centerOnly = computeConfluenceContext(inputs);
    const withBands = computeConfluenceContext({ ...inputs, sigmaHybrid: 2 });
    expect(centerOnly.meanReversionContextActive).toBe(false);
    expect(withBands.meanReversionContextActive).toBe(true);
    expect(withBands.bounceConfluenceScore).toBe(centerOnly.bounceConfluenceScore);
    expect(withBands.breakoutConfluenceScore).toBe(centerOnly.breakoutConfluenceScore);
  });
});
