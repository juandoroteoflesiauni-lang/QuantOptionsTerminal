"""Fail-closed checks for sealed point-in-time inputs and frozen artifacts."""

from __future__ import annotations

from collections.abc import Iterable, Mapping
from datetime import date
import hashlib
import json
from numbers import Integral
from pathlib import Path
import re
from typing import Final

MAX_TRADE_DATE: Final = "2026-05-27"
MAX_UTC_S: Final = 1779912000


class HoldoutBarrierBreachError(RuntimeError):
    """An input cannot be certified as falling on or before the sealed cutoff."""


def _values(value: object) -> Iterable[object]:
    if isinstance(value, (str, bytes)):
        return (value,)
    try:
        return iter(value)
    except TypeError:
        return (value,)


def assert_pit_date_bounds(dates: str | date | Iterable[str | date]) -> None:
    """Check civil dates or canonical ISO date strings against the PIT cutoff."""
    for value in _values(dates):
        iso = value.isoformat() if isinstance(value, date) else value
        try:
            valid = isinstance(iso, str) and date.fromisoformat(iso).isoformat() == iso
        except ValueError:
            valid = False
        if not valid or iso > MAX_TRADE_DATE:
            raise HoldoutBarrierBreachError(f"Invalid PIT date {value!r}; cutoff is {MAX_TRADE_DATE}")


def assert_pit_utc_bounds(timestamps: int | Iterable[int]) -> None:
    """Check integral UTC epoch seconds, including the cutoff second itself."""
    for value in _values(timestamps):
        if isinstance(value, bool) or not isinstance(value, Integral) or value > MAX_UTC_S:
            raise HoldoutBarrierBreachError(f"Invalid PIT UTC second {value!r}; cutoff is {MAX_UTC_S}")


def write_strict_json_lf(path: str | Path, payload: object) -> None:
    """Write deterministic UTF-8 JSON after checking that it is serializable."""
    text = json.dumps(payload, indent=2, sort_keys=True, allow_nan=False)
    Path(path).write_text(text + "\n", encoding="utf-8", newline="\n")


def write_strict_jsonl_lf(path: str | Path, records: Iterable[object]) -> None:
    """Write complete UTF-8 records, one strict JSON value per LF-terminated line."""
    text = "".join(json.dumps(record, sort_keys=True, allow_nan=False) + "\n" for record in records)
    Path(path).write_text(text, encoding="utf-8", newline="\n")


def sha256_lf_bytes(path: str | Path) -> str:
    """Hash the exact on-disk bytes after checking for CR characters."""
    raw = Path(path).read_bytes()
    if b"\r" in raw:
        raise ValueError(f"Expected LF bytes in {path}")
    return hashlib.sha256(raw).hexdigest()


def verify_frozen_hashes(expected: Mapping[str | Path, str]) -> None:
    """Verify each frozen file against its independently supplied SHA-256."""
    for path, digest in expected.items():
        if not re.fullmatch(r"[0-9a-fA-F]{64}", digest):
            raise ValueError(f"Invalid frozen SHA-256 for {path}")
        actual = sha256_lf_bytes(path)
        if actual != digest.lower():
            raise ValueError(f"Frozen SHA-256 mismatch for {path}: expected {digest}, got {actual}")
