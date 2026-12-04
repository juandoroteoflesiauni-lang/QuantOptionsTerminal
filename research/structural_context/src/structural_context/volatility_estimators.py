"""Daily, unannualized OHLC volatility. No I/O and no mutation of input arrays.

Invalid prices break continuity: output NaN and restart the warm-up. Incremental
updates take worst-case O(1) time, O(window) space; no periodic window rescans.
Batch rolling reductions are independent of the incremental implementation.
"""
from __future__ import annotations

import math
import operator

import numpy as np
from numpy.lib.stride_tricks import sliding_window_view


def _window(window: int, minimum: int = 1) -> int:
    if isinstance(window, (bool, np.bool_)):
        raise ValueError("window must be an integer")
    try:
        value = operator.index(window)
    except TypeError as exc:
        raise ValueError("window must be an integer") from exc
    if value < minimum:
        raise ValueError(f"window must be >= {minimum}")
    return value


def _arrays(*values) -> tuple[np.ndarray, ...]:
    arrays = tuple(np.asarray(value, dtype=np.float64) for value in values)
    if any(a.ndim != 1 for a in arrays) or len({a.size for a in arrays}) > 1:
        raise ValueError("inputs must be equal-length 1D arrays")
    return arrays


def _positive(*prices: float) -> bool:
    return all(math.isfinite(p) and p > 0.0 for p in prices)


def _valid_ohlc(o: float, h: float, l: float, c: float) -> bool:
    return _positive(o, h, l, c) and l <= min(o, c) <= max(o, c) <= h


def _nonnegative(value: float, scale: float) -> float:
    """Clamp only cancellation-sized negatives, never invalid inputs."""
    if not math.isfinite(value):
        return math.nan
    if value < 0.0:
        return 0.0 if value >= -64.0 * np.finfo(float).eps * scale else math.nan
    return value


def _sqrt(values: np.ndarray) -> np.ndarray:
    out = np.full(values.shape, np.nan)
    valid = np.isfinite(values) & (values >= 0.0)
    out[valid] = np.sqrt(values[valid])
    return out


def _rolling(values: np.ndarray, window: int, *, variance: bool = False) -> np.ndarray:
    w = _window(window, 2 if variance else 1)
    out = np.full(values.size, np.nan)
    if values.size >= w:
        views = sliding_window_view(values, w)
        good = np.all(np.isfinite(views), axis=1)
        reduced = np.full(views.shape[0], np.nan)
        if variance:
            reduced[good] = np.var(views[good], axis=1, ddof=1)
        else:
            reduced[good] = np.mean(views[good], axis=1)
        out[w - 1:] = reduced
    return out


def log_returns(close) -> np.ndarray:
    (c,) = _arrays(close)
    out = np.full(c.size, np.nan)
    good = np.isfinite(c) & (c > 0.0)
    idx = np.flatnonzero(good[1:] & good[:-1]) + 1
    out[idx] = np.log(c[idx]) - np.log(c[idx - 1])
    return out


def _range_components(open_, high, low, close) -> tuple[np.ndarray, ...]:
    o, h, l, c = _arrays(open_, high, low, close)
    good = (np.isfinite(o) & np.isfinite(h) & np.isfinite(l) & np.isfinite(c)
            & (l > 0.0) & (l <= o) & (l <= c) & (o <= h) & (c <= h))
    u, d, cc, overnight = (np.full(c.size, np.nan) for _ in range(4))
    u[good] = np.log(h[good]) - np.log(o[good])
    d[good] = np.log(l[good]) - np.log(o[good])
    cc[good] = np.log(c[good]) - np.log(o[good])
    idx = np.flatnonzero(good[1:] & good[:-1]) + 1
    overnight[idx] = np.log(o[idx]) - np.log(c[idx - 1])
    rs = u * (u - cc) + d * (d - cc)
    gk_a, gk_b = 0.5 * (u - d) ** 2, (2.0 * math.log(2.0) - 1.0) * cc ** 2
    gk = gk_a - gk_b
    tolerance = 64.0 * np.finfo(float).eps * (np.abs(gk_a) + np.abs(gk_b))
    gk = np.where((gk < 0.0) & (gk >= -tolerance), 0.0, gk)
    gk = np.where(gk < 0.0, np.nan, gk)
    return (u - d) ** 2 / (4.0 * math.log(2.0)), gk, rs, cc, overnight


def atr_wilder(high, low, close, window: int = 14) -> np.ndarray:
    w = _window(window)
    h, l, c = _arrays(high, low, close)
    out = np.full(c.size, np.nan)
    count, total, atr, previous = 0, 0.0, math.nan, math.nan
    for i in range(c.size):
        if not (_positive(h[i], l[i], c[i]) and l[i] <= c[i] <= h[i]):
            count, total, atr, previous = 0, 0.0, math.nan, math.nan
            continue
        tr = h[i] - l[i]
        if math.isfinite(previous):
            tr = max(tr, abs(h[i] - previous), abs(l[i] - previous))
        previous = c[i]
        if count < w:
            total += tr
            count += 1
            if count == w:
                atr = total / w
        else:
            atr = ((w - 1) * atr + tr) / w
        out[i] = atr
    return out


def rv_close_to_close(close, window: int) -> np.ndarray:
    return _sqrt(_rolling(log_returns(close) ** 2, window))


def parkinson_vol(high, low, window: int) -> np.ndarray:
    h, l = _arrays(high, low)
    values = np.full(h.size, np.nan)
    good = np.isfinite(h) & np.isfinite(l) & (l > 0.0) & (h >= l)
    values[good] = (np.log(h[good]) - np.log(l[good])) ** 2 / (4.0 * math.log(2.0))
    return _sqrt(_rolling(values, window))


def garman_klass_vol(open_, high, low, close, window: int) -> np.ndarray:
    return _sqrt(_rolling(_range_components(open_, high, low, close)[1], window))


def rogers_satchell_vol(open_, high, low, close, window: int) -> np.ndarray:
    return _sqrt(_rolling(_range_components(open_, high, low, close)[2], window))


def yang_zhang_vol(open_, high, low, close, window: int) -> np.ndarray:
    w = _window(window, 2)
    _, _, rs, cc, overnight = _range_components(open_, high, low, close)
    k = 0.34 / (1.34 + (w + 1) / (w - 1))
    return _sqrt(_rolling(overnight, w, variance=True)
                 + k * _rolling(cc, w, variance=True) + (1.0 - k) * _rolling(rs, w))


def ewma_vol(close, lam: float = 0.94) -> np.ndarray:
    if not math.isfinite(lam) or not 0.0 < lam < 1.0:
        raise ValueError("lam must be in (0, 1)")
    returns = log_returns(close)
    out = np.full(returns.size, np.nan)
    variance = math.nan
    for i, r in enumerate(returns):
        if not math.isfinite(r):
            variance = math.nan
        else:
            variance = r * r if not math.isfinite(variance) else lam * variance + (1.0 - lam) * r * r
            out[i] = math.sqrt(variance)
    return out


class _Sum:
    """Neumaier compensated signed sum; constant work per add/remove."""
    def __init__(self):
        self.total = self.correction = 0.0

    def add(self, value: float) -> None:
        updated = self.total + value
        if abs(self.total) >= abs(value):
            self.correction += (self.total - updated) + value
        else:
            self.correction += (value - updated) + self.total
        self.total = updated

    @property
    def value(self) -> float:
        return self.total + self.correction


class _Ring:
    def __init__(self, window: int):
        self.window = _window(window)
        self.buffer = np.empty(self.window)
        self.reset()

    def reset(self) -> None:
        self.count = self.index = 0
        self.transitions = 0
        self.origin = 0.0
        self.total, self.squares, self.raw = _Sum(), _Sum(), _Sum()

    def push(self, value: float) -> None:
        if not math.isfinite(value):
            self.reset()
            return
        if self.count == 0:
            self.origin = value
        shifted = value - self.origin
        if self.count == self.window:
            old = self.buffer[self.index]
            if self.window > 1:
                self.transitions -= int(old != self.buffer[(self.index + 1) % self.window])
            old_shifted = old - self.origin
            self.total.add(-old_shifted)
            self.squares.add(-old_shifted * old_shifted)
            self.raw.add(-old)
        else:
            self.count += 1
        if self.count > 1:
            self.transitions += int(value != self.buffer[(self.index - 1) % self.window])
        self.buffer[self.index] = value
        self.total.add(shifted)
        self.squares.add(shifted * shifted)
        self.raw.add(value)
        self.index = (self.index + 1) % self.window

    def mean(self) -> float:
        return self.raw.value / self.window if self.count == self.window else math.nan

    def variance(self) -> float:
        if self.count != self.window or self.window < 2:
            return math.nan
        # Track exact adjacent-value transitions in O(1). A truly constant
        # window has zero variance, without a cancellation-sized positive
        # residual acquiring a spurious square root near 1e-10.
        if self.transitions == 0:
            return 0.0
        a, b = self.squares.value, self.total.value ** 2 / self.window
        return _nonnegative(a - b, abs(a) + abs(b)) / (self.window - 1)


class IncrementalATRWilder:
    def __init__(self, window: int = 14):
        self.window = _window(window)
        self.reset()

    def reset(self) -> None:
        self.count, self.total, self.previous, self.value = 0, 0.0, math.nan, math.nan

    def update(self, high: float, low: float, close: float) -> float:
        if not (_positive(high, low, close) and low <= close <= high):
            self.reset()
            return math.nan
        tr = high - low
        if math.isfinite(self.previous):
            tr = max(tr, abs(high - self.previous), abs(low - self.previous))
        self.previous = close
        if self.count < self.window:
            self.total += tr
            self.count += 1
            if self.count == self.window:
                self.value = self.total / self.window
        else:
            self.value = ((self.window - 1) * self.value + tr) / self.window
        return self.value


class IncrementalRVCloseToClose:
    def __init__(self, window: int):
        self.ring = _Ring(window)
        self.previous = math.nan

    def update(self, close: float) -> float:
        if not _positive(close):
            self.previous = math.nan
            self.ring.reset()
            return math.nan
        if math.isfinite(self.previous):
            r = math.log(close) - math.log(self.previous)
            self.ring.push(r * r)
        self.previous = close
        mean = self.ring.mean()
        return math.sqrt(mean) if mean >= 0.0 else math.nan


class IncrementalParkinson:
    def __init__(self, window: int):
        self.ring = _Ring(window)

    def update(self, high: float, low: float) -> float:
        value = ((math.log(high) - math.log(low)) ** 2 / (4.0 * math.log(2.0))
                 if _positive(high, low) and high >= low else math.nan)
        self.ring.push(value)
        mean = self.ring.mean()
        return math.sqrt(mean) if mean >= 0.0 else math.nan


class _IncrementalRange:
    component = "rs"

    def __init__(self, window: int):
        self.ring = _Ring(window)

    def update(self, open_: float, high: float, low: float, close: float) -> float:
        if not _valid_ohlc(open_, high, low, close):
            self.ring.reset()
            return math.nan
        u, d, c = math.log(high) - math.log(open_), math.log(low) - math.log(open_), math.log(close) - math.log(open_)
        if self.component == "gk":
            a, b = 0.5 * (u - d) ** 2, (2.0 * math.log(2.0) - 1.0) * c * c
            value = _nonnegative(a - b, abs(a) + abs(b))
        else:
            value = u * (u - c) + d * (d - c)
        self.ring.push(value)
        mean = self.ring.mean()
        return math.sqrt(mean) if mean >= 0.0 else math.nan


class IncrementalGarmanKlass(_IncrementalRange):
    component = "gk"


class IncrementalRogersSatchell(_IncrementalRange):
    component = "rs"


class IncrementalYangZhang:
    def __init__(self, window: int):
        w = _window(window, 2)
        self.k = 0.34 / (1.34 + (w + 1) / (w - 1))
        self.overnight, self.intraday, self.rs = _Ring(w), _Ring(w), _Ring(w)
        self.previous = math.nan

    def update(self, open_: float, high: float, low: float, close: float) -> float:
        if not _valid_ohlc(open_, high, low, close):
            self.previous = math.nan
            for ring in (self.overnight, self.intraday, self.rs):
                ring.reset()
            return math.nan
        u, d, c = math.log(high) - math.log(open_), math.log(low) - math.log(open_), math.log(close) - math.log(open_)
        overnight = math.log(open_) - math.log(self.previous) if math.isfinite(self.previous) else math.nan
        self.previous = close
        self.overnight.push(overnight)
        self.intraday.push(c)
        self.rs.push(u * (u - c) + d * (d - c))
        variance = self.overnight.variance() + self.k * self.intraday.variance() + (1.0 - self.k) * self.rs.mean()
        return math.sqrt(variance) if variance >= 0.0 else math.nan


class IncrementalEWMAVol:
    def __init__(self, lam: float = 0.94):
        if not math.isfinite(lam) or not 0.0 < lam < 1.0:
            raise ValueError("lam must be in (0, 1)")
        self.lam, self.previous, self.variance = lam, math.nan, math.nan

    def update(self, close: float) -> float:
        if not _positive(close):
            self.previous = self.variance = math.nan
            return math.nan
        if math.isfinite(self.previous):
            r = math.log(close) - math.log(self.previous)
            self.variance = (r * r if not math.isfinite(self.variance)
                             else self.lam * self.variance + (1.0 - self.lam) * r * r)
        self.previous = close
        return math.sqrt(self.variance) if self.variance >= 0.0 else math.nan
