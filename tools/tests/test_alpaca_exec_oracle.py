"""Check the independent reference against known financial identities."""

from collections import Counter
from copy import deepcopy
import importlib.util
import json
from pathlib import Path
from subprocess import run
import sys

import pytest

SCRIPT = Path(__file__).resolve().parents[1] / "gen_alpaca_exec_reference.py"
SPEC = importlib.util.spec_from_file_location("alpaca_exec_oracle", SCRIPT)
ORACLE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(ORACLE)
VECTORS = {(case["operation"], case["id"]): case for case in ORACLE.build_vectors()}


def value(operation, name):
    return VECTORS[operation, name]["expected"]


def test_fixture_is_canonical_and_checkable():
    rendered = ORACLE.render_fixture(ORACLE.build_vectors())
    assert rendered == ORACLE.render_fixture(ORACLE.build_vectors()) == ORACLE.FIXTURE.read_bytes()
    assert rendered.endswith(b"\n") and b"\r" not in rendered
    assert len(json.loads(rendered)) == len(VECTORS) >= 45
    result = run([sys.executable, str(SCRIPT), "--check"], capture_output=True, text=True, check=True)
    assert "byte-exact LF" in result.stdout


def test_iron_condor_payoff_matches_width_less_credit():
    payoff = value("risk", "gld-condor")["payoff"]
    assert payoff["maxLossMicros"] == "345000000"
    assert payoff["maxProfitMicros"] == "155000000"
    assert payoff["breakevens"] == [
        {"numeratorMicros": "188450000", "denominator": "1"},
        {"numeratorMicros": "206550000", "denominator": "1"},
    ]


def test_fractional_breakeven_and_unbounded_profit():
    payoff = value("risk", "non-integral-root")["payoff"]
    assert payoff["maxProfitMicros"] is None
    assert payoff["maxLossMicros"] == "100000000"
    assert payoff["breakevens"] == [{"numeratorMicros": "1816000000", "denominator": "3"}]


@pytest.mark.parametrize(("case", "reason"), [
    ("wing-legging", "NAKED_SHORT_OR_UNPROTECTED_WING"),
    ("opening-short-ratio", "NAKED_SHORT_OR_UNPROTECTED_WING"),
    ("unlimited-projected-call-tail", "NAKED_SHORT_OR_UNPROTECTED_WING"),
    ("crossing-zero", "CROSSING_ZERO_FORBIDDEN"),
    ("insufficient-bp", "INSUFFICIENT_BUYING_POWER"),
])
def test_risk_rejections(case, reason):
    assert value("risk", case) == {"ok": False, "reason": reason}


def test_order_price_and_qty_conventions():
    assert value("order", "nvda-credit")["order"]["limit_price"] == "-1.55"
    assert value("order", "wide-credit")["order"]["limit_price"] == "-12345678901234567890123456789.123456"
    assert value("order", "spy-debit")["order"]["limit_price"] == "0.39"
    assert value("order", "non-coprime") == {"reason": "NON_COPRIME_RATIO_QTY"}
    assert len(value("order", "max-id")["order"]["client_order_id"]) == 48
    assert [value("closeQty", f"{qty}/50") for qty in [1, 2, 3, 5]] == [
        {"ok": False, "reason": "CLOSE_50_PCT_REQUIRES_MIN_QTY_2"},
        {"ok": True, "qty": 1}, {"ok": True, "qty": 1}, {"ok": True, "qty": 2},
    ]


def test_valuation_preserves_half_micro_before_scaling_by_contracts():
    assert value("valuation", "odd-exact-pnl")["unrealizedPnlMid"] == "500"
    assert value("quotes", "zero-mid")["spreadPctOfMid"] is None


def test_quantity_conservation_and_deterministic_position_grouping():
    sample = deepcopy(VECTORS["group", "gld-spy-nvda-and-collateral"]["input"])
    before = deepcopy(sample)
    actual = ORACLE.grouping_reference(sample["positions"], sample["ledger"])
    assert sample == before
    grouped = Counter()
    for combo in actual["combos"]:
        for leg in combo["legs"]:
            grouped[leg["symbol"]] += combo["openQty"] * leg["ratioQty"] * (1 if leg["side"] == "buy" else -1)
    for position in actual["ungroupedOptions"]:
        grouped[position["symbol"]] += position["signedQty"]
    assert grouped == {p["symbol"]: p["signedQty"] for p in sample["positions"] if p["assetClass"] == "us_option"}
    assert actual["combos"] == value("group", "reversed-inventory")["combos"]
    assert {p["symbol"] for p in actual["collateral"]} == {"SGOV", "IEF", "SPY"}
    assert value("group", "ledger-first")["combos"][0]["source"] == "LEDGER"
    ids = {combo["strategyId"] for combo in actual["combos"]}
    assert len(ids) == len(actual["combos"])
    assert all(len("qot_PAPER_" + strategy + "_REDUCE_deadbeef") <= 48 for strategy in ids)
    adopted = value("group", "ledger-adopts-heuristic")["combos"]
    assert {item["source"] for item in adopted} == {"LEDGER", "HEURISTIC"}
    assert len({item["strategyId"] for item in adopted}) == 2
