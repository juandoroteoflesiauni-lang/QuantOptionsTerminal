#!/usr/bin/env python3
"""Read-only PIT-locked DuckDB CLI and stdio MCP server for QuantOptionsTerminal.

Enforces the sealed holdout barrier (<= 2026-05-27 / <= 1779912000 UTC) at the
database view layer inside an isolated in-memory DuckDB session with
``enable_external_access = false``, strict read-only SQL validation, mandatory
META quarantine, and post-query result scanning.

Usage (CLI):
    python tools/qot_pit_query.py tables --catalog daily
    python tools/qot_pit_query.py describe --catalog daily --table orats_cores
    python tools/qot_pit_query.py query --catalog daily --cutoff 2022-01-13 --sql "SELECT ..."

Usage (MCP stdio server):
    python tools/qot_pit_query.py --mcp
"""

from __future__ import annotations

import argparse
from datetime import date, datetime, timezone
import json
import math
import os
from pathlib import Path
import re
import secrets
import sys
from typing import Any

import duckdb


MAX_TRADE_DATE = date(2026, 5, 27)
MAX_UTC_S = 1779912000
PILOT_END_DATE = date(2022, 1, 13)
META_QUARANTINE_DATE = date(2022, 6, 9)
DEFAULT_LIMIT = 100
MAX_LIMIT = 2000
REPO_ROOT = Path(__file__).resolve().parents[1]
DEFAULT_CATALOGS = {
    "daily": REPO_ROOT / "research/options_pit_pipeline/out/pit_catalog.duckdb",
    "intraday": REPO_ROOT / "research/options_pit_pipeline/out/intraday_flow/pit_intraday_flow_catalog.duckdb",
}
ENV_CATALOGS = {
    "daily": "V2_1_DAILY_CATALOG",
    "intraday": "V2_1_INTRADAY_CATALOG",
}
_FORBIDDEN_SQL_RE = re.compile(
    r"\b("
    r"insert|update|delete|merge|replace|drop|create|alter|truncate|"
    r"attach|detach|copy|export|import|pragma|call|set|reset|load|install|"
    r"checkpoint|vacuum|begin|commit|rollback|transaction|prepare|execute|"
    r"read_parquet|read_csv|read_csv_auto|read_json|read_json_auto|read_text|"
    r"read_blob|parquet_scan|csv_scan|json_scan|glob|sqlite_scan|postgres_scan|"
    r"duckdb_databases|duckdb_tables|duckdb_views|duckdb_columns|duckdb_settings|"
    r"duckdb_functions|duckdb_secrets|information_schema|pg_catalog|system|temp"
    r")\b",
    re.IGNORECASE,
)
_STRING_LITERAL_RE = re.compile(r"'(?:''|[^'])*'|\"(?:\"\"|[^\"])*\"")
_BLOCK_COMMENT_RE = re.compile(r"/\*.*?\*/", re.DOTALL)
_LINE_COMMENT_RE = re.compile(r"--[^\r\n]*")
_VALID_IDENT_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
_EXEMPT_DATE_SUBSTRINGS = ("expir", "next_ern", "last_ern")


class HoldoutBarrierBreachError(RuntimeError):
    """Raised whenever a cutoff, query, or returned row breaches the PIT barrier."""


def parse_cutoff_date(value: str | date | None) -> tuple[date, int]:
    """Validate and convert an ISO cutoff date into (date, max_utc_s) <= sealed barrier."""
    if value is None:
        cutoff = MAX_TRADE_DATE
    elif isinstance(value, date) and not isinstance(value, datetime):
        cutoff = value
    elif isinstance(value, str):
        text = value.strip()
        if text.lower() == "pilot":
            cutoff = PILOT_END_DATE
        elif text.lower() == "oos":
            cutoff = MAX_TRADE_DATE
        else:
            cutoff = date.fromisoformat(text)
    else:
        raise ValueError("cutoff_date must be an ISO YYYY-MM-DD date string, 'pilot', or 'oos'")
    if cutoff > MAX_TRADE_DATE:
        raise HoldoutBarrierBreachError(
            f"Requested cutoff {cutoff.isoformat()} exceeds sealed PIT barrier {MAX_TRADE_DATE.isoformat()}"
        )
    end_of_day = int(datetime(cutoff.year, cutoff.month, cutoff.day, 23, 59, 59, tzinfo=timezone.utc).timestamp())
    return cutoff, min(MAX_UTC_S, end_of_day)


def resolve_catalog_path(catalog: str) -> Path:
    if catalog not in DEFAULT_CATALOGS:
        raise ValueError(f"Unknown catalog {catalog!r}; expected one of {sorted(DEFAULT_CATALOGS)}")
    override = os.environ.get(ENV_CATALOGS[catalog])
    candidate = Path(override) if override else DEFAULT_CATALOGS[catalog]
    resolved = candidate.resolve()
    if not resolved.is_file():
        raise FileNotFoundError(f"PIT catalog {catalog!r} not found at {resolved}")
    return resolved


def _strip_comments_and_strings(sql: str) -> str:
    without_block = _BLOCK_COMMENT_RE.sub(" ", sql)
    without_line = _LINE_COMMENT_RE.sub(" ", without_block)
    return _STRING_LITERAL_RE.sub(" '' ", without_line)


def validate_readonly_sql(sql: str, raw_alias: str) -> str:
    """Allow strictly one read-only SELECT or WITH query with zero raw-catalog escapes."""
    if not isinstance(sql, str) or not sql.strip():
        raise ValueError("SQL query must be a non-empty string")
    stripped = sql.strip()
    if stripped.endswith(";"):
        stripped = stripped[:-1].strip()
    if not stripped:
        raise ValueError("SQL query must be a non-empty string")
    cleaned = _strip_comments_and_strings(stripped)
    if ";" in cleaned:
        raise ValueError("Multiple SQL statements are forbidden")
    tokens = cleaned.strip().split()
    if not tokens or tokens[0].upper() not in {"SELECT", "WITH"}:
        raise ValueError("Only read-only SELECT / WITH queries are permitted")
    if raw_alias.lower() in stripped.lower() or "_qot_raw_" in stripped.lower():
        raise HoldoutBarrierBreachError("Direct reference to internal raw catalog alias is forbidden")
    match = _FORBIDDEN_SQL_RE.search(cleaned)
    if match:
        raise ValueError(f"Forbidden SQL keyword or function: {match.group(1)}")
    return stripped


def _is_checked_date_column(name: str, dtype: str) -> bool:
    low = name.lower()
    if any(token in low for token in _EXEMPT_DATE_SUBSTRINGS):
        return False
    return dtype == "DATE"


def _is_checked_utc_column(name: str, dtype: str) -> bool:
    low = name.lower()
    return dtype in {"BIGINT", "INTEGER", "HUGEINT", "UBIGINT"} and (low == "time" or low.endswith("_utc_s"))


def _view_predicates(table: str, schema: list[tuple[str, str]], cutoff: date, cutoff_utc_s: int,
                     enforce_meta_quarantine: bool) -> list[str]:
    col_map = {name: dtype for name, dtype in schema}
    cutoff_sql = cutoff.isoformat()
    max_sql = MAX_TRADE_DATE.isoformat()
    cutoff_ts = f"{cutoff_sql} 23:59:59+00"
    max_ts = f"{max_sql} 20:00:00+00"
    is_orats = "orats_" in table.lower()
    predicates: list[str] = []

    for col, dtype in schema:
        qcol = f'"{col}"'
        low = col.lower()
        if _is_checked_date_column(col, dtype):
            if low == "trade_date":
                predicates.append(f"{qcol} IS NOT NULL AND {qcol} <= DATE '{max_sql}' AND {qcol} <= DATE '{cutoff_sql}'")
            elif is_orats and low == "effective_trade_date":
                predicates.append(f"{qcol} IS NOT NULL AND {qcol} <= DATE '{max_sql}' AND {qcol} <= DATE '{cutoff_sql}'")
            elif not is_orats and low == "effective_trade_date":
                # Non-ORATS EOD tables (ohlcv, rth_*, daily_rv_intraday) carry NEXT_SESSION_OPEN in effective_trade_date
                # (NULL on 2026-05-27); mirror v2_1/intraday_features.py by capping strictly at MAX_TRADE_DATE.
                predicates.append(f"({qcol} IS NULL OR {qcol} <= DATE '{max_sql}')")
            else:
                predicates.append(f"({qcol} IS NULL OR ({qcol} <= DATE '{max_sql}' AND {qcol} <= DATE '{cutoff_sql}'))")
        elif dtype.startswith("TIMESTAMP"):
            predicates.append(f"({qcol} IS NULL OR ({qcol} <= TIMESTAMPTZ '{max_ts}' AND {qcol} <= TIMESTAMPTZ '{cutoff_ts}'))")
        elif _is_checked_utc_column(col, dtype):
            predicates.append(f"({qcol} IS NULL OR ({qcol} <= {MAX_UTC_S} AND {qcol} <= {cutoff_utc_s}))")

    if is_orats and "source_trade_date" in col_map and "effective_trade_date" in col_map:
        predicates.append('"source_trade_date" < "effective_trade_date"')
    if "effective_at_utc_s" in col_map and "session_close_utc_s" in col_map:
        predicates.append('("effective_at_utc_s" IS NULL OR "session_close_utc_s" IS NULL OR "effective_at_utc_s" <= "session_close_utc_s")')
    if enforce_meta_quarantine and "symbol" in col_map:
        if is_orats and "effective_trade_date" in col_map:
            predicates.append(f"NOT (\"symbol\" = 'META' AND \"effective_trade_date\" < DATE '{META_QUARANTINE_DATE.isoformat()}')")
        elif "trade_date" in col_map:
            predicates.append(f"NOT (\"symbol\" = 'META' AND \"trade_date\" < DATE '{META_QUARANTINE_DATE.isoformat()}')")
    return predicates


def _open_sandboxed_connection(
    catalog_path: Path,
    cutoff: date,
    cutoff_utc_s: int,
    *,
    enforce_meta_quarantine: bool = True,
) -> tuple[duckdb.DuckDBPyConnection, str, dict[str, str]]:
    """Attach catalog READ_ONLY under a hidden alias, create PIT-censored views, then lock external access."""
    raw_alias = f"_qot_raw_{secrets.token_hex(8)}"
    con = duckdb.connect(":memory:", config={"temp_directory": "", "threads": 2})
    escaped = str(catalog_path).replace("'", "''")
    con.execute(f"ATTACH '{escaped}' AS {raw_alias} (READ_ONLY)")
    objects = con.execute(
        "SELECT table_name, table_type FROM information_schema.tables "
        "WHERE table_catalog = ? AND table_schema = 'main' ORDER BY table_name",
        [raw_alias],
    ).fetchall()
    catalog_objects: dict[str, str] = {}
    for table_name, table_type in objects:
        if not _VALID_IDENT_RE.match(table_name):
            continue
        schema_rows = con.execute(f'DESCRIBE {raw_alias}.main."{table_name}"').fetchall()
        schema = [(row[0], row[1]) for row in schema_rows]
        preds = _view_predicates(table_name, schema, cutoff, cutoff_utc_s, enforce_meta_quarantine)
        where_clause = f" WHERE {' AND '.join(preds)}" if preds else ""
        con.execute(f'CREATE VIEW main."{table_name}" AS SELECT * FROM {raw_alias}.main."{table_name}"{where_clause}')
        catalog_objects[table_name] = table_type
    con.execute("SET enable_external_access = false")
    return con, raw_alias, catalog_objects


def _sanitize_value(value: Any) -> Any:
    if value is None or isinstance(value, (bool, str, int)):
        return value
    if isinstance(value, float):
        return value if math.isfinite(value) else None
    if isinstance(value, datetime):
        return value.isoformat()
    if isinstance(value, date):
        return value.isoformat()
    if hasattr(value, "item"):
        return _sanitize_value(value.item())
    return str(value)


def _scan_result_for_breaches(columns: list[str], rows: list[tuple[Any, ...]], cutoff: date, cutoff_utc_s: int) -> None:
    for col_idx, col_name in enumerate(columns):
        low = col_name.lower()
        exempt = any(token in low for token in _EXEMPT_DATE_SUBSTRINGS)
        is_utc_col = low == "time" or low.endswith("_utc_s")
        for row in rows:
            val = row[col_idx]
            if val is None:
                continue
            if isinstance(val, datetime):
                if not exempt:
                    ts = val.timestamp() if val.tzinfo is not None else val.replace(tzinfo=timezone.utc).timestamp()
                    if ts > MAX_UTC_S or ts > cutoff_utc_s:
                        raise HoldoutBarrierBreachError(
                            f"Returned timestamp {val.isoformat()} in column {col_name!r} breaches PIT cutoff"
                        )
            elif isinstance(val, date):
                if not exempt:
                    if val > MAX_TRADE_DATE:
                        raise HoldoutBarrierBreachError(
                            f"Returned date {val.isoformat()} in column {col_name!r} breaches sealed PIT barrier"
                        )
                    if low != "effective_trade_date" and val > cutoff:
                        raise HoldoutBarrierBreachError(
                            f"Returned date {val.isoformat()} in column {col_name!r} breaches PIT cutoff {cutoff.isoformat()}"
                        )
            elif is_utc_col and isinstance(val, (int, float)) and not isinstance(val, bool):
                if val > MAX_UTC_S or val > cutoff_utc_s:
                    raise HoldoutBarrierBreachError(
                        f"Returned UTC second {val} in column {col_name!r} breaches PIT cutoff {cutoff_utc_s}"
                    )


def list_tables(catalog: str, *, catalog_path: Path | None = None, cutoff_date: str | date | None = None) -> dict[str, Any]:
    cutoff, cutoff_utc_s = parse_cutoff_date(cutoff_date)
    path = catalog_path.resolve() if catalog_path is not None else resolve_catalog_path(catalog)
    con, _, objects = _open_sandboxed_connection(path, cutoff, cutoff_utc_s)
    try:
        return {
            "catalog": catalog,
            "cutoff_date": cutoff.isoformat(),
            "max_pit_date": MAX_TRADE_DATE.isoformat(),
            "holdout_access": False,
            "tables": [{"name": name, "source_type": ttype} for name, ttype in sorted(objects.items())],
        }
    finally:
        con.close()


def describe_table(
    catalog: str,
    table: str,
    *,
    catalog_path: Path | None = None,
    cutoff_date: str | date | None = None,
) -> dict[str, Any]:
    cutoff, cutoff_utc_s = parse_cutoff_date(cutoff_date)
    if not _VALID_IDENT_RE.match(table):
        raise ValueError(f"Invalid table name: {table!r}")
    path = catalog_path.resolve() if catalog_path is not None else resolve_catalog_path(catalog)
    con, _, objects = _open_sandboxed_connection(path, cutoff, cutoff_utc_s)
    try:
        if table not in objects:
            raise KeyError(f"Table {table!r} not found in catalog {catalog!r}")
        desc = con.execute(f'DESCRIBE main."{table}"').fetchall()
        row_count = int(con.execute(f'SELECT COUNT(*) FROM main."{table}"').fetchone()[0])
        return {
            "catalog": catalog,
            "table": table,
            "cutoff_date": cutoff.isoformat(),
            "max_pit_date": MAX_TRADE_DATE.isoformat(),
            "holdout_access": False,
            "pit_row_count": row_count,
            "columns": [{"name": r[0], "type": r[1], "null": r[2]} for r in desc],
        }
    finally:
        con.close()


def run_pit_query(
    catalog: str,
    sql: str,
    *,
    catalog_path: Path | None = None,
    cutoff_date: str | date | None = None,
    limit: int = DEFAULT_LIMIT,
    enforce_meta_quarantine: bool = True,
) -> dict[str, Any]:
    cutoff, cutoff_utc_s = parse_cutoff_date(cutoff_date)
    if isinstance(limit, bool) or not isinstance(limit, int) or limit < 1 or limit > MAX_LIMIT:
        raise ValueError(f"limit must be an integer in [1, {MAX_LIMIT}]")
    path = catalog_path.resolve() if catalog_path is not None else resolve_catalog_path(catalog)
    con, raw_alias, _ = _open_sandboxed_connection(
        path, cutoff, cutoff_utc_s, enforce_meta_quarantine=enforce_meta_quarantine
    )
    try:
        validated = validate_readonly_sql(sql, raw_alias)
        wrapped = f"SELECT * FROM ({validated}) AS __qot_pit_result LIMIT {limit + 1}"
        cursor = con.execute(wrapped)
        columns = [col[0] for col in (cursor.description or [])]
        fetched = cursor.fetchall()
        truncated = len(fetched) > limit
        rows = fetched[:limit]
        _scan_result_for_breaches(columns, rows, cutoff, cutoff_utc_s)
        return {
            "catalog": catalog,
            "cutoff_date": cutoff.isoformat(),
            "cutoff_utc_s": cutoff_utc_s,
            "max_pit_date": MAX_TRADE_DATE.isoformat(),
            "holdout_access": False,
            "meta_quarantine_applied": enforce_meta_quarantine,
            "columns": columns,
            "row_count": len(rows),
            "truncated": truncated,
            "rows": [[_sanitize_value(cell) for cell in row] for row in rows],
        }
    finally:
        con.close()


# ---------------------------------------------------------------------------
# Minimal Zero-Dependency MCP Stdio Server (JSON-RPC 2.0)
# ---------------------------------------------------------------------------

_MCP_TOOLS = [
    {
        "name": "pit_list_tables",
        "description": (
            "List PIT-censored tables and views in QuantOptionsTerminal's read-only DuckDB catalogs "
            "('daily' = pit_catalog.duckdb, 'intraday' = pit_intraday_flow_catalog.duckdb). "
            "Hard-locked to <= 2026-05-27 (holdout_access=false)."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "catalog": {"type": "string", "enum": ["daily", "intraday"]},
                "cutoff_date": {
                    "type": "string",
                    "description": "Optional YYYY-MM-DD, 'pilot' (2022-01-13), or 'oos' (2026-05-27). Rejects > 2026-05-27.",
                },
            },
            "required": ["catalog"],
        },
    },
    {
        "name": "pit_describe_table",
        "description": (
            "Describe columns, DuckDB types, and PIT-censored row count for one table/view in "
            "'daily' or 'intraday' catalog (hard-locked <= 2026-05-27)."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "catalog": {"type": "string", "enum": ["daily", "intraday"]},
                "table": {"type": "string"},
                "cutoff_date": {
                    "type": "string",
                    "description": "Optional YYYY-MM-DD, 'pilot' (2022-01-13), or 'oos' (2026-05-27). Rejects > 2026-05-27.",
                },
            },
            "required": ["catalog", "table"],
        },
    },
    {
        "name": "pit_query",
        "description": (
            "Execute one read-only SELECT/WITH SQL query against PIT-censored views in QOT's DuckDB "
            "catalogs. Enforces <= 2026-05-27 / <= 1779912000 UTC, META quarantine, external-access lock, "
            "and post-query barrier scanning."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "catalog": {"type": "string", "enum": ["daily", "intraday"]},
                "sql": {"type": "string", "description": "Single read-only SELECT or WITH query."},
                "cutoff_date": {
                    "type": "string",
                    "description": "Optional YYYY-MM-DD, 'pilot' (2022-01-13), or 'oos' (2026-05-27). Default '2026-05-27'.",
                },
                "limit": {
                    "type": "integer",
                    "description": f"Max rows to return (1..{MAX_LIMIT}, default {DEFAULT_LIMIT}).",
                },
            },
            "required": ["catalog", "sql"],
        },
    },
]


def _handle_mcp_request(msg: dict[str, Any]) -> dict[str, Any] | None:
    req_id = msg.get("id")
    method = msg.get("method")
    params = msg.get("params") or {}

    if method == "notifications/initialized":
        return None
    if method == "initialize":
        proto = params.get("protocolVersion") or "2025-03-26"
        return {
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "protocolVersion": proto,
                "capabilities": {"tools": {}},
                "serverInfo": {"name": "qot-pit-duckdb", "version": "1.0.0"},
            },
        }
    if method == "ping":
        return {"jsonrpc": "2.0", "id": req_id, "result": {}}
    if method == "tools/list":
        return {"jsonrpc": "2.0", "id": req_id, "result": {"tools": _MCP_TOOLS}}
    if method == "tools/call":
        name = params.get("name")
        args = params.get("arguments") or {}
        try:
            if name == "pit_list_tables":
                payload = list_tables(args["catalog"], cutoff_date=args.get("cutoff_date"))
            elif name == "pit_describe_table":
                payload = describe_table(args["catalog"], args["table"], cutoff_date=args.get("cutoff_date"))
            elif name == "pit_query":
                payload = run_pit_query(
                    args["catalog"],
                    args["sql"],
                    cutoff_date=args.get("cutoff_date"),
                    limit=args.get("limit", DEFAULT_LIMIT),
                )
            else:
                raise ValueError(f"Unknown MCP tool: {name!r}")
            text = json.dumps(payload, indent=2, sort_keys=True, allow_nan=False)
            return {
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {"content": [{"type": "text", "text": text}], "isError": False},
            }
        except Exception as exc:  # noqa: BLE001
            err_text = json.dumps({"error": type(exc).__name__, "message": str(exc)}, allow_nan=False)
            return {
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {"content": [{"type": "text", "text": err_text}], "isError": True},
            }
    if req_id is None:
        return None
    return {
        "jsonrpc": "2.0",
        "id": req_id,
        "error": {"code": -32601, "message": f"Method not found: {method}"},
    }


def serve_mcp_stdio() -> None:
    stdin = sys.stdin.buffer
    stdout = sys.stdout.buffer
    while True:
        raw_line = stdin.readline()
        if not raw_line:
            break
        line = raw_line.strip()
        if not line:
            continue
        try:
            msg = json.loads(line.decode("utf-8"))
        except Exception as exc:  # noqa: BLE001
            response = {
                "jsonrpc": "2.0",
                "id": None,
                "error": {"code": -32700, "message": f"Parse error: {exc}"},
            }
        else:
            response = _handle_mcp_request(msg)
        if response is not None:
            encoded = (json.dumps(response, separators=(",", ":"), allow_nan=False) + "\n").encode("utf-8")
            stdout.write(encoded)
            stdout.flush()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="PIT-locked read-only DuckDB CLI and MCP server for QOT.")
    parser.add_argument("--mcp", action="store_true", help="Run as a stdio MCP server.")
    sub = parser.add_subparsers(dest="command")

    p_tables = sub.add_parser("tables", help="List PIT-censored tables/views in a catalog.")
    p_tables.add_argument("--catalog", required=True, choices=["daily", "intraday"])
    p_tables.add_argument("--cutoff", default=None, help="YYYY-MM-DD, 'pilot', or 'oos' (default 2026-05-27).")

    p_desc = sub.add_parser("describe", help="Describe one table/view with PIT row count.")
    p_desc.add_argument("--catalog", required=True, choices=["daily", "intraday"])
    p_desc.add_argument("--table", required=True)
    p_desc.add_argument("--cutoff", default=None)

    p_query = sub.add_parser("query", help="Run a single read-only SELECT/WITH query under PIT barrier.")
    p_query.add_argument("--catalog", required=True, choices=["daily", "intraday"])
    p_query.add_argument("--sql", required=True)
    p_query.add_argument("--cutoff", default=None)
    p_query.add_argument("--limit", type=int, default=DEFAULT_LIMIT)

    args = parser.parse_args(argv)
    if args.mcp:
        serve_mcp_stdio()
        return 0
    if args.command == "tables":
        out = list_tables(args.catalog, cutoff_date=args.cutoff)
    elif args.command == "describe":
        out = describe_table(args.catalog, args.table, cutoff_date=args.cutoff)
    elif args.command == "query":
        out = run_pit_query(args.catalog, args.sql, cutoff_date=args.cutoff, limit=args.limit)
    else:
        parser.print_help()
        return 2
    print(json.dumps(out, indent=2, sort_keys=True, allow_nan=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
