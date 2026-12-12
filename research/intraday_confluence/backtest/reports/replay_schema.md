# Esquema de replay estructural · v1

Todos los instantes se expresan en segundos UTC. El precio está en USD por acción.

| Archivo | Registro |
| --- | --- |
| `data/features/structural_events.jsonl` | Aproximación con `decisionId`, `symbol`, `tradeDate`, `decisionTime`, `sessionClose`, `zone`, `side`, `entry`, `volatility`, `features`, `setupType` y `results` posdecisión. |
| `data/predictions/structural_zones.jsonl` | `schema_version`, `symbol`, `decision_id`, `decision_time`, `zone`. Los campos de zona son `id`, `low`, `high`, `createdAt` y `versionTime`. |
| `data/predictions/structural_oos.jsonl` | Predicción emparejable por `decision_id` y `horizon_minutes`, con `decision_time`, `symbol`, `model_version`, `p_bearish`, `p_timeout` y `p_bullish`. |

El consumidor visual debe mostrar una versión a partir de `decision_time`. La vista predictiva se une por `decision_id` y horizonte. Los resultados se exponen únicamente al madurar el horizonte porque la validación estructural exige el camino completo, aun con resolución anterior de la barrera. `resolutionTime` tiene granularidad de cierre de un minuto. `null` representa una etiqueta censurada o un valor numérico no calculable. La primera exportación conserva las versiones efectivamente usadas por decisiones. El registro completo de ciclos de vida, las operaciones y la conexión al gráfico siguen pendientes.
`data/predictions/sessions/YYYY-MM-DD.json` agrupa `zone_versions` por rueda y orden de disponibilidad. El campo `execution_status` informa `UNAVAILABLE_L1` y `operations` vale `null`.
Cada predicción también conserva `zone_id`, `zone_low`, `zone_high`, `zone_state`, `setup_type`, `feature_vector`, `regime`, `data_quality`, `expected_mfe`, `expected_mae`, `entry_rule` e `invalidation`. Las excursiones esperadas son medias ponderadas de entrenamiento del símbolo y horizonte. La calidad L1 y la invalidación operativa permanecen en null.
