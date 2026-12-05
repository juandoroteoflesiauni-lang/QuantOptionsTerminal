# Decisiones técnicas IQCE

- 2026-12-05. Se inicia la investigación en la rama aislada `codex/iqce-backtest`. El histórico de 1 minuto se referencia por ruta y se mantiene inmutable.
- 2026-12-05. El timestamp disponible de las barras históricas se aproxima por el fin del minuto. Una prueba con datos revisados no acredita latencia de recepción en vivo.
- 2026-12-05. Los dos días con huecos de SPY se reportan y se excluyen de las comparaciones emparejadas. No se rellenan minutos.
- 2026-12-05. Los parámetros de ejecución marcados como plantilla se mantienen sin valor hasta contar con una fuente L1 verificable y costes de la regla operativa.
- 2026-12-05. El esquema exploratorio sigue el ejemplo previo de nueve meses de entrenamiento, dos de calibración/selección y uno de test. Se propone embargo de 30 minutos, igual al mayor horizonte solicitado. Los límites inequívocos del repositorio prevalecen para el holdout.
- 2026-12-05. Se verifica la Fase 1 antes de abrir benchmarks que dependan de L1. Se preserva la diferencia entre cruces observables en 1m y confirmación de una ruptura en segundos.
- 2026-12-05. Se fijaron escalado RobustScaler q10/q90 y recorte ±6 en train tras detectar un aviso de convergencia antes de publicar métricas. El runner exige convergencia. Se verificó que la emisión OOS incluye aproximaciones cuya etiqueta termina censurada.

## Revisión de Fase 1 · 2026-12-05

- Decisión RV. Se conserva la volatilidad realizada local de cinco minutos como raíz de la suma de los cuadrados de los cinco retornos logarítmicos de 1m. Requiere seis cierres RTH consecutivos del mismo símbolo y de la misma rueda. Es una desviación en unidades de retorno, sin anualización, centrado ni división por cinco. Ventanas incompletas y σ cero quedan indeterminadas para barreras. El helper anualizado `computeIntradayRealizedVol` del terminal usa retornos de barras de 5m y no tiene la misma convención.
- Para las barreras, σ se congela al cierre confirmatorio, se multiplica por el precio bruto de entrada y por el multiplicador seleccionado en train para símbolo y horizonte. No se aplica un factor adicional por raíz del horizonte. La aceptación de continuación usa el precio y σ disponibles al cierre del cruce, antes de su barra confirmatoria.
- La Fase 1 usa fuentes Massive 1m y motores C/D/E. POC/VAH/VAL de volumen uniforme forman un bloque separado aproximado. A y B quedan no evaluables por fuente.
- Se reemplaza el embargo exploratorio anterior por cinco sesiones NYSE y se añade la exclusión de diciembre de 2025 a mayo de 2026. La corrida anterior ya observó parte del periodo y así queda registrada. El holdout original del repositorio conserva su propia restricción.
- Para traducir el supuesto de ejecución se interpreta el céntimo de spread como ancho total y el céntimo de slippage como coste por lado. La sensibilidad incluye dos céntimos por lado. La comisión permanece como parámetro explícito.
