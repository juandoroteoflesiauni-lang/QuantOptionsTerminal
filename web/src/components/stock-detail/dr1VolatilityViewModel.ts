import type {
  ConeHorizon,
  ConeHorizonStatus,
  Dr1ConeCalibrationNote,
  Dr1ConeHorizonContextDto,
  Dr1ConeMethod,
  Dr1IvCollapseGuardStatus,
  Dr1RvReferenceSource,
  Dr1VolatilityContextDto,
  Dr1VolatilityContextOverallStatus,
  Dr1VrpDualStatus,
  Dr1VrpSpreadRegime,
  VolatilityRegime,
  VolatilityUniverse,
} from '../../data/liveTypes';

export type Dr1UiTone = 'positive' | 'warning' | 'danger' | 'neutral' | 'muted';

export type Dr1VrpRegimeTag = 'RICH' | 'FAIR' | 'CHEAP' | '—';

export type Dr1DegradationBannerKind =
  | 'BYMA_LITE_DEGRADED'
  | 'BYMA_LITE_ABSTAIN'
  | 'ABSTAIN'
  | null;

export const DR1_EMPTY_MESSAGE = 'Sin contexto de volatilidad DR-1 disponible' as const;
export const DR1_HEADER_SEAL = 'Contexto Volatilidad DR-1 · Nivel 1' as const;
export const DR1_CONTEXT_ONLY_TAG = 'CONTEXT_ONLY' as const;
export const DR1_GOVERNANCE_LEVEL = 'CONTEXT_ONLY_LEVEL_1' as const;
export const DR1_IV_COLLAPSE_BANNER_TITLE =
  'Guarda OPA / Colapso IV activa — VRP bloqueado' as const;
export const DR1_BYMA_LITE_DEGRADED_BANNER =
  'BYMA_LITE: sin superficie IV local — solo conos RV time-scaled' as const;
export const DR1_BYMA_LITE_ABSTAIN_BANNER =
  'BYMA_LITE: sin superficie IV local — ABSTAIN por iliquidez (conos y RV bloqueados)' as const;
export const DR1_GENERAL_ABSTAIN_BANNER =
  'ABSTAIN — historial insuficiente o sin evidencia de volatilidad' as const;
export const DR1_CONES_FOOTER_NOTE =
  'Conos 2–5d calibrados · 21–60d reflejan clustering de regímenes (CONTEXT_ONLY)' as const;

export const CANONICAL_DR1_CONE_HORIZONS: readonly ConeHorizon[] = Object.freeze([
  2, 5, 10, 15, 21, 60,
]);

const MAX_PLAUSIBLE_UTC_SEC = 4_102_444_800;

const REASON_CODE_METADATA: Readonly<
  Record<string, { readonly label: string; readonly tone: Dr1UiTone }>
> = Object.freeze({
  OK: { label: 'Contexto íntegro', tone: 'positive' },
  IV_FLOOR_MA_COLLAPSE_GUARD: {
    label: 'Guarda OPA / colapso IV activa',
    tone: 'danger',
  },
  IV_ABSOLUTE_FLOOR_COLLAPSE: {
    label: 'IV30 ≤ piso absoluto 4.0%',
    tone: 'danger',
  },
  IV_VS_RV_RATIO_COLLAPSE: {
    label: 'Ratio IV/RV < 0.25x (colapso relativo)',
    tone: 'danger',
  },
  STALE_ORATS_IV30: {
    label: 'ORATS IV30 desactualizada (> 5 ruedas)',
    tone: 'warning',
  },
  MISSING_IMPLIED_VOL: {
    label: 'Sin superficie IV30 disponible',
    tone: 'muted',
  },
  MISSING_RV_ONLY_REFERENCE: {
    label: 'Sin referencia RV_only 21d',
    tone: 'warning',
  },
  BYMA_LITE_NO_IV_SURFACE: {
    label: 'BYMA_LITE sin superficie IV local',
    tone: 'muted',
  },
  ILLIQUID_BYMA_LITE_BLOCKED: {
    label: 'Compuerta BYMA_LITE en ABSTAIN (ilíquido)',
    tone: 'danger',
  },
  VRP_TENOR_MISMATCH_WARNING: {
    label: 'Descalce de tenor IV vs. RV (> 5 ruedas)',
    tone: 'warning',
  },
  EMPTY_BAR_SERIES: {
    label: 'Sin serie histórica de barras',
    tone: 'danger',
  },
  INVALID_AS_OF_INDEX: {
    label: 'Índice causal inválido',
    tone: 'danger',
  },
  INVALID_TIMESTAMP_UTC_SEC: {
    label: 'Timestamp fuera de UTC_SECONDS',
    tone: 'danger',
  },
  INVALID_IMPLIED_TENOR: {
    label: 'Tenor IV inválido',
    tone: 'warning',
  },
  INVALID_HORIZON_BARS: {
    label: 'Horizonte de barras inválido',
    tone: 'warning',
  },
  CONES_ABSTAIN: {
    label: 'Conos en ABSTAIN',
    tone: 'danger',
  },
  INSUFFICIENT_CONE_HISTORY: {
    label: 'Historial insuficiente para conos',
    tone: 'muted',
  },
  PARTIAL_CONE_HISTORY: {
    label: 'Cobertura parcial de conos',
    tone: 'warning',
  },
  BYMA_LITE_TIME_SCALED_CONES: {
    label: 'Conos BYMA_LITE time-scaled',
    tone: 'warning',
  },
});

const RV_REF_SOURCE_LABELS: Readonly<Record<Dr1RvReferenceSource, string>> = Object.freeze({
  LOG_HAR_RV_EXPANDING_21D: 'Log-HAR-RV 21d (Exp.)',
  BYMA_LITE_TIME_SCALED_60R: 'BYMA_LITE Time-Scaled (≤60r)',
  INSUFFICIENT_HISTORY: 'Historial insuficiente',
  ILLIQUID_BYMA_LITE_BLOCKED: 'BYMA_LITE bloqueado (ilíquido)',
});

const CONE_METHOD_LABELS: Readonly<Record<Dr1ConeMethod, string>> = Object.freeze({
  OHLC_CAUSAL_CONES: 'OHLC Causal',
  TIME_SCALED_PROXY: 'Time-Scaled Proxy',
  ABSTAIN: 'ABSTAIN',
});

export interface Dr1ReasonChipView {
  readonly code: string;
  readonly label: string;
  readonly tone: Dr1UiTone;
}

export interface Dr1IvCollapseBannerView {
  readonly visible: boolean;
  readonly status: Dr1IvCollapseGuardStatus | null;
  readonly title: typeof DR1_IV_COLLAPSE_BANNER_TITLE;
  readonly reasonCodes: readonly string[];
  readonly detailLabel: string;
}

export interface Dr1DegradationBannerView {
  readonly visible: boolean;
  readonly kind: Dr1DegradationBannerKind;
  readonly tone: Dr1UiTone;
  readonly message: string | null;
}

export interface Dr1VrpDualView {
  readonly status: Dr1VrpDualStatus | null;
  readonly statusTone: Dr1UiTone;
  readonly rvRefSource: Dr1RvReferenceSource | null;
  readonly rvRefSourceLabel: string;
  readonly impliedVolLabel: string;
  readonly impliedTenorLabel: string;
  readonly ivAgeLabel: string;
  readonly isStaleIv: boolean;
  readonly rvRef21dLabel: string;
  readonly rvSwing5dLabel: string;
  readonly rvBaseline20dLabel: string;
  readonly vrpVolSpreadLabel: string;
  readonly vrpRatioLabel: string;
  readonly spreadRegime: Dr1VrpSpreadRegime;
  readonly regimeTag: Dr1VrpRegimeTag;
  readonly regimeTone: Dr1UiTone;
  readonly reasonCodes: readonly string[];
}

export interface Dr1ConeRowView {
  readonly horizonBars: ConeHorizon;
  readonly horizonLabel: string;
  readonly sampleCount: number;
  readonly sampleCountLabel: string;
  readonly currentVolLabel: string;
  readonly rangeP10P90Label: string;
  readonly medianP50Label: string;
  readonly percentileLabel: string;
  readonly regime: VolatilityRegime;
  readonly regimeLabel: VolatilityRegime;
  readonly regimeTone: Dr1UiTone;
  readonly status: ConeHorizonStatus;
  readonly statusTone: Dr1UiTone;
  readonly calibrationNote: Dr1ConeCalibrationNote;
}

export interface Dr1ConesMatrixView {
  readonly status: ConeHorizonStatus | null;
  readonly statusTone: Dr1UiTone;
  readonly method: Dr1ConeMethod | null;
  readonly methodLabel: string;
  readonly lookbackObsLabel: string;
  readonly rows: readonly Dr1ConeRowView[];
  readonly footerNote: typeof DR1_CONES_FOOTER_NOTE;
}

export interface Dr1VolatilityContextViewModel {
  readonly available: boolean;
  readonly emptyMessage: string | null;
  readonly symbol: string;
  readonly universe: VolatilityUniverse | null;
  readonly asOfUtcLabel: string;
  readonly overallStatus: Dr1VolatilityContextOverallStatus | null;
  readonly overallTone: Dr1UiTone;
  readonly headerSeal: typeof DR1_HEADER_SEAL;
  readonly contextOnlyTag: typeof DR1_CONTEXT_ONLY_TAG;
  readonly governanceLevel: typeof DR1_GOVERNANCE_LEVEL;
  readonly executionAuthorized: false;
  readonly containsExperimentalSignals: false;
  readonly containsPredictiveHarIv: false;
  readonly ivCollapseBanner: Dr1IvCollapseBannerView;
  readonly degradationBanner: Dr1DegradationBannerView;
  readonly activeReasonChips: readonly Dr1ReasonChipView[];
  readonly vrpDual: Dr1VrpDualView;
  readonly cones: Dr1ConesMatrixView;
}

export function isDr1Finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function normZero(x: number): number {
  return Object.is(x, -0) || Math.abs(x) < 1e-12 ? 0 : x;
}

export function formatDr1VolPct(value: number | null | undefined, decimals = 1): string {
  if (!isDr1Finite(value)) return '—';
  const pct = normZero(value * 100);
  if (!Number.isFinite(pct)) return '—';
  return `${pct.toFixed(decimals)}%`;
}

export function formatDr1SignedVolPts(value: number | null | undefined, decimals = 1): string {
  if (!isDr1Finite(value)) return '—';
  const pts = normZero(value * 100);
  if (!Number.isFinite(pts)) return '—';
  const sign = pts > 0 ? '+' : '';
  return `${sign}${pts.toFixed(decimals)} pts vol`;
}

export function formatDr1Ratio(value: number | null | undefined, decimals = 2): string {
  if (!isDr1Finite(value)) return '—';
  return `${normZero(value).toFixed(decimals)}x`;
}

export function formatDr1Percentile(rank01: number | null | undefined, decimals = 1): string {
  if (!isDr1Finite(rank01)) return '—';
  const pct = normZero(rank01 * 100);
  if (!Number.isFinite(pct)) return '—';
  return `${pct.toFixed(decimals)}%`;
}

export function formatDr1ConeRange(
  p10: number | null | undefined,
  p90: number | null | undefined,
): string {
  if (!isDr1Finite(p10) || !isDr1Finite(p90)) return '—';
  return `[${formatDr1VolPct(p10, 1)} – ${formatDr1VolPct(p90, 1)}]`;
}

export function formatDr1IvAge(sessions: number | null | undefined): string {
  if (!isDr1Finite(sessions) || sessions < 0) return '—';
  const count = Math.trunc(normZero(sessions));
  return count === 1 ? '1 rueda' : `${count} ruedas`;
}

export function formatDr1TenorDays(days: number | null | undefined): string {
  if (!isDr1Finite(days) || days <= 0) return '—';
  const rounded = normZero(days);
  if (Math.abs(rounded - Math.round(rounded)) < 1e-6) {
    return `${Math.round(rounded)}d`;
  }
  return `${rounded.toFixed(1)}d`;
}

export function formatDr1UtcSec(utcSec: number | null | undefined): string {
  if (!isDr1Finite(utcSec) || utcSec <= 0 || utcSec > MAX_PLAUSIBLE_UTC_SEC) {
    return '—';
  }
  const iso = new Date(utcSec * 1_000).toISOString();
  return `${iso.slice(0, 19).replace('T', ' ')} UTC`;
}

function resolveOverallTone(status: Dr1VolatilityContextOverallStatus | null): Dr1UiTone {
  switch (status) {
    case 'VALID':
      return 'positive';
    case 'DEGRADED':
      return 'warning';
    case 'BLOCKED_IV_COLLAPSE':
    case 'ABSTAIN':
      return 'danger';
    default:
      return 'muted';
  }
}

function resolveVrpStatusTone(status: Dr1VrpDualStatus | null): Dr1UiTone {
  switch (status) {
    case 'VALID':
      return 'positive';
    case 'DEGRADED':
    case 'ABSTAIN':
      return 'warning';
    case 'BLOCKED_IV_COLLAPSE':
      return 'danger';
    case 'NOT_SUPPORTED':
    default:
      return 'muted';
  }
}

function resolveConeStatusTone(status: ConeHorizonStatus | null): Dr1UiTone {
  switch (status) {
    case 'VALID':
      return 'positive';
    case 'DEGRADED':
      return 'warning';
    case 'ABSTAIN':
      return 'danger';
    case 'INSUFFICIENT_HISTORY':
    default:
      return 'muted';
  }
}

function resolveConeRegimeTone(regime: VolatilityRegime): Dr1UiTone {
  switch (regime) {
    case 'LOW_VOL':
      return 'neutral';
    case 'NORMAL':
      return 'positive';
    case 'ELEVATED':
      return 'warning';
    case 'STRESS':
      return 'danger';
    case 'UNKNOWN':
    default:
      return 'muted';
  }
}

function resolveCalibrationNoteFallback(h: ConeHorizon): Dr1ConeCalibrationNote {
  if (h <= 5) return 'SHORT_HORIZON_CALIBRATED';
  if (h <= 15) return 'MEDIUM_HORIZON_PERSISTENCE';
  return 'LONG_HORIZON_REGIME_CLUSTERING';
}

function resolveVrpRegimeTag(
  status: Dr1VrpDualStatus | null,
  regime: Dr1VrpSpreadRegime,
): { readonly tag: Dr1VrpRegimeTag; readonly tone: Dr1UiTone } {
  if (
    status === null ||
    status === 'BLOCKED_IV_COLLAPSE' ||
    status === 'ABSTAIN' ||
    status === 'NOT_SUPPORTED'
  ) {
    return { tag: '—', tone: 'muted' };
  }
  switch (regime) {
    case 'RICH_IV':
      return { tag: 'RICH', tone: 'warning' };
    case 'FAIR_IV':
      return { tag: 'FAIR', tone: 'neutral' };
    case 'CHEAP_IV':
      return { tag: 'CHEAP', tone: 'positive' };
    case 'UNKNOWN':
    default:
      return { tag: '—', tone: 'muted' };
  }
}

function buildEmptyConeRow(horizonBars: ConeHorizon): Dr1ConeRowView {
  return {
    horizonBars,
    horizonLabel: `${horizonBars}d`,
    sampleCount: 0,
    sampleCountLabel: '—',
    currentVolLabel: '—',
    rangeP10P90Label: '—',
    medianP50Label: '—',
    percentileLabel: '—',
    regime: 'UNKNOWN',
    regimeLabel: 'UNKNOWN',
    regimeTone: 'muted',
    status: 'INSUFFICIENT_HISTORY',
    statusTone: 'muted',
    calibrationNote: resolveCalibrationNoteFallback(horizonBars),
  };
}

function buildConeRowView(
  horizonBars: ConeHorizon,
  row: Dr1ConeHorizonContextDto | undefined,
): Dr1ConeRowView {
  if (row === undefined) {
    return buildEmptyConeRow(horizonBars);
  }
  const sampleCount = isDr1Finite(row.sampleCount) && row.sampleCount > 0
    ? Math.trunc(row.sampleCount)
    : 0;
  return {
    horizonBars,
    horizonLabel: `${horizonBars}d`,
    sampleCount,
    sampleCountLabel: sampleCount > 0 ? String(sampleCount) : '—',
    currentVolLabel: formatDr1VolPct(row.currentVolAnn, 1),
    rangeP10P90Label: formatDr1ConeRange(row.p10VolAnn, row.p90VolAnn),
    medianP50Label: formatDr1VolPct(row.p50VolAnn, 1),
    percentileLabel: formatDr1Percentile(row.percentileRank01, 1),
    regime: row.regime,
    regimeLabel: row.regime,
    regimeTone: resolveConeRegimeTone(row.regime),
    status: row.status,
    statusTone: resolveConeStatusTone(row.status),
    calibrationNote: row.calibrationNote,
  };
}

function buildUnavailableViewModel(): Dr1VolatilityContextViewModel {
  return {
    available: false,
    emptyMessage: DR1_EMPTY_MESSAGE,
    symbol: '—',
    universe: null,
    asOfUtcLabel: '—',
    overallStatus: null,
    overallTone: 'muted',
    headerSeal: DR1_HEADER_SEAL,
    contextOnlyTag: DR1_CONTEXT_ONLY_TAG,
    governanceLevel: DR1_GOVERNANCE_LEVEL,
    executionAuthorized: false,
    containsExperimentalSignals: false,
    containsPredictiveHarIv: false,
    ivCollapseBanner: {
      visible: false,
      status: null,
      title: DR1_IV_COLLAPSE_BANNER_TITLE,
      reasonCodes: [],
      detailLabel: '—',
    },
    degradationBanner: {
      visible: false,
      kind: null,
      tone: 'muted',
      message: null,
    },
    activeReasonChips: [],
    vrpDual: {
      status: null,
      statusTone: 'muted',
      rvRefSource: null,
      rvRefSourceLabel: '—',
      impliedVolLabel: '—',
      impliedTenorLabel: '—',
      ivAgeLabel: '—',
      isStaleIv: false,
      rvRef21dLabel: '—',
      rvSwing5dLabel: '—',
      rvBaseline20dLabel: '—',
      vrpVolSpreadLabel: '—',
      vrpRatioLabel: '—',
      spreadRegime: 'UNKNOWN',
      regimeTag: '—',
      regimeTone: 'muted',
      reasonCodes: [],
    },
    cones: {
      status: null,
      statusTone: 'muted',
      method: null,
      methodLabel: '—',
      lookbackObsLabel: '—',
      rows: CANONICAL_DR1_CONE_HORIZONS.map((h) => buildEmptyConeRow(h)),
      footerNote: DR1_CONES_FOOTER_NOTE,
    },
  };
}

/**
 * Transformador puro de `Dr1VolatilityContextDto` hacia el ViewModel UI Nivel 1.
 * Garantías:
 *  - Todo número nulo o no finito se formatea explícitamente como `'—'`.
 *  - Cero mutaciones de argumentos, cero red, cero reloj oculto, cero imports runtime de core.
 */
export function buildDr1VolatilityViewModel(
  dto: Dr1VolatilityContextDto | null | undefined,
): Dr1VolatilityContextViewModel {
  if (dto === null || dto === undefined) {
    return buildUnavailableViewModel();
  }

  const guard = dto.ivCollapseGuard;
  const vrp = dto.vrpDual;
  const conesDto = dto.cones;

  const guardTriggered = guard.triggered === true;
  const guardReasons = guard.reasonCodes.filter((code) => code !== 'OK');
  const guardIvLabel = formatDr1VolPct(guard.impliedVolAnn, 1);
  const guardRvLabel = formatDr1VolPct(guard.rvReferenceVolAnn, 1);
  const guardRatioLabel = formatDr1Ratio(guard.ivToRvRatio, 2);

  const ivCollapseBanner: Dr1IvCollapseBannerView = {
    visible: guardTriggered,
    status: guard.status,
    title: DR1_IV_COLLAPSE_BANNER_TITLE,
    reasonCodes: guardReasons,
    detailLabel: guardTriggered
      ? `IV30 ${guardIvLabel} vs. RV21 ${guardRvLabel} (ratio ${guardRatioLabel})`
      : '—',
  };

  let degradationBanner: Dr1DegradationBannerView = {
    visible: false,
    kind: null,
    tone: 'muted',
    message: null,
  };
  if (dto.universe === 'BYMA_LITE' && dto.overallStatus === 'ABSTAIN') {
    degradationBanner = {
      visible: true,
      kind: 'BYMA_LITE_ABSTAIN',
      tone: 'danger',
      message: DR1_BYMA_LITE_ABSTAIN_BANNER,
    };
  } else if (dto.universe === 'BYMA_LITE') {
    degradationBanner = {
      visible: true,
      kind: 'BYMA_LITE_DEGRADED',
      tone: 'warning',
      message: DR1_BYMA_LITE_DEGRADED_BANNER,
    };
  } else if (dto.overallStatus === 'ABSTAIN') {
    degradationBanner = {
      visible: true,
      kind: 'ABSTAIN',
      tone: 'danger',
      message: DR1_GENERAL_ABSTAIN_BANNER,
    };
  }

  const seenReasonCodes = new Set<string>();
  const activeReasonChips: Dr1ReasonChipView[] = [];
  for (const code of dto.reasonCodes) {
    if (code === 'OK' || seenReasonCodes.has(code)) continue;
    seenReasonCodes.add(code);
    const meta = REASON_CODE_METADATA[code];
    activeReasonChips.push({
      code,
      label: meta?.label ?? code,
      tone: meta?.tone ?? 'warning',
    });
  }

  const vrpBlockedOrUnavailable =
    guardTriggered ||
    vrp.status === 'BLOCKED_IV_COLLAPSE' ||
    vrp.status === 'ABSTAIN' ||
    vrp.status === 'NOT_SUPPORTED';

  const regimeResolved = resolveVrpRegimeTag(vrp.status, vrp.spreadRegime);

  const vrpDual: Dr1VrpDualView = {
    status: vrp.status,
    statusTone: resolveVrpStatusTone(vrp.status),
    rvRefSource: vrp.rvRefSource,
    rvRefSourceLabel: RV_REF_SOURCE_LABELS[vrp.rvRefSource] ?? '—',
    impliedVolLabel: formatDr1VolPct(vrp.impliedVolAnn, 1),
    impliedTenorLabel: formatDr1TenorDays(vrp.impliedTenorTradingDays),
    ivAgeLabel: formatDr1IvAge(vrp.ivAgeSessions),
    isStaleIv: guard.isStaleIv === true,
    rvRef21dLabel: formatDr1VolPct(vrp.rvRef21dVolAnn, 1),
    rvSwing5dLabel: formatDr1VolPct(vrp.rvReferenceSwing5dVolAnn, 1),
    rvBaseline20dLabel: formatDr1VolPct(vrp.rvBaseline20dVolAnn, 1),
    vrpVolSpreadLabel: vrpBlockedOrUnavailable ? '—' : formatDr1SignedVolPts(vrp.vrpVolSpread, 1),
    vrpRatioLabel: vrpBlockedOrUnavailable ? '—' : formatDr1Ratio(vrp.vrpRatio, 2),
    spreadRegime: vrpBlockedOrUnavailable ? 'UNKNOWN' : vrp.spreadRegime,
    regimeTag: regimeResolved.tag,
    regimeTone: regimeResolved.tone,
    reasonCodes: [...vrp.reasonCodes],
  };

  const horizonByBars = new Map<ConeHorizon, Dr1ConeHorizonContextDto>();
  for (const item of conesDto.horizons) {
    horizonByBars.set(item.horizonBars, item);
  }
  const rows = CANONICAL_DR1_CONE_HORIZONS.map((h) => buildConeRowView(h, horizonByBars.get(h)));

  const cones: Dr1ConesMatrixView = {
    status: conesDto.status,
    statusTone: resolveConeStatusTone(conesDto.status),
    method: conesDto.method,
    methodLabel: CONE_METHOD_LABELS[conesDto.method] ?? '—',
    lookbackObsLabel:
      isDr1Finite(conesDto.lookbackObs) && conesDto.lookbackObs > 0
        ? `${Math.trunc(conesDto.lookbackObs)} obs.`
        : '—',
    rows,
    footerNote: DR1_CONES_FOOTER_NOTE,
  };

  return {
    available: true,
    emptyMessage: null,
    symbol: dto.symbol.trim() !== '' ? dto.symbol : '—',
    universe: dto.universe,
    asOfUtcLabel: formatDr1UtcSec(dto.asOfUtcSec),
    overallStatus: dto.overallStatus,
    overallTone: resolveOverallTone(dto.overallStatus),
    headerSeal: DR1_HEADER_SEAL,
    contextOnlyTag: DR1_CONTEXT_ONLY_TAG,
    governanceLevel: DR1_GOVERNANCE_LEVEL,
    executionAuthorized: false,
    containsExperimentalSignals: false,
    containsPredictiveHarIv: false,
    ivCollapseBanner,
    degradationBanner,
    activeReasonChips,
    vrpDual,
    cones,
  };
}
