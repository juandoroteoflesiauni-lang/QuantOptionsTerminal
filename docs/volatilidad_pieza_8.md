# Pieza 8 · Volatilidad

Elegí un vencimiento en la fila de fechas para comparar su IV ATM, la volatilidad realizada (RV), la prima IV − RV en puntos porcentuales, el movimiento diario, el rango y el percentil contra la RV histórica y el sesgo de 25Δ. Cada fecha muestra la IV disponible y, cuando corresponde, la IV forward o la advertencia de inversión de varianza.

En **Curvatura, ranking anual y fuentes** se puede consultar la hora en Nueva York, la ventana y procedencia de los datos, las alas de 25Δ, la curvatura y el ranking anual. El sesgo de la cabecera usa put menos call. El RR de la sonrisa usa call menos put. La referencia de RV de 23 ruedas y la alternativa de 20 ruedas se identifican por separado. El ranking de ORATS y la comparación contra la distribución de RV tienen etiquetas propias.

## Dónde quedó cada lectura

| Vista | Información y controles |
| --- | --- |
| Resumen | Régimen, distribución histórica, cono de ±1σ y ±2σ, densidad de Breeden–Litzenberger y lognormal. Probabilidad histórica y neutral al riesgo, venta cubierta, renovación y confluencia. Los gráficos se pueden recorrer con el puntero y el teclado. |
| Sonrisa y matriz | Opciones OTM o todas, eje por distancia al spot, strike o delta, comparación previa cuando existe, estructura temporal ATM, IV forward y matriz normalizada con selección de vencimiento. |
| Histórica | Serie de RV por horizonte, estadísticas por ventana, resultados de las 21 ruedas siguientes por quintil, estacionalidad mensual y sesiones extremas. |
| Paridad y tasas | Paridad call − put por base, puntas, forward, tasas sintéticas, conversión y reversión. A menos de tres días se indica el bloqueo de la anualización. |
| Estructuras | Débito frente al beneficio máximo y al ancho, referencia BS2002 y ratios. Se puede pasar una propuesta con sus patas cotizadas a Planificación. En el Bear Put se compra la base alta y se vende la baja. Esta acción no envía órdenes. |
| BYMA y ADR | Comparación de las sonrisas local, OPRA y teórica, CCL y fechas efectivas del par informado por el proveedor. |

## Cobertura

Los datos del vencimiento deben coincidir en código, días al vencimiento y fecha cuando está disponible. El cono parte del spot de valuación de esa fecha. Las referencias del activo o del vencimiento principal se identifican aparte. Si falta una métrica aparece «—». Si falta el análisis de la fecha elegida se conservan los datos de la cadena que correspondan a esa fecha y se explica la cobertura.

Una respuesta sin datos de opciones oculta los contratos almacenados. En EE. UU. se puede consultar la respuesta independiente de ORATS para el mismo símbolo aun cuando falte la cadena. La sección de fuentes indica la fecha y el estado de la respuesta.

## Verificación offline

Las referencias independientes de `tools/gen_volatility_reading.py` y `tools/gen_volatility_smile.py` generan `fixtures/volatility_reading.json` y `fixtures/volatility_smile.json`. Las pruebas de `tests/volatilityReading.test.ts` y `tests/volatilitySmile.test.ts` verifican los resultados con tolerancia absoluta de 1e-9 para las comparaciones numéricas.

`tools/gen_volatility_browser.py` genera `fixtures/volatility_browser.json`. Con la aplicación compilada en `web/dist`, ejecutar `node tools/check_volatility_playwright.mjs <ruta-al-módulo-playwright> <carpeta-de-capturas>`. Playwright intercepta las solicitudes y los WebSockets. Cubre las seis vistas, dos fechas, GGAL y SPY, cinco tamaños de pantalla, ambos temas, teclado, etiquetas de ejes, propuestas en Planificación, datos parciales, ausentes y vencidos, y ORATS sin cadena.
