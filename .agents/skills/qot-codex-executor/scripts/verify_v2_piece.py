#!/usr/bin/env python3
"""Deterministic offline verification and static PIT audit helper for QOT v2 pieces."""

from __future__ import annotations

import argparse
import hashlib
from pathlib import Path
import re
import subprocess
import sys

# Legacy tests whose loaders (dataset_loader.py lines 554/572 and 737/758) read
# full Parquet files before filtering the sealed holdout (2026-05-28..2026-11-24).
LEGACY_HOLDOUT_DESELECT: tuple[str, ...] = (
    "research/volatility_vrp/tests/test_empirical_runner.py"
    "::test_enforce_holdout_barrier_excludes_all_holdout_bars_and_blocks_breaches",
    "research/volatility_vrp/tests/test_empirical_runner.py"
    "::test_byma_lite_honest_data_unavailable_and_causal_orats_iv30_alignment",
    "research/volatility_vrp/tests/test_empirical_runner.py"
    "::test_experiment_registry_single_shot_sealed_holdout_lock",
    "research/volatility_vrp/tests/test_empirical_runner.py"
    "::test_deterministic_reproducibility_and_strict_json_on_real_subset",
    "research/volatility_vrp/tests/test_v2_exploratory.py"
    "::test_exploratory_sealed_holdout_barrier_zero_rows_and_breach_rejection",
    "research/volatility_vrp/tests/test_v2_exploratory.py"
    "::test_exact_causal_truncation_and_immutability_real_and_synthetic",
    "research/volatility_vrp/tests/test_v2_exploratory.py"
    "::test_deterministic_reproducibility_on_real_subset",
)

_RE_ENV_READ = re.compile(r"""(?:open|read_text|Path)\s*\([^)]*['"]\.env(?:\.[^'"]*)?['"]|load_dotenv""")
_RE_DUCKDB_RW = re.compile(r"""read_only\s*=\s*False""")
_RE_LIVE_PROBE = re.compile(r"""liveFeedDiagnosticProbe""")
_RE_HOLDOUT_DATE = re.compile(r"""2026-(?:05-(?:2[89]|3[01])|0[6-9]-\d{2}|10-\d{2}|11-(?:0\d|1\d|2[0-4]))""")
_RE_BARRIER_CONST = re.compile(r"""HOLDOUT_START|HOLDOUT_END|SEALED_HOLDOUT|holdout_start|holdout_end""")


def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _run(cmd: list[str], *, shell: bool = False, label: str) -> int:
    print(f"\n=== {label} ===", flush=True)
    proc = subprocess.run(cmd if not shell else subprocess.list2cmdline(cmd), shell=shell)
    return int(proc.returncode)


def _is_test_path(path: Path) -> bool:
    name = path.name.lower()
    return "tests" in path.parts or name.startswith("test_") or name.endswith(".test.ts")


def _audit_files(paths: list[str]) -> int:
    print("\n=== STATIC PIT & HYGIENE AUDIT ===", flush=True)
    findings: list[str] = []
    for raw in paths:
        path = Path(raw)
        if not path.is_file():
            findings.append(f"[MISSING] {raw}")
            continue
        is_test = _is_test_path(path)
        text = path.read_text(encoding="utf-8", errors="replace")
        for lineno, line in enumerate(text.splitlines(), start=1):
            stripped = line.lstrip()
            if stripped.startswith(("#", "//", "*")):
                continue
            if _RE_ENV_READ.search(line):
                findings.append(f"[SECRET] {raw}:{lineno} reads .env: {stripped[:100]}")
            if _RE_LIVE_PROBE.search(line):
                findings.append(f"[LIVE] {raw}:{lineno} references liveFeedDiagnosticProbe")
            if not is_test and _RE_DUCKDB_RW.search(line):
                findings.append(f"[DUCKDB] {raw}:{lineno} sets read_only=False")
            if not is_test and _RE_HOLDOUT_DATE.search(line) and not _RE_BARRIER_CONST.search(line):
                findings.append(
                    f"[HOLDOUT] {raw}:{lineno} literal date inside sealed holdout window: {stripped[:100]}"
                )
    if findings:
        for item in findings:
            print(item, flush=True)
        return 1
    print(f"PASS: audited {len(paths)} file(s), 0 findings.", flush=True)
    return 0


def _check_reference(ref_script: str, fixture: str | None) -> int:
    rc = _run([sys.executable, ref_script], label="REFERENCE GENERATOR (RUN 1)")
    if rc != 0:
        return rc
    if not fixture:
        return 0
    fixture_path = Path(fixture)
    if not fixture_path.is_file():
        print(f"FAIL: fixture not found at {fixture}", flush=True)
        return 1
    h1 = _sha256(fixture_path)
    rc = _run([sys.executable, ref_script], label="REFERENCE GENERATOR (RUN 2 REPRO CHECK)")
    if rc != 0:
        return rc
    h2 = _sha256(fixture_path)
    if h1 != h2:
        print(f"FAIL: fixture non-deterministic: {h1} != {h2}", flush=True)
        return 1
    print(f"PASS: fixture byte-for-byte reproducible (sha256={h1})", flush=True)
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Offline QOT v2 piece verifier.")
    parser.add_argument("--audit-files", nargs="+", default=[], help="Files to statically scan.")
    parser.add_argument("--ref-script", help="Independent Python reference generator script.")
    parser.add_argument("--fixture", help="Expected fixture path for byte-for-byte repro check.")
    parser.add_argument("--piece-tests", nargs="+", default=[], help="Piece pytest paths.")
    parser.add_argument("--regression", action="store_true", help="Run research regression with 7 legacy deselects.")
    parser.add_argument("--ts-tests", nargs="+", default=[], help="Vitest paths (TS pieces only).")
    parser.add_argument("--verify-all", action="store_true", help="Run npm run verify (TS closure only).")
    parser.add_argument("--print-deselect", action="store_true", help="Print the 7 legacy deselect node IDs.")
    args = parser.parse_args(argv)

    if args.print_deselect:
        for node_id in LEGACY_HOLDOUT_DESELECT:
            print(node_id)
        return 0

    if not any([args.audit_files, args.ref_script, args.piece_tests, args.regression, args.ts_tests, args.verify_all]):
        parser.print_help()
        return 2

    if args.audit_files and _audit_files(args.audit_files) != 0:
        return 1
    if args.ref_script and _check_reference(args.ref_script, args.fixture) != 0:
        return 1
    if args.piece_tests:
        rc = _run([sys.executable, "-m", "pytest", *args.piece_tests, "-q"], label="PIECE PYTEST")
        if rc != 0:
            return rc
    if args.regression:
        base_cmd = [
            sys.executable, "-m", "pytest",
            f"--rootdir={Path.cwd().resolve()}",
            "--import-mode=importlib",
            "research/volatility_vrp/tests", "research/validation_harness/tests",
        ]
        deselect_flags: list[str] = []
        for node_id in LEGACY_HOLDOUT_DESELECT:
            deselect_flags.extend(["--deselect", node_id])
        # Fail-closed preflight: verify pytest actually deselected all 7 legacy tests before running.
        preflight = subprocess.run(
            [*base_cmd, *deselect_flags, "--collect-only", "-q"],
            capture_output=True, text=True,
        )
        if preflight.returncode != 0:
            print("\n=== RESEARCH REGRESSION PREFLIGHT FAILED ===", flush=True)
            print(preflight.stdout, preflight.stderr, flush=True)
            return int(preflight.returncode)
        combined = f"{preflight.stdout}\n{preflight.stderr}"
        expected = len(LEGACY_HOLDOUT_DESELECT)
        forbidden_names = [nid.split("::", 1)[1] for nid in LEGACY_HOLDOUT_DESELECT]
        leaked = [name for name in forbidden_names if name in preflight.stdout]
        match = re.search(r"(\d+)\s+deselected", combined)
        deselected_count = int(match.group(1)) if match else 0
        if deselected_count != expected or leaked:
            print(
                f"\nFAIL: regression preflight expected {expected} deselected legacy tests, "
                f"got {deselected_count} (leaked={leaked}). Aborting before test execution.",
                flush=True,
            )
            return 1
        rc = _run(
            [*base_cmd, *deselect_flags, "-q"],
            label=f"RESEARCH REGRESSION ({expected} LEGACY HOLDOUT-LOADER DESELECTS VERIFIED)",
        )
        if rc != 0:
            return rc
    use_shell = sys.platform == "win32"
    if args.ts_tests:
        for cmd, label in (
            (["npx", "vitest", "run", *args.ts_tests], "VITEST PIECE"),
            (["npm", "run", "typecheck"], "NPM TYPECHECK"),
            (["npm", "run", "lint"], "NPM LINT"),
        ):
            rc = _run(cmd, shell=use_shell, label=label)
            if rc != 0:
                return rc
    if args.verify_all:
        rc = _run(["npm", "run", "verify"], shell=use_shell, label="NPM RUN VERIFY")
        if rc != 0:
            return rc
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
