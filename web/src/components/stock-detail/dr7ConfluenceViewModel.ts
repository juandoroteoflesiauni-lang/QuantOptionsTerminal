import type {
  Dr7ConfluenceReasonCode,
  Dr7ConfluenceSnapshotDto,
  Dr7ConfluenceStatus,
  Dr7MarketProfile,
  EconomicFamilyId,
  FamilyDirection,
  FamilyResultEntryDto,
  FeatureAvailability,
  FeedState,
  MergedVisualZone,
  PitViolationCode,
  RedundancyDiagnosticsStatus,
  RedundancyReasonCode,
  VisualPlane,
  VisualZoneMergeReasonCode,
  VisualZoneMergeStatus,
  VisualZoneTier,
} from '../../data/liveTypes';

export type Dr7UiTone = 'positive' | 'warning' | 'danger' | 'neutral' | 'muted';

export type Dr7FamilyCode = 'F1' | 'F2' | 'F3' | 'F4A' | 'F4B' | 'F5' | 'F6' | 'F7';

export type Dr7DirectionLabel = 'ALCISTA' | 'BAJISTA' | 'NEUTRAL' | '—';

export const DR7_SCALE_LABEL = 'Escala [0, 1]' as const;
export const DR7_MANSKI_LEGEND =
  'Cotas deterministas de sensibilidad (sin prior fijo)' as const;
export const DR7_EMPTY_MESSAGE = 'Sin snapshot DR-7 disponible' as const;
export const DR7_PRIOR_NOTE = 'Sin prior fijo (prior: null)' as const;
export const DR7_MAX_TACTICAL_ZONES = 4;
export const DR7_MAX_MACRO_ZONES = 2;

const MAX_PLAUSIBLE_UTC_SEC = 4_102_444_800;

export const CANONICAL_DR7_FAMILY_ORDER: readonly EconomicFamilyId[] = Object.freeze([
  'F1_PRICE_TREND',
  'F2_VOLUME_PARTICIPATION',
  'F3_STRUCTURE_COST_BASIS',
  'F4A_REALIZED_VOLATILITY',
  'F4B_DERIVATIVES_POSITIONING',
  'F5_MACRO_CATALYSTS',
  'F6_CROSS_SECTIONAL_CONTEXT',
  'F7_MICROSTRUCTURE_LIQUIDITY',
]);

interface FamilyMetaSpec {
  readonly code: Dr7FamilyCode;
  readonly shortLabel: string;
}

const FAMILY_META: Readonly<Record<EconomicFamilyId, FamilyMetaSpec>> = Object.freeze({
  F1_PRICE_TREND: { code: 'F1', shortLabel: 'F1 · Tendencia de Precio' },
  F2_VOLUME_PARTICIPATION: { code: 'F2', shortLabel: 'F2 · Volumen y Participación' },
  F3_STRUCTURE_COST_BASIS: { code: 'F3', shortLabel: 'F3 · Estructura y Costo Base' },
  F4A_REALIZED_VOLATILITY: { code: 'F4A', shortLabel: 'F4A · Volatilidad Realizada' },
  F4B_DERIVATIVES_POSITIONING: { code: 'F4B', shortLabel: 'F4B · Derivados' },
  F5_MACRO_CATALYSTS: { code: 'F5', shortLabel: 'F5 · Macro y Catalizadores' },
  F6_CROSS_SECTIONAL_CONTEXT: { code: 'F6', shortLabel: 'F6 · Contexto Relativo' },
  F7_MICROSTRUCTURE_LIQUIDITY: { code: 'F7', shortLabel: 'F7 · Liquidez Nivel 1' },
});

const MARKET_PROFILE_LABELS: Readonly<Record<Dr7MarketProfile, string>> = Object.freeze({
  US_EQUITY_OPTIONS: 'US_FULL',
  BYMA_FULL: 'BYMA_FULL',
  BYMA_LITE: 'BYMA_LITE',
  GGAL_DUAL: 'GGAL_SPECIALIST',
});

const REASON_CODE_LABELS: Readonly<Record<Dr7ConfluenceReasonCode, { readonly label: string; readonly tone: Dr7UiTone }>> =
  Object.freeze({
    OK: { label: 'Íntegro', tone: 'positive' },
    PIT_CAUSALITY_BLOCKED: { label: 'Bloqueo causalidad PIT', tone: 'danger' },
    NON_UTC_SECONDS_TIMESTAMP: { label: 'Timestamp fuera de UTC_SECONDS', tone: 'danger' },
    FEATURE_DAG_INVALID: { label: 'DAG de features inválido', tone: 'danger' },
    INVALID_SPOT_OR_ATR: { label: 'Spot o ATR(14) inválidos', tone: 'danger' },
    PARTIAL_FAMILY_COVERAGE: { label: 'Cobertura parcial de familias', tone: 'warning' },
    NO_OBSERVED_FAMILIES: { label: 'Sin familias observadas', tone: 'danger' },
    F7_FEED_STALE: { label: 'Feed F7 desactualizado (STALE)', tone: 'danger' },
    F7_FEED_NOT_SYNCHRONIZED: { label: 'Feed F7 no sincronizado', tone: 'warning' },
    F7_LOCKED_OR_CROSSED_BBO: { label: 'BBO bloqueado o cruzado', tone: 'danger' },
    F7_BYMA_LITE_DEGRADED: { label: 'Compuerta BYMA_LITE degradada', tone: 'warning' },
    F7_BYMA_LITE_ABSTAIN: { label: 'Compuerta BYMA_LITE en ABSTAIN', tone: 'danger' },
    VISUAL_ZONES_ABSTAIN: { label: 'Zonas visuales en ABSTAIN', tone: 'warning' },
    REDUNDANCY_INSUFFICIENT_SAMPLE: { label: 'N_eff: muestra insuficiente (T < 60)', tone: 'muted' },
    REDUNDANCY_LOW_SAMPLE_WARNING: { label: 'N_eff: muestra moderada (60 <= T < 252)', tone: 'warning' },
  });

const VISUAL_PLANE_LABELS: Readonly<Record<VisualPlane, string>> = Object.freeze({
  TACTICAL_STRUCTURE: 'TACTICAL_STRUCTURE',
  MACRO_ANCHOR: 'MACRO_ANCHOR',
  DERIVATIVES_WALL: 'DERIVATIVES_WALL',
  SESSION_EXTREME: 'SESSION_EXTREME',
});

export interface Dr7ReasonBadgeView {
  readonly code: Dr7ConfluenceReasonCode;
  readonly label: string;
  readonly tone: Dr7UiTone;
}

export interface Dr7GovernanceView {
  readonly level1ControlsOnly: boolean;
  readonly experimentOnlyExcluded: boolean;
  readonly executionAuthorized: boolean;
  readonly badgeLabel: string;
  readonly detailNote: string;
}

export interface Dr7PitAndDagView {
  readonly pitValid: boolean;
  readonly dagValid: boolean;
  readonly timestampUnit: 'UTC_SECONDS';
  readonly isFailClosedBlocked: boolean;
  readonly gateStatusLabel: string;
  readonly gateTone: Dr7UiTone;
  readonly dagFeatureCount: number;
  readonly dagTopologicalOrderLength: number;
  readonly pitRowsChecked: number;
  readonly pitViolationsCount: number;
  readonly pitViolationCodes: readonly PitViolationCode[];
  readonly reasonCodes: readonly Dr7ConfluenceReasonCode[];
  readonly activeReasonBadges: readonly Dr7ReasonBadgeView[];
}

export interface Dr7ManskiBoundsView {
  readonly low: number | null;
  readonly high: number | null;
  readonly width: number | null;
  readonly label: string;
  readonly widthLabel: string;
  readonly scale: 'UNIT_0_1';
  readonly scaleLabel: typeof DR7_SCALE_LABEL;
  readonly legend: typeof DR7_MANSKI_LEGEND;
  readonly prior: null;
  readonly priorNote: typeof DR7_PRIOR_NOTE;
}

export interface Dr7FamilyRowView {
  readonly family: EconomicFamilyId;
  readonly code: Dr7FamilyCode;
  readonly shortLabel: string;
  readonly availability: FeatureAvailability;
  readonly availabilityTone: Dr7UiTone;
  readonly hardMaxStrength01: number | null;
  readonly hardMaxStrengthLabel: string;
  readonly direction: FamilyDirection | null;
  readonly directionLabel: Dr7DirectionLabel;
  readonly directionTone: Dr7UiTone;
  readonly dominantFeatureId: string | null;
  readonly dominantFeatureLabel: string;
  readonly observedCount: number;
  readonly applicableCount: number;
  readonly coverageRatioLabel: string;
}

export interface Dr7RedundancyView {
  readonly status: RedundancyDiagnosticsStatus | null;
  readonly statusTone: Dr7UiTone;
  readonly sampleSizeT: number | null;
  readonly sampleSizeLabel: string;
  readonly featureCountF: number | null;
  readonly nEffParticipationRatio: number | null;
  readonly nEffParticipationRatioLabel: string;
  readonly nEntropyEffectiveRank: number | null;
  readonly nEntropyEffectiveRankLabel: string;
  readonly maxOffDiagAbsCorr: number | null;
  readonly maxOffDiagAbsCorrLabel: string;
  readonly ledWolfeShrinkageAlpha: number | null;
  readonly ledWolfeShrinkageAlphaLabel: string;
  readonly highamProjected: boolean;
  readonly reasonCodes: readonly RedundancyReasonCode[];
  readonly statusNote: string;
}

export interface Dr7VisualZonePlaneBadge {
  readonly plane: VisualPlane;
  readonly label: string;
}

export interface Dr7VisualZoneView {
  readonly zoneId: string;
  readonly tier: VisualZoneTier;
  readonly plane: VisualPlane;
  readonly planes: readonly VisualPlane[];
  readonly planeBadges: readonly Dr7VisualZonePlaneBadge[];
  readonly priceLow: number | null;
  readonly priceHigh: number | null;
  readonly centerPrice: number | null;
  readonly rangeLabel: string;
  readonly centerPriceLabel: string;
  readonly strength01: number | null;
  readonly strength01Label: string;
  readonly distanceToSpotAtr: number | null;
  readonly distanceToSpotAtrLabel: string;
  readonly memberFamilies: readonly EconomicFamilyId[];
  readonly memberFamilyCodes: readonly Dr7FamilyCode[];
  readonly isStickyFromPrevFrame: boolean;
  readonly stickyLabel: 'STICKY' | null;
}

export interface Dr7VisualZonesView {
  readonly status: VisualZoneMergeStatus | null;
  readonly tacticalZones: readonly Dr7VisualZoneView[];
  readonly macroZones: readonly Dr7VisualZoneView[];
  readonly droppedCount: number;
  readonly mergedClusterCount: number;
  readonly reasonCodes: readonly VisualZoneMergeReasonCode[];
  readonly abstainMessage: string | null;
}

export interface Dr7ConfluenceViewModel {
  readonly available: boolean;
  readonly emptyMessage: string | null;
  readonly symbol: string;
  readonly timeframe: string;
  readonly status: Dr7ConfluenceStatus | null;
  readonly statusTone: Dr7UiTone;
  readonly marketProfile: Dr7MarketProfile | null;
  readonly marketProfileLabel: string;
  readonly feedState: FeedState | null;
  readonly emitUtcSec: number | null;
  readonly emitUtcLabel: string;
  readonly registryLabel: string;
  readonly scaleLabel: typeof DR7_SCALE_LABEL;
  readonly manskiBoundsScale: 'UNIT_0_1';
  readonly prior: null;
  readonly priorNote: typeof DR7_PRIOR_NOTE;
  readonly meanAvailableStrength01: number | null;
  readonly meanAvailableStrengthLabel: string;
  readonly manskiBounds: Dr7ManskiBoundsView;
  readonly manskiBoundsLabel: string;
  readonly manskiWidthLabel: string;
  readonly manskiLegend: typeof DR7_MANSKI_LEGEND;
  readonly applicableCoverage: number | null;
  readonly applicableCoverageLabel: string;
  readonly systemCoverage: number | null;
  readonly systemCoverageLabel: string;
  readonly applicableFamiliesCount: number;
  readonly observedFamiliesCount: number;
  readonly totalFamiliesCount: number;
  readonly notSupportedFamiliesCount: number;
  readonly coverageDetailLabel: string;
  readonly contradictionIndex: number | null;
  readonly contradictionLabel: string;
  readonly bullishFamiliesCount: number;
  readonly bearishFamiliesCount: number;
  readonly f7EffectiveCostBps: number | null;
  readonly f7EffectiveCostLabel: string;
  readonly governance: Dr7GovernanceView;
  readonly pitAndDag: Dr7PitAndDagView;
  readonly families: readonly Dr7FamilyRowView[];
  readonly redundancy: Dr7RedundancyView;
  readonly visualZones: Dr7VisualZonesView;
}

export function isDr7FiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function normalizeZero(value: number): number {
  return Object.is(value, -0) || Math.abs(value) < 1e-12 ? 0 : value;
}

export function formatDr7Unit01(value: number | null | undefined, decimals = 2): string {
  if (!isDr7FiniteNumber(value)) return '—';
  return normalizeZero(value).toFixed(decimals);
}

export function formatDr7Percent(fraction: number | null | undefined): string {
  if (!isDr7FiniteNumber(fraction)) return '—';
  const pct = normalizeZero(fraction * 100);
  if (!Number.isFinite(pct)) return '—';
  if (Math.abs(pct - Math.round(pct)) < 1e-6) {
    return `${Math.round(pct).toFixed(0)}%`;
  }
  return `${pct.toFixed(1)}%`;
}

export function formatDr7Price(value: number | null | undefined, decimals = 2): string {
  if (!isDr7FiniteNumber(value)) return '—';
  return normalizeZero(value).toFixed(decimals);
}

export function formatDr7Bps(value: number | null | undefined, decimals = 1): string {
  if (!isDr7FiniteNumber(value)) return '—';
  return `${normalizeZero(value).toFixed(decimals)} bps`;
}

export function formatDr7UtcSec(utcSec: number | null | undefined): string {
  if (!isDr7FiniteNumber(utcSec) || utcSec < 0 || utcSec > MAX_PLAUSIBLE_UTC_SEC) {
    return '—';
  }
  const iso = new Date(utcSec * 1_000).toISOString();
  return `${iso.slice(0, 19).replace('T', ' ')} UTC`;
}

function resolveStatusTone(status: Dr7ConfluenceStatus | null): Dr7UiTone {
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

function resolveAvailabilityTone(availability: FeatureAvailability): Dr7UiTone {
  switch (availability) {
    case 'OBSERVED':
      return 'positive';
    case 'STALE':
    case 'MISSING':
      return 'warning';
    case 'NOT_SUPPORTED':
    case 'NOT_APPLICABLE':
      return 'muted';
  }
}

function resolveDirectionView(
  availability: FeatureAvailability,
  strength01: number | null,
  direction: FamilyDirection,
): { readonly direction: FamilyDirection | null; readonly label: Dr7DirectionLabel; readonly tone: Dr7UiTone } {
  if (availability !== 'OBSERVED' || strength01 === null) {
    return { direction: null, label: '—', tone: 'muted' };
  }
  if (direction === 1) {
    return { direction: 1, label: 'ALCISTA', tone: 'positive' };
  }
  if (direction === -1) {
    return { direction: -1, label: 'BAJISTA', tone: 'danger' };
  }
  return { direction: 0, label: 'NEUTRAL', tone: 'neutral' };
}

function buildManskiBoundsView(
  dto: Dr7ConfluenceSnapshotDto,
): Dr7ManskiBoundsView {
  const worst = dto.familyVector.manskiWorstCaseBounds;
  const fallback = dto.familyVector.manskiBounds01;
  const rawLow = isDr7FiniteNumber(worst[0]) ? worst[0] : fallback[0];
  const rawHigh = isDr7FiniteNumber(worst[1]) ? worst[1] : fallback[1];

  const validPair =
    isDr7FiniteNumber(rawLow) &&
    isDr7FiniteNumber(rawHigh) &&
    rawHigh >= rawLow - 1e-12;

  const low = validPair ? normalizeZero(rawLow) : null;
  const high = validPair ? normalizeZero(rawHigh) : null;
  const width = low !== null && high !== null ? normalizeZero(Math.max(0, high - low)) : null;

  return {
    low,
    high,
    width,
    label: low !== null && high !== null ? `[${low.toFixed(2)}, ${high.toFixed(2)}]` : '—',
    widthLabel: width !== null ? width.toFixed(2) : '—',
    scale: 'UNIT_0_1',
    scaleLabel: DR7_SCALE_LABEL,
    legend: DR7_MANSKI_LEGEND,
    prior: null,
    priorNote: DR7_PRIOR_NOTE,
  };
}

function buildFamilyRow(
  family: EconomicFamilyId,
  entry: FamilyResultEntryDto | undefined,
): Dr7FamilyRowView {
  const meta = FAMILY_META[family];
  if (entry === undefined) {
    return {
      family,
      code: meta.code,
      shortLabel: meta.shortLabel,
      availability: 'MISSING',
      availabilityTone: 'warning',
      hardMaxStrength01: null,
      hardMaxStrengthLabel: '—',
      direction: null,
      directionLabel: '—',
      directionTone: 'muted',
      dominantFeatureId: null,
      dominantFeatureLabel: '—',
      observedCount: 0,
      applicableCount: 0,
      coverageRatioLabel: '0/0',
    };
  }

  const strength =
    entry.availability === 'OBSERVED' && isDr7FiniteNumber(entry.hardMaxStrength01)
      ? normalizeZero(entry.hardMaxStrength01)
      : null;
  const dir = resolveDirectionView(entry.availability, strength, entry.direction);
  const dominantId =
    typeof entry.dominantFeatureId === 'string' && entry.dominantFeatureId.trim() !== ''
      ? entry.dominantFeatureId.trim()
      : null;
  const obsCount = isDr7FiniteNumber(entry.observedCount) ? Math.max(0, Math.trunc(entry.observedCount)) : 0;
  const appCount = isDr7FiniteNumber(entry.applicableCount) ? Math.max(0, Math.trunc(entry.applicableCount)) : 0;

  return {
    family,
    code: meta.code,
    shortLabel: meta.shortLabel,
    availability: entry.availability,
    availabilityTone: resolveAvailabilityTone(entry.availability),
    hardMaxStrength01: strength,
    hardMaxStrengthLabel: formatDr7Unit01(strength, 2),
    direction: dir.direction,
    directionLabel: dir.label,
    directionTone: dir.tone,
    dominantFeatureId: dominantId,
    dominantFeatureLabel: dominantId ?? '—',
    observedCount: obsCount,
    applicableCount: appCount,
    coverageRatioLabel: `${obsCount}/${appCount}`,
  };
}

function buildRedundancyView(dto: Dr7ConfluenceSnapshotDto): Dr7RedundancyView {
  const red = dto.redundancy;
  const isInsufficient = red.status === 'INSUFFICIENT_SAMPLE';
  const sampleSizeT = isDr7FiniteNumber(red.sampleSizeT) && red.sampleSizeT >= 0
    ? Math.trunc(red.sampleSizeT)
    : null;
  const featureCountF = isDr7FiniteNumber(red.featureCountF) && red.featureCountF >= 0
    ? Math.trunc(red.featureCountF)
    : null;

  const nEff = !isInsufficient && isDr7FiniteNumber(red.nEffParticipationRatio)
    ? normalizeZero(red.nEffParticipationRatio)
    : null;
  const nEnt = !isInsufficient && isDr7FiniteNumber(red.nEntropyEffectiveRank)
    ? normalizeZero(red.nEntropyEffectiveRank)
    : null;
  const maxCorr = !isInsufficient && isDr7FiniteNumber(red.maxOffDiagAbsCorr)
    ? normalizeZero(red.maxOffDiagAbsCorr)
    : null;
  const shrinkAlpha = !isInsufficient && isDr7FiniteNumber(red.ledWolfeShrinkageAlpha)
    ? normalizeZero(red.ledWolfeShrinkageAlpha)
    : null;

  const statusTone: Dr7UiTone =
    red.status === 'VALID'
      ? 'positive'
      : red.status === 'LOW_SAMPLE_WARNING'
        ? 'warning'
        : 'muted';

  const statusNote =
    red.status === 'INSUFFICIENT_SAMPLE'
      ? 'Requiere matriz histórica real con T >= 60 observaciones (sin síntesis).'
      : red.status === 'LOW_SAMPLE_WARNING'
        ? 'Muestra moderada (60 <= T < 252): diagnóstico auxiliar con advertencia.'
        : 'Diagnóstico espectral válido (T >= 252 observaciones reales).';

  return {
    status: red.status,
    statusTone,
    sampleSizeT,
    sampleSizeLabel: sampleSizeT !== null ? String(sampleSizeT) : '—',
    featureCountF,
    nEffParticipationRatio: nEff,
    nEffParticipationRatioLabel: formatDr7Unit01(nEff, 2),
    nEntropyEffectiveRank: nEnt,
    nEntropyEffectiveRankLabel: formatDr7Unit01(nEnt, 2),
    maxOffDiagAbsCorr: maxCorr,
    maxOffDiagAbsCorrLabel: formatDr7Unit01(maxCorr, 2),
    ledWolfeShrinkageAlpha: shrinkAlpha,
    ledWolfeShrinkageAlphaLabel: formatDr7Unit01(shrinkAlpha, 2),
    highamProjected: red.highamProjected === true,
    reasonCodes: [...red.reasonCodes],
    statusNote,
  };
}

function mapVisualZone(zone: MergedVisualZone): Dr7VisualZoneView {
  const low = isDr7FiniteNumber(zone.priceLow) ? normalizeZero(zone.priceLow) : null;
  const high = isDr7FiniteNumber(zone.priceHigh) ? normalizeZero(zone.priceHigh) : null;
  const center = isDr7FiniteNumber(zone.centerPrice) ? normalizeZero(zone.centerPrice) : null;
  const strength = isDr7FiniteNumber(zone.strength01) ? normalizeZero(zone.strength01) : null;
  const distAtr = isDr7FiniteNumber(zone.distanceToSpotAtr) ? normalizeZero(zone.distanceToSpotAtr) : null;

  const planes = zone.planes.length > 0 ? [...zone.planes] : [zone.plane];
  const planeBadges: Dr7VisualZonePlaneBadge[] = planes.map((plane) => ({
    plane,
    label: VISUAL_PLANE_LABELS[plane],
  }));

  const memberFamilies = [...zone.memberFamilies];
  const memberFamilyCodes = memberFamilies.map((fam) => FAMILY_META[fam].code);
  const isSticky = zone.isStickyFromPrevFrame === true;

  return {
    zoneId: zone.zoneId,
    tier: zone.tier,
    plane: zone.plane,
    planes,
    planeBadges,
    priceLow: low,
    priceHigh: high,
    centerPrice: center,
    rangeLabel:
      low !== null && high !== null ? `${low.toFixed(2)} – ${high.toFixed(2)}` : '—',
    centerPriceLabel: formatDr7Price(center, 2),
    strength01: strength,
    strength01Label: formatDr7Unit01(strength, 2),
    distanceToSpotAtr: distAtr,
    distanceToSpotAtrLabel: distAtr !== null ? `${distAtr.toFixed(2)} ATR` : '—',
    memberFamilies,
    memberFamilyCodes,
    isStickyFromPrevFrame: isSticky,
    stickyLabel: isSticky ? 'STICKY' : null,
  };
}

function buildVisualZonesView(dto: Dr7ConfluenceSnapshotDto): Dr7VisualZonesView {
  const vz = dto.visualZones;
  const tacticalZones = vz.tacticalZones.slice(0, DR7_MAX_TACTICAL_ZONES).map(mapVisualZone);
  const macroZones = vz.macroZones.slice(0, DR7_MAX_MACRO_ZONES).map(mapVisualZone);
  const droppedCount = isDr7FiniteNumber(vz.droppedCount) ? Math.max(0, Math.trunc(vz.droppedCount)) : 0;
  const mergedClusterCount = isDr7FiniteNumber(vz.mergedClusterCount)
    ? Math.max(0, Math.trunc(vz.mergedClusterCount))
    : tacticalZones.length + macroZones.length;

  let abstainMessage: string | null = null;
  if (!dto.pitValid || !dto.dagValid) {
    abstainMessage = 'Zonas visuales suprimidas en ABSTAIN: bloqueo fail-closed por compuerta PIT/DAG (UTC_SECONDS).';
  } else if (dto.status === 'ABSTAIN') {
    abstainMessage = 'Estado fail-closed ABSTAIN activo: zonas visuales suprimidas hasta restaurar integridad de feed/ATR.';
  } else if (vz.status === 'ABSTAIN') {
    abstainMessage = 'Zonas visuales en ABSTAIN: spot/ATR inválidos o ausencia de zonas estructurales válidas.';
  }

  return {
    status: vz.status,
    tacticalZones,
    macroZones,
    droppedCount,
    mergedClusterCount,
    reasonCodes: [...vz.reasonCodes],
    abstainMessage,
  };
}

function buildPitAndDagView(dto: Dr7ConfluenceSnapshotDto): Dr7PitAndDagView {
  const pitValid = dto.pitValid === true;
  const dagValid = dto.dagValid === true;
  const isFailClosedBlocked = !pitValid || !dagValid || dto.status === 'ABSTAIN';

  const violationCodes: PitViolationCode[] = [];
  for (const v of dto.pitReport.violations) {
    if (!violationCodes.includes(v.code)) {
      violationCodes.push(v.code);
    }
  }

  const activeReasonBadges: Dr7ReasonBadgeView[] = [];
  for (const code of dto.reasonCodes) {
    if (code === 'OK') continue;
    const spec = REASON_CODE_LABELS[code];
    activeReasonBadges.push({
      code,
      label: spec.label,
      tone: spec.tone,
    });
  }

  let gateStatusLabel: string;
  let gateTone: Dr7UiTone;
  if (!pitValid || !dagValid) {
    gateStatusLabel = 'BLOQUEO PIT/DAG (ABSTAIN)';
    gateTone = 'danger';
  } else if (dto.status === 'ABSTAIN') {
    gateStatusLabel = 'PIT/DAG OK · ABSTAIN OPERATIVO';
    gateTone = 'danger';
  } else {
    gateStatusLabel = 'PIT/DAG OK · UTC_SECONDS';
    gateTone = 'positive';
  }

  return {
    pitValid,
    dagValid,
    timestampUnit: 'UTC_SECONDS',
    isFailClosedBlocked,
    gateStatusLabel,
    gateTone,
    dagFeatureCount: isDr7FiniteNumber(dto.dagFeatureCount) ? Math.max(0, Math.trunc(dto.dagFeatureCount)) : 0,
    dagTopologicalOrderLength: isDr7FiniteNumber(dto.dagTopologicalOrderLength)
      ? Math.max(0, Math.trunc(dto.dagTopologicalOrderLength))
      : 0,
    pitRowsChecked: isDr7FiniteNumber(dto.pitReport.rowsChecked)
      ? Math.max(0, Math.trunc(dto.pitReport.rowsChecked))
      : 0,
    pitViolationsCount: dto.pitReport.violations.length,
    pitViolationCodes: violationCodes,
    reasonCodes: [...dto.reasonCodes],
    activeReasonBadges,
  };
}

function buildUnavailableViewModel(): Dr7ConfluenceViewModel {
  return {
    available: false,
    emptyMessage: DR7_EMPTY_MESSAGE,
    symbol: '—',
    timeframe: '—',
    status: null,
    statusTone: 'muted',
    marketProfile: null,
    marketProfileLabel: '—',
    feedState: null,
    emitUtcSec: null,
    emitUtcLabel: '—',
    registryLabel: '—',
    scaleLabel: DR7_SCALE_LABEL,
    manskiBoundsScale: 'UNIT_0_1',
    prior: null,
    priorNote: DR7_PRIOR_NOTE,
    meanAvailableStrength01: null,
    meanAvailableStrengthLabel: '—',
    manskiBounds: {
      low: null,
      high: null,
      width: null,
      label: '—',
      widthLabel: '—',
      scale: 'UNIT_0_1',
      scaleLabel: DR7_SCALE_LABEL,
      legend: DR7_MANSKI_LEGEND,
      prior: null,
      priorNote: DR7_PRIOR_NOTE,
    },
    manskiBoundsLabel: '—',
    manskiWidthLabel: '—',
    manskiLegend: DR7_MANSKI_LEGEND,
    applicableCoverage: null,
    applicableCoverageLabel: '—',
    systemCoverage: null,
    systemCoverageLabel: '—',
    applicableFamiliesCount: 0,
    observedFamiliesCount: 0,
    totalFamiliesCount: CANONICAL_DR7_FAMILY_ORDER.length,
    notSupportedFamiliesCount: 0,
    coverageDetailLabel: '—',
    contradictionIndex: null,
    contradictionLabel: '—',
    bullishFamiliesCount: 0,
    bearishFamiliesCount: 0,
    f7EffectiveCostBps: null,
    f7EffectiveCostLabel: '—',
    governance: {
      level1ControlsOnly: true,
      experimentOnlyExcluded: true,
      executionAuthorized: false,
      badgeLabel: 'Nivel 1 · Solo Controles Pre-Trade',
      detailNote: 'Solo soporte visual (sin ejecución automática)',
    },
    pitAndDag: {
      pitValid: false,
      dagValid: false,
      timestampUnit: 'UTC_SECONDS',
      isFailClosedBlocked: false,
      gateStatusLabel: '—',
      gateTone: 'muted',
      dagFeatureCount: 0,
      dagTopologicalOrderLength: 0,
      pitRowsChecked: 0,
      pitViolationsCount: 0,
      pitViolationCodes: [],
      reasonCodes: [],
      activeReasonBadges: [],
    },
    families: [],
    redundancy: {
      status: null,
      statusTone: 'muted',
      sampleSizeT: null,
      sampleSizeLabel: '—',
      featureCountF: null,
      nEffParticipationRatio: null,
      nEffParticipationRatioLabel: '—',
      nEntropyEffectiveRank: null,
      nEntropyEffectiveRankLabel: '—',
      maxOffDiagAbsCorr: null,
      maxOffDiagAbsCorrLabel: '—',
      ledWolfeShrinkageAlpha: null,
      ledWolfeShrinkageAlphaLabel: '—',
      highamProjected: false,
      reasonCodes: [],
      statusNote: DR7_EMPTY_MESSAGE,
    },
    visualZones: {
      status: null,
      tacticalZones: [],
      macroZones: [],
      droppedCount: 0,
      mergedClusterCount: 0,
      reasonCodes: [],
      abstainMessage: null,
    },
  };
}

/**
 * Transformador puro de `Dr7ConfluenceSnapshotDto` hacia el ViewModel institucional DR-7.
 * Garantías:
 *  - Escala explícita `[0, 1]` (`UNIT_0_1`) y `prior: null` (sin contracción a prior fijo).
 *  - Todo valor nulo o no finito se formatea explícitamente como `'—'`.
 *  - Cero mutaciones de argumentos, cero red, cero reloj oculto.
 */
export function buildDr7ConfluenceViewModel(
  dto: Dr7ConfluenceSnapshotDto | null | undefined,
): Dr7ConfluenceViewModel {
  if (dto === null || dto === undefined) {
    return buildUnavailableViewModel();
  }

  const families = CANONICAL_DR7_FAMILY_ORDER.map((family) =>
    buildFamilyRow(family, dto.familyVector.familyResults[family]),
  );

  const notSupportedFamiliesCount = families.filter(
    (row) => row.availability === 'NOT_SUPPORTED',
  ).length;

  const meanAvailableStrength01 = isDr7FiniteNumber(dto.familyVector.meanAvailableStrength01)
    ? normalizeZero(dto.familyVector.meanAvailableStrength01)
    : null;
  const applicableCoverage = isDr7FiniteNumber(dto.familyVector.applicableCoverage)
    ? normalizeZero(dto.familyVector.applicableCoverage)
    : null;
  const systemCoverage = isDr7FiniteNumber(dto.familyVector.systemCoverage)
    ? normalizeZero(dto.familyVector.systemCoverage)
    : null;
  const contradictionIndex = isDr7FiniteNumber(dto.familyVector.contradictionIndex)
    ? normalizeZero(dto.familyVector.contradictionIndex)
    : null;
  const f7EffectiveCostBps = isDr7FiniteNumber(dto.f7EffectiveCostBps)
    ? normalizeZero(dto.f7EffectiveCostBps)
    : null;

  const applicableFamiliesCount = isDr7FiniteNumber(dto.familyVector.applicableFamiliesCount)
    ? Math.max(0, Math.trunc(dto.familyVector.applicableFamiliesCount))
    : 0;
  const observedFamiliesCount = isDr7FiniteNumber(dto.familyVector.observedFamiliesCount)
    ? Math.max(0, Math.trunc(dto.familyVector.observedFamiliesCount))
    : 0;
  const bullishFamiliesCount = isDr7FiniteNumber(dto.familyVector.bullishFamiliesCount)
    ? Math.max(0, Math.trunc(dto.familyVector.bullishFamiliesCount))
    : 0;
  const bearishFamiliesCount = isDr7FiniteNumber(dto.familyVector.bearishFamiliesCount)
    ? Math.max(0, Math.trunc(dto.familyVector.bearishFamiliesCount))
    : 0;

  const manskiBounds = buildManskiBoundsView(dto);
  const pitAndDag = buildPitAndDagView(dto);
  const redundancy = buildRedundancyView(dto);
  const visualZones = buildVisualZonesView(dto);

  const coverageDetailLabel =
    notSupportedFamiliesCount > 0
      ? `${observedFamiliesCount}/${applicableFamiliesCount} aplicables · ${observedFamiliesCount}/${CANONICAL_DR7_FAMILY_ORDER.length} sistémicas (${notSupportedFamiliesCount} no soportada${notSupportedFamiliesCount === 1 ? '' : 's'})`
      : `${observedFamiliesCount}/${applicableFamiliesCount} aplicables · ${observedFamiliesCount}/${CANONICAL_DR7_FAMILY_ORDER.length} sistémicas`;

  const gov = dto.governance;
  const level1Ok = gov.level1ControlsOnly === true && gov.experimentOnlyExcluded === true;

  return {
    available: true,
    emptyMessage: null,
    symbol: dto.symbol.trim() !== '' ? dto.symbol : '—',
    timeframe: dto.timeframe.trim() !== '' ? dto.timeframe : '—',
    status: dto.status,
    statusTone: resolveStatusTone(dto.status),
    marketProfile: dto.marketProfile,
    marketProfileLabel: MARKET_PROFILE_LABELS[dto.marketProfile],
    feedState: dto.feedState,
    emitUtcSec: isDr7FiniteNumber(dto.emitUtcSec) ? dto.emitUtcSec : null,
    emitUtcLabel: formatDr7UtcSec(dto.emitUtcSec),
    registryLabel: `${dto.registryId} v${dto.registryVersion}`,
    scaleLabel: DR7_SCALE_LABEL,
    manskiBoundsScale: 'UNIT_0_1',
    prior: null,
    priorNote: DR7_PRIOR_NOTE,
    meanAvailableStrength01,
    meanAvailableStrengthLabel: formatDr7Unit01(meanAvailableStrength01, 2),
    manskiBounds,
    manskiBoundsLabel: manskiBounds.label,
    manskiWidthLabel: manskiBounds.widthLabel,
    manskiLegend: manskiBounds.legend,
    applicableCoverage,
    applicableCoverageLabel: formatDr7Percent(applicableCoverage),
    systemCoverage,
    systemCoverageLabel: formatDr7Percent(systemCoverage),
    applicableFamiliesCount,
    observedFamiliesCount,
    totalFamiliesCount: CANONICAL_DR7_FAMILY_ORDER.length,
    notSupportedFamiliesCount,
    coverageDetailLabel,
    contradictionIndex,
    contradictionLabel: formatDr7Unit01(contradictionIndex, 2),
    bullishFamiliesCount,
    bearishFamiliesCount,
    f7EffectiveCostBps,
    f7EffectiveCostLabel: formatDr7Bps(f7EffectiveCostBps, 1),
    governance: {
      level1ControlsOnly: gov.level1ControlsOnly === true,
      experimentOnlyExcluded: gov.experimentOnlyExcluded === true,
      executionAuthorized: gov.executionAuthorized,
      badgeLabel: level1Ok ? 'Nivel 1 · Controles Pre-Trade' : 'Gobernanza restringida',
      detailNote: gov.executionAuthorized
        ? 'Ejecución habilitada'
        : 'Solo diagnóstico visual (sin ejecución automática)',
    },
    pitAndDag,
    families,
    redundancy,
    visualZones,
  };
}
