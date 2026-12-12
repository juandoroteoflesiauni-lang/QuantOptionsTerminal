const price = new Intl.NumberFormat('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const fractional = new Intl.NumberFormat('es-AR', { minimumFractionDigits: 4, maximumFractionDigits: 4 });
const tiny = new Intl.NumberFormat('es-AR', { minimumFractionDigits: 6, maximumFractionDigits: 6 });

/** The value is in the chart's own price units. Never rescale a US listing to an ADR or CEDEAR. */
export function formatAveragePrice(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '—';
  const amount = Math.abs(value);
  const formatter = amount >= 1 || amount === 0 ? price : amount >= 0.01 ? fractional : tiny;
  return formatter.format(value);
}

export const averageColors = ['#38BDF8', '#8B7CF6', '#F5B544', '#FF5468'] as const;
