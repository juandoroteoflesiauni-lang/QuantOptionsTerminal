import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  buildDeterministicClientOrderId, computeCloseComboQty, computeComboCloseValuation, computeComboPricing,
  evaluateDefinedRisk, formatMicrosToDecimal, formatOccSymbol, gcdPositiveInts, groupOptionPositions,
  normalizeCoprimeLegRatios, parseDecimalToMicros, parseOccSymbol, parsePositiveDecimalToMicros,
  roundToTickMicros, serializeAlpacaMlegOrder,
} from '../src/core/execution/index.js';
import type {
  BrokerPositionInput, ComboQuoteLeg, DefinedRiskInput, LedgerComboInput, LegIntentInput,
  SerializeAlpacaMlegInput, TickRounding,
} from '../src/core/execution/index.js';

type QuoteWire = Omit<ComboQuoteLeg, 'bidMicros' | 'askMicros'> & {
  readonly bidMicros: string | null;
  readonly askMicros: string | null;
};
type RiskWire = Omit<DefinedRiskInput, 'openPositionsBySymbol' | 'limitPriceAbsMicros'
  | 'buyingPowerMicros' | 'equityMicros' | 'comboPricing'> & {
  readonly openPositionsBySymbol: readonly (readonly [string, number])[];
  readonly limitPriceAbsMicros: string;
  readonly buyingPowerMicros: string;
  readonly equityMicros: string;
  readonly comboPricing?: { readonly naturalSigned: string; readonly passiveSigned: string };
};
type Vector = { readonly id: string; readonly expected: unknown } & (
  | { readonly operation: 'decimal' | 'occ'; readonly input: { readonly raw: string } }
  | { readonly operation: 'format'; readonly input: { readonly micros: string; readonly minDecimals: number } }
  | { readonly operation: 'round'; readonly input: {
      readonly micros: string; readonly tickMicros: string; readonly mode: TickRounding } }
  | { readonly operation: 'gcd'; readonly input: { readonly values: readonly number[] } }
  | { readonly operation: 'normalize'; readonly input: { readonly qty: number; readonly legs: readonly LegIntentInput[] } }
  | { readonly operation: 'order'; readonly input: SerializeAlpacaMlegInput }
  | { readonly operation: 'quotes'; readonly input: { readonly legs: readonly QuoteWire[] } }
  | { readonly operation: 'valuation'; readonly input: {
      readonly legs: readonly QuoteWire[]; readonly entryMicros: string | null; readonly qty: number } }
  | { readonly operation: 'closeQty'; readonly input: { readonly qty: number; readonly percent: 50 | 100 } }
  | { readonly operation: 'risk'; readonly input: RiskWire }
  | { readonly operation: 'group'; readonly input: {
      readonly positions: readonly BrokerPositionInput[]; readonly ledger: readonly LedgerComboInput[] } }
);

const vectors = JSON.parse(readFileSync(new URL('../fixtures/alpaca_exec_reference.json', import.meta.url), 'utf8')) as readonly Vector[];

function deepFreeze(value: unknown): void {
  if (typeof value !== 'object' || value === null) return;
  for (const child of Object.values(value) as unknown[]) deepFreeze(child);
  Object.freeze(value);
}

function toQuoteLegs(legs: readonly QuoteWire[]): readonly ComboQuoteLeg[] {
  const converted = legs.map(leg => ({
    ...leg, bidMicros: leg.bidMicros === null ? null : BigInt(leg.bidMicros),
    askMicros: leg.askMicros === null ? null : BigInt(leg.askMicros),
  }));
  deepFreeze(converted);
  return converted;
}

function verifyVector(vector: Vector): unknown {
  switch (vector.operation) {
    case 'decimal': {
      const parsed = parseDecimalToMicros(vector.input.raw);
      return { micros: parsed, positive: parsePositiveDecimalToMicros(vector.input.raw),
        formatted: parsed === null ? null : formatMicrosToDecimal(parsed) };
    }
    case 'format': return formatMicrosToDecimal(BigInt(vector.input.micros), vector.input.minDecimals);
    case 'round': return roundToTickMicros(BigInt(vector.input.micros), BigInt(vector.input.tickMicros), vector.input.mode);
    case 'gcd': return gcdPositiveInts(vector.input.values);
    case 'occ': {
      const parsed = parseOccSymbol(vector.input.raw);
      if (parsed !== null) {
        expect(formatOccSymbol(parsed)).toEqual(parsed);
        expect(parseOccSymbol(parsed.paddedSymbol)).toEqual(parsed);
      }
      return parsed;
    }
    case 'normalize': return normalizeCoprimeLegRatios(vector.input.qty, vector.input.legs);
    case 'order': {
      try {
        const order = serializeAlpacaMlegOrder(vector.input);
        expect(order.client_order_id).toBe(buildDeterministicClientOrderId(vector.input));
        return { order };
      } catch (error) {
        if (!(error instanceof RangeError)) throw error;
        return { reason: error.message };
      }
    }
    case 'quotes': return computeComboPricing(toQuoteLegs(vector.input.legs));
    case 'valuation': {
      const { legs, entryMicros, qty } = vector.input;
      return computeComboCloseValuation(toQuoteLegs(legs), entryMicros === null ? null : BigInt(entryMicros), qty);
    }
    case 'closeQty': return computeCloseComboQty(vector.input.qty, vector.input.percent);
    case 'risk': {
      const { comboPricing, ...risk } = vector.input;
      const positions = new Map(risk.openPositionsBySymbol);
      const result = evaluateDefinedRisk({
        ...risk, openPositionsBySymbol: positions, limitPriceAbsMicros: BigInt(risk.limitPriceAbsMicros),
        buyingPowerMicros: BigInt(risk.buyingPowerMicros), equityMicros: BigInt(risk.equityMicros),
        ...(comboPricing === undefined ? {} : { comboPricing: {
          naturalSigned: BigInt(comboPricing.naturalSigned), passiveSigned: BigInt(comboPricing.passiveSigned),
        } }),
      });
      expect([...positions]).toEqual(risk.openPositionsBySymbol);
      return result;
    }
    case 'group': {
      const grouped = groupOptionPositions(vector.input.positions, vector.input.ledger);
      expect(new Set(grouped.combos.map(combo => combo.strategyId)).size).toBe(grouped.combos.length);
      for (const combo of grouped.combos.filter(item => item.source === 'HEURISTIC')) {
        expect(buildDeterministicClientOrderId({
          env: 'PAPER', strategyId: combo.strategyId, action: 'REDUCE', nonce: 'deadbeef',
        }).length).toBeLessThanOrEqual(48);
      }
      return grouped;
    }
    default: throw new Error('Unexpected fixture operation');
  }
}

function verifyExpected(actual: unknown, expected: unknown): void {
  const serialized = JSON.stringify(actual, (field, value: unknown): unknown => {
    if (typeof value === 'bigint') return value.toString();
    if (typeof value === 'number') expect(Number.isFinite(value)).toBe(true);
    const expectedRecord = expected as Readonly<Record<string, unknown>> | null;
    if (typeof value === 'number' && ['spreadPctOfMid', 'creditCapturedPct', 'riskPctOfEquity'].includes(field)
        && typeof expectedRecord?.[field] === 'number') {
      const reference = expectedRecord[field];
      const difference = Math.abs(value - reference);
      expect(difference).toBeLessThanOrEqual(1e-9);
      if (reference !== 0) expect(difference / Math.abs(reference)).toBeLessThanOrEqual(1e-9);
      return reference;
    }
    return value;
  });
  expect(JSON.parse(serialized) as unknown).toEqual(expected);
}

describe('Alpaca execution core against the independent Decimal/Fraction reference', () => {
  it('covers at least 45 independent vectors with unique identifiers', () => {
    expect(vectors.length).toBeGreaterThanOrEqual(45);
    expect(new Set(vectors.map(vector => [vector.operation, vector.id].join('/'))).size).toBe(vectors.length);
  });

  for (const vector of vectors) {
    it(vector.operation + ' / ' + vector.id, () => {
      deepFreeze(vector.input);
      verifyExpected(verifyVector(vector), vector.expected);
    });
  }

  it('rejects nonpositive tick sizes and precision outside the microdollar range', () => {
    expect(() => roundToTickMicros(10n, 0n, 'FLOOR')).toThrow('INVALID_TICK');
    expect(() => roundToTickMicros(10n, -10n, 'CEIL')).toThrow('INVALID_TICK');
    expect(() => formatMicrosToDecimal(10n, 7)).toThrow('INVALID_DECIMAL_PRECISION');
  });

  it('rejects invalid OCC input at the format boundary', () => {
    const put = { underlying: 'NVDA', expiration: '2026-12-18', optionType: 'P', strikeMicros: 114_000_000n } as const;
    expect(formatOccSymbol({ ...put, strikeMicros: 114_000_001n })).toBeNull();
    expect(formatOccSymbol({ ...put, strikeMicros: 100_000_000_000n })).toBeNull();
    expect(formatOccSymbol({ ...put, expiration: '2100-01-01' })).toBeNull();
    expect(formatOccSymbol({ ...put, underlying: 'NV DA' })).toBeNull();
  });
});
