export type MetricPriority = 'Core en vivo' | 'Secundario' | 'Diagnóstico ocultable';
export type MetricCurrency = 'ARS' | 'USD' | 'USD equivalente';
export type MetricSignConvention =
  | 'unsigned'
  | 'signed'
  | 'positive-credit'
  | 'positive-debit'
  | 'loss-magnitude';
export type MetricUnit =
  | '%' | 'pp' | 'días' | 'contratos' | 'ms' | '×' | 'precio' | 'moneda'
  | 'ruedas' | 'nodos' | 'moneda/1% spot' | 'delta monetario/1 pp IV' | 'delta monetario/día';

export interface MetricDefinition {
  readonly label: string;
  readonly shortLabel: string;
  readonly category: 'Cotización' | 'Volatilidad' | 'Exposición' | 'Flujo' | 'Riesgo' | 'Diagnóstico';
  readonly unit: MetricUnit;
  readonly decimals: 0 | 1 | 2 | 3 | 5;
  readonly signConvention: MetricSignConvention;
  readonly description: string;
  readonly priorityTier: MetricPriority;
  readonly inputScale?: 'fraction';
  readonly fixedCurrency?: MetricCurrency;
  readonly compact?: boolean;
}

const volPct = {
  category: 'Volatilidad', unit: '%', decimals: 1, signConvention: 'unsigned',
  priorityTier: 'Core en vivo',
} as const;
const volSpread = { ...volPct, unit: 'pp', signConvention: 'signed' } as const;
const rankPct = { ...volPct, decimals: 0, priorityTier: 'Secundario' } as const;
const optionPrice = {
  category: 'Cotización', unit: 'precio', decimals: 2, signConvention: 'unsigned',
  priorityTier: 'Core en vivo',
} as const;
const moneyRisk = {
  category: 'Riesgo', unit: 'moneda', decimals: 0, signConvention: 'unsigned',
  priorityTier: 'Core en vivo',
} as const;
const exposure = {
  category: 'Exposición', unit: 'moneda/1% spot', decimals: 0, signConvention: 'signed',
  priorityTier: 'Core en vivo', compact: true,
} as const;
const flow = { ...exposure, category: 'Flujo', unit: 'moneda', compact: false, priorityTier: 'Secundario' } as const;

export const metricCatalog = {
  'ArOptionsResponse.vrpSpread': {
    ...volSpread, inputScale: 'fraction', label: 'Diferencial IV–RV del vencimiento principal',
    shortLabel: 'IV–RV principal', description: 'IV ATM principal menos RV de 20 ruedas en BYMA.',
  },
  'ArOptionsResponse.realizedVol20d': {
    ...volPct, inputScale: 'fraction', label: 'Volatilidad realizada de 20 ruedas', shortLabel: 'RV 20r',
    description: 'Desvío de retornos diarios BYMA anualizado sobre 252 ruedas.',
  },
  'ArOptionsResponse.realizedVol60d': {
    ...volPct, inputScale: 'fraction', label: 'Volatilidad realizada de 60 ruedas', shortLabel: 'RV 60r',
    description: 'Desvío de retornos diarios BYMA anualizado sobre 252 ruedas.',
  },
  'ActiveExpiryVrpResult.ivAtmActiveExpiryPct': {
    ...volPct, label: 'IV ATM del vencimiento activo', shortLabel: 'IV ATM',
    description: 'IV anualizada interpolada o estimada con contratos del mismo vencimiento, según fuente.',
  },
  'ActiveExpiryVrpResult.rvReferencePct': {
    ...volPct, label: 'Volatilidad realizada de referencia', shortLabel: 'RV de referencia',
    description: 'Volatilidad anualizada de la ventana reportada por la suite.',
  },
  'ActiveExpiryVrpResult.vrpActiveExpiryPts': {
    ...volSpread, label: 'Diferencial IV–RV del vencimiento activo', shortLabel: 'IV–RV',
    description: 'Diferencia de IV anualizada del vencimiento seleccionado y RV de referencia, en pp.',
  },
  'ActiveExpiryVrpResult.daysToExpiry': {
    ...volPct, unit: 'días', label: 'Días a vencimiento', shortLabel: 'DTE',
    description: 'Días hasta el vencimiento activo según el reloj de opciones. Cero vence hoy.',
  },
  'ActiveExpiryVrpResult.ivRankActiveExpiry': {
    ...rankPct, label: 'Rango de IV del vencimiento activo', shortLabel: 'IV Rank',
    description: 'Posición de la IV dentro del rango de la muestra reportada.',
  },
  'ActiveExpiryVrpResult.ivPercentileActiveExpiry': {
    ...rankPct, label: 'Percentil de IV del vencimiento activo', shortLabel: 'Percentil IV',
    description: 'Percentil de la IV dentro de la distribución de referencia reportada.',
  },
  'VolSuiteHistoricalCondDto.barsUsed': {
    ...rankPct, unit: 'ruedas', label: 'Ruedas de la muestra de volatilidad', shortLabel: 'Ruedas',
    description: 'Número de observaciones diarias usadas en la muestra histórica.',
  },
  'UsVolSurfaceResponseDto.ivRank.row.ivRank1y': {
    ...rankPct, decimals: 1, label: 'Rango de IV ORATS a un año', shortLabel: 'IV Rank ORATS 1a',
    description: 'Rango a un año del endpoint de IV Rank de ORATS, con fecha de fuente.',
  },
  'UsVolSurfaceResponseDto.ivRank.row.ivPct1y': {
    ...rankPct, decimals: 1, label: 'Percentil de IV ORATS a un año', shortLabel: 'Percentil ORATS 1a',
    description: 'Percentil a un año del endpoint de IV Rank de ORATS, con fecha de fuente.',
  },
  'ArOptionContractDto.bid': {
    ...optionPrice, fixedCurrency: 'ARS', label: 'Mejor compra', shortLabel: 'Bid',
    description: 'Precio comprador BYMA en ARS por unidad cotizada.',
  },
  'ArOptionContractDto.ask': {
    ...optionPrice, fixedCurrency: 'ARS', label: 'Mejor venta', shortLabel: 'Ask',
    description: 'Precio vendedor BYMA en ARS por unidad cotizada.',
  },
  'UsOptionContractRowDto.bid': {
    ...optionPrice, fixedCurrency: 'USD', label: 'Mejor compra', shortLabel: 'Bid',
    description: 'Precio comprador de opciones US en USD por unidad cotizada.',
  },
  'UsOptionContractRowDto.ask': {
    ...optionPrice, fixedCurrency: 'USD', label: 'Mejor venta', shortLabel: 'Ask',
    description: 'Precio vendedor de opciones US en USD por unidad cotizada.',
  },
  'ArOptionContractDto.contractMultiplier': {
    ...rankPct, category: 'Diagnóstico', unit: '×', label: 'Multiplicador del contrato',
    shortLabel: 'Multiplicador', priorityTier: 'Diagnóstico ocultable',
    description: 'Unidades del subyacente por contrato reportadas por el productor.',
  },
  'ArOptionContractDto.openInterest': {
    ...optionPrice, unit: 'contratos', decimals: 0, label: 'Interés abierto', shortLabel: 'OI',
    description: 'Contratos abiertos BYMA con procedencia y rueda del OI si están disponibles.',
  },
  'UsOptionContractRowDto.openInterest': {
    ...optionPrice, unit: 'contratos', decimals: 0, label: 'Interés abierto', shortLabel: 'OI',
    description: 'Contratos abiertos de opciones US. La cotización BBO tiene su propia vigencia.',
  },
  'ArOptionsResponse.exposureSummary.netGex': {
    ...exposure, fixedCurrency: 'ARS', label: 'Exposición Gamma neta', shortLabel: 'GEX neta',
    description: 'Exposición estimada en ARS por movimiento de 1% del spot, con signo teórico de dealer.',
  },
  'UsSnapshotResponseDto.exposureSummary.netGex': {
    ...exposure, fixedCurrency: 'USD', label: 'Exposición Gamma neta', shortLabel: 'GEX neta',
    description: 'Exposición en USD por movimiento de 1% del spot según la convención de dealer del modelo.',
  },
  'ArOptionsResponse.exposureSummary.gammaFlipSpot': {
    ...optionPrice, category: 'Exposición', fixedCurrency: 'ARS', label: 'Nivel de cambio de signo Gamma',
    shortLabel: 'Gamma flip', description: 'Spot en ARS donde cambia el signo de la exposición Gamma.',
  },
  'UsSnapshotResponseDto.exposureSummary.gammaFlipSpot': {
    ...optionPrice, category: 'Exposición', fixedCurrency: 'USD', label: 'Nivel de cambio de signo Gamma',
    shortLabel: 'Gamma flip', description: 'Spot en USD donde cambia el signo de la exposición Gamma.',
  },
  'ArOptionsQuantEnginesDto.orderFlowArs.netDirectionalPremiumUsd': {
    ...flow, fixedCurrency: 'ARS', label: 'Prima direccional neta estimada',
    shortLabel: 'Prima neta ARS', description: 'Prima firmada de la rueda estimada a partir de la cadena BYMA. El wire conserva un nombre histórico con sufijo USD.',
  },
  'ArOptionsQuantEnginesDto.netDirectionalPremiumUsdCcl': {
    ...flow, fixedCurrency: 'USD equivalente', label: 'Prima direccional neta equivalente',
    shortLabel: 'Prima neta USD equiv.', description: 'Equivalente en USD a la referencia del servidor, CCL o MEP cuando no hay CCL.',
  },
  'SerializedTerminalEnginesDto.orderFlow.netDirectionalPremiumUsd': {
    ...flow, fixedCurrency: 'USD', label: 'Prima direccional neta estimada',
    shortLabel: 'Prima neta USD', description: 'Prima firmada en USD nativos estimada a partir del snapshot de opciones US.',
  },
  'VolOiAnomalyDetectionDto.anomalies.length': {
    ...rankPct, category: 'Flujo', unit: 'contratos', label: 'Anomalías de volumen/OI',
    shortLabel: 'Anomalías vol/OI', description: 'Contratos marcados como atípicos por MAD de volumen sobre interés abierto.',
  },
  'BuilderAnalytics.netCash': {
    ...moneyRisk, signConvention: 'positive-credit', label: 'Importe bruto de apertura',
    shortLabel: 'Importe de apertura', description: 'La prima de las patas antes de comisiones e IVA. Positivo es crédito y negativo es débito.',
  },
  'BuilderAnalytics.totalCommission': {
    ...moneyRisk, label: 'Comisiones e IVA', shortLabel: 'Comisiones e IVA',
    description: 'Costes de apertura identificados por el constructor.',
  },
  'BuilderAnalytics.maxLoss': {
    ...moneyRisk, signConvention: 'loss-magnitude', label: 'Pérdida máxima', shortLabel: 'Pérdida máx.',
    description: 'Magnitud monetaria de la pérdida máxima al vencimiento para la estructura completa.',
  },
  'BuilderAnalytics.maxGain': {
    ...moneyRisk, signConvention: 'signed', label: 'Beneficio máximo', shortLabel: 'Beneficio máx.',
    description: 'Mejor resultado monetario de la estructura al vencimiento, incluso si es negativo.',
  },
  'BuilderAnalytics.pop': {
    ...volPct, category: 'Riesgo', inputScale: 'fraction', label: 'Probabilidad de beneficio bajo ℚ',
    shortLabel: 'PoP ℚ', description: 'Probabilidad neutral al riesgo del escenario de payoff del constructor.',
  },
  'BuilderAnalytics.breakevens': {
    ...optionPrice, category: 'Riesgo', label: 'Precios de equilibrio', shortLabel: 'Equilibrio',
    description: 'Precios del subyacente donde el resultado es cero según el payoff al vencimiento.',
  },
  'BuilderAnalytics.expectedMoveAbs': {
    ...optionPrice, category: 'Riesgo', label: 'Movimiento esperado (±1σ)', shortLabel: 'Movimiento esperado',
    description: 'Magnitud del movimiento esperado en unidades de precio del subyacente para el escenario analizado.',
  },
  'BuilderAnalytics.expectedMovePct': {
    ...volPct, category: 'Riesgo', label: 'Movimiento esperado relativo', shortLabel: 'Movimiento relativo',
    description: 'Movimiento esperado expresado como porcentaje del spot de referencia.',
  },
  'EvaluatedOptionStructureDto.netDebitOrCredit': {
    ...moneyRisk, signConvention: 'positive-debit', label: 'Débito o crédito neto de apertura',
    shortLabel: 'Apertura neta', description: 'Coste tras fricciones del optimizador. Positivo es débito y negativo es crédito.',
  },
  'FeedsHealthPulseProvider.latencyMs': {
    ...rankPct, category: 'Diagnóstico', unit: 'ms', label: 'Latencia del feed',
    shortLabel: 'Latencia', priorityTier: 'Diagnóstico ocultable', description: 'Latencia reportada en milisegundos.',
  },
  'UsVolSurfaceResponseDto.surface.iv20d': {
    ...volPct, decimals: 2, inputScale: 'fraction', priorityTier: 'Secundario',
    label: 'IV ORATS de 20 días', shortLabel: 'IV ORATS 20d', description: 'IV anualizada del endpoint diferido ORATS.',
  },
  'UsVolSurfaceResponseDto.surface.exErnIv30d': {
    ...volPct, decimals: 2, inputScale: 'fraction', priorityTier: 'Secundario',
    label: 'IV ORATS de 30 días sin earnings', shortLabel: 'IV 30d sin earnings',
    description: 'IV de 30 días excluyendo el componente atribuido a resultados según ORATS.',
  },
  'UsVolSurfaceResponseDto.surface.strikes.length': {
    ...rankPct, unit: 'nodos', label: 'Cobertura de la superficie IV', shortLabel: 'Nodos',
    description: 'Número de nodos que el endpoint de superficie entregó.',
  },
  'ArOptionsResponse.exposureSummary.netVex': {
    ...exposure, unit: 'delta monetario/1 pp IV', fixedCurrency: 'ARS', label: 'Exposición Vanna neta',
    shortLabel: 'VEX neta', description: 'Delta monetario en ARS por 1 pp de IV, con signo teórico de dealer.',
  },
  'ArOptionsResponse.exposureSummary.netCex': {
    ...exposure, unit: 'delta monetario/día', fixedCurrency: 'ARS', label: 'Exposición Charm neta',
    shortLabel: 'CEX neta', description: 'Delta monetario en ARS por día calendario.',
  },
  'UsSnapshotResponseDto.exposureSummary.netVex': {
    ...exposure, unit: 'delta monetario/1 pp IV', fixedCurrency: 'USD', label: 'Exposición Vanna neta',
    shortLabel: 'VEX neta', description: 'Delta monetario en USD por 1 pp de IV según la convención de dealer.',
  },
  'UsSnapshotResponseDto.exposureSummary.netCex': {
    ...exposure, unit: 'delta monetario/día', fixedCurrency: 'USD', label: 'Exposición Charm neta',
    shortLabel: 'CEX neta', description: 'Delta monetario en USD por día calendario.',
  },
  'ActiveExpirySkewAndIvRegimeResult.ivr': {
    ...rankPct, decimals: 1, label: 'Rango de IV estimado con RV a un año', shortLabel: 'IV Rank (proxy RV)',
    description: 'Posición de la IV dentro del rango anual de RV, con fuente proxy explícita.',
  },
  'ActiveExpirySkewAndIvRegimeResult.ivp': {
    ...rankPct, decimals: 1, label: 'Percentil de IV estimado con RV a un año', shortLabel: 'Percentil IV (proxy RV)',
    description: 'Percentil estimado respecto de RV anual histórica, con fuente proxy explícita.',
  },
} as const satisfies Readonly<Record<string, MetricDefinition>>;

export type MetricKey = keyof typeof metricCatalog;
