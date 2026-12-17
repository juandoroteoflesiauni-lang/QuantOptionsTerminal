import type { Dr7ConfluenceSnapshotDto, Dr1VolatilityContextDto, FeedStatus, OrderBook5LevelsDto,
  PreTradeGuardrailSnapshotDto, V22PromotedBundleDto } from '../data/liveTypes.js';
import { buildV22PromotedViewModel } from '../components/stock-detail/v22PromotedViewModel.js';
import { formatMarketTime } from './marketTime.js';

export type StockIndicatorInput = Readonly<{
  v22?: V22PromotedBundleDto | null | undefined;
  bvc?: { readonly alignment: number | null; readonly absorptionScore: number | null } | null | undefined;
  market: 'AR' | 'US';
  loading: boolean;
  dr7: Dr7ConfluenceSnapshotDto | null;
  dr1: Dr1VolatilityContextDto | null;
  institutional: {
    readonly available: boolean;
    readonly gammaBadge: { readonly kind: string };
    readonly dominantConfluence: 'BOUNCE' | 'BREAKOUT' | 'BALANCED';
    readonly bounceScore: number | null;
    readonly breakoutScore: number | null;
  };
  book?: OrderBook5LevelsDto | null | undefined;
  guardrail: PreTradeGuardrailSnapshotDto | null | undefined;
  netGamma: number | null | undefined;
  gammaAsOf: number | null | undefined;
  gammaLoading?: boolean | undefined;
  feed: FeedStatus | null | undefined;
  quoteSource?: 'bars' | 'stream' | 'snapshot' | undefined;
  quoteAsOf?: number | null | undefined;
  asOf: number | null | undefined;
  volState?: 'loading' | 'unsupported' | 'unavailable' | 'available' | undefined;
}>;

type Tone = 'up' | 'down' | 'positive' | 'negative' | 'elevated' | 'compressed' | 'alert' | 'risk' | 'muted' | 'plain';
type Status = 'Promovida · Holdout sellado' | 'Cargando' | 'Disponible' | 'Diferido' | 'Cierre' | 'Sin cobertura' | 'Sin datos suficientes' | 'Parcial' | 'Vencido' | 'Bloqueado';
export type StockIndicator = Readonly<{
  id: 'bias' | 'institutional' | 'premium' | 'gamma' | 'risk' | 'quote';
  label: string;
  value: string;
  status: Status;
  tone: Tone;
  detail: string;
  source: string;
  unit: string;
  updated: string;
  limitation: string;
  panel: 'dr7' | 'instit' | 'dr1' | 'ticket' | null;
}>;

const finite = (n: number | null | undefined): n is number => n != null && Number.isFinite(n);
const time = (n: number | null | undefined) => finite(n) && n > 0 ? formatMarketTime(n) : '—';
const pending = (loading: boolean) => loading ? 'Cargando' : 'Sin datos suficientes';

function bias({ dr7, loading, asOf }: StockIndicatorInput): StockIndicator {
  const v = dr7?.familyVector;
  const valid = v && (dr7.status === 'VALID' || dr7.status === 'DEGRADED') && dr7.pitValid && dr7.dagValid &&
    [v.observedFamiliesCount, v.applicableFamiliesCount, v.bullishFamiliesCount, v.bearishFamiliesCount]
      .every(n => Number.isSafeInteger(n) && n >= 0) &&
    v.observedFamiliesCount > 0 && v.observedFamiliesCount <= v.applicableFamiliesCount &&
    v.bullishFamiliesCount + v.bearishFamiliesCount <= v.observedFamiliesCount;
  const direction = valid ? Math.sign(v.bullishFamiliesCount - v.bearishFamiliesCount) : 0;
  const strength = v?.meanAvailableStrength01;
  const intensity = finite(strength) && strength >= 0 && strength <= 1 ? String(Math.round(strength * 100)) + '/100' : '—';
  const value = direction > 0 ? 'Alcista' : direction < 0 ? 'Bajista' : 'Neutro';
  const stale = dr7?.reasonCodes.includes('F7_FEED_STALE');
  const partial = valid && (intensity === '—' || dr7.status === 'DEGRADED' || v.observedFamiliesCount < v.applicableFamiliesCount);
  return {
    id: 'bias', label: 'Sesgo de mercado', panel: 'dr7',
    value: valid ? value + ' · ' + intensity : '—',
    status: !valid ? pending(loading) : stale || partial ? 'Parcial' : 'Disponible',
    tone: !valid ? 'muted' : partial || stale ? 'alert' : direction > 0 ? 'up' : direction < 0 ? 'down' : 'plain',
    detail: valid ? value + ' · Intensidad ' + intensity + ' · ' + String(v.observedFamiliesCount) + ' de ' + String(v.applicableFamiliesCount) +
      ' familias. Familias con lectura positiva ' + String(v.bullishFamiliesCount) + ', negativa ' + String(v.bearishFamiliesCount) + '.'
      : 'Faltan observaciones válidas o el motor se abstuvo de emitir una lectura.',
    source: 'Confluencia de familias · DR-7', updated: time(dr7 ? dr7.emitUtcSec : asOf), unit: 'Intensidad de 0 a 100',
    limitation: (stale ? 'La fuente de liquidez está vencida. ' : '') + 'La intensidad mide fuerza media. No expresa una probabilidad.',
  };
}

function context(input: StockIndicatorInput): StockIndicator {
  const { institutional: vm, loading, asOf, book } = input;
  const base = { id: 'institutional', label: 'Contexto institucional', panel: 'instit' } as const;
  if (input.market === 'AR') {
    const hasDepth = !!book && (book.bids.length > 0 || book.asks.length > 0);
    return { ...base, panel: 'ticket', value: hasDepth ? 'Libro BYMA' : '—', status: hasDepth ? 'Disponible' : pending(loading),
      tone: hasDepth ? 'plain' : 'muted', unit: 'Niveles por lado', source: book?.source || 'Libro de órdenes BYMA',
      updated: time(book ? book.asOfUtcSec : asOf),
      detail: hasDepth ? 'Compras en ' + String(book.bids.length) + ' niveles y ventas en ' + String(book.asks.length) + ' niveles.'
        : 'La fuente local no entregó niveles de compra o venta.',
      limitation: 'La profundidad publicada describe las órdenes visibles. La puntuación de ruptura de EE. UU. no se aplica a BYMA.' };
  }
  const kind = vm.available ? vm.gammaBadge.kind : 'UNKNOWN';
  const hazard = kind === 'SHORT_GAMMA_BOUNCE_HAZARD';
  const positive = kind === 'POSITIVE_GAMMA';
  const negative = hazard || kind === 'NEGATIVE_GAMMA';
  const value = positive ? 'Gamma positiva' : negative ? 'Gamma negativa' : kind === 'NEUTRAL' ? 'Gamma neutra' : '—';
  const score = (n: number | null) => finite(n) && n >= 0 && n <= 100 ? String(Math.round(n)) : '—';
  const rupture = 'Puntuación de ruptura ' + score(vm.breakoutScore);
  const bounce = 'Puntuación de rebote ' + score(vm.bounceScore);
  const scores = vm.dominantConfluence === 'BOUNCE' ? [bounce, rupture] : [rupture, bounce];
  return { ...base, value, status: !vm.available ? pending(loading) : value === '—' ? 'Parcial' : 'Disponible',
    tone: hazard ? 'risk' : positive ? 'positive' : negative ? 'negative' : 'muted',
    source: 'VWAP anclado y exposición gamma', updated: time(asOf), unit: 'Puntos de 0 a 100',
    detail: vm.available ? [negative ? 'Gamma negativa teórica' : value, 'Índice espacial ruptura/rebote (no calibrado)', ...scores].join(' · ')
      : 'Falta el contexto institucional de este instrumento.',
    limitation: 'Las puntuaciones comparan la confluencia de niveles. No son probabilidades de movimiento.' };
}

const volLimits: Readonly<Record<string, string>> = {
  BYMA_LITE_NO_IV_SURFACE: 'La fuente BYMA solo aporta volatilidad realizada para este activo.',
  MISSING_IMPLIED_VOL: 'Falta volatilidad implícita utilizable.',
  STALE_ORATS_IV30: 'La volatilidad implícita de ORATS está vencida.',
  ILLIQUID_BYMA_LITE_BLOCKED: 'La liquidez disponible es insuficiente.',
  MISSING_RV_ONLY_REFERENCE: 'Falta historia para la referencia de volatilidad realizada.',
  INVALID_IMPLIED_TENOR: 'El plazo de la volatilidad implícita es inválido.',
  INVALID_HORIZON_BARS: 'Faltan barras para el horizonte elegido.',
  INVALID_TIMESTAMP_UTC_SEC: 'La hora de la observación es inválida.',
  VRP_TENOR_MISMATCH_WARNING: 'Los horizontes de las volatilidades difieren.',
};

function premium({ market, dr1, loading, volState, asOf }: StockIndicatorInput): StockIndicator {
  const v = dr1?.vrpDual;
  const blocked = dr1?.ivCollapseGuard.triggered || dr1?.overallStatus === 'BLOCKED_IV_COLLAPSE' || v?.status === 'BLOCKED_IV_COLLAPSE';
  const reasons = [...new Set([...(v?.reasonCodes ?? []), ...(dr1?.reasonCodes ?? [])])];
  const stale = reasons.includes('STALE_ORATS_IV30');
  const usable = !!v && (v.status === 'VALID' || v.status === 'DEGRADED') && !blocked && !stale &&
    dr1.overallStatus !== 'ABSTAIN' && finite(v.vrpVolSpread);
  const supported = v?.status !== 'NOT_SUPPORTED' && volState !== 'unsupported';
  const refreshFailed = usable && market === 'US' && volState === 'unavailable';
  const status: Status = blocked ? 'Bloqueado' : stale ? 'Vencido' : usable
    ? refreshFailed || v.status === 'DEGRADED' || dr1.overallStatus === 'DEGRADED' ? 'Parcial' : 'Disponible'
    : market === 'US' && volState === 'loading' ? 'Cargando'
    : !supported ? 'Sin cobertura' : pending(loading);
  const regime = v?.spreadRegime;
  const label = regime === 'RICH_IV' ? 'Elevada' : regime === 'CHEAP_IV' ? 'Comprimida' : regime === 'FAIR_IV' ? 'Normal' : '—';
  const spread = usable && finite(v.vrpVolSpread) ? v.vrpVolSpread * 100 : Number.NaN;
  const reason = reasons.map(r => volLimits[r]).filter(Boolean).join(' ');
  return {
    id: 'premium', label: 'Prima de volatilidad', panel: 'dr1',
    value: finite(spread) ? (spread > 0 ? '+' : '') + spread.toFixed(1).replace('.', ',') + ' pp' : '—',
    status, tone: blocked ? 'risk' : !usable ? 'muted' : regime === 'RICH_IV' ? 'elevated' : regime === 'CHEAP_IV' ? 'compressed' : 'plain',
    detail: 'Diferencia entre la volatilidad implícita y la referencia de volatilidad realizada.' + (usable ? ' Prima según el cociente IV/RV · ' + label : ''),
    source: 'Contexto de volatilidad · DR-1', updated: time(dr1 ? dr1.asOfUtcSec : asOf), unit: 'Puntos porcentuales',
    limitation: blocked ? 'Una caída extrema de la volatilidad implícita bloqueó el cálculo.'
      : status === 'Cargando' ? 'Se está consultando la volatilidad del activo.'
      : refreshFailed ? 'Falló la actualización de volatilidad. Se conserva la última cifra disponible.' + (reason ? ' ' + reason : '')
      : reason || (usable ? 'La referencia depende del horizonte y la historia disponibles.'
        : !supported ? 'Este activo no tiene una fuente de volatilidad implícita compatible.'
        : 'Faltan valores comparables de volatilidad implícita y realizada.'),
  };
}

function gamma({ netGamma, gammaAsOf, gammaLoading, loading, market }: StockIndicatorInput): StockIndicator {
  const valid = finite(netGamma);
  return {
    id: 'gamma', label: 'Exposición gamma', panel: 'instit',
    value: !valid ? '—' : netGamma > 0 ? 'Positiva' : netGamma < 0 ? 'Negativa' : 'Neutra',
    tone: !valid ? 'muted' : netGamma > 0 ? 'positive' : netGamma < 0 ? 'negative' : 'plain',
    status: valid ? 'Disponible' : pending(gammaLoading ?? loading), updated: time(gammaAsOf),
    source: market === 'AR' ? 'Cadena de opciones BYMA' : 'Cadena de opciones de EE. UU.', unit: 'Signo del GEX neto',
    detail: valid ? 'Indica el signo de la exposición gamma agregada de las opciones incluidas.'
      : 'La cadena no aportó una exposición gamma neta calculable.',
    limitation: 'La cobertura depende de los contratos disponibles y del criterio de signo del modelo.',
  };
}

const guardLimits: Readonly<Record<string, string>> = {
  ALL_BLOCKS_UNAVAILABLE: 'No hay controles evaluables.',
  FEED_STALE_OR_DISCONNECTED: 'Los datos están vencidos o desconectados.',
  BYMA_LITE_GATE_ABSTAIN: 'Falta liquidez para emitir una lectura.',
  BYMA_LITE_GATE_DEGRADED: 'La lectura de liquidez es parcial.',
  WTB_CRITICAL_COVERAGE_LT_50PCT: 'El libro cubre menos de la mitad del tamaño evaluado.',
  WTB_PARTIAL_LOWER_BOUND: 'La profundidad solo permite una estimación parcial.',
  WTB_LEVEL1_CONCENTRATION_GT_70PCT: 'El primer nivel concentra más del 70 %.',
  WTB_DEGRADED_OR_UNSUPPORTED: 'La profundidad tiene cobertura limitada.',
  CCL_LOO_INVALID_FOR_BIMONETARY: 'La referencia cambiaria es inválida.',
  CCL_LOO_DEGRADED: 'La referencia cambiaria es parcial.',
  CCL_TARGET_OUTLIER_GT_3SIGMA: 'El tipo de cambio implícito supera tres desvíos de la referencia.',
};

function risk({ market, guardrail, loading, asOf }: StockIndicatorInput): StockIndicator {
  const local = market === 'AR' ? guardrail : null;
  const status = local?.overallStatus;
  const reasons = local?.reasonCodes.map(r => guardLimits[r]).filter(Boolean).join(' ');
  return {
    id: 'risk', label: 'Control de riesgo operativo', panel: market === 'AR' ? 'ticket' : null,
    value: status === 'BLOCKED' ? 'Bloqueado' : status === 'CAUTION' ? 'Cautela' : status === 'CLEAR' ? 'Dentro de límites' : '—',
    status: market === 'US' ? 'Sin cobertura' : status === 'BLOCKED' ? 'Bloqueado'
      : !status || status === 'UNAVAILABLE' ? pending(loading) : 'Disponible',
    tone: status === 'BLOCKED' ? 'risk' : status === 'CAUTION' ? 'alert' : status === 'CLEAR' ? 'plain' : 'muted',
    source: 'Controles previos a la operación · BYMA', unit: 'Estado operativo',
    updated: market === 'US' ? '—' : time(local ? local.asOfUtcSec : asOf),
    detail: market === 'US' ? 'El control vigente solo evalúa activos de BYMA. EE. UU. requiere un modelo independiente.'
      : 'Evalúa la profundidad, la liquidez y la referencia cambiaria aplicable.',
    limitation: market === 'US' ? 'No hay evaluación de riesgo operativo para este mercado.'
      : reasons || (status && status !== 'UNAVAILABLE' ? 'El control es informativo. No autoriza la ejecución.' : 'No se recibió la evaluación del activo.'),
  };
}

function quote({ feed, market, asOf, loading, quoteSource, quoteAsOf }: StockIndicatorInput): StockIndicator {
  // A snapshot timestamp belongs to the snapshot only, even for the same instrument.
  const updated = time(quoteSource === 'stream' || quoteSource === 'bars' ? quoteAsOf
    : quoteAsOf === undefined ? asOf : quoteAsOf);
  const common = { id: 'quote', label: 'Estado de cotización', panel: null, updated } as const;
  const venue = market === 'AR' ? 'BYMA' : 'EE. UU.';
  if (quoteSource === 'bars') return {
    ...common, status: 'Parcial', value: 'Últ. cierre', tone: 'alert',
    source: 'Barras de precios · ' + venue, unit: 'Cierre de la última vela',
    detail: 'El precio corresponde al cierre de la última vela disponible. La hora indica la actualización de las barras.',
    limitation: 'Falta una cotización confirmada del instrumento.',
  };
  if (quoteSource === 'stream') return {
    ...common, status: 'Parcial', value: 'Último precio', tone: 'alert',
    source: 'Flujo de cotizaciones · ' + venue, unit: 'Precio recibido',
    detail: 'Se muestra el último precio recibido y la hora de esa observación en Nueva York.',
    limitation: 'La modalidad y la demora del flujo no están confirmadas.',
  };
  const status: Status = feed === 'DIFERIDO_20M' ? 'Diferido' : feed === 'EOD_CIERRE' ? 'Cierre'
    : feed === 'PARTIAL' ? 'Parcial' : feed === 'LIVE' ? 'Disponible' : pending(loading);
  return {
    ...common, status,
    value: status === 'Sin datos suficientes' ? '—' : status === 'Disponible' ? 'En vivo' : status,
    tone: status === 'Disponible' ? 'plain' : status === 'Sin datos suficientes' ? 'muted' : 'alert',
    source: market === 'AR' ? 'Ficha de cotización BYMA' : 'Cotización de EE. UU.', unit: 'Estado de la fuente',
    detail: 'Informa la modalidad de los datos del instrumento y su hora en Nueva York.',
    limitation: status === 'Diferido' ? 'La fuente informa una demora de 20 minutos.'
      : status === 'Cierre' ? 'Los valores corresponden al último cierre disponible.'
      : status === 'Cargando' ? 'Se solicitó la cotización del activo.'
      : status === 'Parcial' ? 'La fuente solo entregó parte de la información.'
      : status === 'Disponible' ? 'El horario operativo de la bolsa puede diferir del instante del dato.'
      : 'No se recibió una cotización válida para este instrumento.',
  };
}

export function bvcReading(bvc: StockIndicatorInput['bvc']) {
  const flow = bvc?.alignment;
  const score = bvc?.absorptionScore;
  const buy = finite(flow) ? `${(100 * flow).toFixed(1)}%` : '—';
  const absorption = finite(score) ? score.toFixed(2) : '—';
  return {
    label: 'BVC / VSA',
    value: `${buy} / ${absorption}`,
    tone: finite(flow) || finite(score) ? 'plain' : 'muted',
    detail: 'Compra estimada en 24 barras cerradas de 5m y absorción media de las últimas tres (0–1).',
  } as const;
}

function promotedVolatility({ v22, loading }: StockIndicatorInput): StockIndicator {
  const model = buildV22PromotedViewModel(v22);
  const { horizonSigma, bgkTouch, stalenessFlag } = model.h2;
  const touch = v22?.h2.bgk_zero_eod_p_touch;
  const stale = model.reasonCode === 'STALE_ORATS' || (model.status === 'VALID' && stalenessFlag);
  const valid = model.status === 'VALID' && !stale && horizonSigma !== '—' &&
    finite(touch) && touch >= 0 && touch <= 1;
  return {
    id: 'risk', label: 'Volatilidad v2-2', panel: 'dr1',
    value: valid ? `Sigma 2D ${horizonSigma} · BGK +1σ ${bgkTouch}` : '—',
    tone: valid ? 'plain' : 'muted',
    status: valid ? 'Promovida · Holdout sellado' : stale ? 'Vencido'
      : model.status === 'NOT_SUPPORTED' ? 'Sin cobertura'
        : model.status === 'DEGRADED' ? 'Parcial' : pending(loading && v22 == null),
    source: 'v2-2 · GAUSS y BGK_ZERO', unit: 'Volatilidad y probabilidad de toque (%)',
    updated: time(v22?.h2.as_of_utc),
    detail: valid ? 'Sigma a dos ruedas y probabilidad de tocar la barrera superior de +1σ al cierre.'
      : model.reasonLabel ?? (stale ? 'La estimación de dos ruedas está vencida.' : 'Estimación de dos ruedas incompleta.'),
    limitation: 'La probabilidad de toque se evalúa en cierres diarios. No incluye toques intradiarios.',
  };
}

export function stockDetailIndicators(input: StockIndicatorInput): readonly StockIndicator[] {
  return [bias(input), context(input), premium(input), gamma(input),
    input.market === 'AR' ? risk(input) : promotedVolatility(input), quote(input)];
}
