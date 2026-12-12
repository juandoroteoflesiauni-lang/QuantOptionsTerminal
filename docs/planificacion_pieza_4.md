# Planificación · Pieza 4

## Uso

En Opciones, **Planificación** reúne el mapa, la comparación de estrategias y el editor. En escritorio el panel derecho ocupa cerca de un tercio del espacio y se puede plegar. En pantallas chicas el botón **Propuestas y patas** abre el panel debajo del mapa.

1. Elegí el activo y el vencimiento. Indicá un objetivo con el puntero o escribí el precio. También podés marcar un rango o un movimiento en ambas direcciones.
2. **Al vencimiento** conserva la fecha final. **Antes** permite desplazar el objetivo en fecha y precio. La cruz indica la posición del puntero y el pin representa el día y el precio redondeados. Mover el mouse sin pulsar deja el objetivo en su sitio.
3. Ajustá el capital en unidades enteras de la moneda indicada. Si el importe es inválido, el panel suspende las propuestas hasta corregirlo. Cambiar el presupuesto actualiza el ranking y conserva la estructura ya cargada.
4. Elegí una propuesta o agregá patas. La posición del editor determina el resultado que muestra el mapa. Si hay cambios manuales, **Reemplazar patas** aplica la propuesta y **Conservar** mantiene el borrador. El ticket se abre únicamente desde una acción explícita de operar.
5. Los borradores se mantienen en memoria durante la sesión de la aplicación y se aíslan por mercado, símbolo y vencimiento. Recargar la página los descarta.

## Correspondencia con el inventario

| Origen | Ubicación y comprobación |
| --- | --- |
| Mapa | La cabecera conserva los tres modos de objetivo, horizonte, zoom y reinicio. El gráfico conserva historial, cono, distribución, zonas, equilibrio, probabilidades y ficha bajo el puntero. La propuesta seleccionada tiene desglose y acceso a la cadena. |
| Estrategias | **Propuestas** permite comparar por capital, probabilidad y resultado. **Comparación por familia y objetivo** conserva familias, sesgo, optimizador, ponderación, límite de pérdida, tarjetas, inspector, tabla, costos, liquidez y simulador de hipótesis. |
| Armado a mano | **Editor de patas** conserva plantillas, compra/venta, call, put, subyacente, cantidad, base, vencimiento, prima, VI, bruto, neto, precio de mercado, teórico, diferencia y baja. Se puede incorporar una estructura de Spreads o sumar una pata desde Cadena completa, respetando el vencimiento de su fila. |
| Análisis del editor | Tras agregar patas se despliegan resultados al vencimiento, simulación de precio, plazo, volatilidad y tasa, curva de resultados, interés abierto, escenarios de estrés, griegas por componente y cobertura. El ticket simulado recibe una unidad de la estructura completa. |

## Cómo interpretar los resultados

- Las propuestas se ordenan con la volatilidad implícita ATM del mapa. La posición usa la volatilidad de las patas y, si solo hay acciones, la ATM. Por eso sus probabilidades pueden diferir. El cálculo parte del precio de mercado aunque el objetivo sea otro. La referencia histórica se identifica por separado.
- Con un vencimiento común se evalúan el extremo en cero, los precios de ejercicio y la pendiente de la cola. Antes del vencimiento o cuando quedan patas con valor temporal, el resultado se estima en una grilla de precios. Las pérdidas estimadas pueden superar el presupuesto y no constituyen límites garantizados.
- Los contratos mantienen el multiplicador del motor de Opciones y las acciones se cuentan por unidad. Las comisiones de construcción están incluidas en el flujo neto. El ticket simulado calcula sus propios cargos sobre el bruto.
- El mapa requiere cotización, plazo positivo, cadena con bases suficientes y VI. Los faltantes se presentan como `—` o se explican en la vista. La carga del mapa sigue siendo diferida.

## Comprobaciones offline

Los generadores `tools/gen_planning_*.py` crean referencias independientes en `fixtures/`. Las pruebas de Vitest comprueban coordenadas, fechas, lotes, escenarios, borradores, presupuestos y cobertura. `tools/check_planning_playwright.mjs` usa la compilación de `web/dist`, respuestas locales y Chromium sin conexión. Comprueba GGAL y SPY con cobertura completa, parcial o ausente, la navegación, el editor y los traspasos sin enviar órdenes. Las capturas de validación usan exclusivamente los datos de prueba.
