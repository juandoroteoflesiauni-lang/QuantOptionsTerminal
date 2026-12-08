"""Blind ORATS-VRP power gate over the fixed 2021–2022 pilot."""

from __future__ import annotations

import argparse
import hashlib
import json
import math
from collections.abc import Mapping, Sequence
from dataclasses import asdict
from datetime import date, datetime, timezone
from pathlib import Path
from uuid import uuid4

import duckdb
import numpy as np

from avwap_oracle.math_core.nyse_calendar import get_session_bounds
from validation_harness import HoldoutBarrierBreachError, compute_report_sha256, sanitize_strict_json
from volatility_vrp.v2_1 import intraday_features as intraday
from volatility_vrp.v2_1.ledger import PilotLedger
from volatility_vrp.v2_1.panel_hexp import (
    DECAYS, FAMILY_SIZES, MIN_LEVEL, MIN_POOL_TRAIN, POOL_BY_UNIVERSE, POOL_LOG_HAR, POOL_NAMES, RIDGES,
    _pool_training, _sample, _symbol_baselines, _symbol_series, blind_hac_power, forecast_pooled_duan,
)
from volatility_vrp.v2_1.power_gate import (
    ADMISSIONS, ALPHA, ATR14, PILOT_END, PILOT_SPLIT, PILOT_START, POWER, _guard_dates, _nyse_dates,
    point_losses, project_oos,
)
from volatility_vrp.v2_1.qlike_exp_ridge import QlikeExpRidgeFit, fit_qlike_exp_ridge
from volatility_vrp.v2_2.orats_features import (
    OratsFeatures, OratsSnapshots, build_orats_features, classify_vrp_v2_regimes, load_orats_snapshots,
)


PHASE = "PILOT_POWER_GATE_V2_2_P2"
_REPO = Path(__file__).resolve().parents[5]
_RESEARCH = _REPO / "research/volatility_vrp"
REPORT_PATH = _RESEARCH / "reports/v2_2_p2_power_gate.json"
LEDGER_PATH = _RESEARCH / "ledger/v2_2_trial_ledger.jsonl"
_BACKBONES = ("Pool_HExp_C", "Pool_C_C")
_EXTRAS = ("ln_iv_xern_20d_daily", "asinh_contango", "asinh_r_slp_30", "asinh_skewing")
_DESIGNS = {
    backbone + suffix: (backbone, _EXTRAS[:width], (0, 1, 2, 9) if width else (0, 1, 2))
    for backbone in _BACKBONES
    for suffix, width in (("", 0), ("_ORATS_IV", 1), ("_ORATS_TERM", 2), ("_ORATS_FULL", 4))
}
_PAIRS = {
    model: (POOL_LOG_HAR, ATR14) if model == backbone else (backbone, POOL_LOG_HAR, ATR14)
    for model, (backbone, _, _) in _DESIGNS.items()
}
MRE_V2_2 = {
    "US_FULL": {ATR14: 0.035, POOL_LOG_HAR: 0.020, "Pool_HExp_C": 0.020, "Pool_C_C": 0.020},
    "SPY": {ATR14: 0.050, POOL_LOG_HAR: 0.035, "Pool_HExp_C": 0.035, "Pool_C_C": 0.035},
    "QQQ": {ATR14: 0.050, POOL_LOG_HAR: 0.035, "Pool_HExp_C": 0.035, "Pool_C_C": 0.035},
    "US_INDEX": None,
    "ADR_DUAL": {ATR14: 0.050, POOL_LOG_HAR: 0.035, "Pool_HExp_C": 0.035, "Pool_C_C": 0.035},
}
_REGIMES = ("STRESS_INVERTED", "COMPRESSED_VRP", "NEUTRAL_VRP", "ELEVATED_VRP")
_PILOT_DATE_FIELDS = ("trade_date", "source_trade_date", "available_trade_date", "effective_trade_date")


def _pilot_close() -> int:
    session = get_session_bounds(PILOT_END)
    if session is None:
        raise ValueError("PILOT_END must be an NYSE session")
    return session.rth_close_utc_s


def _guard_pilot_columns(columns, dates, timestamps, utc_seconds, close):
    intraday.assert_pit_columns(columns, date_columns=dates, timestamp_columns=timestamps)
    for name in dates:
        values = np.ma.asarray(columns[name]).astype("datetime64[D]")
        if np.ma.count_masked(values) or np.any(np.isnat(values.data)):
            raise HoldoutBarrierBreachError(f"{name} contains a missing DATE in the pilot result")
        if np.ma.any(values > np.datetime64(PILOT_END)):
            raise HoldoutBarrierBreachError(f"{name} exceeds the pilot cutoff {PILOT_END}")
    for name in (*timestamps, *utc_seconds):
        values = np.ma.asarray(columns[name])
        boundary = np.datetime64(close, "s") if name in timestamps else close
        if np.ma.any(values > boundary):
            raise HoldoutBarrierBreachError(f"{name} exceeds the pilot session close")


def _read_pilot_columns(connection, table, schema, symbol, close, session_closes=None):
    for name in _PILOT_DATE_FIELDS:
        if schema.get(name) != "DATE":
            raise HoldoutBarrierBreachError(f"{table}.{name} must be DATE to enforce the pilot cutoff")
    dates = tuple(name for name, dtype in schema.items() if dtype == "DATE")
    timestamps = tuple(name for name, dtype in schema.items() if dtype.startswith("TIMESTAMP"))
    utc_seconds = tuple(name for name in schema if name == "time" or name.endswith("_utc_s"))
    fields = dict.fromkeys(("symbol", "trade_date", *dates, *timestamps, *utc_seconds,
                           *intraday._TABLE_FIELDS[table]))

    def quoted(name: str) -> str:
        return '"' + name.replace('"', '""') + '"'

    projection = ", ".join(map(quoted, fields))
    source = quoted(table)
    predicates = ["trade_date <= DATE '2026-05-27'", "trade_date <= ?", "trade_date >= ?", "symbol = ?",
                  "NOT (symbol = 'META' AND trade_date < DATE '2022-06-09')",
                  "effective_at_utc_s <= 1779912000", "source_trade_date IS NOT NULL"]
    params = [PILOT_END, PILOT_START, symbol]
    for name in dates:
        if name != "trade_date":
            field = quoted(name)
            if name in ("available_trade_date", "source_trade_date"):
                predicates.append(f"{field} <= ?")
            else:
                predicates.append(f"({field} IS NULL OR {field} <= ?)")
            params.append(PILOT_END)
    for name in timestamps:
        field = quoted(name)
        predicates.append(f"({field} IS NULL OR epoch({field}) <= ?)")
        params.append(close)
    for name in utc_seconds:
        field = quoted(name)
        predicates.append(f"({field} IS NULL OR {field} <= ?)")
        params.append(close)
    if "session_close_utc_s" in schema:
        predicates.append("effective_at_utc_s <= session_close_utc_s")
    else:
        source += (" JOIN (SELECT unnest(?::DATE[]) AS calendar_date,"
                   " unnest(?::BIGINT[]) AS close_utc_s) AS calendar ON calendar.calendar_date = trade_date")
        predicates.append("effective_at_utc_s <= calendar.close_utc_s")
        params[:0] = session_closes
    order = "trade_date, bucket_id" if table == "rth_5m" else "trade_date"
    where = " AND ".join(predicates)
    columns = connection.execute(f"SELECT {projection} FROM {source} WHERE {where} ORDER BY {order}",
                                 params).fetchnumpy()
    _guard_pilot_columns(columns, dates, timestamps, utc_seconds, close)
    return columns


def load_intraday_pilot(catalog: Path | str, symbols: Sequence[str]) -> dict[str, tuple[intraday.Observation, ...]]:
    """Load only pilot vintages, then reuse the intraday aggregation from v2-1."""
    close = _pilot_close()
    result = {}
    with duckdb.connect(intraday._catalog_path(catalog, "V2_1_INTRADAY_CATALOG"), read_only=True,
                        config=intraday._READ_ONLY_CONFIG) as connection:
        bars_schema = intraday._schema(connection, "rth_5m")
        rv_schema = intraday._schema(connection, "daily_rv_intraday")
        session_closes = None
        if "session_close_utc_s" not in bars_schema or "session_close_utc_s" not in rv_schema:
            session_closes = intraday._session_closes(PILOT_END)
        for symbol in dict.fromkeys(symbols):
            bars = _read_pilot_columns(connection, "rth_5m", bars_schema, symbol, close, session_closes)
            rv = _read_pilot_columns(connection, "daily_rv_intraday", rv_schema, symbol, close, session_closes)
            rows = intraday._observations(bars, rv)
            _guard_dates(tuple(row.trade_date for row in rows))
            result[symbol] = rows
    return result


def _guard_orats(snapshots: OratsSnapshots) -> None:
    for table in (snapshots.cores, snapshots.summaries, snapshots.wham):
        for (_, effective), row in table.items():
            if effective > PILOT_END or row.source_trade_date > PILOT_END:
                raise HoldoutBarrierBreachError(f"ORATS vintage exceeds the pilot cutoff {PILOT_END}")


def center_orats_features(features: np.ndarray, log_level: float, centered_cols: Sequence[int]) -> np.ndarray:
    centered = np.array(features, dtype=float, copy=True)
    with np.errstate(over="ignore", invalid="ignore"):
        centered[:, tuple(centered_cols)] -= log_level
    return centered


def _positive(values):
    return np.isfinite(values) & (values > 0)


def normalize_orats_pool_training(features, target, train, log_level, centered_cols):
    if not math.isfinite(log_level):
        return np.empty((0, features.shape[1])), np.empty(0)
    rows = train & np.isfinite(features).all(axis=1) & _positive(target)
    x = center_orats_features(features[rows], log_level, centered_cols)
    with np.errstate(over="ignore", under="ignore", divide="ignore", invalid="ignore"):
        scale = np.exp(log_level)
        y = target[rows] / scale if _positive(scale) else np.full(np.count_nonzero(rows), np.nan)
    valid = np.isfinite(x).all(axis=1) & _positive(y)
    if np.count_nonzero(valid) < MIN_POOL_TRAIN:
        return x[:0], y[:0]
    return x[valid], y[valid]


def predict_orats_pool_rows(fit: QlikeExpRidgeFit, features, log_level, centered_cols) -> np.ndarray:
    result = np.full(len(features), np.nan)
    if fit.reason is not None or not math.isfinite(log_level):
        return result
    x = center_orats_features(features, log_level, centered_cols)
    for i in np.flatnonzero(np.isfinite(x).all(axis=1)):
        result[i] = fit.predict(x[i:i + 1]).variance[0]
    with np.errstate(over="ignore", under="ignore", invalid="ignore"):
        result *= np.exp(log_level)
    return np.where(_positive(result), result, np.nan)


def design_orats_features(backbones: Mapping[str, np.ndarray], orats: OratsFeatures) -> dict[str, np.ndarray]:
    return {model: np.column_stack((backbones[backbone], *(getattr(orats, name) for name in extra)))
            if extra else backbones[backbone] for model, (backbone, extra, _) in _DESIGNS.items()}


def paired_power_cell(base, candidate, *, horizon, projected, mre, blind_baseline: bool = False):
    common = np.isfinite(base) & np.isfinite(candidate)
    counts = common.sum(axis=1)
    keep = counts > 0
    active = counts[keep]
    b, c = np.full(len(counts), np.nan), np.full(len(counts), np.nan)
    b[keep] = np.sum(base, axis=1, where=common)[keep] / active
    c[keep] = np.sum(candidate, axis=1, where=common)[keep] / active
    corr = np.corrcoef(b[keep], c[keep])[0, 1] if (
        active.size > 1 and np.any(b[keep] != b[keep][0]) and np.any(c[keep] != c[keep][0])
    ) else math.nan
    hac = blind_hac_power(b, c, projected=projected, max_lag=horizon - 1, mre=mre)
    hac_auto = blind_hac_power(b, c, projected=projected, max_lag=None, mre=mre)
    if blind_baseline:
        suppressed = dict.fromkeys(("gamma_0", "omega", *(f"mde_abs_{family}" for family in FAMILY_SIZES)))
        hac.update(suppressed)
        hac_auto.update(suppressed)
    return {
        "n_eval_dates": len(counts), "n_paired_dates": int(active.size), "n_empty_dates": int((~keep).sum()),
        "active_symbols": {"min": int(active.min()), "mean": float(active.mean()), "max": int(active.max())}
        if active.size else dict.fromkeys(("min", "mean", "max")),
        "mean_L_base": None if blind_baseline else (float(b[keep].mean()) if active.size else math.nan),
        "corr_losses": float(corr), "mre": mre,
        "hac": hac,
        "hac_auto": hac_auto,
    }


def pilot_vrp_v2_summary(inputs, universes):
    per_symbol = {}
    for ticker, (premium, contango) in inputs.items():
        premium, contango = np.asarray(premium, dtype=float), np.asarray(contango, dtype=float)
        regime = classify_vrp_v2_regimes(premium, contango, min_history=40).regime
        finite = np.isfinite(premium)
        paired = finite & np.isfinite(contango)
        negative_premium, negative_contango = premium < 0, contango < 0
        per_symbol[ticker] = {
            "n_symbol_dates": len(premium), "n_finite_log_vrp_20d": int(finite.sum()),
            "n_evaluated": int((regime != "UNAVAILABLE").sum()), "n_finite_pairs": int(paired.sum()),
            "log_vrp_20d_negative": int((paired & negative_premium).sum()),
            "contango_negative": int((paired & negative_contango).sum()),
            "both_negative": int((paired & negative_premium & negative_contango).sum()),
            **{name: int((regime == name).sum()) for name in _REGIMES},
        }
    report = {}
    negative = ("log_vrp_20d_negative", "contango_negative", "both_negative")
    for universe, members in universes.items():
        totals = {key: sum(per_symbol[ticker][key] for ticker in members) for key in (
            "n_symbol_dates", "n_finite_log_vrp_20d", "n_evaluated", "n_finite_pairs", *negative, *_REGIMES,
        )}
        evaluated, paired = totals["n_evaluated"], totals["n_finite_pairs"]
        report[universe] = {
            **{key: value for key, value in totals.items() if key.startswith("n_")},
            "n_unavailable": totals["n_symbol_dates"] - evaluated,
            "regimes": {name: {"count": totals[name], "rate": totals[name] / evaluated if evaluated else None}
                        for name in _REGIMES},
            **{f"rate_{name}": totals[name] / paired if paired else None for name in negative},
        }
    return report


def _fill_pool_har(samples, members, panel, columns):
    eligible, x, y = _pool_training(samples, members, "Pool_C_A")
    if not eligible:
        return
    pool_samples = [samples[ticker] for ticker in eligible]
    sizes = [len(sample.eval_idx) for sample in pool_samples]
    x_eval = np.concatenate([s.symbol.series.c_a[s.eval_idx] for s in pool_samples])
    levels = np.repeat([s.symbol.log_level for s in pool_samples], sizes)
    predictions = forecast_pooled_duan(x, y, x_eval, levels)
    for ticker, sample, pred in zip(eligible, pool_samples, np.split(predictions, np.cumsum(sizes)[:-1]), strict=True):
        panel[sample.calendar_idx, columns[ticker]] = point_losses(sample.target[sample.eval_idx], pred)


def _loss_panels(samples, features, universes, columns, n_dates):
    shape = (n_dates, len(columns))
    baselines = {model: np.full(shape, np.nan) for model in (POOL_LOG_HAR, ATR14)}
    candidates = {ridge: {model: np.full(shape, np.nan) for model in _DESIGNS} for ridge in RIDGES}
    counts = {}
    for ticker, sample in samples.items():
        _, atr = _symbol_baselines(sample)
        baselines[ATR14][sample.calendar_idx, columns[ticker]] = point_losses(sample.target[sample.eval_idx], atr)
    for pool in POOL_NAMES:
        members = universes[pool]
        _fill_pool_har(samples, members, baselines[POOL_LOG_HAR], columns)
        for model, (_, _, centered_cols) in _DESIGNS.items():
            eligible = {}
            for ticker in members:
                sample = samples[ticker]
                x, y = normalize_orats_pool_training(features[ticker][model], sample.target, sample.train,
                                                     sample.symbol.log_level, centered_cols)
                if y.size:
                    eligible[ticker] = (x, y)
            counts[pool, model] = (len(eligible), sum(len(y) for _, y in eligible.values()))
            if not eligible:
                continue
            xs, ys = zip(*eligible.values(), strict=True)
            x_train, y_train = np.concatenate(xs), np.concatenate(ys)
            for ridge in RIDGES:
                fit = fit_qlike_exp_ridge(x_train, y_train, ridge_lambda=ridge)
                for ticker in eligible:
                    sample = samples[ticker]
                    idx = sample.eval_idx
                    pred = predict_orats_pool_rows(fit, features[ticker][model][idx], sample.symbol.log_level,
                                                   centered_cols)
                    candidates[ridge][model][sample.calendar_idx, columns[ticker]] = point_losses(sample.target[idx], pred)
    return baselines, candidates, counts


def _pilot_cells(data, snapshots, universes, projection):
    columns = {ticker: i for i, ticker in enumerate(data)}
    eval_dates = _nyse_dates(PILOT_SPLIT, PILOT_END)
    cells, summary = [], None
    for admission in ADMISSIONS:
        symbols = _symbol_series(data, admission)
        orats = {ticker: build_orats_features(symbol.series, snapshots, symbol=ticker)
                 for ticker, symbol in symbols.items()}
        features = {ticker: design_orats_features(symbol.features, orats[ticker]) for ticker, symbol in symbols.items()}
        if admission == "primary":
            summary = pilot_vrp_v2_summary({ticker: (rows.log_vrp_20d, rows.contango) for ticker, rows in orats.items()},
                                           universes)
        for horizon in intraday.HORIZONS:
            dates = eval_dates[:-horizon]
            by_date = {day: i for i, day in enumerate(dates)}
            samples = {ticker: _sample(symbol, horizon, by_date) for ticker, symbol in symbols.items()}
            baselines, candidates, counts = _loss_panels(samples, features, universes, columns, len(dates))
            projected = projection["T_oos_proj"][str(horizon)]
            for universe, members in universes.items():
                pool = POOL_BY_UNIVERSE[universe]
                idx = [columns[ticker] for ticker in members]
                for ridge, panels in candidates.items():
                    for model, allowed in _PAIRS.items():
                        n_symbols, n_rows = counts[pool, model]
                        for baseline in allowed:
                            base = baselines[baseline] if baseline in baselines else panels[baseline]
                            thresholds = MRE_V2_2[universe]
                            mre = None if thresholds is None else thresholds[baseline]
                            cells.append({
                                "universe": universe, "pool": POOL_NAMES[pool], "horizon": horizon, "model": model,
                                "baseline": baseline, "admission": admission, "ridge_lambda": ridge,
                                "T_oos_proj": projected, "n_train_symbols": n_symbols, "n_pool_train": n_rows,
                                **paired_power_cell(base[:, idx], panels[model][:, idx], horizon=horizon,
                                                    projected=projected, mre=mre,
                                                    blind_baseline=baseline in _BACKBONES),
                            })
    return cells, summary


def _code_sha() -> str:
    paths = (
        *(_RESEARCH / "src/volatility_vrp/v2_1" / f"{name}.py" for name in
          ("intraday_features", "power_gate", "panel_hexp", "qlike_exp_ridge", "ledger")),
        Path(__file__), Path(__file__).with_name("orats_features.py"),
        _REPO / "research/avwap_oracle/src/avwap_oracle/math_core/nyse_calendar.py",
        _REPO / "research/structural_context/src/structural_context/volatility_estimators.py",
        *(_REPO / "research/validation_harness/src/validation_harness" / f"{name}.py" for name in
          ("metrics", "inference", "manifest", "causal")),
    )
    return compute_report_sha256({path.resolve().relative_to(_REPO).as_posix():
                                  hashlib.sha256(path.read_text(encoding="utf-8").encode()).hexdigest() for path in paths})


def _pilot_data_hashes(data, snapshots):
    intraday_data = {ticker: [asdict(row) | {"trade_date": row.trade_date.isoformat()} for row in rows]
                     for ticker, rows in data.items()}
    orats_data = {name: [{"symbol": ticker, "effective_trade_date": effective.isoformat(), **asdict(row),
                          "source_trade_date": row.source_trade_date.isoformat()}
                         for (ticker, effective), row in sorted(getattr(snapshots, name).items())]
                  for name in ("cores", "summaries", "wham")}
    return {"intraday": compute_report_sha256(intraday_data), "orats": compute_report_sha256(orats_data)}


def _append_ledger(ledger, report):
    # A terminal-only event stream has one run row and one row per blind cell.
    parent = uuid4().hex
    stamped = datetime.now(timezone.utc).isoformat()
    ledger._append({**ledger.provenance, "event": "P2_RUN", "trial_id": parent, "parent_trial_id": None,
                    "recorded_at_utc": stamped, "status": "COMPLETED", "n_cells": len(report["cells"]),
                    "results_sha256": report["report_sha256"]})
    for cell in report["cells"]:
        identity = {name: cell[name] for name in ("admission", "horizon", "universe", "ridge_lambda", "model", "baseline")}
        ledger._append({**ledger.provenance, **identity, "event": "P2_CELL", "trial_id": uuid4().hex,
                        "parent_trial_id": parent, "recorded_at_utc": stamped,
                        "verdict": cell["hac"]["verdict"], "reason_code": cell["hac"]["reason_code"],
                        "results_sha256": compute_report_sha256(cell)})


def run_pilot(intraday_catalog, orats_catalog, *, report_path: Path = REPORT_PATH, ledger_path: Path = LEDGER_PATH):
    if report_path.exists() or ledger_path.exists():
        raise FileExistsError("P2 pilot artifacts already exist")
    approved = intraday.load_universes()
    universes = {name: approved[name] for name in POOL_BY_UNIVERSE}
    symbols = tuple(dict.fromkeys(ticker for members in universes.values() for ticker in members))
    data = load_intraday_pilot(intraday_catalog, symbols)
    snapshots = load_orats_snapshots(orats_catalog, through=PILOT_END, symbols=symbols)
    _guard_orats(snapshots)
    projection = project_oos()
    cells, summary = _pilot_cells(data, snapshots, universes, projection)
    config = {
        "experiment": "v2-2/P2", "pilot": {"start": PILOT_START.isoformat(), "end": PILOT_END.isoformat(),
                                           "split": PILOT_SPLIT.isoformat()},
        "projection": projection, "horizons": intraday.HORIZONS, "admission_modes": ADMISSIONS, "ridge_lambdas": RIDGES,
        "models": {model: {"backbone": backbone, "orats_fields": extra, "centered_cols": centered_cols}
                   for model, (backbone, extra, centered_cols) in _DESIGNS.items()},
        "baselines_by_model": _PAIRS, "MRE_V2_2": MRE_V2_2, "alpha_one_sided": ALPHA, "target_power": POWER,
        "family_sizes": FAMILY_SIZES, "pool_by_universe": POOL_BY_UNIVERSE, "hexp_decays": DECAYS,
        "min_level_sessions": MIN_LEVEL, "min_pool_train_rows": MIN_POOL_TRAIN,
    }
    data_hashes = _pilot_data_hashes(data, snapshots)
    ledger = PilotLedger(ledger_path, manifest_sha256=compute_report_sha256({**config, "universes": universes}),
                         code_sha=_code_sha(), data_sha256=compute_report_sha256(data_hashes))
    ledger.provenance["phase"] = PHASE
    report = sanitize_strict_json({
        "schema_version": 1, **ledger.provenance, "config": config, "universes": universes,
        "pilot_input_sha256": data_hashes, "pilot_vrp_v2_summary": summary, "cells": cells,
    })
    report["report_sha256"] = compute_report_sha256(report)
    encoded = json.dumps(report, sort_keys=True, indent=2, allow_nan=False) + "\n"
    ledger_path.parent.mkdir(parents=True, exist_ok=True)
    with ledger_path.open("xb"):
        pass
    report_created = False
    try:
        _append_ledger(ledger, report)
        with report_path.open("x", encoding="utf-8", newline="\n") as handle:
            report_created = True
            handle.write(encoded)
    except BaseException:
        ledger_path.unlink()
        if report_created:
            report_path.unlink()
        raise
    return report


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--intraday-catalog", required=True, type=Path)
    parser.add_argument("--orats-catalog", required=True, type=Path)
    args = parser.parse_args()
    report = run_pilot(args.intraday_catalog, args.orats_catalog)
    print(f"P2 pilot: {len(report['cells'])} blind cells, report_sha256={report['report_sha256']}")


if __name__ == "__main__":
    main()
