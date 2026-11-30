#!/usr/bin/env python3
"""
Pieza F2-4 — Generador de fixture de paridad directa contra el oráculo sellado
`research/validation_harness/` (`dag.py` y `causal.py`).

Cubre los casos exactos de `research/validation_harness/tests/test_validation_harness.py`
más escenarios extendidos de Higham-Dykstra (3x3 y 4x4 indefinidas, asimétrica con
diagonal no unitaria), DAG canónico de 15 nodos (harness) y 19 nodos (QOT), e invariantes
PIT (`validate_pit_invariants`).

Restricciones:
  - Cero red, cero reloj actual, cero importación o ejecución de código TypeScript.
  - Serialización determinista UTF-8, LF, `allow_nan=False`, `sort_keys=True`, `indent=2`.
"""

from __future__ import annotations

import hashlib
import json
import sys
from pathlib import Path
from typing import Any

import numpy as np

REPO_ROOT = Path(__file__).resolve().parent.parent
HARNESS_SRC = REPO_ROOT / "research" / "validation_harness" / "src"
if str(HARNESS_SRC) not in sys.path:
    sys.path.insert(0, str(HARNESS_SRC))

from validation_harness.causal import validate_pit_invariants  # noqa: E402
from validation_harness.dag import (  # noqa: E402
    ECONOMIC_FAMILIES,
    FeatureRegistry,
    FeatureSpec,
    compute_effective_rank_diagnostics,
    compute_effective_rank_from_correlation,
    project_nearest_correlation_higham,
    verify_feature_dag,
)


def _spec_to_ts_dict(spec: FeatureSpec) -> dict[str, Any]:
    return {
        "featureId": spec.feature_id,
        "version": spec.version,
        "family": spec.family,
        "upstreamFeatureIds": list(spec.upstream_feature_ids),
        "regimeTag": spec.regime_tag,
        "executionAuthorized": spec.execution_authorized,
    }


def _dag_result_to_dict(specs: list[FeatureSpec]) -> dict[str, Any]:
    res = verify_feature_dag(specs)
    return {
        "definitions": [_spec_to_ts_dict(s) for s in specs],
        "expected": {
            "valid": res.valid,
            "topologicalOrder": list(res.topological_order) if res.valid else [],
            "cycleNodes": list(res.cycle_nodes),
            "errorCodes": [e.code for e in res.errors],
            "errorFeatureIds": [e.feature_id for e in res.errors],
        },
    }


def _qot_19_specs() -> list[FeatureSpec]:
    return [
        FeatureSpec("f1_ema_ribbon_alignment", "1.0.0", "F1_PRICE_TREND", (), "CONTEXT_ONLY", False),
        FeatureSpec(
            "f1_mtf_structure_regime",
            "1.0.0",
            "F1_PRICE_TREND",
            ("f1_ema_ribbon_alignment",),
            "CONTEXT_ONLY",
            False,
        ),
        FeatureSpec("f2_rvol_session_normalized", "1.0.0", "F2_VOLUME_PARTICIPATION", (), "CONTEXT_ONLY", False),
        FeatureSpec(
            "f2_vwma_participation_delta",
            "1.0.0",
            "F2_VOLUME_PARTICIPATION",
            ("f2_rvol_session_normalized",),
            "CONTEXT_ONLY",
            False,
        ),
        FeatureSpec("f3_canonical_avwap_anchor", "1.0.0", "F3_STRUCTURE_COST_BASIS", (), "PRODUCTION", False),
        FeatureSpec("f3_session_key_levels", "1.0.0", "F3_STRUCTURE_COST_BASIS", (), "PRODUCTION", False),
        FeatureSpec(
            "f3_multi_horizon_vp_nodes",
            "1.0.0",
            "F3_STRUCTURE_COST_BASIS",
            ("f2_rvol_session_normalized",),
            "CONTEXT_ONLY",
            False,
        ),
        FeatureSpec("f4a_realized_vol_5m_rth", "1.0.0", "F4A_REALIZED_VOLATILITY", (), "PRODUCTION", False),
        FeatureSpec("f4a_yang_zhang_daily_vol", "1.0.0", "F4A_REALIZED_VOLATILITY", (), "PRODUCTION", False),
        FeatureSpec("f4b_dealer_gex_gamma_wall", "1.0.0", "F4B_DERIVATIVES_POSITIONING", (), "CONTEXT_ONLY", False),
        FeatureSpec(
            "f4b_iv_surface_vrp_spread",
            "1.0.0",
            "F4B_DERIVATIVES_POSITIONING",
            ("f4a_realized_vol_5m_rth",),
            "CONTEXT_ONLY",
            False,
        ),
        FeatureSpec("f5_vix_skew_macro_regime", "1.0.0", "F5_MACRO_CATALYSTS", (), "CONTEXT_ONLY", False),
        FeatureSpec("f5_ccl_loo_benchmark_basis", "1.0.0", "F5_MACRO_CATALYSTS", (), "PRODUCTION", False),
        FeatureSpec(
            "f6_sector_relative_strength",
            "1.0.0",
            "F6_CROSS_SECTIONAL_CONTEXT",
            ("f1_ema_ribbon_alignment",),
            "CONTEXT_ONLY",
            False,
        ),
        FeatureSpec(
            "f7_walk_the_book_pretrade_cost",
            "1.0.0",
            "F7_MICROSTRUCTURE_LIQUIDITY",
            (),
            "PRODUCTION",
            False,
        ),
        FeatureSpec(
            "f7_l1_ofi_experiment",
            "1.0.0",
            "F7_MICROSTRUCTURE_LIQUIDITY",
            (),
            "EXPERIMENT_ONLY",
            False,
        ),
        FeatureSpec(
            "f7_byma_l2_mlofi_experiment",
            "1.0.0",
            "F7_MICROSTRUCTURE_LIQUIDITY",
            (),
            "EXPERIMENT_ONLY",
            False,
        ),
        FeatureSpec(
            "dm_structured_confluence_vector",
            "1.0.0",
            "DOWNSTREAM_MODEL",
            (
                "f1_mtf_structure_regime",
                "f2_vwma_participation_delta",
                "f3_canonical_avwap_anchor",
                "f3_session_key_levels",
                "f4a_realized_vol_5m_rth",
                "f4b_dealer_gex_gamma_wall",
                "f5_vix_skew_macro_regime",
                "f6_sector_relative_strength",
                "f7_walk_the_book_pretrade_cost",
            ),
            "CONTEXT_ONLY",
            False,
        ),
        FeatureSpec(
            "dm_visual_zone_merger_4plane",
            "1.0.0",
            "DOWNSTREAM_MODEL",
            (
                "f3_canonical_avwap_anchor",
                "f3_session_key_levels",
                "f3_multi_horizon_vp_nodes",
                "f4b_dealer_gex_gamma_wall",
                "dm_structured_confluence_vector",
            ),
            "CONTEXT_ONLY",
            False,
        ),
    ]


def _eff_rank_to_dict(res: Any) -> dict[str, Any]:
    return {
        "sampleSizeT": res.sample_size_t,
        "featureCountF": res.feature_count_f,
        "status": res.status,
        "nEffParticipationRatio": res.n_eff_participation_ratio,
        "nEntropyEffectiveRank": res.n_entropy_effective_rank,
        "maxOffDiagAbsCorr": res.max_off_diag_abs_corr,
        "ledWolfeShrinkageAlpha": res.ledoit_wolf_shrinkage_alpha,
        "highamProjected": res.higham_projected,
        "eigenvalues": list(res.eigenvalues),
        "reasonCodes": list(res.reason_codes),
    }


def _pit_row_to_ts(row: dict[str, Any]) -> dict[str, Any]:
    out: dict[str, Any] = {}
    mapping = {
        "open": "open",
        "high": "high",
        "low": "low",
        "close": "close",
        "volume": "volume",
        "bar_closed": "barClosed",
        "effective_avail_utc": "effectiveAvailUtc",
        "emit_utc": "emitUtc",
    }
    for py_k, ts_k in mapping.items():
        if py_k in row:
            out[ts_k] = row[py_k]
    return out


def _pit_case_to_dict(rows: list[dict[str, Any]], strict_ohlc: bool = True) -> dict[str, Any]:
    rep = validate_pit_invariants(rows, strict_ohlc_envelope=strict_ohlc)
    return {
        "strictOhlcEnvelope": strict_ohlc,
        "records": [_pit_row_to_ts(r) for r in rows],
        "expected": {
            "valid": rep.valid,
            "rowsChecked": rep.rows_checked,
            "violationCounts": dict(sorted(rep.violation_counts.items())),
            "violations": [
                {"rowIndex": v.row_index, "code": v.code}
                for v in rep.violations
            ],
        },
    }


def build_payload() -> dict[str, Any]:
    # 1. DAG cases evaluated directly by validation_harness.dag.verify_feature_dag
    harness_canonical = list(FeatureRegistry.canonical_qot_registry().all_specs())
    qot_19 = _qot_19_specs()

    dag_cases = {
        "harnessCanonical15NodeRegistry": _dag_result_to_dict(harness_canonical),
        "qotCanonical19NodeRegistry": _dag_result_to_dict(qot_19),
        "missingUpstream": _dag_result_to_dict(
            [FeatureSpec("f_child", "1.0.0", "F1_PRICE_TREND", ("nonexistent_parent",))]
        ),
        "twoNodeCycle": _dag_result_to_dict(
            [
                FeatureSpec("a", "1.0.0", "F1_PRICE_TREND", ("b",)),
                FeatureSpec("b", "1.0.0", "F2_VOLUME_PARTICIPATION", ("a",)),
            ]
        ),
        "selfLoop": _dag_result_to_dict(
            [FeatureSpec("s_self", "1.0.0", "F1_PRICE_TREND", ("s_self",))]
        ),
        "downstreamDirectAndTransitiveLeak": _dag_result_to_dict(
            [
                FeatureSpec("f1_base", "1.0.0", "F1_PRICE_TREND", ()),
                FeatureSpec("dm_model", "1.0.0", "DOWNSTREAM_MODEL", ("f1_base",)),
                FeatureSpec("f3_direct_leak", "1.0.0", "F3_STRUCTURE_COST_BASIS", ("dm_model",)),
                FeatureSpec(
                    "f6_transitive_leak",
                    "1.0.0",
                    "F6_CROSS_SECTIONAL_CONTEXT",
                    ("f3_direct_leak",),
                ),
            ]
        ),
    }

    # 2. Effective rank cases from test_validation_harness.py (PCG64 seed=7 exact draws)
    rng = np.random.default_rng(np.random.PCG64(7))
    mat_59 = rng.normal(size=(59, 4))
    mat_120 = rng.normal(size=(120, 4))
    mat_300 = rng.normal(size=(300, 4))

    effective_rank_cases = {
        "pcg64Seed7T59F4": {
            "matrixTbyF": mat_59.tolist(),
            "expected": _eff_rank_to_dict(compute_effective_rank_diagnostics(mat_59)),
        },
        "pcg64Seed7T120F4": {
            "matrixTbyF": mat_120.tolist(),
            "expected": _eff_rank_to_dict(compute_effective_rank_diagnostics(mat_120)),
        },
        "pcg64Seed7T300F4": {
            "matrixTbyF": mat_300.tolist(),
            "expected": _eff_rank_to_dict(compute_effective_rank_diagnostics(mat_300)),
        },
    }

    # 3. Higham-Dykstra PSD projection + effective rank cases
    indef_3x3 = np.array(
        [
            [1.0, 0.9, 0.9],
            [0.9, 1.0, -0.9],
            [0.9, -0.9, 1.0],
        ],
        dtype=np.float64,
    )
    indef_4x4 = np.array(
        [
            [1.0, 0.92, 0.85, -0.80],
            [0.92, 1.0, 0.88, 0.75],
            [0.85, 0.88, 1.0, -0.85],
            [-0.80, 0.75, -0.85, 1.0],
        ],
        dtype=np.float64,
    )
    asym_non_unit_3x3 = np.array(
        [
            [1.05, 0.95, 0.80],
            [0.85, 0.96, -0.88],
            [0.92, -0.92, 1.04],
        ],
        dtype=np.float64,
    )

    def _build_higham_case(mat: np.ndarray, sample_t: int, alpha: float) -> dict[str, Any]:
        proj_mat, was_proj = project_nearest_correlation_higham(mat)
        diag = compute_effective_rank_from_correlation(mat, sample_size_t=sample_t, shrinkage_alpha=alpha)
        return {
            "corrMatrix": mat.tolist(),
            "sampleSizeT": sample_t,
            "shrinkageAlpha": alpha,
            "expectedProjectedMatrix": proj_mat.tolist(),
            "expectedProjectedFlag": was_proj,
            "expectedDiagnostics": _eff_rank_to_dict(diag),
        }

    higham_cases = {
        "harnessIndef3x3": _build_higham_case(indef_3x3, 300, 0.0),
        "indef4x4Unshrunk": _build_higham_case(indef_4x4, 260, 0.0),
        "indef4x4WithShrinkage01": _build_higham_case(indef_4x4, 260, 0.1),
        "asymmetricNonUnitDiag3x3": _build_higham_case(asym_non_unit_3x3, 300, 0.05),
    }

    # 4. PIT invariant cases from test_validation_harness.py + real UTC epoch seconds
    good_rows = [
        {
            "open": 100.0,
            "high": 102.0,
            "low": 99.0,
            "close": 101.0,
            "volume": 1000.0,
            "bar_closed": True,
            "effective_avail_utc": 1000,
            "emit_utc": 1000,
        },
        {
            "open": 101.0,
            "high": 103.0,
            "low": 100.5,
            "close": 102.0,
            "volume": 0.0,
            "bar_closed": True,
            "effective_avail_utc": 2000,
            "emit_utc": 2060,
        },
    ]
    bad_rows = [
        {
            "open": 100.0,
            "high": 98.0,
            "low": 99.0,
            "close": 98.5,
            "volume": -5.0,
            "bar_closed": False,
            "effective_avail_utc": 3000,
            "emit_utc": 2000,
        }
    ]
    ohlc_envelope_rows = [
        {
            "open": 105.0,
            "high": 102.0,
            "low": 99.0,
            "close": 97.5,
            "volume": 500.0,
            "bar_closed": True,
            "effective_avail_utc": 1764432000,
            "emit_utc": 1764432060,
        }
    ]
    missing_ts_rows = [
        {
            "open": 100.0,
            "high": 102.0,
            "low": 99.0,
            "close": 101.0,
            "volume": 250.0,
            "bar_closed": True,
        }
    ]
    real_epoch_rows = [
        {
            "open": 520.0,
            "high": 523.5,
            "low": 519.25,
            "close": 522.75,
            "volume": 48200.0,
            "bar_closed": True,
            "effective_avail_utc": 1764432000,
            "emit_utc": 1764432060,
        }
    ]

    pit_cases = {
        "harnessGoodRows": _pit_case_to_dict(good_rows, strict_ohlc=True),
        "harnessBadRowAllViolations": _pit_case_to_dict(bad_rows, strict_ohlc=True),
        "ohlcEnvelopeStrict": _pit_case_to_dict(ohlc_envelope_rows, strict_ohlc=True),
        "ohlcEnvelopeRelaxed": _pit_case_to_dict(ohlc_envelope_rows, strict_ohlc=False),
        "missingPitTimestamps": _pit_case_to_dict(missing_ts_rows, strict_ohlc=True),
        "realEpochUtcSeconds": _pit_case_to_dict(real_epoch_rows, strict_ohlc=True),
    }

    return {
        "economicFamilies": list(ECONOMIC_FAMILIES),
        "dagCases": dag_cases,
        "effectiveRankCases": effective_rank_cases,
        "highamCases": higham_cases,
        "pitCases": pit_cases,
    }


def main() -> None:
    payload = build_payload()
    canonical_payload = json.dumps(
        payload,
        sort_keys=True,
        separators=(",", ":"),
        allow_nan=False,
    ).encode("utf-8")
    payload_sha256 = hashlib.sha256(canonical_payload).hexdigest()

    document = {
        "schemaVersion": "dr7-validation-harness-parity-reference-v1",
        "generator": "tools/gen_dr7_validation_harness_parity_fixture.py",
        "oraclePackage": "research/validation_harness",
        "tolerance": 1e-9,
        "payloadSha256": payload_sha256,
        "payload": payload,
    }

    out_path = REPO_ROOT / "fixtures" / "dr7_validation_harness_parity_reference.json"
    serialized = json.dumps(document, indent=2, sort_keys=True, allow_nan=False) + "\n"
    out_path.write_bytes(serialized.encode("utf-8"))
    file_sha = hashlib.sha256(serialized.encode("utf-8")).hexdigest()
    print(f"Wrote {out_path} ({len(serialized.encode('utf-8'))} bytes, sha256={file_sha})")


if __name__ == "__main__":
    main()
