"""Deterministic offline F3-9 runner. Run as a module or directly with Python.

Hash domains avoid a circular report/envelope hash:
  M = DR-7 canonical 20 fields;
  R = report excluding only report_sha256 and envelope_sha256;
  E = entire manifest envelope excluding only envelope_sha256 (includes R).
The final report carries M, R and E; verification checks the cross-links too.
No Git writes, network calls, persistent registry DB, or holdout evaluation.
"""

from __future__ import annotations

import argparse
from dataclasses import asdict
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path
import re
import subprocess
import sys
from typing import Any, Mapping

if __package__ in (None, ""):
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from structural_context.pit_inventory import (
    MAX_TRADE_DATE, SEALED_HOLDOUT, PitInventory, digest_json, load_pit_inventory, strict_dumps,
)
from structural_context.feature_dag import (
    DR1_FEATURE_SPECS, REQUIRED_REAL_SYMBOLS, joint_truncation_audit, validate_dr1_dag,
)
from validation_harness import (
    REQUIRED_MANIFEST_FIELDS, ExperimentManifest, ExperimentRegistry, ManifestValidationError,
)

PACKAGE_ROOT = Path(__file__).resolve().parents[2]
REPO_ROOT = PACKAGE_ROOT.parents[1]
MANIFEST_PATH = PACKAGE_ROOT / "manifests/dr1_f3_9_pit_foundation_manifest.json"
REPORT_STEM = "dr1_f3_9_foundation_report"
EXPECTED_BASE_COMMIT = "383ac3b7ef08b5e97323ea29ae79b54b15854c60"
F3_9_CODE_FILES = (
    "pyproject.toml",
    "src/structural_context/__init__.py",
    "src/structural_context/feature_dag.py",
    "src/structural_context/pit_inventory.py",
    "src/structural_context/run_f3_9_foundation.py",
    "tests/test_f3_9_pit_foundation.py",
)
GOVERNANCE = {"phase": "EXPLORATORY", "owner_engine": "DR-1",
              "governance_decision": "BLOCKED_EXPLORATORY", "implement_authorized": False,
              "used_sealed_holdout": False, "is_holdout_consumed": False}
BASELINES_PRESERVED = ["ATR14", "RV_CC", "AVWAP", "FVG", "sweep", "HVN/LVN"]
CONVENTIONS = {
    "ATR14": {"method": "Wilder", "period": 14, "seed": "SMA(TR[0:14]) at index 13",
              "TR_0": "H_0-L_0", "TR_t": "max(H_t-L_t, abs(H_t-C_t-1), abs(L_t-C_t-1))",
              "recursion": "ATR_t=(13*ATR_t-1+TR_t)/14"},
    "RV_CC": {"windows": [5, 10, 20], "formula": "sqrt(sum(log(C_t/C_t-1)^2)/W)",
              "moment": "uncentered_second_moment", "ddof": 0, "subtract_mean": False,
              "annualization_factor": 1.0},
    "AVWAP": {"price": "HLC3", "anchor": "CALENDAR_YEAR_START_YTD",
              "reset": "date.year changes; never arbitrary file-window start",
              "zero_volume": "carry-forward if cumulative volume>0; otherwise NaN; no division by zero",
              "first_incomplete_year": "NaN until next calendar year; caller must supply the full YTD prefix before slicing",
              "daily_proxy_limit": "HLC3 daily-volume proxy, not transaction VWAP or canonical monthly intraday AVWAP"},
    "alignment": {"bar_time": "UTC opening seconds", "emit_time": "closed daily bar close UTC seconds",
                  "SPY": "latest source bar available_utc <= emit_time",
                  "ORATS_IV30": "cores.iv_30d_dec only; no numeric fallback for missing/nonfinite IV",
                  "ORATS_availability": "max(session_close - 14 min, observed updated_at_raw); assumptions disclosed if absent"},
    "float_snapshots": {"pit_eligible": False, "status": "QUARANTINED",
                        "forbidden_as_causal_features": ["F3-10", "F3-11", "F3-12", "F3-13", "F3-14"]},
}
HASH_DOMAINS = {
    "manifest_sha256": "DR-7 canonical 20 fields, validation_harness.ExperimentManifest.canonical_sha256",
    "report_sha256": "strict canonical report JSON excluding report_sha256 and envelope_sha256 only",
    "envelope_sha256": "strict canonical entire manifest excluding envelope_sha256 only; includes report_sha256",
    "data_snapshot_version": "SHA-256 of strict canonical sorted relative-path -> full-file SHA-256 mapping",
    "code_git_commit_sha": "read-only git rev-parse HEAD; new uncommitted F3-9 code also has code_file_sha256",
}


def _reject_constant(value: str) -> None:
    raise ValueError(f"Forbidden JSON constant: {value}")


def strict_loads(text: str) -> Any:
    """Reject duplicate keys as well as non-RFC-8259 numeric constants."""
    def unique_pairs(pairs):
        result = {}
        for key, value in pairs:
            if key in result:
                raise ValueError(f"Duplicate JSON key: {key}")
            result[key] = value
        return result
    return json.loads(text, parse_constant=_reject_constant, object_pairs_hook=unique_pairs)


def assert_no_secrets(value: Any) -> None:
    """Scan report keys/values without opening environment or credential files."""
    forbidden_keys = {"apikey", "accesstoken", "authorization", "password", "clientsecret", "secretkey"}
    sensitive_value = re.compile(r"(?:\bBearer\s+\S+|\bsk-[A-Za-z0-9_-]{16,}|[?&](?:api_?key|token)=\S+)", re.I)
    if isinstance(value, Mapping):
        for key, child in value.items():
            if re.sub(r"[^a-z]", "", key.lower()) in forbidden_keys:
                raise ValueError("SECRET_FIELD_FORBIDDEN")
            assert_no_secrets(child)
    elif isinstance(value, (list, tuple)):
        for child in value:
            assert_no_secrets(child)
    elif isinstance(value, str) and sensitive_value.search(value):
        raise ValueError("SECRET_VALUE_FORBIDDEN")


def code_file_hashes() -> dict[str, str]:
    # F3-9 owns this fixed inventory; additive tracks have separate code seals.
    paths = [PACKAGE_ROOT / name for name in F3_9_CODE_FILES]
    return {p.relative_to(REPO_ROOT).as_posix(): hashlib.sha256(p.read_bytes()).hexdigest() for p in paths}


def seal_manifest(envelope: Mapping[str, Any]) -> dict[str, Any]:
    raw = {k: v for k, v in envelope.items() if k not in ("manifest_sha256", "envelope_sha256")}
    core = ExperimentManifest.from_dict({k: raw[k] for k in REQUIRED_MANIFEST_FIELDS})
    raw["manifest_sha256"] = core.canonical_sha256()
    raw["envelope_sha256"] = digest_json(raw)
    return raw


def validate_manifest(envelope: Mapping[str, Any], *, require_report: bool = True) -> ExperimentManifest:
    raw = dict(envelope)
    declared = raw.pop("envelope_sha256", None)
    if declared != digest_json(raw):
        raise ManifestValidationError("ENVELOPE_SHA256_MISMATCH")
    if "manifest_sha256" not in raw:
        raise ManifestValidationError("MISSING_MANIFEST_SHA256")
    core = ExperimentManifest.from_dict({k: raw[k] for k in (*REQUIRED_MANIFEST_FIELDS, "manifest_sha256") if k in raw})
    for key, expected in GOVERNANCE.items():
        actual = raw.get(key)
        if (actual is not expected) if isinstance(expected, bool) else actual != expected:
            raise ManifestValidationError(f"INVALID_GOVERNANCE: {key}")
    if tuple(core.sealed_holdout) != SEALED_HOLDOUT or core.validation_window[1] > MAX_TRADE_DATE or core.train_window[1] > MAX_TRADE_DATE:
        raise ManifestValidationError("INVALID_HOLDOUT_WINDOW")
    if raw.get("max_trade_date") != MAX_TRADE_DATE:
        raise ManifestValidationError("INVALID_MAX_TRADE_DATE")
    if raw.get("horizon_bars_family") != [2, 5, 10, 15] or raw.get("universe_partitions") != ["US_FULL", "US_INDEX", "ADR_DUAL", "BYMA_LITE"]:
        raise ManifestValidationError("INVALID_DR1_SCOPE")
    if core.universe_selection_mode != "RETROSPECTIVE_QUOTA" or not raw.get("selection_limitation"):
        raise ManifestValidationError("MISSING_RETROSPECTIVE_LIMITATION")
    if raw.get("baselines_preserved") != BASELINES_PRESERVED or raw.get("baseline_conventions") != CONVENTIONS:
        raise ManifestValidationError("INVALID_BASELINE_CONVENTIONS")
    if raw.get("hash_domains") != HASH_DOMAINS:
        raise ManifestValidationError("INVALID_HASH_DOMAINS")
    for key, length in (("data_snapshot_version", 64), ("code_git_commit_sha", 40), ("code_source_sha256", 64)):
        if not re.fullmatch(rf"[0-9a-f]{{{length}}}", raw.get(key, "")):
            raise ManifestValidationError(f"INVALID_PROVENANCE: {key}")
    ancestor = subprocess.run(
        ["git", "merge-base", "--is-ancestor", raw["code_git_commit_sha"], "HEAD"],
        cwd=REPO_ROOT, capture_output=True, text=True,
    )
    if ancestor.returncode != 0:
        raise ManifestValidationError("MANIFEST_COMMIT_NOT_ANCESTOR_OF_HEAD")
    if require_report and not re.fullmatch(r"[0-9a-f]{64}", raw.get("report_sha256", "")):
        raise ManifestValidationError("MISSING_REPORT_SHA256")
    strict_dumps(raw)
    assert_no_secrets(raw)
    return core


def load_manifest(path: Path = MANIFEST_PATH) -> dict[str, Any]:
    raw = strict_loads(Path(path).read_text(encoding="utf-8"))
    validate_manifest(raw)
    return raw


def build_manifest(inventory: PitInventory, git_sha: str, created_at: str) -> dict[str, Any]:
    core = ExperimentManifest(
        experiment_id="dr1_f3_9_pit_foundation_exploratory", version="0.1.0-exploratory",
        created_at_utc=created_at, author="DR-1_STRUCTURAL_CONTEXT", phase="EXPLORATORY",
        hypothesis="Foundation smoke: local daily PIT admission, acyclic feature lineage and exact joint prefix causality hold; no predictive efficacy claim.",
        universe_id="US_FULL_US_INDEX_ADR_DUAL_BYMA_LITE", universe_selection_mode="RETROSPECTIVE_QUOTA",
        feature_ids=tuple(s.feature_id for s in DR1_FEATURE_SPECS),
        target_definition="PIT foundation only; preserve DR-1 horizons {2,5,10,15}; no label fitting or holdout scoring",
        horizon_bars=2, train_window=("2021-01-15", "2023-12-29"),
        validation_window=("2024-01-02", MAX_TRADE_DATE), sealed_holdout=SEALED_HOLDOUT,
        split_scheme="PRE_HOLDOUT_FOUNDATION_SMOKE_NO_MODEL_FIT", primary_metric="joint_causal_truncation_max_abs_diff",
        secondary_metrics=("holdout_rows_loaded", "dag_errors", "pit_quality_quarantine", "orats_coverage"),
        multiple_testing_control="NOT_APPLICABLE_FOUNDATION_NO_PREDICTIVE_INFERENCE",
        decision_thresholds={"causal_tolerance": 0.0, "holdout_rows_loaded": 0.0, "dag_errors": 0.0}, random_seed=42,
    )
    sources = code_file_hashes()
    return seal_manifest({**core.to_canonical_dict(), **GOVERNANCE,
                          "max_trade_date": MAX_TRADE_DATE, "horizon_bars_family": [2, 5, 10, 15],
                          "universe_partitions": ["US_FULL", "US_INDEX", "ADR_DUAL", "BYMA_LITE"],
                          "baselines_preserved": BASELINES_PRESERVED, "baseline_conventions": CONVENTIONS,
                          "selection_limitation": inventory.audit["selection_limitation"],
                          "data_snapshot_version": inventory.data_snapshot_version,
                          "code_git_commit_sha": git_sha, "code_file_sha256": sources,
                          "code_source_sha256": digest_json(sources), "hash_domains": HASH_DOMAINS,
                          "orats_inventory": inventory.audit["orats"],
                          "float_snapshots": inventory.audit["float_snapshots"],
                          "universe_snapshots": inventory.audit["universe_snapshots"]})


def verify_artifacts(manifest: Mapping[str, Any], report: Mapping[str, Any]) -> None:
    validate_manifest(manifest)
    strict_dumps(report)
    assert_no_secrets(report)
    report_core = {k: v for k, v in report.items() if k not in ("report_sha256", "envelope_sha256")}
    if digest_json(report_core) != report.get("report_sha256"):
        raise ManifestValidationError("REPORT_SHA256_MISMATCH")
    for key in ("report_sha256", "manifest_sha256", "envelope_sha256", "data_snapshot_version", "code_git_commit_sha"):
        if manifest[key] != report[key]:
            raise ManifestValidationError(f"ARTIFACT_CROSS_LINK_MISMATCH: {key}")
    provenance = {k: v for k, v in manifest.items() if k not in ("envelope_sha256", "report_sha256")}
    if provenance != report["manifest_provenance"]:
        raise ManifestValidationError("MANIFEST_PROVENANCE_MISMATCH")


def render_markdown(report: Mapping[str, Any]) -> str:
    inv = report["inventory"]
    lines = ["# F3-9 — DR-1 PIT Foundation — EXPLORATORY", "",
             "Gobernanza Nivel 3: BLOCKED_EXPLORATORY. implement_authorized=False; used_sealed_holdout=False; is_holdout_consumed=False.",
             "", "## Procedencia y sellos", ""]
    for key in ("report_sha256", "manifest_sha256", "envelope_sha256", "data_snapshot_version", "code_git_commit_sha", "code_source_sha256"):
        lines.append(f"- `{key}`: `{report[key]}`")
    lines += ["", "Los hashes son de payload canónico, no del archivo autorreferente completo. Los dominios exactos figuran en JSON y manifiesto.",
              "El commit identifica la base; los archivos nuevos sin commit tienen huellas individuales adicionales.",
              "", "## Barrera de holdout", "", "Ventana sellada: 2026-05-28 .. 2026-11-24. Máximo admitido: 2026-05-27.",
              "SPY es subconjunto de OHLCV; sus exclusiones no se suman otra vez.", "",
              "| Fuente | Filas excluidas del holdout | Filas holdout admitidas |", "|---|---:|---:|"]
    for source in ("ohlcv", "spy", "splits", "orats"):
        h = inv["holdout_barrier"]
        lines.append(f"| {source} | {h[source + '_holdout_rows_excluded']} | {h[source + '_holdout_rows_loaded']} |")
    lines += ["", "## Inventario diario PIT", "", inv["selection_limitation"], "", inv["universes_overlap"], "",
              "| Universo | Estado | Símbolos | Activos | Deslistados | Filas | Mínimo | Máximo | Cuarentena calidad |",
              "|---|---|---:|---:|---:|---:|---|---|---:|"]
    for name, row in inv["universes"].items():
        lines.append(f"| {name} | {row['status']} | {row['symbols_on_disk']} | {row['active_symbols']} | {row['delisted_symbols']} | {row['rows_admitted']} | {row['date_min']} | {row['date_max']} | {row['quality_quarantined']} |")
    lines += ["", "## ORATS disponible para F3-11 / F3-12B", "",
              "| Conjunto | Archivos | Símbolos PIT | SPY | QQQ | Filas PIT | Mínimo | Máximo | Excluidas holdout |",
              "|---|---:|---:|---|---|---:|---|---|---:|"]
    for name, row in inv["orats"].items():
        lines.append(f"| {name} | {row['file_count']} | {len(row['symbols_covered_pit'])} | {row['spy_covered']} | {row['qqq_covered']} | {row['pit_rows']} | {row['date_min_pit']} | {row['date_max_pit']} | {row.get('holdout_rows_excluded', 0)} |")
        lines += []
    for name, row in inv["orats"].items():
        lines += ["", f"### {name}", "", "Símbolos PIT: " + ", ".join(row["symbols_covered_pit"]),
                  "", "Columnas: " + ", ".join(f"`{c}`" for c in row["columns_available"]),
                  "", "Alineación: " + strict_dumps(row["alignment"]), "", row["chain_limit"]]
    lines += ["", "## Causalidad y DAG", "",
              f"Kahn: valid={report['dag']['valid']}; errores={len(report['dag']['errors'])}; ciclos={len(report['dag']['cycle_nodes'])}; dependencias futuras=0.",
              "", "| Símbolo real | Deslistado | Barras | Cortes | tol | max_abs_diff | Máscara NaN idéntica | Resultado |",
              "|---|---|---:|---:|---:|---:|---|---|"]
    for symbol, row in report["joint_truncation"].items():
        lines.append(f"| {symbol} | {row['is_delisted']} | {row['n_real_bars']} | {len(row['checks'])} | {row['tol']} | {row['max_abs_diff']} | {row['nan_mask_identical']} | {row['passed']} |")
    lines += ["", "Se truncan las tres líneas temporales y se perturba conjuntamente todo el futuro posterior al corte. Se comprueban también máscaras NaN y conteos finitos por feature.",
              "", "## Convenciones y limitaciones", "", "```json", strict_dumps(CONVENTIONS, pretty=True), "```", "",
              inv["first_year_avwap"], "", "Float en cuarentena: " + strict_dumps(inv["float_snapshots"]),
              "", "El DAG reserva FVG, sweep, HVN/LVN y walls sin implementarlos. No se estiman HAR, KDE, placebos ni eficacia predictiva.",
              "Se rechazan fechas futuras explícitas. El conteo/hash de filas selladas no ejecuta features ni evalúa el holdout.",
              "", "## Registro DR-7 y formato", "", strict_dumps(report["experiment_registry"]), "",
              "JSON estricto: allow_nan=False. Ausencia de secretos: verificada sobre claves y valores públicos.", ""]
    return "\n".join(lines)


def run_foundation(*, initialize: bool = False, manifest_path: Path = MANIFEST_PATH,
                   report_dir: Path | None = None) -> dict[str, Any]:
    """Validate sealed preregistration, compute, cross-seal and write two reports."""
    manifest_path = Path(manifest_path)
    existing = load_manifest(manifest_path) if manifest_path.is_file() else None
    if existing is None and not initialize:
        raise FileNotFoundError("Manifest absent; explicitly preregister with --initialize")
    inventory = load_pit_inventory()
    # Keep the preregistered base SHA when replaying on an integrated descendant.
    # validate_manifest verifies real Git ancestry before accepting the envelope.
    sha = existing["code_git_commit_sha"] if existing else EXPECTED_BASE_COMMIT
    created = existing["created_at_utc"] if existing else datetime.now(timezone.utc).isoformat()
    envelope = build_manifest(inventory, sha, created)
    manifest = validate_manifest(envelope, require_report=False)
    if existing and not initialize:
        if {k: v for k, v in existing.items() if k not in ("report_sha256", "envelope_sha256")} != {
                k: v for k, v in envelope.items() if k not in ("report_sha256", "envelope_sha256")}:
            raise ManifestValidationError("PREREGISTRATION_INPUT_OR_CODE_CHANGED")
    dag = validate_dr1_dag()
    if not dag.valid:
        raise ValueError("DR1_DAG_INVALID")
    joint = joint_truncation_audit(inventory)
    if len(joint) < 10 or set(REQUIRED_REAL_SYMBOLS) - set(joint) or any(
            not r["passed"] or r["max_abs_diff"] != 0.0 or not r["nan_mask_identical"] for r in joint.values()):
        raise ValueError("DR1_JOINT_CAUSAL_TRUNCATION_FAILED")
    with ExperimentRegistry(":memory:") as registry:
        trial = registry.record_trial(manifest, trial_id=f"{manifest.experiment_id}:foundation:0001", status="BLOCKED",
                                      metrics={"joint_max_abs_diff": 0.0, "real_symbols": len(joint), "dag_errors": 0},
                                      used_sealed_holdout=False, recorded_at_utc=manifest.created_at_utc,
                                      error_message="BLOCKED_EXPLORATORY_NO_IMPLEMENT_AUTHORIZATION")
        registry_audit = {"backend": registry.backend, "persistence": "in-memory; exact-artifact scope forbids extra DB",
                          "trial": asdict(trial), "trials_recorded": registry.total_trials_count(),
                          "is_holdout_consumed": registry.is_holdout_consumed(manifest.holdout_key)}
        if registry_audit["is_holdout_consumed"]:
            raise ValueError("HOLDOUT_CONSUMPTION_FORBIDDEN")
    core = {**GOVERNANCE, "foundation_checks_passed": True, "piece": "F3-9",
            "manifest_sha256": envelope["manifest_sha256"],
            "manifest_provenance": {k: v for k, v in envelope.items() if k != "envelope_sha256"},
            "data_snapshot_version": inventory.data_snapshot_version, "code_git_commit_sha": sha,
            "code_source_sha256": envelope["code_source_sha256"], "code_file_sha256": envelope["code_file_sha256"],
            "input_file_sha256": inventory.file_sha256, "input_files_count": len(inventory.file_sha256),
            "inventory": inventory.audit, "dag": {**asdict(dag), "future_dependencies": 0,
                                                  "edge_lag_bars": "0 for every edge; negative lags rejected"},
            "joint_truncation": joint, "joint_max_abs_diff": 0.0,
            "experiment_registry": registry_audit, "strict_json_allow_nan": False,
            "secret_scan": "PASSED", "hash_domains": HASH_DOMAINS}
    strict_dumps(core)
    assert_no_secrets(core)
    report_sha = digest_json(core)
    envelope = seal_manifest({**envelope, "report_sha256": report_sha})
    report = {**core, "report_sha256": report_sha, "envelope_sha256": envelope["envelope_sha256"]}
    verify_artifacts(envelope, report)
    if existing and not initialize and existing != envelope:
        raise ManifestValidationError("DETERMINISTIC_REPORT_CHANGED")
    if initialize:
        manifest_path.parent.mkdir(parents=True, exist_ok=True)
        manifest_path.write_text(strict_dumps(envelope, pretty=True) + "\n", encoding="utf-8")
    output = Path(report_dir) if report_dir is not None else PACKAGE_ROOT / "reports"
    output.mkdir(parents=True, exist_ok=True)
    json_path = output / f"{REPORT_STEM}.json"
    json_path.write_text(strict_dumps(report, pretty=True) + "\n", encoding="utf-8")
    (output / f"{REPORT_STEM}.md").write_text(render_markdown(report), encoding="utf-8")
    verify_artifacts(load_manifest(manifest_path), strict_loads(json_path.read_text(encoding="utf-8")))
    return report


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--initialize", action="store_true", help="Explicitly create/seal this exploratory preregistration")
    args = parser.parse_args()
    report = run_foundation(initialize=args.initialize)
    print(strict_dumps({k: report[k] for k in (*GOVERNANCE, "report_sha256", "manifest_sha256",
                                              "envelope_sha256", "data_snapshot_version", "code_git_commit_sha",
                                              "joint_max_abs_diff", "input_files_count")}))


if __name__ == "__main__":
    main()
