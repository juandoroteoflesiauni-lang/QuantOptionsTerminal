# Informe Exploratorio F3-6 — DR-1 v2 Log-HAR-IV (Causal PIT ORATS IV30, Ablaciones, Multiplicidad 60-Hipótesis, Potencia y VRP)

> **AVISO DE GOBERNANZA EXPLORATORIA:** Este reporte pertenece estrictamente a `phase = EXPLORATORY`. Toda selección del mejor candidato ocurre *in-`train_val`* y **NO autoriza promoción ni consumo de holdout** (`implement_authorized = False`, `used_sealed_holdout = False`, `is_holdout_consumed = False`).

## 1. Identidad del Experimento, Sellos Criptográficos y Gobernanza

- **Experiment ID:** `dr1_v2_log_har_iv_exploratory` (`version = 2.0.0-exploratory`)
- **Owner Engine:** `DR-1`
- **Phase:** `EXPLORATORY` (`implement_authorized = False`, `used_sealed_holdout = False`, `is_holdout_consumed = False`)
- **Manifest SHA-256 (20-field DR-7):** `a574019b28da21385e2c56c154573a8eb6669ce204cab46f47551ec2253a6c0d`
- **Preregistration Envelope SHA-256:** `2b6dba299ef4d521068d4f2e78a298d9a9bffc335342ff5c7f0ea9aea9c00099`
- **Data Snapshot SHA-256 (`169` archivos locales):** `1a8ea23e9542068b516bfb5ad89dd52c3c95ee5b721712adbbb9a98f436d250e`
- **Code Git Commit SHA:** `68120f064fdc589499e0fe74553a821250d75112`
- **Report SHA-256 (`allow_nan=False`):** `0ce369fdf4c8d8b568a7d98be55c2f1cd3de9d9803e9a61302a1d81e2e97092d`
- **Modelos evaluados (`10` en muestra OOS exactamente sincronizada):** `5` baselines (`CAUSAL_RW20, EXPANDING_MEAN_VAR, V1_LOG_HAR_RV_ROLL252, ORATS_IV30_RAW, ORATS_IV30_CALIBRATED`) + `5` candidatos (`v2a_har_iv_roll252_jensen, v2b_har_iv_exp_jensen, v2c_har_iv_exp_duan, v2d_har_iv_exp_duan_ridge1, v2e_har_iv_roll252_duan_ridge1`)
- **Mejor candidato exploratorio (*in-`train_val` — NO confirmatorio*):** `v2b_har_iv_exp_jensen`
- **Recomendación F3-7:** **`DUAL_TRACK_DEFER_HOLDOUT_ORATS_BENCHMARKS_COMPETITIVE`** — `v2b_har_iv_exp_jensen` mejora sustancialmente sobre `V1_LOG_HAR_RV_ROLL252` (media ΔQLIKE = +0.0957, SPA_c = 0.0010), pero NO domina de forma clara a los benchmarks parsimoniosos de IV30 (`ORATS_IV30_CALIBRATED`: media ΔQLIKE = -0.0028, SPA_c = 0.9205; `ORATS_IV30_RAW`: media ΔQLIKE = -0.0167, SPA_c = 1.0000). Antes de consumir el único disparo del holdout sellado (`126` ruedas; potencia M=1@MRE=0.845 en T=504), en F3-7 conviene decidir explícitamente si prerregistrar un modelo parsimonioso basado en IV30 o `v2b_har_iv_exp_jensen` únicamente con familia acotada (`M <= 2`), manteniendo `KEEP_RV_ONLY_FOR_VRP_OR_USE_CALIBRATED_SPREAD_WITH_CAUTION` para VRP.

## 2. Auditoría PIT, Barrera de Holdout Sellado (`0` filas) y Truncamiento Causal (`max_abs_diff = 0.0`)

- **Modo de selección de universo:** `RETROSPECTIVE_QUOTA` | **Símbolos cargados:** `56` (`delisted_count = 11`: `ATVI, CERN, DFS, FRC, HES, MRO, PXD, SIVB, SPLK, TWTR, VMW`)
- **Particiones DR-1:** `US_FULL` (44), `US_INDEX` (6 subconjunto ETF), `ADR_DUAL` (12), `BYMA_LITE` (0 → `DATA_UNAVAILABLE`)
- **Rango efectivo `EXPLORATORY` (`train + val`):** `2021-01-15 .. 2026-05-27` (`max_date < sealed_holdout_start` = `True`)
- **Holdout sellado intacto (`2026-05-28 .. 2026-11-24`):** `holdout_ohlcv_loaded = 0` (`5670` excluidas), `holdout_orats_loaded = 0` (`5667` excluidas), `holdout_splits_loaded = 0` (`1` excluidos).
- **ORATS IV30 real (`derivatives/orats_summaries/*.parquet:iv_30d_summary_dec`):** `status = AVAILABLE`, sesiones válidas `67531 / 67874` (`99.495%`), `orats_post_close_breaches = 0`, `max_iv_staleness_sessions = 5`.
- **PIT + DAG Kahn + Truncamiento Causal (`tol=0.0`, perturbación conjunta OHLCV + IV30):** `pit_valid = True`, `dag_valid = True`, `truncation_passed = True`, `max_abs_diff = 0.0`, `horizons = [2, 5, 10, 15]`, `symbols_checked = 12` (delisted: `ATVI, SIVB, TWTR`).

## 3. Ranking Global Exploratorio de los 5 Candidatos (Promedio sobre las 12 Celdas Evaluadas — *In-`train_val`*)

| Candidato | Window | Retransform | Ridge λ | Media QLIKE | Media ΔQL vs V1 | Media ΔQL vs RW20 | Media ΔQL vs ExpMean | Media ΔQL vs ORATS_Raw | Media ΔQL vs ORATS_Cal | Celdas MCS 95% | Celdas > V1 | Celdas > ORATS_Cal |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `v2b_har_iv_exp_jensen` | `expanding` | `jensen_gaussian` | `0.0001` | 0.4713 | +0.0957 | +0.1977 | +0.1553 | -0.0167 | -0.0028 | 12/12 | 12/12 | 3/12 |
| `v2d_har_iv_exp_duan_ridge1` | `expanding` | `duan_smearing` | `1.0` | 0.4732 | +0.0938 | +0.1958 | +0.1534 | -0.0186 | -0.0047 | 12/12 | 12/12 | 0/12 |
| `v2c_har_iv_exp_duan` | `expanding` | `duan_smearing` | `0.0001` | 0.4735 | +0.0935 | +0.1955 | +0.1531 | -0.0189 | -0.0050 | 12/12 | 12/12 | 0/12 |
| `v2a_har_iv_roll252_jensen` | `rolling_252` | `jensen_gaussian` | `0.0001` | 0.5125 | +0.0545 | +0.1565 | +0.1141 | -0.0579 | -0.0440 | 7/12 | 12/12 | 0/12 |
| `v2e_har_iv_roll252_duan_ridge1` | `rolling_252` | `duan_smearing` | `1.0` | 0.5154 | +0.0516 | +0.1536 | +0.1111 | -0.0608 | -0.0470 | 7/12 | 12/12 | 0/12 |

## 4. Tabla Empírica Completa — QLIKE por Modelo (10 Modelos en Muestra OOS Sincronizada) y MCS 95 % (`alpha = 0.05`)

| Universo | H | T_oos | N_sync / N_pre | RW20 | ExpMean | V1_HAR_RV | IV30_Raw | IV30_Cal | v2a | v2b | v2c | v2d | v2e | MCS 95% (QLIKE) |
| --- | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| `US_FULL` | 2 | 504 | 17721/17721 | 1.1752 | 1.0845 | 0.9666 | 0.8800 | 0.8860 | 0.9250 | 0.8896 | 0.8862 | 0.8860 | 0.9238 | `ORATS_IV30_RAW, ORATS_IV30_CALIBRATED, v2b_har_iv_exp_jensen, v2c_har_iv_exp_duan, v2d_har_iv_exp_duan_ridge1` |
| `US_FULL` | 5 | 504 | 17691/17691 | 0.7465 | 0.6378 | 0.5635 | 0.4573 | 0.4654 | 0.5003 | 0.4640 | 0.4662 | 0.4660 | 0.5049 | `ORATS_IV30_RAW, ORATS_IV30_CALIBRATED, v2b_har_iv_exp_jensen, v2c_har_iv_exp_duan, v2d_har_iv_exp_duan_ridge1` |
| `US_FULL` | 10 | 504 | 17641/17641 | 0.5827 | 0.4573 | 0.4339 | 0.3152 | 0.3229 | 0.3709 | 0.3230 | 0.3245 | 0.3243 | 0.3745 | `ORATS_IV30_RAW, ORATS_IV30_CALIBRATED, v2b_har_iv_exp_jensen, v2c_har_iv_exp_duan, v2d_har_iv_exp_duan_ridge1` |
| `US_FULL` | 15 | 504 | 17591/17591 | 0.5246 | 0.3782 | 0.3822 | 0.2593 | 0.2637 | 0.3195 | 0.2629 | 0.2643 | 0.2640 | 0.3222 | `ORATS_IV30_RAW, ORATS_IV30_CALIBRATED, v2b_har_iv_exp_jensen, v2c_har_iv_exp_duan, v2d_har_iv_exp_duan_ridge1` |
| `US_INDEX` | 2 | 504 | 3024/3024 | 0.9447 | 1.0152 | 0.8299 | 0.7427 | 0.7415 | 0.7878 | 0.7465 | 0.7471 | 0.7468 | 0.7704 | `ORATS_IV30_RAW, ORATS_IV30_CALIBRATED, v2a_har_iv_roll252_jensen, v2b_har_iv_exp_jensen, v2c_har_iv_exp_duan, v2d_har_iv_exp_duan_ridge1, v2e_har_iv_roll252_duan_ridge1` |
| `US_INDEX` | 5 | 504 | 3024/3024 | 0.5497 | 0.6082 | 0.4819 | 0.3807 | 0.3907 | 0.4195 | 0.3871 | 0.3914 | 0.3910 | 0.4286 | `ORATS_IV30_RAW, ORATS_IV30_CALIBRATED, v2b_har_iv_exp_jensen, v2c_har_iv_exp_duan, v2d_har_iv_exp_duan_ridge1` |
| `US_INDEX` | 10 | 504 | 3024/3024 | 0.4506 | 0.4686 | 0.4675 | 0.3114 | 0.3297 | 0.4063 | 0.3323 | 0.3360 | 0.3354 | 0.4190 | `CAUSAL_RW20, EXPANDING_MEAN_VAR, V1_LOG_HAR_RV_ROLL252, ORATS_IV30_RAW, ORATS_IV30_CALIBRATED, v2a_har_iv_roll252_jensen, v2b_har_iv_exp_jensen, v2c_har_iv_exp_duan, v2d_har_iv_exp_duan_ridge1, v2e_har_iv_roll252_duan_ridge1` |
| `US_INDEX` | 15 | 504 | 3024/3024 | 0.4086 | 0.4049 | 0.4640 | 0.2814 | 0.2981 | 0.4045 | 0.2999 | 0.3033 | 0.3026 | 0.4151 | `CAUSAL_RW20, EXPANDING_MEAN_VAR, V1_LOG_HAR_RV_ROLL252, ORATS_IV30_RAW, ORATS_IV30_CALIBRATED, v2a_har_iv_roll252_jensen, v2b_har_iv_exp_jensen, v2c_har_iv_exp_duan, v2d_har_iv_exp_duan_ridge1, v2e_har_iv_roll252_duan_ridge1` |
| `ADR_DUAL` | 2 | 504 | 6048/6048 | 1.1033 | 1.0545 | 0.9558 | 0.8642 | 0.8952 | 0.9082 | 0.8984 | 0.9097 | 0.9097 | 0.9164 | `ORATS_IV30_RAW, ORATS_IV30_CALIBRATED, v2a_har_iv_roll252_jensen, v2b_har_iv_exp_jensen, v2c_har_iv_exp_duan, v2d_har_iv_exp_duan_ridge1, v2e_har_iv_roll252_duan_ridge1` |
| `ADR_DUAL` | 5 | 504 | 6048/6048 | 0.6674 | 0.6153 | 0.5502 | 0.4450 | 0.4734 | 0.4982 | 0.4820 | 0.4847 | 0.4845 | 0.5015 | `ORATS_IV30_RAW, ORATS_IV30_CALIBRATED, v2a_har_iv_roll252_jensen, v2b_har_iv_exp_jensen, v2c_har_iv_exp_duan, v2d_har_iv_exp_duan_ridge1, v2e_har_iv_roll252_duan_ridge1` |
| `ADR_DUAL` | 10 | 504 | 6048/6048 | 0.4723 | 0.4302 | 0.3797 | 0.2862 | 0.3070 | 0.3330 | 0.3130 | 0.3125 | 0.3123 | 0.3330 | `ORATS_IV30_RAW, ORATS_IV30_CALIBRATED, v2a_har_iv_roll252_jensen, v2b_har_iv_exp_jensen, v2c_har_iv_exp_duan, v2d_har_iv_exp_duan_ridge1, v2e_har_iv_roll252_duan_ridge1` |
| `ADR_DUAL` | 15 | 504 | 6048/6048 | 0.4019 | 0.3635 | 0.3288 | 0.2314 | 0.2475 | 0.2762 | 0.2566 | 0.2558 | 0.2555 | 0.2755 | `ORATS_IV30_RAW, ORATS_IV30_CALIBRATED, v2a_har_iv_roll252_jensen, v2b_har_iv_exp_jensen, v2c_har_iv_exp_duan, v2d_har_iv_exp_duan_ridge1, v2e_har_iv_roll252_duan_ridge1` |
| `BYMA_LITE` | 2 | 0 | `DATA_UNAVAILABLE` | — | — | — | — | — | — | — | — | — | — | — |
| `BYMA_LITE` | 5 | 0 | `DATA_UNAVAILABLE` | — | — | — | — | — | — | — | — | — | — | — |
| `BYMA_LITE` | 10 | 0 | `DATA_UNAVAILABLE` | — | — | — | — | — | — | — | — | — | — | — |
| `BYMA_LITE` | 15 | 0 | `DATA_UNAVAILABLE` | — | — | — | — | — | — | — | — | — | — | — |

## 5. Detalle del Mejor Candidato Exploratorio (`v2b_har_iv_exp_jensen`) — Inferencia HAC, Clark-West, Circular-Shift, RW-60 y Métricas Secundarias

| Universo | H | ΔQL vs V1 (NW t) | p_RW60 vs V1 | ΔQL vs RW20 (NW t) | p_RW60 vs RW20 | ΔQL vs Exp (NW t) | p_RW60 vs Exp | ΔQL vs IV30_Cal (NW t) | p_RW60 vs IV30_Cal | p_Shift vs V1 | MAE_vol (Best / V1 / IV30_Cal) | $R^2_{\text{var}}$ | $R^2_{\text{log}}$ | CW t (log vs V1) |
| --- | ---: | --- | ---: | --- | ---: | --- | ---: | --- | ---: | ---: | --- | ---: | ---: | ---: |
| `US_FULL` | 2 | +0.0770 (5.87) | 0.0025 | +0.2856 (7.61) | 0.0050 | +0.1949 (4.80) | 0.0620 | -0.0036 (-0.33) | 1.0000 | 0.0090 | 0.2063 / 0.2131 / 0.1887 | +0.0337 | +0.1844 | 10.68 |
| `US_FULL` | 5 | +0.0996 (4.57) | 0.0005 | +0.2826 (8.19) | 0.0005 | +0.1739 (5.77) | 0.0190 | +0.0014 (0.26) | 0.9965 | 0.0045 | 0.1424 / 0.1517 / 0.1440 | +0.0983 | +0.3937 | 10.58 |
| `US_FULL` | 10 | +0.1108 (4.16) | 0.0005 | +0.2597 (6.31) | 0.0005 | +0.1343 (6.61) | 0.0035 | -0.0002 (-0.05) | 1.0000 | 0.0005 | 0.1207 / 0.1344 / 0.1211 | +0.1090 | +0.4308 | 9.91 |
| `US_FULL` | 15 | +0.1193 (4.31) | 0.0005 | +0.2618 (5.70) | 0.0005 | +0.1154 (6.55) | 0.0015 | +0.0008 (0.21) | 0.9865 | 0.0005 | 0.1104 / 0.1288 / 0.1102 | +0.1154 | +0.4372 | 10.58 |
| `US_INDEX` | 2 | +0.0834 (4.34) | 0.0135 | +0.1982 (3.43) | 0.1479 | +0.2687 (2.87) | 0.1439 | -0.0050 (-0.24) | 0.9995 | 0.0090 | 0.0831 / 0.0915 / 0.0740 | +0.3517 | +0.2467 | 9.81 |
| `US_INDEX` | 5 | +0.0948 (2.67) | 0.0135 | +0.1627 (3.42) | 0.0620 | +0.2212 (2.93) | 0.0725 | +0.0036 (0.30) | 0.9935 | 0.0130 | 0.0574 / 0.0626 / 0.0555 | +0.2451 | +0.4417 | 7.19 |
| `US_INDEX` | 10 | +0.1352 (2.20) | 0.0045 | +0.1183 (1.99) | 0.1314 | +0.1363 (2.81) | 0.0555 | -0.0026 (-0.43) | 1.0000 | 0.0260 | 0.0520 / 0.0587 / 0.0505 | +0.1580 | +0.4372 | 5.04 |
| `US_INDEX` | 15 | +0.1641 (2.17) | 0.0025 | +0.1087 (1.71) | 0.1384 | +0.1050 (2.71) | 0.0495 | -0.0018 (-0.25) | 1.0000 | 0.0340 | 0.0503 / 0.0589 / 0.0489 | +0.1221 | +0.4189 | 4.37 |
| `ADR_DUAL` | 2 | +0.0574 (5.99) | 0.0025 | +0.2049 (4.77) | 0.0750 | +0.1562 (4.69) | 0.0580 | -0.0032 (-0.25) | 0.9990 | 0.0105 | 0.2297 / 0.2437 / 0.2091 | +0.0732 | +0.1130 | 10.90 |
| `ADR_DUAL` | 5 | +0.0682 (5.43) | 0.0005 | +0.1854 (5.30) | 0.0060 | +0.1333 (5.38) | 0.0205 | -0.0086 (-1.07) | 1.0000 | 0.0090 | 0.1574 / 0.1722 / 0.1582 | +0.1152 | +0.3073 | 10.13 |
| `ADR_DUAL` | 10 | +0.0666 (5.07) | 0.0005 | +0.1592 (4.92) | 0.0005 | +0.1171 (5.69) | 0.0055 | -0.0060 (-1.29) | 1.0000 | 0.0045 | 0.1312 / 0.1461 / 0.1316 | +0.1603 | +0.3607 | 9.23 |
| `ADR_DUAL` | 15 | +0.0722 (6.04) | 0.0005 | +0.1453 (4.21) | 0.0005 | +0.1069 (5.57) | 0.0015 | -0.0090 (-1.72) | 1.0000 | 0.0005 | 0.1217 / 0.1390 / 0.1208 | +0.1620 | +0.3780 | 9.11 |

## 6. Control Estricto de Multiplicidad Exploratoria (Familia Conjunta de 60 Hipótesis = 5 Candidatos × 12 Celdas)

- **Hipótesis simultáneas (`M`):** `60` | **Fechas OOS comunes sincronizadas (`T_common`):** `491` (`B = 2000`, `horizon_floor = 15`, `seed = 42`)
- **Alineación de matriz `T_common × 60`:** Exact F3-5 whole-date intersection across all evaluated (universe, H) cells: each column j in {1..M} stores the whole-date cross-sectional mean daily QLIKE differential d_{t,j} = L_ref(t) - L_cand(t) on the strict calendar-date intersection of all 12 evaluated cells (491 common OOS dates). Joint Romano-Wolf stepdown and Hansen SPA resample whole date rows simultaneously via Politis-Romano stationary bootstrap with horizon_floor = max(H) = 15, B = 2000, seed = 42, preserving cross-universe, cross-horizon, cross-candidate, and overlapping-label serial dependence.

| Referencia Baseline | T_SPA (QLIKE) | SPA_l | SPA_c | SPA_u | Mejor Hipótesis SPA | Hipótesis con p_RW60 < 0.05 | Min p_RW60 (QLIKE) | T_SPA (MSE pct²) | SPA_c (MSE) |
| --- | ---: | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: |
| `CAUSAL_RW20` | 7.764 | 0.0005 | 0.0005 | 0.0005 | `US_FULL:H5:v2b_har_iv_exp_jensen` | 35/60 | 0.0005 | 7.046 | 0.0015 |
| `EXPANDING_MEAN_VAR` | 7.728 | 0.0005 | 0.0005 | 0.0005 | `US_FULL:H15:v2d_har_iv_exp_duan_ridge1` | 31/60 | 0.0015 | 7.038 | 0.0005 |
| `V1_LOG_HAR_RV_ROLL252` | 7.194 | 0.0010 | 0.0010 | 0.0010 | `ADR_DUAL:H15:v2d_har_iv_exp_duan_ridge1` | 53/60 | 0.0005 | 3.982 | 0.0365 |
| `ORATS_IV30_RAW` | 0.000 | 1.0000 | 1.0000 | 1.0000 | `US_INDEX:H2:v2d_har_iv_exp_duan_ridge1` | 0/60 | 0.9995 | 0.875 | 0.8761 |
| `ORATS_IV30_CALIBRATED` | 0.352 | 0.7096 | 0.9205 | 0.9915 | `US_FULL:H15:v2b_har_iv_exp_jensen` | 0/60 | 0.9865 | 1.149 | 0.7296 |

- **MCS 95 % Agrupado `H2` (`T = 504`):** QLIKE=`{ORATS_IV30_RAW, ORATS_IV30_CALIBRATED, v2b_har_iv_exp_jensen, v2c_har_iv_exp_duan, v2d_har_iv_exp_duan_ridge1}` | MSE=`{EXPANDING_MEAN_VAR, ORATS_IV30_RAW, ORATS_IV30_CALIBRATED, v2b_har_iv_exp_jensen, v2c_har_iv_exp_duan, v2d_har_iv_exp_duan_ridge1, v2e_har_iv_roll252_duan_ridge1}`
- **MCS 95 % Agrupado `H5` (`T = 504`):** QLIKE=`{ORATS_IV30_RAW, ORATS_IV30_CALIBRATED, v2b_har_iv_exp_jensen, v2d_har_iv_exp_duan_ridge1}` | MSE=`{EXPANDING_MEAN_VAR, V1_LOG_HAR_RV_ROLL252, ORATS_IV30_RAW, ORATS_IV30_CALIBRATED, v2a_har_iv_roll252_jensen, v2b_har_iv_exp_jensen, v2c_har_iv_exp_duan, v2d_har_iv_exp_duan_ridge1, v2e_har_iv_roll252_duan_ridge1}`
- **MCS 95 % Agrupado `H10` (`T = 504`):** QLIKE=`{ORATS_IV30_RAW}` | MSE=`{EXPANDING_MEAN_VAR, V1_LOG_HAR_RV_ROLL252, ORATS_IV30_RAW, ORATS_IV30_CALIBRATED, v2a_har_iv_roll252_jensen, v2b_har_iv_exp_jensen, v2c_har_iv_exp_duan, v2d_har_iv_exp_duan_ridge1, v2e_har_iv_roll252_duan_ridge1}`
- **MCS 95 % Agrupado `H15` (`T = 504`):** QLIKE=`{ORATS_IV30_RAW, ORATS_IV30_CALIBRATED, v2b_har_iv_exp_jensen, v2c_har_iv_exp_duan, v2d_har_iv_exp_duan_ridge1}` | MSE=`{EXPANDING_MEAN_VAR, V1_LOG_HAR_RV_ROLL252, ORATS_IV30_RAW, ORATS_IV30_CALIBRATED, v2a_har_iv_roll252_jensen, v2b_har_iv_exp_jensen, v2c_har_iv_exp_duan, v2d_har_iv_exp_duan_ridge1, v2e_har_iv_roll252_duan_ridge1}`

## 7. Ablaciones Pareadas, Distribución Empírica del Factor de Duan Smearing y Auditoría del Fallo v1 (`US_INDEX H=10, 15`)

### 7.1 Tabla de Ablaciones Pareadas (`ΔQLIKE > 0` = la modificación mejora QLIKE)

| Ablación | Cambio (`from -> to`) | Celdas Mejoradas | Media ΔQLIKE | Mediana ΔQLIKE | Min ΔQLIKE | Max ΔQLIKE | Media ΔMAE_vol |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `plus_iv30_v2a_vs_v1` | `V1_LOG_HAR_RV_ROLL252 -> v2a_har_iv_roll252_jensen` | 12/12 | +0.0545 | +0.0561 | +0.0416 | +0.0632 | +0.0035 |
| `rolling252_to_expanding_jensen` | `v2a_har_iv_roll252_jensen -> v2b_har_iv_exp_jensen` | 12/12 | +0.0412 | +0.0359 | +0.0099 | +0.1046 | +0.0080 |
| `rolling252_to_expanding_duan_ridge1` | `v2e_har_iv_roll252_duan_ridge1 -> v2d_har_iv_exp_duan_ridge1` | 12/12 | +0.0422 | +0.0376 | +0.0067 | +0.1124 | +0.0079 |
| `jensen_to_duan_expanding` | `v2b_har_iv_exp_jensen -> v2c_har_iv_exp_duan` | 3/12 | -0.0022 | -0.0018 | -0.0113 | +0.0034 | +0.0034 |
| `ridge_1e4_to_1_expanding_duan` | `v2c_har_iv_exp_duan -> v2d_har_iv_exp_duan_ridge1` | 12/12 | +0.0003 | +0.0003 | +0.0000 | +0.0007 | +0.0000 |
| `best_har_iv_vs_orats_calibrated` | `ORATS_IV30_CALIBRATED -> v2b_har_iv_exp_jensen` | 3/12 | -0.0028 | -0.0029 | -0.0090 | +0.0036 | -0.0042 |

### 7.2 Distribución Empírica de Duan Smearing (`smear = mean(exp(resid))`) en Ajustes Reales OOS

| Modelo | N Fits OOS | Min | p5 | Mediana | Media | p95 | Max | Clamp Count | Media Jensen `exp(0.5·σ²)` |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `v2c_har_iv_exp_duan` | 94836 | 1.0928 | 1.1411 | 1.3265 | 1.5073 | 2.3552 | 3.4199 | 0 | 1.6085 |
| `v2d_har_iv_exp_duan_ridge1` | 94836 | 1.0927 | 1.1412 | 1.3266 | 1.5074 | 2.3555 | 3.4200 | 0 | 1.6085 |
| `v2e_har_iv_roll252_duan_ridge1` | 94836 | 1.0325 | 1.1097 | 1.3843 | 1.5787 | 2.5953 | 5.9076 | 0 | 1.6786 |
| `ORATS_IV30_CALIBRATED` | 94836 | 1.1008 | 1.1455 | 1.3360 | 1.5125 | 2.3468 | 3.1673 | 0 | 1.6316 |

### 7.3 Auditoría Específica del Modo de Fallo v1 (`US_INDEX H=10` y `US_INDEX H=15`)

| Celda | V1_HAR_RV | RW20 | ExpMean | IV30_Cal | Mejor v2 | QLIKE Mejor v2 | ΔQL vs V1 (NW t) | ΔQL vs RW20 (NW t) | ΔQL vs Exp (NW t) | ¿Corrige fallo v1 vs RW20 & Exp? |
| --- | ---: | ---: | ---: | ---: | --- | ---: | --- | --- | --- | --- |
| `US_INDEX:H10` | 0.4675 | 0.4506 | 0.4686 | 0.3297 | `v2b_har_iv_exp_jensen` | 0.3323 | +0.1352 (2.20) | +0.1183 (1.99) | +0.1363 (2.81) | `True` |
| `US_INDEX:H15` | 0.4640 | 0.4086 | 0.4049 | 0.2981 | `v2b_har_iv_exp_jensen` | 0.2999 | +0.1641 (2.17) | +0.1087 (1.71) | +0.1050 (2.71) | `True` |

## 8. Diagnóstico de Potencia y MDE para un Futuro `v2_confirmatory` (Candidato `v2b_har_iv_exp_jensen`, *Selección Exploratoria*)

- **Advertencia:** `IN_TRAIN_VAL_EXPLORATORY_SELECTION_NOT_CONFIRMATORY` — La potencia en `observed_effect` es un diagnóstico exploratorio sujeto a sesgo de selección (*winner's curse*), NO un gate confirmatorio.
- **Factibilidad global declarada:** **`POWERED_ONLY_FOR_NARROW_M1_CONFIRMATORY`** — Para `v2b_har_iv_exp_jensen` vs `V1_LOG_HAR_RV_ROLL252` con `MRE = 0.02` QLIKE y σ ex-ante Fold-0: en escala walk-forward (`T=504`), la potencia prospectiva máxima en `MRE=0.02` es 0.845 (`M=1`, mejor MDE@0.80 = 0.0187) y 0.509 (`M=12`); en la escala real del holdout sellado (`T=126`), la potencia máxima en `MRE=0.02` es 0.377 (`M=1`, mejor MDE@0.80 = 0.0374). En el efecto exploratorio observado (diagnóstico no confirmatorio), la potencia máxima en `M=1` alcanza 1.000 (`T=504`) y 0.985 (`T=126`). Conclusión: una corrida confirmatoria de familia amplia (`M=12`) con `MRE=0.02` NO tiene potencia suficiente para pasar el gate `>= 0.60`; únicamente una hipótesis acotada (`M=1` o `M=2`) con un MRE recalibrado o mayor tamaño muestral es estadísticamente viable.

### 8.1 Escala Walk-Forward (`T = 504` fechas OOS, `MRE = 0.02` QLIKE, `sigma` ex-ante Fold-0) — Horizonte Primario `H=5` y Celdas Clave

| Celda | Referencia | σ_Fold0 | ΔQL_obs (Expl) | M | MDE@0.80 | MDE@0.60 | Power@MRE(0.02) | Power@Obs(Expl) | N_req@MRE(0.80) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `US_FULL:H5` | `V1_LOG_HAR_RV_ROLL252` | 24.0995 | +0.0996 | 1 | 5.9684 | 4.5564 | 0.051 | 0.054 | 44884112 |
| `US_FULL:H5` | `V1_LOG_HAR_RV_ROLL252` | 24.0995 | +0.0996 | 2 | 6.7248 | 5.3128 | 0.025 | 0.028 | 56981275 |
| `US_FULL:H5` | `V1_LOG_HAR_RV_ROLL252` | 24.0995 | +0.0996 | 4 | 7.4004 | 5.9883 | 0.013 | 0.014 | 69004639 |
| `US_FULL:H5` | `V1_LOG_HAR_RV_ROLL252` | 24.0995 | +0.0996 | 12 | 8.3530 | 6.9409 | 0.004 | 0.005 | 87912909 |
| `US_FULL:H5` | `CAUSAL_RW20` | 24.1020 | +0.2826 | 1 | 5.9691 | 4.5569 | 0.051 | 0.063 | 44893729 |
| `US_FULL:H5` | `CAUSAL_RW20` | 24.1020 | +0.2826 | 2 | 6.7255 | 5.3133 | 0.025 | 0.033 | 56993485 |
| `US_FULL:H5` | `CAUSAL_RW20` | 24.1020 | +0.2826 | 4 | 7.4012 | 5.9889 | 0.013 | 0.017 | 69019425 |
| `US_FULL:H5` | `CAUSAL_RW20` | 24.1020 | +0.2826 | 12 | 8.3539 | 6.9416 | 0.004 | 0.006 | 87931746 |
| `US_FULL:H5` | `EXPANDING_MEAN_VAR` | 24.1178 | +0.1739 | 1 | 5.9730 | 4.5598 | 0.051 | 0.058 | 44952546 |
| `US_FULL:H5` | `EXPANDING_MEAN_VAR` | 24.1178 | +0.1739 | 2 | 6.7299 | 5.3168 | 0.025 | 0.030 | 57068154 |
| `US_FULL:H5` | `EXPANDING_MEAN_VAR` | 24.1178 | +0.1739 | 4 | 7.4060 | 5.9929 | 0.013 | 0.015 | 69109849 |
| `US_FULL:H5` | `EXPANDING_MEAN_VAR` | 24.1178 | +0.1739 | 12 | 8.3593 | 6.9462 | 0.004 | 0.005 | 88046948 |
| `US_FULL:H5` | `ORATS_IV30_CALIBRATED` | 35.3439 | +0.0014 | 1 | 8.7532 | 6.6823 | 0.051 | 0.050 | 96540069 |
| `US_FULL:H5` | `ORATS_IV30_CALIBRATED` | 35.3439 | +0.0014 | 2 | 9.8625 | 7.7916 | 0.025 | 0.025 | 122559544 |
| `US_FULL:H5` | `ORATS_IV30_CALIBRATED` | 35.3439 | +0.0014 | 4 | 10.8533 | 8.7824 | 0.013 | 0.013 | 148420285 |
| `US_FULL:H5` | `ORATS_IV30_CALIBRATED` | 35.3439 | +0.0014 | 12 | 12.2504 | 10.1794 | 0.004 | 0.004 | 189089591 |
| `US_INDEX:H5` | `V1_LOG_HAR_RV_ROLL252` | 0.1899 | +0.0948 | 1 | 0.0470 | 0.0359 | 0.278 | 1.000 | 2787 |
| `US_INDEX:H5` | `V1_LOG_HAR_RV_ROLL252` | 0.1899 | +0.0948 | 2 | 0.0530 | 0.0419 | 0.183 | 0.999 | 3538 |
| `US_INDEX:H5` | `V1_LOG_HAR_RV_ROLL252` | 0.1899 | +0.0948 | 4 | 0.0583 | 0.0472 | 0.118 | 0.997 | 4284 |
| `US_INDEX:H5` | `V1_LOG_HAR_RV_ROLL252` | 0.1899 | +0.0948 | 12 | 0.0658 | 0.0547 | 0.057 | 0.991 | 5458 |
| `US_INDEX:H5` | `CAUSAL_RW20` | 0.4374 | +0.1627 | 1 | 0.1083 | 0.0827 | 0.118 | 0.982 | 14784 |
| `US_INDEX:H5` | `CAUSAL_RW20` | 0.4374 | +0.1627 | 2 | 0.1220 | 0.0964 | 0.067 | 0.962 | 18768 |
| `US_INDEX:H5` | `CAUSAL_RW20` | 0.4374 | +0.1627 | 4 | 0.1343 | 0.1087 | 0.037 | 0.932 | 22728 |
| `US_INDEX:H5` | `CAUSAL_RW20` | 0.4374 | +0.1627 | 12 | 0.1516 | 0.1260 | 0.015 | 0.863 | 28956 |
| `US_INDEX:H5` | `EXPANDING_MEAN_VAR` | 0.4343 | +0.2212 | 1 | 0.1076 | 0.0821 | 0.119 | 1.000 | 14576 |
| `US_INDEX:H5` | `EXPANDING_MEAN_VAR` | 0.4343 | +0.2212 | 2 | 0.1212 | 0.0957 | 0.067 | 0.999 | 18505 |
| `US_INDEX:H5` | `EXPANDING_MEAN_VAR` | 0.4343 | +0.2212 | 4 | 0.1334 | 0.1079 | 0.038 | 0.998 | 22410 |
| `US_INDEX:H5` | `EXPANDING_MEAN_VAR` | 0.4343 | +0.2212 | 12 | 0.1505 | 0.1251 | 0.015 | 0.993 | 28550 |
| `US_INDEX:H5` | `ORATS_IV30_CALIBRATED` | 0.0979 | +0.0036 | 1 | 0.0243 | 0.0185 | 0.658 | 0.100 | 742 |
| `US_INDEX:H5` | `ORATS_IV30_CALIBRATED` | 0.0979 | +0.0036 | 2 | 0.0273 | 0.0216 | 0.536 | 0.055 | 941 |
| `US_INDEX:H5` | `ORATS_IV30_CALIBRATED` | 0.0979 | +0.0036 | 4 | 0.0301 | 0.0243 | 0.424 | 0.030 | 1140 |
| `US_INDEX:H5` | `ORATS_IV30_CALIBRATED` | 0.0979 | +0.0036 | 12 | 0.0339 | 0.0282 | 0.278 | 0.012 | 1452 |
| `US_INDEX:H10` | `V1_LOG_HAR_RV_ROLL252` | 0.1516 | +0.1352 | 1 | 0.0531 | 0.0405 | 0.239 | 1.000 | 3551 |
| `US_INDEX:H10` | `V1_LOG_HAR_RV_ROLL252` | 0.1516 | +0.1352 | 2 | 0.0598 | 0.0473 | 0.153 | 1.000 | 4508 |
| `US_INDEX:H10` | `V1_LOG_HAR_RV_ROLL252` | 0.1516 | +0.1352 | 4 | 0.0658 | 0.0533 | 0.096 | 1.000 | 5460 |
| `US_INDEX:H10` | `V1_LOG_HAR_RV_ROLL252` | 0.1516 | +0.1352 | 12 | 0.0743 | 0.0617 | 0.044 | 1.000 | 6956 |
| `US_INDEX:H10` | `CAUSAL_RW20` | 0.4176 | +0.1183 | 1 | 0.1462 | 0.1116 | 0.096 | 0.643 | 26950 |
| `US_INDEX:H10` | `CAUSAL_RW20` | 0.4176 | +0.1183 | 2 | 0.1648 | 0.1302 | 0.053 | 0.520 | 34213 |
| `US_INDEX:H10` | `CAUSAL_RW20` | 0.4176 | +0.1183 | 4 | 0.1813 | 0.1467 | 0.029 | 0.409 | 41432 |
| `US_INDEX:H10` | `CAUSAL_RW20` | 0.4176 | +0.1183 | 12 | 0.2047 | 0.1701 | 0.011 | 0.265 | 52785 |
| `US_INDEX:H10` | `EXPANDING_MEAN_VAR` | 0.3113 | +0.1363 | 1 | 0.1090 | 0.0832 | 0.117 | 0.928 | 14979 |
| `US_INDEX:H10` | `EXPANDING_MEAN_VAR` | 0.3113 | +0.1363 | 2 | 0.1228 | 0.0971 | 0.066 | 0.875 | 19016 |
| `US_INDEX:H10` | `EXPANDING_MEAN_VAR` | 0.3113 | +0.1363 | 4 | 0.1352 | 0.1094 | 0.037 | 0.807 | 23029 |
| `US_INDEX:H10` | `EXPANDING_MEAN_VAR` | 0.3113 | +0.1363 | 12 | 0.1526 | 0.1268 | 0.015 | 0.681 | 29339 |
| `US_INDEX:H10` | `ORATS_IV30_CALIBRATED` | 0.0845 | -0.0026 | 1 | 0.0296 | 0.0226 | 0.514 | 0.031 | 1105 |
| `US_INDEX:H10` | `ORATS_IV30_CALIBRATED` | 0.0845 | -0.0026 | 2 | 0.0334 | 0.0264 | 0.390 | 0.015 | 1403 |
| `US_INDEX:H10` | `ORATS_IV30_CALIBRATED` | 0.0845 | -0.0026 | 4 | 0.0367 | 0.0297 | 0.287 | 0.007 | 1699 |
| `US_INDEX:H10` | `ORATS_IV30_CALIBRATED` | 0.0845 | -0.0026 | 12 | 0.0414 | 0.0344 | 0.169 | 0.002 | 2164 |
| `US_INDEX:H15` | `V1_LOG_HAR_RV_ROLL252` | 0.1552 | +0.1641 | 1 | 0.0666 | 0.0508 | 0.185 | 1.000 | 5582 |
| `US_INDEX:H15` | `V1_LOG_HAR_RV_ROLL252` | 0.1552 | +0.1641 | 2 | 0.0750 | 0.0592 | 0.113 | 1.000 | 7086 |
| `US_INDEX:H15` | `V1_LOG_HAR_RV_ROLL252` | 0.1552 | +0.1641 | 4 | 0.0825 | 0.0668 | 0.068 | 1.000 | 8581 |
| `US_INDEX:H15` | `V1_LOG_HAR_RV_ROLL252` | 0.1552 | +0.1641 | 12 | 0.0931 | 0.0774 | 0.029 | 1.000 | 10932 |
| `US_INDEX:H15` | `CAUSAL_RW20` | 0.4047 | +0.1087 | 1 | 0.1736 | 0.1325 | 0.087 | 0.465 | 37970 |
| `US_INDEX:H15` | `CAUSAL_RW20` | 0.4047 | +0.1087 | 2 | 0.1956 | 0.1545 | 0.047 | 0.343 | 48203 |
| `US_INDEX:H15` | `CAUSAL_RW20` | 0.4047 | +0.1087 | 4 | 0.2152 | 0.1742 | 0.025 | 0.247 | 58374 |
| `US_INDEX:H15` | `CAUSAL_RW20` | 0.4047 | +0.1087 | 12 | 0.2429 | 0.2019 | 0.009 | 0.140 | 74369 |
| `US_INDEX:H15` | `EXPANDING_MEAN_VAR` | 0.2732 | +0.1050 | 1 | 0.1172 | 0.0895 | 0.111 | 0.720 | 17302 |
| `US_INDEX:H15` | `EXPANDING_MEAN_VAR` | 0.2732 | +0.1050 | 2 | 0.1320 | 0.1043 | 0.062 | 0.605 | 21965 |
| `US_INDEX:H15` | `EXPANDING_MEAN_VAR` | 0.2732 | +0.1050 | 4 | 0.1453 | 0.1176 | 0.035 | 0.494 | 26600 |
| `US_INDEX:H15` | `EXPANDING_MEAN_VAR` | 0.2732 | +0.1050 | 12 | 0.1640 | 0.1363 | 0.013 | 0.341 | 33889 |
| `US_INDEX:H15` | `ORATS_IV30_CALIBRATED` | 0.1156 | -0.0018 | 1 | 0.0496 | 0.0378 | 0.261 | 0.041 | 3097 |
| `US_INDEX:H15` | `ORATS_IV30_CALIBRATED` | 0.1156 | -0.0018 | 2 | 0.0559 | 0.0441 | 0.169 | 0.020 | 3932 |
| `US_INDEX:H15` | `ORATS_IV30_CALIBRATED` | 0.1156 | -0.0018 | 4 | 0.0615 | 0.0497 | 0.108 | 0.010 | 4762 |
| `US_INDEX:H15` | `ORATS_IV30_CALIBRATED` | 0.1156 | -0.0018 | 12 | 0.0694 | 0.0577 | 0.051 | 0.003 | 6066 |
| `ADR_DUAL:H5` | `V1_LOG_HAR_RV_ROLL252` | 0.1004 | +0.0682 | 1 | 0.0249 | 0.0190 | 0.638 | 1.000 | 780 |
| `ADR_DUAL:H5` | `V1_LOG_HAR_RV_ROLL252` | 0.1004 | +0.0682 | 2 | 0.0280 | 0.0221 | 0.516 | 1.000 | 990 |
| `ADR_DUAL:H5` | `V1_LOG_HAR_RV_ROLL252` | 0.1004 | +0.0682 | 4 | 0.0308 | 0.0250 | 0.404 | 1.000 | 1199 |
| `ADR_DUAL:H5` | `V1_LOG_HAR_RV_ROLL252` | 0.1004 | +0.0682 | 12 | 0.0348 | 0.0289 | 0.261 | 1.000 | 1528 |
| `ADR_DUAL:H5` | `CAUSAL_RW20` | 0.2587 | +0.1854 | 1 | 0.0641 | 0.0489 | 0.192 | 1.000 | 5175 |
| `ADR_DUAL:H5` | `CAUSAL_RW20` | 0.2587 | +0.1854 | 2 | 0.0722 | 0.0570 | 0.118 | 1.000 | 6569 |
| `ADR_DUAL:H5` | `CAUSAL_RW20` | 0.2587 | +0.1854 | 4 | 0.0795 | 0.0643 | 0.071 | 1.000 | 7955 |
| `ADR_DUAL:H5` | `CAUSAL_RW20` | 0.2587 | +0.1854 | 12 | 0.0897 | 0.0745 | 0.031 | 1.000 | 10135 |
| `ADR_DUAL:H5` | `EXPANDING_MEAN_VAR` | 0.2498 | +0.1333 | 1 | 0.0619 | 0.0472 | 0.200 | 1.000 | 4824 |
| `ADR_DUAL:H5` | `EXPANDING_MEAN_VAR` | 0.2498 | +0.1333 | 2 | 0.0697 | 0.0551 | 0.124 | 1.000 | 6124 |
| `ADR_DUAL:H5` | `EXPANDING_MEAN_VAR` | 0.2498 | +0.1333 | 4 | 0.0767 | 0.0621 | 0.075 | 0.999 | 7416 |
| `ADR_DUAL:H5` | `EXPANDING_MEAN_VAR` | 0.2498 | +0.1333 | 12 | 0.0866 | 0.0720 | 0.033 | 0.997 | 9448 |
| `ADR_DUAL:H5` | `ORATS_IV30_CALIBRATED` | 0.1034 | -0.0086 | 1 | 0.0256 | 0.0196 | 0.616 | 0.007 | 828 |
| `ADR_DUAL:H5` | `ORATS_IV30_CALIBRATED` | 0.1034 | -0.0086 | 2 | 0.0289 | 0.0228 | 0.492 | 0.003 | 1050 |
| `ADR_DUAL:H5` | `ORATS_IV30_CALIBRATED` | 0.1034 | -0.0086 | 4 | 0.0318 | 0.0257 | 0.382 | 0.001 | 1272 |
| `ADR_DUAL:H5` | `ORATS_IV30_CALIBRATED` | 0.1034 | -0.0086 | 12 | 0.0359 | 0.0298 | 0.243 | 0.000 | 1620 |

### 8.2 Escala Holdout Sellado (`T_holdout = 126` ruedas, `MRE = 0.02` QLIKE) — Horizonte Primario `H=5`

| Celda | Referencia | M | MDE@0.80 (T=126) | MDE@0.60 (T=126) | Power@MRE(0.02) | Power@Obs(Expl) |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| `US_FULL:H5` | `V1_LOG_HAR_RV_ROLL252` | 1 | 11.9369 | 9.1127 | 0.050 | 0.052 |
| `US_FULL:H5` | `V1_LOG_HAR_RV_ROLL252` | 2 | 13.4496 | 10.6255 | 0.025 | 0.026 |
| `US_FULL:H5` | `V1_LOG_HAR_RV_ROLL252` | 4 | 14.8008 | 11.9766 | 0.013 | 0.013 |
| `US_FULL:H5` | `V1_LOG_HAR_RV_ROLL252` | 12 | 16.7059 | 13.8818 | 0.004 | 0.004 |
| `US_FULL:H5` | `CAUSAL_RW20` | 1 | 11.9382 | 9.1137 | 0.050 | 0.056 |
| `US_FULL:H5` | `CAUSAL_RW20` | 2 | 13.4511 | 10.6266 | 0.025 | 0.029 |
| `US_FULL:H5` | `CAUSAL_RW20` | 4 | 14.8023 | 11.9779 | 0.013 | 0.015 |
| `US_FULL:H5` | `CAUSAL_RW20` | 12 | 16.7077 | 13.8833 | 0.004 | 0.005 |
| `US_FULL:H5` | `ORATS_IV30_CALIBRATED` | 1 | 17.5065 | 13.3646 | 0.050 | 0.050 |
| `US_FULL:H5` | `ORATS_IV30_CALIBRATED` | 2 | 19.7251 | 15.5832 | 0.025 | 0.025 |
| `US_FULL:H5` | `ORATS_IV30_CALIBRATED` | 4 | 21.7066 | 17.5647 | 0.013 | 0.013 |
| `US_FULL:H5` | `ORATS_IV30_CALIBRATED` | 12 | 24.5007 | 20.3589 | 0.004 | 0.004 |
| `US_INDEX:H5` | `V1_LOG_HAR_RV_ROLL252` | 1 | 0.0941 | 0.0718 | 0.132 | 0.805 |
| `US_INDEX:H5` | `V1_LOG_HAR_RV_ROLL252` | 2 | 0.1060 | 0.0837 | 0.076 | 0.708 |
| `US_INDEX:H5` | `V1_LOG_HAR_RV_ROLL252` | 4 | 0.1166 | 0.0944 | 0.043 | 0.604 |
| `US_INDEX:H5` | `V1_LOG_HAR_RV_ROLL252` | 12 | 0.1316 | 0.1094 | 0.017 | 0.447 |
| `US_INDEX:H5` | `CAUSAL_RW20` | 1 | 0.2166 | 0.1654 | 0.078 | 0.588 |
| `US_INDEX:H5` | `CAUSAL_RW20` | 2 | 0.2441 | 0.1928 | 0.042 | 0.463 |
| `US_INDEX:H5` | `CAUSAL_RW20` | 4 | 0.2686 | 0.2174 | 0.022 | 0.354 |
| `US_INDEX:H5` | `CAUSAL_RW20` | 12 | 0.3032 | 0.2519 | 0.008 | 0.220 |
| `US_INDEX:H5` | `ORATS_IV30_CALIBRATED` | 1 | 0.0485 | 0.0370 | 0.268 | 0.072 |
| `US_INDEX:H5` | `ORATS_IV30_CALIBRATED` | 2 | 0.0547 | 0.0432 | 0.175 | 0.038 |
| `US_INDEX:H5` | `ORATS_IV30_CALIBRATED` | 4 | 0.0601 | 0.0487 | 0.112 | 0.020 |
| `US_INDEX:H5` | `ORATS_IV30_CALIBRATED` | 12 | 0.0679 | 0.0564 | 0.053 | 0.007 |
| `ADR_DUAL:H5` | `V1_LOG_HAR_RV_ROLL252` | 1 | 0.0498 | 0.0380 | 0.259 | 0.961 |
| `ADR_DUAL:H5` | `V1_LOG_HAR_RV_ROLL252` | 2 | 0.0561 | 0.0443 | 0.168 | 0.926 |
| `ADR_DUAL:H5` | `V1_LOG_HAR_RV_ROLL252` | 4 | 0.0617 | 0.0499 | 0.107 | 0.879 |
| `ADR_DUAL:H5` | `V1_LOG_HAR_RV_ROLL252` | 12 | 0.0696 | 0.0579 | 0.051 | 0.780 |
| `ADR_DUAL:H5` | `CAUSAL_RW20` | 1 | 0.1282 | 0.0978 | 0.104 | 0.975 |
| `ADR_DUAL:H5` | `CAUSAL_RW20` | 2 | 0.1444 | 0.1141 | 0.058 | 0.949 |
| `ADR_DUAL:H5` | `CAUSAL_RW20` | 4 | 0.1589 | 0.1286 | 0.032 | 0.912 |
| `ADR_DUAL:H5` | `CAUSAL_RW20` | 12 | 0.1794 | 0.1490 | 0.012 | 0.831 |
| `ADR_DUAL:H5` | `ORATS_IV30_CALIBRATED` | 1 | 0.0512 | 0.0391 | 0.250 | 0.020 |
| `ADR_DUAL:H5` | `ORATS_IV30_CALIBRATED` | 2 | 0.0577 | 0.0456 | 0.161 | 0.009 |
| `ADR_DUAL:H5` | `ORATS_IV30_CALIBRATED` | 4 | 0.0635 | 0.0514 | 0.102 | 0.004 |
| `ADR_DUAL:H5` | `ORATS_IV30_CALIBRATED` | 12 | 0.0717 | 0.0596 | 0.048 | 0.001 |

### 8.3 Sensibilidad Ex-Ante Robusta (`σ_Fold0_MAD = 1.4826 · MAD`) ante Outliers de Cola en Fold-0 (`US_FULL`)

> Nota metodológica: La tabla 8.1 usa la desviación estándar muestral sin recortar (`σ_Fold0`) para paridad exacta con F3-5. En `US_FULL`, eventos extremos puntuales de colapso de IV30 en Fold-0 (p. ej. OPA en efectivo con `IV30 = 1%` que induce extrapolación log-lineal extrema) inflan `σ_Fold0` (>20 vs `σ_OOS ≈ 0.25`). La tabla siguiente reporta la factibilidad ex-ante usando el estimador robusto `σ_Fold0_MAD` (calculado estrictamente en Fold-0) junto con `σ_OOS`:

| Celda | Referencia | σ_Fold0 (raw) | σ_Fold0 (MAD) | σ_OOS | Max |Δ_Fold0| | M=1 MDE@0.80 (MAD, T=504) | M=1 Power@MRE (MAD, T=504) | M=12 Power@MRE (MAD, T=504) | M=1 Power@MRE (MAD, T=126) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `US_FULL:H5` | `V1_LOG_HAR_RV_ROLL252` | 24.0995 | 0.1020 | 0.2550 | 403.00 | 0.0253 | 0.627 | 0.251 | 0.254 |
| `US_FULL:H5` | `CAUSAL_RW20` | 24.1020 | 0.1732 | 0.4129 | 402.88 | 0.0429 | 0.314 | 0.070 | 0.143 |
| `US_FULL:H5` | `ORATS_IV30_CALIBRATED` | 35.3439 | 0.0430 | 0.0697 | 650.02 | 0.0107 | 0.999 | 0.979 | 0.754 |
| `US_INDEX:H5` | `V1_LOG_HAR_RV_ROLL252` | 0.1899 | 0.1217 | 0.4168 | 1.01 | 0.0302 | 0.502 | 0.161 | 0.206 |
| `US_INDEX:H5` | `CAUSAL_RW20` | 0.4374 | 0.1507 | 0.6035 | 5.01 | 0.0373 | 0.377 | 0.096 | 0.164 |
| `US_INDEX:H5` | `ORATS_IV30_CALIBRATED` | 0.0979 | 0.0348 | 0.1592 | 0.73 | 0.0086 | 1.000 | 0.999 | 0.892 |
| `ADR_DUAL:H5` | `V1_LOG_HAR_RV_ROLL252` | 0.1004 | 0.0633 | 0.1624 | 0.64 | 0.0157 | 0.937 | 0.704 | 0.477 |
| `ADR_DUAL:H5` | `CAUSAL_RW20` | 0.2587 | 0.1379 | 0.4425 | 1.65 | 0.0342 | 0.425 | 0.119 | 0.180 |
| `ADR_DUAL:H5` | `ORATS_IV30_CALIBRATED` | 0.1034 | 0.0485 | 0.1017 | 1.06 | 0.0120 | 0.994 | 0.933 | 0.664 |

## 9. Diagnóstico Económico de VRP (`Log-HAR-IV` vs `RV_only`): ¿Colapsa el Spread `IV30² - RV_hat²`?

- **Recomendación Arquitectónica VRP:** **`KEEP_RV_ONLY_FOR_VRP_OR_USE_CALIBRATED_SPREAD_WITH_CAUTION`** — `v2b_har_iv_exp_jensen` comprime sustancialmente la dispersión del spread VRP (std ratio medio vs `V1_RV_only`: vol = 0.612, var = 0.698; corr(RV_hat, IV30) = 0.918 vs 0.776 en V1), aunque el cambio en correlación con VRP realizado es mixto/positivo (ΔPearson = +0.095, ΔSpearman = -0.007). Dado el riesgo de endogeneidad circular (`IV30` en ambos lados de `IV30² - RV_hat²`) y compresión del spread, se recomienda mantener `RV_only` como referencia primaria de VRP (arquitectura dual) y auditar el spread de `Log-HAR-IV` únicamente como diagnóstico secundario.

| Universo | H | Modelo | Media VRP_var | Std VRP_var | Std Ratio vs V1 | Std Ratio vs Real | Pearson r (var) | Spearman ρ (var) | Pearson r (vol) | Spearman ρ (vol) | Corr(RV_hat, IV30) |
| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `US_FULL` | 2 | `V1_LOG_HAR_RV_ROLL252` | -0.0642 | 0.2671 | 1.000 | 0.447 | +0.094 | +0.060 | +0.088 | +0.098 | +0.874 |
| `US_FULL` | 2 | `v2b_har_iv_exp_jensen` | -0.0615 | 0.1784 | 0.668 | 0.298 | +0.144 | -0.069 | +0.087 | +0.013 | +0.955 |
| `US_FULL` | 2 | `ORATS_IV30_CALIBRATED` | -0.0104 | 0.0556 | 0.208 | 0.093 | -0.037 | -0.135 | -0.034 | -0.117 | +0.992 |
| `US_FULL` | 2 | `CAUSAL_RW20` | -0.0194 | 0.2339 | 0.876 | 0.391 | +0.072 | +0.149 | +0.063 | +0.128 | +0.769 |
| `US_FULL` | 5 | `V1_LOG_HAR_RV_ROLL252` | -0.0087 | 0.1739 | 1.000 | 0.435 | +0.151 | +0.107 | +0.068 | +0.109 | +0.888 |
| `US_FULL` | 5 | `v2b_har_iv_exp_jensen` | -0.0103 | 0.1022 | 0.588 | 0.256 | +0.193 | +0.048 | +0.087 | +0.062 | +0.976 |
| `US_FULL` | 5 | `ORATS_IV30_CALIBRATED` | -0.0113 | 0.0455 | 0.262 | 0.114 | +0.016 | -0.140 | -0.032 | -0.110 | +0.993 |
| `US_FULL` | 5 | `CAUSAL_RW20` | -0.0194 | 0.2341 | 1.346 | 0.586 | +0.121 | +0.128 | +0.063 | +0.122 | +0.768 |
| `US_FULL` | 10 | `V1_LOG_HAR_RV_ROLL252` | -0.0068 | 0.1682 | 1.000 | 0.547 | +0.213 | +0.058 | +0.051 | +0.063 | +0.885 |
| `US_FULL` | 10 | `v2b_har_iv_exp_jensen` | -0.0103 | 0.0952 | 0.566 | 0.309 | +0.264 | -0.042 | +0.045 | -0.020 | +0.983 |
| `US_FULL` | 10 | `ORATS_IV30_CALIBRATED` | -0.0133 | 0.0538 | 0.320 | 0.175 | +0.163 | -0.123 | -0.018 | -0.093 | +0.992 |
| `US_FULL` | 10 | `CAUSAL_RW20` | -0.0192 | 0.2345 | 1.394 | 0.763 | +0.190 | +0.099 | +0.078 | +0.103 | +0.767 |
| `US_FULL` | 15 | `V1_LOG_HAR_RV_ROLL252` | -0.0079 | 0.1739 | 1.000 | 0.641 | +0.243 | +0.040 | +0.055 | +0.045 | +0.873 |
| `US_FULL` | 15 | `v2b_har_iv_exp_jensen` | -0.0123 | 0.0954 | 0.549 | 0.352 | +0.333 | -0.056 | +0.062 | -0.028 | +0.983 |
| `US_FULL` | 15 | `ORATS_IV30_CALIBRATED` | -0.0149 | 0.0638 | 0.367 | 0.235 | +0.278 | -0.092 | +0.019 | -0.061 | +0.991 |
| `US_FULL` | 15 | `CAUSAL_RW20` | -0.0188 | 0.2347 | 1.350 | 0.865 | +0.220 | +0.067 | +0.077 | +0.079 | +0.766 |
| `US_INDEX` | 2 | `V1_LOG_HAR_RV_ROLL252` | -0.0130 | 0.0393 | 1.000 | 0.415 | +0.169 | -0.043 | +0.046 | -0.008 | +0.846 |
| `US_INDEX` | 2 | `v2b_har_iv_exp_jensen` | -0.0103 | 0.0390 | 0.993 | 0.413 | +0.459 | -0.066 | +0.186 | +0.001 | +0.942 |
| `US_INDEX` | 2 | `ORATS_IV30_CALIBRATED` | +0.0014 | 0.0154 | 0.391 | 0.163 | +0.407 | -0.093 | +0.151 | -0.076 | +0.981 |
| `US_INDEX` | 2 | `CAUSAL_RW20` | -0.0044 | 0.0395 | 1.004 | 0.417 | -0.132 | -0.019 | -0.098 | -0.042 | +0.744 |
| `US_INDEX` | 5 | `V1_LOG_HAR_RV_ROLL252` | -0.0009 | 0.0173 | 1.000 | 0.252 | -0.113 | -0.080 | -0.128 | -0.086 | +0.856 |
| `US_INDEX` | 5 | `v2b_har_iv_exp_jensen` | -0.0018 | 0.0184 | 1.064 | 0.268 | +0.210 | -0.023 | +0.109 | -0.011 | +0.953 |
| `US_INDEX` | 5 | `ORATS_IV30_CALIBRATED` | +0.0011 | 0.0084 | 0.486 | 0.123 | +0.151 | -0.115 | +0.043 | -0.098 | +0.986 |
| `US_INDEX` | 5 | `CAUSAL_RW20` | -0.0043 | 0.0395 | 2.284 | 0.576 | -0.076 | +0.017 | -0.053 | +0.004 | +0.743 |
| `US_INDEX` | 10 | `V1_LOG_HAR_RV_ROLL252` | +0.0006 | 0.0181 | 1.000 | 0.317 | -0.112 | -0.103 | -0.138 | -0.115 | +0.785 |
| `US_INDEX` | 10 | `v2b_har_iv_exp_jensen` | -0.0010 | 0.0126 | 0.696 | 0.220 | +0.055 | -0.059 | +0.016 | -0.061 | +0.956 |
| `US_INDEX` | 10 | `ORATS_IV30_CALIBRATED` | +0.0004 | 0.0062 | 0.343 | 0.108 | +0.003 | -0.126 | -0.057 | -0.122 | +0.985 |
| `US_INDEX` | 10 | `CAUSAL_RW20` | -0.0042 | 0.0395 | 2.184 | 0.691 | -0.039 | +0.033 | -0.004 | +0.022 | +0.742 |
| `US_INDEX` | 15 | `V1_LOG_HAR_RV_ROLL252` | +0.0001 | 0.0207 | 1.000 | 0.411 | -0.063 | -0.131 | -0.112 | -0.129 | +0.718 |
| `US_INDEX` | 15 | `v2b_har_iv_exp_jensen` | -0.0010 | 0.0110 | 0.529 | 0.218 | +0.023 | -0.074 | -0.002 | -0.066 | +0.952 |
| `US_INDEX` | 15 | `ORATS_IV30_CALIBRATED` | -0.0001 | 0.0062 | 0.297 | 0.122 | +0.017 | -0.110 | -0.039 | -0.108 | +0.981 |
| `US_INDEX` | 15 | `CAUSAL_RW20` | -0.0041 | 0.0395 | 1.905 | 0.783 | -0.027 | +0.030 | +0.014 | +0.019 | +0.740 |
| `ADR_DUAL` | 2 | `V1_LOG_HAR_RV_ROLL252` | -0.0597 | 0.1819 | 1.000 | 0.322 | -0.049 | +0.083 | +0.041 | +0.093 | +0.660 |
| `ADR_DUAL` | 2 | `v2b_har_iv_exp_jensen` | -0.0383 | 0.1021 | 0.561 | 0.181 | -0.044 | +0.104 | +0.081 | +0.120 | +0.817 |
| `ADR_DUAL` | 2 | `ORATS_IV30_CALIBRATED` | +0.0135 | 0.0779 | 0.428 | 0.138 | -0.128 | +0.114 | +0.026 | +0.063 | +0.908 |
| `ADR_DUAL` | 2 | `CAUSAL_RW20` | -0.0215 | 0.1972 | 1.084 | 0.349 | -0.084 | +0.130 | +0.015 | +0.101 | +0.586 |
| `ADR_DUAL` | 5 | `V1_LOG_HAR_RV_ROLL252` | -0.0080 | 0.1323 | 1.000 | 0.371 | -0.136 | +0.070 | -0.020 | +0.051 | +0.667 |
| `ADR_DUAL` | 5 | `v2b_har_iv_exp_jensen` | +0.0103 | 0.0916 | 0.693 | 0.257 | -0.122 | +0.137 | +0.033 | +0.104 | +0.844 |
| `ADR_DUAL` | 5 | `ORATS_IV30_CALIBRATED` | +0.0118 | 0.0832 | 0.629 | 0.233 | -0.153 | +0.077 | -0.003 | +0.046 | +0.897 |
| `ADR_DUAL` | 5 | `CAUSAL_RW20` | -0.0217 | 0.1971 | 1.490 | 0.553 | -0.093 | +0.110 | +0.006 | +0.090 | +0.586 |
| `ADR_DUAL` | 10 | `V1_LOG_HAR_RV_ROLL252` | -0.0061 | 0.1349 | 1.000 | 0.554 | -0.138 | +0.053 | -0.037 | +0.036 | +0.645 |
| `ADR_DUAL` | 10 | `v2b_har_iv_exp_jensen` | +0.0108 | 0.0959 | 0.711 | 0.394 | -0.136 | +0.092 | +0.004 | +0.069 | +0.837 |
| `ADR_DUAL` | 10 | `ORATS_IV30_CALIBRATED` | +0.0087 | 0.0894 | 0.662 | 0.367 | -0.159 | +0.050 | -0.017 | +0.036 | +0.875 |
| `ADR_DUAL` | 10 | `CAUSAL_RW20` | -0.0221 | 0.1968 | 1.458 | 0.808 | -0.041 | +0.138 | +0.040 | +0.110 | +0.587 |
| `ADR_DUAL` | 15 | `V1_LOG_HAR_RV_ROLL252` | -0.0087 | 0.1329 | 1.000 | 0.645 | -0.152 | +0.035 | -0.054 | +0.020 | +0.614 |
| `ADR_DUAL` | 15 | `v2b_har_iv_exp_jensen` | +0.0084 | 0.1000 | 0.752 | 0.485 | -0.127 | +0.072 | -0.004 | +0.057 | +0.821 |
| `ADR_DUAL` | 15 | `ORATS_IV30_CALIBRATED` | +0.0070 | 0.0929 | 0.700 | 0.451 | -0.127 | +0.053 | -0.001 | +0.047 | +0.861 |
| `ADR_DUAL` | 15 | `CAUSAL_RW20` | -0.0224 | 0.1967 | 1.480 | 0.955 | -0.034 | +0.142 | +0.047 | +0.123 | +0.586 |

## 10. Diagnóstico Científico de 5 Puntos y Recomendación Honesta para F3-7

1. **Superioridad OOS de Log-HAR-IV y control de multiplicidad (60 hipótesis):** El mejor candidato exploratorio in-train_val (`v2b_har_iv_exp_jensen`) logra una ganancia media ΔQLIKE = +0.0957 vs `V1_LOG_HAR_RV_ROLL252` (12/12 celdas), +0.1977 vs `CAUSAL_RW20`, +0.1553 vs `EXPANDING_MEAN_VAR`, -0.0167 vs `ORATS_IV30_RAW`, y -0.0028 vs `ORATS_IV30_CALIBRATED` (3/12 celdas), entrando al MCS 95 % en 12/12 celdas. Sin embargo, el benchmark cero-parámetros `ORATS_IV30_RAW` obtiene el menor QLIKE en 11/12 celdas (y `ORATS_IV30_CALIBRATED` en 1/12). Bajo control simultáneo de las 60 hipótesis: Hansen SPA_c vs V1 = 0.0010 (53/60 con p_RW60 < 0.05), SPA_c vs RW20 = 0.0005, SPA_c vs ExpMean = 0.0005, SPA_c vs ORATS_IV30_RAW = 1.0000 (0/60 con p_RW60 < 0.05), y SPA_c vs ORATS_IV30_CALIBRATED = 0.9205 (0/60 con p_RW60 < 0.05).
2. **Ablaciones, estabilidad de Duan smearing y corrección de US_INDEX H=10, 15:** Descomposición media ΔQLIKE sobre 12 celdas: `+IV30` (`v2a - v1`) = +0.0545 (12/12), `rolling_252 -> expanding` (Jensen) = +0.0412 (12/12) / (Duan λ=1) = +0.0422 (12/12), `jensen -> duan` = -0.0022 (3/12), `ridge 1e-4 -> 1.0` = +0.0003 (12/12). El factor empírico de Duan smearing permaneció estable y finito con `clamp_count_total = 0`. El modo de fallo v1 en `US_INDEX H=10, 15` queda corregido frente a V1, RW20 y ExpMean simultáneamente: `True`.
3. **Potencia estadística y MDE para un futuro v2_confirmatory (M ∈ {1, 2, 4, 12}):** Para `v2b_har_iv_exp_jensen` vs `V1_LOG_HAR_RV_ROLL252` con `MRE = 0.02` QLIKE y σ ex-ante Fold-0: en escala walk-forward (`T=504`), la potencia prospectiva máxima en `MRE=0.02` es 0.845 (`M=1`, mejor MDE@0.80 = 0.0187) y 0.509 (`M=12`); en la escala real del holdout sellado (`T=126`), la potencia máxima en `MRE=0.02` es 0.377 (`M=1`, mejor MDE@0.80 = 0.0374). En el efecto exploratorio observado (diagnóstico no confirmatorio), la potencia máxima en `M=1` alcanza 1.000 (`T=504`) y 0.985 (`T=126`). Conclusión: una corrida confirmatoria de familia amplia (`M=12`) con `MRE=0.02` NO tiene potencia suficiente para pasar el gate `>= 0.60`; únicamente una hipótesis acotada (`M=1` o `M=2`) con un MRE recalibrado o mayor tamaño muestral es estadísticamente viable.
4. **Diagnóstico económico de VRP (Log-HAR-IV vs RV_only y colapso del spread):** Veredicto VRP = `KEEP_RV_ONLY_FOR_VRP_OR_USE_CALIBRATED_SPREAD_WITH_CAUTION`. `v2b_har_iv_exp_jensen` comprime sustancialmente la dispersión del spread VRP (std ratio medio vs `V1_RV_only`: vol = 0.612, var = 0.698; corr(RV_hat, IV30) = 0.918 vs 0.776 en V1), aunque el cambio en correlación con VRP realizado es mixto/positivo (ΔPearson = +0.095, ΔSpearman = -0.007). Dado el riesgo de endogeneidad circular (`IV30` en ambos lados de `IV30² - RV_hat²`) y compresión del spread, se recomienda mantener `RV_only` como referencia primaria de VRP (arquitectura dual) y auditar el spread de `Log-HAR-IV` únicamente como diagnóstico secundario.
5. **Decisión honesta y hoja de ruta gobernada para F3-7:** Recomendación F3-7 = `DUAL_TRACK_DEFER_HOLDOUT_ORATS_BENCHMARKS_COMPETITIVE`: `v2b_har_iv_exp_jensen` mejora sustancialmente sobre `V1_LOG_HAR_RV_ROLL252` (media ΔQLIKE = +0.0957, SPA_c = 0.0010), pero NO domina de forma clara a los benchmarks parsimoniosos de IV30 (`ORATS_IV30_CALIBRATED`: media ΔQLIKE = -0.0028, SPA_c = 0.9205; `ORATS_IV30_RAW`: media ΔQLIKE = -0.0167, SPA_c = 1.0000). Antes de consumir el único disparo del holdout sellado (`126` ruedas; potencia M=1@MRE=0.845 en T=504), en F3-7 conviene decidir explícitamente si prerregistrar un modelo parsimonioso basado en IV30 o `v2b_har_iv_exp_jensen` únicamente con familia acotada (`M <= 2`), manteniendo `KEEP_RV_ONLY_FOR_VRP_OR_USE_CALIBRATED_SPREAD_WITH_CAUTION` para VRP. (Gobernanza: `phase = EXPLORATORY`, `implement_authorized = False`, `is_holdout_consumed = False`).

### Recomendación para F3-7: `DUAL_TRACK_DEFER_HOLDOUT_ORATS_BENCHMARKS_COMPETITIVE`

- `v2b_har_iv_exp_jensen` mejora sustancialmente sobre `V1_LOG_HAR_RV_ROLL252` (media ΔQLIKE = +0.0957, SPA_c = 0.0010), pero NO domina de forma clara a los benchmarks parsimoniosos de IV30 (`ORATS_IV30_CALIBRATED`: media ΔQLIKE = -0.0028, SPA_c = 0.9205; `ORATS_IV30_RAW`: media ΔQLIKE = -0.0167, SPA_c = 1.0000). Antes de consumir el único disparo del holdout sellado (`126` ruedas; potencia M=1@MRE=0.845 en T=504), en F3-7 conviene decidir explícitamente si prerregistrar un modelo parsimonioso basado en IV30 o `v2b_har_iv_exp_jensen` únicamente con familia acotada (`M <= 2`), manteniendo `KEEP_RV_ONLY_FOR_VRP_OR_USE_CALIBRATED_SPREAD_WITH_CAUTION` para VRP.
- **Gobernanza Nivel 3 intacta:** `phase = EXPLORATORY`, `implement_authorized = False`, `executionAuthorized = False`, `is_holdout_consumed = False` (holdout `2026-05-28 .. 2026-11-24` 100 % intacto).
