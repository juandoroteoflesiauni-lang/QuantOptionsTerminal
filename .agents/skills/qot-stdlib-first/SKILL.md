---
name: qot-stdlib-first
description: Build the independent standard-library oracle and reproducible fixtures for a QOT numerical research piece before vectorizing it in NumPy or running OOS.
---

# QOT — Referencia stdlib primero

Aplicá esta secuencia cuando una pieza de investigación de QOT incorpora matemática que se implementará en NumPy.

1. Definí el dominio, las unidades y el significado de cada salida faltante. Escribí primero una implementación explícita y pura en `tools/*_ref.py` con la biblioteca estándar. Usá una formulación independiente de la versión vectorizada. Incluí cero, `NaN`, `±inf`, empates y umbrales exactos con sus vecinos representables cuando apliquen.
2. Generá el fixture acordado en `fixtures/`. Usá una codificación documentada para faltantes y errores, `allow_nan=False`, orden estable y UTF-8 con `newline="\n"`. Corré dos veces el generador y comprobá que el SHA-256 sea idéntico.
3. Implementá después la versión NumPy en Float64. Compará los resultados finitos con la referencia pura con error absoluto `<= 1e-12` y con el fixture con `<= 1e-9`. Compará máscaras de faltantes, excepciones y decisiones discretas exactamente. Bloqueá la corrida OOS hasta que pasen la paridad y la reproducibilidad.
