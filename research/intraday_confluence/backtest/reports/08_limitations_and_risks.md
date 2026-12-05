# Limitaciones de la investigación

- L1, opciones PIT y VIX/VIX1D no tienen fuente configurada y acreditada en el entorno auditado. La tasa de trades sin clasificar, costos, timing de fills, estabilidad ante latencia, P&L, cartera y los cortes correspondientes quedan no evaluables.
- Las barras son agregados históricos que pueden incluir revisiones, sin hora de recepción. La reproducción solo aproxima la publicación por el cierre.
- Un doble toque dentro de una barra aparece como indeterminado. Una ventana incompleta carece de etiqueta. La muestra de entrenamiento comprende solo eventos resolubles y features finitas.
- Las aproximaciones desde arriba o desde abajo y la primera barrera son observables. Las cuatro secuencias completas, el flujo en confirmación y la permanencia de 10–30 segundos requieren una resolución y fuente adicionales. El informe direccional no acredita esos setups.
- La primera corrida usa multiplicadores unitarios, radio de agrupación 0,20 sigma y vecindad de aproximación 0,25 sigma como configuración exploratoria fijada antes de ajustar. La selección sistemática en train, los cuantiles de régimen, volumen relativo, el perfil de volumen, beta dinámica y la normalización móvil estrictamente pasada de cada feature quedan pendientes. La escala robusta del modelo se estima en train.
- Los IC por sesión de la primera corrida corresponden a Brier y sus diferencias. Las otras métricas se publican como estimaciones puntuales. Los cortes observacionales disponibles y el CV de coeficientes se reportan por separado. Las secuencias completas de setup, deciles de calidad y calendario 0DTE quedan pendientes.
- El pre-registro y los resultados previos al corte no abren el holdout ni habilitan un uso operativo.
