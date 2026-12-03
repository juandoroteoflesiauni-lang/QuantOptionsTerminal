# F3-9 — DR-1 PIT Foundation — EXPLORATORY

Gobernanza Nivel 3: BLOCKED_EXPLORATORY. implement_authorized=False; used_sealed_holdout=False; is_holdout_consumed=False.

## Procedencia y sellos

- `report_sha256`: `e7c57750a8a7d79c7d7701eccc0334ff9199055e672ff6c96315146f839942f3`
- `manifest_sha256`: `22c1ae762b76c368dae9fc53a6254b44342de0153568451b6a2f4dbdbca3b185`
- `envelope_sha256`: `4a8f13c77997d173d48260fffb41b868b16c7400eb891f8566275051f537749f`
- `data_snapshot_version`: `db93fb50de31b3ead7d2090c1b5990c2f79b4808c67eb93920a6927c0ddc6948`
- `code_git_commit_sha`: `383ac3b7ef08b5e97323ea29ae79b54b15854c60`
- `code_source_sha256`: `d12ecf4311bcf36a7d7d9fc84a58868603fa1a1b5db1652dd01f2608bf30c9c4`

Los hashes son de payload canónico, no del archivo autorreferente completo. Los dominios exactos figuran en JSON y manifiesto.
El commit identifica la base; los archivos nuevos sin commit tienen huellas individuales adicionales.

## Barrera de holdout

Ventana sellada: 2026-05-28 .. 2026-11-24. Máximo admitido: 2026-05-27.
SPY es subconjunto de OHLCV; sus exclusiones no se suman otra vez.

| Fuente | Filas excluidas del holdout | Filas holdout admitidas |
|---|---:|---:|
| ohlcv | 5670 | 0 |
| spy | 126 | 0 |
| splits | 1 | 0 |
| orats | 11777 | 0 |

## Inventario diario PIT

Retrospective 56-symbol quota inventory, not a historical PIT security master; survivorship/selection bias is not eliminated.

US_INDEX is a subset of US_FULL; ADR_DUAL uses the frozen local US_ADR classification (including MELI).

| Universo | Estado | Símbolos | Activos | Deslistados | Filas | Mínimo | Máximo | Cuarentena calidad |
|---|---|---:|---:|---:|---:|---|---|---:|
| US_INDEX | AVAILABLE | 2 | 2 | 0 | 2692 | 2021-01-15 | 2026-05-27 | 0 |
| US_FULL | AVAILABLE | 44 | 33 | 11 | 51949 | 2021-01-15 | 2026-05-27 | 148 |
| ADR_DUAL | AVAILABLE | 12 | 12 | 0 | 15925 | 2021-01-15 | 2026-05-27 | 0 |
| BYMA_LITE | DATA_UNAVAILABLE | 0 | 0 | 0 | 0 | None | None | 0 |

## ORATS disponible para F3-11 / F3-12B

| Conjunto | Archivos | Símbolos PIT | SPY | QQQ | Filas PIT | Mínimo | Máximo | Excluidas holdout |
|---|---:|---:|---|---|---:|---|---|---:|
| cores | 56 | 56 | True | True | 67874 | 2021-01-15 | 2026-05-27 | 5667 |
| summaries | 56 | 56 | True | True | 67788 | 2021-01-15 | 2026-05-27 | 5667 |
| gex_opex | 56 | 56 | True | True | 3330 | 2021-01-19 | 2026-05-18 | 276 |
| wham | 56 | 3 | True | True | 991 | 2023-01-04 | 2026-05-27 | 167 |

### cores

Símbolos PIT: AAPL, AMD, AMZN, ANET, APP, ASML, ATVI, AVGO, BABA, BMA, CERN, CMG, COIN, COST, CRWD, DDOG, DFS, DIA, FRC, GGAL, GOOGL, HES, HOOD, IWM, JPM, LLY, MELI, META, MRO, MSFT, MSTR, NFLX, NU, NVDA, NVO, PAM, PANW, PBR, PLTR, PXD, QQQ, SHOP, SIVB, SNOW, SPLK, SPY, TSLA, TSM, TWTR, UBER, VIST, VMW, VRT, XLF, XLK, YPF

Columnas: `_orats_ref_px_blocked_px_atm_iv`, `_orats_ref_px_blocked_px_cls`, `abs_avg_ern_mv_dec`, `abs_avg_ern_mv_raw`, `c_oi`, `c_volu`, `contango`, `cores_implied_earnings_move_dec`, `days_to_next_ern`, `ex_ern_iv_30d_dec`, `imp_ern_mv_dec`, `iv_30d_dec`, `iv_pctile_1m_pct`, `iv_pctile_1y_pct`, `last_ern`, `next_ern`, `or_hv_5d_dec`, `or_hv_5d_raw`, `or_iv_xern_20d_dec`, `p_oi`, `p_volu`, `slope`, `ticker`, `total_oi`, `trade_date`, `updated_at_raw`

Alineación: {"early_close_local":"13:00:00","effective_availability":"max(session_close - 14 min, observed updated_at_raw)","eod_offset_minutes":-14,"join":"latest available_utc <= symbol bar close (never nearest/future)","publication_limit":"Without updated_at_raw, t-14 is an assumption, not verified publication; historical revisions are not proven absent.","regular_close_local":"16:00:00","timezone":"America/New_York","updated_at_later_than_t_minus_14_rows":9866,"updated_at_observed_rows":67874}

These normalized sets are summaries; gex_opex contains strike aggregates, not the raw option chain.

### summaries

Símbolos PIT: AAPL, AMD, AMZN, ANET, APP, ASML, ATVI, AVGO, BABA, BMA, CERN, CMG, COIN, COST, CRWD, DDOG, DFS, DIA, FRC, GGAL, GOOGL, HES, HOOD, IWM, JPM, LLY, MELI, META, MRO, MSFT, MSTR, NFLX, NU, NVDA, NVO, PAM, PANW, PBR, PLTR, PXD, QQQ, SHOP, SIVB, SNOW, SPLK, SPY, TSLA, TSM, TWTR, UBER, VIST, VMW, VRT, XLF, XLK, YPF

Columnas: `_orats_ref_px_blocked_stock_price`, `contango`, `ex_ern_iv_30d_summary_dec`, `implied_earnings_move_dec`, `implied_move_dec`, `iv_30d_summary_dec`, `r_slp_30`, `r_vol_30`, `risk_free_30`, `skewing`, `ticker`, `trade_date`, `updated_at_raw`

Alineación: {"early_close_local":"13:00:00","effective_availability":"max(session_close - 14 min, observed updated_at_raw)","eod_offset_minutes":-14,"join":"latest available_utc <= symbol bar close (never nearest/future)","publication_limit":"Without updated_at_raw, t-14 is an assumption, not verified publication; historical revisions are not proven absent.","regular_close_local":"16:00:00","timezone":"America/New_York","updated_at_later_than_t_minus_14_rows":9754,"updated_at_observed_rows":67788}

These normalized sets are summaries; gex_opex contains strike aggregates, not the raw option chain.

### gex_opex

Símbolos PIT: AAPL, AMD, AMZN, ANET, APP, ASML, ATVI, AVGO, BABA, BMA, CERN, CMG, COIN, COST, CRWD, DDOG, DFS, DIA, FRC, GGAL, GOOGL, HES, HOOD, IWM, JPM, LLY, MELI, META, MRO, MSFT, MSTR, NFLX, NU, NVDA, NVO, PAM, PANW, PBR, PLTR, PXD, QQQ, SHOP, SIVB, SNOW, SPLK, SPY, TSLA, TSM, TWTR, UBER, VIST, VMW, VRT, XLF, XLK, YPF

Columnas: `abs_gex_raw_total`, `abs_gex_total`, `call_wall_strike`, `contract_multiplier`, `coverage_status`, `dealer_assumption`, `expiring_gex_share`, `gex_unit_status`, `is_quad_witching`, `massive_spot`, `monthly_opex_expir_date`, `monthly_opex_gex_share`, `nearest_expir_date`, `net_gex_raw_gamma_oi`, `put_wall_strike`, `quality_reason`, `sampling_mode`, `strike_rows_processed`, `ticker`, `total_call_oi`, `total_call_vol`, `total_put_oi`, `total_put_vol`, `trade_date`, `zero_gamma_est`, `zero_gamma_reason`

Alineación: {"assumed_eod_rows_without_publication_timestamp":3330,"early_close_local":"13:00:00","effective_availability":"max(session_close - 14 min, observed updated_at_raw)","eod_offset_minutes":-14,"join":"latest available_utc <= symbol bar close (never nearest/future)","publication_limit":"Without updated_at_raw, t-14 is an assumption, not verified publication; historical revisions are not proven absent.","regular_close_local":"16:00:00","timezone":"America/New_York"}

These normalized sets are summaries; gex_opex contains strike aggregates, not the raw option chain.

### wham

Símbolos PIT: IWM, QQQ, SPY

Columnas: `payload_json`, `ticker`, `trade_date`, `wham_status`

Alineación: {"assumed_eod_rows_without_publication_timestamp":991,"early_close_local":"13:00:00","effective_availability":"max(session_close - 14 min, observed updated_at_raw)","eod_offset_minutes":-14,"join":"latest available_utc <= symbol bar close (never nearest/future)","publication_limit":"Without updated_at_raw, t-14 is an assumption, not verified publication; historical revisions are not proven absent.","regular_close_local":"16:00:00","timezone":"America/New_York"}

These normalized sets are summaries; gex_opex contains strike aggregates, not the raw option chain.

## Causalidad y DAG

Kahn: valid=True; errores=0; ciclos=0; dependencias futuras=0.

| Símbolo real | Deslistado | Barras | Cortes | tol | max_abs_diff | Máscara NaN idéntica | Resultado |
|---|---|---:|---:|---:|---:|---|---|
| SPY | False | 1346 | 17 | 0.0 | 0.0 | True | True |
| QQQ | False | 1346 | 17 | 0.0 | 0.0 | True | True |
| NVDA | False | 1346 | 17 | 0.0 | 0.0 | True | True |
| AAPL | False | 1346 | 17 | 0.0 | 0.0 | True | True |
| GGAL | False | 1346 | 17 | 0.0 | 0.0 | True | True |
| MELI | False | 1346 | 17 | 0.0 | 0.0 | True | True |
| XLF | False | 1346 | 17 | 0.0 | 0.0 | True | True |
| YPF | False | 1346 | 17 | 0.0 | 0.0 | True | True |
| SIVB | True | 540 | 11 | 0.0 | 0.0 | True | True |
| TWTR | True | 450 | 9 | 0.0 | 0.0 | True | True |
| ATVI | True | 690 | 11 | 0.0 | 0.0 | True | True |

Se truncan las tres líneas temporales y se perturba conjuntamente todo el futuro posterior al corte. Se comprueban también máscaras NaN y conteos finitos por feature.

## Convenciones y limitaciones

```json
{
  "ATR14": {
    "TR_0": "H_0-L_0",
    "TR_t": "max(H_t-L_t, abs(H_t-C_t-1), abs(L_t-C_t-1))",
    "method": "Wilder",
    "period": 14,
    "recursion": "ATR_t=(13*ATR_t-1+TR_t)/14",
    "seed": "SMA(TR[0:14]) at index 13"
  },
  "AVWAP": {
    "anchor": "CALENDAR_YEAR_START_YTD",
    "daily_proxy_limit": "HLC3 daily-volume proxy, not transaction VWAP or canonical monthly intraday AVWAP",
    "first_incomplete_year": "NaN until next calendar year; caller must supply the full YTD prefix before slicing",
    "price": "HLC3",
    "reset": "date.year changes; never arbitrary file-window start",
    "zero_volume": "carry-forward if cumulative volume>0; otherwise NaN; no division by zero"
  },
  "RV_CC": {
    "annualization_factor": 1.0,
    "ddof": 0,
    "formula": "sqrt(sum(log(C_t/C_t-1)^2)/W)",
    "moment": "uncentered_second_moment",
    "subtract_mean": false,
    "windows": [
      5,
      10,
      20
    ]
  },
  "alignment": {
    "ORATS_IV30": "cores.iv_30d_dec only; no numeric fallback for missing/nonfinite IV",
    "ORATS_availability": "max(session_close - 14 min, observed updated_at_raw); assumptions disclosed if absent",
    "SPY": "latest source bar available_utc <= emit_time",
    "bar_time": "UTC opening seconds",
    "emit_time": "closed daily bar close UTC seconds"
  },
  "float_snapshots": {
    "forbidden_as_causal_features": [
      "F3-10",
      "F3-11",
      "F3-12",
      "F3-13",
      "F3-14"
    ],
    "pit_eligible": false,
    "status": "QUARANTINED"
  }
}
```

First observed year lacks an accredited calendar-year start; NaN throughout that year, never a file-window anchor.

Float en cuarentena: {"forbidden_in":["F3-10","F3-11","F3-12","F3-13","F3-14"],"is_point_in_time_false_rows":83,"pit_eligible":false,"reason":"CURRENT_SNAPSHOT_ONLY; is_point_in_time=False cannot establish causal availability","rows_admitted_as_features":0,"rows_on_disk":83,"status":"QUARANTINED"}

El DAG reserva FVG, sweep, HVN/LVN y walls sin implementarlos. No se estiman HAR, KDE, placebos ni eficacia predictiva.
Se rechazan fechas futuras explícitas. El conteo/hash de filas selladas no ejecuta features ni evalúa el holdout.

## Registro DR-7 y formato

{"backend":"duckdb","is_holdout_consumed":false,"persistence":"in-memory; exact-artifact scope forbids extra DB","trial":{"error_message":"BLOCKED_EXPLORATORY_NO_IMPLEMENT_AUTHORIZATION","experiment_id":"dr1_f3_9_pit_foundation_exploratory","holdout_key":"US_FULL_US_INDEX_ADR_DUAL_BYMA_LITE|2026-05-28..2026-11-24","manifest_sha256":"22c1ae762b76c368dae9fc53a6254b44342de0153568451b6a2f4dbdbca3b185","phase":"EXPLORATORY","recorded_at_utc":"2026-12-03T22:42:47.705665+00:00","report_sha256":"4941a29550379342cc409d5c769c3eeb3030f066c5e360cbfcf0fafa4c20e08c","status":"BLOCKED","trial_id":"dr1_f3_9_pit_foundation_exploratory:foundation:0001","used_sealed_holdout":false},"trials_recorded":1}

JSON estricto: allow_nan=False. Ausencia de secretos: verificada sobre claves y valores públicos.

## Verificaciones finales — salidas literales completas

Los comandos Python y Git se ejecutaron en C:/dev/QuantOptionsTerminal. Se fijaron PYTHONDONTWRITEBYTECODE=1 y, para pytest, PYTEST_ADDOPTS='-p no:cacheprovider', para conservar los árboles protegidos.

Los tests existentes de npm escriben .cache/ y regeneran fixtures. Por eso npm run verify se ejecutó en una réplica temporal dentro de research/structural_context/.verify-workspace, después eliminada. Se verificaron por SHA-256 11.409 archivos copiados incluyendo dependencias (mapping e5048007eb472c05e236420a79496733cf6c37e9fd24e844ecd56703cbd4051f), más los cinco archivos raíz de configuración; se completó con los 807 archivos versionados actuales del repositorio (mapping a6e091e45f99d1d68062318f10d1baf3f3ac46b483bede5d66a727ad3e74e222), conservando también el fixture y los cambios previos sin versionar necesarios para las pruebas. No se instalaron paquetes ni se modificaron tests existentes.

Entorno de la ejecución final de npm: npm_config_offline=true, NO_COLOR=1, PYTHONDONTWRITEBYTECODE=1, npm_config_cache dentro de la réplica, VITEST_MAX_FORKS=4, VITEST_MIN_FORKS=1, VITEST_MAX_THREADS=4 y VITEST_MIN_THREADS=1. El comando siguió siendo npm run verify y el timeout de tests siguió siendo 15000 ms. Resultado final: 121 archivos y 1729 tests aprobados.

Las modificaciones tracked y los demás archivos sin seguimiento que aparecen en git status/diff ya existían antes de F3-9; la única entrada nueva es research/structural_context/. git diff --stat no incluye los nueve archivos nuevos sin staging. No se ejecutaron git commit ni git tag.

Este apéndice operativo contiene evidencia posterior y no integra el payload JSON canónico sellado. Los sellos de la fundación permanecen reproducibles; los tiempos de las verificaciones son sus salidas reales.

### 1. python -m pytest research/structural_context/tests -v

Código de salida: 0

```text
============================= test session starts =============================
platform win32 -- Python 3.12.7, pytest-8.3.3, pluggy-1.6.0 -- C:\Users\flesi\AppData\Local\Programs\Python\Python312\python.exe
rootdir: C:\dev\QuantOptionsTerminal\research\structural_context
configfile: pyproject.toml
plugins: anyio-4.13.0, asyncio-1.3.0, cov-5.0.0
asyncio: mode=Mode.STRICT, debug=False, asyncio_default_fixture_loop_scope=function, asyncio_default_test_loop_scope=function
collecting ... collected 10 items

research\structural_context\tests\test_f3_9_pit_foundation.py::test_f3_9_manifest_20_fields_governance_and_tamper_detection PASSED [ 10%]
research\structural_context\tests\test_f3_9_pit_foundation.py::test_sealed_holdout_barrier_zero_rows_and_breach_rejection PASSED [ 20%]
research\structural_context\tests\test_f3_9_pit_foundation.py::test_universe_inventory_and_byma_lite_data_unavailable_without_fabrication PASSED [ 30%]
research\structural_context\tests\test_f3_9_pit_foundation.py::test_orats_pit_inventory_and_holdout_exclusion PASSED [ 40%]
research\structural_context\tests\test_f3_9_pit_foundation.py::test_dr1_feature_dag_kahn_valid_and_cycle_rejection PASSED [ 50%]
research\structural_context\tests\test_f3_9_pit_foundation.py::test_joint_symbol_spy_orats_causal_truncation_exact_zero_real_symbols PASSED [ 60%]
research\structural_context\tests\test_f3_9_pit_foundation.py::test_plus_one_bar_leak_canary_fails_deterministically PASSED [ 70%]
research\structural_context\tests\test_f3_9_pit_foundation.py::test_deterministic_reproducibility_and_strict_json_on_disk_report PASSED [ 80%]
research\structural_context\tests\test_f3_9_pit_foundation.py::test_baselines_against_independent_decimal_closed_form_real_symbols PASSED [ 90%]
research\structural_context\tests\test_f3_9_pit_foundation.py::test_ytd_calendar_resets_zero_volume_and_asof_no_future_fallback PASSED [100%]

============================= 10 passed in 34.90s =============================
```

### 2. python -m pytest research/validation_harness/tests -v

Código de salida: 0

```text
C:\Users\flesi\AppData\Local\Programs\Python\Python312\Lib\site-packages\pytest_asyncio\plugin.py:247: PytestDeprecationWarning: The configuration option "asyncio_default_fixture_loop_scope" is unset.
The event loop scope for asynchronous fixtures will default to the fixture caching scope. Future versions of pytest-asyncio will default the loop scope for asynchronous fixtures to function scope. Set the default fixture loop scope explicitly in order to avoid unexpected behavior in the future. Valid fixture loop scopes are: "function", "class", "module", "package", "session"

  warnings.warn(PytestDeprecationWarning(_DEFAULT_FIXTURE_LOOP_SCOPE_UNSET))
============================= test session starts =============================
platform win32 -- Python 3.12.7, pytest-8.3.3, pluggy-1.6.0 -- C:\Users\flesi\AppData\Local\Programs\Python\Python312\python.exe
rootdir: C:\dev\QuantOptionsTerminal\research\validation_harness
configfile: pyproject.toml
plugins: anyio-4.13.0, asyncio-1.3.0, cov-5.0.0
asyncio: mode=Mode.STRICT, debug=False, asyncio_default_fixture_loop_scope=None, asyncio_default_test_loop_scope=function
collecting ... collected 7 items

research\validation_harness\tests\test_validation_harness.py::test_manifest_20_fields_sha_tamper_and_registry_single_shot_holdout PASSED [ 14%]
research\validation_harness\tests\test_validation_harness.py::test_kahn_feature_dag_8_families_and_effective_rank_diagnostics PASSED [ 28%]
research\validation_harness\tests\test_validation_harness.py::test_pit_invariants_holdout_barrier_and_causal_truncation_replay PASSED [ 42%]
research\validation_harness\tests\test_validation_harness.py::test_nested_walkforward_dynamic_purging_t_plus_25_cpcv_and_pbo PASSED [ 57%]
research\validation_harness\tests\test_validation_harness.py::test_union_coverage_matched_zone_placebos_inconclusive_and_circular_shift PASSED [ 71%]
research\validation_harness\tests\test_validation_harness.py::test_inference_romano_wolf_spa_mcs_clark_west_fdr_power_and_cusum PASSED [ 85%]
research\validation_harness\tests\test_validation_harness.py::test_metrics_murphy_identity_qlike_selective_abstention_and_decision_gate PASSED [100%]

============================== 7 passed in 2.51s ==============================
```

### 3. python -m pytest research/directional_swing/tests -v

Código de salida: 0

```text
============================= test session starts =============================
platform win32 -- Python 3.12.7, pytest-8.3.3, pluggy-1.6.0 -- C:\Users\flesi\AppData\Local\Programs\Python\Python312\python.exe
rootdir: C:\dev\QuantOptionsTerminal\research\directional_swing
configfile: pyproject.toml
plugins: anyio-4.13.0, asyncio-1.3.0, cov-5.0.0
asyncio: mode=Mode.STRICT, debug=False, asyncio_default_fixture_loop_scope=function, asyncio_default_test_loop_scope=function
collecting ... collected 22 items

research\directional_swing\tests\test_directional_validation_pipeline.py::test_scenario_1_pure_noise_rejects_candidate PASSED [  4%]
research\directional_swing\tests\test_directional_validation_pipeline.py::test_scenario_2_planted_causal_signal_us_full_h5_passes_truncation_purging_and_inference PASSED [  9%]
research\directional_swing\tests\test_directional_validation_pipeline.py::test_scenario_3_byma_lite_h15_underpowered_blocks_false_positive PASSED [ 13%]
research\directional_swing\tests\test_directional_validation_pipeline.py::test_plus_one_bar_leak_and_wrong_owner_engine_fail_deterministically PASSED [ 18%]
research\directional_swing\tests\test_directional_validation_pipeline.py::test_python_mirror_engine_matches_reference_fixture PASSED [ 22%]
research\directional_swing\tests\test_empirical_runner.py::test_preregistered_manifest_schema_owner_phase_and_tamper_detection PASSED [ 27%]
research\directional_swing\tests\test_empirical_runner.py::test_enforce_holdout_barrier_excludes_all_holdout_bars_and_blocks_breaches PASSED [ 31%]
research\directional_swing\tests\test_empirical_runner.py::test_deterministic_reproducibility_and_strict_json_on_real_subset PASSED [ 36%]
research\directional_swing\tests\test_empirical_runner.py::test_missing_universe_on_disk_reports_data_unavailable_without_fabrication PASSED [ 40%]
research\directional_swing\tests\test_empirical_runner.py::test_experiment_registry_blocks_second_shot_on_sealed_holdout PASSED [ 45%]
research\directional_swing\tests\test_empirical_runner.py::test_real_empirical_report_on_disk_integrity_murphy_pvals_and_no_secrets PASSED [ 50%]
research\directional_swing\tests\test_v2_exploratory.py::test_exploratory_manifest_schema_dual_seals_and_tamper_detection PASSED [ 54%]
research\directional_swing\tests\test_v2_exploratory.py::test_sealed_holdout_barrier_zero_rows_and_breach_rejection PASSED [ 59%]
research\directional_swing\tests\test_v2_exploratory.py::test_feature_dag_valid_and_package_exports PASSED [ 63%]
research\directional_swing\tests\test_v2_exploratory.py::test_joint_symbol_spy_causal_truncation_exact_zero_real_symbols PASSED [ 68%]
research\directional_swing\tests\test_v2_exploratory.py::test_independent_feature_beta_target_reference_and_leak_detection PASSED [ 72%]
research\directional_swing\tests\test_v2_exploratory.py::test_all_16_cells_zero_label_overlap_embargo_and_byma_unavailable PASSED [ 77%]
research\directional_swing\tests\test_v2_exploratory.py::test_orthogonalizer_strictly_train_only_cross_block_zero_and_effective_rank_gain PASSED [ 81%]
research\directional_swing\tests\test_v2_exploratory.py::test_calibrators_baselines_no_leakage_and_exact_murphy_identity PASSED [ 86%]
research\directional_swing\tests\test_v2_exploratory.py::test_calibrator_synthetic_shrinkage_pava_ties_and_no_test_leakage PASSED [ 90%]
research\directional_swing\tests\test_v2_exploratory.py::test_deterministic_reproducibility_on_real_subset PASSED [ 95%]
research\directional_swing\tests\test_v2_exploratory.py::test_on_disk_v2_exploratory_report_integrity_multiplicity_and_power PASSED [100%]

======================== 22 passed in 97.06s (0:01:37) ========================
```

### 4. python research/empirical_audit/check_full56.py -v

Código de salida: 0

```text
test_local_inputs (__main__.Full56Audit.test_local_inputs) ... ok
test_reported_probabilities (__main__.Full56Audit.test_reported_probabilities) ... ok
test_universe (__main__.Full56Audit.test_universe) ... ok

----------------------------------------------------------------------
Ran 3 tests in 0.301s

OK
```

### 5. git status --short y git diff --stat

Código de salida: 0

```text
 M AGENTS.md
 M tests/liveAdaptersIntegrity.test.ts
 M tools/liveFeedDiagnosticProbe.ts
?? .agents/
?? .cache/
?? AGENTS.md.bak
?? fixtures/probe_byma_selection_reference.json
?? research/empirical_audit/probe_schemas.py
?? research/empirical_audit/probe_schemas_output.txt
?? research/structural_context/
?? skills-lock.json
?? tools/gen_probe_byma_selection_fixture.py
warning: in the working copy of 'tests/liveAdaptersIntegrity.test.ts', LF will be replaced by CRLF the next time Git touches it
warning: in the working copy of 'tools/liveFeedDiagnosticProbe.ts', LF will be replaced by CRLF the next time Git touches it
 AGENTS.md                           |   5 +
 tests/liveAdaptersIntegrity.test.ts | 151 ++++++++++++++++++
 tools/liveFeedDiagnosticProbe.ts    | 297 +++++++++++++++++++++++++++---------
 3 files changed, 384 insertions(+), 69 deletions(-)
```

### 6. npm run verify — ejecución final con cuatro procesos paralelos

Código de salida: 0

```text

> quant-options-terminal@0.1.0 verify
> npm run typecheck && npm run lint && npm run test


> quant-options-terminal@0.1.0 typecheck
> tsc --noEmit


> quant-options-terminal@0.1.0 lint
> eslint .


> quant-options-terminal@0.1.0 test
> vitest run --testTimeout=15000


 RUN  v3.2.7 C:/dev/QuantOptionsTerminal/research/structural_context/.verify-workspace

 ✓ tests/f24ValidationHarnessParity.test.ts (12 tests) 3505ms
   ✓ F2-4 · Regeneración Determinista Byte-a-Byte del Fixture de Paridad validation_harness > regenera fixtures/dr7_validation_harness_parity_reference.json idéntico byte-a-byte con allow_nan=False  3456ms
 ✓ tests/pieza0BMassiveHistoricalIntegrity.test.ts (23 tests) 10433ms
   ✓ Pieza 0B — independent calendar, policies and weighted moments > conserves OHLCV, provenance, PV/V/P2V at all buckets including early final partial hour  1565ms
   ✓ Pieza 0B — HTTP pools, pagination, cache and clean FMP fallback > recalculates native FMP floor after partial Massive failure, and direct FMP uses the same policy  979ms
   ✓ Pieza 0B — HTTP pools, pagination, cache and clean FMP fallback > exhausts only authorized stocks slots before FMP, reports insufficient history explicitly  770ms
   ✓ Pieza 0B — HTTP pools, pagination, cache and clean FMP fallback > continues saturated base pages without next_url, and rejects unsafe pagination atomically  1435ms
   ✓ Pieza 0B — HTTP pools, pagination, cache and clean FMP fallback > caches FMP histories independently, incrementally refreshes, and cancels native FMP HTTP  2053ms
   ✓ Pieza 0B — HTTP pools, pagination, cache and clean FMP fallback > transports canonical provenance and compact moments through MarketRuntime without non-finite JSON  347ms
   ✓ Pieza 0B — HTTP pools, pagination, cache and clean FMP fallback > bounds retained observations across symbols and separates sessions and provider identities  746ms
 ✓ tests/argentinaServer.test.ts (15 tests) 8595ms
   ✓ Argentina server math, BYMA options, /api/ar/* routes & US options upgrades > serves all /api/ar/* HTTP endpoints cleanly from offline Data912 + OpenBYMA + BCRA + ArgentinaDatos mocks  561ms
   ✓ Argentina server math, BYMA options, /api/ar/* routes & US options upgrades > activates 24/7 EOD_CIERRE fallback on empty live feeds, expands 20/14/13 universe & wires Piezas 15-18 engines (Pieza 19)  2022ms
   ✓ Universo EE.UU. (~73 acciones), 6 paneles analíticos AR/US y Radar CEDEARs/ADRs > loads expanded ~73-stock US universe across 8 sectors via Massive snapshot + 1D bars with SPY beta and 40D analytics  499ms
   ✓ Universo EE.UU. (~73 acciones), 6 paneles analíticos AR/US y Radar CEDEARs/ADRs > enriches Monitoreo Acciones AR 6 panels and CEDEARs/ADRs with Vol. Relativo, VI 30d (OPRA/RV30), Desfase ARS vs. CCL & honest null degradation  1008ms
   ✓ Cascada MEP/CCL/Canje, Curva Tasas + SPY EOD_CLOSE_REF, Batch 73 US y Analítica 260D > comparte cascada MEP, CCL Mediano y Canje entre /api/ar/overview y /api/ar/macro (Data912 -> AL30/GD30 EOD -> ArgentinaDatos)  620ms
   ✓ Cascada MEP/CCL/Canje, Curva Tasas + SPY EOD_CLOSE_REF, Batch 73 US y Analítica 260D > resuelve NY Fed SOFR + FRED UST 2Y/10Y + I:SKEW 1D + OPRA SPY EOD_CLOSE_REF en fin de semana  348ms
   ✓ Cascada MEP/CCL/Canje, Curva Tasas + SPY EOD_CLOSE_REF, Batch 73 US y Analítica 260D > sirve /api/us/panel-analytics y /api/ar/monitoring?panel=acciones con batch 73 US, fallback 1D, tradedVolumeUsd y series 260D/40R/60R  2810ms
 ✓ tests/optionsPieza50_1Fixes.test.ts (7 tests) 11871ms
   ✓ Pieza 50.1 — Fixes US/OPRA: vencimientos, escalera EOD, spot alineado y var% (referencia Python <= 1e-9) > 6. Integración offline: multi-vencimiento, ?expiration=, spot alineado y var% (MarketRuntime) > carga los vencimientos curados (no solo los 2 primeros) y ?expiration= devuelve el pedido  11834ms
stdout | tests/f37Dr1VolatilityContextIntegration.test.ts > Pieza F3-7 · Contexto de Volatilidad DR-1 Nivel 1 (Paridad Python, Gobernanza, HTTP Offline, SSR UI y Perf-3) > 1. Paridad <= 1e-9 contra oráculo independiente Python stdlib en los 9 casos + determinismo byte-a-byte no mutante en os.tmpdir()
[F3-7 Python Oracle Parity] totalScalars=585 globalMaxAbsDiff=2.931e-14 nanMaskChecked=90
  - case_1_us_full_valid_rich_iv|status=VALID|vrp=VALID/RICH_IV|scalars=75|maxAbsDiff=6.439e-15
  - case_2_us_index_low_vol_valid_fair_iv|status=VALID|vrp=VALID/FAIR_IV|scalars=75|maxAbsDiff=2.931e-14
  - case_3_us_full_ma_iv_absolute_floor_collapse|status=BLOCKED_IV_COLLAPSE|vrp=BLOCKED_IV_COLLAPSE/UNKNOWN|scalars=71|maxAbsDiff=6.661e-16
  - case_4_us_full_ma_iv_ratio_collapse|status=BLOCKED_IV_COLLAPSE|vrp=BLOCKED_IV_COLLAPSE/UNKNOWN|scalars=71|maxAbsDiff=7.938e-15
  - case_5_us_full_stale_orats_iv30|status=DEGRADED|vrp=ABSTAIN/UNKNOWN|scalars=71|maxAbsDiff=5.551e-17
  - case_6_us_full_missing_orats_iv30|status=DEGRADED|vrp=ABSTAIN/UNKNOWN|scalars=65|maxAbsDiff=1.971e-15
  - case_7_adr_dual_valid|status=VALID|vrp=VALID/CHEAP_IV|scalars=75|maxAbsDiff=3.886e-16
  - case_8_byma_lite_degraded_time_scaled|status=DEGRADED|vrp=NOT_SUPPORTED/UNKNOWN|scalars=63|maxAbsDiff=5.551e-17
  - case_9_byma_lite_abstain_and_short_history|status=ABSTAIN|vrp=NOT_SUPPORTED/UNKNOWN|scalars=19|maxAbsDiff=0.000e+0

 ✓ tests/f32GgalPreTradeSizingOverlay.test.ts (4 tests) 3651ms
   ✓ Pieza F3-2 · Overlay Determinista de Sizing y Estrés de Margen en GGAL Specialist > 1. Paridad <= 1e-9 contra fixtures/ggal_pretrade_sizing_reference.json (9 casos), NaN en memoria, inmutabilidad y determinismo byte-a-byte  1869ms
   ✓ Pieza F3-2 · Overlay Determinista de Sizing y Estrés de Margen en GGAL Specialist > 3. Integración HTTP 100 % offline en GET /api/ar/ggal-specialist/margin-risk y GET /api/ar/ggal-specialist/overview (LIVE L2, STALE_DATA_LOCK, MISSING_AFORO y EOD_CIERRE)  1521ms
 ✓ tests/f37Dr1VolatilityContextIntegration.test.ts (4 tests) 5414ms
   ✓ Pieza F3-7 · Contexto de Volatilidad DR-1 Nivel 1 (Paridad Python, Gobernanza, HTTP Offline, SSR UI y Perf-3) > 1. Paridad <= 1e-9 contra oráculo independiente Python stdlib en los 9 casos + determinismo byte-a-byte no mutante en os.tmpdir()  3152ms
   ✓ Pieza F3-7 · Contexto de Volatilidad DR-1 Nivel 1 (Paridad Python, Gobernanza, HTTP Offline, SSR UI y Perf-3) > 2. Auditoría estática y runtime de gobernanza Nivel 1 (CONTEXT_ONLY_LEVEL_1, cero tokens prohibidos, F3-4 intacto)  565ms
   ✓ Pieza F3-7 · Contexto de Volatilidad DR-1 Nivel 1 (Paridad Python, Gobernanza, HTTP Offline, SSR UI y Perf-3) > 3. Integración HTTP 100 % offline en GET /api/snapshot (US con ORATS, sin ORATS y OPA/M&A IV collapse) y GET /api/ar/stock (BYMA_LITE DEGRADED, ABSTAIN, GGAL, historial corto y EOD_CIERRE)  1466ms
 ✓ tests/ggalSpecialistServer.test.ts (8 tests) 7386ms
   ✓ GGAL Specialist Backend Integration (Pieza 21) > sirve los 7 endpoints HTTP LIVE con cálculos puros reales, ingesta Anexo B IAMC y grabador 20s sin NaN ni fugas  1754ms
   ✓ GGAL Specialist Backend Integration (Pieza 21) > opera 24/7 en modo explícito EOD_CIERRE los fines de semana sin STALE_DATA_LOCK ni mocks  492ms
   ✓ GGAL Specialist Backend Integration (Pieza 21) > dispara STALE_DATA_LOCK cuando los feeds en vivo superan la tolerancia, rechaza métodos 405 y oculta secretos  524ms
   ✓ GGAL Specialist Backend Integration (Pieza 21) > resuelve CER dinámico BCRA, suprime 502 BYMA en cierre y habilita proxy Structure + StrategySelector default 0  1073ms
   ✓ GGAL Specialist Backend Integration (Pieza 21) > unwraps nested BCRA v4.0 detalle CER, extrapola alas OPRA z<-1/z>+1 en VIOLATION_BYMA_COMPRESSED y calcula flujo EOD rueda previa  1683ms
   ✓ GGAL Specialist Backend Integration (Pieza 21) > sirve dual-chart con SWR 15s, cold start no bloqueante y revalidación single-flight  1287ms
 ✓ tests/primaryBmbServer.test.ts (7 tests) 2326ms
   ✓ Primary ROFEX / BMB HomeBroker Connectors & Pure Math Parity > degrada explícitamente BMB Bridge y herramientas Python cuando falta pyhomebroker o BMB_PASSWORD, y usa curva BMB cuando está READY  2237ms
 ✓ tests/bymaRatesAndAmericanPricingIntegrity.test.ts (17 tests) 4732ms
   ✓ P0-2 · Grupo F — Reproducibilidad determinista e independencia del oráculo Python > regenera fixtures/byma_rates_pricing_reference.json byte a byte idéntico sin NaN/Infinity ni dependencias TypeScript  4384ms
 ✓ tests/optionsPieza50_2AllExpiries.test.ts (8 tests) 23697ms
   ✓ Pieza 50.2 — Catálogo 100 % de vencimientos US/OPRA con anclas y caché TTL 12 min > expone 32 vencimientos (0DTE→LEAPS 746 DTE) con 6 anclas loaded:true y sirve el catálogo desde caché  5295ms
   ✓ Pieza 50.2 — Carga on-demand por vencimiento (`/api/options/expiry`) > carga LEAPS 2028-01-21 sin recalcular barras/MTF/macro, cachea 15s y acota Tradier a esa fecha  5351ms
   ✓ Pieza 50.2 — Tope estricto de 1.000 suscripciones WS con evicción LRU > navega 30 vencimientos (30×40 contratos) sin superar 1.000 y suscribe los 40 ATM del activo  12933ms
 ✓ tests/restHistoricalWindow.test.ts (20 tests) 5084ms
   ✓ Pieza 50.5 — Runtime REST: intradía RTH/extendido y paginación FMP > 5m extendido usa el paginador FMP dentro del rango planificado y conserva Pre/After  740ms
   ✓ Pieza 50.5 — Runtime REST: intradía RTH/extendido y paginación FMP > 5m RTH no pide `extended=true`, filtra RTH y la ventana escala por densidad (30 vs 18 días)  1050ms
   ✓ Pieza 50.5 — Runtime REST: intradía RTH/extendido y paginación FMP > 1h RTH usa 7 ventanas por sesión y 1h extendido 16, manteniendo el rango suficiente  514ms
   ✓ Pieza 50.5 — Runtime REST: intradía RTH/extendido y paginación FMP > ordena y deduplica la combinación de ventanas solapadas del paginador FMP  592ms
   ✓ Pieza 50.5 — Runtime REST: intradía RTH/extendido y paginación FMP > ante 5xx stable cae a legacy sin rango y el merge acota al rango planificado  639ms
 ✓ tests/f25Dr7ConfluenceIntegration.test.ts (6 tests) 3474ms
   ✓ F2-5 · Integración HTTP 100 % Offline en los 3 Endpoints Productivos (US, BYMA/AR y GGAL Specialist) > sirve dr7Confluence aditivo y JSON-safe en GET /api/snapshot, GET /api/ar/stock (GGAL + BYMA_LITE) y GET /api/ar/ggal-specialist/overview (LIVE y STALE_DATA_LOCK)  2430ms
   ✓ F2-5 · Reproducibilidad Determinista Byte-a-Byte e Independencia del Oráculo Python stdlib > regenera fixtures/dr7_confluence_bridge_reference.json byte-a-byte idéntico usando solo Python stdlib y allow_nan=False  980ms
 ✓ tests/f31DirectionalSwingCore.test.ts (5 tests) 2420ms
   ✓ Pieza F3-1 — Motor Direccional Swing Causal (DR-3, 2–15 sesiones) > regenera fixtures/directional_swing_reference.json de forma determinista byte-a-byte con python  2068ms
 ✓ tests/perf3BundleCodeSplittingStartup.test.ts (7 tests) 3420ms
   ✓ Perf-3 · Code-Splitting, Arranque Inicial y Reconexión Worker > Bloque 2: fronteras dinámicas AST sin imports estáticos regresivos ni ciclos indirectos  517ms
   ✓ Perf-3 · Code-Splitting, Arranque Inicial y Reconexión Worker > Bloque 4: cero efectos secundarios financieros al importar módulos diferidos e identidad singleton única  2709ms
 ✓ tests/piezaQ3Q4UsStyleSurfaceIntegrity.test.ts (17 tests) 3825ms
   ✓ Pieza P1 Q4 — Superficies sin cotizaciones fabricadas y controles de arbitraje fail-closed > Q4-4: fin de semana EOD (sábado weekday=6 y domingo weekday=7) usa EOD_CLOSE_REF con bid/ask null y spreadRatio null  364ms
   ✓ Pieza P1 Q4 — Superficies sin cotizaciones fabricadas y controles de arbitraje fail-closed > Q4-5: cadena RTH con solo 2 o 3 strikes con BBO válido rechaza superficie sin inventar puntas  352ms
   ✓ Pieza P1 Q4 — Superficies sin cotizaciones fabricadas y controles de arbitraje fail-closed > Q4-10: propagación HTTP /api/snapshot, /api/options/expiry, mapUsSnapshotToArOptions y GgalSpecialistRuntime  2092ms
 ✓ tests/serverRuntime.test.ts (8 tests) 4431ms
   ✓ serverRuntime — cache, ET TTL, redaction & HTTP/WS integration (offline) > serves /api/health, /api/snapshot, /api/bars, /api/unusual cleanly without NaN or secrets  2074ms
   ✓ serverRuntime — cache, ET TTL, redaction & HTTP/WS integration (offline) > computes Piezas 15-18 terminalEngines, supports EOD_CIERRE when closed, warmup() & /api/health warmupStatus (Pieza 19)  1718ms
   ✓ serverRuntime — cache, ET TTL, redaction & HTTP/WS integration (offline) > serializes NaN callVolume/putVolume in exposureSummary.byStrike as null without crashing snapshot  335ms
stdout | tests/f27PreTradeGuardrailIntegration.test.ts > Pieza F2-7 · Guardrail Pre-Trade L2 (WTB), CCL LOO y Compuerta BYMA_LITE > 1. Paridad <= 1e-9 contra fixtures/pretrade_guardrail_reference.json en los 9 casos + determinismo byte-a-byte con python
[F2-7 PreTrade Fixture Report] scalars=318 wtbMaxDiff=0.000e+0 cclMaxDiff=0.000e+0 gateMaxDiff=3.553e-14

 ✓ tests/movingAveragePresetsVwmaMtf.test.ts (32 tests) 3810ms
   ✓ S1-8 independent Decimal oracle and fixed immutable VWMA ring > 'usd': every EMA/SMA/VWMA window agrees within absolute 1e-9  694ms
   ✓ S1-8 independent Decimal oracle and fixed immutable VWMA ring > 'ars': every EMA/SMA/VWMA window agrees within absolute 1e-9  625ms
   ✓ S1-8 independent Decimal oracle and fixed immutable VWMA ring > 'constant': every EMA/SMA/VWMA window agrees within absolute 1e-9  476ms
   ✓ S1-8 independent Decimal oracle and fixed immutable VWMA ring > 'invalid': every EMA/SMA/VWMA window agrees within absolute 1e-9  454ms
 ✓ tests/webOptionsEngineUnification.test.ts (7 tests) 1651ms
   ✓ Pieza P1-5 — Unificación del Motor Web de Opciones y Transparencia de Paridad US > regenera el fixture del oráculo Python de forma determinista byte a byte  974ms
   ✓ Pieza P1-5 — Unificación del Motor Web de Opciones y Transparencia de Paridad US > expone forwardSource, dividendYieldSource, null en impliedDividendYield degradado y parityModelLimitation en MarketRuntime  631ms
 ✓ tests/f27PreTradeGuardrailIntegration.test.ts (4 tests) 2649ms
   ✓ Pieza F2-7 · Guardrail Pre-Trade L2 (WTB), CCL LOO y Compuerta BYMA_LITE > 1. Paridad <= 1e-9 contra fixtures/pretrade_guardrail_reference.json en los 9 casos + determinismo byte-a-byte con python  1027ms
   ✓ Pieza F2-7 · Guardrail Pre-Trade L2 (WTB), CCL LOO y Compuerta BYMA_LITE > 3. Integración HTTP 100 % offline en GET /api/ar/stock (GGAL, ALUA BYMA_LITE, Data912 L1) y GET /api/ar/ggal-specialist/overview (LIVE L2 + STALE_DATA_LOCK + EOD_CIERRE)  1430ms
 ✓ tests/avwapIassConfluenceIntegrity.test.ts (15 tests) 1191ms
   ✓ P0-3 — AVWAP Integrity: sigmaHybrid propagation, prior-free IASS, Manski bounds & Confluence denominators > Grupo F — Reproducibilidad e Independencia del Oráculo Python > F1: regenera byte-a-byte el fixture JSON estándar (allow_nan=False) sin importar código TypeScript  1040ms
 ✓ tests/avwapCanonicalMultitemporal.test.ts (15 tests) 3788ms
   ✓ S1-4 — Decimal oracle, stable states and every equivalent close > 'november_early_close_ARS': all 1m/5m/15m/1H central/band closes match independently  602ms
   ✓ S1-4 — backend DTO, existing prefix cache and honest AR degradation > bounds symbol generations and expires the closed prefix independently of tail refreshes  1638ms
   ✓ S1-4 — backend DTO, existing prefix cache and honest AR degradation > shares the canonical prefix across 1m/5m/15m/1H and rebuilds after an observed OHLC split revision  433ms
   ✓ S1-4 — backend DTO, existing prefix cache and honest AR degradation > live state size and work remain independent of historical buffer length  330ms
 ✓ tests/pitCalendarRatiosAndPersistence.test.ts (15 tests) 2514ms
   ✓ Pieza P1-4 — Calendarios causales, ratios PIT y persistencia histórica > 26.3 Resolución PIT de ratios ADR/CEDEAR e integración sin fallback estático > ArgentinaMarketRuntime resuelve ratios históricos por asOfUtcSec y anula CCL cuando el ratio no está cubierto  427ms
   ✓ Pieza P1-4 — Calendarios causales, ratios PIT y persistencia histórica > 26.4 Persistencia Anexo B IAMC multi-día, hidratación tras reinicio y causalidad PIT > ejecuta la secuencia completa de 9 pasos con hidratación exacta, CARRY_FORWARD_NO_TRADE y anti-look-ahead  751ms
   ✓ Pieza P1-4 — Calendarios causales, ratios PIT y persistencia histórica > 26.6 Persistencia Kappa OU sin alterar fórmulas de calibración > persiste calibraciones finitas en GgalSpecialistRuntime, excluye NaN, deduplica tras reinicio y preserva fórmulas OU  1005ms
stdout | tests/f34VolatilityConesAndVrpCore.test.ts > Pieza F3-4 — Motor Causal de Volatilidad, Log-HAR-RV, Conos Causales y VRP (DR-1 Core) > cumple paridad <= 1e-9 en estimadores OHLC diarios, Yang-Zhang, timeScaled, saltos overnight y barras corruptas
[F3-4 Estimators Parity] scalars=961 maxAbsDiff=2.220e-16

stdout | tests/f34VolatilityConesAndVrpCore.test.ts > Pieza F3-4 — Motor Causal de Volatilidad, Log-HAR-RV, Conos Causales y VRP (DR-1 Core) > cumple paridad <= 1e-9 en Log-HAR-RV (H in {2,5,10,15}, rolling 252, BYMA_LITE DEGRADED y ABSTAIN)
[F3-4 Log-HAR-RV Parity] scalars=861 maxAbsDiff=1.554e-13

stdout | tests/f34VolatilityConesAndVrpCore.test.ts > Pieza F3-4 — Motor Causal de Volatilidad, Log-HAR-RV, Conos Causales y VRP (DR-1 Core) > cumple paridad <= 1e-9 en Conos Causales ({2,5,10,15,21,60}, 4 regímenes + INSUFFICIENT_HISTORY) y VRP
[F3-4 Cones & VRP Parity] scalars=354 maxAbsDiff=2.220e-16

 ✓ tests/f34VolatilityConesAndVrpCore.test.ts (6 tests) 3146ms
   ✓ Pieza F3-4 — Motor Causal de Volatilidad, Log-HAR-RV, Conos Causales y VRP (DR-1 Core) > regenera fixtures/dr1_volatility_vrp_reference.json byte-a-byte en os.tmpdir() sin mutar el repo  2676ms
 ✓ tests/adaptiveHistoricalWindow.test.ts (7 tests) 3045ms
   ✓ Pieza 1 — adaptive nominal budgets and effective session coverage (Python) > enumerates ET sessions across holidays, early close, DST and month boundaries without nominal padding  461ms
   ✓ Pieza 1 — adaptive nominal budgets and effective session coverage (Python) > hydrates exactly the effective early-close window, preserves explicit/cache identities and reports sparse warm-up  952ms
   ✓ Pieza 1 — adaptive nominal budgets and effective session coverage (Python) > proves 14/28-day pages preserve the union, seam deduplication and native floor while reducing calls  1139ms
 ✓ tests/microstructureGatingAndWtb.test.ts (16 tests) 1035ms
   ✓ F2-1 · Determinismo byte-a-byte e independencia del oráculo Python > regenera fixtures/microstructure_gating_reference.json byte-a-byte idéntico usando solo stdlib Python y allow_nan=False  970ms
 ✓ tests/microstructureLoggerAndMarkout.test.ts (9 tests) 1017ms
   ✓ F2-3 · Determinismo byte-a-byte e independencia del oráculo Python > regenera fixtures/microstructure_logger_reference.json byte-a-byte idéntico usando solo stdlib Python y allow_nan=False  928ms
 ✓ tests/bimonetaryCclAndBymaGate.test.ts (9 tests) 911ms
   ✓ F2-2 · Higiene de Frontera DTO, Desambiguación de Nombres y Determinismo Python > regenera fixtures/bimonetary_illiquidity_reference.json byte-a-byte idéntico usando solo Python stdlib y allow_nan=False  872ms
 ✓ tests/ggalPiezaA5A6StrikeAdrBboIntegrity.test.ts (8 tests) 1714ms
   ✓ Pieza P1 A5 — Integridad contractual BYMA y resolución determinista de strike > A5-6: envía GFGC62974D a unresolvedContracts, bloquea cálculos y desbloquea tras Anexo B explícito  372ms
   ✓ Pieza P1 A6 — Integridad L1 del ADR GGAL, separación indicativa/ejecutable y bloqueo cross-venue > A6-6: bajo Tradier 401 + FMP last=50 sin BBO, todos los endpoints HTTP operan 200 sin NaN y bloquean ejecución ADR/cross-venue  1318ms
 ✓ tests/stockDetailUnified.test.ts (21 tests) 2667ms
   ✓ Stock Detail Backend DTO Extensions (offline) > exposes ema9/ema50/ema200 on /api/bars and NBBO + benchmarkBars1d on /api/snapshot even without option contracts  1946ms
 ✓ tests/avwapInstitutionalServer.test.ts (7 tests) 2577ms
   ✓ Phase 2B Server AVWAP Layer (100% Offline) > reconciles BMO/AMC cascade, quarantines split/dividend conflicts, gates WHAM on DIA, and degrades ADRs without ORATS cleanly  1160ms
   ✓ Phase 2B Server AVWAP Layer (100% Offline) > delivers populated anchors[], series, bandSeries, and cached SPY iv30dDec for ETF QQQ and non-SPY equities  1029ms
stdout | tests/avwap.test.ts > AVWAP anclado (SPEC puntos 5 y 9) > Referencia independiente (fixtures) > reporta la máxima diferencia relativa observada contra el fixture
[AVWAP Fixture Reference] Max relative difference -> vwap: 1.8163e-15, stdDev: 1.4661e-11, cumVolume: 0.0000e+0, bands: 2.7397e-15

stdout | tests/avwap.test.ts > AVWAP anclado (SPEC puntos 5 y 9) > Rendimiento > mide 4.000 barras y una proyección en vivo con 500 y 5.000 barras previas
[AVWAP Performance] 4.000 barras en 31.879 ms; proyección en vivo: 0.2592 µs/call con 500 barras y 0.2225 µs/call con 5.000 barras

 ✓ tests/avwap.test.ts (33 tests) 2136ms
   ✓ AVWAP anclado (SPEC puntos 5 y 9) > Referencia independiente (fixtures) > verifica contra fixture independiente: e_large_5000_bars FULL_HISTORY visibleStart=0  679ms
 ✓ tests/dr7MvpConfluenceAndDag.test.ts (12 tests) 1006ms
   ✓ F2-4 · Higiene DTO (toDtoNullable) y Regeneración Determinista Byte-a-Byte del Oráculo Python > regenera fixtures/dr7_mvp_confluence_reference.json byte-a-byte idéntico usando solo Python stdlib y allow_nan=False  937ms
 ✓ tests/snapshotPublicationPieza50_9.test.ts (20 tests) 2387ms
   ✓ Pieza 50.9 Bloque B — publicación del puente por símbolo y alcance > una base nueva con datos más recientes de A no es sobrescrita por el hecho puntual retenido  375ms
   ✓ Pieza 50.9 Bloque B — GET /api/snapshot?prefetch=0 > conserva clave, cuerpo y TTL: sin cargas adicionales en frío ni en caliente, y omisión con el contrato previo  310ms
 ✓ tests/autoAvwap.test.ts (52 tests) 1389ms
 ✓ tests/exposureTracePieza50_9.test.ts (14 tests) 1713ms
   ✓ Pieza 50.9 Bloque A — representación en Stock Detail > computeSnapshot REST expone la cobertura de las ramas GGAL y de respaldo inyectadas  1694ms
 ✓ tests/liveAdaptersIntegrity.test.ts (22 tests) 1287ms
   ✓ P0-1 · Data912 REST integrity and BMB BBO isolation (D9-01..D9-07, BM-01..BM-03) > D9-01 & D9-02: sets bymaTimestampSec = null when Data912 omits date/updated_at or sends an invalid date (never HTTP receive time or cache headers)  697ms
 ✓ tests/pieza44GgalDlrFixes.test.ts (8 tests) 752ms
   ✓ Pieza 44 — Paridad matemática exacta (< 1e-9) contra fixtures/pieza44_ggal_dlr_reference.json > integración E2E GgalSpecialistRuntime: repricing individual GFGC* no plano y niveles clave en USD y ARS  691ms
 ✓ tests/optionsUsdScaleAndFlow.test.ts (7 tests) 1002ms
   ✓ Pieza 36 — /api/snapshot QQQ sin ORATS y /api/us/vol-surface on-demand > sirve QQQ en escala USD 1x, no llama ORATS y expone vol surface solo on-demand  986ms
 ✓ tests/multiHorizonVolumeProfile.test.ts (4 tests) 703ms
   ✓ S2-1 — Motor puro de Perfil de Volumen Multihorizonte vs oráculo Python (<= 1e-9) > invalida caché LRU ante cambio de adjustmentRevision o revisión OHLC y degrada honestamente en AR  530ms
stdout | tests/sessions.test.ts > Gestor de sesiones (SPEC punto 3) > Barrido de 5 minutos (2025-01-01 a 2026-12-31) > coincide con Python en los 5000 puntos muestreados
[Sessions Sweep] 5000 puntos de 210240 verificados contra Python (2025-01-01T00:00:00Z a 2026-12-31T23:55:00Z)

stdout | tests/sessions.test.ts > Gestor de sesiones (SPEC punto 3) > Caché de Intl.DateTimeFormat > 10.000 llamadas no crean 10.000 formateadores
[Sessions Formatter Cache] formateadores antes=2, después=2

stdout | tests/sessions.test.ts > Gestor de sesiones (SPEC punto 3) > Rendimiento > mide 10.000 llamadas a getMarketParts y reporta el tiempo
[Sessions Performance Benchmark] 10.000 llamadas a getMarketParts en 71.746 ms

 ✓ tests/sessions.test.ts (36 tests) 859ms
   ✓ Gestor de sesiones (SPEC punto 3) > Barrido de 5 minutos (2025-01-01 a 2026-12-31) > coincide con Python en los 5000 puntos muestreados  656ms
 ✓ tests/perfPhase1WsScopeAndBackpressure.test.ts (10 tests) 1180ms
   ✓ Pieza 48 — servidor WS view-scoped, diff real, backpressure y heartbeat > set_view_scope filtra option_quotes_batch (0 en stock_detail/ggal_specialist, solo focusSymbol sin duplicados en options) y acota L2  415ms
   ✓ Pieza 48 — servidor WS view-scoped, diff real, backpressure y heartbeat > coalesce quotes bajo contrapresión (>256 KB con histéresis 64 KB) y cierra con 1013 sobre 4 MB  549ms
 ✓ tests/initialLogicalZoomNavigation.test.ts (4 tests) 334ms
 ✓ tests/ggalMotor6.test.ts (8 tests) 632ms
   ✓ Motor 6 GGAL Specialist — Integración HTTP Offline (/api/ar/ggal-specialist/margin-risk) > sirve GET /api/ar/ggal-specialist/margin-risk, degrada L1_ONLY/MISSING_AFORO sin fallbacks y valida 400/405  559ms
stdout | tests/sessionVwap.test.ts > VWAP de sesión (SPEC punto 4) > Referencia independiente (fixtures) > reporta la máxima diferencia relativa observada contra el fixture
[Session VWAP Fixture Reference] Max relative difference -> vwap: 6.9949e-16, cumVolume: 0.0000e+0

stdout | tests/sessionVwap.test.ts > VWAP de sesión (SPEC punto 4) > Rendimiento > mide 4.000 barras y una proyección en vivo sin aserción de tiempo
[Session VWAP Performance] 4.000 barras en 38.198 ms; proyección en vivo en 0.0100 ms

 ✓ tests/sessionVwap.test.ts (35 tests) 707ms
 ✓ tests/perf2StateSlicesAndModuleDecoupling.test.ts (10 tests) 796ms
 ✓ tests/optionsPiezaQ2UsExpiryTime.test.ts (59 tests) 375ms
 ✓ tests/optionsPieza50_3Integrity.test.ts (13 tests) 438ms
stdout | tests/welford.test.ts > Welford ponderado (AVWAP y bandas) > Referencia independiente (fixtures) > reporta la máxima diferencia relativa observada contra el fixture
[Fixture Reference Report] Max relative difference -> vwap: 1.4488e-15, stdDev: 3.7973e-13

stdout | tests/welford.test.ts > Welford ponderado (AVWAP y bandas) > Rendimiento (5.000 barras en menos de 50 ms) > procesa 5.000 barras midiendo el tiempo de ejecución
[Performance Benchmark] 5.000 barras procesadas en 1.846 ms (límite orientativo: 50 ms)

 ✓ tests/welford.test.ts (16 tests) 528ms
   ✓ Welford ponderado (AVWAP y bandas) > Referencia independiente (fixtures) > verifica contra fixture independiente: case_a_large_prices_large_volumes (5.000 barras con precios ~60.000 y volúmenes grandes (semilla fija))  496ms
 ✓ tests/wsCoalescerAndStability.test.ts (9 tests) 710ms
   ✓ Pieza 40 — batching 10 Hz / foco 20 Hz sobre /ws > emite market_batch general a ~10 Hz y eventos enfocados a ~20 Hz  614ms
stdout | tests/ema.test.ts > EMA (SPEC punto 2) > Referencia independiente (fixtures) > reporta la máxima diferencia relativa observada contra el fixture
[EMA Fixture Reference Report] Max relative difference: 5.6762e-15

stdout | tests/ema.test.ts > EMA (SPEC punto 2) > Comprobación cruzada con pandas (segundo fixture) > coincide con pandas.ewm(span=N, adjust=False) desde la barra 1000
[EMA pandas Cross-Check Report] pandas 3.0.2, desde índice 1000: max relative difference 1.0432e-7

stdout | tests/ema.test.ts > EMA (SPEC punto 2) > projectLiveEma > encadenar la EMA del tick anterior NO da el mismo resultado (error que se evita)
[projectLiveEma] directo=119.800000, encadenado=195.000000, diferencia=75.200000

stdout | tests/ema.test.ts > EMA (SPEC punto 2) > emaWarmupWeight > emaWarmupWeight(200, 1000) es aproximadamente 4.54e-5
[emaWarmupWeight] (199/201)^1000 = 4.539615e-5

stdout | tests/ema.test.ts > EMA (SPEC punto 2) > Rendimiento > procesa 5.000 cierres para los 4 periodos y reporta el tiempo medido
[EMA Performance Benchmark] 5.000 cierres x 4 periodos (9, 21, 50, 200) en 0.830 ms

 ✓ tests/ema.test.ts (34 tests) 392ms
 ✓ tests/sessionKeyLevels.test.ts (70 tests) 344ms
 ✓ tests/usOptionsIntelligenceExport.test.ts (9 tests) 456ms
 ✓ tests/chartVisualPolish.test.ts (4 tests) 292ms
 ✓ tests/dataNormalize.test.ts (44 tests) 407ms
 ✓ tests/ggalPiezaA3A4IvMarginIntegrity.test.ts (26 tests) 280ms
 ✓ tests/stockDetailAndFeedStability.test.ts (9 tests) 292ms
 ✓ tests/massiveRestPoolAndWsConnectionLimitIntegrity.test.ts (14 tests) 299ms
 ✓ tests/ggalPiezaA1A2OiIntegrity.test.ts (16 tests) 294ms
 ✓ tests/perf1BridgePublicationIntegrity.test.ts (3 tests) 451ms
 ✓ tests/ggalSpecialist.test.ts (13 tests) 215ms
 ✓ tests/realtimePropagation.test.ts (2 tests) 374ms
   ✓ WebSocket tick propagation > propagates AR/US ticks and recomputes FX in under 300 ms  360ms
 ✓ tests/optionsPieza46_1ZeroDteFixes.test.ts (8 tests) 227ms
 ✓ tests/dataLoader.test.ts (89 tests) 193ms
 ✓ tests/piezaM3M4OpraOratsIntegrity.test.ts (14 tests) 306ms
 ✓ tests/dr7ConfluenceUi.test.ts (6 tests) 214ms
 ✓ tests/avwapInstitutionalUi.test.ts (6 tests) 221ms
 ✓ tests/chartPieza50_4Structural.test.ts (5 tests) 139ms
stdout | tests/terminalConfluence.test.ts > Pieza 12 — Intraday Realized Vol (5m RTH), VRP, Terminal Confluence & JSON-Safe Serializer > matches all 5 independent Python confluence + serialization scenarios (< 1e-12) with deepFreeze
[terminalConfluence.test] Fixture precision summary: 478 scalars checked, maxAbsDiff=1.388e-16, maxRelDiff=3.433e-14 (limit <= 1e-12)

 ✓ tests/terminalConfluence.test.ts (7 tests) 115ms
 ✓ tests/massiveStocksStream.test.ts (10 tests) 275ms
stdout | tests/optionsData.test.ts > Capa de datos de Opciones (Pieza 1) > Referencia independiente: normalizeOptionContracts > reporta diferencia numérica máxima <= 1e-12 en contratos
[Options Contracts Fixture] Max numeric difference: 0.0000e+0

stdout | tests/optionsData.test.ts > Capa de datos de Opciones (Pieza 1) > Referencia independiente: normalizeOptionChainSnapshot > reporta diferencia numérica máxima <= 1e-12 en snapshots
[Options Snapshot Fixture] Max numeric difference: 0.0000e+0

 ✓ tests/optionsData.test.ts (20 tests) 92ms
 ✓ tests/yAxisAutoscaleProtection.test.ts (9 tests) 141ms
stdout | tests/optionsExposure.test.ts > Dealer Exposure Engine (Pieza 6)
[optionsExposure.test] maxRelDiff=2.279e-12, maxNearZeroAbsDiff=1.756e-15

 ✓ tests/optionsExposure.test.ts (5 tests) 102ms
stdout | tests/mtfCvd.test.ts > Pieza 10 — Multi-Timeframe Cascade Structure & CVD Passive Absorption
[mtfCvd.test] Fixture precision summary: 913 scalars checked, maxAbsDiff=5.684e-13, maxRelDiff=1.137e-13 (limit < 1e-11)

 ✓ tests/mtfCvd.test.ts (14 tests) 103ms
stdout | tests/structureOptimizer.test.ts > Pieza 18 (Motores 4 y 10): Spatial Confluence, RS/Catalysts & Option Structure Optimizer
[structureOptimizer.test] Fixture precision summary: 1887 scalars checked, maxRelDiff(|x|>=1e-6)=1.368e-15, maxNearZeroAbsDiff=0.000e+0, maxAbsDiff=7.276e-12 (limit < 1e-11)

 ✓ tests/structureOptimizer.test.ts (9 tests) 112ms
stdout | tests/amtFvgLeeReady.test.ts > Pieza 15 — AMT Volume Profile / Naked POCs, Quantitative FVG / FOB & Lee-Ready / L1 Book
[amtFvgLeeReady.test] Fixture precision summary: 281 scalars checked, maxAbsDiff=1.421e-14, maxRelDiff=3.221e-16 (limit < 1e-11)

 ✓ tests/amtFvgLeeReady.test.ts (6 tests) 54ms
 ✓ tests/perfPhase2WorkerSoaAndDomRegistry.test.ts (9 tests) 78ms
 ✓ tests/perf1StreamDeltaIsolation.test.ts (3 tests) 92ms
 ✓ tests/primaryEcoL2.test.ts (7 tests) 61ms
stderr | tests/fmpEnterpriseAndArgyStream.test.ts > Pieza 41.2 — bootstrap explícito del .env raíz > aplica override:true aunque process.env tenga la variable vacía
◇ injected env (1) from ..\..\..\..\..\Users\flesi\AppData\Local\Temp\qot-env-bootstrap-2X0MBF\.env

stderr | tests/fmpEnterpriseAndArgyStream.test.ts > Pieza 41.2 — bootstrap explícito del .env raíz > carga .env.local después de .env con override:true
◇ injected env (2) from ..\..\..\..\..\Users\flesi\AppData\Local\Temp\qot-env-local-jEXEKE\.env
◇ injected env (1) from ..\..\..\..\..\Users\flesi\AppData\Local\Temp\qot-env-local-jEXEKE\.env.local

 ✓ tests/fmpEnterpriseAndArgyStream.test.ts (38 tests) 102ms
 ✓ tests/optionsPieza50QuantSuite.test.ts (10 tests) 76ms
stdout | tests/divergencesBreadth.test.ts > Pieza 11 — RSI/SMT Divergences & Market Breadth / VIX-SKEW Regime
[divergencesBreadth.test] Fixture precision summary: 411 scalars checked, maxAbsDiff=0.000e+0, maxRelDiff=0.000e+0 (limit < 1e-11)

 ✓ tests/divergencesBreadth.test.ts (18 tests) 45ms
 ✓ tests/optionsPieza45Sanitization.test.ts (8 tests) 50ms
stdout | tests/macroData.test.ts
[Pieza 4 macroData] 218 numeric comparisons vs Python reference: maxAbsDiff=2.255e-15, maxRelDiff=2.255e-15

 ✓ tests/macroData.test.ts (15 tests) 78ms
 ✓ tests/optionsPieza46Execution.test.ts (8 tests) 64ms
 ✓ tests/avwapAnchorsPieza50_7.test.ts (8 tests) 39ms
stdout | tests/optionsAmerican.test.ts > Pieza 3: Bivariate Normal, Put-Call Forward Parity, Bjerksund-Stensland 2002 & Discrete CRR
[optionsAmerican] comparisons=159 maxForwardDiff=0.000e+0 maxBs02VsPyDiff=4.405e-13 max1stOrderGreekRelDiff=4.606e-10 max2ndOrderFdAbsDiff=8.242e-7 maxCrrDiscreteVsPyDiff=3.553e-15 maxIvDiff=1.926e-12 maxBs02VsCrrRichardsonDiff=1.588e-1 (0.0326% of K)

 ✓ tests/optionsAmerican.test.ts (12 tests) 48ms
 ✓ tests/volAnalyticsSuite.test.ts (11 tests) 63ms
stdout | tests/openingAuction.test.ts > Pieza 9 — Opening Auction & Pre-Market Microstructure (04:00 - 10:30 ET)
[openingAuction.test] Fixture precision summary: 271 scalars checked, maxAbsDiff=5.821e-11, maxRelDiff=1.303e-16 (limit <= 1e-9)

 ✓ tests/openingAuction.test.ts (16 tests) 67ms
 ✓ tests/iolFeedAdapter.test.ts (4 tests) 85ms
stdout | tests/optionsFlowPin.test.ts > Pieza 16: OPRA Options Order Flow, MAD Anomalies & GEX/Charm Pin Tracker
[optionsFlowPin.test] Fixture precision summary: 292 scalars checked, maxRelDiff(|x|>=1e-6)=9.499e-13, maxNearZeroAbsDiff=2.645e-17, maxAbsDiff=2.042e-5 (limit < 1e-11)

 ✓ tests/optionsFlowPin.test.ts (9 tests) 57ms
 ✓ tests/feedsHealthMonitor.test.ts (54 tests) 44ms
 ✓ tests/ggalSpecialistLiveStream.test.ts (14 tests) 61ms
 ✓ tests/extendedHoursFmpTradier.test.ts (6 tests) 58ms
 ✓ tests/intradayTriggersSweepsFvgIfvg.test.ts (5 tests) 38ms
 ✓ tests/avwapInstitutionalCore.test.ts (8 tests) 83ms
stdout | tests/liveWs.test.ts > liveBarConsolidator — pure forming-bar and rebroadcast state machine > matches Python fixture scenario 5: pure live indicator projections (EMA, Session VWAP, AVWAP)
[liveWs.test] maxAbsDiff vs Python fixture = 1.860e-14

 ✓ tests/liveWs.test.ts (12 tests) 60ms
 ✓ tests/dataRetry.test.ts (9 tests) 39ms
stdout | tests/probDivergenceSynth.test.ts > Pieza 17 — Divergencia Probabilística (P vs Q), Colas >3σ, Cono y Tasas Implícitas del Sintético
[probDivergenceSynth.test] Fixture precision summary: 366 scalars checked, maxAbsDiff=1.327e-8, maxRelDiff=4.255e-14 (limit <= 1e-11)

 ✓ tests/probDivergenceSynth.test.ts (5 tests) 33ms
 ✓ tests/bmbInversionesSignalR.test.ts (11 tests) 39ms
stdout | tests/volSurface.test.ts > volSurface & volMetrics (Pieza 5)
[volSurface.test] maxAbsDiff vs Python fixture = 9.004e-11

 ✓ tests/volSurface.test.ts (6 tests) 33ms
 ✓ tests/ggalInstitutionalEngines.test.ts (7 tests) 43ms
 ✓ tests/ggalTechnicalIndicators.test.ts (5 tests) 32ms
stdout | tests/optionsBsm.test.ts > Black-Scholes-Merton (BSM) engine vs Python reference > matches price, all 1st/2nd-order Greeks, arbitrage bounds, and IV round-trips within 1e-9
[BSM Fixture Report] Max relative diff: 1.4844e-11, Max near-zero abs diff: 1.5526e-24

stdout | tests/optionsBsm.test.ts > Black-76 futures/VIX engine vs Python reference > matches price, all Greeks (positive gamma/vega on deep ITM VIX), and IV round-trips within 1e-9
[Black-76 Fixture Report] Max relative diff: 1.1211e-11

 ✓ tests/optionsBsm.test.ts (9 tests) 31ms
 ✓ tests/piezaM1M2TemporalFeedIntegrity.test.ts (49 tests) 44ms
 ✓ tests/dataAlignment.test.ts (13 tests) 30ms
 ✓ tests/avwapPieza50_7Structural.test.ts (7 tests) 22ms
 ✓ tests/volumeProfileNodesHvnLvn.test.ts (11 tests) 23ms
 ✓ tests/autoAvwapIntradayProjection.test.ts (70 tests) 18ms
stdout | tests/unusualTrades.test.ts > normalizeUnusualTrades & loadUnusualTrades (Pieza 8) > matches Python fixture across paginated load, ns->s conversion, SPXW/GME1 roots, and NaN adjusted multiplier hygiene
[unusualTrades.test] maxAbsDiff vs Python fixture = 0.000e+0

 ✓ tests/unusualTrades.test.ts (4 tests) 21ms
 ✓ tests/stockDetailChartNavigation.test.ts (6 tests) 9ms
 ✓ tests/liveReconcilerPieza50_8.test.ts (8 tests) 17ms
 ✓ tests/liveCalendarPieza50_8.test.ts (7 tests) 14ms
 ✓ tests/builderExpiry.test.ts (9 tests) 12ms
 ✓ tests/perf1ChartIncrementalGuards.test.ts (5 tests) 14ms
 ✓ tests/bmbFeedAdapter.test.ts (6 tests) 21ms
 ✓ tests/liveWeeklyEmaPieza50_8.test.ts (6 tests) 12ms
 ✓ tests/perf1ProjectorsEquivalence.test.ts (2 tests) 12ms
 ✓ tests/avwapConfluenceAudit.test.ts (5 tests) 9ms
 ✓ tests/retry.test.ts (28 tests) 7ms
 ✓ tests/setup.test.ts (1 test) 3ms
 ✓ tests/dlrForwardToForward.test.ts (2 tests) 4ms

 Test Files  121 passed (121)
      Tests  1729 passed (1729)
   Start at  19:56:59
   Duration  65.34s (transform 9.48s, setup 0ms, collect 51.63s, tests 163.19s, environment 28ms, prepare 17.41s)

npm notice
npm notice New major version of npm available! 11.12.1 -> 12.2.3
npm notice Changelog: https://github.com/npm/cli/releases/tag/v12.2.3
npm notice To update run: npm install -g npm@12.2.3
npm notice
```

## Integridad fuera del alcance

Se compararon nombres, tamaños, mtime_ns y SHA-256 del contenido en dos barridos completos del repositorio, excluyendo .git y structural_context. No hubo altas, bajas, cambios de contenido ni cambios de metadata fuera del alcance. La réplica temporal y sus 11.580 archivos se retiraron tras inspeccionar su ruta real y comprobar que no contenía enlaces simbólicos.

```json
{
  "scope": "C:/dev/QuantOptionsTerminal excluding .git and research/structural_context",
  "files": 24546,
  "before_sha256": "4672ccceae4f1bb74194cc982e3ce40d3432adef536513cae67631eefb254c77",
  "after_sha256": "4672ccceae4f1bb74194cc982e3ce40d3432adef536513cae67631eefb254c77",
  "added": [],
  "removed": [],
  "content_changed": [],
  "metadata_changed": []
}
```

## Historial de verificación de npm

Se conservan íntegros los dos fallos de preparación de la réplica, el timeout posterior de un test REST existente con concurrencia por defecto y su repetición aislada aprobada. No se alteraron aserciones ni límites de timeout. La ejecución final completa aprobada figura arriba.

### Intento de npm 1: réplica incompleta de dependencias (dist omitidos)

Código de salida: 1

```text

> quant-options-terminal@0.1.0 verify
> npm run typecheck && npm run lint && npm run test


> quant-options-terminal@0.1.0 typecheck
> tsc --noEmit

vitest.smoke.mts(1,10): error TS2305: Module '"vitest/config"' has no exported member 'defineConfig'.
web/src/components/stock-detail/movingAverageRuntime.ts(2,47): error TS2307: Cannot find module 'lightweight-charts' or its corresponding type declarations.
web/src/components/stock-detail/PanoramicBandsPrimitive.ts(16,8): error TS2307: Cannot find module 'lightweight-charts' or its corresponding type declarations.
web/src/components/stock-detail/PanoramicBandsPrimitive.ts(178,14): error TS7006: Parameter 'target' implicitly has an 'any' type.
web/src/components/stock-detail/PanoramicBandsPrimitive.ts(179,43): error TS7031: Binding element 'context' implicitly has an 'any' type.
web/src/components/stock-detail/PanoramicBandsPrimitive.ts(179,52): error TS7031: Binding element 'mediaSize' implicitly has an 'any' type.
```

### Intento de npm 2: referencia golden AVWAP ausente de la réplica

Código de salida: 1

```text

> quant-options-terminal@0.1.0 verify
> npm run typecheck && npm run lint && npm run test


> quant-options-terminal@0.1.0 typecheck
> tsc --noEmit


> quant-options-terminal@0.1.0 lint
> eslint .


> quant-options-terminal@0.1.0 test
> vitest run --testTimeout=15000


 RUN  v3.2.7 C:/dev/QuantOptionsTerminal/research/structural_context/.verify-workspace

 ✓ tests/pitCalendarRatiosAndPersistence.test.ts (15 tests) 4997ms
   ✓ Pieza P1-4 — Calendarios causales, ratios PIT y persistencia histórica > 26.3 Resolución PIT de ratios ADR/CEDEAR e integración sin fallback estático > ArgentinaMarketRuntime resuelve ratios históricos por asOfUtcSec y anula CCL cuando el ratio no está cubierto  903ms
   ✓ Pieza P1-4 — Calendarios causales, ratios PIT y persistencia histórica > 26.4 Persistencia Anexo B IAMC multi-día, hidratación tras reinicio y causalidad PIT > ejecuta la secuencia completa de 9 pasos con hidratación exacta, CARRY_FORWARD_NO_TRADE y anti-look-ahead  1509ms
   ✓ Pieza P1-4 — Calendarios causales, ratios PIT y persistencia histórica > 26.5 Persistencia ivOnly, deduplicación por bucket/reinicio y aislamiento de errores I/O > evita duplicar por múltiples consumidores de caché y aísla fallos de I/O manteniendo HTTP 200  585ms
   ✓ Pieza P1-4 — Calendarios causales, ratios PIT y persistencia histórica > 26.6 Persistencia Kappa OU sin alterar fórmulas de calibración > persiste calibraciones finitas en GgalSpecialistRuntime, excluye NaN, deduplica tras reinicio y preserva fórmulas OU  1577ms
 ✓ tests/f25Dr7ConfluenceIntegration.test.ts (6 tests) 6723ms
   ✓ F2-5 · Integración HTTP 100 % Offline en los 3 Endpoints Productivos (US, BYMA/AR y GGAL Specialist) > sirve dr7Confluence aditivo y JSON-safe en GET /api/snapshot, GET /api/ar/stock (GGAL + BYMA_LITE) y GET /api/ar/ggal-specialist/overview (LIVE y STALE_DATA_LOCK)  4052ms
   ✓ F2-5 · Reproducibilidad Determinista Byte-a-Byte e Independencia del Oráculo Python stdlib > regenera fixtures/dr7_confluence_bridge_reference.json byte-a-byte idéntico usando solo Python stdlib y allow_nan=False  2551ms
 ✓ tests/restHistoricalWindow.test.ts (20 tests) 8049ms
   ✓ Pieza 50.5 — Runtime REST: 1D con respuestas limitadas por fechas > la carga interna de 400 diarias usa una ventana más corta que la de 1.250  316ms
   ✓ Pieza 50.5 — Runtime REST: intradía RTH/extendido y paginación FMP > 5m extendido usa el paginador FMP dentro del rango planificado y conserva Pre/After  1374ms
   ✓ Pieza 50.5 — Runtime REST: intradía RTH/extendido y paginación FMP > 5m RTH no pide `extended=true`, filtra RTH y la ventana escala por densidad (30 vs 18 días)  1918ms
   ✓ Pieza 50.5 — Runtime REST: intradía RTH/extendido y paginación FMP > 1h RTH usa 7 ventanas por sesión y 1h extendido 16, manteniendo el rango suficiente  756ms
   ✓ Pieza 50.5 — Runtime REST: intradía RTH/extendido y paginación FMP > 4h conserva sesión extendida aunque se pida rthOnly (getBars lo desactiva)  317ms
   ✓ Pieza 50.5 — Runtime REST: intradía RTH/extendido y paginación FMP > ordena y deduplica la combinación de ventanas solapadas del paginador FMP  768ms
   ✓ Pieza 50.5 — Runtime REST: intradía RTH/extendido y paginación FMP > ante 5xx stable cae a legacy sin rango y el merge acota al rango planificado  930ms
   ✓ Pieza 50.5 — Bloque 2: warm-up de EMA 200 y suficiencia semanal > EMA 200 con cierres constantes: semilla SMA propagada sin NaN en el tramo visible  320ms
 ✓ tests/serverRuntime.test.ts (8 tests) 6704ms
   ✓ serverRuntime — cache, ET TTL, redaction & HTTP/WS integration (offline) > serves /api/health, /api/snapshot, /api/bars, /api/unusual cleanly without NaN or secrets  3466ms
   ✓ serverRuntime — cache, ET TTL, redaction & HTTP/WS integration (offline) > computes Piezas 15-18 terminalEngines, supports EOD_CIERRE when closed, warmup() & /api/health warmupStatus (Pieza 19)  2279ms
   ✓ serverRuntime — cache, ET TTL, redaction & HTTP/WS integration (offline) > serializes NaN callVolume/putVolume in exposureSummary.byStrike as null without crashing snapshot  605ms
stdout | tests/f37Dr1VolatilityContextIntegration.test.ts > Pieza F3-7 · Contexto de Volatilidad DR-1 Nivel 1 (Paridad Python, Gobernanza, HTTP Offline, SSR UI y Perf-3) > 1. Paridad <= 1e-9 contra oráculo independiente Python stdlib en los 9 casos + determinismo byte-a-byte no mutante en os.tmpdir()
[F3-7 Python Oracle Parity] totalScalars=585 globalMaxAbsDiff=2.931e-14 nanMaskChecked=90
  - case_1_us_full_valid_rich_iv|status=VALID|vrp=VALID/RICH_IV|scalars=75|maxAbsDiff=6.439e-15
  - case_2_us_index_low_vol_valid_fair_iv|status=VALID|vrp=VALID/FAIR_IV|scalars=75|maxAbsDiff=2.931e-14
  - case_3_us_full_ma_iv_absolute_floor_collapse|status=BLOCKED_IV_COLLAPSE|vrp=BLOCKED_IV_COLLAPSE/UNKNOWN|scalars=71|maxAbsDiff=6.661e-16
  - case_4_us_full_ma_iv_ratio_collapse|status=BLOCKED_IV_COLLAPSE|vrp=BLOCKED_IV_COLLAPSE/UNKNOWN|scalars=71|maxAbsDiff=7.938e-15
  - case_5_us_full_stale_orats_iv30|status=DEGRADED|vrp=ABSTAIN/UNKNOWN|scalars=71|maxAbsDiff=5.551e-17
  - case_6_us_full_missing_orats_iv30|status=DEGRADED|vrp=ABSTAIN/UNKNOWN|scalars=65|maxAbsDiff=1.971e-15
  - case_7_adr_dual_valid|status=VALID|vrp=VALID/CHEAP_IV|scalars=75|maxAbsDiff=3.886e-16
  - case_8_byma_lite_degraded_time_scaled|status=DEGRADED|vrp=NOT_SUPPORTED/UNKNOWN|scalars=63|maxAbsDiff=5.551e-17
  - case_9_byma_lite_abstain_and_short_history|status=ABSTAIN|vrp=NOT_SUPPORTED/UNKNOWN|scalars=19|maxAbsDiff=0.000e+0

 ✓ tests/bymaRatesAndAmericanPricingIntegrity.test.ts (17 tests) 9664ms
   ✓ P0-2 · Grupo F — Reproducibilidad determinista e independencia del oráculo Python > regenera fixtures/byma_rates_pricing_reference.json byte a byte idéntico sin NaN/Infinity ni dependencias TypeScript  9083ms
 ✓ tests/ggalPiezaA3A4IvMarginIntegrity.test.ts (26 tests) 975ms
   ✓ propagates failed IV through the AR chain, GEX coverage, web mapping and Motor 6 HTTP JSON  842ms
 ✓ tests/ggalSpecialistServer.test.ts (8 tests) 12811ms
   ✓ GGAL Specialist Backend Integration (Pieza 21) > sirve los 7 endpoints HTTP LIVE con cálculos puros reales, ingesta Anexo B IAMC y grabador 20s sin NaN ni fugas  3126ms
   ✓ GGAL Specialist Backend Integration (Pieza 21) > opera 24/7 en modo explícito EOD_CIERRE los fines de semana sin STALE_DATA_LOCK ni mocks  770ms
   ✓ GGAL Specialist Backend Integration (Pieza 21) > dispara STALE_DATA_LOCK cuando los feeds en vivo superan la tolerancia, rechaza métodos 405 y oculta secretos  887ms
   ✓ GGAL Specialist Backend Integration (Pieza 21) > resuelve CER dinámico BCRA, suprime 502 BYMA en cierre y habilita proxy Structure + StrategySelector default 0  1529ms
   ✓ GGAL Specialist Backend Integration (Pieza 21) > expone atmIvPct en /api/ar/overview, agresionTicks y Gamma/IV finita en Puts ITM sin NaN  502ms
   ✓ GGAL Specialist Backend Integration (Pieza 21) > mapea BI/OF, OI y TV/NV en PrimaryRofexClient vía snapshots WS smd (sin loops REST) y expone Confluencia <=0.35 ATR, nivel cercano y agresionTicks en MarketRuntime US  567ms
   ✓ GGAL Specialist Backend Integration (Pieza 21) > unwraps nested BCRA v4.0 detalle CER, extrapola alas OPRA z<-1/z>+1 en VIOLATION_BYMA_COMPRESSED y calcula flujo EOD rueda previa  2797ms
   ✓ GGAL Specialist Backend Integration (Pieza 21) > sirve dual-chart con SWR 15s, cold start no bloqueante y revalidación single-flight  2561ms
 ✓ tests/argentinaServer.test.ts (15 tests) 13750ms
   ✓ Argentina server math, BYMA options, /api/ar/* routes & US options upgrades > serves all /api/ar/* HTTP endpoints cleanly from offline Data912 + OpenBYMA + BCRA + ArgentinaDatos mocks  1100ms
   ✓ Argentina server math, BYMA options, /api/ar/* routes & US options upgrades > degrades feedStatus honestly across DIFERIDO_20M, PARTIAL (OpenBYMA fallback) and NO_DATA without silent fallbacks  362ms
   ✓ Argentina server math, BYMA options, /api/ar/* routes & US options upgrades > computes analytical forward fallback (< 3 parity pairs) and ±25% deep Put Wall in US MarketRuntime  511ms
   ✓ Argentina server math, BYMA options, /api/ar/* routes & US options upgrades > activates 24/7 EOD_CIERRE fallback on empty live feeds, expands 20/14/13 universe & wires Piezas 15-18 engines (Pieza 19)  2951ms
   ✓ Universo EE.UU. (~73 acciones), 6 paneles analíticos AR/US y Radar CEDEARs/ADRs > loads expanded ~73-stock US universe across 8 sectors via Massive snapshot + 1D bars with SPY beta and 40D analytics  656ms
   ✓ Universo EE.UU. (~73 acciones), 6 paneles analíticos AR/US y Radar CEDEARs/ADRs > enriches Monitoreo Acciones AR 6 panels and CEDEARs/ADRs with Vol. Relativo, VI 30d (OPRA/RV30), Desfase ARS vs. CCL & honest null degradation  1755ms
   ✓ Cascada MEP/CCL/Canje, Curva Tasas + SPY EOD_CLOSE_REF, Batch 73 US y Analítica 260D > comparte cascada MEP, CCL Mediano y Canje entre /api/ar/overview y /api/ar/macro (Data912 -> AL30/GD30 EOD -> ArgentinaDatos)  944ms
   ✓ Cascada MEP/CCL/Canje, Curva Tasas + SPY EOD_CLOSE_REF, Batch 73 US y Analítica 260D > resuelve NY Fed SOFR + FRED UST 2Y/10Y + I:SKEW 1D + OPRA SPY EOD_CLOSE_REF en fin de semana  605ms
   ✓ Cascada MEP/CCL/Canje, Curva Tasas + SPY EOD_CLOSE_REF, Batch 73 US y Analítica 260D > sirve /api/us/panel-analytics y /api/ar/monitoring?panel=acciones con batch 73 US, fallback 1D, tradedVolumeUsd y series 260D/40R/60R  4544ms
 ✓ tests/f37Dr1VolatilityContextIntegration.test.ts (4 tests) 14650ms
   ✓ Pieza F3-7 · Contexto de Volatilidad DR-1 Nivel 1 (Paridad Python, Gobernanza, HTTP Offline, SSR UI y Perf-3) > 1. Paridad <= 1e-9 contra oráculo independiente Python stdlib en los 9 casos + determinismo byte-a-byte no mutante en os.tmpdir()  9376ms
   ✓ Pieza F3-7 · Contexto de Volatilidad DR-1 Nivel 1 (Paridad Python, Gobernanza, HTTP Offline, SSR UI y Perf-3) > 2. Auditoría estática y runtime de gobernanza Nivel 1 (CONTEXT_ONLY_LEVEL_1, cero tokens prohibidos, F3-4 intacto)  953ms
   ✓ Pieza F3-7 · Contexto de Volatilidad DR-1 Nivel 1 (Paridad Python, Gobernanza, HTTP Offline, SSR UI y Perf-3) > 3. Integración HTTP 100 % offline en GET /api/snapshot (US con ORATS, sin ORATS y OPA/M&A IV collapse) y GET /api/ar/stock (BYMA_LITE DEGRADED, ABSTAIN, GGAL, historial corto y EOD_CIERRE)  3812ms
   ✓ Pieza F3-7 · Contexto de Volatilidad DR-1 Nivel 1 (Paridad Python, Gobernanza, HTTP Offline, SSR UI y Perf-3) > 4. Render SSR (renderToStaticMarkup), higiene UI/código y verificación Perf-3 en web/dist/.vite/manifest.json  507ms
 ✓ tests/pieza0BMassiveHistoricalIntegrity.test.ts (23 tests) 15945ms
   ✓ Pieza 0B — independent calendar, policies and weighted moments > matches Massive and FMP plans independently, preserving provider-specific lookback  335ms
   ✓ Pieza 0B — independent calendar, policies and weighted moments > conserves OHLCV, provenance, PV/V/P2V at all buckets including early final partial hour  2536ms
   ✓ Pieza 0B — HTTP pools, pagination, cache and clean FMP fallback > matches '1m' RTH=false independent counts, warm-up, cold and hot cache  419ms
   ✓ Pieza 0B — HTTP pools, pagination, cache and clean FMP fallback > matches '5m' RTH=false independent counts, warm-up, cold and hot cache  394ms
   ✓ Pieza 0B — HTTP pools, pagination, cache and clean FMP fallback > matches '5m' RTH=true independent counts, warm-up, cold and hot cache  323ms
   ✓ Pieza 0B — HTTP pools, pagination, cache and clean FMP fallback > matches '1h' RTH=true independent counts, warm-up, cold and hot cache  379ms
   ✓ Pieza 0B — HTTP pools, pagination, cache and clean FMP fallback > recalculates native FMP floor after partial Massive failure, and direct FMP uses the same policy  1581ms
   ✓ Pieza 0B — HTTP pools, pagination, cache and clean FMP fallback > exhausts only authorized stocks slots before FMP, reports insufficient history explicitly  1031ms
   ✓ Pieza 0B — HTTP pools, pagination, cache and clean FMP fallback > continues saturated base pages without next_url, and rejects unsafe pagination atomically  1882ms
   ✓ Pieza 0B — HTTP pools, pagination, cache and clean FMP fallback > caches FMP histories independently, incrementally refreshes, and cancels native FMP HTTP  3259ms
   ✓ Pieza 0B — HTTP pools, pagination, cache and clean FMP fallback > transports canonical provenance and compact moments through MarketRuntime without non-finite JSON  519ms
   ✓ Pieza 0B — HTTP pools, pagination, cache and clean FMP fallback > bounds retained observations across symbols and separates sessions and provider identities  1164ms
   ✓ Pieza 0B — HTTP pools, pagination, cache and clean FMP fallback > invalidates the closed prefix after an OHLC revision at the incremental seam  453ms
 ✓ tests/ggalPiezaA1A2OiIntegrity.test.ts (16 tests) 561ms
stdout | tests/f34VolatilityConesAndVrpCore.test.ts > Pieza F3-4 — Motor Causal de Volatilidad, Log-HAR-RV, Conos Causales y VRP (DR-1 Core) > cumple paridad <= 1e-9 en estimadores OHLC diarios, Yang-Zhang, timeScaled, saltos overnight y barras corruptas
[F3-4 Estimators Parity] scalars=961 maxAbsDiff=2.220e-16

stdout | tests/f34VolatilityConesAndVrpCore.test.ts > Pieza F3-4 — Motor Causal de Volatilidad, Log-HAR-RV, Conos Causales y VRP (DR-1 Core) > cumple paridad <= 1e-9 en Log-HAR-RV (H in {2,5,10,15}, rolling 252, BYMA_LITE DEGRADED y ABSTAIN)
[F3-4 Log-HAR-RV Parity] scalars=861 maxAbsDiff=1.554e-13

stdout | tests/f34VolatilityConesAndVrpCore.test.ts > Pieza F3-4 — Motor Causal de Volatilidad, Log-HAR-RV, Conos Causales y VRP (DR-1 Core) > cumple paridad <= 1e-9 en Conos Causales ({2,5,10,15,21,60}, 4 regímenes + INSUFFICIENT_HISTORY) y VRP
[F3-4 Cones & VRP Parity] scalars=354 maxAbsDiff=2.220e-16

 ✓ tests/f34VolatilityConesAndVrpCore.test.ts (6 tests) 8833ms
   ✓ Pieza F3-4 — Motor Causal de Volatilidad, Log-HAR-RV, Conos Causales y VRP (DR-1 Core) > regenera fixtures/dr1_volatility_vrp_reference.json byte-a-byte en os.tmpdir() sin mutar el repo  7814ms
   ✓ Pieza F3-4 — Motor Causal de Volatilidad, Log-HAR-RV, Conos Causales y VRP (DR-1 Core) > supera la prueba estricta de truncamiento causal y perturbación futura bit-a-bit (Object.is)  438ms
 ✓ tests/piezaQ3Q4UsStyleSurfaceIntegrity.test.ts (17 tests) 7153ms
   ✓ Pieza P1 Q3 — Integridad contractual OPRA y consistencia de modelo end-to-end > Q3-6: índice desconocido I:UNKNIDX sin estilo explícito queda UNKNOWN fail-closed (IV/Greeks bloqueados, excluido de exposición/flujo)  314ms
   ✓ Pieza P1 Q4 — Superficies sin cotizaciones fabricadas y controles de arbitraje fail-closed > Q4-1 & Q4-2: GGAL ADR en RTH sin BBO válido jamás fabrica BBOs (0.995/1.005 ni 0.96/1.04) y degrada fail-closed  300ms
   ✓ Pieza P1 Q4 — Superficies sin cotizaciones fabricadas y controles de arbitraje fail-closed > Q4-3: cadena RTH líquida normal (>= 6 strikes BBO real, 2 vencimientos sin arbitraje) aprueba con exactitud  451ms
   ✓ Pieza P1 Q4 — Superficies sin cotizaciones fabricadas y controles de arbitraje fail-closed > Q4-4: fin de semana EOD (sábado weekday=6 y domingo weekday=7) usa EOD_CLOSE_REF con bid/ask null y spreadRatio null  977ms
   ✓ Pieza P1 Q4 — Superficies sin cotizaciones fabricadas y controles de arbitraje fail-closed > Q4-5: cadena RTH con solo 2 o 3 strikes con BBO válido rechaza superficie sin inventar puntas  635ms
   ✓ Pieza P1 Q4 — Superficies sin cotizaciones fabricadas y controles de arbitraje fail-closed > Q4-10: propagación HTTP /api/snapshot, /api/options/expiry, mapUsSnapshotToArOptions y GgalSpecialistRuntime  3579ms
 ✓ tests/optionsPieza50_1Fixes.test.ts (7 tests) 16978ms
   ✓ Pieza 50.1 — Fixes US/OPRA: vencimientos, escalera EOD, spot alineado y var% (referencia Python <= 1e-9) > 6. Integración offline: multi-vencimiento, ?expiration=, spot alineado y var% (MarketRuntime) > carga los vencimientos curados (no solo los 2 primeros) y ?expiration= devuelve el pedido  16939ms
 ✓ tests/perf3BundleCodeSplittingStartup.test.ts (7 tests) 7515ms
   ✓ Perf-3 · Code-Splitting, Arranque Inicial y Reconexión Worker > Bloque 2: fronteras dinámicas AST sin imports estáticos regresivos ni ciclos indirectos  839ms
   ✓ Perf-3 · Code-Splitting, Arranque Inicial y Reconexión Worker > Bloque 4: cero efectos secundarios financieros al importar módulos diferidos e identidad singleton única  6342ms
 ✓ tests/f32GgalPreTradeSizingOverlay.test.ts (4 tests) 11484ms
   ✓ Pieza F3-2 · Overlay Determinista de Sizing y Estrés de Margen en GGAL Specialist > 1. Paridad <= 1e-9 contra fixtures/ggal_pretrade_sizing_reference.json (9 casos), NaN en memoria, inmutabilidad y determinismo byte-a-byte  7724ms
   ✓ Pieza F3-2 · Overlay Determinista de Sizing y Estrés de Margen en GGAL Specialist > 3. Integración HTTP 100 % offline en GET /api/ar/ggal-specialist/margin-risk y GET /api/ar/ggal-specialist/overview (LIVE L2, STALE_DATA_LOCK, MISSING_AFORO y EOD_CIERRE)  3328ms
   ✓ Pieza F3-2 · Overlay Determinista de Sizing y Estrés de Margen en GGAL Specialist > 4. Render SSR (renderToStaticMarkup), higiene UI (tabular-nums, font-mono-num, —) y preservación Perf-3 en mod-ggal  422ms
stdout | tests/f27PreTradeGuardrailIntegration.test.ts > Pieza F2-7 · Guardrail Pre-Trade L2 (WTB), CCL LOO y Compuerta BYMA_LITE > 1. Paridad <= 1e-9 contra fixtures/pretrade_guardrail_reference.json en los 9 casos + determinismo byte-a-byte con python
[F2-7 PreTrade Fixture Report] scalars=318 wtbMaxDiff=0.000e+0 cclMaxDiff=0.000e+0 gateMaxDiff=3.553e-14

 ✓ tests/f31DirectionalSwingCore.test.ts (5 tests) 5557ms
   ✓ Pieza F3-1 — Motor Direccional Swing Causal (DR-3, 2–15 sesiones) > regenera fixtures/directional_swing_reference.json de forma determinista byte-a-byte con python  5130ms
stdout | tests/avwap.test.ts > AVWAP anclado (SPEC puntos 5 y 9) > Referencia independiente (fixtures) > reporta la máxima diferencia relativa observada contra el fixture
[AVWAP Fixture Reference] Max relative difference -> vwap: 1.8163e-15, stdDev: 1.4661e-11, cumVolume: 0.0000e+0, bands: 2.7397e-15

stdout | tests/avwap.test.ts > AVWAP anclado (SPEC puntos 5 y 9) > Rendimiento > mide 4.000 barras y una proyección en vivo con 500 y 5.000 barras previas
[AVWAP Performance] 4.000 barras en 52.747 ms; proyección en vivo: 0.4077 µs/call con 500 barras y 0.1724 µs/call con 5.000 barras

 ✓ tests/avwap.test.ts (33 tests) 3341ms
   ✓ AVWAP anclado (SPEC puntos 5 y 9) > Referencia independiente (fixtures) > verifica contra fixture independiente: a_equity_5m_dst MONTH visibleStart=0  326ms
   ✓ AVWAP anclado (SPEC puntos 5 y 9) > Referencia independiente (fixtures) > verifica contra fixture independiente: a_equity_5m_dst FULL_HISTORY visibleStart=0  371ms
   ✓ AVWAP anclado (SPEC puntos 5 y 9) > Referencia independiente (fixtures) > verifica contra fixture independiente: e_large_5000_bars FULL_HISTORY visibleStart=0  963ms
   ✓ AVWAP anclado (SPEC puntos 5 y 9) > Bandas > usa el mismo stdDev para ±1, ±2 y ±2.5 sin recalcular  311ms
 ✓ tests/movingAveragePresetsVwmaMtf.test.ts (32 tests) 5812ms
   ✓ S1-8 independent Decimal oracle and fixed immutable VWMA ring > 'usd': every EMA/SMA/VWMA window agrees within absolute 1e-9  1207ms
   ✓ S1-8 independent Decimal oracle and fixed immutable VWMA ring > 'ars': every EMA/SMA/VWMA window agrees within absolute 1e-9  969ms
   ✓ S1-8 independent Decimal oracle and fixed immutable VWMA ring > 'constant': every EMA/SMA/VWMA window agrees within absolute 1e-9  704ms
   ✓ S1-8 independent Decimal oracle and fixed immutable VWMA ring > 'invalid': every EMA/SMA/VWMA window agrees within absolute 1e-9  718ms
   ✓ S1-8 real chart controller, source ownership and performance contracts > executes actual coalesced flush: two authoritative confirmations, cumulative replacement and no full writes  359ms
 ✓ tests/f27PreTradeGuardrailIntegration.test.ts (4 tests) 4367ms
   ✓ Pieza F2-7 · Guardrail Pre-Trade L2 (WTB), CCL LOO y Compuerta BYMA_LITE > 1. Paridad <= 1e-9 contra fixtures/pretrade_guardrail_reference.json en los 9 casos + determinismo byte-a-byte con python  1963ms
   ✓ Pieza F2-7 · Guardrail Pre-Trade L2 (WTB), CCL LOO y Compuerta BYMA_LITE > 3. Integración HTTP 100 % offline en GET /api/ar/stock (GGAL, ALUA BYMA_LITE, Data912 L1) y GET /api/ar/ggal-specialist/overview (LIVE L2 + STALE_DATA_LOCK + EOD_CIERRE)  1965ms
   ✓ Pieza F2-7 · Guardrail Pre-Trade L2 (WTB), CCL LOO y Compuerta BYMA_LITE > 4. Render SSR (renderToStaticMarkup), higiene UI y aislamiento DAG de mod-pretrade-guardrail  432ms
 ✓ tests/avwapInstitutionalServer.test.ts (7 tests) 2936ms
   ✓ Phase 2B Server AVWAP Layer (100% Offline) > reconciles BMO/AMC cascade, quarantines split/dividend conflicts, gates WHAM on DIA, and degrades ADRs without ORATS cleanly  1188ms
   ✓ Phase 2B Server AVWAP Layer (100% Offline) > delivers populated anchors[], series, bandSeries, and cached SPY iv30dDec for ETF QQQ and non-SPY equities  1247ms
 ✓ tests/adaptiveHistoricalWindow.test.ts (7 tests) 4461ms
   ✓ Pieza 1 — adaptive nominal budgets and effective session coverage (Python) > enumerates ET sessions across holidays, early close, DST and month boundaries without nominal padding  775ms
   ✓ Pieza 1 — adaptive nominal budgets and effective session coverage (Python) > hydrates exactly the effective early-close window, preserves explicit/cache identities and reports sparse warm-up  1253ms
   ✓ Pieza 1 — adaptive nominal budgets and effective session coverage (Python) > keeps the native daily endpoint and 1250 rows without extending the intraday calendar  308ms
   ✓ Pieza 1 — adaptive nominal budgets and effective session coverage (Python) > preserves adaptive session bounds, native floor and hot cache both directly in FMP and after Massive failure  330ms
   ✓ Pieza 1 — adaptive nominal budgets and effective session coverage (Python) > proves 14/28-day pages preserve the union, seam deduplication and native floor while reducing calls  1765ms
 ✓ tests/avwapCanonicalMultitemporal.test.ts (15 tests) 5451ms
   ✓ S1-4 — Decimal oracle, stable states and every equivalent close > 'march_DST_USD_spikes': all 1m/5m/15m/1H central/band closes match independently  346ms
   ✓ S1-4 — Decimal oracle, stable states and every equivalent close > 'november_early_close_ARS': all 1m/5m/15m/1H central/band closes match independently  901ms
   ✓ S1-4 — authoritative cumulative live snapshots (constant history cost) > executes the real flush and paint callbacks: five incremental updates, zero setData and no historical buffer  418ms
   ✓ S1-4 — backend DTO, existing prefix cache and honest AR degradation > bounds symbol generations and expires the closed prefix independently of tail refreshes  2057ms
   ✓ S1-4 — backend DTO, existing prefix cache and honest AR degradation > shares the canonical prefix across 1m/5m/15m/1H and rebuilds after an observed OHLC split revision  690ms
   ✓ S1-4 — backend DTO, existing prefix cache and honest AR degradation > live state size and work remain independent of historical buffer length  470ms
 ✓ tests/primaryBmbServer.test.ts (7 tests) 5114ms
   ✓ Primary ROFEX / BMB HomeBroker Connectors & Pure Math Parity > degrada explícitamente BMB Bridge y herramientas Python cuando falta pyhomebroker o BMB_PASSWORD, y usa curva BMB cuando está READY  4917ms
 ✓ tests/bimonetaryCclAndBymaGate.test.ts (9 tests) 2941ms
   ✓ F2-2 · Higiene de Frontera DTO, Desambiguación de Nombres y Determinismo Python > regenera fixtures/bimonetary_illiquidity_reference.json byte-a-byte idéntico usando solo Python stdlib y allow_nan=False  2895ms
 ✓ tests/f24ValidationHarnessParity.test.ts (12 tests) 7895ms
   ✓ F2-4 · Regeneración Determinista Byte-a-Byte del Fixture de Paridad validation_harness > regenera fixtures/dr7_validation_harness_parity_reference.json idéntico byte-a-byte con allow_nan=False  7832ms
 ✓ tests/avwapIassConfluenceIntegrity.test.ts (15 tests) 1870ms
   ✓ P0-3 — AVWAP Integrity: sigmaHybrid propagation, prior-free IASS, Manski bounds & Confluence denominators > Grupo F — Reproducibilidad e Independencia del Oráculo Python > F1: regenera byte-a-byte el fixture JSON estándar (allow_nan=False) sin importar código TypeScript  1680ms
 ✓ tests/ggalPiezaA5A6StrikeAdrBboIntegrity.test.ts (8 tests) 2837ms
   ✓ Pieza P1 A5 — Integridad contractual BYMA y resolución determinista de strike > A5-6: envía GFGC62974D a unresolvedContracts, bloquea cálculos y desbloquea tras Anexo B explícito  741ms
   ✓ Pieza P1 A6 — Integridad L1 del ADR GGAL, separación indicativa/ejecutable y bloqueo cross-venue > A6-6: bajo Tradier 401 + FMP last=50 sin BBO, todos los endpoints HTTP operan 200 sin NaN y bloquean ejecución ADR/cross-venue  2059ms
 ✓ tests/microstructureGatingAndWtb.test.ts (16 tests) 1867ms
   ✓ F2-1 · Determinismo byte-a-byte e independencia del oráculo Python > regenera fixtures/microstructure_gating_reference.json byte-a-byte idéntico usando solo stdlib Python y allow_nan=False  1780ms
 ✓ tests/snapshotPublicationPieza50_9.test.ts (20 tests) 2733ms
   ✓ Pieza 50.9 Bloque B — publicación del puente por símbolo y alcance > una base nueva con datos más recientes de A no es sobrescrita por el hecho puntual retenido  369ms
   ✓ Pieza 50.9 Bloque B — GET /api/snapshot?prefetch=0 > conserva clave, cuerpo y TTL: sin cargas adicionales en frío ni en caliente, y omisión con el contrato previo  660ms
 ✓ tests/exposureTracePieza50_9.test.ts (14 tests) 2028ms
   ✓ Pieza 50.9 Bloque A — representación en Stock Detail > computeSnapshot REST expone la cobertura de las ramas GGAL y de respaldo inyectadas  2005ms
 ✓ tests/optionsUsdScaleAndFlow.test.ts (7 tests) 1481ms
   ✓ Pieza 36 — /api/snapshot QQQ sin ORATS y /api/us/vol-surface on-demand > sirve QQQ en escala USD 1x, no llama ORATS y expone vol surface solo on-demand  1464ms
 ✓ tests/autoAvwap.test.ts (52 tests) 2502ms
   ✓ Pieza 50.5 — /api/bars HTTP (US y AR) expone autoAvwapAnchors > US: sirve el mismo payload cacheado con anclas deterministas  485ms
 ✓ tests/webOptionsEngineUnification.test.ts (7 tests) 2911ms
   ✓ Pieza P1-5 — Unificación del Motor Web de Opciones y Transparencia de Paridad US > regenera el fixture del oráculo Python de forma determinista byte a byte  1716ms
   ✓ Pieza P1-5 — Unificación del Motor Web de Opciones y Transparencia de Paridad US > expone forwardSource, dividendYieldSource, null en impliedDividendYield degradado y parityModelLimitation en MarketRuntime  1101ms
 ✓ tests/perfPhase1WsScopeAndBackpressure.test.ts (10 tests) 1453ms
   ✓ Pieza 48 — servidor WS view-scoped, diff real, backpressure y heartbeat > set_view_scope filtra option_quotes_batch (0 en stock_detail/ggal_specialist, solo focusSymbol sin duplicados en options) y acota L2  567ms
   ✓ Pieza 48 — servidor WS view-scoped, diff real, backpressure y heartbeat > coalesce quotes bajo contrapresión (>256 KB con histéresis 64 KB) y cierra con 1013 sobre 4 MB  578ms
stdout | tests/sessions.test.ts > Gestor de sesiones (SPEC punto 3) > Barrido de 5 minutos (2025-01-01 a 2026-12-31) > coincide con Python en los 5000 puntos muestreados
[Sessions Sweep] 5000 puntos de 210240 verificados contra Python (2025-01-01T00:00:00Z a 2026-12-31T23:55:00Z)

stdout | tests/sessions.test.ts > Gestor de sesiones (SPEC punto 3) > Caché de Intl.DateTimeFormat > 10.000 llamadas no crean 10.000 formateadores
[Sessions Formatter Cache] formateadores antes=2, después=2

stdout | tests/sessions.test.ts > Gestor de sesiones (SPEC punto 3) > Rendimiento > mide 10.000 llamadas a getMarketParts y reporta el tiempo
[Sessions Performance Benchmark] 10.000 llamadas a getMarketParts en 106.850 ms

 ✓ tests/sessions.test.ts (36 tests) 1316ms
   ✓ Gestor de sesiones (SPEC punto 3) > Barrido de 5 minutos (2025-01-01 a 2026-12-31) > coincide con Python en los 5000 puntos muestreados  1004ms
stdout | tests/sessionVwap.test.ts > VWAP de sesión (SPEC punto 4) > Referencia independiente (fixtures) > reporta la máxima diferencia relativa observada contra el fixture
[Session VWAP Fixture Reference] Max relative difference -> vwap: 6.9949e-16, cumVolume: 0.0000e+0

stdout | tests/sessionVwap.test.ts > VWAP de sesión (SPEC punto 4) > Rendimiento > mide 4.000 barras y una proyección en vivo sin aserción de tiempo
[Session VWAP Performance] 4.000 barras en 100.122 ms; proyección en vivo en 0.0132 ms

 ✓ tests/sessionVwap.test.ts (35 tests) 1170ms
 ✓ tests/perf2StateSlicesAndModuleDecoupling.test.ts (10 tests) 1096ms
 ✓ tests/dr7MvpConfluenceAndDag.test.ts (12 tests) 3327ms
   ✓ F2-4 · Higiene DTO (toDtoNullable) y Regeneración Determinista Byte-a-Byte del Oráculo Python > regenera fixtures/dr7_mvp_confluence_reference.json byte-a-byte idéntico usando solo Python stdlib y allow_nan=False  3228ms
 ✓ tests/multiHorizonVolumeProfile.test.ts (4 tests) 2087ms
   ✓ S2-1 — Motor puro de Perfil de Volumen Multihorizonte vs oráculo Python (<= 1e-9) > invalida caché LRU ante cambio de adjustmentRevision o revisión OHLC y degrada honestamente en AR  1673ms
 ✓ tests/ggalMotor6.test.ts (8 tests) 1996ms
   ✓ Motor 6 GGAL Specialist — Integración HTTP Offline (/api/ar/ggal-specialist/margin-risk) > sirve GET /api/ar/ggal-specialist/margin-risk, degrada L1_ONLY/MISSING_AFORO sin fallbacks y valida 400/405  1808ms
 ✓ tests/pieza44GgalDlrFixes.test.ts (8 tests) 2204ms
   ✓ Pieza 44 — Paridad matemática exacta (< 1e-9) contra fixtures/pieza44_ggal_dlr_reference.json > integración E2E GgalSpecialistRuntime: repricing individual GFGC* no plano y niveles clave en USD y ARS  2136ms
 ✓ tests/microstructureLoggerAndMarkout.test.ts (9 tests) 3983ms
   ✓ F2-3 · Determinismo byte-a-byte e independencia del oráculo Python > regenera fixtures/microstructure_logger_reference.json byte-a-byte idéntico usando solo stdlib Python y allow_nan=False  3596ms
stdout | tests/welford.test.ts > Welford ponderado (AVWAP y bandas) > Referencia independiente (fixtures) > reporta la máxima diferencia relativa observada contra el fixture
[Fixture Reference Report] Max relative difference -> vwap: 1.4488e-15, stdDev: 3.7973e-13

 ✓ tests/wsCoalescerAndStability.test.ts (9 tests) 852ms
   ✓ Pieza 40 — batching 10 Hz / foco 20 Hz sobre /ws > emite market_batch general a ~10 Hz y eventos enfocados a ~20 Hz  638ms
stdout | tests/welford.test.ts > Welford ponderado (AVWAP y bandas) > Rendimiento (5.000 barras en menos de 50 ms) > procesa 5.000 barras midiendo el tiempo de ejecución
[Performance Benchmark] 5.000 barras procesadas en 1.411 ms (límite orientativo: 50 ms)

 ✓ tests/welford.test.ts (16 tests) 830ms
   ✓ Welford ponderado (AVWAP y bandas) > Referencia independiente (fixtures) > verifica contra fixture independiente: case_a_large_prices_large_volumes (5.000 barras con precios ~60.000 y volúmenes grandes (semilla fija))  748ms
 ✓ tests/dataNormalize.test.ts (44 tests) 606ms
 ✓ tests/optionsPieza50_3Integrity.test.ts (13 tests) 798ms
   ✓ Pieza 50.3 — American deep ITM/OTM exacto, dS adaptativo corto y cap IV > integración MarketRuntime: Put deep ITM con IV explosiva jamás devuelve Delta -0.66 ni IV 1.000%  303ms
   ✓ Pieza 50.3 — Buy-Write y Cobertura Sintética con gate DTE < 3 > integración MarketRuntime: /api/options/expiry 30 DTE con Buy-Write/Cobertura propios aunque el front sea 0DTE  427ms
 ✓ tests/liveAdaptersIntegrity.test.ts (22 tests) 3096ms
   ✓ P0-1 · Data912 REST integrity and BMB BBO isolation (D9-01..D9-07, BM-01..BM-03) > D9-01 & D9-02: sets bymaTimestampSec = null when Data912 omits date/updated_at or sends an invalid date (never HTTP receive time or cache headers)  1850ms
   ✓ P0-1 · Data912 REST integrity and BMB BBO isolation (D9-01..D9-07, BM-01..BM-03) > D9-04: payload with only q_op produces nominalVolume = null (never trade count as volume)  346ms
   ✓ P0-1 · Data912 REST integrity and BMB BBO isolation (D9-01..D9-07, BM-01..BM-03) > D9-07: captures Data912 HTTP cache headers (distinguishing age "0" from absent), strips auth/cookies, and leaves DTO intact  306ms
 ✓ tests/usOptionsIntelligenceExport.test.ts (9 tests) 817ms
 ✓ tests/sessionKeyLevels.test.ts (70 tests) 930ms
   ✓ S1-6 independent zoneinfo/calendar/set-coverage oracle > backend uses only the ordinary historical requests; changing OR and viewport adds zero requests  330ms
 ✓ tests/optionsPiezaQ2UsExpiryTime.test.ts (59 tests) 1269ms
 ✓ tests/chartVisualPolish.test.ts (4 tests) 901ms
   ✓ Ajustes visuales quirúrgicos del gráfico panorámico > corta el segmento de Session VWAP exactamente en el cambio de sesión y ejecuta walkLine real de LWC 5.3.0  886ms
stdout | tests/ema.test.ts > EMA (SPEC punto 2) > Referencia independiente (fixtures) > reporta la máxima diferencia relativa observada contra el fixture
[EMA Fixture Reference Report] Max relative difference: 5.6762e-15

stdout | tests/ema.test.ts > EMA (SPEC punto 2) > Comprobación cruzada con pandas (segundo fixture) > coincide con pandas.ewm(span=N, adjust=False) desde la barra 1000
[EMA pandas Cross-Check Report] pandas 3.0.2, desde índice 1000: max relative difference 1.0432e-7

stdout | tests/ema.test.ts > EMA (SPEC punto 2) > projectLiveEma > encadenar la EMA del tick anterior NO da el mismo resultado (error que se evita)
[projectLiveEma] directo=119.800000, encadenado=195.000000, diferencia=75.200000

stdout | tests/ema.test.ts > EMA (SPEC punto 2) > emaWarmupWeight > emaWarmupWeight(200, 1000) es aproximadamente 4.54e-5
[emaWarmupWeight] (199/201)^1000 = 4.539615e-5

stdout | tests/ema.test.ts > EMA (SPEC punto 2) > Rendimiento > procesa 5.000 cierres para los 4 periodos y reporta el tiempo medido
[EMA Performance Benchmark] 5.000 cierres x 4 periodos (9, 21, 50, 200) en 0.483 ms

 ✓ tests/ema.test.ts (34 tests) 1386ms
   ✓ EMA (SPEC punto 2) > Comprobación cruzada con pandas (segundo fixture) > coincide con pandas.ewm(span=N, adjust=False) desde la barra 1000  404ms
 ✓ tests/dr7ConfluenceUi.test.ts (6 tests) 656ms
   ✓ Pieza F2-6 · DR-7 Confluence ViewModel, Panel SSR & Perf-3 UI Hygiene > 5. Render SSR + Higiene UI en los 4 escenarios (VALID, BYMA_LITE, ABSTAIN y null/undefined)  422ms
 ✓ tests/perf1BridgePublicationIntegrity.test.ts (3 tests) 783ms
   ✓ Perf-1 Bridge Publication Integrity (Borders B1 / B2 / B3) > B2: currentFactState consulta pendingPointFactsBySymbol cuando previous === undefined  350ms
 ✓ tests/massiveRestPoolAndWsConnectionLimitIntegrity.test.ts (14 tests) 981ms
   ✓ Pieza 0A — MarketRuntime end-to-end integration (pools, WS standby & Tradier intact) > routes MarketRuntime /stocks WS standby, /options WS on MASSIVE_API_KEY, getUnusual on OPTIONS_REST only, and Tradier untouched  604ms
 ✓ tests/dataLoader.test.ts (89 tests) 570ms
 ✓ tests/stockDetailAndFeedStability.test.ts (9 tests) 1092ms
   ✓ Pieza 43 — negociación REST 401 Tradier, circuit-breaker AUTH_INVALID y fallback FMP en GGAL Specialist > GGAL Specialist cae a FMP_ENTERPRISE ante Tradier 401 sin emitir error rojo Tradier ADR NBBO  750ms
   ✓ Pieza 43 — AR 4h/1h -> 1D fallback y normalización L1/L2 en ArgentinaMarketRuntime > sirve BMA 4h y 1h haciendo fallback a 1D y limpia BID/ASK con precio 0 + puntas L2 inválidas  311ms
 ✓ tests/optionsPieza50_2AllExpiries.test.ts (8 tests) 35534ms
   ✓ Pieza 50.2 — Catálogo 100 % de vencimientos US/OPRA con anclas y caché TTL 12 min > expone 32 vencimientos (0DTE→LEAPS 746 DTE) con 6 anclas loaded:true y sirve el catálogo desde caché  7674ms
   ✓ Pieza 50.2 — Carga on-demand por vencimiento (`/api/options/expiry`) > carga LEAPS 2028-01-21 sin recalcular barras/MTF/macro, cachea 15s y acota Tradier a esa fecha  8563ms
   ✓ Pieza 50.2 — Tope estricto de 1.000 suscripciones WS con evicción LRU > navega 30 vencimientos (30×40 contratos) sin superar 1.000 y suscribe los 40 ATM del activo  19098ms
 ✓ tests/realtimePropagation.test.ts (2 tests) 515ms
   ✓ WebSocket tick propagation > propagates AR/US ticks and recomputes FX in under 300 ms  472ms
 ✓ tests/ggalSpecialist.test.ts (13 tests) 410ms
 ✓ tests/stockDetailUnified.test.ts (21 tests) 17243ms
   ✓ Stock Detail Backend DTO Extensions (offline) > exposes ema9/ema50/ema200 on /api/bars and NBBO + benchmarkBars1d on /api/snapshot even without option contracts  11844ms
   ✓ Pieza 37 — deep history, AR indicators and Tradier symbol prune > loads 1250 daily and 1000 intraday US bars with EMA200 and AVWAP bands for IREN  430ms
   ✓ Pieza 38 — /api/bars enruta velas reales ARS (Panel Líder / CEDEARs) > serves GGAL &market=AR 1D with real ARS bars, ema200 and avwap populated (never empty)  3284ms
   ✓ Pieza 38 — /api/bars enruta velas reales ARS (Panel Líder / CEDEARs) > serves NVDA CEDEAR &market=AR in ARS and keeps plain NVDA unambiguous on the US route  637ms
   ✓ Pieza 38 — /api/bars enruta velas reales ARS (Panel Líder / CEDEARs) > responds 503 NO_BARS_DATA honestly when AR history is missing or intraday is requested  498ms
 ✓ tests/initialLogicalZoomNavigation.test.ts (4 tests) 1940ms
   ✓ Pieza 1 — initial logical zoom and existing hydration lifecycle > applies the real effect once per instrument/TF, preserves manual context on corrections, and ignores stale hydration  1601ms
   ✓ Pieza 1 — initial logical zoom and existing hydration lifecycle > executes the actual REST effect: aborts superseded requests and publishes only the current generation  326ms
 ✓ tests/piezaM3M4OpraOratsIntegrity.test.ts (14 tests) 538ms
   ✓ M3 · OPRA Q/T > runs the worker message protocol with a loopback WebSocket and recycles the actual transferable  322ms
 ✓ tests/avwapInstitutionalUi.test.ts (6 tests) 320ms
 ✓ tests/chartPieza50_4Structural.test.ts (5 tests) 378ms
 ✓ tests/optionsPieza46_1ZeroDteFixes.test.ts (8 tests) 614ms
   ✓ Pieza 46.1 — referencia Python independiente e integración > 6. densidad BL endurecida: filtrado, PCHIP, grilla uniforme y área = 1  502ms
stdout | tests/terminalConfluence.test.ts > Pieza 12 — Intraday Realized Vol (5m RTH), VRP, Terminal Confluence & JSON-Safe Serializer > matches all 5 independent Python confluence + serialization scenarios (< 1e-12) with deepFreeze
[terminalConfluence.test] Fixture precision summary: 478 scalars checked, maxAbsDiff=1.388e-16, maxRelDiff=3.433e-14 (limit <= 1e-12)

 ✓ tests/terminalConfluence.test.ts (7 tests) 347ms
stdout | tests/structureOptimizer.test.ts > Pieza 18 (Motores 4 y 10): Spatial Confluence, RS/Catalysts & Option Structure Optimizer
[structureOptimizer.test] Fixture precision summary: 1887 scalars checked, maxRelDiff(|x|>=1e-6)=1.368e-15, maxNearZeroAbsDiff=0.000e+0, maxAbsDiff=7.276e-12 (limit < 1e-11)

 ✓ tests/structureOptimizer.test.ts (9 tests) 269ms
stdout | tests/mtfCvd.test.ts > Pieza 10 — Multi-Timeframe Cascade Structure & CVD Passive Absorption
[mtfCvd.test] Fixture precision summary: 913 scalars checked, maxAbsDiff=5.684e-13, maxRelDiff=1.137e-13 (limit < 1e-11)

 ✓ tests/mtfCvd.test.ts (14 tests) 215ms
 ✓ tests/massiveStocksStream.test.ts (10 tests) 334ms
stderr | tests/fmpEnterpriseAndArgyStream.test.ts > Pieza 41.2 — bootstrap explícito del .env raíz > aplica override:true aunque process.env tenga la variable vacía
◇ injected env (1) from ..\..\..\..\..\Users\flesi\AppData\Local\Temp\qot-env-bootstrap-qUiMcL\.env

stdout | tests/optionsData.test.ts > Capa de datos de Opciones (Pieza 1) > Referencia independiente: normalizeOptionContracts > reporta diferencia numérica máxima <= 1e-12 en contratos
[Options Contracts Fixture] Max numeric difference: 0.0000e+0

stderr | tests/fmpEnterpriseAndArgyStream.test.ts > Pieza 41.2 — bootstrap explícito del .env raíz > carga .env.local después de .env con override:true
◇ injected env (2) from ..\..\..\..\..\Users\flesi\AppData\Local\Temp\qot-env-local-ajcj6D\.env
◇ injected env (1) from ..\..\..\..\..\Users\flesi\AppData\Local\Temp\qot-env-local-ajcj6D\.env.local

stdout | tests/optionsData.test.ts > Capa de datos de Opciones (Pieza 1) > Referencia independiente: normalizeOptionChainSnapshot > reporta diferencia numérica máxima <= 1e-12 en snapshots
[Options Snapshot Fixture] Max numeric difference: 0.0000e+0

stdout | tests/optionsExposure.test.ts > Dealer Exposure Engine (Pieza 6)
[optionsExposure.test] maxRelDiff=2.279e-12, maxNearZeroAbsDiff=1.756e-15

 ✓ tests/optionsExposure.test.ts (5 tests) 410ms
 ✓ tests/optionsData.test.ts (20 tests) 305ms
 ✓ tests/fmpEnterpriseAndArgyStream.test.ts (38 tests) 335ms
stdout | tests/macroData.test.ts
[Pieza 4 macroData] 218 numeric comparisons vs Python reference: maxAbsDiff=2.255e-15, maxRelDiff=2.255e-15

 ✓ tests/macroData.test.ts (15 tests) 172ms
stdout | tests/liveWs.test.ts > liveBarConsolidator — pure forming-bar and rebroadcast state machine > matches Python fixture scenario 5: pure live indicator projections (EMA, Session VWAP, AVWAP)
[liveWs.test] maxAbsDiff vs Python fixture = 1.860e-14

 ✓ tests/liveWs.test.ts (12 tests) 163ms
 ✓ tests/yAxisAutoscaleProtection.test.ts (9 tests) 293ms
 ✓ tests/optionsPieza50QuantSuite.test.ts (10 tests) 132ms
stdout | tests/openingAuction.test.ts > Pieza 9 — Opening Auction & Pre-Market Microstructure (04:00 - 10:30 ET)
[openingAuction.test] Fixture precision summary: 271 scalars checked, maxAbsDiff=5.821e-11, maxRelDiff=1.303e-16 (limit <= 1e-9)

 ✓ tests/openingAuction.test.ts (16 tests) 100ms
stdout | tests/optionsFlowPin.test.ts > Pieza 16: OPRA Options Order Flow, MAD Anomalies & GEX/Charm Pin Tracker
[optionsFlowPin.test] Fixture precision summary: 292 scalars checked, maxRelDiff(|x|>=1e-6)=9.499e-13, maxNearZeroAbsDiff=2.645e-17, maxAbsDiff=2.042e-5 (limit < 1e-11)

 ✓ tests/optionsFlowPin.test.ts (9 tests) 76ms
stdout | tests/amtFvgLeeReady.test.ts > Pieza 15 — AMT Volume Profile / Naked POCs, Quantitative FVG / FOB & Lee-Ready / L1 Book
[amtFvgLeeReady.test] Fixture precision summary: 281 scalars checked, maxAbsDiff=1.421e-14, maxRelDiff=3.221e-16 (limit < 1e-11)

 ✓ tests/amtFvgLeeReady.test.ts (6 tests) 84ms
 ✓ tests/optionsPieza46Execution.test.ts (8 tests) 157ms
 ✓ tests/iolFeedAdapter.test.ts (4 tests) 96ms
 ✓ tests/volAnalyticsSuite.test.ts (11 tests) 96ms
 ✓ tests/primaryEcoL2.test.ts (7 tests) 122ms
 ✓ tests/perfPhase2WorkerSoaAndDomRegistry.test.ts (9 tests) 165ms
stdout | tests/optionsAmerican.test.ts > Pieza 3: Bivariate Normal, Put-Call Forward Parity, Bjerksund-Stensland 2002 & Discrete CRR
[optionsAmerican] comparisons=159 maxForwardDiff=0.000e+0 maxBs02VsPyDiff=4.405e-13 max1stOrderGreekRelDiff=4.606e-10 max2ndOrderFdAbsDiff=8.242e-7 maxCrrDiscreteVsPyDiff=3.553e-15 maxIvDiff=1.926e-12 maxBs02VsCrrRichardsonDiff=1.588e-1 (0.0326% of K)

 ✓ tests/optionsAmerican.test.ts (12 tests) 75ms
 ✓ tests/extendedHoursFmpTradier.test.ts (6 tests) 89ms
 ✓ tests/perf1StreamDeltaIsolation.test.ts (3 tests) 87ms
 ✓ tests/feedsHealthMonitor.test.ts (54 tests) 58ms
 ✓ tests/optionsPieza45Sanitization.test.ts (8 tests) 78ms
 ✓ tests/avwapAnchorsPieza50_7.test.ts (8 tests) 48ms
stdout | tests/divergencesBreadth.test.ts > Pieza 11 — RSI/SMT Divergences & Market Breadth / VIX-SKEW Regime
[divergencesBreadth.test] Fixture precision summary: 411 scalars checked, maxAbsDiff=0.000e+0, maxRelDiff=0.000e+0 (limit < 1e-11)

 ✓ tests/divergencesBreadth.test.ts (18 tests) 68ms
 ✓ tests/ggalSpecialistLiveStream.test.ts (14 tests) 101ms
 ✓ tests/dataAlignment.test.ts (13 tests) 46ms
 ✓ tests/intradayTriggersSweepsFvgIfvg.test.ts (5 tests) 65ms
 ✓ tests/ggalInstitutionalEngines.test.ts (7 tests) 53ms
 ✓ tests/bmbInversionesSignalR.test.ts (11 tests) 51ms
stdout | tests/probDivergenceSynth.test.ts > Pieza 17 — Divergencia Probabilística (P vs Q), Colas >3σ, Cono y Tasas Implícitas del Sintético
[probDivergenceSynth.test] Fixture precision summary: 366 scalars checked, maxAbsDiff=1.327e-8, maxRelDiff=4.255e-14 (limit <= 1e-11)

 ✓ tests/probDivergenceSynth.test.ts (5 tests) 72ms
 ✓ tests/ggalTechnicalIndicators.test.ts (5 tests) 40ms
stdout | tests/volSurface.test.ts > volSurface & volMetrics (Pieza 5)
[volSurface.test] maxAbsDiff vs Python fixture = 9.004e-11

 ✓ tests/volSurface.test.ts (6 tests) 118ms
stdout | tests/optionsBsm.test.ts > Black-Scholes-Merton (BSM) engine vs Python reference > matches price, all 1st/2nd-order Greeks, arbitrage bounds, and IV round-trips within 1e-9
[BSM Fixture Report] Max relative diff: 1.4844e-11, Max near-zero abs diff: 1.5526e-24

stdout | tests/optionsBsm.test.ts > Black-76 futures/VIX engine vs Python reference > matches price, all Greeks (positive gamma/vega on deep ITM VIX), and IV round-trips within 1e-9
[Black-76 Fixture Report] Max relative diff: 1.1211e-11

 ✓ tests/optionsBsm.test.ts (9 tests) 74ms
 ✓ tests/piezaM1M2TemporalFeedIntegrity.test.ts (49 tests) 125ms
 ✓ tests/volumeProfileNodesHvnLvn.test.ts (11 tests) 75ms
 ✓ tests/dataRetry.test.ts (9 tests) 46ms
 ✓ tests/avwapPieza50_7Structural.test.ts (7 tests) 28ms
stdout | tests/unusualTrades.test.ts > normalizeUnusualTrades & loadUnusualTrades (Pieza 8) > matches Python fixture across paginated load, ns->s conversion, SPXW/GME1 roots, and NaN adjusted multiplier hygiene
[unusualTrades.test] maxAbsDiff vs Python fixture = 0.000e+0

 ✓ tests/unusualTrades.test.ts (4 tests) 30ms
 ✓ tests/liveReconcilerPieza50_8.test.ts (8 tests) 26ms
 ✓ tests/autoAvwapIntradayProjection.test.ts (70 tests) 21ms
 ✓ tests/perf1ChartIncrementalGuards.test.ts (5 tests) 38ms
 ✓ tests/builderExpiry.test.ts (9 tests) 13ms
 ✓ tests/stockDetailChartNavigation.test.ts (6 tests) 11ms
 ✓ tests/liveCalendarPieza50_8.test.ts (7 tests) 17ms
 ✓ tests/perf1ProjectorsEquivalence.test.ts (2 tests) 14ms
 ✓ tests/bmbFeedAdapter.test.ts (6 tests) 28ms
 ✓ tests/liveWeeklyEmaPieza50_8.test.ts (6 tests) 15ms
 ✓ tests/retry.test.ts (28 tests) 8ms
 ✓ tests/avwapConfluenceAudit.test.ts (5 tests) 11ms
 ✓ tests/dlrForwardToForward.test.ts (2 tests) 6ms
 ✓ tests/setup.test.ts (1 test) 9ms

⎯⎯⎯⎯⎯⎯ Failed Suites 1 ⎯⎯⎯⎯⎯⎯⎯

 FAIL  tests/avwapInstitutionalCore.test.ts [ tests/avwapInstitutionalCore.test.ts ]
Error: ENOENT: no such file or directory, open 'C:\dev\QuantOptionsTerminal\research\structural_context\.verify-workspace\research\avwap_oracle\spec\golden_fixtures\avwap_phase2_golden_fixtures.json'
 ❯ readJsonFile tests/avwapInstitutionalCore.test.ts:258:21
    256| function readJsonFile(relativePathFromRoot: string): unknown {
    257|   const fullPath = path.resolve(process.cwd(), relativePathFromRoot);
    258|   return JSON.parse(readFileSync(fullPath, 'utf-8'));
       |                     ^
    259| }
    260| 
 ❯ tests/avwapInstitutionalCore.test.ts:261:16

⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/1]⎯


 Test Files  1 failed | 120 passed (121)
      Tests  1721 passed (1721)
   Start at  19:51:11
   Duration  45.94s (transform 25.57s, setup 0ms, collect 84.75s, tests 310.10s, environment 60ms, prepare 35.15s)

```

### Intento de npm 3: timeout de un test REST existente con concurrencia por defecto

Código de salida: 1

```text

> quant-options-terminal@0.1.0 verify
> npm run typecheck && npm run lint && npm run test


> quant-options-terminal@0.1.0 typecheck
> tsc --noEmit


> quant-options-terminal@0.1.0 lint
> eslint .


> quant-options-terminal@0.1.0 test
> vitest run --testTimeout=15000


 RUN  v3.2.7 C:/dev/QuantOptionsTerminal/research/structural_context/.verify-workspace

 ✓ tests/avwapInstitutionalCore.test.ts (8 tests) 85ms
stdout | tests/f34VolatilityConesAndVrpCore.test.ts > Pieza F3-4 — Motor Causal de Volatilidad, Log-HAR-RV, Conos Causales y VRP (DR-1 Core) > cumple paridad <= 1e-9 en estimadores OHLC diarios, Yang-Zhang, timeScaled, saltos overnight y barras corruptas
[F3-4 Estimators Parity] scalars=961 maxAbsDiff=2.220e-16

stdout | tests/f34VolatilityConesAndVrpCore.test.ts > Pieza F3-4 — Motor Causal de Volatilidad, Log-HAR-RV, Conos Causales y VRP (DR-1 Core) > cumple paridad <= 1e-9 en Log-HAR-RV (H in {2,5,10,15}, rolling 252, BYMA_LITE DEGRADED y ABSTAIN)
[F3-4 Log-HAR-RV Parity] scalars=861 maxAbsDiff=1.554e-13

stdout | tests/f34VolatilityConesAndVrpCore.test.ts > Pieza F3-4 — Motor Causal de Volatilidad, Log-HAR-RV, Conos Causales y VRP (DR-1 Core) > cumple paridad <= 1e-9 en Conos Causales ({2,5,10,15,21,60}, 4 regímenes + INSUFFICIENT_HISTORY) y VRP
[F3-4 Cones & VRP Parity] scalars=354 maxAbsDiff=2.220e-16

 ✓ tests/f34VolatilityConesAndVrpCore.test.ts (6 tests) 4432ms
   ✓ Pieza F3-4 — Motor Causal de Volatilidad, Log-HAR-RV, Conos Causales y VRP (DR-1 Core) > regenera fixtures/dr1_volatility_vrp_reference.json byte-a-byte en os.tmpdir() sin mutar el repo  3686ms
 ✓ tests/stockDetailUnified.test.ts (21 tests) 3763ms
   ✓ Stock Detail Backend DTO Extensions (offline) > exposes ema9/ema50/ema200 on /api/bars and NBBO + benchmarkBars1d on /api/snapshot even without option contracts  2056ms
   ✓ Pieza 38 — /api/bars enruta velas reales ARS (Panel Líder / CEDEARs) > serves GGAL &market=AR 1D with real ARS bars, ema200 and avwap populated (never empty)  569ms
   ✓ Pieza 38 — /api/bars enruta velas reales ARS (Panel Líder / CEDEARs) > serves NVDA CEDEAR &market=AR in ARS and keeps plain NVDA unambiguous on the US route  321ms
stdout | tests/f37Dr1VolatilityContextIntegration.test.ts > Pieza F3-7 · Contexto de Volatilidad DR-1 Nivel 1 (Paridad Python, Gobernanza, HTTP Offline, SSR UI y Perf-3) > 1. Paridad <= 1e-9 contra oráculo independiente Python stdlib en los 9 casos + determinismo byte-a-byte no mutante en os.tmpdir()
[F3-7 Python Oracle Parity] totalScalars=585 globalMaxAbsDiff=2.931e-14 nanMaskChecked=90
  - case_1_us_full_valid_rich_iv|status=VALID|vrp=VALID/RICH_IV|scalars=75|maxAbsDiff=6.439e-15
  - case_2_us_index_low_vol_valid_fair_iv|status=VALID|vrp=VALID/FAIR_IV|scalars=75|maxAbsDiff=2.931e-14
  - case_3_us_full_ma_iv_absolute_floor_collapse|status=BLOCKED_IV_COLLAPSE|vrp=BLOCKED_IV_COLLAPSE/UNKNOWN|scalars=71|maxAbsDiff=6.661e-16
  - case_4_us_full_ma_iv_ratio_collapse|status=BLOCKED_IV_COLLAPSE|vrp=BLOCKED_IV_COLLAPSE/UNKNOWN|scalars=71|maxAbsDiff=7.938e-15
  - case_5_us_full_stale_orats_iv30|status=DEGRADED|vrp=ABSTAIN/UNKNOWN|scalars=71|maxAbsDiff=5.551e-17
  - case_6_us_full_missing_orats_iv30|status=DEGRADED|vrp=ABSTAIN/UNKNOWN|scalars=65|maxAbsDiff=1.971e-15
  - case_7_adr_dual_valid|status=VALID|vrp=VALID/CHEAP_IV|scalars=75|maxAbsDiff=3.886e-16
  - case_8_byma_lite_degraded_time_scaled|status=DEGRADED|vrp=NOT_SUPPORTED/UNKNOWN|scalars=63|maxAbsDiff=5.551e-17
  - case_9_byma_lite_abstain_and_short_history|status=ABSTAIN|vrp=NOT_SUPPORTED/UNKNOWN|scalars=19|maxAbsDiff=0.000e+0

 ✓ tests/restHistoricalWindow.test.ts (20 tests) 8037ms
   ✓ Pieza 50.5 — Runtime REST: intradía RTH/extendido y paginación FMP > 5m extendido usa el paginador FMP dentro del rango planificado y conserva Pre/After  1165ms
   ✓ Pieza 50.5 — Runtime REST: intradía RTH/extendido y paginación FMP > 5m RTH no pide `extended=true`, filtra RTH y la ventana escala por densidad (30 vs 18 días)  1771ms
   ✓ Pieza 50.5 — Runtime REST: intradía RTH/extendido y paginación FMP > 1h RTH usa 7 ventanas por sesión y 1h extendido 16, manteniendo el rango suficiente  982ms
   ✓ Pieza 50.5 — Runtime REST: intradía RTH/extendido y paginación FMP > 4h conserva sesión extendida aunque se pida rthOnly (getBars lo desactiva)  341ms
   ✓ Pieza 50.5 — Runtime REST: intradía RTH/extendido y paginación FMP > ordena y deduplica la combinación de ventanas solapadas del paginador FMP  948ms
   ✓ Pieza 50.5 — Runtime REST: intradía RTH/extendido y paginación FMP > ante 5xx stable cae a legacy sin rango y el merge acota al rango planificado  1010ms
 ✓ tests/bymaRatesAndAmericanPricingIntegrity.test.ts (17 tests) 8134ms
   ✓ P0-2 · Grupo E — Datos inválidos, cotas de no arbitraje, cero iteraciones y ausencia de fallbacks a cero > no inventa localRateCont = 0 en GgalSpecialistRuntime.getParityGap cuando faltan todos los benchmarks ARS  330ms
   ✓ P0-2 · Grupo F — Reproducibilidad determinista e independencia del oráculo Python > regenera fixtures/byma_rates_pricing_reference.json byte a byte idéntico sin NaN/Infinity ni dependencias TypeScript  7497ms
 ✓ tests/f32GgalPreTradeSizingOverlay.test.ts (4 tests) 9186ms
   ✓ Pieza F3-2 · Overlay Determinista de Sizing y Estrés de Margen en GGAL Specialist > 1. Paridad <= 1e-9 contra fixtures/ggal_pretrade_sizing_reference.json (9 casos), NaN en memoria, inmutabilidad y determinismo byte-a-byte  5007ms
   ✓ Pieza F3-2 · Overlay Determinista de Sizing y Estrés de Margen en GGAL Specialist > 3. Integración HTTP 100 % offline en GET /api/ar/ggal-specialist/margin-risk y GET /api/ar/ggal-specialist/overview (LIVE L2, STALE_DATA_LOCK, MISSING_AFORO y EOD_CIERRE)  2862ms
   ✓ Pieza F3-2 · Overlay Determinista de Sizing y Estrés de Margen en GGAL Specialist > 4. Render SSR (renderToStaticMarkup), higiene UI (tabular-nums, font-mono-num, —) y preservación Perf-3 en mod-ggal  1312ms
 ✓ tests/f37Dr1VolatilityContextIntegration.test.ts (4 tests) 11348ms
   ✓ Pieza F3-7 · Contexto de Volatilidad DR-1 Nivel 1 (Paridad Python, Gobernanza, HTTP Offline, SSR UI y Perf-3) > 1. Paridad <= 1e-9 contra oráculo independiente Python stdlib en los 9 casos + determinismo byte-a-byte no mutante en os.tmpdir()  6426ms
   ✓ Pieza F3-7 · Contexto de Volatilidad DR-1 Nivel 1 (Paridad Python, Gobernanza, HTTP Offline, SSR UI y Perf-3) > 2. Auditoría estática y runtime de gobernanza Nivel 1 (CONTEXT_ONLY_LEVEL_1, cero tokens prohibidos, F3-4 intacto)  964ms
   ✓ Pieza F3-7 · Contexto de Volatilidad DR-1 Nivel 1 (Paridad Python, Gobernanza, HTTP Offline, SSR UI y Perf-3) > 3. Integración HTTP 100 % offline en GET /api/snapshot (US con ORATS, sin ORATS y OPA/M&A IV collapse) y GET /api/ar/stock (BYMA_LITE DEGRADED, ABSTAIN, GGAL, historial corto y EOD_CIERRE)  3106ms
   ✓ Pieza F3-7 · Contexto de Volatilidad DR-1 Nivel 1 (Paridad Python, Gobernanza, HTTP Offline, SSR UI y Perf-3) > 4. Render SSR (renderToStaticMarkup), higiene UI/código y verificación Perf-3 en web/dist/.vite/manifest.json  850ms
 ✓ tests/perf3BundleCodeSplittingStartup.test.ts (7 tests) 6529ms
   ✓ Perf-3 · Code-Splitting, Arranque Inicial y Reconexión Worker > Bloque 1: paridad 100 % de decisiones puras contra referencia Python independiente  308ms
   ✓ Perf-3 · Code-Splitting, Arranque Inicial y Reconexión Worker > Bloque 2: fronteras dinámicas AST sin imports estáticos regresivos ni ciclos indirectos  1110ms
   ✓ Perf-3 · Code-Splitting, Arranque Inicial y Reconexión Worker > Bloque 4: cero efectos secundarios financieros al importar módulos diferidos e identidad singleton única  4941ms
 ✓ tests/ggalSpecialistServer.test.ts (8 tests) 12440ms
   ✓ GGAL Specialist Backend Integration (Pieza 21) > sirve los 7 endpoints HTTP LIVE con cálculos puros reales, ingesta Anexo B IAMC y grabador 20s sin NaN ni fugas  2762ms
   ✓ GGAL Specialist Backend Integration (Pieza 21) > opera 24/7 en modo explícito EOD_CIERRE los fines de semana sin STALE_DATA_LOCK ni mocks  915ms
   ✓ GGAL Specialist Backend Integration (Pieza 21) > dispara STALE_DATA_LOCK cuando los feeds en vivo superan la tolerancia, rechaza métodos 405 y oculta secretos  919ms
   ✓ GGAL Specialist Backend Integration (Pieza 21) > resuelve CER dinámico BCRA, suprime 502 BYMA en cierre y habilita proxy Structure + StrategySelector default 0  1853ms
   ✓ GGAL Specialist Backend Integration (Pieza 21) > expone atmIvPct en /api/ar/overview, agresionTicks y Gamma/IV finita en Puts ITM sin NaN  472ms
   ✓ GGAL Specialist Backend Integration (Pieza 21) > mapea BI/OF, OI y TV/NV en PrimaryRofexClient vía snapshots WS smd (sin loops REST) y expone Confluencia <=0.35 ATR, nivel cercano y agresionTicks en MarketRuntime US  401ms
   ✓ GGAL Specialist Backend Integration (Pieza 21) > unwraps nested BCRA v4.0 detalle CER, extrapola alas OPRA z<-1/z>+1 en VIOLATION_BYMA_COMPRESSED y calcula flujo EOD rueda previa  2707ms
   ✓ GGAL Specialist Backend Integration (Pieza 21) > sirve dual-chart con SWR 15s, cold start no bloqueante y revalidación single-flight  2368ms
 ✓ tests/argentinaServer.test.ts (15 tests) 13110ms
   ✓ Argentina server math, BYMA options, /api/ar/* routes & US options upgrades > serves all /api/ar/* HTTP endpoints cleanly from offline Data912 + OpenBYMA + BCRA + ArgentinaDatos mocks  936ms
   ✓ Argentina server math, BYMA options, /api/ar/* routes & US options upgrades > computes analytical forward fallback (< 3 parity pairs) and ±25% deep Put Wall in US MarketRuntime  448ms
   ✓ Argentina server math, BYMA options, /api/ar/* routes & US options upgrades > activates 24/7 EOD_CIERRE fallback on empty live feeds, expands 20/14/13 universe & wires Piezas 15-18 engines (Pieza 19)  3076ms
   ✓ Universo EE.UU. (~73 acciones), 6 paneles analíticos AR/US y Radar CEDEARs/ADRs > loads expanded ~73-stock US universe across 8 sectors via Massive snapshot + 1D bars with SPY beta and 40D analytics  891ms
   ✓ Universo EE.UU. (~73 acciones), 6 paneles analíticos AR/US y Radar CEDEARs/ADRs > enriches Monitoreo Acciones AR 6 panels and CEDEARs/ADRs with Vol. Relativo, VI 30d (OPRA/RV30), Desfase ARS vs. CCL & honest null degradation  1688ms
   ✓ Cascada MEP/CCL/Canje, Curva Tasas + SPY EOD_CLOSE_REF, Batch 73 US y Analítica 260D > comparte cascada MEP, CCL Mediano y Canje entre /api/ar/overview y /api/ar/macro (Data912 -> AL30/GD30 EOD -> ArgentinaDatos)  930ms
   ✓ Cascada MEP/CCL/Canje, Curva Tasas + SPY EOD_CLOSE_REF, Batch 73 US y Analítica 260D > resuelve NY Fed SOFR + FRED UST 2Y/10Y + I:SKEW 1D + OPRA SPY EOD_CLOSE_REF en fin de semana  510ms
   ✓ Cascada MEP/CCL/Canje, Curva Tasas + SPY EOD_CLOSE_REF, Batch 73 US y Analítica 260D > sirve /api/us/panel-analytics y /api/ar/monitoring?panel=acciones con batch 73 US, fallback 1D, tradedVolumeUsd y series 260D/40R/60R  3958ms
 ✓ tests/pieza0BMassiveHistoricalIntegrity.test.ts (23 tests) 15649ms
   ✓ Pieza 0B — independent calendar, policies and weighted moments > matches Massive and FMP plans independently, preserving provider-specific lookback  328ms
   ✓ Pieza 0B — independent calendar, policies and weighted moments > conserves OHLCV, provenance, PV/V/P2V at all buckets including early final partial hour  2405ms
   ✓ Pieza 0B — HTTP pools, pagination, cache and clean FMP fallback > matches '5m' RTH=false independent counts, warm-up, cold and hot cache  440ms
   ✓ Pieza 0B — HTTP pools, pagination, cache and clean FMP fallback > matches '5m' RTH=true independent counts, warm-up, cold and hot cache  435ms
   ✓ Pieza 0B — HTTP pools, pagination, cache and clean FMP fallback > matches '1h' RTH=true independent counts, warm-up, cold and hot cache  371ms
   ✓ Pieza 0B — HTTP pools, pagination, cache and clean FMP fallback > deduplicates concurrent consumers and reuses monthly 1m across TF without redownloading the prefix  353ms
   ✓ Pieza 0B — HTTP pools, pagination, cache and clean FMP fallback > recalculates native FMP floor after partial Massive failure, and direct FMP uses the same policy  1672ms
   ✓ Pieza 0B — HTTP pools, pagination, cache and clean FMP fallback > exhausts only authorized stocks slots before FMP, reports insufficient history explicitly  948ms
   ✓ Pieza 0B — HTTP pools, pagination, cache and clean FMP fallback > continues saturated base pages without next_url, and rejects unsafe pagination atomically  1851ms
   ✓ Pieza 0B — HTTP pools, pagination, cache and clean FMP fallback > caches FMP histories independently, incrementally refreshes, and cancels native FMP HTTP  2978ms
   ✓ Pieza 0B — HTTP pools, pagination, cache and clean FMP fallback > transports canonical provenance and compact moments through MarketRuntime without non-finite JSON  644ms
   ✓ Pieza 0B — HTTP pools, pagination, cache and clean FMP fallback > bounds retained observations across symbols and separates sessions and provider identities  1237ms
   ✓ Pieza 0B — HTTP pools, pagination, cache and clean FMP fallback > invalidates the closed prefix after an OHLC revision at the incremental seam  360ms
 ✓ tests/optionsPieza50_1Fixes.test.ts (7 tests) 16129ms
   ✓ Pieza 50.1 — Fixes US/OPRA: vencimientos, escalera EOD, spot alineado y var% (referencia Python <= 1e-9) > 6. Integración offline: multi-vencimiento, ?expiration=, spot alineado y var% (MarketRuntime) > carga los vencimientos curados (no solo los 2 primeros) y ?expiration= devuelve el pedido  16060ms
 ✓ tests/f24ValidationHarnessParity.test.ts (12 tests) 13746ms
   ✓ F2-4 · Regeneración Determinista Byte-a-Byte del Fixture de Paridad validation_harness > regenera fixtures/dr7_validation_harness_parity_reference.json idéntico byte-a-byte con allow_nan=False  13680ms
 ✓ tests/piezaQ3Q4UsStyleSurfaceIntegrity.test.ts (17 tests) 6756ms
   ✓ Pieza P1 Q3 — Integridad contractual OPRA y consistencia de modelo end-to-end > Q3-6: índice desconocido I:UNKNIDX sin estilo explícito queda UNKNOWN fail-closed (IV/Greeks bloqueados, excluido de exposición/flujo)  804ms
   ✓ Pieza P1 Q4 — Superficies sin cotizaciones fabricadas y controles de arbitraje fail-closed > Q4-3: cadena RTH líquida normal (>= 6 strikes BBO real, 2 vencimientos sin arbitraje) aprueba con exactitud  330ms
   ✓ Pieza P1 Q4 — Superficies sin cotizaciones fabricadas y controles de arbitraje fail-closed > Q4-4: fin de semana EOD (sábado weekday=6 y domingo weekday=7) usa EOD_CLOSE_REF con bid/ask null y spreadRatio null  699ms
   ✓ Pieza P1 Q4 — Superficies sin cotizaciones fabricadas y controles de arbitraje fail-closed > Q4-5: cadena RTH con solo 2 o 3 strikes con BBO válido rechaza superficie sin inventar puntas  544ms
   ✓ Pieza P1 Q4 — Superficies sin cotizaciones fabricadas y controles de arbitraje fail-closed > Q4-10: propagación HTTP /api/snapshot, /api/options/expiry, mapUsSnapshotToArOptions y GgalSpecialistRuntime  3095ms
 ✓ tests/f25Dr7ConfluenceIntegration.test.ts (6 tests) 7845ms
   ✓ F2-5 · Integración HTTP 100 % Offline en los 3 Endpoints Productivos (US, BYMA/AR y GGAL Specialist) > sirve dr7Confluence aditivo y JSON-safe en GET /api/snapshot, GET /api/ar/stock (GGAL + BYMA_LITE) y GET /api/ar/ggal-specialist/overview (LIVE y STALE_DATA_LOCK)  4541ms
   ✓ F2-5 · Reproducibilidad Determinista Byte-a-Byte e Independencia del Oráculo Python stdlib > regenera fixtures/dr7_confluence_bridge_reference.json byte-a-byte idéntico usando solo Python stdlib y allow_nan=False  3127ms
 ✓ tests/movingAveragePresetsVwmaMtf.test.ts (32 tests) 6088ms
   ✓ S1-8 independent Decimal oracle and fixed immutable VWMA ring > 'usd': every EMA/SMA/VWMA window agrees within absolute 1e-9  1133ms
   ✓ S1-8 independent Decimal oracle and fixed immutable VWMA ring > 'ars': every EMA/SMA/VWMA window agrees within absolute 1e-9  980ms
   ✓ S1-8 independent Decimal oracle and fixed immutable VWMA ring > 'constant': every EMA/SMA/VWMA window agrees within absolute 1e-9  708ms
   ✓ S1-8 independent Decimal oracle and fixed immutable VWMA ring > 'invalid': every EMA/SMA/VWMA window agrees within absolute 1e-9  647ms
   ✓ S1-8 real chart controller, source ownership and performance contracts > executes actual coalesced flush: two authoritative confirmations, cumulative replacement and no full writes  477ms
 ✓ tests/f31DirectionalSwingCore.test.ts (5 tests) 7610ms
   ✓ Pieza F3-1 — Motor Direccional Swing Causal (DR-3, 2–15 sesiones) > regenera fixtures/directional_swing_reference.json de forma determinista byte-a-byte con python  6925ms
   ✓ Pieza F3-1 — Motor Direccional Swing Causal (DR-3, 2–15 sesiones) > verifica invariante estricto de truncamiento causal bit-a-bit y ausencia de fuga futura ante perturbaciones en bars[t+1..]  308ms
 ✓ tests/serverRuntime.test.ts (8 tests) 7167ms
   ✓ serverRuntime — cache, ET TTL, redaction & HTTP/WS integration (offline) > serves /api/health, /api/snapshot, /api/bars, /api/unusual cleanly without NaN or secrets  3711ms
   ✓ serverRuntime — cache, ET TTL, redaction & HTTP/WS integration (offline) > computes Piezas 15-18 terminalEngines, supports EOD_CIERRE when closed, warmup() & /api/health warmupStatus (Pieza 19)  2507ms
   ✓ serverRuntime — cache, ET TTL, redaction & HTTP/WS integration (offline) > serializes NaN callVolume/putVolume in exposureSummary.byStrike as null without crashing snapshot  590ms
 ✓ tests/avwapCanonicalMultitemporal.test.ts (15 tests) 5541ms
   ✓ S1-4 — Decimal oracle, stable states and every equivalent close > 'november_early_close_ARS': all 1m/5m/15m/1H central/band closes match independently  804ms
   ✓ S1-4 — authoritative cumulative live snapshots (constant history cost) > executes the real flush and paint callbacks: five incremental updates, zero setData and no historical buffer  369ms
   ✓ S1-4 — backend DTO, existing prefix cache and honest AR degradation > bounds symbol generations and expires the closed prefix independently of tail refreshes  2429ms
   ✓ S1-4 — backend DTO, existing prefix cache and honest AR degradation > shares the canonical prefix across 1m/5m/15m/1H and rebuilds after an observed OHLC split revision  624ms
   ✓ S1-4 — backend DTO, existing prefix cache and honest AR degradation > live state size and work remain independent of historical buffer length  434ms
 ✓ tests/pitCalendarRatiosAndPersistence.test.ts (15 tests) 4769ms
   ✓ Pieza P1-4 — Calendarios causales, ratios PIT y persistencia histórica > 26.3 Resolución PIT de ratios ADR/CEDEAR e integración sin fallback estático > ArgentinaMarketRuntime resuelve ratios históricos por asOfUtcSec y anula CCL cuando el ratio no está cubierto  930ms
   ✓ Pieza P1-4 — Calendarios causales, ratios PIT y persistencia histórica > 26.4 Persistencia Anexo B IAMC multi-día, hidratación tras reinicio y causalidad PIT > ejecuta la secuencia completa de 9 pasos con hidratación exacta, CARRY_FORWARD_NO_TRADE y anti-look-ahead  1494ms
   ✓ Pieza P1-4 — Calendarios causales, ratios PIT y persistencia histórica > 26.5 Persistencia ivOnly, deduplicación por bucket/reinicio y aislamiento de errores I/O > evita duplicar por múltiples consumidores de caché y aísla fallos de I/O manteniendo HTTP 200  372ms
   ✓ Pieza P1-4 — Calendarios causales, ratios PIT y persistencia histórica > 26.6 Persistencia Kappa OU sin alterar fórmulas de calibración > persiste calibraciones finitas en GgalSpecialistRuntime, excluye NaN, deduplica tras reinicio y preserva fórmulas OU  1624ms
stdout | tests/f27PreTradeGuardrailIntegration.test.ts > Pieza F2-7 · Guardrail Pre-Trade L2 (WTB), CCL LOO y Compuerta BYMA_LITE > 1. Paridad <= 1e-9 contra fixtures/pretrade_guardrail_reference.json en los 9 casos + determinismo byte-a-byte con python
[F2-7 PreTrade Fixture Report] scalars=318 wtbMaxDiff=0.000e+0 cclMaxDiff=0.000e+0 gateMaxDiff=3.553e-14

 ✓ tests/adaptiveHistoricalWindow.test.ts (7 tests) 4505ms
   ✓ Pieza 1 — adaptive nominal budgets and effective session coverage (Python) > enumerates ET sessions across holidays, early close, DST and month boundaries without nominal padding  651ms
   ✓ Pieza 1 — adaptive nominal budgets and effective session coverage (Python) > hydrates exactly the effective early-close window, preserves explicit/cache identities and reports sparse warm-up  1493ms
   ✓ Pieza 1 — adaptive nominal budgets and effective session coverage (Python) > keeps the native daily endpoint and 1250 rows without extending the intraday calendar  468ms
   ✓ Pieza 1 — adaptive nominal budgets and effective session coverage (Python) > preserves adaptive session bounds, native floor and hot cache both directly in FMP and after Massive failure  308ms
   ✓ Pieza 1 — adaptive nominal budgets and effective session coverage (Python) > proves 14/28-day pages preserve the union, seam deduplication and native floor while reducing calls  1560ms
 ✓ tests/microstructureLoggerAndMarkout.test.ts (9 tests) 3804ms
   ✓ F2-3 · Event-Triggered Logger Real en os.tmpdir(), Deduplicación, I/O Isolation y Replay Bit-a-Bit > evicta el ring buffer de 120s, deduplica ventanas solapadas (touchOrdinal 1->2, 0 duplicados en .jsonl.gz), captura 5 clases y aísla errores I/O  604ms
   ✓ F2-3 · Determinismo byte-a-byte e independencia del oráculo Python > regenera fixtures/microstructure_logger_reference.json byte-a-byte idéntico usando solo stdlib Python y allow_nan=False  3024ms
stdout | tests/avwap.test.ts > AVWAP anclado (SPEC puntos 5 y 9) > Referencia independiente (fixtures) > reporta la máxima diferencia relativa observada contra el fixture
[AVWAP Fixture Reference] Max relative difference -> vwap: 1.8163e-15, stdDev: 1.4661e-11, cumVolume: 0.0000e+0, bands: 2.7397e-15

 ✓ tests/dr7MvpConfluenceAndDag.test.ts (12 tests) 2836ms
   ✓ F2-4 · Higiene DTO (toDtoNullable) y Regeneración Determinista Byte-a-Byte del Oráculo Python > regenera fixtures/dr7_mvp_confluence_reference.json byte-a-byte idéntico usando solo Python stdlib y allow_nan=False  2684ms
stdout | tests/avwap.test.ts > AVWAP anclado (SPEC puntos 5 y 9) > Rendimiento > mide 4.000 barras y una proyección en vivo con 500 y 5.000 barras previas
[AVWAP Performance] 4.000 barras en 35.111 ms; proyección en vivo: 0.3793 µs/call con 500 barras y 0.3142 µs/call con 5.000 barras

 ✓ tests/avwap.test.ts (33 tests) 3153ms
   ✓ AVWAP anclado (SPEC puntos 5 y 9) > Referencia independiente (fixtures) > verifica contra fixture independiente: a_equity_5m_dst MONTH visibleStart=0  305ms
   ✓ AVWAP anclado (SPEC puntos 5 y 9) > Referencia independiente (fixtures) > verifica contra fixture independiente: e_large_5000_bars FULL_HISTORY visibleStart=0  922ms
 ✓ tests/primaryBmbServer.test.ts (7 tests) 8204ms
   ✓ Primary ROFEX / BMB HomeBroker Connectors & Pure Math Parity > degrada explícitamente BMB Bridge y herramientas Python cuando falta pyhomebroker o BMB_PASSWORD, y usa curva BMB cuando está READY  8041ms
 ✓ tests/f27PreTradeGuardrailIntegration.test.ts (4 tests) 5893ms
   ✓ Pieza F2-7 · Guardrail Pre-Trade L2 (WTB), CCL LOO y Compuerta BYMA_LITE > 1. Paridad <= 1e-9 contra fixtures/pretrade_guardrail_reference.json en los 9 casos + determinismo byte-a-byte con python  3144ms
   ✓ Pieza F2-7 · Guardrail Pre-Trade L2 (WTB), CCL LOO y Compuerta BYMA_LITE > 3. Integración HTTP 100 % offline en GET /api/ar/stock (GGAL, ALUA BYMA_LITE, Data912 L1) y GET /api/ar/ggal-specialist/overview (LIVE L2 + STALE_DATA_LOCK + EOD_CIERRE)  2414ms
   ✓ Pieza F2-7 · Guardrail Pre-Trade L2 (WTB), CCL LOO y Compuerta BYMA_LITE > 4. Render SSR (renderToStaticMarkup), higiene UI y aislamiento DAG de mod-pretrade-guardrail  330ms
 ✓ tests/bimonetaryCclAndBymaGate.test.ts (9 tests) 3248ms
   ✓ F2-2 · Higiene de Frontera DTO, Desambiguación de Nombres y Determinismo Python > regenera fixtures/bimonetary_illiquidity_reference.json byte-a-byte idéntico usando solo Python stdlib y allow_nan=False  3155ms
 ✓ tests/liveAdaptersIntegrity.test.ts (22 tests) 2427ms
   ✓ P0-1 · Data912 REST integrity and BMB BBO isolation (D9-01..D9-07, BM-01..BM-03) > D9-01 & D9-02: sets bymaTimestampSec = null when Data912 omits date/updated_at or sends an invalid date (never HTTP receive time or cache headers)  1422ms
   ✓ P0-1 · Data912 REST integrity and BMB BBO isolation (D9-01..D9-07, BM-01..BM-03) > D9-04: payload with only q_op produces nominalVolume = null (never trade count as volume)  330ms
 ✓ tests/avwapInstitutionalServer.test.ts (7 tests) 3251ms
   ✓ Phase 2B Server AVWAP Layer (100% Offline) > reconciles BMO/AMC cascade, quarantines split/dividend conflicts, gates WHAM on DIA, and degrades ADRs without ORATS cleanly  1266ms
   ✓ Phase 2B Server AVWAP Layer (100% Offline) > delivers populated anchors[], series, bandSeries, and cached SPY iv30dDec for ETF QQQ and non-SPY equities  1389ms
 ✓ tests/pieza44GgalDlrFixes.test.ts (8 tests) 1751ms
   ✓ Pieza 44 — Paridad matemática exacta (< 1e-9) contra fixtures/pieza44_ggal_dlr_reference.json > integración E2E GgalSpecialistRuntime: repricing individual GFGC* no plano y niveles clave en USD y ARS  1658ms
 ✓ tests/multiHorizonVolumeProfile.test.ts (4 tests) 1645ms
   ✓ S2-1 — Motor puro de Perfil de Volumen Multihorizonte vs oráculo Python (<= 1e-9) > invalida caché LRU ante cambio de adjustmentRevision o revisión OHLC y degrada honestamente en AR  1377ms
 ✓ tests/snapshotPublicationPieza50_9.test.ts (20 tests) 2979ms
   ✓ Pieza 50.9 Bloque B — publicación del puente por símbolo y alcance > publica solo la fecha solicitada aunque la respuesta puntual traiga otras cargadas  318ms
   ✓ Pieza 50.9 Bloque B — publicación del puente por símbolo y alcance > una base nueva con datos más recientes de A no es sobrescrita por el hecho puntual retenido  414ms
   ✓ Pieza 50.9 Bloque B — GET /api/snapshot?prefetch=0 > conserva clave, cuerpo y TTL: sin cargas adicionales en frío ni en caliente, y omisión con el contrato previo  705ms
 ✓ tests/initialLogicalZoomNavigation.test.ts (4 tests) 1099ms
   ✓ Pieza 1 — initial logical zoom and existing hydration lifecycle > applies the real effect once per instrument/TF, preserves manual context on corrections, and ignores stale hydration  889ms
 ✓ tests/autoAvwap.test.ts (52 tests) 2648ms
   ✓ Pieza 50.5 — backend: /api/bars adjunta autoAvwapAnchors cacheados por día > cachea por símbolo y día: una sola carga 1D por día y cero requests FMP sin proveedor  368ms
 ✓ tests/ggalPiezaA5A6StrikeAdrBboIntegrity.test.ts (8 tests) 3691ms
   ✓ Pieza P1 A5 — Integridad contractual BYMA y resolución determinista de strike > A5-6: envía GFGC62974D a unresolvedContracts, bloquea cálculos y desbloquea tras Anexo B explícito  1037ms
   ✓ Pieza P1 A6 — Integridad L1 del ADR GGAL, separación indicativa/ejecutable y bloqueo cross-venue > A6-6: bajo Tradier 401 + FMP last=50 sin BBO, todos los endpoints HTTP operan 200 sin NaN y bloquean ejecución ADR/cross-venue  2621ms
 ✓ tests/ggalMotor6.test.ts (8 tests) 1397ms
   ✓ Motor 6 GGAL Specialist — Integración HTTP Offline (/api/ar/ggal-specialist/margin-risk) > sirve GET /api/ar/ggal-specialist/margin-risk, degrada L1_ONLY/MISSING_AFORO sin fallbacks y valida 400/405  1234ms
stdout | tests/ema.test.ts > EMA (SPEC punto 2) > Referencia independiente (fixtures) > reporta la máxima diferencia relativa observada contra el fixture
[EMA Fixture Reference Report] Max relative difference: 5.6762e-15

stdout | tests/ema.test.ts > EMA (SPEC punto 2) > Comprobación cruzada con pandas (segundo fixture) > coincide con pandas.ewm(span=N, adjust=False) desde la barra 1000
[EMA pandas Cross-Check Report] pandas 3.0.2, desde índice 1000: max relative difference 1.0432e-7

stdout | tests/ema.test.ts > EMA (SPEC punto 2) > projectLiveEma > encadenar la EMA del tick anterior NO da el mismo resultado (error que se evita)
[projectLiveEma] directo=119.800000, encadenado=195.000000, diferencia=75.200000

stdout | tests/ema.test.ts > EMA (SPEC punto 2) > emaWarmupWeight > emaWarmupWeight(200, 1000) es aproximadamente 4.54e-5
[emaWarmupWeight] (199/201)^1000 = 4.539615e-5

stdout | tests/ema.test.ts > EMA (SPEC punto 2) > Rendimiento > procesa 5.000 cierres para los 4 periodos y reporta el tiempo medido
[EMA Performance Benchmark] 5.000 cierres x 4 periodos (9, 21, 50, 200) en 0.519 ms

 ✓ tests/ema.test.ts (34 tests) 644ms
stdout | tests/sessions.test.ts > Gestor de sesiones (SPEC punto 3) > Barrido de 5 minutos (2025-01-01 a 2026-12-31) > coincide con Python en los 5000 puntos muestreados
[Sessions Sweep] 5000 puntos de 210240 verificados contra Python (2025-01-01T00:00:00Z a 2026-12-31T23:55:00Z)

stdout | tests/sessions.test.ts > Gestor de sesiones (SPEC punto 3) > Caché de Intl.DateTimeFormat > 10.000 llamadas no crean 10.000 formateadores
[Sessions Formatter Cache] formateadores antes=2, después=2

stdout | tests/sessionVwap.test.ts > VWAP de sesión (SPEC punto 4) > Referencia independiente (fixtures) > reporta la máxima diferencia relativa observada contra el fixture
[Session VWAP Fixture Reference] Max relative difference -> vwap: 6.9949e-16, cumVolume: 0.0000e+0

stdout | tests/sessions.test.ts > Gestor de sesiones (SPEC punto 3) > Rendimiento > mide 10.000 llamadas a getMarketParts y reporta el tiempo
[Sessions Performance Benchmark] 10.000 llamadas a getMarketParts en 156.965 ms

 ✓ tests/sessions.test.ts (36 tests) 1405ms
   ✓ Gestor de sesiones (SPEC punto 3) > Barrido de 5 minutos (2025-01-01 a 2026-12-31) > coincide con Python en los 5000 puntos muestreados  1074ms
stdout | tests/sessionVwap.test.ts > VWAP de sesión (SPEC punto 4) > Rendimiento > mide 4.000 barras y una proyección en vivo sin aserción de tiempo
[Session VWAP Performance] 4.000 barras en 91.764 ms; proyección en vivo en 0.0175 ms

 ✓ tests/sessionVwap.test.ts (35 tests) 1094ms
 ✓ tests/webOptionsEngineUnification.test.ts (7 tests) 5797ms
   ✓ Pieza P1-5 — Unificación del Motor Web de Opciones y Transparencia de Paridad US > regenera el fixture del oráculo Python de forma determinista byte a byte  4562ms
   ✓ Pieza P1-5 — Unificación del Motor Web de Opciones y Transparencia de Paridad US > expone forwardSource, dividendYieldSource, null en impliedDividendYield degradado y parityModelLimitation en MarketRuntime  1162ms
 ✓ tests/optionsPiezaQ2UsExpiryTime.test.ts (59 tests) 895ms
 ✓ tests/optionsUsdScaleAndFlow.test.ts (7 tests) 1749ms
   ✓ Pieza 36 — /api/snapshot QQQ sin ORATS y /api/us/vol-surface on-demand > sirve QQQ en escala USD 1x, no llama ORATS y expone vol surface solo on-demand  1733ms
 ✓ tests/perfPhase1WsScopeAndBackpressure.test.ts (10 tests) 1527ms
   ✓ Pieza 48 — servidor WS view-scoped, diff real, backpressure y heartbeat > set_view_scope filtra option_quotes_batch (0 en stock_detail/ggal_specialist, solo focusSymbol sin duplicados en options) y acota L2  571ms
   ✓ Pieza 48 — servidor WS view-scoped, diff real, backpressure y heartbeat > coalesce quotes bajo contrapresión (>256 KB con histéresis 64 KB) y cierra con 1013 sobre 4 MB  673ms
 ✓ tests/perf2StateSlicesAndModuleDecoupling.test.ts (10 tests) 969ms
 ✓ tests/avwapIassConfluenceIntegrity.test.ts (15 tests) 4949ms
   ✓ P0-3 — AVWAP Integrity: sigmaHybrid propagation, prior-free IASS, Manski bounds & Confluence denominators > Grupo F — Reproducibilidad e Independencia del Oráculo Python > F1: regenera byte-a-byte el fixture JSON estándar (allow_nan=False) sin importar código TypeScript  4617ms
 ✓ tests/microstructureGatingAndWtb.test.ts (16 tests) 4332ms
   ✓ F2-1 · Determinismo byte-a-byte e independencia del oráculo Python > regenera fixtures/microstructure_gating_reference.json byte-a-byte idéntico usando solo stdlib Python y allow_nan=False  4255ms
 ✓ tests/stockDetailAndFeedStability.test.ts (9 tests) 557ms
   ✓ Pieza 43 — negociación REST 401 Tradier, circuit-breaker AUTH_INVALID y fallback FMP en GGAL Specialist > GGAL Specialist cae a FMP_ENTERPRISE ante Tradier 401 sin emitir error rojo Tradier ADR NBBO  431ms
 ✓ tests/massiveRestPoolAndWsConnectionLimitIntegrity.test.ts (14 tests) 543ms
   ✓ Pieza 0A — MarketRuntime end-to-end integration (pools, WS standby & Tradier intact) > routes MarketRuntime /stocks WS standby, /options WS on MASSIVE_API_KEY, getUnusual on OPTIONS_REST only, and Tradier untouched  341ms
stdout | tests/welford.test.ts > Welford ponderado (AVWAP y bandas) > Referencia independiente (fixtures) > reporta la máxima diferencia relativa observada contra el fixture
[Fixture Reference Report] Max relative difference -> vwap: 1.4488e-15, stdDev: 3.7973e-13

stdout | tests/welford.test.ts > Welford ponderado (AVWAP y bandas) > Rendimiento (5.000 barras en menos de 50 ms) > procesa 5.000 barras midiendo el tiempo de ejecución
[Performance Benchmark] 5.000 barras procesadas en 1.233 ms (límite orientativo: 50 ms)

 ✓ tests/welford.test.ts (16 tests) 826ms
   ✓ Welford ponderado (AVWAP y bandas) > Referencia independiente (fixtures) > verifica contra fixture independiente: case_a_large_prices_large_volumes (5.000 barras con precios ~60.000 y volúmenes grandes (semilla fija))  753ms
 ✓ tests/chartVisualPolish.test.ts (4 tests) 628ms
   ✓ Ajustes visuales quirúrgicos del gráfico panorámico > corta el segmento de Session VWAP exactamente en el cambio de sesión y ejecuta walkLine real de LWC 5.3.0  616ms
 ✓ tests/ggalPiezaA3A4IvMarginIntegrity.test.ts (26 tests) 573ms
   ✓ propagates failed IV through the AR chain, GEX coverage, web mapping and Motor 6 HTTP JSON  455ms
 ✓ tests/sessionKeyLevels.test.ts (70 tests) 743ms
 ✓ tests/optionsPieza50_2AllExpiries.test.ts (8 tests) 32757ms
   ✓ Pieza 50.2 — Catálogo 100 % de vencimientos US/OPRA con anclas y caché TTL 12 min > expone 32 vencimientos (0DTE→LEAPS 746 DTE) con 6 anclas loaded:true y sirve el catálogo desde caché  7430ms
   ✓ Pieza 50.2 — Carga on-demand por vencimiento (`/api/options/expiry`) > carga LEAPS 2028-01-21 sin recalcular barras/MTF/macro, cachea 15s y acota Tradier a esa fecha  7632ms
   ✓ Pieza 50.2 — Tope estricto de 1.000 suscripciones WS con evicción LRU > navega 30 vencimientos (30×40 contratos) sin superar 1.000 y suscribe los 40 ATM del activo  17552ms
 ✓ tests/dr7ConfluenceUi.test.ts (6 tests) 366ms
   ✓ Pieza F2-6 · DR-7 Confluence ViewModel, Panel SSR & Perf-3 UI Hygiene > 5. Render SSR + Higiene UI en los 4 escenarios (VALID, BYMA_LITE, ABSTAIN y null/undefined)  324ms
 ✓ tests/perf1BridgePublicationIntegrity.test.ts (3 tests) 496ms
 ✓ tests/wsCoalescerAndStability.test.ts (9 tests) 844ms
   ✓ Pieza 40 — batching 10 Hz / foco 20 Hz sobre /ws > emite market_batch general a ~10 Hz y eventos enfocados a ~20 Hz  626ms
 ✓ tests/optionsPieza46_1ZeroDteFixes.test.ts (8 tests) 423ms
   ✓ Pieza 46.1 — referencia Python independiente e integración > 6. densidad BL endurecida: filtrado, PCHIP, grilla uniforme y área = 1  318ms
 ✓ tests/dataLoader.test.ts (89 tests) 396ms
 ✓ tests/dataNormalize.test.ts (44 tests) 628ms
 ✓ tests/usOptionsIntelligenceExport.test.ts (9 tests) 734ms
 ✓ tests/optionsPieza50_3Integrity.test.ts (13 tests) 847ms
   ✓ Pieza 50.3 — American deep ITM/OTM exacto, dS adaptativo corto y cap IV > integración MarketRuntime: Put deep ITM con IV explosiva jamás devuelve Delta -0.66 ni IV 1.000%  341ms
   ✓ Pieza 50.3 — Buy-Write y Cobertura Sintética con gate DTE < 3 > integración MarketRuntime: /api/options/expiry 30 DTE con Buy-Write/Cobertura propios aunque el front sea 0DTE  399ms
 ✓ tests/chartPieza50_4Structural.test.ts (5 tests) 217ms
stdout | tests/optionsExposure.test.ts > Dealer Exposure Engine (Pieza 6)
[optionsExposure.test] maxRelDiff=2.279e-12, maxNearZeroAbsDiff=1.756e-15

 ✓ tests/optionsExposure.test.ts (5 tests) 194ms
 ✓ tests/ggalSpecialist.test.ts (13 tests) 486ms
 ✓ tests/ggalPiezaA1A2OiIntegrity.test.ts (16 tests) 512ms
stdout | tests/terminalConfluence.test.ts > Pieza 12 — Intraday Realized Vol (5m RTH), VRP, Terminal Confluence & JSON-Safe Serializer > matches all 5 independent Python confluence + serialization scenarios (< 1e-12) with deepFreeze
[terminalConfluence.test] Fixture precision summary: 478 scalars checked, maxAbsDiff=1.388e-16, maxRelDiff=3.433e-14 (limit <= 1e-12)

 ✓ tests/terminalConfluence.test.ts (7 tests) 204ms
 ✓ tests/piezaM3M4OpraOratsIntegrity.test.ts (14 tests) 452ms
stdout | tests/optionsData.test.ts > Capa de datos de Opciones (Pieza 1) > Referencia independiente: normalizeOptionContracts > reporta diferencia numérica máxima <= 1e-12 en contratos
[Options Contracts Fixture] Max numeric difference: 0.0000e+0

stdout | tests/optionsData.test.ts > Capa de datos de Opciones (Pieza 1) > Referencia independiente: normalizeOptionChainSnapshot > reporta diferencia numérica máxima <= 1e-12 en snapshots
[Options Snapshot Fixture] Max numeric difference: 0.0000e+0

 ✓ tests/optionsData.test.ts (20 tests) 201ms
 ✓ tests/realtimePropagation.test.ts (2 tests) 490ms
   ✓ WebSocket tick propagation > propagates AR/US ticks and recomputes FX in under 300 ms  474ms
 ✓ tests/avwapInstitutionalUi.test.ts (6 tests) 317ms
stdout | tests/structureOptimizer.test.ts > Pieza 18 (Motores 4 y 10): Spatial Confluence, RS/Catalysts & Option Structure Optimizer
[structureOptimizer.test] Fixture precision summary: 1887 scalars checked, maxRelDiff(|x|>=1e-6)=1.368e-15, maxNearZeroAbsDiff=0.000e+0, maxAbsDiff=7.276e-12 (limit < 1e-11)

 ✓ tests/structureOptimizer.test.ts (9 tests) 164ms
 ✓ tests/massiveStocksStream.test.ts (10 tests) 300ms
stdout | tests/mtfCvd.test.ts > Pieza 10 — Multi-Timeframe Cascade Structure & CVD Passive Absorption
[mtfCvd.test] Fixture precision summary: 913 scalars checked, maxAbsDiff=5.684e-13, maxRelDiff=1.137e-13 (limit < 1e-11)

 ✓ tests/mtfCvd.test.ts (14 tests) 186ms
stdout | tests/macroData.test.ts
[Pieza 4 macroData] 218 numeric comparisons vs Python reference: maxAbsDiff=2.255e-15, maxRelDiff=2.255e-15

 ✓ tests/macroData.test.ts (15 tests) 110ms
stderr | tests/fmpEnterpriseAndArgyStream.test.ts > Pieza 41.2 — bootstrap explícito del .env raíz > aplica override:true aunque process.env tenga la variable vacía
◇ injected env (1) from ..\..\..\..\..\Users\flesi\AppData\Local\Temp\qot-env-bootstrap-GamJz3\.env

stderr | tests/fmpEnterpriseAndArgyStream.test.ts > Pieza 41.2 — bootstrap explícito del .env raíz > carga .env.local después de .env con override:true
◇ injected env (2) from ..\..\..\..\..\Users\flesi\AppData\Local\Temp\qot-env-local-ecZuUh\.env
◇ injected env (1) from ..\..\..\..\..\Users\flesi\AppData\Local\Temp\qot-env-local-ecZuUh\.env.local

 ✓ tests/fmpEnterpriseAndArgyStream.test.ts (38 tests) 160ms
 ✓ tests/perfPhase2WorkerSoaAndDomRegistry.test.ts (9 tests) 142ms
stdout | tests/liveWs.test.ts > liveBarConsolidator — pure forming-bar and rebroadcast state machine > matches Python fixture scenario 5: pure live indicator projections (EMA, Session VWAP, AVWAP)
[liveWs.test] maxAbsDiff vs Python fixture = 1.860e-14

 ✓ tests/liveWs.test.ts (12 tests) 75ms
 ✓ tests/optionsPieza50QuantSuite.test.ts (10 tests) 129ms
stdout | tests/volSurface.test.ts > volSurface & volMetrics (Pieza 5)
[volSurface.test] maxAbsDiff vs Python fixture = 9.004e-11

 ✓ tests/volSurface.test.ts (6 tests) 59ms
stdout | tests/openingAuction.test.ts > Pieza 9 — Opening Auction & Pre-Market Microstructure (04:00 - 10:30 ET)
[openingAuction.test] Fixture precision summary: 271 scalars checked, maxAbsDiff=5.821e-11, maxRelDiff=1.303e-16 (limit <= 1e-9)

 ✓ tests/openingAuction.test.ts (16 tests) 96ms
 ✓ tests/yAxisAutoscaleProtection.test.ts (9 tests) 266ms
 ✓ tests/primaryEcoL2.test.ts (7 tests) 137ms
 ✓ tests/ggalSpecialistLiveStream.test.ts (14 tests) 85ms
 ✓ tests/volAnalyticsSuite.test.ts (11 tests) 102ms
 ✓ tests/optionsPieza46Execution.test.ts (8 tests) 123ms
 ✓ tests/iolFeedAdapter.test.ts (4 tests) 99ms
 ✓ tests/piezaM1M2TemporalFeedIntegrity.test.ts (49 tests) 61ms
stdout | tests/amtFvgLeeReady.test.ts > Pieza 15 — AMT Volume Profile / Naked POCs, Quantitative FVG / FOB & Lee-Ready / L1 Book
[amtFvgLeeReady.test] Fixture precision summary: 281 scalars checked, maxAbsDiff=1.421e-14, maxRelDiff=3.221e-16 (limit < 1e-11)

 ✓ tests/amtFvgLeeReady.test.ts (6 tests) 158ms
 ✓ tests/optionsPieza45Sanitization.test.ts (8 tests) 113ms
stdout | tests/optionsBsm.test.ts > Black-Scholes-Merton (BSM) engine vs Python reference > matches price, all 1st/2nd-order Greeks, arbitrage bounds, and IV round-trips within 1e-9
[BSM Fixture Report] Max relative diff: 1.4844e-11, Max near-zero abs diff: 1.5526e-24

stdout | tests/optionsBsm.test.ts > Black-76 futures/VIX engine vs Python reference > matches price, all Greeks (positive gamma/vega on deep ITM VIX), and IV round-trips within 1e-9
[Black-76 Fixture Report] Max relative diff: 1.1211e-11

 ✓ tests/optionsBsm.test.ts (9 tests) 38ms
 ✓ tests/volumeProfileNodesHvnLvn.test.ts (11 tests) 28ms
 ✓ tests/extendedHoursFmpTradier.test.ts (6 tests) 91ms
 ✓ tests/perf1StreamDeltaIsolation.test.ts (3 tests) 156ms
stdout | tests/optionsAmerican.test.ts > Pieza 3: Bivariate Normal, Put-Call Forward Parity, Bjerksund-Stensland 2002 & Discrete CRR
[optionsAmerican] comparisons=159 maxForwardDiff=0.000e+0 maxBs02VsPyDiff=4.405e-13 max1stOrderGreekRelDiff=4.606e-10 max2ndOrderFdAbsDiff=8.242e-7 maxCrrDiscreteVsPyDiff=3.553e-15 maxIvDiff=1.926e-12 maxBs02VsCrrRichardsonDiff=1.588e-1 (0.0326% of K)

 ✓ tests/optionsAmerican.test.ts (12 tests) 104ms
stdout | tests/probDivergenceSynth.test.ts > Pieza 17 — Divergencia Probabilística (P vs Q), Colas >3σ, Cono y Tasas Implícitas del Sintético
[probDivergenceSynth.test] Fixture precision summary: 366 scalars checked, maxAbsDiff=1.327e-8, maxRelDiff=4.255e-14 (limit <= 1e-11)

 ✓ tests/probDivergenceSynth.test.ts (5 tests) 64ms
stdout | tests/optionsFlowPin.test.ts > Pieza 16: OPRA Options Order Flow, MAD Anomalies & GEX/Charm Pin Tracker
[optionsFlowPin.test] Fixture precision summary: 292 scalars checked, maxRelDiff(|x|>=1e-6)=9.499e-13, maxNearZeroAbsDiff=2.645e-17, maxAbsDiff=2.042e-5 (limit < 1e-11)

 ✓ tests/optionsFlowPin.test.ts (9 tests) 90ms
stdout | tests/divergencesBreadth.test.ts > Pieza 11 — RSI/SMT Divergences & Market Breadth / VIX-SKEW Regime
[divergencesBreadth.test] Fixture precision summary: 411 scalars checked, maxAbsDiff=0.000e+0, maxRelDiff=0.000e+0 (limit < 1e-11)

 ✓ tests/divergencesBreadth.test.ts (18 tests) 117ms
 ✓ tests/feedsHealthMonitor.test.ts (54 tests) 89ms
 ✓ tests/dataAlignment.test.ts (13 tests) 32ms
 ✓ tests/ggalTechnicalIndicators.test.ts (5 tests) 38ms
 ✓ tests/avwapAnchorsPieza50_7.test.ts (8 tests) 104ms
 ✓ tests/intradayTriggersSweepsFvgIfvg.test.ts (5 tests) 78ms
 ✓ tests/dataRetry.test.ts (9 tests) 69ms
 ✓ tests/bmbInversionesSignalR.test.ts (11 tests) 59ms
 ✓ tests/ggalInstitutionalEngines.test.ts (7 tests) 46ms
 ✓ tests/perf1ChartIncrementalGuards.test.ts (5 tests) 15ms
stdout | tests/unusualTrades.test.ts > normalizeUnusualTrades & loadUnusualTrades (Pieza 8) > matches Python fixture across paginated load, ns->s conversion, SPXW/GME1 roots, and NaN adjusted multiplier hygiene
[unusualTrades.test] maxAbsDiff vs Python fixture = 0.000e+0

 ✓ tests/unusualTrades.test.ts (4 tests) 26ms
 ✓ tests/avwapPieza50_7Structural.test.ts (7 tests) 30ms
 ✓ tests/autoAvwapIntradayProjection.test.ts (70 tests) 27ms
 ✓ tests/liveCalendarPieza50_8.test.ts (7 tests) 18ms
 ✓ tests/stockDetailChartNavigation.test.ts (6 tests) 22ms
 ✓ tests/builderExpiry.test.ts (9 tests) 18ms
 ✓ tests/liveWeeklyEmaPieza50_8.test.ts (6 tests) 15ms
 ✓ tests/perf1ProjectorsEquivalence.test.ts (2 tests) 14ms
 ✓ tests/liveReconcilerPieza50_8.test.ts (8 tests) 25ms
 ✓ tests/avwapConfluenceAudit.test.ts (5 tests) 11ms
 ✓ tests/setup.test.ts (1 test) 3ms
 ✓ tests/retry.test.ts (28 tests) 9ms
 ✓ tests/bmbFeedAdapter.test.ts (6 tests) 24ms
 ✓ tests/dlrForwardToForward.test.ts (2 tests) 5ms
 ❯ tests/exposureTracePieza50_9.test.ts (14 tests | 1 failed) 15031ms
   ✓ Pieza 50.9 Bloque A — resumen de tiempos de cotización > coincide con la referencia en extremos, recuentos y edades 4ms
   ✓ Pieza 50.9 Bloque A — resumen de tiempos de cotización > excluye faltantes, inválidos, futuros y referencias EOD del rango verifiable 1ms
   ✓ Pieza 50.9 Bloque A — resumen de tiempos de cotización > registra la procedencia del overlay sin acreditar tiempos ajenos 0ms
   ✓ Pieza 50.9 Bloque A — cobertura y metadatos > coincide con la referencia en el estado de cobertura 1ms
   ✓ Pieza 50.9 Bloque A — cobertura y metadatos > ensambla rangos, recuentos y nulos igual que la referencia 0ms
   ✓ Pieza 50.9 Bloque A — cobertura y metadatos > una respuesta legacy sin traza queda en cobertura desconocida y sin tiempos 0ms
   ✓ Pieza 50.9 Bloque A — cobertura y metadatos > corte por maxPages, malformed, error, fecha sin resultado o falta de informes impiden completar 2ms
   ✓ Pieza 50.9 Bloque A — cobertura y metadatos > el OI AR distingue directo, proxy de volumen y desconocido 0ms
   ✓ Pieza 50.9 Bloque A — cobertura y metadatos > la fusión real registra la sustitución de puntas aunque precio y hora coincidan 2ms
   ✓ Pieza 50.9 Bloque A — representación en Stock Detail > solo un cruce único dibuja Zero-Gamma y se distinguen los cuatro estados 2ms
   ✓ Pieza 50.9 Bloque A — representación en Stock Detail > el tick live no participa de los niveles ni del spot de valuación 1ms
   ✓ Pieza 50.9 Bloque A — representación en Stock Detail > muestra alcance y candidatos múltiples, sin frescura ni ceros fabricados 2ms
   ✓ Pieza 50.9 Bloque A — representación en Stock Detail > la serialización usa la evidencia real de cadena y la sustitución efectiva 6ms
   × Pieza 50.9 Bloque A — representación en Stock Detail > computeSnapshot REST expone la cobertura de las ramas GGAL y de respaldo inyectadas 15008ms
     → Test timed out in 15000ms.
If this is a long-running test, pass a timeout value as the last argument or configure it globally with "testTimeout".

⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯

 FAIL  tests/exposureTracePieza50_9.test.ts > Pieza 50.9 Bloque A — representación en Stock Detail > computeSnapshot REST expone la cobertura de las ramas GGAL y de respaldo inyectadas
Error: Test timed out in 15000ms.
If this is a long-running test, pass a timeout value as the last argument or configure it globally with "testTimeout".
 ❯ tests/exposureTracePieza50_9.test.ts:321:3
    319|   });
    320| 
    321|   it('computeSnapshot REST expone la cobertura de las ramas GGAL y de …
       |   ^
    322|     const maxPages = await runSnapshotWithChainReport({
    323|       symbol: 'GGAL',

⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/1]⎯


 Test Files  1 failed | 120 passed (121)
      Tests  1 failed | 1728 passed (1729)
   Start at  19:54:31
   Duration  45.12s (transform 26.54s, setup 0ms, collect 89.79s, tests 307.75s, environment 39ms, prepare 31.31s)

```

### Repetición aislada: node node_modules/vitest/vitest.mjs run tests/exposureTracePieza50_9.test.ts --testTimeout=15000

Código de salida: 0

```text

 RUN  v3.2.7 C:/dev/QuantOptionsTerminal/research/structural_context/.verify-workspace

 ✓ tests/exposureTracePieza50_9.test.ts (14 tests) 2584ms
   ✓ Pieza 50.9 Bloque A — representación en Stock Detail > computeSnapshot REST expone la cobertura de las ramas GGAL y de respaldo inyectadas  2568ms

 Test Files  1 passed (1)
      Tests  14 passed (14)
   Start at  19:55:34
   Duration  5.43s (transform 1.54s, setup 0ms, collect 2.28s, tests 2.58s, environment 0ms, prepare 223ms)

```

