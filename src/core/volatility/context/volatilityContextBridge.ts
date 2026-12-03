/**
 * Pieza F3-7 — Puente Determinista de Contexto de Volatilidad Nivel 1 (DR-1).
 *
 * Responsabilidad única:
 *  - Consolidar conos empíricos causales (`H in {2, 5, 10, 15, 21, 60}`), referencia
 *    `RV_only` causal (`Log-HAR-RV` expansiva 21d + swing 5d + baseline RW 20d,
 *    estrictamente OHLC sin IV30), guarda anti-colapso IV OPA/M&A (`<= 4%` o
 *    `IV/RV < 0.25` con `RV >= 10%`) y VRP dual (`ORATS IV30` vs. `RV_only`) bajo
 *    gobernanza inmutable `CONTEXT_ONLY_LEVEL_1`.
 *
 * Convenciones estrictas:
 *  - Matemática 100 % pura en TypeScript, sin red, sin reloj oculto, sin mutar entradas.
 *  - `Number.NaN` en memoria para valores no calculables; conversión a `null` únicamente
 *    en la frontera DTO vía `toDtoNullable`.
 *  - Política honesta `BYMA_LITE`: proxy time-scaled hasta 60 sesiones sin superficie IV
 *    local (`NOT_SUPPORTED` / `BYMA_LITE_NO_IV_SURFACE`) y `ABSTAIN` en iliquidez severa.
 */

import {
  computeCausalVolatilityCones,
  DEFAULT_CONE_LOOKBACK_OBS,
  DEFAULT_MIN_CONE_OBS,
  evaluateVrpAlignment,
} from '../conesAndVrp.js';
import { normalizeZero } from '../estimators.js';
import { evaluateCausalHarForecast } from '../harForecast.js';
import {
  CONE_HORIZONS,
  toDtoNullable,
  type BymaLiteGateStatus,
  type ConeHorizon,
  type ConeHorizonStatus,
  type VolatilityBarInput,
  type VolatilityRegime,
  type VolatilityUniverse,
  type VrpReasonCode,
} from '../types.js';

export const DR1_IV_ABSOLUTE_FLOOR_ANN = 0.04;
export const DR1_IV_TO_RV_COLLAPSE_RATIO = 0.25;
export const DR1_IV_RATIO_GUARD_MIN_RV_ANN = 0.10;
export const DR1_MAX_ORATS_IV_STALENESS_SESSIONS = 5;
export const DR1_VRP_RICH_RATIO_THRESHOLD = 1.15;
export const DR1_VRP_CHEAP_RATIO_THRESHOLD = 0.85;
export const DR1_RV_REFERENCE_HORIZON_BARS = 21;
export const DR1_RV_SWING_HORIZON_BARS = 5;
export const DR1_RV_BASELINE_RW_WINDOW = 20;
export const DR1_BYMA_LITE_TIME_SCALED_MAX_SESSIONS = 60;

const CORE_CONE_HORIZONS: readonly ConeHorizon[] = [2, 5, 21];

export interface Dr1Level1ContextGovernanceMeta {
  readonly level: 'CONTEXT_ONLY_LEVEL_1';
  readonly regimeTag: 'CONTEXT_ONLY';
  readonly executionAuthorized: false;
  readonly containsExperimentalSignals: false;
  readonly containsPredictiveHarIv: false;
}

export const DR1_LEVEL1_CONTEXT_GOVERNANCE: Dr1Level1ContextGovernanceMeta = Object.freeze({
  level: 'CONTEXT_ONLY_LEVEL_1',
  regimeTag: 'CONTEXT_ONLY',
  executionAuthorized: false,
  containsExperimentalSignals: false,
  containsPredictiveHarIv: false,
});

export type Dr1VolatilityContextOverallStatus =
  | 'VALID'
  | 'DEGRADED'
  | 'BLOCKED_IV_COLLAPSE'
  | 'ABSTAIN';

export type Dr1ConeCalibrationNote =
  | 'SHORT_HORIZON_CALIBRATED'
  | 'MEDIUM_HORIZON_PERSISTENCE'
  | 'LONG_HORIZON_REGIME_CLUSTERING';

export type Dr1ConeMethod = 'OHLC_CAUSAL_CONES' | 'TIME_SCALED_PROXY' | 'ABSTAIN';

export type Dr1IvCollapseGuardStatus = 'CLEAR' | 'BLOCKED' | 'UNAVAILABLE' | 'NOT_APPLICABLE';

export type Dr1RvReferenceSource =
  | 'LOG_HAR_RV_EXPANDING_21D'
  | 'BYMA_LITE_TIME_SCALED_60R'
  | 'INSUFFICIENT_HISTORY'
  | 'ILLIQUID_BYMA_LITE_BLOCKED';

export type Dr1VrpDualStatus =
  | 'VALID'
  | 'DEGRADED'
  | 'BLOCKED_IV_COLLAPSE'
  | 'ABSTAIN'
  | 'NOT_SUPPORTED';

export type Dr1VrpSpreadRegime = 'RICH_IV' | 'FAIR_IV' | 'CHEAP_IV' | 'UNKNOWN';

export type Dr1ConesBlockStatus = 'VALID' | 'DEGRADED' | 'INSUFFICIENT_HISTORY' | 'ABSTAIN';

export type Dr1IvCollapseGuardReasonCode =
  | 'OK'
  | 'BYMA_LITE_NO_IV_SURFACE'
  | 'MISSING_IMPLIED_VOL'
  | 'IV_FLOOR_MA_COLLAPSE_GUARD'
  | 'IV_ABSOLUTE_FLOOR_COLLAPSE'
  | 'IV_VS_RV_RATIO_COLLAPSE'
  | 'STALE_ORATS_IV30';

export type Dr1VrpDualReasonCode =
  | Dr1IvCollapseGuardReasonCode
  | 'ILLIQUID_BYMA_LITE_BLOCKED'
  | 'MISSING_RV_ONLY_REFERENCE'
  | 'INVALID_IMPLIED_TENOR'
  | 'INVALID_HORIZON_BARS'
  | 'INVALID_TIMESTAMP_UTC_SEC'
  | 'VRP_TENOR_MISMATCH_WARNING';

export type Dr1ContextReasonCode =
  | Dr1VrpDualReasonCode
  | 'EMPTY_BAR_SERIES'
  | 'INVALID_AS_OF_INDEX'
  | 'CONES_ABSTAIN'
  | 'INSUFFICIENT_CONE_HISTORY'
  | 'PARTIAL_CONE_HISTORY'
  | 'BYMA_LITE_TIME_SCALED_CONES';

export interface Dr1VolatilityContextInput {
  readonly symbol: string;
  readonly universe: VolatilityUniverse;
  readonly bars: readonly VolatilityBarInput[];
  readonly impliedVolAnn?: number | null | undefined;
  readonly ivAgeSessions?: number | null | undefined;
  readonly impliedTenorTradingDays?: number | null | undefined;
  readonly bymaLiteGateStatus?: BymaLiteGateStatus | null | undefined;
  readonly lookbackObs?: number | undefined;
  readonly minConeObs?: number | undefined;
  readonly minFitObservations?: number | undefined;
  readonly ridgeLambda?: number | undefined;
  readonly eps?: number | undefined;
  readonly rwWindow?: number | undefined;
  readonly asOfIndex?: number | undefined;
}

export interface Dr1IvCollapseGuardInput {
  readonly universe: VolatilityUniverse;
  readonly impliedVolAnn?: number | null | undefined;
  readonly rvReferenceVolAnn?: number | null | undefined;
  readonly ivAgeSessions?: number | null | undefined;
  readonly absoluteFloorAnn?: number | undefined;
  readonly ratioThreshold?: number | undefined;
  readonly minRvForRatioGuardAnn?: number | undefined;
  readonly maxIvStalenessSessions?: number | undefined;
}

export interface Dr1IvCollapseGuardResult {
  readonly status: Dr1IvCollapseGuardStatus;
  readonly triggered: boolean;
  readonly impliedVolAnn: number;
  readonly rvReferenceVolAnn: number;
  readonly ivToRvRatio: number;
  readonly ivAgeSessions: number;
  readonly isStaleIv: boolean;
  readonly absoluteFloorAnn: number;
  readonly ratioThreshold: number;
  readonly minRvForRatioGuardAnn: number;
  readonly maxIvStalenessSessions: number;
  readonly reasonCodes: readonly Dr1IvCollapseGuardReasonCode[];
}

export interface Dr1IvCollapseGuardDto {
  readonly status: Dr1IvCollapseGuardStatus;
  readonly triggered: boolean;
  readonly impliedVolAnn: number | null;
  readonly rvReferenceVolAnn: number | null;
  readonly ivToRvRatio: number | null;
  readonly ivAgeSessions: number | null;
  readonly isStaleIv: boolean;
  readonly absoluteFloorAnn: number | null;
  readonly ratioThreshold: number | null;
  readonly minRvForRatioGuardAnn: number | null;
  readonly maxIvStalenessSessions: number | null;
  readonly reasonCodes: readonly Dr1IvCollapseGuardReasonCode[];
}

export interface Dr1ConeHorizonContext {
  readonly horizonBars: ConeHorizon;
  readonly sampleCount: number;
  readonly currentVolAnn: number;
  readonly p10VolAnn: number;
  readonly p25VolAnn: number;
  readonly p50VolAnn: number;
  readonly p75VolAnn: number;
  readonly p90VolAnn: number;
  readonly percentileRank01: number;
  readonly regime: VolatilityRegime;
  readonly status: ConeHorizonStatus;
  readonly calibrationNote: Dr1ConeCalibrationNote;
}

export interface Dr1ConeHorizonContextDto {
  readonly horizonBars: ConeHorizon;
  readonly sampleCount: number;
  readonly currentVolAnn: number | null;
  readonly p10VolAnn: number | null;
  readonly p25VolAnn: number | null;
  readonly p50VolAnn: number | null;
  readonly p75VolAnn: number | null;
  readonly p90VolAnn: number | null;
  readonly percentileRank01: number | null;
  readonly regime: VolatilityRegime;
  readonly status: ConeHorizonStatus;
  readonly calibrationNote: Dr1ConeCalibrationNote;
}

export interface Dr1ConesContextBlock {
  readonly status: Dr1ConesBlockStatus;
  readonly method: Dr1ConeMethod;
  readonly lookbackObs: number;
  readonly minConeObs: number;
  readonly horizons: readonly Dr1ConeHorizonContext[];
}

export interface Dr1ConesContextBlockDto {
  readonly status: Dr1ConesBlockStatus;
  readonly method: Dr1ConeMethod;
  readonly lookbackObs: number;
  readonly minConeObs: number;
  readonly horizons: readonly Dr1ConeHorizonContextDto[];
}

export interface Dr1VrpDualContextBlock {
  readonly status: Dr1VrpDualStatus;
  readonly rvRefSource: Dr1RvReferenceSource;
  readonly impliedVolAnn: number;
  readonly impliedTenorTradingDays: number;
  readonly ivAgeSessions: number;
  readonly rvRef21dVolAnn: number;
  readonly rvReferenceSwing5dVolAnn: number;
  readonly rvBaseline20dVolAnn: number;
  readonly tenorMismatchTradingDays: number;
  readonly vrpVolSpread: number;
  readonly vrpVarianceSpread: number;
  readonly vrpRatio: number;
  readonly spreadRegime: Dr1VrpSpreadRegime;
  readonly reasonCodes: readonly Dr1VrpDualReasonCode[];
}

export interface Dr1VrpDualContextBlockDto {
  readonly status: Dr1VrpDualStatus;
  readonly rvRefSource: Dr1RvReferenceSource;
  readonly impliedVolAnn: number | null;
  readonly impliedTenorTradingDays: number | null;
  readonly ivAgeSessions: number | null;
  readonly rvRef21dVolAnn: number | null;
  readonly rvReferenceSwing5dVolAnn: number | null;
  readonly rvBaseline20dVolAnn: number | null;
  readonly tenorMismatchTradingDays: number | null;
  readonly vrpVolSpread: number | null;
  readonly vrpVarianceSpread: number | null;
  readonly vrpRatio: number | null;
  readonly spreadRegime: Dr1VrpSpreadRegime;
  readonly reasonCodes: readonly Dr1VrpDualReasonCode[];
}

export interface Dr1VolatilityContextSnapshot {
  readonly asOfUtcSec: number;
  readonly timestampUnit: 'UTC_SECONDS';
  readonly symbol: string;
  readonly universe: VolatilityUniverse;
  readonly overallStatus: Dr1VolatilityContextOverallStatus;
  readonly reasonCodes: readonly Dr1ContextReasonCode[];
  readonly cones: Dr1ConesContextBlock;
  readonly ivCollapseGuard: Dr1IvCollapseGuardResult;
  readonly vrpDual: Dr1VrpDualContextBlock;
  readonly governance: Dr1Level1ContextGovernanceMeta;
}

export interface Dr1VolatilityContextDto {
  readonly asOfUtcSec: number | null;
  readonly timestampUnit: 'UTC_SECONDS';
  readonly symbol: string;
  readonly universe: VolatilityUniverse;
  readonly overallStatus: Dr1VolatilityContextOverallStatus;
  readonly reasonCodes: readonly Dr1ContextReasonCode[];
  readonly cones: Dr1ConesContextBlockDto;
  readonly ivCollapseGuard: Dr1IvCollapseGuardDto;
  readonly vrpDual: Dr1VrpDualContextBlockDto;
  readonly governance: Dr1Level1ContextGovernanceMeta;
}

function sanitizeStrictlyPositive(value: number | null | undefined): number {
  if (value === null || value === undefined || !Number.isFinite(value) || value <= 0) {
    return Number.NaN;
  }
  return normalizeZero(value);
}

function sanitizeNonNegative(value: number | null | undefined): number {
  if (value === null || value === undefined || !Number.isFinite(value) || value < 0) {
    return Number.NaN;
  }
  return normalizeZero(value);
}

function dedupeCodes<T extends string>(codes: readonly T[]): readonly T[] {
  const out: T[] = [];
  for (const code of codes) {
    if (!out.includes(code)) {
      out.push(code);
    }
  }
  return out;
}

/**
 * Etiqueta determinista de calibración empírica por horizonte de cono causal.
 */
export function classifyConeCalibrationNote(horizonBars: ConeHorizon): Dr1ConeCalibrationNote {
  if (horizonBars <= 5) {
    return 'SHORT_HORIZON_CALIBRATED';
  }
  if (horizonBars === 10 || horizonBars === 15) {
    return 'MEDIUM_HORIZON_PERSISTENCE';
  }
  return 'LONG_HORIZON_REGIME_CLUSTERING';
}

/**
 * Clasificación determinista del régimen de prima de volatilidad a partir de `vrpRatio = IV / RV_only`.
 */
export function classifyVrpSpreadRegime(vrpRatio: number): Dr1VrpSpreadRegime {
  if (!Number.isFinite(vrpRatio)) {
    return 'UNKNOWN';
  }
  if (vrpRatio >= DR1_VRP_RICH_RATIO_THRESHOLD) {
    return 'RICH_IV';
  }
  if (vrpRatio <= DR1_VRP_CHEAP_RATIO_THRESHOLD) {
    return 'CHEAP_IV';
  }
  return 'FAIR_IV';
}

function buildAbstainConesBlock(
  lookbackObs: number,
  minConeObs: number,
): Dr1ConesContextBlock {
  return {
    status: 'ABSTAIN',
    method: 'ABSTAIN',
    lookbackObs,
    minConeObs,
    horizons: CONE_HORIZONS.map((horizonBars) => ({
      horizonBars,
      sampleCount: 0,
      currentVolAnn: Number.NaN,
      p10VolAnn: Number.NaN,
      p25VolAnn: Number.NaN,
      p50VolAnn: Number.NaN,
      p75VolAnn: Number.NaN,
      p90VolAnn: Number.NaN,
      percentileRank01: Number.NaN,
      regime: 'UNKNOWN',
      status: 'ABSTAIN',
      calibrationNote: classifyConeCalibrationNote(horizonBars),
    })),
  };
}

function summarizeConesBlockStatus(
  horizons: readonly Dr1ConeHorizonContext[],
): Dr1ConesBlockStatus {
  if (horizons.length === 0) {
    return 'ABSTAIN';
  }

  let allAbstain = true;
  let hasValidOrDegraded = false;
  let hasDegradedOrAbstain = false;

  for (const h of horizons) {
    if (h.status !== 'ABSTAIN') {
      allAbstain = false;
    }
    if (h.status === 'VALID' || h.status === 'DEGRADED') {
      hasValidOrDegraded = true;
    }
    if (h.status === 'DEGRADED' || h.status === 'ABSTAIN') {
      hasDegradedOrAbstain = true;
    }
  }

  if (allAbstain) {
    return 'ABSTAIN';
  }
  if (!hasValidOrDegraded) {
    return 'INSUFFICIENT_HISTORY';
  }

  const allCoreValid = CORE_CONE_HORIZONS.every((coreH) => {
    const match = horizons.find((item) => item.horizonBars === coreH);
    return match !== undefined && match.status === 'VALID';
  });

  if (allCoreValid && !hasDegradedOrAbstain) {
    return 'VALID';
  }
  return 'DEGRADED';
}

function mapVrpAlignmentReasonCode(code: VrpReasonCode): Dr1VrpDualReasonCode {
  if (code === 'MISSING_FORECAST_VOL') {
    return 'MISSING_RV_ONLY_REFERENCE';
  }
  return code;
}

/**
 * Evalúa la guarda determinista anti-colapso de IV30 (escenarios OPA/M&A en efectivo)
 * y staleness de ORATS IV30 (`> 5` sesiones).
 *
 * Nunca bloquea los conos históricos OHLC.
 */
export function evaluateIvCollapseGuard(
  input: Dr1IvCollapseGuardInput,
): Dr1IvCollapseGuardResult {
  const absoluteFloorAnn =
    input.absoluteFloorAnn === undefined
      ? DR1_IV_ABSOLUTE_FLOOR_ANN
      : normalizeZero(input.absoluteFloorAnn);
  const ratioThreshold =
    input.ratioThreshold === undefined
      ? DR1_IV_TO_RV_COLLAPSE_RATIO
      : normalizeZero(input.ratioThreshold);
  const minRvForRatioGuardAnn =
    input.minRvForRatioGuardAnn === undefined
      ? DR1_IV_RATIO_GUARD_MIN_RV_ANN
      : normalizeZero(input.minRvForRatioGuardAnn);
  const maxIvStalenessSessions =
    input.maxIvStalenessSessions === undefined
      ? DR1_MAX_ORATS_IV_STALENESS_SESSIONS
      : normalizeZero(input.maxIvStalenessSessions);

  const rvRef = sanitizeStrictlyPositive(input.rvReferenceVolAnn);

  if (input.universe === 'BYMA_LITE') {
    return {
      status: 'NOT_APPLICABLE',
      triggered: false,
      impliedVolAnn: Number.NaN,
      rvReferenceVolAnn: rvRef,
      ivToRvRatio: Number.NaN,
      ivAgeSessions: Number.NaN,
      isStaleIv: false,
      absoluteFloorAnn,
      ratioThreshold,
      minRvForRatioGuardAnn,
      maxIvStalenessSessions,
      reasonCodes: ['BYMA_LITE_NO_IV_SURFACE'],
    };
  }

  const iv = sanitizeStrictlyPositive(input.impliedVolAnn);
  const ivAge = sanitizeNonNegative(input.ivAgeSessions);

  if (!Number.isFinite(iv)) {
    return {
      status: 'UNAVAILABLE',
      triggered: false,
      impliedVolAnn: Number.NaN,
      rvReferenceVolAnn: rvRef,
      ivToRvRatio: Number.NaN,
      ivAgeSessions: ivAge,
      isStaleIv: false,
      absoluteFloorAnn,
      ratioThreshold,
      minRvForRatioGuardAnn,
      maxIvStalenessSessions,
      reasonCodes: ['MISSING_IMPLIED_VOL'],
    };
  }

  const isStaleIv =
    Number.isFinite(ivAge) &&
    Number.isFinite(maxIvStalenessSessions) &&
    ivAge > maxIvStalenessSessions;

  const ivToRvRatio = Number.isFinite(rvRef) && rvRef > 0 ? normalizeZero(iv / rvRef) : Number.NaN;

  const ruleATriggered = Number.isFinite(absoluteFloorAnn) && iv <= absoluteFloorAnn;
  const ruleBTriggered =
    Number.isFinite(rvRef) &&
    Number.isFinite(minRvForRatioGuardAnn) &&
    Number.isFinite(ratioThreshold) &&
    rvRef >= minRvForRatioGuardAnn &&
    Number.isFinite(ivToRvRatio) &&
    ivToRvRatio < ratioThreshold;

  if (ruleATriggered || ruleBTriggered) {
    const reasons: Dr1IvCollapseGuardReasonCode[] = ['IV_FLOOR_MA_COLLAPSE_GUARD'];
    if (ruleATriggered) {
      reasons.push('IV_ABSOLUTE_FLOOR_COLLAPSE');
    }
    if (ruleBTriggered) {
      reasons.push('IV_VS_RV_RATIO_COLLAPSE');
    }
    if (isStaleIv) {
      reasons.push('STALE_ORATS_IV30');
    }
    return {
      status: 'BLOCKED',
      triggered: true,
      impliedVolAnn: iv,
      rvReferenceVolAnn: rvRef,
      ivToRvRatio,
      ivAgeSessions: ivAge,
      isStaleIv,
      absoluteFloorAnn,
      ratioThreshold,
      minRvForRatioGuardAnn,
      maxIvStalenessSessions,
      reasonCodes: reasons,
    };
  }

  if (isStaleIv) {
    return {
      status: 'CLEAR',
      triggered: false,
      impliedVolAnn: iv,
      rvReferenceVolAnn: rvRef,
      ivToRvRatio,
      ivAgeSessions: ivAge,
      isStaleIv: true,
      absoluteFloorAnn,
      ratioThreshold,
      minRvForRatioGuardAnn,
      maxIvStalenessSessions,
      reasonCodes: ['STALE_ORATS_IV30'],
    };
  }

  return {
    status: 'CLEAR',
    triggered: false,
    impliedVolAnn: iv,
    rvReferenceVolAnn: rvRef,
    ivToRvRatio,
    ivAgeSessions: ivAge,
    isStaleIv: false,
    absoluteFloorAnn,
    ratioThreshold,
    minRvForRatioGuardAnn,
    maxIvStalenessSessions,
    reasonCodes: ['OK'],
  };
}

/**
 * Evalúa el snapshot completo de Contexto de Volatilidad DR-1 Nivel 1 (`CONTEXT_ONLY_LEVEL_1`).
 */
export function evaluateDr1VolatilityContext(
  input: Dr1VolatilityContextInput,
): Dr1VolatilityContextSnapshot {
  const lookbackObs = input.lookbackObs ?? DEFAULT_CONE_LOOKBACK_OBS;
  const minConeObs = input.minConeObs ?? DEFAULT_MIN_CONE_OBS;
  const rwWindow = input.rwWindow ?? DR1_RV_BASELINE_RW_WINDOW;
  const bymaGate = input.bymaLiteGateStatus ?? null;
  const targetIdx = input.asOfIndex ?? input.bars.length - 1;

  const isEmptySeries = input.bars.length === 0;
  const isInvalidAsOfIndex =
    !isEmptySeries &&
    (!Number.isInteger(targetIdx) || targetIdx < 0 || targetIdx >= input.bars.length);

  if (isEmptySeries || isInvalidAsOfIndex) {
    const rvRefSource: Dr1RvReferenceSource =
      input.universe === 'BYMA_LITE' && bymaGate === 'ABSTAIN'
        ? 'ILLIQUID_BYMA_LITE_BLOCKED'
        : 'INSUFFICIENT_HISTORY';

    const ivCollapseGuard = evaluateIvCollapseGuard({
      universe: input.universe,
      impliedVolAnn: input.impliedVolAnn,
      rvReferenceVolAnn: Number.NaN,
      ivAgeSessions: input.ivAgeSessions,
    });

    const effectiveTenor =
      input.universe === 'BYMA_LITE'
        ? Number.NaN
        : input.impliedTenorTradingDays === undefined || input.impliedTenorTradingDays === null
          ? Number.isFinite(ivCollapseGuard.impliedVolAnn)
            ? DR1_RV_REFERENCE_HORIZON_BARS
            : Number.NaN
          : sanitizeStrictlyPositive(input.impliedTenorTradingDays);

    let vrpDual: Dr1VrpDualContextBlock;
    if (input.universe === 'BYMA_LITE') {
      const reasons: Dr1VrpDualReasonCode[] =
        bymaGate === 'ABSTAIN'
          ? ['BYMA_LITE_NO_IV_SURFACE', 'ILLIQUID_BYMA_LITE_BLOCKED']
          : ['BYMA_LITE_NO_IV_SURFACE'];
      vrpDual = {
        status: 'NOT_SUPPORTED',
        rvRefSource,
        impliedVolAnn: Number.NaN,
        impliedTenorTradingDays: Number.NaN,
        ivAgeSessions: Number.NaN,
        rvRef21dVolAnn: Number.NaN,
        rvReferenceSwing5dVolAnn: Number.NaN,
        rvBaseline20dVolAnn: Number.NaN,
        tenorMismatchTradingDays: Number.NaN,
        vrpVolSpread: Number.NaN,
        vrpVarianceSpread: Number.NaN,
        vrpRatio: Number.NaN,
        spreadRegime: 'UNKNOWN',
        reasonCodes: reasons,
      };
    } else if (ivCollapseGuard.triggered) {
      vrpDual = {
        status: 'BLOCKED_IV_COLLAPSE',
        rvRefSource,
        impliedVolAnn: ivCollapseGuard.impliedVolAnn,
        impliedTenorTradingDays: effectiveTenor,
        ivAgeSessions: ivCollapseGuard.ivAgeSessions,
        rvRef21dVolAnn: Number.NaN,
        rvReferenceSwing5dVolAnn: Number.NaN,
        rvBaseline20dVolAnn: Number.NaN,
        tenorMismatchTradingDays: Number.NaN,
        vrpVolSpread: Number.NaN,
        vrpVarianceSpread: Number.NaN,
        vrpRatio: Number.NaN,
        spreadRegime: 'UNKNOWN',
        reasonCodes: [...ivCollapseGuard.reasonCodes],
      };
    } else {
      const reasons: Dr1VrpDualReasonCode[] = [];
      if (!Number.isFinite(ivCollapseGuard.impliedVolAnn)) {
        reasons.push('MISSING_IMPLIED_VOL');
      } else if (ivCollapseGuard.isStaleIv) {
        reasons.push('STALE_ORATS_IV30');
      }
      reasons.push('MISSING_RV_ONLY_REFERENCE');
      vrpDual = {
        status: 'ABSTAIN',
        rvRefSource,
        impliedVolAnn: ivCollapseGuard.impliedVolAnn,
        impliedTenorTradingDays: effectiveTenor,
        ivAgeSessions: ivCollapseGuard.ivAgeSessions,
        rvRef21dVolAnn: Number.NaN,
        rvReferenceSwing5dVolAnn: Number.NaN,
        rvBaseline20dVolAnn: Number.NaN,
        tenorMismatchTradingDays: Number.NaN,
        vrpVolSpread: Number.NaN,
        vrpVarianceSpread: Number.NaN,
        vrpRatio: Number.NaN,
        spreadRegime: 'UNKNOWN',
        reasonCodes: reasons,
      };
    }

    const topReasons: Dr1ContextReasonCode[] = [
      isEmptySeries ? 'EMPTY_BAR_SERIES' : 'INVALID_AS_OF_INDEX',
    ];
    if (bymaGate === 'ABSTAIN') {
      topReasons.push('ILLIQUID_BYMA_LITE_BLOCKED');
    }
    for (const c of ivCollapseGuard.reasonCodes) {
      if (c !== 'OK') {
        topReasons.push(c);
      }
    }
    for (const c of vrpDual.reasonCodes) {
      if (c !== 'OK') {
        topReasons.push(c);
      }
    }

    return {
      asOfUtcSec: Number.NaN,
      timestampUnit: 'UTC_SECONDS',
      symbol: input.symbol,
      universe: input.universe,
      overallStatus: 'ABSTAIN',
      reasonCodes: dedupeCodes(topReasons),
      cones: buildAbstainConesBlock(lookbackObs, minConeObs),
      ivCollapseGuard,
      vrpDual,
      governance: DR1_LEVEL1_CONTEXT_GOVERNANCE,
    };
  }

  // 1. Conos empíricos causales (nunca bloqueados por la guarda IV)
  const effectiveConeBymaGate: BymaLiteGateStatus | null =
    input.universe === 'BYMA_LITE' ? (bymaGate ?? 'DEGRADED') : bymaGate;

  const rawCones = computeCausalVolatilityCones(input.bars, {
    universe: input.universe,
    horizons: CONE_HORIZONS,
    lookbackObs,
    minConeObs,
    bymaLiteGateStatus: effectiveConeBymaGate,
    asOfIndex: targetIdx,
  });

  const asOfUtcSec = rawCones.asOfUtcSec;
  const coneHorizons: readonly Dr1ConeHorizonContext[] = rawCones.horizons.map((item) => ({
    horizonBars: item.horizonBars,
    sampleCount: item.sampleCount,
    currentVolAnn: item.currentVolAnn,
    p10VolAnn: item.p10VolAnn,
    p25VolAnn: item.p25VolAnn,
    p50VolAnn: item.p50VolAnn,
    p75VolAnn: item.p75VolAnn,
    p90VolAnn: item.p90VolAnn,
    percentileRank01: item.percentileRank01,
    regime: item.regime,
    status: item.status,
    calibrationNote: classifyConeCalibrationNote(item.horizonBars),
  }));

  const conesStatus = summarizeConesBlockStatus(coneHorizons);
  const conesMethod: Dr1ConeMethod =
    conesStatus === 'ABSTAIN'
      ? 'ABSTAIN'
      : input.universe === 'BYMA_LITE'
        ? 'TIME_SCALED_PROXY'
        : 'OHLC_CAUSAL_CONES';

  const cones: Dr1ConesContextBlock = {
    status: conesStatus,
    method: conesMethod,
    lookbackObs: rawCones.lookbackObs,
    minConeObs: rawCones.minConeObs,
    horizons: coneHorizons,
  };

  // 2. Referencia causal RV_only (estrictamente OHLC sin IV30)
  let rvRefSource: Dr1RvReferenceSource = 'INSUFFICIENT_HISTORY';
  let rvRef21dVolAnn = Number.NaN;
  let rvReferenceSwing5dVolAnn = Number.NaN;
  let rvBaseline20dVolAnn = Number.NaN;

  if (input.universe === 'BYMA_LITE') {
    if (bymaGate === 'ABSTAIN') {
      rvRefSource = 'ILLIQUID_BYMA_LITE_BLOCKED';
    } else {
      const harByma = evaluateCausalHarForecast(
        input.bars,
        {
          universe: 'BYMA_LITE',
          horizonBars: DR1_RV_REFERENCE_HORIZON_BARS,
          bymaLiteGateStatus: 'DEGRADED',
          bymaLiteMaxSessions: DR1_BYMA_LITE_TIME_SCALED_MAX_SESSIONS,
          rwWindow,
        },
        targetIdx,
      );
      if (harByma.status !== 'ABSTAIN' && Number.isFinite(harByma.forecastVolAnn)) {
        rvRefSource = 'BYMA_LITE_TIME_SCALED_60R';
        rvRef21dVolAnn = harByma.forecastVolAnn;
      } else {
        rvRefSource = 'INSUFFICIENT_HISTORY';
      }
    }
  } else {
    const sharedHarHyperparams = {
      ...(input.minFitObservations !== undefined
        ? { minFitObservations: input.minFitObservations }
        : {}),
      ...(input.ridgeLambda !== undefined ? { ridgeLambda: input.ridgeLambda } : {}),
      ...(input.eps !== undefined ? { eps: input.eps } : {}),
    };

    const har21 = evaluateCausalHarForecast(
      input.bars,
      {
        universe: input.universe,
        horizonBars: DR1_RV_REFERENCE_HORIZON_BARS,
        expandingWindow: true,
        ...sharedHarHyperparams,
        rwWindow,
        bymaLiteGateStatus: bymaGate,
      },
      targetIdx,
    );
    const har5 = evaluateCausalHarForecast(
      input.bars,
      {
        universe: input.universe,
        horizonBars: DR1_RV_SWING_HORIZON_BARS,
        expandingWindow: true,
        ...sharedHarHyperparams,
        rwWindow,
        bymaLiteGateStatus: bymaGate,
      },
      targetIdx,
    );

    if (Number.isFinite(har21.rwBaselineVolAnn)) {
      rvBaseline20dVolAnn = har21.rwBaselineVolAnn;
    }
    if (har5.status === 'VALID' && Number.isFinite(har5.forecastVolAnn)) {
      rvReferenceSwing5dVolAnn = har5.forecastVolAnn;
    }
    if (har21.status === 'VALID' && Number.isFinite(har21.forecastVolAnn)) {
      rvRefSource = 'LOG_HAR_RV_EXPANDING_21D';
      rvRef21dVolAnn = har21.forecastVolAnn;
    } else {
      rvRefSource = 'INSUFFICIENT_HISTORY';
    }
  }

  // 3. Guarda anti-colapso IV30 (OPA/M&A) y staleness ORATS
  const ivCollapseGuard = evaluateIvCollapseGuard({
    universe: input.universe,
    impliedVolAnn: input.impliedVolAnn,
    rvReferenceVolAnn: rvRef21dVolAnn,
    ivAgeSessions: input.ivAgeSessions,
  });

  const effectiveTenor =
    input.universe === 'BYMA_LITE'
      ? Number.NaN
      : input.impliedTenorTradingDays === undefined || input.impliedTenorTradingDays === null
        ? Number.isFinite(ivCollapseGuard.impliedVolAnn)
          ? DR1_RV_REFERENCE_HORIZON_BARS
          : Number.NaN
        : sanitizeStrictlyPositive(input.impliedTenorTradingDays);

  // 4. VRP Dual (ORATS IV30 vs. RV_only 21d)
  let vrpDual: Dr1VrpDualContextBlock;

  if (input.universe === 'BYMA_LITE') {
    const reasons: Dr1VrpDualReasonCode[] =
      bymaGate === 'ABSTAIN'
        ? ['BYMA_LITE_NO_IV_SURFACE', 'ILLIQUID_BYMA_LITE_BLOCKED']
        : ['BYMA_LITE_NO_IV_SURFACE'];
    vrpDual = {
      status: 'NOT_SUPPORTED',
      rvRefSource,
      impliedVolAnn: Number.NaN,
      impliedTenorTradingDays: Number.NaN,
      ivAgeSessions: Number.NaN,
      rvRef21dVolAnn,
      rvReferenceSwing5dVolAnn,
      rvBaseline20dVolAnn,
      tenorMismatchTradingDays: Number.NaN,
      vrpVolSpread: Number.NaN,
      vrpVarianceSpread: Number.NaN,
      vrpRatio: Number.NaN,
      spreadRegime: 'UNKNOWN',
      reasonCodes: reasons,
    };
  } else if (ivCollapseGuard.triggered) {
    vrpDual = {
      status: 'BLOCKED_IV_COLLAPSE',
      rvRefSource,
      impliedVolAnn: ivCollapseGuard.impliedVolAnn,
      impliedTenorTradingDays: effectiveTenor,
      ivAgeSessions: ivCollapseGuard.ivAgeSessions,
      rvRef21dVolAnn,
      rvReferenceSwing5dVolAnn,
      rvBaseline20dVolAnn,
      tenorMismatchTradingDays: Number.NaN,
      vrpVolSpread: Number.NaN,
      vrpVarianceSpread: Number.NaN,
      vrpRatio: Number.NaN,
      spreadRegime: 'UNKNOWN',
      reasonCodes: [...ivCollapseGuard.reasonCodes],
    };
  } else if (!Number.isFinite(ivCollapseGuard.impliedVolAnn)) {
    const reasons: Dr1VrpDualReasonCode[] = ['MISSING_IMPLIED_VOL'];
    if (!Number.isFinite(rvRef21dVolAnn)) {
      reasons.push('MISSING_RV_ONLY_REFERENCE');
    }
    vrpDual = {
      status: 'ABSTAIN',
      rvRefSource,
      impliedVolAnn: Number.NaN,
      impliedTenorTradingDays: effectiveTenor,
      ivAgeSessions: ivCollapseGuard.ivAgeSessions,
      rvRef21dVolAnn,
      rvReferenceSwing5dVolAnn,
      rvBaseline20dVolAnn,
      tenorMismatchTradingDays: Number.NaN,
      vrpVolSpread: Number.NaN,
      vrpVarianceSpread: Number.NaN,
      vrpRatio: Number.NaN,
      spreadRegime: 'UNKNOWN',
      reasonCodes: reasons,
    };
  } else if (ivCollapseGuard.isStaleIv) {
    const reasons: Dr1VrpDualReasonCode[] = ['STALE_ORATS_IV30'];
    if (!Number.isFinite(rvRef21dVolAnn)) {
      reasons.push('MISSING_RV_ONLY_REFERENCE');
    }
    vrpDual = {
      status: 'ABSTAIN',
      rvRefSource,
      impliedVolAnn: ivCollapseGuard.impliedVolAnn,
      impliedTenorTradingDays: effectiveTenor,
      ivAgeSessions: ivCollapseGuard.ivAgeSessions,
      rvRef21dVolAnn,
      rvReferenceSwing5dVolAnn,
      rvBaseline20dVolAnn,
      tenorMismatchTradingDays: Number.NaN,
      vrpVolSpread: Number.NaN,
      vrpVarianceSpread: Number.NaN,
      vrpRatio: Number.NaN,
      spreadRegime: 'UNKNOWN',
      reasonCodes: reasons,
    };
  } else if (!Number.isFinite(rvRef21dVolAnn) || rvRef21dVolAnn <= 0) {
    vrpDual = {
      status: 'ABSTAIN',
      rvRefSource,
      impliedVolAnn: ivCollapseGuard.impliedVolAnn,
      impliedTenorTradingDays: effectiveTenor,
      ivAgeSessions: ivCollapseGuard.ivAgeSessions,
      rvRef21dVolAnn: Number.NaN,
      rvReferenceSwing5dVolAnn,
      rvBaseline20dVolAnn,
      tenorMismatchTradingDays: Number.NaN,
      vrpVolSpread: Number.NaN,
      vrpVarianceSpread: Number.NaN,
      vrpRatio: Number.NaN,
      spreadRegime: 'UNKNOWN',
      reasonCodes: ['MISSING_RV_ONLY_REFERENCE'],
    };
  } else {
    const vrpAlign = evaluateVrpAlignment({
      asOfUtcSec,
      universe: input.universe,
      horizonBars: DR1_RV_REFERENCE_HORIZON_BARS,
      impliedVolAnn: ivCollapseGuard.impliedVolAnn,
      impliedTenorTradingDays: effectiveTenor,
      forecastVolAnn: rvRef21dVolAnn,
    });

    vrpDual = {
      status: vrpAlign.status,
      rvRefSource,
      impliedVolAnn: vrpAlign.impliedVolAnn,
      impliedTenorTradingDays: vrpAlign.impliedTenorTradingDays,
      ivAgeSessions: ivCollapseGuard.ivAgeSessions,
      rvRef21dVolAnn,
      rvReferenceSwing5dVolAnn,
      rvBaseline20dVolAnn,
      tenorMismatchTradingDays: vrpAlign.tenorMismatchTradingDays,
      vrpVolSpread: vrpAlign.vrpVolSpread,
      vrpVarianceSpread: vrpAlign.vrpVarianceSpread,
      vrpRatio: vrpAlign.vrpRatio,
      spreadRegime: classifyVrpSpreadRegime(vrpAlign.vrpRatio),
      reasonCodes: vrpAlign.reasonCodes.map(mapVrpAlignmentReasonCode),
    };
  }

  // 5. Estado global y códigos de razón deterministas
  let overallStatus: Dr1VolatilityContextOverallStatus;
  if (
    bymaGate === 'ABSTAIN' ||
    ((cones.status === 'ABSTAIN' || cones.status === 'INSUFFICIENT_HISTORY') &&
      vrpDual.status !== 'VALID')
  ) {
    overallStatus = 'ABSTAIN';
  } else if (ivCollapseGuard.triggered) {
    overallStatus = 'BLOCKED_IV_COLLAPSE';
  } else if (cones.status === 'VALID' && vrpDual.status === 'VALID') {
    overallStatus = 'VALID';
  } else {
    overallStatus = 'DEGRADED';
  }

  const rawTopReasons: Dr1ContextReasonCode[] = [];
  if (bymaGate === 'ABSTAIN') {
    rawTopReasons.push('ILLIQUID_BYMA_LITE_BLOCKED');
  }
  if (cones.status === 'ABSTAIN' && bymaGate !== 'ABSTAIN') {
    rawTopReasons.push('CONES_ABSTAIN');
  } else if (cones.status === 'INSUFFICIENT_HISTORY') {
    rawTopReasons.push('INSUFFICIENT_CONE_HISTORY');
  } else if (cones.method === 'TIME_SCALED_PROXY') {
    rawTopReasons.push('BYMA_LITE_TIME_SCALED_CONES');
  } else if (cones.status === 'DEGRADED') {
    rawTopReasons.push('PARTIAL_CONE_HISTORY');
  }

  for (const code of ivCollapseGuard.reasonCodes) {
    if (code !== 'OK') {
      rawTopReasons.push(code);
    }
  }
  for (const code of vrpDual.reasonCodes) {
    if (code !== 'OK') {
      rawTopReasons.push(code);
    }
  }

  const reasonCodes: readonly Dr1ContextReasonCode[] =
    rawTopReasons.length === 0 ? ['OK'] : dedupeCodes(rawTopReasons);

  return {
    asOfUtcSec,
    timestampUnit: 'UTC_SECONDS',
    symbol: input.symbol,
    universe: input.universe,
    overallStatus,
    reasonCodes,
    cones,
    ivCollapseGuard,
    vrpDual,
    governance: DR1_LEVEL1_CONTEXT_GOVERNANCE,
  };
}

export function toDr1IvCollapseGuardDto(
  result: Dr1IvCollapseGuardResult,
): Dr1IvCollapseGuardDto {
  return {
    status: result.status,
    triggered: result.triggered,
    impliedVolAnn: toDtoNullable(result.impliedVolAnn),
    rvReferenceVolAnn: toDtoNullable(result.rvReferenceVolAnn),
    ivToRvRatio: toDtoNullable(result.ivToRvRatio),
    ivAgeSessions: toDtoNullable(result.ivAgeSessions),
    isStaleIv: result.isStaleIv,
    absoluteFloorAnn: toDtoNullable(result.absoluteFloorAnn),
    ratioThreshold: toDtoNullable(result.ratioThreshold),
    minRvForRatioGuardAnn: toDtoNullable(result.minRvForRatioGuardAnn),
    maxIvStalenessSessions: toDtoNullable(result.maxIvStalenessSessions),
    reasonCodes: [...result.reasonCodes],
  };
}

export function toDr1ConeHorizonContextDto(
  item: Dr1ConeHorizonContext,
): Dr1ConeHorizonContextDto {
  return {
    horizonBars: item.horizonBars,
    sampleCount: item.sampleCount,
    currentVolAnn: toDtoNullable(item.currentVolAnn),
    p10VolAnn: toDtoNullable(item.p10VolAnn),
    p25VolAnn: toDtoNullable(item.p25VolAnn),
    p50VolAnn: toDtoNullable(item.p50VolAnn),
    p75VolAnn: toDtoNullable(item.p75VolAnn),
    p90VolAnn: toDtoNullable(item.p90VolAnn),
    percentileRank01: toDtoNullable(item.percentileRank01),
    regime: item.regime,
    status: item.status,
    calibrationNote: item.calibrationNote,
  };
}

export function toDr1ConesContextBlockDto(
  block: Dr1ConesContextBlock,
): Dr1ConesContextBlockDto {
  return {
    status: block.status,
    method: block.method,
    lookbackObs: block.lookbackObs,
    minConeObs: block.minConeObs,
    horizons: block.horizons.map(toDr1ConeHorizonContextDto),
  };
}

export function toDr1VrpDualContextBlockDto(
  block: Dr1VrpDualContextBlock,
): Dr1VrpDualContextBlockDto {
  return {
    status: block.status,
    rvRefSource: block.rvRefSource,
    impliedVolAnn: toDtoNullable(block.impliedVolAnn),
    impliedTenorTradingDays: toDtoNullable(block.impliedTenorTradingDays),
    ivAgeSessions: toDtoNullable(block.ivAgeSessions),
    rvRef21dVolAnn: toDtoNullable(block.rvRef21dVolAnn),
    rvReferenceSwing5dVolAnn: toDtoNullable(block.rvReferenceSwing5dVolAnn),
    rvBaseline20dVolAnn: toDtoNullable(block.rvBaseline20dVolAnn),
    tenorMismatchTradingDays: toDtoNullable(block.tenorMismatchTradingDays),
    vrpVolSpread: toDtoNullable(block.vrpVolSpread),
    vrpVarianceSpread: toDtoNullable(block.vrpVarianceSpread),
    vrpRatio: toDtoNullable(block.vrpRatio),
    spreadRegime: block.spreadRegime,
    reasonCodes: [...block.reasonCodes],
  };
}

export function toDr1VolatilityContextDto(
  snapshot: Dr1VolatilityContextSnapshot,
): Dr1VolatilityContextDto {
  return {
    asOfUtcSec: toDtoNullable(snapshot.asOfUtcSec),
    timestampUnit: snapshot.timestampUnit,
    symbol: snapshot.symbol,
    universe: snapshot.universe,
    overallStatus: snapshot.overallStatus,
    reasonCodes: [...snapshot.reasonCodes],
    cones: toDr1ConesContextBlockDto(snapshot.cones),
    ivCollapseGuard: toDr1IvCollapseGuardDto(snapshot.ivCollapseGuard),
    vrpDual: toDr1VrpDualContextBlockDto(snapshot.vrpDual),
    governance: DR1_LEVEL1_CONTEXT_GOVERNANCE,
  };
}
