import type { V22PromotedBundleDto, V22PromotedDto, V22VrpRegime } from '../../data/liveTypes.js';

export const V22_EMPTY_VALUE = '—';

const GAUSS_QUANTILES = [
  { label: 'p05', probability: 0.05 },
  { label: 'p10', probability: 0.10 },
  { label: 'p25', probability: 0.25 },
  { label: 'p50', probability: 0.50 },
  { label: 'p75', probability: 0.75 },
  { label: 'p90', probability: 0.90 },
  { label: 'p95', probability: 0.95 },
] as const;

const VRP_TONE = {
  ELEVATED_VRP: 'positive',
  NEUTRAL_VRP: 'neutral',
  COMPRESSED_VRP: 'warning',
  STRESS_INVERTED: 'danger',
  UNAVAILABLE: 'muted',
} as const satisfies Record<V22VrpRegime, string>;

export const V22_VRP_TONE_COLOR = {
  positive: '#2EDC7E',
  neutral: '#93C5FD',
  warning: '#F5B544',
  danger: '#FF5468',
  muted: '#9CA3AF',
} as const satisfies Record<(typeof VRP_TONE)[V22VrpRegime], string>;

export const V22_OVERLAY_MODES = ['OFF', '2D', '5D'] as const;
export type V22OverlayMode = (typeof V22_OVERLAY_MODES)[number];

const REASON_LABELS: Readonly<Partial<Record<string, string>>> = {
  BYMA_LITE: 'La volatilidad promovida no está disponible para BYMA Lite.',
  SYMBOL_LEVEL_UNAVAILABLE: 'El símbolo carece de un nivel de varianza para esta añada.',
  STALE_ORATS: 'El historial de ORATS está desactualizado.',
  MISSING_ORATS_FEATURES: 'Faltan features históricas de ORATS para la rueda anterior.',
  ORATS_LAG1_UNAVAILABLE: 'No hay una observación causal de ORATS para la rueda anterior.',
  INSUFFICIENT_HISTORY: 'Historial RTH insuficiente para el pronóstico.',
  MISSING_RV_HISTORY: 'Historial RTH insuficiente para el pronóstico.',
  PRE_HOLDOUT_ABSTAIN: 'La fecha de evaluación precede a la primera añada calibrada.',
  BEFORE_FIRST_VINTAGE: 'La fecha de evaluación precede a la primera añada calibrada.',
  INVALID_RTH_CALENDAR: 'El calendario RTH es inválido.',
  NON_FINITE_FORECAST: 'El pronóstico quedó fuera del rango numérico.',
  MISSING_SPOT: 'El precio de referencia no está disponible.',
};

function finite(value: number | null | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function fixed(value: number | null | undefined, suffix = ''): string {
  return finite(value) ? value.toFixed(2) + suffix : V22_EMPTY_VALUE;
}

function percent(value: number | null | undefined): string {
  return finite(value) ? fixed(value * 100, '%') : V22_EMPTY_VALUE;
}

function horizonView(horizon: 2 | 5, dto: V22PromotedDto | undefined) {
  const variance = dto?.value;
  const usable = finite(variance) && variance > 0;
  const band = dto?.uncertainty_band;
  const low = band?.[0];
  const high = band?.[1];
  return {
    horizon,
    annualizedVol: usable ? percent(Math.sqrt(252 * variance)) : V22_EMPTY_VALUE,
    horizonSigma: usable ? percent(Math.sqrt(horizon * variance)) : V22_EMPTY_VALUE,
    gaussBand: finite(low) && finite(high) ? fixed(low) + ' — ' + fixed(high) : V22_EMPTY_VALUE,
    bgkTouch: percent(dto?.bgk_zero_eod_p_touch),
    gaussQuantiles: GAUSS_QUANTILES.map(({ label, probability }) => {
      const quantile = dto?.gauss_quantiles.find(point => point.probability === probability);
      return { label, logReturn: percent(quantile?.log_return), price: fixed(quantile?.price) };
    }),
    modelVersion: dto?.model_version ?? V22_EMPTY_VALUE,
    pitLagPolicy: dto?.pit_lag_policy ?? V22_EMPTY_VALUE,
    stalenessFlag: dto?.staleness_flag === true,
    sampleQualityBadge: dto?.sample_quality_badge ?? V22_EMPTY_VALUE,
    asOfUtc: finite(dto?.as_of_utc) ? String(dto.as_of_utc) : V22_EMPTY_VALUE,
  };
}

function promotedMetadata(bundle: V22PromotedBundleDto | null | undefined) {
  const regime = bundle?.h2.regime_label ?? bundle?.regimeLabel ?? 'UNAVAILABLE';
  const reasonCode = bundle?.reasonCode ?? V22_EMPTY_VALUE;
  return {
    status: bundle?.status ?? 'UNAVAILABLE',
    regime,
    regimeTone: VRP_TONE[regime],
    reasonCode,
    reasonLabel: reasonCode === 'OK' ? null
      : bundle == null ? 'Snapshot de volatilidad promovida no disponible.'
        : Object.prototype.hasOwnProperty.call(REASON_LABELS, reasonCode) ? REASON_LABELS[reasonCode] : reasonCode,
    governanceStage: 'PROMOTED_SEALED_HOLDOUT' as const,
    stalenessFlag: bundle?.h2.staleness_flag === true || bundle?.h5.staleness_flag === true,
  };
}

export function buildV22PromotedViewModel(bundle: V22PromotedBundleDto | null | undefined) {
  return {
    ...promotedMetadata(bundle),
    h2: horizonView(2, bundle?.h2),
    h5: horizonView(5, bundle?.h5),
  };
}

function positiveFinite(value: number | null | undefined): number | null {
  return finite(value) && value > 0 ? value : null;
}

export function buildV22ChartOverlay(bundle: V22PromotedBundleDto | null | undefined, mode: V22OverlayMode) {
  if (bundle == null || mode === 'OFF') return null;
  const horizon = mode === '2D' ? 2 : 5;
  const dto = horizon === 2 ? bundle.h2 : bundle.h5;
  const quantiles = GAUSS_QUANTILES.map(({ label, probability }) => ({
    label,
    price: positiveFinite(dto.gauss_quantiles.find(point => point.probability === probability)?.price),
  }));
  if (quantiles.every(point => point.price === null)) return null;

  const variance = positiveFinite(dto.value);
  const annualizedVol = variance === null ? null : positiveFinite(Math.sqrt(252 * variance));
  const horizonSigma = variance === null ? null : positiveFinite(Math.sqrt(horizon * variance));
  const spot = quantiles.find(point => point.label === 'p50')?.price ?? null;
  const multiplier = positiveFinite(bundle.bgkBarrierSigmaMultiplier);
  const pTouch = dto.bgk_zero_eod_p_touch;
  const metadata = promotedMetadata(bundle);
  return {
    ...metadata,
    regimeColor: V22_VRP_TONE_COLOR[metadata.regimeTone],
    horizon,
    quantiles,
    annualizedVol,
    horizonSigma,
    barrierPrice: spot === null || horizonSigma === null || multiplier === null
      ? null
      : positiveFinite(spot * Math.exp(multiplier * horizonSigma)),
    pTouch: finite(pTouch) && pTouch >= 0 && pTouch <= 1 ? pTouch : null,
  };
}

export type V22ChartOverlay = NonNullable<ReturnType<typeof buildV22ChartOverlay>>;
