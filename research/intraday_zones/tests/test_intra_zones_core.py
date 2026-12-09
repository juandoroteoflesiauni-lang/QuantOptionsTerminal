"""Independent fixture parity and pilot-only truncation checks for v2-3 P1."""

from copy import deepcopy
from dataclasses import replace
from datetime import date, timedelta
import json
from math import isfinite, isnan, nan, sqrt
from pathlib import Path
from struct import pack

import pytest

from intraday_zones import pit
from intraday_zones.events import BarrierOutcome, Touch, detect_touches, evaluate_events
from intraday_zones.levels import (
    AVWAP, GAP, ORB, PD, VP, SessionLevels, Zone, build_levels, gaussian_volume_profile,
)
from intraday_zones.moments import merge_moments, previous_price_in_today, to_common_session
from intraday_zones.pit import BAR_S, PILOT_CATALOG, PILOT_END, PILOT_START, Bar, Session, load_rth_5m
from intraday_zones.placebos import MIRROR, TRANSFER, Observation, build_placebo_levels, paired_date_contrast
from intraday_zones.wsd import compute_causal_atr14_common, compute_causal_wsd, wsd_horizon_scale


ROOT = Path(__file__).resolve().parents[3]
FIXTURE = ROOT / "fixtures/v2_3_intra_zones_core_reference.json"


@pytest.fixture(scope="module")
def reference():
    return json.loads(FIXTURE.read_text(encoding="utf-8"))


def equal_numbers(actual, expected, tol=1e-9):
    assert len(actual) == len(expected)
    for a, b in zip(actual, expected, strict=True):
        if b is None:
            assert isnan(a)
        else:
            assert isfinite(a) and abs(a - b) <= tol


def same_bits(actual, expected):
    assert len(actual) == len(expected)
    for a, b in zip(actual, expected, strict=True):
        assert isnan(a) == isnan(b)
        if not isnan(a):
            assert pack(">d", a) == pack(">d", b)


def bar(bucket, o=100.0, h=104.0, l=97.0, c=100.0, v=10.0, vw=100.0, m2=1.0):
    return Bar(1610721000 + BAR_S * bucket, bucket, o, h, l, c, v, vw, m2)


def session(index, bars, n=4, **details):
    day = PILOT_START + timedelta(days=index)
    return Session("SPY", day, index, n, tuple(bars), **details)


def booked(day, zones):
    return SessionLevels(day.symbol, day.trade_date, day.market_index, ((),) + (tuple(zones),) * (day.expected_bars - 1))


def points(day_book, bucket):
    return {z.name: z.lower for z in day_book.by_bucket[bucket]}


@pytest.mark.parametrize("case", range(8))
def test_chan_against_decimal(reference, case):
    xs, expected = reference["moments"][case]
    inputs = [nan if x is None else x for x in xs]
    equal_numbers(merge_moments(*inputs), expected, tol=1e-12)
    assert all(a == b or (isnan(a) and isnan(b)) for a, b in zip(inputs, [nan if x is None else x for x in xs]))
    assert all(isnan(x) for x in merge_moments(float("inf"), 100, 0, 1, 100, 0))


def test_chan_finite_scale_extremes(reference):
    edge = reference["edge_moments"]
    assert merge_moments(0, nan, nan, 1e-300, 100, 1e100).sigma == pytest.approx(edge["single_sigma"], rel=1e-15)
    for inputs in ((1e308, 1, 0, 1e-300, 1e200, 0), (1e-300, 1e200, 0, 1e308, 1, 0)):
        support = merge_moments(*inputs)
        assert support.mean == 1
        assert support.m2 == pytest.approx(edge["small_population_cross_m2"], rel=1e-15)


def test_split_basis_and_unsafe_break(reference):
    cfg = reference["split"]
    raw_v, raw_vw, raw_m2 = cfg["raw"]
    raw = session(1, [bar(i, v=raw_v, vw=raw_vw, m2=raw_m2) for i in range(4)],
                  price_split_factor=cfg["factor"], split_ratio_on_trade_date=cfg["ratio"],
                  split_status="SAFE_VERIFIED")
    scaled = to_common_session(raw)
    assert raw.price_split_factor == 4 and raw.bars[0].vw == raw_vw
    b = scaled.bars[0]
    equal_numbers((b.volume, b.vw, b.m2_within), cfg["adjusted"])
    assert b.open == 4 * raw.bars[0].open
    assert sqrt(b.m2_within / b.volume) == pytest.approx(4 * sqrt(raw_m2 / raw_v), abs=1e-12)
    assert previous_price_in_today(cfg["previous"], cfg["ratio"], raw.split_status) == cfg["previous_in_today"]
    assert isnan(previous_price_in_today(cfg["previous"], nan, "UNVERIFIED_SPLIT"))
    before = session(0, [bar(i) for i in range(4)], week_start=True, month_start=True)
    unsafe = replace(scaled, split_status="UNVERIFIED_SPLIT", split_ratio_on_trade_date=nan)
    after = session(2, [bar(i) for i in range(4)])
    levels = build_levels((before, unsafe, after), (10, 10, 10))
    local = {z.name for z in levels[1].by_bucket[3]}
    assert local == {"SESSION_VWAP", "ORB_5M_HIGH", "ORB_5M_LOW", "ORB_15M_HIGH", "ORB_15M_LOW"}
    assert not any(z.family in (VP, PD, GAP) or z.name in ("WEEK_AVWAP", "MONTH_AVWAP", "PRIOR_SESSION_AVWAP")
                   for z in levels[2].by_bucket[2])
    atr = compute_causal_atr14_common((before, unsafe, after), period=1)
    equal_numbers(atr, [None, None, None])


def test_wsd_and_atr_against_explicit_history(reference):
    ref = reference["history"]
    sessions = [session(i, [bar(k, o=o, c=c) for k, o, c in values], n=3)
                for i, values in enumerate(ref["history"])]
    frozen = deepcopy(sessions)
    actual = compute_causal_wsd(sessions)
    for result, expected in zip(actual, ref["wsd"], strict=True):
        equal_numbers(result[:3], expected, tol=1e-12)
        assert all(isnan(x) for x in result[3:])
    for day, k, H, expected in ref["horizon"]:
        equal_numbers((wsd_horizon_scale(actual[day], k, H),), (expected,), tol=1e-12)
    assert isnan(wsd_horizon_scale(actual[-1], 77, 1))
    assert isnan(wsd_horizon_scale((0.01, float("inf")), 0, 1))
    daily = [session(i, [bar(0, h=h, l=l, c=c)], n=1) for i, (h, l, c) in enumerate(ref["daily"])]
    atr = compute_causal_atr14_common(daily)
    equal_numbers(atr, ref["atr"], tol=1e-12)
    assert sessions == frozen


def test_gaussian_vp_volume_and_nodes(reference):
    spec = reference["profile"]
    rows = deepcopy(spec["rows"])
    profile = gaussian_volume_profile(rows, spec["width"])
    expected = spec["expected"]
    assert rows == spec["rows"]
    assert profile.volume == pytest.approx(expected["volume"], abs=1e-9)
    assert tuple(k for k, _ in profile.bins) == tuple(k for k, _ in expected["bins"])
    equal_numbers([v for _, v in profile.bins], [v for _, v in expected["bins"]])
    equal_numbers((profile.poc, profile.vah, profile.val), (expected["poc"], expected["vah"], expected["val"]))
    equal_numbers(profile.hvn, expected["hvn"])
    equal_numbers(profile.lvn, expected["lvn"])
    assert gaussian_volume_profile([], 1.0) is None
    point = gaussian_volume_profile(((100, 12, 0),), 1)
    assert point.bins == ((100, 12.0),) and point.hvn == point.lvn == ()
    edge = reference["edge_profile"]
    narrow = gaussian_volume_profile(edge["rows"], edge["width"])
    assert [(k, v) for k, v in narrow.bins] == [tuple(x) for x in edge["bins"]]
    tied = gaussian_volume_profile(((100.25, 5, 0), (101.25, 5, 0)), 1)
    assert (tied.poc, tied.val, tied.vah) == (100.5, 100.0, 102.0)


def test_five_family_book_and_causal_activation(reference):
    rows = reference["levels"]

    def build_session(i, name, **details):
        return session(i, [bar(k, o, h, l, c, v, vw, m2)
                           for k, (h, l, c, o, v, vw, m2) in enumerate(rows[name])], **details)

    seq = (build_session(0, "before", month_start=True),
           build_session(1, "prior", week_start=True), build_session(2, "today"))
    states = build_levels(seq, (nan, nan, 10))
    today = states[-1]
    assert today.by_bucket[0] == ()
    first = points(today, 1)
    assert {"ORB_5M_HIGH", "ORB_5M_LOW", "GAP_FILL", "GAP_EDGE"} <= first.keys()
    assert "ORB_15M_HIGH" not in first and "ORB_15M_HIGH" not in points(today, 2)
    active = points(today, 3)
    expected = rows["expected"]
    for name in ("SESSION_VWAP", "PRIOR_SESSION_AVWAP", "WEEK_AVWAP", "MONTH_AVWAP"):
        equal_numbers((active[name],), (expected[name][1],), tol=1e-12)
    equal_numbers((active["PDH"], active["PDL"]), expected["pdh_pdl"])
    equal_numbers((active["ORB_5M_HIGH"], active["ORB_5M_LOW"]), expected["orb5"])
    equal_numbers((active["ORB_15M_HIGH"], active["ORB_15M_LOW"]), expected["orb15"])
    equal_numbers((active["GAP_FILL"], active["GAP_EDGE"]), expected["gap"])
    assert "1D_POC" in active and "5D_POC" not in active
    incomplete = replace(seq[-1], bars=seq[-1].bars[:1] + seq[-1].bars[2:])
    with_hole = points(build_levels((*seq[:2], incomplete), (nan, nan, 10))[-1], 3)
    assert "ORB_5M_HIGH" in with_hole and "ORB_15M_HIGH" not in with_hole
    assert "SESSION_VWAP" not in with_hole and "WEEK_AVWAP" not in with_hole
    assert "PDH" in with_hole and with_hole["PDH"] == expected["pdh_pdl"][0]
    long = tuple(session(i, [bar(k, vw=100 + i / 10) for k in range(4)]) for i in range(21))
    end = points(build_levels(long, (nan,) * 21)[-1], 1)
    assert {"1D_POC", "5D_POC", "20D_POC"} <= end.keys()


def test_stop_first_and_wsd_costs(reference):
    zone = Zone(ORB, "range", 98, 99)
    for case in reference["outcomes"]["cases"]:
        origin = bar(1)
        candidate_bars = tuple(bar(k, o, h, l, c) for k, o, h, l, c in case["bars"])
        day = session(0, (bar(0), origin, *candidate_bars), n=4 if case["name"] == "early_end" else 5)
        hits = (Touch(1, 100, case["direction"], zone),)
        wsd = (.01, reference["outcomes"]["wsd_bucket"], *(.03 / sqrt(3),) * 3)
        outcome, = evaluate_events(day, hits, 3, wsd, 2 * sqrt(78) / .75)
        assert outcome.atr.is_ambiguous is case["expected"][-1], case["name"]
        equal_numbers((outcome.r_bounce_wsd, outcome.r_bounce_net_2bps, outcome.r_bounce_net_4bps,
                       outcome.atr.value), case["expected"][:-1], tol=1e-12)
        wsd_value, wsd_ambiguous = case["wsd_expected"]
        equal_numbers((outcome.wsd.value,), (wsd_value,))
        assert outcome.wsd.is_ambiguous is wsd_ambiguous, case["name"]
        if case["name"] == "wsd_ambiguous":
            assert outcome.wsd == BarrierOutcome(-1.0, True)
    seq = session(0, [bar(k) for k in range(9)], n=9)
    found = detect_touches(seq, booked(seq, [zone]), 3)
    assert [touch.bucket for touch in found] == reference["outcomes"]["disjoint_touch_buckets"]
    assert all(t.direction == 1 for t in found)
    inside = Zone(ORB, "already_inside", 99, 100)
    assert detect_touches(seq, booked(seq, [inside]), 3) == ()
    sparse = replace(seq, bars=seq.bars[:1] + seq.bars[2:])
    assert detect_touches(sparse, booked(sparse, [zone]), 3)[0].bucket == 3


def test_placebo_projections_independent_touches_and_date_pairs(reference):
    spec = reference["placebos"]
    target = session(21, [bar(k, o=100, l=99 if k != 2 else 94) for k in range(8)], n=8)
    draw = session(0, [bar(k, o=80, h=84, l=78, c=82) for k in range(8)], n=8)
    real_zone = [Zone(VP, str(i), v, v) for i, v in enumerate(spec["real_levels"])]
    prior_zone = [Zone(VP, str(i), v, v) for i, v in enumerate(spec["donor"])]
    real = booked(target, real_zone)
    donor = booked(draw, prior_zone)
    exact = build_placebo_levels(target, real, 6, MIRROR)
    cross = build_placebo_levels(target, real, 6, TRANSFER, donor=draw, donor_levels=donor, donor_atr=4)
    assert sorted(z.lower for z in exact.by_bucket[1]) == spec["mirror"]
    assert sorted(z.lower for z in cross.by_bucket[1]) == spec["transfer"]
    assert not exact.by_bucket[0] and not cross.by_bucket[0]
    extra = booked(target, [*real_zone, Zone(PD, "other", 103, 103)])
    all_excluded = build_placebo_levels(target, extra, 6, TRANSFER, donor=draw, donor_levels=donor,
                                       donor_atr=4, exclude_all_families=True)
    assert {z.lower for z in all_excluded.by_bucket[1]} == {109}
    with pytest.raises(ValueError, match="D-21"):
        build_placebo_levels(replace(target, market_index=20), replace(real, market_index=20), 6, TRANSFER,
                             donor=draw, donor_levels=donor, donor_atr=4)
    # Real and reflected levels touch on different bars. Matching uses the date.
    strip = session(21, [bar(k, h=100 if k != 1 else 104, l=96 if k == 2 else 99)
                         for k in range(8)], n=8)
    actual = booked(strip, [Zone(PD, "pdh", 103, 103)])
    reflected = build_placebo_levels(strip, actual, 6, MIRROR)
    assert [x.bucket for x in detect_touches(strip, actual, 3)] == [1]
    assert [x.bucket for x in detect_touches(strip, reflected, 3)] == [2]

    def observations(name):
        return tuple(Observation(date.fromisoformat(d), x if x is not None else nan) for d, x in spec[name])

    paired = paired_date_contrast(observations("real"), observations("control"))
    assert [[p.trade_date.isoformat(), p.delta] for p in paired] == spec["expected"]
    d = paired[0].trade_date
    assert paired_date_contrast([Observation(d, 1, 0)], [Observation(d, 2, 1)], by_time_block=True) == ()
    assert paired_date_contrast([Observation(d, 1e308)] * 2, [Observation(d, 1e308)])[0].delta == 0
    short_donor = replace(draw, expected_bars=3, bars=draw.bars[:3])
    dynamic = Zone(AVWAP, "session_vwap", 85, 85)
    early = booked(short_donor, [*prior_zone, dynamic])
    carried = build_placebo_levels(target, real, 6, TRANSFER, donor=short_donor, donor_levels=early, donor_atr=4)
    assert any(z.family == AVWAP for z in carried.by_bucket[2])
    assert not any(z.family == AVWAP for z in carried.by_bucket[3])
    assert {z.lower for z in carried.by_bucket[4]} == set(spec["transfer"])



def test_gap_edge_transfer_requires_verified_prior_and_donor_fill(reference):
    setup = reference["placebos"]["gap_transfer"]
    prior = session(20, [bar(0, c=setup["prior_close"])], n=1)
    today = session(21, [bar(0, o=setup["opening"])], n=4)
    donor = session(0, [bar(0, o=setup["donor_open"])], n=4)
    fill = setup["donor_fill"]
    opening = setup["donor_open"]
    source = [Zone(GAP, "GAP_FILL", fill, fill), Zone(GAP, "GAP_EDGE", opening, opening)]
    donor_levels = booked(donor, source)
    # Supply only the real gap edge. The recipient's prior close comes from its session.
    real = booked(today, [Zone(GAP, "GAP_EDGE", setup["opening"], setup["opening"])])

    def transfer(previous, *, actual=real, draw=donor_levels, recipient=today):
        return points(build_placebo_levels(
            recipient, actual, setup["atr"], TRANSFER, prior=previous,
            donor=donor, donor_levels=draw, donor_atr=setup["donor_atr"],
        ), 1)

    assert transfer(prior) == setup["expected"]
    for bad in (None, replace(prior, market_index=19), replace(prior, symbol="QQQ"),
                replace(prior, expected_bars=2), replace(prior, price_split_factor=2),
                replace(prior, split_status="UNVERIFIED_SPLIT")):
        assert "GAP_EDGE" not in transfer(bad)
    assert "GAP_EDGE" not in transfer(prior, recipient=replace(today, price_split_factor=2))
    assert "GAP_EDGE" not in transfer(prior, draw=booked(donor, source[1:]))
    edge = setup["expected"]["GAP_EDGE"]
    assert "GAP_EDGE" not in transfer(prior, actual=booked(today, [Zone(GAP, "near", edge, edge)]))


def test_vp_resets_grid_and_requires_common_price_units(reference):
    ref = reference["post_split_profile"]
    before = session(0, [bar(0, m2=0)], n=1)
    unsafe = replace(session(1, [bar(0)], n=1), split_status="UNVERIFIED_SPLIT")
    reopened = session(2, [bar(0, o=ref["open"], vw=ref["point"], m2=0)], n=1)
    day = session(3, [bar(0)], n=2)
    levels = build_levels((before, unsafe, reopened, day), (nan,) * 4)
    assert points(levels[-1], 1)["1D_POC"] == pytest.approx(ref["poc"], abs=1e-12)
    raw = replace(day, price_split_factor=4)
    with pytest.raises(ValueError, match="common price units"):
        build_levels((raw,), (nan,))
    with pytest.raises(ValueError, match="common price units"):
        compute_causal_atr14_common((raw,))


@pytest.fixture
def temp_pilot_catalog(tmp_path, monkeypatch):
    catalog = tmp_path / "pilot.duckdb"
    opening = 1610721000
    after_holiday = 1611066600  # 2021-01-19 09:30 ET.
    rows = [
        ("SPY", PILOT_START, opening, opening + 300, 0, 1.0, 1.0, "NO_SPLIT", opening, opening + 23400, False, 1),
        ("META", PILOT_START, opening, opening + 300, 0, 1.0, 1.0, "NO_SPLIT", opening, opening + 23400, False, 5),
        ("SPY", date(2021, 1, 19), after_holiday, after_holiday + 300, 0, 1.0, None, "UNVERIFIED_SPLIT",
         after_holiday, after_holiday + 23400, False, 5),
        ("WRONG_CLOSE", PILOT_START, opening, opening + 300, 0, 1.0, 1.0, "NO_SPLIT",
         opening, opening + 23400, True, 5),
        ("WRONG_MINUTES", PILOT_START, opening, opening + 300, 0, 1.0, 1.0, "NO_SPLIT",
         opening, opening + 23400, False, 6),
        ("AFTER_CLOSE", PILOT_START, opening, opening + 300, 0, 1.0, 1.0, "NO_SPLIT",
         opening, opening + 299, False, 5),
    ]
    with pit.duckdb.connect(str(catalog)) as connection:
        connection.execute("""
            CREATE TABLE rth_5m (
                symbol VARCHAR, trade_date DATE, time BIGINT, effective_at_utc_s BIGINT, bucket_id INTEGER,
                price_split_factor DOUBLE, split_ratio_on_trade_date DOUBLE, split_status VARCHAR,
                session_open_utc_s BIGINT, session_close_utc_s BIGINT, is_early_close BOOLEAN,
                n_source_minutes INTEGER, open DOUBLE DEFAULT 100, high DOUBLE DEFAULT 101,
                low DOUBLE DEFAULT 99, close DOUBLE DEFAULT 100, volume DOUBLE DEFAULT 100,
                vw DOUBLE DEFAULT 100, m2_within DOUBLE DEFAULT 0, pit_eligible BOOLEAN DEFAULT TRUE,
                is_quality_eligible BOOLEAN DEFAULT TRUE
            )
        """)
        connection.executemany("INSERT INTO rth_5m VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, "
                               "DEFAULT, DEFAULT, DEFAULT, DEFAULT, DEFAULT, DEFAULT, DEFAULT, DEFAULT, DEFAULT)", rows)
    monkeypatch.setattr(pit, "PILOT_CATALOG", catalog)
    return catalog


def test_pit_rejects_holdout_before_sql(monkeypatch, temp_pilot_catalog, tmp_path):
    def forbidden(*_, **__):
        pytest.fail("DuckDB connection attempted for a forbidden request")

    monkeypatch.setattr(pit.duckdb, "connect", forbidden)
    with pytest.raises(pit.HoldoutBarrierBreachError):
        load_rth_5m(temp_pilot_catalog, ["SPY"], end=pit.MAX_PIT_DATE + timedelta(days=1))
    with pytest.raises(pit.HoldoutBarrierBreachError):
        load_rth_5m(temp_pilot_catalog, ["SPY"], as_of_utc_s=pit.MAX_PIT_UTC_S + 1)
    with pytest.raises(ValueError, match="blind pilot"):
        load_rth_5m(temp_pilot_catalog, ["SPY"], start=PILOT_START - timedelta(days=1))
    with pytest.raises(ValueError, match="blind pilot"):
        load_rth_5m(temp_pilot_catalog, ["SPY"], as_of_utc_s=1610686799)
    with pytest.raises(ValueError, match="authorized exploratory flow catalog"):
        load_rth_5m(tmp_path / "other.duckdb", ["SPY"])


def test_pit_sql_pushdown_and_meta_quarantine(monkeypatch, temp_pilot_catalog):
    actual = pit.duckdb.connect
    seen = []

    class Capture:
        def __init__(self, path, **kwargs):
            assert kwargs["read_only"] is True and kwargs["config"]["enable_external_access"] == "false"
            self.connection = actual(path, **kwargs)

        def __enter__(self):
            return self

        def __exit__(self, *_):
            self.connection.close()

        def execute(self, sql, args):
            seen.append((sql, args))
            return self.connection.execute(sql, args)

    monkeypatch.setattr(pit.duckdb, "connect", Capture)
    result = load_rth_5m(temp_pilot_catalog, ["META", "SPY"], end=PILOT_START)
    assert result["META"] == () and len(result["SPY"]) == 1
    sql, args = seen[0]
    assert "trade_date <= ?" in sql and "effective_at_utc_s <= ?" in sql
    assert "trade_date <= DATE '2026-05-27'" in sql and "effective_at_utc_s <= 1779912000" in sql
    assert "effective_at_utc_s <= session_close_utc_s" in sql
    assert "pit_eligible = TRUE" in sql and "is_quality_eligible = TRUE" in sql
    assert "NOT (symbol = 'META' AND trade_date < DATE '2022-06-09')" in sql
    assert args == [PILOT_START, PILOT_START, pit.PILOT_LAST_CLOSE, "META", "SPY"]

    seq = load_rth_5m(temp_pilot_catalog, ["SPY"])["SPY"]
    assert seq[0].bars[0].n_source_minutes == 1
    assert seq[1].split_status == "UNVERIFIED_SPLIT" and isnan(seq[1].split_ratio_on_trade_date)
    assert isnan(compute_causal_atr14_common(seq, period=1)[-1])
    assert load_rth_5m(temp_pilot_catalog, ["AFTER_CLOSE"])["AFTER_CLOSE"] == ()
    for symbol in ("WRONG_CLOSE", "WRONG_MINUTES"):
        with pytest.raises(ValueError, match="invalid RTH bar coordinates"):
            load_rth_5m(temp_pilot_catalog, [symbol])


def test_pit_oos_calendar_and_meta_admission(temp_pilot_catalog):
    calendar = pit._nyse_calendar()
    assert {day: coords for day, coords in calendar.items() if day <= PILOT_END} == pit._nyse_calendar(PILOT_END)
    first = date(2022, 1, 14)
    oos = date(2022, 2, 16)
    assert calendar[first][0] == 252 and calendar[oos][0] == 274
    assert date(2025, 1, 9) not in calendar  # NYSE national day of mourning.
    assert calendar[date(2025, 11, 28)][3] == 42
    assert calendar[pit.MAX_PIT_DATE][0] - calendar[oos][0] + 1 == 1072
    assert calendar[pit.MAX_PIT_DATE][4] + 78 * BAR_S == pit.MAX_PIT_UTC_S

    symbols_dates = [("SPY", first), ("META", date(2022, 6, 8)), ("META", date(2022, 6, 9)),
                     ("SPY", pit.MAX_PIT_DATE)]
    rows = []
    for symbol, day in symbols_dates:
        _, _, _, expected, opening = calendar[day]
        close = opening + expected * BAR_S
        bucket = expected - 1 if day == pit.MAX_PIT_DATE else 0
        start = opening + bucket * BAR_S
        rows.append((symbol, day, start, start + BAR_S, bucket, opening, close))
    with pit.duckdb.connect(str(temp_pilot_catalog)) as connection:
        connection.executemany("""
            INSERT INTO rth_5m (
                symbol, trade_date, time, effective_at_utc_s, bucket_id,
                session_open_utc_s, session_close_utc_s, price_split_factor,
                split_ratio_on_trade_date, split_status, is_early_close, n_source_minutes
            ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1, 'NO_SPLIT', FALSE, 5)
        """, rows)
    loaded = load_rth_5m(temp_pilot_catalog, ["SPY", "META"], start=first, end=pit.MAX_PIT_DATE,
                         as_of_utc_s=pit.MAX_PIT_UTC_S)
    assert tuple(s.trade_date for s in loaded["META"]) == (date(2022, 6, 9),)
    assert tuple(s.trade_date for s in loaded["SPY"]) == (first, pit.MAX_PIT_DATE)
    assert loaded["SPY"][-1].bars[0].time + BAR_S == pit.MAX_PIT_UTC_S


@pytest.mark.parametrize("asof, count", [(1610686800, 0), (1610721299, 0), (1610721300, 1)])
def test_pilot_lower_time_boundaries(temp_pilot_catalog, asof, count):
    result = load_rth_5m(temp_pilot_catalog, ["SPY"], end=PILOT_START, as_of_utc_s=asof)["SPY"]
    assert sum(len(s.bars) for s in result) == count
    if count:
        assert result[0].bars[0].time + BAR_S == asof


def _all_books(seq):
    atr = compute_causal_atr14_common(seq)
    wsd = compute_causal_wsd(seq)
    levels = build_levels(seq, atr)
    return atr, wsd, levels


def _placebos(seq, levels, atr, i):
    by_ordinal = {s.market_index: j for j, s in enumerate(seq)}
    donor_i = by_ordinal.get(seq[i].market_index - 21)
    donor = (dict(donor=seq[donor_i], donor_levels=levels[donor_i], donor_atr=atr[donor_i])
             if donor_i is not None else {})
    prior = seq[i - 1] if i else None
    return (levels[i], build_placebo_levels(seq[i], levels[i], atr[i], MIRROR),
            build_placebo_levels(seq[i], levels[i], atr[i], TRANSFER, prior=prior, **donor))


def test_real_spy_prefix_is_bitwise_invariant():
    full = tuple(map(to_common_session, load_rth_5m(PILOT_CATALOG, ["SPY"])["SPY"]))
    assert len(full) == 252 and tuple(s.market_index for s in full) == tuple(range(252))
    _check_real_prefixes("SPY", full, ((0, 5), (20, 17), (35, 31), (65, 70), (101, 35), (160, 56), (251, 74)))


def _check_real_prefixes(symbol, full, cuts):
    atr, wsd, full_books = _all_books(full)
    for i, k in cuts:
        target = full[i]
        clock = next(b.time + BAR_S for b in target.bars if b.bucket_id == k)
        asof = load_rth_5m(PILOT_CATALOG, [symbol], end=target.trade_date, as_of_utc_s=clock)[symbol]
        truncated = tuple(map(to_common_session, asof))
        assert truncated[-1].complete == (target.complete and k == target.expected_bars - 1)
        assert truncated[-1].bars[-1].bucket_id == k
        short_atr, short_wsd, short_books = _all_books(truncated)
        same_bits(short_atr, atr[:i + 1])
        for partial, original in zip(short_wsd, wsd[:i + 1], strict=True):
            same_bits(partial, original)
        books_asof = _placebos(truncated, short_books, short_atr, i)
        books_full = _placebos(full, full_books, atr, i)
        for short, original in zip(books_asof, books_full, strict=True):
            a, b = short.by_bucket[:k + 2], original.by_bucket[:k + 2]
            assert a == b
            same_bits([edge for zones in a for z in zones for edge in (z.lower, z.upper)],
                      [edge for zones in b for z in zones for edge in (z.lower, z.upper)])
            detected = detect_touches(truncated[-1], short, 3)
            source = detect_touches(full[i], original, 3)
            assert detected == tuple(t for t in source if t.bucket <= k)
            left = evaluate_events(truncated[-1], detected, 3, short_wsd[-1], short_atr[-1])
            right = evaluate_events(full[i], source[:len(detected)], 3, wsd[i], atr[i])
            for touch, x, y in zip(detected, left, right, strict=True):
                lhs = (x.r_bounce_wsd, x.r_bounce_net_2bps, x.r_bounce_net_4bps, x.atr.value, x.wsd.value)
                if touch.bucket + 3 > k:
                    assert all(isnan(z) for z in lhs)
                else:
                    rhs = (y.r_bounce_wsd, y.r_bounce_net_2bps, y.r_bounce_net_4bps, y.atr.value, y.wsd.value)
                    same_bits(lhs, rhs)
                    assert (x.atr.is_ambiguous, x.wsd.is_ambiguous) == (y.atr.is_ambiguous, y.wsd.is_ambiguous)


def test_real_nvda_split_prefix_is_bitwise_invariant():
    raw = load_rth_5m(PILOT_CATALOG, ["NVDA"])["NVDA"]
    i = next(i for i, s in enumerate(raw) if s.trade_date == date(2021, 7, 20))
    assert raw[i].split_status == "SAFE_VERIFIED" and raw[i].split_ratio_on_trade_date == 4
    assert raw[i].price_split_factor == 4 * raw[i - 1].price_split_factor
    seq = tuple(map(to_common_session, raw))
    _check_real_prefixes("NVDA", seq, ((i - 1, 76), (i - 1, 77), (i, 0), (i, 10), (i + 1, 5)))


def test_real_spy_early_close_and_donor_rollover_are_bitwise_invariant():
    seq = tuple(map(to_common_session, load_rth_5m(PILOT_CATALOG, ["SPY"])["SPY"]))
    i = next(i for i, s in enumerate(seq) if s.trade_date == date(2021, 11, 26))
    early = seq[i]
    assert early.complete and len(early.bars) == early.expected_bars == 42
    rollover = next(j for j, s in enumerate(seq) if s.market_index == early.market_index + 21)
    _check_real_prefixes("SPY", seq, ((i, 40), (i, 41), (rollover, 40), (rollover, 43)))
    atr, _, levels = _all_books(seq)
    transferred = _placebos(seq, levels, atr, rollover)[2]
    assert any(z.family == ORB for zones in transferred.by_bucket[42:] for z in zones)
    assert all(z.family != AVWAP for zones in transferred.by_bucket[42:] for z in zones)
