# Detalle de acción · Pieza 3

## Uso

Al entrar desde el monitor, el buscador o la navegación, el gráfico ocupa todo el ancho y el alto de la ventana. El menú de navegación (`[`), el buscador (`Ctrl+K`), las herramientas y las placas se superponen al gráfico. `Esc` permite cerrar la vista superpuesta. El botón de pantalla completa solicita al navegador ocultar también sus controles.

El encabezado reúne símbolo, moneda, precio, variación y hora de la observación en Nueva York. El selector de intervalo y **Herramientas** permiten cambiar el período y las capas. La leyenda identifica cada media por nombre, período y color de línea.

## Lecturas y cobertura

Cada indicador abre una ficha con significado, fuente, unidad, hora ET y limitaciones. La interfaz distingue carga, dato parcial, dato vencido y falta de cobertura. Cuando falta una medición, se muestra `—`.

| Indicador | Interpretación |
| --- | --- |
| Sesgo de mercado | Dirección y cobertura según el análisis de señales disponible. |
| Contexto institucional | Lectura disponible para el instrumento y su mercado. |
| Prima de volatilidad | Diferencia entre IV y la referencia de RV, en puntos porcentuales. |
| Exposición gamma | Signo de la exposición gamma neta de los contratos incluidos. |
| Control de riesgo operativo | Evaluación previa de BYMA y motivos que limitan su alcance. |
| Estado de cotización | Modalidad de la fuente del precio observado. |

El precio, la variación y la hora pertenecen a la misma observación. Entre cotización y flujo se prioriza la observación válida más reciente. Si solo hay barras, se identifica el último cierre y el origen de la hora. Los símbolos homónimos de BYMA y EE. UU. mantienen sus claves de mercado.

## Volatilidad en EE. UU.

Al abrir un instrumento estadounidense confirmado en el universo de opciones, Detalle solicita `/api/us/vol-surface`. Comparte con Volatilidad la caché de diez minutos, descontando la antigüedad informada por el servidor. Agrupa solicitudes del mismo símbolo y limita la carga automática a un símbolo por vez. Un cambio de activo cancela la espera anterior y respeta las consultas manuales que sigan activas.

Una vez recibida la superficie, Detalle vuelve a leer `/api/snapshot` con `prefetch=0` para obtener el contexto actualizado. Este endpoint sigue sin iniciar consultas a ORATS. Una captura fallida permite reintentar la lectura aunque siga vigente la superficie. El indicador explica cuándo la prima sigue sin poder calcularse.

## Propuesta separada para el riesgo operativo de EE. UU.

Antes de habilitar una lectura estadounidense habría que verificar qué instrumentos y sesiones tienen puntas consolidadas (NBBO), hora de observación, tamaños y profundidad suficientes. Definir por separado la política ante cotizaciones vencidas, mercados cruzados, interrupciones y profundidad insuficiente. Validar la cobertura por activo y sesión con referencias independientes antes de aprobar umbrales. En esta pieza el control de EE. UU. indica **Sin cobertura** y explica el alcance del control BYMA.

## Validación offline

- Los generadores Python de `tools/` producen las referencias de cotización, leyenda, indicadores y carga de volatilidad en `fixtures/`.
- En `check_chart_first_playwright.mjs`, el área esperada para Detalle pasó de descontar las barras y la navegación a exigir el ancho y el alto completos en cada ingreso. Las comprobaciones del reloj global y los errores de conexión se realizan en Inicio.
- `check_immersive_detail_playwright.mjs` verifica las placas, la identidad del gráfico, la navegación, los colores, los cambios de tema, la pantalla completa y la carga por mercado con respuestas locales. La prueba simula las respuestas de los proveedores y no valida su disponibilidad real.
