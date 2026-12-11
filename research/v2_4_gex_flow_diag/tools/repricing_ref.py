"""Synthetic Phase 0b repricing reference. Prices are per share and times are UTC s.

Decimal outputs are serialized as strings. An unavailable value is JSON null
with an explicit status. No data loaders or production pricing code are used.
"""

import json
from dataclasses import asdict, dataclass, replace
from datetime import date, datetime, time, timezone
from decimal import Context, Decimal, localcontext
from fractions import Fraction
from pathlib import Path
from zoneinfo import ZoneInfo

D = Decimal
PRECISION = 80
YEAR_SECONDS = 365 * 24 * 60 * 60
ET = ZoneInfo("America/New_York")
PI = D("3.141592653589793238462643383279502884197169399375105820974944592307816406286208998628034825342117067982148086513282306647")
FIXTURE = Path(__file__).resolve().parents[1] / "fixtures" / "repricing_reference.json"


@dataclass(frozen=True)
class Value:
    status: str
    value: Decimal | None = None


def et_seconds(day: date, clock: time) -> int:
    return int(datetime.combine(day, clock, ET).timestamp())


def first_spot(
    day: date, as_of_s: int, bar_start_s: int, bar_effective_s: int,
    raw_close: Decimal | None, *, bar_quality_ok: bool,
) -> Value:
    expected_start = et_seconds(day, time(9, 30))
    origin = expected_start + 300
    if as_of_s < origin:
        return Value("BEFORE_0935_ET")
    if (bar_start_s != expected_start or bar_effective_s != origin or not bar_quality_ok
            or raw_close is None or not raw_close.is_finite() or raw_close <= 0):
        return Value("OPENING_BAR_UNAVAILABLE")
    return Value("OK", raw_close)


def act365(seconds: int) -> Decimal:
    with localcontext(Context(prec=PRECISION)):
        return D(seconds) / YEAR_SECONDS


def valid_iv(iv: Decimal | None) -> bool:
    return iv is not None and iv.is_finite() and 0 < iv <= 10


@dataclass(frozen=True)
class Dividend:
    event_id: str
    version: int
    published_at_s: int
    ex_at_s: int | None
    payment_day: date | None
    usd_per_share: Decimal | None
    cancelled: bool = False


@dataclass(frozen=True)
class FrozenDividends:
    origin_s: int
    covered_through_s: int | None
    live: tuple[Dividend, ...]


def freeze_dividends(
    revisions: tuple[Dividend, ...], origin_s: int, covered_through_s: int | None,
) -> FrozenDividends:
    seen = {}
    for revision in revisions:
        if revision.published_at_s > origin_s:
            continue
        key = revision.event_id, revision.version
        prior = seen.get(key)
        if prior is not None:
            if replace(revision, published_at_s=prior.published_at_s) != prior:
                raise ValueError("CONFLICTING_DIVIDEND_VERSION")
            if prior.published_at_s <= revision.published_at_s:
                continue
        seen[key] = revision
    latest = {}
    for key in sorted(seen):
        latest[key[0]] = seen[key]
    live = tuple(item for item in latest.values() if not item.cancelled)
    return FrozenDividends(origin_s, covered_through_s, live)


def remaining_carry(
    strip: FrozenDividends, at_s: int, expiry_s: int, spot: Decimal, r: Decimal,
) -> Value:
    """Return integrated carry q*tau. Coverage is an external assertion at origin."""
    if not strip.origin_s <= at_s < expiry_s:
        return Value("INVALID_VALUATION_TIME")
    if strip.covered_through_s is None or strip.covered_through_s < expiry_s:
        return Value("DIVIDEND_COVERAGE_UNKNOWN")
    if not spot.is_finite() or spot <= 0 or not r.is_finite():
        return Value("INVALID_CARRY_INPUT")
    valuation_day = datetime.fromtimestamp(at_s, timezone.utc).astimezone(ET).date()
    with localcontext(Context(prec=PRECISION)):
        pv = D(0)
        for item in strip.live:
            if item.ex_at_s is None:
                return Value("INVALID_DIVIDEND")
            if not at_s < item.ex_at_s <= expiry_s:
                continue
            amount = item.usd_per_share
            ex_day = datetime.fromtimestamp(item.ex_at_s, timezone.utc).astimezone(ET).date()
            if (item.payment_day is None or item.payment_day < ex_day
                    or amount is None or not amount.is_finite() or amount < 0):
                return Value("INVALID_DIVIDEND")
            payment_years = D((item.payment_day - valuation_day).days) / 365
            pv += amount * (-r * payment_years).exp()
        if pv >= spot:
            return Value("INVALID_PREPAID_FORWARD")
        return Value("OK", -(1 - pv / spot).ln())


def _normal_tail(x: Decimal) -> Decimal:
    """Upper tail via Laplace's continued fraction for the Mills ratio."""
    with localcontext() as ctx:
        ctx.prec += 12
        density = (-x * x / 2).exp() / (2 * PI).sqrt()
        if density.is_zero():
            raise ArithmeticError("NORMAL_TAIL_UNRESOLVED")
        previous = None
        relative = D(10) ** (6 - PRECISION)
        for depth in (16, 32, 64, 128, 256, 512):
            fraction = D(0)
            for n in range(depth, 0, -1):
                fraction = n / (x + fraction)
            ratio = 1 / (x + fraction)
            if previous is not None and abs(previous - ratio) <= relative * ratio:
                tail = density * ratio
                break
            previous = ratio
        else:
            raise ArithmeticError("NORMAL_TAIL_DID_NOT_CONVERGE")
    if tail.is_zero():
        raise ArithmeticError("NORMAL_TAIL_UNRESOLVED")
    return +tail


def _normal_cdf(z: Decimal) -> Decimal:
    """Integrate exp(-x²/2) from 0 to z by its power series, using tails in the wings."""
    if abs(z) >= 8:
        tail = _normal_tail(abs(z))
        return tail if z < 0 else 1 - tail
    with localcontext() as ctx:
        ctx.prec += 14 + int(z * z / 4)
        term = z
        integral = term
        factor = -z * z / 2
        cutoff = D(10) ** (-(ctx.prec - 5))
        n = 0
        while abs(term) > cutoff:
            n += 1
            term *= factor * (2 * n - 1) / (n * (2 * n + 1))
            integral += term
        result = D("0.5") + integral / (2 * PI).sqrt()
    return +result


@dataclass(frozen=True)
class Terms:
    strike: Decimal
    tau: Decimal
    r: Decimal | None
    q: Decimal | None
    iv: Decimal | None

    def status(self) -> str:
        if not self.strike.is_finite() or self.strike <= 0 or not self.tau.is_finite() or self.tau <= 0:
            return "INVALID_TERMS"
        if self.r is None or self.q is None or not self.r.is_finite() or not self.q.is_finite():
            return "RATE_UNAVAILABLE"
        if not valid_iv(self.iv):
            return "IV_UNAVAILABLE"
        return "OK"


@dataclass(frozen=True)
class Gamma:
    value: Decimal
    convergence_delta: Decimal
    halvings: int


def gamma(spot: Decimal, terms: Terms, side: str, *, tolerance: Decimal = D("1e-21")) -> Gamma:
    """Differentiate the European option price twice while holding r, q, IV and tau fixed."""
    if (terms.status() != "OK" or not spot.is_finite() or spot <= 0 or side not in ("call", "put")
            or not tolerance.is_finite() or tolerance <= 0):
        raise ValueError("INVALID_GAMMA_INPUT")
    with localcontext(Context(prec=PRECISION)):
        stddev = terms.iv * terms.tau.sqrt()
        drift = (terms.r - terms.q) * terms.tau + stddev ** 2 / 2
        discounted_strike = terms.strike * (-terms.r * terms.tau).exp()
        spot_discount = (-terms.q * terms.tau).exp()
        direction = 1 if side == "call" else -1
        h = spot * min(D(1), stddev) / 1024
        if spot + h == spot or spot - h == spot:
            raise ArithmeticError("GAMMA_DID_NOT_CONVERGE")
        center_d1 = ((spot / terms.strike).ln() + drift) / stddev
        center_d2 = center_d1 - stddev
        use_price_residual = min(direction * center_d1, direction * center_d2) >= 8

        def price(s: Decimal) -> Decimal:
            d1 = ((s / terms.strike).ln() + drift) / stddev
            d2 = d1 - stddev
            if use_price_residual:
                # Remove the same affine part of the ITM price at each bump.
                # Its second difference is exactly zero.
                return direction * (discounted_strike * _normal_cdf(-direction * d2)
                                    - s * spot_discount * _normal_cdf(-direction * d1))
            return direction * (s * spot_discount * _normal_cdf(direction * d1)
                                - discounted_strike * _normal_cdf(direction * d2))

        center = price(spot)
        previous_difference = previous_estimate = None
        consecutive = 0
        for halvings in range(36):
            if spot + h == spot or spot - h == spot:
                break
            difference = (price(spot + h) + price(spot - h) - 2 * center) / h ** 2
            if previous_difference is not None:
                estimate = (4 * difference - previous_difference) / 3
                if previous_estimate is not None:
                    delta = abs(estimate - previous_estimate)
                    resolved = estimate > 0 and delta <= min(tolerance, estimate * D("1e-12"))
                    consecutive = consecutive + 1 if resolved else 0
                    if consecutive == 2:
                        return Gamma(estimate, delta, halvings)
                previous_estimate = estimate
            previous_difference = difference
            h /= 2
    raise ArithmeticError("GAMMA_DID_NOT_CONVERGE")


@dataclass(frozen=True)
class Position:
    terms: Terms
    call_oi: int | None
    put_oi: int | None


def bucket_gamma(spot: Decimal, positions: tuple[Position, ...]) -> Value:
    """Sum signed OI times gamma. The caller establishes coverage of the bucket."""
    with localcontext(Context(prec=PRECISION)):
        total = D(0)
        for position in positions:
            call_oi, put_oi = position.call_oi, position.put_oi
            if call_oi is None or put_oi is None or min(call_oi, put_oi) < 0:
                return Value("OI_UNKNOWN")
            if call_oi == put_oi == 0:
                continue
            status = position.terms.status()
            if status != "OK":
                return Value(status)
            if not spot.is_finite() or spot <= 0:
                return Value("SPOT_UNAVAILABLE")
            if call_oi == put_oi:
                continue
            try:
                total += (call_oi - put_oi) * gamma(spot, position.terms, "call").value
            except ArithmeticError:
                return Value("GAMMA_DID_NOT_CONVERGE")
    return Value("OK", total)


def b1_gamma(
    spot: Decimal, positions: tuple[Position, ...] | None, remaining_s: int | None,
    *, absence_certified: bool = False,
) -> Value:
    if positions is None:
        return Value("B1_MISSING_FROM_FEED")
    if not positions:
        return (Value("NO_EXPIRY_CERTIFIED", D(0)) if absence_certified
                else Value("B1_MISSING_FROM_FEED"))
    if any(p.call_oi is None or p.put_oi is None or min(p.call_oi, p.put_oi) < 0 for p in positions):
        return Value("OI_UNKNOWN")
    if all(p.call_oi == p.put_oi == 0 for p in positions):
        return Value("ZERO_OI_VERIFIED", D(0))
    if remaining_s is None:
        return Value("B1_CLOCK_UNKNOWN")
    if remaining_s < 900:
        return Value("B1_OUTSIDE_CLOCK")
    tau = act365(remaining_s)
    live_book = tuple(replace(p, terms=replace(p.terms, tau=tau)) for p in positions)
    return bucket_gamma(spot, live_book)


def aggregate(b1: Value, b2: Value, b3: Value) -> tuple[Value, Value]:
    """Return (complete TOTAL, B2+B3 diagnostic)."""
    with localcontext(Context(prec=PRECISION)):
        if b2.value is None:
            diagnostic = Value("B2_" + b2.status)
        elif b3.value is None:
            diagnostic = Value("B3_" + b3.status)
        else:
            diagnostic = Value("OK", b2.value + b3.value)
        if b1.value is None:
            total = Value(b1.status)
        elif diagnostic.value is None:
            total = Value(diagnostic.status)
        else:
            total = Value("OK", b1.value + diagnostic.value)
        return total, diagnostic


@dataclass(frozen=True)
class Root:
    spot: Decimal
    slope_sign: int


@dataclass(frozen=True)
class ZeroGamma:
    status: str
    roots: tuple[Root, ...] = ()
    selected: Decimal | None = None


def zero_gamma(
    positions: tuple[Position, ...], grid: tuple[Decimal, ...], *, spot_at_valuation: Decimal,
) -> ZeroGamma:
    """Select from sign-changing crossings of the frozen book on the given grid."""
    if (not isinstance(spot_at_valuation, Decimal)
            or not spot_at_valuation.is_finite() or spot_at_valuation <= 0):
        raise ValueError("INVALID_VALUATION_SPOT")
    if (len(grid) < 2 or any(not s.is_finite() or s <= 0 for s in grid)
            or any(a >= b for a, b in zip(grid, grid[1:]))):
        raise ValueError("INVALID_SPOT_GRID")
    weights = {}
    for p in positions:
        if p.call_oi is None or p.put_oi is None or min(p.call_oi, p.put_oi) < 0:
            return ZeroGamma("OI_UNKNOWN")
        if p.call_oi == p.put_oi == 0:
            continue
        status = p.terms.status()
        if status != "OK":
            return ZeroGamma(status)
        weights[p.terms] = weights.get(p.terms, 0) + p.call_oi - p.put_oi
    terms_and_weights = tuple((terms, weight) for terms, weight in weights.items() if weight)
    if not terms_and_weights:
        return ZeroGamma("IDENTICALLY_ZERO")
    if all(weight > 0 for _, weight in terms_and_weights) or all(
        weight < 0 for _, weight in terms_and_weights
    ):
        # Each admitted European contract has strictly positive gamma.
        return ZeroGamma("NO_ROOT_ON_GRID")

    def curve(s: Decimal) -> Decimal:
        return sum(weight * gamma(s, terms, "call").value for terms, weight in terms_and_weights)

    with localcontext(Context(prec=PRECISION)):
        try:
            return _grid_roots(curve, grid, spot_at_valuation=spot_at_valuation)
        except ArithmeticError:
            return ZeroGamma("GAMMA_DID_NOT_CONVERGE")


def _grid_roots(curve, grid: tuple[Decimal, ...], *, spot_at_valuation: Decimal) -> ZeroGamma:
    samples = tuple(curve(s) for s in grid)
    if not any(samples):
        return ZeroGamma("UNRESOLVED_GRID")
    roots = []

    def slope_sign(s: Decimal) -> int:
        bump = min(s * D("1e-7"), s - grid[0], grid[-1] - s)
        if s + bump / 2 == s or s - bump / 2 == s:
            return 0
        coarse = (curve(s + bump) - curve(s - bump)) / (2 * bump)
        fine = (curve(s + bump / 2) - curve(s - bump / 2)) / bump
        slope = (4 * fine - coarse) / 3
        if abs(slope) <= abs(slope - fine):
            return 0
        return (slope > 0) - (slope < 0)

    brackets = [
        (lo, hi, flo, None)
        for lo, hi, flo, fhi in zip(grid, grid[1:], samples, samples[1:])
        if flo < 0 < fhi or fhi < 0 < flo
    ]
    brackets.extend(
        (lo, hi, flo, node)
        for lo, node, hi, flo, fnode, fhi in zip(
            grid, grid[1:], grid[2:], samples, samples[1:], samples[2:],
        )
        if fnode == 0 and (flo < 0 < fhi or fhi < 0 < flo)
    )
    tolerance = D("1e-20")
    for lo, hi, flo, sampled_zero in brackets:
        for _ in range(160):
            mid = sampled_zero if sampled_zero is not None else (lo + hi) / 2
            sampled_zero = None
            fmid = curve(mid)
            if fmid == 0:
                # A bracket with opposite signs can still contain a tangency.
                bump = min(tolerance, (mid - lo) / 2, (hi - mid) / 2)
                left, right = mid - bump, mid + bump
                if not left < mid < right:
                    return ZeroGamma("ROOT_DID_NOT_CONVERGE")
                fleft, fright = curve(left), curve(right)
                if fleft == 0 or fright == 0:
                    return ZeroGamma("ROOT_DID_NOT_CONVERGE")
                if fleft < 0 < fright or fright < 0 < fleft:
                    roots.append(Root(mid, slope_sign(mid)))
                    break
                if (fleft > 0) == (flo > 0):
                    lo, flo = right, fright
                else:
                    hi = left
                continue
            if hi - lo <= tolerance:
                roots.append(Root(mid, slope_sign(mid)))
                break
            if (fmid > 0) == (flo > 0):
                lo, flo = mid, fmid
            else:
                hi = mid
        else:
            return ZeroGamma("ROOT_DID_NOT_CONVERGE")
    ordered = tuple(sorted(roots, key=lambda root: root.spot))
    if not ordered:
        return ZeroGamma("NO_ROOT_ON_GRID")
    if len(ordered) == 1:
        return ZeroGamma("UNIQUE_ROOT", ordered, ordered[0].spot)
    positive_spots = [root.spot for root in ordered if root.slope_sign > 0]
    if not positive_spots:
        return ZeroGamma("AMBIGUOUS_ROOTS", ordered)
    # Compare the resolved Decimal spots exactly, without context rounding in subtraction.
    anchor = Fraction(spot_at_valuation)
    distances = sorted((abs(Fraction(s) - anchor), s) for s in positive_spots)
    if len(distances) > 1 and distances[0][0] == distances[1][0]:
        return ZeroGamma("EQUIDISTANT_POSITIVE_ROOTS", ordered)
    return ZeroGamma("POSITIVE_SLOPE_SELECTED", ordered, distances[0][1])


def reference() -> dict:
    regular, shortened = date(2021, 3, 15), date(2021, 11, 26)
    clocks = []
    for day, hour in ((regular, 16), (shortened, 13)):
        start = et_seconds(day, time(9, 30))
        origin = start + 300
        expiry = et_seconds(day, time(hour))
        opened = first_spot(day, origin, start, origin, D("101"), bar_quality_ok=True)
        clocks.append(dict(day=str(day), start_s=start, origin_s=origin, expiry_s=expiry,
                           tau=act365(expiry - origin), spot=asdict(opened)))
    before_dst, after_dst = date(2021, 3, 12), date(2021, 3, 15)
    dst_seconds = et_seconds(after_dst, time(16)) - et_seconds(before_dst, time(9, 35))
    origin = clocks[0]["origin_s"]
    ex_at = et_seconds(date(2021, 3, 16), time(9, 30))
    expiry = et_seconds(date(2021, 3, 19), time(16))
    payment_day = date(2021, 4, 5)
    declared = Dividend("A", 1, origin - 3600, ex_at, payment_day, D("0.75"))
    revised = Dividend("A", 2, origin, ex_at, payment_day, D("1.25"))
    cancelled = Dividend("A", 3, origin + 1, None, None, None, True)
    strip = freeze_dividends((cancelled, revised, declared), origin, expiry)
    rate, spot = D("0.03"), D("101")
    carry = remaining_carry(strip, origin, expiry, spot, rate)
    with localcontext(Context(prec=PRECISION)):
        day_tau = act365(expiry - origin)
        terms = Terms(D(100), day_tau, rate, carry.value / day_tau, D("0.23"))
    selected_gamma = {side: asdict(gamma(spot, terms, side)) for side in ("call", "put")}
    diagnostic_inputs = (Value("OK", D(3)), Value("OK", D(4)))
    book = (Position(replace(terms, q=D(0)), 8, 3),)
    masks = {}
    b1_scenarios = {
        "missing": b1_gamma(spot, None, 900),
        "verified_empty": b1_gamma(spot, (), 900, absence_certified=True),
        "zero_oi": b1_gamma(spot, (Position(terms, 0, 0),), 899),
        "unknown_clock": b1_gamma(spot, book, None),
    }
    b1_scenarios.update({str(s): b1_gamma(spot, book, s) for s in (899, 900, 901)})
    for name, b1 in b1_scenarios.items():
        total, diagnostic = aggregate(b1, *diagnostic_inputs)
        masks[name] = dict(b1=asdict(b1), total=asdict(total), b2_b3=asdict(diagnostic))
    grid = tuple(map(D, (75, 85, 90, 95, 100, 105, 110, 115, 125, 135)))
    three_strikes = ((80, -100), (95, 100), (110, -100), (125, 100))
    curves = {
        "one": (((90, -100), (110, 100)), spot),
        "two": (((85, 100), (100, -100), (115, 100)), spot),
        "three": (three_strikes, spot),
        "three_at_110": (three_strikes, D(110)),
        "none": (((90, 100), (110, 100)), spot),
        "zero": (((90, -100), (90, 100)), spot),
    }
    roots = {}
    for name, (strikes, spot_at_valuation) in curves.items():
        positions = tuple(Position(Terms(D(k), D("0.1"), rate, D("0.012"), D("0.16")),
                                   max(oi, 0), max(-oi, 0)) for k, oi in strikes)
        result = zero_gamma(positions, grid, spot_at_valuation=spot_at_valuation)
        roots[name] = dict(strike_and_signed_oi=strikes, spot_at_valuation=spot_at_valuation, **asdict(result))
    return {
        "schema": 1,
        "synthetic": True,
        "clocks": clocks,
        "dst_weekend_seconds": dst_seconds,
        "carry": {
            "before_ex": asdict(carry),
            "at_ex": asdict(remaining_carry(strip, ex_at, expiry, spot, rate)),
            "after_cancellation_at_new_origin": asdict(remaining_carry(
                freeze_dividends((cancelled, revised, declared), origin + 1, expiry),
                origin + 1, expiry, spot, rate,
            )),
            "unknown": asdict(remaining_carry(
                freeze_dividends((), origin, None), origin, expiry, spot, rate,
            )),
        },
        "gamma": {"spot": spot, "terms": asdict(terms), **selected_gamma},
        "masks": masks,
        "zero_gamma": {"grid": grid, "tau": D("0.1"), "r": rate,
                       "q": D("0.012"), "iv": D("0.16"), "cases": roots},
    }


def _decimal_string(value):
    if not isinstance(value, Decimal) or not value.is_finite():
        raise TypeError("EXPECTED_FINITE_DECIMAL")
    return str(value)


if __name__ == "__main__":
    FIXTURE.write_text(json.dumps(reference(), default=_decimal_string, sort_keys=True,
                                  indent=2, allow_nan=False) + "\n", encoding="utf-8", newline="\n")
