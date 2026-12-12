---
name: qot-py-to-ts-porter
description: Promote an approved QOT Python research module to pure TypeScript with a frozen math spec, parity fixtures, and a UI DTO contract.
---

# QOT — Traspaso de Python a TypeScript

Partí de una compuerta empírica aprobada y de una referencia Python congelada. Usá el identificador aprobado del experimento para preparar estos artefactos en `promotions/<exp_id>/`.

| Artefacto | Contenido |
| --- | --- |
| `03_frozen_math_spec.md` | Fórmulas, unidades, dominio, calentamiento, causalidad, empates, ausencias y versión o hash de la referencia. |
| `04_parity_fixtures.json` | Entradas y salidas de Python reproducibles en LF y JSON estricto, con codificación explícita para faltantes y errores. |
| `05_ts_pure_module/` | Módulo puro preparado para su integración aprobada en `src/core/`, junto con la prueba automatizada de paridad. |
| `06_ui_dto_contract.ts` | DTO con unidades, timestamps en segundos UTC y representación de faltantes en la frontera de presentación. |

En `src/core/`, usá `number` o `Float64Array`, funciones puras y argumentos que no se muten. Los adaptadores convierten a la barra canónica `{ time, open, high, low, close, volume, vw? }` con `time` en segundos UTC. El cálculo conserva `NaN` y la interfaz lo presenta como `—`.

Corré la paridad automatizada contra la referencia Python y comprobá `max |TS - Py| <= 1e-9` en valores finitos. Exigí igualdad de máscaras de faltantes y decisiones discretas. Integrá con `npm run verify` después de que pase la paridad.
