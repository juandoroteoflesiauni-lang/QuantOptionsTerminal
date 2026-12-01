import type {
  BymaLiteGateStatus,
  BymaLiteReasonCode,
  CclBenchmarkStatus,
  CclReasonCode,
  FeedState,
  PreTradeGuardrailReasonCode,
  PreTradeGuardrailSnapshotDto,
  PreTradeMarketProfile,
  PreTradeOverallStatus,
  WalkTheBookGuardrailReasonCode,
  WalkTheBookGuardrailStatus,
  WalkTheBookSideSummaryDto,
  WalkTheBookSourceProvider,
} from '../../data/liveTypes';

export type PreTradeUiTone = 'positive' | 'warning' | 'danger' | 'neutral' | 'muted';

export type PreTradeExecutionBadge = 'FULL' | 'PARCIAL · COTA INFERIOR' | '—';

export const PRETRADE_EMPTY_MESSAGE = 'Sin guardrail pre-trade disponible' as const;
export const PRETRADE_GOVERNANCE_BADGE = 'Control Pre-Trade Nivel 1' as const;
export const PRETRADE_HISTORICAL_VP_NOTE =
  'Perfil de Volumen histórico: NO_INTRADAY_HISTORY' as const;

const MAX_PLAUSIBLE_UTC_SEC = 4_102_444_800;

const OVERALL_REASON_LABELS: Readonly<
  Record<PreTradeGuardrailReasonCode, { readonly label: string; readonly tone: PreTradeUiTone }>
> = Object.freeze({
  OK: { label: 'Controles habilitados', tone: 'positive' },
  ALL_BLOCKS_UNAVAILABLE: { label: 'Sin evidencia pre-trade disponible', tone: 'muted' },
  FEED_STALE_OR_DISCONNECTED: { label: 'Feed desactualizado o desconectado', tone: 'danger' },
  BYMA_LITE_GATE_ABSTAIN: { label: 'Compuerta BYMA en ABSTAIN (ilíquido)', tone: 'danger' },
  BYMA_LITE_GATE_DEGRADED: { label: 'Compuerta BYMA degradada', tone: 'warning' },
  WTB_CRITICAL_COVERAGE_LT_50PCT: { label: 'Profundidad L2 crítica (< 50%)', tone: 'danger' },
  WTB_PARTIAL_LOWER_BOUND: { label: 'Ejecución L2 parcial (cota inferior)', tone: 'warning' },
  WTB_LEVEL1_CONCENTRATION_GT_70PCT: { label: 'Concentración L1 > 70%', tone: 'warning' },
  WTB_DEGRADED_OR_UNSUPPORTED: { label: 'Sin libro L2 primario (solo L1/REST)', tone: 'warning' },
  CCL_LOO_INVALID_FOR_BIMONETARY: { label: 'Canasta CCL LOO inválida (< 3 pares)', tone: 'danger' },
  CCL_LOO_DEGRADED: { label: 'Canasta CCL LOO degradada', tone: 'warning' },
  CCL_TARGET_OUTLIER_GT_3SIGMA: { label: 'Basis CCL activo > 3σ MAD', tone: 'warning' },
});

export interface PreTradeReasonChipView {
  readonly code: PreTradeGuardrailReasonCode;
  readonly label: string;
  readonly tone: PreTradeUiTone;
}

export interface PreTradeWtbSideView {
  readonly side: 'BUY' | 'SELL';
  readonly sideLabel: 'COMPRA' | 'VENTA';
  readonly available: boolean;
  readonly targetQtyLabel: string;
  readonly executedQtyLabel: string;
  readonly coveragePctLabel: string;
  readonly executableFull: boolean;
  readonly isPartialLowerBound: boolean;
  readonly executionBadge: PreTradeExecutionBadge;
  readonly executionBadgeTone: PreTradeUiTone;
  readonly vwapPriceLabel: string;
  readonly arrivalMidPriceLabel: string;
  readonly notionalValueLabel: string;
  readonly visibleSlippageBpsLabel: string;
  readonly totalCostBpsLabel: string;
  readonly level1ConcentrationPctLabel: string;
  readonly level1ConcentrationAlert: boolean;
  readonly level1AlertBadge: 'CONC. L1 > 70%' | null;
}

export interface PreTradeWalkTheBookSectionView {
  readonly available: boolean;
  readonly status: WalkTheBookGuardrailStatus | null;
  readonly statusTone: PreTradeUiTone;
  readonly sourceProvider: WalkTheBookSourceProvider | null;
  readonly sourceLabel: string;
  readonly feedState: FeedState | null;
  readonly equityTicketLabel: string;
  readonly equityFeeBpsLabel: string;
  readonly buy: PreTradeWtbSideView;
  readonly sell: PreTradeWtbSideView;
  readonly hasOptionRow: boolean;
  readonly optionContractSymbol: string | null;
  readonly optionMultiplierBadge: 'mult 100x' | null;
  readonly optionTicketLabel: string;
  readonly optionFeeBpsLabel: string;
  readonly optionBuy: PreTradeWtbSideView | null;
  readonly optionSell: PreTradeWtbSideView | null;
  readonly reasonCodes: readonly WalkTheBookGuardrailReasonCode[];
}

export interface PreTradeCclLooSectionView {
  readonly status: CclBenchmarkStatus | null;
  readonly statusTone: PreTradeUiTone;
  readonly targetExclusionLabel: string;
  readonly basketCountLabel: string;
  readonly weightedMedianCclMidLabel: string;
  readonly executableBuyUsdLabel: string;
  readonly executableSellUsdLabel: string;
  readonly madArsLabel: string;
  readonly robustSigmaArsLabel: string;
  readonly oneSigmaBandLabel: string;
  readonly targetImpliedCclLabel: string;
  readonly targetLogBasisBpsLabel: string;
  readonly targetIsOutlier: boolean;
  readonly outlierBadgeLabel: 'OUTLIER > 3σ MAD' | null;
  readonly reasonCodes: readonly CclReasonCode[];
}

export interface PreTradeBymaLiteSectionView {
  readonly gateStatus: BymaLiteGateStatus | null;
  readonly statusTone: PreTradeUiTone;
  readonly windowSummaryLabel: string;
  readonly tradedDaysPctLabel: string;
  readonly missingBarsLabel: string;
  readonly fhtBpsLabel: string;
  readonly amihudUsdPer1MLabel: string;
  readonly adv20UsdLabel: string;
  readonly sigmaTimeScaledAnnualPctLabel: string;
  readonly yangZhangAnnualPctLabel: string;
  readonly yangZhangEligible: boolean;
  readonly yangZhangNote: string | null;
  readonly historicalVpStatus: 'NO_INTRADAY_HISTORY';
  readonly historicalVpNote: typeof PRETRADE_HISTORICAL_VP_NOTE;
  readonly reasonCodes: readonly BymaLiteReasonCode[];
}

export interface PreTradeGuardrailViewModel {
  readonly available: boolean;
  readonly emptyMessage: string | null;
  readonly symbol: string;
  readonly marketProfile: PreTradeMarketProfile | null;
  readonly hasAdr: boolean;
  readonly asOfUtcLabel: string;
  readonly overallStatus: PreTradeOverallStatus | null;
  readonly overallTone: PreTradeUiTone;
  readonly governanceBadge: typeof PRETRADE_GOVERNANCE_BADGE;
  readonly governanceLevel: 'LEVEL_1_PRE_TRADE';
  readonly executionAuthorized: false;
  readonly containsExperimentalSignals: false;
  readonly activeReasonChips: readonly PreTradeReasonChipView[];
  readonly walkTheBook: PreTradeWalkTheBookSectionView;
  readonly cclLoo: PreTradeCclLooSectionView;
  readonly bymaLiteGate: PreTradeBymaLiteSectionView;
}

export function isPreTradeFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function normZero(x: number): number {
  return Object.is(x, -0) || Math.abs(x) < 1e-12 ? 0 : x;
}

export function formatPreTradeNum(value: number | null | undefined, decimals = 2): string {
  if (!isPreTradeFinite(value)) return '—';
  return normZero(value).toFixed(decimals);
}

export function formatPreTradeSignedBps(value: number | null | undefined, decimals = 1): string {
  if (!isPreTradeFinite(value)) return '—';
  const v = normZero(value);
  const sign = v > 0 ? '+' : '';
  return `${sign}${v.toFixed(decimals)} bps`;
}

export function formatPreTradeBps(value: number | null | undefined, decimals = 1): string {
  if (!isPreTradeFinite(value)) return '—';
  return `${normZero(value).toFixed(decimals)} bps`;
}

export function formatPreTradePct(fraction: number | null | undefined): string {
  if (!isPreTradeFinite(fraction)) return '—';
  const pct = normZero(fraction * 100);
  if (!Number.isFinite(pct)) return '—';
  if (Math.abs(pct - Math.round(pct)) < 1e-6) {
    return `${Math.round(pct).toFixed(0)}%`;
  }
  return `${pct.toFixed(1)}%`;
}

export function formatPreTradeCompactUsd(usd: number | null | undefined): string {
  if (!isPreTradeFinite(usd)) return '—';
  const v = normZero(usd);
  if (Math.abs(v) >= 1_000_000) {
    return `US$ ${(v / 1_000_000).toFixed(2)}M`;
  }
  if (Math.abs(v) >= 1_000) {
    return `US$ ${(v / 1_000).toFixed(1)}k`;
  }
  return `US$ ${v.toFixed(0)}`;
}

export function formatPreTradeUtcSec(utcSec: number | null | undefined): string {
  if (!isPreTradeFinite(utcSec) || utcSec < 0 || utcSec > MAX_PLAUSIBLE_UTC_SEC) {
    return '—';
  }
  const iso = new Date(utcSec * 1_000).toISOString();
  return `${iso.slice(0, 19).replace('T', ' ')} UTC`;
}

function resolveOverallTone(status: PreTradeOverallStatus | null): PreTradeUiTone {
  switch (status) {
    case 'CLEAR':
      return 'positive';
    case 'CAUTION':
      return 'warning';
    case 'BLOCKED':
      return 'danger';
    default:
      return 'muted';
  }
}

function resolveWtbTone(status: WalkTheBookGuardrailStatus | null): PreTradeUiTone {
  switch (status) {
    case 'VALID':
      return 'positive';
    case 'DEGRADED':
      return 'warning';
    case 'ABSTAIN':
      return 'danger';
    default:
      return 'muted';
  }
}

function resolveCclTone(status: CclBenchmarkStatus | null): PreTradeUiTone {
  switch (status) {
    case 'VALID':
      return 'positive';
    case 'DEGRADED':
      return 'warning';
    case 'INVALID':
      return 'danger';
    default:
      return 'muted';
  }
}

function resolveGateTone(status: BymaLiteGateStatus | null): PreTradeUiTone {
  switch (status) {
    case 'ENABLED':
      return 'positive';
    case 'DEGRADED':
      return 'warning';
    case 'ABSTAIN':
      return 'danger';
    default:
      return 'muted';
  }
}

function buildEmptySideView(side: 'BUY' | 'SELL'): PreTradeWtbSideView {
  return {
    side,
    sideLabel: side === 'BUY' ? 'COMPRA' : 'VENTA',
    available: false,
    targetQtyLabel: '—',
    executedQtyLabel: '—',
    coveragePctLabel: '—',
    executableFull: false,
    isPartialLowerBound: false,
    executionBadge: '—',
    executionBadgeTone: 'muted',
    vwapPriceLabel: '—',
    arrivalMidPriceLabel: '—',
    notionalValueLabel: '—',
    visibleSlippageBpsLabel: '—',
    totalCostBpsLabel: '—',
    level1ConcentrationPctLabel: '—',
    level1ConcentrationAlert: false,
    level1AlertBadge: null,
  };
}

function buildSideView(
  side: 'BUY' | 'SELL',
  dto: WalkTheBookSideSummaryDto | null | undefined,
  unitSuffix: string,
): PreTradeWtbSideView {
  if (dto === null || dto === undefined || !isPreTradeFinite(dto.vwapPrice)) {
    return buildEmptySideView(side);
  }

  let executionBadge: PreTradeExecutionBadge = '—';
  let executionBadgeTone: PreTradeUiTone = 'muted';
  if (dto.executableFull) {
    executionBadge = 'FULL';
    executionBadgeTone = 'positive';
  } else if (dto.isPartialLowerBound) {
    executionBadge = 'PARCIAL · COTA INFERIOR';
    executionBadgeTone =
      isPreTradeFinite(dto.coverage) && dto.coverage < 0.5 ? 'danger' : 'warning';
  }

  const concAlert = dto.level1ConcentrationAlert === true;

  return {
    side,
    sideLabel: side === 'BUY' ? 'COMPRA' : 'VENTA',
    available: true,
    targetQtyLabel: isPreTradeFinite(dto.targetQty)
      ? `${Math.trunc(dto.targetQty)} ${unitSuffix}`
      : '—',
    executedQtyLabel: isPreTradeFinite(dto.executedQty)
      ? `${normZero(dto.executedQty).toFixed(0)} ${unitSuffix}`
      : '—',
    coveragePctLabel: formatPreTradePct(dto.coverage),
    executableFull: dto.executableFull,
    isPartialLowerBound: dto.isPartialLowerBound,
    executionBadge,
    executionBadgeTone,
    vwapPriceLabel: formatPreTradeNum(dto.vwapPrice, 2),
    arrivalMidPriceLabel: formatPreTradeNum(dto.arrivalMidPrice, 2),
    notionalValueLabel: isPreTradeFinite(dto.notionalValue)
      ? `$ ${normZero(dto.notionalValue).toFixed(2)}`
      : '—',
    visibleSlippageBpsLabel: formatPreTradeSignedBps(dto.visibleSlippageBps, 1),
    totalCostBpsLabel: formatPreTradeBps(dto.totalCostBps, 1),
    level1ConcentrationPctLabel: formatPreTradePct(dto.level1ConcentrationRatio),
    level1ConcentrationAlert: concAlert,
    level1AlertBadge: concAlert ? 'CONC. L1 > 70%' : null,
  };
}

function buildUnavailableViewModel(): PreTradeGuardrailViewModel {
  return {
    available: false,
    emptyMessage: PRETRADE_EMPTY_MESSAGE,
    symbol: '—',
    marketProfile: null,
    hasAdr: false,
    asOfUtcLabel: '—',
    overallStatus: null,
    overallTone: 'muted',
    governanceBadge: PRETRADE_GOVERNANCE_BADGE,
    governanceLevel: 'LEVEL_1_PRE_TRADE',
    executionAuthorized: false,
    containsExperimentalSignals: false,
    activeReasonChips: [],
    walkTheBook: {
      available: false,
      status: null,
      statusTone: 'muted',
      sourceProvider: null,
      sourceLabel: '—',
      feedState: null,
      equityTicketLabel: '—',
      equityFeeBpsLabel: '—',
      buy: buildEmptySideView('BUY'),
      sell: buildEmptySideView('SELL'),
      hasOptionRow: false,
      optionContractSymbol: null,
      optionMultiplierBadge: null,
      optionTicketLabel: '—',
      optionFeeBpsLabel: '—',
      optionBuy: null,
      optionSell: null,
      reasonCodes: [],
    },
    cclLoo: {
      status: null,
      statusTone: 'muted',
      targetExclusionLabel: '—',
      basketCountLabel: '—',
      weightedMedianCclMidLabel: '—',
      executableBuyUsdLabel: '—',
      executableSellUsdLabel: '—',
      madArsLabel: '—',
      robustSigmaArsLabel: '—',
      oneSigmaBandLabel: '—',
      targetImpliedCclLabel: '—',
      targetLogBasisBpsLabel: '—',
      targetIsOutlier: false,
      outlierBadgeLabel: null,
      reasonCodes: [],
    },
    bymaLiteGate: {
      gateStatus: null,
      statusTone: 'muted',
      windowSummaryLabel: '—',
      tradedDaysPctLabel: '—',
      missingBarsLabel: '—',
      fhtBpsLabel: '—',
      amihudUsdPer1MLabel: '—',
      adv20UsdLabel: '—',
      sigmaTimeScaledAnnualPctLabel: '—',
      yangZhangAnnualPctLabel: '—',
      yangZhangEligible: false,
      yangZhangNote: null,
      historicalVpStatus: 'NO_INTRADAY_HISTORY',
      historicalVpNote: PRETRADE_HISTORICAL_VP_NOTE,
      reasonCodes: [],
    },
  };
}

/**
 * Transformador puro de `PreTradeGuardrailSnapshotDto` hacia el ViewModel UI Nivel 1.
 * Garantías:
 *  - Todo número nulo o no finito se formatea explícitamente como `'—'`.
 *  - Cero mutaciones de argumentos, cero red, cero reloj oculto, cero señales Nivel 3.
 */
export function buildPreTradeGuardrailViewModel(
  dto: PreTradeGuardrailSnapshotDto | null | undefined,
): PreTradeGuardrailViewModel {
  if (dto === null || dto === undefined) {
    return buildUnavailableViewModel();
  }

  const wtb = dto.walkTheBook;
  const sourceLabel =
    wtb.sourceProvider === 'PRIMARY_XOMS_WS'
      ? 'Primary / XOMS L2'
      : wtb.sourceProvider === 'DATA912_REST'
        ? 'Data912 REST (Solo L1)'
        : 'Sin libro';

  const hasOptionRow =
    wtb.optionContractSymbol !== null &&
    wtb.optionBuy !== null &&
    wtb.optionSell !== null;

  const wtbSection: PreTradeWalkTheBookSectionView = {
    available: wtb.available,
    status: wtb.status,
    statusTone: resolveWtbTone(wtb.status),
    sourceProvider: wtb.sourceProvider,
    sourceLabel,
    feedState: wtb.feedState,
    equityTicketLabel: isPreTradeFinite(wtb.equityTargetQty)
      ? `${Math.trunc(wtb.equityTargetQty)} acc.`
      : '—',
    equityFeeBpsLabel: formatPreTradeBps(wtb.equityFeeBps, 1),
    buy: buildSideView('BUY', wtb.buy, 'acc.'),
    sell: buildSideView('SELL', wtb.sell, 'acc.'),
    hasOptionRow,
    optionContractSymbol: wtb.optionContractSymbol,
    optionMultiplierBadge: hasOptionRow ? 'mult 100x' : null,
    optionTicketLabel:
      hasOptionRow && isPreTradeFinite(wtb.optionTargetLots)
        ? `${Math.trunc(wtb.optionTargetLots)} lotes`
        : '—',
    optionFeeBpsLabel: hasOptionRow ? formatPreTradeBps(wtb.optionFeeBps, 1) : '—',
    optionBuy: hasOptionRow ? buildSideView('BUY', wtb.optionBuy, 'lotes') : null,
    optionSell: hasOptionRow ? buildSideView('SELL', wtb.optionSell, 'lotes') : null,
    reasonCodes: [...wtb.reasonCodes],
  };

  const ccl = dto.cclLoo;
  const midCcl = ccl.weightedMedianCclMid;
  const sigmaCcl = ccl.robustSigmaArs;
  const oneSigmaBandLabel =
    isPreTradeFinite(midCcl) && isPreTradeFinite(sigmaCcl)
      ? `[${normZero(midCcl - sigmaCcl).toFixed(2)}, ${normZero(midCcl + sigmaCcl).toFixed(2)}]`
      : '—';

  const cclSection: PreTradeCclLooSectionView = {
    status: ccl.status,
    statusTone: resolveCclTone(ccl.status),
    targetExclusionLabel:
      ccl.targetSymbolExcluded !== null
        ? `LOO sin ${ccl.targetSymbolExcluded}`
        : 'Canasta general (sin ADR propio)',
    basketCountLabel: `${ccl.basketSizeValid}/${ccl.basketSizeEligible} pares`,
    weightedMedianCclMidLabel: formatPreTradeNum(midCcl, 2),
    executableBuyUsdLabel: formatPreTradeNum(ccl.cclExecutableBuyUsd, 2),
    executableSellUsdLabel: formatPreTradeNum(ccl.cclExecutableSellUsd, 2),
    madArsLabel: formatPreTradeNum(ccl.madArs, 2),
    robustSigmaArsLabel: formatPreTradeNum(sigmaCcl, 2),
    oneSigmaBandLabel,
    targetImpliedCclLabel: formatPreTradeNum(ccl.targetImpliedCcl, 2),
    targetLogBasisBpsLabel: formatPreTradeSignedBps(ccl.targetLogBasisBps, 2),
    targetIsOutlier: ccl.targetIsOutlier === true,
    outlierBadgeLabel: ccl.targetIsOutlier === true ? 'OUTLIER > 3σ MAD' : null,
    reasonCodes: [...ccl.reasonCodes],
  };

  const gate = dto.bymaLiteGate;
  const yzLabel =
    gate.yangZhangEligible && isPreTradeFinite(gate.yangZhangAnnual)
      ? formatPreTradePct(gate.yangZhangAnnual)
      : '—';
  const yzNote = !gate.yangZhangEligible
    ? `Bloqueado en ${gate.gateStatus}`
    : null;

  const bymaSection: PreTradeBymaLiteSectionView = {
    gateStatus: gate.gateStatus,
    statusTone: resolveGateTone(gate.gateStatus),
    windowSummaryLabel:
      gate.windowSessions > 0
        ? `${gate.tradedDaysCount}/${gate.windowSessions} ruedas`
        : '—',
    tradedDaysPctLabel: formatPreTradePct(gate.tradedDaysFraction),
    missingBarsLabel: gate.windowSessions > 0 ? String(gate.missingCalendarBarsCount) : '—',
    fhtBpsLabel: formatPreTradeBps(gate.fhtSpreadBps, 1),
    amihudUsdPer1MLabel: formatPreTradeNum(gate.amihudUsdPer1M, 3),
    adv20UsdLabel: formatPreTradeCompactUsd(gate.adv20Usd),
    sigmaTimeScaledAnnualPctLabel: formatPreTradePct(gate.sigmaTimeScaledAnnual),
    yangZhangAnnualPctLabel: yzLabel,
    yangZhangEligible: gate.yangZhangEligible,
    yangZhangNote: yzNote,
    historicalVpStatus: 'NO_INTRADAY_HISTORY',
    historicalVpNote: PRETRADE_HISTORICAL_VP_NOTE,
    reasonCodes: [...gate.reasonCodes],
  };

  const activeReasonChips: PreTradeReasonChipView[] = [];
  for (const code of dto.reasonCodes) {
    if (code === 'OK') continue;
    const spec = OVERALL_REASON_LABELS[code];
    activeReasonChips.push({
      code,
      label: spec.label,
      tone: spec.tone,
    });
  }

  return {
    available: true,
    emptyMessage: null,
    symbol: dto.symbol.trim() !== '' ? dto.symbol : '—',
    marketProfile: dto.marketProfile,
    hasAdr: dto.hasAdr,
    asOfUtcLabel: formatPreTradeUtcSec(dto.asOfUtcSec),
    overallStatus: dto.overallStatus,
    overallTone: resolveOverallTone(dto.overallStatus),
    governanceBadge: PRETRADE_GOVERNANCE_BADGE,
    governanceLevel: 'LEVEL_1_PRE_TRADE',
    executionAuthorized: false,
    containsExperimentalSignals: false,
    activeReasonChips,
    walkTheBook: wtbSection,
    cclLoo: cclSection,
    bymaLiteGate: bymaSection,
  };
}
