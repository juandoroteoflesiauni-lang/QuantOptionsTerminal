"""Offline build runner. Run with PYTHONPATH pointing to this package's src directory."""
from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
from typing import Any

import polars as pl

from .audit import (canonical_json, coverage, hash_manifest, inspect_float_quarantine,
                    inventory_appendix, json_safe, logical_frame_sha256, render_report, verify_outputs)
from .builder import checked_output_path, materialize, prepare_frame
from .contracts import CALENDAR_FILE, DATASETS, GOVERNANCE, PACKAGE_ROOT
from .readers import read_dataset, resolve_data_root


def build_pipeline(data_root: str | Path | None = None, *, out_dir: Path | None = None,
                   reports_dir: Path | None = None, symbols: tuple[str, ...] | None = None,
                   include_inventory: bool = True) -> dict[str, Any]:
    """Build from read-only real sources, verify all outputs, then write sealed reports."""
    root = resolve_data_root(data_root)
    out_dir = checked_output_path(out_dir if out_dir is not None else PACKAGE_ROOT / "out")
    reports_dir = checked_output_path(reports_dir if reports_dir is not None else PACKAGE_ROOT / "reports")
    frames = {}
    datasets = {}
    inputs = {}
    for name in DATASETS:
        result = read_dataset(root, name, symbols=symbols)
        frame = prepare_frame(result.frame, name)
        frames[name] = frame
        stats = dict(result.stats)
        stats["quality_rows_excluded_from_views"] = frame.filter(~pl.col("is_quality_eligible")).height
        datasets[name] = {
            "stats": stats, "coverage": coverage(frame),
            "schema": {c: str(t) for c, t in frame.schema.items()},
            "nulls_by_column": {c: int(n) for c, n in zip(frame.columns, frame.null_count().row(0))},
            "nonfinite_by_column": {c: int((~frame[c].is_finite()).fill_null(False).sum()) for c, t in frame.schema.items() if t.is_float()},
            "logical_sha256": logical_frame_sha256(frame),
        }
        for path in result.input_files:
            inputs[str(path.relative_to(root)).replace("\\", "/")] = path
    appendix, inventory_files = inventory_appendix(root) if include_inventory else ({}, ())
    for path in inventory_files:
        inputs[str(path.relative_to(root)).replace("\\", "/")] = path
    config = root.parent / "config/pilot_universe.json"
    if not config.is_file():
        raise FileNotFoundError("Required RETROSPECTIVE_QUOTA universe metadata missing")
    universe = json.loads(config.read_text(encoding="utf-8"))
    if universe.get("selection_mode") != "RETROSPECTIVE_QUOTA":
        raise ValueError("Universe selection_mode differs from authorized RETROSPECTIVE_QUOTA")
    inputs["config/pilot_universe.json"] = config
    inputs["calendar/nyse_calendar.py"] = CALENDAR_FILE
    float_path = root / "snapshots/float_snapshots.parquet"
    if float_path.is_file():
        inputs["snapshots/float_snapshots.parquet"] = float_path
    input_sha, input_hashes = hash_manifest(inputs)
    parquet_paths = materialize(frames, out_dir)
    validation = verify_outputs(out_dir)
    parquet_sha, parquet_hashes = hash_manifest({f"{name}/part-00000.parquet": path for name, path in parquet_paths.items()})
    logical_sha = hashlib.sha256(canonical_json({name: datasets[name]["logical_sha256"] for name in DATASETS}).encode()).hexdigest()
    # Include empty symbols explicitly in each dataset's coverage.
    all_symbols = sorted(frames["ohlcv"]["symbol"].unique().to_list())
    for entry in datasets.values():
        covered = {row["symbol"] for row in entry["coverage"]}
        entry["coverage"] += [{"symbol": s, "rows": 0, "min_source_trade_date": None, "max_source_trade_date": None,
                               "max_effective_trade_date": None, "quality_rows_excluded_from_views": 0,
                               "next_session_beyond_cutoff_rows": 0} for s in all_symbols if s not in covered]
        entry["coverage"].sort(key=lambda row: row["symbol"])
    report = json_safe({
        "schema_version": 1, "governance": GOVERNANCE, "data_root": str(root),
        "universe": {"selection_mode": universe["selection_mode"], "frozen_at_date": universe["frozen_at_date"],
                     "methodology_note": universe["methodology_note"], "delisted_count": universe["delisted_count"],
                     "source_instrument_count": len(universe["instruments"]), "loaded_symbols": all_symbols},
        "methodology_notes": [
            "EXPLORATORY / DR-1. No sealed holdout evaluation or registry write. Dates > 2026-05-27 excluded at the source boundary.",
            "NEXT_SESSION_OPEN uses the approved local NYSE 2020-2028 calendar. At the cutoff the EOD row remains, effective_trade_date=null, availability_status=NEXT_SESSION_BEYOND_PIT_CUTOFF.",
            "t_eod means the snapshot of source day t, including WHAM morning snapshots identified by wham_timing_bucket. It is not opening information. Complete daily high/low/close/volume are t_eod only.",
            "t_lag1 joins only effective_trade_date=t (the immediately preceding verified US session), without ASOF joins or forward fills. Missing GEX/WHAM sessions remain null.",
            "Cores/summaries updated_at_raw is an observed near-close timestamp, not evidence of historical receipt/publication. GEX uses the same-day Massive close. WHAM quoteDate is preserved in ET; nextSession.date never controls availability.",
            "ORATS spots are diagnostics/moneyness inputs only under orats_spot_. No ORATS price overwrites OHLCV. GEX massive_spot is a source diagnostic and may be unavailable.",
            "GEX quality-ineligible rows remain flagged in Parquet/base tables and are excluded from PIT views. Holdout and quality counts are separate, not additive across populations.",
            "Splits retain safe_to_apply and reconciliation diagnostics; no price adjustment is performed. Effective-date-only evidence does not establish historical announcement time. Historical adjustment factors are not applied.",
            "Float snapshots are quarantined at metadata level, pit_eligible=false, and never materialized. BYMA has no local coverage; no prices or history are fabricated.",
            "RETROSPECTIVE_QUOTA is not a PIT security master. Ticker reuse, survivorship and historical vendor revisions remain upstream limitations; this catalog provides causal alignment, not certification against those risks.",
            "Undefined source numbers remain undefined in tables. Only strict JSON reports serialize them as null, with null/nonfinite counts. Logical hashes distinguish null from NaN.",
            "Input SHA-256 seals original file bytes (including sealed dates without evaluating values); inventories inspect schema/date projections only. Report seal omits its own report_sha256 field; paths/timestamps of output runs are excluded.",
        ],
        "datasets": datasets, "float_quarantine": inspect_float_quarantine(root),
        "track_1b_inventory": appendix, "validation": validation,
        "input_snapshot_sha256": input_sha, "input_files_sha256": input_hashes,
        "parquet_manifest_sha256": parquet_sha, "parquet_files_sha256": parquet_hashes,
        "logical_data_sha256": logical_sha,
    })
    report["report_sha256"] = hashlib.sha256(canonical_json(report).encode()).hexdigest()
    reports_dir.mkdir(parents=True, exist_ok=True)
    (reports_dir / "options_pit_audit_report.json").write_text(json.dumps(report, indent=2, sort_keys=True, allow_nan=False) + "\n", encoding="utf-8")
    (reports_dir / "options_pit_audit_report.md").write_text(render_report(report), encoding="utf-8")
    return report


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data-root", type=Path)
    parser.add_argument("--out-dir", type=Path, default=PACKAGE_ROOT / "out")
    parser.add_argument("--reports-dir", type=Path, default=PACKAGE_ROOT / "reports")
    args = parser.parse_args()
    report = build_pipeline(args.data_root, out_dir=args.out_dir, reports_dir=args.reports_dir)
    print(json.dumps({"governance": report["governance"], "catalog_row_counts": report["validation"]["catalog_row_counts"],
                      "input_snapshot_sha256": report["input_snapshot_sha256"],
                      "parquet_manifest_sha256": report["parquet_manifest_sha256"],
                      "logical_data_sha256": report["logical_data_sha256"],
                      "report_sha256": report["report_sha256"]}, indent=2, allow_nan=False))


if __name__ == "__main__":
    main()
