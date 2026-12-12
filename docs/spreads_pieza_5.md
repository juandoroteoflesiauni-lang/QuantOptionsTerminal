# Spreads · Pieza 5

## Comparar estructuras

1. En **Opciones → Spreads**, elegí el subyacente y el vencimiento. La cabecera conserva cotización, variación, estado, hora de los datos, IV ATM, tasas, dividendos, alertas y favoritos. El régimen sugiere el modo inicial. Podés elegir **Débito** o **Crédito**.
2. Elegí una fila con el puntero o con Enter. La selección actualiza el resumen, la curva continua, el desglose y los escenarios. Para comparar, fijá hasta dos filas con la chincheta y elegí otra. Las referencias usan las cotizaciones vigentes de la misma cadena y se reinician al cambiar de activo, vencimiento o modo.
3. **Abrir en Planificación** transfiere las patas con sus bases, cantidades, lados y precios de entrada. Respeta la confirmación del editor si ya había un borrador. Solo **Operar** abre el ticket simulado, con una unidad de la estructura completa.

## Correspondencia con el inventario

| Información | Ubicación |
| --- | --- |
| Prima, riesgo y beneficio máximos, equilibrios y probabilidad | Resumen. Los importes son brutos por lote, antes de comisiones. La prima se muestra también por acción. El equilibrio se expresa en unidades de precio del activo. |
| Sensibilidad al precio final | Gráfico a escala común con el spot y los equilibrios de la selección. Los colores distinguen las estructuras y el trazo distingue la activa de las referencias. El área sombreada corresponde solo a la activa. |
| Liquidez, riesgo, retorno, probabilidad y valor esperado | Ranking de 20 filas por página. El menor diferencial bid/ask relativo al precio medio aparece primero al ordenar por liquidez. El retorno es el beneficio máximo dividido por el riesgo máximo. Los valores ausentes van al final. |
| Bases compradas y vendidas, amplitud, distancia, crédito/ancho, fuente de probabilidad, riesgo y EV por acción, theta/vega | **Más columnas**, **Patas, liquidez y valoración** y **Mejores por estrategia**. Se conservan los mejores verticales de débito por retorno sobre riesgo y las tres familias de crédito por puntaje. |
| Débito | **Matriz de débito** conserva pares, escalera, marcas de spot y sigma y la selección manual fuera del ranking. Las bandas son ±8% y ±22% respecto del spot, medidas sobre la base comprada. **Tenencia** exige al menos una pata con posición neta distinta de cero en el contrato de ese vencimiento. |
| Crédito | Filtros de Bull Put, Bear Call e Iron Condor, recuentos de contratos líquidos y excluidos, puntaje, diferencial por estructura y peor pata. |
| Simulación | **Escenarios y griegas** conserva las curvas, los controles de precio, plazo, tasa y volatilidad, la matriz y las griegas. Se carga al desplegar la sección. |

## Precios y cobertura

- Débito usa cruce de puntas o precios medios al cierre. Si una pata requiere último precio o una punta única al cierre, se identifica en la vista. El simulador y el editor reciben los mismos precios. Crédito usa el cruce de las puntas disponibles.
- En débito se muestra la probabilidad de terminar del lado rentable del equilibrio con la IV ATM. La ventaja se mide en puntos porcentuales sobre el costo relativo al ancho. El valor esperado monetario está disponible en crédito, que identifica la densidad BL o la distribución lognormal. Los faltantes se muestran con `—`.
- En un cóndor asimétrico, si el crédito excede el ancho de un ala, ese extremo conserva beneficio. El motor compartido omite el equilibrio ficticio de esa ala y considera la cola rentable al calcular la probabilidad lognormal. Si el crédito iguala el ancho, la meseta de resultado cero queda fuera de la probabilidad de ganancia.
- Los logos de los tickers conservan la silueta de la marca. El componente elimina el marco y el recorte circular. Los filtros locales transparentan fondos planos revisados sin alterar los PNG. Se conservan los fondos complejos de EWZ y KLAC y los círculos que forman parte de una marca.

## Validación offline

Las referencias de `tools/gen_spread_comparison.py`, `tools/gen_spreads_browser.py` y `tools/gen_company_logo_presentation.py` están en `fixtures/`. El primer generador calcula los resultados con verticales acotados en Decimal y probabilidades de cóndores asimétricos con distribuciones uniforme y lognormal. El segundo verifica los importes y equilibrios a partir de las patas de las cadenas de prueba. Los porcentajes de las selecciones iniciales son controles de regresión de la versión previa. El tercero fija muestras de los recursos locales.

`tools/check_spreads_playwright.mjs` recibe la ruta al módulo de Playwright y el directorio de capturas. Usa `web/dist`, Chromium sin conexión, respuestas locales y WebSockets interceptados. Comprueba cinco tamaños, temas claro y oscuro, teclado, GGAL y SPY con cobertura completa, parcial y ausente, y el traspaso al simulador y al editor sin enviar órdenes.
