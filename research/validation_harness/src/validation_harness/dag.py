"""DR-7 FeatureRegistry, Kahn O(|V|+|E|) DAG Verifier, and Spectral N_eff Redundancy Diagnostics.

Enforces:
- 8 distinct economic families (``F1..F7`` with ``F4A_REALIZED_VOLATILITY`` strictly
  separated from ``F4B_DERIVATIVES_POSITIONING``) plus ``DOWNSTREAM_MODEL``.
- Kahn topological verification rejecting duplicates, missing ancestors, cycles,
  and direct/transitive dependencies of any primary family on ``DOWNSTREAM_MODEL`` (DR-6).
- Effective rank redundancy diagnostics: Spearman rank correlation + Dykstra-Higham
  PSD correlation projection + Ledoit-Wolf analytical shrinkage toward I_F.
  Returns ``None`` metrics for ``T < 60`` and emits a warning for ``60 <= T < 252``.
"""

from __future__ import annotations

import heapq
import math
from dataclasses import dataclass
from typing import Literal, Sequence

import numpy as np
from scipy.stats import rankdata

ECONOMIC_FAMILIES: tuple[str, ...] = (
    "F1_PRICE_TREND",
    "F2_VOLUME_PARTICIPATION",
    "F3_STRUCTURE_COST_BASIS",
    "F4A_REALIZED_VOLATILITY",
    "F4B_DERIVATIVES_POSITIONING",
    "F5_MACRO_CATALYSTS",
    "F6_CROSS_SECTIONAL_CONTEXT",
    "F7_MICROSTRUCTURE_LIQUIDITY",
)

EconomicFamilyId = Literal[
    "F1_PRICE_TREND",
    "F2_VOLUME_PARTICIPATION",
    "F3_STRUCTURE_COST_BASIS",
    "F4A_REALIZED_VOLATILITY",
    "F4B_DERIVATIVES_POSITIONING",
    "F5_MACRO_CATALYSTS",
    "F6_CROSS_SECTIONAL_CONTEXT",
    "F7_MICROSTRUCTURE_LIQUIDITY",
]
FeatureStratum = Literal[
    "F1_PRICE_TREND",
    "F2_VOLUME_PARTICIPATION",
    "F3_STRUCTURE_COST_BASIS",
    "F4A_REALIZED_VOLATILITY",
    "F4B_DERIVATIVES_POSITIONING",
    "F5_MACRO_CATALYSTS",
    "F6_CROSS_SECTIONAL_CONTEXT",
    "F7_MICROSTRUCTURE_LIQUIDITY",
    "DOWNSTREAM_MODEL",
]
RegimeTag = Literal["PRODUCTION", "CONTEXT_ONLY", "EXPERIMENT_ONLY"]
DagErrorCode = Literal[
    "DUPLICATE_FEATURE_ID",
    "UNKNOWN_UPSTREAM_FEATURE",
    "DOWNSTREAM_TO_PRIMARY_FORBIDDEN",
    "CYCLE_DETECTED",
]
RedundancyStatus = Literal["VALID", "LOW_SAMPLE_WARNING", "INSUFFICIENT_SAMPLE"]

_VALID_STRATA: frozenset[str] = frozenset((*ECONOMIC_FAMILIES, "DOWNSTREAM_MODEL"))
_PRIMARY_FAMILIES: frozenset[str] = frozenset(ECONOMIC_FAMILIES)

REDUNDANCY_MIN_SAMPLE_T = 60
REDUNDANCY_VALID_SAMPLE_T = 252
PSD_EIG_TOL = -1e-12


@dataclass(frozen=True)
class FeatureSpec:
    """Immutable metadata for a registered quantitative feature or downstream model."""

    feature_id: str
    version: str
    family: FeatureStratum
    upstream_feature_ids: tuple[str, ...] = ()
    regime_tag: RegimeTag = "CONTEXT_ONLY"
    execution_authorized: bool = False

    def __post_init__(self) -> None:
        if not self.feature_id.strip():
            raise ValueError("feature_id must be non-empty")
        if not self.version.strip():
            raise ValueError("version must be non-empty")
        if self.family not in _VALID_STRATA:
            raise ValueError(f"Unknown feature family/stratum: {self.family!r}")


@dataclass(frozen=True)
class DagError:
    code: DagErrorCode
    feature_id: str
    related_feature_ids: tuple[str, ...]
    message: str


@dataclass(frozen=True)
class DagVerificationResult:
    valid: bool
    topological_order: tuple[str, ...]
    cycle_nodes: tuple[str, ...]
    errors: tuple[DagError, ...]


class FeatureRegistry:
    """Registry of primary economic-family features and downstream models."""

    def __init__(self, features: Sequence[FeatureSpec] = ()) -> None:
        self._features: dict[str, FeatureSpec] = {}
        for spec in features:
            self.register(spec)

    def register(self, spec: FeatureSpec) -> None:
        if spec.feature_id in self._features:
            raise ValueError(f"Duplicate feature_id in FeatureRegistry: {spec.feature_id!r}")
        self._features[spec.feature_id] = spec

    def get(self, feature_id: str) -> FeatureSpec | None:
        return self._features.get(feature_id)

    def all_specs(self) -> tuple[FeatureSpec, ...]:
        return tuple(self._features[k] for k in sorted(self._features.keys()))

    def families_covered(self) -> frozenset[str]:
        return frozenset(s.family for s in self._features.values() if s.family in _PRIMARY_FAMILIES)

    def verify_dag(self) -> DagVerificationResult:
        return verify_feature_dag(self.all_specs())

    @classmethod
    def canonical_qot_registry(cls) -> FeatureRegistry:
        """Return canonical QOT registry spanning all 8 primary families + downstream models."""
        specs: tuple[FeatureSpec, ...] = (
            FeatureSpec("f1_close_return_20d", "1.0.0", "F1_PRICE_TREND", (), "CONTEXT_ONLY", False),
            FeatureSpec("f1_ema_slope_20", "1.0.0", "F1_PRICE_TREND", ("f1_close_return_20d",), "CONTEXT_ONLY", False),
            FeatureSpec("f2_bucket_rvol_z", "1.0.0", "F2_VOLUME_PARTICIPATION", (), "CONTEXT_ONLY", False),
            FeatureSpec("f3_avwap_anchor_distance", "1.0.0", "F3_STRUCTURE_COST_BASIS", (), "CONTEXT_ONLY", False),
            FeatureSpec("f3_volume_profile_poc", "1.0.0", "F3_STRUCTURE_COST_BASIS", (), "CONTEXT_ONLY", False),
            FeatureSpec("f4a_realized_atr14", "1.0.0", "F4A_REALIZED_VOLATILITY", (), "PRODUCTION", False),
            FeatureSpec("f4a_parkinson_rv20", "1.0.0", "F4A_REALIZED_VOLATILITY", (), "CONTEXT_ONLY", False),
            FeatureSpec("f4b_net_gex_normalized", "1.0.0", "F4B_DERIVATIVES_POSITIONING", (), "CONTEXT_ONLY", False),
            FeatureSpec("f4b_iv30_term_slope", "1.0.0", "F4B_DERIVATIVES_POSITIONING", (), "CONTEXT_ONLY", False),
            FeatureSpec("f5_earnings_implied_ratio", "1.0.0", "F5_MACRO_CATALYSTS", (), "CONTEXT_ONLY", False),
            FeatureSpec("f6_ccl_loo_log_basis_bps", "1.0.0", "F6_CROSS_SECTIONAL_CONTEXT", (), "CONTEXT_ONLY", False),
            FeatureSpec("f7_l2_walk_the_book_cost", "1.0.0", "F7_MICROSTRUCTURE_LIQUIDITY", (), "PRODUCTION", False),
            FeatureSpec("f7_us_l1_ofi_tradier", "1.0.0", "F7_MICROSTRUCTURE_LIQUIDITY", (), "EXPERIMENT_ONLY", False),
            FeatureSpec(
                "dm_structured_confluence_vector",
                "1.0.0",
                "DOWNSTREAM_MODEL",
                (
                    "f1_ema_slope_20",
                    "f2_bucket_rvol_z",
                    "f3_avwap_anchor_distance",
                    "f4a_realized_atr14",
                    "f4b_net_gex_normalized",
                    "f5_earnings_implied_ratio",
                    "f6_ccl_loo_log_basis_bps",
                    "f7_l2_walk_the_book_cost",
                ),
                "CONTEXT_ONLY",
                False,
            ),
            FeatureSpec(
                "dm_visual_zone_merger_4plane",
                "1.0.0",
                "DOWNSTREAM_MODEL",
                ("dm_structured_confluence_vector", "f3_volume_profile_poc"),
                "CONTEXT_ONLY",
                False,
            ),
        )
        return cls(specs)


def verify_feature_dag(
    features: Sequence[FeatureSpec] | FeatureRegistry,
) -> DagVerificationResult:
    """Verify feature dependency graph via Kahn's O(|V| + |E|) algorithm.

    Rejects:
    - Duplicate ``feature_id`` entries.
    - Missing upstream ancestors (``UNKNOWN_UPSTREAM_FEATURE``).
    - Direct or transitive dependencies of any primary family (``F1..F7``) on ``DOWNSTREAM_MODEL``.
    - Cycles including self-loops (``CYCLE_DETECTED``).
    """
    specs = features.all_specs() if isinstance(features, FeatureRegistry) else tuple(features)
    errors: list[DagError] = []
    by_id: dict[str, FeatureSpec] = {}

    for spec in specs:
        if spec.feature_id in by_id:
            errors.append(
                DagError(
                    code="DUPLICATE_FEATURE_ID",
                    feature_id=spec.feature_id,
                    related_feature_ids=(spec.feature_id,),
                    message=f"Duplicate feature_id {spec.feature_id!r}",
                )
            )
            continue
        by_id[spec.feature_id] = spec

    # Build adjacency list (upstream -> downstream) and in-degrees for Kahn O(|V| + |E|)
    adj: dict[str, list[str]] = {fid: [] for fid in by_id}
    in_degree: dict[str, int] = {fid: 0 for fid in by_id}

    for fid in sorted(by_id.keys()):
        spec = by_id[fid]
        seen_up: set[str] = set()
        for up_id in spec.upstream_feature_ids:
            if up_id in seen_up:
                continue
            seen_up.add(up_id)
            if up_id not in by_id:
                errors.append(
                    DagError(
                        code="UNKNOWN_UPSTREAM_FEATURE",
                        feature_id=fid,
                        related_feature_ids=(up_id,),
                        message=f"Feature {fid!r} references unregistered upstream feature {up_id!r}",
                    )
                )
                continue
            adj[up_id].append(fid)
            in_degree[fid] += 1

    # Deterministic lexicographical Kahn's topological sort using a min-heap
    heap: list[str] = [fid for fid, deg in in_degree.items() if deg == 0]
    heapq.heapify(heap)
    topo_order: list[str] = []

    while heap:
        node = heapq.heappop(heap)
        topo_order.append(node)
        for nxt in adj[node]:
            in_degree[nxt] -= 1
            if in_degree[nxt] == 0:
                heapq.heappush(heap, nxt)

    cycle_nodes = tuple(sorted(fid for fid, deg in in_degree.items() if deg > 0))
    if cycle_nodes:
        errors.append(
            DagError(
                code="CYCLE_DETECTED",
                feature_id=cycle_nodes[0],
                related_feature_ids=cycle_nodes,
                message=f"Dependency cycle detected involving nodes: {', '.join(cycle_nodes)}",
            )
        )

    # DR-6 check: primary family F1..F7 cannot depend (directly or transitively) on DOWNSTREAM_MODEL
    # Propagate reachability from all DOWNSTREAM_MODEL nodes via BFS in O(|V| + |E|)
    downstream_roots = [fid for fid, sp in by_id.items() if sp.family == "DOWNSTREAM_MODEL"]
    reached_from_downstream: set[str] = set()
    queue: list[str] = list(downstream_roots)
    head = 0
    while head < len(queue):
        cur = queue[head]
        head += 1
        for nxt in adj[cur]:
            if nxt not in reached_from_downstream:
                reached_from_downstream.add(nxt)
                queue.append(nxt)

    for fid in sorted(reached_from_downstream):
        if by_id[fid].family in _PRIMARY_FAMILIES:
            direct_ds = tuple(
                sorted(
                    up
                    for up in by_id[fid].upstream_feature_ids
                    if up in by_id and (by_id[up].family == "DOWNSTREAM_MODEL" or up in reached_from_downstream)
                )
            )
            errors.append(
                DagError(
                    code="DOWNSTREAM_TO_PRIMARY_FORBIDDEN",
                    feature_id=fid,
                    related_feature_ids=direct_ds,
                    message=(
                        f"Primary feature {fid!r} ({by_id[fid].family}) depends directly or transitively "
                        f"on DOWNSTREAM_MODEL"
                    ),
                )
            )

    return DagVerificationResult(
        valid=len(errors) == 0,
        topological_order=tuple(topo_order) if not cycle_nodes else (),
        cycle_nodes=cycle_nodes,
        errors=tuple(errors),
    )


@dataclass(frozen=True)
class EffectiveRankDiagnostics:
    """Spectral redundancy diagnostics (N_eff participation ratio & Roy-Vetterli entropy rank)."""

    sample_size_t: int
    feature_count_f: int
    status: RedundancyStatus
    n_eff_participation_ratio: float | None
    n_entropy_effective_rank: float | None
    max_off_diag_abs_corr: float | None
    ledoit_wolf_shrinkage_alpha: float | None
    higham_projected: bool
    eigenvalues: tuple[float, ...]
    warnings: tuple[str, ...]
    reason_codes: tuple[str, ...]


def project_nearest_correlation_higham(
    corr_matrix: np.ndarray,
    *,
    tol: float = 1e-12,
    max_iter: int = 100,
) -> tuple[np.ndarray, bool]:
    """Higham (2002) alternating projections with Dykstra correction onto PSD correlation matrices."""
    a = np.asarray(corr_matrix, dtype=np.float64)
    a = 0.5 * (a + a.T)
    eigvals = np.linalg.eigvalsh(a)
    diag_err = float(np.max(np.abs(np.diag(a) - 1.0)))
    if float(np.min(eigvals)) >= PSD_EIG_TOL and diag_err <= 1e-12:
        clean = np.clip(a, -1.0, 1.0)
        np.fill_diagonal(clean, 1.0)
        return clean, False

    y = a.copy()
    ds = np.zeros_like(a)
    for _ in range(max_iter):
        r = y - ds
        w, v = np.linalg.eigh(0.5 * (r + r.T))
        w_pos = np.maximum(w, 0.0)
        x = (v * w_pos) @ v.T
        x = 0.5 * (x + x.T)
        ds = x - r
        y_next = x.copy()
        np.fill_diagonal(y_next, 1.0)
        if float(np.linalg.norm(y_next - y, ord="fro")) <= tol * max(1.0, float(np.linalg.norm(y_next, ord="fro"))):
            y = y_next
            break
        y = y_next

    # Final spectral clip + symmetric congruence D * X * D guarantees exact PSD & unit diagonal
    w_f, v_f = np.linalg.eigh(0.5 * (y + y.T))
    if float(np.min(w_f)) < 0.0:
        w_f = np.maximum(w_f, 0.0)
        x_psd = (v_f * w_f) @ v_f.T
        x_psd = 0.5 * (x_psd + x_psd.T)
        d = np.diag(x_psd)
        inv_sqrt_d = np.where(d > 0.0, 1.0 / np.sqrt(np.maximum(d, 1e-30)), 0.0)
        y = (x_psd * inv_sqrt_d[:, None]) * inv_sqrt_d[None, :]
        y = 0.5 * (y + y.T)
        np.fill_diagonal(y, 1.0)
    y = np.clip(y, -1.0, 1.0)
    np.fill_diagonal(y, 1.0)
    return y, True


def compute_effective_rank_from_correlation(
    corr_matrix: np.ndarray | Sequence[Sequence[float]],
    sample_size_t: int,
    *,
    shrinkage_alpha: float = 0.0,
) -> EffectiveRankDiagnostics:
    """Compute participation ratio N_eff and entropy effective rank from a correlation matrix."""
    arr = np.asarray(corr_matrix, dtype=np.float64)
    if arr.ndim != 2 or arr.shape[0] != arr.shape[1] or arr.shape[0] < 2 or not np.all(np.isfinite(arr)):
        return EffectiveRankDiagnostics(
            sample_size_t=int(sample_size_t),
            feature_count_f=int(arr.shape[0]) if arr.ndim >= 1 else 0,
            status="INSUFFICIENT_SAMPLE",
            n_eff_participation_ratio=None,
            n_entropy_effective_rank=None,
            max_off_diag_abs_corr=None,
            ledoit_wolf_shrinkage_alpha=None,
            higham_projected=False,
            eigenvalues=(),
            warnings=(),
            reason_codes=("INVALID_MATRIX_DIMENSIONS",),
        )
    f = int(arr.shape[0])
    if sample_size_t < REDUNDANCY_MIN_SAMPLE_T:
        return EffectiveRankDiagnostics(
            sample_size_t=int(sample_size_t),
            feature_count_f=f,
            status="INSUFFICIENT_SAMPLE",
            n_eff_participation_ratio=None,
            n_entropy_effective_rank=None,
            max_off_diag_abs_corr=None,
            ledoit_wolf_shrinkage_alpha=None,
            higham_projected=False,
            eigenvalues=(),
            warnings=(),
            reason_codes=("INSUFFICIENT_SAMPLE_LT_60",),
        )
    if not (math.isfinite(shrinkage_alpha) and 0.0 <= shrinkage_alpha <= 1.0):
        raise ValueError(f"shrinkage_alpha must be in [0, 1], got {shrinkage_alpha!r}")

    sym = 0.5 * (arr + arr.T)
    off_mask = ~np.eye(f, dtype=bool)
    max_off = float(np.max(np.abs(sym[off_mask])))

    psd_corr, projected = project_nearest_correlation_higham(sym)
    shrunk = (1.0 - shrinkage_alpha) * psd_corr + shrinkage_alpha * np.eye(f, dtype=np.float64)
    shrunk = 0.5 * (shrunk + shrunk.T)

    eigs = np.linalg.eigvalsh(shrunk)[::-1]
    eigs_clean = np.where((eigs < 0.0) & (eigs > -1e-12), 0.0, np.maximum(0.0, eigs))
    sum_lam = float(np.sum(eigs_clean))
    sum_lam_sq = float(np.sum(eigs_clean * eigs_clean))
    if sum_lam <= 0.0 or sum_lam_sq <= 0.0:
        return EffectiveRankDiagnostics(
            sample_size_t=int(sample_size_t),
            feature_count_f=f,
            status="INSUFFICIENT_SAMPLE",
            n_eff_participation_ratio=None,
            n_entropy_effective_rank=None,
            max_off_diag_abs_corr=max_off,
            ledoit_wolf_shrinkage_alpha=shrinkage_alpha,
            higham_projected=projected,
            eigenvalues=(),
            warnings=(),
            reason_codes=("ZERO_VARIANCE_FEATURE",),
        )

    n_eff = (sum_lam * sum_lam) / sum_lam_sq
    probs = eigs_clean / sum_lam
    pos_p = probs[probs > 0.0]
    entropy = float(-np.sum(pos_p * np.log(pos_p)))
    n_entropy = float(math.exp(entropy))

    warnings_list: list[str] = []
    reasons: list[str] = []
    status: RedundancyStatus = "VALID"
    if sample_size_t < REDUNDANCY_VALID_SAMPLE_T:
        status = "LOW_SAMPLE_WARNING"
        warnings_list.append("LOW_SAMPLE_LT_252")
        reasons.append("LOW_SAMPLE_LT_252")
    if projected:
        reasons.append("HIGHAM_PSD_PROJECTED")
    if shrinkage_alpha > 0.0:
        reasons.append("SHRINKAGE_APPLIED")
    if not reasons:
        reasons.append("OK")

    return EffectiveRankDiagnostics(
        sample_size_t=int(sample_size_t),
        feature_count_f=f,
        status=status,
        n_eff_participation_ratio=float(n_eff),
        n_entropy_effective_rank=float(n_entropy),
        max_off_diag_abs_corr=max_off,
        ledoit_wolf_shrinkage_alpha=float(shrinkage_alpha),
        higham_projected=projected,
        eigenvalues=tuple(float(x) for x in eigs_clean),
        warnings=tuple(warnings_list),
        reason_codes=tuple(dict.fromkeys(reasons)),
    )


def compute_effective_rank_diagnostics(
    matrix_t_by_f: np.ndarray | Sequence[Sequence[float]],
    *,
    shrinkage_alpha_override: float | None = None,
) -> EffectiveRankDiagnostics:
    """Spearman correlation + Higham PSD projection + analytical Ledoit-Wolf shrinkage -> N_eff."""
    raw = np.asarray(matrix_t_by_f, dtype=np.float64)
    if raw.ndim != 2 or raw.shape[0] == 0 or raw.shape[1] < 2:
        f_dim = int(raw.shape[1]) if raw.ndim == 2 else 0
        return EffectiveRankDiagnostics(
            sample_size_t=0,
            feature_count_f=f_dim,
            status="INSUFFICIENT_SAMPLE",
            n_eff_participation_ratio=None,
            n_entropy_effective_rank=None,
            max_off_diag_abs_corr=None,
            ledoit_wolf_shrinkage_alpha=None,
            higham_projected=False,
            eigenvalues=(),
            warnings=(),
            reason_codes=("INVALID_MATRIX_DIMENSIONS",),
        )

    finite_row_mask = np.all(np.isfinite(raw), axis=1)
    dropped = int(raw.shape[0] - np.sum(finite_row_mask))
    valid = raw[finite_row_mask]
    t_valid, f = int(valid.shape[0]), int(valid.shape[1])

    if t_valid < REDUNDANCY_MIN_SAMPLE_T:
        rc: list[str] = ["INSUFFICIENT_SAMPLE_LT_60"]
        if dropped > 0:
            rc.append("NON_FINITE_ROWS_DROPPED")
        return EffectiveRankDiagnostics(
            sample_size_t=t_valid,
            feature_count_f=f,
            status="INSUFFICIENT_SAMPLE",
            n_eff_participation_ratio=None,
            n_entropy_effective_rank=None,
            max_off_diag_abs_corr=None,
            ledoit_wolf_shrinkage_alpha=None,
            higham_projected=False,
            eigenvalues=(),
            warnings=(),
            reason_codes=tuple(rc),
        )

    # Exact average-rank Spearman standardization: mean 0, population variance 1
    z_mat = np.empty((t_valid, f), dtype=np.float64)
    mean_rank = 0.5 * (t_valid + 1.0)
    for col in range(f):
        ranks = rankdata(valid[:, col], method="average")
        centered = ranks - mean_rank
        ss = float(np.dot(centered, centered))
        if not math.isfinite(ss) or ss <= 0.0:
            return EffectiveRankDiagnostics(
                sample_size_t=t_valid,
                feature_count_f=f,
                status="INSUFFICIENT_SAMPLE",
                n_eff_participation_ratio=None,
                n_entropy_effective_rank=None,
                max_off_diag_abs_corr=None,
                ledoit_wolf_shrinkage_alpha=None,
                higham_projected=False,
                eigenvalues=(),
                warnings=(),
                reason_codes=("ZERO_VARIANCE_FEATURE",),
            )
        z_mat[:, col] = centered * math.sqrt(float(t_valid) / ss)

    spearman_corr = (z_mat.T @ z_mat) / float(t_valid)
    spearman_corr = np.clip(0.5 * (spearman_corr + spearman_corr.T), -1.0, 1.0)
    np.fill_diagonal(spearman_corr, 1.0)

    if shrinkage_alpha_override is not None:
        if not (math.isfinite(shrinkage_alpha_override) and 0.0 <= shrinkage_alpha_override <= 1.0):
            raise ValueError(f"shrinkage_alpha_override must be in [0, 1], got {shrinkage_alpha_override!r}")
        alpha = float(shrinkage_alpha_override)
    else:
        # Ledoit-Wolf (2004) analytical shrinkage toward I_F on Spearman correlation
        pi_hat = 0.0
        gamma_hat = 0.0
        inv_t2 = 1.0 / float(t_valid * t_valid)
        for i in range(f):
            zi = z_mat[:, i]
            for j in range(i + 1, f):
                rij = float(spearman_corr[i, j])
                diff = zi * z_mat[:, j] - rij
                pi_hat += 2.0 * float(np.dot(diff, diff)) * inv_t2
                gamma_hat += 2.0 * rij * rij
        alpha = 1.0 if gamma_hat <= 1e-15 else max(0.0, min(1.0, pi_hat / gamma_hat))

    res = compute_effective_rank_from_correlation(spearman_corr, t_valid, shrinkage_alpha=alpha)
    if dropped > 0:
        return EffectiveRankDiagnostics(
            sample_size_t=res.sample_size_t,
            feature_count_f=res.feature_count_f,
            status=res.status,
            n_eff_participation_ratio=res.n_eff_participation_ratio,
            n_entropy_effective_rank=res.n_entropy_effective_rank,
            max_off_diag_abs_corr=res.max_off_diag_abs_corr,
            ledoit_wolf_shrinkage_alpha=res.ledoit_wolf_shrinkage_alpha,
            higham_projected=res.higham_projected,
            eigenvalues=res.eigenvalues,
            warnings=res.warnings,
            reason_codes=tuple(dict.fromkeys((*res.reason_codes, "NON_FINITE_ROWS_DROPPED"))),
        )
    return res
