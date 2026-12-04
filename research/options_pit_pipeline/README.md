# Track 1 — catálogo local Point-in-Time

Paquete de investigación offline para `DR-1`, en fase `EXPLORATORY`. No consulta
proveedores, no consume el holdout y no escribe en los datos fuente ni en los
otros paquetes. No requiere instalar el paquete para usarlo desde este checkout.
Requiere Python 3.12, Polars >= 1.38, DuckDB >= 1.1, PyArrow y tzdata, ya disponibles
en el entorno de ejecución. Todas las salidas quedan dentro de este directorio.

Desde `C:\dev\wt-options-pit`, en PowerShell:

```powershell
$env:PYTHONDONTWRITEBYTECODE = '1'
$env:PYTHONPATH = 'C:\dev\wt-options-pit\research\options_pit_pipeline\src'
python -m options_pit_pipeline.run_pipeline --data-root C:\dev\QuantOptionsTerminal\research\avwap_oracle\data
python -m pytest research/options_pit_pipeline/tests -v
```

`data_root` se resuelve en este orden: argumento de función/CLI,
`OPTIONS_PIT_DATA_ROOT`, `data/` del worktree, `research/avwap_oracle/data/` del
worktree, ruta local del checkout principal indicada arriba. Un argumento o una
variable explícitos inválidos provocan error; no se sustituyen silenciosamente.
El directorio raíz debe contener `canonical/rth_1D`; se exige además el manifiesto
de universo `config/pilot_universe.json` junto al directorio `data/`.

El calendario NYSE se lee del archivo aprobado
`research/avwap_oracle/src/avwap_oracle/math_core/nyse_calendar.py` del mismo
checkout, sin ejecutar sus adaptadores. Su cobertura es 2020–2028; se rechazan
fechas fuera de ella. Los splits previos a 2020 conservan su fecha efectiva
explícita, sin inventar un calendario histórico para ellos. El paquete está
diseñado para este repositorio: no es una distribución autónoma del calendario.

## Contrato temporal

Las seis tablas tienen `symbol`, `trade_date`, `source_trade_date`,
`available_trade_date`, `effective_trade_date`, `availability_timing`,
`availability_status`, `source_dataset`, `pit_eligible`, `is_quality_eligible`.
Las fechas son civiles ET. El formato OHLCV es
`{time: segundos UTC, open, high, low, close, volume}`; no se mezclan milisegundos
ni se reconstruye un VW diario a partir de los momentos estadísticos de la fuente.

- Cores/summaries usan el día del proveedor y conservan `updated_at_raw` y su
  timestamp UTC en segundos. La evidencia observada es cercana al cierre,
  aproximadamente 14 minutos antes del cierre regular o anticipado.
- GEX usa el cierre Massive del mismo día en su construcción upstream. Se trata
  como EOD; `PRE_OPEX`/`POST_OPEX` no describen el horario del snapshot.
- WHAM conserva `wham_quote_ts_et`, `wham_timing_bucket` (`MORNING_0933` para
  09:33–09:34 ET, `NEAR_CLOSE` para los últimos 20 minutos de la sesión) y
  `hv_as_of`. Horarios desconocidos, JSON inválido, identidad inconsistente,
  campos numéricos inválidos o un `hv.asOf` futuro bloquean su calidad. Los
  timestamps cuya fecha contradice al día fuente se anulan explícitamente y
  quedan señalados en `wham_quality_reason`.
- Para apertura, los snapshots OHLCV/ORATS usan `NEXT_SESSION_OPEN`. Los splits
  usan `EFFECTIVE_SESSION_OPEN`, conservando `safe_to_apply` y sus diagnósticos;
  el pipeline no ajusta precios ni utiliza `historical_adjustment_factor`.
- `source_trade_date`, `available_trade_date` y `effective_trade_date` nunca
  superan 2026-05-27. Las filas EOD del 27/05 se conservan, pero su fecha efectiva
  es nula y su estado es `NEXT_SESSION_BEYOND_PIT_CUTOFF`.

`available_trade_date` describe el día del snapshot observado; **no acredita la
hora original de publicación/recepción ni la ausencia de revisiones históricas**.
Tampoco se certifican identidad histórica de tickers ni ajustes upstream PIT.
`RETROSPECTIVE_QUOTA` se conserva y no se presenta como un security master PIT.

## Extracción WHAM y precios

`payload_json` se decodifica en el builder y no se publica como un objeto opaco.
`contango10d` y `macroShare10d` son Float64; los objetos numéricos se expanden en
columnas escalares: `impliedVsRealized_d5/d10`,
`exMacroCurveR2_line/quadratic`, `hv_d1/d5/d10/d20`,
`iv_d1/d3/d5/d10/d15`, `ivExMacro_d1/d3/d5/d10/d15`,
`today_moveMultiple`, `today_moveMultipleMedian`, `today_restOfDayMovePct`,
`nextSession_impliedMovePct`, `nextSession_moveMultiple` y
`nextSession_moveMultipleMedian`. Son valores del snapshot, incluidas sus
predicciones. `nextSession.date` y los calendarios de eventos futuros del payload
no establecen disponibilidad ni se materializan como fechas de observación.

Los precios internos ORATS se publican exclusivamente como `orats_spot_*` para
diagnóstico o moneyness de su propia superficie. Jamás sustituyen OHLCV. El
`massive_spot` de GEX conserva su nombre y procedencia Massive.

## Tablas, vistas y calidad

Se materializan seis Parquet, con claves únicas y orden `(symbol,
source_trade_date)`: `ohlcv`, `splits`, `orats_cores`, `orats_summaries`,
`orats_gex_opex`, `orats_wham`. El catálogo DuckDB contiene exactamente esas seis
tablas físicas y las vistas `v_pit_ohlcv`, `v_pit_orats_cores`,
`v_pit_orats_summaries`, `v_pit_orats_gex_opex`, `v_pit_orats_wham` y
`v_pit_spy_qqq_panel`. No contiene vistas auxiliares ni tablas de float/inventario.

Las tablas conservan registros pre-corte con calidad no elegible para auditoría;
las vistas PIT los excluyen. GEX exige cobertura `COMPLETE`, spot Massive finito
y positivo, y unidades `DOLLAR_GAMMA_PER_1PCT_MOVE`. Las 38 filas sin cobertura y
las 9 sin spot utilizable quedan bloqueadas. `quality_reason` se conserva: una
advertencia `ZERO_TOTAL_ABS_GEX` no convierte por sí sola un cero real en ausencia
de cobertura. Los valores no calculables de métricas permanecen indefinidos.

El panel conserva `open` y publica high/low/close/volume diarios exclusivamente
con sufijo `t_eod`. Cada variable ORATS tiene variantes `t_eod` y `t_lag1`:
la primera corresponde al snapshot del día (incluido WHAM matutino, identificado
por su bucket); la segunda requiere `effective_trade_date = trade_date` del
panel. El join no usa ASOF ni forward-fill. Un hueco de fuente deja valores
nulos aunque exista un snapshot más antiguo. Para decisiones de apertura deben
usarse las columnas `t_lag1`; las columnas `t_eod` no son información de apertura.

Los 83 snapshots de float quedan descritos únicamente en el reporte como
`pit_eligible=false`. No se materializan. No se fabrican datos BYMA ni historia
ausente. Duplicados de clave o barras canónicas inválidas provocan error.

## Auditoría, sellos y pruebas

Los reportes JSON estricto y Markdown contienen cobertura por cada símbolo,
conteos de holdout separados de calidad, nulos/no finitos, esquema completo del
panel, cuarentena float e inventario de solo lectura para Track 1B de Massive
OI/unusual/reconciled OI y RTH 5m/15m/65m. Los escaneos de ese inventario proyectan
únicamente fechas/disponibilidad y esquemas, no valores de features del holdout.

`input_snapshot_sha256` sella el mapa ordenado de hashes SHA-256 de los archivos
de entrada, inventario, universo, float y calendario. Leer bytes para hash no
evalúa los valores del holdout. `parquet_manifest_sha256` sella el mapa de hashes
de los seis Parquet. `logical_data_sha256` sella esquemas y registros tipados
ordenados, distinguiendo nulos de NaN; también se sella el panel. El sello del
reporte es SHA-256 de JSON canónico ordenado, sin el campo `report_sha256`. No
incluye horarios de ejecución ni rutas de salida. El JSON usa `allow_nan=False`;
NaN/Infinity se convierten a null solo al serializar el reporte.

La referencia independiente usa PyArrow y stdlib, sin importar código del
pipeline. Lee datos reales y obtiene siguientes sesiones del calendario
observado en SPY, sin copiar el algoritmo de festivos. Regeneración offline:

```powershell
python research/options_pit_pipeline/tools/generate_options_pit_reference.py --data-root C:\dev\QuantOptionsTerminal\research\avwap_oracle\data
```

Las pruebas contrastan valores con tolerancia absoluta 1e-9, conteos/hashes
exactos y causalidad mediante truncamiento y perturbación futura de datos reales
(diferencia exacta 0.0). Las mutaciones adversarias pertenecen solo a tests.
Los temporales de pytest quedan bajo `out/test-tmp`; no se escribe caché fuera
del paquete. Parquet y DuckDB están ignorados por `out/.gitignore`.

Para verificar el harness existente sin escribir en su directorio:

```powershell
$env:PYTHONDONTWRITEBYTECODE = '1'
$env:PYTHONPATH = 'C:/dev/wt-options-pit/research/validation_harness/src'
$env:PYTEST_ADDOPTS = '-p no:cacheprovider --basetemp=C:/dev/wt-options-pit/research/options_pit_pipeline/out/test-tmp/harness'
python -m pytest research/validation_harness/tests -v
Remove-Item Env:PYTEST_ADDOPTS
```

En `PYTEST_ADDOPTS` se usan `/`: pytest tokeniza esa variable como argumentos de
shell y las barras invertidas sin comillas internas se interpretan como escapes.
