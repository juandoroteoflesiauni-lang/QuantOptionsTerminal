---
name: qot-data-taxonomy
description: Normaliza claves HTTP, WebSocket y métricas de la interfaz de QuantOptionsTerminal en un catálogo de presentación con unidades, formatos, calidad y procedencia.
---

# Taxonomía de QOT

Consultar [el inventario](../../../docs/ui_redesign_blueprint.md#tabla-de-taxonomía). Comprobar cada campo contra su DTO y productor. Reutilizar los View-Models de detalle y GGAL como puntos de integración. En implementación, ubicar `metricCatalog.ts` en `web/src/presentation/`.

- Cada definición incluye `label`, `shortLabel`, `category`, `unit`, `decimals`, `signConvention`, `description` y `priorityTier`. Calificar claves por DTO y fuente. Un alias requiere misma unidad, observación, ventana, fuente y alcance.
- Conservar valor, causa, calidad, fuente y corte temporal como campos separados. Detectar `null`, ausencia y no finitud antes de convertir. Conservar `0`. Si el contrato carece del motivo del nulo, conservar esa incertidumbre.
- Preservar moneda, base de cotización, multiplicador, expiración, sesión, horizonte y medida probabilística. Distinguir fracción, porcentaje, pp y varianza. Convertir la escala de presentación una sola vez. `asOfUtcSec`, `expiryUtcSec` y `Bar.time` son segundos UTC. Los campos `*Ms` retienen su unidad.
- Usar `Core en vivo`, `Secundario` y `Diagnóstico ocultable` como categorías visuales. `EOD`, diferido y degradado conservan su estado de origen.
- Cubrir fracción vs porcentaje, ARS/USD, multiplicador, cero, `NaN`, `null`, expiración y `STALE`. Seguir AGENTS.md para fixtures y tolerancias. Mantener claves de red, PIT y `src/core/**`.
