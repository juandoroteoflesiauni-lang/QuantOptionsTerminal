"""Typed, offline bridge to validation_harness; no duplicated inference code."""
from __future__ import annotations

from dataclasses import asdict, dataclass
import json
import math
from typing import Mapping, Sequence

import numpy as np
from validation_harness.inference import (
    clark_west_nested_test, cusum_drift_monitor, hansen_spa_test,
    model_confidence_set, prospective_power_and_mde, romano_wolf_stepdown_pvals,
)
from validation_harness.manifest import sanitize_strict_json
from validation_harness.metrics import qlike_loss, variance_mse

from .volatility_models import HORIZONS


@dataclass(frozen=True)
class ProspectiveSpec:
    """Predeclared loss-difference scale/MRE, not inferred from observed OOS wins."""
    sigma: float
    mre: float
    effective_n_multiplier: float = 15.0
    alpha: float = 0.05
    target_power: float = 0.80


@dataclass(frozen=True)
class NestedComparison:
    """Explicit linear-model nesting certificate, with aligned actual designs.

    Restricted columns must be an exact prefix of unrestricted columns, including
    intercept if used. Log models are not certified by linear-level designs.
    The caller must use the same target/scale/floor and training folds for both.
    """
    restricted: str
    unrestricted: str
    restricted_design: np.ndarray
    unrestricted_design: np.ndarray


def _nested_design(comparison: NestedComparison, n: int) -> None:
    a = np.asarray(comparison.restricted_design, dtype=float)
    b = np.asarray(comparison.unrestricted_design, dtype=float)
    if (a.ndim != 2 or b.ndim != 2 or a.shape[0] != n or b.shape[0] != n
            or a.shape[1] < 1 or a.shape[1] >= b.shape[1]
            or not np.array_equal(a, b[:, :a.shape[1]], equal_nan=True)):
        raise ValueError("Clark-West requires an exact restricted-design prefix of a larger linear design")
    if "log" in comparison.restricted.lower() or "log" in comparison.unrestricted.lower():
        raise ValueError("Log-HAR is not a linear-level nested comparison")


def _not_evaluable(reason: str, n_obs: int) -> dict:
    return {"status": "NOT_EVALUABLE", "reason": reason, "n_obs": n_obs}


def evaluate_volatility_models(
    targets: Mapping[int, np.ndarray],
    predictions: Mapping[int, Mapping[str, np.ndarray]],
    oos_mask,
    *,
    prospective: ProspectiveSpec,
    baselines: Sequence[str] = ("BaselineATR14", "BaselineRVCC"),
    nested: Mapping[int, Sequence[NestedComparison]] | None = None,
    n_boot: int = 199,
    seed: int = 42,
    cusum_train: Mapping[str, tuple[float, float]] | None = None,
    variance_unit: float = 1e-4,
) -> dict:
    """Evaluate aligned OOS daily variances with common-date multiple testing.

    QLIKE excludes y=0 and explicitly counts these exclusions. MSE and CW retain
    zero targets. Negative targets or nonpositive/nonfinite OOS predictions are
    errors. MCS is run per horizon (equal target) and jointly across horizons.
    CUSUM requires train-only (mean, sigma) for each baseline differential.
    CW rescales all four vectors by an explicit common variance unit to avoid
    the harness's absolute HAC degeneracy threshold for tiny daily variances;
    its test statistic and p-value are invariant to this unit conversion.
    """
    if not math.isfinite(variance_unit) or variance_unit <= 0.0:
        raise ValueError("variance_unit must be finite and positive")
    mask = np.asarray(oos_mask, dtype=bool)
    if mask.ndim != 1 or not targets or set(targets) != set(predictions):
        raise ValueError("targets, predictions and one common OOS mask are required")
    if len(set(baselines)) != len(baselines) or not baselines:
        raise ValueError("baselines must be nonempty and unique")
    # Validate prospectivity even when the eventual OOS sample is too short.
    prospective_power_and_mde(n_obs=2, sigma=prospective.sigma, mre=prospective.mre,
                              alpha=prospective.alpha, target_power=prospective.target_power,
                              effective_n_multiplier=prospective.effective_n_multiplier)
    report = {"used_sealed_holdout": False, "is_holdout_consumed": False,
              "seed": seed, "n_boot": n_boot, "prospective_spec": asdict(prospective),
              "horizons": {}, "cw_variance_unit": variance_unit}
    losses_by_key, differentials = {}, {baseline: {} for baseline in baselines}
    hypothesis_names = []
    for h in sorted(targets):
        if h not in HORIZONS:
            raise ValueError("unsupported horizon")
        y = np.asarray(targets[h], dtype=float)
        models = {name: np.asarray(p, dtype=float) for name, p in predictions[h].items()}
        if y.shape != mask.shape or any(p.shape != y.shape for p in models.values()):
            raise ValueError("all arrays must align with the OOS mask")
        if not all(b in models for b in baselines):
            raise ValueError("every baseline must be present at every horizon")
        if any(not isinstance(name, str) or not name for name in models):
            raise ValueError("model names must be nonempty strings")
        valid = mask & np.isfinite(y)
        if np.any(y[valid] < 0.0):
            raise ValueError("negative target variance")
        if any(np.any(~np.isfinite(p[valid]) | (p[valid] <= 0.0)) for p in models.values()):
            raise ValueError("all valid OOS forecasts must be finite and strictly positive")
        positive = valid & (y > 0.0)
        details = {"n_oos": int(np.sum(valid)), "n_missing_target": int(np.sum(mask & ~np.isfinite(y))),
                   "qlike_excluded_zero_target": int(np.sum(valid & (y == 0.0))),
                   "qlike_exclusion_reason": "QLIKE_REQUIRES_STRICTLY_POSITIVE_TARGET",
                   "models": {}, "clark_west": {}}
        for name in sorted(models):
            p = models[name]
            loss = np.full(y.size, np.nan)
            # Delegate even the per-date normalized QLIKE to the harness.
            for t in np.flatnonzero(positive):
                loss[t] = qlike_loss(y[t:t + 1], p[t:t + 1])
            key = f"{name}@H{h}"
            losses_by_key[key] = loss
            details["models"][name] = {
                "qlike": qlike_loss(y[positive], p[positive]),
                "variance_mse": variance_mse(y[valid], p[valid]),
                "n_qlike": int(np.sum(positive)),
                "status": "OK" if np.any(positive) else "QLIKE_NOT_EVALUABLE",
            }
        for baseline in baselines:
            base_loss = losses_by_key[f"{baseline}@H{h}"]
            for name in sorted(models):
                if name == baseline:
                    continue
                key = f"{baseline}->{name}@H{h}"
                diff = base_loss - losses_by_key[f"{name}@H{h}"]
                differentials[baseline][key] = diff
                hypothesis_names.append(key)
                rows = np.isfinite(diff)
                entry = {"mean_loss_improvement": float(np.mean(diff[rows])) if np.any(rows) else math.nan}
                calibration = None if cusum_train is None else cusum_train.get(key)
                if calibration is not None and np.any(rows):
                    mu, sigma = calibration
                    if not math.isfinite(mu):
                        raise ValueError("CUSUM train mean must be finite")
                    entry["cusum"] = asdict(cusum_drift_monitor(diff[rows], target_mean=mu, sigma=sigma))
                else:
                    entry["cusum"] = _not_evaluable("TRAIN_CALIBRATION_REQUIRED", int(np.sum(rows)))
                details["models"][name].setdefault("vs_baselines", {})[baseline] = entry
        for pair in (() if nested is None else nested.get(h, ())):
            _nested_design(pair, y.size)
            if pair.restricted not in models or pair.unrestricted not in models:
                raise ValueError("nested comparison models must exist")
            a, b = models[pair.restricted], models[pair.unrestricted]
            # Keep zero targets. All finite y rows were validated above.
            cw = clark_west_nested_test((y[valid] - a[valid]) / variance_unit,
                                       (y[valid] - b[valid]) / variance_unit,
                                       a[valid] / variance_unit, b[valid] / variance_unit,
                                       max_lag=h - 1)
            details["clark_west"][f"{pair.restricted}->{pair.unrestricted}"] = {
                "status": "OK" if math.isfinite(cw.p_value_one_sided) else "NOT_EVALUABLE",
                **asdict(cw),
            }
        matrix = np.column_stack([losses_by_key[f"{name}@H{h}"] for name in sorted(models)])
        rows = np.all(np.isfinite(matrix), axis=1)
        details["mcs_95"] = (asdict(model_confidence_set(matrix[rows], alpha=0.05, n_boot=n_boot,
                                horizon_floor=h, seed=seed, model_names=sorted(models)))
                              if np.sum(rows) >= 4 else _not_evaluable("INSUFFICIENT_QLIKE_ROWS", int(np.sum(rows))))
        report["horizons"][str(h)] = details
    floor = max(targets)
    keys = sorted(losses_by_key)
    matrix = np.column_stack([losses_by_key[k] for k in keys])
    common = np.all(np.isfinite(matrix), axis=1)
    n_common = int(np.sum(common))
    report["common_qlike_indices"] = np.flatnonzero(common).tolist()
    report["joint_mcs_95"] = (asdict(model_confidence_set(matrix[common], alpha=0.05, n_boot=n_boot,
                                  horizon_floor=floor, seed=seed, model_names=keys))
                               if n_common >= 4 else _not_evaluable("INSUFFICIENT_COMMON_ROWS", n_common))
    report["spa"] = {}
    joint_diffs, joint_names = [], []
    for baseline in baselines:
        names = sorted(differentials[baseline])
        if not names or n_common < 4:
            report["spa"][baseline] = _not_evaluable("INSUFFICIENT_COMMON_ROWS_OR_MODELS", n_common)
            continue
        d = np.column_stack([differentials[baseline][k][common] for k in names])
        try:
            report["spa"][baseline] = {"status": "OK", "hypotheses": names,
                **asdict(hansen_spa_test(d, n_boot=n_boot, horizon_floor=floor, seed=seed))}
        except ValueError as exc:
            if "degenerate zero variance" not in str(exc):
                raise
            report["spa"][baseline] = _not_evaluable("DEGENERATE_LOSS_DIFFERENTIALS", n_common)
        joint_diffs.extend(d.T)
        joint_names.extend(names)
    if joint_names and n_common >= 4:
        report["romano_wolf"] = asdict(romano_wolf_stepdown_pvals(
            np.column_stack(joint_diffs), n_boot=n_boot, horizon_floor=floor, seed=seed, names=joint_names))
    else:
        report["romano_wolf"] = _not_evaluable("INSUFFICIENT_COMMON_ROWS_OR_MODELS", n_common)
    report["prospective_power"] = (asdict(prospective_power_and_mde(
        n_obs=n_common, sigma=prospective.sigma, mre=prospective.mre,
        alpha=prospective.alpha, target_power=prospective.target_power,
        n_hypotheses=max(1, len(hypothesis_names)),
        effective_n_multiplier=prospective.effective_n_multiplier))
        if n_common >= 2 else _not_evaluable("INSUFFICIENT_COMMON_ROWS", n_common))
    result = sanitize_strict_json(report)
    json.dumps(result, allow_nan=False)
    return result
