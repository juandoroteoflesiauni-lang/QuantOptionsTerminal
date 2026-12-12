# Pieza 7 · Cadena completa

El vencimiento elegido se abre primero. Podés desplegar otros vencimientos cargados para compararlos. **Cargar cadena** solicita la fecha pendiente al proveedor de EE. UU. Una fecha sin contratos y una cadena sin datos tienen mensajes distintos.

## Cómo leer la cadena

- El resumen abarca el vencimiento entero. Muestra lotes por lado y participación, monto en millones de ARS o USD, volatilidad implícita ATM, movimiento de una desviación estándar en moneda y porcentaje del spot, interés abierto, Max pain y su distancia al spot. La base más operada se informa junto a la tabla.
- Los filtros **Todas**, **±1σ**, **±1,5σ** y **±2σ** cambian las filas visibles. Si falta el movimiento esperado se conserva la cadena con un aviso. **Centrar ATM** vuelve a la base más cercana al spot.
- La columna central identifica la base, su distancia al spot y la base ATM. A la izquierda se leen calls y a la derecha puts. Las vistas **Completa**, **Griegas**, **Valor tiempo** y **Liquidez** cambian las columnas destacadas.
- Un clic o Enter sobre la base abre la comparación de ambas opciones con símbolo, tenencia, puntas y cantidades, último y marca, variación, teórico, IV, delta, gamma, theta diario con signo, vega por punto de IV, valor intrínseco, valor tiempo y su porcentaje del spot, volumen, interés abierto y rotación. En pantallas angostas se accede por esta vía a los datos que no caben en la tabla. Escape vuelve a la base.
- **Agregar pata** es la acción inicial. Pulsar la punta compradora agrega una venta y pulsar la vendedora agrega una compra al borrador de Planificación del activo y vencimiento elegidos. **Operar próxima punta** habilita el ticket simulado para una sola selección. Mayús + clic conserva el armado. El ticket usa el multiplicador del contrato. En EE. UU. muestra el bruto en USD sin cargos de BYMA.

## Cobertura

Se respetan los ceros informados. Un guion indica un valor desconocido o no calculable, por ejemplo un tamaño de punta ausente. Se distinguen importes informados y estimaciones, último negociado y marca, y totales completos y parciales. Los datos de otro vencimiento quedan fuera del cálculo. Si el proveedor declara que no hay datos, se ocultan las cotizaciones almacenadas y se desactivan sus acciones. Una escala incompatible entre bases y spot activa el aviso de integridad.

## Verificación offline

Las referencias independientes de `tools/gen_chain_reading.py` y `tools/gen_chain_summary.py` generan `fixtures/chain_reading.json` y `fixtures/chain_summary.json`. Las pruebas `tests/chainReading.test.ts` y `tests/chainSummary.test.ts` verifican su reproducción y contrastan resultados con tolerancia absoluta de 1e-9.

`tools/gen_chain_browser.py` genera `fixtures/chain_browser.json`. Con la aplicación compilada en `web/dist`, ejecutar `node tools/check_chain_playwright.mjs <ruta-al-módulo-playwright> <carpeta-de-capturas>`. Playwright intercepta las respuestas y los WebSockets. La prueba cubre GGAL y SPY, cinco tamaños de pantalla, ambos temas, teclado, vencimientos, lectura de precios, armado y ticket, casos sin datos y virtualización de una cadena de 153 bases.
