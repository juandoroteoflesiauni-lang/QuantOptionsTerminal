"""F3-6 Strictly Causal Exploratory Log-HAR-IV & ORATS IV30 Volatility Engine (DR-1 v2).

Implements pure, deterministic, non-mutating, strictly point-in-time volatility forecast
models for the DR-1 v2 exploratory research cycle (``phase == "EXPLORATORY"``):

1. Daily OHLC variance features (``gk_with_overnight_var``, ``close_to_close_var``)
   reusing ``volatility_vrp.engine.compute_daily_ohlc_variance_series`` verbatim so
   ``CAUSAL_RW20``, ``EXPANDING_MEAN_VAR``, and ``V1_LOG_HAR_RV_ROLL252`` match F3-4/F3-5.
2. Five strictly causal Log-HAR-IV candidates (``v2a`` .. ``v2e``) spanning:
   - Window mode: ``rolling_252`` vs ``expanding`` (strictly resolved pairs ``s <= t - H``)
   - Retransformation: ``jensen_gaussian`` vs ``duan_smearing`` (fit window only)
   - Ridge regularization: ``lambda in {1e-4, 1.0}`` with UNPENALIZED intercept
3. Strictly causal ORATS IV30 baselines:
   - ``ORATS_IV30_RAW``: ``iv30_ann(t)^2 / 252.0``
   - ``ORATS_IV30_CALIBRATED``: causal expanding Mincer-Zarnowitz log-regression
     ``ln(RV_H) = a + b * ln(iv30_daily_var + eps)`` with ``lambda=1e-4`` (unpenalized
     intercept) and Duan smearing.
4. Zero NaN-hiding fallbacks: missing/non-finite/non-positive ``iv30_ann`` observations
   are excluded from fitting and emit ``status="ABSTAIN"`` with ``math.nan`` forecasts
   and ``abstain_reason="MISSING_OR_INVALID_IV30"``.
"""

from __future__ import annotations

from dataclasses import dataclass
import math
from types import MappingProxyType
from typing import Any, Literal, Mapping, Sequence

import numpy as np
from numpy.lib.stride_tricks import sliding_window_view

from volatility_vrp.engine import (
    TRADING_DAYS_PER_YEAR,
    compute_daily_ohlc_variance_series,
    is_valid_volatility_utc_sec,
)

BASELINE_MODEL_IDS: tuple[str, ...] = (
    "CAUSAL_RW20",
    "EXPANDING_MEAN_VAR",
    "V1_LOG_HAR_RV_ROLL252",
    "ORATS_IV30_RAW",
    "ORATS_IV30_CALIBRATED",
)

CANDIDATE_MODEL_IDS: tuple[str, ...] = (
    "v2a_har_iv_roll252_jensen",
    "v2b_har_iv_exp_jensen",
    "v2c_har_iv_exp_duan",
    "v2d_har_iv_exp_duan_ridge1",
    "v2e_har_iv_roll252_duan_ridge1",
)

ALL_EVALUATED_MODEL_IDS: tuple[str, ...] = BASELINE_MODEL_IDS + CANDIDATE_MODEL_IDS

_DUAN_EXP_OVERFLOW_GUARD = 700.0
_EXP_LOG_FORECAST_GUARD = 709.0
_SINGULAR_DIAG_TOL = 1e-15
_SINGULAR_COND_LIMIT = 1e14
_EXP_RESID_CHUNK = 128


@dataclass(frozen=True)
class HarIvModelSpec:
    """Immutable configuration for a strictly causal Log-HAR-IV candidate model."""

    model_id: str
    window_mode: Literal["rolling_252", "expanding"]
    ridge_lambda: float
    retransformation: Literal["jensen_gaussian", "duan_smearing"]
    train_window: int = 252
    min_fit_observations: int = 60
    eps: float = 1e-10

    def __post_init__(self) -> None:
        if not isinstance(self.model_id, str) or not self.model_id.strip():
            raise ValueError(f"model_id must be a non-empty string, got {self.model_id!r}")
        if self.window_mode not in ("rolling_252", "expanding"):
            raise ValueError(
                f"window_mode must be 'rolling_252' or 'expanding', got {self.window_mode!r}"
            )
        if self.retransformation not in ("jensen_gaussian", "duan_smearing"):
            raise ValueError(
                "retransformation must be 'jensen_gaussian' or 'duan_smearing', "
                f"got {self.retransformation!r}"
            )
        if (
            isinstance(self.ridge_lambda, bool)
            or not isinstance(self.ridge_lambda, (int, float))
            or not math.isfinite(float(self.ridge_lambda))
            or float(self.ridge_lambda) < 0.0
        ):
            raise ValueError(f"ridge_lambda must be finite >= 0, got {self.ridge_lambda!r}")
        if (
            isinstance(self.train_window, bool)
            or not isinstance(self.train_window, int)
            or self.train_window < 1
        ):
            raise ValueError(f"train_window must be an integer >= 1, got {self.train_window!r}")
        if (
            isinstance(self.min_fit_observations, bool)
            or not isinstance(self.min_fit_observations, int)
            or self.min_fit_observations < 1
        ):
            raise ValueError(
                f"min_fit_observations must be an integer >= 1, got {self.min_fit_observations!r}"
            )
        if (
            isinstance(self.eps, bool)
            or not isinstance(self.eps, (int, float))
            or not math.isfinite(float(self.eps))
            or float(self.eps) <= 0.0
        ):
            raise ValueError(f"eps must be finite > 0, got {self.eps!r}")


V2_CANDIDATE_SPECS: Mapping[str, HarIvModelSpec] = MappingProxyType(
    {
        "v2a_har_iv_roll252_jensen": HarIvModelSpec(
            model_id="v2a_har_iv_roll252_jensen",
            window_mode="rolling_252",
            ridge_lambda=1e-4,
            retransformation="jensen_gaussian",
            train_window=252,
            min_fit_observations=60,
            eps=1e-10,
        ),
        "v2b_har_iv_exp_jensen": HarIvModelSpec(
            model_id="v2b_har_iv_exp_jensen",
            window_mode="expanding",
            ridge_lambda=1e-4,
            retransformation="jensen_gaussian",
            train_window=252,
            min_fit_observations=60,
            eps=1e-10,
        ),
        "v2c_har_iv_exp_duan": HarIvModelSpec(
            model_id="v2c_har_iv_exp_duan",
            window_mode="expanding",
            ridge_lambda=1e-4,
            retransformation="duan_smearing",
            train_window=252,
            min_fit_observations=60,
            eps=1e-10,
        ),
        "v2d_har_iv_exp_duan_ridge1": HarIvModelSpec(
            model_id="v2d_har_iv_exp_duan_ridge1",
            window_mode="expanding",
            ridge_lambda=1.0,
            retransformation="duan_smearing",
            train_window=252,
            min_fit_observations=60,
            eps=1e-10,
        ),
        "v2e_har_iv_roll252_duan_ridge1": HarIvModelSpec(
            model_id="v2e_har_iv_roll252_duan_ridge1",
            window_mode="rolling_252",
            ridge_lambda=1.0,
            retransformation="duan_smearing",
            train_window=252,
            min_fit_observations=60,
            eps=1e-10,
        ),
    }
)


@dataclass(frozen=True, slots=True)
class HarIvForecastPointPy:
    """Single-bar strictly causal forecast point for DR-1 v2 exploratory models."""

    bar_index: int
    time_utc_sec: int
    horizon_bars: int
    model_id: str
    status: Literal["OK", "ABSTAIN"]
    forecast_daily_var: float
    forecast_ann_vol: float
    log_forecast_var: float
    fit_observations: int
    smearing_factor: float
    smearing_clamped: bool
    residual_var: float
    coefficients: tuple[float, ...] | None
    abstain_reason: str | None = None


def _norm_zero(val: float) -> float:
    return 0.0 if val == 0.0 else val


def _extract_bar_raw_ts(bar: Mapping[str, Any]) -> Any:
    if "timestampUtcSec" in bar:
        return bar["timestampUtcSec"]
    if "timestamp_utc_sec" in bar:
        return bar["timestamp_utc_sec"]
    return bar.get("time")


def _normalize_bars_non_mutating(
    bars: Sequence[Mapping[str, Any]],
) -> Sequence[Mapping[str, Any]]:
    """Ensure ``timestampUtcSec`` key exists for ``engine.py`` without mutating ``bars``."""
    if len(bars) == 0 or all("timestampUtcSec" in b for b in bars):
        return bars
    out: list[dict[str, Any]] = []
    for b in bars:
        row = dict(b)
        if "timestampUtcSec" not in row:
            row["timestampUtcSec"] = _extract_bar_raw_ts(b)
        out.append(row)
    return out


def _parse_valid_iv30_ann(val: Any) -> float:
    """Return finite positive decimal annualized IV30, or ``math.nan`` if missing/invalid."""
    if val is None or isinstance(val, bool):
        return math.nan
    try:
        f = float(val)
    except (TypeError, ValueError):
        return math.nan
    if not math.isfinite(f) or f <= 0.0:
        return math.nan
    return _norm_zero(f)


def _validate_horizon_bars(horizon_bars: int) -> int:
    if isinstance(horizon_bars, bool) or not isinstance(horizon_bars, int) or horizon_bars < 1:
        raise ValueError(f"horizon_bars must be an integer >= 1, got {horizon_bars!r}")
    return horizon_bars


def _resolve_iv30_array(
    bars: Sequence[Mapping[str, Any]],
    iv30_ann: Sequence[float | None] | np.ndarray | None,
) -> np.ndarray:
    n = len(bars)
    if iv30_ann is None:
        raw_seq: Sequence[Any] = [b.get("iv30") for b in bars]
    else:
        if len(iv30_ann) != n:
            raise ValueError(
                f"iv30_ann length ({len(iv30_ann)}) must match bars length ({n})"
            )
        raw_seq = iv30_ann  # type: ignore[assignment]
    arr = np.empty(n, dtype=np.float64)
    for i in range(n):
        arr[i] = _parse_valid_iv30_ann(raw_seq[i])
    return arr


def _make_abstain_point(
    *,
    bar_index: int,
    time_utc_sec: int,
    horizon_bars: int,
    model_id: str,
    fit_observations: int,
    abstain_reason: str,
) -> HarIvForecastPointPy:
    return HarIvForecastPointPy(
        bar_index=bar_index,
        time_utc_sec=time_utc_sec,
        horizon_bars=horizon_bars,
        model_id=model_id,
        status="ABSTAIN",
        forecast_daily_var=math.nan,
        forecast_ann_vol=math.nan,
        log_forecast_var=math.nan,
        fit_observations=fit_observations,
        smearing_factor=math.nan,
        smearing_clamped=False,
        residual_var=math.nan,
        coefficients=None,
        abstain_reason=abstain_reason,
    )


def solve_ridge_linear_system(
    xtx: np.ndarray,
    xty: np.ndarray,
    ridge_lambda: float,
    *,
    penalize_intercept: bool = False,
) -> np.ndarray | None:
    """Solve ``(X^T X + Lambda) beta = X^T y`` without mutating inputs.

    By default ``penalize_intercept=False`` so ``Lambda = diag(0, lambda, ..., lambda)``
    never shrinks the intercept term ``beta[0]``. Returns ``None`` if the system is
    singular, severely ill-conditioned, or contains non-finite values.
    """
    if (
        isinstance(ridge_lambda, bool)
        or not isinstance(ridge_lambda, (int, float))
        or not math.isfinite(float(ridge_lambda))
        or float(ridge_lambda) < 0.0
    ):
        raise ValueError(f"ridge_lambda must be finite >= 0, got {ridge_lambda!r}")

    mat = np.array(xtx, dtype=np.float64, copy=True)
    rhs = np.array(xty, dtype=np.float64, copy=True)
    if mat.ndim != 2 or mat.shape[0] != mat.shape[1] or mat.shape[0] < 1:
        raise ValueError(f"xtx must be a non-empty square 2D array, got shape {mat.shape}")
    p = mat.shape[0]
    if rhs.ndim != 1 or rhs.shape[0] != p:
        raise ValueError(f"xty must be a 1D array of length {p}, got shape {rhs.shape}")

    if not (np.all(np.isfinite(mat)) and np.all(np.isfinite(rhs))):
        return None

    lam = float(ridge_lambda)
    start_j = 0 if penalize_intercept else 1
    if lam > 0.0:
        for j in range(start_j, p):
            mat[j, j] += lam

    if abs(float(mat[0, 0])) <= _SINGULAR_DIAG_TOL:
        return None

    if lam == 0.0:
        cond = float(np.linalg.cond(mat))
        if not math.isfinite(cond) or cond > _SINGULAR_COND_LIMIT:
            return None

    try:
        beta = np.linalg.solve(mat, rhs)
    except np.linalg.LinAlgError:
        return None

    if not np.all(np.isfinite(beta)):
        return None

    if float(np.max(np.abs(beta))) > 1e12:
        cond = float(np.linalg.cond(mat))
        if not math.isfinite(cond) or cond > _SINGULAR_COND_LIMIT:
            return None

    beta = np.where(beta == 0.0, 0.0, beta)
    return beta


def _solve_ridge_batch(
    xtx_batch: np.ndarray,
    xty_batch: np.ndarray,
    ridge_lambda: float,
) -> tuple[np.ndarray, np.ndarray]:
    """Solve a batch of ``(B, p, p)`` Ridge systems with unpenalized intercept.

    Each slice ``i`` is solved independently via LAPACK ``dgesv`` (bit-for-bit identical
    to calling ``solve_ridge_linear_system(xtx_batch[i], xty_batch[i], ridge_lambda)``),
    automatically falling back to per-slice guarded solves if any slice is degenerate.
    """
    b_cnt = xtx_batch.shape[0]
    p = xtx_batch.shape[1]
    if b_cnt == 0:
        return np.empty((0, p), dtype=np.float64), np.empty(0, dtype=bool)

    lam = float(ridge_lambda)
    if lam > 0.0:
        mat = xtx_batch.copy()
        for j in range(1, p):
            mat[:, j, j] += lam
        if (
            np.all(np.isfinite(mat))
            and np.all(np.isfinite(xty_batch))
            and np.all(np.abs(mat[:, 0, 0]) > _SINGULAR_DIAG_TOL)
        ):
            try:
                betas = np.linalg.solve(mat, xty_batch[:, :, None])[:, :, 0]
                if np.all(np.isfinite(betas)) and float(np.max(np.abs(betas))) <= 1e12:
                    betas[betas == 0.0] = 0.0
                    return betas, np.ones(b_cnt, dtype=bool)
            except np.linalg.LinAlgError:
                pass

    betas_out = np.full((b_cnt, p), np.nan, dtype=np.float64)
    ok_out = np.zeros(b_cnt, dtype=bool)
    for i in range(b_cnt):
        sol = solve_ridge_linear_system(xtx_batch[i], xty_batch[i], lam, penalize_intercept=False)
        if sol is not None:
            betas_out[i] = sol
            ok_out[i] = True
    return betas_out, ok_out


@dataclass(frozen=True)
class _PrecomputedSymbolData:
    """Internal immutable prefix-causal feature bundle for a single symbol & horizon."""

    n: int
    horizon_bars: int
    eps: float
    ts_ints: tuple[int, ...]
    ts_err_reason: tuple[str | None, ...]
    gk_on: np.ndarray
    cc_sq: np.ndarray
    iv_ann: np.ndarray
    xd: np.ndarray
    xw: np.ndarray
    xm: np.ndarray
    xiv: np.ndarray
    rv_fwd_mean: np.ndarray
    y_fwd: np.ndarray


def _precompute_symbol_data(
    bars: Sequence[Mapping[str, Any]],
    iv30_ann: Sequence[float | None] | np.ndarray | None,
    *,
    horizon_bars: int,
    eps: float,
) -> _PrecomputedSymbolData:
    """Compute prefix-causal daily variance features, PIT IV30 regressor, and targets.

    Every element at index ``s`` depends strictly on bars ``<= s`` (and ``rv_fwd_mean[s]``
    / ``y_fwd[s]`` depend strictly on bars ``<= s + horizon_bars`` and are ONLY read
    at forecast index ``t >= s + horizon_bars``). All rolling sums use fixed left-to-right
    addition over slices so truncation at any prefix ``cut`` is bit-for-bit identical.
    """
    h = _validate_horizon_bars(horizon_bars)
    if (
        isinstance(eps, bool)
        or not isinstance(eps, (int, float))
        or not math.isfinite(float(eps))
        or float(eps) <= 0.0
    ):
        raise ValueError(f"eps must be finite > 0, got {eps!r}")
    eps_f = float(eps)

    n = len(bars)
    iv_ann = _resolve_iv30_array(bars, iv30_ann)
    if n == 0:
        empty = np.empty(0, dtype=np.float64)
        return _PrecomputedSymbolData(
            n=0,
            horizon_bars=h,
            eps=eps_f,
            ts_ints=(),
            ts_err_reason=(),
            gk_on=empty,
            cc_sq=empty,
            iv_ann=empty,
            xd=empty,
            xw=empty,
            xm=empty,
            xiv=empty,
            rv_fwd_mean=empty,
            y_fwd=empty,
        )

    norm_bars = _normalize_bars_non_mutating(bars)
    daily = compute_daily_ohlc_variance_series(norm_bars)

    ts_ints_list: list[int] = [0] * n
    ts_err_list: list[str | None] = [None] * n
    seen_invalid_ts = False
    seen_non_mono = False
    last_ts = -math.inf

    gk_on = np.empty(n, dtype=np.float64)
    cc_sq = np.empty(n, dtype=np.float64)

    for t in range(n):
        raw_ts = norm_bars[t].get("timestampUtcSec")
        ts_ok = is_valid_volatility_utc_sec(raw_ts)
        if not ts_ok:
            seen_invalid_ts = True
        elif float(raw_ts) <= last_ts:  # type: ignore[arg-type]
            seen_non_mono = True
        else:
            last_ts = float(raw_ts)  # type: ignore[arg-type]

        ts_ints_list[t] = int(raw_ts) if (ts_ok and not seen_invalid_ts) else 0  # type: ignore[arg-type]
        if seen_invalid_ts:
            ts_err_list[t] = "INVALID_TIMESTAMP_UTC_SEC"
        elif seen_non_mono:
            ts_err_list[t] = "NON_MONOTONIC_TIMESTAMPS"

        pt = daily[t]
        gk_on[t] = pt.gk_with_overnight_var
        cc_sq[t] = pt.cc_squared_return

    # Daily regressor x_d(s) = ln(v_s + eps)
    xd = np.full(n, np.nan, dtype=np.float64)
    valid_gk = np.isfinite(gk_on) & (gk_on >= 0.0)
    if np.any(valid_gk):
        xd[valid_gk] = np.log(gk_on[valid_gk] + eps_f)
        xd[xd == 0.0] = 0.0

    # Weekly regressor x_w(s) = ln(mean(v_{s-4..s}) + eps)
    xw = np.full(n, np.nan, dtype=np.float64)
    if n >= 5:
        acc5 = gk_on[0 : n - 4].copy()
        ok5 = valid_gk[0 : n - 4].copy()
        for off in range(1, 5):
            sl = gk_on[off : n - 4 + off]
            acc5 += sl
            ok5 &= valid_gk[off : n - 4 + off]
        if np.any(ok5):
            vals5 = np.log(acc5[ok5] / 5.0 + eps_f)
            vals5[vals5 == 0.0] = 0.0
            xw[4:][ok5] = vals5

    # Monthly regressor x_m(s) = ln(mean(v_{s-21..s}) + eps)
    xm = np.full(n, np.nan, dtype=np.float64)
    if n >= 22:
        acc22 = gk_on[0 : n - 21].copy()
        ok22 = valid_gk[0 : n - 21].copy()
        for off in range(1, 22):
            sl = gk_on[off : n - 21 + off]
            acc22 += sl
            ok22 &= valid_gk[off : n - 21 + off]
        if np.any(ok22):
            vals22 = np.log(acc22[ok22] / 22.0 + eps_f)
            vals22[vals22 == 0.0] = 0.0
            xm[21:][ok22] = vals22

    # Strictly PIT ORATS IV30 regressor x_iv(s) = ln((iv30_ann(s)^2 / 252.0) + eps)
    xiv = np.full(n, np.nan, dtype=np.float64)
    valid_iv = np.isfinite(iv_ann) & (iv_ann > 0.0)
    if np.any(valid_iv):
        iv_dvar = (iv_ann[valid_iv] * iv_ann[valid_iv]) / float(TRADING_DAYS_PER_YEAR)
        ok_iv_var = np.isfinite(iv_dvar) & (iv_dvar >= 0.0)
        if np.any(ok_iv_var):
            iv_idx = np.flatnonzero(valid_iv)[ok_iv_var]
            vals_iv = np.log(iv_dvar[ok_iv_var] + eps_f)
            vals_iv[vals_iv == 0.0] = 0.0
            xiv[iv_idx] = vals_iv

    # Resolved forward target y_H(s) = ln(mean(cc_sq_{s+1..s+H}) + eps), strictly read at t >= s + H
    rv_fwd_mean = np.full(n, np.nan, dtype=np.float64)
    y_fwd = np.full(n, np.nan, dtype=np.float64)
    valid_cc = np.isfinite(cc_sq) & (cc_sq >= 0.0)
    if n > h:
        m_len = n - h
        acc_cc = cc_sq[1 : 1 + m_len].copy()
        ok_cc = valid_cc[1 : 1 + m_len].copy()
        for off in range(2, h + 1):
            acc_cc += cc_sq[off : off + m_len]
            ok_cc &= valid_cc[off : off + m_len]
        if np.any(ok_cc):
            mean_cc = acc_cc[ok_cc] / float(h)
            mean_cc[mean_cc == 0.0] = 0.0
            rv_fwd_mean[:m_len][ok_cc] = mean_cc
            y_vals = np.log(mean_cc + eps_f)
            y_vals[y_vals == 0.0] = 0.0
            y_fwd[:m_len][ok_cc] = y_vals

    return _PrecomputedSymbolData(
        n=n,
        horizon_bars=h,
        eps=eps_f,
        ts_ints=tuple(ts_ints_list),
        ts_err_reason=tuple(ts_err_list),
        gk_on=gk_on,
        cc_sq=cc_sq,
        iv_ann=iv_ann,
        xd=xd,
        xw=xw,
        xm=xm,
        xiv=xiv,
        rv_fwd_mean=rv_fwd_mean,
        y_fwd=y_fwd,
    )


def _compute_duan_smearing(resid: np.ndarray) -> tuple[float, bool]:
    """Compute exact Duan smearing ``mean(exp(resid))`` with float64 overflow guard only."""
    max_r = float(resid.max())
    if not math.isfinite(max_r):
        return math.nan, False
    if max_r > _DUAN_EXP_OVERFLOW_GUARD:
        clipped = np.minimum(resid, _DUAN_EXP_OVERFLOW_GUARD)
        smear = float(np.exp(clipped - _DUAN_EXP_OVERFLOW_GUARD).mean()) * math.exp(
            _DUAN_EXP_OVERFLOW_GUARD
        )
        return (_norm_zero(smear) if math.isfinite(smear) else math.nan), True

    smear = float(np.exp(resid).sum()) / float(resid.size)
    if not math.isfinite(smear):
        smear_safe = float(np.exp(resid - max_r).mean()) * math.exp(max_r)
        return (_norm_zero(smear_safe) if math.isfinite(smear_safe) else math.nan), True
    return _norm_zero(smear), False


@dataclass(frozen=True)
class _ResolvedStream:
    """Strictly causal stream of resolved training observations for a feature tuple."""

    x_valid: np.ndarray       # shape (M, p), column 0 is 1.0
    y_valid: np.ndarray       # shape (M,)
    res_count_at_t: np.ndarray  # shape (n,), count of resolved pairs with s <= t - H (before ts error)
    xtx_exp_cum: np.ndarray   # shape (M, p, p), sequential prefix cumsum of outer(x, x)
    xty_exp_cum: np.ndarray   # shape (M, p), sequential prefix cumsum of x * y


def _build_resolved_stream(
    data: _PrecomputedSymbolData,
    feature_arrays: tuple[np.ndarray, ...],
) -> _ResolvedStream:
    """Extract all valid resolved pairs in strictly chronological ``t`` order."""
    n = data.n
    h = data.horizon_bars
    k = len(feature_arrays)
    p = k + 1

    # Respect sticky timestamp errors identically to engine.py
    first_ts_err = n
    for t, err in enumerate(data.ts_err_reason):
        if err is not None:
            first_ts_err = t
            break

    res_count_at_t = np.zeros(n, dtype=np.int64)
    if first_ts_err <= h:
        return _ResolvedStream(
            x_valid=np.empty((0, p), dtype=np.float64),
            y_valid=np.empty(0, dtype=np.float64),
            res_count_at_t=res_count_at_t,
            xtx_exp_cum=np.empty((0, p, p), dtype=np.float64),
            xty_exp_cum=np.empty((0, p), dtype=np.float64),
        )

    s_limit = first_ts_err - h  # s_new in [0 .. s_limit - 1] resolved at t = s_new + h < first_ts_err
    valid_s = np.isfinite(data.y_fwd[:s_limit])
    for feat in feature_arrays:
        valid_s &= np.isfinite(feat[:s_limit])

    cum_valid = np.cumsum(valid_s, dtype=np.int64)
    res_count_at_t[h:first_ts_err] = cum_valid

    valid_idx = np.flatnonzero(valid_s)
    m_cnt = valid_idx.size
    if m_cnt == 0:
        return _ResolvedStream(
            x_valid=np.empty((0, p), dtype=np.float64),
            y_valid=np.empty(0, dtype=np.float64),
            res_count_at_t=res_count_at_t,
            xtx_exp_cum=np.empty((0, p, p), dtype=np.float64),
            xty_exp_cum=np.empty((0, p), dtype=np.float64),
        )

    x_valid = np.empty((m_cnt, p), dtype=np.float64)
    x_valid[:, 0] = 1.0
    for j in range(k):
        x_valid[:, j + 1] = feature_arrays[j][valid_idx]
    y_valid = data.y_fwd[valid_idx].copy()

    # Strictly prefix-sequential cumsum: index i depends ONLY on 0..i (0.0 truncation diff)
    outer_all = x_valid[:, :, None] * x_valid[:, None, :]
    xtx_exp_cum = np.cumsum(outer_all, axis=0)
    xty_exp_cum = np.cumsum(x_valid * y_valid[:, None], axis=0)

    return _ResolvedStream(
        x_valid=x_valid,
        y_valid=y_valid,
        res_count_at_t=res_count_at_t,
        xtx_exp_cum=xtx_exp_cum,
        xty_exp_cum=xty_exp_cum,
    )


@dataclass(frozen=True)
class _BatchedFitTable:
    """Precomputed fits indexed by resolved observation count ``c in [min_c .. M]``."""

    min_count: int
    betas: np.ndarray          # shape (C, p)
    fit_ok: np.ndarray         # shape (C,), bool
    res_var: np.ndarray        # shape (C,)
    jensen_smear: np.ndarray   # shape (C,)
    duan_smear: np.ndarray     # shape (C,)
    duan_clamped: np.ndarray   # shape (C,), bool


def _build_rolling_gram_matrices(
    stream: _ResolvedStream,
    *,
    min_count: int,
    train_window: int,
) -> tuple[np.ndarray, np.ndarray]:
    """Build exact rolling ``(X^T X, X^T y)`` batches for every count ``c in [min_count .. M]``."""
    m_cnt, p = stream.x_valid.shape
    if m_cnt < min_count:
        return np.empty((0, p, p), dtype=np.float64), np.empty((0, p), dtype=np.float64)

    n_steps = m_cnt - min_count + 1
    xtx_b = np.empty((n_steps, p, p), dtype=np.float64)
    xty_b = np.empty((n_steps, p), dtype=np.float64)

    # Prefix segment c <= train_window (window starts at 0)
    prefix_end_c = min(m_cnt, train_window)
    n_prefix = max(0, prefix_end_c - min_count + 1)
    if n_prefix > 0:
        # Use exact prefix cumsum (same as expanding when start == 0, strictly prefix-invariant)
        xtx_b[:n_prefix] = stream.xtx_exp_cum[min_count - 1 : prefix_end_c]
        xty_b[:n_prefix] = stream.xty_exp_cum[min_count - 1 : prefix_end_c]

    # Sliding-window segment c > train_window (strictly last `train_window` pairs)
    roll_start_c = max(min_count, train_window + 1)
    if m_cnt >= roll_start_c:
        # sliding_window_view index r corresponds to count c = r + train_window
        x_win_full = sliding_window_view(stream.x_valid, train_window, axis=0)  # (M-W+1, p, W)
        y_win_full = sliding_window_view(stream.y_valid, train_window, axis=0)  # (M-W+1, W)
        r0 = roll_start_c - train_window
        x_w = x_win_full[r0:]  # (n_roll, p, W)
        y_w = y_win_full[r0:]  # (n_roll, W)
        out_xtx = xtx_b[n_prefix:]
        out_xty = xty_b[n_prefix:]
        out_xtx[:, 0, 0] = float(train_window)
        out_xty[:, 0] = y_w.sum(axis=-1)
        for j in range(1, p):
            xj = x_w[:, j, :]
            sj = xj.sum(axis=-1)
            out_xtx[:, 0, j] = sj
            out_xtx[:, j, 0] = sj
            out_xty[:, j] = (xj * y_w).sum(axis=-1)
            out_xtx[:, j, j] = (xj * xj).sum(axis=-1)
            for m_idx in range(j + 1, p):
                v_jm = (xj * x_w[:, m_idx, :]).sum(axis=-1)
                out_xtx[:, j, m_idx] = v_jm
                out_xtx[:, m_idx, j] = v_jm

    return xtx_b, xty_b


def _compute_batched_fit_table(
    stream: _ResolvedStream,
    *,
    window_mode: Literal["rolling_252", "expanding"],
    train_window: int,
    min_fit_observations: int,
    ridge_lambda: float,
    need_jensen: bool,
    need_duan: bool,
    precomputed_gram: tuple[np.ndarray, np.ndarray] | None = None,
) -> _BatchedFitTable:
    """Solve all causal fits and residuals for ``c in [min_c .. M]`` in vectorized batches."""
    m_cnt, p = stream.x_valid.shape
    min_c = max(min_fit_observations, p + 1)
    if window_mode == "rolling_252" and train_window < min_c:
        # Impossible for rolling window of length train_window to satisfy n_fit >= min_c
        return _BatchedFitTable(
            min_count=min_c,
            betas=np.empty((0, p), dtype=np.float64),
            fit_ok=np.empty(0, dtype=bool),
            res_var=np.empty(0, dtype=np.float64),
            jensen_smear=np.empty(0, dtype=np.float64),
            duan_smear=np.empty(0, dtype=np.float64),
            duan_clamped=np.empty(0, dtype=bool),
        )

    if m_cnt < min_c:
        return _BatchedFitTable(
            min_count=min_c,
            betas=np.empty((0, p), dtype=np.float64),
            fit_ok=np.empty(0, dtype=bool),
            res_var=np.empty(0, dtype=np.float64),
            jensen_smear=np.empty(0, dtype=np.float64),
            duan_smear=np.empty(0, dtype=np.float64),
            duan_clamped=np.empty(0, dtype=bool),
        )

    if precomputed_gram is not None:
        xtx_b, xty_b = precomputed_gram
    elif window_mode == "expanding":
        xtx_b = stream.xtx_exp_cum[min_c - 1 :]
        xty_b = stream.xty_exp_cum[min_c - 1 :]
    else:
        xtx_b, xty_b = _build_rolling_gram_matrices(
            stream, min_count=min_c, train_window=train_window
        )

    betas, fit_ok = _solve_ridge_batch(xtx_b, xty_b, ridge_lambda)
    n_steps = betas.shape[0]
    res_var = np.full(n_steps, np.nan, dtype=np.float64)
    jensen_smear = np.full(n_steps, np.nan, dtype=np.float64)
    duan_smear = np.full(n_steps, np.nan, dtype=np.float64)
    duan_clamped = np.zeros(n_steps, dtype=bool)

    x_valid = stream.x_valid
    y_valid = stream.y_valid

    def _fill_expanding_slice(idx_start: int, idx_end: int) -> None:
        """Compute residuals strictly over ``[:c]`` for each fit index in ``[idx_start, idx_end)``."""
        for chunk_s in range(idx_start, idx_end, _EXP_RESID_CHUNK):
            chunk_e = min(idx_end, chunk_s + _EXP_RESID_CHUNK)
            chunk_len = chunk_e - chunk_s
            max_c_chunk = min_c + chunk_e - 1
            b_sub = betas[chunk_s:chunk_e]
            ok_sub = fit_ok[chunk_s:chunk_e]
            if not np.any(ok_sub):
                continue
            # Elementwise linear prediction: (chunk_len, max_c_chunk), strictly prefix-invariant
            yhat_mat = np.broadcast_to(b_sub[:, 0:1], (chunk_len, max_c_chunk)).copy()
            for j in range(1, p):
                yhat_mat += b_sub[:, j : j + 1] * x_valid[:max_c_chunk, j]
            resid_mat = y_valid[:max_c_chunk] - yhat_mat
            sq_mat = np.square(resid_mat)

            exp_mat: np.ndarray | None = None
            if need_duan:
                # Check if valid prefix cells in this chunk are strictly below overflow threshold
                # Vectorized exp over the whole chunk avoids per-row ufunc dispatch; each row
                # still sums strictly over [:c_val] so truncation max_abs_diff == 0.0.
                valid_ok_rows = resid_mat[ok_sub]
                max_chunk = float(np.nanmax(valid_ok_rows)) if valid_ok_rows.size > 0 else math.nan
                if math.isfinite(max_chunk) and max_chunk <= _DUAN_EXP_OVERFLOW_GUARD:
                    exp_mat = np.exp(resid_mat)

            ok_sub_list = ok_sub.tolist()
            for rel_i in range(chunk_len):
                if not ok_sub_list[rel_i]:
                    continue
                abs_i = chunk_s + rel_i
                c_val = min_c + abs_i
                rss = float(sq_mat[rel_i, :c_val].sum())
                rv = _norm_zero(rss / float(c_val - p))
                res_var[abs_i] = rv
                if need_jensen:
                    half_s2 = 0.5 * rv
                    if math.isfinite(half_s2) and half_s2 <= _DUAN_EXP_OVERFLOW_GUARD:
                        jensen_smear[abs_i] = _norm_zero(math.exp(half_s2))
                if need_duan:
                    if exp_mat is not None:
                        sm = float(exp_mat[rel_i, :c_val].sum()) / float(c_val)
                        if math.isfinite(sm):
                            duan_smear[abs_i] = _norm_zero(sm)
                            duan_clamped[abs_i] = False
                            continue
                    sm_f, cl_f = _compute_duan_smearing(resid_mat[rel_i, :c_val])
                    duan_smear[abs_i] = sm_f
                    duan_clamped[abs_i] = cl_f

    if window_mode == "expanding":
        _fill_expanding_slice(0, n_steps)
    else:
        # Prefix segment c <= train_window (window [0 .. c))
        prefix_end_c = min(m_cnt, train_window)
        n_prefix = max(0, prefix_end_c - min_c + 1)
        if n_prefix > 0:
            _fill_expanding_slice(0, n_prefix)

        # Rolling segment c > train_window (fully vectorized over (n_roll, train_window)!)
        if n_prefix < n_steps:
            roll_start_c = min_c + n_prefix
            r0 = roll_start_c - train_window
            x_w = sliding_window_view(x_valid, train_window, axis=0)[r0:]  # (n_roll, p, W)
            y_w = sliding_window_view(y_valid, train_window, axis=0)[r0:]  # (n_roll, W)
            b_roll = betas[n_prefix:]
            ok_roll = fit_ok[n_prefix:]
            if np.any(ok_roll):
                yhat_w = np.broadcast_to(b_roll[:, 0:1], (n_steps - n_prefix, train_window)).copy()
                for j in range(1, p):
                    yhat_w += b_roll[:, j : j + 1] * x_w[:, j, :]
                resid_w = y_w - yhat_w
                rss_w = np.square(resid_w).sum(axis=-1)
                rv_w = rss_w / float(train_window - p)
                rv_w[rv_w == 0.0] = 0.0
                res_var[n_prefix:] = np.where(ok_roll, rv_w, np.nan)

                if need_jensen:
                    half_w = 0.5 * rv_w
                    good_j = ok_roll & np.isfinite(half_w) & (half_w <= _DUAN_EXP_OVERFLOW_GUARD)
                    j_vals = np.full(n_steps - n_prefix, np.nan, dtype=np.float64)
                    if np.any(good_j):
                        ev = np.exp(half_w[good_j])
                        ev[ev == 0.0] = 0.0
                        j_vals[good_j] = ev
                    jensen_smear[n_prefix:] = j_vals

                if need_duan:
                    max_r_w = resid_w.max(axis=-1)
                    safe_mask = ok_roll & np.isfinite(max_r_w) & (max_r_w <= _DUAN_EXP_OVERFLOW_GUARD)
                    d_vals = np.full(n_steps - n_prefix, np.nan, dtype=np.float64)
                    d_cl = np.zeros(n_steps - n_prefix, dtype=bool)
                    if np.any(safe_mask):
                        sm_safe = np.exp(resid_w[safe_mask]).sum(axis=-1) / float(train_window)
                        fin_safe = np.isfinite(sm_safe)
                        if np.all(fin_safe):
                            sm_safe[sm_safe == 0.0] = 0.0
                            d_vals[safe_mask] = sm_safe
                        else:
                            safe_indices = np.flatnonzero(safe_mask)
                            for loc_i, r_idx in enumerate(safe_indices):
                                if fin_safe[loc_i]:
                                    d_vals[r_idx] = _norm_zero(float(sm_safe[loc_i]))
                                else:
                                    sm_f, cl_f = _compute_duan_smearing(resid_w[r_idx])
                                    d_vals[r_idx] = sm_f
                                    d_cl[r_idx] = cl_f
                    overflow_mask = ok_roll & (~safe_mask)
                    if np.any(overflow_mask):
                        for r_idx in np.flatnonzero(overflow_mask):
                            sm_f, cl_f = _compute_duan_smearing(resid_w[r_idx])
                            d_vals[r_idx] = sm_f
                            d_cl[r_idx] = cl_f
                    duan_smear[n_prefix:] = d_vals
                    duan_clamped[n_prefix:] = d_cl

    return _BatchedFitTable(
        min_count=min_c,
        betas=betas,
        fit_ok=fit_ok,
        res_var=res_var,
        jensen_smear=jensen_smear,
        duan_smear=duan_smear,
        duan_clamped=duan_clamped,
    )


def _materialize_regression_points(
    data: _PrecomputedSymbolData,
    stream: _ResolvedStream,
    fit_table: _BatchedFitTable,
    *,
    model_id: str,
    feature_arrays: tuple[np.ndarray, ...],
    require_iv30: bool,
    window_mode: Literal["rolling_252", "expanding"],
    train_window: int,
    retransformation: Literal["jensen_gaussian", "duan_smearing"],
) -> list[HarIvForecastPointPy]:
    """Emit ``list[HarIvForecastPointPy]`` from a precomputed ``_BatchedFitTable``."""
    n = data.n
    h = data.horizon_bars
    eps = data.eps
    k = len(feature_arrays)
    if n == 0:
        return []

    expanding = window_mode == "expanding"
    use_jensen = retransformation == "jensen_gaussian"
    min_c = fit_table.min_count
    betas = fit_table.betas
    fit_ok = fit_table.fit_ok
    res_var_arr = fit_table.res_var
    smear_arr = fit_table.jensen_smear if use_jensen else fit_table.duan_smear
    clamped_arr = fit_table.duan_clamped

    # Pre-build coefficient tuples once per unique fit index via fast .tolist()
    fit_ok_list = fit_ok.tolist()
    coeff_tuples: list[tuple[float, ...] | None] = [
        tuple(row) if ok else None for row, ok in zip(betas.tolist(), fit_ok_list)
    ]

    ts_ints = data.ts_ints
    ts_err_reason = data.ts_err_reason
    res_counts = stream.res_count_at_t
    xiv = data.xiv

    # Vectorize current-bar finiteness checks once
    iv_finite = np.isfinite(xiv) if require_iv30 else None
    feat_finite = np.ones(n, dtype=bool)
    for feat in feature_arrays:
        feat_finite &= np.isfinite(feat)

    # Convert numpy arrays to Python lists for fast scalar indexing in the final point emission loop
    feat_lists = [feat.tolist() for feat in feature_arrays]
    res_counts_list = res_counts.tolist()
    feat_finite_list = feat_finite.tolist()
    iv_finite_list = iv_finite.tolist() if iv_finite is not None else None
    res_var_list = res_var_arr.tolist()
    smear_list = smear_arr.tolist()
    clamped_list = clamped_arr.tolist()
    max_n_fit_roll = train_window
    tr_days = float(TRADING_DAYS_PER_YEAR)

    out: list[HarIvForecastPointPy] = []
    append = out.append
    point_cls = HarIvForecastPointPy
    nan = math.nan
    isfinite = math.isfinite
    exp_fn = math.exp
    log_fn = math.log
    sqrt_fn = math.sqrt

    for t in range(n):
        ts_t = ts_ints[t]
        ts_err = ts_err_reason[t]
        if ts_err is not None:
            append(
                point_cls(t, ts_t, h, model_id, "ABSTAIN", nan, nan, nan, 0, nan, False, nan, None, ts_err)
            )
            continue

        c_val = res_counts_list[t]
        n_fit = c_val if expanding else (max_n_fit_roll if c_val > max_n_fit_roll else c_val)

        if iv_finite_list is not None and not iv_finite_list[t]:
            append(
                point_cls(
                    t, ts_t, h, model_id, "ABSTAIN", nan, nan, nan, n_fit, nan, False, nan, None,
                    "MISSING_OR_INVALID_IV30",
                )
            )
            continue

        if not feat_finite_list[t]:
            append(
                point_cls(
                    t, ts_t, h, model_id, "ABSTAIN", nan, nan, nan, n_fit, nan, False, nan, None,
                    "INVALID_CURRENT_REGRESSORS",
                )
            )
            continue

        if n_fit < min_c:
            append(
                point_cls(
                    t, ts_t, h, model_id, "ABSTAIN", nan, nan, nan, n_fit, nan, False, nan, None,
                    "INSUFFICIENT_FIT_OBSERVATIONS",
                )
            )
            continue

        f_idx = c_val - min_c
        if not fit_ok_list[f_idx]:
            append(
                point_cls(
                    t, ts_t, h, model_id, "ABSTAIN", nan, nan, nan, n_fit, nan, False, nan, None,
                    "SINGULAR_DESIGN_MATRIX",
                )
            )
            continue

        coeffs = coeff_tuples[f_idx]
        assert coeffs is not None
        y_hat_t = coeffs[0]
        if k == 4:
            y_hat_t += (
                coeffs[1] * feat_lists[0][t]
                + coeffs[2] * feat_lists[1][t]
                + coeffs[3] * feat_lists[2][t]
                + coeffs[4] * feat_lists[3][t]
            )
        elif k == 3:
            y_hat_t += (
                coeffs[1] * feat_lists[0][t]
                + coeffs[2] * feat_lists[1][t]
                + coeffs[3] * feat_lists[2][t]
            )
        elif k == 1:
            y_hat_t += coeffs[1] * feat_lists[0][t]
        else:
            for j in range(k):
                y_hat_t += coeffs[j + 1] * feat_lists[j][t]

        rv = res_var_list[f_idx]
        smear = smear_list[f_idx]
        clamped = False if use_jensen else clamped_list[f_idx]

        if not (isfinite(y_hat_t) and isfinite(smear) and smear > 0.0):
            append(
                point_cls(
                    t, ts_t, h, model_id, "ABSTAIN", nan, nan, nan, n_fit, nan, False, nan, None,
                    "NON_FINITE_FORECAST",
                )
            )
            continue

        if use_jensen:
            log_total = y_hat_t + 0.5 * rv
            if not isfinite(log_total) or log_total > _EXP_LOG_FORECAST_GUARD:
                append(
                    point_cls(
                        t, ts_t, h, model_id, "ABSTAIN", nan, nan, nan, n_fit, nan, False, nan, None,
                        "NON_FINITE_FORECAST",
                    )
                )
                continue
            raw_var = exp_fn(log_total)
        else:
            log_smear = log_fn(smear)
            if not isfinite(log_smear) or (y_hat_t + log_smear) > _EXP_LOG_FORECAST_GUARD:
                append(
                    point_cls(
                        t, ts_t, h, model_id, "ABSTAIN", nan, nan, nan, n_fit, nan, False, nan, None,
                        "NON_FINITE_FORECAST",
                    )
                )
                continue
            raw_var = (
                exp_fn(y_hat_t) * smear
                if y_hat_t <= _DUAN_EXP_OVERFLOW_GUARD
                else exp_fn(y_hat_t + log_smear)
            )

        if not isfinite(raw_var):
            append(
                point_cls(
                    t, ts_t, h, model_id, "ABSTAIN", nan, nan, nan, n_fit, nan, False, nan, None,
                    "NON_FINITE_FORECAST",
                )
            )
            continue

        f_var = raw_var - eps
        if f_var < eps:
            f_var = eps
        if f_var == 0.0:
            f_var = 0.0
        f_vol = sqrt_fn(tr_days * f_var)
        if f_vol == 0.0:
            f_vol = 0.0
        if not (isfinite(f_var) and f_var > 0.0 and isfinite(f_vol) and f_vol > 0.0):
            append(
                point_cls(
                    t, ts_t, h, model_id, "ABSTAIN", nan, nan, nan, n_fit, nan, False, nan, None,
                    "NON_FINITE_FORECAST",
                )
            )
            continue

        append(
            point_cls(
                t,
                ts_t,
                h,
                model_id,
                "OK",
                f_var,
                f_vol,
                0.0 if y_hat_t == 0.0 else y_hat_t,
                n_fit,
                smear,
                clamped,
                rv,
                coeffs,
                None,
            )
        )

    return out


def _evaluate_causal_rw20_from_precomputed(
    data: _PrecomputedSymbolData,
    *,
    rw_window: int = 20,
) -> list[HarIvForecastPointPy]:
    """Strictly causal Random-Walk realized variance baseline (``CAUSAL_RW20``)."""
    if isinstance(rw_window, bool) or not isinstance(rw_window, int) or rw_window < 1:
        raise ValueError(f"rw_window must be an integer >= 1, got {rw_window!r}")

    n = data.n
    h = data.horizon_bars
    eps = data.eps
    if n == 0:
        return []

    cc_sq = data.cc_sq
    rw_vals = np.full(n, np.nan, dtype=np.float64)
    if n >= rw_window:
        cc_w = sliding_window_view(cc_sq, rw_window)
        ok_w = np.all(np.isfinite(cc_w) & (cc_w >= 0.0), axis=-1)
        if np.any(ok_w):
            means = cc_w[ok_w].sum(axis=-1) / float(rw_window)
            means = np.maximum(eps, means)
            means[means == 0.0] = 0.0
            rw_vals[rw_window - 1 :][ok_w] = means

    ts_ints = data.ts_ints
    ts_err_reason = data.ts_err_reason
    rw_list = rw_vals.tolist()
    tr_days = float(TRADING_DAYS_PER_YEAR)
    point_cls = HarIvForecastPointPy
    nan = math.nan
    isfinite = math.isfinite
    sqrt_fn = math.sqrt
    log_fn = math.log

    out: list[HarIvForecastPointPy] = []
    append = out.append
    for t in range(n):
        ts_t = ts_ints[t]
        ts_err = ts_err_reason[t]
        if ts_err is not None:
            append(
                point_cls(t, ts_t, h, "CAUSAL_RW20", "ABSTAIN", nan, nan, nan, 0, nan, False, nan, None, ts_err)
            )
            continue

        if t < rw_window - 1:
            append(
                point_cls(
                    t, ts_t, h, "CAUSAL_RW20", "ABSTAIN", nan, nan, nan, 0, nan, False, nan, None,
                    "INSUFFICIENT_RW_WINDOW",
                )
            )
            continue

        f_var = rw_list[t]
        if not isfinite(f_var):
            append(
                point_cls(
                    t, ts_t, h, "CAUSAL_RW20", "ABSTAIN", nan, nan, nan, 0, nan, False, nan, None,
                    "INVALID_RW_WINDOW_RETURNS",
                )
            )
            continue

        f_vol = sqrt_fn(tr_days * f_var)
        lv = log_fn(f_var)
        append(
            point_cls(
                t,
                ts_t,
                h,
                "CAUSAL_RW20",
                "OK",
                f_var,
                0.0 if f_vol == 0.0 else f_vol,
                0.0 if lv == 0.0 else lv,
                rw_window,
                nan,
                False,
                nan,
                None,
                None,
            )
        )
    return out


def _evaluate_expanding_mean_var_from_precomputed(
    data: _PrecomputedSymbolData,
) -> list[HarIvForecastPointPy]:
    """Strictly causal expanding arithmetic mean of resolved ``RV_{s,H}`` (``s <= t - H``)."""
    n = data.n
    h = data.horizon_bars
    eps = data.eps
    if n == 0:
        return []

    rv_fwd_list = data.rv_fwd_mean.tolist()
    ts_ints = data.ts_ints
    ts_err_reason = data.ts_err_reason
    tr_days = float(TRADING_DAYS_PER_YEAR)
    point_cls = HarIvForecastPointPy
    nan = math.nan
    isfinite = math.isfinite
    sqrt_fn = math.sqrt
    log_fn = math.log

    out: list[HarIvForecastPointPy] = []
    append = out.append
    rv_sum = 0.0
    rv_cnt = 0

    for t in range(n):
        ts_t = ts_ints[t]
        ts_err = ts_err_reason[t]
        if ts_err is not None:
            append(
                point_cls(
                    t, ts_t, h, "EXPANDING_MEAN_VAR", "ABSTAIN", nan, nan, nan, 0, nan, False, nan, None, ts_err
                )
            )
            continue

        s_new = t - h
        if s_new >= 0:
            rv_s = rv_fwd_list[s_new]
            if isfinite(rv_s) and rv_s >= 0.0:
                rv_sum += rv_s if rv_s >= eps else eps
                rv_cnt += 1

        if rv_cnt < 1:
            append(
                point_cls(
                    t, ts_t, h, "EXPANDING_MEAN_VAR", "ABSTAIN", nan, nan, nan, 0, nan, False, nan, None,
                    "INSUFFICIENT_RESOLVED_RV",
                )
            )
            continue

        mean_v = rv_sum / float(rv_cnt)
        f_var = mean_v if mean_v >= eps else eps
        if f_var == 0.0:
            f_var = 0.0
        f_vol = sqrt_fn(tr_days * f_var)
        lv = log_fn(f_var)
        append(
            point_cls(
                t,
                ts_t,
                h,
                "EXPANDING_MEAN_VAR",
                "OK",
                f_var,
                0.0 if f_vol == 0.0 else f_vol,
                0.0 if lv == 0.0 else lv,
                rv_cnt,
                nan,
                False,
                nan,
                None,
                None,
            )
        )
    return out


def _evaluate_orats_iv30_raw_from_precomputed(
    data: _PrecomputedSymbolData,
) -> list[HarIvForecastPointPy]:
    """Strictly PIT ``ORATS_IV30_RAW`` baseline: ``iv30_ann(t)^2 / 252.0``."""
    n = data.n
    h = data.horizon_bars
    if n == 0:
        return []

    iv_list = data.iv_ann.tolist()
    ts_ints = data.ts_ints
    ts_err_reason = data.ts_err_reason
    tr_days = float(TRADING_DAYS_PER_YEAR)
    point_cls = HarIvForecastPointPy
    nan = math.nan
    isfinite = math.isfinite
    sqrt_fn = math.sqrt
    log_fn = math.log

    out: list[HarIvForecastPointPy] = []
    append = out.append
    for t in range(n):
        ts_t = ts_ints[t]
        ts_err = ts_err_reason[t]
        if ts_err is not None:
            append(
                point_cls(t, ts_t, h, "ORATS_IV30_RAW", "ABSTAIN", nan, nan, nan, 0, nan, False, nan, None, ts_err)
            )
            continue

        iv = iv_list[t]
        if not (isfinite(iv) and iv > 0.0):
            append(
                point_cls(
                    t, ts_t, h, "ORATS_IV30_RAW", "ABSTAIN", nan, nan, nan, 0, nan, False, nan, None,
                    "MISSING_OR_INVALID_IV30",
                )
            )
            continue

        f_var = (iv * iv) / tr_days
        if f_var == 0.0:
            f_var = 0.0
        if not (isfinite(f_var) and f_var > 0.0):
            append(
                point_cls(
                    t, ts_t, h, "ORATS_IV30_RAW", "ABSTAIN", nan, nan, nan, 0, nan, False, nan, None,
                    "NON_FINITE_FORECAST",
                )
            )
            continue

        f_vol = sqrt_fn(tr_days * f_var)
        lv = log_fn(f_var)
        append(
            point_cls(
                t,
                ts_t,
                h,
                "ORATS_IV30_RAW",
                "OK",
                f_var,
                0.0 if f_vol == 0.0 else f_vol,
                0.0 if lv == 0.0 else lv,
                0,
                nan,
                False,
                nan,
                None,
                None,
            )
        )
    return out


def evaluate_causal_har_iv_series(
    bars: Sequence[Mapping[str, Any]],
    iv30_ann: Sequence[float | None] | np.ndarray | None,
    *,
    horizon_bars: int,
    spec: HarIvModelSpec,
) -> list[HarIvForecastPointPy]:
    """Evaluate a single strictly causal Log-HAR-IV model over ``bars`` and ``iv30_ann``."""
    data = _precompute_symbol_data(
        bars,
        iv30_ann,
        horizon_bars=horizon_bars,
        eps=spec.eps,
    )
    feats = (data.xd, data.xw, data.xm, data.xiv)
    stream = _build_resolved_stream(data, feats)
    fit_table = _compute_batched_fit_table(
        stream,
        window_mode=spec.window_mode,
        train_window=spec.train_window,
        min_fit_observations=spec.min_fit_observations,
        ridge_lambda=spec.ridge_lambda,
        need_jensen=(spec.retransformation == "jensen_gaussian"),
        need_duan=(spec.retransformation == "duan_smearing"),
    )
    return _materialize_regression_points(
        data,
        stream,
        fit_table,
        model_id=spec.model_id,
        feature_arrays=feats,
        require_iv30=True,
        window_mode=spec.window_mode,
        train_window=spec.train_window,
        retransformation=spec.retransformation,
    )


def evaluate_orats_iv30_raw_series(
    bars: Sequence[Mapping[str, Any]],
    iv30_ann: Sequence[float | None] | np.ndarray | None,
    *,
    horizon_bars: int,
) -> list[HarIvForecastPointPy]:
    """Evaluate strictly PIT ``ORATS_IV30_RAW`` daily variance forecast series."""
    data = _precompute_symbol_data(
        bars,
        iv30_ann,
        horizon_bars=horizon_bars,
        eps=1e-10,
    )
    return _evaluate_orats_iv30_raw_from_precomputed(data)


def evaluate_orats_iv30_calibrated_series(
    bars: Sequence[Mapping[str, Any]],
    iv30_ann: Sequence[float | None] | np.ndarray | None,
    *,
    horizon_bars: int,
    min_fit_observations: int = 60,
    ridge_lambda: float = 1e-4,
    eps: float = 1e-10,
) -> list[HarIvForecastPointPy]:
    """Evaluate strictly causal expanding Mincer-Zarnowitz ``ORATS_IV30_CALIBRATED`` series.

    Fits ``ln(RV_H) = a + b * ln(iv30_daily_var + eps)`` strictly over resolved pairs
    ``s <= t - H`` with unpenalized intercept (``ridge_lambda = 1e-4`` on slope ``b``)
    and exact causal Duan smearing retransformation.
    """
    if (
        isinstance(min_fit_observations, bool)
        or not isinstance(min_fit_observations, int)
        or min_fit_observations < 1
    ):
        raise ValueError(
            f"min_fit_observations must be an integer >= 1, got {min_fit_observations!r}"
        )
    if (
        isinstance(ridge_lambda, bool)
        or not isinstance(ridge_lambda, (int, float))
        or not math.isfinite(float(ridge_lambda))
        or float(ridge_lambda) < 0.0
    ):
        raise ValueError(f"ridge_lambda must be finite >= 0, got {ridge_lambda!r}")

    data = _precompute_symbol_data(
        bars,
        iv30_ann,
        horizon_bars=horizon_bars,
        eps=eps,
    )
    feats = (data.xiv,)
    stream = _build_resolved_stream(data, feats)
    fit_table = _compute_batched_fit_table(
        stream,
        window_mode="expanding",
        train_window=252,
        min_fit_observations=min_fit_observations,
        ridge_lambda=float(ridge_lambda),
        need_jensen=False,
        need_duan=True,
    )
    return _materialize_regression_points(
        data,
        stream,
        fit_table,
        model_id="ORATS_IV30_CALIBRATED",
        feature_arrays=feats,
        require_iv30=True,
        window_mode="expanding",
        train_window=252,
        retransformation="duan_smearing",
    )


def evaluate_all_dr1_v2_models_for_symbol(
    bars: Sequence[Mapping[str, Any]],
    iv30_ann: Sequence[float | None] | np.ndarray | None,
    *,
    horizon_bars: int,
    rw_window: int = 20,
    min_fit_observations: int = 60,
    eps: float = 1e-10,
) -> dict[str, list[HarIvForecastPointPy]]:
    """Evaluate all 10 DR-1 v2 models (5 baselines + 5 Log-HAR-IV candidates) for one symbol.

    Computes OHLC variance features once and shares resolved streams and Gram matrices
    across Log-HAR-IV variants while remaining bit-for-bit identical to standalone evaluators.
    """
    if (
        isinstance(min_fit_observations, bool)
        or not isinstance(min_fit_observations, int)
        or min_fit_observations < 1
    ):
        raise ValueError(
            f"min_fit_observations must be an integer >= 1, got {min_fit_observations!r}"
        )

    data = _precompute_symbol_data(
        bars,
        iv30_ann,
        horizon_bars=horizon_bars,
        eps=eps,
    )

    # 1. Baselines
    rw20_pts = _evaluate_causal_rw20_from_precomputed(data, rw_window=rw_window)
    exp_mean_pts = _evaluate_expanding_mean_var_from_precomputed(data)
    iv_raw_pts = _evaluate_orats_iv30_raw_from_precomputed(data)

    v1_feats = (data.xd, data.xw, data.xm)
    v1_stream = _build_resolved_stream(data, v1_feats)
    v1_table = _compute_batched_fit_table(
        v1_stream,
        window_mode="rolling_252",
        train_window=252,
        min_fit_observations=min_fit_observations,
        ridge_lambda=1e-4,
        need_jensen=True,
        need_duan=False,
    )
    v1_pts = _materialize_regression_points(
        data,
        v1_stream,
        v1_table,
        model_id="V1_LOG_HAR_RV_ROLL252",
        feature_arrays=v1_feats,
        require_iv30=False,
        window_mode="rolling_252",
        train_window=252,
        retransformation="jensen_gaussian",
    )

    iv_cal_feats = (data.xiv,)
    iv_cal_stream = _build_resolved_stream(data, iv_cal_feats)
    iv_cal_table = _compute_batched_fit_table(
        iv_cal_stream,
        window_mode="expanding",
        train_window=252,
        min_fit_observations=min_fit_observations,
        ridge_lambda=1e-4,
        need_jensen=False,
        need_duan=True,
    )
    iv_cal_pts = _materialize_regression_points(
        data,
        iv_cal_stream,
        iv_cal_table,
        model_id="ORATS_IV30_CALIBRATED",
        feature_arrays=iv_cal_feats,
        require_iv30=True,
        window_mode="expanding",
        train_window=252,
        retransformation="duan_smearing",
    )

    # 2. Five Log-HAR-IV candidates sharing resolved stream, rolling Gram matrices, and v2b/v2c fit!
    har_iv_feats = (data.xd, data.xw, data.xm, data.xiv)
    har_iv_stream = _build_resolved_stream(data, har_iv_feats)
    min_c_har_iv = max(min_fit_observations, 6)

    roll_gram = (
        _build_rolling_gram_matrices(har_iv_stream, min_count=min_c_har_iv, train_window=252)
        if 252 >= min_c_har_iv
        else None
    )

    tab_v2a = _compute_batched_fit_table(
        har_iv_stream,
        window_mode="rolling_252",
        train_window=252,
        min_fit_observations=min_fit_observations,
        ridge_lambda=1e-4,
        need_jensen=True,
        need_duan=False,
        precomputed_gram=roll_gram,
    )
    tab_v2e = _compute_batched_fit_table(
        har_iv_stream,
        window_mode="rolling_252",
        train_window=252,
        min_fit_observations=min_fit_observations,
        ridge_lambda=1.0,
        need_jensen=False,
        need_duan=True,
        precomputed_gram=roll_gram,
    )
    # v2b and v2c share IDENTICAL expanding lambda=1e-4 regression & residuals!
    tab_v2bc = _compute_batched_fit_table(
        har_iv_stream,
        window_mode="expanding",
        train_window=252,
        min_fit_observations=min_fit_observations,
        ridge_lambda=1e-4,
        need_jensen=True,
        need_duan=True,
    )
    tab_v2d = _compute_batched_fit_table(
        har_iv_stream,
        window_mode="expanding",
        train_window=252,
        min_fit_observations=min_fit_observations,
        ridge_lambda=1.0,
        need_jensen=False,
        need_duan=True,
    )

    return {
        "CAUSAL_RW20": rw20_pts,
        "EXPANDING_MEAN_VAR": exp_mean_pts,
        "V1_LOG_HAR_RV_ROLL252": v1_pts,
        "ORATS_IV30_RAW": iv_raw_pts,
        "ORATS_IV30_CALIBRATED": iv_cal_pts,
        "v2a_har_iv_roll252_jensen": _materialize_regression_points(
            data,
            har_iv_stream,
            tab_v2a,
            model_id="v2a_har_iv_roll252_jensen",
            feature_arrays=har_iv_feats,
            require_iv30=True,
            window_mode="rolling_252",
            train_window=252,
            retransformation="jensen_gaussian",
        ),
        "v2b_har_iv_exp_jensen": _materialize_regression_points(
            data,
            har_iv_stream,
            tab_v2bc,
            model_id="v2b_har_iv_exp_jensen",
            feature_arrays=har_iv_feats,
            require_iv30=True,
            window_mode="expanding",
            train_window=252,
            retransformation="jensen_gaussian",
        ),
        "v2c_har_iv_exp_duan": _materialize_regression_points(
            data,
            har_iv_stream,
            tab_v2bc,
            model_id="v2c_har_iv_exp_duan",
            feature_arrays=har_iv_feats,
            require_iv30=True,
            window_mode="expanding",
            train_window=252,
            retransformation="duan_smearing",
        ),
        "v2d_har_iv_exp_duan_ridge1": _materialize_regression_points(
            data,
            har_iv_stream,
            tab_v2d,
            model_id="v2d_har_iv_exp_duan_ridge1",
            feature_arrays=har_iv_feats,
            require_iv30=True,
            window_mode="expanding",
            train_window=252,
            retransformation="duan_smearing",
        ),
        "v2e_har_iv_roll252_duan_ridge1": _materialize_regression_points(
            data,
            har_iv_stream,
            tab_v2e,
            model_id="v2e_har_iv_roll252_duan_ridge1",
            feature_arrays=har_iv_feats,
            require_iv30=True,
            window_mode="rolling_252",
            train_window=252,
            retransformation="duan_smearing",
        ),
    }


__all__ = [
    "ALL_EVALUATED_MODEL_IDS",
    "BASELINE_MODEL_IDS",
    "CANDIDATE_MODEL_IDS",
    "HarIvForecastPointPy",
    "HarIvModelSpec",
    "V2_CANDIDATE_SPECS",
    "evaluate_all_dr1_v2_models_for_symbol",
    "evaluate_causal_har_iv_series",
    "evaluate_orats_iv30_calibrated_series",
    "evaluate_orats_iv30_raw_series",
    "solve_ridge_linear_system",
]
