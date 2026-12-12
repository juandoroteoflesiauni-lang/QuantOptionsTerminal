"""Offline CLI coverage for the verifier, including the original P3 flags."""

import hashlib
import importlib.util
from pathlib import Path
import shutil
import subprocess

import pytest


ROOT = Path(__file__).resolve().parents[2]
VERIFIER = ROOT / ".agents/skills/qot-codex-executor/scripts/verify_v2_piece.py"
SPEC = importlib.util.spec_from_file_location("verify_v2_piece", VERIFIER)
assert SPEC is not None and SPEC.loader is not None
verify = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(verify)


@pytest.mark.parametrize("flag", ["--audit-files", "--fixture", "--ref-script", "--piece-tests"])
def test_cli_rejects_crlf_before_running_any_children(tmp_path, monkeypatch, capsys, flag):
    path = tmp_path / "test_sample.py"
    path.write_bytes(b"# CRLF\r\n")
    monkeypatch.setattr(verify, "_run", lambda *args, **kwargs: pytest.fail("Unexpected subprocess"))
    assert verify.main([flag, str(path)]) == 1
    assert "[LF]" in capsys.readouterr().out


def test_lf_check_finds_nested_tests_and_pytest_node_ids(tmp_path, monkeypatch, capsys):
    folder = tmp_path / "tests" / "nested"
    folder.mkdir(parents=True)
    path = folder / "test_numbers.py"
    path.write_bytes(b"# CRLF\r\n")
    monkeypatch.setattr(verify, "_run", lambda *args, **kwargs: pytest.fail("Unexpected subprocess"))
    for value in (str(tmp_path / "tests"), f"{path}::test_numbers"):
        assert verify.main(["--piece-tests", value]) == 1
        assert "test_numbers.py" in capsys.readouterr().out


def test_missing_fixture_can_be_generated_but_new_crlf_is_rejected(tmp_path, capsys):
    script = tmp_path / "ref.py"
    fixture = script.with_suffix(".json")
    script.write_text("from pathlib import Path\nPath(__file__).with_suffix('.json').write_bytes(b'{}\\r\\n')\n",
                      encoding="utf-8", newline="\n")
    assert verify.main(["--ref-script", str(script), "--fixture", str(fixture)]) == 1
    assert "[LF]" in capsys.readouterr().out


def test_allowed_files_requires_exact_paths_including_untracked_and_staged(tmp_path, monkeypatch, capsys):
    monkeypatch.chdir(tmp_path)
    subprocess.run(["git", "init", "-q"], check=True)
    (tmp_path / "a b.py").write_bytes(b"\n")
    subprocess.run(["git", "add", "--", "a b.py"], check=True)
    (tmp_path / "new").mkdir()
    (tmp_path / "new" / "noté.json").write_bytes(b"{}\n")
    assert verify.main(["--allowed-files", "a b.py", "new"]) == 1
    assert "new/noté.json" in capsys.readouterr().out
    assert verify.main(["--allowed-files", "a b.py", "new/noté.json"]) == 0


def test_allowed_files_requires_both_ends_of_renames_and_copies(tmp_path, monkeypatch, capsys):
    monkeypatch.chdir(tmp_path)

    def git(command):
        if command[1] == "rev-parse":
            return str(tmp_path).encode() + b"\n"
        assert command[2:] == ["--porcelain=v1", "-z", "--untracked-files=all"]
        return b"R  new/a.py\0old/a.py\0C  new/b.py\0old/b.py\0"

    monkeypatch.setattr(verify.subprocess, "check_output", git)
    assert verify.main(["--allowed-files", "new/a.py", "new/b.py"]) == 1
    assert "old/a.py" in (output := capsys.readouterr().out) and "old/b.py" in output
    assert verify.main(["--allowed-files", "new/a.py", "new/b.py", "old/a.py", "old/b.py"]) == 0


def test_allowed_files_are_rechecked_after_running_children(tmp_path, monkeypatch, capsys):
    monkeypatch.chdir(tmp_path)
    subprocess.run(["git", "init", "-q"], check=True)
    path = tmp_path / "ref.py"
    path.write_bytes(b"from pathlib import Path\nPath('unexpected.txt').touch()\n")
    assert verify.main(["--ref-script", "ref.py", "--allowed-files", "ref.py"]) == 1
    assert "unexpected.txt" in capsys.readouterr().out


@pytest.mark.parametrize(("value", "reason"), [
    (b'{"value": NaN}\n', "non-JSON numeric constant NaN"),
    (b'{"value": Infinity}\n', "non-JSON numeric constant Infinity"),
    (b'{"value": -Infinity}\n', "non-JSON numeric constant -Infinity"),
    (b'{"value": 1e999}\n', "non-finite JSON number"),
    (b'{"holdout_access": 0}\n', "holdout_access must be false"),
    (b'{"holdout_access": "false"}\n', "holdout_access must be false"),
    (b'[{"nested": {"holdout_access": true}}]\n', "holdout_access must be false"),
    (b'{"max_pit_date": "2026-05-28"}\n', "max_pit_date"),
    (b'{"max_pit_date": "20260527"}\n', "max_pit_date"),
    (b'{"max_pit_date": null}\n', "max_pit_date"),
    (b'{"holdout_access": true, "holdout_access": false}\n', "duplicate JSON key"),
    (b'{}\r\n', "[LF]"),
    (b'{}\r', "[LF]"),
    (b'{} {}\n', "Extra data"),
])
def test_json_artifacts_reject_invalid_values(tmp_path, capsys, value, reason):
    path = tmp_path / "bad.json"
    path.write_bytes(value)
    assert verify.main(["--json-artifacts", str(path)]) == 1
    assert reason in capsys.readouterr().out


def test_jsonl_checks_each_record_and_uses_lf_delimiters(tmp_path, capsys):
    json_path, jsonl_path = tmp_path / "report.json", tmp_path / "events.jsonl"
    json_path.write_bytes(b'{"holdout_access": false, "summary": {"max_pit_date": "2026-05-27"}}\n')
    jsonl_path.write_bytes(b'{"max_pit_date": "2026-05-26"}\n{"note": "A\xe2\x80\xa8B", "p": null}\n')
    assert verify.main(["--json-artifacts", str(json_path), str(jsonl_path)]) == 0
    jsonl_path.write_bytes(b'{}\n{"holdout_access": true}\n')
    assert verify.main(["--json-artifacts", str(jsonl_path)]) == 1
    assert "events.jsonl:2" in capsys.readouterr().out


@pytest.mark.parametrize("initial", [None, b'{"holdout_access": false}\n'])
@pytest.mark.parametrize("produced", [b'{}\n', b'{"holdout_access": true}\n', b'{}\r\n'])
def test_json_artifacts_are_checked_after_tests_create_or_replace_them(tmp_path, monkeypatch, initial, produced):
    report, test = tmp_path / "report.json", tmp_path / "test_sample.py"
    test.write_bytes(b"# sample test\n")
    if initial is not None:
        report.write_bytes(initial)

    def run(*args, **kwargs):
        report.write_bytes(produced)
        return 0

    monkeypatch.setattr(verify, "_run", run)
    expected = 0 if produced == b"{}\n" else 1
    assert verify.main(["--json-artifacts", str(report), "--piece-tests", str(test)]) == expected


def test_test_paths_are_checked_again_after_tests_modify_them(tmp_path, monkeypatch):
    test = tmp_path / "test_sample.py"
    test.write_bytes(b"# sample test\n")

    def run(*args, **kwargs):
        test.write_bytes(b"# CRLF\r\n")
        return 0

    monkeypatch.setattr(verify, "_run", run)
    assert verify.main(["--piece-tests", str(test)]) == 1


def test_frozen_hashes_use_raw_bytes_and_repeatable_flags(tmp_path, capsys):
    first, second = tmp_path / "one=ledger.jsonl", tmp_path / "two.jsonl"
    first.write_bytes(b'{}\n')
    second.write_bytes(b'{"id": 2}\n')
    entries = []
    for path in (first, second):
        entries.extend(["--frozen-sha256", f"{path}={hashlib.sha256(path.read_bytes()).hexdigest().upper()}"])
    assert verify.main(entries) == 0
    second.write_bytes(second.read_bytes().replace(b"\n", b"\r\n"))
    assert verify.main(entries) == 1
    assert "SHA-256 mismatch" in capsys.readouterr().out
    assert verify.main(["--frozen-sha256", str(first)]) == 1
    assert "Expected path=sha256" in capsys.readouterr().out


def test_frozen_files_are_rechecked_after_running_children(tmp_path, monkeypatch, capsys):
    monkeypatch.chdir(tmp_path)
    ledger = tmp_path / "ledger.jsonl"
    ledger.write_bytes(b"{}\n")
    frozen = hashlib.sha256(ledger.read_bytes()).hexdigest()
    (tmp_path / "ref.py").write_bytes(b"from pathlib import Path\nPath('ledger.jsonl').write_bytes(b'changed')\n")
    assert verify.main(["--ref-script", "ref.py", "--frozen-sha256", f"{ledger}={frozen}"]) == 1
    assert "SHA-256 mismatch" in capsys.readouterr().out


def test_ast_audits_float_nan_random_and_text_writes(tmp_path, capsys):
    path = tmp_path / "module.py"
    path.write_text(
        "import numpy as nm\n"
        "from numpy import nan as missing\n"
        "from numpy.random import default_rng as make_rng\n"
        "from json import dumps as encode\n"
        "from random import uniform\n"
        "a = nm.array([1], dtype=\"float32\")\n"
        "b = nm.float32(0)\n"
        "a == nm.nan\n"
        "missing != a\n"
        "0 < b is missing\n"
        "make_rng(None)\n"
        "nm.random.RandomState()\n"
        "uniform(0, 1)\n"
        "path.write_text('record')\n"
        "with path.open('x', encoding='utf-8') as handle:\n"
        "    handle.write(encode(1))\n"
        "with open(path, 'a+', encoding='utf-8') as handle:\n"
        "    handle.write('text')\n",
        encoding="utf-8", newline="\n",
    )
    assert verify.main(["--audit-files", str(path)]) == 1
    output = capsys.readouterr().out
    for category, count in [("FLOAT32", 2), ("NAN", 3), ("RNG", 3), ("LF WRITE", 3), ("JSON WRITE", 1)]:
        assert output.count(f"[{category}]") == count


def test_ast_checks_lf_in_text_wrappers_and_open_with_static_mode(tmp_path, capsys):
    path = tmp_path / "module.py"
    path.write_text(
        "from io import TextIOWrapper\n"
        "mode = 'w'\n"
        "with open(path, mode) as handle:\n"
        "    handle.write('record')\n"
        "append_mode: str = 'a'\n"
        "path.open(append_mode)\n"
        "TextIOWrapper(path.open('wb'))\n"
        "TextIOWrapper(path.open('wb'), newline='\\n')\n"
        "TextIOWrapper(path.open('rb'))\n"
        "read_stream = path.open('rb')\n"
        "TextIOWrapper(read_stream)\n",
        encoding="utf-8", newline="\n",
    )
    assert verify.main(["--audit-files", str(path)]) == 1
    assert capsys.readouterr().out.count("[LF WRITE]") == 3


def test_ast_accepts_seeded_generators_lf_writes_and_test_rng(tmp_path, capsys):
    good = tmp_path / "module.py"
    good.write_text(
        "import numpy as np\nimport random\nimport json\n"
        "np.random.default_rng(seed=0).normal()\n"
        "np.random.RandomState(42).normal()\n"
        "random.Random(42).uniform(0, 1)\n"
        "np.isnan(value)\n"
        "path.write_text(json.dumps(1, allow_nan=False), encoding='utf-8', newline='\\n')\n"
        "with path.open('x', encoding='utf-8', newline='\\n') as handle:\n"
        "    json.dump(1, handle, allow_nan=False)\n"
        "with open(path, 'wb') as handle:\n"
        "    handle.write(b'1')\n"
        "np.dtype('float64')\n"
        "a = 'np.float32'\n"
        "# b == np.nan\n",
        encoding="utf-8", newline="\n",
    )
    test = tmp_path / "test_rng.py"
    test.write_bytes(b"import numpy as np\nnp.random.random()\n")
    assert verify.main(["--audit-files", str(good), str(test)]) == 0
    assert "0 findings" in capsys.readouterr().out


def test_ast_preserves_prior_pit_and_secret_audits(tmp_path, capsys):
    path = tmp_path / "bad.py"
    path.write_bytes(
        b"dotenv = open('." b"env')\nduckdb.connect(name, read_only=False)\n"
        b"end = '2026-05-28'\nHOLDOUT_START = '2026-05-28'\n"
        b"name = 'liveFeed" b"DiagnosticProbe'\n"
    )
    assert verify.main(["--audit-files", str(path)]) == 1
    output = capsys.readouterr().out
    for category in ("SECRET", "LIVE", "DUCKDB", "HOLDOUT"):
        assert output.count(f"[{category}]") == 1


def test_p3_cli_unchanged_with_real_ref_isolated_from_frozen_fixture(tmp_path, capsys):
    script_name = "tools/v2_2_oos_validation_ref.py"
    fixture_name = "fixtures/v2_2_oos_validation_reference.json"
    source = tmp_path / script_name
    source.parent.mkdir()
    (tmp_path / "fixtures").mkdir()
    shutil.copyfile(ROOT / script_name, source)
    fixture = tmp_path / fixture_name
    frozen = (ROOT / fixture_name).read_bytes()
    fixture.write_bytes(frozen)
    p3 = ROOT / "research/volatility_vrp"
    experiment = p3 / "src/volatility_vrp/v2_2/orats_oos_validation.py"
    piece_test = p3 / "tests/v2_2/test_orats_oos_validation.py"
    assert verify.main(["--ref-script", str(source), "--fixture", str(fixture),
                        "--audit-files", str(source), str(experiment), str(piece_test)]) == 0
    assert fixture.read_bytes() == frozen
    output = capsys.readouterr().out
    assert "REFERENCE GENERATOR (RUN 2 REPRO CHECK)" in output
    assert "byte-for-byte reproducible" in output
    assert "[LEGACY JSON WRITE]" in output


def test_regression_dispatch_preserves_the_seven_legacy_deselects(monkeypatch, capsys):
    assert verify.main(["--print-deselect"]) == 0
    assert capsys.readouterr().out.splitlines() == list(verify.LEGACY_HOLDOUT_DESELECT)
    deselect = [item for name in verify.LEGACY_HOLDOUT_DESELECT for item in ("--deselect", name)]
    calls = []

    def collect(command, **kwargs):
        assert command[-16:] == deselect + ["--collect-only", "-q"]
        assert "--import-mode=importlib" in command
        assert kwargs == {"capture_output": True, "text": True}
        return subprocess.CompletedProcess(command, 0, "234/241 tests collected (7 deselected)", "")

    monkeypatch.setattr(verify.subprocess, "run", collect)
    monkeypatch.setattr(verify, "_run", lambda cmd, **kwargs: calls.append(cmd) or 0)
    assert verify.main(["--regression"]) == 0
    assert calls[0][-15:] == deselect + ["-q"]
    monkeypatch.setattr(verify.subprocess, "run", lambda *args, **kwargs: subprocess.CompletedProcess(
        args[0], 0, "235/241 tests collected (6 deselected)", "",
    ))
    assert verify.main(["--regression"]) == 1
    assert len(calls) == 1
