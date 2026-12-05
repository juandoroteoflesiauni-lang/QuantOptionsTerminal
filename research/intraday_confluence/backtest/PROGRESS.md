# Progreso IQCE

- Paso 0 completo. Auditoría de SPY y QQQ, consulta PIT y cobertura por sesión en `reports/00_data_audit.md` y `reports/00_data_coverage.csv`.
- Fase 1 parcial. Replay estructural de SPY/QQQ, etiquetas direccionales de 3/5/15 minutos, intervalos de Brier, comparación de modelos, ablaciones, calibración, controles de prefijo causal y exportes por sesión. Los escenarios completos de setup, algunos bloques estructurales y los intervalos fuera de Brier siguen pendientes. Véase `reports/08_limitations_and_risks.md`.
- Fase 2 bloqueada por la falta de una fuente configurada y verificable de trades y NBBO históricos. Los costes y capital permanecen sin parametrizar.
- Holdout sellado. Criterios en `reports/acceptance_criteria.md` y evaluación exploratoria en `reports/10_acceptance_results.md`.
- Verificación de esta entrega. 407.138 etiquetas resolubles en el tramo investigado. 348.669 predicciones OOS, incluidas 7.340 posteriormente censuradas. Igualdad exacta en 30 cortes reales. La verificación offline seleccionada pasó 87 pruebas.
