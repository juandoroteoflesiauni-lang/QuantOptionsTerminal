# Inventario de Opciones antes del rediseño

Referencia reproducible en Git `6729215`. Los intervalos corresponden a la versión de ese commit, previa a los cambios de navegación. Este inventario registra lo que el usuario puede consultar y hacer. La cobertura efectiva depende del instrumento, del vencimiento y de las fuentes.

## Contexto común

- Identidad de subyacente y mercado, selector, favoritos, moneda, precio y variación, fuente y calidad de datos, hora de actualización, vencimientos y días restantes.
- Tasa, desplazamiento de tasa, IV ATM, movimiento de una desviación, TIR sintética, avisos de integridad, catalizadores y exportación cuando corresponde.
- Referencia en `web/src/components/OptionsModule.tsx`, líneas 867–1325 y 2174–2611. Distinguir la unidad por acción del nocional con multiplicador. Conservar ceros válidos, estados de carga, cierre y datos insuficientes.

## Planificación

| Origen | Contenido y acciones que deben seguir accesibles |
|---|---|
| Mapa, 4765–4794 y `options/map/InteractiveOptionPriceMap.tsx` | Precio, rango, magnitud del movimiento, objetivo al vencimiento o antes, capital, capas de ganancia, pérdida, cono e historial, zoom y reinicio. Inspección puntual, distribución, equilibrio, probabilidades, comparación de propuestas, detalle y envío de patas o apertura de cadena. |
| Estrategias, 2612–3146 | Exploración por familia y objetivo, sesgo, precio objetivo, tope de pérdida, ponderación de probabilidad, dirección del optimizador, filtros, tarjetas, tabla, inspección de estrategia, costos y liquidez. Conservar la diferencia entre usar una propuesta y operar. |
| Armado a mano, 4836 hasta el final | Compra o venta, tipo, vencimiento, cantidad, base, prima, VI, bruto, neto, precio de mercado, teórico y diferencia. Altas, ediciones, bajas, subyacente y lotes. Simulación de spot, tiempo, volatilidad y tasa, resultado al vencimiento, teórico de hoy y perfil por escenario. Griegas globales, por calls, puts y acciones. |

## Comparación y análisis

| Origen | Información, representaciones y controles |
|---|---|
| Spreads, 3147–3873 | Débito y crédito por régimen, pares, escalera, filtros por cercanía y tenencia, filtro de tipo y selección de estructura. Bases comprada y vendida, débito, relación riesgo/beneficio, equilibrio y distancia, probabilidad, ventaja, mejores calls y puts. Crédito, crédito/ancho, POP, EV, pérdida máxima, valor absoluto de theta/vega, liquidez y diferencial bid/ask. Distinguir cruce de puntas y medios al cierre. |
| Flujo, 3874–4499 | Hoy, anterior y vencimiento, lotes y moneda. Volumen y OI, distribución por base, GEX, VEX, CEX, cambio de signo gamma, régimen, primas netas y equivalente USD, anomalías, agresión estimada por bid/ask, Call Wall, Put Wall y niveles de concentración gamma y charm. Conservar método y alcance de cada estimación. |
| Cadena completa, 4500–4764 y `options/VirtualizedOptionChainTable.tsx` | Vencimientos desplegables, desplazamiento virtual, base central, calls y puts, ATM y banda por sigma. Para ambos lados conservar tenencia, compra, venta, tamaños, último, variación, teórico, VI, delta, gamma, theta diaria, vega, valor intrínseco, valor tiempo, tasa sobre spot, rotación OI, interés abierto y lotes de hoy. Mantener acciones de armar y operar diferenciadas. |
| Volatilidad, 4795–4835 y `options/VolatilitySuiteView.tsx` | Resumen, cono ±1σ y ±2σ, densidad Breeden–Litzenberger y lognormal, sonrisa por moneyness, strike y delta, comparación previa, estructura temporal ATM y matriz normalizada. Histórica, estacionalidad y extremos, paridad por base y tasas, estructuras y costos BS2002, comparación BYMA, ADR OPRA y teórica con CCL. |

## Control de paridad para las piezas 4 a 8

Antes de cerrar cada módulo, registrar dónde quedó cada elemento de su fila y comprobarlo con la misma selección de activo, vencimiento y datos que en la referencia. Probar una acción local y un instrumento de EE. UU., con datos completos y parciales. Comparar cifras, unidades, signo, procedencia, filtros y acciones. Un dato reubicado necesita un acceso identificable por teclado y mouse. No sustituir una métrica ausente por otra de distinta ventana, universo o medida probabilística.
