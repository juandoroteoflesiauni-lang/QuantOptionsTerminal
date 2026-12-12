# Pieza 6 · Flujo de opciones

La cabecera de Opciones mantiene el activo, el precio, la variación, el vencimiento, los días restantes y el estado de los datos. **Hoy** muestra la rueda disponible y distingue cierre, datos diferidos y cobertura parcial. **Anterior** y **Vencimiento** explican qué serie falta. La cadena que entrega el proveedor no contiene la rueda previa por base ni la serie necesaria para acumular varias ruedas.

## Lectura de la pantalla

| Información | Dónde se consulta |
| --- | --- |
| Lotes, contratos abiertos, relación de volumen put/call, participación call, gamma neta y agresión estimada | Resumen. El volumen y el interés abierto se leen directamente de la cadena del vencimiento elegido. |
| Distribución por base | En **Volumen** se puede alternar entre lotes y primas brutas en ARS o USD. **Interés abierto** compara contratos. Calls a la izquierda y puts a la derecha usan una escala común. |
| Exposición | **GEX**, **VEX** y **CEX** muestran valores negativos a la izquierda y positivos a la derecha. El eje identifica la unidad y el alcance. Si el total es global, el gráfico superpone únicamente las bases que coinciden exactamente con la cadena elegida e indica cuántas quedan fuera. |
| Precio y concentraciones | El gráfico marca spot y Zero Gamma por orden de precio. **Centrar spot** recupera la base más próxima. Se destacan Call Wall, Put Wall, pin de gamma y charm, pin de charm y máximos únicos con cobertura completa. |
| Detalle | Un clic o Enter sobre una base selecciona la fila y actualiza la comparación de calls y puts, las exposiciones y, si existen, los lotes agresores estimados. Cambiar de métrica conserva la selección. |
| Diagnóstico y método | Lotes y contratos por lado, primas, delta equivalente, multiplicador, régimen de dealers, distancia y cruces de gamma, régimen de vanna, prima neta direccional, equivalente USD para BYMA, anomalías MAD, niveles ajustados y clasificación de la agresión. |

## Cobertura y unidades

- Un cero informado conserva su valor. Un guion indica un dato ausente o no calculable. Los totales parciales incluyen las observaciones disponibles. Con volumen incompleto se omiten el cociente put/call, la participación call y el predominio. Un empate en el máximo deja ese nivel sin identificar.
- La prima bruta de referencia se calcula con lotes, multiplicador y precio. Se toma último o marca de la cadena, después el punto medio de puntas válidas o la única punta disponible. Un libro cruzado sin un último utilizable no tiene precio de referencia. El delta equivalente pondera cada delta por lotes y multiplicador.
- GEX se expresa en moneda por un movimiento del 1% del spot, VEX en delta monetario por punto porcentual de volatilidad implícita y CEX en delta monetario por día. Los niveles y el régimen requieren respaldo de los datos de exposición.
- En BYMA se usa el motor del vencimiento elegido. El motor principal solo se admite si coincide su fecha. En EE. UU. la agresión y el pin conjunto pertenecen al snapshot global. Ese pin se conserva en el panel de niveles sin situarlo en una fecha individual. La agresión se estima a partir de último y puntas o variación al cierre. La diferencia entre ask y bid se expresa en puntos porcentuales de nocional.

## Verificación offline

`tools/gen_flow_distribution.py` mantiene una referencia independiente con Decimal en `fixtures/flow_distribution.json`. La suite `tests/flowDistribution.test.ts` contrasta los campos con tolerancia absoluta de 1e-9 y verifica la reproducción del fixture y la inmutabilidad de los insumos.

`tools/gen_flow_browser.py` genera `fixtures/flow_browser.json` a partir de las cadenas de prueba de Planificación. `tools/check_flow_playwright.mjs` recibe la ruta al módulo de Playwright y un directorio de capturas. Usa `web/dist` sin conexión, con respuestas locales y WebSockets interceptados. Comprueba cinco tamaños, ambos temas, teclado, GGAL y SPY, dos vencimientos, anchos de las barras, cobertura parcial y vacía, alcance de los datos y una cadena de 153 bases.
