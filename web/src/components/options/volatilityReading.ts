import type { ArOptionExpiryDto } from '../../data/liveTypes';
import type { StratLeg } from './engine';
import type { VolSuiteStructureCostDto, VolSuiteRatioRowDto, UnifiedQuantEnginesDto } from './optionsDerived';
import { computeActiveExpiryVrpAndRegime } from '../../../../src/core/options/volAnalyticsSuite';
import type { OptionExpiryGroup } from '../../data/marketData';
import { resolveExpiryVolSuite, type VolAnalyticsSuiteDto, type VolSuiteExpectedConeDto } from './optionsDerived';

const usable = (n: number | null | undefined): n is number => n != null && Number.isFinite(n) && n > 0;

interface Inputs {
  readonly suite: VolAnalyticsSuiteDto | null;
  readonly active: Pick<OptionExpiryGroup, 'id' | 'daysToExpiry' | 'atmIV' | 'expiryDate'> | null;
  readonly onlyOtm: boolean;
  readonly spot: number;
  readonly rv20: number | null | undefined;
  readonly putWallStrike: number | null | undefined;
  readonly netGex: number | null | undefined;
}

/** One calculation for the header, regime, percentile and history. All vols below are in percent. */
export function readExpiryVolatility({ suite, active, onlyOtm, spot, rv20, putWallStrike, netGex }: Inputs) {
  const payload = suite?.status === 'OK' ? suite : null;
  const code = active?.id ?? null;
  const selected = resolveExpiryVolSuite(payload, code, { strict: true });
  const expiry = selected && active && selected.expiryCode === code &&
    (!active.expiryDate || !selected.expirationDate || active.expiryDate === selected.expirationDate) &&
    selected.daysToExpiry === active.daysToExpiry ? selected : null;
  const otm = expiry?.smileOtmOnly.status === 'OK' ? expiry.smileOtmOnly : null;
  const all = expiry?.smileAll.status === 'OK' ? expiry.smileAll : null;
  const smile = onlyOtm ? otm : all;
  const hist = payload?.historicalConditional.status === 'OK' ? payload.historicalConditional : null;
  const rv23Pct = hist?.latestRv23Pct;
  const rv20Pct = usable(hist?.latestRv20Pct) ? hist.latestRv20Pct : usable(rv20) ? rv20 * 100 : null;
  const source = [smile, otm, all].find(s => usable(s?.atmIvPct));
  const atm = source?.atmIvPct;
  const atmSource = source === otm && source ? 'OTM' : source ? 'ALL' : usable(active?.atmIV) ? 'CHAIN' : 'NONE';
  // A later US expiry response can have a different valuation spot from the snapshot.
  // The two terminal bounds are S * exp(±sigma * sqrt(T)), so their geometric mean is S.
  const cone = expiry?.expectedCone;
  const valuationSpot = cone?.status === 'OK' && usable(cone.lower1Sigma) && usable(cone.upper1Sigma) &&
    cone.lower1Sigma <= cone.upper1Sigma ? Math.sqrt(cone.lower1Sigma * cone.upper1Sigma) : spot;
  const iv = atm ?? active?.atmIV;
  const sameSample = code != null && payload?.activeExpiryCode === code && usable(iv) && hist?.currentEvalVolPct === iv;
  const result = computeActiveExpiryVrpAndRegime({
    expiryCode: code, daysToExpiry: active?.daysToExpiry ?? null,
    ivAtmActiveExpiryPct: atm ?? null,
    sameExpiryFallbackIvAtmPct: active?.atmIV ?? null,
    rvReferencePct: usable(rv23Pct) ? rv23Pct : rv20Pct,
    rvReferenceLabel: usable(rv23Pct) ? 'RV23d' : 'RV20d',
    historicalRvSeriesPct: hist?.historySeries.map(p => p.rvPct).filter(usable) ?? [],
    historicalRvMinPct: hist?.quantiles.minPct ?? null,
    historicalRvMaxPct: hist?.quantiles.maxPct ?? null,
    fallbackIvRank: sameSample ? hist.ivRank : null,
    fallbackIvPercentile: sameSample ? hist.ivPercentile : null,
    spot: valuationSpot, putWallStrike: putWallStrike ?? null, netGex: netGex ?? null,
  });
  const q = hist?.quantiles;
  const cuts = [q?.p20Pct, q?.p40Pct, q?.p60Pct, q?.p80Pct];
  const quintile = usable(iv) && cuts.every(usable) && cuts.every((n, i) => i === 0 || n >= Number(cuts[i - 1]))
    ? ['VERY_LOW', 'LOW', 'NORMAL', 'HIGH', 'EXTREME'][cuts.filter(n => n <= iv).length]
    : undefined;
  return { expiry, hist, smile, result, quintile, valuationSpot, atmSource };
}

/** Project the existing end-of-term bounds in log-price and square-root time. No synthetic curve for missing bounds. */
export function coneSamples(spot: number, cone: VolSuiteExpectedConeDto | null) {
  if (!cone || cone.status !== 'OK' || !usable(spot)) return [];
  const { lower2Sigma: lo2, lower1Sigma: lo1, upper1Sigma: hi1, upper2Sigma: hi2 } = cone;
  if (!usable(lo2) || !usable(lo1) || !usable(hi1) || !usable(hi2) ||
    lo2 > lo1 || lo1 > spot || spot > hi1 || hi1 > hi2) return [];
  return Array.from({ length: 33 }, (_, index) => {
    const x = index / 32;
    return { x, values: [lo2, lo1, hi1, hi2].map(price => spot * (price / spot) ** Math.sqrt(x)) };
  });
}

/** Ascending numeric coordinates, including irregular strike grids. A tie belongs to the left point. */
export function nearestVolPoint(values: readonly number[], target: number) {
  if (!values.length || !Number.isFinite(target)) return -1;
  let lo = 0;
  let hi = values.length - 1;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (Number(values[mid]) < target) lo = mid + 1;
    else hi = mid;
  }
  return lo > 0 && target - Number(values[lo - 1]) <= Number(values[lo]) - target ? lo - 1 : lo;
}

export function structureLegs(item: Pick<VolSuiteStructureCostDto, 'id' | 'strikes'>): StratLeg[] {
  const strikes = [...item.strikes].sort((a,b) => a - b);
  const [low, mid, high] = strikes;
  if (!strikes.every(usable) || low == null || mid == null || low >= mid) return [];
  if (item.id === 'BUTTERFLY_SYM') {
    if (high == null || mid >= high || strikes.length !== 3) return [];
    return [{ side: 1, type: 'C', K: low, ratio: 1 }, { side: -1, type: 'C', K: mid, ratio: 2 },
      { side: 1, type: 'C', K: high, ratio: 1 }];
  }
  if (strikes.length !== 2) return [];
  if (item.id === 'BEAR_PUT_5') {
    return [{ side: 1, type: 'P', K: mid, ratio: 1 }, { side: -1, type: 'P', K: low, ratio: 1 }];
  }
  if (item.id !== 'BULL_CALL_5') return [];
  return [{ side: 1, type: 'C', K: low, ratio: 1 }, { side: -1, type: 'C', K: mid, ratio: 1 }];
}

export function ratioLegs(row: Pick<VolSuiteRatioRowDto, 'side' | 'longStrike' | 'shortStrike' | 'longPrice' | 'shortPrice'>): StratLeg[] {
  if (!usable(row.longPrice) || !usable(row.shortPrice) || row.longPrice <= 0.01 || row.shortPrice <= 0.01 ||
    !usable(row.longStrike) || !usable(row.shortStrike) || row.longStrike === row.shortStrike) return [];
  const type = row.side === 'CALL' ? 'C' : 'P';
  return [{ side: 1, type, K: row.longStrike, ratio: 1 }, { side: -1, type, K: row.shortStrike, ratio: 2 }];
}

/** Resolve actual contracts before handing a proposal over to the planning editor. */
export function quotedStructure(legs: readonly StratLeg[], expiry: ArOptionExpiryDto | undefined, active: OptionExpiryGroup | null) {
  if (!expiry || !active || expiry.expiryCode !== active.id || expiry.days !== active.daysToExpiry ||
    (active.expiryDate && expiry.expirationDate && active.expiryDate !== expiry.expirationDate)) return [];
  const quoted = [];
  for (const leg of legs) {
    const row = active.rows.find(r => r.strike === leg.K);
    const symbol = leg.type === 'C' ? row?.callTicker : row?.putTicker;
    const contracts = leg.type === 'C' ? expiry.calls : expiry.puts;
    const quote = contracts.find(c => c.expiryCode === active.id && c.symbol === symbol && c.strike === leg.K);
    if (!symbol || !row || !quote || (usable(quote.bid) && usable(quote.ask) && quote.bid > quote.ask)) return [];
    const price = [leg.side > 0 ? quote.ask : quote.bid, quote.mark, quote.last].find(usable);
    if (!price) return [];
    quoted.push({ leg, row, price });
  }
  return quoted;
}

/**
 * US expiry responses spread the snapshot engines in expiryChainMerge. Retained
 * references belong to the front. Only the three replaced fields are date-local.
 * BYMA provides a separate set of engines for each available contract month.
 */
export function scopeVolatilityEngines(
  us: boolean, code: string | undefined, front: string | null | undefined,
  global: UnifiedQuantEnginesDto | null, local: UnifiedQuantEnginesDto | undefined,
) {
  const specific = !us && code && local ? local : null;
  const context = specific ? code : front;
  const reference = context ? specific ?? global : null;
  if (!code) return { reference, context, rates: null };
  if (specific || code === front) return { reference, context, rates: specific ?? local ?? global };
  if (!us || !local) return { reference, context, rates: null };
  return {
    reference, context,
    rates: {
      syntheticRates: local.syntheticRates === global?.syntheticRates ? null : local.syntheticRates,
      conversionReversal: local.conversionReversal === global?.conversionReversal ? null : local.conversionReversal,
      buyWrite: local.buyWrite === global?.buyWrite ? null : local.buyWrite,
    },
  };
}
