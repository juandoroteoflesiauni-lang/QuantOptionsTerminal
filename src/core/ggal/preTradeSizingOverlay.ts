/**
 * Pieza F3-2 — Overlay Determinista de Sizing y Estrés de Margen en GGAL Specialist
 * (Integración Motor 6/7 + Guardrail Pre-Trade F2-7 + Confluencia Estructurada DR-7 F2-5).
 *
 * Convenciones estrictas (AGENTS.md):
 *  - Funciones 100 % puras en TypeScript: cero red, cero reloj oculto, cero UI, cero mutación.
 *  - Estándar temporal único: segundos UTC enteros (`timestampUnit: 'UTC_SECONDS'`).
 *  - `Number.NaN` en memoria para toda métrica no calculable; serialización a `null`
 *    únicamente en `toGgalPreTradeSizingOverlayDto` vía `toDtoNullable`.
 *  - Gobernanza estricta Control Pre-Trade Nivel 1 (`LEVEL_1_PRE_TRADE`,
 *    `executionAuthorized: false`, `containsExperimentalSignals: false`).
 *  - Desambiguación estricta de nombres bimonetarios: `conversionRatio`.
 */

import type { Dr7ConfluenceSnapshotDto } from '../confluence/types.js';
import { isValidPreTradeUtcSec } from '../econometrics/preTradeGuardrailBridge.js';
import {
  toDtoNullable,
  type PreTradeGovernanceMeta,
  type PreTradeGuardrailSnapshotDto,
} from '../econometrics/types.js';
import { GGAL_BYMA_LOT_SIZE, type OrderSide } from './types.js';

export const DEFAULT_MAX_OPTION_SLIPPAGE_BPS = 150;
export const DEFAULT_DEPTH_PARTICIPATION_FULL = 0.80;
export const DEFAULT_DEPTH_PARTICIPATION_CONCENTRATED_OR_PARTIAL = 0.50;
export const DEFAULT_UNVERIFIED_L2_HAIRCUT = 0.50;
export const DEFAULT_CCL_OUTLIER_HAIRCUT = 0.50;
export const DEFAULT_CCL_DEGRADED_HAIRCUT = 0.75;
export const DEFAULT_CCL_STRESS_SIGMA_MULT = 3.0;
export const DEFAULT_DR7_CONTRADICTION_THRESHOLD = 0.60;
export const DEFAULT_DR7_CONTRADICTION_HAIRCUT = 0.65;
export const DEFAULT_DR7_MANSKI_WIDTH_THRESHOLD = 0.50;
export const DEFAULT_DR7_MANSKI_UNCERTAINTY_HAIRCUT = 0.75;

export interface GgalPreTradeSizingParams {
  readonly maxOptionSlippageBps: number;
  readonly depthParticipationFull: number;
  readonly depthParticipationConcentratedOrPartial: number;
  readonly unverifiedL2Haircut: number;
  readonly cclOutlierHaircut: number;
  readonly cclDegradedHaircut: number;
  readonly cclStressSigmaMult: number;
  readonly dr7ContradictionThreshold: number;
  readonly dr7ContradictionHaircut: number;
  readonly dr7ManskiWidthThreshold: number;
  readonly dr7ManskiUncertaintyHaircut: number;
}

export const DEFAULT_GGAL_PRETRADE_SIZING_PARAMS: GgalPreTradeSizingParams = Object.freeze({
  maxOptionSlippageBps: DEFAULT_MAX_OPTION_SLIPPAGE_BPS,
  depthParticipationFull: DEFAULT_DEPTH_PARTICIPATION_FULL,
  depthParticipationConcentratedOrPartial: DEFAULT_DEPTH_PARTICIPATION_CONCENTRATED_OR_PARTIAL,
  unverifiedL2Haircut: DEFAULT_UNVERIFIED_L2_HAIRCUT,
  cclOutlierHaircut: DEFAULT_CCL_OUTLIER_HAIRCUT,
  cclDegradedHaircut: DEFAULT_CCL_DEGRADED_HAIRCUT,
  cclStressSigmaMult: DEFAULT_CCL_STRESS_SIGMA_MULT,
  dr7ContradictionThreshold: DEFAULT_DR7_CONTRADICTION_THRESHOLD,
  dr7ContradictionHaircut: DEFAULT_DR7_CONTRADICTION_HAIRCUT,
  dr7ManskiWidthThreshold: DEFAULT_DR7_MANSKI_WIDTH_THRESHOLD,
  dr7ManskiUncertaintyHaircut: DEFAULT_DR7_MANSKI_UNCERTAINTY_HAIRCUT,
});

export const GGAL_PRETRADE_LEVEL1_GOVERNANCE: PreTradeGovernanceMeta = Object.freeze({
  level: 'LEVEL_1_PRE_TRADE',
  executionAuthorized: false,
  containsExperimentalSignals: false,
});

export type GgalPreTradeSizingStatus =
  | 'UNCONSTRAINED'
  | 'CAPPED'
  | 'BLOCKED'
  | 'UNAVAILABLE';

export type GgalPreTradeSizingReasonCode =
  | 'OK'
  | 'INVALID_SIZING_INPUT'
  | 'PRETRADE_GUARDRAIL_UNAVAILABLE'
  | 'PRETRADE_GUARDRAIL_BLOCKED'
  | 'MISSING_MARGIN_REQUIREMENT'
  | 'OPTION_L1_CONCENTRATION_DEPTH_CAP'
  | 'OPTION_PARTIAL_FILL_DEPTH_CAP'
  | 'OPTION_VISIBLE_DEPTH_CAP'
  | 'OPTION_WTB_SLIPPAGE_HAIRCUT'
  | 'EXCESSIVE_OPTION_WTB_SLIPPAGE'
  | 'UNVERIFIED_OPTION_L2_DEPTH'
  | 'INVALID_CCL_BENCHMARK'
  | 'CCL_LOO_OUTLIER_HAIRCUT'
  | 'DEGRADED_CCL_BASKET_HAIRCUT'
  | 'DR7_CONTEXT_ABSENT'
  | 'DR7_ABSTAIN_BLOCK'
  | 'HIGH_DR7_FAMILY_CONTRADICTION'
  | 'WIDE_MANSKI_UNCERTAINTY_BAND';

export interface GgalPreTradeSizingInput extends Partial<GgalPreTradeSizingParams> {
  /** Instante de evaluación en segundos UTC enteros (`timestampUnit: 'UTC_SECONDS'`). */
  readonly asOfUtcSec: number;
  readonly contractSymbol: string | null;
  readonly side: OrderSide;
  /** Lotes base solicitados o sugeridos (entero `>= 0`). */
  readonly baseLots: number;
  /** Multiplicador contractual en acciones por lote (default `100` para opciones BYMA). */
  readonly contractMultiplier?: number;
  /** Precio prima medio de referencia en ARS (`NaN` si falta). */
  readonly optionMidArs: number;
  /** Margen requerido por lote proveniente de Motor 6 en ARS (`NaN` si falta o sin aforo). */
  readonly marginPerLotArs: number;
  readonly preTradeGuardrail: PreTradeGuardrailSnapshotDto | null;
  readonly dr7Confluence: Dr7ConfluenceSnapshotDto | null;
}

export interface GgalPreTradeSizingOverlay {
  readonly asOfUtcSec: number;
  readonly timestampUnit: 'UTC_SECONDS';
  readonly contractSymbol: string | null;
  readonly side: OrderSide;
  readonly baseLots: number;
  readonly contractMultiplier: number;
  readonly sizingStatus: GgalPreTradeSizingStatus;
  readonly blocked: boolean;
  readonly liquidityHaircut: number;
  readonly cclHaircut: number;
  readonly dr7Haircut: number;
  readonly combinedHaircut: number;
  readonly depthParticipation: number;
  readonly depthCappedLots: number;
  readonly rawHaircutLots: number;
  readonly adjustedLots: number;
  readonly lotReductionRatio: number;
  readonly optionMidArs: number;
  readonly marginPerLotArs: number;
  readonly baseMarginArs: number;
  readonly adjustedMarginArs: number;
  readonly cclDispersionBufferPct: number;
  readonly marginCclStressBufferArs: number;
  readonly totalStressedMarginArs: number;
  readonly visibleOptionSlippageBps: number;
  readonly effectiveTotalCostBps: number;
  readonly estimatedExecutionCostArs: number;
  readonly dr7ContradictionIndex: number;
  readonly dr7ManskiWidth: number;
  readonly reasonCodes: readonly GgalPreTradeSizingReasonCode[];
  readonly governance: PreTradeGovernanceMeta;
}

export interface GgalPreTradeSizingOverlayDto {
  readonly asOfUtcSec: number | null;
  readonly timestampUnit: 'UTC_SECONDS';
  readonly contractSymbol: string | null;
  readonly side: OrderSide;
  readonly baseLots: number | null;
  readonly contractMultiplier: number | null;
  readonly sizingStatus: GgalPreTradeSizingStatus;
  readonly blocked: boolean;
  readonly liquidityHaircut: number | null;
  readonly cclHaircut: number | null;
  readonly dr7Haircut: number | null;
  readonly combinedHaircut: number | null;
  readonly depthParticipation: number | null;
  readonly depthCappedLots: number | null;
  readonly rawHaircutLots: number | null;
  readonly adjustedLots: number | null;
  readonly lotReductionRatio: number | null;
  readonly optionMidArs: number | null;
  readonly marginPerLotArs: number | null;
  readonly baseMarginArs: number | null;
  readonly adjustedMarginArs: number | null;
  readonly cclDispersionBufferPct: number | null;
  readonly marginCclStressBufferArs: number | null;
  readonly totalStressedMarginArs: number | null;
  readonly visibleOptionSlippageBps: number | null;
  readonly effectiveTotalCostBps: number | null;
  readonly estimatedExecutionCostArs: number | null;
  readonly dr7ContradictionIndex: number | null;
  readonly dr7ManskiWidth: number | null;
  readonly reasonCodes: readonly GgalPreTradeSizingReasonCode[];
  readonly governance: PreTradeGovernanceMeta;
}

function dedupeReasons(
  codes: readonly GgalPreTradeSizingReasonCode[],
): readonly GgalPreTradeSizingReasonCode[] {
  const out: GgalPreTradeSizingReasonCode[] = [];
  for (const code of codes) {
    if (!out.includes(code)) {
      out.push(code);
    }
  }
  return out;
}

function isFiniteNumber(value: number | null | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isUnitHaircut(value: number): boolean {
  return Number.isFinite(value) && value >= 0 && value <= 1;
}

function resolveParams(input: GgalPreTradeSizingInput): {
  readonly valid: boolean;
  readonly params: GgalPreTradeSizingParams;
} {
  const params: GgalPreTradeSizingParams = {
    maxOptionSlippageBps:
      input.maxOptionSlippageBps === undefined
        ? DEFAULT_MAX_OPTION_SLIPPAGE_BPS
        : input.maxOptionSlippageBps,
    depthParticipationFull:
      input.depthParticipationFull === undefined
        ? DEFAULT_DEPTH_PARTICIPATION_FULL
        : input.depthParticipationFull,
    depthParticipationConcentratedOrPartial:
      input.depthParticipationConcentratedOrPartial === undefined
        ? DEFAULT_DEPTH_PARTICIPATION_CONCENTRATED_OR_PARTIAL
        : input.depthParticipationConcentratedOrPartial,
    unverifiedL2Haircut:
      input.unverifiedL2Haircut === undefined
        ? DEFAULT_UNVERIFIED_L2_HAIRCUT
        : input.unverifiedL2Haircut,
    cclOutlierHaircut:
      input.cclOutlierHaircut === undefined
        ? DEFAULT_CCL_OUTLIER_HAIRCUT
        : input.cclOutlierHaircut,
    cclDegradedHaircut:
      input.cclDegradedHaircut === undefined
        ? DEFAULT_CCL_DEGRADED_HAIRCUT
        : input.cclDegradedHaircut,
    cclStressSigmaMult:
      input.cclStressSigmaMult === undefined
        ? DEFAULT_CCL_STRESS_SIGMA_MULT
        : input.cclStressSigmaMult,
    dr7ContradictionThreshold:
      input.dr7ContradictionThreshold === undefined
        ? DEFAULT_DR7_CONTRADICTION_THRESHOLD
        : input.dr7ContradictionThreshold,
    dr7ContradictionHaircut:
      input.dr7ContradictionHaircut === undefined
        ? DEFAULT_DR7_CONTRADICTION_HAIRCUT
        : input.dr7ContradictionHaircut,
    dr7ManskiWidthThreshold:
      input.dr7ManskiWidthThreshold === undefined
        ? DEFAULT_DR7_MANSKI_WIDTH_THRESHOLD
        : input.dr7ManskiWidthThreshold,
    dr7ManskiUncertaintyHaircut:
      input.dr7ManskiUncertaintyHaircut === undefined
        ? DEFAULT_DR7_MANSKI_UNCERTAINTY_HAIRCUT
        : input.dr7ManskiUncertaintyHaircut,
  };

  const valid =
    Number.isFinite(params.maxOptionSlippageBps) &&
    params.maxOptionSlippageBps > 0 &&
    isUnitHaircut(params.depthParticipationFull) &&
    params.depthParticipationFull > 0 &&
    isUnitHaircut(params.depthParticipationConcentratedOrPartial) &&
    params.depthParticipationConcentratedOrPartial > 0 &&
    isUnitHaircut(params.unverifiedL2Haircut) &&
    isUnitHaircut(params.cclOutlierHaircut) &&
    isUnitHaircut(params.cclDegradedHaircut) &&
    Number.isFinite(params.cclStressSigmaMult) &&
    params.cclStressSigmaMult >= 0 &&
    isUnitHaircut(params.dr7ContradictionThreshold) &&
    isUnitHaircut(params.dr7ContradictionHaircut) &&
    isUnitHaircut(params.dr7ManskiWidthThreshold) &&
    isUnitHaircut(params.dr7ManskiUncertaintyHaircut);

  return { valid, params };
}

function buildUnavailableOverlay(
  asOfUtcSec: number,
  contractSymbol: string | null,
  side: OrderSide,
  baseLots: number,
  contractMultiplier: number,
  reasons: readonly GgalPreTradeSizingReasonCode[],
): GgalPreTradeSizingOverlay {
  return {
    asOfUtcSec,
    timestampUnit: 'UTC_SECONDS',
    contractSymbol,
    side,
    baseLots,
    contractMultiplier,
    sizingStatus: 'UNAVAILABLE',
    blocked: false,
    liquidityHaircut: Number.NaN,
    cclHaircut: Number.NaN,
    dr7Haircut: Number.NaN,
    combinedHaircut: Number.NaN,
    depthParticipation: Number.NaN,
    depthCappedLots: Number.NaN,
    rawHaircutLots: Number.NaN,
    adjustedLots: Number.NaN,
    lotReductionRatio: Number.NaN,
    optionMidArs: Number.NaN,
    marginPerLotArs: Number.NaN,
    baseMarginArs: Number.NaN,
    adjustedMarginArs: Number.NaN,
    cclDispersionBufferPct: Number.NaN,
    marginCclStressBufferArs: Number.NaN,
    totalStressedMarginArs: Number.NaN,
    visibleOptionSlippageBps: Number.NaN,
    effectiveTotalCostBps: Number.NaN,
    estimatedExecutionCostArs: Number.NaN,
    dr7ContradictionIndex: Number.NaN,
    dr7ManskiWidth: Number.NaN,
    reasonCodes: dedupeReasons(reasons),
    governance: GGAL_PRETRADE_LEVEL1_GOVERNANCE,
  };
}

/**
 * Evalúa de forma determinista el overlay Pre-Trade Nivel 1 de sizing de lotes,
 * haircuts compuestos (Liquidez L2 WTB, CCL Leave-One-Out, Contexto DR-7),
 * buffer de estrés cambiario `±3σ MAD` sobre el margen requerido de Motor 6 y
 * fricción visible de ejecución en ARS.
 */
export function evaluateGgalPreTradeSizingOverlay(
  input: GgalPreTradeSizingInput,
): GgalPreTradeSizingOverlay {
  const contractMultiplier =
    input.contractMultiplier === undefined ? GGAL_BYMA_LOT_SIZE : input.contractMultiplier;
  const rawSide: unknown = input.side;
  const validSide = rawSide === 'BUY' || rawSide === 'SELL';
  const resolvedSide: OrderSide = rawSide === 'SELL' ? 'SELL' : 'BUY';
  const validAsOf = isValidPreTradeUtcSec(input.asOfUtcSec);
  const validBaseLots = Number.isInteger(input.baseLots) && input.baseLots >= 0;
  const validMultiplier = Number.isFinite(contractMultiplier) && contractMultiplier > 0;
  const { valid: validParams, params } = resolveParams(input);

  const unavailableReasons: GgalPreTradeSizingReasonCode[] = [];
  if (!validAsOf || !validSide || !validBaseLots || !validMultiplier || !validParams) {
    unavailableReasons.push('INVALID_SIZING_INPUT');
  }

  const guardrail = input.preTradeGuardrail;
  if (guardrail === null || guardrail.overallStatus === 'UNAVAILABLE') {
    unavailableReasons.push('PRETRADE_GUARDRAIL_UNAVAILABLE');
  }

  if (unavailableReasons.length > 0 || guardrail === null) {
    return buildUnavailableOverlay(
      validAsOf ? input.asOfUtcSec : Number.NaN,
      typeof input.contractSymbol === 'string' ? input.contractSymbol : null,
      resolvedSide,
      validBaseLots ? input.baseLots : Number.NaN,
      validMultiplier ? contractMultiplier : Number.NaN,
      unavailableReasons,
    );
  }

  const baseLots = input.baseLots;
  const reasons: GgalPreTradeSizingReasonCode[] = [];

  // 2. Compuerta de Liquidez L2 en Opciones (walkTheBook, mult = 100)
  const wtb = guardrail.walkTheBook;
  const optionSide = resolvedSide === 'BUY' ? wtb.optionBuy : wtb.optionSell;

  let depthParticipation: number;
  let depthCappedLots: number;
  let liquidityHaircut: number;
  let visibleOptionSlippageBps: number;
  let effectiveTotalCostBps: number;

  if (
    (wtb.status === 'VALID' || wtb.status === 'DEGRADED') &&
    optionSide !== null &&
    isFiniteNumber(optionSide.executedQty) &&
    isFiniteNumber(optionSide.visibleSlippageBps)
  ) {
    const executedQty = optionSide.executedQty;
    const visSlipBps = optionSide.visibleSlippageBps;
    const l1Alert = optionSide.level1ConcentrationAlert;
    const isPartial = optionSide.isPartialLowerBound;

    depthParticipation =
      l1Alert || isPartial
        ? params.depthParticipationConcentratedOrPartial
        : params.depthParticipationFull;
    depthCappedLots = Math.floor(Math.max(0, executedQty) * depthParticipation);

    if (l1Alert) {
      reasons.push('OPTION_L1_CONCENTRATION_DEPTH_CAP');
    }
    if (isPartial) {
      reasons.push('OPTION_PARTIAL_FILL_DEPTH_CAP');
    }

    const halfMaxSlipBps = params.maxOptionSlippageBps / 2;
    if (visSlipBps <= halfMaxSlipBps) {
      liquidityHaircut = 1.0;
    } else if (visSlipBps <= params.maxOptionSlippageBps) {
      liquidityHaircut =
        1.0 - 0.50 * ((visSlipBps - halfMaxSlipBps) / halfMaxSlipBps);
      reasons.push('OPTION_WTB_SLIPPAGE_HAIRCUT');
    } else {
      liquidityHaircut = 0.0;
      reasons.push('EXCESSIVE_OPTION_WTB_SLIPPAGE');
    }

    visibleOptionSlippageBps = visSlipBps;
    effectiveTotalCostBps = isFiniteNumber(optionSide.totalCostBps)
      ? optionSide.totalCostBps
      : Number.NaN;
  } else {
    depthParticipation = Number.NaN;
    depthCappedLots = Number.NaN;
    liquidityHaircut = params.unverifiedL2Haircut;
    visibleOptionSlippageBps = Number.NaN;
    effectiveTotalCostBps = Number.NaN;
    reasons.push('UNVERIFIED_OPTION_L2_DEPTH');
  }

  // 3. Compuerta Bimonetaria CCL Leave-One-Out (cclLoo)
  const cclLoo = guardrail.cclLoo;
  let cclHaircut: number;
  let cclDispersionBufferPct: number;

  if (cclLoo.status === 'INVALID') {
    cclHaircut = 0.0;
    cclDispersionBufferPct = Number.NaN;
    reasons.push('INVALID_CCL_BENCHMARK');
  } else {
    if (cclLoo.targetIsOutlier) {
      cclHaircut = params.cclOutlierHaircut;
      reasons.push('CCL_LOO_OUTLIER_HAIRCUT');
    } else if (cclLoo.status === 'DEGRADED') {
      cclHaircut = params.cclDegradedHaircut;
      reasons.push('DEGRADED_CCL_BASKET_HAIRCUT');
    } else {
      cclHaircut = 1.0;
    }

    if (
      isFiniteNumber(cclLoo.weightedMedianCclMid) &&
      cclLoo.weightedMedianCclMid > 0 &&
      isFiniteNumber(cclLoo.robustSigmaArs) &&
      cclLoo.robustSigmaArs >= 0
    ) {
      cclDispersionBufferPct = cclLoo.robustSigmaArs / cclLoo.weightedMedianCclMid;
    } else {
      cclDispersionBufferPct = Number.NaN;
    }
  }

  // 4. Compuerta de Contexto Estructural DR-7 (escala [0, 1])
  const dr7 = input.dr7Confluence;
  let dr7ContradictionIndex: number;
  let dr7ManskiWidth: number;
  let dr7Haircut: number;

  if (dr7 === null) {
    dr7ContradictionIndex = Number.NaN;
    dr7ManskiWidth = Number.NaN;
    dr7Haircut = 1.0;
    reasons.push('DR7_CONTEXT_ABSENT');
  } else {
    const rawContradiction = dr7.familyVector.contradictionIndex;
    dr7ContradictionIndex = isFiniteNumber(rawContradiction) ? rawContradiction : Number.NaN;

    const [manskiLower, manskiUpper] = dr7.familyVector.manskiWorstCaseBounds;
    dr7ManskiWidth =
      isFiniteNumber(manskiUpper) && isFiniteNumber(manskiLower)
        ? manskiUpper - manskiLower
        : Number.NaN;

    if (dr7.status === 'ABSTAIN') {
      dr7Haircut = 0.0;
      reasons.push('DR7_ABSTAIN_BLOCK');
    } else {
      let contradictionFactor = 1.0;
      if (
        Number.isFinite(dr7ContradictionIndex) &&
        dr7ContradictionIndex > params.dr7ContradictionThreshold
      ) {
        contradictionFactor = params.dr7ContradictionHaircut;
        reasons.push('HIGH_DR7_FAMILY_CONTRADICTION');
      }

      let uncertaintyFactor = 1.0;
      if (Number.isFinite(dr7ManskiWidth) && dr7ManskiWidth > params.dr7ManskiWidthThreshold) {
        uncertaintyFactor = params.dr7ManskiUncertaintyHaircut;
        reasons.push('WIDE_MANSKI_UNCERTAINTY_BAND');
      }

      dr7Haircut = contradictionFactor * uncertaintyFactor;
    }
  }

  // 5. Kill-Switches Fail-Closed
  const guardrailBlocked = guardrail.overallStatus === 'BLOCKED';
  if (guardrailBlocked) {
    reasons.push('PRETRADE_GUARDRAIL_BLOCKED');
  }

  const validMarginPerLot =
    Number.isFinite(input.marginPerLotArs) && input.marginPerLotArs > 0;
  if (!validMarginPerLot) {
    reasons.push('MISSING_MARGIN_REQUIREMENT');
  }

  const killSwitchBlocked =
    guardrailBlocked ||
    !validMarginPerLot ||
    liquidityHaircut === 0 ||
    cclHaircut === 0 ||
    dr7Haircut === 0;

  // 6. Cálculo final de lotes, margen estresado y costo visible
  const combinedHaircut = liquidityHaircut * cclHaircut * dr7Haircut;
  const rawHaircutLots = Math.floor(baseLots * combinedHaircut);

  let adjustedLots: number;
  if (killSwitchBlocked) {
    adjustedLots = 0;
  } else if (Number.isFinite(depthCappedLots)) {
    adjustedLots = Math.min(rawHaircutLots, depthCappedLots);
    if (depthCappedLots < rawHaircutLots) {
      reasons.push('OPTION_VISIBLE_DEPTH_CAP');
    }
  } else {
    adjustedLots = rawHaircutLots;
  }

  const effectiveBlocked = killSwitchBlocked || (baseLots > 0 && adjustedLots === 0);
  const lotReductionRatio = baseLots > 0 ? 1 - adjustedLots / baseLots : 0;

  const validOptionMid = Number.isFinite(input.optionMidArs) && input.optionMidArs > 0;
  const sanitizedOptionMidArs = validOptionMid ? input.optionMidArs : Number.NaN;
  const sanitizedMarginPerLotArs = validMarginPerLot ? input.marginPerLotArs : Number.NaN;

  const baseMarginArs = validMarginPerLot ? baseLots * input.marginPerLotArs : Number.NaN;
  const adjustedMarginArs = validMarginPerLot
    ? adjustedLots * input.marginPerLotArs
    : Number.NaN;

  const marginCclStressBufferArs =
    Number.isFinite(adjustedMarginArs) && Number.isFinite(cclDispersionBufferPct)
      ? adjustedMarginArs * (params.cclStressSigmaMult * cclDispersionBufferPct)
      : Number.NaN;

  const totalStressedMarginArs =
    Number.isFinite(adjustedMarginArs) && Number.isFinite(marginCclStressBufferArs)
      ? adjustedMarginArs + marginCclStressBufferArs
      : Number.NaN;

  const estimatedExecutionCostArs =
    validOptionMid && Number.isFinite(effectiveTotalCostBps)
      ? adjustedLots * contractMultiplier * input.optionMidArs * (effectiveTotalCostBps / 1e4)
      : Number.NaN;

  let sizingStatus: GgalPreTradeSizingStatus;
  if (effectiveBlocked) {
    sizingStatus = 'BLOCKED';
  } else if (baseLots === 0) {
    sizingStatus = 'UNCONSTRAINED';
  } else if (adjustedLots < baseLots) {
    sizingStatus = 'CAPPED';
  } else {
    sizingStatus = 'UNCONSTRAINED';
  }

  if (sizingStatus === 'UNCONSTRAINED' && reasons.length === 0) {
    reasons.push('OK');
  }

  return {
    asOfUtcSec: input.asOfUtcSec,
    timestampUnit: 'UTC_SECONDS',
    contractSymbol: typeof input.contractSymbol === 'string' ? input.contractSymbol : null,
    side: resolvedSide,
    baseLots,
    contractMultiplier,
    sizingStatus,
    blocked: effectiveBlocked,
    liquidityHaircut,
    cclHaircut,
    dr7Haircut,
    combinedHaircut,
    depthParticipation,
    depthCappedLots,
    rawHaircutLots,
    adjustedLots,
    lotReductionRatio,
    optionMidArs: sanitizedOptionMidArs,
    marginPerLotArs: sanitizedMarginPerLotArs,
    baseMarginArs,
    adjustedMarginArs,
    cclDispersionBufferPct,
    marginCclStressBufferArs,
    totalStressedMarginArs,
    visibleOptionSlippageBps,
    effectiveTotalCostBps,
    estimatedExecutionCostArs,
    dr7ContradictionIndex,
    dr7ManskiWidth,
    reasonCodes: dedupeReasons(reasons),
    governance: GGAL_PRETRADE_LEVEL1_GOVERNANCE,
  };
}

/**
 * Frontera única de serialización JSON-safe (`NaN` / `±Infinity` -> `null`) para
 * `GgalPreTradeSizingOverlay`.
 */
export function toGgalPreTradeSizingOverlayDto(
  overlay: GgalPreTradeSizingOverlay,
): GgalPreTradeSizingOverlayDto {
  return {
    asOfUtcSec: toDtoNullable(overlay.asOfUtcSec),
    timestampUnit: 'UTC_SECONDS',
    contractSymbol: overlay.contractSymbol,
    side: overlay.side,
    baseLots: toDtoNullable(overlay.baseLots),
    contractMultiplier: toDtoNullable(overlay.contractMultiplier),
    sizingStatus: overlay.sizingStatus,
    blocked: overlay.blocked,
    liquidityHaircut: toDtoNullable(overlay.liquidityHaircut),
    cclHaircut: toDtoNullable(overlay.cclHaircut),
    dr7Haircut: toDtoNullable(overlay.dr7Haircut),
    combinedHaircut: toDtoNullable(overlay.combinedHaircut),
    depthParticipation: toDtoNullable(overlay.depthParticipation),
    depthCappedLots: toDtoNullable(overlay.depthCappedLots),
    rawHaircutLots: toDtoNullable(overlay.rawHaircutLots),
    adjustedLots: toDtoNullable(overlay.adjustedLots),
    lotReductionRatio: toDtoNullable(overlay.lotReductionRatio),
    optionMidArs: toDtoNullable(overlay.optionMidArs),
    marginPerLotArs: toDtoNullable(overlay.marginPerLotArs),
    baseMarginArs: toDtoNullable(overlay.baseMarginArs),
    adjustedMarginArs: toDtoNullable(overlay.adjustedMarginArs),
    cclDispersionBufferPct: toDtoNullable(overlay.cclDispersionBufferPct),
    marginCclStressBufferArs: toDtoNullable(overlay.marginCclStressBufferArs),
    totalStressedMarginArs: toDtoNullable(overlay.totalStressedMarginArs),
    visibleOptionSlippageBps: toDtoNullable(overlay.visibleOptionSlippageBps),
    effectiveTotalCostBps: toDtoNullable(overlay.effectiveTotalCostBps),
    estimatedExecutionCostArs: toDtoNullable(overlay.estimatedExecutionCostArs),
    dr7ContradictionIndex: toDtoNullable(overlay.dr7ContradictionIndex),
    dr7ManskiWidth: toDtoNullable(overlay.dr7ManskiWidth),
    reasonCodes: [...overlay.reasonCodes],
    governance: overlay.governance,
  };
}
