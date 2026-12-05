# IQCE · Backtest estructural exploratorio

Este paquete ejecuta el tramo de investigación estructural previo al holdout. Conserva los datos crudos externos en modo lectura y genera eventos a partir de barras cerradas SPY/QQQ. Las decisiones y las etiquetas de barrera son TypeScript. El ajuste de los modelos y los informes exploratorios se ejecutan en Python. Semilla 13579.

## Entorno

Python 3.12 y Node 24. Desde la raíz del checkout:

```powershell
npm ci --offline --no-audit --no-fund
python -m venv research/intraday_confluence/backtest/.venv
research/intraday_confluence/backtest/.venv/Scripts/python.exe -m pip install -r research/intraday_confluence/backtest/requirements.txt
```

El comando siguiente regenera auditoría, eventos, etiquetas, comparaciones, calibración y exportes derivados. El directorio indicado debe contener las particiones `raw/massive_1m/{SPY,QQQ}/YYYY.parquet`.

```powershell
research/intraday_confluence/backtest/.venv/Scripts/python.exe research/intraday_confluence/backtest/reproduce.py --data-root C:/dev/QuantOptionsTerminal/research/avwap_oracle/data
```

`--replay-only` genera auditoría y eventos. `--reuse-replay` utiliza los eventos que ya produjo el mismo código. Los informes agregados se guardan en `reports/` y los derivados regenerables en `data/`. Las etiquetas maduran separadas de las decisiones en el formato de intercambio. Véase [replay_schema.md](reports/replay_schema.md).

Pruebas puras:

```powershell
npm test -- tests/iqceMinuteBarriers.test.ts tests/iqceStructuralReplay.test.ts
```

Las conclusiones se limitan a la señal predictiva direccional de la fase estructural. Los resultados L1, de fills, de cartera, por setup de segundos y del holdout están pendientes de sus entradas y condiciones de evaluación.
Se verificó el cálculo TypeScript de probabilidades con un fixture independiente SciPy. El fixture de inferencia contiene parámetros de prueba. La exportación de pesos de producción por fold queda pendiente.
