# Ejecución

No evaluable con las fuentes verificadas. Los agregados de 1 minuto carecen de bid/ask, tamaños, trades al límite y timestamps de recepción. Los escenarios optimista, base y conservador y las latencias 0, 50, 100, 250, 500 y 1000 ms quedan sin resultado. Capital, comisión y límite de antigüedad de quote siguen sin configurar. El replay estructural emite resultados predictivos y excursiones en USD.

## Supuesto de costes para la revisión estructural

**SUPUESTO.** Spread total de USD 0,01 por acción, asignado por mitades a los dos lados, y slippage de USD 0,01 por acción en cada lado. Fricción primaria de USD 0,015 por lado antes de comisión. La sensibilidad usa fricción total por lado de USD 0,005, 0,01, 0,02 y 0,03, más la misma comisión explícita de la configuración. Si falta la comisión, no se presenta expectancy neta como medida cerrada. La apertura de la barra siguiente a la confirmación es el precio bruto de entrada. Cola, latencia y órdenes limitadas corresponden a Fase 2. Esta revisión no ejecutó la sensibilidad.
