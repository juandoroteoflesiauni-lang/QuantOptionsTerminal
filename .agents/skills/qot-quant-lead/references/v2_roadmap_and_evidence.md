# Evidencia Ola v1, Hoja de Ruta Ola v2 y Promoción

## 1. Evidencia Empírica Consolidada (Ola v1)
- **F3-8 (`DR-3 v2`):** Archivado. Sin *edge* direccional *market-neutral* en OHLCV diario (`0/64` RW).
- **F3-10:** `BaselineATR14` lideró `SPY`/`QQQ`/`ADR_DUAL`; `Log-HAR` lideró `US_FULL`. OLS lineal sin restricción de positividad colapsó al piso `1e-10`, destruyendo potencia bajo `QLIKE`.
- **F3-11:** Conos causales calibraron bien (`MAE 0,75–3,74 %`); `VRP` heredado saturó `STRESS_INVERTED` (`58–66 %`) por desacople de tenor y escala.
- **F3-12A/B:** Zonas diarias sin *edge* bajo Circular Shift (`RW = 1.000`); placebos bloqueados por geometría (`0.75 > 0.50 ATR`). `GEX OPEX` subpotenciado (`129` fechas `SPY`, `64` `QQQ`) para toques binarios.

## 2. Hoja de Ruta Oficial Ola v2 (Prioridad Estricta)
1. **`v2-1: VOL-5M-POS`** — Direct-QLIKE Exp-Link Ridge + `Log-SHAR` (`RS+`/`RS-` desde `rth_5m`) + descomposición `RTH`/`Overnight`/`Leverage` (acotada) + `HExp` *panel shrinkage* en `US_FULL` + conos asimétricos `FHS` + `P(touch)` discreto **BGK** (`H = 2, 5`).
2. **`v2-2: ORATS-VRP-V2`** — Valor incremental de `or_iv_xern_20d_dec`, `contango`, `r_slp_30`, `skewing` sobre campeón `v2-1` + `Log-VRP` homologado (`20d` en `orats_cores`, `5d` *zero-DOF*/panel en `orats_wham`) + `STRESS_INVERTED` condicionado a `contango < 0`.
3. **`v2-3: INTRA-ZONES-5M`** — VP Gaussiano `5m` (`vw`/`m2_within`), `VWAP`/`AVWAP`, `PDH`/`PDL`, `ORB-5m/15m` y *overnight gaps* con placebos factibles (**Espejo Exacto** `d >= 0.375 ATR` y **Transferencia *Cross-Session***), normalización `WSD` y política `STOP-FIRST` (tasa ambigua `< 5 %`). Si falla, poda definitiva de la UI.
4. **`v2-4: GEX-FLOW-DIAG`** — Puerta diagnóstica continua de `GEX OPEX` sobre `RV_5m` residualizada y `rho_{5m/60m}` (umbral previo a comprar OPRA diario) + `PSM` 1:3 en `massive_unusual` (cohortes `POST_CLOSE` vs `NEXT_OPEN` separadas; sesgo vía `call_premium`/`put_premium`) + `O/S` y `ΔOI` en `US_FULL`.

## 3. Candado Atómico de Holdout
- Dominios cerrados: `VOL_FORECAST`, `TAIL_CONES_VRP`, `INTRADAY_ZONES`, `OPTIONS_FLOW_GEX`.
- Clave atómica: `(symbol, target_domain, holdout_window_id)`.
- Universos anidados (`SPY ⊂ US_INDEX ⊂ US_FULL`): promoción exclusivamente en **Bundle-Shot** (una sola pasada atómica que bloquea la unión de símbolos hasta acumular `>= 126` sesiones prospectivas nuevas).

## 4. Expediente de Promoción (6 Artefactos Obligatorios)
Directorio `promotions/<exp_id>/`:
1. `01_prereg.yaml` (congelado antes de evaluar OOS)
2. `02_validation_report.json` (hashes SHA-256, métricas OOS, SPA/MCS/RW, PBO/DSR, truncamiento `tol = 0.0`)
3. `03_frozen_math_spec.md` (ecuaciones cerradas, bordes, política `NaN`)
4. `04_parity_fixtures.json` (`>= 50` vectores dorados, `max |TS - Py| <= 1e-9`)
5. `05_ts_pure_module/` (TypeScript puro `Float64`, sin dependencias pesadas)
6. `06_ui_dto_contract.ts` (`value`, `uncertainty_band`, `regime_label`, `as_of_utc`, `pit_lag_policy`, `staleness_flag`, `sample_quality_badge`, `model_version`)
