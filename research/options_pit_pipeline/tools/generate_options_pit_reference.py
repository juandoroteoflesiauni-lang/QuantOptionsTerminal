"""Independent real-data oracle: PyArrow + stdlib, no production package imports.

Calendar reference uses observed SPY sessions (date column only), not the production
holiday algorithm. No synthetic production data or network access. Run from repo root.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
from collections import Counter
from datetime import date, datetime
from pathlib import Path
from zoneinfo import ZoneInfo

import pyarrow.parquet as pq

ROOT = Path(__file__).resolve().parents[1]
CUTOFF = "2026-05-27"
SOURCES = {"ohlcv": "canonical/rth_1D", "splits": "events/corporate_actions",
           "orats_cores": "derivatives/orats_cores", "orats_summaries": "derivatives/orats_summaries",
           "orats_gex_opex": "derivatives/orats_gex_opex", "orats_wham": "derivatives/orats_wham"}
CASE_DATES = {"2021-01-15", "2023-01-19", "2023-07-03", "2025-01-08", "2026-03-06",
              "2026-05-14", "2026-05-18", "2026-05-22", "2026-05-26", CUTOFF}


def safe(value):
    if isinstance(value, dict):
        return {k: safe(v) for k, v in value.items()}
    if isinstance(value, list):
        return [safe(v) for v in value]
    if isinstance(value, float) and not math.isfinite(value):
        return None
    return value


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data-root", type=Path, default=Path("C:/dev/QuantOptionsTerminal/research/avwap_oracle/data"))
    args = parser.parse_args()
    root = args.data_root.resolve()
    sessions = sorted(set(pq.read_table(root / "canonical/rth_1D/SPY.parquet", columns=["trade_date"])["trade_date"].to_pylist()))
    next_dates = {day: sessions[i + 1] for i, day in enumerate(sessions[:-1]) if day <= CUTOFF}
    fixture = {"provenance": "Independent PyArrow/stdlib oracle over real local sources; no options_pit_pipeline import",
               "cutoff": CUTOFF, "next_session_reference": next_dates, "datasets": {}}
    inputs = {}
    for dataset, relative in SOURCES.items():
        totals = Counter()
        rows = []
        case_coverage = []
        files = sorted((root / relative).glob("*_splits.parquet" if dataset == "splits" else "*.parquet"))
        for path in files:
            inputs[str(path.relative_to(root)).replace("\\", "/")] = hashlib.sha256(path.read_bytes()).hexdigest()
            day_column = "effective_date" if dataset == "splits" else "trade_date"
            # Count held-out records from dates alone; never load their values.
            dates = pq.read_table(path, columns=[day_column])[day_column].to_pylist()
            totals["read"] += len(dates)
            totals["holdout_excluded"] += sum(d > CUTOFF for d in dates)
            pre = pq.read_table(path, filters=[(day_column, "<=", CUTOFF)]).to_pylist()
            totals["pre_cutoff"] += len(pre)
            for record in pre:
                td = record[day_column]
                symbol = record["ticker"].strip().upper()
                valid = True
                if dataset == "orats_gex_opex":
                    spot = record["massive_spot"]
                    valid = record["coverage_status"] == "COMPLETE" and spot is not None and math.isfinite(spot) and spot > 0 and record["gex_unit_status"] == "DOLLAR_GAMMA_PER_1PCT_MOVE"
                if dataset == "splits":
                    valid = record["safe_to_apply"] is True
                totals["quality_ineligible"] += int(not valid)
                if symbol not in {"SPY", "QQQ"} or (dataset != "splits" and td not in CASE_DATES):
                    continue
                expected = {}
                for key, value in record.items():
                    if key == "payload_json":
                        continue
                    target = {"ticker": "symbol", "effective_date": "trade_date"}.get(key, key)
                    if dataset == "ohlcv":
                        target = {"ts_open_utc_s": "time", "o": "open", "h": "high", "l": "low", "c": "close", "W": "volume"}.get(target, target)
                    if key.startswith("_orats_ref_px_blocked_"):
                        target = "orats_spot_" + key[len("_orats_ref_px_blocked_"):]
                    expected[target] = value
                effective = td if dataset == "splits" else next_dates[td]
                expected.update(source_trade_date=td, available_trade_date=td,
                                effective_trade_date=effective if effective <= CUTOFF else None,
                                availability_status="AVAILABLE" if effective <= CUTOFF else "NEXT_SESSION_BEYOND_PIT_CUTOFF",
                                is_quality_eligible=valid)
                if dataset == "orats_wham":
                    payload = json.loads(record["payload_json"])
                    quoted = datetime.fromisoformat(payload["quoteDate"].replace("Z", "+00:00")).astimezone(ZoneInfo("America/New_York"))
                    expected.update(wham_quote_ts_et=quoted.isoformat(),
                                    wham_timing_bucket="MORNING_0933" if quoted.hour < 12 else "NEAR_CLOSE",
                                    hv_as_of=payload["hv"]["asOf"], orats_spot_wham=payload["spot"],
                                    contango10d=payload["contango10d"], macroShare10d=payload["macroShare10d"])
                    for group in ["impliedVsRealized", "exMacroCurveR2", "hv", "iv", "ivExMacro", "today", "nextSession"]:
                        for key, value in payload[group].items():
                            if isinstance(value, (float, int)) and not isinstance(value, bool):
                                expected[group + "_" + key] = value
                elif dataset in {"orats_cores", "orats_summaries"}:
                    expected["source_quote_ts_utc_s"] = int(datetime.fromisoformat(record["updated_at_raw"].replace("Z", "+00:00")).timestamp())
                rows.append(safe(expected))
        fixture["datasets"][dataset] = {"file_count": len(files), "counts": dict(totals), "cases": rows}
    fixture["source_files_sha256"] = inputs
    fixture["source_manifest_sha256"] = hashlib.sha256(json.dumps(inputs, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()).hexdigest()
    fixture["track_1b_inventory"] = {}
    for name, relative in {"massive_oi": "derivatives/massive_oi", "massive_unusual": "derivatives/massive_unusual",
                           "reconciled_oi": "derivatives/reconciled_oi", "rth_5m": "canonical/rth_5m",
                           "rth_15m": "canonical/rth_15m", "rth_65m": "canonical/rth_65m"}.items():
        paths = sorted((root / relative).glob("*.parquet"))
        pre_count = held_count = 0
        for path in paths:
            days = pq.read_table(path, columns=["trade_date"])["trade_date"].to_pylist()
            pre_count += sum(day <= CUTOFF for day in days)
            held_count += sum(day > CUTOFF for day in days)
        arrow_types = {field.name: str(field.type) for field in pq.read_schema(paths[0])}
        fixture["track_1b_inventory"][name] = {"file_count": len(paths), "pre_cutoff": pre_count,
                                              "holdout_excluded": held_count, "arrow_schema": arrow_types}
    probe = {"a": [1, 2, None], "b": "PIT", "date": "2026-05-27"}
    encoded = json.dumps(probe, sort_keys=True, separators=(",", ":"), allow_nan=False)
    fixture["canonical_probe"] = {"payload": probe, "encoded": encoded, "sha256": hashlib.sha256(encoded.encode()).hexdigest()}
    output = ROOT / "fixtures/options_pit_reference.json"
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(fixture, indent=2, sort_keys=True, allow_nan=False) + "\n", encoding="utf-8")
    print(f"Independent reference: {output}")
    print(json.dumps({k: v["counts"] for k, v in fixture["datasets"].items()}, indent=2, allow_nan=False))


if __name__ == "__main__":
    main()
