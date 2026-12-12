# Evidencia Ola v1, Hoja de Ruta Ola v2 y Promoción

## 1. Evidencia Empírica Consolidada (Ola v1)
- **F3-8 (`DR-3 v2`):** Archivado (`383ac3b`). Sin *edge* direccional *market-neutral* en OHLCV diario (`0/64` RW).
- **F3-10:** `BaselineATR14` lideró `SPY`/`QQQ`/`ADR_DUAL`; `Log-HAR` lideró `US_FULL`. OLS lineal sin restricción de positividad colapsó al piso `1e-10`, destruyendo potencia bajo `QLIKE`.
- **F3-11:** Conos causales calibraron bien (`MAE 0,75–3,74 %`); `VRP` heredado saturó `STRESS_INVERTED` (`58–66 %`) por desacople de tenor y escala.
- **F3-12A/B:** Zonas diarias sin *edge* bajo Circular Shift (`RW = 1.000`); placebos bloqueados por geometría (`0.75 > 0.50 ATR`). `GEX OPEX` subpotenciado (`129` fechas `SPY`, `64` `QQQ`) para toques binarios.

## 2. Hoja de Ruta Oficial Ola v2 y Estado Actual
1. **`v2-1: VOL-5M-POS` — CERRADO (`REJECT_ARCHIVE`, `a09fa7c`):**
   - Direct-QLIKE Exp-Link Ridge + `Log-SHAR` (`RS+`/`RS-` desde `rth_5m`) + descomposición `RTH`/`Overnight`/`Leverage` + `HExp` *panel shrinkage*.
   - `Pool_HExp_B` falló compuerta primaria; el hallazgo exploratorio `Pool_C_C` sirvió de base para `v2-2`.
2. **`v2-2: ORATS-VRP-V2 + FHS/BGK` — PROMOVIDO 3/3 EN HOLDOUT SELLADO E INTEGRADO EN PRODUCCIÓN (`8bd0ff5`):**
   - Cuarentena de 5 centinelas `3.40e+40` en `orats_summaries.contango` desbloqueó `Pool_C_C_ORATS_FULL_CLEAN`.
   - Holdout sellado único (*Bundle-Shot*, `2026-05-28..2026-11-24`, `126` ruedas, `46e66d2`): **`PROMOTE_VOL_FORECAST`** (`+20.37%` H=2 / `+29.80%` H=5), **`PROMOTE_BGK_EOD`** (`+12.00%` / `+6.85%`, `ECE 1.12%/0.93%`), **`PROMOTE_CONES_GAUSS_UNCONDITIONAL`** (`+1.51%` / `+1.55%`, cobertura 90 % `89.39%/90.68%`, `0` violaciones `FZ0`; venció a `EWMA_FHS` y `FHS_POOL`).
   - Promovido a TS puro (`promotions/v2_2_bundle_shot/`, `src/core/volatility/v22PromotedEngine.ts`, bridge + 44 niveles + cliente PIT ORATS `/hist/cores` + `/hist/summaries` + panel *Chart-First* `V22PromotedVolatilityPanel.tsx`) e integrado en `feat/qot-infra-hardening` (`8bd0ff5`).
   - Dominios **`VOL_FORECAST`** y **`TAIL_CONES_VRP`** **SELLADOS** (`122` candados en `research/volatility_vrp/ledger/qot_holdout_registry.duckdb`).
3. **`v2-3: INTRA-ZONES-5M` — CERRADO (`REJECT` VINCULANTE EN OOS P2.b, `8708d44`):**
   - Evaluó `VP_GAUSS_5M`, `VWAP_AVWAP`, `PDH_PDL` y `ORB` sobre `5,851,369` eventos (`1,072` ruedas OOS, `<= 2026-05-27`, `holdout_access: false`).
   - Las 4 familias terminaron en `REJECT_FAMILY` (`raw_net_2bps < 0` y `DSR ≈ 0` en todos los universos). `VP`/`VWAP`/`PDH_PDL` no son invertibles a breakout (rebote bruto positivo `+0.52..+1.45 bps`; signo negativo frente a `CROSS_SESSION_TRANSFER` por selección adversa) y `ORB` invertido colapsa en ETFs líquidos (`SPY +0.20 bps`, `QQQ +1.54 bps`).
   - Quedan en UI únicamente como referencias estructurales descriptivas. Dominio **`INTRADAY_ZONES` 100 % VIRGEN (`0` candados)**.
4. **`v2-4: GEX-FLOW-DIAG` — PRÓXIMO HITO (LISTO PARA FASE 0):**
   - Puerta diagnóstica continua de `orats_gex_opex` sobre `RV_5m` residualizada y `rho_{5m/60m}` (umbral previo a comprar OPRA diario) + `PSM` 1:3 en `massive_unusual` (cohortes `POST_CLOSE` vs `NEXT_OPEN` separadas; sesgo vía `call_premium`/`put_premium`) + `O/S` y `ΔOI` (`massive_oi`/`reconciled_oi`) en `US_FULL`.
   - Dominio **`OPTIONS_FLOW_GEX` 100 % VIRGEN (`0` candados)**.

## 3. Candado Atómico de Holdout
- Dominios cerrados: `VOL_FORECAST` (**SELLADO v2-2**), `TAIL_CONES_VRP` (**SELLADO v2-2**), `INTRADAY_ZONES` (**VIRGEN**), `OPTIONS_FLOW_GEX` (**VIRGEN**).
- Clave atómica: `(symbol, target_domain, holdout_window_id)` en `research/volatility_vrp/ledger/qot_holdout_registry.duckdb`.
- Universos anidados (`SPY ⊂ US_INDEX ⊂ US_FULL`): promoción exclusivamente en **Bundle-Shot** (una sola pasada atómica que bloquea la unión de símbolos hasta acumular `>= 126` sesiones prospectivas nuevas).

## 4. Expediente de Promoción (6 Artefactos Obligatorios)
Directorio `promotions/<exp_id>/`:
1. `01_prereg.yaml` (congelado antes de evaluar OOS/holdout)
2. `02_validation_report.json` (hashes SHA-256, métricas, SPA/MCS/RW, CSCV/PBO/DSR, truncamiento `tol = 0.0`)
3. `03_frozen_math_spec.md` (ecuaciones cerradas, bordes, política `NaN`)
4. `04_parity_fixtures.json` (`>= 50` vectores dorados, `max |TS - Py| <= 1e-9`)
5. `05_ts_pure_module/` (TypeScript puro `Float64`, sin dependencias pesadas)
6. `06_ui_dto_contract.ts` (`value`, `uncertainty_band`, `regime_label`, `as_of_utc`, `pit_lag_policy`, `staleness_flag`, `sample_quality_badge`, `model_version`)
