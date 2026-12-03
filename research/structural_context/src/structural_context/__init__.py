"""Offline DR-1 research only; no authorization to implement or trade."""

from pathlib import Path
import sys

# Mirror the research packages' standalone invocation convention, read-only.
_harness_src = Path(__file__).resolve().parents[3] / "validation_harness" / "src"
if str(_harness_src) not in sys.path:
    sys.path.insert(0, str(_harness_src))

from structural_context.pit_inventory import (
    MAX_TRADE_DATE,
    SEALED_HOLDOUT,
    PitInventory,
    PitSeries,
    assert_pit_dates,
    load_pit_inventory,
)
from structural_context.feature_dag import (
    DR1_FEATURE_SPECS,
    JointInput,
    atr14,
    avwap_ytd,
    compute_baselines,
    joint_truncation_audit,
    rv_cc,
    validate_dr1_dag,
)

__all__ = [
    "MAX_TRADE_DATE", "SEALED_HOLDOUT", "PitInventory", "PitSeries",
    "assert_pit_dates", "load_pit_inventory", "DR1_FEATURE_SPECS", "JointInput",
    "atr14", "avwap_ytd", "compute_baselines", "joint_truncation_audit", "rv_cc",
    "validate_dr1_dag",
]
