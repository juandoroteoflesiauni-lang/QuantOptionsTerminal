import { metricCatalog, type MetricCurrency, type MetricDefinition, type MetricKey } from './metricCatalog.js';

export interface MetricEvidence {
  readonly source?: string | null | undefined;
  readonly sourceStatus?: string | null | undefined;
  readonly asOfUtcSec?: number | null | undefined;
  readonly tradeDate?: string | null | undefined;
  readonly expiryCode?: string | null | undefined;
  readonly expiryUtcSec?: number | null | undefined;
  readonly contractMultiplier?: number | null | undefined;
  readonly currency?: MetricCurrency;
  readonly stale?: boolean;
  readonly unavailable?: boolean;
  readonly invalid?: boolean;
  readonly reason?: string | null | undefined;
}

export interface MetricView {
  readonly definition: MetricDefinition;
  readonly value: number;
  readonly staleValue: number | null;
  readonly status: 'available' | 'stale' | 'missing' | 'invalid';
  readonly sign: 'positive' | 'negative' | 'zero' | null;
  readonly currency: MetricCurrency | null;
  readonly badge: 'STALE' | 'N/A' | null;
  readonly text: string;
  readonly tooltip: string;
  readonly evidence: Readonly<MetricEvidence>;
}

const numberFormats = {
  0: new Intl.NumberFormat('es-AR', { minimumFractionDigits: 0, maximumFractionDigits: 0 }),
  1: new Intl.NumberFormat('es-AR', { minimumFractionDigits: 1, maximumFractionDigits: 1 }),
  2: new Intl.NumberFormat('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
  3: new Intl.NumberFormat('es-AR', { minimumFractionDigits: 3, maximumFractionDigits: 3 }),
  5: new Intl.NumberFormat('es-AR', { minimumFractionDigits: 5, maximumFractionDigits: 5 }),
};
const compactScales = [
  { scale: 1e9, suffix: ' B', decimals: 2 },
  { scale: 1e6, suffix: ' M', decimals: 2 },
  { scale: 1e3, suffix: ' K', decimals: 1 },
] as const;
const unitSuffix = {
  '%': '%', pp: ' pp', días: ' días', contratos: ' contratos', ms: ' ms',
  '×': '×', precio: '', moneda: '', ruedas: ' ruedas', nodos: ' nodos',
  'moneda/1% spot': ' / 1% spot', 'delta monetario/1 pp IV': ' delta / 1 pp IV',
  'delta monetario/día': ' delta / día',
} satisfies Record<MetricDefinition['unit'], string>;
const stateDetail = {
  available: null, stale: 'Dato vencido', missing: 'Dato no informado', invalid: 'Valor no válido',
} as const;

function formatValue(value: number, definition: MetricDefinition, currency: MetricCurrency | null): string {
  const magnitude = Math.abs(value);
  const tier = definition.compact ? compactScales.find(({ scale }) => magnitude >= scale) : undefined;
  const formatted = tier
    ? numberFormats[tier.decimals].format(magnitude / tier.scale) + tier.suffix
    : numberFormats[definition.decimals].format(magnitude);
  const amount = currency === null ? formatted : currency + ' ' + formatted;
  const convention = definition.signConvention;
  if (value !== 0 && (convention === 'positive-credit' || convention === 'positive-debit')) {
    const credit = convention === 'positive-credit' ? value > 0 : value < 0;
    return (credit ? 'Crédito ' : 'Débito ') + amount;
  }
  const prefix = value < 0 || (convention === 'loss-magnitude' && value > 0)
    ? '−' : value > 0 && convention === 'signed' ? '+' : '';
  return prefix + amount + unitSuffix[definition.unit];
}

export function presentMetric(key: MetricKey, raw: number | null | undefined, evidence: MetricEvidence = {}): MetricView {
  const definition: MetricDefinition = metricCatalog[key];
  const isMoney = definition.unit === 'precio' || definition.unit === 'moneda' ||
    definition.unit === 'moneda/1% spot' || definition.unit === 'delta monetario/1 pp IV' ||
    definition.unit === 'delta monetario/día';
  const currency = isMoney ? definition.fixedCurrency ?? evidence.currency ?? null : null;
  const scaled = typeof raw === 'number' ? raw * (definition.inputScale === 'fraction' ? 100 : 1) : Number.NaN;
  const valid = !evidence.invalid && Number.isFinite(scaled) && (!isMoney || currency !== null);
  const status = evidence.stale ? 'stale'
    : evidence.invalid ? 'invalid'
      : evidence.unavailable || raw == null ? 'missing'
        : valid ? 'available' : 'invalid';
  const normalized = Object.is(scaled, -0) ? 0 : scaled;
  const value = status === 'available' ? normalized : Number.NaN;
  const sign = status !== 'available' ? null : value < 0 ? 'negative' : value > 0 ? 'positive' : 'zero';
  const badge = status === 'stale' ? 'STALE' : status === 'available' ? null : 'N/A';
  const stamp = evidence.asOfUtcSec;
  const asOfUtcSec = typeof stamp === 'number' && Number.isSafeInteger(stamp) && stamp > 0 && stamp <= 4_102_444_800
    ? stamp : null;
  const tooltip = [
    definition.description, stateDetail[status], evidence.reason, evidence.source, evidence.sourceStatus,
    evidence.expiryCode, evidence.tradeDate,
    asOfUtcSec === null ? null : new Date(asOfUtcSec * 1_000).toISOString(),
  ].filter(Boolean).join(' · ');
  return {
    definition, value, staleValue: status === 'stale' && valid ? normalized : null,
    status, sign, currency, badge,
    text: status === 'available' ? formatValue(value, definition, currency) : '—',
    tooltip, evidence: { ...evidence, asOfUtcSec },
  };
}
