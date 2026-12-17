import {
  computeRegimeTpSl,
  convertTpSlTarget,
  formatMicrosToDecimal,
  parseDecimalToMicros,
  parseOccSymbol,
  solveImpliedSpotT0Side,
  type ComputeRegimeTpSlResult,
  type DealerGammaRegimeKind,
  type ExchangeFeeProfile,
  type ExecutionContextSnapshot,
  type LegIntentInput,
  type LegSide,
  type Micros,
  type PriceType,
  type RegimeTpSlStrategyFamily,
  type RuleMode,
  type StagedExitRuleDto,
  type StrategyType,
} from '../../../../src/core/execution/index.js';
import {
  rankViableStrategies,
  type RankViableStrategiesResult,
  type StrategyThesisFilter,
  type ViableChainContractQuote,
  type ViableChainExpiryInput,
  type ViablePresetFamily,
  type ViableStrategyCandidateResult,
} from '../../../../src/core/options/strategyViabilityRanker.js';
import { evaluateWhatIfPoint, type WhatIfOptionLeg } from '../../../../src/core/options/whatIfPayoff.js';
import type { V22VrpRegime } from '../../../../src/core/volatility/v22PromotedEngine.js';
import type { OpraQuoteQuality } from '../../../../src/core/opraOptionIntegrity.js';
import type {
  ComboPositionViewDto,
  LimitWalkerConfigDto,
} from '../../../../src/core/execution/types.js';
import type { ExecChainRow, ExecUnderlying } from '../../api/alpacaExecClient.js';
import type {
  OptionsUnderlyingMetaDto,
  UsOpportunityRadarRowDto,
} from '../../data/liveTypes.js';
import { canonicalOptionSymbol, comboDte, contextDecimal } from './alpacaExecViewModel.js';

export type ExecTickerFilter =
  | 'ALL'
  | 'OPEN_POSITIONS'
  | 'SHORT_VRP'
  | 'LONG_CONVEXITY'
  | 'EVENT_VOL'
  | 'FIT_10K'
  | 'FAVORITES';

export interface ExecTickerRowView {
  readonly symbol: string;
  readonly name: string;
  readonly market: 'US' | 'AR';
  readonly sector: string;
  readonly spot: number | null;
  readonly changePct: number | null;
  readonly marketPhase: string | null;
  readonly iv30d: number | null;
  readonly v22AnnualizedVol5d: number | null;
  readonly vrpNetPts: number | null;
  readonly vrpRegimeV22: V22VrpRegime;
  readonly ivRank1y: number | null;
  readonly playbook: UsOpportunityRadarRowDto['playbook'] | null;
  readonly daysToEarnings: number | null;
  readonly daysToExDiv: number | null;
  readonly mktWidthVol: number | null;
  readonly accountFit10k: UsOpportunityRadarRowDto['accountFit10k'] | null;
  readonly openCombosCount: number;
  readonly openQtyTotal: number;
  readonly openUnrealizedPnlUsd: number | null;
  readonly isFavorite: boolean;
}

export interface BuildExecTickerRowsInput {
  readonly underlyings: readonly OptionsUnderlyingMetaDto[];
  readonly radarRows: readonly UsOpportunityRadarRowDto[];
  readonly openCombos: readonly ComboPositionViewDto[];
  readonly liveSpotsBySymbol?: Readonly<Record<string, { readonly price: number | null; readonly changePct?: number | null; readonly phase?: string | null }>>;
  readonly favoriteSymbols?: ReadonlySet<string>;
}

const VALID_V22_REGIMES = new Set<V22VrpRegime>([
  'ELEVATED_VRP',
  'NEUTRAL_VRP',
  'COMPRESSED_VRP',
  'STRESS_INVERTED',
  'UNAVAILABLE',
]);

function normalizeSymbol(raw: string): string {
  const clean = raw.trim().toUpperCase();
  return clean.startsWith('US:') || clean.startsWith('AR:') ? clean.slice(3) : clean;
}

export function buildExecTickerRows(input: BuildExecTickerRowsInput): readonly ExecTickerRowView[] {
  const metaBySym = new Map<string, OptionsUnderlyingMetaDto>();
  for (const item of input.underlyings) {
    if (item.market === 'US') {
      metaBySym.set(normalizeSymbol(item.symbol), item);
    }
  }
  const radarBySym = new Map<string, UsOpportunityRadarRowDto>();
  for (const row of input.radarRows) {
    radarBySym.set(normalizeSymbol(row.symbol), row);
  }
  const posBySym = new Map<string, { combos: number; qty: number; pnlSum: number; pnlValid: boolean }>();
  for (const combo of input.openCombos) {
    const sym = normalizeSymbol(combo.underlying);
    const prev = posBySym.get(sym) ?? { combos: 0, qty: 0, pnlSum: 0, pnlValid: true };
    const pnl = combo.unrealizedPnlNatural != null ? Number(combo.unrealizedPnlNatural) : Number.NaN;
    posBySym.set(sym, {
      combos: prev.combos + 1,
      qty: prev.qty + combo.openQty,
      pnlSum: Number.isFinite(pnl) ? prev.pnlSum + pnl : prev.pnlSum,
      pnlValid: prev.pnlValid && Number.isFinite(pnl),
    });
  }

  const allSymbols = new Set<string>([
    ...metaBySym.keys(),
    ...radarBySym.keys(),
    ...posBySym.keys(),
  ]);

  const rows: ExecTickerRowView[] = [];
  for (const symbol of allSymbols) {
    const meta = metaBySym.get(symbol);
    const radar = radarBySym.get(symbol);
    const pos = posBySym.get(symbol);
    const live = input.liveSpotsBySymbol?.[symbol];
    const spotCandidate =
      live?.price != null && Number.isFinite(live.price) && live.price > 0
        ? live.price
        : radar?.spot != null && Number.isFinite(radar.spot) && radar.spot > 0
          ? radar.spot
          : null;
    const changePct =
      live?.changePct != null && Number.isFinite(live.changePct) ? live.changePct : null;
    const vrpRegimeRaw = radar?.vrpRegimeV22 ?? 'UNAVAILABLE';
    const vrpRegimeV22: V22VrpRegime = VALID_V22_REGIMES.has(vrpRegimeRaw)
      ? vrpRegimeRaw
      : 'UNAVAILABLE';

    rows.push({
      symbol,
      name: meta?.name ?? symbol,
      market: meta?.market ?? 'US',
      sector: meta?.sector ?? '—',
      spot: spotCandidate,
      changePct,
      marketPhase: live?.phase ?? null,
      iv30d: radar?.iv30d ?? null,
      v22AnnualizedVol5d: radar?.v22AnnualizedVol5d ?? null,
      vrpNetPts: radar?.vrpNetPts ?? null,
      vrpRegimeV22,
      ivRank1y: radar?.ivRank1y ?? null,
      playbook: radar?.playbook ?? null,
      daysToEarnings: radar?.daysToEarnings ?? null,
      daysToExDiv: radar?.daysToExDiv ?? null,
      mktWidthVol: radar?.mktWidthVol ?? null,
      accountFit10k: radar?.accountFit10k ?? null,
      openCombosCount: pos?.combos ?? 0,
      openQtyTotal: pos?.qty ?? 0,
      openUnrealizedPnlUsd: pos !== undefined && pos.pnlValid ? pos.pnlSum : null,
      isFavorite: input.favoriteSymbols?.has(symbol) === true,
    });
  }

  return rows.sort((a, b) => {
    // Open positions always pinned first, then favorites, then highest VRP net, then alphabetical.
    if (a.openCombosCount > 0 !== b.openCombosCount > 0) {
      return a.openCombosCount > 0 ? -1 : 1;
    }
    if (a.isFavorite !== b.isFavorite) {
      return a.isFavorite ? -1 : 1;
    }
    const aVrp = a.vrpNetPts ?? Number.NEGATIVE_INFINITY;
    const bVrp = b.vrpNetPts ?? Number.NEGATIVE_INFINITY;
    if (aVrp !== bVrp) return bVrp - aVrp;
    return a.symbol.localeCompare(b.symbol);
  });
}

export function filterExecTickerRows(
  rows: readonly ExecTickerRowView[],
  filter: ExecTickerFilter,
  rawQuery: string,
): readonly ExecTickerRowView[] {
  const q = rawQuery.trim().toUpperCase();
  return rows.filter((row) => {
    if (q !== '' && !row.symbol.includes(q) && !row.name.toUpperCase().includes(q)) {
      return false;
    }
    switch (filter) {
      case 'ALL':
        return true;
      case 'OPEN_POSITIONS':
        return row.openCombosCount > 0;
      case 'SHORT_VRP':
        return row.playbook === 'SHORT_VRP_DEFINED' || (row.vrpNetPts !== null && row.vrpNetPts > 0);
      case 'LONG_CONVEXITY':
        return row.playbook === 'LONG_CONVEXITY' || (row.vrpNetPts !== null && row.vrpNetPts < 0);
      case 'EVENT_VOL':
        return row.playbook === 'EVENT_VOL' || (row.daysToEarnings !== null && row.daysToEarnings >= 0 && row.daysToEarnings <= 7);
      case 'FIT_10K':
        return row.accountFit10k === 'FIT';
      case 'FAVORITES':
        return row.isFavorite;
    }
  });
}

export interface StructuralContextReading {
  readonly spot: number | null;
  readonly oneSigmaMoveAbs: number | null;
  readonly oneSigmaMovePct: number | null;
  readonly coneP05: number | null;
  readonly coneP95: number | null;
  readonly putWall: number | null;
  readonly zeroGamma: number | null;
  readonly callWall: number | null;
  readonly sma200_1h: number | null;
  readonly gammaRegime: DealerGammaRegimeKind;
  readonly gammaRegimeLabel: string;
  readonly v22VrpRegime: V22VrpRegime;
  readonly dr1VrpSpreadPts: number | null;
  readonly snapshotDto: ExecutionContextSnapshot;
}

export function parseDealerGammaRegime(raw: string | null | undefined, spot: number | null, zeroGamma: number | null): DealerGammaRegimeKind {
  const upper = raw?.trim().toUpperCase() ?? '';
  if (upper.includes('POS') || upper.includes('LONG')) return 'POSITIVE';
  if (upper.includes('NEG') || upper.includes('SHORT')) return 'NEGATIVE';
  if (upper.includes('NEUT')) return 'NEUTRAL';
  if (spot !== null && zeroGamma !== null && Number.isFinite(spot) && Number.isFinite(zeroGamma) && zeroGamma > 0) {
    return spot >= zeroGamma ? 'POSITIVE' : 'NEGATIVE';
  }
  return 'UNKNOWN';
}

export function extractStructuralContextFromSnapshot(
  snapshot: ExecUnderlying | null,
  liveSpot: number | null,
  activeDteDays: number | null,
  sma200_1h: number | null = null,
): StructuralContextReading {
  const spotRaw =
    liveSpot !== null && Number.isFinite(liveSpot) && liveSpot > 0
      ? liveSpot
      : snapshot?.envelope?.snapshot?.metrics?.spot ?? snapshot?.marketContext?.spot ?? null;
  const spot = spotRaw !== null && Number.isFinite(spotRaw) && spotRaw > 0 ? spotRaw : null;

  const atmIvRaw = snapshot?.volSurfaceSummary?.atmIv ?? null;
  const atmIvDec =
    atmIvRaw !== null && Number.isFinite(atmIvRaw) && atmIvRaw > 0
      ? atmIvRaw > 3 ? atmIvRaw / 100 : atmIvRaw
      : null;

  const tau =
    activeDteDays !== null && Number.isFinite(activeDteDays) && activeDteDays > 0
      ? activeDteDays / 365
      : null;
  const oneSigmaMovePct =
    atmIvDec !== null && tau !== null ? atmIvDec * Math.sqrt(tau) * 100 : null;
  const oneSigmaMoveAbs =
    spot !== null && oneSigmaMovePct !== null ? spot * (oneSigmaMovePct / 100) : null;

  const putWall = snapshot?.exposureSummary?.putWallStrike ?? null;
  const callWall = snapshot?.exposureSummary?.callWallStrike ?? null;
  const zeroGamma = snapshot?.exposureSummary?.gammaFlipSpot ?? null;
  const gammaRegime = parseDealerGammaRegime(
    snapshot?.exposureSummary?.gammaRegime ?? snapshot?.exposureSummary?.gammaFlipStatus,
    spot,
    zeroGamma,
  );
  const gammaRegimeLabel =
    gammaRegime === 'POSITIVE'
      ? 'Positiva Amortiguadora'
      : gammaRegime === 'NEGATIVE'
        ? 'Negativa Amplificadora'
        : gammaRegime === 'NEUTRAL'
          ? 'Neutral'
          : '—';

  const v22Status = snapshot?.v22Promoted?.status;
  const v22Usable = v22Status === 'VALID' || v22Status === 'DEGRADED';
  const v22RawRegime = snapshot?.v22Promoted?.vrpRegime as V22VrpRegime | undefined;
  const v22VrpRegime: V22VrpRegime =
    v22Usable && v22RawRegime !== undefined && VALID_V22_REGIMES.has(v22RawRegime)
      ? v22RawRegime
      : 'UNAVAILABLE';
  const h5Cone = snapshot?.v22Promoted?.h5?.cone ?? snapshot?.v22Promoted?.h2?.cone ?? null;
  const coneP05 =
    v22Usable && h5Cone?.p05 != null && Number.isFinite(h5Cone.p05) ? h5Cone.p05 : null;
  const coneP95 =
    v22Usable && h5Cone?.p95 != null && Number.isFinite(h5Cone.p95) ? h5Cone.p95 : null;
  const h2Val = snapshot?.v22Promoted?.h2?.value ?? null;
  const v22Sigma2dPct =
    v22Usable && h2Val !== null && Number.isFinite(h2Val) && h2Val > 0
      ? Math.sqrt(2 * h2Val) * 100
      : null;

  const dr1VrpSpreadPts =
    snapshot?.dr1Volatility?.vrpSpreadPts != null && Number.isFinite(snapshot.dr1Volatility.vrpSpreadPts)
      ? snapshot.dr1Volatility.vrpSpreadPts
      : null;

  const snapshotDto: ExecutionContextSnapshot = {
    spot: contextDecimal(spot),
    gammaRegime: gammaRegime === 'UNKNOWN' ? null : gammaRegime,
    zeroGamma: contextDecimal(zeroGamma),
    callWall: contextDecimal(callWall),
    putWall: contextDecimal(putWall),
    sma200_1h: contextDecimal(sma200_1h),
    dr1VrpSpreadPts: contextDecimal(dr1VrpSpreadPts),
    v22VrpRegime: v22VrpRegime === 'UNAVAILABLE' ? null : v22VrpRegime,
    v22Sigma2dPct: contextDecimal(v22Sigma2dPct),
  };

  return {
    spot,
    oneSigmaMoveAbs,
    oneSigmaMovePct,
    coneP05,
    coneP95,
    putWall,
    zeroGamma,
    callWall,
    sma200_1h: sma200_1h !== null && Number.isFinite(sma200_1h) ? sma200_1h : null,
    gammaRegime,
    gammaRegimeLabel,
    v22VrpRegime,
    dr1VrpSpreadPts,
    snapshotDto,
  };
}

// ---------------------------------------------------------------------------
// Coupled Chain Interactive Draft Helpers (1-click buy/sell, ratio, ±1 nudge)
// ---------------------------------------------------------------------------

export function inferStrategyTypeAndFlow(legs: readonly LegIntentInput[]): {
  readonly strategyType: StrategyType;
  readonly ticketPreset: 'LONG_SINGLE' | null;
  readonly priceType: PriceType;
} {
  const validLegs = legs
    .map((leg) => ({ leg, occ: parseOccSymbol(leg.symbol) }))
    .filter((x): x is { leg: LegIntentInput; occ: NonNullable<ReturnType<typeof parseOccSymbol>> } => x.occ !== null);

  if (validLegs.length === 1) {
    const only = validLegs[0];
    if (only?.leg.side === 'buy') {
      return { strategyType: 'CUSTOM_DEFINED', ticketPreset: 'LONG_SINGLE', priceType: 'DEBIT' };
    }
    return { strategyType: 'CUSTOM_DEFINED', ticketPreset: null, priceType: 'CREDIT' };
  }

  if (validLegs.length === 2) {
    const a = validLegs[0];
    const b = validLegs[1];
    if (a !== undefined && b !== undefined && a.occ.expiration === b.occ.expiration && a.occ.optionType === b.occ.optionType && a.leg.side !== b.leg.side) {
      const longLeg = a.leg.side === 'buy' ? a : b;
      const shortLeg = a.leg.side === 'sell' ? a : b;
      if (a.occ.optionType === 'P') {
        if (longLeg.occ.strikeMicros < shortLeg.occ.strikeMicros) {
          return { strategyType: 'BULL_PUT_CREDIT', ticketPreset: null, priceType: 'CREDIT' };
        }
        return { strategyType: 'BEAR_PUT_DEBIT', ticketPreset: null, priceType: 'DEBIT' };
      }
      if (longLeg.occ.strikeMicros < shortLeg.occ.strikeMicros) {
        return { strategyType: 'BULL_CALL_DEBIT', ticketPreset: null, priceType: 'DEBIT' };
      }
      return { strategyType: 'BEAR_CALL_CREDIT', ticketPreset: null, priceType: 'CREDIT' };
    }
    return { strategyType: 'CUSTOM_DEFINED', ticketPreset: null, priceType: 'DEBIT' };
  }

  if (validLegs.length === 4) {
    const exps = new Set(validLegs.map((v) => v.occ.expiration));
    const buyP = validLegs.filter((v) => v.occ.optionType === 'P' && v.leg.side === 'buy');
    const sellP = validLegs.filter((v) => v.occ.optionType === 'P' && v.leg.side === 'sell');
    const sellC = validLegs.filter((v) => v.occ.optionType === 'C' && v.leg.side === 'sell');
    const buyC = validLegs.filter((v) => v.occ.optionType === 'C' && v.leg.side === 'buy');
    if (
      exps.size === 1 &&
      buyP.length === 1 &&
      sellP.length === 1 &&
      sellC.length === 1 &&
      buyC.length === 1 &&
      (buyP[0]?.occ.strikeMicros ?? 0n) < (sellP[0]?.occ.strikeMicros ?? 0n) &&
      (sellP[0]?.occ.strikeMicros ?? 0n) <= (sellC[0]?.occ.strikeMicros ?? 0n) &&
      (sellC[0]?.occ.strikeMicros ?? 0n) < (buyC[0]?.occ.strikeMicros ?? 0n)
    ) {
      return { strategyType: 'IRON_CONDOR', ticketPreset: null, priceType: 'CREDIT' };
    }
  }

  return { strategyType: 'CUSTOM_DEFINED', ticketPreset: null, priceType: 'CREDIT' };
}

export function toggleChainLegInDraft(
  currentLegs: readonly LegIntentInput[],
  rawSymbol: string,
  side: LegSide,
): {
  readonly legs: readonly LegIntentInput[];
  readonly strategyType: StrategyType;
  readonly ticketPreset: 'LONG_SINGLE' | null;
  readonly priceType: PriceType;
  readonly changed: boolean;
} {
  const compact = canonicalOptionSymbol(rawSymbol);
  if (compact === null) {
    const inferred = inferStrategyTypeAndFlow(currentLegs);
    return { legs: currentLegs, ...inferred, changed: false };
  }
  const cleanCurrent = currentLegs.filter((l) => l.symbol.trim() !== '');
  const existingIdx = cleanCurrent.findIndex((l) => canonicalOptionSymbol(l.symbol) === compact);

  let nextLegs: LegIntentInput[];
  if (existingIdx >= 0) {
    const existing = cleanCurrent[existingIdx];
    if (existing === undefined) {
      nextLegs = [...cleanCurrent];
    } else if (existing.side === side) {
      nextLegs = cleanCurrent.map((l, idx) =>
        idx === existingIdx ? { ...l, ratioQty: Math.min(10, l.ratioQty + 1) } : l,
      );
    } else if (existing.ratioQty > 1) {
      nextLegs = cleanCurrent.map((l, idx) =>
        idx === existingIdx ? { ...l, ratioQty: l.ratioQty - 1 } : l,
      );
    } else {
      nextLegs = cleanCurrent.filter((_, idx) => idx !== existingIdx);
    }
  } else {
    if (cleanCurrent.length >= 4) {
      const inferred = inferStrategyTypeAndFlow(cleanCurrent);
      return { legs: cleanCurrent, ...inferred, changed: false };
    }
    nextLegs = [...cleanCurrent, { symbol: compact, side, ratioQty: 1 }];
  }

  const inferred = inferStrategyTypeAndFlow(nextLegs);
  return { legs: nextLegs, ...inferred, changed: true };
}

export function adjustDraftLegRatio(
  currentLegs: readonly LegIntentInput[],
  rawSymbol: string,
  delta: -1 | 1,
): readonly LegIntentInput[] {
  const compact = canonicalOptionSymbol(rawSymbol);
  if (compact === null) return currentLegs;
  const out: LegIntentInput[] = [];
  for (const leg of currentLegs) {
    if (canonicalOptionSymbol(leg.symbol) !== compact) {
      out.push(leg);
      continue;
    }
    const nextRatio = leg.ratioQty + delta;
    if (nextRatio >= 1) {
      out.push({ ...leg, ratioQty: Math.min(10, nextRatio) });
    }
  }
  return out;
}

export function nudgeDraftLegStrike(
  currentLegs: readonly LegIntentInput[],
  legIndex: number,
  direction: -1 | 1,
  availableRows: readonly ExecChainRow[],
): readonly LegIntentInput[] | null {
  const target = currentLegs[legIndex];
  if (target === undefined) return null;
  const occ = parseOccSymbol(target.symbol);
  if (occ === null) return null;
  const wantedType = occ.optionType === 'C' ? 'call' : 'put';
  const sameExpiryContracts = availableRows
    .filter((r) => r.expirationDate === occ.expiration && r.contractType === wantedType)
    .map((r) => ({ row: r, symbol: canonicalOptionSymbol(r.ticker) }))
    .filter((x): x is { row: ExecChainRow; symbol: string } => x.symbol !== null)
    .sort((a, b) => a.row.strike - b.row.strike);

  const curPos = sameExpiryContracts.findIndex((x) => x.symbol === occ.compactSymbol);
  if (curPos === -1) return null;
  const nextItem = sameExpiryContracts[curPos + direction];
  if (nextItem === undefined) return null;
  // Prevent duplicate leg symbols
  if (currentLegs.some((l, idx) => idx !== legIndex && canonicalOptionSymbol(l.symbol) === nextItem.symbol)) {
    return null;
  }
  return currentLegs.map((l, idx) => (idx === legIndex ? { ...l, symbol: nextItem.symbol } : l));
}

export function countDraftLegsByExpiry(legs: readonly LegIntentInput[]): Readonly<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const leg of legs) {
    const occ = parseOccSymbol(leg.symbol);
    if (occ === null) continue;
    counts[occ.expiration] = (counts[occ.expiration] ?? 0) + 1;
  }
  return counts;
}

export type DraftProtectionState =
  | { readonly status: 'EMPTY' }
  | { readonly status: 'DEFINED_RISK' }
  | { readonly status: 'UNCOVERED_SHORT_BUILDING'; readonly uncoveredShortIndices: readonly number[] }
  | { readonly status: 'INCOMPLETE_SYMBOLS' };

export function detectDraftProtectionState(legs: readonly LegIntentInput[]): DraftProtectionState {
  if (legs.length === 0) return { status: 'EMPTY' };
  const parsed = legs.map((leg, index) => ({ leg, index, occ: parseOccSymbol(leg.symbol) }));
  if (parsed.some((p) => p.occ === null)) return { status: 'INCOMPLETE_SYMBOLS' };

  const uncoveredShortIndices: number[] = [];
  for (const item of parsed) {
    if (item.leg.side !== 'sell' || item.occ === null) continue;
    const occ = item.occ;
    // Covered if a long leg of same optionType has expiration >= short expiration
    // and strike protects (same expiry: longPut < shortPut or longCall > shortCall; later expiry: calendar/diagonal)
    const hasProtection = parsed.some((other) => {
      if (other.leg.side !== 'buy' || other.occ === null) return false;
      if (other.occ.optionType !== occ.optionType) return false;
      if (other.occ.expiration > occ.expiration) return true;
      if (other.occ.expiration !== occ.expiration) return false;
      return occ.optionType === 'P'
        ? other.occ.strikeMicros < occ.strikeMicros
        : other.occ.strikeMicros > occ.strikeMicros;
    });
    if (!hasProtection) uncoveredShortIndices.push(item.index);
  }

  return uncoveredShortIndices.length > 0
    ? { status: 'UNCOVERED_SHORT_BUILDING', uncoveredShortIndices }
    : { status: 'DEFINED_RISK' };
}

/**
 * Non-intrusive Defined-Risk Assistant: suggests the nearest liquid protective OTM wing
 * (including `ONE_SIDED_ZERO_BID` long wings with `bid === 0, ask > 0`) for an uncovered short leg.
 */
export function suggestProtectiveWingForDraft(
  currentLegs: readonly LegIntentInput[],
  availableRows: readonly ExecChainRow[],
  spot: number | null,
  maxWidthUsd = 10,
): { readonly wing: LegIntentInput; readonly strike: number; readonly widthUsd: number } | null {
  if (currentLegs.length >= 4) return null;
  const state = detectDraftProtectionState(currentLegs);
  if (state.status !== 'UNCOVERED_SHORT_BUILDING') return null;
  const firstIdx = state.uncoveredShortIndices[0];
  if (firstIdx === undefined) return null;
  const shortLeg = currentLegs[firstIdx];
  if (shortLeg === undefined) return null;
  const occ = parseOccSymbol(shortLeg.symbol);
  if (occ === null) return null;

  const shortStrike = Number(occ.strikeMicros) / 1_000_000;
  const wantedType = occ.optionType === 'C' ? 'call' : 'put';
  const targetWidth =
    spot !== null && Number.isFinite(spot) && spot > 0
      ? Math.max(1, Math.min(maxWidthUsd, spot >= 300 ? 5 : spot >= 80 ? 4 : spot >= 30 ? 2 : 1))
      : Math.min(maxWidthUsd, 5);
  const existingSyms = new Set(currentLegs.map((l) => canonicalOptionSymbol(l.symbol) ?? ''));

  const candidates = availableRows
    .filter((r) => {
      if (r.expirationDate !== occ.expiration || r.contractType !== wantedType) return false;
      const sym = canonicalOptionSymbol(r.ticker);
      if (sym === null || existingSyms.has(sym)) return false;
      const isProtective = occ.optionType === 'P' ? r.strike < shortStrike : r.strike > shortStrike;
      if (!isProtective) return false;
      // Allow ONE_SIDED_ZERO_BID long wing as long as ask > 0 (or quote unknown when hydrating)
      if (r.ask != null && (!Number.isFinite(r.ask) || r.ask <= 0)) return false;
      return true;
    })
    .map((r) => {
      const widthUsd = Math.abs(r.strike - shortStrike);
      const sym = canonicalOptionSymbol(r.ticker);
      return { row: r, symbol: sym ?? '', widthUsd };
    })
    .filter((c) => c.symbol !== '')
    .sort((a, b) => {
      const distA = Math.abs(a.widthUsd - targetWidth);
      const distB = Math.abs(b.widthUsd - targetWidth);
      if (Math.abs(distA - distB) > 1e-6) return distA - distB;
      return a.widthUsd - b.widthUsd;
    });

  const best = candidates[0];
  if (best === undefined) return null;
  return {
    wing: { symbol: best.symbol, side: 'buy', ratioQty: shortLeg.ratioQty },
    strike: best.row.strike,
    widthUsd: best.widthUsd,
  };
}

// ---------------------------------------------------------------------------
// Viable Presets Adapter (`strategyViabilityRanker`)
// ---------------------------------------------------------------------------

export type RankedViablePreset = Extract<ViableStrategyCandidateResult, { readonly viable: true }>;

export interface BuildViablePresetsInput {
  readonly underlying: string;
  readonly spot: number | null;
  readonly tradeDate: string;
  readonly rowsByExpiry: Readonly<Record<string, readonly ExecChainRow[]>>;
  readonly nowMs: number;
  readonly snapshot: ExecUnderlying | null;
  readonly nlvUsd: number;
  readonly availableFundsUsd?: number;
  readonly exchangeProfile?: ExchangeFeeProfile;
  readonly daysToEarnings?: number | null;
  readonly thesisFilter?: StrategyThesisFilter;
  readonly maxResults?: number;
}

const VALID_QUOTE_QUALITIES = new Set<OpraQuoteQuality>([
  'VALID_TWO_SIDED',
  'ONE_SIDED_ZERO_BID',
  'LOCKED_QUOTE',
  'CROSSED_QUOTE',
  'NO_QUOTE',
]);

function rowToViableQuote(row: ExecChainRow): ViableChainContractQuote | null {
  const symbol = canonicalOptionSymbol(row.ticker);
  if (symbol === null) return null;
  const bid = row.bid ?? Number.NaN;
  const ask = row.ask ?? Number.NaN;
  if (!Number.isFinite(bid) || !Number.isFinite(ask)) return null;
  const rawQual = row.quoteQuality as OpraQuoteQuality | undefined;
  const quoteQuality = rawQual !== undefined && VALID_QUOTE_QUALITIES.has(rawQual) ? rawQual : undefined;
  const ivRaw = row.iv ?? row.impliedVolatility ?? null;
  const iv = ivRaw !== null && Number.isFinite(ivRaw) && ivRaw > 0 ? (ivRaw > 3 ? ivRaw / 100 : ivRaw) : null;
  return {
    symbol,
    strike: row.strike,
    bid,
    ask,
    bidSize: row.bidSize ?? 10,
    askSize: row.askSize ?? 10,
    ...(quoteQuality !== undefined ? { quoteQuality } : {}),
    iv,
    delta: row.delta ?? null,
    openInterest: row.openInterest ?? null,
  };
}

export function buildViablePresetsForChain(input: BuildViablePresetsInput): RankViableStrategiesResult {
  const empty: RankViableStrategiesResult = {
    ranked: [],
    totalEvaluated: 0,
    rejectedByReason: {
      INVALID_OR_ILLIQUID_QUOTES: 0,
      ZERO_EXECUTABLE_DEPTH: 0,
      WIDE_RELATIVE_SPREAD: 0,
      EXCEEDS_ACCOUNT_RISK_BUDGET: 0,
      EXCESSIVE_IBKR_FEE_DRAG: 0,
    },
  };
  if (input.spot === null || !Number.isFinite(input.spot) || input.spot <= 0 || !Number.isFinite(input.nlvUsd) || input.nlvUsd <= 0) {
    return empty;
  }

  const expiries: ViableChainExpiryInput[] = [];
  for (const [expiration, rows] of Object.entries(input.rowsByExpiry)) {
    const dte = comboDte(expiration, input.nowMs);
    if (dte === null || dte < 0) continue;
    const calls: ViableChainContractQuote[] = [];
    const puts: ViableChainContractQuote[] = [];
    for (const row of rows) {
      const q = rowToViableQuote(row);
      if (q === null) continue;
      if (row.contractType === 'call') calls.push(q);
      else puts.push(q);
    }
    if (calls.length > 0 || puts.length > 0) {
      expiries.push({ expiration, dte, calls, puts });
    }
  }
  if (expiries.length === 0) return empty;

  const ctx = extractStructuralContextFromSnapshot(input.snapshot, input.spot, expiries[0]?.dte ?? null);
  const v22Raw = input.snapshot?.v22Promoted;
  const v22Status = v22Raw?.status === 'VALID' || v22Raw?.status === 'DEGRADED' ? v22Raw.status : 'UNAVAILABLE';
  const v22 =
    v22Status !== 'UNAVAILABLE'
      ? {
          status: v22Status as 'VALID' | 'DEGRADED',
          vrpRegime: ctx.v22VrpRegime,
          h2DailyVariance: v22Raw?.h2?.value ?? null,
          h5DailyVariance: v22Raw?.h5?.value ?? null,
          h2Stale: v22Raw?.h2?.staleness_flag === true,
          h5Stale: v22Raw?.h5?.staleness_flag === true,
        }
      : null;

  return rankViableStrategies({
    underlying: input.underlying,
    spot: input.spot,
    tradeDate: input.tradeDate,
    expiries,
    v22,
    nlvUsd: input.nlvUsd,
    ...(input.availableFundsUsd !== undefined ? { availableFundsUsd: input.availableFundsUsd } : {}),
    ...(input.exchangeProfile !== undefined ? { exchangeProfile: input.exchangeProfile } : {}),
    gammaRegime: ctx.gammaRegime,
    putWall: ctx.putWall,
    callWall: ctx.callWall,
    coneP05: ctx.coneP05,
    coneP95: ctx.coneP95,
    ...(input.daysToEarnings !== undefined ? { daysToEarnings: input.daysToEarnings } : {}),
    thesisFilter: input.thesisFilter ?? 'OPTIMAL_TODAY',
    maxResults: input.maxResults ?? 5,
  });
}

export function presetFamilyLabel(family: ViablePresetFamily): string {
  switch (family) {
    case 'IRON_CONDOR': return 'Iron Condor';
    case 'BULL_PUT_CREDIT': return 'Bull Put Crédito';
    case 'BEAR_CALL_CREDIT': return 'Bear Call Crédito';
    case 'IRON_BUTTERFLY': return 'Iron Butterfly';
    case 'BULL_CALL_DEBIT': return 'Bull Call Débito';
    case 'BEAR_PUT_DEBIT': return 'Bear Put Débito';
    case 'LONG_CALL': return 'Long Call 1-Leg';
    case 'LONG_PUT': return 'Long Put 1-Leg';
    case 'CALENDAR_DEBIT': return 'Calendar Débito';
  }
}

export function mapPresetToStrategyType(family: ViablePresetFamily): {
  readonly strategyType: StrategyType;
  readonly ticketPreset: 'LONG_SINGLE' | null;
} {
  switch (family) {
    case 'IRON_CONDOR': return { strategyType: 'IRON_CONDOR', ticketPreset: null };
    case 'BULL_PUT_CREDIT': return { strategyType: 'BULL_PUT_CREDIT', ticketPreset: null };
    case 'BEAR_CALL_CREDIT': return { strategyType: 'BEAR_CALL_CREDIT', ticketPreset: null };
    case 'BULL_CALL_DEBIT': return { strategyType: 'BULL_CALL_DEBIT', ticketPreset: null };
    case 'BEAR_PUT_DEBIT': return { strategyType: 'BEAR_PUT_DEBIT', ticketPreset: null };
    case 'LONG_CALL':
    case 'LONG_PUT':
      return { strategyType: 'CUSTOM_DEFINED', ticketPreset: 'LONG_SINGLE' };
    case 'IRON_BUTTERFLY':
    case 'CALENDAR_DEBIT':
      return { strategyType: 'CUSTOM_DEFINED', ticketPreset: null };
  }
}

export function buildStagedRulesFromRegimeTpSl(input: {
  readonly underlying: string;
  readonly strategyFamily: RegimeTpSlStrategyFamily;
  readonly qty: number;
  readonly mode: RuleMode;
  readonly autoExecConfirmedAtUtcMs?: number | null;
  readonly walkerConfig?: LimitWalkerConfigDto | null;
  readonly tpCloseNetDebitMicros: Micros;
  readonly slCloseNetDebitMicros: Micros;
  readonly ruleKind: 'BRACKET' | 'TRAILING_TP';
  readonly trailingActivationUsd?: string | null;
  readonly trailingPctBps?: number | null;
  readonly trancheSplitEnabled?: boolean;
  readonly ocaGroupId?: string | null;
}): readonly StagedExitRuleDto[] {
  const safeBase = input.underlying.trim().toLowerCase().replace(/[^a-z0-9]/g, '') || 'strat';
  const ocaGroupId = input.ocaGroupId?.trim() ? input.ocaGroupId.trim() : null;
  const tpSigned = formatMicrosToDecimal(input.tpCloseNetDebitMicros);
  const slSigned = formatMicrosToDecimal(input.slCloseNetDebitMicros);
  const tpAbs = input.tpCloseNetDebitMicros > 0n ? tpSigned : null;
  const slAbs = input.slCloseNetDebitMicros > 0n ? slSigned : null;
  const baseMode = input.mode;
  const confirmed = baseMode === 'AUTO_EXEC' ? (input.autoExecConfirmedAtUtcMs ?? null) : null;
  const walker = baseMode === 'AUTO_EXEC' ? (input.walkerConfig ?? null) : null;

  if (input.trancheSplitEnabled === true && input.qty >= 2) {
    const tp1Qty = Math.floor(input.qty / 2);
    const runnerQty = input.qty - tp1Qty;
    const actUsd = input.trailingActivationUsd ?? '0.25';
    const trailBps = input.trailingPctBps ?? 1500;
    return [
      {
        ruleId: `auto-${safeBase}-tp1`,
        ...(ocaGroupId !== null ? { ocaGroupId } : {}),
        enabled: true,
        mode: baseMode,
        autoExecConfirmedAtUtcMs: confirmed,
        ruleKind: 'BRACKET',
        triggerMode: 'COMBO_MARK',
        ruleQty: tp1Qty,
        tpCloseNetDebit: tpSigned,
        slCloseNetDebit: slSigned,
        ...(tpAbs !== null ? { tpCloseDebitAbs: tpAbs } : {}),
        ...(slAbs !== null ? { slCloseDebitAbs: slAbs } : {}),
        walkerConfig: walker,
      },
      {
        ruleId: `auto-${safeBase}-runner`,
        enabled: true,
        mode: baseMode,
        autoExecConfirmedAtUtcMs: confirmed,
        ruleKind: 'TRAILING_TP',
        triggerMode: 'COMBO_MARK',
        ruleQty: runnerQty,
        activationProfitUsd: actUsd,
        trailingPctBps: trailBps,
        walkerConfig: walker,
      },
    ];
  }

  if (input.ruleKind === 'TRAILING_TP') {
    return [
      {
        ruleId: `auto-${safeBase}-trail`,
        ...(ocaGroupId !== null ? { ocaGroupId } : {}),
        enabled: true,
        mode: baseMode,
        autoExecConfirmedAtUtcMs: confirmed,
        ruleKind: 'TRAILING_TP',
        triggerMode: 'COMBO_MARK',
        activationProfitUsd: input.trailingActivationUsd ?? '0.25',
        trailingPctBps: input.trailingPctBps ?? 1500,
        walkerConfig: walker,
      },
    ];
  }

  return [
    {
      ruleId: `auto-${safeBase}-bracket`,
      ...(ocaGroupId !== null ? { ocaGroupId } : {}),
      enabled: true,
      mode: baseMode,
      autoExecConfirmedAtUtcMs: confirmed,
      ruleKind: 'BRACKET',
      triggerMode: 'COMBO_MARK',
      tpCloseNetDebit: tpSigned,
      slCloseNetDebit: slSigned,
      ...(tpAbs !== null ? { tpCloseDebitAbs: tpAbs } : {}),
      ...(slAbs !== null ? { slCloseDebitAbs: slAbs } : {}),
      walkerConfig: walker,
    },
  ];
}

export function applyViablePresetToDraft(
  preset: RankedViablePreset,
  underlying: string,
  contextSnapshot: ExecutionContextSnapshot | null,
): {
  readonly underlying: string;
  readonly expiration: string;
  readonly strategyType: StrategyType;
  readonly ticketPreset: 'LONG_SINGLE' | null;
  readonly legs: readonly LegIntentInput[];
  readonly qty: number;
  readonly priceType: PriceType;
  readonly limitPriceAbs: string;
  readonly ocaGroupId: string;
  readonly autoArmOco: boolean;
  readonly stagedExitRules: readonly StagedExitRuleDto[];
  readonly contextSnapshot: ExecutionContextSnapshot | null;
} {
  const mapped = mapPresetToStrategyType(preset.presetFamily);
  const priceType: PriceType = preset.targetExecPriceMicros < 0n ? 'CREDIT' : 'DEBIT';
  const absLimitMicros =
    preset.targetExecPriceMicros < 0n ? -preset.targetExecPriceMicros : preset.targetExecPriceMicros;
  const firstExp = preset.legs[0]?.expiration ?? '';
  const ocaGroupId = `oco-${underlying.toLowerCase()}-${preset.presetFamily.toLowerCase().slice(0, 6)}`;
  const stagedExitRules = preset.regimeTpSl.ok
    ? buildStagedRulesFromRegimeTpSl({
        underlying,
        strategyFamily:
          preset.netEdgeKind === 'IRON_CONDOR'
            ? 'IRON_CONDOR'
            : preset.netEdgeKind === 'VERTICAL_CREDIT'
              ? 'CREDIT_SPREAD'
              : preset.netEdgeKind === 'VERTICAL_DEBIT'
                ? 'DEBIT_VERTICAL'
                : preset.netEdgeKind === 'LONG_SINGLE'
                  ? 'LONG_SINGLE'
                  : 'TIME_SPREAD',
        qty: preset.optimalLots,
        mode: 'SEMI_AUTO',
        tpCloseNetDebitMicros: preset.regimeTpSl.tpCloseNetDebitMicros,
        slCloseNetDebitMicros: preset.regimeTpSl.slCloseNetDebitMicros,
        ruleKind: preset.regimeTpSl.recommendedRuleKind,
        trailingActivationUsd: formatMicrosToDecimal(preset.regimeTpSl.trailingActivationProfitUnitMicros),
        trailingPctBps: preset.regimeTpSl.trailingPctBps,
        trancheSplitEnabled: preset.optimalLots >= 2,
        ocaGroupId,
      })
    : [];

  return {
    underlying,
    expiration: firstExp,
    strategyType: mapped.strategyType,
    ticketPreset: mapped.ticketPreset,
    legs: preset.legs
      .filter(
        (l): l is typeof l & { readonly symbol: string } =>
          typeof l.symbol === 'string' && l.symbol.trim() !== '',
      )
      .map((l) => ({ symbol: l.symbol, side: l.side, ratioQty: l.ratioQty })),
    qty: preset.optimalLots,
    priceType,
    limitPriceAbs: formatMicrosToDecimal(absLimitMicros),
    ocaGroupId,
    autoArmOco: stagedExitRules.length > 0,
    stagedExitRules,
    contextSnapshot,
  };
}

// ---------------------------------------------------------------------------
// Interactive Payoff Curve (`T+0` + Expiry) & Regime TP/SL Live Evaluation
// ---------------------------------------------------------------------------

export interface PayoffCurvePoint {
  readonly spot: number;
  readonly pnlT0: number;
  readonly pnlExpiry: number;
}

export interface ExecPayoffCurvesResult {
  readonly ok: boolean;
  readonly points: readonly PayoffCurvePoint[];
  readonly spot: number;
  readonly minSpot: number;
  readonly maxSpot: number;
  readonly minPnl: number;
  readonly maxPnl: number;
  readonly breakevens: readonly number[];
  readonly maxProfitExpiry: number;
  readonly maxLossExpiry: number;
  readonly tpPnlUsd: number | null;
  readonly slPnlUsd: number | null;
  readonly tpSpotLow: number | null;
  readonly tpSpotHigh: number | null;
  readonly slSpotLow: number | null;
  readonly slSpotHigh: number | null;
}

export function inferRegimeTpSlFamily(
  legs: readonly LegIntentInput[],
  priceType: PriceType,
): { readonly family: RegimeTpSlStrategyFamily; readonly widthPerUnitMicros: Micros | null } {
  const parsed = legs
    .map((l) => ({ leg: l, occ: parseOccSymbol(l.symbol) }))
    .filter((x): x is { leg: LegIntentInput; occ: NonNullable<ReturnType<typeof parseOccSymbol>> } => x.occ !== null);

  if (parsed.length === 1) {
    return { family: 'LONG_SINGLE', widthPerUnitMicros: null };
  }
  const expiries = new Set(parsed.map((x) => x.occ.expiration));
  if (expiries.size > 1) {
    return { family: 'TIME_SPREAD', widthPerUnitMicros: null };
  }
  if (parsed.length === 4) {
    const lp = parsed.find((x) => x.occ.optionType === 'P' && x.leg.side === 'buy');
    const sp = parsed.find((x) => x.occ.optionType === 'P' && x.leg.side === 'sell');
    const sc = parsed.find((x) => x.occ.optionType === 'C' && x.leg.side === 'sell');
    const lc = parsed.find((x) => x.occ.optionType === 'C' && x.leg.side === 'buy');
    if (lp && sp && sc && lc) {
      const pw = sp.occ.strikeMicros - lp.occ.strikeMicros;
      const cw = lc.occ.strikeMicros - sc.occ.strikeMicros;
      const w = pw >= cw ? pw : cw;
      return { family: 'IRON_CONDOR', widthPerUnitMicros: w > 0n ? w : null };
    }
  }
  if (parsed.length === 2) {
    const a = parsed[0];
    const b = parsed[1];
    if (a !== undefined && b !== undefined && a.occ.optionType === b.occ.optionType && a.leg.side !== b.leg.side) {
      const w = a.occ.strikeMicros > b.occ.strikeMicros
        ? a.occ.strikeMicros - b.occ.strikeMicros
        : b.occ.strikeMicros - a.occ.strikeMicros;
      return {
        family: priceType === 'CREDIT' ? 'CREDIT_SPREAD' : 'DEBIT_VERTICAL',
        widthPerUnitMicros: w > 0n ? w : null,
      };
    }
  }
  return {
    family: priceType === 'CREDIT' ? 'CREDIT_SPREAD' : 'DEBIT_VERTICAL',
    widthPerUnitMicros: null,
  };
}

export function buildWhatIfLegsFromDraft(input: {
  readonly legs: readonly LegIntentInput[];
  readonly chainRows: readonly ExecChainRow[];
  readonly nowMs: number;
  readonly fallbackIv?: number | null;
}): readonly WhatIfOptionLeg[] | null {
  if (input.legs.length === 0) return null;
  const rowBySymbol = new Map<string, ExecChainRow>();
  for (const r of input.chainRows) {
    const c = canonicalOptionSymbol(r.ticker);
    if (c !== null) rowBySymbol.set(c, r);
  }
  const out: WhatIfOptionLeg[] = [];
  for (const leg of input.legs) {
    const occ = parseOccSymbol(leg.symbol);
    if (occ === null) return null;
    const row = rowBySymbol.get(occ.compactSymbol);
    const dte = comboDte(occ.expiration, input.nowMs);
    if (dte === null || dte < 0) return null;
    const tau = Math.max(1 / 365, dte / 365);
    const bid = row?.bid ?? null;
    const ask = row?.ask ?? null;
    const mid =
      row?.mid != null && Number.isFinite(row.mid) && row.mid > 0
        ? row.mid
        : bid !== null && ask !== null && Number.isFinite(bid) && Number.isFinite(ask) && bid + ask > 0
          ? (bid + ask) / 2
          : row?.last != null && Number.isFinite(row.last) && row.last > 0
            ? row.last
            : Number.NaN;
    const ivRaw = row?.iv ?? row?.impliedVolatility ?? input.fallbackIv ?? null;
    const iv =
      ivRaw !== null && Number.isFinite(ivRaw) && ivRaw > 0
        ? (ivRaw > 3 ? ivRaw / 100 : ivRaw)
        : Number.NaN;
    if (!Number.isFinite(mid) || !Number.isFinite(iv)) return null;
    out.push({
      id: occ.compactSymbol,
      contractType: occ.optionType === 'C' ? 'call' : 'put',
      strike: Number(occ.strikeMicros) / 1_000_000,
      quantity: (leg.side === 'buy' ? 1 : -1) * leg.ratioQty,
      iv,
      timeToExpiry: tau,
      entryPrice: mid,
    });
  }
  return out;
}

export function buildExecPayoffCurves(input: {
  readonly spot: number;
  readonly legs: readonly WhatIfOptionLeg[];
  readonly qty: number;
  readonly rate?: number;
  readonly dividendYield?: number;
  readonly tpGrossPnlUsd?: number | null;
  readonly slGrossPnlUsd?: number | null;
  readonly gridSteps?: number;
}): ExecPayoffCurvesResult {
  const empty: ExecPayoffCurvesResult = {
    ok: false,
    points: [],
    spot: input.spot,
    minSpot: Number.NaN,
    maxSpot: Number.NaN,
    minPnl: Number.NaN,
    maxPnl: Number.NaN,
    breakevens: [],
    maxProfitExpiry: Number.NaN,
    maxLossExpiry: Number.NaN,
    tpPnlUsd: null,
    slPnlUsd: null,
    tpSpotLow: null,
    tpSpotHigh: null,
    slSpotLow: null,
    slSpotHigh: null,
  };
  if (
    !Number.isFinite(input.spot) ||
    input.spot <= 0 ||
    input.legs.length === 0 ||
    !Number.isSafeInteger(input.qty) ||
    input.qty < 1
  ) {
    return empty;
  }

  const strikes = input.legs.map((l) => l.strike);
  const minK = Math.min(...strikes, input.spot);
  const maxK = Math.max(...strikes, input.spot);
  const pad = Math.max(input.spot * 0.12, (maxK - minK) * 0.65);
  const minSpot = Math.max(0.01, minK - pad);
  const maxSpot = maxK + pad;
  const steps = input.gridSteps ?? 60;
  const rate = input.rate ?? 0.045;
  const dividendYield = input.dividendYield ?? 0;
  const maxHorizonDays = Math.max(1, ...input.legs.map((l) => l.timeToExpiry * 365));

  const points: PayoffCurvePoint[] = [];
  let minPnl = Number.POSITIVE_INFINITY;
  let maxPnl = Number.NEGATIVE_INFINITY;
  let maxProfitExpiry = Number.NEGATIVE_INFINITY;
  let maxLossExpiry = Number.POSITIVE_INFINITY;
  const breakevens: number[] = [];

  for (let i = 0; i <= steps; i += 1) {
    const s = minSpot + ((maxSpot - minSpot) * i) / steps;
    const pt = evaluateWhatIfPoint({
      spot: s,
      legs: input.legs,
      rate,
      dividendYield,
      ivShiftPts: 0,
      elapsedDays: 0,
      horizonDte: maxHorizonDays,
      contracts: input.qty,
      contractMultiplier: 100,
      model: 'american',
    });
    if (!Number.isFinite(pt.pnlT0) || !Number.isFinite(pt.pnlExpiry)) {
      return empty;
    }
    const prev = points[points.length - 1];
    if (prev !== undefined) {
      if ((prev.pnlExpiry < 0 && pt.pnlExpiry > 0) || (prev.pnlExpiry > 0 && pt.pnlExpiry < 0)) {
        const frac = Math.abs(prev.pnlExpiry) / (Math.abs(prev.pnlExpiry) + Math.abs(pt.pnlExpiry));
        breakevens.push(prev.spot + frac * (s - prev.spot));
      } else if (Math.abs(pt.pnlExpiry) <= 1e-6) {
        breakevens.push(s);
      }
    }
    points.push({ spot: s, pnlT0: pt.pnlT0, pnlExpiry: pt.pnlExpiry });
    minPnl = Math.min(minPnl, pt.pnlT0, pt.pnlExpiry);
    maxPnl = Math.max(maxPnl, pt.pnlT0, pt.pnlExpiry);
    maxProfitExpiry = Math.max(maxProfitExpiry, pt.pnlExpiry);
    maxLossExpiry = Math.min(maxLossExpiry, pt.pnlExpiry);
  }

  const t0Pricing = {
    spot: input.spot,
    rate,
    dividendYield,
    model: 'american' as const,
    legs: input.legs,
  };
  const finiteOrNull = (n: number): number | null => (Number.isFinite(n) ? n : null);
  const tpPnlUsd = input.tpGrossPnlUsd != null && Number.isFinite(input.tpGrossPnlUsd) ? input.tpGrossPnlUsd : null;
  const slPnlUsd = input.slGrossPnlUsd != null && Number.isFinite(input.slGrossPnlUsd) ? input.slGrossPnlUsd : null;

  const tpSpotLow = tpPnlUsd !== null ? finiteOrNull(solveImpliedSpotT0Side(tpPnlUsd, 'LOW', t0Pricing, input.qty, 100)) : null;
  const tpSpotHigh = tpPnlUsd !== null ? finiteOrNull(solveImpliedSpotT0Side(tpPnlUsd, 'HIGH', t0Pricing, input.qty, 100)) : null;
  const slSpotLow = slPnlUsd !== null ? finiteOrNull(solveImpliedSpotT0Side(slPnlUsd, 'LOW', t0Pricing, input.qty, 100)) : null;
  const slSpotHigh = slPnlUsd !== null ? finiteOrNull(solveImpliedSpotT0Side(slPnlUsd, 'HIGH', t0Pricing, input.qty, 100)) : null;

  if (tpPnlUsd !== null) {
    minPnl = Math.min(minPnl, tpPnlUsd);
    maxPnl = Math.max(maxPnl, tpPnlUsd);
  }
  if (slPnlUsd !== null) {
    minPnl = Math.min(minPnl, slPnlUsd);
    maxPnl = Math.max(maxPnl, slPnlUsd);
  }

  return {
    ok: true,
    points,
    spot: input.spot,
    minSpot,
    maxSpot,
    minPnl,
    maxPnl,
    breakevens,
    maxProfitExpiry,
    maxLossExpiry,
    tpPnlUsd,
    slPnlUsd,
    tpSpotLow,
    tpSpotHigh,
    slSpotLow,
    slSpotHigh,
  };
}

export function evaluateDraftRegimeTpSl(input: {
  readonly legs: readonly LegIntentInput[];
  readonly priceType: PriceType;
  readonly limitPriceAbs: string;
  readonly qty: number;
  readonly dteDays: number | null;
  readonly roundTripFeesMicros: Micros;
  readonly comboSpreadMicros: Micros;
  readonly gammaRegime: DealerGammaRegimeKind;
  readonly v22Regime?: V22VrpRegime;
  readonly daysToEarnings?: number | null;
  readonly t0Legs?: readonly WhatIfOptionLeg[] | null;
  readonly spot?: number | null;
  readonly rate?: number;
  readonly dividendYield?: number;
}): ComputeRegimeTpSlResult | null {
  const absMicros = parseDecimalToMicros(input.limitPriceAbs);
  if (absMicros === null || absMicros <= 0n || input.legs.length === 0 || input.dteDays === null || input.dteDays < 0) {
    return null;
  }
  const openNetDebitMicros = input.priceType === 'CREDIT' ? -absMicros : absMicros;
  const { family, widthPerUnitMicros } = inferRegimeTpSlFamily(input.legs, input.priceType);
  return computeRegimeTpSl({
    strategyFamily: family,
    openNetDebitMicros,
    widthPerUnitMicros,
    qty: input.qty,
    dteDays: input.dteDays,
    roundTripFeesMicros: input.roundTripFeesMicros,
    comboSpreadMicros: input.comboSpreadMicros,
    gammaRegime: input.gammaRegime,
    ...(input.v22Regime !== undefined ? { v22Regime: input.v22Regime } : {}),
    ...(input.daysToEarnings !== undefined ? { daysToEarnings: input.daysToEarnings } : {}),
    ...(input.t0Legs != null && input.t0Legs.length > 0 && input.spot != null && Number.isFinite(input.spot) && input.spot > 0
      ? {
          t0Pricing: {
            spot: input.spot,
            rate: input.rate ?? 0.045,
            dividendYield: input.dividendYield ?? 0,
            model: 'american',
            legs: input.t0Legs,
          },
        }
      : {}),
  });
}

export { convertTpSlTarget };
