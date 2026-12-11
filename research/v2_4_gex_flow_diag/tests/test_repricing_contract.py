"""Check the repricing reference with invented inputs and explicit contract outcomes."""

from dataclasses import asdict, replace
from datetime import date, time
from decimal import Context, Decimal as D, localcontext
import json
from math import inf, nextafter

import pytest

from research.v2_4_gex_flow_diag.tools import repricing_ref as ref


with ref.FIXTURE.open(encoding="utf-8") as file:
    FIXTURE = json.load(file)

DAY = date(2021, 3, 15)
START = 1615815000
ORIGIN = 1615815300
EXPIRY = 1616198400
EX_AT = 1615901400
PAYMENT = date(2021, 4, 5)
SPOT = D("101")
TERMS = ref.Terms(D(100), ref.act365(900), D("0.03"), D("0.01"), D("0.23"))


def test_opening_spot_uses_the_first_completed_raw_bar():
    assert ref.et_seconds(DAY, time(9, 30)) == START
    assert ref.et_seconds(DAY, time(9, 35)) == ORIGIN
    assert ref.first_spot(DAY, ORIGIN - 1, START, ORIGIN, SPOT, bar_quality_ok=True) == ref.Value(
        "BEFORE_0935_ET"
    )
    assert ref.first_spot(DAY, ORIGIN, START, ORIGIN, SPOT, bar_quality_ok=True) == ref.Value("OK", SPOT)


@pytest.mark.parametrize(("start", "effective", "close", "quality"), [
    (START - 300, ORIGIN, SPOT, True),
    (START, ORIGIN + 1, SPOT, True),
    (START, ORIGIN, SPOT, False),
    (START, ORIGIN, None, True),
    (START, ORIGIN, D("NaN"), True),
])
def test_opening_spot_requires_a_supported_bar(start, effective, close, quality):
    assert ref.first_spot(DAY, ORIGIN, start, effective, close, bar_quality_ok=quality) == ref.Value(
        "OPENING_BAR_UNAVAILABLE"
    )


@pytest.mark.parametrize(("day", "hour", "seconds"), [
    (date(2021, 3, 15), 16, 23100),
    (date(2021, 11, 26), 13, 12300),
])
def test_regular_and_shortened_close_clock(day, hour, seconds):
    assert ref.et_seconds(day, time(hour)) - ref.et_seconds(day, time(9, 35)) == seconds
    entry = next(row for row in FIXTURE["clocks"] if row["day"] == day.isoformat())
    assert entry["expiry_s"] - entry["origin_s"] == seconds
    with localcontext(Context(prec=80)):
        assert D(entry["tau"]) == D(seconds) / 31536000


def test_calendar_duration_across_dst_differs_from_session_distance():
    march_seconds = ref.et_seconds(date(2021, 3, 15), time(16)) - ref.et_seconds(date(2021, 3, 12), time(9, 35))
    november_seconds = ref.et_seconds(date(2021, 11, 8), time(16)) - ref.et_seconds(date(2021, 11, 5), time(9, 35))
    assert (march_seconds, november_seconds) == (278700, 285900)
    assert FIXTURE["dst_weekend_seconds"] == march_seconds
    assert ref.act365(31536000) == D(1)


@pytest.mark.parametrize(("iv", "accepted"), [
    (None, False),
    (D("NaN"), False),
    (D("sNaN"), False),
    (D("-Infinity"), False),
    (D("Infinity"), False),
    (D(-1), False),
    (D(0), False),
    (D.from_float(nextafter(0.0, 1.0)), True),
    (D.from_float(nextafter(10.0, 0.0)), True),
    (D(10), True),
    (D.from_float(nextafter(10.0, inf)), False),
])
def test_iv_admission(iv, accepted):
    assert ref.valid_iv(iv) is accepted


def test_gamma_calls_and_puts_converge_and_agree_with_each_other():
    case = FIXTURE["gamma"]
    terms = ref.Terms(**{key: D(value) for key, value in case["terms"].items()})
    for side in ("call", "put"):
        result = ref.gamma(D(case["spot"]), terms, side)
        tighter = ref.gamma(D(case["spot"]), terms, side, tolerance=D("1e-25"))
        assert result.value > 0
        assert result.halvings >= 3
        assert result.convergence_delta <= D("1e-21")
        assert tighter.halvings > result.halvings
        assert abs(result.value - tighter.value) <= D("1e-21")
        assert result.value == D(case[side]["value"])
    assert abs(D(case["call"]["value"]) - D(case["put"]["value"])) <= D("1e-65")


def test_gamma_uses_an_explicit_failure_when_bumps_do_not_resolve():
    with pytest.raises(ArithmeticError, match="GAMMA_DID_NOT_CONVERGE"):
        ref.gamma(D(100), replace(TERMS, iv=D("1e-100")), "call")


def test_tail_gamma_is_resolved_without_rounding_to_zero():
    with localcontext(Context(prec=80)):
        spot = D("1e-100")
        terms = ref.Terms(spot * D("-2.095").exp(), D("0.25"), D(0), D(0), D("0.2"))
    call = ref.gamma(spot, terms, "call").value
    put = ref.gamma(spot, terms, "put").value
    assert D(69020) < call < D(69021)
    assert abs(call - put) <= D("1e-20")


def dividend(version, published, amount, *, cancelled=False, ex_at=EX_AT, payment=PAYMENT):
    return ref.Dividend("A", version, published, ex_at, payment, amount, cancelled)


def test_freeze_selects_revisions_at_origin_and_is_immune_to_later_cancellation():
    first = dividend(1, ORIGIN - 1, D("0.75"))
    revised = dividend(2, ORIGIN, D("1.25"))
    late_cancel = dividend(3, ORIGIN + 1, None, cancelled=True, ex_at=None, payment=None)
    strip = ref.freeze_dividends((late_cancel, revised, first, first), ORIGIN, EXPIRY)
    assert strip.live == (revised,)
    assert strip == ref.freeze_dividends((first, revised), ORIGIN, EXPIRY)
    assert ref.freeze_dividends((first, revised, late_cancel), ORIGIN + 1, EXPIRY).live == ()
    assert ref.remaining_carry(strip, ORIGIN + 1, EXPIRY, SPOT, D(0)).value > 0
    assert ref.remaining_carry(strip, EX_AT, EXPIRY, SPOT, D(0)) == ref.Value("OK", D(0))


def test_freeze_rejects_conflicting_versions_and_uses_version_for_a_tie():
    first = dividend(1, ORIGIN, D(1))
    revised = dividend(2, ORIGIN, D(2))
    assert ref.freeze_dividends((revised, first), ORIGIN, EXPIRY).live == (revised,)
    with pytest.raises(ValueError, match="CONFLICTING_DIVIDEND_VERSION"):
        ref.freeze_dividends((first, replace(first, usd_per_share=D(2))), ORIGIN, EXPIRY)
    republished = replace(first, published_at_s=ORIGIN - 1)
    assert ref.freeze_dividends((first, republished), ORIGIN, EXPIRY).live == (republished,)
    with pytest.raises(ValueError, match="CONFLICTING_DIVIDEND_VERSION"):
        ref.freeze_dividends((first, replace(republished, usd_per_share=D(2))), ORIGIN, EXPIRY)


def test_carry_uses_payment_after_expiry_and_updates_by_valuation_time_and_spot():
    strip = ref.freeze_dividends((dividend(1, ORIGIN, D("1.25"), ex_at=EXPIRY),), ORIGIN, EXPIRY)
    before = ref.remaining_carry(strip, ORIGIN, EXPIRY, SPOT, D("0.03"))
    next_day = ref.remaining_carry(strip, EX_AT, EXPIRY, SPOT, D("0.03"))
    higher_spot = ref.remaining_carry(strip, ORIGIN, EXPIRY, D(102), D("0.03"))
    with localcontext(Context(prec=80)):
        # Invert the carry transform and compare with the contractual cash flow.
        cash = SPOT * (1 - (-before.value).exp()) * (D("0.03") * 21 / 365).exp()
        assert abs(cash - D("1.25")) <= D("1e-72")
    assert next_day.value > before.value > higher_spot.value > 0
    assert D(FIXTURE["carry"]["before_ex"]["value"]) == before.value
    assert FIXTURE["carry"]["at_ex"] == {"status": "OK", "value": "0"}
    assert FIXTURE["carry"]["after_cancellation_at_new_origin"] == {"status": "OK", "value": "0"}


def test_carry_separates_empty_from_unknown_and_enforces_expiry_boundary():
    later_ex = dividend(1, ORIGIN, D(1), ex_at=EXPIRY + 1)
    expected = {
        EXPIRY: ref.Value("OK", D(0)),
        EXPIRY - 1: ref.Value("DIVIDEND_COVERAGE_UNKNOWN"),
        None: ref.Value("DIVIDEND_COVERAGE_UNKNOWN"),
    }
    for horizon, target in expected.items():
        strip = ref.freeze_dividends((later_ex,), ORIGIN, horizon)
        assert ref.remaining_carry(strip, ORIGIN, EXPIRY, SPOT, D(0)) == target
    assert FIXTURE["carry"]["unknown"] == {"status": "DIVIDEND_COVERAGE_UNKNOWN", "value": None}


@pytest.mark.parametrize(("amount", "payment", "status"), [
    (D(1), None, "INVALID_DIVIDEND"),
    (D(1), DAY, "INVALID_DIVIDEND"),
    (None, PAYMENT, "INVALID_DIVIDEND"),
    (SPOT, PAYMENT, "INVALID_PREPAID_FORWARD"),
])
def test_carry_propagates_unusable_dividend_inputs(amount, payment, status):
    strip = ref.freeze_dividends((dividend(1, ORIGIN, amount, payment=payment),), ORIGIN, EXPIRY)
    assert ref.remaining_carry(strip, ORIGIN, EXPIRY, SPOT, D(0)) == ref.Value(status)


def test_b1_clock_reprices_with_act365_at_the_inclusive_boundary():
    book = (ref.Position(replace(TERMS, tau=D("0.1")), 5, 0),)
    assert ref.b1_gamma(SPOT, book, 899) == ref.Value("B1_OUTSIDE_CLOCK")
    at_cutoff = ref.b1_gamma(SPOT, book, 900)
    earlier = ref.b1_gamma(SPOT, book, 901)
    with localcontext(Context(prec=80)):
        assert at_cutoff.value == 5 * ref.gamma(SPOT, TERMS, "call").value
        earlier_terms = replace(TERMS, tau=D(901) / 31536000)
        assert earlier.value == 5 * ref.gamma(SPOT, earlier_terms, "call").value
    assert earlier.value != at_cutoff.value
    assert FIXTURE["masks"]["900"]["b1"] != FIXTURE["masks"]["901"]["b1"]


def test_b1_missing_feed_and_certified_no_expiry_give_different_totals():
    missing = ref.b1_gamma(SPOT, None, 900)
    assert ref.b1_gamma(SPOT, None, 900, absence_certified=True) == missing
    assert ref.b1_gamma(SPOT, (), 900) == missing
    empty = ref.b1_gamma(SPOT, (), 900, absence_certified=True)
    b2, b3 = ref.Value("OK", D(3)), ref.Value("OK", D(4))
    assert ref.aggregate(missing, b2, b3) == (ref.Value("B1_MISSING_FROM_FEED"), ref.Value("OK", D(7)))
    assert ref.aggregate(empty, b2, b3) == (ref.Value("OK", D(7)), ref.Value("OK", D(7)))
    assert FIXTURE["masks"]["missing"]["total"]["value"] is None
    assert FIXTURE["masks"]["verified_empty"]["total"]["value"] == "7"


def test_b1_exclusions_and_diagnostic_support_stay_explicit():
    position = ref.Position(TERMS, 5, 0)
    b1 = ref.b1_gamma(SPOT, (position,), None)
    assert b1 == ref.Value("B1_CLOCK_UNKNOWN")
    zero_oi = ref.b1_gamma(SPOT, (replace(position, call_oi=0),), 899)
    assert zero_oi == ref.Value("ZERO_OI_VERIFIED", D(0))
    unknown_oi = ref.b1_gamma(SPOT, (replace(position, call_oi=None),), 899)
    assert unknown_oi == ref.Value("OI_UNKNOWN")
    missing_iv, b3 = ref.Value("IV_UNAVAILABLE"), ref.Value("OK", D(4))
    assert ref.aggregate(zero_oi, missing_iv, b3) == (ref.Value("B2_IV_UNAVAILABLE"),) * 2
    assert ref.aggregate(b1, missing_iv, b3) == (b1, ref.Value("B2_IV_UNAVAILABLE"))
    assert ref.aggregate(ref.Value("B1_OUTSIDE_CLOCK"), b3, b3) == (
        ref.Value("B1_OUTSIDE_CLOCK"), ref.Value("OK", D(8)),
    )


def test_positive_oi_with_missing_iv_is_not_cancelled_out():
    terms = replace(TERMS, iv=None)
    assert ref.bucket_gamma(SPOT, (ref.Position(terms, 5, 5),)) == ref.Value("IV_UNAVAILABLE")
    assert ref.bucket_gamma(SPOT, (ref.Position(terms, 0, 0),)) == ref.Value("OK", D(0))
    assert ref.zero_gamma(
        (ref.Position(terms, 5, 5),), (D(90), D(110)), spot_at_valuation=SPOT,
    ).status == "IV_UNAVAILABLE"


@pytest.mark.parametrize(("name", "status", "directions", "selected_index"), [
    ("one", "UNIQUE_ROOT", (1,), 0),
    ("two", "POSITIVE_SLOPE_SELECTED", (-1, 1), 1),
    ("three", "POSITIVE_SLOPE_SELECTED", (1, -1, 1), 0),
    ("three_at_110", "POSITIVE_SLOPE_SELECTED", (1, -1, 1), 2),
    ("none", "NO_ROOT_ON_GRID", (), None),
    ("zero", "IDENTICALLY_ZERO", (), None),
])
def test_zero_gamma_masks_and_selection_on_frozen_terms(name, status, directions, selected_index):
    setup = FIXTURE["zero_gamma"]
    case = setup["cases"][name]
    grid = tuple(map(D, setup["grid"]))
    positions = tuple(
        ref.Position(ref.Terms(D(k), *(D(setup[field]) for field in ("tau", "r", "q", "iv"))),
                     max(w, 0), max(-w, 0))
        for k, w in case["strike_and_signed_oi"]
    )
    original = tuple(asdict(p) for p in positions)
    result = ref.zero_gamma(positions, grid, spot_at_valuation=D(case["spot_at_valuation"]))
    assert tuple(asdict(p) for p in positions) == original
    assert result.status == case["status"] == status
    assert tuple(root.slope_sign for root in result.roots) == directions
    assert tuple(root.spot for root in result.roots) == tuple(D(root["spot"]) for root in case["roots"])
    expected = None if selected_index is None else result.roots[selected_index].spot
    assert result.selected == (None if case["selected"] is None else D(case["selected"])) == expected


def test_sampled_crossing_is_counted_once_and_tangency_is_excluded():
    grid = tuple(map(D, (98, 100, 102, 103, 105)))
    with localcontext(Context(prec=80)):
        curve = lambda spot: (spot - 100) ** 2 * (spot - 103)
        result = ref._grid_roots(curve, grid, spot_at_valuation=SPOT)
    assert result == ref.ZeroGamma("UNIQUE_ROOT", (ref.Root(D(103), 1),), D(103))


def test_single_interior_tangency_has_no_level():
    result = ref._grid_roots(lambda s: (s - 100) ** 2, (D(98), D(100), D(102)), spot_at_valuation=D(100))
    assert result == ref.ZeroGamma("NO_ROOT_ON_GRID")


@pytest.mark.parametrize("grid", [(95, 100, 105), (95, 105)])
def test_exact_zero_inside_sign_change_bracket_can_be_a_tangency(grid):
    with localcontext(Context(prec=80)):
        curve = lambda s: (s - 100) ** 2 * (s - 103)
        result = ref._grid_roots(curve, tuple(map(D, grid)), spot_at_valuation=D(100))
    assert result.status == "UNIQUE_ROOT"
    assert len(result.roots) == 1 and result.roots[0].slope_sign == 1
    assert abs(result.selected - D(103)) <= D("1e-20")


@pytest.mark.parametrize("boundary", [D(98), D(102)])
def test_exact_zero_at_either_boundary_has_no_level(boundary):
    grid = (D(98), D(100), D(102))

    def curve(s):
        assert grid[0] <= s <= grid[-1]
        return s - boundary

    assert ref._grid_roots(curve, grid, spot_at_valuation=boundary) == ref.ZeroGamma("NO_ROOT_ON_GRID")


def test_boundary_zero_does_not_hide_a_downward_interior_crossing():
    curve = lambda s: (s - 98) * (100 - s)
    result = ref._grid_roots(curve, tuple(map(D, (98, 99, 100, 101, 102))), spot_at_valuation=D(98))
    assert result == ref.ZeroGamma("UNIQUE_ROOT", (ref.Root(D(100), -1),), D(100))


def test_slope_probe_stays_inside_grid_near_boundary():
    grid = (D(99), D("99.0000001"), D(101))

    def curve(s):
        assert grid[0] <= s <= grid[-1]
        return s - grid[1]

    result = ref._grid_roots(curve, grid, spot_at_valuation=grid[0])
    assert result == ref.ZeroGamma("UNIQUE_ROOT", (ref.Root(grid[1], 1),), grid[1])


@pytest.mark.parametrize(("anchor", "status", "selected"), [
    (D(100), "EQUIDISTANT_POSITIVE_ROOTS", None),
    (D(99), "POSITIVE_SLOPE_SELECTED", D(90)),
    (D("100." + "0" * 80 + "1"), "POSITIVE_SLOPE_SELECTED", D(110)),
    (D("1e100"), "POSITIVE_SLOPE_SELECTED", D(110)),
])
def test_nearest_positive_slope_uses_exact_distances(anchor, status, selected):
    grid = tuple(map(D, (85, 90, 95, 100, 105, 110, 115)))
    with localcontext(Context(prec=80)):
        curve = lambda s: (s - 90) * (s - 100) * (s - 110)
        result = ref._grid_roots(curve, grid, spot_at_valuation=anchor)
    roots = (ref.Root(D(90), 1), ref.Root(D(100), -1), ref.Root(D(110), 1))
    assert result == ref.ZeroGamma(status, roots, selected)


@pytest.mark.parametrize("invalid_spot", [None, D(0), D(-1), D("NaN"), D("sNaN"), D("Infinity")])
def test_zero_gamma_requires_a_positive_finite_valuation_spot(invalid_spot):
    with pytest.raises(ValueError, match="INVALID_VALUATION_SPOT"):
        ref.zero_gamma((), (D(90), D(110)), spot_at_valuation=invalid_spot)


def test_all_zero_grid_without_certified_identity_is_unresolved():
    result = ref._grid_roots(lambda _: D(0), (D(90), D(110)), spot_at_valuation=SPOT)
    assert result == ref.ZeroGamma("UNRESOLVED_GRID")


def test_same_sign_0dte_book_has_no_tail_roots():
    terms = replace(TERMS, r=D(0), q=D(0), iv=D("0.2"))
    result = ref.zero_gamma(
        (ref.Position(terms, 100, 0),), tuple(map(D, (75, 95, 100, 105, 135))), spot_at_valuation=SPOT,
    )
    assert result == ref.ZeroGamma("NO_ROOT_ON_GRID")


def test_bisection_can_bracket_small_nonzero_opposite_values():
    with localcontext(Context(prec=80)):
        result = ref._grid_roots(
            lambda spot: (spot - 100) * D("1e-800000"), (D(99), D(101)), spot_at_valuation=SPOT,
        )
    assert result == ref.ZeroGamma("UNIQUE_ROOT", (ref.Root(D(100), 1),), D(100))
