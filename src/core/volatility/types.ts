/**
 * Pieza F3-4 — Contratos TypeScript puros para el Motor Causal de Volatilidad,
 * Pronóstico Log-HAR-RV, Conos Causales y Alineación VRP (DR-1 Core).
 *
 * Convenciones estrictas (AGENTS.md):
 *  - Matemática 100 % pura, interfaces inmutables (`readonly`), cero red, cero reloj oculto, cero mutación.
 *  - `Number.NaN` en memoria para magnitudes no calculables; traducción a `null` únicamente en la
 *    frontera DTO JSON-safe vía `toDtoNullable`.
 *  - Desambiguación estricta: `conversionRatio` (unidades locales por 1 unidad US), jamás alias ambiguos.
 *  - Gobernanza diferenciada:
 *      * Estimadores descriptivos (`OHLC RV`, conos causales): `CONTEXT_ONLY`, `executionAuthorized: false`.
 *      * Pronósticos `Log-HAR-RV` y alineación `VRP`: `EXPERIMENT_ONLY`, `executionAuthorized: false`,
 *        `validationStage: 'UNVALIDATED_CORE'`.
 */

import {
  toDtoNullable,
  TRADING_DAYS_PER_YEAR,
  type BymaLiteGateStatus,
} from '../econometrics/index.js';

export { toDtoNullable, TRADING_DAYS_PER_YEAR, type BymaLiteGateStatus };

/** Cota exclusiva superior para segundos UTC (rechaza milisegundos `>= 1e11`). */
export const MAX_VOLATILITY_UTC_SEC_EXCLUSIVE = 1e11;

export const VOLATILITY_HORIZONS = [2, 5, 10, 15] as const;

export type VolatilityHorizon = (typeof VOLATILITY_HORIZONS)[number];

export const EXTENDED_HAR_HORIZONS = [2, 5, 10, 15, 21] as const;

export type HarForecastHorizon = VolatilityHorizon | 21;

export const CONE_HORIZONS = [2, 5, 10, 15, 21, 60] as const;

export type ConeHorizon = (typeof CONE_HORIZONS)[number];

export type VolatilityUniverse = 'US_FULL' | 'US_INDEX' | 'ADR_DUAL' | 'BYMA_LITE';

export type VolatilityRegime = 'LOW_VOL' | 'NORMAL' | 'ELEVATED' | 'STRESS' | 'UNKNOWN';

export type HarForecastStatus = 'VALID' | 'DEGRADED' | 'ABSTAIN';

export type HarEstimatorMode = 'LOG_HAR_OLS_RIDGE' | 'BYMA_LITE_TIME_SCALED_PROXY';

export type ConeHorizonStatus = 'VALID' | 'DEGRADED' | 'INSUFFICIENT_HISTORY' | 'ABSTAIN';

export type VrpAlignmentStatus = 'VALID' | 'DEGRADED' | 'ABSTAIN' | 'NOT_SUPPORTED';

export type HarReasonCode =
  | 'OK'
  | 'EMPTY_BAR_SERIES'
  | 'INVALID_HORIZON_CONFIG'
  | 'INVALID_HAR_HYPERPARAMETERS'
  | 'INVALID_TIMESTAMP_UTC_SEC'
  | 'NON_MONOTONIC_TIMESTAMPS'
  | 'ILLIQUID_BYMA_LITE_BLOCKED'
  | 'BYMA_LITE_DEGRADED_TIME_SCALED_FALLBACK'
  | 'INSUFFICIENT_TIME_SCALED_OBSERVATIONS'
  | 'INVALID_CURRENT_REGRESSORS'
  | 'INSUFFICIENT_FIT_OBSERVATIONS'
  | 'SINGULAR_HAR_DESIGN_MATRIX';

export type VrpReasonCode =
  | 'OK'
  | 'BYMA_LITE_NO_IV_SURFACE'
  | 'MISSING_IMPLIED_VOL'
  | 'MISSING_FORECAST_VOL'
  | 'INVALID_IMPLIED_TENOR'
  | 'INVALID_HORIZON_BARS'
  | 'INVALID_TIMESTAMP_UTC_SEC'
  | 'VRP_TENOR_MISMATCH_WARNING';

export interface VolatilityContextGovernanceMeta {
  readonly regimeTag: 'CONTEXT_ONLY';
  readonly executionAuthorized: false;
}

export interface VolatilityExperimentalGovernanceMeta {
  readonly regimeTag: 'EXPERIMENT_ONLY';
  readonly executionAuthorized: false;
  readonly validationStage: 'UNVALIDATED_CORE';
}

export const VOLATILITY_CONTEXT_GOVERNANCE: VolatilityContextGovernanceMeta = Object.freeze({
  regimeTag: 'CONTEXT_ONLY',
  executionAuthorized: false,
});

export const VOLATILITY_EXPERIMENTAL_GOVERNANCE: VolatilityExperimentalGovernanceMeta = Object.freeze(
  {
    regimeTag: 'EXPERIMENT_ONLY',
    executionAuthorized: false,
    validationStage: 'UNVALIDATED_CORE',
  },
);

export interface VolatilityBarInput {
  readonly timestampUtcSec: number;
  readonly open: number;
  readonly high: number;
  readonly low: number;
  readonly close: number;
  readonly volume: number;
  readonly notionalVolumeArs?: number | null;
  readonly cclRate?: number | null;
  readonly conversionRatio?: number | null;
  readonly isOfficialTradingDay?: boolean;
  readonly isMissingBar?: boolean;
}

export interface DailyOhlcVariancePoint {
  readonly timestampUtcSec: number;
  readonly ccSquaredReturn: number;
  readonly overnightSquaredReturn: number;
  readonly parkinsonVar: number;
  readonly garmanKlassVar: number;
  readonly rogersSatchellVar: number;
  readonly gkWithOvernightVar: number;
  readonly isValidOhlc: boolean;
}

export interface DailyOhlcVariancePointDto {
  readonly timestampUtcSec: number | null;
  readonly ccSquaredReturn: number | null;
  readonly overnightSquaredReturn: number | null;
  readonly parkinsonVar: number | null;
  readonly garmanKlassVar: number | null;
  readonly rogersSatchellVar: number | null;
  readonly gkWithOvernightVar: number | null;
  readonly isValidOhlc: boolean;
}

export interface RollingWindowVolatilityPoint {
  readonly timestampUtcSec: number;
  readonly timestampUnit: 'UTC_SECONDS';
  readonly windowBars: number;
  readonly ccVolAnn: number;
  readonly parkinsonVolAnn: number;
  readonly garmanKlassVolAnn: number;
  readonly rogersSatchellVolAnn: number;
  readonly yangZhangVolAnn: number;
  readonly timeScaledVolAnn: number;
  readonly governance: VolatilityContextGovernanceMeta;
}

export interface RollingWindowVolatilityPointDto {
  readonly timestampUtcSec: number | null;
  readonly timestampUnit: 'UTC_SECONDS';
  readonly windowBars: number;
  readonly ccVolAnn: number | null;
  readonly parkinsonVolAnn: number | null;
  readonly garmanKlassVolAnn: number | null;
  readonly rogersSatchellVolAnn: number | null;
  readonly yangZhangVolAnn: number | null;
  readonly timeScaledVolAnn: number | null;
  readonly governance: VolatilityContextGovernanceMeta;
}

export interface HarForecastConfig {
  readonly universe: VolatilityUniverse;
  readonly horizonBars: HarForecastHorizon;
  readonly trainWindow?: number;
  readonly expandingWindow?: boolean;
  readonly minFitObservations?: number;
  readonly ridgeLambda?: number;
  readonly eps?: number;
  readonly rwWindow?: number;
  readonly bymaLiteGateStatus?: BymaLiteGateStatus | null;
  readonly bymaLiteMaxSessions?: number;
}

export interface HarForecastResult {
  readonly asOfUtcSec: number;
  readonly timestampUnit: 'UTC_SECONDS';
  readonly universe: VolatilityUniverse;
  readonly horizonBars: HarForecastHorizon;
  readonly status: HarForecastStatus;
  readonly estimatorMode: HarEstimatorMode;
  readonly fitSampleSize: number;
  readonly intercept: number;
  readonly betaDaily: number;
  readonly betaWeekly: number;
  readonly betaMonthly: number;
  readonly residualVariance: number;
  readonly forecastDailyVariance: number;
  readonly forecastVolAnn: number;
  readonly rwBaselineDailyVariance: number;
  readonly rwBaselineVolAnn: number;
  readonly reasonCodes: readonly HarReasonCode[];
  readonly governance: VolatilityExperimentalGovernanceMeta;
}

export interface HarForecastDto {
  readonly asOfUtcSec: number | null;
  readonly timestampUnit: 'UTC_SECONDS';
  readonly universe: VolatilityUniverse;
  readonly horizonBars: HarForecastHorizon;
  readonly status: HarForecastStatus;
  readonly estimatorMode: HarEstimatorMode;
  readonly fitSampleSize: number;
  readonly intercept: number | null;
  readonly betaDaily: number | null;
  readonly betaWeekly: number | null;
  readonly betaMonthly: number | null;
  readonly residualVariance: number | null;
  readonly forecastDailyVariance: number | null;
  readonly forecastVolAnn: number | null;
  readonly rwBaselineDailyVariance: number | null;
  readonly rwBaselineVolAnn: number | null;
  readonly reasonCodes: readonly HarReasonCode[];
  readonly governance: VolatilityExperimentalGovernanceMeta;
}

export interface CausalVolatilityConesOptions {
  readonly universe?: VolatilityUniverse;
  readonly horizons?: readonly ConeHorizon[];
  readonly lookbackObs?: number;
  readonly minConeObs?: number;
  readonly bymaLiteGateStatus?: BymaLiteGateStatus | null;
  readonly asOfIndex?: number;
}

export interface CausalVolatilityConeHorizon {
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
}

export interface CausalVolatilityConeHorizonDto {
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
}

export interface CausalVolatilityConesSnapshot {
  readonly asOfUtcSec: number;
  readonly timestampUnit: 'UTC_SECONDS';
  readonly universe: VolatilityUniverse;
  readonly lookbackObs: number;
  readonly minConeObs: number;
  readonly horizons: readonly CausalVolatilityConeHorizon[];
  readonly governance: VolatilityContextGovernanceMeta;
}

export interface CausalVolatilityConesDto {
  readonly asOfUtcSec: number | null;
  readonly timestampUnit: 'UTC_SECONDS';
  readonly universe: VolatilityUniverse;
  readonly lookbackObs: number;
  readonly minConeObs: number;
  readonly horizons: readonly CausalVolatilityConeHorizonDto[];
  readonly governance: VolatilityContextGovernanceMeta;
}

export interface VrpAlignmentInput {
  readonly asOfUtcSec: number;
  readonly universe: VolatilityUniverse;
  readonly horizonBars: VolatilityHorizon | ConeHorizon;
  readonly impliedVolAnn: number | null | undefined;
  readonly impliedTenorTradingDays: number | null | undefined;
  readonly forecastVolAnn: number | null | undefined;
}

export interface VrpAlignmentResult {
  readonly asOfUtcSec: number;
  readonly timestampUnit: 'UTC_SECONDS';
  readonly universe: VolatilityUniverse;
  readonly horizonBars: VolatilityHorizon | ConeHorizon;
  readonly status: VrpAlignmentStatus;
  readonly impliedVolAnn: number;
  readonly impliedTenorTradingDays: number;
  readonly forecastVolAnn: number;
  readonly vrpVolSpread: number;
  readonly vrpVarianceSpread: number;
  readonly vrpRatio: number;
  readonly tenorMismatchTradingDays: number;
  readonly reasonCodes: readonly VrpReasonCode[];
  readonly governance: VolatilityExperimentalGovernanceMeta;
}

export interface VrpAlignmentDto {
  readonly asOfUtcSec: number | null;
  readonly timestampUnit: 'UTC_SECONDS';
  readonly universe: VolatilityUniverse;
  readonly horizonBars: VolatilityHorizon | ConeHorizon;
  readonly status: VrpAlignmentStatus;
  readonly impliedVolAnn: number | null;
  readonly impliedTenorTradingDays: number | null;
  readonly forecastVolAnn: number | null;
  readonly vrpVolSpread: number | null;
  readonly vrpVarianceSpread: number | null;
  readonly vrpRatio: number | null;
  readonly tenorMismatchTradingDays: number | null;
  readonly reasonCodes: readonly VrpReasonCode[];
  readonly governance: VolatilityExperimentalGovernanceMeta;
}

export function isVolatilityHorizon(value: number): value is VolatilityHorizon {
  return value === 2 || value === 5 || value === 10 || value === 15;
}

export function isHarForecastHorizon(value: number): value is HarForecastHorizon {
  return value === 2 || value === 5 || value === 10 || value === 15 || value === 21;
}

export function isConeHorizon(value: number): value is ConeHorizon {
  return (
    value === 2 || value === 5 || value === 10 || value === 15 || value === 21 || value === 60
  );
}

export function isValidVolatilityUtcSec(value: number): boolean {
  return (
    Number.isFinite(value) &&
    Number.isInteger(value) &&
    value > 0 &&
    value < MAX_VOLATILITY_UTC_SEC_EXCLUSIVE
  );
}

export function toDailyOhlcVariancePointDto(
  point: DailyOhlcVariancePoint,
): DailyOhlcVariancePointDto {
  return {
    timestampUtcSec: toDtoNullable(point.timestampUtcSec),
    ccSquaredReturn: toDtoNullable(point.ccSquaredReturn),
    overnightSquaredReturn: toDtoNullable(point.overnightSquaredReturn),
    parkinsonVar: toDtoNullable(point.parkinsonVar),
    garmanKlassVar: toDtoNullable(point.garmanKlassVar),
    rogersSatchellVar: toDtoNullable(point.rogersSatchellVar),
    gkWithOvernightVar: toDtoNullable(point.gkWithOvernightVar),
    isValidOhlc: point.isValidOhlc,
  };
}

export function toRollingWindowVolatilityPointDto(
  point: RollingWindowVolatilityPoint,
): RollingWindowVolatilityPointDto {
  return {
    timestampUtcSec: toDtoNullable(point.timestampUtcSec),
    timestampUnit: point.timestampUnit,
    windowBars: point.windowBars,
    ccVolAnn: toDtoNullable(point.ccVolAnn),
    parkinsonVolAnn: toDtoNullable(point.parkinsonVolAnn),
    garmanKlassVolAnn: toDtoNullable(point.garmanKlassVolAnn),
    rogersSatchellVolAnn: toDtoNullable(point.rogersSatchellVolAnn),
    yangZhangVolAnn: toDtoNullable(point.yangZhangVolAnn),
    timeScaledVolAnn: toDtoNullable(point.timeScaledVolAnn),
    governance: point.governance,
  };
}

export function toHarForecastDto(result: HarForecastResult): HarForecastDto {
  return {
    asOfUtcSec: toDtoNullable(result.asOfUtcSec),
    timestampUnit: result.timestampUnit,
    universe: result.universe,
    horizonBars: result.horizonBars,
    status: result.status,
    estimatorMode: result.estimatorMode,
    fitSampleSize: result.fitSampleSize,
    intercept: toDtoNullable(result.intercept),
    betaDaily: toDtoNullable(result.betaDaily),
    betaWeekly: toDtoNullable(result.betaWeekly),
    betaMonthly: toDtoNullable(result.betaMonthly),
    residualVariance: toDtoNullable(result.residualVariance),
    forecastDailyVariance: toDtoNullable(result.forecastDailyVariance),
    forecastVolAnn: toDtoNullable(result.forecastVolAnn),
    rwBaselineDailyVariance: toDtoNullable(result.rwBaselineDailyVariance),
    rwBaselineVolAnn: toDtoNullable(result.rwBaselineVolAnn),
    reasonCodes: result.reasonCodes,
    governance: result.governance,
  };
}

export function toCausalVolatilityConeHorizonDto(
  item: CausalVolatilityConeHorizon,
): CausalVolatilityConeHorizonDto {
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
  };
}

export function toCausalVolatilityConesDto(
  snapshot: CausalVolatilityConesSnapshot,
): CausalVolatilityConesDto {
  return {
    asOfUtcSec: toDtoNullable(snapshot.asOfUtcSec),
    timestampUnit: snapshot.timestampUnit,
    universe: snapshot.universe,
    lookbackObs: snapshot.lookbackObs,
    minConeObs: snapshot.minConeObs,
    horizons: snapshot.horizons.map(toCausalVolatilityConeHorizonDto),
    governance: snapshot.governance,
  };
}

export function toVrpAlignmentDto(result: VrpAlignmentResult): VrpAlignmentDto {
  return {
    asOfUtcSec: toDtoNullable(result.asOfUtcSec),
    timestampUnit: result.timestampUnit,
    universe: result.universe,
    horizonBars: result.horizonBars,
    status: result.status,
    impliedVolAnn: toDtoNullable(result.impliedVolAnn),
    impliedTenorTradingDays: toDtoNullable(result.impliedTenorTradingDays),
    forecastVolAnn: toDtoNullable(result.forecastVolAnn),
    vrpVolSpread: toDtoNullable(result.vrpVolSpread),
    vrpVarianceSpread: toDtoNullable(result.vrpVarianceSpread),
    vrpRatio: toDtoNullable(result.vrpRatio),
    tenorMismatchTradingDays: toDtoNullable(result.tenorMismatchTradingDays),
    reasonCodes: result.reasonCodes,
    governance: result.governance,
  };
}
