# QOT — Contexto Vivo del Chat Asesor en Codex

> **Propósito:** Archivo de continuidad para abrir cualquier chat asesor nuevo en Codex (`$qot-quant-lead`) sin perder historial, decisiones cerradas ni candados de holdout. Mantener compacto (< 160 líneas). Actualizar con 1–2 líneas únicamente al cerrar y aprobar una pieza nueva (con `OK` del usuario).
>
> **Última actualización:** `2026-12-10` · **Rama principal de trabajo:** `feat/qot-infra-hardening` (`8bd0ff5`) en `C:\dev\QuantOptionsTerminal`.

---

## 1. Candados de Holdout y Catálogos PIT (Inviolable)

- **Ventana exploratoria / OOS:** `2021-01-15 .. 2026-05-27` (`effective_at_utc_s <= 1779912000`, piloto `<= 2022-01-13`, OOS `2022-02-16 .. 2026-05-27`).
- **Ventana holdout sellada:** `2026-05-28 .. 2026-11-24` (`126` ruedas NYSE). **PROHIBIDO** leerla en exploración u OOS.
- **Catálogos exploratorios (solo lectura vía MCP `qot_pit_duckdb` o `read_only=True`):**
  - Diario/ORATS: `research/options_pit_pipeline/out/pit_catalog.duckdb` (`sha256 = edae5830bd1f7ccdf4fda193f590faeb04146d5b6efe1ebb55240aa3b8f5ed2a`)
  - Intradía/Flow: `research/options_pit_pipeline/out/intraday_flow/pit_intraday_flow_catalog.duckdb` (`sha256 = 45ba01aaa557cd106985c8ba5f6cfa030202060134ed75c03f0a591632099067`)
- **Registro maestro de candados:** `research/volatility_vrp/ledger/qot_holdout_registry.duckdb` (`122` locks; gitignored; `sha256 = 6484f6925f435a487a49afb439ec9fcecb183343021569d33cd38cd5eb371fa0`).

| Dominio atómico | Estado del Holdout (`2026-05-28..2026-11-24`) | Nota vinculante |
| :--- | :--- | :--- |
| `VOL_FORECAST` | **SELLADO (consumido en `v2-2`)** | Prohibido reabrir hasta acumular `>= 126` ruedas nuevas. |
| `TAIL_CONES_VRP` | **SELLADO (consumido en `v2-2`)** | Prohibido reabrir hasta acumular `>= 126` ruedas nuevas. |
| `INTRADAY_ZONES` | **100 % VIRGEN (`0` candados)** | `v2-3` cerró en `REJECT` en OOS (`<= 2026-05-27`) sin tocar holdout. |
| `OPTIONS_FLOW_GEX` | **100 % VIRGEN (`0` candados)** | Disponible para `v2-4: GEX-FLOW-DIAG`. |

---

## 2. Tablero Maestro de Tracks y Decisiones Cerradas

| Track | Rama / Commit | Veredicto | Aporte real hoy a la terminal / producción |
| :--- | :--- | :--- | :--- |
| **Ola v1** (`F3-8/10/11/12`) | `383ac3b`, `ba89241`, `eb1a8c9` | Cerrada / archivada | Fijó baselines (`ATR14`, `Log-HAR`), descartó OHLCV direccional y zonas diarias. |
| **`v2-1: VOL-5M-POS`** | `feat/v2-1-vol-5m-pos` (`a09fa7c`) | `REJECT_ARCHIVE` (`Pool_HExp_B`) | `Pool_C_C` (Direct-QLIKE Exp-Link + `rth_5m`) sirvió de backbone para `v2-2`. |
| **`v2-2: ORATS-VRP-V2 + FHS/BGK`** | `feat/v2-2-p5-fhs-bgk` (`46e66d2`) → integrado en `feat/qot-infra-hardening` (`ba19576`, `8bd0ff5`) | **PROMOVIDO 3/3 (holdout único):** `PROMOTE_VOL_FORECAST` (`+20.37%/+29.80%`), `PROMOTE_BGK_EOD` (`+12.00%/+6.85%`, `ECE 1.12%/0.93%`), `PROMOTE_CONES_GAUSS_UNCONDITIONAL` (`+1.51%/+1.55%`, cob. 90 % `89.39%/90.68%`, `0` violaciones `FZ0`) | **En producción hoy:** dossier sellado `promotions/v2_2_bundle_shot/`, motor puro TS (`src/core/volatility/v22PromotedEngine.ts`, paridad `7.11e-15`), runtime bridge + 44 niveles congelados + cliente PIT ORATS (`/hist/cores` + `/hist/summaries`), y panel *Chart-First* `V22PromotedVolatilityPanel.tsx` en pestaña `DR-1` (chunk lazy propio, 0 llamadas extra en `/api/snapshot`, `NaN -> "—"`). |
| **`v2-3: INTRA-ZONES-5M`** | `feat/v2-3-intra-zones-5m` (`8708d44`, `wt-v2-3-intra-zones`) | **`REJECT` vinculante en OOS P2.b** (`4/4` familias `REJECT_FAMILY`, `5,851,369` eventos, `1,072` ruedas, `holdout_access: false`) | **Cero edge de reversión a la media** en `VP_GAUSS_5M`, `VWAP_AVWAP`, `PDH_PDL` y `ORB` (`raw_net_2bps < 0`, `DSR ≈ 0`). Quedan en UI solo como **referencias estructurales descriptivas**, nunca señales de rebote/fade. |
| **`v2-4: GEX-FLOW-DIAG`** | Pendiente de crear (`feat/v2-4-gex-flow-diag`) | **SIGUIENTE HITO (Fase 0)** | Evaluará si `orats_gex_opex`, `massive_unusual` y `reconciled_oi` justifican señales o inversión futura en OPRA diario. |

---

## 3. Cementerio de Hipótesis Muertas (NO volver a gastar presupuesto)

1. **OHLCV diario direccional *market-neutral*** (`DR-3 v2` / `F3-8`): `0/64` RW.
2. **OLS lineal de varianza sin link positivo** (`F3-10`): colapsa al piso `1e-10` y destruye `QLIKE`.
3. **Conos `EWMA_FHS_POOL` / `FHS_POOL` sobre `GAUSS` en `CC_CLEAN`:** `GAUSS` incondicional los empató o venció en OOS y holdout sellado con 0 violaciones `FZ0` y menor complejidad.
4. **Feature `CC_ERN` sobre `CC_CLEAN` en ETFs (`SPY`/`QQQ`):** empeoró sesgo absoluto en índices y quedó sin significancia en holdout (`DM p = 0.28 / 0.14`).
5. **Rebote/reversión intradía 5m en `VP`, `VWAP/AVWAP`, `PDH/PDL` y `ORB` (`v2-3`):** las 4 familias pierden dinero neto a 2 bps (`DSR ≈ 0`). Además, `VP`/`VWAP`/`PDH_PDL` **no son invertibles a breakout** (rebote bruto positivo `+0.52..+1.45 bps`; signo negativo vs placebo por selección adversa) y `ORB` invertido colapsa en `SPY` (`+0.20 bps`) y `QQQ` (`+1.54 bps`).
6. **Trampas de datos permanentes (ver `docs/pit_contract_cheatsheet.md`):** `orats_cores.days_to_next_ern` es `0` constante; `orats_summaries.contango` tiene 5 centinelas `3.40e+40` (`|val| > 1e6 -> NaN`); `cores.contango` tiene 423 inversiones de signo vs `summaries.contango`; `massive_unusual.net_directional_premium` es 100 % `NULL` (derivar con `call_premium`/`put_premium` y separar `POST_CLOSE` 57.1 % vs `NEXT_OPEN` 42.9 %).

---

## 4. Cómo Operar el Flujo Asesor ↔ Ejecutor en Codex

- **Chat Asesor (este rol, en `C:\dev\QuantOptionsTerminal`):** invocar `$qot-quant-lead` (o perfil CLI `codex -p qot-advisor` con `sandbox_mode = "read-only"`). Consultar DuckDB exploratorio vía MCP `qot_pit_duckdb` y delegar auditorías en paralelo a los 5 subagentes `read-only` de `.codex/agents/*.toml`:
  - `qot_code_scout` (Fase 0) · `qot_prereg_critic` (Pre-OOS `GO/NO-GO`) · `qot_pit_auditor` + `qot_math_verifier` (Auditoría de entrega `APPROVE/REJECT`) · `qot_forensics_analyst` (Autopsia post-OOS `<= 2026-05-27`).
  - Invocar `$qot-study-bridge` cuando se quiera traducción práctica en español llano y lectura *Chart-First*.
- **Chat Ejecutor (en worktree aislado):** invocar `$qot-codex-executor` (+ `$qot-stdlib-first` en oráculos Python, `$qot-py-to-ts-porter` al promover a TS puro). Nunca commitear sin `OK` explícito tras auditoría.

---

## 5. Siguiente Hito Inmediato — `v2-4: GEX-FLOW-DIAG` (Fase 0)

1. **Higiene previa recomendada (con tu OK):** commitear en `feat/qot-infra-hardening` esta configuración migrada de Codex + `research/common_eval/` + mejoras pendientes de `.agents/` (para que el nuevo worktree de `v2-4` herede todo limpio desde `HEAD`).
2. **Crear worktree aislado para `v2-4`:** rama `feat/v2-4-gex-flow-diag` desde `feat/qot-infra-hardening` (sin tocar `wt-v2-3-intra-zones`, `codex/iqce-backtest` ni `wt-deploy-oracle-cf`).
3. **Alcance de Fase 0 (SOLO LECTURA, `<= 2026-05-27`, piloto `<= 2022-01-13`):**
   - Auditar cobertura, cuarentenas y potencia HAC en piloto de:
     1. **`orats_gex_opex`** (`47` filas inelegibles excluidas): compuerta diagnóstica continua sobre `RV_5m` residualizada (usando `daily_rv_intraday`) y autocorrelación intradía `rho_{5m/60m}` (`rth_5m`/`rth_65m`) para decidir si justifica comprar historial OPRA diario.
     2. **`massive_unusual`:** `PSM 1:3` con cohortes `POST_CLOSE` y `NEXT_OPEN` estrictamente separadas y sesgo direccional vía `call_premium`/`put_premium` (jamás `net_directional_premium`).
     3. **`massive_oi` / `reconciled_oi`:** `O/S` y `ΔOI` en `US_FULL` bajo contrato `t_lag1` (`NEXT_SESSION_OPEN`), respetando `float_snapshots` (`83` filas bloqueadas).
   - Detener con `FASE 0 COMPLETA — ESPERANDO OK FASE 0` antes de congelar `prereg.yaml` y pasar por `qot_prereg_critic`.
