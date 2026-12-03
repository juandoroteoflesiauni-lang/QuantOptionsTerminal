"""Pure DR-1 causal baselines and joint replay; no HAR, KDE or placebos.

All computations accept canonical UTC-second opening bars. Emission occurs at
the completed daily bar's close; SPY/ORATS joins use availability <= that close.
Missing values remain NaN internally. The JSON/report boundary never invents a
numeric replacement. The first partial calendar year has no valid YTD anchor.
"""

from __future__ import annotations

from bisect import bisect_right
from dataclasses import asdict, dataclass
from datetime import date
import math
from typing import Any, Mapping, Sequence

import numpy as np

from validation_harness import (
    FeatureSpec, causal_replay_and_truncation_test, verify_feature_dag,
)
from structural_context.pit_inventory import PitInventory, PitSeries, assert_pit_dates

DR1_FEATURE_SPECS = (
    FeatureSpec("OHLCV_PIT", "1.0.0", "F1_PRICE_TREND"),
    FeatureSpec("SPY_REF_PIT", "1.0.0", "F6_CROSS_SECTIONAL_CONTEXT"),
    FeatureSpec("ORATS_IV_PIT", "1.0.0", "F4B_DERIVATIVES_POSITIONING"),
    FeatureSpec("VOLATILITY_BASE", "1.0.0", "F4A_REALIZED_VOLATILITY", ("OHLCV_PIT",)),
    FeatureSpec("AUCTION_AVWAP_BASE", "1.0.0", "F3_STRUCTURE_COST_BASIS", ("OHLCV_PIT",)),
    FeatureSpec("ZONES_STRUCTURAL_SLOT", "1.0.0", "F3_STRUCTURE_COST_BASIS",
                ("AUCTION_AVWAP_BASE", "VOLATILITY_BASE")),
    FeatureSpec("DERIVATIVES_WALLS_SLOT", "1.0.0", "F4B_DERIVATIVES_POSITIONING", ("ORATS_IV_PIT",)),
)
FEATURE_COLUMNS = ("ATR14", "RV_CC_5", "RV_CC_10", "RV_CC_20", "AVWAP_YTD_HLC3", "SPY_CLOSE", "ORATS_IV30")
REQUIRED_REAL_SYMBOLS = ("SPY", "QQQ", "NVDA", "AAPL", "GGAL", "MELI", "XLF", "YPF", "SIVB", "TWTR", "ATVI")


def validate_dr1_dag(specs: Sequence[FeatureSpec] = DR1_FEATURE_SPECS, *,
                     edge_lags: Mapping[tuple[str, str], int] | None = None):
    """Kahn checks topology; explicit nonnegative lags check temporal direction."""
    edges = {(up, spec.feature_id) for spec in specs for up in spec.upstream_feature_ids}
    lags = dict.fromkeys(edges, 0) if edge_lags is None else dict(edge_lags)
    if set(lags) != edges:
        raise ValueError("Temporal lag metadata must cover exactly every declared DAG edge")
    if any(isinstance(v, bool) or not isinstance(v, int) or v < 0 for v in lags.values()):
        raise ValueError("FUTURE_DEPENDENCY_FORBIDDEN: lag_bars must be >= 0")
    return verify_feature_dag(specs)


def _validate_bars(bars: Sequence[Mapping[str, Any]]) -> None:
    previous = -1
    for bar in bars:
        t = bar["time"]
        if isinstance(t, bool) or not isinstance(t, int) or not previous < t < 10_000_000_000:
            raise ValueError("Bars require strictly increasing UTC seconds, never milliseconds")
        previous = t
        if any(not math.isfinite(float(bar[k])) for k in ("open", "high", "low", "close", "volume")):
            raise ValueError("Non-finite canonical input bar")
        if (bar["close"] <= 0 or bar["low"] <= 0 or bar["volume"] < 0
                or not bar["low"] <= min(bar["open"], bar["close"]) <= max(bar["open"], bar["close"]) <= bar["high"]):
            raise ValueError("Invalid canonical OHLCV envelope")


def atr14(bars: Sequence[Mapping[str, Any]]) -> np.ndarray:
    """TR0=H0-L0; SMA of TR[0:14] seeds Wilder alpha=1/14 at index 13."""
    _validate_bars(bars)
    out = np.full(len(bars), np.nan)
    seed: list[float] = []
    previous_close = math.nan
    value = math.nan
    for i, bar in enumerate(bars):
        tr = float(bar["high"] - bar["low"])
        if i:
            tr = max(tr, abs(bar["high"] - previous_close), abs(bar["low"] - previous_close))
        previous_close = float(bar["close"])
        if i < 14:
            seed.append(tr)
            if i == 13:
                value = math.fsum(seed) / 14.0
        else:
            value = (13.0 * value + tr) / 14.0
        out[i] = value
    return out


def rv_cc(bars: Sequence[Mapping[str, Any]], window: int) -> np.ndarray:
    """sqrt(sum(log(Ct/Ct-1)^2)/W): uncentered ddof=0, annualization=1.0."""
    _validate_bars(bars)
    if window not in (5, 10, 20):
        raise ValueError("F3-9 supports RV_CC windows {5,10,20}")
    returns = [math.log(bars[i]["close"] / bars[i - 1]["close"]) for i in range(1, len(bars))]
    out = np.full(len(bars), np.nan)
    for i in range(window, len(bars)):
        out[i] = math.sqrt(math.fsum(r * r for r in returns[i - window:i]) / window)
    return out


def avwap_ytd(bars: Sequence[Mapping[str, Any]], trade_dates: Sequence[str]) -> np.ndarray:
    """HLC3 volume mean, reset only on date.year changes, never on a window.

    Without evidence of a full first calendar-year prefix, that entire year is
    NaN. A caller wanting a later subwindow must compute from the full calendar
    prefix and then slice the outputs. Zero volume contributes zero and carries
    the existing mean; zero cumulative volume stays NaN, including at year reset.
    """
    _validate_bars(bars)
    assert_pit_dates(trade_dates)
    if len(bars) != len(trade_dates) or list(trade_dates) != sorted(set(trade_dates)):
        raise ValueError("YTD dates must be unique, chronological and match bars")
    out = np.full(len(bars), np.nan)
    current_year = None
    first_year = date.fromisoformat(trade_dates[0]).year if trade_dates else None
    total_pv = total_v = 0.0
    for i, (bar, td) in enumerate(zip(bars, trade_dates, strict=True)):
        year = date.fromisoformat(td).year
        if year != current_year:
            total_pv = total_v = 0.0
            current_year = year
        if bar["volume"] > 0:
            hlc3 = (bar["high"] + bar["low"] + bar["close"]) / 3.0
            total_pv += hlc3 * bar["volume"]
            total_v += bar["volume"]
        if year != first_year and total_v > 0:
            out[i] = total_pv / total_v
    return out


@dataclass(frozen=True)
class JointInput:
    """Three independent timelines; slicing causally truncates all three."""
    symbol: PitSeries
    spy: PitSeries
    orats: tuple[Mapping[str, Any], ...]

    def __len__(self) -> int:
        return len(self.symbol.bars)

    def __getitem__(self, key: slice) -> JointInput:
        if not isinstance(key, slice) or key.start is not None or key.step is not None or key.stop is None or key.stop < 1:
            raise ValueError("Joint replay accepts nonempty prefix slices only")
        cut = key.stop
        cutoff = self.symbol.available_utc[cut - 1]
        spy_cut = bisect_right(self.spy.available_utc, cutoff)
        symbol = PitSeries(self.symbol.symbol, self.symbol.bars[:cut], self.symbol.trade_dates[:cut],
                           self.symbol.available_utc[:cut],
                           tuple(s for s in self.symbol.splits if s["effective_date"] <= self.symbol.trade_dates[cut - 1]))
        spy = PitSeries(self.spy.symbol, self.spy.bars[:spy_cut], self.spy.trade_dates[:spy_cut],
                        self.spy.available_utc[:spy_cut],
                        tuple(s for s in self.spy.splits if s["effective_date"] <= self.symbol.trade_dates[cut - 1]))
        return JointInput(symbol, spy, tuple(r for r in self.orats if r["available_utc"] <= cutoff))


def _validate_series(series: PitSeries) -> None:
    _validate_bars(series.bars)
    assert_pit_dates(series.trade_dates)
    assert_pit_dates(tuple(s["effective_date"] for s in series.splits))
    if not len(series.bars) == len(series.trade_dates) == len(series.available_utc):
        raise ValueError("PIT sidecar length mismatch")
    if list(series.available_utc) != sorted(set(series.available_utc)):
        raise ValueError("PIT availability must be unique and increasing")
    if any(a < b["time"] for a, b in zip(series.available_utc, series.bars, strict=True)):
        raise ValueError("Bar cannot be available before its opening timestamp")


def compute_baselines(data: JointInput) -> np.ndarray:
    """Seven smoke columns, with as-of joins using real source availability."""
    _validate_series(data.symbol)
    _validate_series(data.spy)
    assert_pit_dates(tuple(r["trade_date"] for r in data.orats))
    iv_times = [r["available_utc"] for r in data.orats]
    if iv_times != sorted(iv_times):
        raise ValueError("ORATS availability must be chronological")
    bars = data.symbol.bars
    out = np.column_stack((atr14(bars), *(rv_cc(bars, w) for w in (5, 10, 20)),
                           avwap_ytd(bars, data.symbol.trade_dates),
                           np.full(len(bars), np.nan), np.full(len(bars), np.nan)))
    for i, now in enumerate(data.symbol.available_utc):
        spy_idx = bisect_right(data.spy.available_utc, now) - 1
        iv_idx = bisect_right(iv_times, now) - 1
        if spy_idx >= 0:
            out[i, 5] = data.spy.bars[spy_idx]["close"]
        if iv_idx >= 0:
            out[i, 6] = data.orats[iv_idx]["iv30"]
    return out


def perturb_joint_future(data: JointInput, cut: int) -> JointInput:
    """Adversarial test transform, never used as a production data source."""
    cutoff = data.symbol.available_utc[cut - 1]

    def perturb_series(series: PitSeries, scale: float) -> PitSeries:
        bars = tuple({k: (v * scale if k in ("open", "high", "low", "close", "volume") and available > cutoff else v)
                      for k, v in bar.items()}
                     for bar, available in zip(series.bars, series.available_utc, strict=True))
        return PitSeries(series.symbol, bars, series.trade_dates, series.available_utc, series.splits)

    iv = tuple({**row, "iv30": row["iv30"] * 7.0 if row["available_utc"] > cutoff else row["iv30"]}
               for row in data.orats)
    return JointInput(perturb_series(data.symbol, 3.0), perturb_series(data.spy, 5.0), iv)


def joint_truncation_audit(inventory: PitInventory, symbols: Sequence[str] = REQUIRED_REAL_SYMBOLS) -> dict[str, Any]:
    """Replay prefixes and simultaneous future shocks with DR-7, exact tol=0."""
    if "SPY" not in inventory.series:
        raise ValueError("Required real SPY reference is missing")
    result = {}
    for symbol in symbols:
        if symbol not in inventory.series or len(inventory.series[symbol].bars) < 30:
            raise ValueError(f"Required real-symbol history missing: {symbol}")
        series = inventory.series[symbol]
        n = len(series.bars)
        changes = [i for i in range(1, n) if series.trade_dates[i][:4] != series.trade_dates[i - 1][:4]]
        cuts = sorted({1, 13, 14, 20, 21, n // 2, n - 1, *changes, *(i + 1 for i in changes if i + 1 < n)})
        joint = JointInput(series, inventory.series["SPY"], inventory.iv30.get(symbol, ()))
        check = causal_replay_and_truncation_test(compute_baselines, joint, cuts, tol=0.0,
                                                  perturb_future_fn=perturb_joint_future)
        finite = np.sum(np.isfinite(compute_baselines(joint)), axis=0).tolist()
        result[symbol] = {**asdict(check), "n_real_bars": n, "feature_columns": list(FEATURE_COLUMNS),
                          "finite_values_by_feature": dict(zip(FEATURE_COLUMNS, finite, strict=True)),
                          "orats_rows": len(joint.orats), "spy_rows": len(joint.spy.bars),
                          "future_perturbation": ["symbol_OHLCV", "SPY_OHLCV", "ORATS_IV30"],
                          "is_delisted": inventory.audit["symbols"][symbol]["is_delisted"]}
    return result
