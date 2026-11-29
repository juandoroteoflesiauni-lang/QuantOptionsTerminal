/**
 * Pieza F2-2 — Econometría Bimonetaria Leave-One-Out (CCL/Basis) y Descomposición de Zonas.
 *
 * Funciones puras, deterministas, invariantes al orden de entrada, sin red ni reloj oculto.
 */

import {
  toDtoNullable,
  type BimonetaryLogVarianceDecomposition,
  type BimonetarySimpleReturnDecomposition,
  type BimonetaryZoneDecomposition,
  type BimonetaryZoneDecompositionDto,
  type BimonetaryZoneRetentionReason,
  type CclBasketPairInput,
  type CclBenchmarkDto,
  type CclBenchmarkSnapshot,
  type CclBenchmarkStatus,
  type CclReasonCode,
} from './types.js';

export const DEFAULT_CCL_MAX_SYNC_LAG_MS = 15_000;
export const DEFAULT_CCL_MAX_COMBINED_SPREAD_BPS = 150;
export const DEFAULT_CCL_OUTLIER_SIGMA_MULTIPLIER = 3.0;
export const MAD_TO_SIGMA_SCALE = 1.4826;
export const LOG_BASIS_PERSISTENCE_RHO1_THRESHOLD = 0.5;
export const LOG_BASIS_PERSISTENCE_HALFLIFE_THRESHOLD = 2.0;

export interface EvaluateLooCclBenchmarkOptions {
  readonly asOfUtcMs: number;
  readonly targetSymbol: string | null;
  readonly maxSyncLagMs?: number;
  readonly maxCombinedSpreadBps?: number;
  readonly maxWeightShare?: number | null;
  readonly outlierSigmaMultiplier?: number;
}

export interface DecomposeProjectedArsZoneInput {
  readonly zoneUsdAtCreation: number;
  readonly zoneUsdCurrent?: number;
  readonly cclAtCreation: number;
  readonly cclCurrent: number;
  readonly basisAtCreation: number;
  readonly basisCurrent: number;
  readonly conversionRatio?: number;
  readonly hasLiquidArsOptionsMarket?: boolean;
  readonly logBasisLag1Autocorr?: number;
  readonly logBasisHalfLifeSessions?: number;
  readonly hasAdr?: boolean;
}

interface EvaluatedPair {
  readonly symbol: string;
  readonly cclMid: number;
  readonly cclExecBuyUsd: number;
  readonly cclExecSellUsd: number;
  readonly weight: number;
  readonly syncLagMs: number;
}

function dedupeReasons<T extends string>(codes: readonly T[]): readonly T[] {
  const unique: T[] = [];
  for (const code of codes) {
    if (!unique.includes(code)) {
      unique.push(code);
    }
  }
  return unique;
}

function isPositiveFinite(x: number): boolean {
  return Number.isFinite(x) && x > 0;
}

/**
 * Mediana no ponderada exacta (invariante al orden de entrada; no muta `values`).
 */
export function computeUnweightedMedian(values: readonly number[]): number {
  if (values.length === 0) {
    return Number.NaN;
  }
  for (const v of values) {
    if (!Number.isFinite(v)) {
      return Number.NaN;
    }
  }
  const sorted = [...values].sort((a, b) => a - b);
  const midIdx = Math.floor(sorted.length / 2);
  const upper = sorted[midIdx];
  if (upper === undefined) {
    return Number.NaN;
  }
  if (sorted.length % 2 === 1) {
    return upper;
  }
  const lower = sorted[midIdx - 1];
  if (lower === undefined) {
    return Number.NaN;
  }
  return 0.5 * (lower + upper);
}

/**
 * MAD = median(|x_j - median(x)|).
 */
export function computeMad(values: readonly number[]): number {
  const med = computeUnweightedMedian(values);
  if (!Number.isFinite(med)) {
    return Number.NaN;
  }
  const absDevs = values.map((v) => Math.abs(v - med));
  return computeUnweightedMedian(absDevs);
}

/**
 * Aplica redistribución iterativa de pesos para respetar `w_i <= maxWeightShare` manteniendo sum(w) = 1.
 * Devuelve `null` si `maxWeightShare` es inválido o geométricamente infactible (`n * maxWeightShare < 1`).
 */
export function capNormalizedWeights(
  rawWeights: readonly number[],
  maxWeightShare: number | null,
): { readonly weights: readonly number[]; readonly capApplied: boolean } | null {
  const n = rawWeights.length;
  if (n === 0) {
    return null;
  }
  let totalRaw = 0;
  for (const w of rawWeights) {
    if (!isPositiveFinite(w)) {
      return null;
    }
    totalRaw += w;
  }
  if (!isPositiveFinite(totalRaw)) {
    return null;
  }

  const baseNormalized = rawWeights.map((w) => w / totalRaw);
  if (maxWeightShare === null) {
    return { weights: baseNormalized, capApplied: false };
  }
  if (!Number.isFinite(maxWeightShare) || maxWeightShare <= 0 || maxWeightShare > 1) {
    return null;
  }
  if (n * maxWeightShare < 1 - 1e-12) {
    return null;
  }

  const pinned = new Array<boolean>(n).fill(false);
  const current = [...baseNormalized];
  let capApplied = false;

  for (let iter = 0; iter < n; iter += 1) {
    let newlyPinned = false;
    for (let i = 0; i < n; i += 1) {
      const wi = current[i];
      if (!pinned[i] && wi !== undefined && wi > maxWeightShare + 1e-15) {
        pinned[i] = true;
        current[i] = maxWeightShare;
        newlyPinned = true;
        capApplied = true;
      }
    }
    if (!newlyPinned) {
      break;
    }

    let pinnedCount = 0;
    let freeRawSum = 0;
    for (let i = 0; i < n; i += 1) {
      if (pinned[i]) {
        pinnedCount += 1;
      } else {
        freeRawSum += rawWeights[i] ?? 0;
      }
    }
    const remainingMass = Math.max(0, 1 - pinnedCount * maxWeightShare);
    if (freeRawSum <= 0) {
      break;
    }
    for (let i = 0; i < n; i += 1) {
      if (!pinned[i]) {
        current[i] = ((rawWeights[i] ?? 0) / freeRawSum) * remainingMass;
      }
    }
  }

  return { weights: current, capApplied };
}

/**
 * Mediana ponderada exacta (primer valor donde el peso acumulado normalizado >= 0.5).
 * Determinista e invariante al orden de entrada (desempate por `symbol`).
 */
export function computeWeightedMedian(
  entries: readonly { readonly value: number; readonly weight: number; readonly key: string }[],
): number {
  if (entries.length === 0) {
    return Number.NaN;
  }
  let weightSum = 0;
  for (const e of entries) {
    if (!Number.isFinite(e.value) || !isPositiveFinite(e.weight)) {
      return Number.NaN;
    }
    weightSum += e.weight;
  }
  if (!isPositiveFinite(weightSum)) {
    return Number.NaN;
  }

  const sorted = [...entries].sort((a, b) => {
    if (a.value !== b.value) {
      return a.value - b.value;
    }
    return a.key.localeCompare(b.key);
  });

  let cumWeight = 0;
  for (const item of sorted) {
    cumWeight += item.weight / weightSum;
    if (cumWeight >= 0.5 - 1e-15) {
      return item.value;
    }
  }
  const last = sorted[sorted.length - 1];
  return last !== undefined ? last.value : Number.NaN;
}

function evaluateSinglePairHygiene(
  pair: CclBasketPairInput,
  maxSyncLagMs: number,
  maxCombinedSpreadBps: number,
): EvaluatedPair | null {
  if (!pair.feedHealthy || pair.isExCorporateAction) {
    return null;
  }
  if (!Number.isFinite(pair.syncLagMs) || pair.syncLagMs < 0 || pair.syncLagMs > maxSyncLagMs) {
    return null;
  }
  if (
    !isPositiveFinite(pair.priceArsMid) ||
    !isPositiveFinite(pair.priceUsdMid) ||
    !isPositiveFinite(pair.conversionRatio) ||
    !isPositiveFinite(pair.weight)
  ) {
    return null;
  }
  if (
    !isPositiveFinite(pair.priceArsBid) ||
    !isPositiveFinite(pair.priceArsAsk) ||
    !isPositiveFinite(pair.priceUsdBid) ||
    !isPositiveFinite(pair.priceUsdAsk)
  ) {
    return null;
  }
  if (pair.priceArsBid >= pair.priceArsAsk || pair.priceUsdBid >= pair.priceUsdAsk) {
    return null;
  }

  const spreadArsBps = ((pair.priceArsAsk - pair.priceArsBid) / pair.priceArsMid) * 1e4;
  const spreadUsdBps = ((pair.priceUsdAsk - pair.priceUsdBid) / pair.priceUsdMid) * 1e4;
  if (!Number.isFinite(spreadArsBps) || !Number.isFinite(spreadUsdBps)) {
    return null;
  }
  if (spreadArsBps + spreadUsdBps > maxCombinedSpreadBps + 1e-12) {
    return null;
  }

  const cclMid = (pair.priceArsMid * pair.conversionRatio) / pair.priceUsdMid;
  const cclExecBuyUsd = (pair.priceArsAsk * pair.conversionRatio) / pair.priceUsdBid;
  const cclExecSellUsd = (pair.priceArsBid * pair.conversionRatio) / pair.priceUsdAsk;

  if (!isPositiveFinite(cclMid) || !isPositiveFinite(cclExecBuyUsd) || !isPositiveFinite(cclExecSellUsd)) {
    return null;
  }

  return {
    symbol: pair.symbol,
    cclMid,
    cclExecBuyUsd,
    cclExecSellUsd,
    weight: pair.weight,
    syncLagMs: pair.syncLagMs,
  };
}

function invalidCclSnapshot(
  asOfUtcMs: number,
  targetSymbolExcluded: string | null,
  basketSizeEligible: number,
  basketSizeValid: number,
  reasonCodes: readonly CclReasonCode[],
): CclBenchmarkSnapshot {
  return {
    asOfUtcMs,
    targetSymbolExcluded,
    basketSizeEligible,
    basketSizeValid,
    status: 'INVALID',
    weightedMedianCclMid: Number.NaN,
    cclExecutableBuyUsd: Number.NaN,
    cclExecutableSellUsd: Number.NaN,
    madArs: Number.NaN,
    robustSigmaArs: Number.NaN,
    maxPairSyncLagMs: Number.NaN,
    outlierSymbolsExcluded: [],
    targetImpliedCcl: Number.NaN,
    targetLogBasisBps: Number.NaN,
    targetIsOutlier: false,
    reasonCodes: dedupeReasons(reasonCodes),
  };
}

/**
 * Evalúa el benchmark CCL Leave-One-Out (LOO) por mediana ponderada, cotas ejecutables,
 * banda robusta MAD y log-basis del activo objetivo.
 */
export function evaluateLooCclBenchmark(
  pairs: readonly CclBasketPairInput[],
  options: EvaluateLooCclBenchmarkOptions,
): CclBenchmarkSnapshot {
  const maxSyncLagMs = options.maxSyncLagMs ?? DEFAULT_CCL_MAX_SYNC_LAG_MS;
  const maxCombinedSpreadBps =
    options.maxCombinedSpreadBps ?? DEFAULT_CCL_MAX_COMBINED_SPREAD_BPS;
  const maxWeightShare = options.maxWeightShare ?? null;
  const outlierSigmaMultiplier =
    options.outlierSigmaMultiplier ?? DEFAULT_CCL_OUTLIER_SIGMA_MULTIPLIER;
  const targetSymbol = options.targetSymbol;

  if (
    !Number.isFinite(options.asOfUtcMs) ||
    !Number.isFinite(maxSyncLagMs) ||
    maxSyncLagMs < 0 ||
    !Number.isFinite(maxCombinedSpreadBps) ||
    maxCombinedSpreadBps < 0 ||
    !Number.isFinite(outlierSigmaMultiplier) ||
    outlierSigmaMultiplier <= 0
  ) {
    return invalidCclSnapshot(options.asOfUtcMs, targetSymbol, 0, 0, [
      'INSUFFICIENT_CCL_BASKET_COVERAGE',
    ]);
  }

  // Orden determinista por símbolo antes de filtrar (invarianza al orden de entrada)
  const benchmarkCandidates = pairs.filter((p) =>
    targetSymbol === null ? true : p.symbol !== targetSymbol,
  );
  const basketSizeEligible = benchmarkCandidates.length;

  const validPairs: EvaluatedPair[] = [];
  for (const pair of benchmarkCandidates) {
    const evaluated = evaluateSinglePairHygiene(pair, maxSyncLagMs, maxCombinedSpreadBps);
    if (evaluated !== null) {
      validPairs.push(evaluated);
    }
  }
  validPairs.sort((a, b) => a.symbol.localeCompare(b.symbol));

  const basketSizeValid = validPairs.length;

  if (basketSizeValid < 3) {
    const reasons: CclReasonCode[] = ['INSUFFICIENT_CCL_BASKET_COVERAGE'];
    if (basketSizeValid === 0) {
      reasons.push('ALL_PAIRS_FILTERED_OUT');
    }
    return invalidCclSnapshot(
      options.asOfUtcMs,
      targetSymbol,
      basketSizeEligible,
      basketSizeValid,
      reasons,
    );
  }

  const capped = capNormalizedWeights(
    validPairs.map((p) => p.weight),
    maxWeightShare,
  );
  if (capped === null) {
    return invalidCclSnapshot(
      options.asOfUtcMs,
      targetSymbol,
      basketSizeEligible,
      basketSizeValid,
      ['INVALID_WEIGHT_CAP'],
    );
  }

  const weightedMidEntries = validPairs.map((p, idx) => ({
    value: p.cclMid,
    weight: capped.weights[idx] ?? 0,
    key: p.symbol,
  }));
  const weightedBuyEntries = validPairs.map((p, idx) => ({
    value: p.cclExecBuyUsd,
    weight: capped.weights[idx] ?? 0,
    key: p.symbol,
  }));
  const weightedSellEntries = validPairs.map((p, idx) => ({
    value: p.cclExecSellUsd,
    weight: capped.weights[idx] ?? 0,
    key: p.symbol,
  }));

  const weightedMedianCclMid = computeWeightedMedian(weightedMidEntries);
  const cclExecutableBuyUsd = computeWeightedMedian(weightedBuyEntries);
  const cclExecutableSellUsd = computeWeightedMedian(weightedSellEntries);

  const cclMids = validPairs.map((p) => p.cclMid);
  const madArs = computeMad(cclMids);
  const robustSigmaArs = MAD_TO_SIGMA_SCALE * madArs;
  const maxPairSyncLagMs = validPairs.reduce((acc, p) => Math.max(acc, p.syncLagMs), 0);

  const outlierThreshold = outlierSigmaMultiplier * robustSigmaArs;
  const outlierSymbolsExcluded: string[] = [];
  if (Number.isFinite(outlierThreshold) && outlierThreshold > 0) {
    for (const p of validPairs) {
      if (Math.abs(p.cclMid - weightedMedianCclMid) > outlierThreshold) {
        outlierSymbolsExcluded.push(p.symbol);
      }
    }
    outlierSymbolsExcluded.sort((a, b) => a.localeCompare(b));
  }

  let targetImpliedCcl = Number.NaN;
  let targetLogBasisBps = Number.NaN;
  let targetIsOutlier = false;
  const reasons: CclReasonCode[] = [];

  if (targetSymbol !== null) {
    const targetPair = pairs.find((p) => p.symbol === targetSymbol);
    if (
      targetPair !== undefined &&
      targetPair.feedHealthy &&
      !targetPair.isExCorporateAction &&
      isPositiveFinite(targetPair.priceArsMid) &&
      isPositiveFinite(targetPair.priceUsdMid) &&
      isPositiveFinite(targetPair.conversionRatio)
    ) {
      targetImpliedCcl =
        (targetPair.priceArsMid * targetPair.conversionRatio) / targetPair.priceUsdMid;
      targetLogBasisBps = Math.log(targetImpliedCcl / weightedMedianCclMid) * 1e4;
      targetIsOutlier =
        Number.isFinite(outlierThreshold) &&
        outlierThreshold > 0 &&
        Math.abs(targetImpliedCcl - weightedMedianCclMid) > outlierThreshold;
      if (targetIsOutlier) {
        reasons.push('TARGET_OUTLIER_DETECTED');
      }
    } else {
      reasons.push('TARGET_PAIR_MISSING_OR_INVALID');
    }
  }

  const status: CclBenchmarkStatus = basketSizeValid >= 4 ? 'VALID' : 'DEGRADED';
  if (status === 'DEGRADED') {
    reasons.push('INSUFFICIENT_CCL_BASKET_COVERAGE');
  }
  if (capped.capApplied) {
    reasons.push('CONCENTRATION_CAP_APPLIED');
  }
  if (reasons.length === 0) {
    reasons.push('OK');
  }

  return {
    asOfUtcMs: options.asOfUtcMs,
    targetSymbolExcluded: targetSymbol,
    basketSizeEligible,
    basketSizeValid,
    status,
    weightedMedianCclMid,
    cclExecutableBuyUsd,
    cclExecutableSellUsd,
    madArs,
    robustSigmaArs,
    maxPairSyncLagMs,
    outlierSymbolsExcluded,
    targetImpliedCcl,
    targetLogBasisBps,
    targetIsOutlier,
    reasonCodes: dedupeReasons(reasons),
  };
}

/**
 * Descompone el retorno simple bimonetario `(1 + rUsd)(1 + rCcl)(1 + rBasis) - 1`
 * separando la aproximación lineal del error exacto por términos cruzados.
 */
export function decomposeBimonetarySimpleReturn(
  rUsd: number,
  rCcl: number,
  rBasis: number,
): BimonetarySimpleReturnDecomposition {
  if (!Number.isFinite(rUsd) || !Number.isFinite(rCcl) || !Number.isFinite(rBasis)) {
    return {
      rUsd: Number.NaN,
      rCcl: Number.NaN,
      rBasis: Number.NaN,
      exactReturn: Number.NaN,
      linearApproximation: Number.NaN,
      crossTermsError: Number.NaN,
      crossTermsErrorBps: Number.NaN,
    };
  }
  const linearApproximation = rUsd + rCcl + rBasis;
  const crossTermsError =
    rUsd * rCcl + rUsd * rBasis + rCcl * rBasis + rUsd * rCcl * rBasis;
  const exactReturn = (1 + rUsd) * (1 + rCcl) * (1 + rBasis) - 1;
  return {
    rUsd,
    rCcl,
    rBasis,
    exactReturn,
    linearApproximation,
    crossTermsError,
    crossTermsErrorBps: crossTermsError * 1e4,
  };
}

/**
 * Calcula la varianza logarítmica bimonetaria exacta con los 3 términos de covarianza,
 * la varianza ingenua sin covarianzas y la sobrestimación porcentual al omitir covarianzas.
 */
export function computeBimonetaryLogVariance(
  sigmaUsd: number,
  sigmaCcl: number,
  sigmaBasis: number,
  rhoUsdCcl: number,
  rhoUsdBasis: number,
  rhoCclBasis: number,
): BimonetaryLogVarianceDecomposition {
  const nanOut: BimonetaryLogVarianceDecomposition = {
    exactVariance: Number.NaN,
    naiveVariance: Number.NaN,
    exactSigma: Number.NaN,
    naiveSigma: Number.NaN,
    covUsdCcl: Number.NaN,
    covUsdBasis: Number.NaN,
    covCclBasis: Number.NaN,
    varianceOverestimationPct: Number.NaN,
    sigmaOverestimationPct: Number.NaN,
  };

  if (
    !Number.isFinite(sigmaUsd) ||
    !Number.isFinite(sigmaCcl) ||
    !Number.isFinite(sigmaBasis) ||
    !Number.isFinite(rhoUsdCcl) ||
    !Number.isFinite(rhoUsdBasis) ||
    !Number.isFinite(rhoCclBasis)
  ) {
    return nanOut;
  }
  if (
    sigmaUsd < 0 ||
    sigmaCcl < 0 ||
    sigmaBasis < 0 ||
    Math.abs(rhoUsdCcl) > 1 ||
    Math.abs(rhoUsdBasis) > 1 ||
    Math.abs(rhoCclBasis) > 1
  ) {
    return nanOut;
  }

  // Verificación de matriz de correlación semidefinida positiva (det(R) >= 0)
  const corrDet =
    1 +
    2 * rhoUsdCcl * rhoUsdBasis * rhoCclBasis -
    rhoUsdCcl * rhoUsdCcl -
    rhoUsdBasis * rhoUsdBasis -
    rhoCclBasis * rhoCclBasis;
  if (corrDet < -1e-12) {
    return nanOut;
  }

  const naiveVariance = sigmaUsd * sigmaUsd + sigmaCcl * sigmaCcl + sigmaBasis * sigmaBasis;
  const covUsdCcl = rhoUsdCcl * sigmaUsd * sigmaCcl;
  const covUsdBasis = rhoUsdBasis * sigmaUsd * sigmaBasis;
  const covCclBasis = rhoCclBasis * sigmaCcl * sigmaBasis;
  const exactVariance = naiveVariance + 2 * (covUsdCcl + covUsdBasis + covCclBasis);
  if (exactVariance < -1e-12) {
    return nanOut;
  }
  const safeExactVar = Math.max(0, exactVariance);
  const exactSigma = Math.sqrt(safeExactVar);
  const naiveSigma = Math.sqrt(naiveVariance);
  const varianceOverestimationPct =
    safeExactVar > 0 ? ((naiveVariance - safeExactVar) / safeExactVar) * 100 : Number.NaN;
  const sigmaOverestimationPct =
    exactSigma > 0 ? ((naiveSigma - exactSigma) / exactSigma) * 100 : Number.NaN;

  return {
    exactVariance: safeExactVar,
    naiveVariance,
    exactSigma,
    naiveSigma,
    covUsdCcl,
    covUsdBasis,
    covCclBasis,
    varianceOverestimationPct,
    sigmaOverestimationPct,
  };
}

/**
 * Descompone la variación de una zona USD proyectada en ARS en contribuciones de USD, CCL, basis
 * y residuo de interacción, evaluando además las 3 reglas de retención de zonas ARS independientes.
 */
export function decomposeProjectedArsZone(
  input: DecomposeProjectedArsZoneInput,
): BimonetaryZoneDecomposition {
  const zoneUsdCurrent = input.zoneUsdCurrent ?? input.zoneUsdAtCreation;
  const conversionRatio = input.conversionRatio ?? 1;

  const retentionReasons: BimonetaryZoneRetentionReason[] = [];
  if (input.hasLiquidArsOptionsMarket === true) {
    retentionReasons.push('LIQUID_ARS_OPTIONS_MARKET');
  }

  const rho1 = input.logBasisLag1Autocorr;
  const impliedHalfLife =
    input.logBasisHalfLifeSessions !== undefined
      ? input.logBasisHalfLifeSessions
      : rho1 !== undefined && Number.isFinite(rho1) && rho1 > 0 && rho1 < 1
        ? -Math.LN2 / Math.log(rho1)
        : Number.NaN;
  if (
    (rho1 !== undefined && Number.isFinite(rho1) && rho1 > LOG_BASIS_PERSISTENCE_RHO1_THRESHOLD) ||
    (Number.isFinite(impliedHalfLife) &&
      impliedHalfLife > LOG_BASIS_PERSISTENCE_HALFLIFE_THRESHOLD)
  ) {
    retentionReasons.push('PERSISTENT_LOG_BASIS');
  }

  if (input.hasAdr === false) {
    retentionReasons.push('NO_ADR_ISSUER');
  }

  const retainIndependentArsZone = retentionReasons.length > 0;

  const validInputs =
    isPositiveFinite(input.zoneUsdAtCreation) &&
    isPositiveFinite(zoneUsdCurrent) &&
    isPositiveFinite(input.cclAtCreation) &&
    isPositiveFinite(input.cclCurrent) &&
    Number.isFinite(input.basisAtCreation) &&
    Number.isFinite(input.basisCurrent) &&
    1 + input.basisAtCreation > 0 &&
    1 + input.basisCurrent > 0 &&
    isPositiveFinite(conversionRatio);

  if (!validInputs) {
    return {
      zoneUsd: Number.NaN,
      cclAtCreation: Number.NaN,
      cclCurrent: Number.NaN,
      basisAtCreation: Number.NaN,
      basisCurrent: Number.NaN,
      projectedZoneArsAtCreation: Number.NaN,
      projectedZoneArsCurrent: Number.NaN,
      deltaArsTotalPct: Number.NaN,
      deltaFromUsdPct: Number.NaN,
      deltaFromCclPct: Number.NaN,
      deltaFromBasisPct: Number.NaN,
      interactionResidualPct: Number.NaN,
      retainIndependentArsZone,
      retentionReasons,
    };
  }

  const projectedZoneArsAtCreation =
    (input.zoneUsdAtCreation / conversionRatio) *
    input.cclAtCreation *
    (1 + input.basisAtCreation);
  const projectedZoneArsCurrent =
    (zoneUsdCurrent / conversionRatio) * input.cclCurrent * (1 + input.basisCurrent);

  const rUsd = zoneUsdCurrent / input.zoneUsdAtCreation - 1;
  const rCcl = input.cclCurrent / input.cclAtCreation - 1;
  const rBasis = (1 + input.basisCurrent) / (1 + input.basisAtCreation) - 1;

  const retDecomp = decomposeBimonetarySimpleReturn(rUsd, rCcl, rBasis);
  const deltaArsTotalPct = retDecomp.exactReturn * 100;
  const deltaFromUsdPct = rUsd * 100;
  const deltaFromCclPct = rCcl * 100;
  const deltaFromBasisPct = rBasis * 100;
  const interactionResidualPct = retDecomp.crossTermsError * 100;

  return {
    zoneUsd: zoneUsdCurrent,
    cclAtCreation: input.cclAtCreation,
    cclCurrent: input.cclCurrent,
    basisAtCreation: input.basisAtCreation,
    basisCurrent: input.basisCurrent,
    projectedZoneArsAtCreation,
    projectedZoneArsCurrent,
    deltaArsTotalPct,
    deltaFromUsdPct,
    deltaFromCclPct,
    deltaFromBasisPct,
    interactionResidualPct,
    retainIndependentArsZone,
    retentionReasons,
  };
}

/**
 * Adaptador DTO para `CclBenchmarkSnapshot` (única frontera `NaN -> null`).
 */
export function toCclBenchmarkDto(snapshot: CclBenchmarkSnapshot): CclBenchmarkDto {
  const isInvalid = snapshot.status === 'INVALID';
  return {
    asOfUtcMs: toDtoNullable(snapshot.asOfUtcMs),
    targetSymbolExcluded: snapshot.targetSymbolExcluded,
    basketSizeEligible: snapshot.basketSizeEligible,
    basketSizeValid: snapshot.basketSizeValid,
    status: snapshot.status,
    weightedMedianCclMid: isInvalid ? null : toDtoNullable(snapshot.weightedMedianCclMid),
    cclExecutableBuyUsd: isInvalid ? null : toDtoNullable(snapshot.cclExecutableBuyUsd),
    cclExecutableSellUsd: isInvalid ? null : toDtoNullable(snapshot.cclExecutableSellUsd),
    madArs: isInvalid ? null : toDtoNullable(snapshot.madArs),
    robustSigmaArs: isInvalid ? null : toDtoNullable(snapshot.robustSigmaArs),
    maxPairSyncLagMs: isInvalid ? null : toDtoNullable(snapshot.maxPairSyncLagMs),
    outlierSymbolsExcluded: snapshot.outlierSymbolsExcluded,
    targetImpliedCcl: isInvalid ? null : toDtoNullable(snapshot.targetImpliedCcl),
    targetLogBasisBps: isInvalid ? null : toDtoNullable(snapshot.targetLogBasisBps),
    targetIsOutlier: isInvalid ? false : snapshot.targetIsOutlier,
    reasonCodes: snapshot.reasonCodes,
  };
}

/**
 * Adaptador DTO para `BimonetaryZoneDecomposition` (única frontera `NaN -> null`).
 */
export function toBimonetaryZoneDecompositionDto(
  decomp: BimonetaryZoneDecomposition,
): BimonetaryZoneDecompositionDto {
  return {
    zoneUsd: toDtoNullable(decomp.zoneUsd),
    cclAtCreation: toDtoNullable(decomp.cclAtCreation),
    cclCurrent: toDtoNullable(decomp.cclCurrent),
    basisAtCreation: toDtoNullable(decomp.basisAtCreation),
    basisCurrent: toDtoNullable(decomp.basisCurrent),
    projectedZoneArsAtCreation: toDtoNullable(decomp.projectedZoneArsAtCreation),
    projectedZoneArsCurrent: toDtoNullable(decomp.projectedZoneArsCurrent),
    deltaArsTotalPct: toDtoNullable(decomp.deltaArsTotalPct),
    deltaFromUsdPct: toDtoNullable(decomp.deltaFromUsdPct),
    deltaFromCclPct: toDtoNullable(decomp.deltaFromCclPct),
    deltaFromBasisPct: toDtoNullable(decomp.deltaFromBasisPct),
    interactionResidualPct: toDtoNullable(decomp.interactionResidualPct),
    retainIndependentArsZone: decomp.retainIndependentArsZone,
    retentionReasons: decomp.retentionReasons,
  };
}
