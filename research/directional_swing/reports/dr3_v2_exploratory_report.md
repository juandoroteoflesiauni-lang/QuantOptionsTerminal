# Informe Exploratorio F3-8 — DR-3 v2 Market-Neutral & Ortogonalización Causal

> **AVISO DE GOBERNANZA NIVEL 3 (`EXPLORATORY`):** Este estudio es estrictamente exploratorio sobre `train_val` (`2021-01-15 .. 2026-05-27`). `implement_authorized = False`, `executionAuthorized = False`, `used_sealed_holdout = False`, `is_holdout_consumed = False`. Cero barras del holdout sellado (`2026-05-28 .. 2026-11-24`) fueron leídas o consumidas.

## 1. Identidad del Experimento y Sellos Criptográficos

- **Experiment ID:** `dr3_v2_market_neutral_exploratory` (`version = 2.0.0-exploratory`)
- **Owner Engine:** `DR-3`
- **Phase:** `EXPLORATORY` (`implement_authorized = False`, `used_sealed_holdout = False`, `is_holdout_consumed = False`)
- **Governance Decision Gate (`propose_reproducible_decision`):** `BLOCKED_EXPLORATORY` (`decision_sha256 = 492f8fe87a555bd26adb501a7a321ffa14b2152eceab5e6e1a3550a768b912dd`)
- **Trial ID (ExperimentRegistry):** `dr3_v2_market_neutral_exploratory:trial:0001`
- **Manifest SHA-256 (20-field DR-7):** `7752bf67324c6db5b0684c0be6b9c75b3b82c511c14ab8dfe0d7d955e4d45af2`
- **Envelope SHA-256:** `6fd3a32db933a40a20ec780f9bf4454666c8d0f74c95e0ffac9c29dc3e9a96ac`
- **Data Snapshot SHA-256:** `93451be0e040ab14a5a2a22054ded2b3b52b969e79150f5cefe4e5a9d77a267c`
- **Code Git Commit SHA:** `4b66367d288499004a08308127f0539ad555cfe7`
- **Report SHA-256 (`allow_nan=False`, `sort_keys=True`):** `e5090660353b7c9ed0107ad388a1097bd4d14ef20e404725bd1851375fedd511`
- **Parámetros globales:** `alpha = 0.05`, `target_power = 0.8`, `MRE_BSS = 0.005` (`MRE_Brier = 0.00125`), `n_boot = 2000`, `n_shifts = 2000`, `seed = 42`
- **Mejor candidato exploratorio (*in-train_val*, no confirmatorio):** `v2d_ortho_temp_shrink`
- **Recomendación honesta:** **`ARCHIVE_DR3_DIRECTIONAL_NO_OHLCV_MARKET_NEUTRAL_EDGE`**

## 2. Auditoría PIT, Barrera de Holdout Sellado, DAG y Truncamiento Causal Conjunto

- **Modo de selección de universo:** `RETROSPECTIVE_QUOTA` | **Símbolos totales cargados:** `56` (`delisted_count = 11`)
- **Particiones v2:** `US_FULL_EX_SPY` = `43` activos (`SPY` excluido estrictamente: `True`), `ADR_DUAL` = `12` ADRs, `BYMA_LITE` = **`DATA_UNAVAILABLE`** (`0` archivos locales, cero fabricación sintética).
- **Benchmark causal `SPY`:** `1346` sesiones (`2021-01-15 .. 2026-05-27`).
- **Invariantes PIT & DAG Kahn:** `pit_valid = True`, `dag_valid = True` (`30` nodos, `0` errores).
- **Barrera de Holdout Sellado (`2026-05-28 .. 2026-11-24`):**
  - `ohlcv_holdout_bars_loaded = 0` (excluidas en disco: `5670`)
  - `spy_holdout_bars_loaded = 0` (`max_spy_trade_date = 2026-05-27`)
  - `splits_holdout_events_loaded = 0` (excluidos en disco: `1`)
  - `orats_iv30_rows_loaded = 0` (`orats_iv30_holdout_rows_loaded = 0`, 100% IV-free)
  - `max_ohlcv_trade_date = 2026-05-27` (`max_date_strictly_before_holdout = True`)
- **Truncamiento Causal Conjunto Símbolo + `SPY` (`bars[t+1..]` perturbados simultáneamente):**
  - `all_passed = True`, `tol = 0.0`, `max_abs_diff = 0.0`
  - Símbolos auditados (`10`): `QQQ, NVDA, AAPL, GGAL, MELI, SIVB, TWTR, ATVI, XLF, YPF`
  - Deslistados auditados (`3`): `SIVB, TWTR, ATVI`

## 3. Auditoría de Centrado de Tasa Base (`~0.50` vs Sesgo Alcista DR-3 v1)

| Estimando | Universo | H | `N_obs` OOS | Empates Excl. | Base Rate `train` | Base Rate `cal` | Base Rate `test` (OOS) | `|p̄ - 0.50|` v2 | Uncertainty v2 | Base Rate v1 (Raw) | `|p̄ - 0.50|` v1 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `EXCESS_SIMPLE` | `US_FULL_EX_SPY` | 2 | 17331 | 1 | 0.5018 | 0.5225 | 0.5161 | 0.0161 | 0.24974 | 0.5477 | 0.0477 |
| `EXCESS_SIMPLE` | `US_FULL_EX_SPY` | 5 | 17317 | 0 | 0.5063 | 0.5285 | 0.5200 | 0.0200 | 0.24960 | 0.5611 | 0.0611 |
| `EXCESS_SIMPLE` | `US_FULL_EX_SPY` | 10 | 17292 | 0 | 0.5107 | 0.5398 | 0.5297 | 0.0297 | 0.24912 | 0.5812 | 0.0812 |
| `EXCESS_SIMPLE` | `US_FULL_EX_SPY` | 15 | 17267 | 0 | 0.5134 | 0.5522 | 0.5411 | 0.0411 | 0.24831 | 0.5983 | 0.0983 |
| `EXCESS_SIMPLE` | `ADR_DUAL` | 2 | 6048 | 0 | 0.5029 | 0.5111 | 0.5041 | 0.0041 | 0.24998 | 0.5194 | 0.0194 |
| `EXCESS_SIMPLE` | `ADR_DUAL` | 5 | 6048 | 0 | 0.5155 | 0.5129 | 0.5041 | 0.0041 | 0.24998 | 0.5243 | 0.0243 |
| `EXCESS_SIMPLE` | `ADR_DUAL` | 10 | 6048 | 0 | 0.5243 | 0.5215 | 0.5045 | 0.0045 | 0.24998 | 0.5394 | 0.0394 |
| `EXCESS_SIMPLE` | `ADR_DUAL` | 15 | 6048 | 0 | 0.5252 | 0.5370 | 0.5126 | 0.0126 | 0.24984 | 0.5470 | 0.0470 |
| `BETA_HEDGED` | `US_FULL_EX_SPY` | 2 | 17331 | 1 | 0.5037 | 0.5180 | 0.5074 | 0.0074 | 0.24995 | 0.5477 | 0.0477 |
| `BETA_HEDGED` | `US_FULL_EX_SPY` | 5 | 17317 | 0 | 0.5053 | 0.5266 | 0.5127 | 0.0127 | 0.24984 | 0.5611 | 0.0611 |
| `BETA_HEDGED` | `US_FULL_EX_SPY` | 10 | 17292 | 0 | 0.5105 | 0.5345 | 0.5183 | 0.0183 | 0.24967 | 0.5812 | 0.0812 |
| `BETA_HEDGED` | `US_FULL_EX_SPY` | 15 | 17267 | 0 | 0.5132 | 0.5450 | 0.5250 | 0.0250 | 0.24937 | 0.5983 | 0.0983 |
| `BETA_HEDGED` | `ADR_DUAL` | 2 | 6048 | 0 | 0.5018 | 0.5017 | 0.4950 | 0.0050 | 0.24998 | 0.5194 | 0.0194 |
| `BETA_HEDGED` | `ADR_DUAL` | 5 | 6048 | 0 | 0.5135 | 0.5093 | 0.4959 | 0.0041 | 0.24998 | 0.5243 | 0.0243 |
| `BETA_HEDGED` | `ADR_DUAL` | 10 | 6048 | 0 | 0.5253 | 0.5225 | 0.5031 | 0.0031 | 0.24999 | 0.5394 | 0.0394 |
| `BETA_HEDGED` | `ADR_DUAL` | 15 | 6048 | 0 | 0.5278 | 0.5334 | 0.5045 | 0.0045 | 0.24998 | 0.5470 | 0.0470 |

## 4. Ortogonalización Causal en `train` y Ganancia de Rango Efectivo (`N_eff`)

| Universo | Estimando | H | Folds | `N_eff` Pearson (Antes) | `N_eff` Pearson (Después) | Δ `N_eff` Pearson | `N_eff` Spearman (Antes) | `N_eff` Spearman (Después) | Max `|ρ|` Inter-Bloque (`train`) | `N_eff` v1 Ref |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `US_FULL_EX_SPY` | `EXCESS_SIMPLE` | 2 | 4 | 2.873 | 4.519 | +1.646 | 2.939 | 4.520 | 1.67e-15 | 2.055 |
| `US_FULL_EX_SPY` | `EXCESS_SIMPLE` | 5 | 4 | 2.874 | 4.519 | +1.645 | 2.939 | 4.520 | 1.75e-15 | 2.055 |
| `US_FULL_EX_SPY` | `EXCESS_SIMPLE` | 10 | 4 | 2.873 | 4.519 | +1.646 | 2.938 | 4.520 | 1.73e-15 | 2.055 |
| `US_FULL_EX_SPY` | `EXCESS_SIMPLE` | 15 | 4 | 2.870 | 4.517 | +1.647 | 2.937 | 4.521 | 2.55e-15 | 2.055 |
| `ADR_DUAL` | `EXCESS_SIMPLE` | 2 | 4 | 2.736 | 4.506 | +1.771 | 2.781 | 4.544 | 2.36e-15 | 1.922 |
| `ADR_DUAL` | `EXCESS_SIMPLE` | 5 | 4 | 2.736 | 4.506 | +1.771 | 2.781 | 4.544 | 2.36e-15 | 1.922 |
| `ADR_DUAL` | `EXCESS_SIMPLE` | 10 | 4 | 2.736 | 4.506 | +1.771 | 2.781 | 4.544 | 2.36e-15 | 1.922 |
| `ADR_DUAL` | `EXCESS_SIMPLE` | 15 | 4 | 2.736 | 4.506 | +1.771 | 2.781 | 4.544 | 2.36e-15 | 1.922 |
| `US_FULL_EX_SPY` | `BETA_HEDGED` | 2 | 4 | 2.873 | 4.519 | +1.646 | 2.939 | 4.520 | 1.67e-15 | 2.055 |
| `US_FULL_EX_SPY` | `BETA_HEDGED` | 5 | 4 | 2.874 | 4.519 | +1.645 | 2.939 | 4.520 | 1.75e-15 | 2.055 |
| `US_FULL_EX_SPY` | `BETA_HEDGED` | 10 | 4 | 2.873 | 4.519 | +1.646 | 2.938 | 4.520 | 1.73e-15 | 2.055 |
| `US_FULL_EX_SPY` | `BETA_HEDGED` | 15 | 4 | 2.870 | 4.517 | +1.647 | 2.937 | 4.521 | 2.55e-15 | 2.055 |
| `ADR_DUAL` | `BETA_HEDGED` | 2 | 4 | 2.736 | 4.506 | +1.771 | 2.781 | 4.544 | 2.36e-15 | 1.922 |
| `ADR_DUAL` | `BETA_HEDGED` | 5 | 4 | 2.736 | 4.506 | +1.771 | 2.781 | 4.544 | 2.36e-15 | 1.922 |
| `ADR_DUAL` | `BETA_HEDGED` | 10 | 4 | 2.736 | 4.506 | +1.771 | 2.781 | 4.544 | 2.36e-15 | 1.922 |
| `ADR_DUAL` | `BETA_HEDGED` | 15 | 4 | 2.736 | 4.506 | +1.771 | 2.781 | 4.544 | 2.36e-15 | 1.922 |

## 5. Resultados por Celda (16 Evaluadas + `BYMA_LITE` `DATA_UNAVAILABLE`)

### 5.1 Resumen Comparativo de las 16 Celdas Evaluadas (Mejor Candidato vs 3 Baselines y MCS 95%)

| Celda | Folds | Embargo | `T_oos` | `N_obs` | Brier `CBR` | Brier `RS1F` | Mejor Cand. | Brier Cand. | `BSS` vs `0.50` | `BSS` vs `CBR` | `BSS` vs `RS1F` | ΔLogLoss vs `0.50` | NW `t` (vs `0.50`) | `p_boot` | `p_shift` | `p_RW64` | MCS 95% (7 modelos) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| `EXCESS_SIMPLE:US_FULL_EX_SPY:H2` | 4 | 15 | 504 | 17331 | 0.24997 | 0.24994 | `v2d_ortho_temp_shrink` | 0.25000 | -0.00001 | -0.00012 | -0.00025 | -0.00000 | -0.05 | 0.5097 | 0.7546 | 1.0000 | `v2a_ortho_raw, v2b_ortho_platt, v2c_ortho_isotonic_pava, v2d_ortho_temp_shrink, CONST_050, CAUSAL_BASE_RATE, SIMPLE_RS_SPY_1F` |
| `EXCESS_SIMPLE:US_FULL_EX_SPY:H5` | 4 | 15 | 504 | 17317 | 0.24980 | 0.25026 | `v2a_ortho_raw` | 0.24983 | +0.00068 | -0.00011 | +0.00170 | +0.00034 | 0.64 | 0.2689 | 0.3663 | 0.9885 | `v2a_ortho_raw, v2b_ortho_platt, v2c_ortho_isotonic_pava, v2d_ortho_temp_shrink, CONST_050, CAUSAL_BASE_RATE, SIMPLE_RS_SPY_1F` |
| `EXCESS_SIMPLE:US_FULL_EX_SPY:H10` | 4 | 15 | 504 | 17292 | 0.24966 | 0.24939 | `v2b_ortho_platt` | 0.24939 | +0.00245 | +0.00111 | +0.00001 | +0.00122 | 0.51 | 0.3123 | 0.4053 | 0.9855 | `v2a_ortho_raw, v2b_ortho_platt, v2c_ortho_isotonic_pava, v2d_ortho_temp_shrink, CONST_050, CAUSAL_BASE_RATE, SIMPLE_RS_SPY_1F` |
| `EXCESS_SIMPLE:US_FULL_EX_SPY:H15` | 4 | 15 | 504 | 17267 | 0.24943 | 0.24857 | `v2b_ortho_platt` | 0.24853 | +0.00589 | +0.00361 | +0.00017 | +0.00294 | 0.88 | 0.1939 | 0.3263 | 0.8291 | `v2a_ortho_raw, v2b_ortho_platt, v2c_ortho_isotonic_pava, v2d_ortho_temp_shrink, CONST_050, CAUSAL_BASE_RATE, SIMPLE_RS_SPY_1F` |
| `EXCESS_SIMPLE:ADR_DUAL:H2` | 4 | 15 | 504 | 6048 | 0.24999 | 0.25047 | `v2a_ortho_raw` | 0.25029 | -0.00115 | -0.00120 | +0.00074 | -0.00058 | -1.30 | 0.8916 | 0.7921 | 1.0000 | `v2a_ortho_raw, v2b_ortho_platt, v2d_ortho_temp_shrink, CONST_050, CAUSAL_BASE_RATE, SIMPLE_RS_SPY_1F` |
| `EXCESS_SIMPLE:ADR_DUAL:H5` | 4 | 15 | 504 | 6048 | 0.25002 | 0.25123 | `v2a_ortho_raw` | 0.25025 | -0.00101 | -0.00091 | +0.00390 | -0.00051 | -0.35 | 0.6607 | 0.2949 | 1.0000 | `v2a_ortho_raw, v2b_ortho_platt, v2d_ortho_temp_shrink, CONST_050, CAUSAL_BASE_RATE, SIMPLE_RS_SPY_1F` |
| `EXCESS_SIMPLE:ADR_DUAL:H10` | 4 | 15 | 504 | 6048 | 0.25040 | 0.25183 | `v2d_ortho_temp_shrink` | 0.25029 | -0.00114 | +0.00048 | +0.00613 | -0.00057 | -0.51 | 0.7161 | 0.6737 | 1.0000 | `v2a_ortho_raw, v2b_ortho_platt, v2d_ortho_temp_shrink, CONST_050, CAUSAL_BASE_RATE, SIMPLE_RS_SPY_1F` |
| `EXCESS_SIMPLE:ADR_DUAL:H15` | 4 | 15 | 504 | 6048 | 0.25056 | 0.25175 | `v2d_ortho_temp_shrink` | 0.25040 | -0.00161 | +0.00064 | +0.00535 | -0.00081 | -0.58 | 0.7426 | 0.8056 | 1.0000 | `v2a_ortho_raw, v2b_ortho_platt, v2c_ortho_isotonic_pava, v2d_ortho_temp_shrink, CONST_050, CAUSAL_BASE_RATE, SIMPLE_RS_SPY_1F` |
| `BETA_HEDGED:US_FULL_EX_SPY:H2` | 4 | 15 | 504 | 17331 | 0.24997 | 0.25042 | `v2a_ortho_raw` | 0.25001 | -0.00003 | -0.00016 | +0.00166 | -0.00002 | -0.01 | 0.4988 | 0.2694 | 1.0000 | `v2a_ortho_raw, v2b_ortho_platt, v2c_ortho_isotonic_pava, v2d_ortho_temp_shrink, CONST_050, CAUSAL_BASE_RATE, SIMPLE_RS_SPY_1F` |
| `BETA_HEDGED:US_FULL_EX_SPY:H5` | 4 | 15 | 504 | 17317 | 0.24989 | 0.25120 | `v2a_ortho_raw` | 0.24999 | +0.00002 | -0.00044 | +0.00480 | +0.00001 | 0.10 | 0.4653 | 0.2054 | 1.0000 | `v2a_ortho_raw, v2d_ortho_temp_shrink, CONST_050, CAUSAL_BASE_RATE, SIMPLE_RS_SPY_1F` |
| `BETA_HEDGED:US_FULL_EX_SPY:H10` | 4 | 15 | 504 | 17292 | 0.24980 | 0.25059 | `v2a_ortho_raw` | 0.24990 | +0.00040 | -0.00040 | +0.00276 | +0.00020 | 0.23 | 0.4118 | 0.2144 | 0.9995 | `v2a_ortho_raw, v2b_ortho_platt, v2c_ortho_isotonic_pava, v2d_ortho_temp_shrink, CONST_050, CAUSAL_BASE_RATE, SIMPLE_RS_SPY_1F` |
| `BETA_HEDGED:US_FULL_EX_SPY:H15` | 4 | 15 | 504 | 17267 | 0.24962 | 0.25053 | `v2a_ortho_raw` | 0.24932 | +0.00274 | +0.00124 | +0.00486 | +0.00137 | 1.15 | 0.1254 | 0.0455 | 0.7861 | `v2a_ortho_raw, v2b_ortho_platt, v2d_ortho_temp_shrink, CONST_050, CAUSAL_BASE_RATE, SIMPLE_RS_SPY_1F` |
| `BETA_HEDGED:ADR_DUAL:H2` | 4 | 15 | 504 | 6048 | 0.24997 | 0.25051 | `v2d_ortho_temp_shrink` | 0.25005 | -0.00020 | -0.00032 | +0.00186 | -0.00010 | -0.28 | 0.6037 | 0.4338 | 1.0000 | `v2a_ortho_raw, v2b_ortho_platt, v2d_ortho_temp_shrink, CONST_050, CAUSAL_BASE_RATE, SIMPLE_RS_SPY_1F` |
| `BETA_HEDGED:ADR_DUAL:H5` | 4 | 15 | 504 | 6048 | 0.25020 | 0.25130 | `v2a_ortho_raw` | 0.25019 | -0.00074 | +0.00004 | +0.00442 | -0.00037 | -0.27 | 0.6417 | 0.1724 | 1.0000 | `v2a_ortho_raw, v2b_ortho_platt, v2c_ortho_isotonic_pava, v2d_ortho_temp_shrink, CONST_050, CAUSAL_BASE_RATE, SIMPLE_RS_SPY_1F` |
| `BETA_HEDGED:ADR_DUAL:H10` | 4 | 15 | 504 | 6048 | 0.25044 | 0.25210 | `v2d_ortho_temp_shrink` | 0.25122 | -0.00486 | -0.00311 | +0.00352 | -0.00244 | -1.60 | 0.9455 | 0.8721 | 1.0000 | `v2a_ortho_raw, v2b_ortho_platt, v2d_ortho_temp_shrink, CONST_050, CAUSAL_BASE_RATE, SIMPLE_RS_SPY_1F` |
| `BETA_HEDGED:ADR_DUAL:H15` | 4 | 15 | 504 | 6048 | 0.25076 | 0.25272 | `v2d_ortho_temp_shrink` | 0.25104 | -0.00415 | -0.00110 | +0.00667 | -0.00208 | -1.17 | 0.8991 | 0.8306 | 1.0000 | `v2a_ortho_raw, v2b_ortho_platt, v2c_ortho_isotonic_pava, v2d_ortho_temp_shrink, CONST_050, CAUSAL_BASE_RATE, SIMPLE_RS_SPY_1F` |
| `*:BYMA_LITE:H*` (8 celdas) | 0 | 15 | 0 | 0 | — | — | `DATA_UNAVAILABLE` | — | — | — | — | — | — | — | — | — | `DATA_UNAVAILABLE` |

### 5.2 Matriz Completa de las 64 Hipótesis (`(estimando, universo, H, candidato)`)

| Celda | Candidato | Brier | `BSS` vs `0.50` | `BSS` vs `CBR` | `BSS` vs `RS1F` | LogLoss | Unc | Rel (2dp) | Res (2dp) | Resid. Murphy | `p_shift` | `p_RW64` (`0.50`) | `p_RW64` (`CBR`) | `p_RW64` (`RS1F`) | MCS `p` |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `EXCESS_SIMPLE:US_FULL_EX_SPY:H2` | `v2a_ortho_raw` | 0.25000 | -0.00001 | -0.00012 | -0.00025 | 0.69315 | 0.24974 | 0.00038 | 0.00011 | 0.0e+00 | 0.4023 | 1.0000 | 1.0000 | 1.0000 | 0.9725 |
| `EXCESS_SIMPLE:US_FULL_EX_SPY:H2` | `v2b_ortho_platt` | 0.25012 | -0.00047 | -0.00058 | -0.00071 | 0.69338 | 0.24974 | 0.00085 | 0.00044 | 5.6e-17 | 0.6682 | 1.0000 | 1.0000 | 1.0000 | 0.8606 |
| `EXCESS_SIMPLE:US_FULL_EX_SPY:H2` | `v2c_ortho_isotonic_pava` | 0.25033 | -0.00133 | -0.00144 | -0.00157 | 0.69400 | 0.24974 | 0.00089 | 0.00031 | 5.6e-17 | 0.6112 | 1.0000 | 1.0000 | 1.0000 | 0.5782 |
| `EXCESS_SIMPLE:US_FULL_EX_SPY:H2` | `v2d_ortho_temp_shrink` | 0.25000 | -0.00001 | -0.00012 | -0.00025 | 0.69315 | 0.24974 | 0.00031 | 0.00002 | 0.0e+00 | 0.7546 | 1.0000 | 1.0000 | 1.0000 | 0.9715 |
| `EXCESS_SIMPLE:US_FULL_EX_SPY:H5` | `v2a_ortho_raw` | 0.24983 | +0.00068 | -0.00011 | +0.00170 | 0.69281 | 0.24960 | 0.00065 | 0.00041 | 2.8e-17 | 0.3663 | 0.9885 | 1.0000 | 0.9875 | 0.9465 |
| `EXCESS_SIMPLE:US_FULL_EX_SPY:H5` | `v2b_ortho_platt` | 0.25042 | -0.00166 | -0.00246 | -0.00064 | 0.69399 | 0.24960 | 0.00110 | 0.00030 | 0.0e+00 | 0.8236 | 1.0000 | 1.0000 | 1.0000 | 0.5387 |
| `EXCESS_SIMPLE:US_FULL_EX_SPY:H5` | `v2c_ortho_isotonic_pava` | 0.25075 | -0.00300 | -0.00380 | -0.00197 | 0.69570 | 0.24960 | 0.00174 | 0.00053 | 5.6e-17 | 0.7466 | 1.0000 | 1.0000 | 1.0000 | 0.3468 |
| `EXCESS_SIMPLE:US_FULL_EX_SPY:H5` | `v2d_ortho_temp_shrink` | 0.24987 | +0.00053 | -0.00027 | +0.00155 | 0.69288 | 0.24960 | 0.00058 | 0.00032 | 0.0e+00 | 0.1384 | 0.9540 | 1.0000 | 0.9910 | 0.9465 |
| `EXCESS_SIMPLE:US_FULL_EX_SPY:H10` | `v2a_ortho_raw` | 0.24975 | +0.00099 | -0.00035 | -0.00146 | 0.69265 | 0.24912 | 0.00136 | 0.00072 | 0.0e+00 | 0.3768 | 0.9890 | 1.0000 | 1.0000 | 0.9505 |
| `EXCESS_SIMPLE:US_FULL_EX_SPY:H10` | `v2b_ortho_platt` | 0.24939 | +0.00245 | +0.00111 | +0.00001 | 0.69193 | 0.24912 | 0.00098 | 0.00065 | 0.0e+00 | 0.4053 | 0.9855 | 1.0000 | 1.0000 | 0.9805 |
| `EXCESS_SIMPLE:US_FULL_EX_SPY:H10` | `v2c_ortho_isotonic_pava` | 0.25057 | -0.00230 | -0.00364 | -0.00475 | 0.69493 | 0.24912 | 0.00252 | 0.00103 | 0.0e+00 | 0.5772 | 1.0000 | 1.0000 | 1.0000 | 0.5967 |
| `EXCESS_SIMPLE:US_FULL_EX_SPY:H10` | `v2d_ortho_temp_shrink` | 0.24990 | +0.00038 | -0.00096 | -0.00206 | 0.69296 | 0.24912 | 0.00130 | 0.00052 | 2.8e-17 | 0.5182 | 0.9980 | 1.0000 | 1.0000 | 0.8546 |
| `EXCESS_SIMPLE:US_FULL_EX_SPY:H15` | `v2a_ortho_raw` | 0.24947 | +0.00211 | -0.00018 | -0.00363 | 0.69209 | 0.24831 | 0.00212 | 0.00092 | 2.8e-17 | 0.5757 | 0.9245 | 1.0000 | 1.0000 | 0.8531 |
| `EXCESS_SIMPLE:US_FULL_EX_SPY:H15` | `v2b_ortho_platt` | 0.24853 | +0.00589 | +0.00361 | +0.00017 | 0.69021 | 0.24831 | 0.00151 | 0.00123 | 0.0e+00 | 0.3263 | 0.8291 | 0.9680 | 1.0000 | 1.0000 |
| `EXCESS_SIMPLE:US_FULL_EX_SPY:H15` | `v2c_ortho_isotonic_pava` | 0.24926 | +0.00296 | +0.00067 | -0.00278 | 0.69274 | 0.24831 | 0.00176 | 0.00072 | 2.8e-17 | 0.5007 | 0.9885 | 1.0000 | 1.0000 | 0.8721 |
| `EXCESS_SIMPLE:US_FULL_EX_SPY:H15` | `v2d_ortho_temp_shrink` | 0.24941 | +0.00237 | +0.00008 | -0.00337 | 0.69196 | 0.24831 | 0.00169 | 0.00060 | 5.6e-17 | 0.5837 | 0.8521 | 1.0000 | 1.0000 | 0.8721 |
| `EXCESS_SIMPLE:ADR_DUAL:H2` | `v2a_ortho_raw` | 0.25029 | -0.00115 | -0.00120 | +0.00074 | 0.69372 | 0.24998 | 0.00120 | 0.00091 | 0.0e+00 | 0.7921 | 1.0000 | 1.0000 | 0.9995 | 0.6502 |
| `EXCESS_SIMPLE:ADR_DUAL:H2` | `v2b_ortho_platt` | 0.25069 | -0.00274 | -0.00280 | -0.00085 | 0.69452 | 0.24998 | 0.00120 | 0.00052 | 0.0e+00 | 0.6977 | 1.0000 | 1.0000 | 1.0000 | 0.3713 |
| `EXCESS_SIMPLE:ADR_DUAL:H2` | `v2c_ortho_isotonic_pava` | 0.25443 | -0.01772 | -0.01777 | -0.01580 | 0.70857 | 0.24998 | 0.00597 | 0.00149 | 5.6e-17 | 0.7641 | 1.0000 | 1.0000 | 1.0000 | 0.0010 |
| `EXCESS_SIMPLE:ADR_DUAL:H2` | `v2d_ortho_temp_shrink` | 0.25033 | -0.00133 | -0.00138 | +0.00056 | 0.69381 | 0.24998 | 0.00128 | 0.00091 | 0.0e+00 | 0.8636 | 1.0000 | 1.0000 | 0.9995 | 0.6502 |
| `EXCESS_SIMPLE:ADR_DUAL:H5` | `v2a_ortho_raw` | 0.25025 | -0.00101 | -0.00091 | +0.00390 | 0.69366 | 0.24998 | 0.00182 | 0.00153 | 0.0e+00 | 0.2949 | 1.0000 | 1.0000 | 0.9670 | 0.8411 |
| `EXCESS_SIMPLE:ADR_DUAL:H5` | `v2b_ortho_platt` | 0.25143 | -0.00574 | -0.00564 | -0.00081 | 0.69603 | 0.24998 | 0.00282 | 0.00140 | 5.6e-17 | 0.7151 | 1.0000 | 1.0000 | 1.0000 | 0.1389 |
| `EXCESS_SIMPLE:ADR_DUAL:H5` | `v2c_ortho_isotonic_pava` | 0.25369 | -0.01476 | -0.01466 | -0.00979 | 0.70502 | 0.24998 | 0.00586 | 0.00221 | 5.6e-17 | 0.4773 | 1.0000 | 1.0000 | 1.0000 | 0.0185 |
| `EXCESS_SIMPLE:ADR_DUAL:H5` | `v2d_ortho_temp_shrink` | 0.25056 | -0.00224 | -0.00214 | +0.00267 | 0.69427 | 0.24998 | 0.00187 | 0.00131 | 5.6e-17 | 0.7081 | 1.0000 | 1.0000 | 0.9745 | 0.3968 |
| `EXCESS_SIMPLE:ADR_DUAL:H10` | `v2a_ortho_raw` | 0.25138 | -0.00552 | -0.00389 | +0.00178 | 0.69591 | 0.24998 | 0.00293 | 0.00149 | 5.6e-17 | 0.7421 | 1.0000 | 1.0000 | 0.9990 | 0.5282 |
| `EXCESS_SIMPLE:ADR_DUAL:H10` | `v2b_ortho_platt` | 0.25139 | -0.00558 | -0.00395 | +0.00172 | 0.69597 | 0.24998 | 0.00315 | 0.00169 | 0.0e+00 | 0.4993 | 1.0000 | 1.0000 | 0.9490 | 0.5977 |
| `EXCESS_SIMPLE:ADR_DUAL:H10` | `v2c_ortho_isotonic_pava` | 0.25720 | -0.02878 | -0.02712 | -0.02132 | 0.72329 | 0.24998 | 0.00988 | 0.00255 | 0.0e+00 | 0.6617 | 1.0000 | 1.0000 | 1.0000 | 0.0035 |
| `EXCESS_SIMPLE:ADR_DUAL:H10` | `v2d_ortho_temp_shrink` | 0.25029 | -0.00114 | +0.00048 | +0.00613 | 0.69372 | 0.24998 | 0.00097 | 0.00073 | 0.0e+00 | 0.6737 | 1.0000 | 1.0000 | 0.8181 | 0.8876 |
| `EXCESS_SIMPLE:ADR_DUAL:H15` | `v2a_ortho_raw` | 0.25153 | -0.00613 | -0.00386 | +0.00086 | 0.69622 | 0.24984 | 0.00412 | 0.00241 | 0.0e+00 | 0.7591 | 1.0000 | 1.0000 | 1.0000 | 0.8296 |
| `EXCESS_SIMPLE:ADR_DUAL:H15` | `v2b_ortho_platt` | 0.25183 | -0.00731 | -0.00504 | -0.00031 | 0.69688 | 0.24984 | 0.00654 | 0.00444 | 5.6e-17 | 0.5907 | 1.0000 | 1.0000 | 1.0000 | 0.8296 |
| `EXCESS_SIMPLE:ADR_DUAL:H15` | `v2c_ortho_isotonic_pava` | 0.25580 | -0.02320 | -0.02090 | -0.01609 | 0.71649 | 0.24984 | 0.00978 | 0.00389 | 0.0e+00 | 0.4418 | 1.0000 | 1.0000 | 1.0000 | 0.1729 |
| `EXCESS_SIMPLE:ADR_DUAL:H15` | `v2d_ortho_temp_shrink` | 0.25040 | -0.00161 | +0.00064 | +0.00535 | 0.69395 | 0.24984 | 0.00327 | 0.00266 | 5.6e-17 | 0.8056 | 1.0000 | 1.0000 | 0.9670 | 0.9070 |
| `BETA_HEDGED:US_FULL_EX_SPY:H2` | `v2a_ortho_raw` | 0.25001 | -0.00003 | -0.00016 | +0.00166 | 0.69316 | 0.24995 | 0.00031 | 0.00023 | 0.0e+00 | 0.2694 | 1.0000 | 1.0000 | 0.9670 | 0.9670 |
| `BETA_HEDGED:US_FULL_EX_SPY:H2` | `v2b_ortho_platt` | 0.25048 | -0.00190 | -0.00204 | -0.00021 | 0.69410 | 0.24995 | 0.00083 | 0.00028 | 0.0e+00 | 0.7041 | 1.0000 | 1.0000 | 1.0000 | 0.1439 |
| `BETA_HEDGED:US_FULL_EX_SPY:H2` | `v2c_ortho_isotonic_pava` | 0.25062 | -0.00247 | -0.00260 | -0.00077 | 0.69550 | 0.24995 | 0.00106 | 0.00041 | 5.6e-17 | 0.2189 | 1.0000 | 1.0000 | 1.0000 | 0.1439 |
| `BETA_HEDGED:US_FULL_EX_SPY:H2` | `v2d_ortho_temp_shrink` | 0.25001 | -0.00004 | -0.00017 | +0.00166 | 0.69317 | 0.24995 | 0.00016 | 0.00010 | 0.0e+00 | 0.3418 | 1.0000 | 1.0000 | 0.9555 | 0.9670 |
| `BETA_HEDGED:US_FULL_EX_SPY:H5` | `v2a_ortho_raw` | 0.24999 | +0.00002 | -0.00044 | +0.00480 | 0.69314 | 0.24984 | 0.00047 | 0.00029 | 5.6e-17 | 0.2054 | 1.0000 | 1.0000 | 0.7626 | 0.8796 |
| `BETA_HEDGED:US_FULL_EX_SPY:H5` | `v2b_ortho_platt` | 0.25157 | -0.00629 | -0.00676 | -0.00149 | 0.69632 | 0.24984 | 0.00249 | 0.00069 | 0.0e+00 | 0.9300 | 1.0000 | 1.0000 | 1.0000 | 0.0235 |
| `BETA_HEDGED:US_FULL_EX_SPY:H5` | `v2c_ortho_isotonic_pava` | 0.25235 | -0.00941 | -0.00987 | -0.00459 | 0.69853 | 0.24984 | 0.00298 | 0.00057 | 5.6e-17 | 0.9265 | 1.0000 | 1.0000 | 1.0000 | 0.0020 |
| `BETA_HEDGED:US_FULL_EX_SPY:H5` | `v2d_ortho_temp_shrink` | 0.25009 | -0.00035 | -0.00081 | +0.00443 | 0.69332 | 0.24984 | 0.00050 | 0.00024 | 5.6e-17 | 0.4928 | 1.0000 | 1.0000 | 0.7896 | 0.5547 |
| `BETA_HEDGED:US_FULL_EX_SPY:H10` | `v2a_ortho_raw` | 0.24990 | +0.00040 | -0.00040 | +0.00276 | 0.69295 | 0.24967 | 0.00093 | 0.00067 | 5.6e-17 | 0.2144 | 0.9995 | 1.0000 | 0.9625 | 0.8741 |
| `BETA_HEDGED:US_FULL_EX_SPY:H10` | `v2b_ortho_platt` | 0.25106 | -0.00424 | -0.00504 | -0.00187 | 0.69530 | 0.24967 | 0.00198 | 0.00056 | 5.6e-17 | 0.7716 | 1.0000 | 1.0000 | 1.0000 | 0.2779 |
| `BETA_HEDGED:US_FULL_EX_SPY:H10` | `v2c_ortho_isotonic_pava` | 0.25110 | -0.00440 | -0.00521 | -0.00203 | 0.69588 | 0.24967 | 0.00238 | 0.00099 | 0.0e+00 | 0.5322 | 1.0000 | 1.0000 | 1.0000 | 0.0970 |
| `BETA_HEDGED:US_FULL_EX_SPY:H10` | `v2d_ortho_temp_shrink` | 0.25004 | -0.00016 | -0.00097 | +0.00219 | 0.69323 | 0.24967 | 0.00095 | 0.00055 | 0.0e+00 | 0.4888 | 1.0000 | 1.0000 | 0.9750 | 0.7631 |
| `BETA_HEDGED:US_FULL_EX_SPY:H15` | `v2a_ortho_raw` | 0.24932 | +0.00274 | +0.00124 | +0.00486 | 0.69178 | 0.24937 | 0.00133 | 0.00140 | 0.0e+00 | 0.0455 | 0.7861 | 0.9845 | 0.7216 | 1.0000 |
| `BETA_HEDGED:US_FULL_EX_SPY:H15` | `v2b_ortho_platt` | 0.25055 | -0.00219 | -0.00370 | -0.00007 | 0.69431 | 0.24937 | 0.00243 | 0.00123 | 5.6e-17 | 0.4778 | 1.0000 | 1.0000 | 1.0000 | 0.5577 |
| `BETA_HEDGED:US_FULL_EX_SPY:H15` | `v2c_ortho_isotonic_pava` | 0.25177 | -0.00707 | -0.00858 | -0.00493 | 0.69742 | 0.24937 | 0.00387 | 0.00151 | 0.0e+00 | 0.3638 | 1.0000 | 1.0000 | 1.0000 | 0.0460 |
| `BETA_HEDGED:US_FULL_EX_SPY:H15` | `v2d_ortho_temp_shrink` | 0.24934 | +0.00263 | +0.00112 | +0.00474 | 0.69183 | 0.24937 | 0.00129 | 0.00130 | 2.8e-17 | 0.0385 | 0.7471 | 0.9855 | 0.7386 | 0.7146 |
| `BETA_HEDGED:ADR_DUAL:H2` | `v2a_ortho_raw` | 0.25023 | -0.00092 | -0.00105 | +0.00113 | 0.69361 | 0.24998 | 0.00127 | 0.00105 | 0.0e+00 | 0.5407 | 1.0000 | 1.0000 | 0.9980 | 0.6362 |
| `BETA_HEDGED:ADR_DUAL:H2` | `v2b_ortho_platt` | 0.25036 | -0.00146 | -0.00158 | +0.00060 | 0.69388 | 0.24998 | 0.00114 | 0.00074 | 0.0e+00 | 0.5847 | 1.0000 | 1.0000 | 0.9990 | 0.6362 |
| `BETA_HEDGED:ADR_DUAL:H2` | `v2c_ortho_isotonic_pava` | 0.25378 | -0.01510 | -0.01522 | -0.01301 | 0.70666 | 0.24998 | 0.00645 | 0.00245 | 0.0e+00 | 0.5912 | 1.0000 | 1.0000 | 1.0000 | 0.0110 |
| `BETA_HEDGED:ADR_DUAL:H2` | `v2d_ortho_temp_shrink` | 0.25005 | -0.00020 | -0.00032 | +0.00186 | 0.69325 | 0.24998 | 0.00049 | 0.00043 | 0.0e+00 | 0.4338 | 1.0000 | 1.0000 | 0.9765 | 0.8386 |
| `BETA_HEDGED:ADR_DUAL:H5` | `v2a_ortho_raw` | 0.25019 | -0.00074 | +0.00004 | +0.00442 | 0.69352 | 0.24998 | 0.00139 | 0.00119 | 0.0e+00 | 0.1724 | 1.0000 | 1.0000 | 0.9520 | 0.9135 |
| `BETA_HEDGED:ADR_DUAL:H5` | `v2b_ortho_platt` | 0.25123 | -0.00493 | -0.00415 | +0.00025 | 0.69564 | 0.24998 | 0.00372 | 0.00246 | 0.0e+00 | 0.3963 | 1.0000 | 1.0000 | 1.0000 | 0.4148 |
| `BETA_HEDGED:ADR_DUAL:H5` | `v2c_ortho_isotonic_pava` | 0.25320 | -0.01281 | -0.01202 | -0.00759 | 0.70313 | 0.24998 | 0.00644 | 0.00319 | 5.6e-17 | 0.2334 | 1.0000 | 1.0000 | 1.0000 | 0.1054 |
| `BETA_HEDGED:ADR_DUAL:H5` | `v2d_ortho_temp_shrink` | 0.25040 | -0.00160 | -0.00082 | +0.00356 | 0.69395 | 0.24998 | 0.00211 | 0.00170 | 0.0e+00 | 0.3723 | 1.0000 | 1.0000 | 0.9670 | 0.7511 |
| `BETA_HEDGED:ADR_DUAL:H10` | `v2a_ortho_raw` | 0.25123 | -0.00494 | -0.00318 | +0.00345 | 0.69562 | 0.24999 | 0.00246 | 0.00116 | 5.6e-17 | 0.7206 | 1.0000 | 1.0000 | 0.9730 | 0.7036 |
| `BETA_HEDGED:ADR_DUAL:H10` | `v2b_ortho_platt` | 0.25164 | -0.00655 | -0.00480 | +0.00184 | 0.69645 | 0.24999 | 0.00401 | 0.00231 | 5.6e-17 | 0.5657 | 1.0000 | 1.0000 | 0.8421 | 0.7036 |
| `BETA_HEDGED:ADR_DUAL:H10` | `v2c_ortho_isotonic_pava` | 0.25621 | -0.02482 | -0.02303 | -0.01627 | 0.71286 | 0.24999 | 0.00911 | 0.00269 | 0.0e+00 | 0.7266 | 1.0000 | 1.0000 | 1.0000 | 0.0040 |
| `BETA_HEDGED:ADR_DUAL:H10` | `v2d_ortho_temp_shrink` | 0.25122 | -0.00486 | -0.00311 | +0.00352 | 0.69558 | 0.24999 | 0.00363 | 0.00236 | 0.0e+00 | 0.8721 | 1.0000 | 1.0000 | 0.9325 | 0.7036 |
| `BETA_HEDGED:ADR_DUAL:H15` | `v2a_ortho_raw` | 0.25131 | -0.00523 | -0.00217 | +0.00561 | 0.69577 | 0.24998 | 0.00303 | 0.00172 | 0.0e+00 | 0.6617 | 1.0000 | 1.0000 | 0.9670 | 0.6762 |
| `BETA_HEDGED:ADR_DUAL:H15` | `v2b_ortho_platt` | 0.25293 | -0.01172 | -0.00864 | -0.00082 | 0.69912 | 0.24998 | 0.00532 | 0.00247 | 5.6e-17 | 0.5192 | 1.0000 | 1.0000 | 1.0000 | 0.5272 |
| `BETA_HEDGED:ADR_DUAL:H15` | `v2c_ortho_isotonic_pava` | 0.25684 | -0.02737 | -0.02425 | -0.01630 | 0.72003 | 0.24998 | 0.01010 | 0.00327 | 5.6e-17 | 0.5972 | 1.0000 | 1.0000 | 1.0000 | 0.1769 |
| `BETA_HEDGED:ADR_DUAL:H15` | `v2d_ortho_temp_shrink` | 0.25104 | -0.00415 | -0.00110 | +0.00667 | 0.69523 | 0.24998 | 0.00292 | 0.00186 | 5.6e-17 | 0.8306 | 1.0000 | 1.0000 | 0.8941 | 0.6762 |

## 6. Ablación de Calibración (`Raw` vs `Platt` vs `Isotonic PAVA` vs `TempShrink`)

> Nota sobre descomposición de Murphy: `murphy_unrounded` agrupa por probabilidad float64 exacta (residual `<= 1e-12`, pero en modelos logit continuos casi cada observación es un grupo singleton). Se reportan además `round_decimals=2` (bins de 0.01, paridad con DR-3 v1) y `round_decimals=3` (bins de 0.001, mayor resolución alrededor de `0.50`), todos con identidad exacta `|Brier - (Unc + Rel - Res)| <= 1e-12`.

| Modelo | Brier Medio | `BSS` Medio (`0.50`) | `BSS` Medio (`CBR`) | `BSS` Medio (`RS1F`) | LogLoss Medio | Rel (2dp) | Res (2dp) | Rel (3dp) | Res (3dp) | Max Resid. Murphy | Media `|p - 0.50|` | Celdas `Res>Rel` (2dp) | Celdas en MCS 95% |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `v2a_ortho_raw` | 0.25029 | -0.00117 | -0.00105 | +0.00202 | 0.69374 | 0.00161 | 0.00101 | 0.00492 | 0.00433 | 7.4e-14 | 0.0183 | 1/16 | 16/16 |
| `v2b_ortho_platt` | 0.25085 | -0.00340 | -0.00328 | -0.00020 | 0.69488 | 0.00250 | 0.00134 | 0.00694 | 0.00580 | 7.5e-14 | 0.0320 | 0/16 | 15/16 |
| `v2c_ortho_isotonic_pava` | 0.25299 | -0.01197 | -0.01184 | -0.00872 | 0.70380 | 0.00505 | 0.00174 | 0.00595 | 0.00266 | 5.6e-17 | 0.0383 | 0/16 | 9/16 |
| `v2d_ortho_temp_shrink` | 0.25018 | -0.00074 | -0.00061 | +0.00245 | 0.69352 | 0.00146 | 0.00098 | 0.00452 | 0.00404 | 7.3e-14 | 0.0099 | 1/16 | 16/16 |
| `CONST_050` | 0.25000 | +0.00000 | +0.00012 | +0.00318 | 0.69315 | 0.00029 | 0.00000 | 0.00029 | 0.00000 | 0.0e+00 | 0.0000 | 0/16 | 16/16 |
| `CAUSAL_BASE_RATE` | 0.25003 | -0.00012 | +0.00000 | +0.00306 | 0.69321 | 0.00072 | 0.00041 | 0.00093 | 0.00061 | 5.6e-17 | 0.0130 | 1/16 | 16/16 |
| `SIMPLE_RS_SPY_1F` | 0.25080 | -0.00321 | -0.00308 | +0.00000 | 0.69477 | 0.00254 | 0.00143 | 0.00624 | 0.00515 | 7.7e-14 | 0.0315 | 0/16 | 16/16 |

### 6.1 Deltas Pareados de Calibración (positivo = `to_model` mejora Brier sobre `from_model`)

| Ablación | Desde | Hacia | ΔBrier Medio | Δ`BSS` Medio (`0.50`) | ΔRel (2dp) | ΔRes (2dp) | Celdas Mejoradas |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: |
| `platt_vs_raw` | `v2a_ortho_raw` | `v2b_ortho_platt` | -0.000558 | -0.00223 | -0.00089 | +0.00033 | 2/16 |
| `isotonic_vs_raw` | `v2a_ortho_raw` | `v2c_ortho_isotonic_pava` | -0.002701 | -0.01080 | -0.00344 | +0.00073 | 1/16 |
| `temp_shrink_vs_raw` | `v2a_ortho_raw` | `v2d_ortho_temp_shrink` | +0.000109 | +0.00043 | +0.00015 | -0.00004 | 7/16 |
| `temp_shrink_vs_platt` | `v2b_ortho_platt` | `v2d_ortho_temp_shrink` | +0.000667 | +0.00267 | +0.00105 | -0.00036 | 14/16 |
| `isotonic_vs_platt` | `v2b_ortho_platt` | `v2c_ortho_isotonic_pava` | -0.002143 | -0.00857 | -0.00255 | +0.00040 | 0/16 |
| `best_cand_vs_simple_rs_1f` | `SIMPLE_RS_SPY_1F` | `v2d_ortho_temp_shrink` | +0.000617 | +0.00247 | +0.00109 | -0.00045 | 13/16 |

### 6.2 Distribución de Parámetros Ajustados en `cal` (Todos los Folds y Celdas)

| Parámetro | N Folds | Min | p5 | Mediana | Media | p95 | Max |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Platt `slope_a` | 64 | -3.204 | -1.616 | 0.222 | 0.201 | 1.983 | 3.034 |
| Platt `intercept_b` | 64 | -0.254 | -0.170 | 0.109 | 0.103 | 0.317 | 0.403 |
| Isotonic `n_knots` | 64 | 1512.0 | 1512.0 | 2893.5 | 3031.1 | 4893.2 | 4897.0 |
| TempShrink `T` (`[1, 100]`) | 64 | 1.00 | 1.00 | 1.41 | 28.25 | 100.00 | 100.00 |

## 7. Abstención Selectiva (`τ ∈ {0.00, 0.03, 0.05}`) y Retornos Exceso Netos

> Costos round-trip deducidos por trade activo: **`10.0 bps`** en `US_FULL_EX_SPY` y **`20.0 bps`** en `ADR_DUAL`. `portfolio_net_bps = coverage * conditional_net_bps` (anti-gaming vía `selective_prediction_metrics`).

### 7.1 Promedio Global por Modelo y Umbral `τ`

| Modelo | `τ` | Cobertura Media | Trades Activos | `BSS` Selectivo (`0.50`) | AURC Media | E-AURC Media | Bruto Cond. (bps) | Neto Cond. (bps) | Neto Portafolio (bps) | Celdas Neto > 0 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `v2a_ortho_raw` | 0.00 | 100.0% | 100.0% | -0.00117 | 0.25081 | 0.01982 | +12.40 | -2.60 | -2.60 | 7/16 |
| `v2a_ortho_raw` | 0.03 | 20.7% | 20.7% | -0.00654 | 0.25081 | 0.01982 | +17.09 | +2.09 | +2.73 | 7/16 |
| `v2a_ortho_raw` | 0.05 | 3.7% | 3.7% | -0.02236 | 0.25081 | 0.01982 | +5.06 | -9.94 | -3.38 | 3/16 |
| `v2b_ortho_platt` | 0.00 | 100.0% | 100.0% | -0.00340 | 0.25218 | 0.03499 | +28.50 | +13.50 | +13.50 | 11/16 |
| `v2b_ortho_platt` | 0.03 | 43.7% | 43.7% | -0.00768 | 0.25218 | 0.03499 | +35.04 | +20.04 | +12.99 | 10/16 |
| `v2b_ortho_platt` | 0.05 | 19.2% | 19.2% | -0.01491 | 0.25218 | 0.03499 | +55.33 | +40.33 | +10.99 | 12/16 |
| `v2c_ortho_isotonic_pava` | 0.00 | 100.0% | 99.7% | -0.01197 | 0.26235 | 0.05465 | +25.57 | +10.63 | +10.63 | 9/16 |
| `v2c_ortho_isotonic_pava` | 0.03 | 45.7% | 45.7% | -0.03058 | 0.26235 | 0.05465 | +23.28 | +8.28 | +9.26 | 10/16 |
| `v2c_ortho_isotonic_pava` | 0.05 | 21.3% | 21.3% | -0.05579 | 0.26235 | 0.05465 | +35.56 | +20.56 | +4.35 | 9/16 |
| `v2d_ortho_temp_shrink` | 0.00 | 100.0% | 100.0% | -0.00074 | 0.25062 | 0.01320 | +12.40 | -2.60 | -2.60 | 7/16 |
| `v2d_ortho_temp_shrink` | 0.03 | 8.7% | 8.7% | -0.01054 | 0.25062 | 0.01320 | -25.35 | -40.69 | -1.40 | 4/16 |
| `v2d_ortho_temp_shrink` | 0.05 | 1.1% | 1.1% | -0.01649 | 0.25062 | 0.01320 | +21.18 | +6.18 | -0.77 | 6/16 |
| `SIMPLE_RS_SPY_1F` | 0.00 | 100.0% | 100.0% | -0.00321 | 0.25197 | 0.03277 | +27.30 | +12.30 | +12.30 | 9/16 |
| `SIMPLE_RS_SPY_1F` | 0.03 | 41.7% | 41.7% | +0.00030 | 0.25197 | 0.03277 | +76.27 | +61.27 | +15.15 | 11/16 |
| `SIMPLE_RS_SPY_1F` | 0.05 | 17.4% | 17.4% | -0.02748 | 0.25197 | 0.03277 | +31.27 | +16.66 | +11.14 | 9/16 |
| `CAUSAL_BASE_RATE` | 0.00 | 100.0% | 100.0% | -0.00012 | 0.25007 | 0.01052 | +17.78 | +2.78 | +2.78 | 8/16 |
| `CAUSAL_BASE_RATE` | 0.03 | 3.1% | 3.1% | -0.01268 | 0.25007 | 0.01052 | -52.30 | -72.30 | -2.26 | 0/16 |
| `CAUSAL_BASE_RATE` | 0.05 | 0.0% | 0.0% | — | 0.25007 | 0.01052 | — | — | +0.00 | 0/16 |

### 7.2 Detalle por Universo para el Mejor Candidato (`v2d_ortho_temp_shrink`) y `v2a_ortho_raw`

| Modelo | Universo | `τ` | Costo (bps) | Cobertura | `BSS` Selectivo | Bruto Cond. (bps) | Neto Cond. (bps) | Neto Portafolio (bps) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `v2d_ortho_temp_shrink` | `US_FULL_EX_SPY` | 0.00 | 10.0 | 100.0% | +0.00067 | +16.09 | +6.09 | +6.09 |
| `v2d_ortho_temp_shrink` | `US_FULL_EX_SPY` | 0.03 | 10.0 | 7.0% | -0.00259 | +21.13 | +11.13 | +4.57 |
| `v2d_ortho_temp_shrink` | `US_FULL_EX_SPY` | 0.05 | 10.0 | 1.0% | +0.01310 | +145.52 | +135.52 | +0.12 |
| `v2d_ortho_temp_shrink` | `ADR_DUAL` | 0.00 | 20.0 | 100.0% | -0.00214 | +8.72 | -11.28 | -11.28 |
| `v2d_ortho_temp_shrink` | `ADR_DUAL` | 0.03 | 20.0 | 10.3% | -0.01749 | -66.03 | -86.03 | -7.36 |
| `v2d_ortho_temp_shrink` | `ADR_DUAL` | 0.05 | 20.0 | 1.3% | -0.04608 | -103.16 | -123.16 | -1.65 |
| `v2a_ortho_raw` | `US_FULL_EX_SPY` | 0.00 | 10.0 | 100.0% | +0.00086 | +16.09 | +6.09 | +6.09 |
| `v2a_ortho_raw` | `US_FULL_EX_SPY` | 0.03 | 10.0 | 12.8% | +0.00404 | +44.25 | +34.25 | +8.14 |
| `v2a_ortho_raw` | `US_FULL_EX_SPY` | 0.05 | 10.0 | 1.9% | +0.00390 | +128.56 | +118.56 | +0.19 |
| `v2a_ortho_raw` | `ADR_DUAL` | 0.00 | 20.0 | 100.0% | -0.00320 | +8.72 | -11.28 | -11.28 |
| `v2a_ortho_raw` | `ADR_DUAL` | 0.03 | 20.0 | 28.6% | -0.01712 | -10.08 | -30.08 | -2.68 |
| `v2a_ortho_raw` | `ADR_DUAL` | 0.05 | 20.0 | 5.5% | -0.04861 | -118.43 | -138.43 | -6.94 |

## 8. Control Conjunto de Multiplicidad (64 Hipótesis Simultáneas)

- **Fechas OOS sincronizadas comunes (`T_oos`):** `504` (`2023-11-27 .. 2025-11-28`)
- **Bootstrap estacionario whole-date:** `n_boot = 2000`, `horizon_floor = 15`, `seed = 42`, `brier_test_scale = 10000`

| Benchmark | `M` | `t_SPA` | `SPA_l` | `SPA_c` | `SPA_u` | Mejor Hipótesis (`SPA`) | Min `p_raw` (`RW`) | Min `p_adj` (`RW-64`) | Rechazos `RW-64` (`α=0.05`) |
| --- | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: | ---: |
| `CONST_050` | 64 | 1.504 | 0.4938 | 0.7221 | 0.7606 | `BETA_HEDGED:US_FULL_EX_SPY:H15:v2d_ortho_temp_shrink` | 0.1189 | 0.7471 | 0/64 |
| `CAUSAL_BASE_RATE` | 64 | 0.925 | 0.8881 | 0.9830 | 0.9870 | `EXCESS_SIMPLE:US_FULL_EX_SPY:H15:v2b_ortho_platt` | 0.1974 | 0.9680 | 0/64 |
| `SIMPLE_RS_SPY_1F` | 64 | 1.736 | 0.5152 | 0.6657 | 0.7111 | `BETA_HEDGED:US_FULL_EX_SPY:H5:v2a_ortho_raw` | 0.0355 | 0.7216 | 0/64 |

### 8.1 MCS 95% Agrupado por Horizonte (7 Modelos en Pérdida Brier Diaria)

| Horizonte | Celdas Agrupadas | `T_common` | Modelos Incluidos en MCS 95% | `p_MCS` (`CONST_050`) | `p_MCS` (`RS1F`) | `p_MCS` (`v2b_platt`) | `p_MCS` (`v2d_temp`) |
| --- | ---: | ---: | --- | ---: | ---: | ---: | ---: |
| `H2` | 4 | 504 | `v2a_ortho_raw, v2b_ortho_platt, v2d_ortho_temp_shrink, CONST_050, CAUSAL_BASE_RATE, SIMPLE_RS_SPY_1F` | 0.5172 | 0.3938 | 0.2649 | 0.4218 |
| `H5` | 4 | 504 | `v2a_ortho_raw, v2d_ortho_temp_shrink, CONST_050, CAUSAL_BASE_RATE, SIMPLE_RS_SPY_1F` | 0.9615 | 0.1274 | 0.0440 | 0.4348 |
| `H10` | 4 | 504 | `v2a_ortho_raw, v2b_ortho_platt, v2d_ortho_temp_shrink, CONST_050, CAUSAL_BASE_RATE, SIMPLE_RS_SPY_1F` | 1.0000 | 0.5702 | 0.6882 | 0.6882 |
| `H15` | 4 | 504 | `v2a_ortho_raw, v2b_ortho_platt, v2c_ortho_isotonic_pava, v2d_ortho_temp_shrink, CONST_050, CAUSAL_BASE_RATE, SIMPLE_RS_SPY_1F` | 1.0000 | 0.8251 | 0.7441 | 0.9890 |

## 9. Diagnóstico Prospectivo de Potencia y MDE (`M ∈ {1, 2, 4, 8}`, Candidato `v2d_ortho_temp_shrink`)

> **Strictly Prospective Only:** Todos los cálculos llaman a `prospective_power_and_mde(..., observed_effect=None)` con `MRE_BSS = 0.005` (`MRE_Brier = 0.00125` sobre `0.25`) y factor HAC `effective_n_multiplier = max(1.0, omega_hac / var_iid)`. Se muestran tanto la dispersión propia `σ_BSS` del mejor candidato (`v2d`/`v2b`) como la dispersión ex-ante sin contracción (`train` Fold-1 de `v2a_ortho_raw`), porque un clasificador contraído hacia `p ≈ 0.50` reduce mecánicamente `σ(1 - 4·Brier_t) = O(|p - 0.50|)` sin poder alcanzar `BSS = 0.005`.

- **Veredicto de factibilidad prospectiva:** **`POWERED_FOR_CONFIRMATORY_AT_MRE_0005`**
- Potencia prospectiva en `MRE = 0.005` BSS (`0.00125` Brier) vs `CONST_050` con corrección HAC: para `v2d_ortho_temp_shrink` (`mean |p - 0.50| = 0.0099`), la potencia máxima en `T_oos` es 1.000 (`M=1`, mejor `MDE@0.80 = 0.00055`) y 1.000 (`M=8`), y en holdout (`T=126`) 1.000 (`M=1`, mejor `MDE@0.80 = 0.00110`). Usando la dispersión ex-ante sin contracción (Fold-1 `train` de `v2a_ortho_raw`), la potencia máxima es 1.000 (`M=1`, `T_oos`, mejor `MDE@0.80 = 0.00128`), 1.000 (`M=8`, `T_oos`), y 0.999 (`M=1`, `T=126`, mejor `MDE@0.80 = 0.00256`).

### 9.1 Escala Walk-Forward (`T_oos`) y Holdout Sellado (`T = 126`) vs `CONST_050` — `σ_BSS` del Mejor Candidato (`v2d_ortho_temp_shrink`)

| Celda | `σ_BSS` (`cand`) | `mult_HAC` | `M` | `Power@MRE` (`T_oos`) | `MDE_BSS@0.80` (`T_oos`) | `MDE_BSS@0.60` (`T_oos`) | `MDE_Brier@0.80` (`T_oos`) | `Power@MRE` (`T=126`) | `MDE_BSS@0.80` (`T=126`) | `MDE_BSS@0.60` (`T=126`) | `N_req@0.80` |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `EXCESS_SIMPLE:US_FULL_EX_SPY:H2` | 0.00425 | 1.36 | 1 | 1.000 | 0.00055 | 0.00042 | 0.000138 | 1.000 | 0.00110 | 0.00084 | 7 |
| `EXCESS_SIMPLE:US_FULL_EX_SPY:H2` | 0.00425 | 1.36 | 2 | 1.000 | 0.00062 | 0.00049 | 0.000155 | 1.000 | 0.00124 | 0.00098 | 8 |
| `EXCESS_SIMPLE:US_FULL_EX_SPY:H2` | 0.00425 | 1.36 | 4 | 1.000 | 0.00068 | 0.00055 | 0.000171 | 1.000 | 0.00137 | 0.00110 | 10 |
| `EXCESS_SIMPLE:US_FULL_EX_SPY:H2` | 0.00425 | 1.36 | 8 | 1.000 | 0.00074 | 0.00061 | 0.000185 | 1.000 | 0.00148 | 0.00122 | 12 |
| `EXCESS_SIMPLE:US_FULL_EX_SPY:H5` | 0.00771 | 2.51 | 1 | 1.000 | 0.00135 | 0.00103 | 0.000338 | 0.998 | 0.00271 | 0.00207 | 37 |
| `EXCESS_SIMPLE:US_FULL_EX_SPY:H5` | 0.00771 | 2.51 | 2 | 1.000 | 0.00153 | 0.00120 | 0.000381 | 0.996 | 0.00305 | 0.00241 | 47 |
| `EXCESS_SIMPLE:US_FULL_EX_SPY:H5` | 0.00771 | 2.51 | 4 | 1.000 | 0.00168 | 0.00136 | 0.000420 | 0.991 | 0.00336 | 0.00272 | 57 |
| `EXCESS_SIMPLE:US_FULL_EX_SPY:H5` | 0.00771 | 2.51 | 8 | 1.000 | 0.00182 | 0.00150 | 0.000454 | 0.982 | 0.00364 | 0.00300 | 67 |
| `EXCESS_SIMPLE:US_FULL_EX_SPY:H10` | 0.01717 | 5.25 | 1 | 0.887 | 0.00436 | 0.00333 | 0.001089 | 0.414 | 0.00871 | 0.00665 | 383 |
| `EXCESS_SIMPLE:US_FULL_EX_SPY:H10` | 0.01717 | 5.25 | 2 | 0.814 | 0.00491 | 0.00388 | 0.001227 | 0.297 | 0.00982 | 0.00775 | 486 |
| `EXCESS_SIMPLE:US_FULL_EX_SPY:H10` | 0.01717 | 5.25 | 4 | 0.730 | 0.00540 | 0.00437 | 0.001350 | 0.208 | 0.01080 | 0.00874 | 589 |
| `EXCESS_SIMPLE:US_FULL_EX_SPY:H10` | 0.01717 | 5.25 | 8 | 0.639 | 0.00585 | 0.00482 | 0.001462 | 0.142 | 0.01170 | 0.00964 | 690 |
| `EXCESS_SIMPLE:US_FULL_EX_SPY:H15` | 0.02318 | 8.98 | 1 | 0.488 | 0.00769 | 0.00587 | 0.001923 | 0.201 | 0.01539 | 0.01175 | 1194 |
| `EXCESS_SIMPLE:US_FULL_EX_SPY:H15` | 0.02318 | 8.98 | 2 | 0.365 | 0.00867 | 0.00685 | 0.002167 | 0.125 | 0.01734 | 0.01370 | 1515 |
| `EXCESS_SIMPLE:US_FULL_EX_SPY:H15` | 0.02318 | 8.98 | 4 | 0.266 | 0.00954 | 0.00772 | 0.002385 | 0.076 | 0.01908 | 0.01544 | 1835 |
| `EXCESS_SIMPLE:US_FULL_EX_SPY:H15` | 0.02318 | 8.98 | 8 | 0.189 | 0.01033 | 0.00851 | 0.002583 | 0.046 | 0.02067 | 0.01702 | 2153 |
| `EXCESS_SIMPLE:ADR_DUAL:H2` | 0.01507 | 1.33 | 1 | 1.000 | 0.00193 | 0.00147 | 0.000482 | 0.943 | 0.00386 | 0.00294 | 75 |
| `EXCESS_SIMPLE:ADR_DUAL:H2` | 0.01507 | 1.33 | 2 | 1.000 | 0.00217 | 0.00172 | 0.000543 | 0.897 | 0.00435 | 0.00343 | 96 |
| `EXCESS_SIMPLE:ADR_DUAL:H2` | 0.01507 | 1.33 | 4 | 1.000 | 0.00239 | 0.00193 | 0.000598 | 0.837 | 0.00478 | 0.00387 | 116 |
| `EXCESS_SIMPLE:ADR_DUAL:H2` | 0.01507 | 1.33 | 8 | 1.000 | 0.00259 | 0.00213 | 0.000647 | 0.766 | 0.00518 | 0.00427 | 136 |
| `EXCESS_SIMPLE:ADR_DUAL:H5` | 0.02927 | 2.46 | 1 | 0.788 | 0.00508 | 0.00388 | 0.001271 | 0.336 | 0.01017 | 0.00776 | 522 |
| `EXCESS_SIMPLE:ADR_DUAL:H5` | 0.02927 | 2.46 | 2 | 0.686 | 0.00573 | 0.00453 | 0.001432 | 0.230 | 0.01146 | 0.00905 | 662 |
| `EXCESS_SIMPLE:ADR_DUAL:H5` | 0.02927 | 2.46 | 4 | 0.581 | 0.00630 | 0.00510 | 0.001576 | 0.154 | 0.01261 | 0.01020 | 802 |
| `EXCESS_SIMPLE:ADR_DUAL:H5` | 0.02927 | 2.46 | 8 | 0.479 | 0.00683 | 0.00563 | 0.001707 | 0.101 | 0.01366 | 0.01125 | 941 |
| `EXCESS_SIMPLE:ADR_DUAL:H10` | 0.02333 | 4.59 | 1 | 0.726 | 0.00554 | 0.00423 | 0.001385 | 0.301 | 0.01108 | 0.00846 | 619 |
| `EXCESS_SIMPLE:ADR_DUAL:H10` | 0.02333 | 4.59 | 2 | 0.612 | 0.00624 | 0.00493 | 0.001560 | 0.201 | 0.01248 | 0.00986 | 786 |
| `EXCESS_SIMPLE:ADR_DUAL:H10` | 0.02333 | 4.59 | 4 | 0.501 | 0.00687 | 0.00556 | 0.001717 | 0.132 | 0.01373 | 0.01111 | 951 |
| `EXCESS_SIMPLE:ADR_DUAL:H10` | 0.02333 | 4.59 | 8 | 0.400 | 0.00744 | 0.00613 | 0.001859 | 0.085 | 0.01488 | 0.01226 | 1116 |
| `EXCESS_SIMPLE:ADR_DUAL:H15` | 0.02682 | 5.44 | 1 | 0.560 | 0.00693 | 0.00529 | 0.001732 | 0.227 | 0.01385 | 0.01058 | 968 |
| `EXCESS_SIMPLE:ADR_DUAL:H15` | 0.02682 | 5.44 | 2 | 0.434 | 0.00780 | 0.00617 | 0.001951 | 0.144 | 0.01561 | 0.01233 | 1228 |
| `EXCESS_SIMPLE:ADR_DUAL:H15` | 0.02682 | 5.44 | 4 | 0.328 | 0.00859 | 0.00695 | 0.002147 | 0.089 | 0.01718 | 0.01390 | 1487 |
| `EXCESS_SIMPLE:ADR_DUAL:H15` | 0.02682 | 5.44 | 8 | 0.241 | 0.00930 | 0.00766 | 0.002325 | 0.055 | 0.01860 | 0.01533 | 1745 |
| `BETA_HEDGED:US_FULL_EX_SPY:H2` | 0.00560 | 1.36 | 1 | 1.000 | 0.00072 | 0.00055 | 0.000181 | 1.000 | 0.00145 | 0.00110 | 11 |
| `BETA_HEDGED:US_FULL_EX_SPY:H2` | 0.00560 | 1.36 | 2 | 1.000 | 0.00081 | 0.00064 | 0.000204 | 1.000 | 0.00163 | 0.00129 | 14 |
| `BETA_HEDGED:US_FULL_EX_SPY:H2` | 0.00560 | 1.36 | 4 | 1.000 | 0.00090 | 0.00072 | 0.000224 | 1.000 | 0.00179 | 0.00145 | 17 |
| `BETA_HEDGED:US_FULL_EX_SPY:H2` | 0.00560 | 1.36 | 8 | 1.000 | 0.00097 | 0.00080 | 0.000243 | 1.000 | 0.00194 | 0.00160 | 19 |
| `BETA_HEDGED:US_FULL_EX_SPY:H5` | 0.00774 | 2.22 | 1 | 1.000 | 0.00128 | 0.00098 | 0.000319 | 0.999 | 0.00256 | 0.00195 | 33 |
| `BETA_HEDGED:US_FULL_EX_SPY:H5` | 0.00774 | 2.22 | 2 | 1.000 | 0.00144 | 0.00114 | 0.000360 | 0.998 | 0.00288 | 0.00227 | 42 |
| `BETA_HEDGED:US_FULL_EX_SPY:H5` | 0.00774 | 2.22 | 4 | 1.000 | 0.00158 | 0.00128 | 0.000396 | 0.996 | 0.00317 | 0.00256 | 51 |
| `BETA_HEDGED:US_FULL_EX_SPY:H5` | 0.00774 | 2.22 | 8 | 1.000 | 0.00172 | 0.00141 | 0.000429 | 0.991 | 0.00343 | 0.00283 | 60 |
| `BETA_HEDGED:US_FULL_EX_SPY:H10` | 0.01472 | 4.48 | 1 | 0.975 | 0.00345 | 0.00263 | 0.000862 | 0.563 | 0.00690 | 0.00527 | 240 |
| `BETA_HEDGED:US_FULL_EX_SPY:H10` | 0.01472 | 4.48 | 2 | 0.950 | 0.00389 | 0.00307 | 0.000971 | 0.437 | 0.00777 | 0.00614 | 305 |
| `BETA_HEDGED:US_FULL_EX_SPY:H10` | 0.01472 | 4.48 | 4 | 0.914 | 0.00428 | 0.00346 | 0.001069 | 0.330 | 0.00855 | 0.00692 | 369 |
| `BETA_HEDGED:US_FULL_EX_SPY:H10` | 0.01472 | 4.48 | 8 | 0.866 | 0.00463 | 0.00382 | 0.001158 | 0.243 | 0.00926 | 0.00763 | 433 |
| `BETA_HEDGED:US_FULL_EX_SPY:H15` | 0.02120 | 5.59 | 1 | 0.724 | 0.00555 | 0.00424 | 0.001388 | 0.300 | 0.01111 | 0.00848 | 622 |
| `BETA_HEDGED:US_FULL_EX_SPY:H15` | 0.02120 | 5.59 | 2 | 0.610 | 0.00626 | 0.00494 | 0.001564 | 0.200 | 0.01251 | 0.00989 | 790 |
| `BETA_HEDGED:US_FULL_EX_SPY:H15` | 0.02120 | 5.59 | 4 | 0.499 | 0.00689 | 0.00557 | 0.001721 | 0.131 | 0.01377 | 0.01114 | 956 |
| `BETA_HEDGED:US_FULL_EX_SPY:H15` | 0.02120 | 5.59 | 8 | 0.398 | 0.00746 | 0.00614 | 0.001864 | 0.084 | 0.01491 | 0.01229 | 1122 |
| `BETA_HEDGED:ADR_DUAL:H2` | 0.01378 | 1.37 | 1 | 1.000 | 0.00179 | 0.00136 | 0.000447 | 0.967 | 0.00358 | 0.00273 | 65 |
| `BETA_HEDGED:ADR_DUAL:H2` | 0.01378 | 1.37 | 2 | 1.000 | 0.00201 | 0.00159 | 0.000504 | 0.935 | 0.00403 | 0.00318 | 82 |
| `BETA_HEDGED:ADR_DUAL:H2` | 0.01378 | 1.37 | 4 | 1.000 | 0.00222 | 0.00179 | 0.000554 | 0.892 | 0.00443 | 0.00359 | 100 |
| `BETA_HEDGED:ADR_DUAL:H2` | 0.01378 | 1.37 | 8 | 1.000 | 0.00240 | 0.00198 | 0.000600 | 0.836 | 0.00480 | 0.00396 | 117 |
| `BETA_HEDGED:ADR_DUAL:H5` | 0.03434 | 2.49 | 1 | 0.665 | 0.00601 | 0.00459 | 0.001502 | 0.271 | 0.01201 | 0.00917 | 728 |
| `BETA_HEDGED:ADR_DUAL:H5` | 0.03434 | 2.49 | 2 | 0.544 | 0.00677 | 0.00535 | 0.001692 | 0.177 | 0.01353 | 0.01069 | 924 |
| `BETA_HEDGED:ADR_DUAL:H5` | 0.03434 | 2.49 | 4 | 0.432 | 0.00745 | 0.00603 | 0.001862 | 0.114 | 0.01489 | 0.01205 | 1119 |
| `BETA_HEDGED:ADR_DUAL:H5` | 0.03434 | 2.49 | 8 | 0.334 | 0.00807 | 0.00665 | 0.002017 | 0.072 | 0.01613 | 0.01329 | 1312 |
| `BETA_HEDGED:ADR_DUAL:H10` | 0.03263 | 4.40 | 1 | 0.498 | 0.00758 | 0.00579 | 0.001895 | 0.205 | 0.01516 | 0.01157 | 1159 |
| `BETA_HEDGED:ADR_DUAL:H10` | 0.03263 | 4.40 | 2 | 0.375 | 0.00854 | 0.00675 | 0.002135 | 0.127 | 0.01708 | 0.01349 | 1471 |
| `BETA_HEDGED:ADR_DUAL:H10` | 0.03263 | 4.40 | 4 | 0.274 | 0.00940 | 0.00760 | 0.002349 | 0.078 | 0.01880 | 0.01521 | 1781 |
| `BETA_HEDGED:ADR_DUAL:H10` | 0.03263 | 4.40 | 8 | 0.196 | 0.01018 | 0.00839 | 0.002545 | 0.047 | 0.02036 | 0.01677 | 2089 |
| `BETA_HEDGED:ADR_DUAL:H15` | 0.03152 | 6.44 | 1 | 0.405 | 0.00886 | 0.00676 | 0.002214 | 0.173 | 0.01772 | 0.01352 | 1582 |
| `BETA_HEDGED:ADR_DUAL:H15` | 0.03152 | 6.44 | 2 | 0.289 | 0.00998 | 0.00788 | 0.002495 | 0.104 | 0.01996 | 0.01577 | 2009 |
| `BETA_HEDGED:ADR_DUAL:H15` | 0.03152 | 6.44 | 4 | 0.201 | 0.01098 | 0.00889 | 0.002746 | 0.062 | 0.02197 | 0.01777 | 2432 |
| `BETA_HEDGED:ADR_DUAL:H15` | 0.03152 | 6.44 | 8 | 0.137 | 0.01190 | 0.00980 | 0.002974 | 0.036 | 0.02379 | 0.01960 | 2853 |

### 9.2 Referencia Ex-Ante Sin Contracción (`σ_BSS` Fold-1 `train` de `v2a_ortho_raw`, Cero Fuga OOS) vs `CONST_050`

| Celda | `σ_BSS` Fold-1 `train` | `mult_HAC` | `M` | `Power@MRE` (`T_oos`) | `MDE_BSS@0.80` (`T_oos`) | `MDE_BSS@0.60` (`T_oos`) | `Power@MRE` (`T=126`) | `MDE_BSS@0.80` (`T=126`) | `N_req@0.80` |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `EXCESS_SIMPLE:US_FULL_EX_SPY:H2` | 0.00990 | 1.37 | 1 | 1.000 | 0.00128 | 0.00098 | 0.999 | 0.00256 | 34 |
| `EXCESS_SIMPLE:US_FULL_EX_SPY:H2` | 0.00990 | 1.37 | 4 | 1.000 | 0.00159 | 0.00129 | 0.995 | 0.00318 | 51 |
| `EXCESS_SIMPLE:US_FULL_EX_SPY:H2` | 0.00990 | 1.37 | 8 | 1.000 | 0.00172 | 0.00142 | 0.991 | 0.00344 | 60 |
| `EXCESS_SIMPLE:US_FULL_EX_SPY:H5` | 0.01143 | 3.03 | 1 | 1.000 | 0.00220 | 0.00168 | 0.880 | 0.00441 | 98 |
| `EXCESS_SIMPLE:US_FULL_EX_SPY:H5` | 0.01143 | 3.03 | 4 | 1.000 | 0.00273 | 0.00221 | 0.719 | 0.00546 | 151 |
| `EXCESS_SIMPLE:US_FULL_EX_SPY:H5` | 0.01143 | 3.03 | 8 | 0.999 | 0.00296 | 0.00244 | 0.627 | 0.00592 | 177 |
| `EXCESS_SIMPLE:US_FULL_EX_SPY:H10` | 0.01858 | 5.29 | 1 | 0.837 | 0.00473 | 0.00361 | 0.370 | 0.00947 | 452 |
| `EXCESS_SIMPLE:US_FULL_EX_SPY:H10` | 0.01858 | 5.29 | 4 | 0.650 | 0.00587 | 0.00475 | 0.177 | 0.01174 | 695 |
| `EXCESS_SIMPLE:US_FULL_EX_SPY:H10` | 0.01858 | 5.29 | 8 | 0.551 | 0.00636 | 0.00524 | 0.118 | 0.01271 | 815 |
| `EXCESS_SIMPLE:US_FULL_EX_SPY:H15` | 0.01730 | 8.65 | 1 | 0.712 | 0.00564 | 0.00430 | 0.294 | 0.01127 | 641 |
| `EXCESS_SIMPLE:US_FULL_EX_SPY:H15` | 0.01730 | 8.65 | 4 | 0.486 | 0.00699 | 0.00566 | 0.127 | 0.01398 | 985 |
| `EXCESS_SIMPLE:US_FULL_EX_SPY:H15` | 0.01730 | 8.65 | 8 | 0.385 | 0.00757 | 0.00624 | 0.082 | 0.01514 | 1156 |
| `EXCESS_SIMPLE:ADR_DUAL:H2` | 0.01131 | 1.34 | 1 | 1.000 | 0.00145 | 0.00111 | 0.996 | 0.00290 | 43 |
| `EXCESS_SIMPLE:ADR_DUAL:H2` | 0.01131 | 1.34 | 4 | 1.000 | 0.00180 | 0.00146 | 0.979 | 0.00360 | 66 |
| `EXCESS_SIMPLE:ADR_DUAL:H2` | 0.01131 | 1.34 | 8 | 1.000 | 0.00195 | 0.00161 | 0.963 | 0.00390 | 77 |
| `EXCESS_SIMPLE:ADR_DUAL:H5` | 0.04566 | 2.57 | 1 | 0.456 | 0.00811 | 0.00619 | 0.190 | 0.01622 | 1326 |
| `EXCESS_SIMPLE:ADR_DUAL:H5` | 0.04566 | 2.57 | 4 | 0.239 | 0.01005 | 0.00814 | 0.070 | 0.02011 | 2039 |
| `EXCESS_SIMPLE:ADR_DUAL:H5` | 0.04566 | 2.57 | 8 | 0.167 | 0.01089 | 0.00897 | 0.042 | 0.02178 | 2392 |
| `EXCESS_SIMPLE:ADR_DUAL:H10` | 0.04602 | 4.28 | 1 | 0.321 | 0.01054 | 0.00805 | 0.146 | 0.02108 | 2240 |
| `EXCESS_SIMPLE:ADR_DUAL:H10` | 0.04602 | 4.28 | 4 | 0.144 | 0.01307 | 0.01058 | 0.049 | 0.02614 | 3444 |
| `EXCESS_SIMPLE:ADR_DUAL:H10` | 0.04602 | 4.28 | 8 | 0.094 | 0.01416 | 0.01166 | 0.028 | 0.02831 | 4040 |
| `EXCESS_SIMPLE:ADR_DUAL:H15` | 0.04474 | 6.61 | 1 | 0.252 | 0.01274 | 0.00973 | 0.124 | 0.02548 | 3273 |
| `EXCESS_SIMPLE:ADR_DUAL:H15` | 0.04474 | 6.61 | 4 | 0.103 | 0.01580 | 0.01278 | 0.040 | 0.03160 | 5032 |
| `EXCESS_SIMPLE:ADR_DUAL:H15` | 0.04474 | 6.61 | 8 | 0.064 | 0.01711 | 0.01410 | 0.022 | 0.03422 | 5903 |
| `BETA_HEDGED:US_FULL_EX_SPY:H2` | 0.01014 | 1.36 | 1 | 1.000 | 0.00131 | 0.00100 | 0.999 | 0.00262 | 35 |
| `BETA_HEDGED:US_FULL_EX_SPY:H2` | 0.01014 | 1.36 | 4 | 1.000 | 0.00162 | 0.00131 | 0.994 | 0.00325 | 54 |
| `BETA_HEDGED:US_FULL_EX_SPY:H2` | 0.01014 | 1.36 | 8 | 1.000 | 0.00176 | 0.00145 | 0.988 | 0.00352 | 63 |
| `BETA_HEDGED:US_FULL_EX_SPY:H5` | 0.01449 | 2.69 | 1 | 0.999 | 0.00263 | 0.00201 | 0.763 | 0.00527 | 140 |
| `BETA_HEDGED:US_FULL_EX_SPY:H5` | 0.01449 | 2.69 | 4 | 0.993 | 0.00326 | 0.00264 | 0.547 | 0.00653 | 215 |
| `BETA_HEDGED:US_FULL_EX_SPY:H5` | 0.01449 | 2.69 | 8 | 0.987 | 0.00354 | 0.00291 | 0.446 | 0.00707 | 253 |
| `BETA_HEDGED:US_FULL_EX_SPY:H10` | 0.01794 | 4.57 | 1 | 0.900 | 0.00425 | 0.00324 | 0.428 | 0.00850 | 364 |
| `BETA_HEDGED:US_FULL_EX_SPY:H10` | 0.01794 | 4.57 | 4 | 0.753 | 0.00527 | 0.00426 | 0.218 | 0.01054 | 560 |
| `BETA_HEDGED:US_FULL_EX_SPY:H10` | 0.01794 | 4.57 | 8 | 0.666 | 0.00571 | 0.00470 | 0.150 | 0.01141 | 657 |
| `BETA_HEDGED:US_FULL_EX_SPY:H15` | 0.01686 | 5.64 | 1 | 0.876 | 0.00444 | 0.00339 | 0.404 | 0.00887 | 397 |
| `BETA_HEDGED:US_FULL_EX_SPY:H15` | 0.01686 | 5.64 | 4 | 0.713 | 0.00550 | 0.00445 | 0.200 | 0.01100 | 611 |
| `BETA_HEDGED:US_FULL_EX_SPY:H15` | 0.01686 | 5.64 | 8 | 0.620 | 0.00596 | 0.00491 | 0.136 | 0.01192 | 716 |
| `BETA_HEDGED:ADR_DUAL:H2` | 0.01774 | 1.35 | 1 | 1.000 | 0.00228 | 0.00174 | 0.859 | 0.00457 | 106 |
| `BETA_HEDGED:ADR_DUAL:H2` | 0.01774 | 1.35 | 4 | 0.999 | 0.00283 | 0.00229 | 0.684 | 0.00566 | 162 |
| `BETA_HEDGED:ADR_DUAL:H2` | 0.01774 | 1.35 | 8 | 0.998 | 0.00307 | 0.00253 | 0.588 | 0.00614 | 190 |
| `BETA_HEDGED:ADR_DUAL:H5` | 0.04624 | 2.42 | 1 | 0.467 | 0.00796 | 0.00608 | 0.194 | 0.01593 | 1279 |
| `BETA_HEDGED:ADR_DUAL:H5` | 0.04624 | 2.42 | 4 | 0.248 | 0.00987 | 0.00799 | 0.072 | 0.01975 | 1966 |
| `BETA_HEDGED:ADR_DUAL:H5` | 0.04624 | 2.42 | 8 | 0.175 | 0.01069 | 0.00881 | 0.043 | 0.02139 | 2306 |
| `BETA_HEDGED:ADR_DUAL:H10` | 0.04694 | 4.35 | 1 | 0.309 | 0.01085 | 0.00828 | 0.142 | 0.02169 | 2372 |
| `BETA_HEDGED:ADR_DUAL:H10` | 0.04694 | 4.35 | 4 | 0.137 | 0.01345 | 0.01088 | 0.048 | 0.02690 | 3647 |
| `BETA_HEDGED:ADR_DUAL:H10` | 0.04694 | 4.35 | 8 | 0.088 | 0.01457 | 0.01200 | 0.027 | 0.02913 | 4278 |
| `BETA_HEDGED:ADR_DUAL:H15` | 0.04592 | 6.48 | 1 | 0.247 | 0.01295 | 0.00988 | 0.122 | 0.02589 | 3379 |
| `BETA_HEDGED:ADR_DUAL:H15` | 0.04592 | 6.48 | 4 | 0.100 | 0.01605 | 0.01299 | 0.039 | 0.03210 | 5195 |
| `BETA_HEDGED:ADR_DUAL:H15` | 0.04592 | 6.48 | 8 | 0.062 | 0.01739 | 0.01432 | 0.022 | 0.03477 | 6094 |

## 10. Diagnóstico Científico de 5 Puntos y Recomendación Honesta

1. **Centrado de tasa base market-neutral (EXCESS_SIMPLE & BETA_HEDGED vs sesgo alcista v1):** En las 16 celdas evaluadas, la tasa base OOS de los estimandos market-neutral queda centrada cerca de 0.50: `EXCESS_SIMPLE` media = 0.5165 (rango [0.5041, 0.5411], Uncertainty media = 0.24957), `BETA_HEDGED` media = 0.5077 (rango [0.4950, 0.5250], Uncertainty media = 0.24984). Contraste con DR-3 v1 (retornos direccionales crudos): el sesgo alcista alcanzaba 0.5477–0.5983 en `US_FULL` (drift neto +17.5 a +141.1 bps) y 0.5194–0.5470 en `ADR_DUAL` (drift neto +15.3 a +149.4 bps). Desviación media `|base_rate - 0.50|` reducida de 0.0523 (v1) a 0.0133 (v2).
2. **Ortogonalización causal en train y ganancia de rango efectivo (N_eff):** La ortogonalización secuencial Gram-Schmidt por bloques ajustada estrictamente en `train` (cero fuga desde `cal`/`test`) eleva el rango efectivo de participación de Pearson `N_eff` desde 2.804 a 4.512 (ganancia media = +1.708, positiva en 16/16 celdas; Spearman media 2.860 -> 4.532), con correlación máxima absoluta inter-bloque en `train` = 2.55e-15 (vs DR-3 v1: `US_FULL` `N_eff = 2.055`, max `|ρ| = 0.831`; `ADR_DUAL` `N_eff = 1.922`, max `|ρ| = 0.924`).
3. **Ablación de calibración en cal y descomposición exacta de Murphy (Reliability vs Resolution):** La calibración causal en `cal` corrige la descalibración severa de DR-3 v1 (v1 `Reliability` = 0.0259–0.0313, `Brier` = 0.2671–0.2776, `BSS` = -0.110 a -0.068). En DR-3 v2 (descomposición de Murphy exacta con residual `<= 1e-12`; tabla 2dp / 3dp): `v2a_ortho_raw` Brier = 0.25029 (BSS = -0.00117, Rel_2dp = 0.00161, Res_2dp = 0.00101); `v2b_ortho_platt` Brier = 0.25085 (BSS = -0.00340, Rel_2dp = 0.00250, Res_2dp = 0.00134); `v2c_ortho_isotonic_pava` Brier = 0.25299 (BSS = -0.01197, Rel_2dp = 0.00505, Res_2dp = 0.00174); `v2d_ortho_temp_shrink` Brier = 0.25018 (BSS = -0.00074, Rel_2dp = 0.00146, Res_2dp = 0.00098, mediana `T` = 1.41). Celdas con `Resolution_2dp > Reliability_2dp` en el mejor candidato (`v2d_ortho_temp_shrink`): 1/16.
4. **Control de multiplicidad (64 hipótesis RW/SPA, MCS 95%, circular-shift) y abstención neta:** Bajo control estricto simultáneo de las 64 hipótesis (`T_oos` = 504 fechas sincronizadas, `horizon_floor = 15`, `B = 2000`): vs `CONST_050` (`SPA_c` = 0.7221, min `p_RW64` = 0.7471, rechazos = 0/64); vs `CAUSAL_BASE_RATE` (`SPA_c` = 0.9830, min `p_RW64` = 0.9680, rechazos = 0/64); vs `SIMPLE_RS_SPY_1F` (`SPA_c` = 0.6657, min `p_RW64` = 0.7216, rechazos = 0/64). El mayor `BSS vs CONST_050` entre las 64 combinaciones es +0.00589 (1/64 `>= MRE = 0.005`); circular-shift nominal `p <= 0.05`: 2/64. El mejor candidato medio (`v2d_ortho_temp_shrink`, BSS medio = -0.00074, MCS 95% en 16/16 celdas) reporta utilidad neta media de portafolio tras costos (`-10` US / `-20` ADR bps): `τ=0.00` = -2.60 bps (cov 100.0%), `τ=0.03` = -1.40 bps (cov 8.7%), `τ=0.05` = -0.77 bps (cov 1.1%).
5. **Potencia prospectiva / MDE (M ∈ {1, 2, 4, 8}, T_oos vs T=126) y recomendación honesta:** Potencia prospectiva en `MRE = 0.005` BSS (`0.00125` Brier) vs `CONST_050` con corrección HAC: para `v2d_ortho_temp_shrink` (`mean |p - 0.50| = 0.0099`), la potencia máxima en `T_oos` es 1.000 (`M=1`, mejor `MDE@0.80 = 0.00055`) y 1.000 (`M=8`), y en holdout (`T=126`) 1.000 (`M=1`, mejor `MDE@0.80 = 0.00110`). Usando la dispersión ex-ante sin contracción (Fold-1 `train` de `v2a_ortho_raw`), la potencia máxima es 1.000 (`M=1`, `T_oos`, mejor `MDE@0.80 = 0.00128`), 1.000 (`M=8`, `T_oos`), y 0.999 (`M=1`, `T=126`, mejor `MDE@0.80 = 0.00256`). Recomendación final: `ARCHIVE_DR3_DIRECTIONAL_NO_OHLCV_MARKET_NEUTRAL_EDGE` — ARCHIVAR DR-3 como motor predictivo direccional basado exclusivamente en barras diarias OHLCV. NO ejecutar corrida confirmatoria ni consumir el holdout sellado (`2026-05-28 .. 2026-11-24`). Tras eliminar el sesgo alcista v1 (estimandos centrados en ~0.50), ortogonalizar estrictamente en `train` y calibrar en `cal`, ninguna de las 64 hipótesis supera a `CONST_050` ni a los benchmarks parsimoniosos bajo control FWER/SPA (`SPA_c` vs `CONST_050` = 0.7221, vs `CAUSAL_BASE_RATE` = 0.9830, vs `SIMPLE_RS_SPY_1F` = 0.6657; rechazos RW-64 = 0/64, 0/64, 0/64; máx `BSS` = +0.00589 vs `MRE = 0.005`), y la calibración óptima (`v2d_ortho_temp_shrink`) colapsa hacia `p ≈ 0.50` para evitar perder Brier frente al ruido. Retomar DR-3 únicamente si se incorporan fuentes de información genuinamente nuevas y PIT (p. ej. flujo/posicionamiento de opciones, fundamentales/earnings o microestructura intradiaria).

### Veredicto Exploratorio Final: `ARCHIVE_DR3_DIRECTIONAL_NO_OHLCV_MARKET_NEUTRAL_EDGE`

- ARCHIVAR DR-3 como motor predictivo direccional basado exclusivamente en barras diarias OHLCV. NO ejecutar corrida confirmatoria ni consumir el holdout sellado (`2026-05-28 .. 2026-11-24`). Tras eliminar el sesgo alcista v1 (estimandos centrados en ~0.50), ortogonalizar estrictamente en `train` y calibrar en `cal`, ninguna de las 64 hipótesis supera a `CONST_050` ni a los benchmarks parsimoniosos bajo control FWER/SPA (`SPA_c` vs `CONST_050` = 0.7221, vs `CAUSAL_BASE_RATE` = 0.9830, vs `SIMPLE_RS_SPY_1F` = 0.6657; rechazos RW-64 = 0/64, 0/64, 0/64; máx `BSS` = +0.00589 vs `MRE = 0.005`), y la calibración óptima (`v2d_ortho_temp_shrink`) colapsa hacia `p ≈ 0.50` para evitar perder Brier frente al ruido. Retomar DR-3 únicamente si se incorporan fuentes de información genuinamente nuevas y PIT (p. ej. flujo/posicionamiento de opciones, fundamentales/earnings o microestructura intradiaria).
- **Justifica corrida confirmatoria DR-3 v2 prerregistrada:** `False`
- **Gobernanza Nivel 3 intacta:** `phase = EXPLORATORY`, `implement_authorized = False`, `used_sealed_holdout = False`, `is_holdout_consumed = False`.
