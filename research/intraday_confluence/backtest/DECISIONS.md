# Decisiones técnicas IQCE

- 2026-12-05. Se inicia la investigación en la rama aislada `codex/iqce-backtest`. El histórico de 1 minuto se referencia por ruta y se mantiene inmutable.
- 2026-12-05. El timestamp disponible de las barras históricas se aproxima por el fin del minuto. Una prueba con datos revisados no acredita latencia de recepción en vivo.
- 2026-12-05. Los dos días con huecos de SPY se reportan y se excluyen de las comparaciones emparejadas. No se rellenan minutos.
- 2026-12-05. Los parámetros de ejecución marcados como plantilla se mantienen sin valor hasta contar con una fuente L1 verificable y costes de la regla operativa.
- 2026-12-05. El esquema exploratorio sigue el ejemplo previo de nueve meses de entrenamiento, dos de calibración/selección y uno de test. Se propone embargo de 30 minutos, igual al mayor horizonte solicitado. Los límites inequívocos del repositorio prevalecen para el holdout.
- 2026-12-05. Se verifica la Fase 1 antes de abrir benchmarks que dependan de L1. Se preserva la diferencia entre cruces observables en 1m y confirmación de una ruptura en segundos.
- 2026-12-05. Se fijaron escalado RobustScaler q10/q90 y recorte ±6 en train tras detectar un aviso de convergencia antes de publicar métricas. El runner exige convergencia. Se verificó que la emisión OOS incluye aproximaciones cuya etiqueta termina censurada.
