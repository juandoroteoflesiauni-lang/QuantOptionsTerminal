---
name: qot-ui-design-system
description: Diseña y revisa el sistema visual y el layout chart-first de QuantOptionsTerminal. Usar para jerarquía de datos, tokens CSS, estados visuales y accesibilidad de la terminal.
---

# Sistema visual de QOT

Usar [el blueprint](../../../docs/ui_redesign_blueprint.md#sistema-visual) como referencia de los tokens propuestos hasta su aprobación. Mantener una fuente CSS y consumirla en Tailwind, Canvas y Lightweight Charts.

- Dar prioridad al símbolo y a la vela. La franja superior comunica sesión, régimen, salud y restricciones. La columna derecha sigue contexto, estructura y riesgo. El panel inferior aloja ejecución y cadena.
- Aplicar `font-variant-numeric: tabular-nums` a toda cifra, también en tablas, tooltips y ejes. Usar monoespaciado para cifras, símbolos y códigos. Alinear cifras y reservar espacio para el signo.
- Distinguir dirección de precio, signo Gamma, VRP, riesgo, alerta y validez por tokens semánticos. Gamma+ describe exposición de cobertura. Acompañar el color de texto, icono accesible o trazo diferenciado.
- Mostrar `—` para una métrica inválida o ausente. Mostrar `STALE` con causa, fuente y hora. Separar la evidencia vencida de indicadores operativos y niveles activos. Conservar el cero finito.
- Probar contraste, foco, zoom y desbordes en 1280×800, 1440×900 y 1920×1080. La ayuda contextual se abre con foco además de hover.
