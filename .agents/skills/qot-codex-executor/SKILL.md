---
name: qot-codex-executor
description: QuantOptionsTerminal (QOT) execution runbook for Codex in isolated worktrees when implementing approved Python research or pure TypeScript core pieces. Do NOT use outside QOT or when acting as read-only advisor/auditor (use qot-quant-lead instead).
---

# QOT — Codex Piece Executor

Runbook operativo para implementar piezas aprobadas (`P1..Pn`) de `QuantOptionsTerminal` en worktrees aislados con mínima sobrecarga de tokens y rigor PIT estricto.

## 1. Contrato Inviolable de Ejecución
- **Holdout sellado (`2026-05-28 .. 2026-11-24`):** prohibido leer, contar o inspeccionar. Todo SQL/loader exige `trade_date <= DATE '2026-05-27'` (y `effective_at_utc_s <= 1779912000` si existe) **dentro de la consulta**, más guardia post-query (`HoldoutBarrierBreachError`). DuckDB siempre con `read_only=True`.
- **Propiedad exclusiva de archivos:** editá únicamente los paths listados en el prompt de la pieza. Sin NTFS junctions, sin copiar `.duckdb` al worktree.
- **Tests existentes intactos:** nunca modifiques ni debilites un test heredado. Si un cambio intencional rompe uno, reportá antes/después y esperá aprobación.
- **Sin commits ni tags automáticos:** dejá los archivos sin commitear hasta recibir `OK` explícito. Un commit por pieza aprobada, sin `git push`.
- **Sin secretos ni vivo:** jamás leer/imprimir valores de `.env` ni ejecutar `npm run dev`, WebSockets o `tools/liveFeedDiagnosticProbe.ts`.
- **No avanzar de pieza sin confirmación.** Si falta una especificación matemática o de borde, detenete y preguntá.

## 2. Esquema PIT y Tests Legados (Leer Bajo Demanda)
Antes de lanzar `DESCRIBE` o correr regresión, consultá `docs/pit_contract_cheatsheet.md` (en worktrees previos al merge, usá [references/pit_contract_cheatsheet.md](references/pit_contract_cheatsheet.md)). Contiene columnas verificadas, cuarentenas (`META` pre-`2022-06-09`, `3` splits inseguros), trampas (`r_slp_30` vs `skewing`, base `365` vs `252`, `massive_unusual.net_directional_premium` = 100% `NULL`) y los 7 node IDs legados excluidos.

## 3. Estándar por Pieza
- **Fase 0 (experimento nuevo):** solo lectura estricta; reportá estado git, APIs reutilizables, integridad, potencia HAC, plan de piezas y cerrá con `FASE 0 COMPLETA — ESPERANDO OK`.
- **Referencia independiente (`tools/` → `fixtures/`):** usá un **algoritmo distinto** (no importes ni copies el módulo bajo prueba). Verificá reproducibilidad byte-a-byte y paridad `<= 1e-9`.
- **Python (`research/`):** argumentos inmutables (testear con `setflags(write=False)`), cero `NaN` enmascarados (`|| x` / `?? 50` prohibidos), truncamiento causal exacto `tol = 0.0` sobre `>= 5` cortes reales cuando haya series temporales.
- **TypeScript (`src/core/`):** solo tras aprobar la compuerta empírica. Funciones puras, sin red, sin UI, barra `{ time: segundos UTC, open, high, low, close, volume, vw? }`.
- **Smoke-Run antes del Full-Run:** para una OOS aprobada, corré primero un subconjunto acotado con `bootstrap_reps=50` y el test de truncamiento causal con `tol=0.0`. Lanzá la OOS completa cuando ambos pasen.
- **LF en Windows y evaluación compartida:** escribí con `newline="\n"` y verificá los bytes. Preferí `research/common_eval/` para las primitivas PIT y estadísticas de `v2-2 P5b/P5c`, `v2-3` y `v2-4`.

## 4. Delegación a Subagentes (Ahorro de Contexto)
- `qot_code_scout` (`read-only`, esfuerzo medio): mapeo de repo, rangos de líneas e inspección DuckDB en Fase 0 para no llenar el hilo principal con salidas largas.
- `qot_pit_auditor` (`read-only`, esfuerzo alto): revisión defect-first de tu diff antes de entregar (holdout, SQL pushdown, splits, perímetro, `NaN`).
- `qot_math_verifier` (`read-only`, esfuerzo alto): auditoría independiente de ecuaciones, gradientes/Hessianos, unidades y algoritmo de referencia.

## 5. Verificación Offline y Formato de Entrega
Ejecutá [scripts/verify_v2_piece.py](scripts/verify_v2_piece.py) (en vez de tipear a mano los 7 `--deselect`) y pegá **salidas literales**:

```powershell
python .agents/skills/qot-codex-executor/scripts/verify_v2_piece.py `
  --ref-script tools/<ref>.py --fixture fixtures/<ref>.json `
  --piece-tests research/volatility_vrp/tests/<subpkg> --regression `
  --audit-files <archivos_nuevos>
```
*(En worktrees sin `.agents/skills/qot-codex-executor/`, reemplazá la ruta por `"$env:USERPROFILE\.codex\skills\qot-codex-executor\scripts\verify_v2_piece.py"`.)*

- **Flags de auditoría:** usá `--allowed-files`, `--json-artifacts` y `--frozen-sha256 ruta=sha256` siempre que el encargo indique el perímetro, los artefactos o los hashes correspondientes. Repetí `--frozen-sha256` por cada sello.
- En piezas solo Python: **NO** correr `npm run verify`.
- En piezas con TS productivo: añadir `--ts-tests tests/<subpkg>` y `--verify-all` al cierre.
- Cerrar con `git status --short`, `git diff --stat`, salidas literales y `<PIEZA> COMPLETA — ESPERANDO OK`.
