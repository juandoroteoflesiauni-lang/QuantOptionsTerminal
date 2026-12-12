# Evaluación de criterios · exploración estructural

Se evaluó la regresión de la Fase 1 con los bloques disponibles. El motor completo L1 y el holdout sellado siguen pendientes.

| Criterio | Estado | Evidencia |
| --- | --- | --- |
| 1. Brier frente al 6 | Cumple en Fase 1 | IC emparejado enteramente negativo en SPY a 5 y 15 minutos, y QQQ a 3, 5 y 15. Tras BH, QQQ a 5 no conserva significancia. |
| 2. ECE de calibración y holdout | No evaluable en conjunto | Los seis promedios de ECE de ajuste isotónico son ≤ 0,03. El holdout permanece sellado. La ECE OOS estructural llega a 0,03292. |
| 3. ROC-AUC y PR-AUC | No cumple en Fase 1 | Las diferencias máximas respecto a 6 son aproximadamente +0,00235 y +0,00208, respectivamente, por debajo de +0,02. |
| 4. Valor de cada bloque | Parcial | Quitar estructura o régimen deteriora Brier significativamente en los seis cortes tras BH. Intermarket no acredita mejora de Brier y se excluye de los candidatos a promover. Quedan pendientes el IC incremental de la ablación y la comparación L1. |
| 5. Expectancy neta | No evaluable | Faltan fills bid/ask y el holdout sigue sellado. |
| 6. Estabilidad | No evaluable como umbral | [Coeficientes por ventana](coefficient_stability.md) informa CV por clase y feature. El mandato dejó pendiente el límite de aceptación. |
| 7. Abstención por calidad | No evaluable | La fuente de trades y quotes y la escala de calidad operativa quedan sin acreditar. |

La exploración aporta evidencia de estructura y régimen para la primera barrera. No habilita una afirmación de ventaja operativa ni de desempeño del IQCE completo.
