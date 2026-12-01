import type {
  GgalPreTradeSizingOverlayDto,
  GgalPreTradeSizingReasonCode,
  GgalPreTradeSizingStatus,
} from '../../api/ggalSpecialistClient';

export type GgalPreTradeSizingTone = 'positive' | 'warning' | 'danger' | 'neutral' | 'muted';

export const GGAL_SIZING_GOVERNANCE_BADGE = 'Control Pre-Trade Nivel 1' as const;
export const GGAL_SIZING_EMPTY_MESSAGE = 'Sin overlay de sizing pre-trade disponible' as const;

const MAX_PLAUSIBLE_UTC_SEC = 4_102_444_800;

const SIZING_REASON_CATALOG: Readonly<
  Record<
    GgalPreTradeSizingReasonCode,
    { readonly label: string; readonly tone: GgalPreTradeSizingTone }
  >
> = Object.freeze({
  OK: { label: 'Sin restricciones activas', tone: 'positive' },
  INVALID_SIZING_INPUT: { label: 'Parámetros base de sizing inválidos', tone: 'muted' },
  PRETRADE_GUARDRAIL_UNAVAILABLE: { label: 'Guardrail F2-7 no disponible', tone: 'muted' },
  PRETRADE_GUARDRAIL_BLOCKED: { label: 'Bloqueo fail-closed Guardrail F2-7', tone: 'danger' },
  MISSING_MARGIN_REQUIREMENT: { label: 'Sin margen/aforo finito requerido (Motor 6)', tone: 'danger' },
  OPTION_L1_CONCENTRATION_DEPTH_CAP: { label: 'Concentración L1 > 70% (part. 50%)', tone: 'warning' },
  OPTION_PARTIAL_FILL_DEPTH_CAP: { label: 'Profundidad L2 parcial (part. 50%)', tone: 'warning' },
  OPTION_VISIBLE_DEPTH_CAP: { label: 'Tope por profundidad L2 visible', tone: 'warning' },
  OPTION_WTB_SLIPPAGE_HAIRCUT: { label: 'Recorte lineal por slippage WTB (75–150 bps)', tone: 'warning' },
  EXCESSIVE_OPTION_WTB_SLIPPAGE: { label: 'Slippage WTB excesivo (> 150 bps)', tone: 'danger' },
  UNVERIFIED_OPTION_L2_DEPTH: { label: 'Sin libro L2 verificado en opción (haircut 50%)', tone: 'warning' },
  INVALID_CCL_BENCHMARK: { label: 'Canasta CCL LOO inválida', tone: 'danger' },
  CCL_LOO_OUTLIER_HAIRCUT: { label: 'Outlier CCL LOO > 3σ MAD (haircut 50%)', tone: 'warning' },
  DEGRADED_CCL_BASKET_HAIRCUT: { label: 'Canasta CCL LOO degradada (haircut 75%)', tone: 'warning' },
  DR7_CONTEXT_ABSENT: { label: 'Contexto DR-7 ausente (factor 100%)', tone: 'neutral' },
  DR7_ABSTAIN_BLOCK: { label: 'Confluencia DR-7 en ABSTAIN (bloqueo)', tone: 'danger' },
  HIGH_DR7_FAMILY_CONTRADICTION: { label: 'Alta contradicción DR-7 > 0.60 (×0.65)', tone: 'warning' },
  WIDE_MANSKI_UNCERTAINTY_BAND: { label: 'Banda Manski DR-7 > 0.50 (×0.75)', tone: 'warning' },
});

export interface GgalPreTradeSizingReasonChip {
  readonly code: GgalPreTradeSizingReasonCode;
  readonly label: string;
  readonly tone: GgalPreTradeSizingTone;
}

export interface GgalPreTradeSizingHaircutsView {
  readonly liquidityFactorLabel: string;
  readonly liquidityTone: GgalPreTradeSizingTone;
  readonly cclFactorLabel: string;
  readonly cclTone: GgalPreTradeSizingTone;
  readonly dr7FactorLabel: string;
  readonly dr7Tone: GgalPreTradeSizingTone;
  readonly combinedFactorLabel: string;
  readonly combinedTone: GgalPreTradeSizingTone;
  readonly depthCappedLotsLabel: string;
  readonly depthParticipationPctLabel: string;
  readonly rawHaircutLotsLabel: string;
}

export interface GgalPreTradeSizingMarginView {
  readonly marginPerLotArsLabel: string;
  readonly baseMarginArsLabel: string;
  readonly adjustedMarginArsLabel: string;
  readonly cclDispersionBufferPctLabel: string;
  readonly marginCclStressBufferArsLabel: string;
  readonly totalStressedMarginArsLabel: string;
  readonly optionMidArsLabel: string;
  readonly visibleOptionSlippageBpsLabel: string;
  readonly effectiveTotalCostBpsLabel: string;
  readonly estimatedExecutionCostArsLabel: string;
}

export interface GgalPreTradeSizingViewModel {
  readonly available: boolean;
  readonly emptyMessage: string | null;
  readonly asOfUtcLabel: string;
  readonly contractSymbolLabel: string;
  readonly side: 'BUY' | 'SELL';
  readonly sideLabel: 'COMPRA' | 'VENTA';
  readonly multiplierLabel: string;
  readonly sizingStatus: GgalPreTradeSizingStatus;
  readonly statusLabel: string;
  readonly statusTone: GgalPreTradeSizingTone;
  readonly blocked: boolean;
  readonly governanceBadge: typeof GGAL_SIZING_GOVERNANCE_BADGE;
  readonly governanceLevel: 'LEVEL_1_PRE_TRADE';
  readonly executionAuthorized: false;
  readonly containsExperimentalSignals: false;
  readonly adjustedLotsLabel: string;
  readonly baseLotsLabel: string;
  readonly lotsSummaryLabel: string;
  readonly lotReductionPctLabel: string;
  readonly haircuts: GgalPreTradeSizingHaircutsView;
  readonly marginAndFriction: GgalPreTradeSizingMarginView;
  readonly dr7DiagnosticsLabel: string;
  readonly reasonCodes: readonly GgalPreTradeSizingReasonCode[];
  readonly reasonChips: readonly GgalPreTradeSizingReasonChip[];
}

export function isSizingFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function normZero(x: number): number {
  return Object.is(x, -0) || Math.abs(x) < 1e-12 ? 0 : x;
}

export function formatSizingArs(value: number | null | undefined, decimals = 0): string {
  if (!isSizingFinite(value)) return '—';
  const v = normZero(value);
  const absFormatted = Math.abs(v).toLocaleString('en-US', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
  return v < 0 ? `-$ ${absFormatted}` : `$ ${absFormatted}`;
}

export function formatSizingPct(fraction: number | null | undefined, decimals = 1): string {
  if (!isSizingFinite(fraction)) return '—';
  const pct = normZero(fraction * 100);
  if (!Number.isFinite(pct)) return '—';
  if (Math.abs(pct - Math.round(pct)) < 1e-6) {
    return `${Math.round(pct).toFixed(0)}%`;
  }
  return `${pct.toFixed(decimals)}%`;
}

export function formatSizingFactor(factor: number | null | undefined): string {
  if (!isSizingFinite(factor)) return '—';
  const v = normZero(factor);
  return `${(v * 100).toFixed(1)}% (${v.toFixed(2)}x)`;
}

export function formatSizingBps(bps: number | null | undefined, signed = false): string {
  if (!isSizingFinite(bps)) return '—';
  const v = normZero(bps);
  const prefix = signed && v > 0 ? '+' : '';
  return `${prefix}${v.toFixed(1)} bps`;
}

export function formatSizingLots(lots: number | null | undefined): string {
  if (!isSizingFinite(lots)) return '—';
  return `${Math.trunc(normZero(lots))} L`;
}

export function formatSizingUtcSec(utcSec: number | null | undefined): string {
  if (!isSizingFinite(utcSec) || utcSec < 0 || utcSec > MAX_PLAUSIBLE_UTC_SEC) {
    return '—';
  }
  const iso = new Date(utcSec * 1_000).toISOString();
  return `${iso.slice(0, 19).replace('T', ' ')} UTC`;
}

function resolveStatusMeta(status: GgalPreTradeSizingStatus): {
  readonly label: string;
  readonly tone: GgalPreTradeSizingTone;
} {
  switch (status) {
    case 'UNCONSTRAINED':
      return { label: 'UNCONSTRAINED · 100%', tone: 'positive' };
    case 'CAPPED':
      return { label: 'CAPPED · RECORTADO', tone: 'warning' };
    case 'BLOCKED':
      return { label: 'BLOCKED · FAIL-CLOSED', tone: 'danger' };
    case 'UNAVAILABLE':
      return { label: 'UNAVAILABLE', tone: 'muted' };
  }
}

function resolveHaircutTone(factor: number | null | undefined): GgalPreTradeSizingTone {
  if (!isSizingFinite(factor)) return 'muted';
  if (factor <= 0) return 'danger';
  if (factor < 0.999999) return 'warning';
  return 'positive';
}

function mapReasonChips(
  codes: readonly GgalPreTradeSizingReasonCode[],
): readonly GgalPreTradeSizingReasonChip[] {
  return codes.map((code) => {
    const meta = SIZING_REASON_CATALOG[code];
    return {
      code,
      label: meta !== undefined ? meta.label : code,
      tone: meta !== undefined ? meta.tone : 'neutral',
    };
  });
}

function buildUnavailableSizingViewModel(
  dto: GgalPreTradeSizingOverlayDto | null | undefined,
): GgalPreTradeSizingViewModel {
  const side: 'BUY' | 'SELL' = dto?.side === 'SELL' ? 'SELL' : 'BUY';
  const reasonCodes: readonly GgalPreTradeSizingReasonCode[] = dto?.reasonCodes ?? [];
  const baseLotsLabel = formatSizingLots(dto?.baseLots);
  return {
    available: false,
    emptyMessage: GGAL_SIZING_EMPTY_MESSAGE,
    asOfUtcLabel: formatSizingUtcSec(dto?.asOfUtcSec),
    contractSymbolLabel:
      dto?.contractSymbol !== null && dto?.contractSymbol !== undefined && dto.contractSymbol.length > 0
        ? dto.contractSymbol
        : '—',
    side,
    sideLabel: side === 'BUY' ? 'COMPRA' : 'VENTA',
    multiplierLabel: isSizingFinite(dto?.contractMultiplier)
      ? `mult ${Math.trunc(dto.contractMultiplier)}x`
      : '—',
    sizingStatus: 'UNAVAILABLE',
    statusLabel: 'UNAVAILABLE',
    statusTone: 'muted',
    blocked: false,
    governanceBadge: GGAL_SIZING_GOVERNANCE_BADGE,
    governanceLevel: 'LEVEL_1_PRE_TRADE',
    executionAuthorized: false,
    containsExperimentalSignals: false,
    adjustedLotsLabel: '—',
    baseLotsLabel,
    lotsSummaryLabel: baseLotsLabel === '—' ? '— / —' : `— / ${baseLotsLabel}`,
    lotReductionPctLabel: '—',
    haircuts: {
      liquidityFactorLabel: '—',
      liquidityTone: 'muted',
      cclFactorLabel: '—',
      cclTone: 'muted',
      dr7FactorLabel: '—',
      dr7Tone: 'muted',
      combinedFactorLabel: '—',
      combinedTone: 'muted',
      depthCappedLotsLabel: '—',
      depthParticipationPctLabel: '—',
      rawHaircutLotsLabel: '—',
    },
    marginAndFriction: {
      marginPerLotArsLabel: '—',
      baseMarginArsLabel: '—',
      adjustedMarginArsLabel: '—',
      cclDispersionBufferPctLabel: '—',
      marginCclStressBufferArsLabel: '—',
      totalStressedMarginArsLabel: '—',
      optionMidArsLabel: '—',
      visibleOptionSlippageBpsLabel: '—',
      effectiveTotalCostBpsLabel: '—',
      estimatedExecutionCostArsLabel: '—',
    },
    dr7DiagnosticsLabel: '—',
    reasonCodes,
    reasonChips: mapReasonChips(reasonCodes),
  };
}

/**
 * Construye un ViewModel determinista y libre de fallbacks silenciosos para el
 * Overlay Pre-Trade Nivel 1 de Sizing y Estrés de Margen en GGAL Specialist.
 */
export function buildGgalPreTradeSizingViewModel(
  dto: GgalPreTradeSizingOverlayDto | null | undefined,
): GgalPreTradeSizingViewModel {
  if (dto === null || dto === undefined || dto.sizingStatus === 'UNAVAILABLE') {
    return buildUnavailableSizingViewModel(dto);
  }

  const side: 'BUY' | 'SELL' = dto.side === 'SELL' ? 'SELL' : 'BUY';
  const statusMeta = resolveStatusMeta(dto.sizingStatus);
  const adjustedLotsLabel = formatSizingLots(dto.adjustedLots);
  const baseLotsLabel = formatSizingLots(dto.baseLots);
  const lotsSummaryLabel =
    isSizingFinite(dto.adjustedLots) && isSizingFinite(dto.baseLots)
      ? `${Math.trunc(normZero(dto.adjustedLots))} / ${Math.trunc(normZero(dto.baseLots))} lotes`
      : '—';

  const contraStr = isSizingFinite(dto.dr7ContradictionIndex)
    ? normZero(dto.dr7ContradictionIndex).toFixed(2)
    : '—';
  const manskiStr = isSizingFinite(dto.dr7ManskiWidth)
    ? normZero(dto.dr7ManskiWidth).toFixed(2)
    : '—';
  const dr7DiagnosticsLabel =
    contraStr === '—' && manskiStr === '—'
      ? '—'
      : `Contradicción ${contraStr} · Ancho Manski ${manskiStr}`;

  const cclThreeSigmaLabel = isSizingFinite(dto.cclDispersionBufferPct)
    ? formatSizingPct(dto.cclDispersionBufferPct * 3, 2)
    : '—';

  return {
    available: true,
    emptyMessage: null,
    asOfUtcLabel: formatSizingUtcSec(dto.asOfUtcSec),
    contractSymbolLabel:
      dto.contractSymbol !== null && dto.contractSymbol.length > 0 ? dto.contractSymbol : '—',
    side,
    sideLabel: side === 'BUY' ? 'COMPRA' : 'VENTA',
    multiplierLabel: isSizingFinite(dto.contractMultiplier)
      ? `mult ${Math.trunc(dto.contractMultiplier)}x`
      : '—',
    sizingStatus: dto.sizingStatus,
    statusLabel: statusMeta.label,
    statusTone: statusMeta.tone,
    blocked: dto.blocked,
    governanceBadge: GGAL_SIZING_GOVERNANCE_BADGE,
    governanceLevel: 'LEVEL_1_PRE_TRADE',
    executionAuthorized: false,
    containsExperimentalSignals: false,
    adjustedLotsLabel,
    baseLotsLabel,
    lotsSummaryLabel,
    lotReductionPctLabel: formatSizingPct(dto.lotReductionRatio, 1),
    haircuts: {
      liquidityFactorLabel: formatSizingFactor(dto.liquidityHaircut),
      liquidityTone: resolveHaircutTone(dto.liquidityHaircut),
      cclFactorLabel: formatSizingFactor(dto.cclHaircut),
      cclTone: resolveHaircutTone(dto.cclHaircut),
      dr7FactorLabel: formatSizingFactor(dto.dr7Haircut),
      dr7Tone: resolveHaircutTone(dto.dr7Haircut),
      combinedFactorLabel: formatSizingFactor(dto.combinedHaircut),
      combinedTone: resolveHaircutTone(dto.combinedHaircut),
      depthCappedLotsLabel: formatSizingLots(dto.depthCappedLots),
      depthParticipationPctLabel: formatSizingPct(dto.depthParticipation, 0),
      rawHaircutLotsLabel: formatSizingLots(dto.rawHaircutLots),
    },
    marginAndFriction: {
      marginPerLotArsLabel: formatSizingArs(dto.marginPerLotArs, 0),
      baseMarginArsLabel: formatSizingArs(dto.baseMarginArs, 0),
      adjustedMarginArsLabel: formatSizingArs(dto.adjustedMarginArs, 0),
      cclDispersionBufferPctLabel: cclThreeSigmaLabel,
      marginCclStressBufferArsLabel: formatSizingArs(dto.marginCclStressBufferArs, 0),
      totalStressedMarginArsLabel: formatSizingArs(dto.totalStressedMarginArs, 0),
      optionMidArsLabel: formatSizingArs(dto.optionMidArs, 2),
      visibleOptionSlippageBpsLabel: formatSizingBps(dto.visibleOptionSlippageBps, true),
      effectiveTotalCostBpsLabel: formatSizingBps(dto.effectiveTotalCostBps, false),
      estimatedExecutionCostArsLabel: formatSizingArs(dto.estimatedExecutionCostArs, 0),
    },
    dr7DiagnosticsLabel,
    reasonCodes: dto.reasonCodes,
    reasonChips: mapReasonChips(dto.reasonCodes),
  };
}
