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

export function buildV22PromotedViewModel(bundle: V22PromotedBundleDto | null | undefined) {
  const h2 = horizonView(2, bundle?.h2);
  const h5 = horizonView(5, bundle?.h5);
  const regime = bundle?.h2.regime_label ?? bundle?.regimeLabel ?? 'UNAVAILABLE';
  const reasonCode = bundle?.reasonCode ?? V22_EMPTY_VALUE;
  return {
    h2,
    h5,
    status: bundle?.status ?? 'UNAVAILABLE',
    regime,
    regimeTone: VRP_TONE[regime],
    reasonCode,
    reasonLabel: reasonCode === 'OK' ? null
      : bundle == null ? 'Snapshot de volatilidad promovida no disponible.'
        : Object.prototype.hasOwnProperty.call(REASON_LABELS, reasonCode) ? REASON_LABELS[reasonCode] : reasonCode,
    governanceStage: 'PROMOTED_SEALED_HOLDOUT' as const,
    stalenessFlag: h2.stalenessFlag || h5.stalenessFlag,
  };
}
