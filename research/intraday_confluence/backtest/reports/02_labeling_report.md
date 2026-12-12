# Etiquetado estructural. Orden indeterminado y ventanas incompletas quedan censurados.

| Símbolo | Min | Estado | Etiqueta | N |
| --- | --- | --- | --- | --- |
| QQQ | 15 | DOUBLE_TOUCH | — | 162 |
| QQQ | 15 | INCOMPLETE | — | 2398 |
| QQQ | 15 | RESOLVED | -1 | 29293 |
| QQQ | 15 | RESOLVED | 0 | 6414 |
| QQQ | 15 | RESOLVED | 1 | 28859 |
| QQQ | 3 | DOUBLE_TOUCH | — | 125 |
| QQQ | 3 | INCOMPLETE | — | 455 |
| QQQ | 3 | RESOLVED | -1 | 14009 |
| QQQ | 3 | RESOLVED | 0 | 39564 |
| QQQ | 3 | RESOLVED | 1 | 12973 |
| QQQ | 5 | DOUBLE_TOUCH | — | 144 |
| QQQ | 5 | INCOMPLETE | — | 777 |
| QQQ | 5 | RESOLVED | -1 | 20053 |
| QQQ | 5 | RESOLVED | 0 | 27021 |
| QQQ | 5 | RESOLVED | 1 | 19131 |
| SPY | 15 | DOUBLE_TOUCH | — | 159 |
| SPY | 15 | INCOMPLETE | — | 2833 |
| SPY | 15 | RESOLVED | -1 | 30674 |
| SPY | 15 | RESOLVED | 0 | 6970 |
| SPY | 15 | RESOLVED | 1 | 30905 |
| SPY | 3 | DOUBLE_TOUCH | — | 114 |
| SPY | 3 | INCOMPLETE | — | 580 |
| SPY | 3 | RESOLVED | -1 | 14778 |
| SPY | 3 | RESOLVED | 0 | 41956 |
| SPY | 3 | RESOLVED | 1 | 14113 |
| SPY | 5 | DOUBLE_TOUCH | — | 142 |
| SPY | 5 | INCOMPLETE | — | 974 |
| SPY | 5 | RESOLVED | -1 | 21106 |
| SPY | 5 | RESOLVED | 0 | 28666 |
| SPY | 5 | RESOLVED | 1 | 20653 |

## Excursiones medias de etiquetas resolubles

| Símbolo | Min | MFE USD | MAE USD |
| --- | ---: | ---: | ---: |
| QQQ | 3 | 0.27655 | -0.28503 |
| QQQ | 5 | 0.35904 | -0.36774 |
| QQQ | 15 | 0.62068 | -0.63119 |
| SPY | 3 | 0.24190 | -0.25077 |
| SPY | 5 | 0.31467 | -0.32335 |
| SPY | 15 | 0.54452 | -0.55271 |

## Protocolo 1m para la siguiente corrida · pendiente de revisión

Esta sección registra las reglas futuras. Las tablas ya publicadas corresponden al etiquetado direccional de la corrida anterior.

| Setup | Secuencia observable |
| --- | --- |
| Rebote | Cierre anterior sobre el borde superior y barra de contacto que toca o entra en la banda. Una barra posterior confirma al cerrar por encima del borde superior. |
| Rechazo | Cierre anterior bajo el borde inferior y barra de contacto que toca o entra en la banda. Una barra posterior confirma al cerrar por debajo del borde inferior. |
| Ruptura con continuación | Primer cierre por fuera de un borde. La barra inmediatamente siguiente confirma cuando vuelve a cerrar fuera por el mismo lado y su distancia al borde alcanza el umbral de aceptación, elegido en train dentro de 0,10–0,20 σ. El cierre, no la mecha, define reingreso. |
| Ruptura fallida | Primer cierre fuera de la banda. Confirma el primer cierre dentro de la banda en las siguientes N barras consecutivas. N se elige y congela en train. Una ventana con faltantes queda indeterminada. |

Se congela la versión de zona al contacto o cruce. Se usa resolución al cierre de 1m, sin inferir orden intrabar. La dirección es alcista para rebote, bajista para rechazo, la del cruce para continuación y contraria al cruce para la fallida. La apertura de la barra inmediatamente posterior a la confirmación es el precio bruto de entrada. Si está ausente o fuera de RTH, registrar sin fill. Los horizontes comienzan en esa apertura. Ligero cambio de zona posterior, cierre confirmatorio o apertura posterior a la barra de entrada no reescriben la decisión original.

Para continuación, la aceptación se mide a partir del borde de la zona congelada y se convierte a precio con spot y σ disponibles al cierre del cruce. Para las barreras de resultado se congela σ al cierre de la confirmación y se escala por la apertura de entrada. Si un mismo cruce ya dio una continuación y luego reingresa, mantener los dos eventos en sus tiempos reales y aplicar la política de una posición por símbolo en la simulación operativa. La continuación emitida no se reclasifica después. El informe definitivo incluirá la configuración elegida en train y los conteos por secuencia.

Para una banda de ancho positivo, el contacto exige intersección con su interior. Si la banda se reduce a un único precio se registra el toque de ese precio. Un cierre exterior es estrictamente mayor que el borde superior o estrictamente menor que el inferior. En una ruptura fallida, cerrar sobre cualquiera de los bordes cuenta como cierre dentro de la banda. Rebote y rechazo pueden confirmar hasta la invalidación de la zona o el cierre de rueda, lo que ocurra primero; se requiere observar la secuencia sin saltos de minutos RTH en el episodio.
