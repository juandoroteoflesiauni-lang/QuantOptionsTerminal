"""Exploratory walk-forward comparison, confined to audited pre-holdout sessions."""
from collections import Counter
from pathlib import Path
import json
import sys

import numpy as np
import pandas as pd
from scipy.stats import spearmanr
from sklearn.calibration import calibration_curve
from sklearn.isotonic import IsotonicRegression
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import average_precision_score, log_loss, matthews_corrcoef, roc_auc_score
from sklearn.preprocessing import RobustScaler

HERE = Path(__file__).resolve().parent
REPORTS = HERE / "reports"
SEED = 13579
CLASSES = np.array([-1, 0, 1])
STRUCTURE = ["vwap_distance", "avwap_distance", "zone_distance", "zone_width",
             "zone_level_count", "atr_ratio", "approach_side"]
REGIME = ["cusum", "realized_volatility"]
INTERMARKET = ["sign_alignment_1m", "sign_alignment_5m", "qqq_minus_spy_5m"]
FEATURES = STRUCTURE + REGIME + INTERMARKET
SPECS = {
    "1": ([], 0.0), "2": (["vwap_distance"], 0.0),
    "3": (STRUCTURE, 0.0), "6": (FEATURES, 0.0),
    "7": (FEATURES, 0.5),
    "8 - estructura": (REGIME + INTERMARKET, 0.5),
    "8 - régimen": (STRUCTURE + INTERMARKET, 0.5),
    "8 - intermarket": (STRUCTURE + REGIME, 0.5),
}

def uniqueness(part, horizon):
    starts = part.decisionTime.to_numpy(dtype=np.int64) // 60
    starts -= starts.min()
    marks = np.bincount(starts, minlength=int(starts.max()) + horizon + 1)
    end = np.bincount(starts + horizon, minlength=len(marks))
    concurrency = np.cumsum(marks - end)
    factors = np.divide(1.0, concurrency, where=concurrency > 0, out=np.zeros(len(marks)))
    prefix = np.concatenate(([0.0], factors.cumsum()))
    return (prefix[starts + horizon] - prefix[starts]) / horizon

def transformed(scaler, frame, cols):
    return np.clip(scaler.transform(frame[cols]), -6, 6)

def probabilities(model, scaler, frame, cols):
    return model.predict_proba(transformed(scaler, frame, cols))

def calibrators(raw, truth):
    pairs = []
    for column in range(3):
        match = (truth == CLASSES[column]).astype(np.int8)
        if len(np.unique(match)) != 2:
            raise ValueError("Missing calibration class")
        x = raw[:, column]
        iso = IsotonicRegression(out_of_bounds="clip").fit(x, match)
        logit_x = np.log(np.clip(x, 1e-6, 1-1e-6) / np.clip(1-x, 1e-6, 1-1e-6))
        platt = LogisticRegression(C=10.0).fit(logit_x[:, None], match)
        pairs.append((iso, platt))
    return pairs

def calibrated(raw, fits, method):
    columns = []
    for x, (iso, platt) in zip(raw.T, fits):
        if method == "iso":
            columns.append(iso.predict(x))
        else:
            logit_x = np.log(np.clip(x, 1e-6, 1-1e-6) / np.clip(1-x, 1e-6, 1-1e-6))
            columns.append(platt.predict_proba(logit_x[:, None])[:, 1])
    result = np.clip(np.column_stack(columns), 1e-12, 1)
    return result / result.sum(axis=1, keepdims=True)

def metric_rows(y, p):
    one = (y[:, None] == CLASSES).astype(int)
    loss = np.sum((p-one)**2, axis=1)
    prediction = p.argmax(axis=1)
    confidence = p.max(axis=1)
    correct = CLASSES[prediction] == y
    decile = np.minimum((10*confidence).astype(int), 9)
    ece = sum(abs(float((correct-confidence)[decile == j].sum())) for j in range(10)) / len(y)
    ic = spearmanr(y, p[:, 2] - p[:, 0]).statistic if np.ptp(p[:, 2] - p[:, 0]) > 0 else np.nan
    return loss, (log_loss(y, p, labels=CLASSES), roc_auc_score(one, p, average="macro"),
                  average_precision_score(one, p, average="macro"), ece,
                  matthews_corrcoef(y, CLASSES[prediction]), ic)

def bootstrap_mean(dates, values):
    grouped = pd.DataFrame(dict(date=dates, value=values)).groupby("date").value.agg(["sum", "count"]).to_numpy()
    rng = np.random.default_rng(SEED)
    draws = rng.integers(0, len(grouped), (1000, len(grouped)))
    sample = grouped[draws].sum(axis=1)
    averages = sample[:, 0] / sample[:, 1]
    interval = np.quantile(averages, [0.025, 0.975])
    p = min(1.0, 2*min(1+np.count_nonzero(averages >= 0), 1+np.count_nonzero(averages <= 0))/1001)
    return tuple(interval), p

def embargo(frame, boundary):
    maximum = int(boundary.tz_localize("America/New_York").timestamp()) - 1800
    return frame[frame.decisionTime + 60*frame.horizon <= maximum]

def bh(raw):
    adjusted = [1.0]*len(raw)
    running = 1.0
    order = sorted(range(len(raw)), key=raw.__getitem__)
    for j in range(len(raw)-1, -1, -1):
        i = order[j]
        running = min(running, raw[i]*len(raw)/(j+1))
        adjusted[i] = running
    return adjusted

def read_events(path):
    records = []
    counts = Counter()
    excursions = {}
    zone_output = HERE / "data/predictions"
    zone_output.mkdir(parents=True, exist_ok=True)
    with path.open(encoding="utf-8") as stream, (zone_output / "structural_zones.jsonl").open("w", encoding="utf-8") as zones:
        for line in stream:
            row = json.loads(line)
            if row["tradeDate"] > "2026-05-27" or row["decisionTime"] > 1779912000:
                raise RuntimeError("HoldoutBarrierBreachError")
            zone = row["zone"]
            zones.write(json.dumps({"schema_version": 1, "symbol": row["symbol"], "decision_id": row["decisionId"],
                                    "decision_time": row["decisionTime"], "zone": zone}, allow_nan=False)+"\n")
            for label in row["results"]:
                key = (row["symbol"], label["minutes"], label["status"], label["outcome"])
                counts[key] += 1
                if label["outcome"] is not None:
                    key = (row["symbol"], label["minutes"])
                    pair = excursions.setdefault(key, [0, 0., 0.])
                    pair[0] += 1
                    pair[1] += label["mfe"]
                    pair[2] += label["mae"]
                records.append(dict(symbol=row["symbol"], decision_id=row["decisionId"],
                                    decisionTime=row["decisionTime"], date=row["tradeDate"],
                                    horizon=label["minutes"], outcome=label["outcome"],
                                    zone_id=zone["id"], zone_low=zone["low"], zone_high=zone["high"],
                                    setup_type=row["setupType"], mfe=label["mfe"], mae=label["mae"],
                                    **row["features"]))
    if not records:
        raise RuntimeError("No resolved labels")
    return pd.DataFrame(records), counts, excursions

def fit_fold(train, cal, test, cols, ratio):
    y_train = train.outcome.to_numpy()
    y_cal = cal.outcome.to_numpy()
    if not cols:
        probabilities_by_class = np.array([train.loc[y_train == label, "weight"].sum() for label in CLASSES])
        prior = probabilities_by_class/probabilities_by_class.sum()
        return np.broadcast_to(prior, (len(test), 3)).copy(), None, None, None
    scaler = RobustScaler(quantile_range=(10, 90)).fit(train[cols])
    solver = "lbfgs" if ratio == 0 else "saga"
    model = LogisticRegression(l1_ratio=ratio, C=0.3, solver=solver, max_iter=3000,
                               tol=3e-4, random_state=SEED)
    model.fit(transformed(scaler, train, cols), y_train, sample_weight=train.weight.to_numpy())
    if model.n_iter_.max() >= model.max_iter:
        raise RuntimeError(f"Optimizer failed to converge: {solver}; {len(train)} observations; {cols}")
    raw_cal = probabilities(model, scaler, cal, cols)
    raw_test = probabilities(model, scaler, test, cols)
    fits = calibrators(raw_cal, y_cal)
    return calibrated(raw_test, fits, "iso"), calibrated(raw_test, fits, "platt"), calibrated(raw_cal, fits, "iso"), model.coef_

def report_features(train):
    x = train[FEATURES]
    rows = ["# Inventario de features de Fase 1", "",
            "Diagnósticos del primer tramo de entrenamiento utilizable. Distancias, ATR y volatilidad son causales. El diferencial QQQ–SPY usa beta unitaria como referencia exploratoria. POC/VAH/VAL, RVOL, VIX y cuantiles de régimen quedan pendientes en esta primera implementación.", "",
            "| Feature | VIF |", "| --- | ---: |"]
    for feature in FEATURES:
        y = x[feature].to_numpy()
        alternative = x.drop(columns=feature).to_numpy()
        design = np.column_stack([np.ones(len(x)), alternative])
        residual = y - design @ np.linalg.lstsq(design, y, rcond=None)[0]
        sst = np.sum((y-y.mean())**2)
        sse = residual @ residual
        value = "indeterminado" if sst == 0 else ("∞" if sse/sst < 1e-12 else f"{sst/sse:.4f}")
        rows.append(f"| {feature} | {value} |")
    rows.extend(["", "## Correlación de Pearson", "", "```text", x.corr().round(4).to_string(), "```"])
    (REPORTS / "01_feature_inventory.md").write_text("\n".join(rows)+"\n",encoding="utf-8")

def run(frame):
    frame["period"] = pd.to_datetime(frame.date).dt.to_period("M")
    stats = []
    comparisons = []
    calibration = []
    coefficient_rows = []
    oos_path = HERE / "data/predictions/structural_oos.jsonl"
    with oos_path.open("w", encoding="utf-8") as snapshots:
        for (symbol, horizon), group in frame.groupby(["symbol", "horizon"]):
            group = group.dropna(subset=FEATURES).copy()
            group["weight"] = 0.0
            for _, by_day in group[group.outcome.notna()].groupby("date"):
                group.loc[by_day.index, "weight"] = uniqueness(by_day, horizon)
            labelled = group[group.outcome.notna()]
            first = group.period.min()
            last = group.period.max()
            collectors = {model: [] for model in SPECS}
            test_frames = []
            coefficients = []
            platt_rows = []
            calibration_folds = []
            for month in pd.period_range(first + 11, last, freq="M"):
                train = embargo(labelled[(labelled.period >= month-11) & (labelled.period < month-2)], (month-2).start_time)
                cal = embargo(labelled[(labelled.period >= month-2) & (labelled.period < month)], month.start_time)
                test = group[group.period == month]
                evaluable = test.outcome.notna().to_numpy()
                if len(set(train.outcome)) != 3 or len(set(cal.outcome)) != 3 or test.empty:
                    continue
                test_frames.append(test[evaluable])
                expected_mfe = float(np.average(train.mfe, weights=train.weight))
                expected_mae = float(np.average(train.mae, weights=train.weight))
                if not stats and len(test_frames) == 1:
                    report_features(train)
                for model, (cols, ratio) in SPECS.items():
                    p, platt, p_cal, coef = fit_fold(train, cal, test, cols, ratio)
                    collectors[model].append(p[evaluable])
                    if model == "7":
                        coefficients.append(coef)
                        platt_rows.append(platt[evaluable])
                        ycal = cal.outcome.to_numpy()
                        if p_cal is None:
                            raise ValueError("Calibration probabilities missing")
                        calibration_folds.append(metric_rows(ycal, p_cal)[1][3])
                        for rec, p_row in zip(test.itertuples(index=False), p):
                            snapshots.write(json.dumps({"decision_id":rec.decision_id, "symbol":symbol,
                                                        "decision_time":rec.decisionTime,"horizon_minutes":horizon,
                                                        "zone_id":rec.zone_id,"zone_low":rec.zone_low,"zone_high":rec.zone_high,
                                                        "zone_state":"APPROACH","setup_type":rec.setup_type,
                                                        "feature_vector":{f:getattr(rec,f) for f in FEATURES},
                                                        "regime":{"cusum":rec.cusum},"data_quality":None,
                                                        "expected_mfe":expected_mfe,"expected_mae":expected_mae,
                                                        "entry_rule":"BAR_CLOSE_STRUCTURAL","invalidation":None,
                                                        "model_version":"iqce-structural-elastic-net-iso-v0",
                                                        "p_bearish":float(p_row[0]),"p_timeout":float(p_row[1]),
                                                        "p_bullish":float(p_row[2])},allow_nan=False)+"\n")

            if not test_frames:
                continue
            observed = pd.concat(test_frames)
            truth = observed.outcome.to_numpy()
            dates = observed.date.to_numpy()
            losses = {}
            for model, chunks in collectors.items():
                p = np.vstack(chunks)
                deviation, rest = metric_rows(truth, p)
                losses[model] = deviation
                interval, _ = bootstrap_mean(dates, deviation)
                stats.append((symbol,horizon,model,len(truth),deviation.mean(),*interval,*rest))
            for model in ("6","8 - estructura","8 - régimen","8 - intermarket"):
                diff = losses["7"]-losses[model]
                interval, p_value = bootstrap_mean(dates,diff)
                comparisons.append((symbol,horizon,model,diff.mean(),*interval,p_value))
            iso = np.vstack(collectors["7"])
            platt = np.vstack(platt_rows)
            cal_line = (symbol,horizon,"Isotónica",np.mean(calibration_folds),metric_rows(truth,iso)[1][3],losses["7"].mean())
            calibration.append(cal_line)
            calibration.append((symbol,horizon,"Platt",None,metric_rows(truth,platt)[1][3],
                                metric_rows(truth,platt)[0].mean()))
            coefficient_array = np.array(coefficients)
            for class_index, label in enumerate(CLASSES):
                for col_index, name in enumerate(FEATURES):
                    values = coefficient_array[:, class_index, col_index]
                    mean = np.mean(values)
                    cv = np.std(values, ddof=1)/abs(mean) if len(values)>1 and abs(mean)>1e-9 else None
                    coefficient_rows.append((symbol,horizon,label,name,len(values),mean,cv))
            for cls, name in enumerate(("down","timeout","up")):
                actual, mean_p = calibration_curve((truth==CLASSES[cls]).astype(int),iso[:,cls],n_bins=10)
                pd.DataFrame(dict(mean_probability=mean_p, observed_rate=actual)).to_csv(
                    REPORTS/f"reliability_{symbol}_{horizon}_{name}.csv",index=False)
    return stats, comparisons, calibration, coefficient_rows

def formatted(value):
    if value is None or pd.isna(value):
        return "—"
    return f"{value:.5f}" if isinstance(value, (float,np.floating)) else str(value)

def table(path, intro, columns, rows):
    header = "| " + " | ".join(columns) + " |\n"
    separator = "| " + " | ".join(["---"]*len(columns)) + " |\n"
    records = "".join("| " + " | ".join(map(formatted,row)) + " |\n" for row in rows)
    path.write_text(intro+"\n\n"+header+separator+records,encoding="utf-8")

def main():
    frame, counts, excursions = read_events(Path(sys.argv[1]))
    label_rows = [(s,h,status,label,n) for (s,h,status,label),n in sorted(counts.items(),key=str)]
    summary = ["", "## Excursiones medias de etiquetas resolubles", "", "| Símbolo | Min | MFE USD | MAE USD |", "| --- | ---: | ---: | ---: |"]
    for (symbol,h),(n,mfe,mae) in sorted(excursions.items()):
        summary.append(f"| {symbol} | {h} | {mfe/n:.5f} | {mae/n:.5f} |")
    table(REPORTS/"02_labeling_report.md","# Etiquetado estructural. Orden indeterminado y ventanas incompletas quedan censurados.",
          ["Símbolo","Min","Estado","Etiqueta","N"],label_rows)
    with (REPORTS/"02_labeling_report.md").open("a",encoding="utf-8") as out:
        out.write("\n".join(summary)+"\n")
    stats, comparisons, calibration, coefficient_rows = run(frame)
    if not stats:
        raise RuntimeError("No hay folds OOS con las tres clases en entrenamiento y calibración")
    bh_values = bh([record[-1] for record in comparisons])
    table(REPORTS/"03_model_comparison.md","# Comparación OOS previa al holdout\n\nBenchmark 7 es el completo **estructural**. Los benchmarks 4 y 5 y las ablaciones L1 son no evaluables. IC del 95 % de Brier, bootstrap de sesión. Las demás métricas son estimaciones puntuales.",
          ["Símbolo","Min","Modelo","N","Brier","IC inf","IC sup","Log Loss","ROC-AUC","PR-AUC","ECE","MCC","IC"],stats)
    with (REPORTS/"03_model_comparison.md").open("a",encoding="utf-8") as out:
        out.write("\n## Diferencia emparejada Brier(7) − Brier(comparador)\n\n")
        out.write("| Símbolo | Min | Comparador | Diferencia | IC inf | IC sup | p bootstrap | q BH |\n")
        out.write("| --- | --- | --- | --- | --- | --- | --- | --- |\n")
        for record,q in zip(comparisons,bh_values):
            out.write("| "+" | ".join(map(formatted,(*record,q)))+" |\n")
    table(REPORTS/"04_calibration_report.md","# Calibración\n\nLa ECE de ajuste es descriptiva. La ECE OOS se mide después de normalizar. Las curvas OOS por clase se exportan como CSV.",
          ["Símbolo","Min","Método","ECE ajuste","ECE OOS","Brier OOS"],calibration)
    table(REPORTS/"coefficient_stability.md","# Estabilidad de coeficientes del Elastic Net\n\nCV por clase y feature. Un coeficiente con media próxima a cero tiene CV indeterminado.",
          ["Símbolo","Min","Clase","Feature","Folds","Media","CV"],coefficient_rows)
    print(f"Resolved labels: {int(frame.outcome.notna().sum())}; model result rows: {len(stats)}; paired comparisons: {len(comparisons)}")

if __name__ == "__main__":
    main()
