# Auditoría de datos IQCE · Paso 0

Datos agregados históricos de Massive, particiones anuales `raw/massive_1m/SPY` y `raw/massive_1m/QQQ`. La consulta proyecta `effective_at_utc_s = ts_utc_s + 60`, aplica ambos límites PIT dentro de SQL y comprueba los máximos devueltos. Se usó el calendario NYSE versionado del repositorio, incluidos cierres anticipados. Periodo auditado del 15 de enero de 2021 al 27 de mayo de 2026. El holdout permaneció sellado.

| Símbolo | Filas 1m | RTH usable | Premarket usable | After-hours usable | Sesiones RTH completas | RTH ausente |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| SPY | 1.116.809 | 523.131 | 344.420 | 249.231 | 1.344 / 1.346 | 9 min |
| QQQ | 1.150.917 | 523.140 | 378.027 | 249.750 | 1.346 / 1.346 | 0 min |

Ambos símbolos tuvieron cero filas duplicadas, minutos con precios conflictivos, barras OHLCV inválidas y barras con VWAP inválido en las sesiones auditadas. [Cobertura diaria](00_data_coverage.csv) contiene 2.692 filas. SPY tuvo cinco minutos RTH ausentes el 5 de mayo de 2021 y cuatro el 5 de junio de 2023. Las dos ruedas quedan fuera de la comparación emparejada. Los conteos de premarket son observaciones verificadas. Un minuto sin barra en horario extendido no distingue falta de operaciones de falta de cobertura del proveedor.

`ts_utc_s` es apertura en segundos UTC. Las barras se publican en el replay estructural desde su cierre teórico. Los Parquet carecen de timestamp de recepción, timestamp de revisiones y condiciones de trades. Por lo tanto la auditoría acredita disponibilidad por cierre de barra y conserva como limitación la historia revisada del proveedor.

## Trade tape, NBBO y fuentes auxiliares

| Fuente | Resultado | Consecuencia |
| --- | --- | --- |
| Trades y quotes L1 SPY/QQQ | El mandato dejó la fuente sin configurar. La ruta por defecto del logger y las rutas locales convencionales de trades y quotes examinadas no contienen un histórico. | Cobertura por sesión, condiciones, gaps de secuencia y tasa de trades no clasificables: **no evaluables**. |
| Captura del logger | El formato registra tiempo de mercado, recepción y secuencia. Persiste ventanas alrededor de disparadores. El lector abre y descomprime antes de filtrar el intervalo por recepción. | Reutilizar esquema y lógica pura de deduplicación. En investigación solo se abrirán particiones autorizadas y se requerirá acreditar cobertura. |
| Opciones y VIX/VIX1D | No hay fuentes intradía PIT configuradas para este mandato. El catálogo documenta ausencia de cadena OPRA diaria completa. | Opciones experimentales y métricas de VIX no evaluables. La clasificación calendario 0DTE también requiere una fuente verificable. |

## Inventario de reutilización

| Familia | Código existente | Límite de reutilización |
| --- | --- | --- |
| VWAP | `src/core/sessionVwap.ts`, `updateSessionVwap` | Flujo incremental RTH. La fuente auditada suministra `vw`. |
| AVWAP | `src/core/avwap.ts`, `updateAvwap` | Acumulación HLC3. Un ancla de high/low previo solo se usa cuando la sesión que la define ya cerró. |
| PDH/PDL, premarket y OR5/15 | `src/core/sessionKeyLevels.ts`, `updateSessionKeyLevels` | Opening Range disponible solo al completar cada franja. |
| Volume Profile | `src/core/microstructure/multiHorizonVolumeProfile.ts` | El reparto uniforme OHLCV documenta su procedencia y no equivale a volumen ejecutado por nivel. |
| ATR y RV | `src/core/microstructure/mtfStructure.ts`, `computeWilderAtrSeries`; `src/core/terminal/realizedVol.ts` | Wilder ATR y convención de RV compatibles previa revisión específica del horizonte de cinco minutos. |
| Régimen | `research/validation_harness/src/validation_harness/inference.py`, `cusum_drift_monitor` | Monitor de referencia. Estimar estado en línea exige actualizar únicamente con el prefijo causal. |
| OFI, QI, microprice, dirección | `src/core/microstructure/orderBookMetrics.ts`; `src/core/microstructure/leeReadyBook.ts` | Primitivas existentes. La elección causal de quote con guarda y el reporte de no clasificación necesitan una cinta real. |
| Ejecución | `src/core/microstructure/executionEvaluation.ts`, `computeMarkoutExecBps` | Markout bid/ask reutilizable. Los escenarios de cola, latencia y cartera requieren L1. |

## Reproducción

Desde la raíz del worktree, con `duckdb`, `polars` y `pyarrow` instalados:

```powershell
python research/intraday_confluence/backtest/audit_minute_coverage.py --data-root C:/dev/QuantOptionsTerminal/research/avwap_oracle/data --out research/intraday_confluence/backtest/reports
```
