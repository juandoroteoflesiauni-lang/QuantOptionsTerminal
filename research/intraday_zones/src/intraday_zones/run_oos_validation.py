"""Offline entry point for the frozen v2-3 intraday-zones preregistration."""

from __future__ import annotations

import argparse
from contextlib import ExitStack
from dataclasses import asdict, is_dataclass, replace
from datetime import date
from hashlib import sha256
import json
from math import isfinite
import os
from pathlib import Path

from tempfile import TemporaryDirectory

import yaml

from validation_harness import canonical_json_dumps, compute_report_sha256

from . import pit
from .events import HORIZONS
from .oos_eval import (
    NET_COSTS_BPS,
    Bootstrap,
    Gates,
    evaluate_panel,
    evaluate_sensitivities,
    panel_trial_sharpes,
    score_sessions,
    split_neighbor_keys,
)


RESEARCH = Path(__file__).resolve().parents[2]
PREREG_PATH = RESEARCH / "manifests/v2_3_prereg.yaml"
REPORT_PATH = RESEARCH / "reports/v2_3_oos_report.json"
LEDGER_PATH = RESEARCH / "ledger/v2_3_oos_ledger.jsonl"
PREREG_SHA256 = "00541228c862f269e10a12800a4f6fca9f0399b869d7576d9624828148cb4774"
_UNIVERSE_PATH = Path(__file__).resolve().parents[4] / "research/avwap_oracle/config/pilot_universe.json"
SMOKE_REPS = 50


def read_frozen_prereg(path: Path = PREREG_PATH) -> dict:
    raw = path.read_bytes()
    if sha256(raw).hexdigest() != PREREG_SHA256:
        raise ValueError("v2-3 preregistration SHA-256 mismatch")
    spec = yaml.safe_load(raw)
    if spec["holdout_access"] is not False or (
        spec["max_pit_date"] != pit.MAX_PIT_DATE.isoformat() or spec["max_utc_s"] != pit.MAX_PIT_UTC_S
    ):
        raise pit.HoldoutBarrierBreachError("preregistration is incompatible with the PIT cutoff")
    return spec


def _window(text: str) -> tuple[date, date]:
    first, last = text.split("..")
    return date.fromisoformat(first), date.fromisoformat(last)


def _gates(spec: dict) -> Gates:
    a, b, c, d = (spec[k] for k in ("part_a", "part_b", "part_c", "part_d"))
    panel_count = len(spec["families"]) * len(HORIZONS) * len(NET_COSTS_BPS)
    if (tuple(d["dsr_trial_horizons"]) != HORIZONS or tuple(d["dsr_trial_costs_bps"]) != NET_COSTS_BPS
            or d["dsr_n_trials_panel"] != panel_count
            or d["dsr_n_trials_oos"] != panel_count * len(d["dsr_trial_universes_oos"])):
        raise ValueError("DSR trial grid disagrees with the preregistration")
    if c["horizon"] != spec["horizon"] or d["promotion_gate"] is not False:
        raise ValueError("Part C horizon or Part D promotion flag disagrees with the preregistration")
    return Gates(
        horizon=spec["horizon"], mre=spec["mre_excess_wsd"], excess_alpha=a["alpha"],
        hac_lag=a["hac_lag"], sensitivity_lag=a["hac_sensitivity_lag"],
        mcs_alpha=b["alpha"], min_margin=b["strict_margin_gt"],
        max_nonpositive_fraction=c["max_nonpositive_fraction_exclusive"],
        pbo_blocks=c["S"], purge=c["purge"], embargo=c["embargo"],
        include_zero_logits=spec["non_gating"]["pbo"]["include_zero_logits"], require_cscv_gate=False,
        min_complete_dates=c["min_complete_dates"], min_usable_partitions=c["min_usable_partitions"],
        ambiguity_threshold=d["ambiguity_stop_first_exclusive"],
        dsr_min_obs=d["dsr_min_obs"], dsr_informational_cutoff=d["dsr_informational_cutoff"],
        dsr_n_trials_panel=d["dsr_n_trials_panel"],
    )


def _universe() -> tuple[dict[str, frozenset[str]], frozenset[str]]:
    instruments = json.loads(_UNIVERSE_PATH.read_bytes())["instruments"]
    us = [item for item in instruments if item["asset_class"] != "US_ADR"]
    return ({
        "US_FULL": frozenset(item["ticker"] for item in us),
        "US_INDEX": frozenset(item["ticker"] for item in us if item["asset_class"] == "US_ETF"),
        "SPY": frozenset({"SPY"}),
        "QQQ": frozenset({"QQQ"}),
        "ADR_DUAL": frozenset(item["ticker"] for item in instruments if item["asset_class"] == "US_ADR"),
    }, frozenset(item["ticker"] for item in us if not item["is_delisted"]))


def _guardrail_pass(mean_delta_wsd: float, threshold: float) -> bool:
    return isfinite(mean_delta_wsd) and mean_delta_wsd > threshold


def promotion_decision(panels: dict, spec: dict) -> dict:
    """Apply the frozen four-family and cross-universe decision rule to evaluated panels."""
    families = {}
    primary = panels[spec["primary_universe"]]["families"]
    p_names = spec["part_a"]["p_values"]
    rule = spec["promotion"]
    threshold = rule["guardrail_mean_delta_gt"]
    for family in spec["families"]:
        a, b, c = (primary[family][f"part_{key}"] for key in "abc")
        means = {name: panels[name]["families"][family]["part_a"]["dm"].mean_delta_wsd
                 for name in spec["guardrails"]}
        index = means[rule["required_index_guardrail"]]
        etfs = tuple(means[name] for name in rule["etf_guardrails"])
        etf_pass = any(_guardrail_pass(value, threshold) for value in etfs)
        guardrails_evaluable = isfinite(index) and (
            index <= threshold or etf_pass or all(isfinite(value) for value in etfs)
        )
        required = (
            a["dm"].mean_delta_wsd, *(a[name] for name in p_names), b["strict_margin"],
            c["temporal_stability"]["nonpositive_fraction"],
        )
        if not guardrails_evaluable or not all(isfinite(value) for value in required):
            verdict = "NOT_EVALUABLE"
        elif not a["pass"]:
            verdict = "REJECT_FAMILY"
        elif b["pass"] and c["pass"] and _guardrail_pass(index, threshold) and etf_pass:
            verdict = "PROMOTE_FAMILY"
        else:
            verdict = "MIXED_FAMILY"
        families[family] = verdict

    outcomes = tuple(families.values())
    if "NOT_EVALUABLE" in outcomes:
        overall = "NOT_EVALUABLE"
    elif all(value == "PROMOTE_FAMILY" for value in outcomes):
        overall = "PROMOTE"
    elif "PROMOTE_FAMILY" in outcomes or "MIXED_FAMILY" in outcomes:
        overall = "MIXED"
    else:
        overall = "REJECT"
    return {"verdict": overall, "families": families}


def _evaluate_panels(records_by_universe, dates, spec, bootstrap, gates, *, binding: bool) -> dict:
    d = spec["part_d"]
    pool_universes = d["dsr_trial_universes_oos"] if binding else ()
    pooled_sharpes = tuple(sharpe for name in pool_universes
                           for sharpe in panel_trial_sharpes(
                               records_by_universe[name], dates, min_obs=gates.dsr_min_obs,
                           ))
    panels = {}
    for name, records in records_by_universe.items():
        in_pool = name in pool_universes
        require_cscv = binding and name == spec["part_c"]["gate_universe_oos"]
        panel = evaluate_panel(
            records, dates, bootstrap=bootstrap, gates=replace(gates, require_cscv_gate=require_cscv),
            n_trials_m=d["dsr_n_trials_oos"] if in_pool else None,
            trial_sharpes=pooled_sharpes if in_pool else None,
        )
        if name in spec["guardrails"]:
            for report in panel["families"].values():
                report["guardrail_pass"] = _guardrail_pass(
                    report["part_a"]["dm"].mean_delta_wsd, spec["promotion"]["guardrail_mean_delta_gt"],
                )
        panels[name] = panel
    return panels


def run_validation(
    catalog: Path, *, mode: str = "smoke", workers: int = 1,
    symbols: tuple[str, ...] | None = None, manifest: Path = PREREG_PATH,
) -> dict:
    if mode not in ("smoke", "oos"):
        raise ValueError("mode must be smoke or oos")
    if workers < 1 or (symbols is not None and (mode == "oos" or not symbols)):
        raise ValueError("workers must be positive and symbol overrides are for smoke only")

    # Authenticate the exact bytes before deriving windows or opening the DuckDB connection.
    spec = read_frozen_prereg(manifest)
    bootstrap_config = spec["bootstrap"]
    bootstrap = Bootstrap(SMOKE_REPS if mode == "smoke" else bootstrap_config["reps"],
                          bootstrap_config["avg_block_len"], bootstrap_config["horizon_floor"],
                          bootstrap_config["seed"])
    gates = _gates(spec)
    if mode == "smoke":
        start, end = _window(spec["pilot_window"])
        panel_start = start
        as_of = pit.PILOT_LAST_CLOSE
        universes = {"SMOKE": frozenset(("SPY",) if symbols is None else symbols)}
        primary_name = "SMOKE"
        survivors = None
    else:
        start, _ = _window(spec["warmup_window"])
        panel_start, end = _window(spec["oos_window"])
        as_of = spec["max_utc_s"]
        primary_name = spec["primary_universe"]
        config, survivors = _universe()
        names = (primary_name, *spec["guardrails"], *spec["non_gating_universes"])
        universes = {name: config[name] for name in names}
        us_members = universes[primary_name]
        if len(us_members) != spec["primary_universe_size"] or len(us_members - survivors) != spec["delisted_count"]:
            raise ValueError("frozen universe dimensions disagree with the preregistration")

    calendar = pit._nyse_calendar(end)
    dates = tuple(day for day in calendar if panel_start <= day <= end)
    expected_sessions = spec["pilot_sessions"] if mode == "smoke" else spec["oos_sessions"]
    if len(dates) != expected_sessions:
        raise ValueError("NYSE calendar disagrees with the preregistered session count")
    by_symbol = pit.load_rth_5m(catalog, sorted(set().union(*universes.values())),
                                start=start, end=end, as_of_utc_s=as_of)
    provenance = _loaded_provenance(by_symbol, as_of)
    observations = score_sessions(by_symbol, workers=workers)
    records_by_universe = {name: [event for event in observations if event.symbol in members]
                           for name, members in universes.items()}
    binding = mode == spec["promotion"]["binding_mode"]
    panels = _evaluate_panels(records_by_universe, dates, spec, bootstrap, gates, binding=binding)
    main_rows = records_by_universe[primary_name]
    sensitivities = evaluate_sensitivities(
        main_rows, dates, bootstrap=bootstrap, excluded_split_keys=split_neighbor_keys(by_symbol),
        survivors=survivors,
    )
    if mode == "oos":
        first, last = _window(spec["non_gating"]["oos_without_embargo_window"])
        sensitivity_dates = tuple(day for day in calendar if first <= day <= last)
        if len(sensitivity_dates) != spec["non_gating"]["oos_without_embargo_sessions"]:
            raise ValueError("NYSE calendar disagrees with the sensitivity session count")
        sensitivities["window_without_embargo"] = evaluate_panel(
            main_rows, sensitivity_dates, bootstrap=bootstrap, gates=gates,
        )
    decision = promotion_decision(panels, spec) if binding else {
        "verdict": "NOT_EVALUABLE", "families": dict.fromkeys(spec["families"], "NOT_EVALUABLE"),
    }
    return seal_report({
        "mode": mode, "experiment_id": spec["experiment_id"], "prereg_sha256": PREREG_SHA256,
        "holdout_access": False, "code_sha": _code_sha(), **provenance,
        "bootstrap_reps": bootstrap.bootstrap_reps, "as_of_utc_s": as_of,
        "event_count": len(observations), "gating_universe": primary_name if binding else None,
        "panels": panels, "non_gating": sensitivities, "decision": {"binding": binding, **decision},
    })


def _json_value(value):
    if is_dataclass(value):
        return _json_value(asdict(value))
    if isinstance(value, date):
        return value.isoformat()
    if isinstance(value, (tuple, list)):
        return [_json_value(item) for item in value]
    if isinstance(value, dict):
        if "holdout_window" in value:
            raise ValueError("sealed holdout window is forbidden in validation output")
        return {key: _json_value(item) for key, item in value.items()}
    return value


def _loaded_provenance(by_symbol, as_of: int) -> dict:
    """Hash only PIT-returned sessions, with their exact bar and split metadata."""
    max_date = None
    max_effective = None
    digest = sha256()
    for symbol in sorted(by_symbol):
        for session in by_symbol[symbol]:
            if session.trade_date > pit.MAX_PIT_DATE:
                raise pit.HoldoutBarrierBreachError("loaded session exceeds PIT date cutoff")
            if not session.bars:
                continue
            effective = max(bar.time for bar in session.bars) + pit.BAR_S
            if effective > min(as_of, pit.MAX_PIT_UTC_S):
                raise pit.HoldoutBarrierBreachError("loaded bar exceeds PIT clock cutoff")
            max_effective = effective if max_effective is None else max(max_effective, effective)
            max_date = session.trade_date if max_date is None else max(max_date, session.trade_date)
            digest.update((canonical_json_dumps(_json_value(session)) + "\n").encode("utf-8"))
    return {
        "oos_access": max_date is not None and max_date > pit.PILOT_END,
        "max_loaded_trade_date": max_date.isoformat() if max_date is not None else None,
        "max_loaded_effective_utc_s": max_effective, "data_sha256": digest.hexdigest(),
    }


def _code_sha() -> str:
    root = RESEARCH.parents[1]
    files = [*Path(__file__).parent.glob("*.py"), pit._CALENDAR, _UNIVERSE_PATH]
    for name in ("validation_harness/manifest.py", "validation_harness/inference.py",
                 "volatility_vrp/v2_1/purged_pbo.py"):
        files.append(RESEARCH.parent / name.split("/")[0] / "src" / name)
    return compute_report_sha256({path.relative_to(root).as_posix(): sha256(path.read_bytes()).hexdigest()
                                  for path in files})


def seal_report(payload: dict) -> dict:
    """Normalize to JSON types and seal canonical bytes, excluding the seal itself."""
    if payload.get("holdout_access") is not False:
        raise ValueError("validation report must declare holdout_access false")
    clean = json.loads(canonical_json_dumps(_json_value(payload)))
    clean.pop("report_sha256", None)
    return {**clean, "report_sha256": compute_report_sha256(clean)}


def _ledger_contrasts(value: dict, path: tuple[str, ...] = ()):
    # A nested DM cell includes its sensitivity and adjusted p-values on the same line.
    if "dm" in value or "mean_delta_wsd" in value:
        yield path, value
        return
    for key, child in sorted(value.items()):
        if isinstance(child, dict):
            yield from _ledger_contrasts(child, (*path, key))


def write_oos_artifacts(
    report: dict, *, report_path: Path = REPORT_PATH, ledger_path: Path = LEDGER_PATH,
) -> None:
    """Publish complete LF payloads atomically and exclusively on their destination volumes."""
    clean = seal_report(report)
    if clean["report_sha256"] != report["report_sha256"]:
        raise ValueError("report SHA-256 mismatch")
    if report_path.resolve() == ledger_path.resolve():
        raise ValueError("report and ledger require different paths")
    for path in (report_path, ledger_path):
        if path.exists() or path.is_symlink():
            raise FileExistsError(path)

    meta = {key: clean[key] for key in (
        "experiment_id", "mode", "prereg_sha256", "report_sha256", "code_sha", "data_sha256",
        "holdout_access", "oos_access", "max_loaded_trade_date", "max_loaded_effective_utc_s",
    )}
    lines = []
    for path, contrast in _ledger_contrasts(clean):
        lines.append(canonical_json_dumps({
            **meta, "contrast_path": path, "contrast": contrast,
            "contrast_sha256": compute_report_sha256(contrast),
        }))
    if not lines:
        raise ValueError("validation ledger requires at least one contrast")

    # Publish the report last so readers can use its presence to find the matching ledger.
    payloads = ((ledger_path, "\n".join(lines) + "\n"),
                (report_path, canonical_json_dumps(clean) + "\n"))
    with ExitStack() as staging:
        prepared = []
        for path, payload in payloads:
            path.parent.mkdir(parents=True, exist_ok=True)
            temp = Path(staging.enter_context(TemporaryDirectory(dir=path.parent))) / path.name
            with temp.open("xb") as stream:
                stream.write(payload.encode("utf-8"))
                stream.flush()
                os.fsync(stream.fileno())
            prepared.append((temp, path))
        published = []
        try:
            for temp, path in prepared:
                identity = temp.stat()
                # Windows rename is exclusive. POSIX rename would replace an existing destination.
                if os.name == "nt":
                    temp.rename(path)
                else:
                    os.link(temp, path)
                published.append((identity, path))
        except OSError:
            for identity, path in reversed(published):
                if path.exists() and os.path.samestat(identity, path.stat()):
                    path.unlink()
            raise


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--mode", choices=("smoke", "oos"), default="smoke")
    parser.add_argument("--catalog", type=Path, default=pit.PILOT_CATALOG)
    parser.add_argument("--manifest", type=Path, default=PREREG_PATH)
    parser.add_argument("--symbols", nargs="+")
    parser.add_argument("--workers", type=int, default=1)
    args = parser.parse_args(argv)
    symbols = tuple(args.symbols) if args.symbols is not None else None
    report = run_validation(args.catalog, mode=args.mode, workers=args.workers,
                            symbols=symbols, manifest=args.manifest)
    if args.mode == "oos":
        write_oos_artifacts(report)
    print(canonical_json_dumps(report))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
