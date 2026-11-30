"""DR-7 Immutable Pre-Registration Manifest and Persistent Experiment Registry.

Implements:
- ``ExperimentManifest``: frozen dataclass with the 20 mandatory DR-7 fields.
- ``ExperimentRegistry``: DuckDB-backed (with SQLite fallback) ledger recording every
  trial (including failed/aborted runs), blocking any second shot on the same
  ``sealed_holdout``, and emitting deterministic ``report_sha256`` (``allow_nan=False``).
"""

from __future__ import annotations

import datetime as dt
import hashlib
import json
import math
import re
import sqlite3
from dataclasses import dataclass, fields
from pathlib import Path
from types import MappingProxyType
from typing import Any, Literal, Mapping, Sequence

try:
    import duckdb  # type: ignore[import-untyped]

    _HAS_DUCKDB = True
except ImportError:  # pragma: no cover - fallback path
    duckdb = None  # type: ignore[assignment]
    _HAS_DUCKDB = False

ExperimentPhase = Literal["EXPLORATORY", "CONFIRMATORY", "HOLD_OUT_EVALUATION"]
UniverseSelectionMode = Literal["RETROSPECTIVE_QUOTA", "POINT_IN_TIME_RULE"]
TrialStatus = Literal["PASSED", "FAILED", "ERROR", "ABORTED", "INCONCLUSIVE", "BLOCKED"]

_ISO_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_VALID_PHASES: frozenset[str] = frozenset({"EXPLORATORY", "CONFIRMATORY", "HOLD_OUT_EVALUATION"})
_VALID_SELECTION_MODES: frozenset[str] = frozenset({"RETROSPECTIVE_QUOTA", "POINT_IN_TIME_RULE"})
_VALID_TRIAL_STATUSES: frozenset[str] = frozenset({"PASSED", "FAILED", "ERROR", "ABORTED", "INCONCLUSIVE", "BLOCKED"})


class ManifestValidationError(ValueError):
    """Raised when an ExperimentManifest fails DR-7 schema or integrity verification."""


class HoldoutViolationError(RuntimeError):
    """Raised when an experiment violates sealed-holdout governance."""


class SealedHoldoutAlreadyConsumedError(HoldoutViolationError):
    """Raised on any attempt to evaluate a sealed holdout more than once."""


def sanitize_strict_json(value: Any) -> Any:
    """Translate NaN/±Inf to ``None`` strictly at the serialization DTO boundary."""
    if isinstance(value, Mapping):
        return {str(k): sanitize_strict_json(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [sanitize_strict_json(v) for v in value]
    if isinstance(value, bool):
        return value
    if isinstance(value, float):
        if not math.isfinite(value):
            return None
        return 0.0 if value == 0.0 else value
    if hasattr(value, "item") and callable(value.item):
        scalar = value.item()
        return sanitize_strict_json(scalar)
    return value


def canonical_json_dumps(payload: Mapping[str, Any]) -> str:
    """Deterministic RFC 8259 JSON serialization rejecting raw NaN/Infinity."""
    clean = sanitize_strict_json(dict(payload))
    return json.dumps(clean, sort_keys=True, separators=(",", ":"), allow_nan=False)


def compute_report_sha256(payload: Mapping[str, Any]) -> str:
    """Compute deterministic SHA-256 digest of a report payload (``allow_nan=False``)."""
    encoded = canonical_json_dumps(payload).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


def _validate_iso_date(val: Any, label: str) -> str:
    if not isinstance(val, str) or not _ISO_DATE_RE.fullmatch(val):
        raise ManifestValidationError(f"{label} must be YYYY-MM-DD ISO string, got {val!r}")
    dt.date.fromisoformat(val)
    return val


def _validate_date_window(window: Any, label: str) -> tuple[str, str]:
    if not isinstance(window, (tuple, list)) or len(window) != 2:
        raise ManifestValidationError(f"{label} must be a 2-tuple (start, end), got {window!r}")
    start_s = _validate_iso_date(window[0], f"{label}[0]")
    end_s = _validate_iso_date(window[1], f"{label}[1]")
    if start_s > end_s:
        raise ManifestValidationError(f"{label}: start {start_s} > end {end_s}")
    return (start_s, end_s)


def _require_non_empty_str(val: Any, label: str) -> str:
    if not isinstance(val, str) or not val.strip():
        raise ManifestValidationError(f"{label} must be a non-empty string, got {val!r}")
    return val.strip()


@dataclass(frozen=True)
class ExperimentManifest:
    """Frozen pre-registration manifest enforcing all 20 mandatory DR-7 fields."""

    # 1..5: Identity & Hypothesis
    experiment_id: str
    version: str
    created_at_utc: str
    author: str
    hypothesis: str

    # 6..11: Phase, Universe, Features & Target
    phase: ExperimentPhase
    universe_id: str
    universe_selection_mode: UniverseSelectionMode
    feature_ids: tuple[str, ...]
    target_definition: str
    horizon_bars: int

    # 12..15: Chronological Splits & Sealed Holdout
    train_window: tuple[str, str]
    validation_window: tuple[str, str]
    sealed_holdout: tuple[str, str]
    split_scheme: str

    # 16..20: Metrics, Multiplicity Control, Decision Thresholds & Seed
    primary_metric: str
    secondary_metrics: tuple[str, ...]
    multiple_testing_control: str
    decision_thresholds: Mapping[str, float]
    random_seed: int

    def __post_init__(self) -> None:
        object.__setattr__(self, "experiment_id", _require_non_empty_str(self.experiment_id, "experiment_id"))
        object.__setattr__(self, "version", _require_non_empty_str(self.version, "version"))
        object.__setattr__(self, "created_at_utc", _require_non_empty_str(self.created_at_utc, "created_at_utc"))
        object.__setattr__(self, "author", _require_non_empty_str(self.author, "author"))
        object.__setattr__(self, "hypothesis", _require_non_empty_str(self.hypothesis, "hypothesis"))

        if self.phase not in _VALID_PHASES:
            raise ManifestValidationError(f"phase must be one of {sorted(_VALID_PHASES)}, got {self.phase!r}")
        object.__setattr__(self, "universe_id", _require_non_empty_str(self.universe_id, "universe_id"))
        if self.universe_selection_mode not in _VALID_SELECTION_MODES:
            raise ManifestValidationError(
                f"universe_selection_mode must be one of {sorted(_VALID_SELECTION_MODES)}, got {self.universe_selection_mode!r}"
            )

        if not isinstance(self.feature_ids, (tuple, list)) or len(self.feature_ids) == 0:
            raise ManifestValidationError("feature_ids must be a non-empty sequence of feature IDs")
        norm_features = tuple(_require_non_empty_str(f, "feature_ids[]") for f in self.feature_ids)
        if len(set(norm_features)) != len(norm_features):
            raise ManifestValidationError("feature_ids must not contain duplicates")
        object.__setattr__(self, "feature_ids", norm_features)

        object.__setattr__(
            self, "target_definition", _require_non_empty_str(self.target_definition, "target_definition")
        )
        if isinstance(self.horizon_bars, bool) or not isinstance(self.horizon_bars, int) or self.horizon_bars < 1:
            raise ManifestValidationError(f"horizon_bars must be an integer >= 1, got {self.horizon_bars!r}")

        tr_w = _validate_date_window(self.train_window, "train_window")
        va_w = _validate_date_window(self.validation_window, "validation_window")
        ho_w = _validate_date_window(self.sealed_holdout, "sealed_holdout")
        if ho_w[0] <= tr_w[1]:
            raise ManifestValidationError(
                f"sealed_holdout start ({ho_w[0]}) must strictly follow train_window end ({tr_w[1]})"
            )
        if ho_w[0] <= va_w[1]:
            raise ManifestValidationError(
                f"sealed_holdout start ({ho_w[0]}) must strictly follow validation_window end ({va_w[1]})"
            )
        object.__setattr__(self, "train_window", tr_w)
        object.__setattr__(self, "validation_window", va_w)
        object.__setattr__(self, "sealed_holdout", ho_w)

        object.__setattr__(self, "split_scheme", _require_non_empty_str(self.split_scheme, "split_scheme"))
        object.__setattr__(self, "primary_metric", _require_non_empty_str(self.primary_metric, "primary_metric"))

        if not isinstance(self.secondary_metrics, (tuple, list)):
            raise ManifestValidationError("secondary_metrics must be a sequence of metric names")
        norm_sec = tuple(_require_non_empty_str(m, "secondary_metrics[]") for m in self.secondary_metrics)
        object.__setattr__(self, "secondary_metrics", norm_sec)

        object.__setattr__(
            self,
            "multiple_testing_control",
            _require_non_empty_str(self.multiple_testing_control, "multiple_testing_control"),
        )

        if not isinstance(self.decision_thresholds, Mapping) or len(self.decision_thresholds) == 0:
            raise ManifestValidationError("decision_thresholds must be a non-empty mapping of finite floats")
        clean_thresh: dict[str, float] = {}
        for k, v in sorted(self.decision_thresholds.items()):
            key_s = _require_non_empty_str(k, "decision_thresholds key")
            if isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(float(v)):
                raise ManifestValidationError(
                    f"decision_thresholds[{key_s!r}] must be a finite number, got {v!r}"
                )
            clean_thresh[key_s] = float(v)
        object.__setattr__(self, "decision_thresholds", MappingProxyType(clean_thresh))

        if isinstance(self.random_seed, bool) or not isinstance(self.random_seed, int):
            raise ManifestValidationError(f"random_seed must be an int, got {self.random_seed!r}")

    @property
    def holdout_key(self) -> str:
        """Canonical identifier for the sealed holdout window & universe."""
        return f"{self.universe_id}|{self.sealed_holdout[0]}..{self.sealed_holdout[1]}"

    def to_canonical_dict(self) -> dict[str, Any]:
        """Serialize all 20 mandatory fields to a plain strict-JSON-compatible dict."""
        return {
            "experiment_id": self.experiment_id,
            "version": self.version,
            "created_at_utc": self.created_at_utc,
            "author": self.author,
            "hypothesis": self.hypothesis,
            "phase": self.phase,
            "universe_id": self.universe_id,
            "universe_selection_mode": self.universe_selection_mode,
            "feature_ids": list(self.feature_ids),
            "target_definition": self.target_definition,
            "horizon_bars": self.horizon_bars,
            "train_window": list(self.train_window),
            "validation_window": list(self.validation_window),
            "sealed_holdout": list(self.sealed_holdout),
            "split_scheme": self.split_scheme,
            "primary_metric": self.primary_metric,
            "secondary_metrics": list(self.secondary_metrics),
            "multiple_testing_control": self.multiple_testing_control,
            "decision_thresholds": dict(self.decision_thresholds),
            "random_seed": self.random_seed,
        }

    def canonical_sha256(self) -> str:
        """Deterministic SHA-256 over the canonical 20-field manifest payload."""
        return compute_report_sha256(self.to_canonical_dict())

    def to_envelope_dict(self) -> dict[str, Any]:
        """Manifest dictionary bundled with its canonical ``manifest_sha256`` seal."""
        payload = self.to_canonical_dict()
        payload["manifest_sha256"] = self.canonical_sha256()
        return payload

    def save_json(self, path: Path) -> str:
        """Write sealed manifest JSON to disk (``allow_nan=False``) and return canonical SHA-256."""
        envelope = self.to_envelope_dict()
        text = json.dumps(envelope, indent=2, sort_keys=True, allow_nan=False) + "\n"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")
        return str(envelope["manifest_sha256"])

    @classmethod
    def from_dict(cls, data: Mapping[str, Any]) -> ExperimentManifest:
        """Validate schema (exact 20 mandatory fields) and optional ``manifest_sha256`` seal."""
        if not isinstance(data, Mapping):
            raise ManifestValidationError("Manifest payload must be a JSON object/mapping")
        raw = dict(data)
        declared_sha = raw.pop("manifest_sha256", None)

        missing = sorted(set(REQUIRED_MANIFEST_FIELDS) - set(raw.keys()))
        extra = sorted(set(raw.keys()) - set(REQUIRED_MANIFEST_FIELDS))
        if missing:
            raise ManifestValidationError(f"Missing mandatory ExperimentManifest fields: {missing}")
        if extra:
            raise ManifestValidationError(f"Unexpected extra ExperimentManifest fields: {extra}")

        manifest = cls(
            experiment_id=raw["experiment_id"],
            version=raw["version"],
            created_at_utc=raw["created_at_utc"],
            author=raw["author"],
            hypothesis=raw["hypothesis"],
            phase=raw["phase"],
            universe_id=raw["universe_id"],
            universe_selection_mode=raw["universe_selection_mode"],
            feature_ids=tuple(raw["feature_ids"]) if isinstance(raw["feature_ids"], list) else raw["feature_ids"],
            target_definition=raw["target_definition"],
            horizon_bars=raw["horizon_bars"],
            train_window=tuple(raw["train_window"]) if isinstance(raw["train_window"], list) else raw["train_window"],
            validation_window=tuple(raw["validation_window"])
            if isinstance(raw["validation_window"], list)
            else raw["validation_window"],
            sealed_holdout=tuple(raw["sealed_holdout"])
            if isinstance(raw["sealed_holdout"], list)
            else raw["sealed_holdout"],
            split_scheme=raw["split_scheme"],
            primary_metric=raw["primary_metric"],
            secondary_metrics=tuple(raw["secondary_metrics"])
            if isinstance(raw["secondary_metrics"], list)
            else raw["secondary_metrics"],
            multiple_testing_control=raw["multiple_testing_control"],
            decision_thresholds=raw["decision_thresholds"],
            random_seed=raw["random_seed"],
        )

        computed_sha = manifest.canonical_sha256()
        if declared_sha is not None:
            if not isinstance(declared_sha, str) or declared_sha != computed_sha:
                raise ManifestValidationError(
                    f"MANIFEST_SHA256_MISMATCH: declared={declared_sha!r} != computed={computed_sha!r}"
                )
        return manifest

    @classmethod
    def from_json_file(cls, path: Path) -> ExperimentManifest:
        """Load and strictly verify an existing ExperimentManifest JSON file on disk."""
        if not path.is_file():
            raise FileNotFoundError(f"ExperimentManifest file not found: {path}")
        raw = json.loads(path.read_text(encoding="utf-8"))
        return cls.from_dict(raw)


REQUIRED_MANIFEST_FIELDS: tuple[str, ...] = tuple(f.name for f in fields(ExperimentManifest))
assert len(REQUIRED_MANIFEST_FIELDS) == 20


@dataclass(frozen=True)
class TrialRecord:
    """Immutable record returned after registering an experiment trial."""

    trial_id: str
    experiment_id: str
    manifest_sha256: str
    phase: ExperimentPhase
    holdout_key: str
    used_sealed_holdout: bool
    status: TrialStatus
    report_sha256: str
    recorded_at_utc: str
    error_message: str | None = None


class ExperimentRegistry:
    """Persistent trial & holdout-lock registry backed by DuckDB (or SQLite fallback)."""

    def __init__(
        self,
        db_path: Path | str = ":memory:",
        *,
        backend: Literal["auto", "duckdb", "sqlite"] = "auto",
    ) -> None:
        self._db_path = str(db_path)
        if backend == "auto":
            self._backend: Literal["duckdb", "sqlite"] = "duckdb" if _HAS_DUCKDB else "sqlite"
        elif backend == "duckdb":
            if not _HAS_DUCKDB:
                raise RuntimeError("duckdb backend requested but duckdb is not installed")
            self._backend = "duckdb"
        else:
            self._backend = "sqlite"

        if self._db_path != ":memory:":
            Path(self._db_path).parent.mkdir(parents=True, exist_ok=True)

        if self._backend == "duckdb":
            self._conn: Any = duckdb.connect(self._db_path)
        else:
            self._conn = sqlite3.connect(self._db_path)

        self._init_schema()

    @property
    def backend(self) -> Literal["duckdb", "sqlite"]:
        return self._backend

    def _init_schema(self) -> None:
        self._execute(
            """
            CREATE TABLE IF NOT EXISTS manifests (
                manifest_sha256 VARCHAR PRIMARY KEY,
                experiment_id VARCHAR NOT NULL,
                phase VARCHAR NOT NULL,
                holdout_key VARCHAR NOT NULL,
                created_at_utc VARCHAR NOT NULL,
                manifest_json VARCHAR NOT NULL
            )
            """
        )
        self._execute(
            """
            CREATE TABLE IF NOT EXISTS trials (
                trial_id VARCHAR PRIMARY KEY,
                experiment_id VARCHAR NOT NULL,
                manifest_sha256 VARCHAR NOT NULL,
                phase VARCHAR NOT NULL,
                holdout_key VARCHAR NOT NULL,
                used_sealed_holdout INTEGER NOT NULL,
                status VARCHAR NOT NULL,
                report_sha256 VARCHAR NOT NULL,
                metrics_json VARCHAR NOT NULL,
                error_message VARCHAR,
                recorded_at_utc VARCHAR NOT NULL
            )
            """
        )
        self._execute(
            """
            CREATE TABLE IF NOT EXISTS holdout_locks (
                holdout_key VARCHAR PRIMARY KEY,
                first_trial_id VARCHAR NOT NULL,
                experiment_id VARCHAR NOT NULL,
                manifest_sha256 VARCHAR NOT NULL,
                locked_at_utc VARCHAR NOT NULL
            )
            """
        )
        self._commit()

    def _execute(self, sql: str, params: Sequence[Any] = ()) -> Any:
        return self._conn.execute(sql, list(params))

    def _commit(self) -> None:
        if self._backend == "sqlite":
            self._conn.commit()

    def close(self) -> None:
        self._conn.close()

    def __enter__(self) -> ExperimentRegistry:
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        self.close()

    def register_manifest(self, manifest: ExperimentManifest) -> str:
        """Persist a manifest idempotently and return its canonical SHA-256."""
        sha = manifest.canonical_sha256()
        existing = self._execute(
            "SELECT manifest_json FROM manifests WHERE manifest_sha256 = ?", (sha,)
        ).fetchone()
        if existing is None:
            self._execute(
                """
                INSERT INTO manifests (
                    manifest_sha256, experiment_id, phase, holdout_key, created_at_utc, manifest_json
                ) VALUES (?, ?, ?, ?, ?, ?)
                """,
                (
                    sha,
                    manifest.experiment_id,
                    manifest.phase,
                    manifest.holdout_key,
                    manifest.created_at_utc,
                    canonical_json_dumps(manifest.to_envelope_dict()),
                ),
            )
            self._commit()
        return sha

    def is_holdout_consumed(self, holdout_key: str) -> bool:
        row = self._execute(
            "SELECT 1 FROM holdout_locks WHERE holdout_key = ?", (holdout_key,)
        ).fetchone()
        return row is not None

    def record_trial(
        self,
        manifest: ExperimentManifest,
        *,
        trial_id: str,
        status: TrialStatus,
        metrics: Mapping[str, Any] | None = None,
        used_sealed_holdout: bool = False,
        error_message: str | None = None,
        recorded_at_utc: str | None = None,
    ) -> TrialRecord:
        """Record any trial (including FAILED/ERROR/ABORTED) and enforce single-shot sealed holdout."""
        tid = _require_non_empty_str(trial_id, "trial_id")
        if status not in _VALID_TRIAL_STATUSES:
            raise ValueError(f"Invalid trial status {status!r}; expected one of {sorted(_VALID_TRIAL_STATUSES)}")

        manifest_sha = self.register_manifest(manifest)
        ts_utc = recorded_at_utc or dt.datetime.now(dt.timezone.utc).isoformat()
        h_key = manifest.holdout_key

        if used_sealed_holdout:
            if manifest.phase == "EXPLORATORY":
                raise HoldoutViolationError(
                    f"Exploratory experiment {manifest.experiment_id!r} cannot evaluate sealed holdout {h_key!r}"
                )
            existing_lock = self._execute(
                "SELECT first_trial_id, experiment_id FROM holdout_locks WHERE holdout_key = ?",
                (h_key,),
            ).fetchone()
            if existing_lock is not None:
                raise SealedHoldoutAlreadyConsumedError(
                    f"Sealed holdout {h_key!r} already consumed by trial {existing_lock[0]!r} "
                    f"(experiment {existing_lock[1]!r}); second shot is strictly prohibited."
                )

        report_payload: dict[str, Any] = {
            "trial_id": tid,
            "experiment_id": manifest.experiment_id,
            "manifest_sha256": manifest_sha,
            "phase": manifest.phase,
            "holdout_key": h_key,
            "used_sealed_holdout": bool(used_sealed_holdout),
            "status": status,
            "metrics": sanitize_strict_json(dict(metrics or {})),
            "error_message": error_message,
        }
        report_sha = compute_report_sha256(report_payload)

        if used_sealed_holdout:
            self._execute(
                """
                INSERT INTO holdout_locks (
                    holdout_key, first_trial_id, experiment_id, manifest_sha256, locked_at_utc
                ) VALUES (?, ?, ?, ?, ?)
                """,
                (h_key, tid, manifest.experiment_id, manifest_sha, ts_utc),
            )

        self._execute(
            """
            INSERT INTO trials (
                trial_id, experiment_id, manifest_sha256, phase, holdout_key,
                used_sealed_holdout, status, report_sha256, metrics_json, error_message, recorded_at_utc
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                tid,
                manifest.experiment_id,
                manifest_sha,
                manifest.phase,
                h_key,
                1 if used_sealed_holdout else 0,
                status,
                report_sha,
                canonical_json_dumps(dict(metrics or {})),
                error_message,
                ts_utc,
            ),
        )
        self._commit()

        return TrialRecord(
            trial_id=tid,
            experiment_id=manifest.experiment_id,
            manifest_sha256=manifest_sha,
            phase=manifest.phase,
            holdout_key=h_key,
            used_sealed_holdout=bool(used_sealed_holdout),
            status=status,
            report_sha256=report_sha,
            recorded_at_utc=ts_utc,
            error_message=error_message,
        )

    def total_trials_count(self, *, experiment_id: str | None = None, include_failed: bool = True) -> int:
        """Count registered trials; includes failed/aborted trials by default (anti-file-drawer)."""
        clauses: list[str] = []
        params: list[Any] = []
        if experiment_id is not None:
            clauses.append("experiment_id = ?")
            params.append(experiment_id)
        if not include_failed:
            clauses.append("status NOT IN ('FAILED', 'ERROR', 'ABORTED', 'BLOCKED')")
        where = f" WHERE {' AND '.join(clauses)}" if clauses else ""
        row = self._execute(f"SELECT COUNT(*) FROM trials{where}", params).fetchone()
        return int(row[0]) if row is not None else 0

    def list_trials(self, *, experiment_id: str | None = None) -> list[TrialRecord]:
        if experiment_id is not None:
            rows = self._execute(
                """
                SELECT trial_id, experiment_id, manifest_sha256, phase, holdout_key,
                       used_sealed_holdout, status, report_sha256, recorded_at_utc, error_message
                FROM trials WHERE experiment_id = ? ORDER BY recorded_at_utc, trial_id
                """,
                (experiment_id,),
            ).fetchall()
        else:
            rows = self._execute(
                """
                SELECT trial_id, experiment_id, manifest_sha256, phase, holdout_key,
                       used_sealed_holdout, status, report_sha256, recorded_at_utc, error_message
                FROM trials ORDER BY recorded_at_utc, trial_id
                """
            ).fetchall()
        return [
            TrialRecord(
                trial_id=str(r[0]),
                experiment_id=str(r[1]),
                manifest_sha256=str(r[2]),
                phase=r[3],
                holdout_key=str(r[4]),
                used_sealed_holdout=bool(r[5]),
                status=r[6],
                report_sha256=str(r[7]),
                recorded_at_utc=str(r[8]),
                error_message=str(r[9]) if r[9] is not None else None,
            )
            for r in rows
        ]
