"""Purged, embargoed CSCV on a fixed NYSE origin grid."""

from __future__ import annotations

from itertools import combinations
import math

import numpy as np
from scipy.stats import rankdata


def cscv_partitions(n_dates: int, n_blocks: int, purge: int, embargo: int):
    """Yield OOS block IDs and calendar indices for admissible IS and OOS rows."""
    if n_blocks < 2 or n_blocks % 2 or n_dates < n_blocks or min(purge, embargo) < 0:
        raise ValueError("Require an even block count, nonempty blocks and nonnegative gaps")
    blocks = np.array_split(np.arange(n_dates), n_blocks)
    for oos_blocks in combinations(range(n_blocks), n_blocks // 2):
        held_out = np.concatenate([blocks[i] for i in oos_blocks])
        permitted = np.ones(n_dates, dtype=bool)
        for i in oos_blocks:
            first, last = int(blocks[i][0]), int(blocks[i][-1])
            permitted[max(0, first - purge):last + 1 + embargo] = False
        yield oos_blocks, np.flatnonzero(permitted), held_out


def purged_pbo(scores: np.ndarray, *, n_blocks: int = 10, purge: int, embargo: int = 22) -> dict:
    """Rank the IS winner in OOS on complete dates after calendar-based exclusions."""
    x = np.asarray(scores, dtype=float)
    if x.ndim != 2 or x.shape[1] < 2:
        raise ValueError("CSCV scores must have multiple aligned configurations")
    complete = np.isfinite(x).all(axis=1)
    logits, degradation = [], []
    detail = []
    for blocks, train, evaluate in cscv_partitions(len(x), n_blocks, purge, embargo):
        train, evaluate = train[complete[train]], evaluate[complete[evaluate]]
        item = {"oos_blocks": blocks, "n_is": len(train), "n_oos": len(evaluate)}
        if train.size and evaluate.size:
            train_score, oos_score = x[train].mean(axis=0), x[evaluate].mean(axis=0)
            winner = int(np.argmax(train_score))
            rank = float(rankdata(oos_score, method="average")[winner])
            weight = rank / (x.shape[1] + 1)
            logit = math.log(weight / (1.0 - weight))
            drop = float(train_score[winner] - oos_score[winner])
            logits.append(logit)
            degradation.append(drop)
            item.update(winner=winner, rank=rank, logit=logit, degradation=drop)
        detail.append(item)
    return {
        "pbo": float(np.mean(np.asarray(logits) <= 0.0)) if logits else math.nan,
        "pbo_strict": float(np.mean(np.asarray(logits) < 0.0)) if logits else math.nan,
        "median_degradation": float(np.median(degradation)) if degradation else math.nan,
        "n_partitions": len(detail), "n_usable": len(logits), "n_invalid": len(detail) - len(logits),
        "n_complete_dates": int(complete.sum()), "n_calendar_dates": len(x),
        "n_configs": x.shape[1], "n_blocks": n_blocks, "purge": purge, "embargo": embargo,
        "partitions": detail,
    }
