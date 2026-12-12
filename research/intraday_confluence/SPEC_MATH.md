# IQCE · Especificación matemática de investigación

## Universo y causalidad

SPY y QQQ en el calendario de NYSE del repositorio. El inicio de las barras es UTC en segundos y la disponibilidad estructural se aproxima por el cierre. El cálculo de sesión utiliza America/New_York y contempla DST y cierres anticipados. En L1 se conservan timestamps de mercado, proveedor y recepción, además de secuencia. Una decisión usa solo el prefijo recibido y las observaciones con hora de mercado no posterior al instante de decisión. Dentro del prefijo disponible, mercado y secuencia ordenan el cálculo. Publicaciones anteriores quedan inmutables.

El límite de investigación es trade date 2026-05-27 y disponibilidad UTC 1779912000. El holdout del 2026-05-28 al 2026-11-24 permanece sellado.

## Zonas y etiquetas

Los niveles causales incluyen VWAP, AVWAP de apertura y anclas verificadas de high/low previo, PDH/PDL, extremos observados de premarket, OR5/15 y niveles de Volume Profile con su metodología declarada. Se agrupan en precio en una dimensión con radio expresado en volatilidad de retornos por spot, y se conservan hasta cinco zonas dentro de 1,5 ATR. Una muestra es la primera aproximación de un episodio, con versión de zona y estado congelados al decidir.

La volatilidad de cinco minutos se expresa como raíz de la suma de los cuadrados de los cinco retornos logarítmicos de un minuto ya cerrados, dentro de la rueda. Se requiere continuidad en los cinco retornos. Para precio de referencia positivo E y volatilidad válida σ, las barreras son U = E(1 + ku·σ) y D = E(1 − kd·σ). Los multiplicadores positivos se fijan con entrenamiento y validación. El horizonte usa UTC transcurrido y se evalúa hasta el cierre de rueda. Los horizontes primarios son 3, 5 y 15 minutos. Treinta minutos es un corte secundario para continuación.

En la Fase 1 el precio de referencia es el cierre de la barra que hace visible la aproximación. Las barras posteriores se examinan desde su apertura a partir de t₀, inclusive, y su cierre debe caer a más tardar en t₀ + Δ. El primer toque observable se informa con resolución de un minuto. Un doble toque en la misma barra antes de la resolución, un camino incompleto o un horizonte que cruza el cierre de rueda queda indeterminado. La etiqueta 0 corresponde a un camino completo sin toque. En L1 se propone mid válido como referencia predictiva y bid/ask para el cálculo operativo. El orden de eventos define el primer toque. MFE y MAE miden la excursión direccional para el horizonte completo, con tiempo hasta la observación que fija cada extremo y tiempo de resolución de la barrera.

Rebote requiere llegada desde arriba, penetración acotada y recuperación del borde superior. Rechazo aplica la secuencia simétrica. Continuación requiere cruce, permanencia fuera 10–30 s, aceptación de 0,10–0,20 σ y flujo aún compatible. Ruptura fallida requiere cruce, extensión mínima, falta de continuación, reingreso y desplazamiento opuesto dentro de una ventana congelada. Las reglas con resolución inferior a un minuto o dependencia explícita de flujo se identifican como no observables en OHLCV. Las variantes estructurales se etiquetan explícitamente como tales.

## Modelos, calibración y ejecución

El objetivo básico multinomial es la primera barrera +1, −1 o vencimiento 0. Las categorías de setup conservan sus secuencias y se evalúan por separado. Se estima Elastic Net multinomial, calibración isotónica y Platt en un fold cronológico separado. Las probabilidades multiclase se renormalizan y su calidad se evalúa después de ese paso. La inferencia PIT usa purga del intervalo de cada etiqueta, embargo, pesos por unicidad y bootstrap por bloques de sesión. Los cortes de selección y de calibración quedan fuera del test. Se registra ajuste de multiplicidad mediante Benjamini–Hochberg.

En ejecución de mercado, las compras usan ask más slippage y las ventas bid menos slippage, una vez cumplida la latencia. El timeout se liquida al lado ejecutable y entra en el EV. Los fills limitados se reportan bajo escenarios optimista, base con volumen y conservador con cruce de un tick. El markout predictivo, MFE/MAE y el P&L ejecutable se registran independientemente. La comisión, el capital, el umbral de quote obsoleta y la procedencia L1 son parámetros explícitos.
