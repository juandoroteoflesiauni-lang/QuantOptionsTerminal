# Plan de captura L1 · SPY y QQQ

Estado: **propuesta pendiente de autorización**. No se abrió ninguna partición nueva ni se inició captura.

## Particiones y registros

Una partición inmutable por rueda NYSE, proveedor, símbolo y tipo de evento. Para cada sesión RTH hacen falta cuatro ramas de datos, `SPY/trade`, `SPY/quote`, `QQQ/trade` y `QQQ/quote`, y un manifiesto de sesión. La raíz prospectiva propuesta es `data/iqce_l1`.

```text
data/iqce_l1/raw_events/session=YYYY-MM-DD/provider=TRADIER_WS/
  symbol=SPY/kind=trade/part-000000.jsonl.gz
  symbol=SPY/kind=quote/part-000000.jsonl.gz
  symbol=QQQ/kind=trade/part-000000.jsonl.gz
  symbol=QQQ/kind=quote/part-000000.jsonl.gz
  manifest.json
```

Cubrir desde 09:30 ET hasta el cierre efectivo de la rueda, usualmente 16:00 ET. Conectar antes de la apertura para conservar la NBBO vigente al comienzo en el manifiesto. Identificar los mensajes tardíos durante el drenaje al cierre y preservar el timestamp real de recepción. Conservar el mensaje permitido por el proveedor, tiempo de mercado y de recepción, secuencia del proveedor si existe, secuencia local, tipo, precio, tamaño, condiciones y correcciones de trade, bid/ask y sus tamaños. Registrar huecos, reconexiones, primeras y últimas marcas, contadores de descartes, bytes, hashes y completitud. La secuencia local establece orden de recepción. No acredita que el proveedor entregó una cinta completa.

Para un futuro histórico, las unidades candidatas son los stocks SIP `trades_v1` y `quotes_v1` por rueda, filtrados a SPY/QQQ y con acceso explícito a cada fecha. Los límites de investigación se aplican al plan de archivos antes de abrirlos y dentro de la consulta al leerlos. La hora de procesamiento original solo existe en una captura propia. Un timestamp de SIP o del participante conserva su procedencia.

## Disco por sesión

Estimación de ingeniería para los dos símbolos combinados y 23.400 segundos RTH. Supuestos por fila: trade 300 bytes crudos y 100 gzip, quote 450 y 140. GB decimal. El margen del 25 % cubre archivos parciales, índices y variación del volumen. Las tasas y la compresión son escenarios de planificación, todavía sin medir.

| Escenario | Trades/s | Quotes/s | Eventos | Crudo | Gzip | Reserva en disco |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Bajo | 100 | 500 | 14.040.000 | 5,967 GB | 1,872 GB | 2,340 GB |
| Base | 250 | 2.000 | 52.650.000 | 22,815 GB | 7,137 GB | 8,921 GB |
| Alto | 500 | 5.000 | 128.700.000 | 56,160 GB | 17,550 GB | 21,938 GB |

Fórmula comprimida: `23.400 × (100 × trades/s + 140 × quotes/s)` bytes. Presupuesto inicial redondeado de **22 GB libres por sesión** si se retiene solo el gzip. Si también se materializa todo el crudo antes de comprimir, se necesitan ambos volúmenes y margen. Reestimar con contadores de un piloto autorizado y guardar su método en el manifiesto.

## Cambio mínimo y comando

El logger actual conserva un anillo pre-evento y persiste solo si el frame cae en una ventana activa. El stream principal de Tradier incluye SPY y QQQ. El checkout carece de un launcher de captura RTH completa y el payload normalizado del logger no expone todas las condiciones de trade como campos dedicados. El acceso a la forma cruda, secuencias y cobertura real de NBBO/trades se debe acreditar en el piloto. Si la fuente no entrega un campo, registrarlo como ausente y conservar esa limitación en la Fase 2. [Logger](../../../../src/server/microstructure/eventTriggeredLogger.ts) · [Stream](../../../../src/server/tradierStream.ts)

1. Agregar un modo explícito `rth-session`, con allowlist SPY/QQQ y reloj de sesión NYSE. Conservar el modo por ventanas como predeterminado. Reutilizar el adaptador Tradier existente con suscripción acotada a esos símbolos y mensajes trade/quote, sin levantar la terminal.
2. En modo sesión, escribir bloques comprimidos asíncronos de tamaño acotado y cerrar cada bloque de forma atómica. Separar fecha de mercado, recepción y tipo. Evitar el gzip síncrono por mensaje y una tabla de deduplicación que crezca toda la rueda. Reusar persistencia de errores y `flush`; registrar huecos de reconexión y marcar la sesión incompleta ante pérdida o fallo de escritura.
3. Hacer que el lector de investigación reciba un manifiesto permitido y aplique el corte temporal antes de enumerar o descomprimir particiones. Conservar pruebas del modo por ventanas y agregar pruebas de reloj, cierre anticipado, backpressure y desconexión sin sockets reales.

Comando exacto **propuesto para el launcher a implementar tras la autorización**. El archivo `tools/capture_iqce_l1.ts` todavía no existe. No se ejecutó el comando ni se verificó una conexión. Requiere los permisos del feed Tradier ya configurados, sin pasar credenciales por argumentos.

```powershell
node .\node_modules\vite-node\vite-node.mjs --script .\tools\capture_iqce_l1.ts --provider tradier --symbols SPY,QQQ --mode rth-session --session next --output .\data\iqce_l1 --min-free-gb 22
```

`--session next` resuelve la próxima rueda con el calendario NYSE y falla si ya no puede cubrirla desde la apertura. El comando contempla solo datos de mercado y finaliza después del cierre y drenaje.
