# Ventanas reservadas

| Ventana | Estado |
| --- | --- |
| Repositorio · 2026-05-28 a 2026-11-24 | Sellada. El corte original permanece vigente. |
| Fase 1 revisada · 2025-12-01 a 2026-05-31 | Bloqueada para nuevas corridas. La exploración previa `41ab561` ya usó sus fechas hasta 2026-05-27. Una reevaluación en esas fechas debe declararse previamente observada. |

La nueva exploración exige los predicados `trade_date < DATE '2025-12-01'` y `effective_at_utc_s < 1764565200` dentro de la consulta, una guardia de salida y el mismo control en todos los consumidores de derivados. Esta entrega documenta el corte. El adaptador anterior sigue con su límite anterior y queda fuera de uso para nuevas corridas hasta implementar el nuevo. No se volvió a abrir ninguna partición.
