/**
 * Pieza F2-4 — Diagnóstico de Redundancia Espectral N_eff (DR-7):
 *  - Correlación de Spearman exacta (rangos con promedio en empates).
 *  - Descomposición espectral simétrica de Jacobi en TypeScript puro (convergencia <= 1e-12).
 *  - Proyección PSD de correlación tipo Higham (`highamProjected`).
 *  - Contracción Ledoit-Wolf hacia la matriz identidad preservando traza = F.
 *  - Ratio de participación `N_eff = (sum lambda)^2 / sum(lambda^2)` y rango efectivo entrópico
 *    (Roy & Vetterli 2007) `exp(-sum p_i ln p_i)`.
 */

import {
  toDtoNullable,
  type RedundancyDiagnostics,
  type RedundancyDiagnosticsDto,
  type RedundancyDiagnosticsStatus,
  type RedundancyReasonCode,
} from './types.js';

export const REDUNDANCY_MIN_SAMPLE_T = 60;
export const REDUNDANCY_VALID_SAMPLE_T = 252;
export const JACOBI_CONVERGENCE_TOL = 1e-13;
export const PSD_NEGATIVE_EIG_TOL = -1e-12;
export const HIGHAM_PROJECTION_TOL = 1e-12;
export const HIGHAM_MAX_ITERATIONS = 100;

export interface RedundancyComputationOptions {
  /** Override opcional de intensidad de contracción en `[0, 1]`; si se omite se calcula Ledoit-Wolf analítico. */
  readonly shrinkageAlphaOverride?: number;
}

export interface HighamProjectionOptions {
  /** Tolerancia relativa de norma de Frobenius para convergencia de Higham-Dykstra (default `1e-12`). */
  readonly tol?: number;
  /** Máximo de iteraciones alternantes de Higham-Dykstra (default `100`). */
  readonly maxIter?: number;
}

export interface PsdProjectionResult {
  readonly matrix: readonly (readonly number[])[];
  readonly projected: boolean;
  readonly converged: boolean;
  readonly iterations: number;
}

export interface SymmetricEigenResult {
  readonly eigenvalues: readonly number[];
  readonly eigenvectors: readonly (readonly number[])[];
}

function dedupeReasons(codes: readonly RedundancyReasonCode[]): readonly RedundancyReasonCode[] {
  const out: RedundancyReasonCode[] = [];
  for (const c of codes) {
    if (!out.includes(c)) {
      out.push(c);
    }
  }
  return out;
}

function invalidRedundancy(
  sampleSizeT: number,
  featureCountF: number,
  reasons: readonly RedundancyReasonCode[],
): RedundancyDiagnostics {
  return {
    sampleSizeT,
    featureCountF,
    status: 'INSUFFICIENT_SAMPLE',
    nEffParticipationRatio: Number.NaN,
    nEntropyEffectiveRank: Number.NaN,
    maxOffDiagAbsCorr: Number.NaN,
    ledWolfeShrinkageAlpha: Number.NaN,
    highamProjected: false,
    eigenvalues: [],
    reasonCodes: dedupeReasons(reasons),
  };
}

/**
 * Calcula rangos promedio (midranks 1-based) con manejo exacto de empates.
 */
export function computeAverageRanks(values: readonly number[]): readonly number[] {
  const n = values.length;
  const indexed = values.map((v, idx) => ({ value: v, idx }));
  indexed.sort((a, b) => {
    if (a.value !== b.value) {
      return a.value - b.value;
    }
    return a.idx - b.idx;
  });

  const ranks = new Array<number>(n).fill(0);
  let i = 0;
  while (i < n) {
    let j = i;
    const baseVal = indexed[i]?.value;
    while (j + 1 < n && indexed[j + 1]?.value === baseVal) {
      j += 1;
    }
    // Posiciones 1-based i+1 .. j+1 -> rango medio = (i + j) / 2 + 1
    const avgRank = 0.5 * (i + j) + 1;
    for (let k = i; k <= j; k += 1) {
      const origIdx = indexed[k]?.idx;
      if (origIdx !== undefined) {
        ranks[origIdx] = avgRank;
      }
    }
    i = j + 1;
  }
  return ranks;
}

/**
 * Descomposición espectral exacta de Jacobi para una matriz simétrica real `A` de dimensión `F x F`.
 * Devuelve autovalores ordenados descendentemente y autovectores unitarios por columna (`V[row][k]`).
 */
export function jacobiSymmetricEigen(
  matrix: readonly (readonly number[])[],
): SymmetricEigenResult {
  const n = matrix.length;
  const a: number[][] = matrix.map((row) => [...row]);
  const v: number[][] = Array.from({ length: n }, (_, i) =>
    Array.from({ length: n }, (__, j) => (i === j ? 1 : 0)),
  );

  // Simetriza defensivamente
  for (let i = 0; i < n; i += 1) {
    for (let j = i + 1; j < n; j += 1) {
      const avg = 0.5 * ((a[i]?.[j] ?? 0) + (a[j]?.[i] ?? 0));
      const rowI = a[i];
      const rowJ = a[j];
      if (rowI !== undefined && rowJ !== undefined) {
        rowI[j] = avg;
        rowJ[i] = avg;
      }
    }
  }

  const maxIterations = Math.max(100, 100 * n * n);
  for (let iter = 0; iter < maxIterations; iter += 1) {
    let p = 0;
    let q = 1;
    let maxOff = 0;

    for (let i = 0; i < n; i += 1) {
      const rowI = a[i];
      if (rowI === undefined) {
        continue;
      }
      for (let j = i + 1; j < n; j += 1) {
        const absVal = Math.abs(rowI[j] ?? 0);
        if (absVal > maxOff) {
          maxOff = absVal;
          p = i;
          q = j;
        }
      }
    }

    if (maxOff <= JACOBI_CONVERGENCE_TOL) {
      break;
    }

    const app = a[p]?.[p] ?? 0;
    const aqq = a[q]?.[q] ?? 0;
    const apq = a[p]?.[q] ?? 0;
    if (apq === 0) {
      break;
    }

    const tau = (aqq - app) / (2 * apq);
    const t =
      tau >= 0
        ? 1 / (tau + Math.sqrt(1 + tau * tau))
        : -1 / (-tau + Math.sqrt(1 + tau * tau));
    const c = 1 / Math.sqrt(1 + t * t);
    const s = t * c;

    const rowP = a[p];
    const rowQ = a[q];
    if (rowP === undefined || rowQ === undefined) {
      break;
    }

    rowP[p] = app - t * apq;
    rowQ[q] = aqq + t * apq;
    rowP[q] = 0;
    rowQ[p] = 0;

    for (let k = 0; k < n; k += 1) {
      if (k === p || k === q) {
        continue;
      }
      const rowK = a[k];
      if (rowK === undefined) {
        continue;
      }
      const akp = rowK[p] ?? 0;
      const akq = rowK[q] ?? 0;
      const newAkp = c * akp - s * akq;
      const newAkq = s * akp + c * akq;
      rowK[p] = newAkp;
      rowP[k] = newAkp;
      rowK[q] = newAkq;
      rowQ[k] = newAkq;
    }

    for (let k = 0; k < n; k += 1) {
      const vRow = v[k];
      if (vRow === undefined) {
        continue;
      }
      const vkp = vRow[p] ?? 0;
      const vkq = vRow[q] ?? 0;
      vRow[p] = c * vkp - s * vkq;
      vRow[q] = s * vkp + c * vkq;
    }
  }

  const order = Array.from({ length: n }, (_, i) => i).sort(
    (i, j) => (a[j]?.[j] ?? 0) - (a[i]?.[i] ?? 0),
  );
  const eigenvalues = order.map((idx) => a[idx]?.[idx] ?? 0);
  const eigenvectors = Array.from({ length: n }, (_, rowIdx) =>
    order.map((colIdx) => v[rowIdx]?.[colIdx] ?? 0),
  );

  return { eigenvalues, eigenvectors };
}

function reconstructPsdFromEigen(
  eigen: SymmetricEigenResult,
  n: number,
): number[][] {
  const clipped = eigen.eigenvalues.map((lam) => Math.max(0, lam));
  const xMat: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(0));
  for (let i = 0; i < n; i += 1) {
    const rowI = xMat[i];
    if (rowI === undefined) {
      continue;
    }
    for (let j = i; j < n; j += 1) {
      let sum = 0;
      for (let k = 0; k < n; k += 1) {
        const vik = eigen.eigenvectors[i]?.[k] ?? 0;
        const vjk = eigen.eigenvectors[j]?.[k] ?? 0;
        const lam = clipped[k] ?? 0;
        sum += vik * lam * vjk;
      }
      rowI[j] = sum;
      const rowJ = xMat[j];
      if (rowJ !== undefined) {
        rowJ[i] = sum;
      }
    }
  }
  return xMat;
}

function symmetrizeMatrix(mat: readonly (readonly number[])[], n: number): number[][] {
  const sym: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(0));
  for (let i = 0; i < n; i += 1) {
    const rowI = sym[i];
    if (rowI === undefined) {
      continue;
    }
    rowI[i] = mat[i]?.[i] ?? 0;
    for (let j = i + 1; j < n; j += 1) {
      const avg = 0.5 * ((mat[i]?.[j] ?? 0) + (mat[j]?.[i] ?? 0));
      rowI[j] = avg;
      const rowJ = sym[j];
      if (rowJ !== undefined) {
        rowJ[i] = avg;
      }
    }
  }
  return sym;
}

function frobeniusNorm(mat: readonly (readonly number[])[], n: number): number {
  let sumSq = 0;
  for (let i = 0; i < n; i += 1) {
    const rowI = mat[i];
    if (rowI === undefined) {
      continue;
    }
    for (let j = 0; j < n; j += 1) {
      const val = rowI[j] ?? 0;
      sumSq += val * val;
    }
  }
  return Math.sqrt(sumSq);
}

function frobeniusDiffNorm(
  a: readonly (readonly number[])[],
  b: readonly (readonly number[])[],
  n: number,
): number {
  let sumSq = 0;
  for (let i = 0; i < n; i += 1) {
    const rowA = a[i];
    const rowB = b[i];
    if (rowA === undefined || rowB === undefined) {
      continue;
    }
    for (let j = 0; j < n; j += 1) {
      const d = (rowA[j] ?? 0) - (rowB[j] ?? 0);
      sumSq += d * d;
    }
  }
  return Math.sqrt(sumSq);
}

/**
 * Proyecta una matriz simétrica de correlación al cono PSD con diagonal unitaria mediante
 * proyecciones alternantes de Higham (2002) con corrección de Dykstra (`tol = 1e-12`,
 * `maxIter = 100`) y salvaguarda PSD final (`D * X * D`), en paridad exacta con
 * `research/validation_harness/dag.py::project_nearest_correlation_higham`.
 */
export function projectPsdCorrelationMatrix(
  corrMatrix: readonly (readonly number[])[],
  options: HighamProjectionOptions = {},
): PsdProjectionResult {
  const n = corrMatrix.length;
  if (n === 0) {
    return { matrix: [], projected: false, converged: false, iterations: 0 };
  }

  const tol = options.tol ?? HIGHAM_PROJECTION_TOL;
  const maxIter = options.maxIter ?? HIGHAM_MAX_ITERATIONS;
  const paramsValid =
    Number.isFinite(tol) && tol >= 0 && Number.isInteger(maxIter) && maxIter >= 1;

  let matrixValid = paramsValid;
  if (matrixValid) {
    for (let i = 0; i < n; i += 1) {
      const row = corrMatrix[i];
      if (row === undefined || row.length !== n) {
        matrixValid = false;
        break;
      }
      for (let j = 0; j < n; j += 1) {
        if (!Number.isFinite(row[j])) {
          matrixValid = false;
          break;
        }
      }
      if (!matrixValid) {
        break;
      }
    }
  }

  if (!matrixValid) {
    return {
      matrix: Array.from({ length: n }, () => new Array<number>(n).fill(Number.NaN)),
      projected: false,
      converged: false,
      iterations: 0,
    };
  }

  const a = symmetrizeMatrix(corrMatrix, n);
  const initialEigen = jacobiSymmetricEigen(a);
  const minEig = initialEigen.eigenvalues[n - 1] ?? 0;
  let maxDiagErr = 0;
  for (let i = 0; i < n; i += 1) {
    const err = Math.abs((a[i]?.[i] ?? 0) - 1);
    if (err > maxDiagErr) {
      maxDiagErr = err;
    }
  }

  if (minEig >= PSD_NEGATIVE_EIG_TOL && maxDiagErr <= 1e-12) {
    return {
      matrix: a.map((row, i) =>
        row.map((val, j) => (i === j ? 1 : Math.max(-1, Math.min(1, val)))),
      ),
      projected: false,
      converged: true,
      iterations: 0,
    };
  }

  // Higham (2002) alternating projections with Dykstra correction
  let y: number[][] = a.map((row) => [...row]);
  let ds: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(0));
  let converged = false;
  let iterations = 0;

  for (let iter = 1; iter <= maxIter; iter += 1) {
    const r: number[][] = Array.from({ length: n }, (_, i) =>
      Array.from({ length: n }, (__, j) => (y[i]?.[j] ?? 0) - (ds[i]?.[j] ?? 0)),
    );
    const rSym = symmetrizeMatrix(r, n);
    const eigenStep = jacobiSymmetricEigen(rSym);
    const x = reconstructPsdFromEigen(eigenStep, n);

    const nextDs: number[][] = Array.from({ length: n }, (_, i) =>
      Array.from({ length: n }, (__, j) => (x[i]?.[j] ?? 0) - (r[i]?.[j] ?? 0)),
    );
    const yNext: number[][] = x.map((row, i) => row.map((val, j) => (i === j ? 1 : val)));

    const diffNorm = frobeniusDiffNorm(yNext, y, n);
    const nextNorm = frobeniusNorm(yNext, n);
    ds = nextDs;
    y = yNext;
    iterations = iter;

    if (diffNorm <= tol * Math.max(1, nextNorm)) {
      converged = true;
      break;
    }
  }

  // Final PSD safeguard: spectral clip + symmetric congruence D * X * D guarantees exact PSD & unit diagonal
  y = symmetrizeMatrix(y, n);
  const finalEigen = jacobiSymmetricEigen(y);
  const finalMinEig = finalEigen.eigenvalues[n - 1] ?? 0;
  if (finalMinEig < 0) {
    const xPsd = reconstructPsdFromEigen(finalEigen, n);
    const invSqrtDiag = Array.from({ length: n }, (_, i) => {
      const d = xPsd[i]?.[i] ?? 0;
      return d > 0 ? 1 / Math.sqrt(Math.max(d, 1e-30)) : 0;
    });
    const congruent: number[][] = Array.from({ length: n }, (_, i) =>
      Array.from({ length: n }, (__, j) =>
        i === j ? 1 : (xPsd[i]?.[j] ?? 0) * (invSqrtDiag[i] ?? 0) * (invSqrtDiag[j] ?? 0),
      ),
    );
    y = symmetrizeMatrix(congruent, n);
  }

  const finalMat: number[][] = y.map((row, i) =>
    row.map((val, j) => (i === j ? 1 : Math.max(-1, Math.min(1, val)))),
  );

  return { matrix: finalMat, projected: true, converged, iterations };
}

/**
 * Calcula `N_eff` (ratio de participación) y rango efectivo entrópico (Roy & Vetterli 2007)
 * a partir de una matriz de correlación dada (aplicando proyección PSD + contracción `alpha`).
 */
export function computeRedundancyFromCorrelationMatrix(
  corrMatrix: readonly (readonly number[])[],
  sampleSizeT: number,
  shrinkageAlpha = 0,
): RedundancyDiagnostics {
  const f = corrMatrix.length;
  if (f < 2) {
    return invalidRedundancy(sampleSizeT, f, ['INVALID_MATRIX_DIMENSIONS']);
  }
  for (const row of corrMatrix) {
    if (row.length !== f) {
      return invalidRedundancy(sampleSizeT, f, ['INVALID_MATRIX_DIMENSIONS']);
    }
    for (const val of row) {
      if (!Number.isFinite(val)) {
        return invalidRedundancy(sampleSizeT, f, ['INVALID_MATRIX_DIMENSIONS']);
      }
    }
  }
  if (!Number.isFinite(sampleSizeT) || sampleSizeT < REDUNDANCY_MIN_SAMPLE_T) {
    return invalidRedundancy(sampleSizeT, f, ['INSUFFICIENT_SAMPLE_LT_60']);
  }
  if (!Number.isFinite(shrinkageAlpha) || shrinkageAlpha < 0 || shrinkageAlpha > 1) {
    return invalidRedundancy(sampleSizeT, f, ['INVALID_MATRIX_DIMENSIONS']);
  }

  const symCorr = symmetrizeMatrix(corrMatrix, f);
  let maxOffDiagAbsCorr = 0;
  for (let i = 0; i < f; i += 1) {
    for (let j = i + 1; j < f; j += 1) {
      const absR = Math.abs(symCorr[i]?.[j] ?? 0);
      if (absR > maxOffDiagAbsCorr) {
        maxOffDiagAbsCorr = absR;
      }
    }
  }

  const psd = projectPsdCorrelationMatrix(symCorr);
  const alpha = Math.max(0, Math.min(1, shrinkageAlpha));

  const shrunk: number[][] = Array.from({ length: f }, (_, i) =>
    Array.from({ length: f }, (__, j) => {
      if (i === j) {
        return 1;
      }
      return (1 - alpha) * (psd.matrix[i]?.[j] ?? 0);
    }),
  );

  const shrunkEigen = jacobiSymmetricEigen(shrunk);
  const eigenvalues = shrunkEigen.eigenvalues.map((lam) => (lam < 0 && lam > -1e-12 ? 0 : Math.max(0, lam)));

  let sumLam = 0;
  let sumLamSq = 0;
  for (const lam of eigenvalues) {
    sumLam += lam;
    sumLamSq += lam * lam;
  }

  if (!Number.isFinite(sumLam) || sumLam <= 0 || !Number.isFinite(sumLamSq) || sumLamSq <= 0) {
    return invalidRedundancy(sampleSizeT, f, ['ZERO_VARIANCE_FEATURE']);
  }

  const nEffParticipationRatio = (sumLam * sumLam) / sumLamSq;

  let entropy = 0;
  for (const lam of eigenvalues) {
    const p = lam / sumLam;
    if (p > 0) {
      entropy -= p * Math.log(p);
    }
  }
  const nEntropyEffectiveRank = Math.exp(entropy);

  const reasons: RedundancyReasonCode[] = [];
  let status: RedundancyDiagnosticsStatus = 'VALID';
  if (sampleSizeT < REDUNDANCY_VALID_SAMPLE_T) {
    status = 'LOW_SAMPLE_WARNING';
    reasons.push('LOW_SAMPLE_LT_252');
  }
  if (psd.projected) {
    reasons.push('HIGHAM_PSD_PROJECTED');
  }
  if (alpha > 0) {
    reasons.push('SHRINKAGE_APPLIED');
  }
  if (reasons.length === 0) {
    reasons.push('OK');
  }

  return {
    sampleSizeT,
    featureCountF: f,
    status,
    nEffParticipationRatio,
    nEntropyEffectiveRank,
    maxOffDiagAbsCorr,
    ledWolfeShrinkageAlpha: alpha,
    highamProjected: psd.projected,
    eigenvalues,
    reasonCodes: dedupeReasons(reasons),
  };
}

/**
 * Calcula diagnósticos de redundancia `N_eff` sobre una matriz rectangular `T x F`:
 * Spearman -> proyección PSD -> contracción analítica Ledoit-Wolf -> espectro Jacobi.
 */
export function computeEigenvalueNeffRedundancy(
  matrixTbyF: readonly (readonly number[])[],
  options: RedundancyComputationOptions = {},
): RedundancyDiagnostics {
  if (matrixTbyF.length === 0) {
    return invalidRedundancy(0, 0, ['INVALID_MATRIX_DIMENSIONS']);
  }
  const f = matrixTbyF[0]?.length ?? 0;
  if (f < 2) {
    return invalidRedundancy(0, f, ['INVALID_MATRIX_DIMENSIONS']);
  }

  const validRows: (readonly number[])[] = [];
  let droppedRows = 0;
  for (const row of matrixTbyF) {
    if (row.length !== f) {
      return invalidRedundancy(0, f, ['INVALID_MATRIX_DIMENSIONS']);
    }
    let rowOk = true;
    for (const val of row) {
      if (!Number.isFinite(val)) {
        rowOk = false;
        break;
      }
    }
    if (rowOk) {
      validRows.push(row);
    } else {
      droppedRows += 1;
    }
  }

  const tValid = validRows.length;
  if (tValid < REDUNDANCY_MIN_SAMPLE_T) {
    const reasons: RedundancyReasonCode[] = ['INSUFFICIENT_SAMPLE_LT_60'];
    if (droppedRows > 0) {
      reasons.push('NON_FINITE_ROWS_DROPPED');
    }
    return invalidRedundancy(tValid, f, reasons);
  }

  // Rangos promedio de Spearman estandarizados a media 0 y varianza poblacional 1 ((1/T) sum z^2 = 1)
  const zCols: (readonly number[])[] = [];
  for (let col = 0; col < f; col += 1) {
    const colVals = validRows.map((r) => r[col] ?? Number.NaN);
    const ranks = computeAverageRanks(colVals);
    const meanRank = 0.5 * (tValid + 1);
    let ss = 0;
    for (const r of ranks) {
      const d = r - meanRank;
      ss += d * d;
    }
    if (!Number.isFinite(ss) || ss <= 0) {
      return invalidRedundancy(tValid, f, ['ZERO_VARIANCE_FEATURE']);
    }
    const scale = Math.sqrt(tValid / ss);
    zCols.push(ranks.map((r) => (r - meanRank) * scale));
  }

  // Matriz de correlación de Spearman R_S
  const spearmanCorr: number[][] = Array.from({ length: f }, (_, i) =>
    Array.from({ length: f }, (__, j) => (i === j ? 1 : 0)),
  );
  for (let i = 0; i < f; i += 1) {
    const zi = zCols[i];
    if (zi === undefined) {
      continue;
    }
    for (let j = i + 1; j < f; j += 1) {
      const zj = zCols[j];
      if (zj === undefined) {
        continue;
      }
      let dot = 0;
      for (let t = 0; t < tValid; t += 1) {
        dot += (zi[t] ?? 0) * (zj[t] ?? 0);
      }
      const r = Math.max(-1, Math.min(1, dot / tValid));
      const rowI = spearmanCorr[i];
      const rowJ = spearmanCorr[j];
      if (rowI !== undefined && rowJ !== undefined) {
        rowI[j] = r;
        rowJ[i] = r;
      }
    }
  }

  // Contracción analítica Ledoit-Wolf (2004) hacia la identidad sobre R_S
  let alpha: number;
  if (options.shrinkageAlphaOverride !== undefined) {
    if (
      !Number.isFinite(options.shrinkageAlphaOverride) ||
      options.shrinkageAlphaOverride < 0 ||
      options.shrinkageAlphaOverride > 1
    ) {
      return invalidRedundancy(tValid, f, ['INVALID_MATRIX_DIMENSIONS']);
    }
    alpha = options.shrinkageAlphaOverride;
  } else {
    let piHat = 0;
    let gammaHat = 0;
    const invT2 = 1 / (tValid * tValid);
    for (let i = 0; i < f; i += 1) {
      const zi = zCols[i];
      if (zi === undefined) {
        continue;
      }
      for (let j = i + 1; j < f; j += 1) {
        const zj = zCols[j];
        if (zj === undefined) {
          continue;
        }
        const rij = spearmanCorr[i]?.[j] ?? 0;
        let sqErrSum = 0;
        for (let t = 0; t < tValid; t += 1) {
          const diff = (zi[t] ?? 0) * (zj[t] ?? 0) - rij;
          sqErrSum += diff * diff;
        }
        // Factor 2 por simetría (i, j) y (j, i)
        piHat += 2 * sqErrSum * invT2;
        gammaHat += 2 * rij * rij;
      }
    }
    alpha = gammaHat <= 1e-15 ? 1.0 : Math.max(0, Math.min(1, piHat / gammaHat));
  }

  const baseResult = computeRedundancyFromCorrelationMatrix(spearmanCorr, tValid, alpha);
  if (droppedRows > 0) {
    return {
      ...baseResult,
      reasonCodes: dedupeReasons([...baseResult.reasonCodes, 'NON_FINITE_ROWS_DROPPED']),
    };
  }
  return baseResult;
}

/**
 * Adaptador DTO para `RedundancyDiagnostics` (única frontera `NaN -> null`).
 */
export function toRedundancyDiagnosticsDto(
  diag: RedundancyDiagnostics,
): RedundancyDiagnosticsDto {
  return {
    sampleSizeT: diag.sampleSizeT,
    featureCountF: diag.featureCountF,
    status: diag.status,
    nEffParticipationRatio: toDtoNullable(diag.nEffParticipationRatio),
    nEntropyEffectiveRank: toDtoNullable(diag.nEntropyEffectiveRank),
    maxOffDiagAbsCorr: toDtoNullable(diag.maxOffDiagAbsCorr),
    ledWolfeShrinkageAlpha: toDtoNullable(diag.ledWolfeShrinkageAlpha),
    highamProjected: diag.highamProjected,
    eigenvalues: diag.eigenvalues.map((e) => toDtoNullable(e)),
    reasonCodes: diag.reasonCodes,
  };
}
