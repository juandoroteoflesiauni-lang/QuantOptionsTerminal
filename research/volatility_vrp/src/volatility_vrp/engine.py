"""F3-4 Python Mirror Engine for Causal OHLC Estimators, Log-HAR-RV, Cones & VRP (DR-1).

Maintains <= 1e-12 numerical parity against ``fixtures/dr1_volatility_vrp_reference.json``
and ``src/core/volatility/``.
"""

from __future__ import annotations

from dataclasses import dataclass
import math
from typing import Any, Literal, Mapping, Sequence

TRADING_DAYS_PER_YEAR = 252
MAX_VOLATILITY_UTC_SEC_EXCLUSIVE = 100_000_000_000

VOLATILITY_HORIZONS: tuple[int, ...] = (2, 5, 10, 15)
CONE_HORIZONS: tuple[int, ...] = (2, 5, 10, 15, 21, 60)

VolatilityUniverse = Literal["US_FULL", "US_INDEX", "ADR_DUAL", "BYMA_LITE"]
VolatilityRegime = Literal["LOW_VOL", "NORMAL", "ELEVATED", "STRESS", "UNKNOWN"]
HarForecastStatus = Literal["VALID", "DEGRADED", "ABSTAIN"]
HarEstimatorMode = Literal["LOG_HAR_OLS_RIDGE", "BYMA_LITE_TIME_SCALED_PROXY"]
ConeHorizonStatus = Literal["VALID", "DEGRADED", "INSUFFICIENT_HISTORY", "ABSTAIN"]
VrpAlignmentStatus = Literal["VALID", "DEGRADED", "ABSTAIN", "NOT_SUPPORTED"]

VOLATILITY_CONTEXT_GOVERNANCE_META: dict[str, Any] = {
    "regimeTag": "CONTEXT_ONLY",
    "executionAuthorized": False,
}

VOLATILITY_EXPERIMENTAL_GOVERNANCE_META: dict[str, Any] = {
    "regimeTag": "EXPERIMENT_ONLY",
    "executionAuthorized": False,
    "validationStage": "UNVALIDATED_CORE",
}

_PARKINSON_DENOM = 4.0 * math.log(2.0)
_GARMAN_KLASS_COEFF = 2.0 * math.log(2.0) - 1.0
_SQRT_252 = math.sqrt(TRADING_DAYS_PER_YEAR)
_SINGULAR_PIVOT_TOL = 1e-15


@dataclass(frozen=True)
class DailyOhlcVariancePointPy:
    timestamp_utc_sec: float
    cc_squared_return: float
    overnight_squared_return: float
    parkinson_var: float
    garman_klass_var: float
    rogers_satchell_var: float
    gk_with_overnight_var: float
    is_valid_ohlc: bool


@dataclass(frozen=True)
class RollingWindowVolatilityPointPy:
    timestamp_utc_sec: float
    timestamp_unit: Literal["UTC_SECONDS"]
    window_bars: int
    cc_vol_ann: float
    parkinson_vol_ann: float
    garman_klass_vol_ann: float
    rogers_satchell_vol_ann: float
    yang_zhang_vol_ann: float
    time_scaled_vol_ann: float
    governance: dict[str, Any]


@dataclass(frozen=True)
class HarForecastResultPy:
    as_of_utc_sec: float
    timestamp_unit: Literal["UTC_SECONDS"]
    universe: VolatilityUniverse
    horizon_bars: int
    status: HarForecastStatus
    estimator_mode: HarEstimatorMode
    fit_sample_size: int
    intercept: float
    beta_daily: float
    beta_weekly: float
    beta_monthly: float
    residual_variance: float
    forecast_daily_variance: float
    forecast_vol_ann: float
    rw_baseline_daily_variance: float
    rw_baseline_vol_ann: float
    const_null_daily_variance: float
    reason_codes: tuple[str, ...]
    governance: dict[str, Any]


@dataclass(frozen=True)
class CausalVolatilityConeHorizonPy:
    horizon_bars: int
    sample_count: int
    current_vol_ann: float
    p10_vol_ann: float
    p25_vol_ann: float
    p50_vol_ann: float
    p75_vol_ann: float
    p90_vol_ann: float
    percentile_rank01: float
    regime: VolatilityRegime
    status: ConeHorizonStatus


@dataclass(frozen=True)
class CausalVolatilityConesSnapshotPy:
    as_of_utc_sec: float
    timestamp_unit: Literal["UTC_SECONDS"]
    universe: VolatilityUniverse
    lookback_obs: int
    min_cone_obs: int
    horizons: tuple[CausalVolatilityConeHorizonPy, ...]
    governance: dict[str, Any]


@dataclass(frozen=True)
class VrpAlignmentResultPy:
    as_of_utc_sec: float
    timestamp_unit: Literal["UTC_SECONDS"]
    universe: VolatilityUniverse
    horizon_bars: int
    status: VrpAlignmentStatus
    implied_vol_ann: float
    implied_tenor_trading_days: float
    forecast_vol_ann: float
    vrp_vol_spread: float
    vrp_variance_spread: float
    vrp_ratio: float
    tenor_mismatch_trading_days: float
    reason_codes: tuple[str, ...]
    governance: dict[str, Any]


def _norm_zero(val: float) -> float:
    return 0.0 if val == 0.0 else val


def is_valid_volatility_utc_sec(ts: Any) -> bool:
    if isinstance(ts, bool) or ts is None:
        return False
    if isinstance(ts, int):
        return 0 < ts < MAX_VOLATILITY_UTC_SEC_EXCLUSIVE
    if isinstance(ts, float) and math.isfinite(ts) and ts.is_integer():
        return 0 < int(ts) < MAX_VOLATILITY_UTC_SEC_EXCLUSIVE
    return False


def is_valid_single_ohlc_bar(bar: Mapping[str, Any]) -> bool:
    if bar.get("isMissingBar") is True:
        return False
    if not is_valid_volatility_utc_sec(bar.get("timestampUtcSec")):
        return False
    for key in ("open", "high", "low", "close", "volume"):
        val = bar.get(key)
        if val is None or isinstance(val, bool) or not math.isfinite(float(val)):
            return False
    o, h, l, c, v = (
        float(bar["open"]),
        float(bar["high"]),
        float(bar["low"]),
        float(bar["close"]),
        float(bar["volume"]),
    )
    if o <= 0.0 or h <= 0.0 or l <= 0.0 or c <= 0.0 or v < 0.0:
        return False
    return h >= max(o, c) and l <= min(o, c) and h >= l


def compute_daily_ohlc_variance_series(
    bars: Sequence[Mapping[str, Any]],
) -> tuple[DailyOhlcVariancePointPy, ...]:
    out: list[DailyOhlcVariancePointPy] = []
    max_valid_ts = -math.inf
    prev_valid = False
    prev_close = math.nan

    for t, bar in enumerate(bars):
        raw_ts = bar.get("timestampUtcSec")
        ts_ok = is_valid_volatility_utc_sec(raw_ts)
        prev_raw = None if t == 0 else bars[t - 1].get("timestampUtcSec")
        prev_ts_ok = True if t == 0 else is_valid_volatility_utc_sec(prev_raw)
        monotonic = (
            ts_ok
            and float(raw_ts) > max_valid_ts  # type: ignore[arg-type]
            and (t == 0 or (prev_ts_ok and int(raw_ts) > int(prev_raw)))  # type: ignore[arg-type]
        )
        if ts_ok and float(raw_ts) > max_valid_ts:  # type: ignore[arg-type]
            max_valid_ts = float(raw_ts)  # type: ignore[arg-type]

        bar_valid = monotonic and is_valid_single_ohlc_bar(bar)
        if not bar_valid:
            out.append(
                DailyOhlcVariancePointPy(
                    timestamp_utc_sec=float(int(raw_ts)) if ts_ok else math.nan,  # type: ignore[arg-type]
                    cc_squared_return=math.nan,
                    overnight_squared_return=math.nan,
                    parkinson_var=math.nan,
                    garman_klass_var=math.nan,
                    rogers_satchell_var=math.nan,
                    gk_with_overnight_var=math.nan,
                    is_valid_ohlc=False,
                )
            )
            prev_valid = False
            prev_close = math.nan
            continue

        o = float(bar["open"])
        h = float(bar["high"])
        l = float(bar["low"])
        c = float(bar["close"])

        log_hl = math.log(h / l)
        log_co = math.log(c / o)
        pk_var = _norm_zero((log_hl * log_hl) / _PARKINSON_DENOM)
        gk_var = _norm_zero(0.5 * log_hl * log_hl - _GARMAN_KLASS_COEFF * log_co * log_co)
        rs_var = _norm_zero(math.log(h / c) * math.log(h / o) + math.log(l / c) * math.log(l / o))

        if t > 0 and prev_valid and math.isfinite(prev_close) and prev_close > 0.0:
            log_cc = math.log(c / prev_close)
            log_on = math.log(o / prev_close)
            cc_sq = _norm_zero(log_cc * log_cc)
            on_sq = _norm_zero(log_on * log_on)
            gk_on = _norm_zero(on_sq + gk_var)
        else:
            cc_sq = math.nan
            on_sq = math.nan
            gk_on = math.nan

        out.append(
            DailyOhlcVariancePointPy(
                timestamp_utc_sec=float(int(raw_ts)),  # type: ignore[arg-type]
                cc_squared_return=cc_sq,
                overnight_squared_return=on_sq,
                parkinson_var=pk_var,
                garman_klass_var=gk_var,
                rogers_satchell_var=rs_var,
                gk_with_overnight_var=gk_on,
                is_valid_ohlc=True,
            )
        )
        prev_valid = True
        prev_close = c

    return tuple(out)


def _compute_yang_zhang_annual(window_bars: Sequence[Mapping[str, Any]]) -> float:
    n = len(window_bars) - 1
    if n < 2:
        return math.nan
    for b in window_bars:
        if not is_valid_single_ohlc_bar(b) or float(b["volume"]) == 0.0:
            return math.nan

    o_vals: list[float] = []
    c_vals: list[float] = []
    sum_rs = 0.0
    for i in range(1, len(window_bars)):
        prev_c = float(window_bars[i - 1]["close"])
        o = float(window_bars[i]["open"])
        h = float(window_bars[i]["high"])
        l = float(window_bars[i]["low"])
        c = float(window_bars[i]["close"])
        o_vals.append(math.log(o / prev_c))
        c_vals.append(math.log(c / o))
        sum_rs += math.log(h / c) * math.log(h / o) + math.log(l / c) * math.log(l / o)

    mean_o = sum(o_vals) / float(n)
    mean_c = sum(c_vals) / float(n)
    ss_o = sum((x - mean_o) ** 2 for x in o_vals) / float(n - 1)
    ss_c = sum((x - mean_c) ** 2 for x in c_vals) / float(n - 1)
    rs_mean = sum_rs / float(n)
    k_w = 0.34 / (1.34 + float(n + 1) / float(n - 1))
    yz_var = ss_o + k_w * ss_c + (1.0 - k_w) * rs_mean
    if not math.isfinite(yz_var) or yz_var < 0.0:
        return math.nan
    return _norm_zero(math.sqrt(yz_var) * _SQRT_252)


def _compute_window_time_scaled_vol(
    bars: Sequence[Mapping[str, Any]],
    start_idx: int,
    end_idx: int,
) -> tuple[int, float, float]:
    if start_idx < 0 or end_idx >= len(bars) or end_idx < start_idx:
        return 0, math.nan, math.nan

    last_ts = -math.inf
    for k in range(0, end_idx + 1):
        ts = bars[k].get("timestampUtcSec")
        if not is_valid_volatility_utc_sec(ts) or float(ts) <= last_ts:  # type: ignore[arg-type]
            return 0, math.nan, math.nan
        last_ts = float(ts)  # type: ignore[arg-type]

    official_obs: list[tuple[bool, float, float]] = []
    for i in range(start_idx, end_idx + 1):
        b = bars[i]
        is_off = True if b.get("isOfficialTradingDay") is None else bool(b["isOfficialTradingDay"])
        if not is_off:
            continue
        is_miss = b.get("isMissingBar") is True
        if is_miss:
            official_obs.append((True, 0.0, math.nan))
            continue
        if not is_valid_single_ohlc_bar(b):
            return 0, math.nan, math.nan
        nv_raw = b.get("notionalVolumeArs")
        if nv_raw is not None:
            if isinstance(nv_raw, bool) or not math.isfinite(float(nv_raw)) or float(nv_raw) < 0.0:
                return 0, math.nan, math.nan
            nv = float(nv_raw)
        else:
            vol = float(b["volume"])
            nv = 0.0 if vol == 0.0 else vol * float(b["close"])
        official_obs.append((False, nv, float(b["close"])))

    traded: list[tuple[int, float]] = []
    for pos, (is_miss, nv, c_px) in enumerate(official_obs):
        if is_miss or nv == 0.0:
            continue
        traded.append((pos, c_px))

    m = len(traded) - 1
    if m < 2:
        return max(0, m), math.nan, math.nan

    rets: list[float] = []
    dts: list[int] = []
    for k in range(1, len(traded)):
        dt_k = traded[k][0] - traded[k - 1][0]
        if dt_k < 1:
            return 0, math.nan, math.nan
        rets.append(math.log(traded[k][1] / traded[k - 1][1]))
        dts.append(dt_k)

    sum_dt = float(sum(dts))
    mu_hat = sum(rets) / sum_dt
    weighted_ss = sum(((r_k - mu_hat * dt_k) ** 2) / float(dt_k) for r_k, dt_k in zip(rets, dts))
    var_dt = weighted_ss / float(m - 1)
    if not math.isfinite(var_dt) or var_dt < 0.0:
        return 0, math.nan, math.nan
    sig_d = _norm_zero(math.sqrt(var_dt))
    return m, sig_d, _norm_zero(sig_d * _SQRT_252)


def compute_rolling_window_volatilities(
    bars: Sequence[Mapping[str, Any]],
    window_bars: int = 20,
) -> tuple[RollingWindowVolatilityPointPy, ...]:
    daily = compute_daily_ohlc_variance_series(bars)
    valid_w = isinstance(window_bars, int) and not isinstance(window_bars, bool) and window_bars >= 2
    out: list[RollingWindowVolatilityPointPy] = []

    for t in range(len(bars)):
        raw_ts = bars[t].get("timestampUtcSec")
        ts_val = float(int(raw_ts)) if is_valid_volatility_utc_sec(raw_ts) else math.nan  # type: ignore[arg-type]

        pk_ann = math.nan
        gk_ann = math.nan
        rs_ann = math.nan
        if valid_w and t >= window_bars - 1:
            sl_d = daily[t - window_bars + 1 : t + 1]
            sl_b = bars[t - window_bars + 1 : t + 1]
            if all(p.is_valid_ohlc and float(b["volume"]) > 0.0 for p, b in zip(sl_d, sl_b)):
                pk_ann = _norm_zero(math.sqrt(sum(p.parkinson_var for p in sl_d) / window_bars) * _SQRT_252)
                gk_ann = _norm_zero(math.sqrt(sum(p.garman_klass_var for p in sl_d) / window_bars) * _SQRT_252)
                rs_ann = _norm_zero(math.sqrt(sum(p.rogers_satchell_var for p in sl_d) / window_bars) * _SQRT_252)

        cc_ann = math.nan
        yz_ann = math.nan
        ts_ann = math.nan
        if valid_w and t >= window_bars:
            sl_cc_d = daily[t - window_bars + 1 : t + 1]
            sl_cc_b = bars[t - window_bars + 1 : t + 1]
            if all(
                p.is_valid_ohlc and float(b["volume"]) > 0.0 and math.isfinite(p.cc_squared_return)
                for p, b in zip(sl_cc_d, sl_cc_b)
            ):
                cc_ann = _norm_zero(math.sqrt(sum(p.cc_squared_return for p in sl_cc_d) / window_bars) * _SQRT_252)

            if all(p.is_valid_ohlc for p in daily[t - window_bars : t + 1]):
                yz_ann = _compute_yang_zhang_annual(bars[t - window_bars : t + 1])

            _, _, ts_ann = _compute_window_time_scaled_vol(bars, t - window_bars, t)

        out.append(
            RollingWindowVolatilityPointPy(
                timestamp_utc_sec=ts_val,
                timestamp_unit="UTC_SECONDS",
                window_bars=window_bars,
                cc_vol_ann=cc_ann,
                parkinson_vol_ann=pk_ann,
                garman_klass_vol_ann=gk_ann,
                rogers_satchell_vol_ann=rs_ann,
                yang_zhang_vol_ann=yz_ann,
                time_scaled_vol_ann=ts_ann,
                governance=dict(VOLATILITY_CONTEXT_GOVERNANCE_META),
            )
        )
    return tuple(out)


def _solve_linear_4x4(mat_a: list[list[float]], rhs_b: list[float]) -> tuple[float, float, float, float] | None:
    aug = [mat_a[r][:] + [rhs_b[r]] for r in range(4)]
    for col in range(4):
        piv = max(range(col, 4), key=lambda r: abs(aug[r][col]))
        if not math.isfinite(aug[piv][col]) or abs(aug[piv][col]) <= _SINGULAR_PIVOT_TOL:
            return None
        if piv != col:
            aug[col], aug[piv] = aug[piv], aug[col]
        diag = aug[col][col]
        for r in range(col + 1, 4):
            fac = aug[r][col] / diag
            aug[r][col] = 0.0
            for c in range(col + 1, 5):
                aug[r][c] -= fac * aug[col][c]

    sol = [0.0] * 4
    for r in range(3, -1, -1):
        rhs = aug[r][4] - sum(aug[r][c] * sol[c] for c in range(r + 1, 4))
        diag = aug[r][r]
        if abs(diag) <= _SINGULAR_PIVOT_TOL:
            return None
        sol[r] = _norm_zero(rhs / diag)
    return (sol[0], sol[1], sol[2], sol[3])


def evaluate_causal_har_forecast_series(
    bars: Sequence[Mapping[str, Any]],
    *,
    universe: VolatilityUniverse = "US_FULL",
    horizon_bars: int = 5,
    train_window: int = 252,
    expanding_window: bool = False,
    min_fit_observations: int = 60,
    ridge_lambda: float = 1e-4,
    eps: float = 1e-10,
    rw_window: int = 20,
    byma_lite_gate_status: str | None = None,
    byma_lite_max_sessions: int = 60,
) -> tuple[HarForecastResultPy, ...]:
    n = len(bars)
    if n == 0:
        return ()

    default_mode: HarEstimatorMode = (
        "BYMA_LITE_TIME_SCALED_PROXY"
        if (universe == "BYMA_LITE" and byma_lite_gate_status != "ENABLED")
        else "LOG_HAR_OLS_RIDGE"
    )
    daily = compute_daily_ohlc_variance_series(bars)

    xd = [math.nan] * n
    xw = [math.nan] * n
    xm = [math.nan] * n
    for s in range(n):
        v_s = daily[s].gk_with_overnight_var
        if math.isfinite(v_s) and v_s >= 0.0:
            xd[s] = _norm_zero(math.log(v_s + eps))
        if s >= 4:
            vw = [daily[k].gk_with_overnight_var for k in range(s - 4, s + 1)]
            if all(math.isfinite(v) and v >= 0.0 for v in vw):
                xw[s] = _norm_zero(math.log(sum(vw) / 5.0 + eps))
        if s >= 21:
            vm = [daily[k].gk_with_overnight_var for k in range(s - 21, s + 1)]
            if all(math.isfinite(v) and v >= 0.0 for v in vm):
                xm[s] = _norm_zero(math.log(sum(vm) / 22.0 + eps))

    seen_invalid_ts = False
    seen_non_mono = False
    last_ts = -math.inf
    resolved_pairs: list[tuple[float, float, float, float]] = []
    out: list[HarForecastResultPy] = []

    for t in range(n):
        raw_ts = bars[t].get("timestampUtcSec")
        if not is_valid_volatility_utc_sec(raw_ts):
            seen_invalid_ts = True
        elif float(raw_ts) <= last_ts:  # type: ignore[arg-type]
            seen_non_mono = True
        else:
            last_ts = float(raw_ts)  # type: ignore[arg-type]

        as_of = float(int(raw_ts)) if (is_valid_volatility_utc_sec(raw_ts) and not seen_invalid_ts) else math.nan  # type: ignore[arg-type]

        if horizon_bars not in VOLATILITY_HORIZONS:
            out.append(
                HarForecastResultPy(
                    as_of_utc_sec=as_of,
                    timestamp_unit="UTC_SECONDS",
                    universe=universe,
                    horizon_bars=horizon_bars,
                    status="ABSTAIN",
                    estimator_mode=default_mode,
                    fit_sample_size=0,
                    intercept=math.nan,
                    beta_daily=math.nan,
                    beta_weekly=math.nan,
                    beta_monthly=math.nan,
                    residual_variance=math.nan,
                    forecast_daily_variance=math.nan,
                    forecast_vol_ann=math.nan,
                    rw_baseline_daily_variance=math.nan,
                    rw_baseline_vol_ann=math.nan,
                    const_null_daily_variance=math.nan,
                    reason_codes=("INVALID_HORIZON_CONFIG",),
                    governance=dict(VOLATILITY_EXPERIMENTAL_GOVERNANCE_META),
                )
            )
            continue

        if seen_invalid_ts or seen_non_mono:
            rc = "INVALID_TIMESTAMP_UTC_SEC" if seen_invalid_ts else "NON_MONOTONIC_TIMESTAMPS"
            out.append(
                HarForecastResultPy(
                    as_of_utc_sec=math.nan if seen_invalid_ts else as_of,
                    timestamp_unit="UTC_SECONDS",
                    universe=universe,
                    horizon_bars=horizon_bars,
                    status="ABSTAIN",
                    estimator_mode=default_mode,
                    fit_sample_size=0,
                    intercept=math.nan,
                    beta_daily=math.nan,
                    beta_weekly=math.nan,
                    beta_monthly=math.nan,
                    residual_variance=math.nan,
                    forecast_daily_variance=math.nan,
                    forecast_vol_ann=math.nan,
                    rw_baseline_daily_variance=math.nan,
                    rw_baseline_vol_ann=math.nan,
                    const_null_daily_variance=math.nan,
                    reason_codes=(rc,),
                    governance=dict(VOLATILITY_EXPERIMENTAL_GOVERNANCE_META),
                )
            )
            continue

        s_new = t - horizon_bars
        if s_new >= 0 and math.isfinite(xd[s_new]) and math.isfinite(xw[s_new]) and math.isfinite(xm[s_new]):
            fut_cc = [daily[u].cc_squared_return for u in range(s_new + 1, t + 1)]
            if all(math.isfinite(v) and v >= 0.0 for v in fut_cc):
                y_s = _norm_zero(math.log(sum(fut_cc) / float(horizon_bars) + eps))
                resolved_pairs.append((xd[s_new], xw[s_new], xm[s_new], y_s))

        if byma_lite_gate_status == "ABSTAIN":
            out.append(
                HarForecastResultPy(
                    as_of_utc_sec=as_of,
                    timestamp_unit="UTC_SECONDS",
                    universe=universe,
                    horizon_bars=horizon_bars,
                    status="ABSTAIN",
                    estimator_mode="BYMA_LITE_TIME_SCALED_PROXY" if universe == "BYMA_LITE" else "LOG_HAR_OLS_RIDGE",
                    fit_sample_size=0,
                    intercept=math.nan,
                    beta_daily=math.nan,
                    beta_weekly=math.nan,
                    beta_monthly=math.nan,
                    residual_variance=math.nan,
                    forecast_daily_variance=math.nan,
                    forecast_vol_ann=math.nan,
                    rw_baseline_daily_variance=math.nan,
                    rw_baseline_vol_ann=math.nan,
                    const_null_daily_variance=math.nan,
                    reason_codes=("ILLIQUID_BYMA_LITE_BLOCKED",),
                    governance=dict(VOLATILITY_EXPERIMENTAL_GOVERNANCE_META),
                )
            )
            continue

        win_start_byma = max(0, t - (byma_lite_max_sessions - 1))
        has_zero_vol = any(
            (True if bars[i].get("isOfficialTradingDay") is None else bool(bars[i]["isOfficialTradingDay"]))
            and (
                bars[i].get("isMissingBar") is True
                or float(bars[i]["volume"]) == 0.0
                or bars[i].get("notionalVolumeArs") == 0
            )
            for i in range(win_start_byma, t + 1)
        )

        if universe == "BYMA_LITE" and (byma_lite_gate_status == "DEGRADED" or has_zero_vol):
            obs_cnt, sig_d, sig_ann = _compute_window_time_scaled_vol(bars, win_start_byma, t)
            if not (math.isfinite(sig_d) and math.isfinite(sig_ann)):
                out.append(
                    HarForecastResultPy(
                        as_of_utc_sec=as_of,
                        timestamp_unit="UTC_SECONDS",
                        universe=universe,
                        horizon_bars=horizon_bars,
                        status="ABSTAIN",
                        estimator_mode="BYMA_LITE_TIME_SCALED_PROXY",
                        fit_sample_size=obs_cnt,
                        intercept=math.nan,
                        beta_daily=math.nan,
                        beta_weekly=math.nan,
                        beta_monthly=math.nan,
                        residual_variance=math.nan,
                        forecast_daily_variance=math.nan,
                        forecast_vol_ann=math.nan,
                        rw_baseline_daily_variance=math.nan,
                        rw_baseline_vol_ann=math.nan,
                        const_null_daily_variance=math.nan,
                        reason_codes=(
                            "BYMA_LITE_DEGRADED_TIME_SCALED_FALLBACK",
                            "INSUFFICIENT_TIME_SCALED_OBSERVATIONS",
                        ),
                        governance=dict(VOLATILITY_EXPERIMENTAL_GOVERNANCE_META),
                    )
                )
            else:
                v_d = _norm_zero(sig_d * sig_d)
                out.append(
                    HarForecastResultPy(
                        as_of_utc_sec=as_of,
                        timestamp_unit="UTC_SECONDS",
                        universe=universe,
                        horizon_bars=horizon_bars,
                        status="DEGRADED",
                        estimator_mode="BYMA_LITE_TIME_SCALED_PROXY",
                        fit_sample_size=obs_cnt,
                        intercept=math.nan,
                        beta_daily=math.nan,
                        beta_weekly=math.nan,
                        beta_monthly=math.nan,
                        residual_variance=math.nan,
                        forecast_daily_variance=v_d,
                        forecast_vol_ann=sig_ann,
                        rw_baseline_daily_variance=v_d,
                        rw_baseline_vol_ann=sig_ann,
                        const_null_daily_variance=v_d,
                        reason_codes=("BYMA_LITE_DEGRADED_TIME_SCALED_FALLBACK",),
                        governance=dict(VOLATILITY_EXPERIMENTAL_GOVERNANCE_META),
                    )
                )
            continue

        rw_var = math.nan
        rw_ann = math.nan
        if t >= rw_window - 1:
            cc_sl = [daily[k].cc_squared_return for k in range(t - rw_window + 1, t + 1)]
            if all(math.isfinite(v) and v >= 0.0 for v in cc_sl):
                rw_var = _norm_zero(sum(cc_sl) / float(rw_window))
                rw_ann = _norm_zero(math.sqrt(TRADING_DAYS_PER_YEAR * rw_var))

        fit_pairs = (
            resolved_pairs[-train_window:]
            if (not expanding_window and len(resolved_pairs) > train_window)
            else resolved_pairs
        )
        curr_ok = math.isfinite(xd[t]) and math.isfinite(xw[t]) and math.isfinite(xm[t])

        if len(fit_pairs) < min_fit_observations or not curr_ok:
            reasons: list[str] = []
            if len(fit_pairs) < min_fit_observations:
                reasons.append("INSUFFICIENT_FIT_OBSERVATIONS")
            if not curr_ok:
                reasons.append("INVALID_CURRENT_REGRESSORS")
            out.append(
                HarForecastResultPy(
                    as_of_utc_sec=as_of,
                    timestamp_unit="UTC_SECONDS",
                    universe=universe,
                    horizon_bars=horizon_bars,
                    status="ABSTAIN",
                    estimator_mode="LOG_HAR_OLS_RIDGE",
                    fit_sample_size=len(fit_pairs),
                    intercept=math.nan,
                    beta_daily=math.nan,
                    beta_weekly=math.nan,
                    beta_monthly=math.nan,
                    residual_variance=math.nan,
                    forecast_daily_variance=math.nan,
                    forecast_vol_ann=math.nan,
                    rw_baseline_daily_variance=rw_var,
                    rw_baseline_vol_ann=rw_ann,
                    const_null_daily_variance=math.nan,
                    reason_codes=tuple(reasons),
                    governance=dict(VOLATILITY_EXPERIMENTAL_GOVERNANCE_META),
                )
            )
            continue

        xtx = [[0.0] * 4 for _ in range(4)]
        xty = [0.0] * 4
        for p_xd, p_xw, p_xm, p_y in fit_pairs:
            row = (1.0, p_xd, p_xw, p_xm)
            for j in range(4):
                xty[j] += row[j] * p_y
                for k in range(4):
                    xtx[j][k] += row[j] * row[k]
        xtx[1][1] += ridge_lambda
        xtx[2][2] += ridge_lambda
        xtx[3][3] += ridge_lambda

        betas = _solve_linear_4x4(xtx, xty)
        if betas is None:
            out.append(
                HarForecastResultPy(
                    as_of_utc_sec=as_of,
                    timestamp_unit="UTC_SECONDS",
                    universe=universe,
                    horizon_bars=horizon_bars,
                    status="ABSTAIN",
                    estimator_mode="LOG_HAR_OLS_RIDGE",
                    fit_sample_size=len(fit_pairs),
                    intercept=math.nan,
                    beta_daily=math.nan,
                    beta_weekly=math.nan,
                    beta_monthly=math.nan,
                    residual_variance=math.nan,
                    forecast_daily_variance=math.nan,
                    forecast_vol_ann=math.nan,
                    rw_baseline_daily_variance=rw_var,
                    rw_baseline_vol_ann=rw_ann,
                    const_null_daily_variance=math.nan,
                    reason_codes=("SINGULAR_HAR_DESIGN_MATRIX",),
                    governance=dict(VOLATILITY_EXPERIMENTAL_GOVERNANCE_META),
                )
            )
            continue

        b0, bd, bw, bm = betas
        n_fit = len(fit_pairs)
        rss = sum((p_y - (b0 + bd * p_xd + bw * p_xw + bm * p_xm)) ** 2 for p_xd, p_xw, p_xm, p_y in fit_pairs)
        sigma2_res = _norm_zero(rss / float(n_fit - 4))

        # Modelo nulo restringido anidado (beta_d = beta_w = beta_m = 0) con corrección de Jensen
        y_mean_null = sum(p_y for _, _, _, p_y in fit_pairs) / float(n_fit)
        s2_null = sum((p_y - y_mean_null) ** 2 for _, _, _, p_y in fit_pairs) / float(n_fit - 1)
        const_null_var = _norm_zero(max(eps, math.exp(y_mean_null + 0.5 * s2_null) - eps))

        y_hat_t = b0 + bd * xd[t] + bw * xw[t] + bm * xm[t]
        f_var = _norm_zero(max(eps, math.exp(y_hat_t + 0.5 * sigma2_res) - eps))
        f_vol = _norm_zero(math.sqrt(TRADING_DAYS_PER_YEAR * f_var))

        out.append(
            HarForecastResultPy(
                as_of_utc_sec=as_of,
                timestamp_unit="UTC_SECONDS",
                universe=universe,
                horizon_bars=horizon_bars,
                status="VALID",
                estimator_mode="LOG_HAR_OLS_RIDGE",
                fit_sample_size=n_fit,
                intercept=b0,
                beta_daily=bd,
                beta_weekly=bw,
                beta_monthly=bm,
                residual_variance=sigma2_res,
                forecast_daily_variance=f_var,
                forecast_vol_ann=f_vol,
                rw_baseline_daily_variance=rw_var,
                rw_baseline_vol_ann=rw_ann,
                const_null_daily_variance=const_null_var,
                reason_codes=("OK",),
                governance=dict(VOLATILITY_EXPERIMENTAL_GOVERNANCE_META),
            )
        )

    return tuple(out)


def evaluate_causal_har_forecast(
    bars: Sequence[Mapping[str, Any]],
    **kwargs: Any,
) -> HarForecastResultPy:
    universe: VolatilityUniverse = kwargs.get("universe", "US_FULL")
    horizon_bars = int(kwargs.get("horizon_bars", 5))
    gate = kwargs.get("byma_lite_gate_status")
    default_mode: HarEstimatorMode = (
        "BYMA_LITE_TIME_SCALED_PROXY"
        if (universe == "BYMA_LITE" and gate != "ENABLED")
        else "LOG_HAR_OLS_RIDGE"
    )
    if len(bars) == 0:
        return HarForecastResultPy(
            as_of_utc_sec=math.nan,
            timestamp_unit="UTC_SECONDS",
            universe=universe,
            horizon_bars=horizon_bars,
            status="ABSTAIN",
            estimator_mode=default_mode,
            fit_sample_size=0,
            intercept=math.nan,
            beta_daily=math.nan,
            beta_weekly=math.nan,
            beta_monthly=math.nan,
            residual_variance=math.nan,
            forecast_daily_variance=math.nan,
            forecast_vol_ann=math.nan,
            rw_baseline_daily_variance=math.nan,
            rw_baseline_vol_ann=math.nan,
            const_null_daily_variance=math.nan,
            reason_codes=("EMPTY_BAR_SERIES",),
            governance=dict(VOLATILITY_EXPERIMENTAL_GOVERNANCE_META),
        )
    return evaluate_causal_har_forecast_series(bars, **kwargs)[-1]


def _type7_quantile(sorted_vals: Sequence[float], p: float) -> float:
    n = len(sorted_vals)
    idx = p * float(n - 1)
    lo = math.floor(idx)
    hi = math.ceil(idx)
    return _norm_zero(sorted_vals[lo] + (idx - float(lo)) * (sorted_vals[hi] - sorted_vals[lo]))


def _classify_regime(pr: float) -> VolatilityRegime:
    if not math.isfinite(pr):
        return "UNKNOWN"
    if pr < 0.25:
        return "LOW_VOL"
    if pr < 0.75:
        return "NORMAL"
    if pr < 0.90:
        return "ELEVATED"
    return "STRESS"


def compute_causal_volatility_cones_series(
    bars: Sequence[Mapping[str, Any]],
    *,
    universe: VolatilityUniverse = "US_FULL",
    horizons: Sequence[int] = CONE_HORIZONS,
    lookback_obs: int = 252,
    min_cone_obs: int = 60,
    byma_lite_gate_status: str | None = None,
) -> tuple[CausalVolatilityConesSnapshotPy, ...]:
    n = len(bars)
    if n == 0:
        return ()

    prefix_broken = [False] * n
    broken = False
    last_ts = -math.inf
    for t in range(n):
        raw_ts = bars[t].get("timestampUtcSec")
        if not is_valid_volatility_utc_sec(raw_ts) or float(raw_ts) <= last_ts:  # type: ignore[arg-type]
            broken = True
        else:
            last_ts = float(raw_ts)  # type: ignore[arg-type]
        prefix_broken[t] = broken

    daily = compute_daily_ohlc_variance_series(bars)
    sigma_by_h: dict[int, list[float]] = {}
    valid_by_h: dict[int, list[float]] = {}

    if byma_lite_gate_status != "ABSTAIN":
        for h in horizons:
            sig = [math.nan] * n
            for s in range(h, n):
                if universe == "BYMA_LITE":
                    _, _, s_ann = _compute_window_time_scaled_vol(bars, s - h, s)
                    sig[s] = s_ann
                else:
                    cc_sl = [daily[k].cc_squared_return for k in range(s - h + 1, s + 1)]
                    vols = [float(bars[k]["volume"]) for k in range(s - h + 1, s + 1)]
                    if all(math.isfinite(v) and v >= 0.0 for v in cc_sl) and all(v > 0.0 for v in vols):
                        sig[s] = _norm_zero(math.sqrt(sum(cc_sl) / float(h)) * _SQRT_252)
            sigma_by_h[h] = sig
            valid_by_h[h] = []

    snapshots: list[CausalVolatilityConesSnapshotPy] = []
    for t in range(n):
        raw_ts = bars[t].get("timestampUtcSec")
        as_of = float(int(raw_ts)) if (is_valid_volatility_utc_sec(raw_ts) and not prefix_broken[t]) else math.nan  # type: ignore[arg-type]

        if prefix_broken[t] or byma_lite_gate_status == "ABSTAIN":
            snapshots.append(
                CausalVolatilityConesSnapshotPy(
                    as_of_utc_sec=as_of,
                    timestamp_unit="UTC_SECONDS",
                    universe=universe,
                    lookback_obs=lookback_obs,
                    min_cone_obs=min_cone_obs,
                    horizons=tuple(
                        CausalVolatilityConeHorizonPy(
                            horizon_bars=h,
                            sample_count=0,
                            current_vol_ann=math.nan,
                            p10_vol_ann=math.nan,
                            p25_vol_ann=math.nan,
                            p50_vol_ann=math.nan,
                            p75_vol_ann=math.nan,
                            p90_vol_ann=math.nan,
                            percentile_rank01=math.nan,
                            regime="UNKNOWN",
                            status="ABSTAIN",
                        )
                        for h in horizons
                    ),
                    governance=dict(VOLATILITY_CONTEXT_GOVERNANCE_META),
                )
            )
            continue

        h_items: list[CausalVolatilityConeHorizonPy] = []
        for h in horizons:
            cur_v = sigma_by_h[h][t]
            v_list = valid_by_h[h]
            if math.isfinite(cur_v):
                v_list.append(cur_v)
            win_vals = v_list[-lookback_obs:] if len(v_list) > lookback_obs else v_list[:]
            cnt = len(win_vals)
            if cnt < min_cone_obs:
                h_items.append(
                    CausalVolatilityConeHorizonPy(
                        horizon_bars=h,
                        sample_count=cnt,
                        current_vol_ann=cur_v,
                        p10_vol_ann=math.nan,
                        p25_vol_ann=math.nan,
                        p50_vol_ann=math.nan,
                        p75_vol_ann=math.nan,
                        p90_vol_ann=math.nan,
                        percentile_rank01=math.nan,
                        regime="UNKNOWN",
                        status="INSUFFICIENT_HISTORY",
                    )
                )
                continue

            sorted_v = sorted(win_vals)
            p10 = _type7_quantile(sorted_v, 0.10)
            p25 = _type7_quantile(sorted_v, 0.25)
            p50 = _type7_quantile(sorted_v, 0.50)
            p75 = _type7_quantile(sorted_v, 0.75)
            p90 = _type7_quantile(sorted_v, 0.90)

            if not math.isfinite(cur_v):
                h_items.append(
                    CausalVolatilityConeHorizonPy(
                        horizon_bars=h,
                        sample_count=cnt,
                        current_vol_ann=math.nan,
                        p10_vol_ann=p10,
                        p25_vol_ann=p25,
                        p50_vol_ann=p50,
                        p75_vol_ann=p75,
                        p90_vol_ann=p90,
                        percentile_rank01=math.nan,
                        regime="UNKNOWN",
                        status="DEGRADED",
                    )
                )
                continue

            rank01 = _norm_zero(float(sum(1 for v in win_vals if v <= cur_v)) / float(cnt))
            st: ConeHorizonStatus = (
                "DEGRADED" if (universe == "BYMA_LITE" and byma_lite_gate_status == "DEGRADED") else "VALID"
            )
            h_items.append(
                CausalVolatilityConeHorizonPy(
                    horizon_bars=h,
                    sample_count=cnt,
                    current_vol_ann=cur_v,
                    p10_vol_ann=p10,
                    p25_vol_ann=p25,
                    p50_vol_ann=p50,
                    p75_vol_ann=p75,
                    p90_vol_ann=p90,
                    percentile_rank01=rank01,
                    regime=_classify_regime(rank01),
                    status=st,
                )
            )

        snapshots.append(
            CausalVolatilityConesSnapshotPy(
                as_of_utc_sec=as_of,
                timestamp_unit="UTC_SECONDS",
                universe=universe,
                lookback_obs=lookback_obs,
                min_cone_obs=min_cone_obs,
                horizons=tuple(h_items),
                governance=dict(VOLATILITY_CONTEXT_GOVERNANCE_META),
            )
        )

    return tuple(snapshots)


def compute_causal_volatility_cones(
    bars: Sequence[Mapping[str, Any]],
    *,
    universe: VolatilityUniverse = "US_FULL",
    horizons: Sequence[int] = CONE_HORIZONS,
    lookback_obs: int = 252,
    min_cone_obs: int = 60,
    byma_lite_gate_status: str | None = None,
    as_of_index: int | None = None,
) -> CausalVolatilityConesSnapshotPy:
    target_idx = (len(bars) - 1) if as_of_index is None else int(as_of_index)
    if len(bars) == 0 or target_idx < 0 or target_idx >= len(bars):
        return CausalVolatilityConesSnapshotPy(
            as_of_utc_sec=math.nan,
            timestamp_unit="UTC_SECONDS",
            universe=universe,
            lookback_obs=lookback_obs,
            min_cone_obs=min_cone_obs,
            horizons=tuple(
                CausalVolatilityConeHorizonPy(
                    horizon_bars=h,
                    sample_count=0,
                    current_vol_ann=math.nan,
                    p10_vol_ann=math.nan,
                    p25_vol_ann=math.nan,
                    p50_vol_ann=math.nan,
                    p75_vol_ann=math.nan,
                    p90_vol_ann=math.nan,
                    percentile_rank01=math.nan,
                    regime="UNKNOWN",
                    status="INSUFFICIENT_HISTORY",
                )
                for h in horizons
            ),
            governance=dict(VOLATILITY_CONTEXT_GOVERNANCE_META),
        )
    prefix = bars if target_idx == len(bars) - 1 else bars[: target_idx + 1]
    return compute_causal_volatility_cones_series(
        prefix,
        universe=universe,
        horizons=horizons,
        lookback_obs=lookback_obs,
        min_cone_obs=min_cone_obs,
        byma_lite_gate_status=byma_lite_gate_status,
    )[-1]


def _clean_strictly_pos(val: Any) -> float:
    if val is None or isinstance(val, bool) or not math.isfinite(float(val)) or float(val) <= 0.0:
        return math.nan
    return _norm_zero(float(val))


def evaluate_vrp_alignment(
    *,
    as_of_utc_sec: int | float,
    universe: VolatilityUniverse,
    horizon_bars: int,
    implied_vol_ann: float | None,
    implied_tenor_trading_days: float | None,
    forecast_vol_ann: float | None,
) -> VrpAlignmentResultPy:
    ts_ok = is_valid_volatility_utc_sec(as_of_utc_sec)
    as_of = float(int(as_of_utc_sec)) if ts_ok else math.nan
    iv = _clean_strictly_pos(implied_vol_ann)
    tenor = _clean_strictly_pos(implied_tenor_trading_days)
    fv = _clean_strictly_pos(forecast_vol_ann)

    if not ts_ok:
        return VrpAlignmentResultPy(
            as_of_utc_sec=math.nan,
            timestamp_unit="UTC_SECONDS",
            universe=universe,
            horizon_bars=horizon_bars,
            status="ABSTAIN",
            implied_vol_ann=iv,
            implied_tenor_trading_days=tenor,
            forecast_vol_ann=fv,
            vrp_vol_spread=math.nan,
            vrp_variance_spread=math.nan,
            vrp_ratio=math.nan,
            tenor_mismatch_trading_days=math.nan,
            reason_codes=("INVALID_TIMESTAMP_UTC_SEC",),
            governance=dict(VOLATILITY_EXPERIMENTAL_GOVERNANCE_META),
        )

    if horizon_bars not in CONE_HORIZONS:
        return VrpAlignmentResultPy(
            as_of_utc_sec=as_of,
            timestamp_unit="UTC_SECONDS",
            universe=universe,
            horizon_bars=horizon_bars,
            status="ABSTAIN",
            implied_vol_ann=iv,
            implied_tenor_trading_days=tenor,
            forecast_vol_ann=fv,
            vrp_vol_spread=math.nan,
            vrp_variance_spread=math.nan,
            vrp_ratio=math.nan,
            tenor_mismatch_trading_days=math.nan,
            reason_codes=("INVALID_HORIZON_BARS",),
            governance=dict(VOLATILITY_EXPERIMENTAL_GOVERNANCE_META),
        )

    if universe == "BYMA_LITE":
        return VrpAlignmentResultPy(
            as_of_utc_sec=as_of,
            timestamp_unit="UTC_SECONDS",
            universe=universe,
            horizon_bars=horizon_bars,
            status="NOT_SUPPORTED",
            implied_vol_ann=iv,
            implied_tenor_trading_days=tenor,
            forecast_vol_ann=fv,
            vrp_vol_spread=math.nan,
            vrp_variance_spread=math.nan,
            vrp_ratio=math.nan,
            tenor_mismatch_trading_days=math.nan,
            reason_codes=("BYMA_LITE_NO_IV_SURFACE",),
            governance=dict(VOLATILITY_EXPERIMENTAL_GOVERNANCE_META),
        )

    reasons: list[str] = []
    if not math.isfinite(iv):
        reasons.append("MISSING_IMPLIED_VOL")
    if not math.isfinite(fv):
        reasons.append("MISSING_FORECAST_VOL")
    if not math.isfinite(tenor):
        reasons.append("INVALID_IMPLIED_TENOR")

    if reasons:
        return VrpAlignmentResultPy(
            as_of_utc_sec=as_of,
            timestamp_unit="UTC_SECONDS",
            universe=universe,
            horizon_bars=horizon_bars,
            status="ABSTAIN",
            implied_vol_ann=iv,
            implied_tenor_trading_days=tenor,
            forecast_vol_ann=fv,
            vrp_vol_spread=math.nan,
            vrp_variance_spread=math.nan,
            vrp_ratio=math.nan,
            tenor_mismatch_trading_days=math.nan,
            reason_codes=tuple(reasons),
            governance=dict(VOLATILITY_EXPERIMENTAL_GOVERNANCE_META),
        )

    vol_spread = _norm_zero(iv - fv)
    var_spread = _norm_zero(iv * iv - fv * fv)
    ratio = _norm_zero(iv / fv)
    mismatch = _norm_zero(abs(tenor - float(horizon_bars)))
    degraded = mismatch > 5.0

    return VrpAlignmentResultPy(
        as_of_utc_sec=as_of,
        timestamp_unit="UTC_SECONDS",
        universe=universe,
        horizon_bars=horizon_bars,
        status="DEGRADED" if degraded else "VALID",
        implied_vol_ann=iv,
        implied_tenor_trading_days=tenor,
        forecast_vol_ann=fv,
        vrp_vol_spread=vol_spread,
        vrp_variance_spread=var_spread,
        vrp_ratio=ratio,
        tenor_mismatch_trading_days=mismatch,
        reason_codes=("VRP_TENOR_MISMATCH_WARNING",) if degraded else ("OK",),
        governance=dict(VOLATILITY_EXPERIMENTAL_GOVERNANCE_META),
    )
