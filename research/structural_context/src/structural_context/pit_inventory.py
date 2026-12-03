"""Local daily inventory with hard date admission, never a network client.

Only dates/counts and byte digests are inspected beyond the barrier. Source
holdout rows are partitioned BEFORE conversion to Python records. Public
admission rejects every date after MAX_TRADE_DATE, including post-holdout dates.
Canonical bars contain opening UTC *seconds*; close/availability dates live in
sidecars. No float snapshot is admitted as a causal input (F3-10..F3-14).
"""

from __future__ import annotations

from collections import Counter
from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone
import hashlib
from io import BytesIO
import json
import math
from pathlib import Path
from typing import Any, Mapping, Sequence
from zoneinfo import ZoneInfo

import polars as pl

from validation_harness import HoldoutBarrierBreachError, enforce_holdout_barrier

MAX_TRADE_DATE = "2026-05-27"
SEALED_HOLDOUT = ("2026-05-28", "2026-11-24")
ORATS_DATASETS = ("cores", "summaries", "gex_opex", "wham")
EARLY_CLOSE_DATES = frozenset({
    "2021-11-26", "2022-11-25", "2023-07-03", "2023-11-24",
    "2024-07-03", "2024-11-29", "2024-12-24", "2025-07-03",
    "2025-11-28", "2025-12-24",
})  # Local DR-3/NYSE convention, restricted to the admitted interval.
ET = ZoneInfo("America/New_York")


def strict_dumps(value: Any, *, pretty: bool = False) -> str:
    """Reject non-finite values; do not sanitize an invalid report into success."""
    return json.dumps(value, sort_keys=True, allow_nan=False,
                      indent=2 if pretty else None,
                      separators=None if pretty else (",", ":"))


def digest_json(value: Any) -> str:
    return hashlib.sha256(strict_dumps(value).encode("utf-8")).hexdigest()


def assert_pit_dates(dates: Sequence[str], *, max_trade_date: str = MAX_TRADE_DATE) -> None:
    """Guard explicit access requests as well as injected/admitted observations."""
    if date.fromisoformat(max_trade_date).isoformat() != max_trade_date:
        raise ValueError("max_trade_date must be an ISO civil date")
    if max_trade_date > MAX_TRADE_DATE:
        raise HoldoutBarrierBreachError(f"DR1_MAX_TRADE_DATE_BREACH: {max_trade_date}")
    for value in dates:
        if date.fromisoformat(value).isoformat() != value:
            raise ValueError(f"Invalid trade date: {value!r}")
        if value > max_trade_date:
            raise HoldoutBarrierBreachError(f"DR1_PIT_ROW_BREACH: {value} > {max_trade_date}")
    enforce_holdout_barrier(dates, SEALED_HOLDOUT[0], phase="EXPLORATORY", allow_holdout=False)


def regular_close_utc(trade_date: str) -> int:
    assert_pit_dates((trade_date,))
    day = date.fromisoformat(trade_date)
    hour = 13 if trade_date in EARLY_CLOSE_DATES else 16
    return int(datetime(day.year, day.month, day.day, hour, tzinfo=ET).timestamp())


@dataclass(frozen=True)
class PitSeries:
    symbol: str
    bars: tuple[Mapping[str, float | int], ...]
    trade_dates: tuple[str, ...]
    available_utc: tuple[int, ...]
    splits: tuple[Mapping[str, Any], ...] = ()


@dataclass(frozen=True)
class PitInventory:
    series: Mapping[str, PitSeries]
    orats: Mapping[str, Mapping[str, tuple[Mapping[str, Any], ...]]]
    iv30: Mapping[str, tuple[Mapping[str, Any], ...]]
    audit: Mapping[str, Any]
    file_sha256: Mapping[str, str]
    data_snapshot_version: str


def _number(value: Any, *, positive: bool = False) -> bool:
    return (not isinstance(value, bool) and isinstance(value, (int, float))
            and math.isfinite(value) and (value > 0 if positive else True))


def _source_partition(frame: pl.DataFrame, date_col: str, cutoff: str) -> tuple[pl.DataFrame, dict[str, int]]:
    """Only date columns participate in excluded-row inspection, never prices."""
    dates = frame[date_col].to_list()
    if any(not isinstance(x, str) or date.fromisoformat(x).isoformat() != x for x in dates):
        raise ValueError(f"Invalid source dates in {date_col}")
    counts = {
        "rows_on_disk": frame.height,
        "holdout_rows_excluded": sum(SEALED_HOLDOUT[0] <= x <= SEALED_HOLDOUT[1] for x in dates),
        "post_holdout_rows_excluded": sum(x > SEALED_HOLDOUT[1] for x in dates),
        "other_after_requested_cutoff_rows_excluded": sum(cutoff < x < SEALED_HOLDOUT[0] for x in dates),
    }
    admitted = frame.filter(pl.col(date_col) <= cutoff)
    assert_pit_dates(admitted[date_col].to_list(), max_trade_date=cutoff)
    return admitted, counts


def _normalize_daily(symbol: str, records: Sequence[Mapping[str, Any]],
                     splits: Sequence[Mapping[str, Any]]) -> tuple[PitSeries, dict[str, int]]:
    """Causal forward share equivalents, with DR-3's entity-reuse quarantine."""
    clean: list[Mapping[str, Any]] = []
    reasons: Counter[str] = Counter()
    for row in sorted(records, key=lambda r: r["ts_open_utc_s"]):
        td = row["trade_date"]
        assert_pit_dates((td,))
        if symbol == "META" and td < "2022-06-09":
            reasons["TICKER_REUSE_ENTITY_MISMATCH_PRE_2022_06_09"] += 1
            continue
        ts = row["ts_open_utc_s"]
        reason = None
        if isinstance(ts, bool) or not isinstance(ts, int) or not 0 < ts < 10_000_000_000:
            reason = "INVALID_OR_MILLISECOND_TIMESTAMP"
        elif datetime.fromtimestamp(ts, timezone.utc).astimezone(ET).date().isoformat() != td:
            reason = "TIMESTAMP_DATE_MISMATCH"
        elif not all(_number(row[k], positive=True) for k in ("o", "h", "l", "c")):
            reason = "NON_POSITIVE_OR_NONFINITE_OHLC"
        elif not _number(row["W"]) or row["W"] < 0:
            reason = "NEGATIVE_OR_NONFINITE_VOLUME"
        elif not row["l"] <= min(row["o"], row["c"]) <= max(row["o"], row["c"]) <= row["h"]:
            reason = "OHLC_ENVELOPE_VIOLATION"
        elif clean and ts <= clean[-1]["ts_open_utc_s"]:
            reason = "DUPLICATE_OR_NONMONOTONIC_TIMESTAMP"
        if reason:
            reasons[reason] += 1
        else:
            clean.append(row)
    bars: list[Mapping[str, float | int]] = []
    dates: list[str] = []
    avail: list[int] = []
    factor = 1.0
    events = sorted(splits, key=lambda s: s["effective_date"])
    pointer = 0
    for index, row in enumerate(clean):
        td = row["trade_date"]
        while pointer < len(events) and events[pointer]["effective_date"] <= td:
            if index > 0:
                factor *= events[pointer]["ratio"]
            pointer += 1
        bar = {"time": int(row["ts_open_utc_s"]), "open": row["o"] * factor,
               "high": row["h"] * factor, "low": row["l"] * factor,
               "close": row["c"] * factor, "volume": row["W"] / factor}
        if not all(math.isfinite(v) for v in bar.values()):
            raise ValueError(f"Non-finite split adjustment: {symbol}, {td}")
        bars.append(bar)
        dates.append(td)
        avail.append(regular_close_utc(td))
    return PitSeries(symbol, tuple(bars), tuple(dates), tuple(avail), tuple(events)), dict(sorted(reasons.items()))


def load_pit_inventory(data_root: Path | None = None, *, max_trade_date: str = MAX_TRADE_DATE) -> PitInventory:
    """Inventory every local daily symbol, split file and all four ORATS sets.

    This is a bounded retrospective disk inventory, not a PIT security master.
    Float snapshots stay quarantined regardless of their effective-date labels.
    No credential files, raw request URLs or payload strings enter the report.
    """
    assert_pit_dates((), max_trade_date=max_trade_date)
    root = (Path(data_root) if data_root is not None else
            Path(__file__).resolve().parents[3] / "avwap_oracle").resolve()
    hashes: dict[str, str] = {}

    def read_bytes(path: Path) -> bytes:
        blob = path.read_bytes()
        hashes[path.relative_to(root).as_posix()] = hashlib.sha256(blob).hexdigest()
        return blob

    def read_frame(path: Path) -> pl.DataFrame:
        return pl.read_parquet(BytesIO(read_bytes(path)))

    cfg_path = root / "config/pilot_universe.json"
    config = json.loads(read_bytes(cfg_path))
    if config["selection_mode"] != "RETROSPECTIVE_QUOTA":
        raise ValueError("Unreviewed universe-selection convention")
    metadata = {x["ticker"]: x for x in config["instruments"]}
    series: dict[str, PitSeries] = {}
    split_by_symbol: dict[str, list[dict[str, Any]]] = {}
    split_counts = Counter()
    splits_quarantined = 0
    for path in sorted((root / "data/events/corporate_actions").glob("*_splits.parquet")):
        frame, counts = _source_partition(read_frame(path), "effective_date", max_trade_date)
        split_counts.update(counts)
        events: dict[str, dict[str, Any]] = {}
        for row in frame.to_dicts():
            sf, st = row["split_from_canonical"], row["split_to_canonical"]
            if row["safe_to_apply"] is not True or not (_number(sf, positive=True) and _number(st, positive=True)):
                splits_quarantined += 1
                continue
            event = {"effective_date": row["effective_date"], "ratio": st / sf}
            if event["effective_date"] in events and events[event["effective_date"]] != event:
                raise ValueError("Conflicting reconciled split events")
            events[event["effective_date"]] = event
        split_by_symbol[path.stem.removesuffix("_splits")] = list(events.values())

    symbol_audit: dict[str, Any] = {}
    ohlcv_counts = Counter()
    spy_counts = Counter()
    daily_paths = sorted((root / "data/canonical/rth_1D").glob("*.parquet"))
    byma_paths = sorted((root / "data/canonical/byma_rth_1D").glob("*.parquet"))
    byma_symbols: set[str] = set()
    for path in daily_paths + byma_paths:
        symbol = path.stem
        if symbol in series:
            raise ValueError(f"Ambiguous market identity: {symbol}")
        frame, counts = _source_partition(read_frame(path), "trade_date", max_trade_date)
        ohlcv_counts.update(counts)
        if symbol == "SPY":
            spy_counts.update(counts)
        s, quality = _normalize_daily(symbol, frame.to_dicts(), split_by_symbol.get(symbol, ()))
        series[symbol] = s
        if path in byma_paths:
            byma_symbols.add(symbol)
        m = metadata.get(symbol, {})
        symbol_audit[symbol] = {
            **counts, "rows_admitted": len(s.bars), "quality_quarantined": sum(quality.values()),
            "quality_reason_counts": quality, "date_min": min(s.trade_dates, default=None),
            "date_max": max(s.trade_dates, default=None), "is_delisted": m.get("is_delisted"),
            "classification_source": "pilot_universe.json" if m else "UNCLASSIFIED_ON_DISK",
            "first_year_ytd_complete": False,
        }

    universe_symbols = {
        "US_INDEX": sorted(set(series) & {"SPY", "QQQ"}),
        "US_FULL": sorted(s for s in series if s not in byma_symbols and
                          metadata.get(s, {}).get("asset_class") != "US_ADR"),
        "ADR_DUAL": sorted(s for s in series if metadata.get(s, {}).get("asset_class") == "US_ADR"),
        "BYMA_LITE": sorted(byma_symbols),
    }
    universes = {}
    for name, symbols in universe_symbols.items():
        rows = [symbol_audit[s] for s in symbols]
        dates = [d for s in symbols for d in series[s].trade_dates]
        universes[name] = {
            "status": "AVAILABLE" if dates else "DATA_UNAVAILABLE", "symbols": symbols,
            "symbols_on_disk": len(symbols), "symbols_with_admitted_rows": sum(bool(series[s].bars) for s in symbols),
            "active_symbols": sum(r["is_delisted"] is False for r in rows),
            "delisted_symbols": sum(r["is_delisted"] is True for r in rows),
            "unclassified_symbols": sum(r["is_delisted"] is None for r in rows),
            "rows_admitted": sum(r["rows_admitted"] for r in rows),
            "quality_quarantined": sum(r["quality_quarantined"] for r in rows),
            "date_min": min(dates, default=None), "date_max": max(dates, default=None),
            "fabricated_rows": 0,
        }

    orats: dict[str, dict[str, tuple[Mapping[str, Any], ...]]] = {}
    orats_audit: dict[str, Any] = {}
    iv30: dict[str, tuple[Mapping[str, Any], ...]] = {}
    for dataset in ORATS_DATASETS:
        per_symbol = {}
        counts_all = Counter()
        columns: set[str] = set()
        dates_all: list[str] = []
        valid_iv = 0
        timing = Counter()
        paths = sorted((root / f"data/derivatives/orats_{dataset}").glob("*.parquet"))
        files = []
        for path in paths:
            raw_frame = read_frame(path)
            columns.update(raw_frame.columns)
            frame, counts = _source_partition(raw_frame, "trade_date", max_trade_date)
            counts_all.update(counts)
            rows = frame.sort("trade_date").to_dicts()
            admitted = []
            iv_records = []
            for row in rows:
                td = row["trade_date"]
                if row["ticker"] != path.stem:
                    raise ValueError(f"ORATS ticker/path mismatch: {path.name}")
                eod = regular_close_utc(td) - 14 * 60
                available = eod
                observed = row.get("updated_at_raw")
                if observed:
                    stamp = datetime.fromisoformat(observed.replace("Z", "+00:00"))
                    if stamp.tzinfo is None:
                        raise ValueError("ORATS timestamp lacks UTC offset")
                    available = max(eod, int(stamp.timestamp()))
                    timing["updated_at_observed_rows"] += 1
                    timing["updated_at_later_than_t_minus_14_rows"] += int(available > eod)
                else:
                    timing["assumed_eod_rows_without_publication_timestamp"] += 1
                # Fields remain available for subsequent research, never copied into reports.
                admitted.append({**row, "available_utc": available, "pit_eligible": True})
                if dataset == "cores":
                    value = row.get("iv_30d_dec")
                    iv = float(value) if _number(value, positive=True) else math.nan
                    valid_iv += int(math.isfinite(iv))
                    iv_records.append({"trade_date": td, "available_utc": available, "iv30": iv})
                dates_all.append(td)
            per_symbol[path.stem] = tuple(admitted)
            if dataset == "cores":
                iv30[path.stem] = tuple(sorted(iv_records, key=lambda r: r["available_utc"]))
            files.append({"path": path.relative_to(root).as_posix(), **counts, "pit_rows": len(rows),
                          "date_min_pit": min((r["trade_date"] for r in rows), default=None),
                          "date_max_pit": max((r["trade_date"] for r in rows), default=None),
                          "columns": sorted(raw_frame.columns)})
        orats[dataset] = per_symbol
        covered = sorted(s for s, rows in per_symbol.items() if rows)
        orats_audit[dataset] = {
            "status": "AVAILABLE" if dates_all else "DATA_UNAVAILABLE", "files": files,
            "file_count": len(files), "symbols_on_disk": sorted(per_symbol),
            "symbols_covered_pit": covered, "spy_covered": "SPY" in covered, "qqq_covered": "QQQ" in covered,
            **dict(counts_all), "pit_rows": len(dates_all), "date_min_pit": min(dates_all, default=None),
            "date_max_pit": max(dates_all, default=None), "columns_available": sorted(columns),
            "valid_iv30_rows": valid_iv if dataset == "cores" else None,
            "alignment": {"timezone": "America/New_York", "regular_close_local": "16:00:00",
                          "early_close_local": "13:00:00", "eod_offset_minutes": -14,
                          "effective_availability": "max(session_close - 14 min, observed updated_at_raw)",
                          "join": "latest available_utc <= symbol bar close (never nearest/future)",
                          "publication_limit": "Without updated_at_raw, t-14 is an assumption, not verified publication; historical revisions are not proven absent.",
                          **dict(timing)},
            "raw_contract_chain_available": False,
            "chain_limit": "These normalized sets are summaries; gex_opex contains strike aggregates, not the raw option chain.",
        }

    floats_path = root / "data/snapshots/float_snapshots.parquet"
    floats = read_frame(floats_path) if floats_path.is_file() else None
    float_audit = {"status": "QUARANTINED" if floats is not None else "DATA_UNAVAILABLE",
                   "pit_eligible": False, "rows_on_disk": floats.height if floats is not None else 0,
                   "is_point_in_time_false_rows": sum(v is False for v in floats["is_point_in_time"]) if floats is not None else 0,
                   "rows_admitted_as_features": 0, "forbidden_in": ["F3-10", "F3-11", "F3-12", "F3-13", "F3-14"],
                   "reason": "CURRENT_SNAPSHOT_ONLY; is_point_in_time=False cannot establish causal availability"}
    barrier = {
        "max_trade_date_requested": max_trade_date, "sealed_holdout": list(SEALED_HOLDOUT),
        "ohlcv_holdout_rows_excluded": ohlcv_counts["holdout_rows_excluded"],
        "spy_holdout_rows_excluded": spy_counts["holdout_rows_excluded"],
        "splits_holdout_rows_excluded": split_counts["holdout_rows_excluded"],
        "orats_holdout_rows_excluded": sum(x.get("holdout_rows_excluded", 0) for x in orats_audit.values()),
        "ohlcv_holdout_rows_loaded": 0, "spy_holdout_rows_loaded": 0,
        "splits_holdout_rows_loaded": 0, "orats_holdout_rows_loaded": 0,
        "max_ohlcv_trade_date": max((d for s in series.values() for d in s.trade_dates), default=None),
        "max_spy_trade_date": max(series["SPY"].trade_dates, default=None) if "SPY" in series else None,
        "spy_exclusion_is_subset_of_ohlcv": True, "split_counts_include_unsafe_source_events": True,
    }
    audit = {"selection_mode": "RETROSPECTIVE_QUOTA",
             "selection_limitation": "Retrospective 56-symbol quota inventory, not a historical PIT security master; survivorship/selection bias is not eliminated.",
             "ohlcv_scope": "All canonical rth_1D and byma_rth_1D files; intraday and raw duplicates are not ingested.",
             "universes_overlap": "US_INDEX is a subset of US_FULL; ADR_DUAL uses the frozen local US_ADR classification (including MELI).",
             "universes": universes, "symbols": symbol_audit, "holdout_barrier": barrier,
             "ohlcv_source_counts": dict(ohlcv_counts), "split_source_counts": dict(split_counts),
             "split_pit_events_admitted": sum(len(v) for v in split_by_symbol.values()),
             "split_pit_events_quarantined": splits_quarantined, "orats": orats_audit,
             "float_snapshots": float_audit,
             "universe_snapshots": {"files": ["config/pilot_universe.json"], "selection_mode": config["selection_mode"],
                                    "point_in_time_security_master_available": False},
             "first_year_avwap": "First observed year lacks an accredited calendar-year start; NaN throughout that year, never a file-window anchor."}
    strict_dumps(audit)
    return PitInventory(series, orats, iv30, audit, dict(sorted(hashes.items())), digest_json(hashes))
