# Informe Ejecutivo F3-5 — Validación Empírica Confirmatoria Prerregistrada de DR-1 (Volatilidad / Log-HAR-RV / Conos / VRP)

## 1. Identidad del Experimento, Sellos Criptográficos y Veredicto Global

- **Experiment ID:** `dr1_empirical_v1_confirmatory`
- **Owner Engine:** `DR-1`
- **Phase:** `CONFIRMATORY` (`used_sealed_holdout = False`, `is_holdout_consumed = False`)
- **Manifest SHA-256 (20-field DR-7):** `295471075c01f7c032f39bc086979ebb276d21be63e616a555bbc356c9316bc1`
- **Preregistration Envelope SHA-256:** `361c1055f55638f96276feb92db7b79975f3cbb91b4d99b348bb3e97edcf4820`
- **Data Snapshot SHA-256 (169 archivos locales):** `1a8ea23e9542068b516bfb5ad89dd52c3c95ee5b721712adbbb9a98f436d250e`
- **Code Git Commit SHA:** `3bd82a3085e1c9476d47167f6cd15c6a7498007d`
- **Report SHA-256 (`allow_nan=False`):** `efb39f9375c9dd29d3f7afc1a5824e330b5f0df689f3ba34b9aa43af1e00ada2`
- **MRE Prerregistrado (QLIKE):** `0.02` (`alpha = 0.05`, `target_power = 0.8`)
- **Veredicto Reproducible Global:** **`BLOCKED_UNDERPOWERED`** → **`INSUFFICIENT_EVIDENCE`** (`implement_authorized = False`)
- **Causales del Veredicto Global:** `PROSPECTIVE_POWER_BELOW_GATE`

## 2. Auditoría PIT de Datos Reales, Supervivencia, Barrera de Holdout Sellado y Truncamiento Causal

- **Modo de selección de universo:** `RETROSPECTIVE_QUOTA`
- **Archivos locales inventariados (solo lectura):** `169` (`research/avwap_oracle`)
- **Símbolos reales cargados:** `56` (`delisted_count = 11`: `ATVI, CERN, DFS, FRC, HES, MRO, PXD, SIVB, SPLK, TWTR, VMW`)
- **Particiones DR-1:** `US_FULL` (44), `US_INDEX` (6 subconjunto ETF), `ADR_DUAL` (12), `BYMA_LITE` (0 → `DATA_UNAVAILABLE`)
- **Rango efectivo `CONFIRMATORY` (`train + val`):** `2021-01-15 .. 2026-05-27`
- **Holdout sellado intacto:** `2026-05-28 .. 2026-11-24` (`holdout_rows_excluded = 5670` OHLCV, `orats_holdout_rows_excluded = 5667` ORATS, **0 barras consumidas**)
- **OHLCV total / admitidas / cuarentena:** `73692` / `67874` / `148` (`{"TICKER_REUSE_ENTITY_MISMATCH_PRE_2022_06_09": 148}`)
- **Splits causales:** `total = 133`, `pre_holdout_safe = 129`, `applied = 16`, `holdout_excluded = 1`, `unsafe_skipped = 3`
- **ORATS IV30 real (`derivatives/orats_summaries/*.parquet:iv_30d_summary_dec`):** `status = AVAILABLE`, sesiones válidas `67531 / 67874` (`99.495%`), `orats_post_close_breaches = 0`, `max_iv_staleness_sessions = 5`
- **Invariantes PIT + DAG Kahn + Truncamiento Causal (`tol=0.0`):** `pit_valid = True`, `dag_valid = True`, `truncation_passed = True` (`har_max_abs_diff = 0.0`, `cones_max_abs_diff = 0.0`, `symbols_checked = 12`, delisted: `ATVI, SIVB, TWTR`)

## 3. Tabla Empírica Principal — Patton (2011) QLIKE, Inferencia HAC/Bootstrap y Veredicto por Universo y Horizonte

| Universo | H | Estado | Folds | T_oos | QLIKE HAR | QLIKE RW20 | QLIKE ExpMean | ΔQLIKE vs RW20 | ΔQLIKE vs ExpMean | NW t (vs RW20) | p_RW (vs RW20) | p_RW (vs Exp) | p_SPA_c (vs RW20) | p_CircShift | Power@MRE | FoldWin% | Veredicto |
| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| `US_FULL` | 2 | `EVALUATED` | 4 | 504 | 0.9664 | 1.1769 | 1.0856 | +0.2086 | +0.1179 | 6.99 | 0.0645 | 0.2549 | 0.0005 | 0.0130 | 0.011 | 100.0% | `BLOCKED_UNDERPOWERED` (`INSUFFICIENT_EVIDENCE`) |
| `US_FULL` | 5 | `EVALUATED` | 4 | 504 | 0.5640 | 0.7487 | 0.6392 | +0.1830 | +0.0743 | 5.66 | 0.0145 | 0.1854 | 0.0005 | 0.0675 | 0.012 | 100.0% | `BLOCKED_UNDERPOWERED` (`INSUFFICIENT_EVIDENCE`) |
| `US_FULL` | 10 | `EVALUATED` | 4 | 504 | 0.4350 | 0.5862 | 0.4589 | +0.1488 | +0.0234 | 2.98 | 0.0905 | 0.3953 | 0.0015 | 0.1894 | 0.010 | 75.0% | `BLOCKED_UNDERPOWERED` (`INSUFFICIENT_EVIDENCE`) |
| `US_FULL` | 15 | `EVALUATED` | 4 | 504 | 0.3834 | 0.5276 | 0.3798 | +0.1425 | -0.0039 | 2.39 | 0.1199 | 0.6247 | 0.0070 | 0.3953 | 0.008 | 50.0% | `BLOCKED_UNDERPOWERED` (`INSUFFICIENT_EVIDENCE`) |
| `US_INDEX` | 2 | `EVALUATED` | 4 | 504 | 0.8299 | 0.9447 | 1.0152 | +0.1148 | +0.1853 | 2.33 | 0.3188 | 0.3568 | 0.0155 | 0.0225 | 0.018 | 50.0% | `BLOCKED_UNDERPOWERED` (`INSUFFICIENT_EVIDENCE`) |
| `US_INDEX` | 5 | `EVALUATED` | 4 | 504 | 0.4819 | 0.5497 | 0.6082 | +0.0679 | +0.1264 | 1.27 | 0.3458 | 0.2859 | 0.1049 | 0.0465 | 0.015 | 50.0% | `BLOCKED_UNDERPOWERED` (`INSUFFICIENT_EVIDENCE`) |
| `US_INDEX` | 10 | `EVALUATED` | 4 | 504 | 0.4675 | 0.4506 | 0.4686 | -0.0169 | +0.0011 | -0.17 | 0.6322 | 0.6247 | 1.0000 | 0.1939 | 0.011 | 50.0% | `BLOCKED_UNDERPOWERED` (`INSUFFICIENT_EVIDENCE`) |
| `US_INDEX` | 15 | `EVALUATED` | 4 | 504 | 0.4640 | 0.4086 | 0.4049 | -0.0554 | -0.0592 | -0.44 | 0.7361 | 0.8166 | 1.0000 | 0.3208 | 0.009 | 50.0% | `BLOCKED_UNDERPOWERED` (`INSUFFICIENT_EVIDENCE`) |
| `ADR_DUAL` | 2 | `EVALUATED` | 4 | 504 | 0.9558 | 1.1033 | 1.0545 | +0.1475 | +0.0987 | 3.89 | 0.2184 | 0.2649 | 0.0005 | 0.0610 | 0.039 | 100.0% | `BLOCKED_UNDERPOWERED` (`INSUFFICIENT_EVIDENCE`) |
| `ADR_DUAL` | 5 | `EVALUATED` | 4 | 504 | 0.5502 | 0.6674 | 0.6153 | +0.1172 | +0.0651 | 3.76 | 0.1379 | 0.2224 | 0.0025 | 0.1949 | 0.041 | 100.0% | `BLOCKED_UNDERPOWERED` (`INSUFFICIENT_EVIDENCE`) |
| `ADR_DUAL` | 10 | `EVALUATED` | 4 | 504 | 0.3797 | 0.4723 | 0.4302 | +0.0926 | +0.0505 | 3.35 | 0.0970 | 0.1879 | 0.0010 | 0.3738 | 0.031 | 75.0% | `BLOCKED_UNDERPOWERED` (`INSUFFICIENT_EVIDENCE`) |
| `ADR_DUAL` | 15 | `EVALUATED` | 4 | 504 | 0.3288 | 0.4019 | 0.3635 | +0.0731 | +0.0347 | 2.27 | 0.1664 | 0.2399 | 0.0085 | 0.4083 | 0.018 | 75.0% | `BLOCKED_UNDERPOWERED` (`INSUFFICIENT_EVIDENCE`) |
| `BYMA_LITE` | 2 | `DATA_UNAVAILABLE` | 0 | 0 | — | — | — | — | — | — | — | — | — | — | — | — | `INSUFFICIENT_EVIDENCE` |
| `BYMA_LITE` | 5 | `DATA_UNAVAILABLE` | 0 | 0 | — | — | — | — | — | — | — | — | — | — | — | — | `INSUFFICIENT_EVIDENCE` |
| `BYMA_LITE` | 10 | `DATA_UNAVAILABLE` | 0 | 0 | — | — | — | — | — | — | — | — | — | — | — | — | `INSUFFICIENT_EVIDENCE` |
| `BYMA_LITE` | 15 | `DATA_UNAVAILABLE` | 0 | 0 | — | — | — | — | — | — | — | — | — | — | — | — | `INSUFFICIENT_EVIDENCE` |

## 4. Varianza MSE, Campbell-Thompson $R^2_{\text{OOS}}$, Clark-West (Panel Whole-Date) y MCS 95 % (`alpha = 0.05`)

| Universo | H | MSE HAR | MSE RW20 | MSE ExpMean | $R^2_{\text{OOS,var}}$ vs RW20 | $R^2_{\text{OOS,var}}$ vs Exp | $R^2_{\text{OOS,log}}$ vs RW20 | $R^2_{\text{OOS,log}}$ vs Exp | CW t (log vs RW20) | CW t (log vs Exp) | CW t (log vs Const252) | MCS 95% (QLIKE) | MCS 95% (MSE) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |
| `US_FULL` | 2 | 6.309e-06 | 6.172e-06 | 5.871e-06 | -0.0221 | -0.0746 | -0.0814 | +0.1442 | 3.58 | 14.42 | 10.32 | `LOG_HAR_RV` | `LOG_HAR_RV, CAUSAL_RW20, EXPANDING_MEAN_VAR` |
| `US_FULL` | 5 | 2.658e-06 | 3.017e-06 | 2.694e-06 | +0.1188 | +0.0132 | +0.1235 | +0.3158 | 9.46 | 12.11 | 6.57 | `LOG_HAR_RV` | `LOG_HAR_RV, EXPANDING_MEAN_VAR` |
| `US_FULL` | 10 | 1.589e-06 | 1.923e-06 | 1.559e-06 | +0.1737 | -0.0194 | +0.1822 | +0.2962 | 8.70 | 8.22 | 3.97 | `LOG_HAR_RV, EXPANDING_MEAN_VAR` | `LOG_HAR_RV, EXPANDING_MEAN_VAR` |
| `US_FULL` | 15 | 1.277e-06 | 1.586e-06 | 1.168e-06 | +0.1947 | -0.0939 | +0.2121 | +0.2434 | 8.33 | 6.43 | 2.92 | `LOG_HAR_RV, EXPANDING_MEAN_VAR` | `LOG_HAR_RV, EXPANDING_MEAN_VAR` |
| `US_INDEX` | 2 | 1.465e-07 | 1.808e-07 | 1.727e-07 | +0.1897 | +0.1520 | -0.1188 | +0.1517 | 0.32 | 9.68 | 6.49 | `LOG_HAR_RV, CAUSAL_RW20, EXPANDING_MEAN_VAR` | `LOG_HAR_RV, CAUSAL_RW20, EXPANDING_MEAN_VAR` |
| `US_INDEX` | 5 | 8.289e-08 | 1.048e-07 | 9.393e-08 | +0.2091 | +0.1175 | +0.0699 | +0.3382 | 3.43 | 10.10 | 5.21 | `LOG_HAR_RV, CAUSAL_RW20, EXPANDING_MEAN_VAR` | `LOG_HAR_RV, CAUSAL_RW20, EXPANDING_MEAN_VAR` |
| `US_INDEX` | 10 | 6.049e-08 | 7.863e-08 | 6.267e-08 | +0.2307 | +0.0347 | +0.0554 | +0.2796 | 2.95 | 6.74 | 3.86 | `LOG_HAR_RV, CAUSAL_RW20, EXPANDING_MEAN_VAR` | `LOG_HAR_RV, CAUSAL_RW20, EXPANDING_MEAN_VAR` |
| `US_INDEX` | 15 | 4.927e-08 | 6.638e-08 | 4.761e-08 | +0.2577 | -0.0350 | +0.0122 | +0.1889 | 2.72 | 4.55 | 2.92 | `LOG_HAR_RV, CAUSAL_RW20, EXPANDING_MEAN_VAR` | `LOG_HAR_RV, CAUSAL_RW20, EXPANDING_MEAN_VAR` |
| `ADR_DUAL` | 2 | 5.720e-06 | 5.925e-06 | 5.682e-06 | +0.0346 | -0.0067 | -0.1190 | +0.0648 | 0.40 | 13.82 | 6.11 | `LOG_HAR_RV` | `LOG_HAR_RV, CAUSAL_RW20, EXPANDING_MEAN_VAR` |
| `ADR_DUAL` | 5 | 2.479e-06 | 2.816e-06 | 2.569e-06 | +0.1198 | +0.0351 | +0.0586 | +0.2099 | 7.46 | 15.08 | 2.96 | `LOG_HAR_RV` | `LOG_HAR_RV, CAUSAL_RW20, EXPANDING_MEAN_VAR` |
| `ADR_DUAL` | 10 | 1.368e-06 | 1.605e-06 | 1.426e-06 | +0.1476 | +0.0408 | +0.1276 | +0.2266 | 8.36 | 11.00 | 0.92 | `LOG_HAR_RV` | `LOG_HAR_RV, CAUSAL_RW20, EXPANDING_MEAN_VAR` |
| `ADR_DUAL` | 15 | 1.081e-06 | 1.321e-06 | 1.104e-06 | +0.1817 | +0.0207 | +0.1364 | +0.1974 | 8.30 | 8.62 | -0.76 | `LOG_HAR_RV, CAUSAL_RW20, EXPANDING_MEAN_VAR` | `LOG_HAR_RV, CAUSAL_RW20, EXPANDING_MEAN_VAR` |

## 5. Control Conjunto de Multiplicidad (Familia Simultánea de Universos y Horizontes)

- **Hipótesis evaluadas simultáneamente (`M`):** `12` (`US_FULL:H2, US_FULL:H5, US_FULL:H10, US_FULL:H15, US_INDEX:H2, US_INDEX:H5, US_INDEX:H10, US_INDEX:H15, ADR_DUAL:H2, ADR_DUAL:H5, ADR_DUAL:H10, ADR_DUAL:H15`)
- **Fechas OOS sincronizadas comunes (`T_oos`):** `491` (`B = 2000`, `horizon_floor = 15`, `seed = 42`)
- **Hansen SPA Conjunto QLIKE vs `CAUSAL_RW20`:** `SPA_l = 0.0005`, `SPA_c = 0.0005`, `SPA_u = 0.0005` (`T_SPA = 5.842`)
- **Hansen SPA Conjunto QLIKE vs `EXPANDING_MEAN_VAR`:** `SPA_l = 0.0110`, `SPA_c = 0.0125`, `SPA_u = 0.0125` (`T_SPA = 3.367`)
- **Hansen SPA Conjunto MSE (`pct^2`, invariante de escala) vs `CAUSAL_RW20`:** `SPA_l = 0.0500`, `SPA_c = 0.0520`, `SPA_u = 0.0520` (`T_SPA = 3.245`)
- **Hansen SPA Conjunto MSE (`pct^2`, invariante de escala) vs `EXPANDING_MEAN_VAR`:** `SPA_l = 0.3793`, `SPA_c = 0.5117`, `SPA_u = 0.5117` (`T_SPA = 1.192`)
- **MCS 95 % Agrupado `H2` (`T = 504`):** QLIKE=`{LOG_HAR_RV}` | MSE=`{LOG_HAR_RV, CAUSAL_RW20, EXPANDING_MEAN_VAR}`
- **MCS 95 % Agrupado `H5` (`T = 504`):** QLIKE=`{LOG_HAR_RV, CAUSAL_RW20, EXPANDING_MEAN_VAR}` | MSE=`{LOG_HAR_RV, EXPANDING_MEAN_VAR}`
- **MCS 95 % Agrupado `H10` (`T = 504`):** QLIKE=`{LOG_HAR_RV, CAUSAL_RW20, EXPANDING_MEAN_VAR}` | MSE=`{LOG_HAR_RV, EXPANDING_MEAN_VAR}`
- **MCS 95 % Agrupado `H15` (`T = 504`):** QLIKE=`{LOG_HAR_RV, CAUSAL_RW20, EXPANDING_MEAN_VAR}` | MSE=`{LOG_HAR_RV, EXPANDING_MEAN_VAR}`

## 6. Diagnósticos Auxiliares CPCV / PBO (`EXPERIMENT_ONLY_DIAGNOSTIC`, `is_chronological_simulation = False`)

| Universo | Símbolos | CPCV Splits (`H=5`) | Media ΔQLIKE CPCV | Frac. Splits > 0 | PBO CSCV (4 Horizontes) | PBO CSCV (3 Modelos, H=5) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `US_FULL` | 44 | 15 | +0.1417 | 100.0% | 0.179 | 0.000 |
| `US_INDEX` | 6 | 15 | +0.0623 | 100.0% | 0.234 | 0.183 |
| `ADR_DUAL` | 12 | 15 | +0.0886 | 100.0% | 0.024 | 0.000 |
| `BYMA_LITE` | 0 | — | — | — | — | — |

## 7. Auditoría Descriptiva de Conos de Volatilidad Causales (`H ∈ {2, 5, 10, 15, 21, 60}`, `CONTEXT_ONLY`)

| Universo | H | Valid Obs | Cobertura Contemp. `[p10,p90]` (80%) | Cobertura Fwd RV `[p10,p90]` (80%) | Fwd RV `[p25,p75]` (50%) | LOW_VOL | NORMAL | ELEVATED | STRESS |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `US_FULL` | 2 | 49265 | 77.8% | 77.5% | 47.8% | 26.3% | 48.4% | 14.4% | 10.9% |
| `US_FULL` | 5 | 49133 | 75.6% | 74.6% | 45.1% | 28.0% | 46.2% | 14.3% | 11.6% |
| `US_FULL` | 10 | 48913 | 73.2% | 71.2% | 42.8% | 29.0% | 44.4% | 14.2% | 12.3% |
| `US_FULL` | 15 | 48693 | 71.7% | 68.6% | 40.7% | 29.6% | 43.1% | 14.4% | 12.8% |
| `US_FULL` | 21 | 48429 | 70.6% | 65.9% | 39.2% | 29.8% | 42.6% | 14.2% | 13.4% |
| `US_FULL` | 60 | 46713 | 62.5% | 52.5% | 33.4% | 30.6% | 39.1% | 12.0% | 18.3% |
| `US_INDEX` | 2 | 7710 | 78.0% | 77.7% | 48.5% | 25.8% | 49.3% | 14.2% | 10.8% |
| `US_INDEX` | 5 | 7692 | 75.5% | 74.2% | 44.2% | 28.6% | 45.4% | 14.4% | 11.6% |
| `US_INDEX` | 10 | 7662 | 71.9% | 69.4% | 40.9% | 30.9% | 42.6% | 13.9% | 12.7% |
| `US_INDEX` | 15 | 7632 | 68.9% | 65.2% | 38.1% | 32.0% | 40.5% | 14.1% | 13.4% |
| `US_INDEX` | 21 | 7596 | 67.3% | 62.2% | 36.5% | 31.2% | 41.0% | 14.4% | 13.4% |
| `US_INDEX` | 60 | 7362 | 58.2% | 49.1% | 26.7% | 32.2% | 35.8% | 12.7% | 19.3% |
| `ADR_DUAL` | 2 | 15193 | 78.5% | 78.2% | 48.3% | 25.5% | 49.1% | 14.7% | 10.7% |
| `ADR_DUAL` | 5 | 15157 | 76.7% | 75.9% | 46.7% | 26.4% | 47.7% | 14.5% | 11.4% |
| `ADR_DUAL` | 10 | 15097 | 75.1% | 73.4% | 44.7% | 27.0% | 46.4% | 14.4% | 12.3% |
| `ADR_DUAL` | 15 | 15037 | 73.6% | 70.3% | 42.5% | 27.3% | 44.9% | 14.7% | 13.1% |
| `ADR_DUAL` | 21 | 14965 | 71.6% | 66.8% | 40.2% | 28.1% | 43.3% | 14.5% | 14.1% |
| `ADR_DUAL` | 60 | 14497 | 63.2% | 52.9% | 30.2% | 28.8% | 38.7% | 12.9% | 19.6% |
| `BYMA_LITE` | — | 0 | `DATA_UNAVAILABLE` | — | — | — | — | — | — |

## 8. Auditoría Descriptiva de VRP con ORATS IV30 Real (`H ∈ {2, 5, 10, 15, 21}`)

- **Fuente IV30 real:** `derivatives/orats_summaries/*.parquet:iv_30d_summary_dec` (`tenor = 21.0d`, `orats_post_close_breaches = 0`)

| Universo | H | Fuente Forecast | Aligned OOS | Mismatch (d) | Media VRP Vol | Media VRP Var | Mediana VRP Ratio | P(VRP > 0) | MAE `|IV30-RV|` | MAE `|Model-RV|` | Corr(VRP_Model, RealSpread) | Corr(VRP_RW20, RealSpread) |
| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `US_FULL` | 2 | `LOG_HAR_RV` | 17721 | 19.0 | -0.0480 | -0.0642 | 0.899 | 32.1% | 0.1865 | 0.2131 | +0.094 | +0.072 |
| `US_FULL` | 5 | `LOG_HAR_RV` | 17691 | 16.0 | -0.0048 | -0.0087 | 0.985 | 47.0% | 0.1403 | 0.1517 | +0.151 | +0.121 |
| `US_FULL` | 10 | `LOG_HAR_RV` | 17641 | 11.0 | -0.0050 | -0.0068 | 0.981 | 46.4% | 0.1161 | 0.1344 | +0.213 | +0.190 |
| `US_FULL` | 15 | `LOG_HAR_RV` | 17591 | 6.0 | -0.0066 | -0.0079 | 0.974 | 45.5% | 0.1050 | 0.1288 | +0.243 | +0.220 |
| `US_FULL` | 21 | `CAUSAL_CONE_21D_REALIZED_VOL` | 17611 | 0.0 | -0.0016 | -0.0192 | 1.058 | 56.8% | 0.0956 | 0.1394 | +0.245 | — |
| `US_INDEX` | 2 | `LOG_HAR_RV` | 3024 | 19.0 | -0.0229 | -0.0130 | 0.917 | 31.0% | 0.0777 | 0.0915 | +0.169 | -0.132 |
| `US_INDEX` | 5 | `LOG_HAR_RV` | 3024 | 16.0 | -0.0002 | -0.0009 | 1.003 | 51.1% | 0.0567 | 0.0626 | -0.113 | -0.076 |
| `US_INDEX` | 10 | `LOG_HAR_RV` | 3024 | 11.0 | +0.0020 | +0.0006 | 1.000 | 50.0% | 0.0500 | 0.0587 | -0.112 | -0.039 |
| `US_INDEX` | 15 | `LOG_HAR_RV` | 3024 | 6.0 | +0.0007 | +0.0001 | 0.983 | 45.0% | 0.0478 | 0.0589 | -0.063 | -0.027 |
| `US_INDEX` | 21 | `CAUSAL_CONE_21D_REALIZED_VOL` | 3024 | 0.0 | +0.0011 | -0.0043 | 1.082 | 62.1% | 0.0451 | 0.0610 | -0.060 | — |
| `ADR_DUAL` | 2 | `LOG_HAR_RV` | 6048 | 19.0 | -0.0556 | -0.0597 | 0.885 | 26.9% | 0.2097 | 0.2437 | -0.049 | -0.084 |
| `ADR_DUAL` | 5 | `LOG_HAR_RV` | 6048 | 16.0 | -0.0102 | -0.0080 | 0.961 | 42.0% | 0.1551 | 0.1722 | -0.136 | -0.093 |
| `ADR_DUAL` | 10 | `LOG_HAR_RV` | 6048 | 11.0 | -0.0094 | -0.0061 | 0.962 | 42.0% | 0.1251 | 0.1461 | -0.138 | -0.041 |
| `ADR_DUAL` | 15 | `LOG_HAR_RV` | 6048 | 6.0 | -0.0125 | -0.0087 | 0.959 | 41.1% | 0.1123 | 0.1390 | -0.152 | -0.034 |
| `ADR_DUAL` | 21 | `CAUSAL_CONE_21D_REALIZED_VOL` | 6048 | 0.0 | -0.0048 | -0.0217 | 1.041 | 55.8% | 0.1049 | 0.1393 | +0.064 | — |
| `BYMA_LITE` | — | `DATA_UNAVAILABLE` | 0 | — | — | — | — | — | — | — | — | — |

## 9. Gobernanza Científica y Declaración de Honestidad

- **Cero *p-hacking* / cero re-ajuste post-hoc:** Fórmulas, ventanas (`trainWindow = 252`, `minFitObservations = 60`, `rwWindow = 20`), regularización (`ridgeLambda = 1e-4`), corrección de Jensen (`+0.5 * sigma2_res`) y umbrales (`MRE = 0.02 QLIKE`, `alpha = 0.05`, `min_power_gate = 0.60`) permanecieron estrictamente congelados en su estado exacto de F3-4.
- **Gobernanza Nivel 3 intacta:** `regimeTag = 'EXPERIMENT_ONLY'`, `executionAuthorized = False`, `validationStage = 'UNVALIDATED_CORE'` (y `CONTEXT_ONLY` para conos causales).
- **Holdout sellado preservado:** El período `2026-05-28 .. 2026-11-24` (`126` ruedas) no fue consumido (`is_holdout_consumed = False`).
- **Cero fabricación sintética:** `BYMA_LITE` tiene 0 series locales en disco y se reporta honestamente como `DATA_UNAVAILABLE`; los spreads VRP provienen 100 % de ORATS `iv_30d_summary_dec` real con causalidad verificada (`0` brechas post-cierre).
