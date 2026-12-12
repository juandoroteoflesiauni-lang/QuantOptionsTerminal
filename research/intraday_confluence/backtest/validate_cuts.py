"""Report observational OOS slices and verify publication on censored outcomes."""
from collections import OrderedDict
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo
import json

import numpy as np
import pandas as pd

from validate_structural import CLASSES, bootstrap_mean, table

HERE = Path(__file__).resolve().parent
DATA = HERE / "data"
REPORTS = HERE / "reports"
NY = ZoneInfo("America/New_York")

def labels():
    index = {}
    with (DATA / "features/structural_events.jsonl").open(encoding="utf-8") as stream:
        for line in stream:
            event = json.loads(line)
            if event["tradeDate"] > "2026-05-27" or event["decisionTime"] > 1779912000:
                raise RuntimeError("HoldoutBarrierBreachError")
            for label in event["results"]:
                key = (event["decisionId"], label["minutes"])
                if key in index:
                    raise RuntimeError("Duplicate decision and horizon")
                index[key] = label["outcome"]
    return index

def observations(index):
    unresolved = 0
    seen = set()
    rows = []
    with (DATA / "predictions/structural_oos.jsonl").open(encoding="utf-8") as stream:
        for line in stream:
            decision = json.loads(line)
            key = (decision["decision_id"], decision["horizon_minutes"])
            if key in seen:
                raise RuntimeError("Duplicate OOS forecast")
            seen.add(key)
            p = np.array([decision["p_bearish"], decision["p_timeout"], decision["p_bullish"]])
            if np.any(~np.isfinite(p)) or np.any(p < 0) or abs(p.sum()-1) > 1e-12:
                raise RuntimeError("Invalid probability simplex")
            truth = index[key]
            if truth is None:
                unresolved += 1
                continue
            clock = datetime.fromtimestamp(decision["decision_time"], NY)
            minute = clock.hour*60 + clock.minute
            band = "09:30–11:00" if minute < 660 else "11:00–14:00" if minute < 840 else "14:00–16:00"
            cusum = decision["regime"]["cusum"]
            volatility = decision["feature_vector"]["realized_volatility"]
            strength = min(9, int(p.max()*10))
            rows.append(dict(symbol=decision["symbol"], horizon=key[1], date=clock.date().isoformat(),
                             band=band, volatility=volatility, cusum_sign=int(np.sign(cusum)),
                             side=decision["setup_type"], score_bin=strength, day_of_week=clock.strftime("%a"),
                             brier=float(np.sum((p-(CLASSES == truth))**2))))
    if not unresolved:
        raise RuntimeError("Forecast ledger is missing censored examples")
    print(f"Verified forecast mass and IDs: {len(seen)} published forecasts; {unresolved} later censored.")
    return pd.DataFrame(rows)

def main():
    frame = observations(labels())
    slices = OrderedDict(band="Franja ET", cusum_sign="Signo CUSUM", vol_bucket="Cuartil descriptivo de RV",
                         side="Contexto de llegada", score_bin="Decil de confianza", day_of_week="Día")
    frame["vol_bucket"] = frame.groupby(["symbol","horizon"]).volatility.transform(
        lambda column: pd.qcut(column, 4, labels=False, duplicates="drop")+1
    )
    result = []
    for field, title in slices.items():
        for (symbol,horizon,value), group in frame.groupby(["symbol","horizon",field]):
            if group.date.nunique() < 2:
                interval = (None,None)
            else:
                interval, _ = bootstrap_mean(group.date.to_numpy(), group.brier.to_numpy())
            result.append((title,symbol,horizon,value,len(group),group.date.nunique(),group.brier.mean(),*interval))
    table(REPORTS/"09_oos_slices.md",
          "# Cortes OOS predictivos de Fase 1\n\nCuartiles descriptivos, fuera de la política de selección. El signo del CUSUM y el contexto de llegada son proxies estructurales. La categoría operativa, calidad L1 y calendario 0DTE siguen pendientes.",
          ["Corte","Símbolo","Min","Grupo","N","Sesiones","Brier","IC inf","IC sup"], result)

if __name__ == "__main__":
    main()
