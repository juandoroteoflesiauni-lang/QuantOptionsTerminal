# Calendario de 0DTE · revisión de fuentes

**No evaluable por rueda.** El corte requiere un directorio histórico de series SPY/QQQ efectivamente listadas y activas al momento de la decisión, con su vencimiento y tratamiento de feriados. No encontré esa cobertura completa en el repositorio ni en las fuentes públicas de bolsa verificadas para este pre-registro.

- Cboe y Nasdaq documentan el despliegue de vencimientos de martes y jueves en noviembre de 2022. Esos avisos dan evidencia puntual de cambios de oferta. Un aviso regulatorio no acredita todas las series efectivamente listadas en cada rueda. [Aviso actualizado de Cboe](https://cdn.cboe.com/resources/product_update/2022/Update-Cboe-Options-to-List-SPY-and-QQQ-Tuesday-and-Thursday-Expiring-Weekly-Options.pdf) · [Nasdaq Trader Alert 2022-40](https://www.nasdaqtrader.com/MicroNews.aspx?id=OTA2022-40)
- `Available Weeklys` de Cboe describe la oferta vigente. El reporte semanal de OCC aplica al siguiente vencimiento elegible. Ninguno proporciona por sí solo el histórico diario requerido. [Cboe Available Weeklys](https://www.cboe.com/available_weeklys/) · [OCC Weekly and Quarterly Options](https://www.theocc.com/market-data/market-data-reports/series-and-trading-data/weekly-and-quarterly-options)

La regla futura será `true` cuando una serie del símbolo acreditada como activa tenga vencimiento en la fecha ET de la rueda. `false` requiere cobertura verificable de todas las series para esa fecha. Un día sin verificación queda indeterminado. La etiqueta no entra en el modelo ni se genera por día de semana.

OCC también describe un archivo diario de productos y series con altas/bajas y vencimientos mediante su servicio de datos. Es una fuente candidata si ya se dispone de un archivo histórico autorizado para todo el intervalo; la ficha y los ejemplos públicos no acreditan esa cobertura. [OCC Data Sales](https://www.theocc.com/market-data/market-data-reports/other-market-data-info/data-sales)
