/**
 * Pieza F2-4 — Fusión Visual Determinista de Zonas en 4 Planos con Histéresis (DR-7).
 *
 * Garantías:
 *  - Requiere `atr14 > 0` y `spot > 0` finitos (cero fabricación de ATR; ante fallo devuelve `ABSTAIN`).
 *  - Fusión por componentes conexas (`solape` o distancia entre centros `<= mergeDistAtr * atr14`)
 *    dentro de cada tier (`TACTICAL` / `MACRO`), 100 % invariante al orden de entrada.
 *  - Fuerza agregada por `HardMax` por familia única (cero doble conteo) conservando los 4 planos.
 *  - Presupuesto visual estricto (`<= maxTacticalZones` = 4, `<= maxMacroZones` = 2) e histéresis
 *    anti-parpadeo (`hysteresisBonus = 0.08`).
 */

import {
  ECONOMIC_FAMILY_IDS,
  VISUAL_PLANES,
  type EconomicFamilyId,
  type MergedVisualZone,
  type RawStructuralZone,
  type VisualPlane,
  type VisualZoneMergeReasonCode,
  type VisualZoneMergeResult,
  type VisualZoneTier,
} from './types.js';

export const DEFAULT_MERGE_DIST_ATR = 0.35;
export const DEFAULT_MAX_TACTICAL_ZONES = 4;
export const DEFAULT_MAX_MACRO_ZONES = 2;
export const DEFAULT_HYSTERESIS_BONUS = 0.08;

export interface VisualZoneMergeConfig {
  readonly atr14: number;
  readonly spot: number;
  readonly mergeDistAtr?: number;
  readonly maxTacticalZones?: number;
  readonly maxMacroZones?: number;
  readonly hysteresisBonus?: number;
  readonly prevSelectedZoneIds?: readonly string[];
}

function dedupeReasons(codes: readonly VisualZoneMergeReasonCode[]): readonly VisualZoneMergeReasonCode[] {
  const out: VisualZoneMergeReasonCode[] = [];
  for (const c of codes) {
    if (!out.includes(c)) {
      out.push(c);
    }
  }
  return out;
}

function compareLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isValidZone(zone: RawStructuralZone): boolean {
  if (zone.zoneId.trim().length === 0) {
    return false;
  }
  if (
    !Number.isFinite(zone.priceLow) ||
    !Number.isFinite(zone.priceHigh) ||
    !Number.isFinite(zone.strength01)
  ) {
    return false;
  }
  if (zone.priceLow <= 0 || zone.priceHigh < zone.priceLow) {
    return false;
  }
  if (zone.strength01 < 0 || zone.strength01 > 1) {
    return false;
  }
  return true;
}

function zoneCenter(zone: RawStructuralZone): number {
  return 0.5 * (zone.priceLow + zone.priceHigh);
}

function shouldMergePair(a: RawStructuralZone, b: RawStructuralZone, mergeDistPrice: number): boolean {
  const overlaps = a.priceLow <= b.priceHigh && b.priceLow <= a.priceHigh;
  if (overlaps) {
    return true;
  }
  return Math.abs(zoneCenter(a) - zoneCenter(b)) <= mergeDistPrice + 1e-12;
}

function mergeTierZones(
  tierZones: readonly RawStructuralZone[],
  tier: VisualZoneTier,
  atr14: number,
  spot: number,
  mergeDistPrice: number,
  hysteresisBonus: number,
  prevSet: ReadonlySet<string>,
): readonly MergedVisualZone[] {
  const n = tierZones.length;
  if (n === 0) {
    return [];
  }

  // Componentes conexas sobre relación simétrica `shouldMergePair` -> 100% invariante al orden de entrada
  const visited = new Array<boolean>(n).fill(false);
  const clusters: RawStructuralZone[][] = [];

  for (let i = 0; i < n; i += 1) {
    if (visited[i]) {
      continue;
    }
    const comp: RawStructuralZone[] = [];
    const queue: number[] = [i];
    visited[i] = true;

    while (queue.length > 0) {
      const idx = queue.shift();
      if (idx === undefined) {
        continue;
      }
      const curr = tierZones[idx];
      if (curr === undefined) {
        continue;
      }
      comp.push(curr);
      for (let j = 0; j < n; j += 1) {
        if (visited[j]) {
          continue;
        }
        const cand = tierZones[j];
        if (cand !== undefined && shouldMergePair(curr, cand, mergeDistPrice)) {
          visited[j] = true;
          queue.push(j);
        }
      }
    }
    clusters.push(comp);
  }

  const merged: MergedVisualZone[] = [];
  for (const comp of clusters) {
    // Orden determinista de miembros por (strength01 DESC, zoneId ASC)
    const sortedMembers = [...comp].sort((a, b) => {
      if (b.strength01 !== a.strength01) {
        return b.strength01 - a.strength01;
      }
      return a.zoneId < b.zoneId ? -1 : a.zoneId > b.zoneId ? 1 : 0;
    });
    const dominant = sortedMembers[0];
    if (dominant === undefined) {
      continue;
    }

    let priceLow = Number.POSITIVE_INFINITY;
    let priceHigh = Number.NEGATIVE_INFINITY;
    let weightedCenterNum = 0;
    let weightSum = 0;
    let unweightedCenterSum = 0;

    // HardMax por familia única (cero doble conteo)
    const familyHardMax = new Map<EconomicFamilyId, number>();
    const planeSet = new Set<VisualPlane>();

    for (const z of sortedMembers) {
      if (z.priceLow < priceLow) {
        priceLow = z.priceLow;
      }
      if (z.priceHigh > priceHigh) {
        priceHigh = z.priceHigh;
      }
      const c = zoneCenter(z);
      weightedCenterNum += c * z.strength01;
      weightSum += z.strength01;
      unweightedCenterSum += c;

      const prevFamMax = familyHardMax.get(z.family);
      if (prevFamMax === undefined || z.strength01 > prevFamMax) {
        familyHardMax.set(z.family, z.strength01);
      }
      planeSet.add(z.plane);
    }

    const centerPrice =
      weightSum > 0 ? weightedCenterNum / weightSum : unweightedCenterSum / sortedMembers.length;

    let strength01 = 0;
    for (const famStrength of familyHardMax.values()) {
      if (famStrength > strength01) {
        strength01 = famStrength;
      }
    }

    const memberZoneIds = [...new Set(sortedMembers.map((z) => z.zoneId))].sort(compareLex);
    const memberFamilies = ECONOMIC_FAMILY_IDS.filter((f) => familyHardMax.has(f));
    const planes = VISUAL_PLANES.filter((p) => planeSet.has(p));

    const canonicalZoneId = dominant.zoneId;
    const isStickyFromPrevFrame =
      prevSet.has(canonicalZoneId) || memberZoneIds.some((id) => prevSet.has(id));
    const effectiveScore = strength01 + (isStickyFromPrevFrame ? hysteresisBonus : 0);
    const distanceToSpotAtr = Math.abs(centerPrice - spot) / atr14;

    merged.push({
      zoneId: canonicalZoneId,
      plane: dominant.plane,
      planes,
      tier,
      priceLow,
      priceHigh,
      centerPrice,
      strength01,
      effectiveScore,
      distanceToSpotAtr,
      memberZoneIds,
      memberFamilies,
      isStickyFromPrevFrame,
    });
  }

  // Ranking determinista: effectiveScore DESC, distanceToSpotAtr ASC, zoneId ASC
  merged.sort((a, b) => {
    if (b.effectiveScore !== a.effectiveScore) {
      return b.effectiveScore - a.effectiveScore;
    }
    if (a.distanceToSpotAtr !== b.distanceToSpotAtr) {
      return a.distanceToSpotAtr - b.distanceToSpotAtr;
    }
    return a.zoneId < b.zoneId ? -1 : a.zoneId > b.zoneId ? 1 : 0;
  });

  return merged;
}

/**
 * Fusiona zonas estructurales crudas en 4 planos con presupuesto visual estricto (`<= 4` tácticas,
 * `<= 2` macro) e histéresis anti-parpadeo entre frames.
 */
export function mergeVisualConfluenceZones(
  zones: readonly RawStructuralZone[],
  config: VisualZoneMergeConfig,
): VisualZoneMergeResult {
  const mergeDistAtr = config.mergeDistAtr ?? DEFAULT_MERGE_DIST_ATR;
  const maxTacticalZones = config.maxTacticalZones ?? DEFAULT_MAX_TACTICAL_ZONES;
  const maxMacroZones = config.maxMacroZones ?? DEFAULT_MAX_MACRO_ZONES;
  const hysteresisBonus = config.hysteresisBonus ?? DEFAULT_HYSTERESIS_BONUS;

  if (
    !Number.isFinite(config.atr14) ||
    config.atr14 <= 0 ||
    !Number.isFinite(config.spot) ||
    config.spot <= 0
  ) {
    return {
      status: 'ABSTAIN',
      tacticalZones: [],
      macroZones: [],
      allSelectedZones: [],
      mergedClusterCount: 0,
      droppedCount: zones.length,
      reasonCodes: ['INVALID_ATR_OR_SPOT'],
    };
  }

  if (
    !Number.isFinite(mergeDistAtr) ||
    mergeDistAtr < 0 ||
    !Number.isInteger(maxTacticalZones) ||
    maxTacticalZones < 0 ||
    !Number.isInteger(maxMacroZones) ||
    maxMacroZones < 0 ||
    !Number.isFinite(hysteresisBonus) ||
    hysteresisBonus < 0
  ) {
    return {
      status: 'ABSTAIN',
      tacticalZones: [],
      macroZones: [],
      allSelectedZones: [],
      mergedClusterCount: 0,
      droppedCount: zones.length,
      reasonCodes: ['INVALID_MERGE_CONFIG'],
    };
  }

  const reasons: VisualZoneMergeReasonCode[] = [];
  const tacticalRaw: RawStructuralZone[] = [];
  const macroRaw: RawStructuralZone[] = [];
  let invalidDropped = 0;

  for (const z of zones) {
    if (!isValidZone(z)) {
      invalidDropped += 1;
      continue;
    }
    if (z.tier === 'TACTICAL') {
      tacticalRaw.push(z);
    } else {
      macroRaw.push(z);
    }
  }

  if (invalidDropped > 0) {
    reasons.push('INVALID_ZONE_DROPPED');
  }

  if (tacticalRaw.length === 0 && macroRaw.length === 0) {
    reasons.push('NO_VALID_ZONES');
    return {
      status: 'ABSTAIN',
      tacticalZones: [],
      macroZones: [],
      allSelectedZones: [],
      mergedClusterCount: 0,
      droppedCount: invalidDropped,
      reasonCodes: dedupeReasons(reasons),
    };
  }

  const prevSet = new Set<string>(config.prevSelectedZoneIds ?? []);
  const mergeDistPrice = mergeDistAtr * config.atr14;

  const tacticalClusters = mergeTierZones(
    tacticalRaw,
    'TACTICAL',
    config.atr14,
    config.spot,
    mergeDistPrice,
    hysteresisBonus,
    prevSet,
  );
  const macroClusters = mergeTierZones(
    macroRaw,
    'MACRO',
    config.atr14,
    config.spot,
    mergeDistPrice,
    hysteresisBonus,
    prevSet,
  );

  const selectedTactical = tacticalClusters.slice(0, maxTacticalZones);
  const selectedMacro = macroClusters.slice(0, maxMacroZones);
  const allSelectedZones = [...selectedTactical, ...selectedMacro];

  const mergedClusterCount = tacticalClusters.length + macroClusters.length;
  const budgetDropped =
    (tacticalClusters.length - selectedTactical.length) +
    (macroClusters.length - selectedMacro.length);
  const droppedCount = budgetDropped + invalidDropped;

  if (reasons.length === 0) {
    reasons.push('OK');
  }

  return {
    status: 'VALID',
    tacticalZones: selectedTactical,
    macroZones: selectedMacro,
    allSelectedZones,
    mergedClusterCount,
    droppedCount,
    reasonCodes: dedupeReasons(reasons),
  };
}
