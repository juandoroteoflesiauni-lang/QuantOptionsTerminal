# Auditoría del AVWAP institucional y del oráculo de 56 símbolos

27 de noviembre de 2026. La confluencia del snapshot evalúa la cercanía al centro AVWAP. En la copia de trabajo, el mismo snapshot publica bandas híbridas por ancla, pero su cálculo global de reversión omite esas bandas. En el estudio histórico, ninguna de las 14 familias superó el criterio de promoción a Tier 1.

## Agregación de niveles y ATR inválido

El núcleo mide la distancia entre cada nivel y el **AVWAP**, en unidades de ATR14. Con precios y ATR positivos y finitos, el kernel es `K = exp(-0.5 × ((AVWAP − nivel) / (0.35 × ATR14))²)`. Un nivel ausente, no finito o no positivo aporta cero. Un ATR igual a cero, negativo o no finito invalida el cálculo incluso si el nivel coincide exactamente con el AVWAP. La misma guarda se aplica a un AVWAP inválido. [Núcleo TypeScript](../../src/core/avwap/confluence.ts)

| Componente | Agregación efectiva |
| --- | --- |
| Paredes de rebote | Para LONG con kernel put positivo, `max(Kput, 0.85 × Kcall)`. Para SHORT con kernel call positivo, `max(Kcall, 0.85 × Kput)`. En los demás casos, `max(Kcall, Kput)`. El núcleo usa LONG si se omite la polaridad. |
| Perfil de rebote | Máximo de POC, VAH, VAL y todos los HVN. Repetir un nivel deja igual el puntaje. |
| Rebote base | Media ponderada por 0.40 de paredes, 0.35 de perfil y 0.25 de absorción CVD. El término CVD se incluye si es finito y se limita a [0, 1]. |
| Ruptura base | Media ponderada por 0.35 de Zero Gamma, 0.25 del máximo LVN, 0.25 de RVOL y 0.15 de alineación CVD. Los dos últimos términos se incluyen si son finitos. RVOL se transforma en `clamp(z/3, 0, 1)` y la alineación se limita a [0, 1]. |

Cada media divide por la suma de los pesos incluidos. Los pesos espaciales permanecen en el denominador aunque falten sus niveles. Al faltar CVD de absorción, el denominador de rebote es 0.75. Al faltar RVOL y CVD direccional, el de ruptura es 0.60. Con ATR y AVWAP válidos y todos los niveles e indicadores opcionales ausentes, ambos puntajes dan cero. [Agregación y ponderaciones](../../src/core/avwap/confluence.ts)

El núcleo multiplica cada media por 100 y por su modificador de gamma, y limita el resultado a [0, 100]. Con `g = tanh(NetGEX / (0.01 × DollarVol20d))` finito y no negativo, los multiplicadores son `1 + 0.25g` para rebote (más 0.05 si g y contango son positivos) y `max(0.5, 1 − 0.25g)` para ruptura. Con g negativo son `max(0.35, 1 − 0.45|g|)` y `1 + 0.30|g|`. Un g no calculable deja ambos multiplicadores en 1. [Modificadores de régimen](../../src/core/avwap/confluence.ts)

| Salida con ATR14 igual a 0 o NaN | Comportamiento observado |
| --- | --- |
| Núcleo | Ambos puntajes, ocho kernels, ambos multiplicadores, g y su escala son NaN. Gamma queda UNKNOWN y el régimen de volatilidad se clasifica por separado con la IV de SPY. La reversión queda desactivada, sin niveles alineados ni alertas de gamma. Se conservan los flags de degradación recibidos. |
| Runtime / API | `getSnapshotContext` devuelve `null` antes de invocar al núcleo. Al construir el snapshot US, el servidor omite la propiedad `institutionalAvwapContext`. |

Fuentes del contrato de barra, tratamiento de valores no calculables y publicación del contexto. [AGENTS.md](../../AGENTS.md) · [SPEC.md](../../SPEC.md) · [Runtime institucional](../../src/server/avwap/institutionalAvwapRuntime.ts) · [Respuesta del servidor](../../src/server/marketRuntime.ts)

## Firma de getSnapshotContext y efecto de sigmaHybrid

| Versión inspeccionada | Firma pública |
| --- | --- |
| Commit de partida `cb5c700` | `getSnapshotContext(rawSymbol: string, timeframe: AvwapTimeframe = '1D'): AvwapConfluenceContext \| null` |
| Copia de trabajo auditada | `getSnapshotContext(rawSymbol: string, timeframe: AvwapTimeframe = '1D'): InstitutionalAvwapSnapshotDto \| null` |

Ambas versiones omiten `sigmaHybrid` en la llamada global a `computeConfluenceContext`. La copia de trabajo extiende el DTO con `anchors`, entre otros campos, y calcula `anchors[i].bands.sigmaHybrid` después de esa llamada. El exportador de opciones sí pasa `bands.sigmaHybrid` a la confluencia de cada ancla. Cuando ninguna ancla es elegible, el snapshot global usa spot como centro y polaridad NEUTRAL. El SHA-256 del runtime inspeccionado en disco fue `a6402822906e7e922df02f0d41d8d51205d6b8cafc77e267aeb4439d820ef3ba`. [Selección, snapshot y exportación](../../src/server/avwap/institutionalAvwapRuntime.ts)

La consecuencia afecta a `meanReversionContextActive`. Se requiere gamma positiva, contango positivo y distancia mínima de hasta 0.25 ATR a Call Wall, Put Wall, VAH o VAL. El núcleo siempre considera el centro. Con sigma finita y no negativa, también considera las bandas ±2σ y ±2.5σ. En el test con centro 100, ATR 2, call wall 104 y σ = 2, solo la banda +2σ toca la pared. Al suministrar σ, el indicador pasa de falso a verdadero y los dos puntajes conservan exactamente su valor. [Prueba del caso de banda y de los ATR inválidos](../../tests/avwapConfluenceAudit.test.ts)

El documento local `matematica_indicadores_graficos.md`, en Descargas, describe la fórmula del kernel en la línea 222 y la omisión de sigma en la 236. Ambas afirmaciones coinciden con las llamadas inspeccionadas. La copia consultada tiene SHA-256 `b26964c433cf41a0765e9fd77855d2d5834cb47e0e364bbdfb9d77ea6c4976c5`. La especificación raíz describe AVWAP, bandas y datos canónicos. El mandato empírico específico de estas 14 familias figura en la especificación de integración del oráculo. [SPEC.md](../../SPEC.md) · [Especificación de integración](../avwap_oracle/spec/PHASE2_INTEGRATION_SPEC.md)

## Qué se sorteó 2.000 veces

1. **Unidad observada.** Se evalúan anclas en barras RTH diarias. Un toque requiere cinco barras previas de separación favorable de al menos 0.75 ATR, contacto con la zona ±0.25 ATR y penetración adversa al cierre de hasta 0.50 ATR. Entre toques se exigen al menos tres barras. La entrada es la apertura siguiente. El AER es la excursión favorable máxima menos la adversa máxima hasta el horizonte, en unidades del ATR previo a la entrada y orientado según LONG/SHORT. Se promedian primero los toques de AER finito y horizonte maduro de cada ancla y después las anclas emparejadas, con igual peso por ancla. H5 es confirmatorio y H3 secundario. [Evaluación de toques](../avwap_oracle/src/avwap_oracle/oracle/touches.py) · [Estadístico por ancla](../avwap_oracle/src/avwap_oracle/oracle/permutation.py)
2. **Fechas de control.** Se forman conjuntos por ticker, año de la fecha de anclaje y cuartil de IV30 de SPY. El control se evalúa con la polaridad y el retardo de confirmación del ancla real. Su ventana usa los días de rueda restantes de esa ancla, agrupados como `max(10, 20 × round(barras_restantes / 20))`, con el redondeo de Python. La ventana queda limitada por el final de la serie. El código exige ATR válido y excluye el índice de cualquier ancla candidata del mismo ticker y sus dos vecinos inmediatos. Recorre índices desde 14 inclusive hasta `n − max(H + retardo + 6, 12)` exclusivo. Para el contraste AER exige al menos tres controles con AER finito. El bloque se define por esas variables y no contiene un campo de tamaño de gap de precio. [Construcción y filtrado de los conjuntos](../avwap_oracle/src/avwap_oracle/oracle/permutation.py)
3. **Régimen de volatilidad.** Los cortes 25/50/75 se estimaron con la muestra completa de IV positiva y finita de SPY. El reporte lo etiqueta `FULL_SAMPLE_RETROSPECTIVE_MATCH`. Si falta la IV de una rueda, el código toma la última anterior sin imponer antigüedad máxima. Si aún no existe una anterior, toma la primera disponible. El argumento para ajustar cortes solo con datos de entrenamiento existe, pero esta corrida no lo pasa. [Asignación de cuartiles](../avwap_oracle/src/avwap_oracle/oracle/permutation.py) · [Invocación efectiva](../avwap_oracle/src/avwap_oracle/run_oracle.py)
4. **Sorteo.** Para cada una de las 2.000 réplicas de una familia se sortea uniformemente, con reposición, un control del conjunto de cada ancla emparejada. La media de esos controles es una realización del nulo. El valor p unilateral incluye los empates y se calcula como `(1 + réplicas con media ≥ observada) / 2001`. Se usó PCG64 con semillas hijas por familia ordenada, semilla raíz 42 para H5 y 59 para H3, y ocho workers. Para los grupos por familia y polaridad, se suman 10.000 a la raíz del horizonte antes de derivar las semillas. [Monte Carlo](../avwap_oracle/src/avwap_oracle/oracle/permutation.py) · [Horizontes y semillas](../avwap_oracle/src/avwap_oracle/run_oracle.py)
5. **Inferencia múltiple.** Benjamini–Hochberg se aplica a 14 valores p por horizonte con α = 0.05. Romano–Wolf H5 usa otro remuestreo de 2.000 réplicas, semilla 43, con bootstrap estacionario sincronizado por fecha y bloques de longitud media de cinco ruedas. Usa la media diaria de AER de los toques por familia. Para Tier 1 se requieren al menos 30 toques H5 maduros, mejora frente al nulo, q ≤ 0.05, DSR ≥ 0.95, retorno medio positivo a 20 pb y resultado walk-forward positivo bajo los umbrales sellados. El valor Romano–Wolf se publica y también interviene en la evaluación de contaminación de los controles negativos. [Ajustes y criterios](../avwap_oracle/src/avwap_oracle/run_oracle.py) · [Configuración](../avwap_oracle/config/oracle_frozen_config.json)

## Cómo se eligieron los 56 símbolos

El manifiesto fija una **selección retrospectiva por nombre y cupos**, fechada el 24/11/2026. El cargador valida cantidad, unicidad y estratos. El repositorio permite reconstruir la lista exacta. La documentación no proporciona un padrón histórico de candidatos ni una regla cuantitativa que explique, para cada cupo, por qué entró ese nombre frente a otro. Los rótulos son los del estudio. [Manifiesto](../avwap_oracle/config/pilot_universe.json) · [Validación y nota metodológica](../avwap_oracle/src/avwap_oracle/universe.py)

| Estrato | n | Símbolos |
| --- | ---: | --- |
| US_ETF | 6 | SPY, QQQ, IWM, DIA, XLK, XLF |
| MEGA_CAP | 12 | AAPL, MSFT, NVDA, AMZN, GOOGL, META, TSLA, AVGO, AMD, NFLX, JPM, LLY |
| MID_HIGH_BETA_CATALYST | 15 | PLTR, CRWD, APP, COIN, MSTR, HOOD, UBER, ANET, PANW, SHOP, SNOW, DDOG, COST, CMG, VRT |
| US_ADR | 12 | TSM, ASML, NVO, MELI, NU, PBR, YPF, VIST, PAM, GGAL, BMA, BABA |
| DELISTED | 11 | TWTR, ATVI, VMW, SPLK, PXD, MRO, SIVB, FRC, HES, DFS, CERN |

Hay 44 instrumentos con `in_repo_universe=true`. BABA y los 11 deslistados completan el panel. Los deslistados llevan fecha de baja del proveedor, FIGI y CIK. Los 56 figuran en la corrida con barras RTH diarias. TWTR y CERN aportan historia, aunque su cobertura no alcanza para un fold walk-forward. El delta reportado de AER H5 al excluir los deslistados es +0.01673 ATR. Ese delta mide la sensibilidad dentro de esta muestra seleccionada. [Auditoría de ingesta](../avwap_oracle/reports/ingest_full56_audit.md) · [Reporte Full56, secciones 5 y 6](../avwap_oracle/reports/oracle_full56_report.md)

## Comprobación sobre los archivos locales

El reporte fue generado el 25/11/2026 a las 17:23 UTC. Recalculé los SHA-256 de los **731 archivos de entrada** registrados en su JSON. Coinciden los 731 y la huella compuesta `52334d198fca4985`. La configuración serializada por el oráculo coincide con `d4c5b4a15382941cbe3aa2d5ec2de0591b1159bab6df7e4e72d819ead496c936`. Los 28 valores p de H5 y H3 son compatibles con el denominador 2001 y recalculé los 28 valores q a partir de ellos. La comprobación usa los archivos y resultados conservados. Las réplicas Monte Carlo individuales no están en el JSON y esta auditoría no volvió a ejecutar el estudio completo. El ejecutor escribe la configuración con sus parámetros al correr, por lo que la coincidencia de huellas prueba identidad de contenido y deja abierta la verificación independiente de la fecha de preregistro. [Resultados de la corrida](../avwap_oracle/reports/oracle_full56_results.json) · [Comprobador reproducible](check_full56.py)

**Resultado H5.** Hubo ocho familias `REJECT_NO_EDGE`, dos con muestra insuficiente, tres controles negativos aprobados y una `TIER_2_CONTEXT_ONLY`. Para esa última, `CALENDAR_YTD`, la media por ancla fue 0.40945 ATR frente a 0.21974 del nulo. El valor p guardado equivale a 75 réplicas iguales o superiores de 2.000 (`76/2001 = 0.037981`), q BH = 0.53173, p Romano–Wolf = 0.52574 y DSR = 0.03199. El retorno medio H5 tras 20 pb fue −4.33 pb, pese a sus ocho folds con AER positivo. [Resultados por familia](../avwap_oracle/reports/oracle_full56_report.md)

El contraste de integridad, manifiesto y comparaciones múltiples se puede repetir desde la raíz del checkout con los datos locales.

```powershell
python research/empirical_audit/check_full56.py -v
```
