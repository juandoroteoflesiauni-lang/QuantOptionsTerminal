"""Atomic, preregistered v2-2 holdout for volatility and tail forecasts."""

from __future__ import annotations

import argparse
from bisect import bisect_left
from collections.abc import Mapping, Sequence
from contextlib import contextmanager
from dataclasses import asdict, fields
from datetime import date, datetime, timedelta, timezone
from functools import lru_cache
import hashlib
import json
import math
import os
from pathlib import Path

import duckdb
import numpy as np
from scipy.special import ndtr
import yaml

from validation_harness import HoldoutBarrierBreachError, compute_report_sha256, sanitize_strict_json
from validation_harness.inference import romano_wolf_stepdown_pvals
from validation_harness.manifest import ExperimentManifest, ExperimentRegistry, SealedHoldoutAlreadyConsumedError
from volatility_vrp.v2_1 import intraday_features as intraday
from volatility_vrp.v2_1.oos_validation import _hac_se, _levels, _pointwise_loss, purged_train
from volatility_vrp.v2_1.power_gate import calibrate_atr14, forecast_atr14
from volatility_vrp.v2_1.purged_pbo import purged_pbo
from volatility_vrp.v2_1.qlike_exp_ridge import fit_qlike_exp_ridge
from volatility_vrp.v2_2 import fhs_bgk as p5a
from volatility_vrp.v2_2 import fhs_bgk_oos_validation as p5c
from volatility_vrp.v2_2 import fhs_bgk_power_gate as p5b
from volatility_vrp.v2_2 import fhs_bgk_refined_pilot as pilot
from volatility_vrp.v2_2 import orats_features as orats
from volatility_vrp.v2_2 import orats_oos_validation as p3
from avwap_oracle.math_core.nyse_calendar import get_session_bounds

SEALED_HOLDOUT_START = date(2026, 5, 28)
SEALED_HOLDOUT_END = date(2026, 11, 24)
SEALED_HOLDOUT_MAX_UTC_S = 1795554000
SEALED_HOLDOUT_WINDOW = f"{SEALED_HOLDOUT_START}..{SEALED_HOLDOUT_END}"
CUTOFF = intraday.MAX_TRADE_DATE
_PRELOCKED = object()
PILOT_START, EVAL_START = p3.PILOT_START, pilot.EVAL_START
MANIFEST_SHA256 = "95233df6b0050708e60b6e2c168c394c8ca5fb35277a9cf980a6955ed3479b64"
P3_REPORT_SHA256 = "7a6e40f6a36b1069f9b22841d08f7a89c9621e214728c3f934799d821b68e4e3"
P5C_REPORT_SHA256 = "113066b03ea311cc0342d7b9e4da2f68fc9372213e17f6b3fd2a3d37f40ff6bd"
P5D_PILOT_REPORT_SHA256 = "e8fc5f2c44a6bbfc20178f86a2b462e4a05a7dea2abff529075dd7a75668f4f1"
P5D_PILOT_LEDGER_SHA256 = "066936e263babb5f8221b904029d1ad0286dc443d369885b75e6c1931c169320"
P3_REPORT_LF_SHA256 = "f97ba6c998a03a5d3cb75630c65fc860ddad06a454408984129144c2d416c980"
P5C_REPORT_LF_SHA256 = "c90202c4e28789792d7b3ff25be17f0d23a2278fde9f1fcd6666481097222d9e"
P5D_PILOT_REPORT_LF_SHA256 = "a865a6f482ce8d206ad0b4234d5253b6bf67bb0e295e9fcd054463bd5be51f87"

RESEARCH = p5c.RESEARCH
MANIFEST = RESEARCH / "manifests/v2_2_bundle_shot_prereg.yaml"
REPORT = RESEARCH / "reports/v2_2_bundle_shot_report.json"
LEDGER = RESEARCH / "ledger/v2_2_bundle_shot_ledger.jsonl"
LOCK = RESEARCH / "ledger/v2_2_bundle_shot_holdout_lock.jsonl"
REGISTRY = RESEARCH / "ledger/qot_holdout_registry.duckdb"
COVERAGE_UNIVERSES = ("US_FULL", "SPY", "QQQ")
CATALOG_CONFIG = {**intraday._READ_ONLY_CONFIG, "enable_external_access": "false"}
DOMAINS = ("VOL_FORECAST", "TAIL_CONES_VRP")
UNIVERSES = ("SPY", "QQQ", "US_INDEX", "US_FULL", "ADR_DUAL")
LEGS = ("vol_forecast", "bgk_eod", "cones")
HORIZONS = intraday.HORIZONS
CC, HEXP, ATR, RW = p5c.CC, p5c.HEXP, p5c.ATR, p5c.RW
CC_CLEAN, HEXP_CLEAN, CC_ERN, HEXP_ERN = pilot.CC_CLEAN, pilot.HEXP_CLEAN, pilot.CC_ERN, pilot.HEXP_ERN
REFINED = (CC_CLEAN, HEXP_CLEAN, CC_ERN, HEXP_ERN)
BACKBONES = (*REFINED, CC, HEXP, ATR, RW)


def _sealed_bytes(path, expected):
    raw = path.read_bytes()
    if b"\r" in raw or not raw.endswith(b"\n") or hashlib.sha256(raw).hexdigest() != expected:
        raise ValueError(f"{path.name}: exact LF SHA-256 seal mismatch")
    return raw


def _verify_parent(path, lf_sha, canonical_sha, *, pilot_only=False):
    report = json.loads(_sealed_bytes(path, lf_sha), parse_constant=p3._reject_json_constant,
                        object_pairs_hook=p3._unique_object)
    if (report.pop("report_sha256", None) != canonical_sha or compute_report_sha256(report) != canonical_sha
            or report["holdout_access"] is not False or (pilot_only and report["oos_access"] is not False)):
        raise ValueError(f"{path.name}: canonical report seal mismatch")


def read_manifest(path=MANIFEST):
    spec = yaml.safe_load(_sealed_bytes(path, MANIFEST_SHA256))
    _verify_parent(p3.REPORT, P3_REPORT_LF_SHA256, P3_REPORT_SHA256)
    _verify_parent(p5c.REPORT, P5C_REPORT_LF_SHA256, P5C_REPORT_SHA256)
    _verify_parent(pilot.REPORT_PATH, P5D_PILOT_REPORT_LF_SHA256, P5D_PILOT_REPORT_SHA256, pilot_only=True)
    if _sealed_bytes(pilot.LEDGER_PATH, P5D_PILOT_LEDGER_SHA256).count(b"\n") != 657:
        raise ValueError("Expected 657 rows in the P5d pilot ledger")
    return spec


@contextmanager
def _transaction(registry):
    registry._execute("BEGIN TRANSACTION")
    try:
        yield
        registry._execute("COMMIT")
    except BaseException:
        registry._execute("ROLLBACK")
        raise


def _manifests(spec, timestamp):
    window = tuple(SEALED_HOLDOUT_WINDOW.split(".."))
    for universe in UNIVERSES:
        for domain in DOMAINS:
            vol = domain == DOMAINS[0]
            yield ExperimentManifest(
                experiment_id=spec["experiment_id"], version="v2-2", created_at_utc=timestamp,
                author="QuantOptionsTerminal", hypothesis=f"Evaluate the frozen v2-2 {domain} models",
                phase="HOLD_OUT_EVALUATION", universe_id=f"{universe}:{domain}",
                universe_selection_mode="RETROSPECTIVE_QUOTA",
                feature_ids=("CC_C", "ORATS_FULL_CLEAN", "ATR14", "RW21"),
                target_definition="Forward realized variance" if vol else "Forward log returns and price excursions",
                horizon_bars=2, train_window=(PILOT_START.isoformat(), CUTOFF.isoformat()),
                validation_window=(EVAL_START.isoformat(), CUTOFF.isoformat()), sealed_holdout=window,
                split_scheme="Purged two-period walk-forward, 21 sessions per refit",
                primary_metric="qlike" if vol else "mean_logloss_8b",
                secondary_metrics=() if vol else ("mean_pinball_7q", "mean_brier_8b"),
                multiple_testing_control="Joint Romano-Wolf and Holm (K=6), SPA and confirmatory MCS",
                decision_thresholds={"max_p": spec["inference"]["max_p"], "mcs_min_p": spec["inference"]["mcs_min_p"]},
                random_seed=spec["inference"]["bootstrap_seed"],
            )


def _prelock(registry, manifests, symbols, timestamp):
    pairs = [(symbol, domain, SEALED_HOLDOUT_WINDOW) for symbol in symbols for domain in DOMAINS]
    if len(set(pairs)) != 112 or len(manifests) != 10:
        raise ValueError("Expected 112 symbol/domain locks and 10 universe/domain locks")
    with _transaction(registry):
        registry._execute("""
            CREATE TABLE IF NOT EXISTS symbol_domain_holdout_locks (
                symbol VARCHAR, domain VARCHAR, holdout_window VARCHAR, experiment_id VARCHAR NOT NULL,
                locked_at_utc VARCHAR NOT NULL, PRIMARY KEY (symbol, domain, holdout_window)
            )
        """)
        conflict = registry._execute("""
            SELECT symbol, domain FROM symbol_domain_holdout_locks
            WHERE holdout_window = ? AND symbol = ANY(?) AND domain = ANY(?)
            LIMIT 1
        """, (SEALED_HOLDOUT_WINDOW, list(symbols), list(DOMAINS))).fetchone()
        if conflict or any(registry.is_holdout_consumed(item.holdout_key) for item in manifests):
            raise SealedHoldoutAlreadyConsumedError(f"Bundle lock already exists for {SEALED_HOLDOUT_WINDOW}")
        run_id = manifests[0].experiment_id
        records = []
        for symbol, domain, window in pairs:
            registry._execute("INSERT INTO symbol_domain_holdout_locks VALUES (?, ?, ?, ?, ?)",
                              (symbol, domain, window, run_id, timestamp))
            records.append(dict(kind="symbol_domain", symbol=symbol, domain=domain, holdout_window=window,
                                experiment_id=run_id, locked_at_utc=timestamp))
        for item in manifests:
            trial = registry.record_trial(item, trial_id=f"{run_id}:prelock:{item.universe_id}",
                                          status="ABORTED", used_sealed_holdout=True, recorded_at_utc=timestamp)
            universe, domain = item.universe_id.split(":")
            records.append(dict(kind="manifest", universe=universe, domain=domain,
                                holdout_key=item.holdout_key, trial_id=trial.trial_id,
                                manifest_sha256=item.canonical_sha256(), locked_at_utc=timestamp))
    return records


def _strict_bytes(payload):
    return (json.dumps(sanitize_strict_json(payload), sort_keys=True, allow_nan=False) + "\n").encode("utf-8")


def _write_exclusive(path, raw):
    with path.open("xb") as stream:
        stream.write(raw)
        stream.flush()
        os.fsync(stream.fileno())


def _check_cutoff(through):
    if through > SEALED_HOLDOUT_END:
        raise HoldoutBarrierBreachError(f"Requested PIT date {through} exceeds {SEALED_HOLDOUT_END}")


def _close(through):
    _check_cutoff(through)
    while (bounds := get_session_bounds(through)) is None:
        through -= timedelta(days=1)
    return min(bounds.rth_close_utc_s, SEALED_HOLDOUT_MAX_UTC_S)


def _assert_pit(columns, through, close, date_columns, timestamps=()):
    for name, column in columns.items():
        values = np.ma.asarray(column)
        if name in date_columns or name.endswith("_date"):
            invalid = values.astype("datetime64[D]") > np.datetime64(through)
        elif name in timestamps or values.dtype.kind == "M":
            invalid = values > np.datetime64(close, "s")
        elif name == "time" or name.endswith("_utc_s"):
            invalid = values > close
        else:
            continue
        if np.ma.any(invalid):
            raise HoldoutBarrierBreachError(f"{name} exceeds the PIT cutoff {through}")
    if "effective_at_utc_s" in columns:
        effective = np.ma.asarray(columns["effective_at_utc_s"])
        closes = (columns["session_close_utc_s"], columns["nyse_close_utc_s"])
        if np.ma.is_masked(effective) or any(np.ma.any(effective > close) for close in closes):
            raise HoldoutBarrierBreachError("Missing effective time or effective time after session close")


@lru_cache(maxsize=8)
def _calendar(through):
    days, closes = intraday._session_closes(through)
    opens = tuple(get_session_bounds(day).rth_open_utc_s for day in days)
    return tuple(days), opens, tuple(closes)


def _read_intraday(connection, table, schema, through, symbol):
    days = tuple(name for name, dtype in schema.items() if dtype == "DATE")
    timestamps = tuple(name for name, dtype in schema.items() if dtype.startswith("TIMESTAMP"))
    seconds = tuple(name for name in schema if name == "time" or name.endswith("_utc_s"))
    fields_to_read = dict.fromkeys(("symbol", "trade_date", *days, *timestamps, *seconds,
                                  *intraday._TABLE_FIELDS[table]))
    selection = ", ".join(f'"{name}"' for name in fields_to_read)
    close = _close(through)
    calendar_days, _, calendar_closes = _calendar(through)
    source = (f'"{table}" JOIN (SELECT unnest(?::DATE[]) AS nyse_date, '
              "unnest(?::BIGINT[]) AS nyse_close_utc_s) AS calendar ON nyse_date = trade_date")
    selection += ", nyse_close_utc_s"
    if "session_close_utc_s" not in schema:
        selection += ", nyse_close_utc_s AS session_close_utc_s"
        catalog_close_filter = ""
    else:
        catalog_close_filter = "AND effective_at_utc_s <= session_close_utc_s"
    params = [list(calendar_days), list(calendar_closes), through, symbol, SEALED_HOLDOUT_MAX_UTC_S, close]
    filters = []
    for name in ("source_trade_date", "available_trade_date", "effective_trade_date"):
        if name in schema:
            filters.append(f"AND ({name} IS NULL OR {name} <= ?)" if name == "effective_trade_date"
                           else f"AND {name} <= ?")
            params.append(through)
    order = "trade_date, bucket_id" if table == "rth_5m" else "trade_date"
    columns = connection.execute(f"""
        SELECT {selection} FROM {source}
        WHERE trade_date <= ? AND symbol = ?
          AND effective_at_utc_s <= ? AND effective_at_utc_s <= ?
          AND effective_at_utc_s <= nyse_close_utc_s
          {catalog_close_filter}
          AND NOT (symbol = 'META' AND trade_date < DATE '2022-06-09')
          {' '.join(filters)}
        ORDER BY {order}
    """, params).fetchnumpy()
    _assert_pit(columns, through, close, days, timestamps)
    return columns


def _load_holdout_sources(intraday_catalog, orats_catalog, symbols, through, *, prelock=None):
    _check_cutoff(through)
    if through > CUTOFF and prelock is not _PRELOCKED:
        raise HoldoutBarrierBreachError("A sealed catalog read requires durable prelock acquisition")
    observations, extrema = {}, {}
    with duckdb.connect(intraday._catalog_path(intraday_catalog, "V2_1_INTRADAY_CATALOG"),
                        read_only=True, config=CATALOG_CONFIG) as connection:
        bars_schema = intraday._schema(connection, "rth_5m")
        rv_schema = intraday._schema(connection, "daily_rv_intraday")
        for symbol in dict.fromkeys(symbols):
            bars = _read_intraday(connection, "rth_5m", bars_schema, through, symbol)
            rv = _read_intraday(connection, "daily_rv_intraday", rv_schema, through, symbol)
            observations[symbol] = _observations(bars, rv)
            extrema[symbol] = _session_extrema(bars, through)
    close = _close(through)
    with duckdb.connect(intraday._catalog_path(orats_catalog, "V2_1_DAILY_CATALOG"),
                        read_only=True, config=CATALOG_CONFIG) as connection:
        snapshots = orats.OratsSnapshots(*(
            _read_orats(connection, table, row, through, close, symbols)
            for table, row in (("orats_cores", orats.CoreSnapshot), ("orats_summaries", orats.SummarySnapshot),
                               ("orats_wham", orats.WhamSnapshot))
        ))
    return observations, extrema, snapshots


def _read_orats(
    connection: duckdb.DuckDBPyConnection,
    table: str,
    snapshot_type: type,
    through: date,
    close_utc_s: int,
    symbols: Sequence[str],
) -> dict:
    _check_cutoff(through)
    numeric_fields = tuple(field.name for field in fields(snapshot_type) if field.name != "source_trade_date")
    date_fields = orats._SESSION_DATES
    days, opens, closes = _calendar(through)
    params: list[object] = [list(days[:-1]), list(days[1:]), list(opens[1:]), list(closes[1:]),
                            through, SEALED_HOLDOUT_MAX_UTC_S, through, through, through, list(symbols)]
    if table == "orats_wham":
        date_fields = (*date_fields, "hv_as_of")
        quote_field = "wham_quote_utc_s"
        quote_projection = f"epoch(wham_quote_ts_et) AS {quote_field}"
        timing_filter = """
            AND (hv_as_of IS NULL OR hv_as_of <= ?)
            AND (hv_as_of IS NULL OR hv_as_of <= source_trade_date)
            AND (wham_quote_ts_et IS NULL OR (epoch(wham_quote_ts_et) <= ?
                                             AND epoch(wham_quote_ts_et) <= ?
                                             AND epoch(wham_quote_ts_et) <= effective_at_utc_s))
        """
        params.append(through)
    else:
        quote_field = "source_quote_ts_utc_s"
        quote_projection = quote_field
        timing_filter = """
            AND (source_quote_ts_utc_s IS NULL OR (source_quote_ts_utc_s <= ?
                                                 AND source_quote_ts_utc_s <= ?
                                                 AND source_quote_ts_utc_s <= effective_at_utc_s))
        """
    params.extend((SEALED_HOLDOUT_MAX_UTC_S, close_utc_s))
    projection = ", ".join(f'"{name}"' for name in ("symbol", *date_fields, *numeric_fields))
    columns = connection.execute(
        f"""
        SELECT {projection}, {quote_projection}, effective_at_utc_s, session_close_utc_s,
               session_close_utc_s AS nyse_close_utc_s
        FROM "{table}"
        JOIN (SELECT unnest(?::DATE[]) AS source_session, unnest(?::DATE[]) AS next_session,
                     unnest(?::BIGINT[]) AS effective_at_utc_s, unnest(?::BIGINT[]) AS session_close_utc_s
        ) AS calendar ON source_session = source_trade_date AND next_session = effective_trade_date
        WHERE trade_date <= ?
          AND effective_at_utc_s <= ?
          AND effective_at_utc_s <= session_close_utc_s
          AND source_trade_date <= ?
          AND available_trade_date <= ?
          AND effective_trade_date IS NOT NULL
          AND effective_trade_date <= ?
          AND effective_trade_date > source_trade_date
          AND available_trade_date <= effective_trade_date
          AND availability_status = 'AVAILABLE'
          AND availability_timing = 'NEXT_SESSION_OPEN'
          AND pit_eligible = TRUE AND is_quality_eligible = TRUE
          AND NOT (symbol = 'META' AND trade_date < DATE '2022-06-09')
          AND symbol = ANY(?)
          {timing_filter}
        """,
        params,
    ).fetchnumpy()
    _assert_pit(columns, through, close_utc_s, date_fields)
    dates = {name: np.ma.asarray(columns[name]).astype("datetime64[D]") for name in date_fields}
    for name, values in dates.items():
        if np.ma.any(values > np.datetime64(through)):
            raise HoldoutBarrierBreachError(f"{table}.{name} exceeds requested cutoff {through}")
    if np.ma.any(np.ma.asarray(columns[quote_field]) > columns["effective_at_utc_s"]):
        raise HoldoutBarrierBreachError(f"{table}.{quote_field} exceeds the effective session open")

    source_dates = dates["source_trade_date"]
    effective_dates = dates["effective_trade_date"]
    if (np.ma.count_masked(source_dates) or np.ma.count_masked(effective_dates)
            or np.any(np.isnat(source_dates)) or np.any(np.isnat(effective_dates))
            or np.any(effective_dates <= source_dates)):
        raise HoldoutBarrierBreachError(f"{table} violates strict NEXT_SESSION_OPEN dating")
    available_dates = dates["available_trade_date"]
    if (np.ma.count_masked(available_dates) or np.any(np.isnat(available_dates))
            or np.any(available_dates > effective_dates)):
        raise HoldoutBarrierBreachError(f"{table} requires available_trade_date <= effective_trade_date")
    if table == "orats_wham" and np.ma.any(dates["hv_as_of"] > source_dates):
        raise HoldoutBarrierBreachError(f"{table} requires hv_as_of <= source_trade_date")

    values = [np.ma.asarray(columns[name], dtype=np.float64).filled(np.nan) for name in numeric_fields]
    records: dict = {}
    next_open = dict(zip(days[:-1], days[1:], strict=True))
    for symbol, effective, source, *row in zip(columns["symbol"], effective_dates.astype(date),
                                                source_dates.astype(date), *values, strict=True):
        if next_open.get(source) != effective:
            raise HoldoutBarrierBreachError(f"{table} snapshot skips the next NYSE opening")
        key = (str(symbol), effective)
        if key in records:
            raise ValueError(f"Duplicate {table} snapshot for {key}")
        records[key] = snapshot_type(source, *row)
    return records


def _observations(bars: intraday.Columns, rv: intraday.Columns) -> tuple[intraday.Observation, ...]:
    bar_days = bars["trade_date"].astype("datetime64[D]").astype(date)
    boundaries = np.r_[0, np.flatnonzero(bar_days[1:] != bar_days[:-1]) + 1, len(bar_days)]
    rollups = {}
    prices = np.column_stack([intraday._numeric(bars[key]) for key in intraday.OHLCV])
    for start, end in zip(boundaries[:-1], boundaries[1:]):
        if start == end:
            continue
        day = bar_days[start]
        session = get_session_bounds(day)
        if session is None or session.rth_close_utc_s > SEALED_HOLDOUT_MAX_UTC_S:
            raise HoldoutBarrierBreachError(f"Invalid RTH session {day}")
        span = slice(start, end)
        rollups[day] = intraday._rollup(bars, prices[span], span, session.rth_minutes // 5)

    days = rv["trade_date"].astype("datetime64[D]").astype(date)
    flags = [np.ma.asarray(rv[key]).filled(False) for key in intraday._TABLE_FIELDS["daily_rv_intraday"][:5]]
    variances = [intraday._numeric(rv[key]) for key in intraday._TABLE_FIELDS["daily_rv_intraday"][5:]]
    daily_rv = {day: intraday.DailyRV(*values) for day, *values in zip(days, *flags, *variances)}
    if len(daily_rv) != len(days):
        raise ValueError("Duplicate daily RV session")
    return tuple(intraday.Observation(day, rollups.get(day), daily_rv.get(day))
                 for day in sorted(rollups.keys() | daily_rv.keys()))


def _session_extrema(columns, through: date) -> tuple[p5a.SessionExtrema, ...]:
    days = columns["trade_date"].astype("datetime64[D]").astype(date)
    if np.ma.is_masked(days) or any(day is None or day > through for day in days):
        raise HoldoutBarrierBreachError("rth_5m trade_date exceeds the requested vintage or is missing")
    prices = np.column_stack([intraday._numeric(columns[key]) for key in intraday.OHLCV])
    edges = np.r_[0, np.flatnonzero(days[1:] != days[:-1]) + 1, len(days)]
    result = []
    for start, stop in zip(edges[:-1], edges[1:], strict=True):
        if start == stop:
            continue
        day = days[start]
        bounds = get_session_bounds(day)
        if bounds is None:
            raise ValueError(f"Unexpected RTH session {day}")
        span = slice(start, stop)
        effective = columns["effective_at_utc_s"][span]
        if np.ma.is_masked(effective) or np.any(effective > min(bounds.rth_close_utc_s, SEALED_HOLDOUT_MAX_UTC_S)):
            raise HoldoutBarrierBreachError(f"rth_5m effective time exceeds the close on {day}")
        rollup = intraday._rollup(columns, prices[span], span, bounds.rth_minutes // 5)
        _, high, low, close, _ = rollup.adjusted
        close_max = close_min = np.nan
        if np.isfinite(close):
            raw_closes = prices[span, 3]
            close_max = float(raw_closes.max()) * rollup.split_factor
            close_min = float(raw_closes.min()) * rollup.split_factor
            if not np.isfinite(close_max) or close_min <= 0.0 or low <= 0.0:
                close = close_max = close_min = high = low = np.nan
        result.append(p5a.SessionExtrema(day, close, close_max, close_min, high, low,
                                     rollup.n_bars, rollup.full_grid, rollup.has_session_close))
    return tuple(result)


def _calendar_steps(dates: tuple[date, ...], extension: int) -> np.ndarray:
    """Verify the session grid and extend it with known schedules for censored labels."""
    if not dates:
        return np.empty(0, dtype=np.int64)
    _check_cutoff(max(dates))
    stop = dates[-1]
    day = dates[0]
    scheduled_days, minutes = [], []
    while day <= stop or len(scheduled_days) < len(dates) + extension:
        bounds = get_session_bounds(day)
        if bounds is not None:
            scheduled_days.append(day)
            minutes.append(bounds.rth_minutes // 5)
        day += timedelta(days=1)
    if tuple(scheduled_days[:len(dates)]) != dates:
        raise ValueError("dates must be consecutive NYSE sessions in increasing order")
    return np.r_[0, np.cumsum(minutes, dtype=np.int64)]


def build_intraday_features(
    observations: Sequence[intraday.Observation], *, admission: intraday.AdmissionMode = "primary",
) -> intraday.IntradayFeatures:
    """Evaluate one symbol on its observed NYSE span, including internal missing sessions."""
    if admission not in ("primary", "full_minutes", "exclude_early_close"):
        raise ValueError(f"Unknown admission mode: {admission}")
    by_day = {row.trade_date: row for row in observations}
    if len(by_day) != len(observations):
        raise ValueError("Duplicate symbol session")
    sessions = []
    if by_day:
        first, last = min(by_day), max(by_day)
        _check_cutoff(last)
        for offset in range((last - first).days + 1):
            bounds = get_session_bounds(first + timedelta(days=offset))
            if bounds is not None:
                sessions.append((date.fromisoformat(bounds.trade_date), bounds))
        if not by_day.keys() <= {day for day, _ in sessions}:
            raise ValueError("intraday.Observation falls outside the approved NYSE session grid")

    n = len(sessions)
    adj = np.full((n, len(intraday.OHLCV)), np.nan)
    admitted = np.zeros(n, dtype=bool)
    rs_pos, rs_neg, rv, on_sq, raw_total, r_rth, r_on, r_cc = np.full((8, n), np.nan)
    previous = None
    for i, (day, bounds) in enumerate(sessions):
        obs = by_day.get(day)
        rollup = obs.rollup if obs is not None else None
        daily = obs.rv if obs is not None else None
        if daily is not None and any(math.isinf(value) for value in (daily.intraday, daily.overnight_sq, daily.total)):
            raise ValueError(f"Infinite catalog variance on {day}")
        prior = previous
        previous = rollup
        if rollup is None:
            continue
        adj[i] = rollup.adjusted
        if daily is None or not (daily.pit_eligible and daily.quality_eligible and rollup.full_grid
                                  and math.isfinite(adj[i, 3])):
            continue
        if daily.early_close != bounds.is_early_close:
            raise ValueError(f"Early close disagrees with the NYSE calendar on {day}")
        if admission == "full_minutes" and not daily.full_rth_session:
            continue
        if admission == "exclude_early_close" and bounds.is_early_close:
            continue

        admitted[i] = True
        rs_pos[i], rs_neg[i] = rollup.rs_pos, rollup.rs_neg
        rv[i] = daily.intraday
        intraday._reconcile(rs_pos[i] + rs_neg[i], rv[i], "intraday variance", day)
        r_rth[i] = math.log(rollup.raw[3] / rollup.raw[0])
        if not (daily.overnight_eligible and prior is not None and prior.has_session_close
                and math.isfinite(prior.raw[3])):
            continue
        r_on[i] = math.log(rollup.raw[0] * rollup.split_ratio / prior.raw[3])
        r_cc[i] = r_on[i] + r_rth[i]
        on_sq[i] = daily.overnight_sq
        intraday._reconcile(r_on[i] ** 2, on_sq[i], "overnight square", day)
        if math.isfinite(daily.total) and math.isfinite(rv[i]) and math.isfinite(on_sq[i]):
            total = rv[i] + on_sq[i]
            intraday._reconcile(total, daily.total, "total variance", day)
            raw_total[i] = total

    rv_total = np.where(np.isfinite(raw_total) & (raw_total > 0), raw_total, np.nan)
    rv_week = intraday._strict_window(rv_total, 5)
    atr = intraday.atr_wilder(adj[:, 1], adj[:, 2], adj[:, 3], window=14)
    features = np.column_stack((
        np.log(rv_total), np.log(rv_week), np.log(intraday._strict_window(rv_total, 22)),
        intraday._divide(rs_neg - rs_pos, rv),
        intraday._divide(intraday._strict_window(rs_neg, 5) - intraday._strict_window(rs_pos, 5), intraday._strict_window(rv, 5)),
        intraday._divide(on_sq, rv_total), intraday._divide(intraday._strict_window(on_sq, 5), rv_week),
        intraday._divide(np.minimum(r_cc, 0.0), np.sqrt(rv_total)),
        intraday._divide(np.minimum(intraday._strict_window(r_cc, 5, total=True), 0.0),
                np.sqrt(intraday._strict_window(rv_total, 5, total=True))),
    ))
    return intraday.IntradayFeatures(
        tuple(day for day, _ in sessions), tuple(bounds.rth_close_utc_s for _, bounds in sessions),
        admitted, rs_pos, rs_neg, rv, on_sq, rv_total, r_rth, r_on, r_cc, features,
        intraday._divide(atr, adj[:, 3]) ** 2, intraday._strict_window(rv_total, 21),
        {h: intraday._targets(raw_total, h) for h in intraday.HORIZONS},
    )


def build_excursion_targets(
    dates: Sequence[date],
    observations_by_symbol: Mapping[str, Sequence[intraday.Observation]],
    extrema_by_symbol: Mapping[str, Sequence[p5a.SessionExtrema]],
    *,
    admission: intraday.AdmissionMode = "primary",
    horizons: Sequence[int] = intraday.HORIZONS,
) -> dict[int, p5a.ExcursionTargets]:
    """Return one (session, symbol) panel per horizon, plus a one-dimensional step schedule."""
    dates, horizons = tuple(dates), tuple(horizons)
    if admission not in {"primary", "full_minutes", "exclude_early_close"}:
        raise ValueError(f"Unknown admission mode: {admission}")
    if any(isinstance(h, (bool, np.bool_)) or h not in intraday.HORIZONS for h in horizons):
        raise ValueError(f"Supported horizons: {intraday.HORIZONS}")
    if any(not isinstance(h, (int, np.integer)) for h in horizons):
        raise ValueError("horizons must contain integers")
    if not horizons:
        return {}
    schedule = _calendar_steps(dates, max(horizons))
    symbols = tuple(observations_by_symbol)
    prices = np.full((len(dates), len(symbols), len(p5a._EXTREMA_FIELDS)), np.nan)
    for j, symbol in enumerate(symbols):
        prices[:, j] = p5a._admitted_prices(dates, observations_by_symbol[symbol],
                                        extrema_by_symbol.get(symbol, ()), admission)
    admitted = np.isfinite(prices[:, :, 0])
    result = {}
    for h in horizons:
        # Evaluate only complete paths, so missing sessions never get bridged.
        values = np.full((7, *admitted.shape), np.nan)
        valid = np.zeros(admitted.shape, dtype=bool)
        ends = np.full(admitted.shape, -1, dtype=np.int64)
        for t in range(len(dates) - h):
            good = admitted[t:t + h + 1].all(axis=0)
            base = prices[t, good, 0]
            path = prices[t + 1:t + h + 1, good, :]
            close, close_max, close_min, high, low = path.transpose(2, 0, 1)
            extrema = (close[-1], close.max(axis=0), close.min(axis=0),
                       close_max.max(axis=0), close_min.min(axis=0), high.max(axis=0), low.min(axis=0))
            if not ((extrema[5] >= extrema[3]) & (extrema[3] >= extrema[1])
                    & (extrema[6] <= extrema[4]) & (extrema[4] <= extrema[2])).all():
                raise ValueError(f"Inconsistent monitoring extrema at {dates[t]}")
            extrema = np.asarray(extrema)
            with np.errstate(over="ignore", under="ignore", divide="ignore"):
                ratio = extrema / base
                log_ratio = np.log(ratio)
                unstable = ~np.isfinite(log_ratio)
                if unstable.any():
                    log_ratio[unstable] = (np.log(extrema) - np.log(base))[unstable]
            values[:, t, good] = log_ratio
            valid[t] = good
            ends[t, good] = t + h
        steps = schedule[h + 1:h + len(dates) + 1] - schedule[1:len(dates) + 1]
        result[h] = p5a.ExcursionTargets(symbols, *values, valid, ends, steps)
    return result


def build_panel(data, snapshots: orats.OratsSnapshots, through: date, admission: str) -> p3.Panel:
    _check_cutoff(through)
    if any(row.trade_date > through for rows in data.values() for row in rows):
        raise HoldoutBarrierBreachError("Intraday observation exceeds the requested vintage")
    for table in (snapshots.cores, snapshots.summaries, snapshots.wham):
        if any(not row.source_trade_date < effective <= through for (_, effective), row in table.items()):
            raise HoldoutBarrierBreachError("ORATS snapshot exceeds or contradicts the requested vintage")
    snapshots = _sanitize_snapshots(snapshots)
    dates = p3._nyse_dates(PILOT_START, through)
    positions = {day: i for i, day in enumerate(dates)}
    shape = len(dates), len(data)
    variance, close_returns, atr, rw = np.full((4, *shape), np.nan)
    features = {name: np.full((*shape, 9 + len(extra)), np.nan) for name, (_, extra, _) in p3._DESIGNS.items()}
    features["Pool_C_A"] = np.full((*shape, 3), np.nan)
    orats_panel = {key: np.full(shape, np.nan) for key in p3._ORATS_FIELDS}
    wham_present = np.zeros(shape, dtype=bool)
    y = {h: np.full(shape, np.nan) for h in intraday.HORIZONS}
    ends = {h: np.full(shape, -1, dtype=int) for h in intraday.HORIZONS}
    for j, (ticker, observations) in enumerate(data.items()):
        series = build_intraday_features(observations, admission=admission)
        idx = np.array([positions[day] for day in series.dates], dtype=int)
        total = {row.trade_date: row.rv.total for row in observations if row.rv is not None}
        observed = np.array([total.get(day, math.nan) for day in series.dates])
        finite_zero = np.isfinite(observed) & (series.rv_intraday + series.overnight_sq == 0.0)
        hexp = p3.build_hexp_features(series, np.where(finite_zero, 0.0, series.rv_total))
        metrics = orats.build_orats_features(series, snapshots, symbol=ticker)
        for model, x in p3.design_orats_features({"Pool_HExp_C": hexp, "Pool_C_C": series.c_c}, metrics).items():
            features[model][idx, j] = x
        features["Pool_C_A"][idx, j] = series.c_a
        variance[idx, j], close_returns[idx, j] = series.rv_total, series.r_cc
        atr[idx, j], rw[idx, j] = series.atr14_var_proxy, series.rw21_rv
        for name in p3._ORATS_FIELDS[:-2]:
            orats_panel[name][idx, j] = getattr(metrics, name)
        for day in series.dates:
            wham = snapshots.wham.get((ticker, day))
            if wham is not None:
                i = positions[day]
                wham_present[i, j] = True
                orats_panel["wham_implied_vs_realized_d5"][i, j] = wham.impliedVsRealized_d5
                orats_panel["wham_contango10d"][i, j] = wham.contango10d
        for h, target in series.targets.items():
            good = target.valid & (target.label_end_idx >= 0) & (target.label_end_idx < len(idx))
            y[h][idx[good], j] = target.variance[good]
            ends[h][idx[good], j] = idx[target.label_end_idx[good]]
    return p3.Panel(dates, tuple(data), features, variance, close_returns, atr, rw, y, ends, orats_panel, wham_present)


def _sanitize_snapshots(snapshots):
    clean = pilot.sanitize_positive_iv
    summary = pilot.sanitize_summary_field
    cores = {key: orats.CoreSnapshot(row.source_trade_date, *(float(x) for x in clean(
        [row.or_iv_xern_20d_dec, row.iv_30d_dec, row.ex_ern_iv_30d_dec])), row.or_hv_5d_dec)
        for key, row in snapshots.cores.items()}
    summaries = {key: orats.SummarySnapshot(row.source_trade_date, *(float(x) for x in summary(
        [row.contango, row.r_slp_30, row.skewing]))) for key, row in snapshots.summaries.items()}
    wham = {}
    for key, row in snapshots.wham.items():
        iv, iv_ex_macro = map(float, clean([row.iv_d5, row.ivExMacro_d5]))
        wham[key] = orats.WhamSnapshot(row.source_trade_date, iv, iv_ex_macro, row.hv_d5,
                                     row.impliedVsRealized_d5, row.contango10d)
    return orats.OratsSnapshots(cores, summaries, wham)


def refit_blocks(dates, cadence):
    start = bisect_left(dates, EVAL_START)
    holdout = bisect_left(dates, SEALED_HOLDOUT_START)
    for first, last in ((start, holdout), (holdout, len(dates))):
        for boundary in range(first, last, cadence):
            yield boundary, min(boundary + cadence, last)


def walk_forward(panel, snapshots, universes, horizon, spec):
    start = bisect_left(panel.dates, EVAL_START)
    pools = p5b._pools(universes, panel.symbols)
    by_symbol = [pilot.design_refined_features(
        {CC: panel.features[CC][:, j], HEXP: panel.features[HEXP][:, j]}, panel.dates, snapshots, ticker,
    ) for j, ticker in enumerate(panel.symbols)]
    designs = {name: np.stack([x[name] for x in by_symbol], axis=1) for name in REFINED}
    designs.update({name: panel.features[name] for name in (CC, HEXP)})
    center = dict.fromkeys(REFINED, tuple(spec["backbone_design"]["centered_columns"]))
    center.update({name: p3._DESIGNS[name][2] for name in (CC, HEXP)})
    target, ends = panel.y[horizon], panel.label_end[horizon]
    out = {name: np.full((len(panel.dates) - start, len(panel.symbols)), np.nan) for name in BACKBONES}
    audit = []
    for boundary, stop in refit_blocks(panel.dates, spec["refit_cadence_sessions"]):
        origins = slice(boundary, stop)
        dest = slice(boundary - start, stop - start)
        train = purged_train(target[:boundary], ends[:boundary], boundary)
        levels = _levels(panel.variance, boundary)
        resolved = ends[:boundary][train]
        audit.append({"refit_date": panel.dates[boundary].isoformat(), "through": panel.dates[stop - 1].isoformat(),
                      "max_label_end": panel.dates[resolved.max()].isoformat() if resolved.size else None})
        for model, matrix in designs.items():
            for members in pools.values():
                eligible, x, y = p3._pool_train(matrix[:boundary], target[:boundary], train, levels,
                                                 members, center[model])
                if eligible:
                    fit = fit_qlike_exp_ridge(x, y, ridge_lambda=spec["ridge_primary"])
                    out[model][dest, eligible] = p3.predict_orats_block(
                        fit, matrix[origins, eligible], levels[eligible], center[model],
                    )
        for j, proxy in enumerate(panel.atr.T):
            valid = train[:, j] & p3._positive(proxy[:boundary])
            if valid.sum() >= 30:
                scale = calibrate_atr14(proxy[:boundary][valid], target[:boundary, j][valid])
                out[ATR][dest, j] = forecast_atr14(scale, proxy[origins])
        out[RW][dest] = panel.rw[origins]
    return out, audit


def _finite(*values):
    return all(value is not None and math.isfinite(value) for value in values)


def tail_calibration_gate(hits, counts, violations, bands):
    if not _finite(*hits, *counts, *violations) or min(counts) <= 0:
        return None
    p05, p95 = hits
    observed = (p05, p95, p95 - p05)
    ranges = (bands["p05_hit_rate_range"], bands["p95_hit_rate_range"], bands["interval_90_coverage_range"])
    return (all(value == 0 for value in violations)
            and all(lo <= value <= hi for value, (lo, hi) in zip(observed, ranges, strict=True)))


def guardrail_pass(guards, thresholds):
    if len(guards) != 4 or any(row["in_mcs"] is None or row["strict_atr_win"] is None for row in guards):
        return None
    return (sum(row["in_mcs"] for row in guards) >= thresholds["required_mcs_memberships"]
            and sum(row["strict_atr_win"] for row in guards) >= thresholds["required_strict_atr_wins"])


def _locally_evaluable(leg, row):
    return (_finite(*(row[key] for key in ("rel_gain", "dm_p", "spa_p", "strict_margin", "confirmatory_mcs_p")))
            and row["in_confirmatory_mcs"] is not None
            and (leg != "cones" or row["tail_calibration_gate"] is not None))


def promotion_verdict(leg, rows, guards, spec, vol_verdict=None):
    if (guards is None or len(rows) != 2 or any(not _locally_evaluable(leg, row)
            or not _finite(row["joint_rw_p"], row["joint_holm_p"]) for row in rows)):
        return f"NOT_EVALUABLE_{leg.upper()}"
    economic = [
        row["rel_gain"] >= spec[leg]["mre_primary"] and row["strict_margin"] > 0
        and row["in_confirmatory_mcs"] and (leg != "cones" or row["tail_calibration_gate"])
        for row in rows
    ]
    strict = [good and max(row["joint_rw_p"], row["joint_holm_p"], row["spa_p"]) <= spec["inference"]["max_p"]
              for good, row in zip(economic, rows, strict=True)]
    if all(strict) and guards:
        return "PROMOTE_CONES_GAUSS_UNCONDITIONAL" if leg == "cones" else f"PROMOTE_{leg.upper()}"
    if leg == "cones" and all(economic) and guards and vol_verdict == "PROMOTE_VOL_FORECAST":
        return "PROMOTE_CONES_GAUSS_CONDITIONAL"
    reject = not any(economic if leg == "cones" else strict)
    return f"{'REJECT' if reject else 'MIXED'}_{leg.upper()}"


def joint_alignment(matrix, names, usable):
    """Keep calendar order and intersect dates only after selecting evaluable contrasts."""
    calendar = np.asarray(matrix, dtype=float)
    selected = np.flatnonzero(usable)
    while len(selected):
        candidates = calendar[:, selected]
        complete = candidates[np.isfinite(candidates).all(axis=1)]
        if len(complete) < 3:
            return complete, tuple(names[i] for i in selected)
        # Use the same studentization floor as the frozen Romano-Wolf implementation.
        variable = complete.std(axis=0, ddof=1) / math.sqrt(len(complete)) > 1e-12
        if variable.all():
            return complete, tuple(names[i] for i in selected)
        selected = selected[variable]
    return np.empty((0, 0), dtype=float), ()


def _joint(rows, diffs, spec):
    names = tuple(f"{row['leg']}:H={row['horizon']}" for row in rows)
    statistics = spec["inference"]
    if len(rows) != statistics["joint_fwer_K"]:
        raise ValueError("The confirmatory family must contain exactly six cells")
    matrix = np.column_stack(diffs)
    usable = [_locally_evaluable(row["leg"], row) and row["guardrail_inputs_available"]
              for row in rows]
    complete, kept = joint_alignment(matrix, names, usable)
    block = max(5, round(len(complete)**(1/3)))
    if len(complete) >= 3 and kept:
        result = romano_wolf_stepdown_pvals(complete, names=kept, n_boot=statistics["bootstrap_reps"],
                                             avg_block_len=block, horizon_floor=5,
                                             seed=statistics["bootstrap_seed"])
        adjusted = result.adjusted_p_values
    else:
        result, adjusted = None, {}
    holm = p3.holm_adjust([row["dm_p"] for row in rows])
    for name, row, p_value in zip(names, rows, holm, strict=True):
        row.update(joint_holm_p=float(p_value), joint_rw_p=adjusted.get(name, math.nan))
    return {"K": len(names), "retained": kept, "discarded": tuple(name for name in names if name not in kept),
            "calendar_dates": len(matrix), "common_dates": len(complete) if kept else 0,
            "avg_block_len": block, "result": asdict(result) if result is not None else None}


def _inference_options(spec):
    frozen = spec["inference"]
    return {key: frozen[key] for key in ("bootstrap_reps", "bootstrap_seed", "mcs_min_p")} | {
        "diagnostics": {"cusum_allowance": .5, "cusum_threshold": 5.},
    }


def _comparison(leg, horizon, losses_a, losses_b, membership, spec):
    config = spec[leg]
    options = _inference_options(spec)
    candidate = config["candidate"]
    baseline = config.get("baseline", config.get("part_a_baseline"))
    atr = {"vol_forecast": ATR, "cones": f"{ATR}+GAUSS", "bgk_eod": f"{ATR}+CONT_REFLECT"}[leg]
    family = tuple(config["confirmatory_mcs"])
    stats, diff = p5c._pair(losses_a, membership["US_FULL"], baseline, candidate, horizon)
    spa = p5c._spa_p(losses_a, baseline, tuple(config["part_a_spa_candidates"]), membership["US_FULL"], horizon, options)
    families = {}
    for universe, columns in membership.items():
        fitted = p5c._mcs(losses_b, family, columns, horizon, options)
        p_value = fitted["p_values"][candidate]
        fitted["in_mcs"] = (candidate in fitted["included_names"] and p_value >= options["mcs_min_p"]
                            if _finite(p_value) else None)
        families[universe] = fitted
    primary = families["US_FULL"]
    means = primary["mean_loss"]
    strict_margin = float(np.min([means[name] - means[candidate] for name in config["strict_baselines"]]))
    guards = []
    for universe in spec["guardrails"]["universes"]:
        cell = families[universe]
        a, b = cell["mean_loss"][candidate], cell["mean_loss"][atr]
        guards.append(dict(universe=universe, horizon=horizon, mean_loss=a, mean_loss_atr=b,
                           n_dates=cell["n_dates"], mcs_p=cell["p_values"][candidate],
                           in_mcs=cell["in_mcs"], strict_atr_win=bool(a < b) if _finite(a, b) else None))
    row = dict(leg=leg, horizon=horizon, candidate=candidate, baseline=baseline, **stats, spa_p=spa,
               confirmatory_mcs_p=primary["p_values"][candidate], in_confirmatory_mcs=primary["in_mcs"],
               n_part_b_dates=primary["n_dates"], strict_margin=strict_margin, confirmatory_models=family,
               guardrail_inputs_available=all(g["in_mcs"] is not None and g["strict_atr_win"] is not None
                                              for g in guards))
    return row, diff, guards, families


def _cone_calibration(realized, cone, base, horizon, spec):
    result = p5c._cone_calibration(realized, cone, base, horizon, _inference_options(spec))
    for index, alpha in enumerate(p5a.CONE_QUANTILES):
        entry = result["coverage"][str(alpha)]
        entry["n_cells"] = int((np.isfinite(realized) & np.isfinite(cone.quantiles[..., index])).sum())
        page = entry["page_cusum"]
        statistic = page.pop("p_underestimate")
        page.update(p_excess_hits=float(ndtr(-page["t_stat"])), p_deficit_hits=statistic,
                    p_tail_underestimate=float(ndtr(-page["t_stat"])) if alpha < .5 else statistic if alpha > .5 else None)
    for side in ("left", "right_reflected"):
        actual = realized if side == "left" else -realized
        for index, alpha in enumerate(p5a.ES_ALPHAS):
            var = getattr(cone, f"var_{side}")[..., index]
            es = getattr(cone, f"es_{side}")[..., index]
            loss = p5a.fz0_loss(actual, var, es, alpha)
            tail = result["tails"][f"{side}:{alpha}"]
            tail.update(n_tail_inputs=int((np.isfinite(actual) & np.isfinite(var) & np.isfinite(es)).sum()),
                        n_fz0_cells=int(np.isfinite(loss).sum()), fz0_mean_nats=p5c._mean(p5c._daily(loss)))
    return result


def _cone_gate(calibration, spec):
    coverage, tails = calibration["coverage"], calibration["tails"]
    hits = [coverage[key]["hit_rate"] for key in ("0.05", "0.95")]
    counts = [tail["n_tail_inputs"] for tail in tails.values()]
    violations = [tail["n_domain_violations"] for tail in tails.values()]
    gate = tail_calibration_gate(hits, counts, violations, spec["cones"]["tail_calibration_gate"])
    return dict(passed=gate, p05_hit_rate=hits[0], p95_hit_rate=hits[1], interval_90=hits[1] - hits[0],
                n_fz0_domain_violations={key: value["n_domain_violations"] for key, value in tails.items()})


def vega_notional_var_swap(forecast, actual, strike, regime, rule, cost, wham=False):
    if rule != "VRP_SHORT_GATED":
        return p5c.vega_notional_var_swap(forecast, actual, strike, regime, rule, cost, wham)
    if not _finite(cost) or cost < 0:
        raise ValueError("Invalid variance swap cost")
    f, y, k = np.broadcast_arrays(*(np.asarray(x, dtype=float) for x in (forecast, actual, strike)))
    if wham:
        k = k * math.sqrt(252 / 365)
    labels = np.broadcast_to(regime, f.shape)
    available = np.isin(labels, ("STRESS_INVERTED", "COMPRESSED_VRP", "NEUTRAL_VRP", "ELEVATED_VRP"))
    with np.errstate(over="ignore", invalid="ignore"):
        vol = np.sqrt(252 * np.where(p3._positive(f), f, np.nan))
    position = np.where(available & p3._positive(k) & np.isfinite(vol),
                        np.where((labels != "STRESS_INVERTED") & (vol < k), -1., 0.), np.nan)
    valid = np.isfinite(position) & np.isfinite(y) & (y >= 0)
    net = np.where(valid & (position == 0), 0., np.nan)
    active = valid & (position == -1)
    net[active] = (k[active]**2 - 252*y[active]) / (2*k[active]) - cost
    return position, net


def vol_targeting_buffered(forecast, actual, cost_bps, delta):
    sleeve = p5c.vol_targeting_buffered(forecast, actual, cost_bps, delta)
    net = np.where(np.isfinite(actual), sleeve["net"], np.nan)
    return {**sleeve, "net": net, "turnover": np.where(np.isfinite(net), sleeve["turnover"], np.nan)}


def _touch_panel(outcomes, sigmas, pools, horizon, monitor, source, models):
    high, low = (outcomes[f"{monitor}_{side}"] for side in ("max", "min"))
    steps = horizon if monitor == "daily_close" else outcomes["expected_5m_steps"][:, None, None]
    ref = sigmas[source]
    events = p5b.touch_events(high, low, ref[..., None] * p5a.BARRIER_KS)
    return events, {
        model: pilot._touch_probabilities(kind, high, low, sigmas[backbone], ref, outcomes["label_end"], steps, pools)
        for model in models for backbone, kind in (model.split("+"),)
    }


def _slice_cone(cone, origins, columns):
    return type(cone)(*(part[origins][:, columns] for part in cone))


def _scores_for_touch(outcomes, sigmas, pools, horizon, panel, spec):
    config = spec["bgk_eod"]
    models = config["confirmatory_mcs"]
    a_models = (config["candidate"], config["part_a_baseline"])
    event_a, prob_a = _touch_panel(outcomes, sigmas, pools, horizon, "daily_close", config["part_a_barrier_source"], a_models)
    event_b, prob_b = _touch_panel(outcomes, sigmas, pools, horizon, "daily_close", config["part_b_barrier_source"], models)
    return ({key: p5b.touch_losses(event_a[panel], p[panel])[config["part_a_metric"]] for key, p in prob_a.items()},
            {key: p5b.touch_losses(event_b[panel], p[panel])[config["part_b_metric"]] for key, p in prob_b.items()})


def _membership(universes, symbols):
    return {universe: [symbols.index(symbol) for symbol in universes[universe]] for universe in UNIVERSES}


def _strata(panel, snapshots, membership, regimes):
    total, ex_earnings = (
        np.stack([orats._aligned(snapshots.cores, symbol, panel.dates, key) for symbol in panel.symbols], axis=1)
        for key in ("iv_30d_dec", "ex_ern_iv_30d_dec")
    )
    total, ex_earnings = map(pilot.sanitize_positive_iv, (total, ex_earnings))
    available = np.isfinite(total) & np.isfinite(ex_earnings)
    pre_earnings = available & (total - ex_earnings > 1e-6)
    shape = panel.variance.shape
    masks = {
        "STRESS_INVERTED": regimes == "STRESS_INVERTED",
        "NON_STRESS": (regimes != "STRESS_INVERTED") & (regimes != "UNAVAILABLE"),
        "PRE_EARNINGS_30D": pre_earnings, "EX_EARNINGS": available & ~pre_earnings,
    }
    for key, columns in (("ETF", membership["US_INDEX"]), ("ADR_DUAL", membership["ADR_DUAL"]),
                         ("SINGLE_STOCK", sorted(set(membership["US_FULL"]) - set(membership["US_INDEX"])))):
        masks[key] = np.broadcast_to(np.isin(np.arange(shape[1]), columns), shape)
    return masks, total


def _diagnostic_pairs(losses, pairs, membership, masks, horizon):
    rows = []
    groups = [(name, columns, True) for name, columns in membership.items()]
    groups += [(name, membership["ADR_DUAL"] if name == "ADR_DUAL" else membership["US_FULL"], mask)
               for name, mask in masks.items() if name != "ADR_DUAL"]
    for name, columns, mask in groups:
        for baseline, candidate in pairs:
            masked = {model: np.where(mask, losses[model], np.nan) for model in (baseline, candidate)}
            stats, _ = p5c._pair(masked, columns, baseline, candidate, horizon)
            rows.append(dict(group=name, baseline=baseline, candidate=candidate, **stats))
    return rows


def _cscv(losses, membership, leg, horizon, spec):
    config = spec["inference"]["cscv_diagnostic"]
    names = tuple(spec[leg]["confirmatory_mcs"])
    return {
        universe: purged_pbo(-p5c._common(losses, names, columns)[0], n_blocks=config["n_blocks"],
                             purge=horizon - 1, embargo=config["embargo_sessions"]) | {
            "role": config["role"], "M_tuned": spec["m_tuned_in_holdout"], "models": names,
        } for universe, columns in membership.items() if universe in ("US_FULL", "ADR_DUAL")
    }


def _swap_statistics(position, net, horizon, sampling):
    step, scale, lag = (horizon, 100., 0) if sampling == "nonoverlapping" else (1, 100 / horizon, horizon - 1)
    position, net = position[::step], net[::step]
    daily = scale * p5c._daily(net)
    mean = p5c._mean(daily)
    se, _ = _hac_se(daily, lag)
    active = 100 * net[np.isfinite(net) & (np.abs(position) > 0)]
    active_mean = p5c._mean(active)
    active_se = float(active.std(ddof=1) / math.sqrt(active.size)) if active.size > 1 else math.nan
    return dict(n_dates=int(np.isfinite(daily).sum()), mean_net_vol_points=mean, hac_se=se, hac_lag=lag,
                portfolio_t_stat=mean / se if _finite(se) and se > 0 else math.nan,
                active_only_iid_t_stat=active_mean / active_se if _finite(active_se) and active_se > 0 else math.nan,
                n_active=active.size, active_only_mean_vol_points=active_mean,
                win_rate=float((active > 0).mean()) if active.size else math.nan)


def _economics(panel, forecast, membership, regimes, strike, horizon, first, eval_start, spec):
    config = spec["diagnostics"]["vrp_v2"]
    groups = [(name, cols, strike, "tenor_mismatched_30d_proxy") for name, cols in membership.items()]
    if horizon == 5:
        cols = [panel.symbols.index(name) for name in config["wham_symbols"]]
        groups.append(("WHAM_3ETF", cols, pilot.sanitize_positive_iv(panel.orats["wham_iv_d5_252"]), "wham_exact_5d"))
    swaps, buffers = [], []
    for model in (CC_CLEAN, CC, ATR):
        values = forecast[model]
        for universe, cols, strikes, tenor in groups:
            for rule in config["swap_rules"]:
                for cost in config["swap_cost_decimal"]:
                    position, net = vega_notional_var_swap(values[first-eval_start:, cols], panel.y[horizon][first:, cols],
                                                          strikes[first:, cols], regimes[first:, cols], rule, cost)
                    for sampling in ("nonoverlapping", "daily_1_over_H"):
                        swaps.append(dict(model=model, horizon=horizon, universe=universe, strike=tenor, rule=rule,
                                          sampling=sampling, cost_vol_points=100*cost,
                                          **_swap_statistics(position, net, horizon, sampling)))
        # The inherited P5d grid is diagnostic. Warm the previous weight on the pre-holdout path.
        for cost in (4., 2.):
            for delta in (0., .12, .15):
                sleeve = vol_targeting_buffered(values[:-1], panel.close_log_returns[eval_start+1:], cost, delta)
                for universe, cols in membership.items():
                    origin = slice(first - eval_start, None)
                    daily = p5c._daily(sleeve["net"][origin, cols])
                    turnover = p5c._daily(sleeve["turnover"][origin, cols])
                    buffers.append(dict(model=model, horizon=horizon, universe=universe, cost_bps=cost, buffer=delta,
                                        n_dates=int(np.isfinite(daily).sum()), annualized_net_bps=252e4*p5c._mean(daily),
                                        mean_turnover=p5c._mean(turnover)))
    return dict(swap=swaps, vol_targeting_buffered=buffers)


def _horizon_results(panel, paths, snapshots, universes, membership, regimes, strike, masks, horizon, spec):
    eval_start = panel.dates.index(EVAL_START)
    first = panel.dates.index(SEALED_HOLDOUT_START)
    origins = slice(first - eval_start, None)
    forecast, audit = walk_forward(panel, snapshots, universes, horizon, spec)
    qlike = {model: _pointwise_loss(panel.y[horizon][first:], f[origins]) for model, f in forecast.items()}
    outcomes = p5b._evaluation_slice(paths[horizon], eval_start)
    sigmas = {model: p5c._sigma(f, horizon) for model, f in forecast.items()}
    pools = p5b._pools(universes, panel.symbols)

    zoo = spec["diagnostics"]["exploratory_zoo_models"]
    cone_config = spec["cones"]
    names = (*cone_config["confirmatory_mcs"], *zoo["cones"])
    actual = outcomes["log_return"]
    cones = {model: pilot._pooled_cones(kind, actual, sigmas[backbone], outcomes["label_end"], pools)
             for model in names for backbone, kind in (model.split("+"),)}
    cone_losses = {model: p5b.cone_losses(actual[origins], _slice_cone(cone, origins, slice(None)))[cone_config["metric"]]
                   for model, cone in cones.items()}
    bgk_a, bgk_b = _scores_for_touch(outcomes, sigmas, pools, horizon, origins, spec)

    calibration = {}
    selected = set(zoo["cones"]) | {cone_config["candidate"], cone_config["baseline"]}
    for universe in ("US_FULL", "ADR_DUAL"):
        cols = membership[universe]
        base = _slice_cone(cones[cone_config["baseline"]], origins, cols)
        calibration[universe] = {
            name: _cone_calibration(actual[origins][:, cols], _slice_cone(cones[name], origins, cols), base, horizon, spec)
            for name in names if name in selected
        }
    gate = _cone_gate(calibration["US_FULL"][cone_config["candidate"]], spec)
    pairs = {"vol_forecast": (qlike, qlike), "bgk_eod": (bgk_a, bgk_b), "cones": (cone_losses, cone_losses)}
    inference = {leg: _comparison(leg, horizon, *pairs[leg], membership, spec) for leg in LEGS}
    inference["cones"][0].update(tail_calibration_gate=gate["passed"], tail_calibration=gate)
    horizon_masks = {name: mask[first:] for name, mask in masks.items()}
    bgk_config = spec["bgk_eod"]
    diagnostics = {
        "refits": audit, "cone_calibration": calibration,
        "cscv": {leg: _cscv(pairs[leg][1], membership, leg, horizon, spec) for leg in LEGS},
        "economics": _economics(panel, forecast, membership, regimes, strike, horizon, first, eval_start, spec),
        "strata": {leg: _diagnostic_pairs(pair[0], [(inference[leg][0]["baseline"], spec[leg]["candidate"])],
                                         membership, horizon_masks, horizon) for leg, pair in pairs.items()},
        "ablations": {
            "vol_forecast": _diagnostic_pairs(
                qlike, [(CC_CLEAN, HEXP_CLEAN), (CC_CLEAN, CC_ERN), (HEXP_CLEAN, HEXP_ERN)],
                membership, horizon_masks, horizon,
            ),
            "cones": _diagnostic_pairs(
                cone_losses, [(f"{m.split('+')[0]}+GAUSS", m) for m in zoo["cones"]]
                + [(f"{name}+FHS_POOL", f"{name}+EWMA_FHS_POOL") for name in (CC_CLEAN, CC)],
                membership, horizon_masks, horizon,
            ),
        },
    }
    for monitor, family in (("daily_close", "bgk_eod"), ("hl_5m", "intrabar_hl_5m")):
        base = bgk_config["part_a_baseline"]
        models = tuple(dict.fromkeys((base, bgk_config["candidate"], *zoo[family])))
        events, probs = _touch_panel(outcomes, sigmas, pools, horizon, monitor, bgk_config["part_a_barrier_source"], models)
        comparisons = [(base, model) for model in models if model != base]
        if monitor == "hl_5m":
            comparisons.append((f"{CC_CLEAN}+FHS_EXTREMA_POOL", f"{CC_CLEAN}+EWMA_FHS_EXTREMA_POOL"))
        diagnostics["ablations"][monitor] = {
            metric: _diagnostic_pairs({m: p5b.touch_losses(events[origins], p[origins])[metric] for m, p in probs.items()},
                                      comparisons, membership, horizon_masks, horizon)
            for metric in ("mean_logloss_8b", "mean_brier_8b")
        }
        diagnostics["ablations"][monitor]["calibration"] = {
            universe: {m: p5c._touch_calibration(events[origins][:, cols], p[origins][:, cols], 10)
                       for m, p in probs.items()} for universe, cols in membership.items()
        }
    return inference, diagnostics


def _summarize(data, extrema, raw_snapshots, universes, spec):
    snapshots = raw_snapshots
    panel = build_panel(data, snapshots, SEALED_HOLDOUT_END, spec["admission_primary"])
    first = panel.dates.index(SEALED_HOLDOUT_START)
    calendar = panel.dates[first:]
    if len(calendar) != 126:
        raise ValueError("Expected exactly 126 NYSE holdout sessions")
    membership = _membership(universes, panel.symbols)
    paths = build_excursion_targets(panel.dates, data, extrema, admission=spec["admission_primary"])
    regimes = p3.vrp_regimes(panel.orats["log_vrp_20d"], pilot.sanitize_summary_field(panel.orats["contango"]),
                             spec["diagnostics"]["vrp_v2"]["min_history"])
    masks, strike = _strata(panel, snapshots, membership, regimes)
    inference, diagnostics = {}, {}
    for h in HORIZONS:
        inference[h], diagnostics[str(h)] = _horizon_results(
            panel, paths, snapshots, universes, membership, regimes, strike, masks, h, spec,
        )
    rows, diffs, guards, families = {}, {}, {}, {}
    for leg in LEGS:
        rows[leg], diffs[leg], leg_guard, horizon_families = zip(*(inference[h][leg] for h in HORIZONS), strict=True)
        guards[leg] = tuple(g for horizon in leg_guard for g in horizon)
        families[leg] = dict(zip(map(str, HORIZONS), horizon_families, strict=True))
    joint = _joint([row for leg in LEGS for row in rows[leg]], [diff for leg in LEGS for diff in diffs[leg]], spec)
    verdicts = {}
    for leg in LEGS:
        verdicts[leg] = promotion_verdict(leg, rows[leg], guardrail_pass(guards[leg], spec["guardrails"]),
                                          spec, verdicts.get("vol_forecast"))
    return {"holdout_dates": tuple(day.isoformat() for day in calendar), "joint_inference": joint,
            "verdicts": verdicts, "confirmatory": rows, "guardrails": guards, "confirmatory_mcs": families,
            "diagnostics": diagnostics}


def _output_ledger(report):
    shared = {key: report[key] for key in ("experiment_id", "manifest_sha256", "report_sha256", "holdout_access")}
    yield shared | dict(event="BUNDLE_SHOT", verdicts=report["verdicts"])
    for leg in LEGS:
        for row in report["confirmatory"][leg]:
            yield shared | dict(event="CONFIRMATORY_CELL", leg=leg, horizon=row["horizon"],
                                results_sha256=compute_report_sha256(row))
        yield shared | dict(event="VERDICT", leg=leg, verdict=report["verdicts"][leg])


def _finish_trials(registry, manifests, status, *, metrics=None, error=None):
    with _transaction(registry):
        for item in manifests:
            registry.record_trial(item, trial_id=f"{item.experiment_id}:final:{item.universe_id}",
                                  status=status, used_sealed_holdout=False, metrics=metrics, error_message=error)


def _sealed_sessions() -> set[date]:
    sessions = set(p3._nyse_dates(SEALED_HOLDOUT_START, SEALED_HOLDOUT_END))
    if len(sessions) != 126:
        raise ValueError("The approved NYSE calendar must contain 126 sealed sessions")
    return sessions


def _check_session_coverage(source, pairs, expected, universes: Mapping[str, Sequence[str]]):
    by_symbol: dict[str, set[date]] = {}
    for symbol, day in pairs:
        by_symbol.setdefault(symbol, set()).add(day)
    for universe in COVERAGE_UNIVERSES:
        actual = set().union(*(by_symbol.get(symbol, set()) for symbol in universes[universe]))
        if missing := expected - actual:
            raise ValueError(f"{source}: {universe} lacks {len(missing)} of {len(expected)} sealed sessions")


def _require_catalog_schema(connection, requirements):
    tables = {name for name, in connection.execute("""
        SELECT table_name FROM information_schema.tables
        WHERE table_catalog = current_database() AND table_schema = 'main' AND table_type = 'BASE TABLE'
        """).fetchall()}
    for table, required in requirements.items():
        if table not in tables:
            raise ValueError(f"Preflight requires a physical table: {table}")
        schema = intraday._schema(connection, table)
        if missing := set(required) - schema.keys():
            raise ValueError(f"Preflight {table} is missing required columns: {', '.join(sorted(missing))}")


def _preflight_catalogs(intraday_catalog, orats_catalog, universes):
    """Read catalog schema and eligible session keys before any market values or locks."""
    intraday_path = Path(intraday_catalog)
    orats_path = Path(orats_catalog)
    for path in (intraday_path, orats_path):
        if not path.is_file():
            raise FileNotFoundError(f"Preflight requires a catalog file: {path}")
    if intraday_path.samefile(orats_path):
        raise ValueError("Preflight requires distinct intraday and ORATS catalogs")

    expected = _sealed_sessions()
    symbols = list(dict.fromkeys(symbol for universe in COVERAGE_UNIVERSES for symbol in universes[universe]))
    through = SEALED_HOLDOUT_END
    dates, opens, closes = _calendar(through)

    dates_required = ("symbol", *orats._SESSION_DATES)
    eligibility = ("pit_eligible", "is_quality_eligible")
    with duckdb.connect(str(intraday_path), read_only=True, config=CATALOG_CONFIG) as connection:
        requirements = {table: (*dates_required, *eligibility, "effective_at_utc_s", "session_close_utc_s",
                                *intraday._TABLE_FIELDS[table])
                        for table in ("daily_rv_intraday", "rth_5m")}
        _require_catalog_schema(connection, requirements)
        for table in requirements:
            dates_by_symbol = connection.execute(f"""
                SELECT DISTINCT symbol, trade_date
                FROM "{table}"
                JOIN (SELECT unnest(?::DATE[]) AS nyse_date, unnest(?::BIGINT[]) AS close_utc_s) calendar
                  ON nyse_date = trade_date
                WHERE trade_date BETWEEN ? AND ?
                  AND source_trade_date <= ? AND available_trade_date <= ? AND effective_trade_date <= ?
                  AND effective_at_utc_s <= ? AND effective_at_utc_s <= close_utc_s
                  AND effective_at_utc_s <= session_close_utc_s
                  AND pit_eligible = TRUE AND is_quality_eligible = TRUE AND symbol = ANY(?)
                """, [list(dates), list(closes), SEALED_HOLDOUT_START, through, through, through, through,
                      SEALED_HOLDOUT_MAX_UTC_S, symbols]).fetchall()
            _check_session_coverage(table, dates_by_symbol, expected, universes)

    with duckdb.connect(str(orats_path), read_only=True, config=CATALOG_CONFIG) as connection:
        common = (*dates_required, *eligibility, "availability_status", "availability_timing")
        requirements = {
            "orats_cores": (*common, "source_quote_ts_utc_s", *(field.name for field in fields(orats.CoreSnapshot))),
            "orats_summaries": (*common, "source_quote_ts_utc_s", *(field.name for field in fields(orats.SummarySnapshot))),
            "orats_wham": (*common, "wham_quote_ts_et", "hv_as_of", *(field.name for field in fields(orats.WhamSnapshot))),
        }
        _require_catalog_schema(connection, requirements)
        for table in ("orats_cores", "orats_summaries"):
            dates_by_symbol = connection.execute(f"""
                SELECT DISTINCT symbol, effective_trade_date
                FROM "{table}"
                JOIN (SELECT unnest(?::DATE[]) AS source_session, unnest(?::DATE[]) AS next_session,
                             unnest(?::BIGINT[]) AS open_utc_s) calendar
                  ON source_session = source_trade_date AND next_session = effective_trade_date
                WHERE trade_date <= ? AND source_trade_date <= ?
                  AND effective_trade_date BETWEEN ? AND ?
                  AND available_trade_date <= effective_trade_date
                  AND open_utc_s <= ?
                  AND (source_quote_ts_utc_s IS NULL OR source_quote_ts_utc_s <= open_utc_s)
                  AND pit_eligible = TRUE AND is_quality_eligible = TRUE
                  AND availability_status = 'AVAILABLE' AND availability_timing = 'NEXT_SESSION_OPEN'
                  AND symbol = ANY(?)
                """, [list(dates[:-1]), list(dates[1:]), list(opens[1:]), through, through,
                      SEALED_HOLDOUT_START, through, SEALED_HOLDOUT_MAX_UTC_S, symbols]).fetchall()
            _check_session_coverage(table, dates_by_symbol, expected, universes)
    return len(expected)


def _check_output_paths(paths):
    for path in paths:
        if path.exists() or path.is_symlink():
            raise FileExistsError(path)
    resolved = {path.resolve() for path in paths}
    if len(resolved) != len(paths):
        raise ValueError("Holdout output paths must be distinct files")
    for path in resolved:
        if any(parent in resolved for parent in path.parents):
            raise ValueError("A holdout output file cannot contain another output")
    return resolved


def _latest_date(data, extrema, snapshots):
    observed = [row.trade_date for observations in (data, extrema)
                for rows in observations.values() for row in rows]
    effective = []
    for records in (snapshots.cores, snapshots.summaries, snapshots.wham):
        observed.extend(row.source_trade_date for row in records.values())
        effective.extend(day for _, day in records)
    maximum = max((*observed, *effective), default=None)
    max_effective = max(effective, default=None)
    return (maximum.isoformat() if maximum else None,
            max_effective.isoformat() if max_effective else None)


def _require_coverage(data, extrema, snapshots, universes):
    expected = _sealed_sessions()
    dates_by_symbol = ((symbol, row.trade_date) for symbol, rows in data.items() for row in rows
                       if row.rv is not None and row.rollup is not None)
    _check_session_coverage("loaded intraday RV and rollup", dates_by_symbol, expected, universes)
    _check_session_coverage("loaded intraday extrema",
                            ((symbol, row.trade_date) for symbol, rows in extrema.items() for row in rows),
                            expected, universes)
    _check_session_coverage("loaded ORATS cores", snapshots.cores, expected, universes)
    _check_session_coverage("loaded ORATS summaries", snapshots.summaries, expected, universes)


def _provenance(intraday_catalog, orats_catalog):
    with Path(intraday_catalog).open("rb") as intraday_file, Path(orats_catalog).open("rb") as orats_file:
        data = {name: hashlib.file_digest(stream, "sha256").hexdigest()
                for name, stream in (("intraday", intraday_file), ("orats", orats_file))}
    code = {"bundle": hashlib.sha256(Path(__file__).read_bytes()).hexdigest(),
            "p5c": p5c._code_sha(), "p5d_a": pilot._code_sha()}
    return dict(schema_version=1, code_sha=compute_report_sha256(code), data_sha256=compute_report_sha256(data))


def run_holdout(intraday_catalog, orats_catalog, *, manifest_path=MANIFEST, report_path=REPORT, ledger_path=LEDGER,
                lock_jsonl_path=LOCK, registry_path=REGISTRY):
    """Consume the symbol and universe holdout keys before loading any market data."""
    paths = tuple(map(Path, (report_path, ledger_path, lock_jsonl_path, registry_path)))
    report_path, ledger_path, lock_jsonl_path, registry_path = paths
    _check_output_paths(paths)
    spec = read_manifest(Path(manifest_path))
    universes = intraday.load_universes()
    _preflight_catalogs(intraday_catalog, orats_catalog, universes)
    for path in _check_output_paths(paths):
        path.parent.mkdir(parents=True, exist_ok=True)
    symbols = (*universes["US_FULL"], *universes["ADR_DUAL"])
    timestamp = datetime.now(timezone.utc).isoformat()
    manifests = tuple(_manifests(spec, timestamp))
    # Claim the shared lock path before committing registry keys. A crash leaves the claim fail-closed.
    with lock_jsonl_path.open("xb") as lock_stream, ExperimentRegistry(registry_path, backend="duckdb") as registry:
        locks = _prelock(registry, manifests, symbols, timestamp)
        try:
            lock_bytes = b"".join(_strict_bytes(record) for record in locks)
            lock_stream.write(lock_bytes)
            lock_stream.flush()
            os.fsync(lock_stream.fileno())
            lock_stream.close()
            data, extrema, snapshots = _load_holdout_sources(
                intraday_catalog, orats_catalog, symbols, SEALED_HOLDOUT_END, prelock=_PRELOCKED,
            )
            maximum, max_effective = _latest_date(data, extrema, snapshots)
            if maximum is not None and maximum > SEALED_HOLDOUT_END.isoformat():
                raise HoldoutBarrierBreachError(f"Loaded trade date {maximum} beyond sealed end")
            _require_coverage(data, extrema, snapshots, universes)
            report = _summarize(data, extrema, snapshots, universes, spec)
            report.update(_provenance(intraday_catalog, orats_catalog))
            report.update(experiment_id=spec["experiment_id"], base_commit=spec["base_commit"], holdout_access=True,
                          sealed_holdout_window=SEALED_HOLDOUT_WINDOW, max_loaded_trade_date=maximum,
                          max_orats_effective_date=max_effective,
                          manifest_sha256=MANIFEST_SHA256, holdout_lock_sha256=hashlib.sha256(lock_bytes).hexdigest(),
                          n_locks=len(locks))
            report = sanitize_strict_json(report)
            report["report_sha256"] = compute_report_sha256(report)
            _write_exclusive(ledger_path, b"".join(_strict_bytes(row) for row in _output_ledger(report)))
            _write_exclusive(report_path, _strict_bytes(report))
        except BaseException as error:
            _finish_trials(registry, manifests, "ERROR", error=f"{type(error).__name__}: {error}")
            raise
        status = "PASSED" if any(value.startswith("PROMOTE_") for value in report["verdicts"].values()) else "FAILED"
        _finish_trials(registry, manifests, status, metrics={"report_sha256": report["report_sha256"],
                                                             "verdicts": report["verdicts"]})
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--intraday-catalog", required=True, type=Path)
    parser.add_argument("--orats-catalog", required=True, type=Path)
    parser.add_argument("--preflight-only", action="store_true", help="Check sealed session coverage using metadata")
    args = parser.parse_args()
    if args.preflight_only:
        try:
            sessions = _preflight_catalogs(args.intraday_catalog, args.orats_catalog, intraday.load_universes())
        except (OSError, ValueError, duckdb.Error) as error:
            raise SystemExit(f"Preflight failed: {error}") from None
        print(f"PASS: {sessions} sealed sessions in each of US_FULL, SPY and QQQ")
        return
    report = run_holdout(args.intraday_catalog, args.orats_catalog)
    print(f"report_sha256={report['report_sha256']}")
    for leg, verdict in report["verdicts"].items():
        print(f"{leg} {verdict}")


if __name__ == "__main__":
    main()
