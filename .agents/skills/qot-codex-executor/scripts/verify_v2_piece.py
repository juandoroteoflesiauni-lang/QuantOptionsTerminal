#!/usr/bin/env python3
"""Deterministic offline verification and static PIT audit helper for QOT v2 pieces."""

from __future__ import annotations

import argparse
import ast
from collections import Counter
from datetime import date
import hashlib
import json
import math
import os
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

_RE_ENV_READ = re.compile(r"""(?:open|read_text|Path)\s*\([^)]*['"]\.env(?:\.[^'"]*)?['"]|""" "load_" "dotenv")
_RE_DUCKDB_RW = re.compile(r"""read_only\s*=\s*False""")
_RE_LIVE_PROBE = re.compile("liveFeed" "DiagnosticProbe")
_RE_HOLDOUT_DATE = re.compile(r"""2026-(?:05-(?:2[89]|3[01])|0[6-9]-\d{2}|10-\d{2}|11-(?:0\d|1\d|2[0-4]))""")
_RE_BARRIER_CONST = re.compile(r"""HOLDOUT_START|HOLDOUT_END|SEALED_HOLDOUT|holdout_start|holdout_end""")
_MAX_PIT_DATE = "2026-05-27"
_P3_TEST = Path("research/volatility_vrp/tests/v2_2/test_orats_oos_validation.py")
_DIRECT_OPEN = ("open", "io.open", "builtins.open", "os.fdopen", "pathlib.Path.open")


def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _run(cmd: list[str], *, shell: bool = False, label: str) -> int:
    print(f"\n=== {label} ===", flush=True)
    proc = subprocess.run(cmd if not shell else subprocess.list2cmdline(cmd), shell=shell)
    return int(proc.returncode)


def _is_test_path(path: Path) -> bool:
    name = path.name.lower()
    return "tests" in path.parts or name.startswith("test_") or name.endswith(".test.ts")


def _check_lf(paths: list[Path]) -> int:
    bad = []
    for path in dict.fromkeys(paths):
        try:
            if b"\r" in path.read_bytes():
                bad.append(f"[LF] {path}: CR/CRLF found; use LF line endings")
        except OSError as exc:
            bad.append(f"[LF] {path}: {exc.strerror}")
    for finding in bad:
        print(finding, flush=True)
    return int(bool(bad))


def _check_allowed(paths: list[str]) -> int:
    try:
        root = Path(os.fsdecode(subprocess.check_output(["git", "rev-parse", "--show-toplevel"]).rstrip(b"\r\n")))
        allowed = {Path(os.path.abspath(path)).relative_to(root) for path in paths}
        raw = subprocess.check_output(["git", "status", "--porcelain=v1", "-z", "--untracked-files=all"])
    except (OSError, subprocess.CalledProcessError, ValueError) as exc:
        print(f"[OWNERSHIP] Cannot verify allowed paths: {exc}", flush=True)
        return 1

    changed = set()
    records = iter(os.fsdecode(raw).split("\0")[:-1])
    for record in records:
        changed.add(Path(record[3:]))
        if any(status in "RC" for status in record[:2]):
            changed.add(Path(next(records)))
    unexpected = sorted(changed - allowed)
    for path in unexpected:
        print(f"[OWNERSHIP] {path.as_posix()} is outside --allowed-files", flush=True)
    if not unexpected:
        print(f"PASS: no changes outside {len(allowed)} allowed path(s).", flush=True)
    return int(bool(unexpected))


def _reject_constant(value: str) -> None:
    raise ValueError(f"non-JSON numeric constant {value}")


def _finite_json_float(value: str) -> float:
    number = float(value)
    if not math.isfinite(number):
        raise ValueError(f"non-finite JSON number {value}")
    return number


def _checked_json_object(items: list[tuple[str, object]]) -> dict[str, object]:
    result = dict(items)
    if len(result) != len(items):
        raise ValueError("duplicate JSON key")
    if "holdout_access" in result and result["holdout_access"] is not False:
        raise ValueError("holdout_access must be false")
    if "max_pit_date" in result:
        value = result["max_pit_date"]
        if (not isinstance(value, str) or date.fromisoformat(value).isoformat() != value
                or value > _MAX_PIT_DATE):
            raise ValueError(f"max_pit_date must be an ISO date on or before {_MAX_PIT_DATE}")
    return result


def _check_json_artifacts(paths: list[str], *, existing_only: bool = False) -> int:
    if existing_only:
        paths = [raw for raw in paths if Path(raw).exists()]
        if not paths:
            return 0
    if _check_lf([Path(raw) for raw in paths]):
        return 1
    for raw in paths:
        path = Path(raw)
        location = raw
        try:
            content = path.read_bytes().decode("utf-8")
            if path.suffix.lower() == ".jsonl":
                records = content.removesuffix("\n").split("\n") if content else []
            else:
                records = [content]
            for lineno, record in enumerate(records, start=1):
                if path.suffix.lower() == ".jsonl":
                    location = f"{raw}:{lineno}"
                json.loads(record, parse_constant=_reject_constant, parse_float=_finite_json_float,
                           object_pairs_hook=_checked_json_object)
        except (OSError, ValueError) as exc:
            print(f"[JSON] {location}: {exc}", flush=True)
            return 1
    print(f"PASS: verified {len(paths)} strict LF JSON/JSONL artifact(s).", flush=True)
    return 0


def _check_frozen(entries: list[str]) -> int:
    for entry in entries:
        raw, _, expected = entry.rpartition("=")
        if not raw or not re.fullmatch(r"[0-9a-fA-F]{64}", expected):
            print(f"[FROZEN] Expected path=sha256, got {entry!r}", flush=True)
            return 1
        try:
            actual = _sha256(Path(raw))
        except OSError as exc:
            print(f"[FROZEN] {raw}: {exc.strerror}", flush=True)
            return 1
        if actual != expected.lower():
            print(f"[FROZEN] {raw}: SHA-256 mismatch (expected {expected}, got {actual})", flush=True)
            return 1
    print(f"PASS: verified {len(entries)} frozen SHA-256 seal(s).", flush=True)
    return 0


def _import_names(tree: ast.AST) -> dict[str, str]:
    names = {"np": "numpy"}
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for name in node.names:
                root = name.name.partition(".")[0]
                names[name.asname or root] = name.name if name.asname else root
        elif isinstance(node, ast.ImportFrom) and node.module and node.level == 0:
            for name in node.names:
                names[name.asname or name.name] = f"{node.module}.{name.name}"
    return names


def _qualified_name(node: ast.AST, names: dict[str, str]) -> str:
    if isinstance(node, ast.Name):
        return names.get(node.id, node.id)
    if isinstance(node, ast.Attribute):
        return f"{_qualified_name(node.value, names)}.{node.attr}"
    return ""


def _argument(call: ast.Call, keyword: str, position: int | None = None) -> ast.expr | None:
    for item in call.keywords:
        if item.arg == keyword:
            return item.value
    return call.args[position] if position is not None and position < len(call.args) else None


def _assigned_values(tree: ast.AST) -> dict[str, ast.expr]:
    assignments = Counter(
        node.id for node in ast.walk(tree) if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Store)
    )
    assignments.update(node.arg for node in ast.walk(tree) if isinstance(node, ast.arg))
    result = {}
    for node in ast.walk(tree):
        if not isinstance(node, (ast.Assign, ast.AnnAssign)) or node.value is None:
            continue
        targets = node.targets if isinstance(node, ast.Assign) else [node.target]
        for target in targets:
            if isinstance(target, ast.Name) and assignments[target.id] == 1:
                result[target.id] = node.value
    return result


def _open_mode(call: ast.Call, name: str, assigned: dict[str, ast.expr]) -> str | None:
    mode = _argument(call, "mode", 1 if name in _DIRECT_OPEN else 0)
    if isinstance(mode, ast.Name):
        mode = assigned.get(mode.id)
    return mode.value if isinstance(mode, ast.Constant) and isinstance(mode.value, str) else None


def _text_write_needs_lf(call: ast.Call, name: str, names: dict[str, str], assigned: dict[str, ast.expr]) -> bool:
    method = name.rsplit(".", 1)[-1]
    if method == "write_text":
        newline = _argument(call, "newline", 4 if name == "pathlib.Path.write_text" else 3)
    elif name == "io.TextIOWrapper":
        stream = _argument(call, "buffer", 0)
        if isinstance(stream, ast.Name):
            stream = assigned.get(stream.id)
        if isinstance(stream, ast.Call):
            stream_name = _qualified_name(stream.func, names)
            mode = _open_mode(stream, stream_name, assigned)
            if stream_name.rsplit(".", 1)[-1] == "open" and mode in ("r", "rb"):
                return False
        newline = _argument(call, "newline", 3)
    elif method in ("open", "fdopen") and name != "os.open":
        mode = _open_mode(call, name, assigned)
        if mode is None or "b" in mode or not set(mode).intersection("wax+"):
            return False
        newline = _argument(call, "newline", 5 if name in _DIRECT_OPEN else 4)
    else:
        return False
    return not isinstance(newline, ast.Constant) or newline.value != "\n"


def _legacy_p3_tamper_write(path: Path, line: str) -> bool:
    # Preserve the existing P3 CLI when its frozen negative test is in the audit list.
    return (path.parts[-len(_P3_TEST.parts):] == _P3_TEST.parts
            and line.strip() == 'bad_pilot.write_bytes((json.dumps(pilot) + "\\n").encode())')


def _random_has_seed(call: ast.Call, name: str) -> bool:
    if name not in ("random.Random", "random.seed", "numpy.random.seed", "numpy.random.RandomState",
                    "numpy.random.default_rng"):
        return False
    seed = _argument(call, "x" if name == "random.Random" else "a" if name == "random.seed" else "seed", 0)
    return seed is not None and not isinstance(seed, ast.Starred) and not (
        isinstance(seed, ast.Constant) and seed.value is None
    )


def _audit_python(raw: str, text: str, is_test: bool) -> list[str]:
    try:
        tree = ast.parse(text, filename=raw)
    except SyntaxError as exc:
        return [f"[SYNTAX] {raw}:{exc.lineno}: {exc.msg}"]
    names = _import_names(tree)
    assigned = _assigned_values(tree)
    findings = []
    lines = text.splitlines()
    for node in ast.walk(tree):
        if isinstance(node, (ast.Attribute, ast.Name)) and _qualified_name(node, names) == "numpy.float32":
            findings.append(f"[FLOAT32] {raw}:{node.lineno}: use Float64 instead of numpy.float32")
        if isinstance(node, ast.Compare):
            operands = [node.left, *node.comparators]
            for left, op, right in zip(operands[:-1], node.ops, operands[1:], strict=True):
                if (isinstance(op, (ast.Eq, ast.NotEq, ast.Is, ast.IsNot))
                        and any(_qualified_name(value, names) == "numpy.nan" for value in (left, right))):
                    findings.append(f"[NAN] {raw}:{node.lineno}: test for NaN with numpy.isnan")
                    break
        if not isinstance(node, ast.Call):
            continue
        name = _qualified_name(node.func, names)
        dtype_position = 0 if name == "numpy.dtype" or name.endswith(".astype") else None
        dtype = _argument(node, "dtype", dtype_position)
        if isinstance(dtype, ast.Constant) and dtype.value == "float32":
            findings.append(f"[FLOAT32] {raw}:{node.lineno}: use a Float64 dtype")
        if not is_test and name.startswith(("random.", "numpy.random.")) and not _random_has_seed(node, name):
            findings.append(f"[RNG] {raw}:{node.lineno}: {name} requires a locally seeded generator")
        if _text_write_needs_lf(node, name, names, assigned):
            findings.append(f'[LF WRITE] {raw}:{node.lineno}: text writes require newline="\\n"')
        if name in ("json.dump", "json.dumps"):
            setting = _argument(node, "allow_nan")
            if not isinstance(setting, ast.Constant) or setting.value is not False:
                message = f"{raw}:{node.lineno}: {name} requires allow_nan=False"
                if _legacy_p3_tamper_write(Path(raw), lines[node.lineno - 1]):
                    print(f"[LEGACY JSON WRITE] {message} (frozen P3 tamper test)", flush=True)
                else:
                    findings.append(f"[JSON WRITE] {message}")
    return findings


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
                findings.append(f"[SECRET] {raw}:{lineno} reads .env")
            if _RE_LIVE_PROBE.search(line):
                findings.append(f"[LIVE] {raw}:{lineno} references the live feed probe")
            if not is_test and _RE_DUCKDB_RW.search(line):
                findings.append(f"[DUCKDB] {raw}:{lineno} requests a writable DuckDB connection")
            if not is_test and _RE_HOLDOUT_DATE.search(line) and not _RE_BARRIER_CONST.search(line):
                findings.append(
                    f"[HOLDOUT] {raw}:{lineno} literal date inside sealed holdout window: {stripped[:100]}"
                )
        if path.suffix == ".py":
            findings.extend(_audit_python(raw, text, is_test))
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
    if _check_lf([fixture_path]):
        return 1
    h1 = _sha256(fixture_path)
    rc = _run([sys.executable, ref_script], label="REFERENCE GENERATOR (RUN 2 REPRO CHECK)")
    if rc != 0:
        return rc
    if _check_lf([fixture_path]):
        return 1
    h2 = _sha256(fixture_path)
    if h1 != h2:
        print(f"FAIL: fixture non-deterministic: {h1} != {h2}", flush=True)
        return 1
    print(f"PASS: fixture byte-for-byte reproducible (sha256={h1})", flush=True)
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Offline QOT v2 piece verifier.")
    parser.add_argument("--audit-files", nargs="+", default=[], help="Files to statically scan.")
    parser.add_argument("--allowed-files", nargs="+", default=[], help="Exact paths Git may report as changed.")
    parser.add_argument("--json-artifacts", nargs="+", default=[], help="Strict LF JSON or JSONL files to validate.")
    parser.add_argument("--frozen-sha256", action="append", default=[], metavar="PATH=SHA256",
                        help="Exact frozen file hash (repeatable).")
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

    if not any([args.audit_files, args.allowed_files, args.json_artifacts, args.frozen_sha256, args.ref_script,
                args.fixture, args.piece_tests, args.regression, args.ts_tests, args.verify_all]):
        parser.print_help()
        return 2

    lf_paths = [Path(raw) for raw in args.audit_files]
    if args.ref_script:
        lf_paths.append(Path(args.ref_script))
    if args.fixture and (not args.ref_script or Path(args.fixture).exists()):
        lf_paths.append(Path(args.fixture))
    for raw in args.piece_tests:
        path = Path(raw.split("::", 1)[0])
        lf_paths.extend(sorted(path.rglob("*.py")) if path.is_dir() else [path])
    if _check_lf(lf_paths):
        return 1
    if args.allowed_files and _check_allowed(args.allowed_files):
        return 1
    if args.frozen_sha256 and _check_frozen(args.frozen_sha256):
        return 1
    if args.audit_files and _audit_files(args.audit_files) != 0:
        return 1
    if args.ref_script and _check_reference(args.ref_script, args.fixture) != 0:
        return 1
    runs_tests = any([args.piece_tests, args.regression, args.ts_tests, args.verify_all])
    if args.json_artifacts and _check_json_artifacts(args.json_artifacts, existing_only=runs_tests):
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
    if runs_tests:
        if args.fixture:
            lf_paths.append(Path(args.fixture))
        if _check_lf(lf_paths):
            return 1
        if args.json_artifacts and _check_json_artifacts(args.json_artifacts):
            return 1
    if args.ref_script or runs_tests:
        if args.allowed_files and _check_allowed(args.allowed_files):
            return 1
        if args.frozen_sha256 and _check_frozen(args.frozen_sha256):
            return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
