# v2-2 Bundle-Shot — especificación matemática congelada

El modelo promovido es `Pool_C_C_ORATS_FULL_CLEAN`, con conos `GAUSS` y primer paso de barrera `BGK_ZERO` evaluado a cierre. El commit de referencia es `46e66d2dabccfa7ed3f880ede7a4babdaaeb443f`. Los sellos del manifiesto y del reporte canónico están en ambos grupos de snapshots y en el contrato DTO.

## Ajustes y causalidad

- H ∈ {2, 5}. Ajuste con `fit_qlike_exp_ridge` sobre `US_FULL` y ridge 0,01, siguiendo `bundle_shot_holdout.walk_forward`, `oos_validation.purged_train` y `orats_oos_validation._pool_train`. El promedio objetivo es RV total diaria de las próximas H sesiones causales. Se usan sólo filas intradía admitidas por el panel congelado, y labels resueltos como máximo en la fecha de calibración.
- Para el arranque del `2026-05-28`, los labels y el historial de nivel terminan el `2026-05-27` al cierre (`1779912000` UTC s). Los coeficientes obtenidos de los catálogos exploratorios se verifican en Python sobre las 21 sesiones del primer bloque, incluyendo las máscaras de faltantes.
- La calibración de producción usa los catálogos sellados aprobados hasta el cierre del `2026-11-24` (`1795554000` UTC s). Los índices de label, fechas de fuente, fechas efectivas y segundos UTC se limitan antes del ajuste. No se vuelve a evaluar la compuerta del holdout.
- El nivel de cada símbolo es la media de `ln(RV total)` de las observaciones finitas positivas estrictamente anteriores al refit. Se requieren al menos 22. El llamador conserva ese nivel durante el bloque que corresponda.
- ORATS se alinea a la apertura de la siguiente sesión NYSE. El contrato de entrada requiere los datos efectivos a esa sesión. Se aplican los límites `0 < IV <= 1e6` y `abs(campoResumen) <= 1e6` antes de los logaritmos o `asinh`.

## Vector de 13 columnas

El constructor intradía recibe una fila por sesión NYSE, preserva huecos con NaN y evalúa la última fila. Se usan las siguientes definiciones. T es RV total diaria positiva, I es RV intradía, N es retorno overnight al cuadrado, R es el log-retorno close-to-close ajustado causalmente por splits, y S− y S+ son las semivarianzas negativas y positivas de los retornos de cinco minutos. Las ventanas de 5 y 22 sesiones incluyen el origen y requieren todas sus observaciones finitas. Las divisiones requieren denominadores finitos positivos.

| Índice | Columna |
|---:|---|
| 0 | ln(T) |
| 1 | ln(media5(T)) |
| 2 | ln(media22(T)) |
| 3 | (S− − S+) / I |
| 4 | (media5(S−) − media5(S+)) / media5(I) |
| 5 | N / T |
| 6 | media5(N) / media5(T) |
| 7 | min(R, 0) / sqrt(T) |
| 8 | min(suma5(R), 0) / sqrt(suma5(T)) |
| 9 | 2 ln(ORATS IV ex-earnings 20d decimal) − ln(252) |
| 10 | asinh(contango) |
| 11 | asinh(r_slp_30) |
| 12 | asinh(skewing) |

La varianza total diaria, el retorno y las semivarianzas de entrada respetan la admisibilidad de la sesión. BV y jump no entran al vector. La falta de alguna semivarianza invalida las columnas que la necesitan.

## Predicción y unidades

Se resta el nivel logarítmico del símbolo a las columnas 0, 1, 2 y 9. El intercepto y las 13 pendientes operan sobre las columnas estandarizadas por la media y dispersión del ajuste. Una columna de dispersión cero tiene exposición estandarizada cero. Entonces η = β₀ + Σ βⱼzⱼ. Se calcula primero `exp(η)`, luego se multiplica por `exp(nivel)`. Ambos pronósticos, el normalizado y el reescalado, deben ser finitos y positivos. Varianza de horizonte = H × varianza diaria. Sigma de horizonte = sqrt(varianza de horizonte). Volatilidad anualizada = sqrt(252 × varianza diaria).

El cuantil GAUSS de log-retorno es σH × Φ⁻¹(p), y el nivel de precio es spot × exp(cuantil). Para cada α, VaR de cola inferior y de cola derecha reflejada es σH × Φ⁻¹(α). El ES en ambas coordenadas de cola inferior es −σH × φ(Φ⁻¹(α)) / α. El precio y sigma deben ser positivos y finitos.

BGK_ZERO EOD usa b = abs(ln(barrera/spot)) y erfc((b/σH + 0,5825971579390107/sqrt(pasos))/sqrt(2)). Es una probabilidad unilateral de tocar la barrera a cierre. Spot, barrera, distancia y sigma son positivos finitos, y el número de pasos es finito y ≥ 1. Una barrera igual al spot es un input faltante para esta fórmula.

VRP v2 usa sólo primas finitas de sesiones estrictamente anteriores al origen. Calcula cuartiles R-7 y z-score poblacional con escalamiento por una potencia de dos. Requiere 40 primas previas por defecto. Una prima y un contango ambos estrictamente negativos producen `STRESS_INVERTED`. Fuera de ese caso, una prima menor a p25 produce `COMPRESSED_VRP`, una mayor a p75 `ELEVATED_VRP`, y los empates y el interior producen `NEUTRAL_VRP`. Una prima o contango actual inválido produce `UNAVAILABLE`.

El DTO expresa `value` en varianza diaria y `uncertainty_band` como el intervalo GAUSS [p05, p95] en unidades de precio del spot. Incluye los siete cuantiles con log-retorno y precio, la probabilidad BGK y el régimen VRP. Los timestamps son segundos UTC enteros y los valores no finitos se convierten a null en esta frontera. El instante debe ser mayor o igual al cierre de calibración del snapshot. El llamador decide vigencia y calidad.

## Reproducción

`tools/v2_2_promoted_ts_ref.py` usa sólo stdlib en el modo normal y recomputa las expectativas con los insumos de calibración del fixture. `--check` verifica ambos fixtures y los snapshots sin escribir. `--export-snapshots` vuelve a materializar el TypeScript determinista. El modo explícito con `--exploratory-root` y `--sealed-root` requiere los cuatro catálogos aprobados por SHA-256 y dependencias de investigación. Los casos reales corresponden al primer origen del bloque y al pool `US_FULL`, incluidos SPY y QQQ cuando son elegibles. La tolerancia absoluta TS–Python es 1e-9, y 1e-14 para los casos de ndtri y erfc probados.

En Windows con autocrlf, los sellos corresponden a los blobs LF de Git. Para obtener copias LF en un checkout CRLF, leé el blob con git show desde un proceso que preserve bytes. El generador recupera ambos sellos directamente del commit de referencia al calibrar y el modo normal vuelve a emitir los fixtures en LF.
