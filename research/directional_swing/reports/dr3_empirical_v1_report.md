# Informe Ejecutivo F3-3 — Validación Empírica Confirmatoria Prerregistrada de DR-3

## 1. Identidad del Experimento, Sellos Criptográficos y Veredicto Global

- **Experiment ID:** `dr3_empirical_v1_confirmatory`
- **Owner Engine:** `DR-3`
- **Phase:** `CONFIRMATORY` (`used_sealed_holdout = False`)
- **Manifest SHA-256 (20-field DR-7):** `960cd7206833033a71e77e777822d159c9300186f636e6cb4de046c2ab25fdf1`
- **Preregistration Envelope SHA-256:** `26a6d27cb2fcdeb67bc1dde0add8bbd0d35bdfc124bbde6c5e0d9bc6df2455c9`
- **Data Snapshot SHA-256:** `93451be0e040ab14a5a2a22054ded2b3b52b969e79150f5cefe4e5a9d77a267c`
- **Code Git Commit SHA:** `3b2bfe25a34281cd4d80e3a3c76c7eee499bba68`
- **Report SHA-256 (`allow_nan=False`):** `ea439d559add6315a5f4b8541a8607ad61199245238985fd258e3e9d82bc14ab`
- **Veredicto Reproducible Global:** **`BLOCKED_UNDERPOWERED`** → **`INSUFFICIENT_EVIDENCE`** (`implement_authorized = False`)
- **Causales del Veredicto Global:** `PROSPECTIVE_POWER_BELOW_GATE`

## 2. Auditoría PIT de Datos Reales y Barrera de Holdout Sellado

- **Modo de selección de universo:** `RETROSPECTIVE_QUOTA`
- **Archivos locales inventariados:** `113`
- **Símbolos reales cargados:** `56` (`delisted_count = 11`: `ATVI, CERN, DFS, FRC, HES, MRO, PXD, SIVB, SPLK, TWTR, VMW`)
- **Benchmark causal:** `SPY` (`present = True`, `1346` sesiones)
- **Rango efectivo `CONFIRMATORY` (`train + val`):** `2021-01-15 .. 2026-05-27`
- **Holdout sellado intacto:** `2026-05-28 .. 2026-11-24` (`holdout_rows_excluded = 5670`, **0 barras leídas en métricas/inferencia**)
- **Filas totales / admitidas / en cuarentena:** `73692` / `67874` / `148` (`{"TICKER_REUSE_ENTITY_MISMATCH_PRE_2022_06_09": 148}`)
- **Universos disponibles en disco:** `US_FULL, ADR_DUAL`
- **Universos sin datos en disco (0 fabricación sintética):** `BYMA_LITE`
- **Invariantes PIT + DAG Kahn + Truncamiento Causal:** `pit_valid = True`, `dag_valid = True`, `truncation_passed = True` (`max_abs_diff = 0.0`, `symbols_checked = 11` incluyendo deslistados)

## 3. Tabla Empírica Principal por Universo y Horizonte (`H ∈ {2, 5, 10, 15}`)

| Universo | H | Estado | Costo (bps) | Cobertura | Edge Cond. (bps) | Utilidad Total Neta (bps) | Drift Base Neta (bps) | NW t-stat | p_RW (vs 0) | p_RW (vs Drift) | p_SPA_c (vs 0) | p_CircShift | Power@MRE | Veredicto |
| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| `US_FULL` | 2 | `EVALUATED` | 5.0 | 0.838 | -0.77 | -0.65 | 17.52 | -0.16 | 0.7596 | 0.9855 | 1.0000 | 0.5087 | 0.016 | `BLOCKED_UNDERPOWERED` (`INSUFFICIENT_EVIDENCE`) |
| `US_FULL` | 5 | `EVALUATED` | 5.0 | 0.899 | 4.68 | 4.21 | 66.17 | 0.26 | 0.6402 | 0.9945 | 0.4003 | 0.4693 | 0.017 | `BLOCKED_UNDERPOWERED` (`INSUFFICIENT_EVIDENCE`) |
| `US_FULL` | 10 | `EVALUATED` | 5.0 | 0.929 | 24.46 | 22.74 | 91.39 | 0.88 | 0.3963 | 0.9920 | 0.2029 | 0.3313 | 0.018 | `BLOCKED_UNDERPOWERED` (`INSUFFICIENT_EVIDENCE`) |
| `US_FULL` | 15 | `EVALUATED` | 5.0 | 0.941 | 44.90 | 42.25 | 141.11 | 1.13 | 0.2494 | 0.9945 | 0.1419 | 0.2884 | 0.018 | `BLOCKED_UNDERPOWERED` (`INSUFFICIENT_EVIDENCE`) |
| `ADR_DUAL` | 2 | `EVALUATED` | 15.0 | 0.724 | -5.06 | -3.66 | 15.30 | -0.47 | 0.7596 | 0.9855 | 1.0000 | 0.2659 | 0.014 | `BLOCKED_UNDERPOWERED` (`INSUFFICIENT_EVIDENCE`) |
| `ADR_DUAL` | 5 | `EVALUATED` | 15.0 | 0.835 | 2.36 | 1.97 | 46.16 | 0.12 | 0.6897 | 0.9855 | 0.4463 | 0.2749 | 0.015 | `BLOCKED_UNDERPOWERED` (`INSUFFICIENT_EVIDENCE`) |
| `ADR_DUAL` | 10 | `EVALUATED` | 15.0 | 0.885 | 17.01 | 15.06 | 95.77 | 0.49 | 0.5562 | 0.9930 | 0.3098 | 0.2594 | 0.015 | `BLOCKED_UNDERPOWERED` (`INSUFFICIENT_EVIDENCE`) |
| `ADR_DUAL` | 15 | `EVALUATED` | 15.0 | 0.906 | 15.24 | 13.81 | 149.37 | 0.32 | 0.6172 | 0.9945 | 0.3838 | 0.3623 | 0.015 | `BLOCKED_UNDERPOWERED` (`INSUFFICIENT_EVIDENCE`) |
| `BYMA_LITE` | 2 | `DATA_UNAVAILABLE` | 35.0 | — | — | — | — | — | — | — | — | — | — | `INSUFFICIENT_EVIDENCE` |
| `BYMA_LITE` | 5 | `DATA_UNAVAILABLE` | 35.0 | — | — | — | — | — | — | — | — | — | — | `INSUFFICIENT_EVIDENCE` |
| `BYMA_LITE` | 10 | `DATA_UNAVAILABLE` | 35.0 | — | — | — | — | — | — | — | — | — | — | `INSUFFICIENT_EVIDENCE` |
| `BYMA_LITE` | 15 | `DATA_UNAVAILABLE` | 35.0 | — | — | — | — | — | — | — | — | — | — | `INSUFFICIENT_EVIDENCE` |

## 4. Scoring Estrictamente Propio, Descomposición Exacta de Murphy, MCS (95 %) y AURC

| Universo | H | LogLoss DR-3 | LogLoss Base0 | LogLoss Drift | Brier DR-3 | Brier Base0 | Brier Drift | Murphy Rel | Murphy Res | Murphy Unc | Residual Murphy | AURC | E-AURC | MCS 95 % (Brier) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| `US_FULL` | 2 | 0.74483 | 0.69315 | 0.69069 | 0.27285 | 0.25000 | 0.24877 | 0.02587 | 0.00073 | 0.24772 | 0.00e+00 | 0.29494 | 0.15346 | `BASELINE_CAUSAL_DRIFT` |
| `US_FULL` | 5 | 0.74432 | 0.69315 | 0.68913 | 0.27249 | 0.25000 | 0.24799 | 0.02719 | 0.00096 | 0.24627 | 5.55e-17 | 0.29743 | 0.15615 | `BASELINE_ZERO_SIGNAL, BASELINE_CAUSAL_DRIFT` |
| `US_FULL` | 10 | 0.73925 | 0.69315 | 0.68757 | 0.27025 | 0.25000 | 0.24721 | 0.02766 | 0.00080 | 0.24340 | 0.00e+00 | 0.28990 | 0.15013 | `BASELINE_ZERO_SIGNAL, BASELINE_CAUSAL_DRIFT` |
| `US_FULL` | 15 | 0.73223 | 0.69315 | 0.68570 | 0.26706 | 0.25000 | 0.24628 | 0.02789 | 0.00117 | 0.24033 | 5.55e-17 | 0.28266 | 0.14501 | `BASELINE_ZERO_SIGNAL, BASELINE_CAUSAL_DRIFT` |
| `ADR_DUAL` | 2 | 0.75577 | 0.69315 | 0.69271 | 0.27756 | 0.25000 | 0.24978 | 0.02982 | 0.00190 | 0.24962 | 0.00e+00 | 0.29834 | 0.16056 | `BASELINE_ZERO_SIGNAL, BASELINE_CAUSAL_DRIFT` |
| `ADR_DUAL` | 5 | 0.75292 | 0.69315 | 0.69233 | 0.27608 | 0.25000 | 0.24959 | 0.02936 | 0.00272 | 0.24941 | 0.00e+00 | 0.29996 | 0.16314 | `BASELINE_ZERO_SIGNAL, BASELINE_CAUSAL_DRIFT` |
| `ADR_DUAL` | 10 | 0.75087 | 0.69315 | 0.69103 | 0.27532 | 0.25000 | 0.24894 | 0.03016 | 0.00336 | 0.24845 | 5.55e-17 | 0.29424 | 0.15795 | `BASELINE_ZERO_SIGNAL, BASELINE_CAUSAL_DRIFT` |
| `ADR_DUAL` | 15 | 0.75217 | 0.69315 | 0.69167 | 0.27612 | 0.25000 | 0.24926 | 0.03134 | 0.00305 | 0.24779 | 0.00e+00 | 0.29066 | 0.15384 | `BASELINE_ZERO_SIGNAL, BASELINE_CAUSAL_DRIFT` |

## 5. Control Conjunto de Multiplicidad (Familia Simultánea de Horizontes y Universos)

- **Hipótesis evaluadas simultáneamente (`M`):** `8` (`US_FULL:H2, US_FULL:H5, US_FULL:H10, US_FULL:H15, ADR_DUAL:H2, ADR_DUAL:H5, ADR_DUAL:H10, ADR_DUAL:H15`)
- **Fechas OOS sincronizadas comunes (`T_oos`):** `630` (`B = 2000`, `horizon_floor = 15`, `seed = 42`)
- **Hansen SPA Conjunto vs. Zero-Signal (Net Edge):** `SPA_l = 0.2879`, `SPA_c = 0.3013`, `SPA_u = 0.3013`
- **Hansen SPA Conjunto vs. Unconditional Drift (Net Edge):** `SPA_l = 1.0000`, `SPA_c = 1.0000`, `SPA_u = 1.0000`
- **Hansen SPA Conjunto vs. Zero-Signal (Brier Diff):** `SPA_l = 1.0000`, `SPA_c = 1.0000`, `SPA_u = 1.0000`
- **MCS Conjunto 95 % (Utilidad Neta Diaria Normalizada):** `US_FULL:H2, US_FULL:H5, US_FULL:H10, US_FULL:H15, ADR_DUAL:H2, ADR_DUAL:H5, ADR_DUAL:H10, ADR_DUAL:H15, BASELINE_ZERO_SIGNAL, BASELINE_CAUSAL_DRIFT:US_FULL, BASELINE_CAUSAL_DRIFT:ADR_DUAL`

## 6. Redundancia Espectral de Componentes (`N_eff`) y Diagnósticos Auxiliares CPCV / PBO

| Universo | Componentes Observados | Muestra `T` | `N_eff` (Participation Ratio) | `N_entropy` (Roy-Vetterli) | Max `|ρ_ij|` Off-Diag | Shrinkage LW α | CPCV Splits (`EXPERIMENT_ONLY`) | PBO CSCV (`EXPERIMENT_ONLY`) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `US_FULL` | `4 / 5` (`basis_z` no obs.) | 50629 | 2.055 | 2.530 | 0.831 | 0.0001 | 15 | 0.087 |
| `ADR_DUAL` | `4 / 5` (`basis_z` no obs.) | 15565 | 1.922 | 2.350 | 0.924 | 0.0002 | 15 | 0.504 |
| `BYMA_LITE` | `DATA_UNAVAILABLE` | 0 | — | — | — | — | — | — |

## 7. Gobernanza Científica y Declaración de Honestidad

- **Cero *p-hacking* / cero re-ajuste post-hoc:** Pesos, escalas (`edge_scale_factor = 0.25`), multiplicadores de barrera (`1.5x`) y fricciones (`5 / 15 / 35 bps`) permanecieron congelados en su estado exacto de F3-1.
- **Gobernanza Nivel 3 intacta:** `regimeTag = 'EXPERIMENT_ONLY'`, `executionAuthorized = False`, `validationStage = 'UNVALIDATED_CORE'`.
- **Holdout sellado preservado:** El período `2026-05-28 .. 2026-11-24` (`126` ruedas) no fue consumido (`is_holdout_consumed = False`).
