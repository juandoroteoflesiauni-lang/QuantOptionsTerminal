---
name: qot-dataviz-3d-motion
description: Diseña velas y niveles financieros, superficies de IV o exposiciones en 3D y transiciones discretas para QuantOptionsTerminal.
---

# Visualización y movimiento

Usar [el diseño de gráficos](../../../docs/ui_redesign_blueprint.md#gráfico-y-superficies). Mantener Lightweight Charts para velas, anclajes y escalas sincronizadas. Priorizar spot, escala de precio y niveles seleccionados. Identificar unidad, fecha y alcance.

- La superficie de IV usa strike × DTE × IV anualizada. GEX y Charm tienen vistas independientes con sus unidades y convención de signo. Conservar huecos y rotular qué observaciones provienen de un modelo.
- Cargar 3D bajo demanda. Reutilizar geometría, limitar DPR y puntos, renderizar al interactuar o cambiar datos y liberar recursos al salir. Ofrecer cuadrícula 2D con los mismos datos y navegación por teclado.
- Usar `opacity` y `transform` de 120–220 ms para acciones y cambios relevantes. Aplicar el cambio en un cuadro con `prefers-reduced-motion: reduce`. Mantener cifras, vista y cursor estables durante la animación.
- Verificar valores no finitos, cobertura parcial, cambios de símbolo y vencimiento, selección sincronizada, pérdida de contexto, zoom y contraste. Medir el gráfico 2D al abrir y cerrar 3D.
