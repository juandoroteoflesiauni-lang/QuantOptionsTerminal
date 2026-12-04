"""Empirical A: offline, exploratory DR-1 volatility research before the holdout.

Only the explicitly named manifest and two reports are written. Existing math,
PIT admission and statistical inference remain owned by their original tracks.
"""
from __future__ import annotations

import argparse
from concurrent.futures import ProcessPoolExecutor
from dataclasses import asdict, replace
from datetime import datetime, timezone
import hashlib
import itertools
import math
from pathlib import Path
import subprocess
from typing import Mapping

import duckdb
import numpy as np

from structural_context.pit_inventory import (
    MAX_TRADE_DATE, SEALED_HOLDOUT, PitSeries, assert_pit_dates, digest_json,
    load_pit_inventory, regular_close_utc, strict_dumps,
)
from structural_context.run_f3_9_foundation import assert_no_secrets, seal_manifest, strict_loads
from structural_context.volatility_estimators import log_returns
from structural_context.volatility_models import (
    HORIZONS, BaselineATR14, BaselineEWMA, BaselineRVCC, HAROHLCModel,
    HARRVModel, LogHARRVModel, make_variance_target,
)
from structural_context.volatility_cones import compute_causal_vol_cones, compute_causal_vrp_regimes, evaluate_cone_coverage
from structural_context.volatility_eval import NestedComparison, ProspectiveSpec, evaluate_volatility_models
from validation_harness import ExperimentManifest, ExperimentRegistry, REQUIRED_MANIFEST_FIELDS
from validation_harness.inference import (
    clark_west_nested_test, cusum_drift_monitor, hansen_spa_test, model_confidence_set,
    newey_west_se, prospective_power_and_mde, romano_wolf_stepdown_pvals,
)
from validation_harness.manifest import sanitize_strict_json
from validation_harness.metrics import qlike_loss
from validation_harness.splits import generate_nested_walkforward_splits

PACKAGE = Path(__file__).resolve().parents[2]
REPO = PACKAGE.parents[1]
MAIN = Path(r"C:\dev\QuantOptionsTerminal")
STEM = "dr1_f3_10_11_empirical"
MANIFEST = PACKAGE / "manifests" / f"{STEM}_manifest.json"
REPORT_JSON = PACKAGE / "reports" / f"{STEM}_report.json"
REPORT_MD = REPORT_JSON.with_suffix(".md")
GOVERNANCE = dict(phase="EXPLORATORY", owner_engine="DR-1", governance_decision="BLOCKED_EXPLORATORY",
                  implement_authorized=False, used_sealed_holdout=False, is_holdout_consumed=False)
PARAMETERS = dict(seed=42, n_boot=999, train_size=252, test_size=63, step_size=63,
                  embargo=15, min_train_rows=200, inner_train=126, inner_test=42,
                  inner_history=252, ridge=0.0, mre=0.02, alpha=0.05,
                  epsilon=1e-10, epsilon_floor=1e-10, rv_window=22, ewma_lambda=0.94,
                  cone_min_history=252, cone_window=756, coverage_block=126,
                  vrp_min_history=63, vrp_window=252, min_regime_dates=63,
                  annualization_factor=252.0)
BASELINES = ("BaselineATR14", "BaselineRVCC")
MODEL_NAMES = ("BaselineRVCC", "BaselineATR14", "BaselineEWMA", "HARRVModel",
               "LogHARGaussian", "LogHARDuan", "HAROHLCModel")
CANDIDATES = MODEL_NAMES[3:]
REGIMES = ("STRESS_INVERTED", "COMPRESSED_VRP", "NEUTRAL_VRP", "ELEVATED_VRP")
METRICS = ("realized_vol_ann", "realized_premium", "absolute_log_return", "tail_1_5", "tail_2_0")


def resolve_sources(data_root=None, catalog_path=None):
    """Prefer checkout-local data, otherwise the approved main checkout; no links."""
    local = REPO / "research/avwap_oracle/data"
    data = Path(data_root) if data_root is not None else (local if local.is_dir() else MAIN / "research/avwap_oracle/data")
    # F3-9 takes the oracle package, whereas this CLI takes its data directory.
    oracle = data.parent if data.name == "data" else data
    catalog_local = REPO / "research/options_pit_pipeline/out/pit_catalog.duckdb"
    catalog = Path(catalog_path) if catalog_path is not None else (catalog_local if catalog_local.is_file() else MAIN / "research/options_pit_pipeline/out/pit_catalog.duckdb")
    if not (oracle / "data/canonical/rth_1D").is_dir() or not catalog.is_file():
        raise FileNotFoundError("Approved PIT data root/catalog unavailable")
    return oracle.resolve(), catalog.resolve()


def read_orats(catalog: Path):
    """Read only bounded PIT columns, with external access disabled in DuckDB."""
    result = {}
    with duckdb.connect(str(catalog), read_only=True, config={"enable_external_access": "false"}) as con:
        for dataset, field in (("cores", "iv_30d_dec"), ("summaries", "iv_30d_summary_dec")):
            query = f"""SELECT symbol, source_trade_date, available_trade_date,
                effective_trade_date, updated_at_raw, source_quote_ts_utc_s, {field}
                FROM v_pit_orats_{dataset}
                WHERE source_trade_date BETWEEN DATE '2021-01-15' AND DATE '2026-05-27'
                AND available_trade_date <= DATE '2026-05-27'
                AND effective_trade_date IS NOT NULL AND effective_trade_date <= DATE '2026-05-27'
                AND pit_eligible AND is_quality_eligible
                ORDER BY symbol, source_trade_date"""
            rows = con.execute(query).fetchall()
            per_symbol = {}
            for symbol, source, available, effective, updated, quote, value in rows:
                per_symbol.setdefault(symbol, []).append(dict(source_trade_date=str(source),
                    available_trade_date=str(available), effective_trade_date=str(effective),
                    updated_at_raw=updated, source_quote_ts_utc_s=quote, iv=value))
            result[dataset] = per_symbol
    return result


def iv_events(rows):
    """Strict publication/effective-session gate. Missing evidence is unavailable.

    Null/nonpositive IV is retained as a missing event: it cannot be replaced by
    an older quote or by summaries. Later publication is deferred, never rounded
    down to the source date. Ties choose the latest source date deterministically.
    """
    events = {}
    for row in rows:
        dates = [row[k] for k in ("source_trade_date", "available_trade_date", "effective_trade_date")]
        assert_pit_dates(dates)
        if not dates[0] <= dates[1] <= dates[2]:
            raise ValueError("Invalid ORATS effective-date ordering")
        if not row.get("updated_at_raw") or row.get("source_quote_ts_utc_s") is None:
            continue
        stamp = datetime.fromisoformat(row["updated_at_raw"].replace("Z", "+00:00"))
        if stamp.tzinfo is None:
            raise ValueError("ORATS publication timestamp lacks timezone")
        # Reuse the approved session/date convention; convert that ET day's
        # close to its opening time without inventing a separate calendar.
        from structural_context.pit_inventory import ET
        close = datetime.fromtimestamp(regular_close_utc(dates[2]), timezone.utc).astimezone(ET)
        opening = int(close.replace(hour=9, minute=30).timestamp())
        when = max(opening, math.ceil(stamp.timestamp()), int(row["source_quote_ts_utc_s"]),
                   regular_close_utc(dates[0]) - 14 * 60)
        if when > regular_close_utc(MAX_TRADE_DATE):
            continue
        value = row["iv"]
        iv = float(value) if value is not None and np.isfinite(value) and value > 0 else np.nan
        previous = events.get(when)
        if previous is None or dates[0] >= previous[0]:
            events[when] = (dates[0], iv)
    ordered = sorted(events)
    return np.asarray(ordered, dtype=np.int64), np.asarray([events[t][1] for t in ordered], dtype=float)


def outer_folds(n, horizon):
    if n <= 267:
        return ()
    args = dict(signal_dates=list(range(n)), resolve_dates=list(range(horizon, n + horizon)),
                train_size=252, test_size=63, step_size=63, embargo_periods=15)
    folds = list(generate_nested_walkforward_splits(**args))
    start = 267 + 63 * len(folds)
    if start < n:
        tail = generate_nested_walkforward_splits(**{**args, "train_size": 252 + 63 * len(folds),
                                                     "test_size": n - start})[0]
        folds.append(replace(tail, fold_id=len(folds) + 1))
    return tuple(folds)


def definitions(bars):
    o, h, l, c = bars.T
    models = dict(zip(MODEL_NAMES, (BaselineRVCC(22), BaselineATR14(), BaselineEWMA(0.94),
        HARRVModel(), LogHARRVModel("gaussian"), LogHARRVModel("duan"), HAROHLCModel(True))))
    args = {name: ((h, l, c) if name == "BaselineATR14" else (o, h, l, c)
                   if name == "HAROHLCModel" else (c,)) for name in MODEL_NAMES}
    features = {name: models[name].features(*args[name]) for name in MODEL_NAMES}
    return models, args, features


def exact_predictions(fit, features, indices):
    # BLAS reductions may change their last bit with batch length. Fixed one-row
    # calls preserve exact prefix replay even when a test block is truncated.
    return np.asarray([fit.predict(features[i:i + 1])[0] for i in indices])


def point_losses(y, p):
    out = np.full(len(y), np.nan)
    for i in np.flatnonzero(np.isfinite(y) & (y > 0) & np.isfinite(p) & (p > 0)):
        out[i] = qlike_loss(y[i:i + 1], p[i:i + 1])
    return out


def inner_predictions(models, args, features, target, train):
    idx = np.asarray(train[-252:], dtype=int)
    predictions = {name: np.full(len(target.values), np.nan) for name in MODEL_NAMES}
    folds = generate_nested_walkforward_splits(idx.tolist(), target.label_end_idx[idx].tolist(),
        train_size=126, test_size=42, step_size=42, embargo_periods=15)
    for fold in folds:
        tr, va = idx[list(fold.train_indices)], idx[list(fold.test_indices)]
        va = va[target.valid[va] & (target.label_end_idx[va] <= train[-1])]
        if not va.size:
            continue
        for name in MODEL_NAMES:
            fit = models[name].fit(*args[name], target, tr, forecast_start=int(va[0]), ridge=0.0)
            predictions[name][va] = exact_predictions(fit, features[name], va)
    return {name: point_losses(target.values, p) for name, p in predictions.items()}


def replay_symbol(series: PitSeries, cores, *, summaries=()):
    """Pure computation on admitted records; returns no disk output or network I/O."""
    assert_pit_dates(series.trade_dates)
    bars = np.asarray([[b[k] for k in ("open", "high", "low", "close")] for b in series.bars])
    n = len(bars)
    models, args, features = definitions(bars)
    admitted_dates = set(series.trade_dates)
    cores = [row for row in cores if row["source_trade_date"] in admitted_dates]
    summaries = [row for row in summaries if row["source_trade_date"] in admitted_dates]
    availability, iv = iv_events(cores)
    sum_time, sum_iv = iv_events(summaries)
    time = np.asarray(series.available_utc, dtype=np.int64)
    result = dict(symbol=series.symbol, dates=series.trade_dates, time=time, features=features,
                  bars=bars, horizons={})
    cones = compute_causal_vol_cones(bars[:, 3], min_history=252, history_window=756)
    for horizon in HORIZONS:
        target = make_variance_target(bars[:, 3], horizon)
        pred = {name: np.full(n, np.nan) for name in MODEL_NAMES}
        selected = np.full(n, np.nan)
        chosen = np.full(n, "UNAVAILABLE", dtype="<U20")
        fold_ids = np.full(n, -1, dtype=int)
        audits, calibration = [], None
        for fold in outer_folds(n, horizon):
            tr = [i for i in fold.train_indices if i >= 22 and target.valid[i]]
            if len(tr) < 200:
                continue
            start = fold.test_indices[0]
            # Predictions do not depend on whether the future label exists.
            te = np.asarray(fold.test_indices, dtype=int)
            inner = inner_predictions(models, args, features, target, tr)
            score = {name: float(np.mean(v[np.isfinite(v)])) for name, v in inner.items() if np.any(np.isfinite(v))}
            if set(CANDIDATES) - set(score):
                raise ValueError("Insufficient inner OOS history for candidate selection")
            winner = min(CANDIDATES, key=lambda name: (score[name], name))
            if calibration is None:
                calibration = inner
            for name in MODEL_NAMES:
                fit = models[name].fit(*args[name], target, tr, forecast_start=start, ridge=0.0)
                pred[name][te] = exact_predictions(fit, features[name], te)
            selected[te], chosen[te], fold_ids[te] = pred[winner][te], winner, fold.fold_id
            audits.append(dict(test_start=series.trade_dates[start], test_end=series.trade_dates[te[-1]],
                train_end=series.trade_dates[tr[-1]], max_label_end=series.trade_dates[max(target.label_end_idx[tr])],
                n_train=len(tr), n_oos=int(np.sum(target.valid[te])), winner=winner,
                inner_qlike=score, embargo=15))
        losses = {name: point_losses(target.values, p) for name, p in pred.items()}
        vrp = {}
        for source, variance in (("selected", selected), ("RVCC", pred["BaselineRVCC"])):
            vrp[source] = compute_causal_vrp_regimes(iv, np.sqrt(variance), time=time,
                iv_available_at=availability, annualization_factor=252.0, min_history=63, history_window=252)
        summary = compute_causal_vrp_regimes(sum_iv, np.sqrt(selected), time=time,
            iv_available_at=sum_time, annualization_factor=252.0, min_history=63, history_window=252)
        result["horizons"][horizon] = dict(target=target, predictions=pred, selected=selected,
            chosen=chosen, fold_ids=fold_ids, folds=audits, losses=losses, calibration=calibration,
            cone=cones[horizon], vrp=vrp, summary_iv=summary.aligned_iv30)
    return result


def compact(value):
    if isinstance(value, Mapping):
        return {k: compact(v) for k, v in value.items() if k not in ("s_pos", "s_neg", "common_qlike_indices")}
    if isinstance(value, (list, tuple)):
        return [compact(v) for v in value]
    return value


def date_mean(records, dates):
    """Equal-symbol daily means. Missing observations are never zero-filled."""
    grouped = {}
    for ds, values in records:
        for d, v in zip(ds, values):
            if np.isfinite(v):
                grouped.setdefault(d, []).append(float(v))
    return np.asarray([np.mean(grouped[d]) if d in grouped else np.nan for d in dates])


def safe_inference(losses, names, *, horizon=15):
    matrix = np.column_stack(losses)
    valid = np.all(np.isfinite(matrix), axis=1)
    if np.sum(valid) < 4:
        return dict(status="INCONCLUSIVE", n_dates=int(np.sum(valid)))
    return asdict(model_confidence_set(matrix[valid], model_names=names, alpha=0.05,
        n_boot=999, horizon_floor=horizon, avg_block_len=15, seed=42))


def rw(differences):
    if not differences:
        return dict(status="INCONCLUSIVE", reason="NO_EVALUABLE_HYPOTHESES")
    names = sorted(differences)
    matrix = np.column_stack([differences[k] for k in names])
    valid = np.all(np.isfinite(matrix), axis=1)
    if np.sum(valid) < 4:
        return dict(status="INCONCLUSIVE", reason="INSUFFICIENT_COMMON_DATES")
    return {"n_dates": int(np.sum(valid)), **asdict(romano_wolf_stepdown_pvals(matrix[valid],
        names=names, n_boot=999, horizon_floor=15, avg_block_len=15, seed=42))}


def cw_series(record, h, restricted, unrestricted):
    cache = record.setdefault("cw_cache", {})
    key = (h, restricted, unrestricted)
    if key in cache:
        return cache[key]
    data = record["horizons"][h]
    y, a, b = data["target"].values, data["predictions"][restricted], data["predictions"][unrestricted]
    out = np.full(len(y), np.nan)
    for i in np.flatnonzero(np.isfinite(y) & np.isfinite(a) & np.isfinite(b)):
        # The harness supplies the adjusted differential, including its sign.
        # Duplicating a point only extracts its mean; no singleton p-value is used.
        er, eu, pr, pu = (y[i] - a[i]) / 1e-4, (y[i] - b[i]) / 1e-4, a[i] / 1e-4, b[i] / 1e-4
        out[i] = clark_west_nested_test([er, er], [eu, eu], [pr, pr], [pu, pu]).mean_adjusted_diff
    cache[key] = out
    return out


def aggregate_forecasts(records):
    dates = sorted(set(d for r in records for d in r["dates"]))
    loss, calibration, details, differences = {}, {}, {}, {}
    for h in HORIZONS:
        for name in MODEL_NAMES:
            key = f"{name}@H{h}"
            loss[key] = date_mean([(r["dates"], r["horizons"][h]["losses"][name]) for r in records], dates)
            # Freeze prospective calibration before the first global outer OOS.
            calibration[key] = date_mean([(r["dates"], prior_calibration(r, h, name))
                for r in records if r["horizons"][h]["calibration"] is not None], dates)
            calibration[key][np.asarray(dates) > "2022-01-13"] = np.nan
        row = dict(n_symbol_dates=0, n_qlike_zero_excluded=0, symbol_folds=0, models={}, clark_west={})
        for r in records:
            d = r["horizons"][h]
            valid = d["target"].valid & (d["fold_ids"] >= 0)
            row["n_symbol_dates"] += int(np.sum(valid))
            row["n_qlike_zero_excluded"] += int(np.sum(valid & (d["target"].values == 0)))
            row["symbol_folds"] += sum(f["n_oos"] > 0 for f in d["folds"])
        for name in MODEL_NAMES:
            values = loss[f"{name}@H{h}"]
            good = np.isfinite(values)
            row["models"][name] = dict(qlike=float(np.mean(values[good])) if np.any(good) else np.nan,
                                       n_dates=int(np.sum(good)), vs_baselines={})
            for baseline in BASELINES:
                if name == baseline:
                    continue
                key = f"{baseline}->{name}@H{h}"
                diff = loss[f"{baseline}@H{h}"] - values
                train = calibration[f"{baseline}@H{h}"] - calibration[f"{name}@H{h}"]
                finite_train = train[np.isfinite(train)]
                entry = dict(qlike_improvement=float(np.nanmean(diff)))
                if len(finite_train) >= 2 and np.std(finite_train, ddof=1) > 1e-12:
                    entry["cusum"] = compact(asdict(cusum_drift_monitor(diff[np.isfinite(diff)],
                        target_mean=float(np.mean(finite_train)), sigma=float(np.std(finite_train, ddof=1)))))
                else:
                    entry["cusum"] = dict(status="INCONCLUSIVE", reason="NO_NONDEGENERATE_PRIOR_TRAIN_CALIBRATION")
                row["models"][name]["vs_baselines"][baseline] = entry
                differences[key] = diff
        row["ranking"] = sorted(MODEL_NAMES, key=lambda name: (row["models"][name]["qlike"], name))
        row["mcs_95"] = safe_inference([loss[f"{name}@H{h}"] for name in MODEL_NAMES], list(MODEL_NAMES), horizon=h)
        for restricted, unrestricted in (("BaselineRVCC", "HARRVModel"), ("HARRVModel", "HAROHLCModel")):
            values = date_mean([(r["dates"], cw_series(r, h, restricted, unrestricted)) for r in records], dates)
            nw = newey_west_se(values[np.isfinite(values)], max_lag=h - 1)
            row["clark_west"][f"{restricted}->{unrestricted}"] = {
                "method": "CW adjusted per-symbol differentials; equal-symbol date mean; harness HAC",
                "p_value_one_sided": nw.p_value_greater, "t_stat": nw.t_stat, "n_dates": nw.n_obs}
        details[str(h)] = row
    keys = sorted(loss)
    matrix = np.column_stack([loss[k] for k in keys])
    common = np.all(np.isfinite(matrix), axis=1)
    spa = {}
    for baseline in BASELINES:
        names = sorted(k for k in differences if k.startswith(baseline + "->"))
        d = np.column_stack([differences[k][common] for k in names])
        try:
            spa[baseline] = {"hypotheses": names, **asdict(hansen_spa_test(d, n_boot=999,
                avg_block_len=15, horizon_floor=15, seed=42))}
        except ValueError as exc:
            if "degenerate" not in str(exc) and d.shape[0] >= 4:
                raise
            spa[baseline] = dict(status="INCONCLUSIVE", reason=str(exc))
    sigma_candidates = []
    for key in differences:
        baseline, model_h = key.split("->")
        h = model_h.split("@H")[1]
        d = calibration[f"{baseline}@H{h}"] - calibration[model_h]
        d = d[np.isfinite(d)]
        if len(d) >= 2 and np.std(d, ddof=1) > 0:
            sigma_candidates.append(float(np.std(d, ddof=1)))
    sigma = max(sigma_candidates) if sigma_candidates else None
    power = asdict(prospective_power_and_mde(n_obs=int(np.sum(common)), sigma=sigma, mre=0.02,
        effective_n_multiplier=15.0, n_hypotheses=len(differences))) if sigma and np.sum(common) >= 2 else dict(status="INCONCLUSIVE")
    return dict(horizons=details, joint_mcs_95=safe_inference([loss[k] for k in keys], keys),
        spa=spa, romano_wolf=rw(differences), prospective_power=power,
        prospective_sigma=sigma, sigma_training_cutoff="2022-01-13", n_common_dates=int(np.sum(common)),
        weighting="equal-symbol daily loss; whole-date bootstrap; no stacked pseudo-replication"), loss


def prior_calibration(record, horizon, name):
    """Only inner-validation outcomes already RESOLVED by the global origin."""
    d = record["horizons"][horizon]
    values = d["calibration"][name].copy()
    for i in np.flatnonzero(np.isfinite(values)):
        end = d["target"].label_end_idx[i]
        if end >= len(record["dates"]) or record["dates"][end] > "2022-01-13":
            values[i] = np.nan
    return values


def aggregate_cones(records):
    report = {}
    for h in HORIZONS:
        rows = []
        for r in records:
            d = r["horizons"][h]
            valid = d["target"].valid & (d["fold_ids"] >= 0) & np.all(np.isfinite(d["cone"].bands), axis=1)
            for i in np.flatnonzero(valid):
                rows.append((r["dates"][i], np.sqrt(d["target"].values[i]) <= d["cone"].bands[i]))
        quantiles = {}
        for j, q in enumerate((0.1, 0.25, 0.5, 0.75, 0.9)):
            dates = sorted(set(date for date, _ in rows))
            values = date_mean([([date], [float(hit[j])]) for date, hit in rows], dates)
            coverage = float(np.mean(values)) if len(values) else np.nan
            periods = {}
            for name, lo, hi in (("2022-2023", "2022-01-01", "2023-12-31"), ("2024-2026", "2024-01-01", MAX_TRADE_DATE)):
                selected = values[(np.asarray(dates) >= lo) & (np.asarray(dates) <= hi)]
                periods[name] = dict(n_dates=len(selected), coverage=float(np.mean(selected)) if len(selected) else np.nan)
            blocks = [dict(start=dates[i], end=dates[min(i + 125, len(dates) - 1)], n_dates=len(values[i:i + 126]),
                           coverage=float(np.mean(values[i:i + 126]))) for i in range(0, len(values), 126)]
            quantiles[str(q)] = dict(coverage=coverage, absolute_error=abs(coverage - q), periods=periods, blocks=blocks,
                temporal_consistency_cusum=compact(asdict(cusum_drift_monitor(values, target_mean=q,
                    sigma=float(np.sqrt(q * (1.0 - q)))))) if len(values) else {"status": "INCONCLUSIVE"})
        report[str(h)] = dict(n_symbol_dates=len(rows), quantiles=quantiles,
            mean_absolute_coverage_error=float(np.mean([r["absolute_error"] for r in quantiles.values()])))
    return report


def aggregate_vrp(records):
    report, hypotheses = {}, {}
    dates = sorted(set(date for r in records for date in r["dates"]))
    for h in HORIZONS:
        per_source = {}
        for source in ("selected", "RVCC"):
            obs = []
            for r in records:
                d = r["horizons"][h]
                v = d["vrp"][source]
                target = d["target"]
                var = d["selected"] if source == "selected" else d["predictions"]["BaselineRVCC"]
                valid = target.valid & np.isfinite(var) & (v.regime != "UNAVAILABLE") & np.isfinite(v.aligned_iv30)
                for i in np.flatnonzero(valid):
                    realized = float(np.sqrt(target.values[i]) * np.sqrt(252.0))
                    absolute = abs(float(np.log(r["bars"][i + h, 3]) - np.log(r["bars"][i, 3])))
                    scale = np.sqrt(h * var[i])
                    values = (realized, v.aligned_iv30[i] - realized, absolute,
                              float(absolute > 1.5 * scale), float(absolute > 2.0 * scale))
                    obs.append((r["dates"][i], str(v.regime[i]), values))
            regimes = {}
            for regime in REGIMES:
                subset = [(date, values) for date, label, values in obs if label == regime]
                count = len(set(date for date, _ in subset))
                means = {}
                for j, metric in enumerate(METRICS):
                    values = date_mean([([date], [v[j]]) for date, v in subset], dates)
                    means[metric] = float(np.nanmean(values)) if np.any(np.isfinite(values)) else np.nan
                regimes[regime] = dict(n_symbol_dates=len(subset), n_dates=count,
                    frequency=len(subset) / len(obs) if obs else np.nan,
                    date_frequency=count / len(set(date for date, _, _ in obs)) if obs else np.nan,
                    status="OK" if count >= 63 else "INCONCLUSIVE", **means)
            # Predeclared two-sided contrasts vs NEUTRAL, both signs in the same
            # RW family (no selection of direction after observing outcomes).
            if regimes["NEUTRAL_VRP"]["status"] == "OK":
                for regime in ("STRESS_INVERTED", "COMPRESSED_VRP", "ELEVATED_VRP"):
                    if regimes[regime]["status"] != "OK":
                        continue
                    denom = date_mean([([date], [1.0]) for date, _, _ in obs], dates)
                    for j, metric in enumerate(METRICS):
                        a = date_mean([([date], [float(label == regime) * v[j]]) for date, label, v in obs], dates)
                        b = date_mean([([date], [float(label == "NEUTRAL_VRP") * v[j]]) for date, label, v in obs], dates)
                        pa = date_mean([([date], [float(label == regime)]) for date, label, _ in obs], dates)
                        pb = date_mean([([date], [float(label == "NEUTRAL_VRP")]) for date, label, _ in obs], dates)
                        contrast = a / np.nanmean(pa) - b / np.nanmean(pb)
                        contrast[~np.isfinite(denom)] = np.nan
                        key = f"{source}@H{h}:{metric}:{regime}-NEUTRAL"
                        hypotheses[key + ":positive"], hypotheses[key + ":negative"] = contrast, -contrast
            per_source[source] = dict(regimes=regimes, n_symbol_dates=len(obs))
        report[str(h)] = per_source
    inference = rw(hypotheses)
    # Taking min of the two direction-adjusted p-values is valid here because
    # both directions were already included in the single FWER-controlled family.
    adjusted = inference.get("adjusted_p_values", {})
    separation = {key.removesuffix(":positive"): min(adjusted[key], adjusted[key.replace(":positive", ":negative")])
                  for key in adjusted if key.endswith(":positive") and np.isfinite(adjusted[key])
                  and np.isfinite(adjusted[key.replace(":positive", ":negative")])}
    return dict(horizons=report, romano_wolf=inference, two_sided_adjusted_p=separation,
                contrast="regime vs NEUTRAL; both directions jointly controlled; equal-date incidence-weighted means")


def direct_bridge(record, sigma):
    targets, predictions, nested, calibration = {}, {}, {}, {}
    for h, d in record["horizons"].items():
        targets[h], predictions[h] = d["target"].values, d["predictions"]
        x, ox = record["features"]["HARRVModel"], record["features"]["HAROHLCModel"]
        nested[h] = [NestedComparison("BaselineRVCC", "HARRVModel", x[:, 2:3], np.column_stack([x[:, 2], x[:, :2]])),
                     NestedComparison("HARRVModel", "HAROHLCModel", x, ox)]
        for baseline in BASELINES:
            for name in MODEL_NAMES:
                if name == baseline:
                    continue
                diff = d["calibration"][baseline] - d["calibration"][name]
                diff = diff[np.isfinite(diff)]
                if len(diff) >= 2 and np.std(diff, ddof=1) > 1e-12:
                    calibration[f"{baseline}->{name}@H{h}"] = (float(np.mean(diff)), float(np.std(diff, ddof=1)))
    if sigma is None:
        return dict(status="INCONCLUSIVE", reason="PROSPECTIVE_SIGMA_UNAVAILABLE")
    return compact(evaluate_volatility_models(targets, predictions,
        record["horizons"][2]["fold_ids"] >= 0, prospective=ProspectiveSpec(sigma=sigma, mre=0.02),
        nested=nested, n_boot=999, seed=42, cusum_train=calibration))


def source_hashes(catalog):
    paths = [Path(__file__), PACKAGE / "tests/test_f3_10_11_empirical.py"]
    paths += sorted((PACKAGE / "src/structural_context").glob("volatility_*.py"))
    paths += [PACKAGE / "src/structural_context" / name for name in ("pit_inventory.py", "run_f3_9_foundation.py")]
    paths += sorted((REPO / "research/validation_harness/src/validation_harness").glob("*.py"))
    code = {p.relative_to(REPO).as_posix(): hashlib.sha256(p.read_bytes().replace(b"\r\n", b"\n")).hexdigest() for p in paths}
    with catalog.open("rb") as stream:
        catalog_sha = hashlib.file_digest(stream, "sha256").hexdigest()
    return code, catalog_sha


def preregister(inventory, catalog, *, initialize=False):
    code, cat_sha = source_hashes(catalog)
    sha = subprocess.run(["git", "rev-parse", "HEAD"], cwd=REPO, check=True, capture_output=True, text=True).stdout.strip()
    old = strict_loads(MANIFEST.read_text(encoding="utf-8")) if MANIFEST.is_file() else None
    created = old["created_at_utc"] if old else datetime.now(timezone.utc).isoformat()
    core = ExperimentManifest(experiment_id="dr1_f3_10_11_empirical_a", version="1.0.0-exploratory",
        created_at_utc=created, author="DR-1_STRUCTURAL_CONTEXT", phase="EXPLORATORY",
        hypothesis="Daily-variance HAR candidates and causal cones/VRP improve pre-holdout diagnostics over preserved baselines; no implementation authorization.",
        universe_id="SPY_QQQ_US_INDEX_US_FULL_ADR_DUAL_BYMA_LITE", universe_selection_mode="RETROSPECTIVE_QUOTA",
        feature_ids=("RV_CC_22", "ATR14", "EWMA", "HAR_RV", "HAR_RS_YZ_OVERNIGHT", "ORATS_IV30_LAGGED"),
        target_definition="Mean uncentered squared log returns over (t,t+H], H in {2,5,10,15}", horizon_bars=2,
        train_window=("2021-01-15", "2022-01-13"), validation_window=("2022-02-07", MAX_TRADE_DATE),
        sealed_holdout=SEALED_HOLDOUT, split_scheme="PER_SYMBOL_EXPANDING_252_EMBARGO15_TEST63_STEP63_PARTIAL; INNER126_TEST42_PURGED",
        primary_metric="DATE_BALANCED_OOS_QLIKE", secondary_metrics=("MCS95", "SPA", "ROMANO_WOLF", "CLARK_WEST", "CONE_COVERAGE", "VRP_SEPARATION"),
        multiple_testing_control="WHOLE_DATE_STATIONARY_BOOTSTRAP_999_BLOCK15_RW_WITHIN_UNIVERSE; MCS_ALPHA_0.05",
        decision_thresholds={"alpha": 0.05, "mre": 0.02, "causal_tolerance": 0.0, "min_regime_dates": 63.0}, random_seed=42)
    envelope = {**core.to_canonical_dict(), **GOVERNANCE, "parameters": PARAMETERS,
        "max_trade_date": MAX_TRADE_DATE, "code_git_commit_sha": sha, "code_file_sha256": code,
        "code_source_sha256": digest_json(code), "inventory_snapshot_version": inventory.data_snapshot_version,
        "catalog_sha256": cat_sha, "data_snapshot_version": digest_json({"inventory": inventory.data_snapshot_version, "catalog": cat_sha}),
        "hash_domains": {"code_file_sha256": "SHA-256 of source bytes with CRLF normalized to LF; no other normalization",
                         "code_source_sha256": "canonical JSON of paths and LF-canonical source SHA-256",
                         "manifest_sha256": "DR-7 canonical 20 fields",
                         "report_sha256": "canonical report excluding report_sha256 and envelope_sha256",
                         "envelope_sha256": "manifest excluding envelope_sha256, including report hash",
                         "data_snapshot_version": "canonical inventory snapshot plus catalog file digest"}}
    envelope = seal_manifest(envelope)
    assert_no_secrets(envelope)
    if old:
        keys = ("parameters", "data_snapshot_version", "code_source_sha256", "code_git_commit_sha", "manifest_sha256")
        if any(old[k] != envelope[k] for k in keys) and not initialize:
            raise ValueError("PREREGISTRATION_CHANGED: explicit --initialize required; never silently replace")
        if old["parameters"] != PARAMETERS:
            raise ValueError("PREDECLARED_PARAMETERS_CHANGED")
    elif not initialize:
        raise FileNotFoundError("Manifest absent; first run requires --initialize")
    if initialize:
        MANIFEST.write_text(strict_dumps(envelope, pretty=True) + "\n", encoding="utf-8")
    return envelope


def verify_artifacts(manifest, report):
    strict_dumps(manifest)
    strict_dumps(report)
    assert_no_secrets(manifest)
    assert_no_secrets(report)
    core = ExperimentManifest.from_dict({k: manifest[k] for k in REQUIRED_MANIFEST_FIELDS})
    if core.canonical_sha256() != manifest["manifest_sha256"]:
        raise ValueError("MANIFEST_SHA256_MISMATCH")
    if digest_json({k: v for k, v in manifest.items() if k != "envelope_sha256"}) != manifest["envelope_sha256"]:
        raise ValueError("ENVELOPE_SHA256_MISMATCH")
    if digest_json({k: v for k, v in report.items() if k not in ("report_sha256", "envelope_sha256")}) != report["report_sha256"]:
        raise ValueError("REPORT_SHA256_MISMATCH")
    for key in ("manifest_sha256", "report_sha256", "envelope_sha256", "code_git_commit_sha", "data_snapshot_version"):
        if manifest[key] != report[key]:
            raise ValueError("CROSS_LINK_MISMATCH:" + key)
    for obj in (manifest, report):
        if any(obj.get(k) != v for k, v in GOVERNANCE.items()) or obj["max_trade_date"] != MAX_TRADE_DATE:
            raise ValueError("GOVERNANCE_OR_HOLDOUT_BREACH")
    if manifest["parameters"] != PARAMETERS:
        raise ValueError("PREDECLARED_PARAMETERS_CHANGED")
    if report["manifest_provenance"] != {k: v for k, v in manifest.items() if k not in ("report_sha256", "envelope_sha256")}:
        raise ValueError("MANIFEST_PROVENANCE_MISMATCH")


def fmt(value):
    return "—" if value is None else f"{value:.6g}" if isinstance(value, (int, float)) else str(value)


def render_markdown(report):
    lines = ["# F3-10 + F3-11 — Empírico A", "", "## Resumen ejecutivo", "",
        "EXPLORATORY · BLOCKED_EXPLORATORY · implement_authorized=False. Holdout sin consumir.", "",
        "Ranking descriptivo por QLIKE medio diario; pertenencia MCS no equivale a autorización. "
        "SPA y Romano–Wolf controlan la familia conjunta modelo × horizonte dentro de cada universo.", "",
        "| Universo | H | Ranking QLIKE (menor primero) | MCS 95% por H | CW RVCC→HAR / HAR→OHLC | SPA RVCC / ATR | RW ganador vs RVCC / ATR | Conos MAE cobertura |",
        "|---|---:|---|---|---|---|---|---|"]
    for universe in ("SPY", "QQQ", "US_INDEX", "US_FULL", "US_FULL_SURVIVORS", "US_FULL_DELISTED", "ADR_DUAL"):
        data = report["universes"][universe]
        f = data["f3_10"]
        for h in HORIZONS:
            d = f["horizons"][str(h)]
            ranking = "; ".join(name + "=" + fmt(d["models"][name]["qlike"]) for name in d["ranking"])
            cw = " / ".join(fmt(d["clark_west"][pair]["p_value_one_sided"]) for pair in ("BaselineRVCC->HARRVModel", "HARRVModel->HAROHLCModel"))
            spa = " / ".join(fmt(f["spa"][b].get("p_consistent")) for b in ("BaselineRVCC", "BaselineATR14"))
            winner = d["ranking"][0]
            adjusted = f["romano_wolf"].get("adjusted_p_values", {})
            p = " / ".join("baseline" if winner == b else fmt(adjusted.get(f"{b}->{winner}@H{h}")) for b in ("BaselineRVCC", "BaselineATR14"))
            lines.append(f"| {universe} | {h} | {ranking} | {', '.join(d['mcs_95'].get('included_names', []))} | {cw} | {spa} | {p} | {fmt(data['cones'][str(h)]['mean_absolute_coverage_error'])} |")
    lines += ["", "### VRP: volatilidad y colas futuras observadas", "",
        "Selector HAR elegido en validación interna anterior a cada bloque; no es el ganador retrospectivo del ranking anterior. "
        "Frecuencias por régimen: símbolo-fecha; medias de resultados: igual ponderación por fecha dentro de cada régimen.", "",
        "| Universo | H | Pronóstico | Régimen | Obs. / fechas | Frecuencia | RV futura anual | Prima realizada | Retorno absoluto | Cola 1.5σ / 2σ | p RW RV / cola 2σ vs NEUTRAL | Estado |",
        "|---|---:|---|---|---:|---:|---:|---:|---:|---|---|---|"]
    for universe in ("SPY", "QQQ", "US_INDEX", "US_FULL", "US_FULL_SURVIVORS", "US_FULL_DELISTED", "ADR_DUAL"):
        vrp = report["universes"][universe]["vrp"]
        for h in HORIZONS:
            for source in ("selected", "RVCC"):
                for regime in REGIMES:
                    d = vrp["horizons"][str(h)][source]["regimes"][regime]
                    ps = " / ".join("referencia" if regime == "NEUTRAL_VRP" else fmt(vrp["two_sided_adjusted_p"].get(f"{source}@H{h}:{metric}:{regime}-NEUTRAL")) for metric in ("realized_vol_ann", "tail_2_0"))
                    lines.append(f"| {universe} | {h} | {source} | {regime} | {d['n_symbol_dates']} / {d['n_dates']} | {fmt(d['frequency'])} | {fmt(d['realized_vol_ann'])} | {fmt(d['realized_premium'])} | {fmt(d['absolute_log_return'])} | {fmt(d['tail_1_5'])} / {fmt(d['tail_2_0'])} | {ps} | {d['status']} |")
    lines += ["", "## Lectura y decisiones", ""]
    for universe in ("SPY", "QQQ", "US_INDEX", "US_FULL", "US_FULL_SURVIVORS", "US_FULL_DELISTED", "ADR_DUAL"):
        f = report["universes"][universe]["f3_10"]
        lines.append(f"- **{universe}**: ganadores descriptivos H=2/5/10/15: " + ", ".join(f["horizons"][str(h)]["ranking"][0] for h in HORIZONS)
            + f". Potencia prospectiva: {fmt(f['prospective_power'].get('power_at_mre'))}; MDE: {fmt(f['prospective_power'].get('mde_at_target_power'))}. "
            + ("INCONCLUSIVE por potencia insuficiente al MRE fijado." if f['prospective_power'].get('underpowered_block', True) else "Interpretar los p ajustados y estabilidad antes de formular una hipótesis confirmatoria."))
    lines += ["", "## Cobertura OOS y estabilidad temporal", "",
        "| Universo | H | Cuantil | Cobertura | Error absoluto | 2022–2023 | 2024–2026 |",
        "|---|---:|---:|---:|---:|---:|---:|"]
    for universe in ("SPY", "QQQ", "US_INDEX", "US_FULL", "US_FULL_SURVIVORS", "US_FULL_DELISTED", "ADR_DUAL", "BYMA_LITE"):
        group = report["universes"][universe]
        if "cones" not in group:
            continue
        for horizon in HORIZONS:
            h = str(horizon)
            cone = group["cones"][h]
            for q, row in cone["quantiles"].items():
                lines.append(f"| {universe} | {h} | {q} | {fmt(row['coverage'])} | {fmt(row['absolute_error'])} | {fmt(row['periods']['2022-2023']['coverage'])} | {fmt(row['periods']['2024-2026']['coverage'])} |")
    lines += ["", "## Gobernanza, procedencia y límites", "",
        "- Ventana fuente: 2021-01-15 .. 2026-05-27. Cero filas admitidas del holdout 2026-05-28 .. 2026-11-24.",
        "- META: 148 barras excluidas por F3-9. Float: 83 snapshots bloqueados, pit_eligible=False. BYMA_LITE=DATA_UNAVAILABLE.",
        "- RETROSPECTIVE_QUOTA: no es un security master histórico PIT; el desglose de 11 deslistados no elimina sesgo de selección.",
        "- IV exclusivamente cores, efectiva como máximo al cierre de señal; summaries es diagnóstico, nunca fallback. Updated_at no acredita ausencia de revisiones históricas.",
        "- IV30 tiene tenor distinto de H=2/5/10/15; la prima es un diagnóstico de escalas anualizadas, no un retorno negociable de opciones.",
        "- Colas comparadas con sqrt(H × varianza pronosticada), nunca con sigma futura. Regímenes con menos de 63 fechas: INCONCLUSIVE.",
        "- CUSUM y potencia usan calibración train-only; sigma prospectiva congelada antes del OOS global, sin usar efecto observado.",
        "- Los últimos H labels quedan ausentes. No se completa la trayectoria de un símbolo tras su deslistado.",
        "- Tablas de folds, CUSUM, pruebas completas y sellos de código se conservan en JSON. Ningún resultado habilita implementación.", ""]
    for key in ("manifest_sha256", "report_sha256", "envelope_sha256", "data_snapshot_version", "code_git_commit_sha"):
        lines.append(f"- `{key}`: `{report[key]}`")
    return "\n".join(lines) + "\n"


def replay_job(job):
    """Independent CPU worker; no I/O. map preserves the declared symbol order."""
    series, cores, summaries = job
    return replay_symbol(series, cores, summaries=summaries)


def run(*, data_root=None, catalog_path=None, initialize=False):
    oracle, catalog = resolve_sources(data_root, catalog_path)
    inventory = load_pit_inventory(oracle, max_trade_date=MAX_TRADE_DATE)
    envelope = preregister(inventory, catalog, initialize=initialize)
    orats = read_orats(catalog)
    records = {}
    jobs = [(series, orats["cores"].get(symbol, ()), orats["summaries"].get(symbol, ()))
            for symbol, series in sorted(inventory.series.items())]
    with ProcessPoolExecutor(max_workers=4) as pool:
        for record in pool.map(replay_job, jobs):
            symbol = record["symbol"]
            print(f"PIT {symbol}: {len(record['bars'])} admitted bars", flush=True)
            records[symbol] = record
    groups = {"SPY": ["SPY"], "QQQ": ["QQQ"], **{k: v["symbols"] for k, v in inventory.audit["universes"].items()}}
    groups["US_FULL_SURVIVORS"] = [s for s in groups["US_FULL"] if inventory.audit["symbols"][s]["is_delisted"] is False]
    groups["US_FULL_DELISTED"] = [s for s in groups["US_FULL"] if inventory.audit["symbols"][s]["is_delisted"] is True]
    universes = {}
    for name, symbols in groups.items():
        if not symbols:
            universes[name] = dict(status="DATA_UNAVAILABLE", n_bars=0, fabricated_rows=0)
            continue
        print(f"INFERENCE {name}: {len(symbols)} symbols", flush=True)
        selected = [records[s] for s in symbols]
        forecasts, _ = aggregate_forecasts(selected)
        universes[name] = dict(status="AVAILABLE", symbols=symbols, f3_10=forecasts,
                               cones=aggregate_cones(selected), vrp=aggregate_vrp(selected))
        if name in ("SPY", "QQQ"):
            universes[name]["track2_bridge"] = direct_bridge(selected[0], forecasts["prospective_sigma"])
            r = selected[0]
            universes[name]["track2_cone_coverage"] = evaluate_cone_coverage(
                {h: d["cone"] for h, d in r["horizons"].items()},
                {h: d["target"].values for h, d in r["horizons"].items()},
                r["horizons"][2]["fold_ids"] >= 0, block_size=126, n_boot=999, seed=42)
    cross_iv = {}
    for symbol, r in records.items():
        d = r["horizons"][2]
        a, b = d["vrp"]["selected"].aligned_iv30, d["summary_iv"]
        valid = np.isfinite(a) & np.isfinite(b)
        cross_iv[symbol] = dict(n_both=int(np.sum(valid)), mean_abs_difference=float(np.mean(np.abs(a[valid] - b[valid]))) if np.any(valid) else np.nan,
            missing_cores=int(np.sum(~np.isfinite(a))), missing_summaries=int(np.sum(~np.isfinite(b))), numeric_fallbacks=0)
    with ExperimentRegistry(":memory:") as registry:
        manifest_core = ExperimentManifest.from_dict({k: envelope[k] for k in REQUIRED_MANIFEST_FIELDS})
        trial = registry.record_trial(manifest_core, trial_id="empirical-a:0001", status="BLOCKED",
            used_sealed_holdout=False, metrics={"symbols": len(records)}, recorded_at_utc=envelope["created_at_utc"],
            error_message="BLOCKED_EXPLORATORY")
        ledger = dict(trial=asdict(trial), is_holdout_consumed=registry.is_holdout_consumed(manifest_core.holdout_key))
    report = {**GOVERNANCE, "max_trade_date": MAX_TRADE_DATE, "parameters": PARAMETERS,
        "manifest_sha256": envelope["manifest_sha256"], "manifest_provenance": {k: v for k, v in envelope.items() if k != "envelope_sha256"},
        "data_snapshot_version": envelope["data_snapshot_version"], "code_git_commit_sha": envelope["code_git_commit_sha"],
        "code_source_sha256": envelope["code_source_sha256"], "inventory": inventory.audit,
        "universes": universes, "orats_cross_diagnostic": cross_iv,
        "folds": {s: {str(h): d["folds"] for h, d in r["horizons"].items()} for s, r in records.items()},
        "experiment_registry": ledger, "strict_json_allow_nan": False, "secret_scan": "PASSED"}
    report = sanitize_strict_json(compact(report))
    report["report_sha256"] = digest_json(report)
    envelope = seal_manifest({**envelope, "report_sha256": report["report_sha256"]})
    report["envelope_sha256"] = envelope["envelope_sha256"]
    verify_artifacts(envelope, report)
    MANIFEST.write_text(strict_dumps(envelope, pretty=True) + "\n", encoding="utf-8")
    REPORT_JSON.write_text(strict_dumps(report, pretty=True) + "\n", encoding="utf-8")
    REPORT_MD.write_text(render_markdown(report), encoding="utf-8")
    verify_artifacts(strict_loads(MANIFEST.read_text(encoding="utf-8")), strict_loads(REPORT_JSON.read_text(encoding="utf-8")))
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data-root", type=Path)
    parser.add_argument("--catalog-path", type=Path)
    parser.add_argument("--initialize", action="store_true")
    args = parser.parse_args()
    report = run(data_root=args.data_root, catalog_path=args.catalog_path, initialize=args.initialize)
    print(strict_dumps({k: report[k] for k in (*GOVERNANCE, "report_sha256", "manifest_sha256", "data_snapshot_version", "code_git_commit_sha")}))


if __name__ == "__main__":
    main()
