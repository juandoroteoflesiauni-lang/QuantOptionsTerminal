# Pre-registro para revisión · IQCE Fase 1

Estado: **pausa para revisión**. Este archivo fija el protocolo de la siguiente corrida. Primero se aprueban estos criterios y se implementa y verifica el nuevo corte. Una corrida en la ventana reservada requiere decisión explícita sobre su validez y autorización aparte.

## Datos y calendario

- Universo SPY y QQQ. Única fuente de precios y volumen: Parquet históricos de Massive de 1 minuto. El fin de cada barra es la disponibilidad teórica. La rueda RTH sigue el calendario NYSE versionado, incluidos DST, feriados y cierres anticipados.
- Ventana reservada para esta Fase 1: 2025-12-01 a 2026-05-31, en fechas de rueda de Nueva York. La corrida exploratoria anterior, que cerró en el commit `41ab561`, ya usó el intervalo hasta 2026-05-27. La ventana queda bloqueada desde ahora, pero una reevaluación en ella debe declararse **previamente observada**. El protocolo requiere una ventana realmente intacta y aprobada para un veredicto confirmatorio.
- Para exploración nueva, aplicar en SQL `trade_date < DATE '2025-12-01'` y `effective_at_utc_s < 1764565200`, con filtro directo sobre la apertura de barras fuente y guardia posterior. Excluir también artefactos derivados anteriores que contengan fechas reservadas. `1764565200` es el inicio de diciembre en America/New_York. El holdout del repositorio, 2026-05-28 a 2026-11-24, permanece sellado. Su corte anterior sigue siendo una barrera independiente.
- Walk-forward rodante de **9 meses train, 2 calibración, 1 test**. Purgar muestras cuyos intervalos de información de etiqueta se solapen con el bloque siguiente. Excluir las primeras **5 sesiones NYSE** posteriores a cada bloque test de su reutilización en otros folds y dejar 5 sesiones de separación en fronteras train/calibración/test. El calendario cuenta sesiones y no días civiles. La selección de features, parámetros y normalización debe usar solo el tramo de entrenamiento. Ajustar la calibración en su tramo separado.
- Horizontes primarios 3, 5 y 15 min desde la entrada. El horizonte de 30 min para continuación es secundario. Día 0DTE es un corte descriptivo, **no evaluable** mientras falte un directorio histórico verificable de series activas para cada símbolo y rueda. Véase [fuentes verificadas](0dte_calendar_sources.md).

## Muestras, modelos y costes

- Confirmar rebote, rechazo, ruptura con continuación o ruptura fallida al cierre de barras de 1 minuto. Congelar zona y parámetros en el episodio. Entrada simulada en la apertura de la primera barra inmediatamente siguiente. Guardar tiempos separados de confirmación y fill. Ausencia de esa barra implica sin fill. Doble toque sin orden observable o camino incompleto implica etiqueta censurada, distinta de timeout.
- Medir primera barrera, MFE, MAE y tiempo hasta la barrera sobre la trayectoria bruta desde la entrada. Un toque único dentro de la barra se registra con resolución de un minuto. Si la apertura cruza un stop, usar la apertura adversa. Valorar salidas al vencer mediante el último cierre observable. Mantener separados los resultados predictivos y los resultados económicos. Véase [etiquetado](02_labeling_report.md) y [convención RV](../DECISIONS.md).
- Bloques evaluables C, D y E. POC, VAH y VAL de reparto uniforme constituyen un bloque separado **aproximado** dentro de la familia C. Modelos evaluables: tasa base (1), VWAP (2), estructura (3), logístico regularizado simple (6), completo estructural C+D+E (7) y ablaciones por bloque (8). Para A/L1 y B/opciones registrar **no evaluable: sin datos**. Los benchmarks 4 y 5 requieren A. Comparar sobre las mismas muestras, publicar tamaños y aplicar ponderación por unicidad en entrenamiento.
- Ejecución de Fase 1 bajo **SUPUESTO** de spread total 1 centavo y slippage 1 centavo por lado. El escenario central suma **1,5 centavos de fricción por lado antes de comisión**. La sensibilidad reemplaza esa fricción por 0,5, 1, 2 o 3 centavos por lado, con comisión según configuración separada. Reportar cero como comisión únicamente si está configurado explícitamente. La simulación de cola, latencia y órdenes limitadas queda en Fase 2.
- Registrar fold, fecha, símbolo, setup, horizonte, probabilidades, motivos de censura, métricas operativas y exposición simultánea. Los cortes obligatorios se conservan y los que carezcan de fuente se marcan como no evaluables.

## Umbrales de aceptación

1. El IC emparejado de Brier(7) − Brier(6) queda enteramente por debajo de cero en al menos 2 de 3 horizontes primarios, en SPY y QQQ. Reportar IC del 95 % por bloques de sesión y resultados ajustados por Benjamini–Hochberg.
2. ECE ≤ 0,03 en calibración y ≤ 0,05 en la ventana confirmatoria aprobada. Publicar reliability por clase tras normalizar la masa de probabilidad.
3. ROC-AUC macro y PR-AUC macro del 7 superan al 6 en al menos +0,02 OOS, sobre las mismas muestras.
4. Un bloque se conserva únicamente si su ablación empeora Brier o IC predictivo significativamente después de Benjamini–Hochberg. Se aplica también al perfil aproximado. A y B quedan no evaluables por ausencia de fuente.
5. Rentabilidad de Fase 1: expectancy neta con IC del 95 % enteramente positivo en el escenario central de costes y con comisión configurada. Publicar toda la sensibilidad. El criterio original de fill base con 250 ms queda para Fase 2.
6. Publicar CV de los coeficientes por ventana y clase. Sin límite cuantitativo acordado, el veredicto de estabilidad es no evaluable.
7. Reportar abstención y error condicional por calidad. Sin un criterio cuantitativo acordado para «materialmente mayor» ni fuente L1, el veredicto operativo por calidad es no evaluable.

La aprobación de este documento no abre particiones ni autoriza captura. La corrida exploratoria previa permanece como evidencia histórica y sus resultados no evalúan estos criterios revisados.
