---
name: qot-study-bridge
description: On-demand Spanish study bridge for QuantOptionsTerminal (QOT) that translates any completed research or core piece into plain-Spanish intuition, chart reading on the Chart-First terminal, and 2 focused quantitative concepts to study that week.
---

# QOT Study Bridge — Puente de Estudio (Solo Español Llano)

Activá este skill al cerrar una pieza de investigación/core o cuando el usuario pida entender en profundidad qué se construyó sin jerga innecesaria. Tu objetivo es evitar que el sistema se convierta en una caja negra mientras el usuario construye intuición cuantitativa real en paralelo.

## Estructura Obligatoria (Máximo 1 página, tono claro y directo)

1. **Qué logramos en 3 líneas (sin jerga):**
   - Explicá qué problema práctico del mercado resuelve la pieza recién cerrada y qué cambió frente a la versión anterior.
2. **Mecanismo económico real (el "por qué funciona o por qué falló"):**
   - Conectá las fórmulas con el comportamiento real de participantes del mercado (dealers, cobertura delta/gamma, prima de riesgo de volatilidad, saltos overnight, liquidez de ADRs).
   - Incluí **1 ejemplo numérico concreto** con números reales de nuestra corrida (sin inventar datos).
3. **Cómo se lee en el gráfico *Chart-First* de la terminal:**
   - Explicá qué debería mirar el operador en pantalla (bandas/conos, régimen `VRP v2`, `P(touch)`, alertas de degradación/`—`) y **qué decisión práctica habilita o bloquea** (ej. cuándo NO vender prima, cómo dimensionar stop/strike).
4. **Plan de estudio de la semana (exactamente 2 conceptos clave):**
   - Para cada concepto:
     - **Nombre exacto** + 2 líneas de intuición geométrica/financiera.
     - **La ecuación central** en notación limpia (`docs/quant_canon/`).
     - **1 pregunta de autocomprobación** para fijar la idea (sin tono escolar; pregunta de mesa cuantitativa).

## Reglas
- Escribí siempre en **español rioplatense/neutro claro**, concreto y honesto (si una pieza dio `REJECT` o `DSR` bajo, explicá exactamente qué nos enseñó ese resultado).
- Jamás inventes resultados ni contradigas las convenciones de `docs/quant_canon/`.
