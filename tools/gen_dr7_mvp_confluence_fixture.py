#!/usr/bin/env python3
"""
Pieza F2-4 — Oráculo independiente en Python 3 stdlib para MVP Determinista DR-7:
  - FeatureRegistry + Validador DAG acíclico de Kahn (unicidad, ancestros, regla DR-6
    anti-circularidad DOWNSTREAM_MODEL -> F1..F7, orden topológico lexicográfico).
  - Vector Estructurado de 8 Familias Económicas con regla HardMax intra-familia,
    cobertura aplicable vs. sistémica, cotas deterministas de Manski e índice de contradicción.
  - Diagnóstico de Redundancia Espectral N_eff: correlación de Spearman exacta con rangos
    promedio en empates, descomposición simétrica de Jacobi en Python puro, proyección PSD
    tipo Higham, contracción analítica Ledoit-Wolf hacia I_F, Participation Ratio N_eff y
    Rango Efectivo Entrópico (Roy & Vetterli 2007).
  - Fusión Visual de Zonas en 4 Planos (TACTICAL_STRUCTURE, MACRO_ANCHOR, DERIVATIVES_WALL,
    SESSION_EXTREME) por componentes conexas espaciales, HardMax por familia única,
    presupuesto visual estricto (<= 4 tácticas, <= 2 macro) e histéresis anti-parpadeo.

Restricciones estrictas:
  - Solo librería estándar de Python (`hashlib`, `json`, `math`, `pathlib`, `typing`).
  - Cero red, cero reloj actual, cero importación o ejecución de código TypeScript.
  - Serialización determinista UTF-8, LF, `allow_nan=False`, `sort_keys=True`, `indent=2`.
"""

from __future__ import annotations

import hashlib
import json
import math
from pathlib import Path
from typing import Any

ECONOMIC_FAMILY_IDS: tuple[str, ...] = (
    "F1_PRICE_TREND",
    "F2_VOLUME_PARTICIPATION",
    "F3_STRUCTURE_COST_BASIS",
    "F4A_REALIZED_VOLATILITY",
    "F4B_DERIVATIVES_POSITIONING",
    "F5_MACRO_CATALYSTS",
    "F6_CROSS_SECTIONAL_CONTEXT",
    "F7_MICROSTRUCTURE_LIQUIDITY",
)

VISUAL_PLANES: tuple[str, ...] = (
    "TACTICAL_STRUCTURE",
    "MACRO_ANCHOR",
    "DERIVATIVES_WALL",
    "SESSION_EXTREME",
)

REDUNDANCY_MIN_SAMPLE_T = 60
REDUNDANCY_VALID_SAMPLE_T = 252
JACOBI_TOL = 1e-13
PSD_NEG_EIG_TOL = -1e-12
HIGHAM_TOL = 1e-12
HIGHAM_MAX_ITER = 100


def to_nullable(x: float) -> float | None:
    if not math.isfinite(x):
        return None
    if x == 0.0:
        return 0.0
    return float(x)


def dedupe_str(items: list[str]) -> list[str]:
    out: list[str] = []
    for item in items:
        if item not in out:
            out.append(item)
    return out


# =============================================================================
# 1. Oráculo Independiente — Validador DAG Acíclico de Kahn (DR-6 / DR-7)
# =============================================================================


def py_validate_feature_dag(definitions: list[dict[str, Any]]) -> dict[str, Any]:
    errors: list[dict[str, Any]] = []
    nodes: dict[str, dict[str, Any]] = {}

    for d in definitions:
        fid = str(d["featureId"])
        if fid in nodes:
            errors.append(
                {
                    "code": "DUPLICATE_FEATURE_ID",
                    "featureId": fid,
                    "relatedFeatureIds": [fid],
                }
            )
            continue
        nodes[fid] = d

    adj: dict[str, list[str]] = {fid: [] for fid in nodes}
    indeg: dict[str, int] = {fid: 0 for fid in nodes}

    for fid, d in nodes.items():
        seen_up: set[str] = set()
        for up in d["upstreamFeatureIds"]:
            up_id = str(up)
            if up_id not in nodes:
                errors.append(
                    {
                        "code": "UNKNOWN_UPSTREAM_FEATURE",
                        "featureId": fid,
                        "relatedFeatureIds": [up_id],
                    }
                )
                continue
            if up_id in seen_up:
                continue
            seen_up.add(up_id)
            adj[up_id].append(fid)
            indeg[fid] += 1

    sorted_ids = sorted(nodes.keys())

    # Regla DR-6: ninguna familia primaria (F1..F7) puede depender directa o transitivamente de DOWNSTREAM_MODEL
    for fid in sorted_ids:
        d = nodes[fid]
        if d["family"] == "DOWNSTREAM_MODEL":
            continue
        visited: set[str] = set()
        stack: list[str] = [str(u) for u in d["upstreamFeatureIds"]]
        forbidden: list[str] = []
        while stack:
            cur = stack.pop()
            if cur in visited:
                continue
            visited.add(cur)
            up_node = nodes.get(cur)
            if up_node is None:
                continue
            if up_node["family"] == "DOWNSTREAM_MODEL":
                forbidden.append(cur)
            for nxt in up_node["upstreamFeatureIds"]:
                nxt_s = str(nxt)
                if nxt_s not in visited:
                    stack.append(nxt_s)
        if forbidden:
            forbidden.sort()
            errors.append(
                {
                    "code": "DOWNSTREAM_TO_PRIMARY_FORBIDDEN",
                    "featureId": fid,
                    "relatedFeatureIds": forbidden,
                }
            )

    # Kahn determinista con cola ordenada lexicográficamente
    ready: list[str] = [fid for fid in sorted_ids if indeg[fid] == 0]
    topo: list[str] = []
    while ready:
        ready.sort()
        cur = ready.pop(0)
        topo.append(cur)
        for dep in adj[cur]:
            indeg[dep] -= 1
            if indeg[dep] == 0:
                ready.append(dep)

    cycle_nodes: list[str] = []
    if len(topo) < len(nodes):
        ordered_set = set(topo)
        cycle_nodes = [fid for fid in sorted_ids if fid not in ordered_set]
        errors.append(
            {
                "code": "CYCLE_DETECTED",
                "featureId": cycle_nodes[0] if cycle_nodes else "",
                "relatedFeatureIds": cycle_nodes,
            }
        )

    valid = len(errors) == 0
    return {
        "valid": valid,
        "topologicalOrder": topo if valid else [],
        "cycleNodes": cycle_nodes,
        "errorCodes": [e["code"] for e in errors],
        "errors": errors,
    }


def canonical_qot_registry() -> list[dict[str, Any]]:
    return [
        {
            "featureId": "f1_ema_ribbon_alignment",
            "version": "1.0.0",
            "family": "F1_PRICE_TREND",
            "upstreamFeatureIds": [],
            "regimeTag": "CONTEXT_ONLY",
            "executionAuthorized": False,
        },
        {
            "featureId": "f1_mtf_structure_regime",
            "version": "1.0.0",
            "family": "F1_PRICE_TREND",
            "upstreamFeatureIds": ["f1_ema_ribbon_alignment"],
            "regimeTag": "CONTEXT_ONLY",
            "executionAuthorized": False,
        },
        {
            "featureId": "f2_rvol_session_normalized",
            "version": "1.0.0",
            "family": "F2_VOLUME_PARTICIPATION",
            "upstreamFeatureIds": [],
            "regimeTag": "CONTEXT_ONLY",
            "executionAuthorized": False,
        },
        {
            "featureId": "f2_vwma_participation_delta",
            "version": "1.0.0",
            "family": "F2_VOLUME_PARTICIPATION",
            "upstreamFeatureIds": ["f2_rvol_session_normalized"],
            "regimeTag": "CONTEXT_ONLY",
            "executionAuthorized": False,
        },
        {
            "featureId": "f3_canonical_avwap_anchor",
            "version": "1.0.0",
            "family": "F3_STRUCTURE_COST_BASIS",
            "upstreamFeatureIds": [],
            "regimeTag": "PRODUCTION",
            "executionAuthorized": False,
        },
        {
            "featureId": "f3_session_key_levels",
            "version": "1.0.0",
            "family": "F3_STRUCTURE_COST_BASIS",
            "upstreamFeatureIds": [],
            "regimeTag": "PRODUCTION",
            "executionAuthorized": False,
        },
        {
            "featureId": "f3_multi_horizon_vp_nodes",
            "version": "1.0.0",
            "family": "F3_STRUCTURE_COST_BASIS",
            "upstreamFeatureIds": ["f2_rvol_session_normalized"],
            "regimeTag": "CONTEXT_ONLY",
            "executionAuthorized": False,
        },
        {
            "featureId": "f4a_realized_vol_5m_rth",
            "version": "1.0.0",
            "family": "F4A_REALIZED_VOLATILITY",
            "upstreamFeatureIds": [],
            "regimeTag": "PRODUCTION",
            "executionAuthorized": False,
        },
        {
            "featureId": "f4a_yang_zhang_daily_vol",
            "version": "1.0.0",
            "family": "F4A_REALIZED_VOLATILITY",
            "upstreamFeatureIds": [],
            "regimeTag": "PRODUCTION",
            "executionAuthorized": False,
        },
        {
            "featureId": "f4b_dealer_gex_gamma_wall",
            "version": "1.0.0",
            "family": "F4B_DERIVATIVES_POSITIONING",
            "upstreamFeatureIds": [],
            "regimeTag": "CONTEXT_ONLY",
            "executionAuthorized": False,
        },
        {
            "featureId": "f4b_iv_surface_vrp_spread",
            "version": "1.0.0",
            "family": "F4B_DERIVATIVES_POSITIONING",
            "upstreamFeatureIds": ["f4a_realized_vol_5m_rth"],
            "regimeTag": "CONTEXT_ONLY",
            "executionAuthorized": False,
        },
        {
            "featureId": "f5_vix_skew_macro_regime",
            "version": "1.0.0",
            "family": "F5_MACRO_CATALYSTS",
            "upstreamFeatureIds": [],
            "regimeTag": "CONTEXT_ONLY",
            "executionAuthorized": False,
        },
        {
            "featureId": "f5_ccl_loo_benchmark_basis",
            "version": "1.0.0",
            "family": "F5_MACRO_CATALYSTS",
            "upstreamFeatureIds": [],
            "regimeTag": "PRODUCTION",
            "executionAuthorized": False,
        },
        {
            "featureId": "f6_sector_relative_strength",
            "version": "1.0.0",
            "family": "F6_CROSS_SECTIONAL_CONTEXT",
            "upstreamFeatureIds": ["f1_ema_ribbon_alignment"],
            "regimeTag": "CONTEXT_ONLY",
            "executionAuthorized": False,
        },
        {
            "featureId": "f7_walk_the_book_pretrade_cost",
            "version": "1.0.0",
            "family": "F7_MICROSTRUCTURE_LIQUIDITY",
            "upstreamFeatureIds": [],
            "regimeTag": "PRODUCTION",
            "executionAuthorized": False,
        },
        {
            "featureId": "f7_l1_ofi_experiment",
            "version": "1.0.0",
            "family": "F7_MICROSTRUCTURE_LIQUIDITY",
            "upstreamFeatureIds": [],
            "regimeTag": "EXPERIMENT_ONLY",
            "executionAuthorized": False,
        },
        {
            "featureId": "f7_byma_l2_mlofi_experiment",
            "version": "1.0.0",
            "family": "F7_MICROSTRUCTURE_LIQUIDITY",
            "upstreamFeatureIds": [],
            "regimeTag": "EXPERIMENT_ONLY",
            "executionAuthorized": False,
        },
        {
            "featureId": "dm_structured_confluence_vector",
            "version": "1.0.0",
            "family": "DOWNSTREAM_MODEL",
            "upstreamFeatureIds": [
                "f1_mtf_structure_regime",
                "f2_vwma_participation_delta",
                "f3_canonical_avwap_anchor",
                "f3_session_key_levels",
                "f4a_realized_vol_5m_rth",
                "f4b_dealer_gex_gamma_wall",
                "f5_vix_skew_macro_regime",
                "f6_sector_relative_strength",
                "f7_walk_the_book_pretrade_cost",
            ],
            "regimeTag": "CONTEXT_ONLY",
            "executionAuthorized": False,
        },
        {
            "featureId": "dm_visual_zone_merger_4plane",
            "version": "1.0.0",
            "family": "DOWNSTREAM_MODEL",
            "upstreamFeatureIds": [
                "f3_canonical_avwap_anchor",
                "f3_session_key_levels",
                "f3_multi_horizon_vp_nodes",
                "f4b_dealer_gex_gamma_wall",
                "dm_structured_confluence_vector",
            ],
            "regimeTag": "CONTEXT_ONLY",
            "executionAuthorized": False,
        },
    ]


# =============================================================================
# 2. Oráculo Independiente — Vector de 8 Familias con HardMax + Manski
# =============================================================================


def py_compute_structured_family_vector(
    observations: list[dict[str, Any]],
    supported_families: list[str] | None = None,
) -> dict[str, Any]:
    supported_set = (
        set(supported_families)
        if supported_families is not None
        else set(ECONOMIC_FAMILY_IDS)
    )
    reasons: list[str] = []
    grouped: dict[str, list[dict[str, Any]]] = {fam: [] for fam in ECONOMIC_FAMILY_IDS}
    for obs in observations:
        fam = str(obs["family"])
        if fam in grouped:
            grouped[fam].append(obs)

    family_results: dict[str, dict[str, Any]] = {}
    app_fam_count = 0
    obs_fam_count = 0
    strength_sum = 0.0
    bull_count = 0
    bear_count = 0

    for fam in ECONOMIC_FAMILY_IDS:
        if fam not in supported_set:
            family_results[fam] = {
                "family": fam,
                "availability": "NOT_SUPPORTED",
                "hardMaxStrength01": None,
                "dominantFeatureId": None,
                "direction": 0,
                "observedCount": 0,
                "applicableCount": 0,
            }
            continue

        bucket = grouped[fam]
        valid_obs: list[dict[str, Any]] = []
        app_obs_count = 0
        has_stale = False
        has_not_supported = False
        has_not_applicable = False

        for obs in bucket:
            avail = str(obs["availability"])
            if avail == "NOT_SUPPORTED":
                has_not_supported = True
                continue
            if avail == "NOT_APPLICABLE":
                has_not_applicable = True
                continue
            app_obs_count += 1
            if avail == "STALE":
                has_stale = True
                continue
            if avail == "MISSING":
                continue

            s_raw = obs["strength01"]
            if (
                s_raw is None
                or not isinstance(s_raw, (int, float))
                or not math.isfinite(float(s_raw))
                or float(s_raw) < 0.0
                or float(s_raw) > 1.0
            ):
                reasons.append("INVALID_STRENGTH_IGNORED")
                continue
            valid_obs.append(obs)

        if valid_obs:
            valid_sorted = sorted(
                valid_obs,
                key=lambda x: (-float(x["strength01"]), str(x["featureId"])),
            )
            dom = valid_sorted[0]
            hard_max = float(dom["strength01"])

            has_bull_tie = any(
                float(x["strength01"]) == hard_max and int(x["direction"]) == 1
                for x in valid_sorted
            )
            has_bear_tie = any(
                float(x["strength01"]) == hard_max and int(x["direction"]) == -1
                for x in valid_sorted
            )

            fam_dir = int(dom["direction"])
            if has_bull_tie and has_bear_tie:
                fam_dir = 0
                reasons.append("INTRA_FAMILY_DIRECTION_CONFLICT")

            app_fam_count += 1
            obs_fam_count += 1
            strength_sum += hard_max
            if fam_dir == 1:
                bull_count += 1
            elif fam_dir == -1:
                bear_count += 1

            family_results[fam] = {
                "family": fam,
                "availability": "OBSERVED",
                "hardMaxStrength01": hard_max,
                "dominantFeatureId": str(dom["featureId"]),
                "direction": fam_dir,
                "observedCount": len(valid_obs),
                "applicableCount": app_obs_count,
            }
            continue

        if bucket and app_obs_count == 0:
            fam_avail = (
                "NOT_SUPPORTED"
                if (has_not_supported and not has_not_applicable)
                else "NOT_APPLICABLE"
            )
        else:
            app_fam_count += 1
            fam_avail = "STALE" if has_stale else "MISSING"

        family_results[fam] = {
            "family": fam,
            "availability": fam_avail,
            "hardMaxStrength01": None,
            "dominantFeatureId": None,
            "direction": 0,
            "observedCount": 0,
            "applicableCount": app_obs_count,
        }

    app_cov = (obs_fam_count / app_fam_count) if app_fam_count > 0 else math.nan
    sys_cov = obs_fam_count / float(len(ECONOMIC_FAMILY_IDS))
    mean_s = (strength_sum / obs_fam_count) if obs_fam_count > 0 else math.nan

    if (
        not math.isfinite(app_cov)
        or app_cov == 0.0
        or not math.isfinite(mean_s)
    ):
        manski = [0.0, 1.0]
    else:
        manski = [app_cov * mean_s, app_cov * mean_s + (1.0 - app_cov)]

    dir_total = bull_count + bear_count
    contradiction = (
        (2.0 * min(bull_count, bear_count)) / dir_total
        if dir_total > 0
        else math.nan
    )

    if app_fam_count == 0:
        status = "ABSTAIN"
        reasons.append("NO_APPLICABLE_FAMILIES")
    elif obs_fam_count == 0:
        status = "ABSTAIN"
        reasons.append("NO_OBSERVED_FAMILIES")
    elif obs_fam_count < app_fam_count:
        status = "DEGRADED"
        reasons.append("PARTIAL_APPLICABLE_COVERAGE")
    else:
        status = "VALID"

    if not reasons:
        reasons.append("OK")

    return {
        "familyResults": family_results,
        "applicableFamiliesCount": app_fam_count,
        "observedFamiliesCount": obs_fam_count,
        "applicableCoverage": to_nullable(app_cov),
        "systemCoverage": to_nullable(sys_cov),
        "meanAvailableStrength01": to_nullable(mean_s),
        "prior": None,
        "manskiBoundsScale": "UNIT_0_1",
        "manskiBounds01": manski,
        "manskiWorstCaseBounds": manski,
        "bullishFamiliesCount": bull_count,
        "bearishFamiliesCount": bear_count,
        "contradictionIndex": to_nullable(contradiction),
        "status": status,
        "reasonCodes": dedupe_str(reasons),
    }


# =============================================================================
# 3. Oráculo Independiente — Spearman + Jacobi + PSD + Ledoit-Wolf + N_eff
# =============================================================================


def py_average_ranks(vals: list[float]) -> list[float]:
    n = len(vals)
    indexed = sorted(((v, i) for i, v in enumerate(vals)), key=lambda x: (x[0], x[1]))
    ranks = [0.0] * n
    i = 0
    while i < n:
        j = i
        base = indexed[i][0]
        while j + 1 < n and indexed[j + 1][0] == base:
            j += 1
        avg_r = 0.5 * (i + j) + 1.0
        for k in range(i, j + 1):
            ranks[indexed[k][1]] = avg_r
        i = j + 1
    return ranks


def py_jacobi_symmetric_eigen(
    mat: list[list[float]],
) -> tuple[list[float], list[list[float]]]:
    n = len(mat)
    a = [[float(mat[i][j]) for j in range(n)] for i in range(n)]
    for i in range(n):
        for j in range(i + 1, n):
            avg = 0.5 * (a[i][j] + a[j][i])
            a[i][j] = avg
            a[j][i] = avg

    v = [[1.0 if i == j else 0.0 for j in range(n)] for i in range(n)]
    max_iter = max(100, 100 * n * n)

    for _ in range(max_iter):
        p = 0
        q = 1
        max_off = 0.0
        for i in range(n):
            for j in range(i + 1, n):
                av = abs(a[i][j])
                if av > max_off:
                    max_off = av
                    p = i
                    q = j
        if max_off <= JACOBI_TOL:
            break

        app = a[p][p]
        aqq = a[q][q]
        apq = a[p][q]
        if apq == 0.0:
            break

        tau = (aqq - app) / (2.0 * apq)
        if tau >= 0.0:
            t = 1.0 / (tau + math.sqrt(1.0 + tau * tau))
        else:
            t = -1.0 / (-tau + math.sqrt(1.0 + tau * tau))
        c = 1.0 / math.sqrt(1.0 + t * t)
        s = t * c

        a[p][p] = app - t * apq
        a[q][q] = aqq + t * apq
        a[p][q] = 0.0
        a[q][p] = 0.0

        for k in range(n):
            if k == p or k == q:
                continue
            akp = a[k][p]
            akq = a[k][q]
            nakp = c * akp - s * akq
            nakq = s * akp + c * akq
            a[k][p] = nakp
            a[p][k] = nakp
            a[k][q] = nakq
            a[q][k] = nakq

        for k in range(n):
            vkp = v[k][p]
            vkq = v[k][q]
            v[k][p] = c * vkp - s * vkq
            v[k][q] = s * vkp + c * vkq

    order = sorted(range(n), key=lambda idx: -a[idx][idx])
    evals = [a[idx][idx] for idx in order]
    evecs = [[v[row][col] for col in order] for row in range(n)]
    return evals, evecs


def _py_symmetrize(mat: list[list[float]]) -> list[list[float]]:
    n = len(mat)
    sym = [[0.0] * n for _ in range(n)]
    for i in range(n):
        sym[i][i] = float(mat[i][i])
        for j in range(i + 1, n):
            avg = 0.5 * (float(mat[i][j]) + float(mat[j][i]))
            sym[i][j] = avg
            sym[j][i] = avg
    return sym


def _py_reconstruct_psd(
    evals: list[float],
    evecs: list[list[float]],
) -> list[list[float]]:
    n = len(evals)
    clipped = [max(0.0, lam) for lam in evals]
    x_mat = [[0.0] * n for _ in range(n)]
    for i in range(n):
        for j in range(i, n):
            s = sum(evecs[i][k] * clipped[k] * evecs[j][k] for k in range(n))
            x_mat[i][j] = s
            x_mat[j][i] = s
    return x_mat


def _py_frob_norm(mat: list[list[float]]) -> float:
    return math.sqrt(sum(val * val for row in mat for val in row))


def _py_frob_diff_norm(a: list[list[float]], b: list[list[float]]) -> float:
    n = len(a)
    total = 0.0
    for i in range(n):
        for j in range(n):
            d = a[i][j] - b[i][j]
            total += d * d
    return math.sqrt(total)


def py_project_psd_corr(
    corr: list[list[float]],
    tol: float = HIGHAM_TOL,
    max_iter: int = HIGHAM_MAX_ITER,
) -> tuple[list[list[float]], bool]:
    n = len(corr)
    a = _py_symmetrize(corr)
    evals, _ = py_jacobi_symmetric_eigen(a)
    diag_err = max(abs(a[i][i] - 1.0) for i in range(n)) if n > 0 else 0.0
    if evals[-1] >= PSD_NEG_EIG_TOL and diag_err <= 1e-12:
        clean = [
            [1.0 if i == j else max(-1.0, min(1.0, a[i][j])) for j in range(n)]
            for i in range(n)
        ]
        return clean, False

    y = [[a[i][j] for j in range(n)] for i in range(n)]
    ds = [[0.0] * n for _ in range(n)]
    for _ in range(max_iter):
        r = [[y[i][j] - ds[i][j] for j in range(n)] for i in range(n)]
        r_sym = _py_symmetrize(r)
        w, v = py_jacobi_symmetric_eigen(r_sym)
        x = _py_reconstruct_psd(w, v)
        ds = [[x[i][j] - r[i][j] for j in range(n)] for i in range(n)]
        y_next = [[1.0 if i == j else x[i][j] for j in range(n)] for i in range(n)]
        if _py_frob_diff_norm(y_next, y) <= tol * max(1.0, _py_frob_norm(y_next)):
            y = y_next
            break
        y = y_next

    y = _py_symmetrize(y)
    w_f, v_f = py_jacobi_symmetric_eigen(y)
    if w_f[-1] < 0.0:
        x_psd = _py_reconstruct_psd(w_f, v_f)
        inv_sqrt_d = [
            (1.0 / math.sqrt(max(x_psd[i][i], 1e-30))) if x_psd[i][i] > 0.0 else 0.0
            for i in range(n)
        ]
        y = _py_symmetrize(
            [
                [
                    1.0 if i == j else x_psd[i][j] * inv_sqrt_d[i] * inv_sqrt_d[j]
                    for j in range(n)
                ]
                for i in range(n)
            ]
        )

    final_mat = [
        [1.0 if i == j else max(-1.0, min(1.0, y[i][j])) for j in range(n)]
        for i in range(n)
    ]
    return final_mat, True


def py_redundancy_from_corr(
    corr: list[list[float]],
    sample_t: int,
    shrinkage_alpha: float = 0.0,
) -> dict[str, Any]:
    f = len(corr)
    if f < 2 or sample_t < REDUNDANCY_MIN_SAMPLE_T:
        return {
            "sampleSizeT": sample_t,
            "featureCountF": f,
            "status": "INSUFFICIENT_SAMPLE",
            "nEffParticipationRatio": None,
            "nEntropyEffectiveRank": None,
            "maxOffDiagAbsCorr": None,
            "ledWolfeShrinkageAlpha": None,
            "highamProjected": False,
            "eigenvalues": [],
            "reasonCodes": [
                "INVALID_MATRIX_DIMENSIONS"
                if f < 2
                else "INSUFFICIENT_SAMPLE_LT_60"
            ],
        }

    sym_corr = _py_symmetrize(corr)
    max_off = 0.0
    for i in range(f):
        for j in range(i + 1, f):
            max_off = max(max_off, abs(sym_corr[i][j]))

    psd_mat, projected = py_project_psd_corr(sym_corr)
    alpha = max(0.0, min(1.0, shrinkage_alpha))
    shrunk = [
        [1.0 if i == j else (1.0 - alpha) * psd_mat[i][j] for j in range(f)]
        for i in range(f)
    ]

    raw_evals, _ = py_jacobi_symmetric_eigen(shrunk)
    evals = [0.0 if (lam < 0.0 and lam > -1e-12) else max(0.0, lam) for lam in raw_evals]
    sum_lam = sum(evals)
    sum_lam_sq = sum(lam * lam for lam in evals)
    n_eff = (sum_lam * sum_lam) / sum_lam_sq

    entropy = 0.0
    for lam in evals:
        p = lam / sum_lam
        if p > 0.0:
            entropy -= p * math.log(p)
    n_ent = math.exp(entropy)

    reasons: list[str] = []
    status = "VALID"
    if sample_t < REDUNDANCY_VALID_SAMPLE_T:
        status = "LOW_SAMPLE_WARNING"
        reasons.append("LOW_SAMPLE_LT_252")
    if projected:
        reasons.append("HIGHAM_PSD_PROJECTED")
    if alpha > 0.0:
        reasons.append("SHRINKAGE_APPLIED")
    if not reasons:
        reasons.append("OK")

    return {
        "sampleSizeT": sample_t,
        "featureCountF": f,
        "status": status,
        "nEffParticipationRatio": to_nullable(n_eff),
        "nEntropyEffectiveRank": to_nullable(n_ent),
        "maxOffDiagAbsCorr": to_nullable(max_off),
        "ledWolfeShrinkageAlpha": to_nullable(alpha),
        "highamProjected": projected,
        "eigenvalues": [to_nullable(e) for e in evals],
        "reasonCodes": dedupe_str(reasons),
    }


def py_compute_neff_redundancy(
    matrix_t_by_f: list[list[float]],
    shrinkage_alpha_override: float | None = None,
) -> dict[str, Any]:
    if not matrix_t_by_f or len(matrix_t_by_f[0]) < 2:
        return {
            "sampleSizeT": 0,
            "featureCountF": len(matrix_t_by_f[0]) if matrix_t_by_f else 0,
            "status": "INSUFFICIENT_SAMPLE",
            "nEffParticipationRatio": None,
            "nEntropyEffectiveRank": None,
            "maxOffDiagAbsCorr": None,
            "ledWolfeShrinkageAlpha": None,
            "highamProjected": False,
            "eigenvalues": [],
            "reasonCodes": ["INVALID_MATRIX_DIMENSIONS"],
        }

    f = len(matrix_t_by_f[0])
    valid_rows = [
        row for row in matrix_t_by_f if len(row) == f and all(math.isfinite(x) for x in row)
    ]
    t_valid = len(valid_rows)
    if t_valid < REDUNDANCY_MIN_SAMPLE_T:
        return {
            "sampleSizeT": t_valid,
            "featureCountF": f,
            "status": "INSUFFICIENT_SAMPLE",
            "nEffParticipationRatio": None,
            "nEntropyEffectiveRank": None,
            "maxOffDiagAbsCorr": None,
            "ledWolfeShrinkageAlpha": None,
            "highamProjected": False,
            "eigenvalues": [],
            "reasonCodes": ["INSUFFICIENT_SAMPLE_LT_60"],
        }

    # Rangos de Spearman estandarizados a media 0 y varianza poblacional 1
    z_cols: list[list[float]] = []
    mean_r = 0.5 * (t_valid + 1.0)
    for col in range(f):
        col_vals = [row[col] for row in valid_rows]
        ranks = py_average_ranks(col_vals)
        ss = sum((r - mean_r) ** 2 for r in ranks)
        if ss <= 0.0:
            return {
                "sampleSizeT": t_valid,
                "featureCountF": f,
                "status": "INSUFFICIENT_SAMPLE",
                "nEffParticipationRatio": None,
                "nEntropyEffectiveRank": None,
                "maxOffDiagAbsCorr": None,
                "ledWolfeShrinkageAlpha": None,
                "highamProjected": False,
                "eigenvalues": [],
                "reasonCodes": ["ZERO_VARIANCE_FEATURE"],
            }
        scale = math.sqrt(t_valid / ss)
        z_cols.append([(r - mean_r) * scale for r in ranks])

    spearman = [[1.0 if i == j else 0.0 for j in range(f)] for i in range(f)]
    for i in range(f):
        for j in range(i + 1, f):
            dot = sum(z_cols[i][t] * z_cols[j][t] for t in range(t_valid))
            r = max(-1.0, min(1.0, dot / t_valid))
            spearman[i][j] = r
            spearman[j][i] = r

    if shrinkage_alpha_override is not None:
        alpha = float(shrinkage_alpha_override)
    else:
        pi_hat = 0.0
        gamma_hat = 0.0
        inv_t2 = 1.0 / (t_valid * t_valid)
        for i in range(f):
            for j in range(i + 1, f):
                rij = spearman[i][j]
                sq_err = sum(
                    (z_cols[i][t] * z_cols[j][t] - rij) ** 2 for t in range(t_valid)
                )
                pi_hat += 2.0 * sq_err * inv_t2
                gamma_hat += 2.0 * rij * rij
        alpha = 1.0 if gamma_hat <= 1e-15 else max(0.0, min(1.0, pi_hat / gamma_hat))

    return py_redundancy_from_corr(spearman, t_valid, alpha)


# =============================================================================
# 4. Oráculo Independiente — Fusión Visual en 4 Planos con Histéresis
# =============================================================================


def py_merge_visual_zones(
    zones: list[dict[str, Any]],
    config: dict[str, Any],
) -> dict[str, Any]:
    atr14 = float(config["atr14"])
    spot = float(config["spot"])
    merge_dist_atr = float(config.get("mergeDistAtr", 0.35))
    max_tac = int(config.get("maxTacticalZones", 4))
    max_mac = int(config.get("maxMacroZones", 2))
    hyst = float(config.get("hysteresisBonus", 0.08))
    prev_ids = set(str(x) for x in config.get("prevSelectedZoneIds", []))

    if not math.isfinite(atr14) or atr14 <= 0.0 or not math.isfinite(spot) or spot <= 0.0:
        return {
            "status": "ABSTAIN",
            "tacticalZones": [],
            "macroZones": [],
            "allSelectedZones": [],
            "mergedClusterCount": 0,
            "droppedCount": len(zones),
            "reasonCodes": ["INVALID_ATR_OR_SPOT"],
        }

    merge_dist_price = merge_dist_atr * atr14

    def z_center(z: dict[str, Any]) -> float:
        return 0.5 * (float(z["priceLow"]) + float(z["priceHigh"]))

    def should_merge(a: dict[str, Any], b: dict[str, Any]) -> bool:
        if float(a["priceLow"]) <= float(b["priceHigh"]) and float(b["priceLow"]) <= float(a["priceHigh"]):
            return True
        return abs(z_center(a) - z_center(b)) <= merge_dist_price + 1e-12

    def merge_tier(tier_zones: list[dict[str, Any]], tier: str) -> list[dict[str, Any]]:
        n = len(tier_zones)
        visited = [False] * n
        clusters: list[list[dict[str, Any]]] = []
        for i in range(n):
            if visited[i]:
                continue
            comp: list[dict[str, Any]] = []
            queue = [i]
            visited[i] = True
            while queue:
                idx = queue.pop(0)
                cur = tier_zones[idx]
                comp.append(cur)
                for j in range(n):
                    if not visited[j] and should_merge(cur, tier_zones[j]):
                        visited[j] = True
                        queue.append(j)
            clusters.append(comp)

        merged: list[dict[str, Any]] = []
        for comp in clusters:
            sorted_members = sorted(
                comp,
                key=lambda z: (-float(z["strength01"]), str(z["zoneId"])),
            )
            dom = sorted_members[0]
            p_low = min(float(z["priceLow"]) for z in sorted_members)
            p_high = max(float(z["priceHigh"]) for z in sorted_members)
            w_sum = sum(float(z["strength01"]) for z in sorted_members)
            if w_sum > 0.0:
                center = (
                    sum(z_center(z) * float(z["strength01"]) for z in sorted_members)
                    / w_sum
                )
            else:
                center = sum(z_center(z) for z in sorted_members) / len(sorted_members)

            fam_max: dict[str, float] = {}
            plane_set: set[str] = set()
            for z in sorted_members:
                fam = str(z["family"])
                s = float(z["strength01"])
                if fam not in fam_max or s > fam_max[fam]:
                    fam_max[fam] = s
                plane_set.add(str(z["plane"]))

            strength01 = max(fam_max.values()) if fam_max else 0.0
            member_ids = sorted(set(str(z["zoneId"]) for z in sorted_members))
            member_fams = [f for f in ECONOMIC_FAMILY_IDS if f in fam_max]
            planes = [p for p in VISUAL_PLANES if p in plane_set]

            canonical_id = str(dom["zoneId"])
            sticky = (canonical_id in prev_ids) or any(mid in prev_ids for mid in member_ids)
            eff_score = strength01 + (hyst if sticky else 0.0)
            dist_atr = abs(center - spot) / atr14

            merged.append(
                {
                    "zoneId": canonical_id,
                    "plane": str(dom["plane"]),
                    "planes": planes,
                    "tier": tier,
                    "priceLow": p_low,
                    "priceHigh": p_high,
                    "centerPrice": center,
                    "strength01": strength01,
                    "effectiveScore": eff_score,
                    "distanceToSpotAtr": dist_atr,
                    "memberZoneIds": member_ids,
                    "memberFamilies": member_fams,
                    "isStickyFromPrevFrame": sticky,
                }
            )

        merged.sort(
            key=lambda m: (
                -float(m["effectiveScore"]),
                float(m["distanceToSpotAtr"]),
                str(m["zoneId"]),
            )
        )
        return merged

    tac_raw = [z for z in zones if z["tier"] == "TACTICAL"]
    mac_raw = [z for z in zones if z["tier"] == "MACRO"]

    tac_clusters = merge_tier(tac_raw, "TACTICAL")
    mac_clusters = merge_tier(mac_raw, "MACRO")

    sel_tac = tac_clusters[:max_tac]
    sel_mac = mac_clusters[:max_mac]
    all_sel = sel_tac + sel_mac
    merged_count = len(tac_clusters) + len(mac_clusters)
    dropped = (len(tac_clusters) - len(sel_tac)) + (len(mac_clusters) - len(sel_mac))

    return {
        "status": "VALID",
        "tacticalZones": sel_tac,
        "macroZones": sel_mac,
        "allSelectedZones": all_sel,
        "mergedClusterCount": merged_count,
        "droppedCount": dropped,
        "reasonCodes": ["OK"],
    }


# =============================================================================
# 5. Generadores Deterministas de Matrices de Prueba
# =============================================================================


def lcg_stream(seed: int, count: int) -> list[float]:
    state = seed & 0x7FFFFFFF
    out: list[float] = []
    for _ in range(count):
        state = (1103515245 * state + 12345) & 0x7FFFFFFF
        # Mapeado a [-1, 1] redondeado a 6 decimales para exactitud JSON bit-a-bit
        out.append(round((state / 1073741824.0) - 1.0, 6))
    return out


def build_orthogonal_matrix(t_len: int) -> list[list[float]]:
    c0 = lcg_stream(101, t_len)
    c1 = lcg_stream(202, t_len)
    c2 = lcg_stream(303, t_len)
    c3 = lcg_stream(404, t_len)
    return [[c0[t], c1[t], c2[t], c3[t]] for t in range(t_len)]


def build_collinear_matrix(t_len: int) -> list[list[float]]:
    base = lcg_stream(777, t_len)
    eps2 = lcg_stream(888, t_len)
    eps3 = lcg_stream(999, t_len)
    rows: list[list[float]] = []
    for t in range(t_len):
        b = base[t]
        rows.append(
            [
                b,
                round(2.5 * b + 10.0, 6),
                round(b * b * b + 0.015 * eps2[t], 6),
                round(1.2 * b + 0.025 * eps3[t], 6),
            ]
        )
    return rows


def build_perfect_collinear_with_ties(t_len: int) -> list[list[float]]:
    # Incluye bloques con empates explícitos para validar rangos medios (midranks)
    rows: list[list[float]] = []
    for t in range(t_len):
        bucket = float(t // 4)
        rows.append(
            [
                bucket,
                round(3.0 * bucket - 5.0, 6),
                round(math.exp(bucket * 0.03), 6),
                round(bucket * bucket + 1.0, 6),
            ]
        )
    return rows


def build_two_block_matrix(t_len: int) -> list[list[float]]:
    g1 = lcg_stream(1111, t_len)
    g2 = lcg_stream(2222, t_len)
    n1 = lcg_stream(3333, t_len)
    n2 = lcg_stream(4444, t_len)
    n3 = lcg_stream(5555, t_len)
    n4 = lcg_stream(6666, t_len)
    rows: list[list[float]] = []
    for t in range(t_len):
        rows.append(
            [
                round(g1[t] + 0.35 * n1[t], 6),
                round(g1[t] + 0.35 * n2[t], 6),
                round(g2[t] + 0.35 * n3[t], 6),
                round(g2[t] + 0.35 * n4[t], 6),
            ]
        )
    return rows


# =============================================================================
# 6. Construcción de Escenarios y Escritura del Fixture
# =============================================================================


def build_fixture_payload() -> dict[str, Any]:
    # --- A. DAG Kahn ---
    canonical = canonical_qot_registry()
    dag_cycle_defs = [
        {
            "featureId": "feat_root",
            "version": "1.0.0",
            "family": "F1_PRICE_TREND",
            "upstreamFeatureIds": [],
            "regimeTag": "CONTEXT_ONLY",
            "executionAuthorized": False,
        },
        {
            "featureId": "feat_a",
            "version": "1.0.0",
            "family": "F1_PRICE_TREND",
            "upstreamFeatureIds": ["feat_b", "feat_root"],
            "regimeTag": "CONTEXT_ONLY",
            "executionAuthorized": False,
        },
        {
            "featureId": "feat_b",
            "version": "1.0.0",
            "family": "F2_VOLUME_PARTICIPATION",
            "upstreamFeatureIds": ["feat_a"],
            "regimeTag": "CONTEXT_ONLY",
            "executionAuthorized": False,
        },
    ]
    dag_unknown_defs = [
        {
            "featureId": "feat_child",
            "version": "1.0.0",
            "family": "F3_STRUCTURE_COST_BASIS",
            "upstreamFeatureIds": ["feat_ghost_upstream"],
            "regimeTag": "CONTEXT_ONLY",
            "executionAuthorized": False,
        }
    ]
    dag_duplicate_defs = [
        {
            "featureId": "f1_dup_feature",
            "version": "1.0.0",
            "family": "F1_PRICE_TREND",
            "upstreamFeatureIds": [],
            "regimeTag": "CONTEXT_ONLY",
            "executionAuthorized": False,
        },
        {
            "featureId": "f1_dup_feature",
            "version": "1.0.1",
            "family": "F1_PRICE_TREND",
            "upstreamFeatureIds": [],
            "regimeTag": "CONTEXT_ONLY",
            "executionAuthorized": False,
        },
    ]
    dag_dr6_direct_defs = [
        {
            "featureId": "f2_base_vol",
            "version": "1.0.0",
            "family": "F2_VOLUME_PARTICIPATION",
            "upstreamFeatureIds": [],
            "regimeTag": "CONTEXT_ONLY",
            "executionAuthorized": False,
        },
        {
            "featureId": "dm_downstream_signal",
            "version": "1.0.0",
            "family": "DOWNSTREAM_MODEL",
            "upstreamFeatureIds": ["f2_base_vol"],
            "regimeTag": "EXPERIMENT_ONLY",
            "executionAuthorized": False,
        },
        {
            "featureId": "f1_leaked_trend",
            "version": "1.0.0",
            "family": "F1_PRICE_TREND",
            "upstreamFeatureIds": ["dm_downstream_signal"],
            "regimeTag": "CONTEXT_ONLY",
            "executionAuthorized": False,
        },
    ]
    dag_dr6_transitive_defs = [
        {
            "featureId": "f2_base_vol",
            "version": "1.0.0",
            "family": "F2_VOLUME_PARTICIPATION",
            "upstreamFeatureIds": [],
            "regimeTag": "CONTEXT_ONLY",
            "executionAuthorized": False,
        },
        {
            "featureId": "dm_stage_one",
            "version": "1.0.0",
            "family": "DOWNSTREAM_MODEL",
            "upstreamFeatureIds": ["f2_base_vol"],
            "regimeTag": "EXPERIMENT_ONLY",
            "executionAuthorized": False,
        },
        {
            "featureId": "f3_intermediate",
            "version": "1.0.0",
            "family": "F3_STRUCTURE_COST_BASIS",
            "upstreamFeatureIds": ["dm_stage_one"],
            "regimeTag": "CONTEXT_ONLY",
            "executionAuthorized": False,
        },
        {
            "featureId": "f1_transitive_leak",
            "version": "1.0.0",
            "family": "F1_PRICE_TREND",
            "upstreamFeatureIds": ["f3_intermediate"],
            "regimeTag": "CONTEXT_ONLY",
            "executionAuthorized": False,
        },
    ]

    dag_cases = {
        "canonicalRegistryValid": {
            "definitions": canonical,
            "expected": py_validate_feature_dag(canonical),
        },
        "cycleAB": {
            "definitions": dag_cycle_defs,
            "expected": py_validate_feature_dag(dag_cycle_defs),
        },
        "unknownUpstream": {
            "definitions": dag_unknown_defs,
            "expected": py_validate_feature_dag(dag_unknown_defs),
        },
        "duplicateFeatureId": {
            "definitions": dag_duplicate_defs,
            "expected": py_validate_feature_dag(dag_duplicate_defs),
        },
        "downstreamToPrimaryDirect": {
            "definitions": dag_dr6_direct_defs,
            "expected": py_validate_feature_dag(dag_dr6_direct_defs),
        },
        "downstreamToPrimaryTransitive": {
            "definitions": dag_dr6_transitive_defs,
            "expected": py_validate_feature_dag(dag_dr6_transitive_defs),
        },
    }

    # --- B. Vector de 8 Familias (HardMax, BYMA_LITE, Manski, Contradiction) ---
    obs_anti_double = [
        {"featureId": "f1_feat_a", "family": "F1_PRICE_TREND", "availability": "OBSERVED", "strength01": 0.6, "direction": 1},
        {"featureId": "f1_feat_b", "family": "F1_PRICE_TREND", "availability": "OBSERVED", "strength01": 0.7, "direction": 1},
        {"featureId": "f1_feat_e", "family": "F1_PRICE_TREND", "availability": "OBSERVED", "strength01": 0.8, "direction": 1},
        {"featureId": "f1_feat_c", "family": "F1_PRICE_TREND", "availability": "OBSERVED", "strength01": 0.8, "direction": 1},
        {"featureId": "f1_feat_d", "family": "F1_PRICE_TREND", "availability": "OBSERVED", "strength01": 0.8, "direction": 1},
        {"featureId": "f2_rvol", "family": "F2_VOLUME_PARTICIPATION", "availability": "OBSERVED", "strength01": 0.5, "direction": 1},
    ]

    byma_lite_supported = [
        f for f in ECONOMIC_FAMILY_IDS if f != "F4B_DERIVATIVES_POSITIONING"
    ]
    obs_byma_lite_7 = [
        {"featureId": "f1_trend", "family": "F1_PRICE_TREND", "availability": "OBSERVED", "strength01": 0.80, "direction": 1},
        {"featureId": "f2_vol", "family": "F2_VOLUME_PARTICIPATION", "availability": "OBSERVED", "strength01": 0.65, "direction": 1},
        {"featureId": "f3_avwap", "family": "F3_STRUCTURE_COST_BASIS", "availability": "OBSERVED", "strength01": 0.90, "direction": 1},
        {"featureId": "f4a_rv", "family": "F4A_REALIZED_VOLATILITY", "availability": "OBSERVED", "strength01": 0.55, "direction": 0},
        {"featureId": "f5_ccl", "family": "F5_MACRO_CATALYSTS", "availability": "OBSERVED", "strength01": 0.70, "direction": -1},
        {"featureId": "f6_rs", "family": "F6_CROSS_SECTIONAL_CONTEXT", "availability": "OBSERVED", "strength01": 0.60, "direction": 1},
        {"featureId": "f7_wtb", "family": "F7_MICROSTRUCTURE_LIQUIDITY", "availability": "OBSERVED", "strength01": 0.75, "direction": 0},
    ]

    obs_byma_lite_partial = [
        {"featureId": "f1_trend", "family": "F1_PRICE_TREND", "availability": "OBSERVED", "strength01": 0.82, "direction": 1},
        {"featureId": "f2_vol", "family": "F2_VOLUME_PARTICIPATION", "availability": "OBSERVED", "strength01": 0.64, "direction": 1},
        {"featureId": "f3_avwap", "family": "F3_STRUCTURE_COST_BASIS", "availability": "OBSERVED", "strength01": 0.76, "direction": -1},
        {"featureId": "f4a_rv", "family": "F4A_REALIZED_VOLATILITY", "availability": "OBSERVED", "strength01": 0.58, "direction": 0},
        {"featureId": "f5_ccl", "family": "F5_MACRO_CATALYSTS", "availability": "STALE", "strength01": 0.40, "direction": 1},
        {"featureId": "f6_rs", "family": "F6_CROSS_SECTIONAL_CONTEXT", "availability": "OBSERVED", "strength01": 0.70, "direction": 1},
        {"featureId": "f7_wtb", "family": "F7_MICROSTRUCTURE_LIQUIDITY", "availability": "MISSING", "strength01": 0.0, "direction": 0},
    ]

    def make_8_dir_obs(dirs: list[int], strengths: list[float]) -> list[dict[str, Any]]:
        return [
            {
                "featureId": f"feat_{i}_{fam.lower()}",
                "family": fam,
                "availability": "OBSERVED",
                "strength01": strengths[i],
                "direction": dirs[i],
            }
            for i, fam in enumerate(ECONOMIC_FAMILY_IDS)
        ]

    obs_4v4 = make_8_dir_obs(
        [1, 1, 1, 1, -1, -1, -1, -1],
        [0.8, 0.7, 0.9, 0.6, 0.75, 0.65, 0.85, 0.55],
    )
    obs_4v0 = make_8_dir_obs(
        [1, 1, 1, 1, 0, 0, 0, 0],
        [0.8, 0.7, 0.9, 0.6, 0.5, 0.4, 0.3, 0.2],
    )
    obs_3v1 = make_8_dir_obs(
        [1, 1, 1, -1, 0, 0, 0, 0],
        [0.8, 0.7, 0.9, 0.6, 0.5, 0.4, 0.3, 0.2],
    )
    obs_0v0 = [
        {"featureId": "f1_neutral", "family": "F1_PRICE_TREND", "availability": "OBSERVED", "strength01": 0.6, "direction": 0},
        {"featureId": "f4a_neutral", "family": "F4A_REALIZED_VOLATILITY", "availability": "OBSERVED", "strength01": 0.4, "direction": 0},
    ]
    obs_conflict_invalid = [
        {"featureId": "f1_alpha", "family": "F1_PRICE_TREND", "availability": "OBSERVED", "strength01": 0.85, "direction": 1},
        {"featureId": "f1_beta", "family": "F1_PRICE_TREND", "availability": "OBSERVED", "strength01": 0.85, "direction": -1},
        {"featureId": "f1_out_of_range", "family": "F1_PRICE_TREND", "availability": "OBSERVED", "strength01": 1.25, "direction": 1},
        {"featureId": "f2_ok", "family": "F2_VOLUME_PARTICIPATION", "availability": "OBSERVED", "strength01": 0.70, "direction": 1},
        {"featureId": "f3_ok", "family": "F3_STRUCTURE_COST_BASIS", "availability": "OBSERVED", "strength01": 0.80, "direction": 1},
        {"featureId": "f4a_ok", "family": "F4A_REALIZED_VOLATILITY", "availability": "OBSERVED", "strength01": 0.60, "direction": 1},
        {"featureId": "f4b_ok", "family": "F4B_DERIVATIVES_POSITIONING", "availability": "OBSERVED", "strength01": 0.75, "direction": 1},
        {"featureId": "f5_ok", "family": "F5_MACRO_CATALYSTS", "availability": "OBSERVED", "strength01": 0.50, "direction": 1},
        {"featureId": "f6_ok", "family": "F6_CROSS_SECTIONAL_CONTEXT", "availability": "OBSERVED", "strength01": 0.65, "direction": 1},
        {"featureId": "f7_ok", "family": "F7_MICROSTRUCTURE_LIQUIDITY", "availability": "OBSERVED", "strength01": 0.55, "direction": 1},
    ]

    family_vector_cases = {
        "antiDoubleCountF1": {
            "observations": obs_anti_double,
            "supportedFamilies": list(ECONOMIC_FAMILY_IDS),
            "expected": py_compute_structured_family_vector(obs_anti_double, list(ECONOMIC_FAMILY_IDS)),
        },
        "bymaLiteSevenObserved": {
            "observations": obs_byma_lite_7,
            "supportedFamilies": byma_lite_supported,
            "expected": py_compute_structured_family_vector(obs_byma_lite_7, byma_lite_supported),
        },
        "bymaLitePartialCoverage": {
            "observations": obs_byma_lite_partial,
            "supportedFamilies": byma_lite_supported,
            "expected": py_compute_structured_family_vector(obs_byma_lite_partial, byma_lite_supported),
        },
        "contradictionFourVsFour": {
            "observations": obs_4v4,
            "supportedFamilies": list(ECONOMIC_FAMILY_IDS),
            "expected": py_compute_structured_family_vector(obs_4v4, list(ECONOMIC_FAMILY_IDS)),
        },
        "contradictionFourVsZero": {
            "observations": obs_4v0,
            "supportedFamilies": list(ECONOMIC_FAMILY_IDS),
            "expected": py_compute_structured_family_vector(obs_4v0, list(ECONOMIC_FAMILY_IDS)),
        },
        "contradictionThreeVsOne": {
            "observations": obs_3v1,
            "supportedFamilies": list(ECONOMIC_FAMILY_IDS),
            "expected": py_compute_structured_family_vector(obs_3v1, list(ECONOMIC_FAMILY_IDS)),
        },
        "contradictionNoneDirectional": {
            "observations": obs_0v0,
            "supportedFamilies": ["F1_PRICE_TREND", "F4A_REALIZED_VOLATILITY"],
            "expected": py_compute_structured_family_vector(
                obs_0v0, ["F1_PRICE_TREND", "F4A_REALIZED_VOLATILITY"]
            ),
        },
        "intraFamilyConflictAndInvalidStrength": {
            "observations": obs_conflict_invalid,
            "supportedFamilies": list(ECONOMIC_FAMILY_IDS),
            "expected": py_compute_structured_family_vector(
                obs_conflict_invalid, list(ECONOMIC_FAMILY_IDS)
            ),
        },
    }

    # --- C. Redundancia Espectral N_eff ---
    mat_ortho_260 = build_orthogonal_matrix(260)
    mat_collinear_260 = build_collinear_matrix(260)
    mat_perfect_ties_260 = build_perfect_collinear_with_ties(260)
    mat_two_blocks_260 = build_two_block_matrix(260)
    mat_low_100 = mat_two_blocks_260[:100]
    mat_insuff_50 = mat_two_blocks_260[:50]

    non_psd_3x3 = [
        [1.0, 0.9, 0.9],
        [0.9, 1.0, -0.9],
        [0.9, -0.9, 1.0],
    ]
    non_psd_4x4 = [
        [1.0, 0.95, 0.95, 0.2],
        [0.95, 1.0, -0.85, 0.3],
        [0.95, -0.85, 1.0, -0.4],
        [0.2, 0.3, -0.4, 1.0],
    ]

    redundancy_cases = {
        "orthogonalValidT260F4": {
            "matrixTbyF": mat_ortho_260,
            "shrinkageAlphaOverride": None,
            "expected": py_compute_neff_redundancy(mat_ortho_260, None),
        },
        "orthogonalUnshrunkT260F4": {
            "matrixTbyF": mat_ortho_260,
            "shrinkageAlphaOverride": 0.0,
            "expected": py_compute_neff_redundancy(mat_ortho_260, 0.0),
        },
        "collinearValidT260F4": {
            "matrixTbyF": mat_collinear_260,
            "shrinkageAlphaOverride": None,
            "expected": py_compute_neff_redundancy(mat_collinear_260, None),
        },
        "perfectCollinearTiesAlphaZeroT260F4": {
            "matrixTbyF": mat_perfect_ties_260,
            "shrinkageAlphaOverride": 0.0,
            "expected": py_compute_neff_redundancy(mat_perfect_ties_260, 0.0),
        },
        "twoBlocksModerateCorrT260F4": {
            "matrixTbyF": mat_two_blocks_260,
            "shrinkageAlphaOverride": None,
            "expected": py_compute_neff_redundancy(mat_two_blocks_260, None),
        },
        "lowSampleWarningT100F4": {
            "matrixTbyF": mat_low_100,
            "shrinkageAlphaOverride": None,
            "expected": py_compute_neff_redundancy(mat_low_100, None),
        },
        "insufficientSampleT50F4": {
            "matrixTbyF": mat_insuff_50,
            "shrinkageAlphaOverride": None,
            "expected": py_compute_neff_redundancy(mat_insuff_50, None),
        },
    }

    psd_corr_cases = {
        "nonPsdSymmetric3x3": {
            "corrMatrix": non_psd_3x3,
            "sampleSizeT": 260,
            "shrinkageAlpha": 0.0,
            "expected": py_redundancy_from_corr(non_psd_3x3, 260, 0.0),
        },
        "nonPsdGeneral4x4WithShrinkage": {
            "corrMatrix": non_psd_4x4,
            "sampleSizeT": 260,
            "shrinkageAlpha": 0.1,
            "expected": py_redundancy_from_corr(non_psd_4x4, 260, 0.1),
        },
    }

    # --- D. Fusión Visual en 4 Planos con Histéresis ---
    twelve_zones = [
        # Cluster táctico 1 (alrededor de 100.2, distancia <= 0.70): 3 zonas, 2 de F3 (HardMax) + 1 de F4B
        {"zoneId": "z_t1_avwap", "plane": "TACTICAL_STRUCTURE", "tier": "TACTICAL", "family": "F3_STRUCTURE_COST_BASIS", "priceLow": 99.9, "priceHigh": 100.3, "strength01": 0.86, "direction": 1},
        {"zoneId": "z_t1_vpoc", "plane": "TACTICAL_STRUCTURE", "tier": "TACTICAL", "family": "F3_STRUCTURE_COST_BASIS", "priceLow": 100.1, "priceHigh": 100.5, "strength01": 0.72, "direction": 1},
        {"zoneId": "z_t1_gex", "plane": "DERIVATIVES_WALL", "tier": "TACTICAL", "family": "F4B_DERIVATIVES_POSITIONING", "priceLow": 100.0, "priceHigh": 100.4, "strength01": 0.80, "direction": 1},
        # Cluster táctico 2 (alrededor de 102.0): 2 zonas en SESSION_EXTREME + TACTICAL_STRUCTURE
        {"zoneId": "z_t2_pdh", "plane": "SESSION_EXTREME", "tier": "TACTICAL", "family": "F3_STRUCTURE_COST_BASIS", "priceLow": 101.8, "priceHigh": 102.1, "strength01": 0.78, "direction": -1},
        {"zoneId": "z_t2_rvol", "plane": "TACTICAL_STRUCTURE", "tier": "TACTICAL", "family": "F2_VOLUME_PARTICIPATION", "priceLow": 102.2, "priceHigh": 102.5, "strength01": 0.65, "direction": -1},
        # Cluster táctico 3 (97.5): DERIVATIVES_WALL
        {"zoneId": "z_t3_putwall", "plane": "DERIVATIVES_WALL", "tier": "TACTICAL", "family": "F4B_DERIVATIVES_POSITIONING", "priceLow": 97.2, "priceHigh": 97.8, "strength01": 0.82, "direction": 1},
        # Cluster táctico 4 (104.5): SESSION_EXTREME
        {"zoneId": "z_t4_orh", "plane": "SESSION_EXTREME", "tier": "TACTICAL", "family": "F3_STRUCTURE_COST_BASIS", "priceLow": 104.3, "priceHigh": 104.7, "strength01": 0.70, "direction": -1},
        # Cluster táctico 5 (95.0): debería caer por presupuesto (<= 4 tácticas)
        {"zoneId": "z_t5_ema", "plane": "TACTICAL_STRUCTURE", "tier": "TACTICAL", "family": "F1_PRICE_TREND", "priceLow": 94.8, "priceHigh": 95.2, "strength01": 0.62, "direction": 1},
        # Cluster macro 1 (alrededor de 101.0): 2 zonas MACRO_ANCHOR + DERIVATIVES_WALL
        {"zoneId": "z_m1_ytd_avwap", "plane": "MACRO_ANCHOR", "tier": "MACRO", "family": "F3_STRUCTURE_COST_BASIS", "priceLow": 100.7, "priceHigh": 101.2, "strength01": 0.90, "direction": 1},
        {"zoneId": "z_m1_opex_wall", "plane": "DERIVATIVES_WALL", "tier": "MACRO", "family": "F4B_DERIVATIVES_POSITIONING", "priceLow": 101.0, "priceHigh": 101.4, "strength01": 0.74, "direction": 1},
        # Cluster macro 2 (92.0): MACRO_ANCHOR
        {"zoneId": "z_m2_ccl_shelf", "plane": "MACRO_ANCHOR", "tier": "MACRO", "family": "F5_MACRO_CATALYSTS", "priceLow": 91.5, "priceHigh": 92.5, "strength01": 0.80, "direction": 1},
        # Cluster macro 3 (110.0): debería caer por presupuesto (<= 2 macro)
        {"zoneId": "z_m3_far_anchor", "plane": "MACRO_ANCHOR", "tier": "MACRO", "family": "F3_STRUCTURE_COST_BASIS", "priceLow": 109.5, "priceHigh": 110.5, "strength01": 0.68, "direction": -1},
    ]
    twelve_cfg = {
        "atr14": 2.0,
        "spot": 100.0,
        "mergeDistAtr": 0.35,
        "maxTacticalZones": 4,
        "maxMacroZones": 2,
        "hysteresisBonus": 0.08,
        "prevSelectedZoneIds": [],
    }

    hyst_base_zones = [
        {"zoneId": "z_tac_1", "plane": "TACTICAL_STRUCTURE", "tier": "TACTICAL", "family": "F3_STRUCTURE_COST_BASIS", "priceLow": 99.5, "priceHigh": 100.0, "strength01": 0.90},
        {"zoneId": "z_tac_2", "plane": "DERIVATIVES_WALL", "tier": "TACTICAL", "family": "F4B_DERIVATIVES_POSITIONING", "priceLow": 104.5, "priceHigh": 105.0, "strength01": 0.85},
        {"zoneId": "z_tac_3", "plane": "SESSION_EXTREME", "tier": "TACTICAL", "family": "F3_STRUCTURE_COST_BASIS", "priceLow": 94.5, "priceHigh": 95.0, "strength01": 0.80},
        {"zoneId": "z_tac_sticky", "plane": "TACTICAL_STRUCTURE", "tier": "TACTICAL", "family": "F2_VOLUME_PARTICIPATION", "priceLow": 109.5, "priceHigh": 110.0, "strength01": 0.70},
    ]
    hyst_cfg = {
        "atr14": 2.0,
        "spot": 100.0,
        "mergeDistAtr": 0.35,
        "maxTacticalZones": 4,
        "maxMacroZones": 2,
        "hysteresisBonus": 0.08,
        "prevSelectedZoneIds": ["z_tac_1", "z_tac_2", "z_tac_3", "z_tac_sticky"],
    }
    hyst_plus_003_zones = hyst_base_zones + [
        {"zoneId": "z_tac_challenger_003", "plane": "SESSION_EXTREME", "tier": "TACTICAL", "family": "F1_PRICE_TREND", "priceLow": 89.5, "priceHigh": 90.0, "strength01": 0.73},
    ]
    hyst_plus_015_zones = hyst_base_zones + [
        {"zoneId": "z_tac_challenger_015", "plane": "SESSION_EXTREME", "tier": "TACTICAL", "family": "F1_PRICE_TREND", "priceLow": 89.5, "priceHigh": 90.0, "strength01": 0.85},
    ]
    invalid_atr_cfg = {
        "atr14": 0.0,
        "spot": 100.0,
        "mergeDistAtr": 0.35,
        "maxTacticalZones": 4,
        "maxMacroZones": 2,
        "hysteresisBonus": 0.08,
        "prevSelectedZoneIds": [],
    }

    visual_zone_cases = {
        "twelveRawZonesFourPlanesBudget": {
            "zones": twelve_zones,
            "config": twelve_cfg,
            "expected": py_merge_visual_zones(twelve_zones, twelve_cfg),
        },
        "hysteresisRetainsOnPlus003": {
            "zones": hyst_plus_003_zones,
            "config": hyst_cfg,
            "expected": py_merge_visual_zones(hyst_plus_003_zones, hyst_cfg),
        },
        "hysteresisYieldsOnPlus015": {
            "zones": hyst_plus_015_zones,
            "config": hyst_cfg,
            "expected": py_merge_visual_zones(hyst_plus_015_zones, hyst_cfg),
        },
        "invalidAtrAbstain": {
            "zones": hyst_base_zones,
            "config": invalid_atr_cfg,
            "expected": py_merge_visual_zones(hyst_base_zones, invalid_atr_cfg),
        },
    }

    payload = {
        "dagCases": dag_cases,
        "familyVectorCases": family_vector_cases,
        "redundancyCases": redundancy_cases,
        "psdCorrCases": psd_corr_cases,
        "visualZoneCases": visual_zone_cases,
    }
    canonical_bytes = json.dumps(
        payload,
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
        allow_nan=False,
    ).encode("utf-8")
    payload_sha256 = hashlib.sha256(canonical_bytes).hexdigest()

    return {
        "schemaVersion": "dr7-mvp-confluence-reference-v1",
        "generator": "tools/gen_dr7_mvp_confluence_fixture.py",
        "tolerance": 1e-9,
        "payloadSha256": payload_sha256,
        "payload": payload,
    }


def main() -> None:
    repo_root = Path(__file__).resolve().parents[1]
    out_path = repo_root / "fixtures" / "dr7_mvp_confluence_reference.json"
    out_path.parent.mkdir(parents=True, exist_ok=True)
    doc = build_fixture_payload()
    serialized = (
        json.dumps(
            doc,
            indent=2,
            sort_keys=True,
            ensure_ascii=False,
            allow_nan=False,
        )
        + "\n"
    )
    out_path.write_bytes(serialized.encode("utf-8"))
    print(f"Wrote {out_path} ({len(serialized.encode('utf-8'))} bytes, sha256={doc['payloadSha256']})")


if __name__ == "__main__":
    main()
