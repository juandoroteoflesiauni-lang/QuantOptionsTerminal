---
name: qot-frontend-perf
description: Perfila y optimiza el frontend de QuantOptionsTerminal, con ingesta WebSocket en worker, publicación por cuadro, actualizaciones selectivas y tablas virtualizadas.
---

# Rendimiento del frontend

Usar [el protocolo del blueprint](../../../docs/ui_redesign_blueprint.md#presupuesto-y-protocolo-de-rendimiento). Comparar la línea base y la propuesta con el mismo equipo, corpus, viewport, DPR y frecuencia.

- Seguir el flujo `marketFeed.worker.ts` → `useMarketLiveStream.ts` → `marketStoreSoa.ts` y `snapshotPublication.ts`. Preservar orden, revisiones, resync por snapshot, backpressure, scopes y ciclo de visibilidad.
- Publicar como máximo una vez por `requestAnimationFrame`. Usar suscripciones selectivas. Mantener orden para tape, barras finales y eliminaciones aunque el precio solo pinte el último estado del cuadro.
- Reutilizar `VirtualizedOptionChainTable` y `VirtualizedRows`. Conservar identidad de fila, anclaje, foco y encabezados. Medir el beneficio de memoizar.
- Agrupar lecturas DOM antes de escrituras. Mantener instancias de chart al cambiar overlays. Actualizar series incrementalmente. Reconstruir geometría solo cuando cambia su estructura.
- Medir FPS, tiempos por cuadro, LoAF, p95 al publicar y al estimar el paint, heap y asignaciones GPU estimadas. Usar fixtures fuera de producción y ejecución sin feeds.
