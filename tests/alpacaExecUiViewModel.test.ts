import { describe, expect, it } from 'vitest';
import type { ComboPositionViewDto } from '../src/core/execution/types.js';
import {
  canonicalOptionSymbol, clampFloatingWindowPosition, comboDte, contextDecimal, createBridgeLegs,
  formatExecValue, previewSeconds, readGammaRegime, shortStrikeDistance, templateSlots, totalNaturalPnl,
} from '../web/src/components/execution/alpacaExecViewModel.js';

const sample: ComboPositionViewDto = {
  source: 'HEURISTIC', strategyId: 'example', strategyType: 'BEAR_CALL_CREDIT', underlying: 'SPY',
  expiration: '2026-12-18', openQty: 3, entryNetPriceSigned: '1.10',
  legs: [{ symbol: 'SPY261218C00605000', side: 'sell', ratioQty: 1 },
    { symbol: 'SPY261218C00610000', side: 'buy', ratioQty: 1 }],
  unrealizedPnlNatural: '-0.100001',
};
const day = Date.parse('2026-12-11T04:59:59Z');

describe('Alpaca execution view model', () => {
  it.each([
    [{ x: -5, y: -2 }, { width: 320, height: 120 }, { width: 1024, height: 720 }, { x: 0, y: 0 }],
    [{ x: 1024, y: 720 }, { width: 320, height: 120 }, { width: 1024, height: 720 }, { x: 704, y: 600 }],
    [{ x: 700, y: 600 }, { width: 440, height: 620 }, { width: 360, height: 560 }, { x: 0, y: 0 }],
    [{ x: 700, y: 600 }, { width: 350, height: 420 }, { width: 360, height: 560 }, { x: 10, y: 140 }],
    [{ x: 120, y: 48 }, { width: 350, height: 420 }, { width: 850, height: 560 }, { x: 120, y: 48 }],
  ])('clamps drag and resize for position %j', (pos, win, viewport, expected) => {
    expect(clampFloatingWindowPosition(Object.freeze(pos), Object.freeze(win), Object.freeze(viewport))).toEqual(expected);
  });

  it('renders absent data honestly and keeps exact signed P&L', () => {
    for (const value of [null, undefined, Number.NaN, Number.POSITIVE_INFINITY, '', 'NaN']) {
      expect(formatExecValue(value, '%')).toBe('—');
      expect(contextDecimal(value)).toBeNull();
    }
    expect(totalNaturalPnl(null)).toBeNull();
    expect(totalNaturalPnl([sample, { ...sample, unrealizedPnlNatural: null }])).toBeNull();
    expect(totalNaturalPnl([sample, { ...sample, unrealizedPnlNatural: '0.100000' }])).toBe('-0.000001');
    expect(formatExecValue('0')).toBe('0.00');
    expect(contextDecimal(1.125)).toBe('1.125');
    expect(readGammaRegime({ gammaRegime: 'POSITIVE' })).toBe('POSITIVE');
    expect(readGammaRegime({ gammaRegime: Number.NaN })).toBeNull();
  });

  it('keeps OCC provider identity, direction and integer ratios', () => {
    expect(canonicalOptionSymbol('O:SPY   261218C00605000')).toBe('SPY261218C00605000');
    expect(canonicalOptionSymbol('SPY-CALL')).toBeNull();
    const legs = [
      { symbol: 'O:SPY261218C00605000', side: 'sell', expiration: '2026-12-18', strike: 605, optionType: 'C', qty: 6 },
      { symbol: 'SPY   261218C00610000', side: 'buy', expiration: '2026-12-18', strike: 610, optionType: 'C', qty: 3 },
    ] as const;
    expect(createBridgeLegs('SPY', legs)).toEqual({
      qty: 3, legs: [{ symbol: legs[0].symbol.slice(2), side: 'sell', ratioQty: 2 },
        { symbol: 'SPY261218C00610000', side: 'buy', ratioQty: 1 }],
    });
    expect(createBridgeLegs('QQQ', legs)).toBeNull();
    expect(createBridgeLegs('SPY', [{ ...legs[0], strike: 604 }, legs[1]])).toBeNull();
    expect(createBridgeLegs('SPY', [legs[0], legs[0]])).toBeNull();
    expect(createBridgeLegs('SPY', [legs[0], { ...legs[1], expiration: '2027-01-15' }])).toBeNull();
    expect(templateSlots('IRON_CONDOR')).toEqual([['P', 'buy'], ['P', 'sell'], ['C', 'sell'], ['C', 'buy']]);
    expect(templateSlots('CUSTOM_DEFINED')).toEqual([]);
  });

  it('uses the ET date boundary and avoids zero-based distances', () => {
    expect(comboDte(sample.expiration, day)).toBe(8);
    expect(comboDte(sample.expiration, day + 1_000)).toBe(7);
    expect(comboDte('2026-02-30', day)).toBeNull();
    expect(shortStrikeDistance(sample, 600)).toBeCloseTo(0.8333333333333333, 12);
    expect(shortStrikeDistance(sample, 0)).toBeNull();
    expect(shortStrikeDistance(sample, null)).toBeNull();
  });

  it('never shows a negative expiry countdown', () => {
    expect(previewSeconds(31_000, 1_000)).toBe(30);
    expect(previewSeconds(31_000, 30_750)).toBe(1);
    expect(previewSeconds(31_000, 31_001)).toBe(0);
    expect(previewSeconds(null, 31_001)).toBeNull();
  });
});
