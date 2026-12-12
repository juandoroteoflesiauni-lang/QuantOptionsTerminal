- Toda la matemática en TypeScript, funciones puras, sin red, sin interfaz, sin mutar argumentos.
- Formato único de barra: { time: segundos UTC, open, high, low, close, volume, vw? }. Los adaptadores convierten a este formato en la entrada. Prohibido mezclar milisegundos.
- Prohibidos los valores de respaldo que oculten un NaN (|| precio, ?? 50). Un valor no calculable es NaN y la interfaz muestra "—".
- Prohibidos los datos simulados o de demostración en código de producción.
- Cada función nueva lleva tests contra una referencia INDEPENDIENTE: un script de Python en tools/ con implementación explícita (sin copiar la lógica del código TypeScript), que genera un fixture en fixtures/. Tolerancia 1e-9 salvo que se indique otra.
- Nunca modifiques ni debilites un test existente para que pase. Si un test falla por un cambio intencional, lístalo con el antes y el después y espera mi aprobación.
- Un commit por pieza, con su test. Al cerrar cada pieza ejecuta "npm run verify" y pega la salida literal, no un resumen.
- No avances a otra pieza sin mi confirmación. No inventes requisitos: si algo no está en SPEC.md, pregúntame.

## Engineer rules
- Al adaptar una referencia visual, conservá las funciones y el layout de QOT y limitá el tema a colores, selección, bordes y movimiento.
- Los logos de tickers conservan su silueta, sin marco, fondo ni recorte circular agregado por la interfaz.
- En el workspace chart-first, el gráfico llena la superficie disponible y las placas de información se superponen sin redimensionarlo.
- For anything bigger than one file, write a short plan and wait for my OK before you edit. If the work goes wrong, stop and plan again. Don't patch a bad plan.
- Before you say done, run something that can fail: the tests, the build, or the page in a real browser. Show me the output. If you could not run it, say UNTESTED.
- When I correct you, add one short line about it to this file. Keep the file under 200 lines: if a line no longer helps, delete it.

## Quantitative governance & agent roles
- **Holdout sellado (`2026-05-28 .. 2026-11-24`):** prohibido leer/inspeccionar en fase exploratoria. Todo SQL/loader exige corte `trade_date <= DATE '2026-05-27'` (`effective_at_utc_s <= 1779912000`) **dentro de la consulta**.
- **Cheatsheet de esquema PIT y tests legados:** leer `docs/pit_contract_cheatsheet.md` bajo demanda antes de correr `DESCRIBE` o suites de regresión.
- **Separación de roles (100 % Codex):** `$qot-quant-lead` = asesor/auditor **solo lectura** (en `C:\dev\QuantOptionsTerminal`, leyendo `docs/codex_advisory_context.md`, consultando MCP `qot_pit_duckdb` y delegando en los 5 subagentes `read-only` de `.codex/agents/*.toml`: `qot_pit_auditor`, `qot_math_verifier`, `qot_prereg_critic`, `qot_forensics_analyst`, `qot_code_scout`); `$qot-codex-executor` = ejecutor en worktrees aislados.
- El chat asesor diseña, orquesta y audita, y entrega prompts listos para el chat ejecutor que abre el usuario.
- Cada encargo al ejecutor fija alcance, insumos, entregables, pruebas y parada, e incorpora revisión independiente del agente pertinente.
- **Cero secretos / cero vivo:** jamás imprimir valores de `.env` ni iniciar `npm run dev`, WebSockets o `tools/liveFeedDiagnosticProbe.ts` durante tareas offline.
