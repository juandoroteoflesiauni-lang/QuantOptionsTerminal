"""Append-only records for the bounded v2-1 pilot power experiment."""

from __future__ import annotations

from collections.abc import Iterator, Mapping
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from uuid import uuid4

from validation_harness import canonical_json_dumps, compute_report_sha256


PHASE = "PILOT_POWER_GATE"


@dataclass
class TrialOutcome:
    trial_id: str
    result: Mapping | None = None
    status: str = "COMPLETED"
    reason_code: str | None = None


class PilotLedger:
    def __init__(self, path: Path, *, manifest_sha256: str, code_sha: str, data_sha256: str):
        self.path = path
        self.provenance = {
            "manifest_sha256": manifest_sha256, "code_sha": code_sha, "data_sha256": data_sha256,
            "phase": PHASE, "oos_access": False, "holdout_access": False,
        }

    def _append(self, record: Mapping) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        line = (canonical_json_dumps(record) + "\n").encode("utf-8")
        with self.path.open("ab", buffering=0) as handle:
            if handle.write(line) != len(line):
                raise OSError("Incomplete pilot ledger event")

    @contextmanager
    def trial(
        self, *, family_id: str, config_id: str, universe: str | None = None,
        horizon: int | None = None, model: str | None = None, baseline: str | None = None,
        parent_trial_id: str | None = None,
    ) -> Iterator[TrialOutcome]:
        outcome = TrialOutcome(uuid4().hex)
        shared = {
            **self.provenance, "trial_id": outcome.trial_id, "parent_trial_id": parent_trial_id,
            "family_id": family_id, "universe": universe, "horizon": horizon, "model": model,
            "baseline": baseline, "metric": "QLIKE", "config_id": config_id,
            "fold_id": "PILOT_FIXED_2021-07-19", "seed": None,
        }
        self._append({**shared, "event": "START", "recorded_at_utc": datetime.now(timezone.utc).isoformat(),
                      "status": "RUNNING", "results_sha256": None, "reason_code": None})
        try:
            yield outcome
        except BaseException as error:
            self._append({**shared, "event": "END", "recorded_at_utc": datetime.now(timezone.utc).isoformat(),
                          "status": "ERROR", "results_sha256": None, "reason_code": type(error).__name__})
            raise
        else:
            digest = compute_report_sha256(outcome.result) if outcome.result is not None else None
            self._append({**shared, "event": "END", "recorded_at_utc": datetime.now(timezone.utc).isoformat(),
                          "status": outcome.status, "results_sha256": digest, "reason_code": outcome.reason_code})
