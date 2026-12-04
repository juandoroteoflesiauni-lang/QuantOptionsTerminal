"""Offline DR-1 preregistered F3-12A/B runner over the sealed Track 1 catalog."""
from __future__ import annotations

import argparse
from collections import Counter, defaultdict
from concurrent.futures import ProcessPoolExecutor
from dataclasses import dataclass, replace
from datetime import date
import hashlib
import math
import multiprocessing
import os
from pathlib import Path
import subprocess
from typing import Any, Mapping, Sequence

# Process-level work and bootstrap have independent, bounded thread budgets.
for _thread_setting in ("OPENBLAS_NUM_THREADS", "MKL_NUM_THREADS", "OMP_NUM_THREADS", "POLARS_MAX_THREADS"):
    os.environ.setdefault(_thread_setting, "1")

import duckdb
import numpy as np
import polars as pl
from options_pit_pipeline.contracts import next_session
from validation_harness.inference import bh_fdr_adjust, prospective_power_and_mde, romano_wolf_stepdown_pvals
from validation_harness.manifest import ExperimentManifest, sanitize_strict_json
from validation_harness.placebos import synchronized_circular_shift_null

from structural_context.kde_confluence import build_kde_confluence_zones, compute_union_coverage
from structural_context.pit_inventory import (
    MAX_TRADE_DATE, SEALED_HOLDOUT, PitSeries, _normalize_daily, assert_pit_dates, digest_json, strict_dumps,
)
from structural_context.run_f3_9_foundation import (
    GOVERNANCE, PACKAGE_ROOT, REPO_ROOT, assert_no_secrets, seal_manifest, strict_loads,
)
from structural_context.structural_zones import (
    PILLARS, CandidateLevel, DerivativesWallSnapshot, ZoneInterval, adapt_derivatives_wall_levels,
    compute_causal_avwap_levels, compute_causal_price_structure_levels, compute_causal_volume_profile_levels,
)
from structural_context.volatility_estimators import atr_wilder
from structural_context.zone_event_study import (
    METRICS, _contrast, _daily_arrays, _matched_placebos,
)

START = "2021-01-15"
WHAM_START = "2023-01-04"
DEFAULT_DATA_ROOT = Path("C:/dev/QuantOptionsTerminal/research/avwap_oracle/data")
DEFAULT_CATALOG_PATH = Path("C:/dev/QuantOptionsTerminal/research/options_pit_pipeline/out/pit_catalog.duckdb")
STEM = "dr1_f3_12_empirical"
MANIFEST_PATH = PACKAGE_ROOT / f"manifests/{STEM}_manifest.json"
REPORT_PATH = PACKAGE_ROOT / f"reports/{STEM}_report.json"
MARKDOWN_PATH = REPORT_PATH.with_suffix(".md")

HORIZONS = (1, 2, 5, 10, 15)
H_MAX = max(HORIZONS)
SEED = 42
ALPHA = 0.05
BOOTSTRAPS = 999
REPLICAS = 8
MAX_PLACEBO_ATTEMPTS = 64
N_SHIFTS = 199
EMBARGO = 15
MIN_SHIFT = H_MAX + EMBARGO
REFERENCE_ATR = 5.0
DISTANCE_ATR_TOL = 0.50
PARITY_TOL = 1e-9
MAX_UNMATCHED = 0.15
MIN_POWER = 0.60
POWER_INPUTS = {metric: (0.15, math.sqrt(0.5)) if metric.endswith("_flag") else (0.30, 1.0)
                for metric in METRICS}

PRICE_PILLARS = PILLARS[:3]
ALL_PRICE = "ALL_PRICE_PILLARS"
ALL_PLUS = "ALL_PRICE_PLUS_DERIVATIVES"
ONE_PILLAR = "N_PILLARS_EQ_1"
MULTI_PILLAR = "N_PILLARS_GE_2"
BUCKETS = ("MORNING_0933", "NEAR_CLOSE")
WALL_COLUMNS = ("call_wall_strike", "put_wall_strike", "zero_gamma_est")
UNIVERSE_ORDER = ("SPY", "QQQ", "US_INDEX", "US_FULL", "ADR_DUAL", "BYMA_LITE")
A = "F3-12A"
B = "F3-12B_GEX"
W = "F3-12B_WHAM"
CORE_KEYS = ("trade_date", "source_trade_date", "available_trade_date", "effective_trade_date",
             "availability_status")
CLOCK_FIELDS = CORE_KEYS[1:4]
GEX_FIELDS = ("massive_spot", *WALL_COLUMNS, "net_gex_raw_gamma_oi", "sampling_mode", "dealer_assumption")
WHAM_FIELDS = ("macroShare10d", "wham_timing_bucket")
BAR_FIELDS = ("time", "open", "high", "low", "close", "volume")
CONFIG = {
    "atr_wilder_window": 14,
    "volume_profile": {"window": 20, "bins": 32, "value_area_fraction": 0.70},
    "avwap": {"anchor": "YTD", "sigma_multiples": [0, -1, 1, -2, 2], "max_atr_distance": 3.0,
              "first_year": "only if first verified NYSE session of the year is available"},
    "swing_lag": 2,
    "kde_bw_mult": 0.25,
    "pillar_weights": dict.fromkeys(PILLARS, 1.0),
    "reference_range_atr": REFERENCE_ATR,
    "touch_buffer_mult": 0.0,
    "non_overlap_bars": H_MAX,
    "cooldown": 0,
    "horizons": list(HORIZONS),
    "placebos": {"replicas": REPLICAS, "max_attempts": MAX_PLACEBO_ATTEMPTS,
                 "min_separation_atr": 0.25, "distance_atr_tol": DISTANCE_ATR_TOL,
                 "coverage_parity_tolerance": PARITY_TOL, "max_unmatched_rate": MAX_UNMATCHED},
    "circular_shift": {"n_shifts": N_SHIFTS, "min_shift": MIN_SHIFT, "embargo": EMBARGO,
                       "coordinate": "ABSOLUTE_PRICE_ZONE_CALENDAR", "scope": A},
    "inference": {"alpha": ALPHA, "n_boot": BOOTSTRAPS, "min_power": MIN_POWER,
                  "mre_sigma": {metric: list(values) for metric, values in POWER_INPUTS.items()},
                  "fdr": "EXPLORATORY_SCREENING_ONLY", "seed": SEED},
    "volatility_regime": {"measure": "ATR14/close", "quantile": 0.5, "min_obs": 63},
    "wham_regime": {"measure": "macroShare10d", "quantile": 0.5, "min_obs": 20, "buckets": list(BUCKETS)},
    "derivatives_availability": "exact effective session, immediately preceding source session",
    "gex_price_basis": "exact comparison to original and split-normalized close at source session",
}
HASH_DOMAINS = {
    "data_snapshot_version": "canonical JSON of sorted PIT input projections, universe metadata and audit",
    "code_git_commit_sha": "git HEAD of the isolated worktree",
    "code_file_sha256": "SHA-256 of source bytes with CRLF normalized to LF; no other normalization",
    "code_source_sha256": "canonical JSON of relative source paths and LF-canonical SHA-256",
    "manifest_sha256": "canonical 20 DR-7 fields, including config digest in target definition",
    "envelope_sha256": "canonical strict manifest JSON without envelope_sha256",
    "report_sha256": "canonical strict report JSON without report_sha256 and envelope_sha256",
    "markdown_sha256": "UTF-8 Markdown with LF, excluding its final seal footer",
}


@dataclass(frozen=True)
class SymbolInput:
    series: PitSeries
    raw_close: tuple[float, ...]
    gex: tuple[dict[str, Any], ...]
    wham: tuple[dict[str, Any], ...]


@dataclass(frozen=True)
class PitInputs:
    symbols: dict[str, SymbolInput]
    universes: dict[str, tuple[str, ...]]
    calendar: tuple[str, ...]
    audit: dict[str, Any]
    data_snapshot_version: str


@dataclass(frozen=True)
class CandidateBook:
    scale: np.ndarray
    price: list[list[CandidateLevel]]
    derivatives: list[list[CandidateLevel]]
    gamma: dict[int, str]
    wham: dict[int, tuple[str, str]]
    split_basis: dict[str, int]


def _catalog_rows(con: duckdb.DuckDBPyConnection, name: str, fields: Sequence[str]) -> list[dict[str, Any]]:
    """Project only selected PIT values; null effective dates retain audit status."""
    projection = ", ".join(f'"{key}"' for key in fields)
    rows = con.execute(f"""
        SELECT {projection} FROM {name}
        WHERE trade_date <= ? AND source_trade_date <= ? AND available_trade_date <= ?
          AND (effective_trade_date IS NULL OR effective_trade_date <= ?) AND pit_eligible
        ORDER BY symbol, trade_date
    """, [date.fromisoformat(MAX_TRADE_DATE)] * 4).fetchall()
    return [dict(zip(fields, (value.isoformat() if isinstance(value, date) else value for value in row)))
            for row in rows]


def _assert_dates(row: Mapping[str, Any]) -> None:
    source, available, effective = (row[key] for key in CLOCK_FIELDS)
    assert_pit_dates(tuple(value for value in (row["trade_date"], source, available, effective)
                           if value is not None))
    if source != row["trade_date"] or available < source:
        raise ValueError("INVALID_SOURCE_OR_AVAILABLE_DATE")
    if effective is None:
        if source != MAX_TRADE_DATE or row["availability_status"] != "NEXT_SESSION_BEYOND_PIT_CUTOFF":
            raise ValueError("INVALID_NULL_EFFECTIVE_DATE")
    elif effective < available:
        raise ValueError("INVALID_EFFECTIVE_DATE")


def _group(rows: Sequence[dict[str, Any]]) -> dict[str, list[dict[str, Any]]]:
    groups = defaultdict(list)
    previous = None
    for row in rows:
        _assert_dates(row)
        key = row["symbol"], row["trade_date"]
        if previous is not None and key <= previous:
            raise ValueError("DUPLICATE_OR_UNSORTED_PIT_KEY")
        groups[row["symbol"]].append(row)
        previous = key
    return dict(groups)


def _price_input(symbol: str, rows: Sequence[dict[str, Any]], splits: Sequence[dict[str, Any]]) -> SymbolInput:
    # F3-9 owns exact UTC-second validation, META quarantine and normalization.
    records = [{"trade_date": row["trade_date"], "ts_open_utc_s": row["time"],
                "o": row["open"], "h": row["high"], "l": row["low"],
                "c": row["close"], "W": row["volume"]} for row in rows]
    events = []
    for row in splits:
        sf, st = row["split_from_canonical"], row["split_to_canonical"]
        if not (_positive(sf) and _positive(st)):
            raise ValueError(f"INVALID_SAFE_SPLIT {symbol} {row['trade_date']}")
        events.append({"effective_date": row["trade_date"], "ratio": st / sf})
    series, quarantine = _normalize_daily(symbol, records, events)
    if quarantine:
        raise ValueError(f"UNEXPECTED_OHLCV_QUARANTINE {symbol} {quarantine}")
    if series.trade_dates != tuple(row["trade_date"] for row in rows):
        raise ValueError(f"CATALOG_AND_F3_9_PRICE_DATES_DISAGREE {symbol}")
    return SymbolInput(series, tuple(row["close"] for row in rows), (), ())


def _verify_panel(con: duckdb.DuckDBPyConnection, catalog: Mapping[str, Sequence[dict[str, Any]]]) -> dict[str, Any]:
    projections = ["symbol", "trade_date"]
    names = ("orats_gex_opex", "orats_wham", "orats_cores")
    for name in names:
        suffix = {"orats_gex_opex": GEX_FIELDS[:5], "orats_wham": WHAM_FIELDS,
                  "orats_cores": ("iv_30d_dec",)}[name]
        projections.extend(f"{name}_{key}_t_lag1" for key in (*CLOCK_FIELDS, *suffix))
    panel = _catalog_rows(con, "v_pit_spy_qqq_panel", projections)
    expected = [{"symbol": row["symbol"], "trade_date": row["trade_date"]}
                for row in catalog["ohlcv"] if row["symbol"] in ("SPY", "QQQ")]
    if [{key: row[key] for key in ("symbol", "trade_date")} for row in panel] != expected:
        raise ValueError("PANEL_PRICE_CALENDAR_MISMATCH")
    lookups = {name: {(row["symbol"], row["effective_trade_date"]): row
                      for row in catalog[name] if row["effective_trade_date"] is not None}
               for name in names}
    coverage: dict[str, Counter] = defaultdict(Counter)
    for row in panel:
        symbol, day = row["symbol"], row["trade_date"]
        for name in names:
            observed = lookups[name].get((symbol, day))
            for key in projections:
                if key.startswith(name + "_"):
                    source_key = key[len(name) + 1:-7]
                    if row[key] != (observed[source_key] if observed else None):
                        raise ValueError(f"PANEL_EXACT_JOIN_MISMATCH {symbol} {day} {key}")
            coverage[symbol][name] += int(observed is not None)
            if name == "orats_cores" and observed and _positive(observed["iv_30d_dec"]):
                coverage[symbol]["cores_iv30_valid"] += 1
    return {symbol: dict(counts) for symbol, counts in sorted(coverage.items())}


def load_inputs(data_root: Path = DEFAULT_DATA_ROOT, catalog_path: Path = DEFAULT_CATALOG_PATH) -> PitInputs:
    """Read only cutoff-scoped projections. Holdout audit queries return date counts only."""
    data_root = Path(data_root).resolve(strict=True)
    catalog_path = Path(catalog_path).resolve(strict=True)
    config = strict_loads((data_root.parent / "config/pilot_universe.json").read_text(encoding="utf-8"))
    if config["selection_mode"] != "RETROSPECTIVE_QUOTA":
        raise ValueError("UNREVIEWED_UNIVERSE_SELECTION")
    metadata = {row["ticker"]: (row["asset_class"], row["is_delisted"]) for row in config["instruments"]}
    float_rows, float_non_pit = pl.scan_parquet(data_root / "snapshots/float_snapshots.parquet").select(
        pl.len(), (~pl.col("is_point_in_time")).sum()).collect().row(0)
    byma_bars = tuple((data_root / "canonical/byma_rth_1D").glob("*.parquet"))
    if byma_bars:
        raise ValueError("BYMA_SOURCE_CHANGED_FROM_PREREGISTERED_SNAPSHOT")

    with duckdb.connect(str(catalog_path), read_only=True) as con:
        con.execute("SET threads=1")
        views = ("v_pit_ohlcv", "v_pit_orats_gex_opex", "v_pit_orats_wham", "v_pit_orats_cores",
                 "v_pit_spy_qqq_panel")
        violations = {view: con.execute(
            f"SELECT count(*) FROM {view} WHERE greatest({', '.join(CORE_KEYS[:4])}) > ?",
            [date.fromisoformat(MAX_TRADE_DATE)]).fetchone()[0] for view in views}
        if any(violations.values()):
            raise ValueError(f"CATALOG_HOLDOUT_BREACH {violations}")
        excluded_gex = con.execute("""
            SELECT count(*) FROM orats_gex_opex
            WHERE source_trade_date <= ? AND trade_date <= ? AND NOT is_quality_eligible
        """, [date.fromisoformat(MAX_TRADE_DATE)] * 2).fetchone()[0]
        catalog = {}
        for key, view, fields in (
            ("ohlcv", "v_pit_ohlcv", BAR_FIELDS),
            ("splits", "splits", ("split_from_canonical", "split_to_canonical", "safe_to_apply")),
            ("orats_gex_opex", "v_pit_orats_gex_opex", GEX_FIELDS),
            ("orats_wham", "v_pit_orats_wham", WHAM_FIELDS),
            ("orats_cores", "v_pit_orats_cores", ("iv_30d_dec",)),
        ):
            rows = _catalog_rows(con, view, ("symbol", *CORE_KEYS, "is_quality_eligible", *fields))
            if key != "splits" and any(not row["is_quality_eligible"] for row in rows):
                raise ValueError(f"CATALOG_QUALITY_BREACH {key}")
            catalog[key] = [row for row in rows if row["is_quality_eligible"]
                            and (key != "splits" or row["safe_to_apply"])]
        panel = _verify_panel(con, catalog)

    prices = _group(catalog["ohlcv"])
    removed_meta = [row for row in prices["META"] if row["trade_date"] < "2022-06-09"]
    prices["META"] = [row for row in prices["META"] if row["trade_date"] >= "2022-06-09"]
    catalog["ohlcv"] = [row for rows in prices.values() for row in rows]
    splits = _group(catalog["splits"])
    gex = _group(catalog["orats_gex_opex"])
    wham = _group(catalog["orats_wham"])

    calendar = tuple(row["trade_date"] for row in prices["SPY"])
    if calendar[0] != START or calendar[-1] != MAX_TRADE_DATE or any(
        next_session(date.fromisoformat(a)).isoformat() != b for a, b in zip(calendar, calendar[1:])
    ):
        raise ValueError("SPY_DOES_NOT_MATCH_FULL_NYSE_CALENDAR")
    offsets = {day: index for index, day in enumerate(calendar)}

    symbols = {}
    for symbol, rows in prices.items():
        series = _price_input(symbol, rows, splits.get(symbol, ()))
        dates = series.series.trade_dates
        start = offsets[dates[0]]
        if calendar[start:start + len(dates)] != dates:
            raise ValueError(f"DISCONTINUOUS_SYMBOL_CALENDAR {symbol}")
        symbols[symbol] = replace(series, gex=tuple(gex.get(symbol, ())), wham=tuple(wham.get(symbol, ())))
    if set(symbols) != set(metadata):
        raise ValueError("CATALOG_UNIVERSE_MISMATCH")

    adrs = tuple(symbol for symbol in symbols if metadata[symbol][0] == "US_ADR")
    universes = {"SPY": ("SPY",), "QQQ": ("QQQ",), "US_INDEX": ("QQQ", "SPY"),
                 "US_FULL": tuple(symbol for symbol in symbols if symbol not in adrs),
                 "ADR_DUAL": adrs, "BYMA_LITE": ()}
    universe_audit = {name: {"status": "AVAILABLE" if members else "DATA_UNAVAILABLE",
                             "symbols": list(members), "bars": sum(len(symbols[s].raw_close) for s in members),
                             "delisted_symbols": [s for s in members if metadata[s][1]]}
                      for name, members in universes.items()}
    audit = {
        "universe_selection_mode": config["selection_mode"], "universes": universe_audit,
        "max_trade_date": MAX_TRADE_DATE, "sealed_holdout": list(SEALED_HOLDOUT),
        "holdout_rows_loaded": 0, "catalog_dates_beyond_cutoff_by_view": violations,
        "meta_entity_quarantined": len(removed_meta), "gex_quality_excluded": excluded_gex,
        "float": {"pit_eligible": False, "rows_on_disk": float_rows, "is_point_in_time_false_rows": float_non_pit,
                  "rows_admitted": 0},
        "catalog_eligible_rows": {key: len(rows) for key, rows in catalog.items()},
        "source_cutoff_without_effective_date": {
            key: sum(row["effective_trade_date"] is None for row in rows) for key, rows in catalog.items()},
        "spy_qqq_exact_lag1_panel": panel,
    }
    data = sanitize_strict_json({"catalog": catalog, "universe_metadata": metadata, "audit": audit})
    return PitInputs(symbols, universes, calendar, audit, digest_json(data))


def _positive(value: Any) -> bool:
    return value is not None and math.isfinite(value) and value > 0


def _deliveries(
    records: Sequence[dict[str, Any]], dates: Sequence[str], cutoff: str,
) -> dict[int, dict[str, Any]]:
    """Map exact source/target pairs to signal index s, even for sparse series."""
    assert_pit_dates(dates, max_trade_date=cutoff)
    targets = {day: i for i, day in enumerate(dates) if i > 0}
    result = {}
    for row in records:
        _assert_dates(row)
        effective = row["effective_trade_date"]
        if not row["is_quality_eligible"] or effective is None or effective > cutoff:
            continue
        source = row["source_trade_date"]
        if next_session(date.fromisoformat(source)).isoformat() != effective:
            raise ValueError("NOT_NEXT_SESSION_DELIVERY")
        t = targets.get(effective)
        if t is None or source != dates[t - 1] or row["available_trade_date"] > effective:
            continue
        if t - 1 in result:
            raise ValueError("DUPLICATE_EFFECTIVE_OBSERVATION")
        result[t - 1] = row
    return result


def gex_levels(
    data: SymbolInput, scale: np.ndarray, cutoff: str,
) -> tuple[list[list[CandidateLevel]], dict[int, str], dict[str, int]]:
    bars, dates = data.series.bars, data.series.trade_dates
    delivered = _deliveries(data.gex, dates, cutoff)
    snapshots: list[DerivativesWallSnapshot | None] = [None] * len(bars)
    basis = Counter()
    gamma = {}
    for s, row in delivered.items():
        t = s + 1
        raw, close, spot = data.raw_close[s], bars[s]["close"], row["massive_spot"]
        if spot == raw:
            # Multiply the exact same forward ratios, in order, as F3-9 at s.
            factor = math.prod(split["ratio"] for split in data.series.splits
                               if dates[0] < split["effective_date"] <= dates[s])
            if spot * factor != close:
                raise ValueError(f"SPLIT_FACTOR_DOES_NOT_REPRODUCE_CLOSE {data.series.symbol} {dates[s]}")
            basis["RAW_CONVERTED" if factor != 1.0 else "RAW_AND_NORMALIZED_EQUAL"] += 1
        elif spot == close:
            factor = 1.0
            basis["ALREADY_NORMALIZED"] += 1
        else:
            raise ValueError(f"UNVERIFIED_GEX_STRIKE_BASIS {data.series.symbol} {dates[s]}")

        walls = [row[key] * factor if _positive(row[key]) else None for key in WALL_COLUMNS]
        snapshots[t] = DerivativesWallSnapshot(s, t, s, *walls, source_trade_date=dates[s],
                                              effective_trade_date=dates[t])
        value = row["net_gex_raw_gamma_oi"]
        gamma[s] = ("GAMMA_POS" if value > 0 else "GAMMA_NEG" if value < 0 else "GAMMA_ZERO") \
            if value is not None and math.isfinite(value) else "GAMMA_UNAVAILABLE"

    # The public adapter validates the t delivery. The event engine takes the
    # s slot for the s -> t event. Only s volatility enters that slot.
    delivery_scale = np.r_[np.nan, scale[:-1]] if len(scale) else scale
    levels_at_delivery = adapt_derivatives_wall_levels(bars, delivery_scale, snapshots)
    levels_at_signal = [[] for _ in bars]
    for s in delivered:
        levels_at_signal[s] = [replace(level, confirmed_at_idx=s, metadata={
            **level.metadata, "source_trade_date": dates[s], "effective_trade_date": dates[s + 1],
        }) for level in levels_at_delivery[s + 1]]
    return levels_at_signal, gamma, dict(sorted(basis.items()))


def _regime(value: float, history: list[float], minimum: int, names: tuple[str, str]) -> str:
    if not math.isfinite(value):
        return "UNCLASSIFIED"
    history.append(value)
    return names[int(value > float(np.median(history)))] if len(history) >= minimum else "UNCLASSIFIED"


def build_candidates(data: SymbolInput, cutoff: str = MAX_TRADE_DATE) -> CandidateBook:
    bars, dates = data.series.bars, data.series.trade_dates
    assert_pit_dates(dates, max_trade_date=cutoff)
    scale = atr_wilder(*([bar[key] for bar in bars] for key in ("high", "low", "close")), window=14)
    vp = compute_causal_volume_profile_levels(bars, scale, window=20, n_bins=32, value_area_fraction=0.70)
    avwap = compute_causal_avwap_levels(bars, scale, max_atr_distance=3.0)
    if dates:
        jan_one = date(int(dates[0][:4]), 1, 1)
        first_session = next_session(jan_one.replace(year=jan_one.year - 1, month=12, day=31)).isoformat()
        if dates[0] != first_session:
            avwap = [row if day[:4] != dates[0][:4] else [] for row, day in zip(avwap, dates, strict=True)]
    structure = compute_causal_price_structure_levels(bars, scale, k=2)
    price = [v + a + p for v, a, p in zip(vp, avwap, structure, strict=True)]
    derivatives, gamma, basis = gex_levels(data, scale, cutoff)
    wham: dict[int, tuple[str, str]] = {}
    history: dict[str, list[float]] = defaultdict(list)
    for s, row in sorted(_deliveries(data.wham, dates, cutoff).items()):
        bucket, value = row["wham_timing_bucket"], row["macroShare10d"]
        if row["source_trade_date"] >= WHAM_START and bucket in BUCKETS:
            label = _regime(float(value) if value is not None else math.nan,
                            history[bucket], 20, ("LOW_MACRO", "HIGH_MACRO"))
            wham[s] = bucket, label
    return CandidateBook(scale, price, derivatives, gamma, wham, basis)


def _kde(rows: Sequence[Sequence[CandidateLevel]], scale: np.ndarray, pillars: Sequence[str]):
    return build_kde_confluence_zones(rows, scale, pillars=pillars, bw_mult=0.25, exclude_distant_anchors=True)



@dataclass
class Geometry:
    zones: list[list[ZoneInterval]]
    placebos: list[list[list[ZoneInterval]]]
    coverage: np.ndarray
    matched: np.ndarray
    parity_error: np.ndarray
    component_unmatched: np.ndarray
    attempts: np.ndarray


@dataclass
class Cell:
    real: np.ndarray
    paired_real: np.ndarray
    placebo: np.ndarray
    shifted: np.ndarray | None
    null_sums: np.ndarray | None
    diagnostics: np.ndarray
    max_parity_error: float
    max_component_unmatched: float


@dataclass
class SymbolStudy:
    cells: dict[tuple[str, str, str], Cell]
    split_basis: dict[str, int]
    gex: dict[str, int]
    wham: dict[str, int]


def _seed(*identity: str) -> int:
    encoded = strict_dumps([SEED, *identity]).encode("utf-8")
    return int.from_bytes(hashlib.sha256(encoded).digest()[:8], "big")


def _geometry(
    data: SymbolInput, scale: np.ndarray, zones: Sequence[Sequence[ZoneInterval]],
    eligible: np.ndarray, study: str, variant: str, labels: Sequence[str],
) -> Geometry:
    bars, dates = data.series.bars, data.series.trade_dates
    n = len(bars)
    geometry = Geometry([], [[[] for _ in bars] for _ in range(REPLICAS)], np.zeros(n),
                        np.ones(n, dtype=bool), np.zeros(n), np.zeros(n), np.zeros(n, dtype=np.int64))
    for s, row in enumerate(zones):
        spot, v = bars[s]["close"], scale[s]
        if not row or not math.isfinite(v) or v <= 0:
            geometry.zones.append([])
            continue
        bounds = spot - REFERENCE_ATR * v, spot + REFERENCE_ATR * v
        geometry.coverage[s] = compute_union_coverage(row, bounds)
        clipped = []
        # The KDE already merges intersecting intervals. Clipping preserves disjointness.
        for z in row:
            low, high = max(z.low, bounds[0]), min(z.high, bounds[1])
            if high > low:
                clipped.append(replace(z, low=low, high=high, center=(low + high) / 2.0))
        geometry.zones.append(clipped)
        if not (eligible[s] and s + 2 < n and clipped):
            continue
        controls, diag = _matched_placebos(
            clipped, spot=spot, scale=v, reference_range=bounds, n_replicas=REPLICAS,
            max_attempts=MAX_PLACEBO_ATTEMPTS, distance_atr_tol=DISTANCE_ATR_TOL,
            seed=_seed(data.series.symbol, study, variant, labels[s], dates[s]),
        )
        parity = max(diag["parity_errors"], default=0.0)
        geometry.parity_error[s] = parity
        geometry.component_unmatched[s] = diag["unmatched_rate"]
        geometry.attempts[s] = diag["attempts"]
        exact = len(controls) == REPLICAS and parity <= PARITY_TOL and diag["unmatched_rate"] <= MAX_UNMATCHED
        geometry.matched[s] = exact
        if exact:
            for r, replica in enumerate(controls):
                geometry.placebos[r][s] = replica
    return geometry


def _risk_mask(scale: np.ndarray) -> np.ndarray:
    return np.isfinite(scale) & (scale > 0) & (np.arange(len(scale)) + 2 < len(scale))


def _reaction_array(
    bars: Sequence[Mapping[str, Any]], zones: Sequence[Sequence[ZoneInterval]],
    scale: np.ndarray, eligible: np.ndarray,
) -> np.ndarray:
    if not np.any(eligible):
        return np.zeros((len(bars), len(HORIZONS), 1 + len(METRICS)))
    arrays, _ = _daily_arrays(bars, zones, scale, HORIZONS, cooldown=0, touch_buffer_mult=0.0,
                              eligible=np.flatnonzero(eligible), outcome_indices=None, embargo=())
    return np.stack([arrays[h] for h in HORIZONS], axis=1)


def _draw_shifts(n: int) -> tuple[int, ...]:
    if n < 2 * MIN_SHIFT:
        return ()
    dates = np.arange(n)
    return synchronized_circular_shift_null(dates, dates, lambda _s, _o: 0.0,
                                             min_shift=MIN_SHIFT, n_shifts=N_SHIFTS, seed=SEED).shifts_used


def _shifted_reactions(
    bars: Sequence[Mapping[str, Any]], scale: np.ndarray, zones: list[list[ZoneInterval]],
    eligible: np.ndarray, offset: int, calendar_size: int, draws: tuple[int, ...],
    masks: Mapping[str, np.ndarray],
) -> tuple[dict[str, np.ndarray], dict[str, np.ndarray]]:
    # No bounds depend on the response horizon. Broad phase rejects only rows
    # whose intervals cannot intersect the next bar. Track 3 scores surviving rows.
    row_low = np.r_[[min((z.low for z in row), default=math.inf) for row in zones], math.inf]
    row_high = np.r_[[max((z.high for z in row), default=-math.inf) for row in zones], -math.inf]
    neutral_zones = [[replace(z, bar_idx=0) for z in row] for row in zones]
    targets = np.flatnonzero(eligible)
    touch_low = np.array([bars[t + 1]["low"] for t in targets])
    touch_high = np.array([bars[t + 1]["high"] for t in targets])
    null = {name: np.zeros((len(draws), len(HORIZONS), len(METRICS))) for name in masks}
    mean = np.zeros((len(bars), len(HORIZONS), 1 + len(METRICS)))
    positions: dict[int, list[int]] = defaultdict(list)
    for draw_id, shift in enumerate(draws):
        positions[shift].append(draw_id)
    mask_indices = {name: np.flatnonzero(mask) for name, mask in masks.items()}
    for shift, draw_ids in sorted(positions.items()):
        source = (targets + offset - shift) % calendar_size - offset
        source[(source < 0) | (source >= len(bars))] = len(bars)
        possible = (row_high[source] >= touch_low) & (row_low[source] <= touch_high)
        shifted = [[] for _ in bars]
        for target, origin in zip(targets[possible], source[possible], strict=True):
            shifted[target] = neutral_zones[origin]
        if not np.any(possible):
            continue
        arr = _reaction_array(bars, shifted, scale, eligible)
        mean += arr * len(draw_ids)
        for name, indices in mask_indices.items():
            null[name][draw_ids] = arr[indices, :, 1:].sum(axis=0)
    mean /= len(draws)
    return {name: mean * mask[:, None, None] for name, mask in masks.items()}, null


def _evaluate_geometry(
    data: SymbolInput, scale: np.ndarray, geometry: Geometry, eligible: np.ndarray,
    masks: Mapping[str, np.ndarray], offset: int, calendar_size: int, draws: tuple[int, ...] = (),
    common_matched: np.ndarray | None = None, common_occupied: np.ndarray | None = None,
) -> dict[str, Cell]:
    bars = data.series.bars
    matched = geometry.matched if common_matched is None else common_matched
    occupied = (geometry.coverage > 0) if common_occupied is None else common_occupied
    real = _reaction_array(bars, geometry.zones, scale, eligible)
    paired = eligible & matched
    paired_real = real if np.array_equal(eligible, paired) else _reaction_array(
        bars, geometry.zones, scale, paired,
    )
    control = np.zeros_like(real)
    for replica in geometry.placebos:
        control += _reaction_array(bars, replica, scale, paired)
    control /= REPLICAS
    shifted, null = _shifted_reactions(bars, scale, geometry.zones, eligible, offset, calendar_size, draws,
                                       masks) if draws else ({}, {})

    cells = {}
    for name, mask in masks.items():
        by_horizon = []
        for h in HORIZONS:
            dates = mask & eligible & (np.arange(len(bars)) + 1 + h < len(bars))
            by_horizon.append([dates.sum(), geometry.coverage[dates].sum(), (dates & occupied).sum(),
                               (dates & occupied & ~matched).sum(), (dates & matched).sum(),
                               geometry.attempts[dates].sum()])
        active = mask & eligible
        expand = mask[:, None, None]
        cells[name] = Cell(real * expand, paired_real * expand, control * expand, shifted.get(name),
                           null.get(name), np.array(by_horizon),
                           float(np.max(geometry.parity_error[active], initial=0.0)),
                           float(np.max(geometry.component_unmatched[active], initial=0.0)))
    return cells


def _study_symbol(job: tuple[SymbolInput, int, int, bool, tuple[int, ...]]) -> SymbolStudy:
    data, offset, calendar_size, use_gex, draws = job
    book = build_candidates(data)
    scale, bars = book.scale, data.series.bars
    eligible = _risk_mask(scale)

    vol_labels = []
    history = []
    for v, bar in zip(scale, bars, strict=True):
        vol_labels.append(_regime(v / bar["close"], history, 63, ("LOW_VOL", "HIGH_VOL")))
    vol_masks = {"ALL": eligible, **{label: np.array(vol_labels) == label for label in ("LOW_VOL", "HIGH_VOL")}}
    price_zones = _kde(book.price, scale, PRICE_PILLARS)
    cells = {}
    for variant, zones in (
        *((pillar, _kde(book.price, scale, (pillar,))) for pillar in PRICE_PILLARS),
        (ALL_PRICE, price_zones),
        (ONE_PILLAR, [[z for z in row if z.n_pillars == 1] for row in price_zones]),
        (MULTI_PILLAR, [[z for z in row if z.n_pillars >= 2] for row in price_zones]),
    ):
        geometry = _geometry(data, scale, zones, eligible, A, variant, vol_labels)
        result = _evaluate_geometry(data, scale, geometry, eligible, vol_masks, offset, calendar_size, draws)
        cells.update({(A, variant, stratum): cell for stratum, cell in result.items()})

    gex_counts = Counter()
    if use_gex:
        gamma = [book.gamma.get(s, "NO_OBSERVATION") for s in range(len(bars))]
        gex_eligible = eligible & (np.array(gamma) != "NO_OBSERVATION")
        gex_counts.update(gamma[s] for s in np.flatnonzero(gex_eligible))
        gex_counts["OBSERVED"] = len(book.gamma)
        gex_counts["NO_WALL_LEVEL_ON_ELIGIBLE_DATE"] = sum(not book.derivatives[s]
                                                          for s in np.flatnonzero(gex_eligible))
        combined = [price + walls if allowed else [] for price, walls, allowed
                    in zip(book.price, book.derivatives, gex_eligible, strict=True)]
        geometries = {
            variant: _geometry(data, scale, zones, gex_eligible, B, variant, gamma)
            for variant, zones in (
                ("DERIVATIVES", _kde(book.derivatives, scale, ("DERIVATIVES",))),
                (ALL_PRICE, price_zones),
                (ALL_PLUS, _kde(combined, scale, PILLARS)),
            )
        }
        common_match = np.logical_and.reduce([g.matched for g in geometries.values()])
        common_occupied = np.logical_or.reduce([g.coverage > 0 for g in geometries.values()])
        masks = {"ALL": gex_eligible, **{label: np.array(gamma) == label for label in ("GAMMA_POS", "GAMMA_NEG")}}
        for variant, geometry in geometries.items():
            result = _evaluate_geometry(data, scale, geometry, gex_eligible, masks, offset, calendar_size,
                                        common_matched=common_match, common_occupied=common_occupied)
            cells.update({(B, variant, stratum): cell for stratum, cell in result.items()})

    wham_counts = Counter()
    if data.series.symbol in ("SPY", "QQQ"):
        for bucket in BUCKETS:
            labels = [book.wham.get(s, (None, "NO_OBSERVATION")) for s in range(len(bars))]
            mask = eligible & np.array([observed == bucket for observed, _ in labels])
            regimes = [label for _, label in labels]
            wham_counts.update(f"{bucket}/{regimes[s]}" for s in np.flatnonzero(mask))
            strata = {"ALL": mask, **{label: mask & (np.array(regimes) == label)
                                       for label in ("LOW_MACRO", "HIGH_MACRO")}}
            geometry = _geometry(data, scale, price_zones, mask, W, bucket, regimes)
            result = _evaluate_geometry(data, scale, geometry, mask, strata, offset, calendar_size)
            cells.update({(W, bucket, stratum): cell for stratum, cell in result.items()})
    return SymbolStudy(cells, book.split_basis, dict(gex_counts), dict(wham_counts))


def _add_cell(pool: dict, key: tuple[str, str, str], cell: Cell, offset: int, size: int) -> None:
    if key not in pool:
        shape = size, *cell.real.shape[1:]
        pool[key] = Cell(*(np.zeros(shape) for _ in range(3)),
                         np.zeros(shape) if cell.shifted is not None else None,
                         np.zeros_like(cell.null_sums) if cell.null_sums is not None else None,
                         np.zeros_like(cell.diagnostics), 0.0, 0.0)
    combined = pool[key]
    index = slice(offset, offset + len(cell.real))
    combined.real[index] += cell.real
    combined.paired_real[index] += cell.paired_real
    combined.placebo[index] += cell.placebo
    if cell.shifted is not None:
        combined.shifted[index] += cell.shifted
        combined.null_sums += cell.null_sums
    combined.diagnostics += cell.diagnostics
    combined.max_parity_error = max(combined.max_parity_error, cell.max_parity_error)
    combined.max_component_unmatched = max(combined.max_component_unmatched, cell.max_component_unmatched)



def _power_details(n: int, optimistic_n: int, metric: str, family_size: int) -> dict[str, Any]:
    mre, sigma = POWER_INPUTS[metric]
    kwargs = dict(sigma=sigma, mre=mre, alpha=ALPHA, n_hypotheses=family_size, min_power_gate=MIN_POWER)
    gate = prospective_power_and_mde(n_obs=max(n, 2), target_power=MIN_POWER, **kwargs)
    target = prospective_power_and_mde(n_obs=max(n, 2), target_power=0.80, **kwargs)
    optimistic = (prospective_power_and_mde(n_obs=optimistic_n, target_power=MIN_POWER, **kwargs)
                  if optimistic_n >= 2 else None)
    return {
        "mre": mre, "sigma_ex_ante": sigma, "n_distinct_dates": n,
        "power_at_mre": gate.power_at_mre if n >= 2 else None,
        "mde_at_60pct": gate.mde_at_target_power if n >= 2 else None,
        "mde_at_80pct": target.mde_at_target_power if n >= 2 else None,
        "required_dates_at_60pct": gate.required_n_for_target_power,
        "required_dates_at_80pct": target.required_n_for_target_power,
        "additional_dates_at_60pct": max(0, gate.required_n_for_target_power - n),
        "optimistic_distinct_real_dates": optimistic_n,
        "mde_at_60pct_even_if_all_real_dates_matched": optimistic.mde_at_target_power if optimistic else None,
    }


def _metric_mean(arr: np.ndarray, column: int) -> float | None:
    count = float(arr[:, 0].sum())
    return float(arr[:, column].sum() / count) if count else None


def _counts(cell: Cell, h: int) -> dict[str, Any]:
    i = HORIZONS.index(h)
    days, coverage, nonempty, unmatched, paired, attempts = cell.diagnostics[i]
    return {
        "eligible_symbol_sessions": int(days), "union_coverage": float(coverage / days) if days else None,
        "nonempty_symbol_sessions": int(nonempty), "unmatched_symbol_sessions": int(unmatched),
        "matched_symbol_sessions": int(paired), "placebo_attempts": int(attempts),
        "unmatched_rate": float(unmatched / nonempty) if nonempty else None,
        "max_coverage_parity_error": cell.max_parity_error,
        "max_component_unmatched_rate_on_single_session": cell.max_component_unmatched,
        "real_events": int(cell.real[:, i, 0].sum()),
        "real_events_after_geometry_match": int(cell.paired_real[:, i, 0].sum()),
        "placebo_events_mean": float(cell.placebo[:, i, 0].sum()),
    }


def _comparison(
    left: Cell, right: Cell | None, h: int, metric: str, control: str,
    draws: tuple[int, ...], family_size: int,
) -> tuple[dict[str, Any], np.ndarray]:
    i, j = HORIZONS.index(h), METRICS.index(metric) + 1
    circular = control == "CIRCULAR_SHIFT"
    real = left.real if circular else left.paired_real
    baseline = left.shifted if circular else left.placebo
    raw = left.real[:, i, :]
    actual = real[:, i, :]
    benchmark = baseline[:, i, :]
    influence, effect, mean, control_mean = _contrast(actual, benchmark, j)
    counts = [np.count_nonzero(actual[:, 0]), np.count_nonzero(benchmark[:, 0])]
    optimistic_counts = [np.count_nonzero(raw[:, 0])]
    coverage = [_counts(left, h)]
    observed_yield = raw[:, j].sum()
    null_totals = left.null_sums[:, i, j - 1] if circular else None
    if right is not None:
        rhs_actual = (right.real if circular else right.paired_real)[:, i, :]
        rhs_base = (right.shifted if circular else right.placebo)[:, i, :]
        rhs_influence, rhs_effect, _, _ = _contrast(rhs_actual, rhs_base, j)
        influence = influence - rhs_influence
        effect -= rhs_effect
        counts.extend((np.count_nonzero(rhs_actual[:, 0]), np.count_nonzero(rhs_base[:, 0])))
        optimistic_counts.append(np.count_nonzero(right.real[:, i, 0]))
        coverage.append(_counts(right, h))
        observed_yield -= right.real[:, i, j].sum()
        if circular:
            null_totals = null_totals - right.null_sums[:, i, j - 1]

    n, optimistic_n = int(min(counts)), int(min(optimistic_counts))
    power = _power_details(n, optimistic_n, metric, family_size)
    circular_p = None
    if circular and len(draws) > 0 and optimistic_n > 0:
        index = {shift: pos for pos, shift in enumerate(draws)}
        dates = np.arange(len(raw))

        def statistic(signals: np.ndarray, outcomes: np.ndarray) -> float:
            shift = (int(outcomes[0, 0]) - int(signals[0, 0])) % len(dates)
            return float(observed_yield if shift == 0 else null_totals[index[shift]]) / len(dates)

        circular_p = synchronized_circular_shift_null(
            dates, dates, statistic, min_shift=MIN_SHIFT, n_shifts=N_SHIFTS, seed=SEED,
        ).p_value

    if not circular and any(c["unmatched_rate"] is not None and c["unmatched_rate"] > MAX_UNMATCHED for c in coverage):
        reason = "EXCESSIVE_UNMATCHED_PLACEBO_RATE"
    elif n < 4:
        reason = "INSUFFICIENT_SAMPLE"
    elif not np.all(np.isfinite(influence)) or np.std(influence, ddof=1) / math.sqrt(len(influence)) <= 1e-12:
        reason = "DEGENERATE_VARIANCE"
    elif circular and circular_p is None:
        reason = "INSUFFICIENT_CIRCULAR_NULL"
    else:
        reason = "OK" if power["power_at_mre"] >= MIN_POWER else "UNDERPOWERED"
    return {
        "metric": metric, "control": control, "effect": effect,
        "real_full_mean": _metric_mean(raw, j),
        "real_mean": mean, "control_mean": control_mean,
        "contrast_rhs_effect": rhs_effect if right is not None else None,
        "circular_p": circular_p, "reason": reason, "prospective_power": power,
        "control_dates_with_touches": int(counts[1]),
    }, influence


def _decision(result: Mapping[str, Any], study: str) -> str:
    power = result["prospective_power"]
    if study == B and (power["n_distinct_dates"] < 4 or power["power_at_mre"] < MIN_POWER):
        return "INCONCLUSIVE_UNDERPOWERED_SPARSE_OPEX"
    if result["reason"] != "OK" or result["p_rw"] is None:
        return "INCONCLUSIVE"
    if (result["p_rw"] <= ALPHA and result["effect"] >= power["mre"]
            and (result["control"] != "CIRCULAR_SHIFT" or result["circular_p"] <= ALPHA)):
        return "PASS_EXPLORATORY"
    return "REJECTED_NO_EDGE"


def _verdict(verdicts: Sequence[str]) -> str:
    if "PASS_EXPLORATORY" in verdicts:
        return "PASS_EXPLORATORY"
    if "INCONCLUSIVE_UNDERPOWERED_SPARSE_OPEX" in verdicts:
        return "INCONCLUSIVE_UNDERPOWERED_SPARSE_OPEX"
    return "REJECTED_NO_EDGE" if verdicts and all(v == "REJECTED_NO_EDGE" for v in verdicts) else "INCONCLUSIVE"


def _assemble_study(
    universe: str, study: str, source: Mapping[tuple[str, str, str], Cell],
    draws: tuple[int, ...],
) -> dict[str, Any]:
    cells = {(variant, stratum): cell for (name, variant, stratum), cell in source.items() if name == study}
    if not cells:
        return {"verdict": "INCONCLUSIVE", "reason": "DATA_UNAVAILABLE", "cells": {}, "contrasts": {}}

    controls = ("MATCHED_PLACEBO", "CIRCULAR_SHIFT") if study == A and draws else ("MATCHED_PLACEBO",)
    metrics = METRICS if study != W else METRICS[:2]
    specs = {}
    detailed = {}
    for (variant, stratum), cell in sorted(cells.items()):
        label = f"{variant}/{stratum}"
        detail = {f"H{h}": {**_counts(cell, h), "metrics": {}} for h in HORIZONS}
        detailed[label] = detail
        selected_metrics = metrics
        if study == B and stratum != "ALL":
            selected_metrics = ("bounce_flag",) if stratum == "GAMMA_POS" else ("breakout_flag",)
        for h in HORIZONS:
            for metric in metrics:
                j = METRICS.index(metric) + 1
                detail[f"H{h}"]["metrics"][metric] = {"all_real_mean": _metric_mean(
                    cell.real[:, HORIZONS.index(h), :], j)}
                if metric not in selected_metrics:
                    # Both observed rates remain visible for each sign.
                    arr = cell.paired_real[:, HORIZONS.index(h), :]
                    pc = cell.placebo[:, HORIZONS.index(h), :]
                    detail[f"H{h}"]["metrics"][metric].update(
                        paired_real_mean=_metric_mean(arr, j), placebo_mean=_metric_mean(pc, j))
                    continue
                for control in controls:
                    target = detail[f"H{h}"]["metrics"][metric]
                    specs[f"{label}/H{h}/{metric}/{control}"] = (target, cell, None, h, metric, control)

    direct = {}
    direct_spec = []
    if study == A:
        direct_spec.extend(("MULTI_MINUS_SINGLE/" + stratum, (MULTI_PILLAR, stratum), (ONE_PILLAR, stratum), metrics)
                           for stratum in ("ALL", "LOW_VOL", "HIGH_VOL"))
    elif study == B:
        for variant in ("DERIVATIVES", ALL_PRICE, ALL_PLUS):
            direct_spec.extend([
                (f"{variant}/POS_MINUS_NEG_BOUNCE", (variant, "GAMMA_POS"), (variant, "GAMMA_NEG"),
                 ("bounce_flag",)),
                (f"{variant}/NEG_MINUS_POS_BREAKOUT", (variant, "GAMMA_NEG"), (variant, "GAMMA_POS"),
                 ("breakout_flag",)),
            ])
    else:
        for bucket in BUCKETS:
            direct_spec.extend([
                (f"{bucket}/HIGH_MINUS_LOW", (bucket, "HIGH_MACRO"), (bucket, "LOW_MACRO"), metrics),
                (f"{bucket}/LOW_MINUS_HIGH", (bucket, "LOW_MACRO"), (bucket, "HIGH_MACRO"), metrics),
            ])
    for label, lhs, rhs, compared_metrics in direct_spec:
        direct[label] = {}
        for h in HORIZONS:
            direct[label][f"H{h}"] = {}
            for metric in compared_metrics:
                target = direct[label][f"H{h}"].setdefault(metric, {})
                for control in controls:
                    specs[f"{label}/H{h}/{metric}/{control}"] = (target, cells[lhs], cells[rhs], h, metric, control)

    contrasts: dict[str, np.ndarray] = {}
    results = {}
    for name in sorted(specs):
        target, lhs, rhs, h, metric, control = specs[name]
        result, influence = _comparison(lhs, rhs, h, metric, control, draws, len(specs))
        if result["reason"] in ("OK", "UNDERPOWERED"):
            contrasts[name] = influence
        target[control] = results[name] = result

    p_rw, raw = {}, {}
    if contrasts:
        ordered_names = sorted(contrasts)
        fit = romano_wolf_stepdown_pvals(
            np.column_stack([contrasts[name] for name in ordered_names]), names=ordered_names,
            n_boot=BOOTSTRAPS, horizon_floor=H_MAX, seed=_seed(universe, study, "bootstrap"),
        )
        raw, p_rw = fit.raw_p_values, fit.adjusted_p_values
    names = sorted(results)
    bh = bh_fdr_adjust([raw.get(name) for name in names], alpha=ALPHA)
    for name, q in zip(names, bh.q_values, strict=True):
        result = results[name]
        result.update(p_raw_rw_bootstrap=raw.get(name), p_rw=p_rw.get(name), q_bh=q)
        result["verdict"] = _decision(result, study)
    verdicts = []
    for by_horizon in detailed.values():
        for row in by_horizon.values():
            per_metric = []
            for tests in row["metrics"].values():
                verdict = [tests[control]["verdict"] for control in controls if control in tests]
                if verdict:
                    per_metric.append("PASS_EXPLORATORY" if all(v == "PASS_EXPLORATORY" for v in verdict)
                                      else "REJECTED_NO_EDGE" if all(v in ("PASS_EXPLORATORY", "REJECTED_NO_EDGE")
                                                                    for v in verdict) else _verdict(
                                          [v for v in verdict if v != "PASS_EXPLORATORY"]))
            row["verdict"] = _verdict(per_metric)
            verdicts.append(row["verdict"])
    for by_horizon in direct.values():
        for row in by_horizon.values():
            for tests in row.values():
                verdict = [tests[control]["verdict"] for control in controls]
                tests["verdict"] = ("PASS_EXPLORATORY" if all(v == "PASS_EXPLORATORY" for v in verdict)
                                    else _verdict([v for v in verdict if v != "PASS_EXPLORATORY"]))
    return {"verdict": _verdict(verdicts), "cells": detailed, "contrasts": direct,
            "inference": {"family_size": len(specs), "tested_family_size": len(contrasts), "alpha": ALPHA,
                          "bootstrap_replicates": BOOTSTRAPS, "bh_label": "EXPLORATORY_SCREENING_ONLY"}}


def compute_report(inputs: PitInputs, workers: int = 6) -> dict[str, Any]:
    if not 1 <= workers <= 6:
        raise ValueError("workers must be between 1 and 6")
    size = len(inputs.calendar)
    calendar_index = {day: i for i, day in enumerate(inputs.calendar)}
    draws = _draw_shifts(size)
    symbols = sorted(inputs.symbols)
    offsets = [calendar_index[inputs.symbols[s].series.trade_dates[0]] for s in symbols]
    jobs = [(inputs.symbols[s], offset, size, s in inputs.universes["US_FULL"], draws)
            for s, offset in zip(symbols, offsets, strict=True)]
    pools: dict[str, dict] = {name: {} for name in UNIVERSE_ORDER}
    by_symbol = {}
    executor = ProcessPoolExecutor(max_workers=workers, mp_context=multiprocessing.get_context("spawn")) \
        if workers > 1 else None
    try:
        studies = executor.map(_study_symbol, jobs) if executor else map(_study_symbol, jobs)
        # map yields input order under both modes; addition and hashing order is fixed.
        for symbol, offset, result in zip(symbols, offsets, studies, strict=True):
            by_symbol[symbol] = {"gex_split_basis": result.split_basis, "gex": result.gex, "wham": result.wham}
            for name in UNIVERSE_ORDER:
                if symbol in inputs.universes[name]:
                    for key, cell in sorted(result.cells.items()):
                        _add_cell(pools[name], key, cell, offset, size)
    finally:
        if executor:
            executor.shutdown(cancel_futures=True)

    universes = {}
    for name in UNIVERSE_ORDER:
        studies = {study: _assemble_study(name, study, pools[name], draws) for study in (A, B, W)}
        universes[name] = {"status": "AVAILABLE" if pools[name] else "DATA_UNAVAILABLE", "studies": studies}
    return sanitize_strict_json({
        **GOVERNANCE, "config": CONFIG, "pit_audit": inputs.audit, "observations_by_symbol": by_symbol,
        "calendar": {"first_session": inputs.calendar[0], "last_session": inputs.calendar[-1],
                     "total_sessions": size, "circular_offsets": list(draws)},
        "universes": universes,
        "conventions": {
            "point_in_time": "Catalog dates enforce NEXT_SESSION_OPEN; historical original publication and revision absence are not certified.",
            "universe": "RETROSPECTIVE_QUOTA: 56 present-day quota symbols with 11 US delistings; selection bias remains.",
            "coverage": "Mean clipped union width divided by active range width; eligible sessions without zones contribute zero.",
            "placebos": "Eight exact geometries per matched session. Failed dates are excluded from both sides of the matched comparison. "
                        "GEX variants use the intersection of matched sessions. At more than 15% unmatched nonempty dates the comparison is blocked.",
            "circular_shift": "Absolute price geometry moved on the full common calendar; statistics use reaction sums per calendar date. "
                              "The conditional real/control means enter Romano-Wolf separately. The same offsets are used for all symbols and F3-12A hypotheses.",
            "touch_counts": "One touch per symbol per next session and 15 full sessions blocked after it; outcomes require the full horizon before the cutoff.",
            "power": "Uses the smaller count of distinct real/control touch dates, with ex-ante sigma and family adjustment. "
                     "At fewer than two dates MDE for that sample is undefined. The optimistic MDE uses all distinct observed real touch dates.",
            "wham": "MORNING_0933 and NEAR_CLOSE use the same lagged eligibility contract in separate bucket-specific regimes.",
            "gex": "The sign is the provider proxy under DEALER_LONG_CALL_SHORT_PUT. Zero or missing gamma cannot enter a signed stratum.",
            "cores": "Exact t_lag1 IV30 coverage is recorded for SPY/QQQ; IV30 is context only.",
            "verdicts": "PASS_EXPLORATORY requires the prespecified practical effect and Romano-Wolf significance; F3-12A "
                        "also requires the paired circular guard. REJECTED_NO_EDGE means the valid, powered test did not pass the gate.",
        },
    })


def _source_hashes() -> dict[str, str]:
    paths = [Path(__file__), PACKAGE_ROOT / "tests/test_f3_12_empirical.py"]
    paths.extend(Path(__file__).with_name(name) for name in (
        "structural_zones.py", "kde_confluence.py", "zone_event_study.py", "volatility_estimators.py",
        "pit_inventory.py", "run_f3_9_foundation.py",
    ))
    paths.extend(REPO_ROOT / directory / name for directory, names in (
        ("research/options_pit_pipeline/src/options_pit_pipeline", ("contracts.py",)),
        ("research/avwap_oracle/src/avwap_oracle/math_core", ("nyse_calendar.py",)),
        ("research/validation_harness/src/validation_harness", ("manifest.py", "inference.py", "placebos.py", "causal.py")),
    ) for name in names)
    return {p.relative_to(REPO_ROOT).as_posix(): hashlib.sha256(p.read_bytes().replace(b"\r\n", b"\n")).hexdigest()
            for p in sorted(paths)}


def build_manifest(inputs: PitInputs) -> dict[str, Any]:
    core = ExperimentManifest(
        experiment_id=STEM, version="1.0.0-exploratory", created_at_utc="2026-12-04T00:00:00Z",
        author="DR-1_STRUCTURAL_CONTEXT", phase="EXPLORATORY",
        hypothesis="Causal structural and sparse derivative zones have different rejection/penetration from controls.",
        universe_id="US_FULL_US_INDEX_ADR_DUAL_BYMA_LITE", universe_selection_mode="RETROSPECTIVE_QUOTA",
        feature_ids=(*PILLARS, "ATR14", "GEX_SIGN", "WHAM_MACRO_SHARE", "CORES_IV30_CONTEXT"),
        target_definition=f"Close-of-touch reactions at horizons {HORIZONS}; protocol SHA256 {digest_json(CONFIG)}",
        horizon_bars=H_MAX, train_window=(START, "2023-12-29"),
        validation_window=("2024-01-02", MAX_TRADE_DATE), sealed_holdout=SEALED_HOLDOUT,
        split_scheme="FIXED_PROTOCOL_FULL_PRE_HOLDOUT_NO_MODEL_FIT",
        primary_metric="bounce_flag", secondary_metrics=METRICS[1:],
        multiple_testing_control="ROMANO_WOLF_JOINT_FAMILY; BH_EXPLORATORY_SCREENING_ONLY",
        decision_thresholds={"alpha": ALPHA, "min_power": MIN_POWER, "coverage_parity": PARITY_TOL,
                             "max_unmatched": MAX_UNMATCHED}, random_seed=SEED,
    )
    code = _source_hashes()
    base = subprocess.run(["git", "rev-parse", "HEAD"], cwd=REPO_ROOT, check=True,
                          capture_output=True, text=True).stdout.strip()
    return seal_manifest({
        **core.to_canonical_dict(), **GOVERNANCE, "config": CONFIG, "hash_domains": HASH_DOMAINS,
        "max_trade_date": MAX_TRADE_DATE, "data_snapshot_version": inputs.data_snapshot_version,
        "code_git_commit_sha": base, "code_file_sha256": code, "code_source_sha256": digest_json(code),
    })


def _report_hash(report: Mapping[str, Any]) -> str:
    return digest_json({k: v for k, v in report.items() if k not in ("report_sha256", "envelope_sha256")})


def seal_artifacts(manifest: Mapping[str, Any], computed: Mapping[str, Any]) -> tuple[dict, dict]:
    report = {**computed, **{key: manifest[key] for key in (
        "manifest_sha256", "data_snapshot_version", "code_git_commit_sha", "code_source_sha256")},
        "hash_domains": HASH_DOMAINS,
    }
    report["report_sha256"] = _report_hash(report)
    manifest = seal_manifest({**manifest, "report_sha256": report["report_sha256"]})
    report["envelope_sha256"] = manifest["envelope_sha256"]
    verify_seals(manifest, report)
    return manifest, report


def verify_seals(manifest: Mapping[str, Any], report: Mapping[str, Any]) -> None:
    if seal_manifest(manifest) != manifest or _report_hash(report) != report["report_sha256"]:
        raise ValueError("INVALID_MANIFEST_OR_REPORT_SEAL")
    for key in ("manifest_sha256", "report_sha256", "envelope_sha256", "data_snapshot_version",
                "code_git_commit_sha", "code_source_sha256"):
        if manifest[key] != report[key]:
            raise ValueError(f"ARTIFACT_CROSS_LINK_MISMATCH {key}")
    for artifact in (manifest, report):
        if any(type(artifact[k]) is not type(v) or artifact[k] != v for k, v in GOVERNANCE.items()):
            raise ValueError("INVALID_ARTIFACT_GOVERNANCE")
        if artifact["config"] != CONFIG or artifact["hash_domains"] != HASH_DOMAINS:
            raise ValueError("PREREGISTERED_CONFIG_MISMATCH")
        strict_dumps(artifact)
        assert_no_secrets(artifact)
    if report["pit_audit"]["holdout_rows_loaded"] != 0:
        raise ValueError("REPORT_HOLDOUT_BREACH")



def _number(value: float | None, digits: int = 3) -> str:
    return "—" if value is None else f"{value:.{digits}f}"


def _metric_text(tests: Mapping[str, Any]) -> str:
    placebo = tests.get("MATCHED_PLACEBO")
    real = placebo["real_mean"] if placebo else tests.get("paired_real_mean")
    control = placebo["control_mean"] if placebo else tests.get("placebo_mean")
    return f"{_number(tests['all_real_mean'])} · {_number(real)} / {_number(control)}"


def _metric_p(row: Mapping[str, Any], control: str) -> str:
    return " · ".join(
        f"{_number(tests.get(control, {}).get('p_rw'))}/{_number(tests.get(control, {}).get('q_bh'))}"
        for metric in METRICS if (tests := row["metrics"].get(metric)) is not None
    )


def _executive_table(study: str, content: Mapping[str, Any], primary: bool) -> list[str]:
    selected = [(name, hs) for name, hs in content["cells"].items() if name.endswith("/ALL") == primary]
    if not selected:
        return []
    label = {A: "F3-12A · Precio", B: "F3-12B · GEX OPEX", W: "F3-12B · WHAM"}[study]
    suffix = "Ablaciones" if primary else "Regímenes"
    lines = [f"### {label} · {suffix}", "", f"**{content['verdict']}**", "",
             "| Pilar y estrato | H | Toques total / pareados / placebo prom. | Unión | Sin pareo | Bounce T · R/P | Breakout T · R/P | MFE T · R/P | MAE T · R/P | RW/BH pareado¹ | RW/BH circular¹ | Veredicto |",
             "|---|---:|---:|---:|---:|---:|---:|---:|---:|---|---|---|"]
    for name, horizons in selected:
        for h in HORIZONS:
            row = horizons[f"H{h}"]
            events = f"{row['real_events']} / {row['real_events_after_geometry_match']} / {_number(row['placebo_events_mean'], 1)}"
            effects = [_metric_text(row["metrics"][metric]) if metric in row["metrics"] else "—" for metric in METRICS]
            lines.append("| " + " | ".join([name, str(h), events, _number(row["union_coverage"]),
                                           _number(row["unmatched_rate"]), *effects,
                                           _metric_p(row, "MATCHED_PLACEBO"), _metric_p(row, "CIRCULAR_SHIFT"),
                                           row["verdict"]]) + " |")
    return [*lines, ""]


def _direct_table(content: Mapping[str, Any]) -> list[str]:
    if not content["contrasts"]:
        return []
    lines = ["### Contrastes directos", "",
             "| Contraste | H | Métrica | Diferencia de efectos R−P | RW/BH pareado | RW/BH circular | Veredicto |",
             "|---|---:|---|---:|---|---|---|"]
    for label, horizons in sorted(content["contrasts"].items()):
        for h in HORIZONS:
            for metric in METRICS:
                if metric not in horizons[f"H{h}"]:
                    continue
                tests = horizons[f"H{h}"][metric]
                paired, circ = tests["MATCHED_PLACEBO"], tests.get("CIRCULAR_SHIFT", {})
                lines.append(f"| {label} | {h} | {metric} | {_number(paired['effect'])} | "
                             f"{_number(paired['p_rw'])}/{_number(paired['q_bh'])} | "
                             f"{_number(circ.get('p_rw'))}/{_number(circ.get('q_bh'))} | {tests['verdict']} |")
    return [*lines, ""]


def _opex_power_table(content: Mapping[str, Any]) -> list[str]:
    if not content["cells"]:
        return []
    lines = ["### Potencia GEX por signo", "",
             "| Pilar y signo | H | Toques reales / pareados | Fechas efectivas de potencia | Potencia | MDE 60 % | MDE 60 % con todos los toques reales | Fechas adicionales para 60 % | Motivo |",
             "|---|---:|---:|---:|---:|---:|---:|---:|---|"]
    for label, horizons in content["cells"].items():
        if label.endswith("/ALL"):
            continue
        metric = "bounce_flag" if label.endswith("/GAMMA_POS") else "breakout_flag"
        for h in HORIZONS:
            row = horizons[f"H{h}"]
            test = row["metrics"][metric]["MATCHED_PLACEBO"]
            p = test["prospective_power"]
            lines.append(f"| {label} | {h} | {row['real_events']} / {row['real_events_after_geometry_match']} | "
                         f"{p['n_distinct_dates']} | {_number(p['power_at_mre'])} | {_number(p['mde_at_60pct'])} | "
                         f"{_number(p['mde_at_60pct_even_if_all_real_dates_matched'])} | "
                         f"{p['additional_dates_at_60pct']} | {test['reason']} |")
    return [*lines, ""]


def render_markdown(report: Mapping[str, Any]) -> str:
    universes = report["universes"]
    audit = report["pit_audit"]
    lines = ["# DR-1 · F3-12A y F3-12B · Estudio empírico", "",
             "## Resumen ejecutivo", "",
             f"Datos PIT del {report['calendar']['first_session']} al {report['calendar']['last_session']}. "
             "Gobernanza `BLOCKED_EXPLORATORY`. Filas admitidas del holdout **0**.", "",
             "| Universo | F3-12A precio | F3-12B GEX | F3-12B WHAM |",
             "|---|---|---|---|"]
    for universe in UNIVERSE_ORDER:
        data = universes[universe]
        statuses = [data["studies"][study]["verdict"] if data["studies"][study]["cells"] else "DATA_UNAVAILABLE"
                    for study in (A, B, W)]
        lines.append(f"| {universe} | {' | '.join(statuses)} |")
    lines.extend(["", "Las celdas T · R/P muestran la media real total, la media real en fechas pareadas "
                  "y la media placebo. Las medias indefinidas aparecen como —. "
                  "Sin pareo es la proporción de sesiones con zona que incumplieron el control geométrico. "
                  "¹ RW/BH se ordena como bounce, breakout, MFE y MAE. BH es `EXPLORATORY_SCREENING_ONLY`. "
                  "Las tasas y la cobertura se expresan como proporciones; MFE y MAE en ATR.", ""])
    for universe in UNIVERSE_ORDER:
        data = universes[universe]
        inventory = audit["universes"][universe]
        lines.extend([f"## {universe}", "", f"{inventory['bars']:,} barras PIT en {len(inventory['symbols'])} símbolos."])
        if data["status"] == "DATA_UNAVAILABLE":
            lines.extend(["", "**DATA_UNAVAILABLE**", ""])
            continue
        lines.append("")
        for study in (A, B, W):
            presentation = data["studies"][study]
            lines.extend(_executive_table(study, presentation, primary=True))
            lines.extend(_direct_table(presentation))
            lines.extend(_executive_table(study, presentation, primary=False))
            if study == B:
                lines.extend(_opex_power_table(presentation))

    lines.extend(["## Causalidad, controles y procedencia", "",
                  f"- Cuarentenas aplicadas · {audit['meta_entity_quarantined']} barras META, "
                  f"{audit['float']['rows_on_disk']} snapshots de float y {audit['gex_quality_excluded']} filas GEX.",
                  f"- Holdout sellado · {SEALED_HOLDOUT[0]} a {SEALED_HOLDOUT[1]}. "
                  "`implement_authorized=False`, `used_sealed_holdout=False`, `is_holdout_consumed=False`.",
                  "- Geometría de placebo · con ancho de banda 0,25 ATR, una zona KDE sin recortar mide "
                  "al menos 0,50 ATR. Un placebo del mismo ancho y del mismo lado, separado 0,25 ATR, "
                  "exige desplazar el centro al menos 0,75 ATR. La tolerancia de distancia de 0,50 ATR lo "
                  "impide. El recorte puede estrechar algunos intervalos. El bloqueo de geometría se "
                  "mantuvo en las comparaciones que excedieron el 15 % de sesiones sin pareo.",
                  "- La potencia prospectiva agrupa por fecha. Para dimensionar una eventual ingesta diaria OPRA, "
                  "la columna de fechas adicionales resta las fechas de toques válidos de las requeridas "
                  "al MRE fijado. La ingesta tendría que aportar por lo menos ese número de fechas nuevas "
                  "con toques utilizables y controles, por signo y horizonte. El número de cadenas diarias "
                  "necesario dependería de la tasa de toque y de la proporción de cada signo. Una "
                  "frecuencia mayor de snapshots por sí sola no resuelve la restricción geométrica.",
                  "- Los desplazamientos usan la misma secuencia en todo el panel. Las pruebas de OPEX y WHAM "
                  "usan placebos sobre fechas de observación exactas.",
                  "- `RETROSPECTIVE_QUOTA` conserva 11 deslistados estadounidenses. Persiste el sesgo de selección. "
                  "Los contratos de fecha PIT no acreditan la publicación factual ni la ausencia de revisiones.",
                  "- El catálogo conserva `cores.iv_30d_dec` como contexto. Cobertura lag1 válida · "
                  f"SPY {audit['spy_qqq_exact_lag1_panel']['SPY']['cores_iv30_valid']}; "
                  f"QQQ {audit['spy_qqq_exact_lag1_panel']['QQQ']['cores_iv30_valid']}.", "",
                  "## Sellos SHA-256", ""])
    for key in ("manifest_sha256", "report_sha256", "envelope_sha256", "data_snapshot_version",
                "code_git_commit_sha", "code_source_sha256"):
        lines.append(f"- {key} · {report[key]}")
    body = "\n".join(lines) + "\n"
    return f"{body}- markdown_sha256 · {hashlib.sha256(body.encode('utf-8')).hexdigest()}\n"


def write_artifacts(
    manifest: Mapping[str, Any], report: Mapping[str, Any],
    manifest_path: Path = MANIFEST_PATH, report_path: Path = REPORT_PATH,
    markdown_path: Path = MARKDOWN_PATH,
) -> None:
    verify_seals(manifest, report)
    rendered = render_markdown(report)
    assert_no_secrets(rendered)
    report_path.write_text(strict_dumps(report, pretty=True) + "\n", encoding="utf-8", newline="\n")
    markdown_path.write_text(rendered, encoding="utf-8", newline="\n")
    manifest_path.write_text(strict_dumps(manifest, pretty=True) + "\n", encoding="utf-8", newline="\n")
    verify_seals(strict_loads(manifest_path.read_text(encoding="utf-8")),
                 strict_loads(report_path.read_text(encoding="utf-8")))
    body, footer = markdown_path.read_text(encoding="utf-8").rsplit("- markdown_sha256 · ", 1)
    if hashlib.sha256(body.encode("utf-8")).hexdigest() != footer.strip():
        raise ValueError("INVALID_MARKDOWN_SEAL")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data-root", type=Path, default=DEFAULT_DATA_ROOT)
    parser.add_argument("--catalog-path", type=Path, default=DEFAULT_CATALOG_PATH)
    parser.add_argument("--workers", type=int, choices=range(1, 7), default=6)
    args = parser.parse_args()
    inputs = load_inputs(args.data_root, args.catalog_path)
    manifest = build_manifest(inputs)
    if MANIFEST_PATH.exists():
        previous = strict_loads(MANIFEST_PATH.read_text(encoding="utf-8"))
        if seal_manifest(previous) != previous or previous["manifest_sha256"] != manifest["manifest_sha256"]:
            raise ValueError("PREREGISTRATION_CHANGED")
    else:
        assert_no_secrets(manifest)
        MANIFEST_PATH.write_text(strict_dumps(manifest, pretty=True) + "\n", encoding="utf-8", newline="\n")
    print(f"Pre-registered manifest_sha256={manifest['manifest_sha256']}", flush=True)
    print(f"PIT sessions={len(inputs.calendar)} symbols={len(inputs.symbols)} "
          f"holdout_rows_loaded={inputs.audit['holdout_rows_loaded']} workers={args.workers}", flush=True)
    manifest, report = seal_artifacts(manifest, compute_report(inputs, args.workers))
    write_artifacts(manifest, report)
    print(f"data_snapshot_version={manifest['data_snapshot_version']}")
    print(f"report_sha256={manifest['report_sha256']}")
    print(f"code_git_commit_sha={manifest['code_git_commit_sha']}")
    for universe in UNIVERSE_ORDER:
        item = report["universes"][universe]
        verdicts = ", ".join(f"{name}={item['studies'][name]['verdict']}" for name in (A, B, W)
                             if item["studies"][name]["cells"])
        print(f"{universe} {verdicts or item['status']}")


if __name__ == "__main__":
    main()

