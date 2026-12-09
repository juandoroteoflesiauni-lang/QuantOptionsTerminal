"""Tests for the PIT-locked read-only DuckDB CLI & MCP server (tools/qot_pit_query.py)."""

from __future__ import annotations

from datetime import date
import importlib.util
import json
from pathlib import Path
import subprocess
import sys

import duckdb
import pytest


REPO_ROOT = Path(__file__).resolve().parents[3]
TOOL_PATH = REPO_ROOT / "tools/qot_pit_query.py"
_SPEC = importlib.util.spec_from_file_location("qot_pit_query", TOOL_PATH)
assert _SPEC and _SPEC.loader
qot_pit_query = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(qot_pit_query)


@pytest.fixture()
def synthetic_daily_catalog(tmp_path: Path) -> Path:
    db_path = tmp_path / "synthetic_daily.duckdb"
    con = duckdb.connect(str(db_path))
    con.execute(
        """
        CREATE TABLE ohlcv (
            symbol VARCHAR,
            trade_date DATE,
            source_trade_date DATE,
            available_trade_date DATE,
            effective_trade_date DATE,
            time BIGINT,
            close DOUBLE
        );
        INSERT INTO ohlcv VALUES
            ('SPY',  DATE '2022-01-13', DATE '2022-01-13', DATE '2022-01-13', DATE '2022-01-14', 1642084200, 464.5),
            ('SPY',  DATE '2026-05-27', DATE '2026-05-27', DATE '2026-05-27', NULL,              1779888600, 590.0),
            ('SPY',  DATE '2026-05-28', DATE '2026-05-28', DATE '2026-05-28', DATE '2026-05-29', 1779975000, 999.0),
            ('META', DATE '2022-06-08', DATE '2022-06-08', DATE '2022-06-08', DATE '2022-06-09', 1654695000, 195.0),
            ('META', DATE '2022-06-09', DATE '2022-06-09', DATE '2022-06-09', DATE '2022-06-10', 1654781400, 184.0);
        CREATE TABLE orats_cores (
            symbol VARCHAR,
            trade_date DATE,
            source_trade_date DATE,
            available_trade_date DATE,
            effective_trade_date DATE,
            or_iv_xern_20d_dec DOUBLE,
            next_ern VARCHAR
        );
        INSERT INTO orats_cores VALUES
            ('SPY', DATE '2026-05-26', DATE '2026-05-26', DATE '2026-05-27', DATE '2026-05-27', 0.16, '2026-07-20'),
            ('SPY', DATE '2026-05-27', DATE '2026-05-27', DATE '2026-05-28', DATE '2026-05-28', 0.99, '2026-07-20'),
            ('SPY', DATE '2026-05-27', DATE '2026-05-27', DATE '2026-05-27', DATE '2026-05-27', 0.88, '2026-07-20');
        """
    )
    con.close()
    return db_path


def test_holdout_cutoff_rejected_and_rows_completely_invisible(synthetic_daily_catalog: Path) -> None:
    with pytest.raises(qot_pit_query.HoldoutBarrierBreachError):
        qot_pit_query.run_pit_query("daily", "SELECT 1", catalog_path=synthetic_daily_catalog, cutoff_date="2026-05-28")

    # Even explicit queries targeting holdout dates return zero rows and max <= 2026-05-27.
    res = qot_pit_query.run_pit_query(
        "daily",
        "SELECT MAX(trade_date) AS max_d, COUNT(*) FILTER (WHERE trade_date > DATE '2026-05-27') AS n_holdout FROM ohlcv",
        catalog_path=synthetic_daily_catalog,
    )
    assert res["holdout_access"] is False
    assert res["rows"] == [["2026-05-27", 0]]

    # Pilot mode restricts to <= 2022-01-13.
    pilot = qot_pit_query.run_pit_query(
        "daily",
        "SELECT COUNT(*), MAX(trade_date) FROM ohlcv",
        catalog_path=synthetic_daily_catalog,
        cutoff_date="pilot",
    )
    assert pilot["cutoff_date"] == "2022-01-13"
    assert pilot["rows"] == [[1, "2022-01-13"]]


def test_meta_quarantine_and_orats_t_lag1_enforced(synthetic_daily_catalog: Path) -> None:
    meta = qot_pit_query.run_pit_query(
        "daily",
        "SELECT trade_date FROM ohlcv WHERE symbol = 'META' ORDER BY trade_date",
        catalog_path=synthetic_daily_catalog,
    )
    assert meta["rows"] == [["2022-06-09"]]

    # ORATS excludes effective_trade_date > 2026-05-27 AND enforces source_trade_date < effective_trade_date,
    # while still allowing future scheduled earnings strings in next_ern.
    orats = qot_pit_query.run_pit_query(
        "daily",
        "SELECT source_trade_date, effective_trade_date, or_iv_xern_20d_dec, next_ern FROM orats_cores",
        catalog_path=synthetic_daily_catalog,
    )
    assert orats["rows"] == [["2026-05-26", "2026-05-27", 0.16, "2026-07-20"]]


@pytest.mark.parametrize(
    "bad_sql",
    [
        "DROP TABLE ohlcv",
        "INSERT INTO ohlcv VALUES ('X', DATE '2022-01-01', DATE '2022-01-01', DATE '2022-01-01', DATE '2022-01-02', 1, 1.0)",
        "SELECT * FROM read_parquet('foo.parquet')",
        "SELECT * FROM glob('*')",
        "SELECT * FROM duckdb_databases()",
        "SELECT * FROM information_schema.tables",
        "ATTACH 'other.db' AS x",
        "SELECT 1; SELECT 2",
        "COPY (SELECT 1) TO 'out.csv'",
    ],
)
def test_readonly_and_sandbox_rejects_escape_attempts(synthetic_daily_catalog: Path, bad_sql: str) -> None:
    with pytest.raises((ValueError, qot_pit_query.HoldoutBarrierBreachError)):
        qot_pit_query.run_pit_query("daily", bad_sql, catalog_path=synthetic_daily_catalog)


def test_post_query_scanner_blocks_synthetic_future_literal(synthetic_daily_catalog: Path) -> None:
    with pytest.raises(qot_pit_query.HoldoutBarrierBreachError):
        qot_pit_query.run_pit_query(
            "daily",
            "SELECT DATE '2026-05-28' AS trade_date",
            catalog_path=synthetic_daily_catalog,
        )


def test_mcp_stdio_protocol_roundtrip(synthetic_daily_catalog: Path) -> None:
    env = {
        "PATH": "",
        "SYSTEMROOT": "",
        "V2_1_DAILY_CATALOG": str(synthetic_daily_catalog),
    }
    import os

    full_env = {**os.environ, **env, "PATH": os.environ.get("PATH", ""), "SYSTEMROOT": os.environ.get("SYSTEMROOT", "")}
    messages = [
        {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-03-26"}},
        {"jsonrpc": "2.0", "method": "notifications/initialized"},
        {"jsonrpc": "2.0", "id": 2, "method": "tools/list"},
        {"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "pit_list_tables", "arguments": {"catalog": "daily"}}},
        {
            "jsonrpc": "2.0",
            "id": 4,
            "method": "tools/call",
            "params": {
                "name": "pit_query",
                "arguments": {"catalog": "daily", "sql": "SELECT COUNT(*), MAX(trade_date) FROM ohlcv"},
            },
        },
        {
            "jsonrpc": "2.0",
            "id": 5,
            "method": "tools/call",
            "params": {
                "name": "pit_query",
                "arguments": {"catalog": "daily", "sql": "SELECT 1", "cutoff_date": "2026-05-28"},
            },
        },
    ]
    wire = "\n".join(json.dumps(m) for m in messages) + "\n"
    proc = subprocess.run(
        [sys.executable, str(TOOL_PATH), "--mcp"],
        input=wire,
        text=True,
        capture_output=True,
        env=full_env,
        timeout=20,
        check=True,
    )
    responses = [json.loads(line) for line in proc.stdout.splitlines() if line.strip()]
    assert [r["id"] for r in responses] == [1, 2, 3, 4, 5]
    assert responses[0]["result"]["serverInfo"]["name"] == "qot-pit-duckdb"
    tool_names = [t["name"] for t in responses[1]["result"]["tools"]]
    assert tool_names == ["pit_list_tables", "pit_describe_table", "pit_query"]

    list_payload = json.loads(responses[2]["result"]["content"][0]["text"])
    assert list_payload["holdout_access"] is False
    assert {t["name"] for t in list_payload["tables"]} == {"ohlcv", "orats_cores"}

    query_payload = json.loads(responses[3]["result"]["content"][0]["text"])
    assert responses[3]["result"]["isError"] is False
    assert query_payload["rows"] == [[3, "2026-05-27"]]

    breach_payload = json.loads(responses[4]["result"]["content"][0]["text"])
    assert responses[4]["result"]["isError"] is True
    assert breach_payload["error"] == "HoldoutBarrierBreachError"


def test_real_catalogs_pit_locked_smoke() -> None:
    daily_path = qot_pit_query.DEFAULT_CATALOGS["daily"]
    intraday_path = qot_pit_query.DEFAULT_CATALOGS["intraday"]
    if not (daily_path.is_file() and intraday_path.is_file()):
        pytest.skip("Real PIT DuckDB catalogs not present")
    d_res = qot_pit_query.run_pit_query(
        "daily",
        "SELECT MAX(trade_date), COUNT(*) FILTER (WHERE symbol='META' AND trade_date < DATE '2022-06-09') FROM ohlcv",
    )
    assert date.fromisoformat(d_res["rows"][0][0]) <= qot_pit_query.MAX_TRADE_DATE
    assert d_res["rows"][0][1] == 0

    i_res = qot_pit_query.run_pit_query(
        "intraday",
        "SELECT MAX(trade_date), MAX(effective_at_utc_s) FROM daily_rv_intraday",
    )
    assert date.fromisoformat(i_res["rows"][0][0]) <= qot_pit_query.MAX_TRADE_DATE
    assert i_res["rows"][0][1] <= qot_pit_query.MAX_UTC_S
