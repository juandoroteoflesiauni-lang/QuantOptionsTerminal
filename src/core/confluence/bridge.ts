/**
 * Pieza F2-5 — Puente Determinista DR-7 (Inputs de Producción US y BYMA/GGAL -> F2-4).
 *
 * Garantías estrictas:
 *  - Funciones 100 % puras, sin red, sin reloj oculto, sin E/S, sin mutar argumentos.
 *  - Unidad estricta de tiempo `UTC_SECONDS` (`0 <= ts <= MAX_PLAUSIBLE_EPOCH_SEC`);
 *    rechazo fail-closed de milisegundos espurios y violaciones PIT (`ABSTAIN`, cero zonas).
 *  - Gobernanza Nivel 1 estricta en `F7_MICROSTRUCTURE_LIQUIDITY`: únicamente `FeedState`,
 *    spread BBO, `byma_l2_walk_the_book_cost` (F2-1) y compuerta `BYMA_LITE` (F2-2).
 *    Cero inyección de señales `EXPERIMENT_ONLY` (L1 OFI, WMid, Lee-Ready CVD, MLOFI, WOBI).
 *  - Política online `N_eff`: solo sobre matriz histórica real `T x F`; cuando falta o `T < 60`,
 *    devuelve `INSUFFICIENT_SAMPLE` con métricas `NaN` (`null` en DTO) sin síntesis.
 *  - Escala explícita `[0, 1]` (`prior: null`, `manskiBoundsScale: 'UNIT_0_1'`) aislada de `[0, 100]` de IASS.
 */

import {
  computeBboSpreadState,
  computeWalkTheBookCost,
} from '../microstructure/orderBookMetrics.js';
import type { FeedState } from '../microstructure/types.js';
import {
  computeStructuredFamilyVector,
  toStructuredConfluenceVectorDto,
} from './familyVector.js';
import {
  CANONICAL_QOT_FEATURE_REGISTRY,
  CANONICAL_QOT_FEATURE_REGISTRY_SCHEMA,
  CANONICAL_QOT_REGISTRY_ID,
  CANONICAL_QOT_REGISTRY_VERSION,
  createFeatureRegistry,
  isValidUtcSecondsTimestamp,
  validateFeatureDag,
  validatePitInvariants,
} from './featureDag.js';
import {
  computeEigenvalueNeffRedundancy,
  toRedundancyDiagnosticsDto,
} from './redundancyDiagnostics.js';
import {
  ECONOMIC_FAMILY_IDS,
  toDtoNullable,
  type Dr7ConfluenceBridgeInput,
  type Dr7ConfluenceGovernanceMeta,
  type Dr7ConfluenceReasonCode,
  type Dr7ConfluenceSnapshot,
  type Dr7ConfluenceSnapshotDto,
  type Dr7ConfluenceStatus,
  type EconomicFamilyId,
  type FamilyDirection,
  type FamilyObservation,
  type FeatureAvailability,
  type FeatureDefinition,
  type PitValidationReport,
  type RawStructuralZone,
  type RedundancyDiagnostics,
  type VisualZoneMergeResult,
} from './types.js';
import { mergeVisualConfluenceZones } from './visualZoneMerger.js';

export const DR7_BRIDGE_SCHEMA_VERSION = 'dr7-confluence-snapshot-v1' as const;
export const BRIDGE_PROXIMITY_SIGMA_ATR = 0.75;
export const BRIDGE_RVOL_TANH_SCALE = 2.5;
export const BRIDGE_VWMA_ATR_TANH_SCALE = 2.0;
export const BRIDGE_REALIZED_VOL_TANH_SCALE = 0.4;
export const BRIDGE_VRP_TANH_SCALE = 0.15;
export const BRIDGE_CCL_ZSCORE_TANH_SCALE = 2.5;
export const BRIDGE_RS_EXCESS_TANH_SCALE = 0.08;
export const BRIDGE_F7_COST_DECAY_BPS = 50.0;
export const BRIDGE_F7_BYMA_DEGRADED_CAP = 0.5;
export const BRIDGE_TACTICAL_BAND_HALF_ATR = 0.12;
export const BRIDGE_MACRO_BAND_HALF_ATR = 0.18;
export const BRIDGE_SESSION_BAND_HALF_ATR = 0.1;

const CANONICAL_REGISTRY_INSTANCE = createFeatureRegistry(CANONICAL_QOT_FEATURE_REGISTRY_SCHEMA);

const LEVEL1_GOVERNANCE_META: Dr7ConfluenceGovernanceMeta = Object.freeze({
  level1ControlsOnly: true,
  experimentOnlyExcluded: true,
  executionAuthorized: false,
});

function isPositiveFinite(x: number | null | undefined): x is number {
  return typeof x === 'number' && Number.isFinite(x) && x > 0;
}

function isFiniteNum(x: number | null | undefined): x is number {
  return typeof x === 'number' && Number.isFinite(x);
}

function directionFromSigned(x: number): FamilyDirection {
  if (!Number.isFinite(x)) {
    return 0;
  }
  if (x > 1e-12) {
    return 1;
  }
  if (x < -1e-12) {
    return -1;
  }
  return 0;
}

function dedupeBridgeReasons(
  codes: readonly Dr7ConfluenceReasonCode[],
): readonly Dr7ConfluenceReasonCode[] {
  const out: Dr7ConfluenceReasonCode[] = [];
  for (const c of codes) {
    if (!out.includes(c)) {
      out.push(c);
    }
  }
  return out;
}

/**
 * Kernel espacial gaussiano en unidades de ATR(14) para proximidad swing (`[0, 1]`).
 * Devuelve `NaN` cuando `spot`, `levelPrice` o `atr14` no son positivos finitos.
 */
export function computeBridgeSpatialProximity01(
  spot: number,
  levelPrice: number,
  atr14: number,
  sigmaAtr = BRIDGE_PROXIMITY_SIGMA_ATR,
): number {
  if (!isPositiveFinite(spot) || !isPositiveFinite(levelPrice) || !isPositiveFinite(atr14)) {
    return Number.NaN;
  }
  if (!isPositiveFinite(sigmaAtr)) {
    return Number.NaN;
  }
  const distAtr = Math.abs(spot - levelPrice) / atr14;
  return Math.exp(-(distAtr * distAtr) / (2 * sigmaAtr * sigmaAtr));
}

function directionRelativeToSpot(spot: number, levelPrice: number): FamilyDirection {
  if (levelPrice < spot - 1e-12) {
    return 1; // soporte por debajo del spot
  }
  if (levelPrice > spot + 1e-12) {
    return -1; // resistencia por encima del spot
  }
  return 0;
}

function emptyInsufficientRedundancy(): RedundancyDiagnostics {
  return {
    sampleSizeT: 0,
    featureCountF: 0,
    status: 'INSUFFICIENT_SAMPLE',
    nEffParticipationRatio: Number.NaN,
    nEntropyEffectiveRank: Number.NaN,
    maxOffDiagAbsCorr: Number.NaN,
    ledWolfeShrinkageAlpha: Number.NaN,
    highamProjected: false,
    eigenvalues: [],
    reasonCodes: ['INSUFFICIENT_SAMPLE_LT_60'],
  };
}

function emptyAbstainVisualZones(): VisualZoneMergeResult {
  return {
    status: 'ABSTAIN',
    tacticalZones: [],
    macroZones: [],
    allSelectedZones: [],
    mergedClusterCount: 0,
    droppedCount: 0,
    reasonCodes: ['NO_VALID_ZONES'],
  };
}

function buildPitAbstainSnapshot(params: {
  readonly input: Dr7ConfluenceBridgeInput;
  readonly emitValid: boolean;
  readonly pitValid: boolean;
  readonly pitReport: PitValidationReport;
  readonly dagValid: boolean;
  readonly feedState: FeedState;
  readonly reasons: readonly Dr7ConfluenceReasonCode[];
}): Dr7ConfluenceSnapshot {
  const emptyVector = computeStructuredFamilyVector([], []);
  return {
    schemaVersion: DR7_BRIDGE_SCHEMA_VERSION,
    registryId: CANONICAL_QOT_REGISTRY_ID,
    registryVersion: CANONICAL_QOT_REGISTRY_VERSION,
    timestampUnit: 'UTC_SECONDS',
    symbol: params.input.symbol,
    marketProfile: params.input.marketProfile,
    timeframe: params.input.timeframe,
    emitUtcSec: params.emitValid ? params.input.emitUtcSec : Number.NaN,
    status: 'ABSTAIN',
    prior: null,
    manskiBoundsScale: 'UNIT_0_1',
    governance: LEVEL1_GOVERNANCE_META,
    pitValid: params.pitValid,
    pitReport: params.pitReport,
    dagValid: params.dagValid,
    dagFeatureCount: CANONICAL_QOT_FEATURE_REGISTRY.length,
    dagTopologicalOrderLength: 0,
    feedState: params.feedState,
    familyVector: emptyVector,
    redundancy: emptyInsufficientRedundancy(),
    visualZones: emptyAbstainVisualZones(),
    f7EffectiveCostBps: Number.NaN,
    reasonCodes: dedupeBridgeReasons(params.reasons),
  };
}

function pushObs(
  list: FamilyObservation[],
  featureId: string,
  family: EconomicFamilyId,
  availability: FeatureAvailability,
  strength01: number,
  direction: FamilyDirection,
): void {
  list.push({
    featureId,
    family,
    availability,
    strength01: availability === 'OBSERVED' ? strength01 : Number.NaN,
    direction: availability === 'OBSERVED' ? direction : 0,
  });
}

function resolveWtbCostBpsFromL2(input: Dr7ConfluenceBridgeInput): number {
  const f7 = input.f7;
  if (f7 === undefined) {
    return Number.NaN;
  }
  if (isFiniteNum(f7.walkTheBookCostBps) && f7.walkTheBookCostBps >= 0) {
    return f7.walkTheBookCostBps;
  }
  const bids = f7.l2Bids ?? [];
  const asks = f7.l2Asks ?? [];
  if (bids.length === 0 || asks.length === 0) {
    return Number.NaN;
  }
  const topBidSize = bids[0]?.size ?? 0;
  const topAskSize = asks[0]?.size ?? 0;
  const inferredQty = Math.min(topBidSize, topAskSize);
  const targetQty =
    isPositiveFinite(f7.wtbTargetQty)
      ? f7.wtbTargetQty
      : inferredQty > 0
        ? inferredQty
        : Number.NaN;
  if (!isPositiveFinite(targetQty)) {
    return Number.NaN;
  }

  const buyWtb = computeWalkTheBookCost({
    side: 'BUY',
    bids,
    asks,
    targetQty,
    contractMultiplier: 1,
    feeBps: 0,
    healthy: true,
  });
  const sellWtb = computeWalkTheBookCost({
    side: 'SELL',
    bids,
    asks,
    targetQty,
    contractMultiplier: 1,
    feeBps: 0,
    healthy: true,
  });

  const buyCost =
    Number.isFinite(buyWtb.visibleSlippageBps) && buyWtb.visibleSlippageBps >= 0
      ? buyWtb.visibleSlippageBps
      : Number.NaN;
  const sellCost =
    Number.isFinite(sellWtb.visibleSlippageBps) && sellWtb.visibleSlippageBps >= 0
      ? sellWtb.visibleSlippageBps
      : Number.NaN;

  if (Number.isFinite(buyCost) && Number.isFinite(sellCost)) {
    return Math.max(buyCost, sellCost);
  }
  if (Number.isFinite(buyCost)) {
    return buyCost;
  }
  if (Number.isFinite(sellCost)) {
    return sellCost;
  }
  return Number.NaN;
}

/**
 * Evalúa de forma pura y determinista el snapshot DR-7 completo (F2-5):
 *  1. Compuerta fail-closed de unidades `UTC_SECONDS`, invariantes PIT y DAG de Kahn (19 features).
 *  2. Mapeo determinista de inputs reales a las 8 familias económicas (HardMax intra-familia,
 *     cobertura aplicable, `prior: null`, `manskiWorstCaseBounds` en `[0, 1]`).
 *  3. Controles Nivel 1 exclusivos en `F7_MICROSTRUCTURE_LIQUIDITY` (cero `EXPERIMENT_ONLY`).
 *  4. Diagnóstico espectral `N_eff` solo sobre matriz histórica real `T x F` (cero síntesis).
 *  5. Fusión visual de zonas en 4 planos con presupuesto (`<= 4` tácticas / `<= 2` macro) e histéresis `0.08`.
 */
export function evaluateDr7ConfluenceSnapshot(
  input: Dr7ConfluenceBridgeInput,
): Dr7ConfluenceSnapshot {
  const feedState: FeedState = input.feedState ?? 'HEALTHY';
  const reasons: Dr7ConfluenceReasonCode[] = [];

  // 1. Validación estricta de unidad UTC_SECONDS y causalidad PIT
  const emitValid = isValidUtcSecondsTimestamp(input.emitUtcSec);
  if (!emitValid) {
    reasons.push('NON_UTC_SECONDS_TIMESTAMP', 'PIT_CAUSALITY_BLOCKED');
  }

  const pitReport: PitValidationReport =
    input.pitBars !== undefined && input.pitBars.length > 0
      ? validatePitInvariants(input.pitBars)
      : { valid: true, rowsChecked: 0, violations: [], violationCounts: {} };

  if (!pitReport.valid) {
    if ((pitReport.violationCounts.NON_UTC_SECONDS_TIMESTAMP ?? 0) > 0) {
      reasons.push('NON_UTC_SECONDS_TIMESTAMP');
    }
    reasons.push('PIT_CAUSALITY_BLOCKED');
  }

  // Validación DAG de Kahn (19 features canónicas) con timestamps PIT cuando el input los provee
  const hasDagPitOverrides =
    input.featureAvailableAtUtcSec !== undefined || input.barClosed !== undefined;
  let dagValidation = CANONICAL_REGISTRY_INSTANCE.verifyDag();
  if (hasDagPitOverrides && emitValid) {
    const annotatedDefs: readonly FeatureDefinition[] = CANONICAL_QOT_FEATURE_REGISTRY.map(
      (def) => ({
        ...def,
        ...(input.featureAvailableAtUtcSec !== undefined
          ? { availableAtUtcSec: input.featureAvailableAtUtcSec }
          : {}),
        emitUtcSec: input.emitUtcSec,
        ...(input.barClosed !== undefined ? { barClosed: input.barClosed } : {}),
      }),
    );
    dagValidation = validateFeatureDag(annotatedDefs);
  } else if (
    input.featureAvailableAtUtcSec !== undefined &&
    !isValidUtcSecondsTimestamp(input.featureAvailableAtUtcSec)
  ) {
    reasons.push('NON_UTC_SECONDS_TIMESTAMP', 'PIT_CAUSALITY_BLOCKED');
  }

  const hasDagPitError = dagValidation.errors.some((e) => e.code === 'PIT_CAUSALITY_VIOLATION');
  const pitValid = emitValid && pitReport.valid && !hasDagPitError && input.barClosed !== false;
  const dagValid = dagValidation.valid;

  if (!dagValid) {
    reasons.push(hasDagPitError ? 'PIT_CAUSALITY_BLOCKED' : 'FEATURE_DAG_INVALID');
  }

  if (!pitValid || !dagValid) {
    return buildPitAbstainSnapshot({
      input,
      emitValid,
      pitValid,
      pitReport,
      dagValid,
      feedState,
      reasons,
    });
  }

  const spotValid = isPositiveFinite(input.spot);
  const atrValid = isPositiveFinite(input.atr14);
  if (!spotValid || !atrValid) {
    reasons.push('INVALID_SPOT_OR_ATR');
  }

  const derivativesSupported =
    input.derivativesSupported ?? (input.marketProfile !== 'BYMA_LITE');
  const supportedFamilies: readonly EconomicFamilyId[] = derivativesSupported
    ? ECONOMIC_FAMILY_IDS
    : ECONOMIC_FAMILY_IDS.filter((f) => f !== 'F4B_DERIVATIVES_POSITIONING');

  const feedIsStale = feedState === 'STALE';
  const feedIsNotSynced = feedState !== 'HEALTHY';
  const neutralF2F3 = input.neutralizeUnvalidatedDirections === true;
  const observations: FamilyObservation[] = [];
  const rawZones: RawStructuralZone[] = [];

  // --- F1: Price & Trend ---
  {
    const f1 = input.f1;
    const isStale = feedIsStale || f1?.stale === true;
    const emaVal = f1?.emaRibbonAlignmentSigned;
    if (isStale) {
      pushObs(observations, 'f1_ema_ribbon_alignment', 'F1_PRICE_TREND', 'STALE', Number.NaN, 0);
      pushObs(observations, 'f1_mtf_structure_regime', 'F1_PRICE_TREND', 'STALE', Number.NaN, 0);
    } else {
      if (isFiniteNum(emaVal) && emaVal >= -1 && emaVal <= 1) {
        pushObs(
          observations,
          'f1_ema_ribbon_alignment',
          'F1_PRICE_TREND',
          'OBSERVED',
          Math.abs(emaVal),
          directionFromSigned(emaVal),
        );
      } else {
        pushObs(observations, 'f1_ema_ribbon_alignment', 'F1_PRICE_TREND', 'MISSING', Number.NaN, 0);
      }

      const regime = f1?.mtfRegime?.trim().toUpperCase() ?? '';
      if (regime === 'BULLISH_REGIME') {
        pushObs(
          observations,
          'f1_mtf_structure_regime',
          'F1_PRICE_TREND',
          'OBSERVED',
          f1?.mtfTriggerActive === true ? 0.9 : 0.7,
          1,
        );
      } else if (regime === 'BEARISH_REGIME') {
        pushObs(
          observations,
          'f1_mtf_structure_regime',
          'F1_PRICE_TREND',
          'OBSERVED',
          f1?.mtfTriggerActive === true ? 0.9 : 0.7,
          -1,
        );
      } else if (regime === 'NEUTRAL_REGIME') {
        pushObs(observations, 'f1_mtf_structure_regime', 'F1_PRICE_TREND', 'OBSERVED', 0.25, 0);
      } else {
        pushObs(observations, 'f1_mtf_structure_regime', 'F1_PRICE_TREND', 'MISSING', Number.NaN, 0);
      }
    }
  }

  // --- F2: Volume & Participation ---
  {
    const f2 = input.f2;
    const isStale = feedIsStale || f2?.stale === true;
    if (isStale) {
      pushObs(
        observations,
        'f2_rvol_session_normalized',
        'F2_VOLUME_PARTICIPATION',
        'STALE',
        Number.NaN,
        0,
      );
      pushObs(
        observations,
        'f2_vwma_participation_delta',
        'F2_VOLUME_PARTICIPATION',
        'STALE',
        Number.NaN,
        0,
      );
    } else {
      if (isFiniteNum(f2?.rvolZ)) {
        const s = Math.tanh(Math.max(0, f2.rvolZ) / BRIDGE_RVOL_TANH_SCALE);
        pushObs(
          observations,
          'f2_rvol_session_normalized',
          'F2_VOLUME_PARTICIPATION',
          'OBSERVED',
          s,
          neutralF2F3 ? 0 : (f2.participationDirection ?? 0),
        );
      } else {
        pushObs(
          observations,
          'f2_rvol_session_normalized',
          'F2_VOLUME_PARTICIPATION',
          'MISSING',
          Number.NaN,
          0,
        );
      }

      if (isFiniteNum(f2?.vwmaDeltaAtr)) {
        const s = Math.tanh(Math.abs(f2.vwmaDeltaAtr) / BRIDGE_VWMA_ATR_TANH_SCALE);
        pushObs(
          observations,
          'f2_vwma_participation_delta',
          'F2_VOLUME_PARTICIPATION',
          'OBSERVED',
          s,
          neutralF2F3 ? 0 : directionFromSigned(f2.vwmaDeltaAtr),
        );
      } else {
        pushObs(
          observations,
          'f2_vwma_participation_delta',
          'F2_VOLUME_PARTICIPATION',
          'MISSING',
          Number.NaN,
          0,
        );
      }
    }
  }

  // --- F3: Structure & Cost Basis (also feeds TACTICAL_STRUCTURE, MACRO_ANCHOR, SESSION_EXTREME planes) ---
  {
    const f3 = input.f3;
    const isStale = feedIsStale || f3?.stale === true;
    if (isStale) {
      pushObs(
        observations,
        'f3_canonical_avwap_anchor',
        'F3_STRUCTURE_COST_BASIS',
        'STALE',
        Number.NaN,
        0,
      );
      pushObs(
        observations,
        'f3_session_key_levels',
        'F3_STRUCTURE_COST_BASIS',
        'STALE',
        Number.NaN,
        0,
      );
      pushObs(
        observations,
        'f3_multi_horizon_vp_nodes',
        'F3_STRUCTURE_COST_BASIS',
        'STALE',
        Number.NaN,
        0,
      );
    } else {
      // 3.1 AVWAP anchor
      const avwapRef = isPositiveFinite(f3?.primaryAvwapPrice)
        ? f3.primaryAvwapPrice
        : isPositiveFinite(f3?.macroAvwapPrice)
          ? f3.macroAvwapPrice
          : null;
      if (avwapRef !== null && spotValid && atrValid) {
        const s = computeBridgeSpatialProximity01(input.spot, avwapRef, input.atr14);
        const dir: FamilyDirection =
          f3?.primaryAvwapPolarity === 'LONG'
            ? 1
            : f3?.primaryAvwapPolarity === 'SHORT'
              ? -1
              : directionRelativeToSpot(input.spot, avwapRef);
        pushObs(
          observations,
          'f3_canonical_avwap_anchor',
          'F3_STRUCTURE_COST_BASIS',
          'OBSERVED',
          s,
          neutralF2F3 ? 0 : dir,
        );
      } else {
        pushObs(
          observations,
          'f3_canonical_avwap_anchor',
          'F3_STRUCTURE_COST_BASIS',
          'MISSING',
          Number.NaN,
          0,
        );
      }

      if (isPositiveFinite(f3?.primaryAvwapPrice) && spotValid && atrValid) {
        const p = f3.primaryAvwapPrice;
        const half = BRIDGE_TACTICAL_BAND_HALF_ATR * input.atr14;
        rawZones.push({
          zoneId: 'f3_tactical_avwap',
          plane: 'TACTICAL_STRUCTURE',
          tier: 'TACTICAL',
          family: 'F3_STRUCTURE_COST_BASIS',
          priceLow: Math.max(1e-6, p - half),
          priceHigh: p + half,
          strength01: computeBridgeSpatialProximity01(input.spot, p, input.atr14),
          direction: neutralF2F3 ? 0 : directionRelativeToSpot(input.spot, p),
        });
      }
      if (isPositiveFinite(f3?.macroAvwapPrice) && spotValid && atrValid) {
        const p = f3.macroAvwapPrice;
        const half = BRIDGE_MACRO_BAND_HALF_ATR * input.atr14;
        rawZones.push({
          zoneId: 'f3_macro_avwap',
          plane: 'MACRO_ANCHOR',
          tier: 'MACRO',
          family: 'F3_STRUCTURE_COST_BASIS',
          priceLow: Math.max(1e-6, p - half),
          priceHigh: p + half,
          strength01: computeBridgeSpatialProximity01(input.spot, p, input.atr14),
          direction: neutralF2F3 ? 0 : directionRelativeToSpot(input.spot, p),
        });
      }

      // 3.2 Session key levels -> SESSION_EXTREME plane
      const sess = f3?.sessionLevels;
      const sessionEntries: readonly (readonly [string, number | null | undefined, 'TACTICAL' | 'MACRO'])[] = [
        ['pdh', sess?.pdh, 'TACTICAL'],
        ['pdl', sess?.pdl, 'TACTICAL'],
        ['pdc', sess?.pdc, 'MACRO'],
        ['ibh', sess?.ibh, 'TACTICAL'],
        ['ibl', sess?.ibl, 'TACTICAL'],
        ['pmh', sess?.pmh, 'TACTICAL'],
        ['pml', sess?.pml, 'TACTICAL'],
      ];
      let bestSessStrength = Number.NaN;
      let bestSessDir: FamilyDirection = 0;
      if (spotValid && atrValid) {
        const halfSess = BRIDGE_SESSION_BAND_HALF_ATR * input.atr14;
        for (const [key, lvl, tier] of sessionEntries) {
          if (!isPositiveFinite(lvl)) {
            continue;
          }
          const s = computeBridgeSpatialProximity01(input.spot, lvl, input.atr14);
          const d = neutralF2F3 ? 0 : directionRelativeToSpot(input.spot, lvl);
          if (!Number.isFinite(bestSessStrength) || s > bestSessStrength) {
            bestSessStrength = s;
            bestSessDir = d;
          }
          rawZones.push({
            zoneId: `f3_session_${key}`,
            plane: 'SESSION_EXTREME',
            tier,
            family: 'F3_STRUCTURE_COST_BASIS',
            priceLow: Math.max(1e-6, lvl - halfSess),
            priceHigh: lvl + halfSess,
            strength01: s,
            direction: d,
          });
        }
      }
      if (Number.isFinite(bestSessStrength)) {
        pushObs(
          observations,
          'f3_session_key_levels',
          'F3_STRUCTURE_COST_BASIS',
          'OBSERVED',
          bestSessStrength,
          bestSessDir,
        );
      } else {
        pushObs(
          observations,
          'f3_session_key_levels',
          'F3_STRUCTURE_COST_BASIS',
          'MISSING',
          Number.NaN,
          0,
        );
      }

      // 3.3 Volume Profile nodes -> TACTICAL_STRUCTURE / MACRO_ANCHOR planes
      const vp = f3?.volumeProfile;
      let bestVpStrength = Number.NaN;
      let bestVpDir: FamilyDirection = 0;
      if (spotValid && atrValid && vp !== undefined) {
        const halfTac = BRIDGE_TACTICAL_BAND_HALF_ATR * input.atr14;
        const halfMac = BRIDGE_MACRO_BAND_HALF_ATR * input.atr14;
        const namedVp: readonly (readonly [string, number | null | undefined])[] = [
          ['poc', vp.poc],
          ['vah', vp.vah],
          ['val', vp.val],
        ];
        for (const [k, lvl] of namedVp) {
          if (!isPositiveFinite(lvl)) {
            continue;
          }
          const s = computeBridgeSpatialProximity01(input.spot, lvl, input.atr14);
          const d = neutralF2F3 ? 0 : directionRelativeToSpot(input.spot, lvl);
          if (!Number.isFinite(bestVpStrength) || s > bestVpStrength) {
            bestVpStrength = s;
            bestVpDir = d;
          }
          rawZones.push({
            zoneId: `f3_vp_${k}`,
            plane: 'TACTICAL_STRUCTURE',
            tier: 'TACTICAL',
            family: 'F3_STRUCTURE_COST_BASIS',
            priceLow: Math.max(1e-6, lvl - halfTac),
            priceHigh: lvl + halfTac,
            strength01: s,
            direction: d,
          });
        }
        if (isPositiveFinite(vp.poc)) {
          const s = computeBridgeSpatialProximity01(input.spot, vp.poc, input.atr14);
          rawZones.push({
            zoneId: 'f3_macro_vp_poc',
            plane: 'MACRO_ANCHOR',
            tier: 'MACRO',
            family: 'F3_STRUCTURE_COST_BASIS',
            priceLow: Math.max(1e-6, vp.poc - halfMac),
            priceHigh: vp.poc + halfMac,
            strength01: s,
            direction: neutralF2F3 ? 0 : directionRelativeToSpot(input.spot, vp.poc),
          });
        }
        for (const hvn of vp.hvnPrices ?? []) {
          if (!isPositiveFinite(hvn)) {
            continue;
          }
          const s = computeBridgeSpatialProximity01(input.spot, hvn, input.atr14);
          const d = neutralF2F3 ? 0 : directionRelativeToSpot(input.spot, hvn);
          if (!Number.isFinite(bestVpStrength) || s > bestVpStrength) {
            bestVpStrength = s;
            bestVpDir = d;
          }
        }
      }
      if (Number.isFinite(bestVpStrength)) {
        pushObs(
          observations,
          'f3_multi_horizon_vp_nodes',
          'F3_STRUCTURE_COST_BASIS',
          'OBSERVED',
          bestVpStrength,
          bestVpDir,
        );
      } else {
        pushObs(
          observations,
          'f3_multi_horizon_vp_nodes',
          'F3_STRUCTURE_COST_BASIS',
          'MISSING',
          Number.NaN,
          0,
        );
      }
    }
  }

  // --- F4A: Realized Volatility (estrictamente separada de F4B) ---
  {
    const f4a = input.f4a;
    const isStale = feedIsStale || f4a?.stale === true;
    if (isStale) {
      pushObs(
        observations,
        'f4a_realized_vol_5m_rth',
        'F4A_REALIZED_VOLATILITY',
        'STALE',
        Number.NaN,
        0,
      );
      pushObs(
        observations,
        'f4a_yang_zhang_daily_vol',
        'F4A_REALIZED_VOLATILITY',
        'STALE',
        Number.NaN,
        0,
      );
    } else {
      if (isPositiveFinite(f4a?.realizedVol5mAnnualized)) {
        pushObs(
          observations,
          'f4a_realized_vol_5m_rth',
          'F4A_REALIZED_VOLATILITY',
          'OBSERVED',
          Math.tanh(f4a.realizedVol5mAnnualized / BRIDGE_REALIZED_VOL_TANH_SCALE),
          0,
        );
      } else {
        pushObs(
          observations,
          'f4a_realized_vol_5m_rth',
          'F4A_REALIZED_VOLATILITY',
          'MISSING',
          Number.NaN,
          0,
        );
      }

      if (isPositiveFinite(f4a?.yangZhangVolAnnualized)) {
        pushObs(
          observations,
          'f4a_yang_zhang_daily_vol',
          'F4A_REALIZED_VOLATILITY',
          'OBSERVED',
          Math.tanh(f4a.yangZhangVolAnnualized / BRIDGE_REALIZED_VOL_TANH_SCALE),
          0,
        );
      } else {
        pushObs(
          observations,
          'f4a_yang_zhang_daily_vol',
          'F4A_REALIZED_VOLATILITY',
          'MISSING',
          Number.NaN,
          0,
        );
      }
    }
  }

  // --- F4B: Derivatives & Positioning (estrictamente separada de F4A; feeds DERIVATIVES_WALL plane) ---
  if (derivativesSupported) {
    const f4b = input.f4b;
    const isStale = feedIsStale || f4b?.stale === true;
    if (f4b?.availabilityOverride !== undefined) {
      pushObs(
        observations,
        'f4b_dealer_gex_gamma_wall',
        'F4B_DERIVATIVES_POSITIONING',
        f4b.availabilityOverride,
        Number.NaN,
        0,
      );
      pushObs(
        observations,
        'f4b_iv_surface_vrp_spread',
        'F4B_DERIVATIVES_POSITIONING',
        f4b.availabilityOverride,
        Number.NaN,
        0,
      );
    } else if (isStale) {
      pushObs(
        observations,
        'f4b_dealer_gex_gamma_wall',
        'F4B_DERIVATIVES_POSITIONING',
        'STALE',
        Number.NaN,
        0,
      );
      pushObs(
        observations,
        'f4b_iv_surface_vrp_spread',
        'F4B_DERIVATIVES_POSITIONING',
        'STALE',
        Number.NaN,
        0,
      );
    } else {
      let gNorm = Number.NaN;
      if (isFiniteNum(f4b?.netGexNormalized) && f4b.netGexNormalized >= -1 && f4b.netGexNormalized <= 1) {
        gNorm = f4b.netGexNormalized;
      } else if (isFiniteNum(f4b?.netGex) && isPositiveFinite(f4b.dollarVol20d)) {
        gNorm = Math.tanh(f4b.netGex / (0.01 * f4b.dollarVol20d));
      }

      let bestWallProx = Number.NaN;
      if (spotValid && atrValid && f4b !== undefined) {
        const halfTac = BRIDGE_TACTICAL_BAND_HALF_ATR * input.atr14;
        const halfMac = BRIDGE_MACRO_BAND_HALF_ATR * input.atr14;

        if (isPositiveFinite(f4b.callWallStrike)) {
          const s = computeBridgeSpatialProximity01(input.spot, f4b.callWallStrike, input.atr14);
          bestWallProx = Number.isFinite(bestWallProx) ? Math.max(bestWallProx, s) : s;
          rawZones.push({
            zoneId: 'f4b_call_wall',
            plane: 'DERIVATIVES_WALL',
            tier: 'TACTICAL',
            family: 'F4B_DERIVATIVES_POSITIONING',
            priceLow: Math.max(1e-6, f4b.callWallStrike - halfTac),
            priceHigh: f4b.callWallStrike + halfTac,
            strength01: s,
            direction: -1,
          });
        }
        if (isPositiveFinite(f4b.putWallStrike)) {
          const s = computeBridgeSpatialProximity01(input.spot, f4b.putWallStrike, input.atr14);
          bestWallProx = Number.isFinite(bestWallProx) ? Math.max(bestWallProx, s) : s;
          rawZones.push({
            zoneId: 'f4b_put_wall',
            plane: 'DERIVATIVES_WALL',
            tier: 'TACTICAL',
            family: 'F4B_DERIVATIVES_POSITIONING',
            priceLow: Math.max(1e-6, f4b.putWallStrike - halfTac),
            priceHigh: f4b.putWallStrike + halfTac,
            strength01: s,
            direction: 1,
          });
        }
        if (isPositiveFinite(f4b.zeroGammaStrike)) {
          const s = computeBridgeSpatialProximity01(input.spot, f4b.zeroGammaStrike, input.atr14);
          bestWallProx = Number.isFinite(bestWallProx) ? Math.max(bestWallProx, s) : s;
          rawZones.push({
            zoneId: 'f4b_zero_gamma',
            plane: 'DERIVATIVES_WALL',
            tier: 'MACRO',
            family: 'F4B_DERIVATIVES_POSITIONING',
            priceLow: Math.max(1e-6, f4b.zeroGammaStrike - halfMac),
            priceHigh: f4b.zeroGammaStrike + halfMac,
            strength01: s,
            direction: 0,
          });
        }
      }

      const gexStrength =
        Number.isFinite(gNorm) && Number.isFinite(bestWallProx)
          ? Math.max(Math.abs(gNorm), bestWallProx)
          : Number.isFinite(gNorm)
            ? Math.abs(gNorm)
            : bestWallProx;
      if (Number.isFinite(gexStrength)) {
        pushObs(
          observations,
          'f4b_dealer_gex_gamma_wall',
          'F4B_DERIVATIVES_POSITIONING',
          'OBSERVED',
          gexStrength,
          Number.isFinite(gNorm) ? directionFromSigned(gNorm) : 0,
        );
      } else {
        pushObs(
          observations,
          'f4b_dealer_gex_gamma_wall',
          'F4B_DERIVATIVES_POSITIONING',
          'MISSING',
          Number.NaN,
          0,
        );
      }

      if (isFiniteNum(f4b?.vrpSpreadDec)) {
        pushObs(
          observations,
          'f4b_iv_surface_vrp_spread',
          'F4B_DERIVATIVES_POSITIONING',
          'OBSERVED',
          Math.tanh(Math.abs(f4b.vrpSpreadDec) / BRIDGE_VRP_TANH_SCALE),
          directionFromSigned(f4b.vrpSpreadDec),
        );
      } else {
        pushObs(
          observations,
          'f4b_iv_surface_vrp_spread',
          'F4B_DERIVATIVES_POSITIONING',
          'MISSING',
          Number.NaN,
          0,
        );
      }
    }
  }

  // --- F5: Macro & Catalysts ---
  {
    const f5 = input.f5;
    const isStale = feedIsStale || f5?.stale === true;
    const cclApplicable = f5?.cclApplicable ?? input.marketProfile !== 'US_EQUITY_OPTIONS';

    if (isStale) {
      pushObs(
        observations,
        'f5_vix_skew_macro_regime',
        'F5_MACRO_CATALYSTS',
        'STALE',
        Number.NaN,
        0,
      );
      pushObs(
        observations,
        'f5_ccl_loo_benchmark_basis',
        'F5_MACRO_CATALYSTS',
        cclApplicable ? 'STALE' : 'NOT_APPLICABLE',
        Number.NaN,
        0,
      );
    } else {
      let vixStrength = Number.NaN;
      if (
        isFiniteNum(f5?.vixPositionSizeMultiplier) &&
        f5.vixPositionSizeMultiplier >= 0 &&
        f5.vixPositionSizeMultiplier <= 1
      ) {
        vixStrength = f5.vixPositionSizeMultiplier;
      } else if (isPositiveFinite(f5?.vixLevel)) {
        vixStrength = Math.exp(-Math.max(0, f5.vixLevel - 15) / 25);
      }
      if (Number.isFinite(vixStrength)) {
        const vixDir: FamilyDirection =
          f5?.tailRiskAlert === true
            ? -1
            : vixStrength >= 0.7
              ? 1
              : vixStrength <= 0.4
                ? -1
                : 0;
        pushObs(
          observations,
          'f5_vix_skew_macro_regime',
          'F5_MACRO_CATALYSTS',
          'OBSERVED',
          vixStrength,
          vixDir,
        );
      } else {
        pushObs(
          observations,
          'f5_vix_skew_macro_regime',
          'F5_MACRO_CATALYSTS',
          cclApplicable ? 'NOT_APPLICABLE' : 'MISSING',
          Number.NaN,
          0,
        );
      }

      if (!cclApplicable) {
        pushObs(
          observations,
          'f5_ccl_loo_benchmark_basis',
          'F5_MACRO_CATALYSTS',
          'NOT_APPLICABLE',
          Number.NaN,
          0,
        );
      } else if (isFiniteNum(f5?.cclBasisZScore)) {
        pushObs(
          observations,
          'f5_ccl_loo_benchmark_basis',
          'F5_MACRO_CATALYSTS',
          'OBSERVED',
          Math.tanh(Math.abs(f5.cclBasisZScore) / BRIDGE_CCL_ZSCORE_TANH_SCALE),
          directionFromSigned(-f5.cclBasisZScore),
        );
      } else {
        pushObs(
          observations,
          'f5_ccl_loo_benchmark_basis',
          'F5_MACRO_CATALYSTS',
          'MISSING',
          Number.NaN,
          0,
        );
      }
    }
  }

  // --- F6: Cross-Sectional Context ---
  {
    const f6 = input.f6;
    const isStale = feedIsStale || f6?.stale === true;
    if (isStale) {
      pushObs(
        observations,
        'f6_sector_relative_strength',
        'F6_CROSS_SECTIONAL_CONTEXT',
        'STALE',
        Number.NaN,
        0,
      );
    } else if (isFiniteNum(f6?.relativeStrengthExcessReturn)) {
      pushObs(
        observations,
        'f6_sector_relative_strength',
        'F6_CROSS_SECTIONAL_CONTEXT',
        'OBSERVED',
        Math.tanh(Math.abs(f6.relativeStrengthExcessReturn) / BRIDGE_RS_EXCESS_TANH_SCALE),
        directionFromSigned(f6.relativeStrengthExcessReturn),
      );
    } else {
      pushObs(
        observations,
        'f6_sector_relative_strength',
        'F6_CROSS_SECTIONAL_CONTEXT',
        'MISSING',
        Number.NaN,
        0,
      );
    }
  }

  // --- F7: Microstructure & Liquidity (STRICTLY Level-1 controls ONLY; ZERO EXPERIMENT_ONLY!) ---
  let f7EffectiveCostBps = Number.NaN;
  const bymaGate = input.f7?.bymaLiteGate ?? null;
  {
    const f7 = input.f7;
    const f7Stale = feedIsStale || f7?.stale === true || feedState === 'RECOVERING';
    const feedHardBlocked =
      feedState === 'DISCONNECTED' || feedState === 'CONNECTING' || feedState === 'WARMUP';
    const feedDegraded = feedState === 'DEGRADED';
    const bymaAbstain = bymaGate?.gateStatus === 'ABSTAIN';
    const bymaDegraded = bymaGate?.gateStatus === 'DEGRADED';

    if (feedIsStale || feedState === 'RECOVERING') {
      reasons.push('F7_FEED_STALE');
    } else if (feedIsNotSynced) {
      reasons.push('F7_FEED_NOT_SYNCHRONIZED');
    }

    if (bymaAbstain) {
      reasons.push('F7_BYMA_LITE_ABSTAIN');
    } else if (bymaDegraded) {
      reasons.push('F7_BYMA_LITE_DEGRADED');
    }

    if (f7Stale) {
      pushObs(
        observations,
        'f7_walk_the_book_pretrade_cost',
        'F7_MICROSTRUCTURE_LIQUIDITY',
        'STALE',
        Number.NaN,
        0,
      );
    } else if (feedHardBlocked || bymaAbstain) {
      pushObs(
        observations,
        'f7_walk_the_book_pretrade_cost',
        'F7_MICROSTRUCTURE_LIQUIDITY',
        'MISSING',
        Number.NaN,
        0,
      );
    } else {
      let bboSpreadBps = Number.NaN;
      let bboLockedOrCrossed = false;
      if (isFiniteNum(f7?.bboSpreadBps) && f7.bboSpreadBps >= 0) {
        bboSpreadBps = f7.bboSpreadBps;
      } else if (isPositiveFinite(f7?.bestBid) && isPositiveFinite(f7.bestAsk)) {
        const bboState = computeBboSpreadState(
          { bidPrice: f7.bestBid, bidSize: 1, askPrice: f7.bestAsk, askSize: 1 },
          true,
        );
        if (bboState.isLockedOrCrossed) {
          bboLockedOrCrossed = true;
          reasons.push('F7_LOCKED_OR_CROSSED_BBO');
        } else if (Number.isFinite(bboState.spreadBps) && bboState.spreadBps >= 0) {
          bboSpreadBps = bboState.spreadBps;
        }
      }

      if (bboLockedOrCrossed) {
        pushObs(
          observations,
          'f7_walk_the_book_pretrade_cost',
          'F7_MICROSTRUCTURE_LIQUIDITY',
          'MISSING',
          Number.NaN,
          0,
        );
      } else {
        const wtbCostBps = resolveWtbCostBpsFromL2(input);
        const fhtSpreadBps =
          bymaGate !== null && isFiniteNum(bymaGate.fhtSpreadBps) && bymaGate.fhtSpreadBps >= 0
            ? bymaGate.fhtSpreadBps
            : Number.NaN;

        const costCandidates: number[] = [];
        if (Number.isFinite(wtbCostBps)) {
          costCandidates.push(wtbCostBps);
        }
        if (Number.isFinite(bboSpreadBps)) {
          costCandidates.push(bboSpreadBps);
        }
        if (Number.isFinite(fhtSpreadBps)) {
          costCandidates.push(fhtSpreadBps);
        }

        if (costCandidates.length > 0) {
          f7EffectiveCostBps = Math.max(...costCandidates);
          const rawQuality = Math.exp(-f7EffectiveCostBps / BRIDGE_F7_COST_DECAY_BPS);
          const quality01 =
            bymaDegraded || feedDegraded
              ? Math.min(rawQuality, BRIDGE_F7_BYMA_DEGRADED_CAP)
              : rawQuality;
          pushObs(
            observations,
            'f7_walk_the_book_pretrade_cost',
            'F7_MICROSTRUCTURE_LIQUIDITY',
            'OBSERVED',
            quality01,
            0,
          );
        } else {
          pushObs(
            observations,
            'f7_walk_the_book_pretrade_cost',
            'F7_MICROSTRUCTURE_LIQUIDITY',
            'MISSING',
            Number.NaN,
            0,
          );
        }
      }
    }
  }

  // 2. Vector estructurado de 8 familias (HardMax intra-familia, Manski [0, 1], prior: null)
  const familyVector = computeStructuredFamilyVector(observations, supportedFamilies);
  if (familyVector.status === 'ABSTAIN') {
    reasons.push('NO_OBSERVED_FAMILIES');
  } else if (familyVector.status === 'DEGRADED') {
    reasons.push('PARTIAL_FAMILY_COVERAGE');
  }

  // 3. Diagnóstico espectral N_eff (política estricta: solo sobre matriz histórica real T x F)
  const redundancy: RedundancyDiagnostics =
    input.featureHistoryMatrix !== undefined &&
    input.featureHistoryMatrix !== null &&
    input.featureHistoryMatrix.length > 0
      ? computeEigenvalueNeffRedundancy(input.featureHistoryMatrix)
      : emptyInsufficientRedundancy();

  if (redundancy.status === 'INSUFFICIENT_SAMPLE') {
    reasons.push('REDUNDANCY_INSUFFICIENT_SAMPLE');
  } else if (redundancy.status === 'LOW_SAMPLE_WARNING') {
    reasons.push('REDUNDANCY_LOW_SAMPLE_WARNING');
  }

  // 4. Fusión visual de zonas en 4 planos con histéresis determinista (0.08)
  const visualZones = mergeVisualConfluenceZones(rawZones, {
    atr14: input.atr14,
    spot: input.spot,
    ...(input.mergeDistAtr !== undefined ? { mergeDistAtr: input.mergeDistAtr } : {}),
    ...(input.maxTacticalZones !== undefined ? { maxTacticalZones: input.maxTacticalZones } : {}),
    ...(input.maxMacroZones !== undefined ? { maxMacroZones: input.maxMacroZones } : {}),
    ...(input.hysteresisBonus !== undefined ? { hysteresisBonus: input.hysteresisBonus } : {}),
    ...(input.prevSelectedZoneIds !== undefined
      ? { prevSelectedZoneIds: input.prevSelectedZoneIds }
      : {}),
  });
  if (visualZones.status === 'ABSTAIN') {
    reasons.push('VISUAL_ZONES_ABSTAIN');
  }

  let status: Dr7ConfluenceStatus;
  if (familyVector.status === 'ABSTAIN') {
    status = 'ABSTAIN';
  } else if (
    familyVector.status === 'DEGRADED' ||
    visualZones.status === 'ABSTAIN' ||
    feedIsNotSynced ||
    bymaGate?.gateStatus === 'DEGRADED' ||
    bymaGate?.gateStatus === 'ABSTAIN'
  ) {
    status = 'DEGRADED';
  } else {
    status = 'VALID';
  }

  if (reasons.length === 0) {
    reasons.push('OK');
  }

  return {
    schemaVersion: DR7_BRIDGE_SCHEMA_VERSION,
    registryId: CANONICAL_QOT_REGISTRY_ID,
    registryVersion: CANONICAL_QOT_REGISTRY_VERSION,
    timestampUnit: 'UTC_SECONDS',
    symbol: input.symbol,
    marketProfile: input.marketProfile,
    timeframe: input.timeframe,
    emitUtcSec: input.emitUtcSec,
    status,
    prior: null,
    manskiBoundsScale: 'UNIT_0_1',
    governance: LEVEL1_GOVERNANCE_META,
    pitValid: true,
    pitReport,
    dagValid: true,
    dagFeatureCount: CANONICAL_QOT_FEATURE_REGISTRY.length,
    dagTopologicalOrderLength: dagValidation.topologicalOrder.length,
    feedState,
    familyVector,
    redundancy,
    visualZones,
    f7EffectiveCostBps,
    reasonCodes: dedupeBridgeReasons(reasons),
  };
}

/**
 * Frontera DTO estricta para `Dr7ConfluenceSnapshot` (`NaN`/`±Infinity` -> `null`).
 */
export function toDr7ConfluenceSnapshotDto(
  snapshot: Dr7ConfluenceSnapshot,
): Dr7ConfluenceSnapshotDto {
  return {
    schemaVersion: snapshot.schemaVersion,
    registryId: snapshot.registryId,
    registryVersion: snapshot.registryVersion,
    timestampUnit: snapshot.timestampUnit,
    symbol: snapshot.symbol,
    marketProfile: snapshot.marketProfile,
    timeframe: snapshot.timeframe,
    emitUtcSec: toDtoNullable(snapshot.emitUtcSec),
    status: snapshot.status,
    prior: null,
    manskiBoundsScale: snapshot.manskiBoundsScale,
    governance: snapshot.governance,
    pitValid: snapshot.pitValid,
    pitReport: snapshot.pitReport,
    dagValid: snapshot.dagValid,
    dagFeatureCount: snapshot.dagFeatureCount,
    dagTopologicalOrderLength: snapshot.dagTopologicalOrderLength,
    feedState: snapshot.feedState,
    familyVector: toStructuredConfluenceVectorDto(snapshot.familyVector),
    redundancy: toRedundancyDiagnosticsDto(snapshot.redundancy),
    visualZones: snapshot.visualZones,
    f7EffectiveCostBps: toDtoNullable(snapshot.f7EffectiveCostBps),
    reasonCodes: snapshot.reasonCodes,
  };
}
