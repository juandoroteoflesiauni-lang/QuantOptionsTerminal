import {
  formatMicrosToDecimal,
  parseDecimalToMicros,
  parseOccSymbol,
  planStrategyRoll,
  type AtomicRollPacketSpec,
  type ComboPositionViewDto,
  type ExchangeFeeProfile,
  type Micros,
  type PlannedStrategyRollCandidate,
  type PriceType,
  type RollChainExpirySlice,
  type RollChainOptionQuote,
  type RollQuoteLegInput,
  type StrategyRollKind,
} from '../../../../src/core/execution/index.js';
import type { OpraQuoteQuality } from '../../../../src/core/opraOptionIntegrity.js';
import type {
  ExecChainRow,
  ExecComboQuote,
  ExecPortfolioAnalytics,
  ExecRuleFields,
} from '../../api/alpacaExecClient.js';
import { canonicalOptionSymbol, comboDte } from './alpacaExecViewModel.js';

// ---------------------------------------------------------------------------
// 1. Dynamic Lot Controls (`+1`, `-1`, `K` of `N`, `25%`, `50%`, `100%`, Tranches)
// ---------------------------------------------------------------------------

export interface LotActionTargets {
  readonly openQty: number;
  readonly canDecrementOne: boolean;
  readonly qty25Pct: number | null;
  readonly qty50Pct: number | null;
  readonly qty100Pct: number;
  readonly canSplitTranches: boolean;
  readonly tp1Qty: number;
  readonly runnerQty: number;
}

export function computeLotActionTargets(openQty: number): LotActionTargets {
  const safeQty = Number.isSafeInteger(openQty) && openQty > 0 ? openQty : 0;
  const qty25Pct = safeQty >= 4 ? Math.max(1, Math.floor(safeQty * 0.25)) : null;
  const qty50Pct = safeQty >= 2 ? Math.floor(safeQty / 2) : null;
  const tp1Qty = safeQty >= 2 ? Math.floor(safeQty / 2) : 0;
  const runnerQty = safeQty >= 2 ? safeQty - tp1Qty : 0;
  return {
    openQty: safeQty,
    canDecrementOne: safeQty >= 2,
    qty25Pct,
    qty50Pct,
    qty100Pct: safeQty,
    canSplitTranches: safeQty >= 2,
    tp1Qty,
    runnerQty,
  };
}

export interface PartialReduceEstimate {
  readonly valid: boolean;
  readonly closeQty: number;
  readonly remainingQty: number;
  readonly closeSharePct: number;
  readonly estimatedRealizedPnlNaturalUsd: number;
  readonly estimatedRealizedPnlMidUsd: number;
}

export function estimatePartialReduceMetrics(
  combo: ComboPositionViewDto,
  closeQty: number,
): PartialReduceEstimate {
  if (!Number.isSafeInteger(combo.openQty) || combo.openQty < 1 || !Number.isSafeInteger(closeQty) || closeQty < 1 || closeQty > combo.openQty) {
    return {
      valid: false,
      closeQty: 0,
      remainingQty: Math.max(0, combo.openQty),
      closeSharePct: Number.NaN,
      estimatedRealizedPnlNaturalUsd: Number.NaN,
      estimatedRealizedPnlMidUsd: Number.NaN,
    };
  }
  const ratio = closeQty / combo.openQty;
  const natTotal = combo.unrealizedPnlNatural != null ? Number(combo.unrealizedPnlNatural) : Number.NaN;
  const midTotal = combo.unrealizedPnlMid != null ? Number(combo.unrealizedPnlMid) : Number.NaN;
  return {
    valid: true,
    closeQty,
    remainingQty: combo.openQty - closeQty,
    closeSharePct: ratio * 100,
    estimatedRealizedPnlNaturalUsd: Number.isFinite(natTotal) ? natTotal * ratio : Number.NaN,
    estimatedRealizedPnlMidUsd: Number.isFinite(midTotal) ? midTotal * ratio : Number.NaN,
  };
}

export type ScaleInCheckStatus = 'FIT' | 'WARN_CONCENTRATION' | 'EXCEEDS_FUNDS' | 'UNKNOWN';

export interface ScaleInRiskCheckResult {
  readonly status: ScaleInCheckStatus;
  readonly estimatedUnitRiskUsd: number;
  readonly projectedDefinedRiskPctOfNlv: number;
  readonly message: string;
}

function inferComboWidthPerUnitUsd(combo: ComboPositionViewDto): number | null {
  const parsed = combo.legs
    .map((l) => ({ leg: l, occ: parseOccSymbol(l.symbol) }))
    .filter((x): x is { leg: ComboPositionViewDto['legs'][number]; occ: NonNullable<ReturnType<typeof parseOccSymbol>> } => x.occ !== null);
  if (parsed.length < 2) return null;
  const puts = parsed.filter((x) => x.occ.optionType === 'P');
  const calls = parsed.filter((x) => x.occ.optionType === 'C');
  const widths: number[] = [];
  if (puts.length === 2) {
    const a = Number(puts[0]!.occ.strikeMicros) / 1e6;
    const b = Number(puts[1]!.occ.strikeMicros) / 1e6;
    widths.push(Math.abs(a - b));
  }
  if (calls.length === 2) {
    const a = Number(calls[0]!.occ.strikeMicros) / 1e6;
    const b = Number(calls[1]!.occ.strikeMicros) / 1e6;
    widths.push(Math.abs(a - b));
  }
  if (widths.length === 0) return null;
  return Math.max(...widths);
}

export function evaluateScaleInRiskCheck(input: {
  readonly combo: ComboPositionViewDto;
  readonly qtyToAdd?: number;
  readonly availableFundsUsd: number | null;
  readonly nlvUsd: number | null;
  readonly openDefinedRiskUsd: number | null;
  readonly maxRiskPctOfNlv?: number;
}): ScaleInRiskCheckResult {
  const qtyAdd = input.qtyToAdd ?? 1;
  const maxPct = input.maxRiskPctOfNlv ?? 20;
  const widthUsd = inferComboWidthPerUnitUsd(input.combo);
  const entrySigned = input.combo.entryNetPriceSigned != null ? Number(input.combo.entryNetPriceSigned) : Number.NaN;

  let unitRiskUsd = Number.NaN;
  if (widthUsd !== null && Number.isFinite(entrySigned)) {
    // Credit spread (entry < 0): max risk = (width - |credit|) * 100; Debit spread: entry * 100
    unitRiskUsd = entrySigned < 0
      ? Math.max(0, widthUsd + entrySigned) * 100
      : Math.max(0, entrySigned) * 100;
  } else if (input.combo.legs.length === 1 && Number.isFinite(entrySigned) && entrySigned > 0) {
    unitRiskUsd = entrySigned * 100;
  }

  if (!Number.isFinite(unitRiskUsd) || unitRiskUsd <= 0) {
    return {
      status: 'UNKNOWN',
      estimatedUnitRiskUsd: Number.NaN,
      projectedDefinedRiskPctOfNlv: Number.NaN,
      message: 'Sin base de riesgo unitario verificable; validá en Vista Previa Reg-T.',
    };
  }

  const addedRiskUsd = unitRiskUsd * qtyAdd;
  if (input.availableFundsUsd !== null && Number.isFinite(input.availableFundsUsd) && addedRiskUsd > input.availableFundsUsd) {
    return {
      status: 'EXCEEDS_FUNDS',
      estimatedUnitRiskUsd: unitRiskUsd,
      projectedDefinedRiskPctOfNlv:
        input.nlvUsd !== null && input.nlvUsd > 0 && input.openDefinedRiskUsd !== null
          ? ((input.openDefinedRiskUsd + addedRiskUsd) / input.nlvUsd) * 100
          : Number.NaN,
      message: `Riesgo adicional est. $${addedRiskUsd.toFixed(0)} supera Available Funds ($${input.availableFundsUsd.toFixed(0)}).`,
    };
  }

  const projectedPct =
    input.nlvUsd !== null && Number.isFinite(input.nlvUsd) && input.nlvUsd > 0 && input.openDefinedRiskUsd !== null && Number.isFinite(input.openDefinedRiskUsd)
      ? ((input.openDefinedRiskUsd + addedRiskUsd) / input.nlvUsd) * 100
      : Number.NaN;

  if (Number.isFinite(projectedPct) && projectedPct > maxPct) {
    return {
      status: 'WARN_CONCENTRATION',
      estimatedUnitRiskUsd: unitRiskUsd,
      projectedDefinedRiskPctOfNlv: projectedPct,
      message: `+${String(qtyAdd)} lote llevaría el riesgo definido a ${projectedPct.toFixed(1)} % del NLV (tope ${String(maxPct)} %).`,
    };
  }

  return {
    status: 'FIT',
    estimatedUnitRiskUsd: unitRiskUsd,
    projectedDefinedRiskPctOfNlv: projectedPct,
    message: `Apto · Riesgo est. +$${addedRiskUsd.toFixed(0)} por ${String(qtyAdd)} lote.`,
  };
}

export interface TrancheSplitRulePair {
  readonly ok: boolean;
  readonly reason?: string;
  readonly tp1Qty: number;
  readonly runnerQty: number;
  readonly tp1Fields?: ExecRuleFields;
  readonly runnerFields?: ExecRuleFields;
}

export function buildTrancheSplitRulePair(combo: ComboPositionViewDto): TrancheSplitRulePair {
  const targets = computeLotActionTargets(combo.openQty);
  if (!targets.canSplitTranches) {
    return { ok: false, reason: 'Se requieren al menos 2 lotes abiertos para dividir en TP1 + Runner.', tp1Qty: 0, runnerQty: 0 };
  }
  const entryMicros = combo.entryNetPriceSigned != null ? parseDecimalToMicros(combo.entryNetPriceSigned) : null;
  if (entryMicros === null || entryMicros === 0n) {
    return { ok: false, reason: 'Falta precio neto de entrada firmado en el combo.', tp1Qty: targets.tp1Qty, runnerQty: targets.runnerQty };
  }

  const absEntry = entryMicros < 0n ? -entryMicros : entryMicros;
  const isCredit = entryMicros < 0n;
  // TP1 at +45% credit captured (close debit = 55% of credit) or +45% ROI on debit (close credit = -145% of debit)
  const tpCloseSignedMicros = isCredit ? (absEntry * 55n) / 100n : -((absEntry * 145n) / 100n);
  const slCloseSignedMicros = isCredit ? (absEntry * 165n) / 100n : -((absEntry * 55n) / 100n);
  const activationUnitMicros = (absEntry * 45n) / 100n;

  const tpSigned = formatMicrosToDecimal(tpCloseSignedMicros);
  const slSigned = formatMicrosToDecimal(slCloseSignedMicros);
  const activationUsd = formatMicrosToDecimal(activationUnitMicros);
  const ocaGroupId = `oco-split-${combo.strategyId.slice(0, 12)}`;

  const tp1Fields: ExecRuleFields = {
    strategyId: combo.strategyId,
    ocaGroupId,
    enabled: true,
    mode: 'SEMI_AUTO',
    ruleKind: 'BRACKET',
    triggerMode: 'COMBO_MARK',
    ruleQty: targets.tp1Qty,
    tpCloseDebitAbs: tpCloseSignedMicros > 0n ? tpSigned : null,
    slCloseDebitAbs: slCloseSignedMicros > 0n ? slSigned : null,
    tpCloseNetDebit: tpSigned,
    slCloseNetDebit: slSigned,
    debounceSeconds: 5,
    structural: null,
    autoExecConfirmedAtUtcMs: null,
    walkerConfig: null,
  };

  const runnerFields: ExecRuleFields = {
    strategyId: combo.strategyId,
    enabled: true,
    mode: 'SEMI_AUTO',
    ruleKind: 'TRAILING_TP',
    triggerMode: 'COMBO_MARK',
    ruleQty: targets.runnerQty,
    tpCloseDebitAbs: null,
    slCloseDebitAbs: null,
    activationProfitUsd: activationUsd,
    trailingPctBps: 1500,
    debounceSeconds: 5,
    structural: null,
    autoExecConfirmedAtUtcMs: null,
    walkerConfig: null,
  };

  return {
    ok: true,
    tp1Qty: targets.tp1Qty,
    runnerQty: targets.runnerQty,
    tp1Fields,
    runnerFields,
  };
}

// ---------------------------------------------------------------------------
// 2. Atomic Roll Comparison ViewModel (`planStrategyRoll` -> Antes vs. Después)
// ---------------------------------------------------------------------------

export type RollFilterTab = 'ALL' | StrategyRollKind;

export interface RollComparisonRow {
  readonly id: string;
  readonly rollKind: StrategyRollKind;
  readonly label: string;
  readonly currentExpiration: string;
  readonly currentDte: number | null;
  readonly targetExpiration: string;
  readonly targetDte: number | null;
  readonly currentLegsSummary: string;
  readonly targetLegsSummary: string;
  readonly executionMode: 'ATOMIC_SINGLE_BAG' | 'ATOMIC_WING_PAIR';
  readonly packetCount: 1 | 2;
  readonly transitionLegCount: number;
  readonly priceType: PriceType;
  readonly netRollPerUnitUsd: number;
  readonly netRollCashFlowUsd: number;
  readonly rollFeesUsd: number;
  readonly netRollAfterFeesUsd: number;
  readonly postRollMaxLossUsd: number | null;
  readonly packets: readonly AtomicRollPacketSpec[];
  readonly candidate: PlannedStrategyRollCandidate;
}

const VALID_OPRA_QUALITIES = new Set<OpraQuoteQuality>([
  'VALID_TWO_SIDED',
  'ONE_SIDED_ZERO_BID',
  'LOCKED_QUOTE',
  'CROSSED_QUOTE',
  'NO_QUOTE',
]);

function summarizeLegsCompact(legs: readonly { readonly symbol: string; readonly side: 'buy' | 'sell'; readonly ratioQty: number }[]): string {
  return legs
    .map((l) => {
      const occ = parseOccSymbol(l.symbol);
      const sign = l.side === 'buy' ? '+' : '-';
      if (occ === null) return `${sign}${String(l.ratioQty)} ${l.symbol}`;
      const strike = Number(occ.strikeMicros) / 1e6;
      const strikeStr = Number.isInteger(strike) ? String(strike) : strike.toFixed(1);
      return `${sign}${String(l.ratioQty)} ${strikeStr}${occ.optionType}`;
    })
    .join(' / ');
}

function toSafeMicrosUsd(usd: number | null | undefined, fallbackUsd: number): Micros {
  const val = usd !== null && usd !== undefined && Number.isFinite(usd) && usd > 0 ? usd : fallbackUsd;
  return BigInt(Math.round(val * 1_000_000));
}

export function buildRollCandidatesForCombo(input: {
  readonly combo: ComboPositionViewDto;
  readonly currentComboQuote?: ExecComboQuote | null;
  readonly chainByExpiry: Readonly<Record<string, readonly ExecChainRow[]>>;
  readonly spot: number | null;
  readonly nowMs: number;
  readonly tradeDate: string;
  readonly buyingPowerUsd: number | null;
  readonly equityUsd: number | null;
  readonly exchangeProfile?: ExchangeFeeProfile;
  readonly maxRiskPerTradePct?: string;
  readonly minRollOutDteGain?: number;
}): readonly RollComparisonRow[] {
  if (input.spot === null || !Number.isFinite(input.spot) || input.spot <= 0) {
    return [];
  }

  // Index hydrated chain rows by canonical compact symbol for current-leg quote resolution
  const chainRowBySym = new Map<string, ExecChainRow>();
  const chainExpiries: RollChainExpirySlice[] = [];

  for (const [expiration, rows] of Object.entries(input.chainByExpiry)) {
    const dte = comboDte(expiration, input.nowMs);
    if (dte === null || dte < 0) continue;
    const quotes: RollChainOptionQuote[] = [];
    for (const row of rows) {
      const sym = canonicalOptionSymbol(row.ticker);
      if (sym === null) continue;
      chainRowBySym.set(sym, row);
      const bid = row.bid ?? Number.NaN;
      const ask = row.ask ?? Number.NaN;
      if (!Number.isFinite(bid) || !Number.isFinite(ask)) continue;
      const rawQ = row.quoteQuality as OpraQuoteQuality | undefined;
      const quoteQuality = rawQ !== undefined && VALID_OPRA_QUALITIES.has(rawQ) ? rawQ : undefined;
      quotes.push({
        symbol: sym,
        optionType: row.contractType === 'call' ? 'C' : 'P',
        strike: row.strike,
        bid,
        ask,
        bidSize: row.bidSize ?? 10,
        askSize: row.askSize ?? 10,
        ...(quoteQuality !== undefined ? { quoteQuality } : {}),
      });
    }
    if (quotes.length > 0) {
      chainExpiries.push({ expiration, dte, quotes });
    }
  }

  if (chainExpiries.length === 0) return [];

  // Resolve live bid/ask on each open combo leg (preferring comboQuote, falling back to hydrated chain)
  const currentLegs: RollQuoteLegInput[] = [];
  for (let i = 0; i < input.combo.legs.length; i++) {
    const leg = input.combo.legs[i]!;
    const sym = canonicalOptionSymbol(leg.symbol);
    if (sym === null) return [];
    const liveQ = input.currentComboQuote?.quotes[i] ?? null;
    const chainQ = chainRowBySym.get(sym);
    const bid = liveQ !== null ? Number(liveQ.bid) : (chainQ?.bid ?? Number.NaN);
    const ask = liveQ !== null ? Number(liveQ.ask) : (chainQ?.ask ?? Number.NaN);
    if (!Number.isFinite(bid) || !Number.isFinite(ask)) return [];
    const rawQual = (liveQ?.quoteQuality ?? chainQ?.quoteQuality) as OpraQuoteQuality | undefined;
    const quoteQuality = rawQual !== undefined && VALID_OPRA_QUALITIES.has(rawQual) ? rawQual : undefined;
    currentLegs.push({
      symbol: sym,
      side: leg.side,
      ratioQty: leg.ratioQty,
      bid,
      ask,
      bidSize: liveQ?.bidSize ?? chainQ?.bidSize ?? 10,
      askSize: liveQ?.askSize ?? chainQ?.askSize ?? 10,
      ...(quoteQuality !== undefined ? { quoteQuality } : {}),
    });
  }

  const res = planStrategyRoll({
    strategyId: input.combo.strategyId,
    strategyType: input.combo.strategyType,
    underlying: input.combo.underlying,
    spot: input.spot,
    openQty: input.combo.openQty,
    tradeDate: input.tradeDate,
    ...(input.exchangeProfile !== undefined ? { exchangeProfile: input.exchangeProfile } : {}),
    buyingPowerMicros: toSafeMicrosUsd(input.buyingPowerUsd, 10_000),
    equityMicros: toSafeMicrosUsd(input.equityUsd, 10_000),
    maxRiskPerTradePct: input.maxRiskPerTradePct ?? '25',
    ...(input.minRollOutDteGain !== undefined ? { minRollOutDteGain: input.minRollOutDteGain } : {}),
    currentLegs,
    chainExpiries,
  });

  const currentDte = comboDte(input.combo.expiration, input.nowMs);
  const currentLegsSummary = summarizeLegsCompact(currentLegs);

  return res.candidates.map((cand, idx) => {
    const tr = cand.transition;
    const targetDte = comboDte(cand.targetExpiration, input.nowMs);
    return {
      id: `${cand.rollKind}-${cand.targetExpiration}-${String(idx)}`,
      rollKind: cand.rollKind,
      label: cand.label,
      currentExpiration: input.combo.expiration,
      currentDte,
      targetExpiration: cand.targetExpiration,
      targetDte,
      currentLegsSummary,
      targetLegsSummary: summarizeLegsCompact(cand.targetOpenLegs),
      executionMode: tr.executionMode,
      packetCount: tr.packetCount,
      transitionLegCount: tr.transitionLegCount,
      priceType: tr.priceType,
      netRollPerUnitUsd: Number(tr.netRollDebitPerUnitMicros) / 1e6,
      netRollCashFlowUsd: Number(tr.netRollCashFlowMicros) / 1e6,
      rollFeesUsd: Number(tr.rollFeesMicros) / 1e6,
      netRollAfterFeesUsd: Number(tr.netRollAfterFeesMicros) / 1e6,
      postRollMaxLossUsd: tr.executionMode === 'ATOMIC_SINGLE_BAG' ? Number(tr.postRollMaxLossMicros) / 1e6 : null,
      packets: tr.packets,
      candidate: cand,
    };
  });
}

// ---------------------------------------------------------------------------
// 3. Live Portfolio Stress Grid, Risk Budget & Theta Harvest Projections
// ---------------------------------------------------------------------------

export interface StressMatrixGridView {
  readonly coverageStatus: 'COMPLETE' | 'PARTIAL' | 'EMPTY';
  readonly activePositionsCount: number;
  readonly coveredPositionsCount: number;
  readonly missingBetaSymbols: readonly string[];
  readonly missingIvSymbols: readonly string[];
  readonly worstTotalPnlUsd: number | null;
  readonly anyFinra4210Deficit: boolean;
  readonly spyShocksPct: readonly number[];
  readonly ivShocksPts: readonly number[];
  readonly cellByKey: Readonly<Record<string, ExecPortfolioAnalytics['stressMatrix']['cells'][number]>>;
}

export function stressCellKey(spyShockPct: number, ivShockPts: number): string {
  return `${spyShockPct.toFixed(4)}|${ivShockPts.toFixed(2)}`;
}

export function buildStressMatrixGrid(analytics: ExecPortfolioAnalytics | null): StressMatrixGridView | null {
  if (analytics === null) return null;
  const m = analytics.stressMatrix;
  const spySet = new Set<number>();
  const ivSet = new Set<number>();
  const cellByKey: Record<string, ExecPortfolioAnalytics['stressMatrix']['cells'][number]> = {};
  let anyFinra4210Deficit = false;

  for (const cell of m.cells) {
    spySet.add(cell.spyShockPct);
    ivSet.add(cell.ivShockPts);
    cellByKey[stressCellKey(cell.spyShockPct, cell.ivShockPts)] = cell;
    if (cell.finra4210DeficitActive) anyFinra4210Deficit = true;
  }

  return {
    coverageStatus: m.coverageStatus,
    activePositionsCount: m.activePositionsCount,
    coveredPositionsCount: m.coveredPositionsCount,
    missingBetaSymbols: m.missingBetaSymbols,
    missingIvSymbols: m.missingIvSymbols,
    worstTotalPnlUsd: m.worstTotalPnlUsd,
    anyFinra4210Deficit,
    spyShocksPct: [...spySet].sort((a, b) => a - b),
    ivShocksPts: [...ivSet].sort((a, b) => a - b),
    cellByKey,
  };
}

export interface ThetaHarvestRowView {
  readonly strategyId: string;
  readonly underlying: string;
  readonly label: string;
  readonly openQty: number;
  readonly expiration: string;
  readonly creditCapturedPct: number | null;
  readonly dteElapsedPct: number | null;
  readonly remainingNetGainUsd: string;
  readonly remainingRiskUsd: string;
  readonly remainingGainToRiskRatio: number | null;
  readonly dailyThetaPer1kRemainingRiskUsd: number | null;
  readonly signal: 'HARVEST_NOW' | 'WATCH_HARVEST' | 'HOLD';
  readonly reason: string;
}

const HARVEST_PRIORITY: Readonly<Record<'HARVEST_NOW' | 'WATCH_HARVEST' | 'HOLD', number>> = {
  HARVEST_NOW: 0,
  WATCH_HARVEST: 1,
  HOLD: 2,
};

export function buildThetaHarvestRows(
  analytics: ExecPortfolioAnalytics | null,
  combos: readonly ComboPositionViewDto[],
): readonly ThetaHarvestRowView[] {
  if (analytics === null) return [];
  const comboMap = new Map(combos.map((c) => [c.strategyId, c]));
  return analytics.thetaHarvest
    .map((item) => {
      const combo = comboMap.get(item.strategyId);
      return {
        strategyId: item.strategyId,
        underlying: combo?.underlying ?? '—',
        label: combo?.label ?? combo?.strategyType ?? item.strategyId,
        openQty: combo?.openQty ?? 0,
        expiration: combo?.expiration ?? '—',
        creditCapturedPct: item.creditCapturedPct,
        dteElapsedPct: item.dteElapsedPct,
        remainingNetGainUsd: item.remainingNetGainUsd,
        remainingRiskUsd: item.remainingRiskUsd,
        remainingGainToRiskRatio: item.remainingGainToRiskRatio,
        dailyThetaPer1kRemainingRiskUsd: item.dailyThetaPer1kRemainingRiskUsd,
        signal: item.signal,
        reason: item.reason,
      };
    })
    .sort((a, b) => {
      const prio = HARVEST_PRIORITY[a.signal] - HARVEST_PRIORITY[b.signal];
      if (prio !== 0) return prio;
      return (b.creditCapturedPct ?? -1) - (a.creditCapturedPct ?? -1);
    });
}

export function harvestReasonLabelEs(reason: string): string {
  switch (reason) {
    case 'CAPTURED_70PCT_LOW_REMAINING_ASYMMETRY':
      return '≥70 % capturado · Asimetría remanente desfavorable';
    case 'AHEAD_OF_DECAY_SCHEDULE':
      return 'Ganancia muy adelantada vs. DTE transcurrido';
    case 'REMAINING_GAIN_NEAR_EXIT_FRICTION':
      return 'Ganancia remanente cercana a fricción de salida';
    case 'APPROACHING_HARVEST_ZONE':
      return 'Acercándose a zona de cosecha (≥50 %)';
    case 'ACTIVE_CARRY':
      return 'Carry activo eficiente';
    default:
      return reason;
  }
}

export function formatSignedUsd(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  const sign = value > 0 ? '+' : value < 0 ? '-' : '';
  return `${sign}$${Math.abs(value).toFixed(2)}`;
}

export function formatPctOrDash(value: number | null | undefined, digits = 1): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return `${value.toFixed(digits)} %`;
}
