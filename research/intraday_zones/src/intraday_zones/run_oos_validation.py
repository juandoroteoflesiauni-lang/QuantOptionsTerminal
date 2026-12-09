"""Offline entry point for the frozen v2-3 intraday-zones preregistration."""

from __future__ import annotations

import argparse
from dataclasses import asdict, is_dataclass, replace
from datetime import date
from hashlib import sha256
import json
from math import isfinite, isnan
from pathlib import Path

import yaml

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


PREREG_PATH = Path(__file__).resolve().parents[2] / "manifests/v2_3_prereg.yaml"
PREREG_SHA256 = "6d6554ba93b3cd6d98b4b21f9633e57547085438836f7e9cb2379f6f3ac2863c"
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
    return Gates(
        horizon=spec["horizon"], mre=spec["mre_excess_wsd"], excess_alpha=a["alpha"],
        hac_lag=a["hac_lag"], sensitivity_lag=a["hac_sensitivity_lag"],
        mcs_alpha=b["alpha"], min_margin=b["strict_margin_gt"], max_pbo=c["max_pbo_exclusive"],
        pbo_blocks=c["S"], purge=c["purge"], embargo=c["embargo"],
        include_zero_logits=c["include_zero_logits"], require_pbo_gate=False,
        min_complete_dates=c["min_complete_dates"], min_usable_partitions=c["min_usable_partitions"],
        net_min=d["mean_real_gt"], ambiguity_threshold=d["ambiguity_report_threshold"],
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
    threshold = spec["promotion"]["guardrail_mean_delta_gt"]
    for family in spec["families"]:
        a, b, c, d = (primary[family][f"part_{key}"] for key in "abcd")
        guardrail_means = tuple(
            panels[name]["families"][family]["part_a"]["dm"].mean_delta_wsd
            for name in spec["guardrails"]
        )
        required = (
            a["dm"].mean_delta_wsd, *(a[name] for name in p_names), b["strict_margin"],
            c["intra_family"]["pbo"], c["global_pbo"], d["net_2bps"], *guardrail_means,
        )
        if not all(isfinite(value) for value in required):
            verdict = "NOT_EVALUABLE"
        elif not a["pass"]:
            verdict = "REJECT_FAMILY"
        elif all(part["pass"] for part in (b, c, d)) and all(
            _guardrail_pass(mean, threshold) for mean in guardrail_means
        ):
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
        require_pbo = binding and name == spec["part_c"]["gate_universe_oos"]
        panel = evaluate_panel(
            records, dates, bootstrap=bootstrap, gates=replace(gates, require_pbo_gate=require_pbo),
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
    return {"mode": mode, "experiment_id": spec["experiment_id"], "prereg_sha256": PREREG_SHA256,
            "bootstrap_reps": bootstrap.bootstrap_reps, "as_of_utc_s": as_of,
            "event_count": len(observations), "gating_universe": primary_name if binding else None,
            "panels": panels, "non_gating": sensitivities, "decision": {"binding": binding, **decision}}


def _json_value(value):
    if is_dataclass(value):
        return _json_value(asdict(value))
    if isinstance(value, float) and isnan(value):
        return None
    if isinstance(value, (tuple, list)):
        return [_json_value(item) for item in value]
    if isinstance(value, dict):
        return {key: _json_value(item) for key, item in value.items()}
    return value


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
    print(json.dumps(_json_value(report), allow_nan=False, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
