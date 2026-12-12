# Blueprint del frontend de QuantOptionsTerminal

Propuesta para revisión. La base auditada es `02e88b4`, en `codex/ui-terminal-redesign`. El inventario combina lectura estática de productores, DTOs, adaptadores y consumidores con el build del frontend. La terminal no se abrió con datos de mercado. Los cambios locales del checkout principal en `StockDetailView`, `PanoramicBandsPrimitive` y `SyncedLowerPaneChart` afectan el overlay, la escala y la sincronización. Se registran como trabajo concurrente a conciliar al implementar la pieza 3 y no forman parte de la base auditada.

## Hallazgos de la auditoría

| Hallazgo | Evidencia y decisión propuesta |
| --- | --- |
| Dos superficies contienen la misma información operativa | `StockDetailView` ya tiene layout chart-first, overlays y una cubierta inferior. `OptionsModule` ofrece cadena, spreads, flujo, mapa, construcción y volatilidad con navegación propia. Usar el chart como origen común de selección, vencimiento y niveles, y mantener rutas directas para tareas avanzadas. [Detalle](../web/src/components/StockDetailView.tsx#L515) · [Opciones](../web/src/components/OptionsModule.tsx#L864) |
| Etiquetas ambiguas y repetidas | “La Plata Neta”, “GEX/CHARM PIN & WALLS”, “WHEEL” y “Caja al Armar” mezclan medidas y bases. Separar prima, flujo, nivel, régimen e importe de apertura. [Flujo](../web/src/components/OptionsModule.tsx#L4186) · [Constructor](../web/src/components/OptionsModule.tsx#L5154) |
| La ausencia puede adquirir un color direccional | El color de prima neta y de algunas celdas se elige con `?? 0`. Un dato faltante también puede aparecer como “0 bases” si falta el bloque de anomalías. Elegir color y estado desde el View-Model con la misma discriminación de finitud que usa el texto. [Prima](../web/src/components/OptionsModule.tsx#L4189) · [Anomalías](../web/src/components/OptionsModule.tsx#L4224) · [Celda](../web/src/components/OptionsModule.tsx#L4463) |
| Paletas y símbolos de estado dispersos | Conviven `--fx-*`, tokens de tema y colores literales. La hoja trae Manrope y JetBrains Mono por HTTP. Consolidar tokens semánticos, ofrecer fallback local y mantener el selector de tema y sus contratos actuales. Revisar contraste, foco y nombres accesibles en Chrome en la pieza 5. [CSS](../web/src/index.css#L1) |
| Infraestructura de rendimiento disponible | Ya existen worker, buffers transferibles, publicación por frame, fallback HTTP, store SoA, visibilidad, virtualización de tablas y LoAF optativo. Medir desde esos límites y evitar duplicar la cola. [Worker](../web/src/workers/marketFeed.worker.ts#L26) · [Stream](../web/src/api/useMarketLiveStream.ts#L2080) · [Cadena](../web/src/components/options/VirtualizedOptionChainTable.tsx#L561) · [LoAF](../web/src/perf/loafTelemetry.ts) |
| La granularidad 3D varía por contrato | ORATS ya expone nodos y vigencia por fecha. GEX/Charm requiere series comparables por strike y expiración. El resumen agregado y el pin tienen sus propias vistas 2D. [IV ORATS](../web/src/data/liveTypes.ts#L1839) · [Exposición por strike](../web/src/data/liveTypes.ts#L1367) |

### Mapa de pantallas

| Ruta de App | Componentes o subtareas | Propuesta |
| --- | --- | --- |
| `inicio` | `HomeDashboard`, ticker, indicadores, resumen AR/US | Entrada rápida por símbolo y watchlist. Preservar enlaces a módulos |
| `acciones` | `StockDetailView`, detalles AR/US, AVWAP, DR1, DR7, V2.2, VP, subpaneles sincronizados y deck | Workspace por símbolo con chart, niveles, régimen y riesgo |
| `opciones` | `OptionsModule`, cadena virtual, spreads, builder, escenarios, mapa, flujo, suite de volatilidad y exportador | Cadena y spreads desde el mismo símbolo/vencimiento. Volatilidad y exportación como vistas dedicadas |
| `ggal-specialist` | `GgalSpecialistModule`, doble chart, paridad, densidad, riesgo y sizing | Mantener mercado y moneda a la vista. Compartir metadatos de calidad y calendario |
| `macro`, `eeuu`, `monitoreo` | Macro, mercado US y pestañas de acciones, bonos, CEDEAR y cauciones en `MarketModules` | Mantener destinos directos. Unificar cotización, actividad, ventanas y sesión |
| `futuros`, `bonos`, `relaciones` | Futuros, curva, ratios, pares y crédito | Analítica secundaria con unidades locales y fuente |
| `posiciones`, `espacios`, `alertas`, `configuracion` | Saldos y tenencias, atajos, monitoreo y ajustes | Preservar navegación y capacidades. No introducir órdenes ni simular cuentas |
| Global | `MarketTickerBar`, `FeedsHealthDrawer`, `Overlays`, selectores y fallbacks de carga | Franja compacta, panel de diagnósticos y estados accesibles |

## Inventario de transporte

La evidencia de HTTP está en [router](../src/server/httpWsServer.ts#L863), [puente del runtime](../web/src/data/liveRuntimeBridge.ts), [DTOs](../web/src/data/liveTypes.ts) y [cliente GGAL](../web/src/api/ggalSpecialistClient.ts). Los nombres de ruta y discriminadores son claves contractuales.

| HTTP | Alcance de la respuesta y consumidor |
| --- | --- |
| GET `/api/health` | Salud de runtime y carga de módulo. Puente y error boundary |
| GET `/api/system/feeds-health` | Snapshot de estado, sesiones, proveedor y latencia. Drawer |
| POST `/api/system/feeds-reconnect` | Acción de diagnóstico por proveedor. Botón explícito del drawer |
| GET `/api/market/ticks` | Snapshot de cotizaciones y contexto para polling de respaldo del stream |
| GET `/api/bars` | Símbolo, marco, RTH/EXT, histórico/forming, metadatos de marco, niveles y panes. Chart y caché US |
| GET `/api/snapshot` | Snapshot US por símbolo, contexto, opciones, exposición, analítica y procedencia. Detalle, opciones, exportación |
| GET `/api/options/underlyings` | Universo y metadatos de subyacentes. Selectores; no es una cadena |
| GET `/api/options/expiry` | Slice/contratos por expiración, exposición y calidad. Cadena y estructura US |
| GET `/api/options/catalysts` | Earnings y eventos macro por símbolo. Contexto |
| GET `/api/us/vol-surface` | Superficie ORATS diferida, strikes, term structure, IV Rank, timestamp y caché. Volatilidad |
| GET `/api/us/providers-status` | Estado de proveedores de opciones. Opciones/mercados/diagnóstico |
| GET `/api/us/panel-analytics` | Métricas de acciones e índices por sesión y ventana. Monitor US |
| GET `/api/ar/overview` | Cotizaciones AR, indicadores de inicio y feeds. Inicio |
| GET `/api/ar/macro` | Indicadores, series y FX locales. Macro y módulos relacionados |
| GET `/api/ar/monitoring` | Acciones, bonos, CEDEAR y cauciones. Monitor AR |
| GET `/api/ar/stock` | Detalle, barras, niveles, libro y contextos PIT. Chart AR |
| GET `/api/ar/options` | Cadena AR y exposición global/por vencimiento, IV/RV y calidad. Inicio y opciones |
| GET `/api/ar/relations` | Pares, señales y relaciones entre activos. Relaciones |
| GET `/api/ar/positions` | Saldos, posiciones y estado de cuenta por proveedor. Posiciones |
| GET `/api/ar/ggal-specialist/{overview,parity-gap,vol-triangle,dual-density}` | Contexto dual, paridad, triángulo de volatilidades y densidades por mercado |
| GET `/api/ar/ggal-specialist/{structure-pinning,feed-status,dual-chart}` | Concentración, estado por feed y chart sincronizado |
| GET `/api/ar/ggal-specialist/{microstructure,options-surface,clearing-risk,regime-2027,margin-risk}` | BBO/flujo, superficie, riesgo de clearing, reglas y margen |
| POST `/api/ar/ggal-specialist/{strategy-selector,anexo-b/ingest}` | Evaluación de estructura e ingestión explícita. Mantener semántica, validación y permisos |
| GET `/api/{unusual,fmp/plan-probe}` | Rutas del servidor sin llamada HTTP directa encontrada en `web/src`. Confirmar otros consumidores antes de cualquier decisión |

| Canal | Mensajes y ciclo |
| --- | --- |
| `/ws` | `MARKET_TICK_BATCH` con `sequence`, `deltaRevision`, `serverTimeSec`, `quotes` y `removed`. Puede transportar `liveFx`, `liveOrderBook`, `tape`, `cclMedian`, `mepMedian`, fuente AR/US, cauciones y futuros. `TICK_DELTA` entrega cambios ordinarios, incluido `removed`. El socket de mercado también entrega lotes focales `market_batch`, BBO de opciones `option_quotes_batch` y eventos del runtime (`bar_update`, `trade`, `quote`, `status`, `ggal_bar_tick`). Consumidores en el worker y la vía directa de `useMarketLiveStream` |
| Cliente → `/ws` | `set_view_scope`, símbolo/mercado focal y control legacy `focus`. Conservar los scopes de vista, coherencia con la selección y recuperación de huecos |
| `/ws?channel=feeds-health` | `FEEDS_HEALTH_PULSE` con `asOfUtcSec`, resumen, estado de proveedor, sesión, latencia y edad de tick en ms. Canal de salud independiente |
| Worker → main | `DELTAS_READY` y `DELTA_BATCH`, estados WS y control de polling. `PULL_DELTAS`, devolución de buffer y visibilidad son mensajería interna. Inspeccionar [tipos del worker](../web/src/workers/marketFeed.worker.ts#L26) antes de modificar el scheduler |

## Tabla de taxonomía

**C** = Core en vivo, **S** = Secundario, **D** = Diagnóstico ocultable. La prioridad expresa ubicación y urgencia. Un dato diferido, EOD o vencido conserva su estado en cualquier nivel. `ccy` indica la moneda real del contrato o mercado. Los formatos son propuestas para el catálogo, con precisión de cotización por instrumento cuando corresponda. Cada campo agrupado conserva su identidad en el View-Model.

| Clave de UI o payload | Nombre institucional propuesto | Sección | Unidad y formato | Prioridad |
| --- | --- | --- | --- | --- |
| `symbol`, `ticker`, `underlying`, `assetType`, `market` | Símbolo, subyacente, clase y mercado | Encabezado y filtros | Código registrado; moneda separada | C |
| `asOfUtcSec`, `quoteAsOfUtcSec`, `quoteTimestampUtcSec`, `tradeDate` | Observado a, cotizado a y rueda de origen | Encabezado y tooltips | UTC s → hora de mercado con zona; fecha de rueda ISO | C |
| `feedStatus`, `feedMode`, `quoteMode`, `sessionPhase`, `marketStatus` | Disponibilidad, modo y sesión | Franja superior | Estado localizado y estado fuente visible | C |
| `stale`, `staleness_flag`, `cacheState`, `reason` | Vigencia, estado de caché y causa | Encabezado/diagnóstico | `STALE`, hora y causa; `—` para cifra activa que no corresponda | C/D |
| `price`, `last`, `spot`, `close` | Precio del subyacente, último, spot modelado o cierre | Chart/encabezado | ccy por unidad; tick de instrumento | C |
| `previousClose`, `regularClose`, `extendedPrice` | Cierre anterior, cierre RTH y último EXT | Encabezado y sesión | ccy; hora de cada observación | C |
| `change`, `changePct`, `extendedChangePct` | Variación absoluta, diaria y extendida | Encabezado | ± ccy, ± % con 2 decimales; período visible | C |
| `dayLow`, `dayHigh`, `dayRangePos` | Mínimo, máximo y posición en rango | Contexto intradiario | ccy; proporción como % según contrato | S |
| `volume`, `volumeM`, `tradedVolumeUsd`, `avgVolume40dM` | Volumen, cantidad en millones, monto negociado y promedio 40 ruedas | Contexto intradiario/monitor | Unidades o USD; sufijo M una vez; promedio con ventana | C/S |
| `bars[].{time,open,high,low,close,volume,vw}`, `formingBar` | OHLCV, VW de barra y vela en formación | Gráfico | UTC s, ccy, volumen en unidad; en formación distinguida | C |
| `requestedTimeframe`, `effectiveTimeframe`, `fallbackReason`, `rthOnly`, `asOfUtcSec` | Marco solicitado/efectivo, sesión y vigencia | Chart y diagnóstico | Código de marco, RTH/EXT, causa literal traducida | C/D |
| `sessionKeyLevels` | Apertura, máximos/mínimos, rangos de apertura y niveles de sesión | Capas de gráfico | ccy, ventana y sesión en leyenda | C |
| `movingAverages`, `weeklyMovingAverages`, `ema20_5m`, `ema21`, `sma50`, `sma200` | Medias móviles por marco | Capas de gráfico | ccy con período/método; grupo apagable | S |
| `rsi14`, `mtfRegime`, `subPanes` | RSI 14, régimen multimarco y series subordinadas | Subpaneles | RSI 0–100; el resto respeta unidad y marco del productor | S |
| `autoAvwapAnchors`, `monthStartCanonicalAvwap`, `institutionalAvwapContext` | AVWAP por ancla, AVWAP mensual y confluencia anclada | Capas y contexto | ccy, origen, hora y alcance del ancla | C/S |
| `volumeProfilesByHorizon`, `vpLiveSeed`, `POC/HVN/LVN` | Perfil por horizonte, punto de control y nodos de volumen | Capas y diagnóstico | ccy y volumen; metodología y cobertura; seed técnico | S/D |
| `intradayTriggerZones` / bloques FVG, IFVG, order block y sweep de `institutionalEngines` | Zonas y barridos de liquidez | Capas optativas | Banda en ccy, validez y timestamp | S |
| `orderBook5Levels`, `orderBookCi`, `liveOrderBook`, `tape` | Libro, niveles BBO y transacciones | Deck de ejecución | ccy, tamaño en unidades, hora y fase | C/S |
| `bid`, `ask`, `bidSize`, `askSize`, `spreadPct` | Compra, venta, tamaño BBO y amplitud relativa | Cadena y liquidez | ccy, unidades/contratos, % 2 decimales | C |
| `expiryCode`, `expirationDate`, `expiryUtcSec`, `daysToExpiry`, `dte`, `timeToExpiryDays` | Vencimiento y días a vencimiento | Encabezado/cadena/superficie | Fecha de mercado, DTE con convención de fuente; mantener 0DTE válido | C |
| `strike`, `contractType`, `ticker`, `canonicalContractId` | Strike, call/put, contrato e identidad canónica | Cadena y 3D | ccy por subyacente; ID en detalle técnico | C/D |
| `exerciseStyle`, `settlementType`, `contractMultiplier`, `lotSize`, `exerciseCutoffArt` | Ejercicio, liquidación, multiplicador y límite operativo | Cadena, riesgo y detalle | Categoría, unidades por contrato y hora ART | C/S |
| `mid`, `mark`, `lastPrice`, `intrinsic`, `extrinsic` | Punto medio, marca, último y descomposición de prima | Cadena | ccy por base del contrato; origen mercado/modelo | C/S |
| `volume`, `openInterest`, `oiProvenance`, `callOi`, `putOi` | Volumen de opciones, interés abierto y evidencia de OI | Cadena y exposición | Contratos enteros, rueda y fuente de OI | C/D |
| `iv`, `ownIv`, `providerIv`, `ivSource`, `ivResolution` | IV anualizada, IV calculada, IV proveedor y origen | Cadena y 3D | % 2 dec., conversión por fuente, modelo y vigencia | C/D |
| `delta`, `gamma`, `thetaDaily`, `vegaPer1Pct`, `rho`, `vanna`, `charm` | Griegas del contrato | Cadena avanzada | Delta 3 dec., Gamma 5 dec., Theta ccy/día, Vega ccy/1 pp IV; Rho/Vanna/Charm según convención del productor | C/S |
| `strikeResolutionStatus`, `strikeSource`, `normalizationEvidence`, `unresolvedContracts`, `strikeQuality` | Calidad de la cadena e identidad del strike | Diagnóstico | Estado, conteo, causa y símbolo; deduplicación por ID | D |
| `quoteQuality`, `ivQualityStatus`, `valuationModel`, `theoreticalPriceModel`, `multiplierSource`, `fieldProvenance` | Calidad de cotización, modelo, multiplicador y linaje | Panel de detalle y diagnóstico | Enum, fecha, causa y origen | S/D |
| `netGex`, `callGex`, `putGex` | Exposición Gamma neta, calls y puts | Régimen/perfil/3D | ccy por movimiento de 1% en spot; signo del modelo; magnitud abreviable | C |
| `netDex`, `netVannaExposure` / `vex`, `netCharmExposure` / `cex` | Delta nocional, exposición Vanna y Charm | Exposición | ccy nocional, ccy delta por 1 pp de IV y ccy delta por día, respectivamente | S |
| `gammaFlipSpot`, `gammaFlipStatus`, `gammaFlipCandidates` | Nivel de cambio de signo Gamma y raíces candidatas | Chart/diagnóstico | ccy, estado y alcance. Graficar solo el nivel acreditado | C/D |
| `callWallStrike`, `putWallStrike`, `maxPainStrike` | Muro call, muro put y máximo dolor | Niveles | ccy; criterio, alcance y expiración visibles | C/S |
| `gexCharmPinStrike`, `peakPinStrike`, `pinMagnetStrength`, `eligibleContractsCount` | Pin combinado, pico de concentración, intensidad y cobertura | Niveles y diagnóstico | ccy, fuerza en escala del modelo y contratos enteros | S/D |
| `expectedMoveAbs`, `expectedMovePct`, `expectedMoveExpirySec`, `expectedMoveDays` | Movimiento implícito y horizonte | Chart y estructura | ± ccy, ± %; base y fecha explícitas | C |
| `ivAtm`, `iv30d`, `ivAtmActiveExpiryPct`, `termStructure`, `forwardIvSegments` | IV ATM, IV 30 días, IV de expiración activa, curva IV y IV forward | Volatilidad | % anualizado 2 dec.; acreditar fuente y horizonte por punto | C/S |
| `riskReversal25`, `butterfly25`, `butterflyCheckStatus`, `sliceQuality`, `quotePolicy` | Risk reversal 25Δ, butterfly 25Δ y control de calidad | Volatilidad | pp IV y estado del slice según convención | S/D |
| `realizedVol20d`, `realizedVol60d`, `realizedVolUsd20d`, `rvReferencePct`, `rvReferenceLabel` | Volatilidad realizada 20/60, RV USD y RV de referencia | Contexto de volatilidad | % anualizado con ventana, moneda y método | C/S |
| `ivRank`, `ivPercentile`, `ivRank1m`, `ivPct1m`, `ivRank1y`, `ivPct1y` | Rango y percentil de IV por ventana | Volatilidad | 0–100 informado según DTO; `ArStockDto.ivRank` categórico separado | S |
| `vrpSpread`, `vrpActiveExpiryPts`, `operativeRegime` | Diferencial IV–RV y régimen de volatilidad | Barra y suite | Convertir `ArOptionsResponse.vrpSpread` de fracción a pp. `vrpActiveExpiryPts` ya está en pp. Régimen textual | C |
| `h2/h5.value`, `symbolLogVarLevel`, `uncertainty_band`, `gauss_quantiles`, `bgk_zero_eod_p_touch` | Pronóstico y banda del modelo, cuantiles y probabilidad de toque | Contexto V2.2, capas y diagnóstico | Horizonte y unidad del campo; P(toque) al cierre en %; método en tooltip | S/D |
| `dr1VolatilityContext`, `dr7Confluence`, `preTradeGuardrail` | Contexto de volatilidad, confluencia y límites previos | Contexto/riesgo | Valores por modelo, corte y régimen; límites en su unidad | C/S |
| `surface.strikes[].{strike,expirDate,dte,smvVol,callMidIv,putMidIv}` | Nodos IV modelados y mids por lado | Superficie IV | Strike × DTE × % anualizado, fuente y rueda | S |
| `exErnIv*`, `impliedMove`, `yangZhangAdrVol` | IV sin earnings, movimiento implícito ORATS y RV Yang–Zhang | Volatilidad secundaria | % y ventana reportada, serie ORATS diferida | S |
| `netDirectionalPremiumUsd`, `callNetPremiumCvdUsd`, `putNetPremiumCvdUsd` | Prima direccional neta y saldo de prima call/put | Flujo firmado | ± USD, ventana de prints y método de firma | S |
| `netDirectionalPremiumUsdCcl`, `callNetPremiumCvdUsdCcl`, `putNetPremiumCvdUsdCcl`, `orderFlowArs` | Prima firmada AR y equivalente USD CCL informado | Flujo AR | ARS o USD CCL por campo; fuente FX y corte | S |
| `evaluatedPrints`, `netDeltaShares`, `netVegaUsd`, `volOiRatio`, `madLogScore`, `anomalies` | Cobertura de flujo, delta equivalente, vega y anomalía volumen/OI | Flujo/diagnóstico | Prints/acciones enteros, USD según contrato, ratio y score | S/D |
| `flowAdjustedGex`, `wheelByWheelTracker` | Exposición ajustada por flujo y seguimiento intrarrueda del pin | Analítica de flujo | Unidad por exposición, variación en ccy/% y metodología | S |
| `qDistribution`, `pDistribution`, `pqDivergence` | Distribución neutral al riesgo, empírica y divergencia P/Q | Volatilidad avanzada | Momentos y horizonte explícitos; probabilidades en % | S |
| `netDebitOrCredit`, `grossDebitOrCredit` / “Caja al Armar” | Importe neto y bruto de apertura | Constructor y spreads | ccy por estructura, “Débito”/“Crédito” según productor; separar fees | C |
| `spreadWidth`, `maxLoss`, `maxProfit`, `capitalAtRisk`, `breakevenPrices` | Ancho, pérdida máxima, beneficio máximo, capital en riesgo y precios de equilibrio | Riesgo y payoff | Ancho y precios en ccy/subyacente, totales en ccy/estructura | C |
| `pop` / `popMeasure`, `expectedValue`, `expectedReturnOnRisk`, `convexityScore` | Probabilidad neutral al riesgo, valor esperado, retorno sobre riesgo y convexidad | Constructor | P(beneficio bajo Q) %, ccy, % y score; alcance del modelo | C/S |
| `ganaPierde`, `relacion`, `costPctOfWidth`, `structureCostPercentile` | Beneficio/riesgo, coste sobre ancho y percentil de coste | Comparador | ×, % y percentil por conjunto de referencia | S |
| `legs[].{side,quantity,executionPrice,feeAmount,vatAmount}`, `totalFriction` | Lado, cantidad, precio ejecutable, comisión, IVA y fricción | Ejecución | Contratos, ccy de cotización y costes monetarios totales | C |
| `structureOptimizerBullish`, `structureOptimizerBearish`, `buyWrite`, `calendarRoll`, `conversionReversal`, `syntheticRates` | Estructuras evaluadas, buy-write, roll, paridad sintética y tasas implícitas | Estrategias | Ccy, % y base temporal conforme al productor | S |
| `rateTna`, `continuousRate`, `dividendYield`, `forward` | TNA, tasa continua, rendimiento por dividendos y forward | Contexto y tooltip de modelo | % con convención y ccy | S |
| `nextEarnings`, `lastEarnings`, `macroEvents` / `catalysts` | Próximo evento corporativo y macro | Agenda/Chart | Fecha y zona, impacto y estado de calendario | S |
| `liveFx`, `cclMedian`, `mepMedian`, `ratio` | FX de referencia, CCL, MEP y ratio de conversión | Macro/relaciones | ARS/USD o unidades por certificado; corte y fuente | S |
| `return1dPct`, `return30dPct`, `returnYtdOr252dPct`, `realizedVol30dPct`, `beta` | Retornos por ventana, RV 30 ruedas y beta | Monitores | ± %, % anualizado y coeficiente con benchmark | S |
| `maturity`, `duration`, `yield` / TIR, `cauciones`, `futures` | Vencimiento, duración, rendimiento, cauciones y futuros | Mercados AR | Fecha, años, tasa con base y precios por activo | S |
| `relations`, `correlatedSymbol`, `benchmarkBars1d` | Pares, referente correlacionado y serie de referencia | Relaciones/contexto | Ratio/score por métrica, símbolo y barras referenciadas | S |
| `dual-chart`, `parity-gap`, `vol-triangle`, `dual-density` | Comparación BYMA/ADR, brecha de paridad, volatilidades comparadas y densidad dual | GGAL | Mercado/ccy, brecha %, IV % y densidad por eje | S |
| `options-surface`, `structure-pinning`, `netEffectiveGexArsPer1Pct` | Superficie local, concentración y GEX efectivo | GGAL | Ejes/unidad de origen; GEX ARS/1% de spot | S |
| `clearing-risk`, `margin-risk`, `regime-2027` | Riesgo de compensación, margen y régimen aplicable | GGAL/riesgo | Ccy, % y estado del régimen; vigencia documental | C/S |
| `accountSummary`, `balances`, `positions` | Saldos, tenencias y valuación | Posiciones | Ccy, unidades, precio y hora | S |
| `providerErrors`, `dataQuality`, `gexStatus`, `trace`, `governance`, `vintageKey`, `pit_lag_policy` | Integridad, procedencia y trazabilidad PIT | Diagnóstico | Estado, código, conteo y fecha; sin valores privados | D |
| `sequence`, `deltaRevision`, `removed`, `serverTimeSec`, `source` | Secuencia, revisión, baja y origen | Diagnóstico de stream | Contadores y UTC s; ID bajado como evento de invalidación | D |
| `latencyMs`, `lastTickAgeMs`, `messagesPerMinute`, `activeCount`, `degradedCount` | Latencia, edad de tick, mensajes/min y salud resumida | Barra y drawer | ms enteros, tasa y conteos; proveedor/sesión | C/D |

### Duplicados, datos sin destino y claves técnicas

- Agrupar alias de BBO, cotización, timestamps y cardinalidad sin fusionar último, mark, cierre y spot calculado. Agregado global y expiración activa tienen identidades distintas. Para VEX/CEX verificar unidad, fuente, convención y vencimiento antes de consolidar.
- Etiquetar por separado el saldo de prima y el flujo firmado. La estimación por snapshot lleva método en la etiqueta contextual. Cada señal del mapa y los cards de pin, muros y anomalías se referencia en un solo lugar.
- Llevar al drawer los candidatos de raíz, trazas de exposición, flags de normalización de strike y estilo, metadatos PIT, revisiones del stream, conteos técnicos y el resultado de reconexión. Conservar los bloqueos y límites que afectan una decisión en el panel operativo.
- Tratar `visibleStartIndex`, seeds, snapshots internos, caché, slots, versión de bundle y IDs de transporte como metadatos técnicos. `/api/unusual` y `/api/fmp/plan-probe` quedan como rutas sin consumidor directo identificado en el frontend. Esta auditoría no acredita consumidores externos ni propone borrar rutas.
- `metricCatalog.ts` declara `{ label, shortLabel, category, unit, decimals, signConvention, description, priorityTier }`. El adaptador recibe el DTO intacto y entrega valor finito o `NaN`, estado, fuente, vigencia y causa. Separar `available`, `stale`, `missing` e `invalid`. Validar tipos antes de formatear. Una unidad no acreditada se queda con su contexto original o se marca no disponible para la vista nueva.
- Las conversiones visuales y el formato quedan en presentación. La fuente de verdad matemática permanece en `src/core/**` y el contrato de barra sigue en segundos UTC. El catálogo nuevo requiere un mapeo explícito por DTO para los campos que se publiquen, incluidas familias con extensiones de proveedor.


## Arquitectura desktop

```text
┌────────────────────────────────────────────────────────────────────────────┐
│ Símbolo / mercado  Precio / sesión    Gamma · IV/RV    Riesgo · Feed / hora │
├─────────┬───────────────────────────────────────────┬──────────────────────┤
│ Navegar │ Velas · marco/sesión · capas              │ 1 Contexto           │
│ Buscar  │                                           │   IV, RV, eventos    │
│ Lista   │ Chart principal / Superficies             │ 2 Estructura         │
│         │                                           │   vencimiento, patas │
│         │ Volumen / perfil en pane sincronizado     │ 3 Riesgo y liquidez  │
│         ├───────────────────────────────────────────┤   coste, BBO, margen │
│         │ Cadena · Spreads · Transacciones        │   pérdida máxima     │
│         │ Detalle de patas y payoff al seleccionar   │   payoff, equilibrio│
└─────────┴───────────────────────────────────────────┴──────────────────────┘
```

En 1440×900, proponer barra superior de 44 px, navegación de 56 px, columna de decisión de 328 px y deck inferior inicial de 232 px con altura ajustable. Separar chart y columna con una línea de 1 px y conservar el eje de precio al lado derecho del chart. En 1280×800, compactar columna a 280 px y deck a 192 px. En 1920×1080, ampliar la columna hasta 360 px y el deck hasta 260 px si está abierto. Para anchos menores a 1120 px o zoom alto, llevar el contexto a un panel accesible y mantener el scroll del deck dentro de la región de datos. Ningún panel debe ocultar información disponible al cambiar el ancho.

- Símbolo, mercado, marco, sesión, vencimiento, capas y vista seleccionada se conservan a través de la navegación según sus contratos vigentes. Persistir en URL las nuevas selecciones que convenga compartir, sin datos de cuenta.
- Flujo de un spread de riesgo definido. Revisar sesión y fuente, fijar vencimiento, inspeccionar strikes cerca de niveles relevantes, elegir la estructura, comprobar BBO y fricción, leer pérdida máxima, capital a riesgo, breakeven y payoff. Si el feed o el sizing bloquean el análisis, mostrar la causa junto a la cifra pertinente.
- En la franja superior, el indicador de salud abre el drawer. El panel de detalle usa foco contenido, `Esc`, retorno al disparador y estados anunciados con moderación. Los ticks continuos no se anuncian como live regions.
- Migrar el chart y los controles como unidades continuas. El orden de foco sigue navegación, controles del gráfico, selector de capas, contexto y deck. Proveer tabla/datos visibles por teclado para la información esencial dibujada en Canvas.

## Sistema visual

Implementar en la pieza 2 una sola hoja de tokens, con mapeo explícito a chart y tablas. Usar superficies planas, separadores donde cambia el alcance y fondo silencioso para que sobresalgan precio, cursor y alertas. La siguiente paleta es de tema oscuro. La migración conserva la preferencia de tema existente y extiende los roles semánticos al claro cuando la pantalla afectada lo requiera.

```css
:root {
  color-scheme: dark;
  --qot-bg: #0B111A;
  --qot-panel: #111A27;
  --qot-raised: #172333;
  --qot-grid: #27364A;
  --qot-line: #34465D;
  --qot-control-border: #607B98;
  --qot-fg: #E8EFF8;
  --qot-muted: #A8B7C9;
  --qot-accent: #84B9FF;
  --qot-focus: #B3D4FF;
  --qot-price-up: #69DAB4;
  --qot-price-down: #FF9A96;
  --qot-gamma-pos: #68CBEC;
  --qot-gamma-neg: #E9ACFA;
  --qot-neutral: #A8B7C9;
  --qot-vrp-elevated: #B9A5FF;
  --qot-vrp-compressed: #8FCBFF;
  --qot-risk-limit: #FF9A96;
  --qot-alert: #F7C579;
  --qot-stale: #E8BB78;
  --qot-missing: #9BACBE;
  --qot-font-ui: Manrope, "Segoe UI", system-ui, sans-serif;
  --qot-font-data: "JetBrains Mono", Consolas, ui-monospace, monospace;
  --qot-font-meta: 0.6875rem;
  --qot-font-body: 0.75rem;
  --qot-font-control: 0.8125rem;
  --qot-font-title: 1rem;
  --qot-font-price: 1.25rem;
  --qot-space-1: 4px;
  --qot-space-2: 8px;
  --qot-space-3: 12px;
  --qot-space-4: 16px;
  --qot-space-6: 24px;
  --qot-row: 28px;
  --qot-header: 44px;
  --qot-motion-fast: 120ms;
  --qot-motion-state: 160ms;
  --qot-motion-panel: 200ms;
  --qot-ease-out: cubic-bezier(0.2, 0.65, 0.3, 1);
}
[data-numeric] {
  font-family: var(--qot-font-data);
  font-variant-numeric: tabular-nums;
}
```

Aplicar también cifras tabulares en ejes y tooltips de Canvas. Las etiquetas largas viven en headers y tooltips, con abreviatura estable al lado de cada número. Proponer texto normal ≥4.5:1 en su superficie y foco/controles ≥3:1. Las líneas `grid` y `line` son de apoyo y las líneas esenciales o seleccionables usan el color accesible correspondiente. Incluir palabras “Gamma+”, “Gamma−”, “Mixto”, “Límite” y “STALE” donde el color por sí solo sea ambiguo. Precio, signo de Gamma y régimen VRP tienen codificación independiente. La animación dura 120–220 ms en opacidad o transform. Al reducir movimiento, aplicar estado por corte directo.

### Librerías y coste

| Uso | Elección propuesta | Compatibilidad |
| --- | --- | --- |
| Velas y overlays 2D | Lightweight Charts | Mantener `^5.3.0`, sincronización existente y atribución requerida |
| Layout y tablas | React, Tailwind y TanStack Virtual existentes | React `^19.0.0`, Tailwind `^4.0.0` y virtualización `^3.14.26` según `web/package.json` |
| Superficie bajo demanda | Three.js (MIT), import dinámico | WebGL2 y ESM sin integración adicional con React. Seleccionar release y congelar tipos/lockfile en la pieza 4. Ensayar con Vite 8 y el Chrome del equipo antes de fijar el presupuesto de bundle |
| Animación | CSS, con Motion existente donde el componente ya lo use | Mantener CSS para los estados sencillos. Cargar el código de vistas avanzadas bajo demanda |
| Verificación | Playwright y DevTools | Herramientas de desarrollo, sin dependencia runtime, datos de prueba fuera de producción y sin suscripciones nuevas |

Referencias técnicas. [Dependencias web](../web/package.json) · [Lightweight Charts](https://tradingview.github.io/lightweight-charts/docs) · [TanStack Virtual](https://tanstack.com/virtual/latest/docs/introduction) · [Three.js WebGLRenderer](https://threejs.org/docs/pages/WebGLRenderer.html) · [Three.js MIT](https://github.com/mrdoob/three.js/blob/dev/LICENSE).

## Gráfico y superficies

- En 2D, conservar velas, volumen, escala, crosshair y navegación. Los grupos conmutables son niveles de sesión, AVWAP, volumen, derivados y contexto de volatilidad. La leyenda enumera fuente/ventana y separa niveles activos de los indeterminados. Interacciones de escala y cursor sobreviven a ticks e hidratación, con las reglas de navegación existentes.
- En 3D, vista `IV` con strike, DTE e IV anualizada. Mostrar expiración, strike, IV, tipo, fuente y fecha en el hover/selección. Separar las series ORATS modeladas de IV por lado/cadena. Si se conectan nodos, hacerlo solo sobre grillas con soporte válido contiguo. Los huecos, expiraciones no cargadas y ausencias de IV son huecos.
- Exposición en modo separado. El eje Z de cada vista tiene una sola unidad. GEX firmado usa el nivel cero y la convención del contrato. Charm usa delta monetario/día. Solicitar solo el universo acotado que el contrato y la UI ya autorizan. Si falta cobertura comparable por expiración, conservar perfil 2D y marcar indisponible la superficie.
- 2D equivalente en forma de mapa o tabla en pestaña propia. Con WebGL2 ausente, pérdida de contexto o presupuesto excedido, conservar selección, datos y fecha en 2D. La vista 3D se carga bajo demanda, con un canvas activo, vista fija inicial, cámara manejable por teclado y liberación de recursos al salir.
- En RTH, actualizar cifra sin animarla. Usar un indicador discreto de cambio con opacidad de 120 ms para un tick relevante, 160 ms para el cambio de estado y 200 ms para panel. Con puntero o zoom activos preservar números y ejes estables. Desactivar efectos no esenciales bajo movimiento reducido.

## Presupuesto y protocolo de rendimiento

Objetivos iniciales para validar en la GPU de 6 GB del brief. La fase de auditoría registró un build verificable y un smoke de MCP, con FPS, latencia y VRAM pendientes de medición en la pieza 5.

| Indicador | Objetivo propuesto |
| --- | --- |
| Chart 2D y cadena | 60 FPS de objetivo a 60 Hz, ≥58 FPS promedio en interacción representativa, p95 de intervalo entre frames ≤20 ms, p95 de trabajo propio en main thread ≤8 ms por cuadro |
| Del ingreso de lote WS al UI | p95 ≤16.7 ms para publicar el estado y ≤33.3 ms hasta el siguiente paint estimado, con reloj monotónico y documento visible |
| Superficie activa | Un contexto, DPR limitado a 1.5, hasta 30k vértices y 60k triángulos, sin render continuo cuando queda en reposo |
| VRAM | Presupuesto incremental propuesto de 128 MiB por vista, con conteo de buffers/targets bajo control de la app y validación del pico con contador GPU del sistema si está disponible. Informar estimación y medición por separado |
| Sesión prolongada | 10 minutos de carga estable y 20 ciclos de entrada/salida de 3D. Medir heap y recursos retenidos tras estabilizar. 0 contextos WebGL activos atribuibles a la vista cerrada |

1. Registrar equipo, GPU, Chrome, DPR, viewport, refresh rate, revisión y volumen realista del fixture. Correr misma traza para antes/después. Corpus aislado de red de mercado, con reproducción en worker o entradas simuladas por harness de prueba. Ningún dataset sellado se carga.
2. Separar ingestión y presentación. Mantener orden, secuencia/revisión, snapshots, eventos de barras finales, tape y tombstones. Coalescer el último estado de métricas por cuadro respetando scopes. Preservar viewport, selección y backpressure. Actualizar solo series y celdas afectadas.
3. Ejecutar scroll rápido de cadena, símbolo/vencimiento, overlays, zoom, tab oculto/visible, ráfaga, estado ausente/vencido y 3D abierto/cerrado. Registrar frames, LoAF >50 ms, p50/p95, cola/revisiones y fallos de recuperación. Validar ausencia de desborde en 1280×800, 1440×900, 1920×1080 y 200% de zoom.
4. En Chrome DevTools capturar trazas de main thread y heap, y comparar contadores de geometrías/texturas antes y después de desmontar. El número de texturas/objetos de Three.js no representa bytes de VRAM. Si no hay contador, declarar el pico de VRAM como no medido. Conservar capturas e informe en ubicación de prueba, fuera de producción.

## Fases de implementación propuestas

| Commit | Entregable y gate |
| --- | --- |
| 1. Catálogo y View-Models | `web/src/presentation/metricCatalog.ts`, adaptadores tipados, formatter único y procedencia. Fixtures independientes para escala, signo, presentaciones y estados. `npm run verify` más `npm --prefix web run typecheck` |
| 2. Sistema visual y shell | Tokens, layout desktop, navegación, foco y estados de carga/indisponibilidad, reutilizando rutas. Capturas Playwright, contraste y overflow. Verificación raíz y build web |
| 3. Chart y paneles | Integrar selectores, niveles, flujo de spreads y deck virtualizado. Conciliar previamente los cambios locales de chart observados. Comprobar estabilidad de escala/navegación y expiración en playbacks offline. Verificación raíz, web y regresiones existentes |
| 4. Superficies y movimiento | Carga dinámica Three.js, 2D equivalente, estados de cobertura, liberación GPU y microtransiciones. Comprobar pérdida de contexto, huecos, unidades y movimiento reducido. Verificación raíz y build web |
| 5. Auditoría de interfaz y rendimiento | Validación Playwright reproducible, trazas y métricas de presupuestos con comparación contra la base. Flujo completo de spread, teclado, zoom y estados degradados. Verificación raíz y web |

Cada commit se autoriza y verifica por separado. Cambios que requieran alterar la interpretación matemática, los endpoints o el alcance de PIT vuelven a revisión de especificación. Esta fase de preparación termina con configuración, skills y blueprint.

## MCP en Windows

[Configuración del worktree](../.codex/config.toml). Codex lee la capa de proyecto cuando éste es de confianza. Abrir la próxima sesión desde este worktree y comprobar `codex mcp list`. Si la sesión retiene su inventario anterior, reiniciar la sesión de Codex.

- Playwright `0.0.87`. Instalado mediante npm con versión fija. Verificados el handshake MCP, el inventario de herramientas y la navegación `about:blank` en Chrome aislado. El chat puede usarlo al cargar la nueva configuración. [Playwright MCP](https://github.com/microsoft/playwright-mcp)
- Context7. Configurado como MCP HTTP. Verificados handshake y resolución de la documentación pública de React en modo anónimo. Si alcanza el límite anónimo, la cuenta gratuita admite autenticación con `bearer_token_env_var = "CONTEXT7_API_KEY"` en la tabla del servidor y la variable provista al proceso de Codex. Evitar registrar claves o enviar material privado. [Context7 para Codex](https://context7.com/docs/clients/codex) · [Planes y precios](https://context7.com/docs/plans-pricing)
- Chrome DevTools `1.16.0`. Instalado y probado en Chrome 158 con Node 24. Queda configurado y deshabilitado por defecto al ser opcional. Cambiar `enabled = true` en su bloque al iniciar profiling. El smoke verificó `list_pages` y la presencia de `performance_start_trace` en el catálogo MCP. Usar un perfil aislado y desactivar telemetría y CrUX en pruebas. [Chrome DevTools MCP](https://github.com/ChromeDevTools/chrome-devtools-mcp)
- Las pruebas visuales de QOT tienen como requisito un harness offline. El smoke de los MCP usó `about:blank`. Los tests de regresión usan sus fixtures y los sockets de loopback propios de la suite. [Configuración MCP de Codex](https://learn.chatgpt.com/docs/extend/mcp?surface=cli)
