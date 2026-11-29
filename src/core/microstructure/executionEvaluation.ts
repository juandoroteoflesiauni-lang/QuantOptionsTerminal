/**
 * Pieza F2-3 — Evaluación Contrafactual, Markouts e Inferencia Anytime-Valid (Shadow Mode DR-8).
 *
 * Garantías:
 *  - Funciones puras, deterministas, cero red, cero reloj oculto (`Date.now()` prohibido).
 *  - Convención estricta: `Number.NaN` en memoria; traducción a `null` únicamente en los
 *    adaptadores DTO junto con `status` y `reasonCodes`.
 *  - Regla de gobernanza Nivel 3: toda salida emite `regimeTag: 'EXPERIMENT_ONLY'` y
 *    `executionAuthorized: false`.
 */

import { createHash } from 'node:crypto';
import {
  toDtoNullable,
  type AnytimeValidEvaluation,
  type AnytimeValidEvaluationDto,
  type ExecutionMarkout,
  type ExecutionMode,
  type ExecutionPolicy,
  type IntendedSide,
  type MarkoutHorizon,
  type MetricStatus,
  type ProviderId,
  type ReasonCode,
  type TriggerClass,
  type UniverseId,
} from './types.js';

export const EX_ANTE_ZONE_MIN_LEAD_MS = 300_000;
export const DEFAULT_ANYTIME_ALPHA = 0.05;
export const DEFAULT_ANYTIME_N_TARGET = 500;
export const MARKOUT_HORIZONS: readonly MarkoutHorizon[] = ['1m', '5m', '30m', 'EOD', '2d'] as const;

export interface DeterministicEventIdInput {
  readonly universe: UniverseId;
  readonly symbol: string;
  readonly providerId: ProviderId;
  readonly triggerClass: TriggerClass;
  readonly triggerUtcMs: number;
  readonly zoneId: string | null;
}

export type ExAnteZoneRejectionReason =
  | 'OK'
  | 'NOT_APPLICABLE_NON_ZONE_TRIGGER'
  | 'NON_FINITE_TIMESTAMP'
  | 'MISSING_ZONE_ID'
  | 'MISSING_ZONE_CREATED_AT'
  | 'ZONE_LEAD_TIME_TOO_SHORT';

export interface ExAnteZoneEligibilityResult {
  readonly eligible: boolean;
  readonly reason: ExAnteZoneRejectionReason;
  readonly leadTimeMs: number;
}

export interface MarkoutExecInput {
  readonly intendedSide: IntendedSide;
  readonly executed: boolean;
  readonly arrivalMidPrice: number;
  readonly fillPrice: number;
  readonly exitBidFuture: number;
  readonly exitAskFuture: number;
  readonly feeBps: number;
}

export interface ImplementationShortfallTotalInput {
  readonly intendedSide: IntendedSide;
  readonly executed: boolean;
  readonly arrivalMidPrice: number;
  readonly fillPrice: number | null;
  readonly refTerminalPrice: number;
  readonly feeBps: number;
}

export interface HorizonFutureQuotes {
  readonly midFuture: number;
  readonly exitBidFuture: number;
  readonly exitAskFuture: number;
}

export interface BuildExecutionMarkoutInput {
  readonly eventId: string;
  readonly policy: ExecutionPolicy;
  readonly executionMode: ExecutionMode;
  readonly intendedSide: IntendedSide;
  readonly executed: boolean;
  readonly decisionUtcMs: number;
  readonly fillUtcMs: number | null;
  readonly arrivalMidPrice: number;
  readonly fillPrice: number | null;
  readonly feeBps: number;
  readonly refTerminalPrice: number;
  readonly horizonQuotes?: Partial<Readonly<Record<MarkoutHorizon, HorizonFutureQuotes>>>;
}

export interface PairedDeltaIsResult {
  readonly deltaIsBps: number;
  readonly valid: boolean;
  readonly reasonCode: ReasonCode;
}

export interface AnytimeValidImprovementInput {
  readonly nEff: number;
  readonly meanDeltaIsBps: number;
  readonly sigmaBps: number;
  readonly alpha?: number;
  readonly nTarget?: number;
  readonly mdeTargetBps?: number;
  readonly executionModes?: readonly ExecutionMode[];
}

export interface EvaluatePolicyVsControlsInput {
  readonly candidatePolicy: ExecutionPolicy;
  readonly markouts: readonly ExecutionMarkout[];
  readonly alpha?: number;
  readonly nTarget?: number;
  readonly mdeTargetBps?: number;
}

export interface PolicyVsControlsEvaluation {
  readonly candidatePolicy: ExecutionPolicy;
  readonly executionMode: ExecutionMode | null;
  readonly pairedBaselineCount: number;
  readonly pairedTimeControlCount: number;
  readonly vsBaseline: AnytimeValidEvaluation;
  readonly vsTimeMatchedControl: AnytimeValidEvaluation;
  readonly statisticallySupported: boolean;
  readonly status: MetricStatus;
  readonly reasonCodes: readonly ReasonCode[];
  readonly regimeTag: 'EXPERIMENT_ONLY';
  readonly executionAuthorized: false;
}

function dedupeReasonCodes(codes: readonly ReasonCode[]): readonly ReasonCode[] {
  const out: ReasonCode[] = [];
  for (const c of codes) {
    if (!out.includes(c)) {
      out.push(c);
    }
  }
  return out;
}

function isPositiveFinite(x: number): boolean {
  return Number.isFinite(x) && x > 0;
}

function isZoneTouchClass(triggerClass: TriggerClass): boolean {
  return triggerClass === 'ZONE_TOUCH_CONFIRMED' || triggerClass === 'ZONE_TOUCH_UNCONFIRMED';
}

/**
 * Identificador determinista SHA-256 (16 hex chars) de evento experimental:
 * `sha256(`${universe}|${symbol}|${providerId}|${triggerClass}|${Math.floor(triggerUtcMs / 1000)}|${zoneId ?? 'NONE'}`).slice(0, 16)`.
 */
export function computeDeterministicEventId(input: DeterministicEventIdInput): string {
  if (!Number.isFinite(input.triggerUtcMs)) {
    throw new RangeError('triggerUtcMs must be a finite UTC millisecond timestamp');
  }
  const triggerSec = Math.floor(input.triggerUtcMs / 1000);
  const zoneToken = input.zoneId ?? 'NONE';
  const payload = `${input.universe}|${input.symbol}|${input.providerId}|${input.triggerClass}|${String(triggerSec)}|${zoneToken}`;
  return createHash('sha256').update(payload, 'utf8').digest('hex').slice(0, 16);
}

/**
 * Guarda causal ex-ante de zona:
 * Para `ZONE_TOUCH_CONFIRMED` y `ZONE_TOUCH_UNCONFIRMED` exige `zoneId !== null`,
 * `zoneCreatedAtUtcMs !== null` y `zoneCreatedAtUtcMs < triggerUtcMs - 300_000` (5 min de antelación).
 */
export function isEligibleExAnteZoneTouch(
  triggerClass: TriggerClass,
  zoneId: string | null,
  zoneCreatedAtUtcMs: number | null,
  triggerUtcMs: number,
  minLeadMs = EX_ANTE_ZONE_MIN_LEAD_MS,
): ExAnteZoneEligibilityResult {
  if (!Number.isFinite(triggerUtcMs) || !Number.isFinite(minLeadMs) || minLeadMs < 0) {
    return { eligible: false, reason: 'NON_FINITE_TIMESTAMP', leadTimeMs: Number.NaN };
  }
  if (!isZoneTouchClass(triggerClass)) {
    return {
      eligible: true,
      reason: 'NOT_APPLICABLE_NON_ZONE_TRIGGER',
      leadTimeMs:
        zoneCreatedAtUtcMs !== null && Number.isFinite(zoneCreatedAtUtcMs)
          ? triggerUtcMs - zoneCreatedAtUtcMs
          : Number.NaN,
    };
  }
  if (zoneId === null || zoneId.trim().length === 0) {
    return { eligible: false, reason: 'MISSING_ZONE_ID', leadTimeMs: Number.NaN };
  }
  if (zoneCreatedAtUtcMs === null || !Number.isFinite(zoneCreatedAtUtcMs)) {
    return { eligible: false, reason: 'MISSING_ZONE_CREATED_AT', leadTimeMs: Number.NaN };
  }
  const leadTimeMs = triggerUtcMs - zoneCreatedAtUtcMs;
  if (!(zoneCreatedAtUtcMs < triggerUtcMs - minLeadMs)) {
    return { eligible: false, reason: 'ZONE_LEAD_TIME_TOO_SHORT', leadTimeMs };
  }
  return { eligible: true, reason: 'OK', leadTimeMs };
}

/**
 * Markout informativo (mid-price, bps):
 * `intendedSide * ((midFuture - arrivalMid) / arrivalMid) * 1e4`.
 * Signo `+` = mejor desempeño económico.
 */
export function computeMarkoutInfoBps(
  intendedSide: IntendedSide,
  arrivalMidPrice: number,
  midFuture: number,
  executed = true,
): number {
  if (!executed || (intendedSide !== 1 && intendedSide !== -1)) {
    return Number.NaN;
  }
  if (!isPositiveFinite(arrivalMidPrice) || !isPositiveFinite(midFuture)) {
    return Number.NaN;
  }
  return intendedSide * ((midFuture - arrivalMidPrice) / arrivalMidPrice) * 1e4;
}

/**
 * Markout ejecutable (bid/ask + round-trip `feeBps`, bps):
 *  - Compra (`+1`): `((exitBidFuture - fillPrice) / arrivalMid) * 1e4 - feeBps`
 *  - Venta  (`-1`): `((fillPrice - exitAskFuture) / arrivalMid) * 1e4 - feeBps`
 */
export function computeMarkoutExecBps(input: MarkoutExecInput): number {
  if (!input.executed || (input.intendedSide !== 1 && input.intendedSide !== -1)) {
    return Number.NaN;
  }
  if (
    !isPositiveFinite(input.arrivalMidPrice) ||
    !isPositiveFinite(input.fillPrice) ||
    !Number.isFinite(input.feeBps) ||
    input.feeBps < 0
  ) {
    return Number.NaN;
  }
  if (input.intendedSide === 1) {
    if (!isPositiveFinite(input.exitBidFuture)) {
      return Number.NaN;
    }
    return ((input.exitBidFuture - input.fillPrice) / input.arrivalMidPrice) * 1e4 - input.feeBps;
  }
  if (!isPositiveFinite(input.exitAskFuture)) {
    return Number.NaN;
  }
  return ((input.fillPrice - input.exitAskFuture) / input.arrivalMidPrice) * 1e4 - input.feeBps;
}

/**
 * Implementation Shortfall Total (Perold 1988, incluyendo coste de oportunidad / missed-trade bias):
 *  - `executed === true`: `intendedSide * ((refTerminalPrice - fillPrice) / arrivalMid) * 1e4 - feeBps`
 *  - `executed === false` (`ABSTENTION` / no confirmada): rendimiento realizado `= 0`
 *    (de modo que `Delta IS = isPolicy - isBaseline` premia evitar movimientos adversos y
 *    penaliza exactamente perder rallies favorables).
 */
export function computeImplementationShortfallTotalBps(
  input: ImplementationShortfallTotalInput,
): number {
  if (input.intendedSide !== 1 && input.intendedSide !== -1) {
    return Number.NaN;
  }
  if (
    !isPositiveFinite(input.arrivalMidPrice) ||
    !isPositiveFinite(input.refTerminalPrice) ||
    !Number.isFinite(input.feeBps) ||
    input.feeBps < 0
  ) {
    return Number.NaN;
  }
  if (!input.executed) {
    return 0;
  }
  if (input.fillPrice === null || !isPositiveFinite(input.fillPrice)) {
    return Number.NaN;
  }
  return (
    input.intendedSide * ((input.refTerminalPrice - input.fillPrice) / input.arrivalMidPrice) * 1e4 -
    input.feeBps
  );
}

/**
 * Mejora pareada en bps: `Delta IS = isPolicyBps - isBaselineBps`.
 */
export function computeDeltaIsImprovementBps(
  policyIsTotalBps: number,
  baselineIsTotalBps: number,
): number {
  if (!Number.isFinite(policyIsTotalBps) || !Number.isFinite(baselineIsTotalBps)) {
    return Number.NaN;
  }
  return policyIsTotalBps - baselineIsTotalBps;
}

/**
 * Calcula `Delta IS` entre dos registros `ExecutionMarkout` del mismo `eventId`,
 * exigiendo separación estricta de `executionMode` (`PAPER_SIMULATED` vs `LIVE_BROKER_FILL`).
 */
export function computePairedPolicyDeltaIsBps(
  policyMarkout: ExecutionMarkout,
  baselineMarkout: ExecutionMarkout,
): PairedDeltaIsResult {
  if (policyMarkout.executionMode !== baselineMarkout.executionMode) {
    return {
      deltaIsBps: Number.NaN,
      valid: false,
      reasonCode: 'MIXED_EXECUTION_MODES',
    };
  }
  if (
    policyMarkout.eventId !== baselineMarkout.eventId ||
    policyMarkout.implementationShortfallTotalBps === null ||
    baselineMarkout.implementationShortfallTotalBps === null
  ) {
    return {
      deltaIsBps: Number.NaN,
      valid: false,
      reasonCode: 'INSUFFICIENT_EFFECTIVE_SAMPLE',
    };
  }
  const delta = computeDeltaIsImprovementBps(
    policyMarkout.implementationShortfallTotalBps,
    baselineMarkout.implementationShortfallTotalBps,
  );
  if (!Number.isFinite(delta)) {
    return {
      deltaIsBps: Number.NaN,
      valid: false,
      reasonCode: 'INSUFFICIENT_EFFECTIVE_SAMPLE',
    };
  }
  return {
    deltaIsBps: delta,
    valid: true,
    reasonCode: 'OK',
  };
}

/**
 * Construye un registro `ExecutionMarkout` (frontera DTO con `null`, gobernanza `EXPERIMENT_ONLY`).
 */
export function buildExecutionMarkout(input: BuildExecutionMarkoutInput): ExecutionMarkout {
  const waitTimeMs =
    input.executed &&
    input.fillUtcMs !== null &&
    Number.isFinite(input.fillUtcMs) &&
    Number.isFinite(input.decisionUtcMs)
      ? Math.max(0, input.fillUtcMs - input.decisionUtcMs)
      : null;

  const infoMap: Record<MarkoutHorizon, number | null> = {
    '1m': null,
    '5m': null,
    '30m': null,
    EOD: null,
    '2d': null,
  };
  const execMap: Record<MarkoutHorizon, number | null> = {
    '1m': null,
    '5m': null,
    '30m': null,
    EOD: null,
    '2d': null,
  };

  for (const h of MARKOUT_HORIZONS) {
    const hq = input.horizonQuotes?.[h];
    if (hq !== undefined) {
      infoMap[h] = toDtoNullable(
        computeMarkoutInfoBps(input.intendedSide, input.arrivalMidPrice, hq.midFuture, input.executed),
      );
      execMap[h] = toDtoNullable(
        computeMarkoutExecBps({
          intendedSide: input.intendedSide,
          executed: input.executed,
          arrivalMidPrice: input.arrivalMidPrice,
          fillPrice: input.fillPrice ?? Number.NaN,
          exitBidFuture: hq.exitBidFuture,
          exitAskFuture: hq.exitAskFuture,
          feeBps: input.feeBps,
        }),
      );
    }
  }

  const isTotal = computeImplementationShortfallTotalBps({
    intendedSide: input.intendedSide,
    executed: input.executed,
    arrivalMidPrice: input.arrivalMidPrice,
    fillPrice: input.fillPrice,
    refTerminalPrice: input.refTerminalPrice,
    feeBps: input.feeBps,
  });

  return {
    eventId: input.eventId,
    policy: input.policy,
    executionMode: input.executionMode,
    executed: input.executed,
    decisionUtcMs: input.decisionUtcMs,
    fillUtcMs: input.executed && input.fillUtcMs !== null ? toDtoNullable(input.fillUtcMs) : null,
    waitTimeMs: waitTimeMs !== null ? toDtoNullable(waitTimeMs) : null,
    arrivalMidPrice: toDtoNullable(input.arrivalMidPrice),
    fillPrice: input.executed && input.fillPrice !== null ? toDtoNullable(input.fillPrice) : null,
    feeBps: Number.isFinite(input.feeBps) && input.feeBps >= 0 ? input.feeBps : Number.NaN,
    markoutInfoBps: infoMap,
    markoutExecBps: execMap,
    implementationShortfallTotalBps: toDtoNullable(isTotal),
    regimeTag: 'EXPERIMENT_ONLY',
    executionAuthorized: false,
  };
}

/**
 * Radio de secuencia de confianza anytime-valid de mezcla normal (Howard et al. 2021):
 *  - `rho = max(1, nTarget / (2 * ln(1 / alpha)))`
 *  - `radiusBps = sigmaBps * sqrt(((nEff + rho) / nEff^2) * ln((nEff + rho) / (rho * alpha^2)))`
 * Ante entradas inválidas (`nEff < 2`, `sigmaBps <= 0`, `alpha <= 0`, `alpha >= 1`, `nTarget <= 0`) -> `NaN`.
 */
export function computeAnytimeValidNormalMixRadius(
  nEff: number,
  sigmaBps: number,
  alpha = DEFAULT_ANYTIME_ALPHA,
  nTarget = DEFAULT_ANYTIME_N_TARGET,
): number {
  if (
    !Number.isFinite(nEff) ||
    nEff < 2 ||
    !isPositiveFinite(sigmaBps) ||
    !Number.isFinite(alpha) ||
    alpha <= 0 ||
    alpha >= 1 ||
    !isPositiveFinite(nTarget)
  ) {
    return Number.NaN;
  }

  const rho = Math.max(1.0, nTarget / (2.0 * Math.log(1.0 / alpha)));
  const factor = (nEff + rho) / (nEff * nEff);
  const logTerm = Math.log((nEff + rho) / (rho * alpha * alpha));
  if (!Number.isFinite(factor) || !Number.isFinite(logTerm) || logTerm < 0) {
    return Number.NaN;
  }
  return sigmaBps * Math.sqrt(factor * logTerm);
}

function invalidAnytimeEvaluation(
  nEff: number,
  meanDeltaIsBps: number,
  sigmaBps: number,
  alpha: number,
  nTarget: number,
  mdeTargetBps: number,
  status: MetricStatus,
  reasonCodes: readonly ReasonCode[],
): AnytimeValidEvaluation {
  return {
    nEff,
    meanDeltaIsBps,
    sigmaBps,
    alpha,
    nTarget,
    radiusBps: Number.NaN,
    ciLowerBps: Number.NaN,
    ciUpperBps: Number.NaN,
    mdeTargetBps,
    statisticallySupported: false,
    status,
    reasonCodes: dedupeReasonCodes(reasonCodes),
    regimeTag: 'EXPERIMENT_ONLY',
    executionAuthorized: false,
  };
}

/**
 * Evalúa si la mejora media `meanDeltaIsBps` supera `mdeTargetBps` bajo una secuencia de
 * confianza anytime-valid de mezcla normal (Howard et al. 2021).
 */
export function evaluateAnytimeValidImprovement(
  input: AnytimeValidImprovementInput,
): AnytimeValidEvaluation {
  const alpha = input.alpha ?? DEFAULT_ANYTIME_ALPHA;
  const nTarget = input.nTarget ?? DEFAULT_ANYTIME_N_TARGET;
  const mdeTargetBps = input.mdeTargetBps ?? 0;

  if (input.executionModes !== undefined && input.executionModes.length > 0) {
    const distinctModes = new Set<ExecutionMode>(input.executionModes);
    if (distinctModes.size > 1) {
      return invalidAnytimeEvaluation(
        input.nEff,
        Number.NaN,
        Number.NaN,
        alpha,
        nTarget,
        mdeTargetBps,
        'INVALID',
        ['MIXED_EXECUTION_MODES'],
      );
    }
  }

  const radiusBps = computeAnytimeValidNormalMixRadius(input.nEff, input.sigmaBps, alpha, nTarget);
  if (
    !Number.isFinite(radiusBps) ||
    !Number.isFinite(input.meanDeltaIsBps) ||
    !Number.isFinite(mdeTargetBps)
  ) {
    const insufficientSample = !Number.isFinite(input.nEff) || input.nEff < 2;
    return invalidAnytimeEvaluation(
      input.nEff,
      input.meanDeltaIsBps,
      input.sigmaBps,
      alpha,
      nTarget,
      mdeTargetBps,
      insufficientSample ? 'ABSTAIN' : 'INVALID',
      [insufficientSample ? 'INSUFFICIENT_EFFECTIVE_SAMPLE' : 'FEED_NOT_HEALTHY'],
    );
  }

  const ciLowerBps = input.meanDeltaIsBps - radiusBps;
  const ciUpperBps = input.meanDeltaIsBps + radiusBps;
  const statisticallySupported = Number.isFinite(ciLowerBps) && ciLowerBps > mdeTargetBps;

  return {
    nEff: input.nEff,
    meanDeltaIsBps: input.meanDeltaIsBps,
    sigmaBps: input.sigmaBps,
    alpha,
    nTarget,
    radiusBps,
    ciLowerBps,
    ciUpperBps,
    mdeTargetBps,
    statisticallySupported,
    status: 'VALID',
    reasonCodes: statisticallySupported ? ['OK'] : ['MDE_NOT_EXCEEDED'],
    regimeTag: 'EXPERIMENT_ONLY',
    executionAuthorized: false,
  };
}

function summarizePairedDeltas(deltas: readonly number[]): {
  readonly nEff: number;
  readonly mean: number;
  readonly sigma: number;
} {
  const nEff = deltas.length;
  if (nEff < 2) {
    return {
      nEff,
      mean: nEff === 1 ? (deltas[0] ?? Number.NaN) : Number.NaN,
      sigma: Number.NaN,
    };
  }
  const mean = deltas.reduce((acc, v) => acc + v, 0) / nEff;
  const ss = deltas.reduce((acc, v) => {
    const d = v - mean;
    return acc + d * d;
  }, 0);
  const sigma = Math.sqrt(ss / (nEff - 1));
  return { nEff, mean, sigma };
}

/**
 * Contrasta una política candidata (e.g. `MICRO_CONFIRMED`) contra `BASELINE_TOUCH` y
 * `TIME_MATCHED_CONTROL` bajo secuencias anytime-valid, rechazando mezclar `PAPER_SIMULATED`
 * con `LIVE_BROKER_FILL`.
 */
export function evaluatePolicyVsControls(
  input: EvaluatePolicyVsControlsInput,
): PolicyVsControlsEvaluation {
  const alpha = input.alpha ?? DEFAULT_ANYTIME_ALPHA;
  const nTarget = input.nTarget ?? DEFAULT_ANYTIME_N_TARGET;
  const mdeTargetBps = input.mdeTargetBps ?? 0;

  const modes = new Set<ExecutionMode>(input.markouts.map((m) => m.executionMode));
  if (modes.size > 1) {
    const rejected = invalidAnytimeEvaluation(
      0,
      Number.NaN,
      Number.NaN,
      alpha,
      nTarget,
      mdeTargetBps,
      'INVALID',
      ['MIXED_EXECUTION_MODES'],
    );
    return {
      candidatePolicy: input.candidatePolicy,
      executionMode: null,
      pairedBaselineCount: 0,
      pairedTimeControlCount: 0,
      vsBaseline: rejected,
      vsTimeMatchedControl: rejected,
      statisticallySupported: false,
      status: 'INVALID',
      reasonCodes: ['MIXED_EXECUTION_MODES'],
      regimeTag: 'EXPERIMENT_ONLY',
      executionAuthorized: false,
    };
  }

  const executionMode = modes.size === 1 ? ([...modes][0] ?? null) : null;
  const byEvent = new Map<string, Partial<Record<ExecutionPolicy, ExecutionMarkout>>>();
  for (const m of input.markouts) {
    const existing = byEvent.get(m.eventId) ?? {};
    existing[m.policy] = m;
    byEvent.set(m.eventId, existing);
  }

  const deltasBaseline: number[] = [];
  const deltasTimeCtrl: number[] = [];

  for (const bucket of byEvent.values()) {
    const cand = bucket[input.candidatePolicy];
    if (cand === undefined) {
      continue;
    }
    const base = bucket.BASELINE_TOUCH;
    if (base !== undefined) {
      const pair = computePairedPolicyDeltaIsBps(cand, base);
      if (pair.valid) {
        deltasBaseline.push(pair.deltaIsBps);
      }
    }
    const ctrl = bucket.TIME_MATCHED_CONTROL;
    if (ctrl !== undefined) {
      const pair = computePairedPolicyDeltaIsBps(cand, ctrl);
      if (pair.valid) {
        deltasTimeCtrl.push(pair.deltaIsBps);
      }
    }
  }

  const baseStats = summarizePairedDeltas(deltasBaseline);
  const ctrlStats = summarizePairedDeltas(deltasTimeCtrl);

  const vsBaseline = evaluateAnytimeValidImprovement({
    nEff: baseStats.nEff,
    meanDeltaIsBps: baseStats.mean,
    sigmaBps: baseStats.sigma,
    alpha,
    nTarget,
    mdeTargetBps,
  });

  const vsTimeMatchedControl = evaluateAnytimeValidImprovement({
    nEff: ctrlStats.nEff,
    meanDeltaIsBps: ctrlStats.mean,
    sigmaBps: ctrlStats.sigma,
    alpha,
    nTarget,
    mdeTargetBps: 0,
  });

  const reasons: ReasonCode[] = [];
  if (vsBaseline.status !== 'VALID') {
    reasons.push(...vsBaseline.reasonCodes);
  } else if (!vsBaseline.statisticallySupported) {
    reasons.push('MDE_NOT_EXCEEDED');
  }
  if (vsTimeMatchedControl.status !== 'VALID') {
    reasons.push(...vsTimeMatchedControl.reasonCodes);
  } else if (!vsTimeMatchedControl.statisticallySupported) {
    reasons.push('CONTROL_NOT_BEATEN');
  }

  const statisticallySupported =
    vsBaseline.statisticallySupported && vsTimeMatchedControl.statisticallySupported;
  let status: MetricStatus = 'VALID';
  if (vsBaseline.status === 'INVALID' || vsTimeMatchedControl.status === 'INVALID') {
    status = 'INVALID';
  } else if (vsBaseline.status === 'ABSTAIN' || vsTimeMatchedControl.status === 'ABSTAIN') {
    status = 'ABSTAIN';
  }
  if (reasons.length === 0) {
    reasons.push('OK');
  }

  return {
    candidatePolicy: input.candidatePolicy,
    executionMode,
    pairedBaselineCount: deltasBaseline.length,
    pairedTimeControlCount: deltasTimeCtrl.length,
    vsBaseline,
    vsTimeMatchedControl,
    statisticallySupported,
    status,
    reasonCodes: dedupeReasonCodes(reasons),
    regimeTag: 'EXPERIMENT_ONLY',
    executionAuthorized: false,
  };
}

/**
 * Adaptador DTO para `AnytimeValidEvaluation` (única frontera `NaN -> null`).
 */
export function toAnytimeValidEvaluationDto(
  evaluation: AnytimeValidEvaluation,
): AnytimeValidEvaluationDto {
  return {
    nEff: evaluation.nEff,
    meanDeltaIsBps: toDtoNullable(evaluation.meanDeltaIsBps),
    sigmaBps: toDtoNullable(evaluation.sigmaBps),
    alpha: toDtoNullable(evaluation.alpha),
    nTarget: toDtoNullable(evaluation.nTarget),
    radiusBps: toDtoNullable(evaluation.radiusBps),
    ciLowerBps: toDtoNullable(evaluation.ciLowerBps),
    ciUpperBps: toDtoNullable(evaluation.ciUpperBps),
    mdeTargetBps: toDtoNullable(evaluation.mdeTargetBps),
    statisticallySupported: evaluation.statisticallySupported,
    status: evaluation.status,
    reasonCodes: evaluation.reasonCodes,
    regimeTag: 'EXPERIMENT_ONLY',
    executionAuthorized: false,
  };
}
