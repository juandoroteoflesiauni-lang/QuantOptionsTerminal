"""Deterministic Institutional Anchor Significance Score (IASS) engine — synced with Pieza P0-3.

Pure mathematical scoring with explicit feature provenance, causal availability checks,
intra-pillar effective weights ``e_j = a_j * w_j * cov_j``, strict separation of
``applicable_coverage`` vs ``system_coverage`` (``data_coverage``), and prior-free
deterministic Manski worst-case partial-identification bounds ``[manski_lower, manski_upper]``.
"""

from __future__ import annotations

import math
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator
from scipy.special import ndtr

PillarKey = Literal["M", "D", "F", "S"]
PillarApplicability = Literal["APPLICABLE", "NOT_SUPPORTED", "NOT_APPLICABLE"]
PillarFreshness = Literal["FRESH", "STALE"]
PillarAvailability = Literal[
    "OBSERVED_COMPLETE",
    "OBSERVED_PARTIAL",
    "MISSING",
    "STALE",
    "NOT_SUPPORTED",
    "NOT_APPLICABLE",
]
IassTier = Literal["TIER_1", "TIER_2", "NOISE", "INSUFFICIENT_DATA"]
IassStatus = Literal["OK", "PARTIAL_COVERAGE", "INSUFFICIENT_DATA"]

FAMILY_PRIOR_REGISTRY: dict[str, tuple[float, str, str]] = {
    # (prior, spec_status, note)
    "IPO_DIRECT": (0.90, "APPROVED_SPEC", "Direct listing / IPO primary day"),
    "INDEX_REBAL": (0.80, "APPROVED_SPEC", "Verified index constituent addition/removal"),
    "SECONDARY_OFFERING": (0.75, "APPROVED_SPEC", "Confirmed executed offering (never bare S-3 shelf)"),
    "EARNINGS_BLOWOUT": (0.70, "APPROVED_SPEC", "Confirmed earnings move >= 1.25x ex-ante implied"),
    "EARNINGS_INLINE": (0.70, "APPROVED_SPEC", "Negative control: earnings move < 0.75x ex-ante implied"),
    "POST_OPEX": (0.65, "APPROVED_SPEC", "First session post OpEx with expiring_gex_share >= 0.25"),
    "CALENDAR_YTD": (0.65, "APPROVED_SPEC", "First RTH session of calendar year"),
    "CALENDAR_QTD": (0.65, "APPROVED_SPEC", "First RTH session of calendar quarter"),
    "MACRO_EVENT": (0.60, "APPROVED_SPEC", "US Tier-1 macro release"),
    "MACRO_SHOCK": (0.60, "APPROVED_MAPPED_FROM_MACRO_EVENT", "US_ETF >= 2023 macro surprise/WHAM shock"),
    "CALENDAR_MTD": (0.40, "APPROVED_SPEC", "First RTH session of calendar month"),
    "CALENDAR_WTD": (0.40, "APPROVED_SPEC", "First RTH session of calendar week"),
    "STRUCTURAL": (0.25, "APPROVED_SPEC", "Generic technical structural anchor"),
    "VOLUME_CLIMAX": (0.25, "APPROVED_MAPPED_FROM_STRUCTURAL", "Causal OHLCV range >= 1.8*ATR + extreme close"),
    "BREAKAWAY_GAP": (0.25, "APPROVED_MAPPED_FROM_STRUCTURAL", "Causal session gap >= 1.8*ATR + extreme close"),
    "SWING_CAUSAL": (0.25, "APPROVED_MAPPED_FROM_STRUCTURAL", "Causal swing ATR 2.0, k_min=2, anchor_rvol_z >= 1.5"),
    "SWING_NO_RVOL": (0.25, "APPROVED_MAPPED_FROM_STRUCTURAL", "Negative control: swing without RVOL confirmation"),
    "OPTIONS_FLOW_SHOCK": (0.35, "APPROVED_SPEC", "Unusual OPRA OI/Vol shock; sealed neutral prior"),
    "EX_DIVIDEND_REGULAR": (0.15, "APPROVED_SPEC", "Negative control: recurring dividend < 1.5% prev close"),
}


class IassConfig(BaseModel):
    """Frozen, validated P0-3 IASS weights and thresholds (prior-free Manski formulation)."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    config_version: str = "iass_v2_sealed_2026_11_25"
    weight_M: float = Field(default=0.30, ge=0.0, le=1.0)
    weight_D: float = Field(default=0.30, ge=0.0, le=1.0)
    weight_F: float = Field(default=0.20, ge=0.0, le=1.0)
    weight_S: float = Field(default=0.20, ge=0.0, le=1.0)

    # Prior shrinkage completely removed under P0-3 (kept strictly None)
    prior: None = None
    tier_1_min: float = Field(default=70.0, ge=0.0, le=100.0)
    tier_2_min: float = Field(default=45.0, ge=0.0, le=100.0)
    min_applicable_coverage: float | None = Field(default=None, ge=0.0, le=1.0)

    # Subcomponent scales
    float_turnover_scale: float = Field(default=0.03, gt=0.0)
    d_move_logistic_k: float = Field(default=2.5, gt=0.0)
    d_shock_scale: float = Field(default=2.0, gt=0.0)
    s_gap_scale: float = Field(default=1.5, gt=0.0)
    s_disp_scale: float = Field(default=2.0, gt=0.0)

    # Sealed sub-weights (summing strictly to 1.00 within each pillar; full 4 subweights for D)
    m_subweights: dict[str, float] = Field(
        default_factory=lambda: {"M_rvol": 0.50, "M_float": 0.30, "M_auction": 0.20}
    )
    d_subweights: dict[str, float] = Field(
        default_factory=lambda: {"D_move": 0.45, "D_shock": 0.25, "D_iv": 0.20, "D_term": 0.10}
    )
    s_subweights: dict[str, float] = Field(
        default_factory=lambda: {"S_gap": 0.50, "S_disp": 0.50}
    )

    surprise_floor: float = Field(default=0.05, gt=0.0)
    surprise_tanh_scale: float = Field(default=0.50, gt=0.0)
    surprise_blend_weight: float = Field(default=0.20, ge=0.0, le=1.0)

    @model_validator(mode="after")
    def _validate_weights(self) -> IassConfig:
        total = self.weight_M + self.weight_D + self.weight_F + self.weight_S
        if abs(total - 1.0) > 1e-9:
            raise ValueError(
                f"Base pillar weights must sum to 1.0 within 1e-9, got {total:.12f}"
            )
        if self.tier_2_min >= self.tier_1_min:
            raise ValueError("tier_2_min must be strictly less than tier_1_min")
        if self.min_applicable_coverage is not None and not (
            math.isfinite(self.min_applicable_coverage) and 0.0 <= self.min_applicable_coverage <= 1.0
        ):
            raise ValueError(
                f"min_applicable_coverage must be finite in [0, 1], got {self.min_applicable_coverage!r}"
            )
        for group_name, weights in (
            ("m_subweights", self.m_subweights),
            ("d_subweights", self.d_subweights),
            ("s_subweights", self.s_subweights),
        ):
            for k, v in weights.items():
                if not (math.isfinite(v) and v >= 0.0):
                    raise ValueError(f"{group_name}[{k!r}] must be finite >= 0, got {v!r}")
        if abs(sum(self.m_subweights.values()) - 1.0) > 1e-9:
            raise ValueError("m_subweights must sum to 1.0")
        if abs(sum(self.d_subweights.values()) - 1.0) > 1e-9:
            raise ValueError("d_subweights must sum to 1.0")
        if abs(sum(self.s_subweights.values()) - 1.0) > 1e-9:
            raise ValueError("s_subweights must sum to 1.0")
        return self


class IassFeatures(BaseModel):
    """Input feature vector with explicit point-in-time availability & structural applicability."""

    model_config = ConfigDict(extra="forbid")

    family: str
    polarity: Literal["LONG", "SHORT", "NEUTRAL"] = "NEUTRAL"
    feature_asof: int

    # Structural market applicability & freshness (P0-3)
    market_profile: str | None = None
    derivatives_supported: bool | None = None
    pillar_applicability: dict[PillarKey, PillarApplicability] | None = None
    pillar_freshness: dict[PillarKey, PillarFreshness] | None = None

    # Derivatives coverage & provenance
    orats_opra_covered: bool = True
    oi_source: str | None = None

    # Pillar M — Participation & Liquidity
    rvol_z: float | None = None
    float_turnover_pct: float | None = None
    float_is_pit: bool = False
    float_asof_utc_s: int | None = None
    allow_non_pit_float_sensitivity: bool = False
    auction_ratio_z: float | None = None

    # Pillar D — Derivatives Repricing
    realized_return: float | None = None
    realized_return_start_ts_utc_s: int | None = None
    implied_move_dec: float | None = None
    implied_move_available_at_utc_s: int | None = None
    oi_gex_shock: float | None = None
    iv_change_z: float | None = None
    term_transition_score: float | None = None

    # Pillar F — Catalyst & Mandate
    catalyst_data_available: bool = True
    actual_value: float | None = None
    estimated_value: float | None = None
    surprise_is_pit_verified: bool = False
    surprise_available_at_utc_s: int | None = None

    # Pillar S — Structural Displacement
    gap_atr: float | None = None
    close_disp_atr: float | None = None
    atr_valid: bool = True
    atr_available_at_utc_s: int | None = None


def _to_dto_nullable(val: float | None) -> float | None:
    if val is None:
        return None
    f = float(val)
    if not math.isfinite(f):
        return None
    return 0.0 if f == 0.0 else f


class IassBreakdown(BaseModel):
    """Auditable P0-3 IASS output with effective weights, coverages, and Manski worst-case bounds."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    family: str
    polarity: Literal["LONG", "SHORT", "NEUTRAL"]
    pillar_scores: dict[str, float | None]
    component_scores: dict[str, float | None]
    data_coverage: float
    applicable_coverage: float
    system_coverage: float
    component_coverage: dict[str, float]
    pillar_availability: dict[str, PillarAvailability]
    w_system: float
    w_applicable: float
    w_observed: float
    q_observed: float
    effective_weights: dict[str, float]
    weighted_contributions: dict[str, float]
    score_available: float
    score_renormalized: float | None
    score_conservative: float
    manski_worst_case_bounds: tuple[float, float]
    manski_width: float
    prior: None = None
    tier: IassTier
    status: IassStatus
    degradation_reasons: tuple[str, ...]
    feature_asof: int
    config_version: str

    def to_dto(self) -> dict[str, Any]:
        """Serialize breakdown strictly converting internal ``NaN`` to ``None`` (JSON ``null``)."""
        return {
            "family": self.family,
            "polarity": self.polarity,
            "config_version": self.config_version,
            "feature_asof": self.feature_asof,
            "w_system": _to_dto_nullable(self.w_system),
            "w_applicable": _to_dto_nullable(self.w_applicable),
            "w_observed": _to_dto_nullable(self.w_observed),
            "q_observed": _to_dto_nullable(self.q_observed),
            "effective_weights": {k: _to_dto_nullable(v) for k, v in self.effective_weights.items()},
            "weighted_contributions": {k: _to_dto_nullable(v) for k, v in self.weighted_contributions.items()},
            "applicable_coverage": _to_dto_nullable(self.applicable_coverage),
            "applicable_coverage_state": "FINITE" if math.isfinite(self.applicable_coverage) else "NAN",
            "system_coverage": _to_dto_nullable(self.system_coverage),
            "system_coverage_state": "FINITE" if math.isfinite(self.system_coverage) else "NAN",
            "data_coverage": _to_dto_nullable(self.data_coverage),
            "score_available": _to_dto_nullable(self.score_available),
            "score_available_state": "FINITE" if math.isfinite(self.score_available) else "NAN",
            "score_renormalized": _to_dto_nullable(self.score_renormalized),
            "score_conservative": _to_dto_nullable(self.score_conservative),
            "manski_worst_case_bounds": [
                _to_dto_nullable(self.manski_worst_case_bounds[0]),
                _to_dto_nullable(self.manski_worst_case_bounds[1]),
            ],
            "manski_width": _to_dto_nullable(self.manski_width),
            "prior": None,
            "tier": self.tier,
            "status": self.status,
            "pillar_scores": {k: _to_dto_nullable(v) for k, v in self.pillar_scores.items()},
            "component_scores": {k: _to_dto_nullable(v) for k, v in self.component_scores.items()},
            "component_coverage": {k: _to_dto_nullable(v) for k, v in self.component_coverage.items()},
            "pillar_availability": dict(self.pillar_availability),
            "degradation_reasons": list(self.degradation_reasons),
        }


def _norm_cdf(x: float) -> float:
    return float(ndtr(x))


def _is_valid_num(x: float | None) -> bool:
    return x is not None and not isinstance(x, bool) and math.isfinite(float(x))


def _clean_unit_ratio(num: float, den: float) -> float:
    if not (math.isfinite(num) and math.isfinite(den) and den > 0.0):
        return math.nan
    raw = num / den
    if -1e-12 <= raw < 0.0:
        return 0.0
    if 1.0 < raw <= 1.0 + 1e-12:
        return 1.0
    return raw


def _clean_score_100(val: float) -> float:
    if not math.isfinite(val):
        return math.nan
    if -1e-12 <= val < 0.0:
        return 0.0
    if 100.0 < val <= 100.0 + 1e-12:
        return 100.0
    return val


def _renormalized_pillar(
    sub_values: dict[str, float | None],
    sub_weights: dict[str, float],
) -> tuple[float | None, float]:
    num = 0.0
    den = 0.0
    total_possible = 0.0
    for name, val in sub_values.items():
        w = float(sub_weights.get(name, 0.0))
        total_possible += w
        if val is not None and math.isfinite(val) and w > 0.0:
            num += w * float(val)
            den += w
    if den <= 0.0:
        return None, 0.0
    cov = _clean_unit_ratio(den, total_possible) if total_possible > 0.0 else 1.0
    return max(0.0, min(1.0, num / den)), cov


def _classify_observed_pillar_availability(
    pillar_score: float | None,
    cov: float,
) -> PillarAvailability:
    if pillar_score is None or not math.isfinite(pillar_score) or cov <= 0.0:
        return "MISSING"
    return "OBSERVED_COMPLETE" if cov >= 1.0 - 1e-12 else "OBSERVED_PARTIAL"


def classify_iass_tier(
    score_conservative: float,
    applicable_coverage: float,
    config: IassConfig,
    score_available: float | None = None,
) -> IassTier:
    """Classify strictly on unrounded Manski lower bound ``score_conservative`` and applicable coverage."""
    if (
        not math.isfinite(applicable_coverage)
        or applicable_coverage <= 0.0
        or not math.isfinite(score_conservative)
        or (score_available is not None and not math.isfinite(score_available))
    ):
        return "INSUFFICIENT_DATA"
    if (
        config.min_applicable_coverage is not None
        and applicable_coverage < config.min_applicable_coverage
    ):
        return "INSUFFICIENT_DATA"
    if score_conservative >= config.tier_1_min:
        return "TIER_1"
    if score_conservative >= config.tier_2_min:
        return "TIER_2"
    return "NOISE"


def compute_iass(
    features: IassFeatures,
    config: IassConfig | None = None,
) -> IassBreakdown:
    """Compute pure deterministic P0-3 IASS breakdown with Manski worst-case bounds (zero fixed prior)."""
    cfg = config if config is not None else IassConfig()
    reasons: list[str] = []

    default_d_app: PillarApplicability = (
        "NOT_SUPPORTED"
        if (features.derivatives_supported is False or features.market_profile == "BYMA_LITE")
        else "APPLICABLE"
    )
    app_map = features.pillar_applicability or {}
    fresh_map = features.pillar_freshness or {}

    applicability: dict[PillarKey, PillarApplicability] = {
        "M": app_map.get("M", "APPLICABLE"),
        "D": app_map.get("D", default_d_app),
        "F": app_map.get("F", "APPLICABLE"),
        "S": app_map.get("S", "APPLICABLE"),
    }
    freshness: dict[PillarKey, PillarFreshness] = {
        "M": fresh_map.get("M", "FRESH"),
        "D": fresh_map.get("D", "FRESH"),
        "F": fresh_map.get("F", "FRESH"),
        "S": fresh_map.get("S", "FRESH"),
    }

    # ------------------------------------------------------------------
    # Pillar M: Participation & Liquidity
    # ------------------------------------------------------------------
    m_rvol: float | None = None
    m_float: float | None = None
    m_auction: float | None = None
    p_M: float | None = None
    cov_M = 0.0
    avail_M: PillarAvailability

    if applicability["M"] != "APPLICABLE":
        avail_M = applicability["M"]
    elif freshness["M"] == "STALE":
        avail_M = "STALE"
        reasons.append("PILLAR_M_STALE")
    else:
        if _is_valid_num(features.rvol_z):
            m_rvol = _norm_cdf(float(features.rvol_z))  # type: ignore[arg-type]

        if _is_valid_num(features.float_turnover_pct) and float(features.float_turnover_pct) >= 0.0:  # type: ignore[arg-type]
            float_pit_ok = features.float_is_pit and (
                features.float_asof_utc_s is None or features.float_asof_utc_s <= features.feature_asof
            )
            if float_pit_ok:
                m_float = 1.0 - math.exp(-float(features.float_turnover_pct) / cfg.float_turnover_scale)  # type: ignore[arg-type]
            elif features.allow_non_pit_float_sensitivity:
                reasons.append("FLOAT_NON_PIT_SNAPSHOT")
                reasons.append("FLOAT_NON_PIT_SENSITIVITY_ENABLED")
                m_float = 1.0 - math.exp(-float(features.float_turnover_pct) / cfg.float_turnover_scale)  # type: ignore[arg-type]
            else:
                reasons.append("FLOAT_NON_PIT_SNAPSHOT")

        if _is_valid_num(features.auction_ratio_z):
            m_auction = _norm_cdf(float(features.auction_ratio_z))  # type: ignore[arg-type]

        p_M, cov_M = _renormalized_pillar(
            {"M_rvol": m_rvol, "M_float": m_float, "M_auction": m_auction},
            cfg.m_subweights,
        )
        avail_M = _classify_observed_pillar_availability(p_M, cov_M)

    # ------------------------------------------------------------------
    # Pillar D: Derivatives Repricing (ALL 4 subweights always in denominator)
    # ------------------------------------------------------------------
    d_move: float | None = None
    d_shock: float | None = None
    d_iv: float | None = None
    d_term: float | None = None
    p_D: float | None = None
    cov_D = 0.0
    avail_D: PillarAvailability

    if applicability["D"] != "APPLICABLE":
        avail_D = applicability["D"]
    elif freshness["D"] == "STALE":
        avail_D = "STALE"
        reasons.append("PILLAR_D_STALE")
    elif not features.orats_opra_covered:
        avail_D = "MISSING"
        reasons.append("MISSING_ORATS_OPRA_COVERAGE")
    else:
        if features.oi_source == "MASSIVE_FALLBACK":
            reasons.append("ORATS_OI_FALLBACK_MASSIVE")

        if (
            _is_valid_num(features.realized_return)
            and _is_valid_num(features.implied_move_dec)
            and float(features.implied_move_dec) > 0.0  # type: ignore[arg-type]
        ):
            imp_avail = features.implied_move_available_at_utc_s
            ret_start = features.realized_return_start_ts_utc_s
            if imp_avail is not None and ret_start is not None and imp_avail > ret_start:
                reasons.append("IMPLIED_MOVE_NOT_EX_ANTE_EXCLUDED")
            elif imp_avail is not None and imp_avail > features.feature_asof:
                reasons.append("IMPLIED_MOVE_FUTURE_EXCLUDED")
            else:
                ratio = abs(float(features.realized_return)) / float(features.implied_move_dec)  # type: ignore[arg-type]
                exponent = max(-60.0, min(60.0, -cfg.d_move_logistic_k * (ratio - 1.0)))
                d_move = 1.0 / (1.0 + math.exp(exponent))

        if _is_valid_num(features.oi_gex_shock):
            d_shock = 1.0 - math.exp(-max(0.0, float(features.oi_gex_shock)) / cfg.d_shock_scale)  # type: ignore[arg-type]

        if _is_valid_num(features.iv_change_z):
            d_iv = _norm_cdf(float(features.iv_change_z))  # type: ignore[arg-type]

        if _is_valid_num(features.term_transition_score):
            val_t = float(features.term_transition_score)  # type: ignore[arg-type]
            if 0.0 <= val_t <= 1.0:
                d_term = val_t
            else:
                reasons.append("INVALID_D_TERM_OUT_OF_UNIT_RANGE")

        p_D, cov_D = _renormalized_pillar(
            {"D_move": d_move, "D_shock": d_shock, "D_iv": d_iv, "D_term": d_term},
            cfg.d_subweights,
        )
        if p_D is None:
            reasons.append("PILLAR_D_NO_VALID_SUBCOMPONENTS")
        avail_D = _classify_observed_pillar_availability(p_D, cov_D)

    # ------------------------------------------------------------------
    # Pillar F: Catalyst & Mandate
    # ------------------------------------------------------------------
    f_prior: float | None = None
    f_surprise: float | None = None
    p_F: float | None = None
    cov_F = 0.0
    avail_F: PillarAvailability

    if applicability["F"] != "APPLICABLE":
        avail_F = applicability["F"]
    elif freshness["F"] == "STALE":
        avail_F = "STALE"
        reasons.append("PILLAR_F_STALE")
    elif not features.catalyst_data_available:
        avail_F = "MISSING"
        reasons.append("CATALYST_DATA_UNAVAILABLE")
    else:
        fam_key = features.family.strip().upper()
        if fam_key in FAMILY_PRIOR_REGISTRY:
            prior_val, spec_status, _ = FAMILY_PRIOR_REGISTRY[fam_key]
            f_prior = prior_val
            if "PENDING_DOC" in spec_status:
                reasons.append(f"PRIOR_PENDING_DOC_SPEC:{fam_key}")
        else:
            reasons.append(f"UNREGISTERED_FAMILY_PRIOR:{fam_key}")
            f_prior = None

        if f_prior is not None:
            p_F = f_prior
            cov_F = 1.0
            if _is_valid_num(features.actual_value) and _is_valid_num(features.estimated_value):
                pit_ok = features.surprise_is_pit_verified and (
                    features.surprise_available_at_utc_s is None
                    or features.surprise_available_at_utc_s <= features.feature_asof
                )
                if pit_ok:
                    denom = max(abs(float(features.estimated_value)), cfg.surprise_floor)  # type: ignore[arg-type]
                    raw_surp = abs(float(features.actual_value) - float(features.estimated_value)) / denom  # type: ignore[arg-type]
                    f_surprise = math.tanh(raw_surp / cfg.surprise_tanh_scale)
                    w_s = cfg.surprise_blend_weight
                    p_F = (1.0 - w_s) * f_prior + w_s * f_surprise
                else:
                    reasons.append("SURPRISE_EXCLUDED_NON_PIT")
            avail_F = "OBSERVED_COMPLETE"
        else:
            avail_F = "MISSING"

    # ------------------------------------------------------------------
    # Pillar S: Structural Displacement
    # ------------------------------------------------------------------
    s_gap: float | None = None
    s_disp: float | None = None
    p_S: float | None = None
    cov_S = 0.0
    avail_S: PillarAvailability

    if applicability["S"] != "APPLICABLE":
        avail_S = applicability["S"]
    elif freshness["S"] == "STALE":
        avail_S = "STALE"
        reasons.append("PILLAR_S_STALE")
    else:
        atr_causal_ok = features.atr_valid and (
            features.atr_available_at_utc_s is None or features.atr_available_at_utc_s <= features.feature_asof
        )
        if not atr_causal_ok:
            avail_S = "MISSING"
            reasons.append("ATR_UNAVAILABLE_OR_NON_CAUSAL")
        else:
            if _is_valid_num(features.gap_atr):
                s_gap = math.tanh(abs(float(features.gap_atr)) / cfg.s_gap_scale)  # type: ignore[arg-type]
            if _is_valid_num(features.close_disp_atr):
                s_disp = math.tanh(abs(float(features.close_disp_atr)) / cfg.s_disp_scale)  # type: ignore[arg-type]
            p_S, cov_S = _renormalized_pillar({"S_gap": s_gap, "S_disp": s_disp}, cfg.s_subweights)
            avail_S = _classify_observed_pillar_availability(p_S, cov_S)

    comp_scores: dict[str, float | None] = {
        "M_rvol": m_rvol,
        "M_float": m_float,
        "M_auction": m_auction,
        "D_move": d_move,
        "D_shock": d_shock,
        "D_iv": d_iv,
        "D_term": d_term,
        "F_prior": f_prior,
        "F_surprise": f_surprise,
        "S_gap": s_gap,
        "S_disp": s_disp,
    }
    pillar_scores: dict[str, float | None] = {"M": p_M, "D": p_D, "F": p_F, "S": p_S}
    comp_cov: dict[str, float] = {"M": cov_M, "D": cov_D, "F": cov_F, "S": cov_S}
    pillar_availability: dict[str, PillarAvailability] = {
        "M": avail_M,
        "D": avail_D,
        "F": avail_F,
        "S": avail_S,
    }

    # ------------------------------------------------------------------
    # Effective Intra-Pillar Weights & Prior-Free Manski Bounds (P0-3)
    # ------------------------------------------------------------------
    pillar_weights: dict[PillarKey, float] = {
        "M": cfg.weight_M,
        "D": cfg.weight_D,
        "F": cfg.weight_F,
        "S": cfg.weight_S,
    }
    w_system = cfg.weight_M + cfg.weight_D + cfg.weight_F + cfg.weight_S
    w_applicable = 0.0
    w_observed = 0.0
    q_observed = 0.0
    effective_weights: dict[str, float] = {}
    weighted_contributions: dict[str, float] = {}

    for key in ("M", "D", "F", "S"):
        w_j = pillar_weights[key]
        a_j = 1.0 if applicability[key] == "APPLICABLE" else 0.0
        w_applicable += a_j * w_j
        s_j = pillar_scores[key]
        cov_j = comp_cov[key]
        if a_j == 1.0 and cov_j > 0.0 and s_j is not None and math.isfinite(s_j):
            e_j = w_j * cov_j
            c_j = e_j * float(s_j)
        else:
            e_j = 0.0
            c_j = 0.0
        effective_weights[key] = e_j
        weighted_contributions[key] = c_j
        w_observed += e_j
        q_observed += c_j

    # Degenerate Case B: No structurally applicable pillars (W_applicable == 0)
    if w_applicable <= 0.0:
        sys_cov = 0.0 if w_system > 0.0 else math.nan
        return IassBreakdown(
            family=features.family,
            polarity=features.polarity,
            pillar_scores=pillar_scores,
            component_scores=comp_scores,
            data_coverage=sys_cov,
            applicable_coverage=math.nan,
            system_coverage=sys_cov,
            component_coverage=comp_cov,
            pillar_availability=pillar_availability,
            w_system=w_system,
            w_applicable=0.0,
            w_observed=0.0,
            q_observed=0.0,
            effective_weights=effective_weights,
            weighted_contributions=weighted_contributions,
            score_available=math.nan,
            score_renormalized=None,
            score_conservative=0.0,
            manski_worst_case_bounds=(0.0, 100.0),
            manski_width=100.0,
            prior=None,
            tier="INSUFFICIENT_DATA",
            status="INSUFFICIENT_DATA",
            degradation_reasons=tuple(dict.fromkeys([*reasons, "NO_APPLICABLE_PILLARS"])),
            feature_asof=features.feature_asof,
            config_version=cfg.config_version,
        )

    # Degenerate Case A: Applicable pillars exist, zero observed evidence (W_observed == 0)
    if w_observed <= 0.0:
        return IassBreakdown(
            family=features.family,
            polarity=features.polarity,
            pillar_scores=pillar_scores,
            component_scores=comp_scores,
            data_coverage=0.0,
            applicable_coverage=0.0,
            system_coverage=0.0,
            component_coverage=comp_cov,
            pillar_availability=pillar_availability,
            w_system=w_system,
            w_applicable=w_applicable,
            w_observed=0.0,
            q_observed=0.0,
            effective_weights=effective_weights,
            weighted_contributions=weighted_contributions,
            score_available=math.nan,
            score_renormalized=None,
            score_conservative=0.0,
            manski_worst_case_bounds=(0.0, 100.0),
            manski_width=100.0,
            prior=None,
            tier="INSUFFICIENT_DATA",
            status="INSUFFICIENT_DATA",
            degradation_reasons=tuple(dict.fromkeys([*reasons, "ZERO_DATA_COVERAGE"])),
            feature_asof=features.feature_asof,
            config_version=cfg.config_version,
        )

    applicable_coverage = _clean_unit_ratio(w_observed, w_applicable)
    system_coverage = _clean_unit_ratio(w_observed, w_system)
    score_available = _clean_score_100(100.0 * q_observed / w_observed)
    manski_lower = _clean_score_100(100.0 * q_observed / w_applicable)
    manski_upper = _clean_score_100(
        manski_lower + 100.0 * max(0.0, w_applicable - w_observed) / w_applicable
    )
    score_renormalized = score_available if math.isfinite(score_available) else None
    score_conservative = manski_lower
    tier = classify_iass_tier(score_conservative, applicable_coverage, cfg, score_available=score_available)
    status: IassStatus = "OK" if applicable_coverage >= 1.0 - 1e-12 else "PARTIAL_COVERAGE"

    return IassBreakdown(
        family=features.family,
        polarity=features.polarity,
        pillar_scores=pillar_scores,
        component_scores=comp_scores,
        data_coverage=system_coverage,
        applicable_coverage=applicable_coverage,
        system_coverage=system_coverage,
        component_coverage=comp_cov,
        pillar_availability=pillar_availability,
        w_system=w_system,
        w_applicable=w_applicable,
        w_observed=w_observed,
        q_observed=q_observed,
        effective_weights=effective_weights,
        weighted_contributions=weighted_contributions,
        score_available=score_available,
        score_renormalized=score_renormalized,
        score_conservative=score_conservative,
        manski_worst_case_bounds=(manski_lower, manski_upper),
        manski_width=manski_upper - manski_lower,
        prior=None,
        tier=tier,
        status=status,
        degradation_reasons=tuple(dict.fromkeys(reasons)),
        feature_asof=features.feature_asof,
        config_version=cfg.config_version,
    )
