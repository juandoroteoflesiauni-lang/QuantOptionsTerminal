"""Independent Decimal/Fraction reference for the Alpaca execution core."""

import argparse
from collections import Counter
from datetime import date
from decimal import Decimal, ROUND_CEILING, ROUND_FLOOR, ROUND_HALF_EVEN
from fractions import Fraction
from functools import reduce
from itertools import combinations
import json
from math import gcd
from pathlib import Path
import re

FIXTURE = Path(__file__).resolve().parents[1] / "fixtures/alpaca_exec_reference.json"
MICROS = 10**6
MAX_SAFE = 2**53 - 1


def decimal_value(raw):
    if re.fullmatch(r"[+-]?[0-9]+(?:\.[0-9]{1,6})?", raw):
        return Decimal(raw)
    return None


def wire(value, places=2):
    whole, _, digits = format(value.copy_abs(), "f").partition(".")
    return ("-" if value < 0 else "") + whole + "." + digits.rstrip("0").ljust(max(2, places), "0")


def micros(value):
    return str(int(Fraction(value) * MICROS))


def occ(root, kind, strike, ymd="261218"):
    return f"{root}{ymd}{kind}{int(Decimal(strike) * 1000):08d}"


def describe_occ(raw):
    suffix, root = raw[-15:], raw[:-15]
    if len(raw) == 21:
        root = root.rstrip(" ")
    if not re.fullmatch(r"[A-Z]{1,6}", root) or not re.fullmatch(r"[0-9]{6}[CP][0-9]{8}", suffix):
        return None
    try:
        expiry = date(2000 + int(suffix[:2]), int(suffix[2:4]), int(suffix[4:6]))
    except ValueError:
        return None
    return {
        "compactSymbol": root + suffix, "paddedSymbol": root.ljust(6) + suffix,
        "underlying": root, "expiration": expiry.isoformat(), "optionType": suffix[6],
        "strikeMicros": str(int(suffix[7:]) * 1000),
    }


def leg(symbol, side, ratio=1):
    return {"symbol": symbol, "side": side, "ratioQty": ratio}


def order_reference(order):
    legs = order["legs"]
    if not 2 <= len(legs) <= 4:
        return {"reason": "INVALID_LEG_COUNT"}
    if order["qty"] not in range(1, MAX_SAFE + 1):
        return {"reason": "INVALID_ORDER_QTY"}
    parsed = [describe_occ(item["symbol"]) for item in legs]
    if None in parsed:
        return {"reason": "INVALID_OCC_SYMBOL"}
    symbols = [item["compactSymbol"] for item in parsed]
    if len(set(symbols)) != len(symbols):
        return {"reason": "DUPLICATE_OCC_SYMBOL"}
    ratios = [item["ratioQty"] for item in legs]
    if any(qty not in range(1, MAX_SAFE + 1) for qty in ratios):
        return {"reason": "INVALID_RATIO_QTY"}
    if gcd(*ratios) != 1:
        return {"reason": "NON_COPRIME_RATIO_QTY"}
    when = "open" if order["action"] == "OPEN" else "close"
    if any(item["positionIntent"] != f'{item["side"]}_to_{when}' for item in legs):
        return {"reason": "INVALID_POSITION_INTENT"}
    kind = order["type"]
    if kind == "market" and order.get("emergencyMarketOverride") is not True:
        return {"reason": "MARKET_ORDER_REQUIRES_EMERGENCY_OVERRIDE"}
    if any(not isinstance(order.get(name), str) or not order[name] for name in ("strategyId", "nonce")):
        return {"reason": "INVALID_CLIENT_ORDER_ID"}
    order_id = "qot_{env}_{strategyId}_{action}_{nonce}".format(**order)
    identity = "{strategyId}_{action}_{nonce}".format(**order)
    delimiters = re.findall(r"(?=_(?:OPEN|CLOSE|REDUCE)_)", identity)
    if (not re.fullmatch(r"[A-Za-z0-9_-]{1,48}", order_id)
            or len(delimiters) != 1):
        return {"reason": "INVALID_CLIENT_ORDER_ID"}
    payload = {
        "order_class": "mleg", "type": kind, "time_in_force": "day",
        "qty": str(order["qty"]), "client_order_id": order_id,
        "legs": [
            {"symbol": symbol, "ratio_qty": str(qty), "side": item["side"],
             "position_intent": item["positionIntent"]}
            for symbol, qty, item in zip(symbols, ratios, legs, strict=True)
        ],
    }
    if kind == "limit":
        if order.get("priceType") not in ("CREDIT", "DEBIT"):
            return {"reason": "INVALID_PRICE_TYPE"}
        abs_price = decimal_value(order["limitPriceAbs"])
        if abs_price is None or abs_price <= 0:
            return {"reason": "INVALID_LIMIT_PRICE"}
        payload["limit_price"] = wire(abs_price if order["priceType"] == "DEBIT" else abs_price.copy_negate())
    return {"order": payload}


def quotes_reference(legs):
    invalid, bounds = [], []
    for index, item in enumerate(legs):
        bid, ask = item["bidMicros"], item["askMicros"]
        if bid is None or ask is None or int(bid) <= 0 or int(bid) > int(ask):
            invalid.append(index)
            continue
        bid, ask = Decimal(bid) / MICROS, Decimal(ask) / MICROS
        ratio = item["ratioQty"]
        bounds.append((bid * ratio, ask * ratio) if item["side"] == "sell"
                      else (-ask * ratio, -bid * ratio))
    if invalid:
        return {"ok": False, "reason": "MISSING_OR_CROSSED_OPRA_QUOTE", "invalidLegIndices": invalid}
    if not legs or any(item["ratioQty"] not in range(1, MAX_SAFE + 1) for item in legs):
        return {"ok": False, "reason": "INVALID_COMBO_LEGS"}
    return sum(x[0] for x in bounds), sum(x[1] for x in bounds)


def quote_output(legs):
    bounds = quotes_reference(legs)
    if isinstance(bounds, dict):
        return bounds
    natural, passive = bounds
    mid = (natural + passive) / 2
    price_type, bid, ask = None, None, None
    if passive > 0 and natural >= 0:
        price_type, bid, ask = "CREDIT", micros(natural), micros(passive)
    elif natural < 0 and passive <= 0:
        price_type, bid, ask = "DEBIT", micros(-passive), micros(-natural)
    return {
        "ok": True, "priceType": price_type, "naturalSigned": micros(natural),
        "passiveSigned": micros(passive), "midSigned": micros(round(mid, 6)),
        "comboBidAbs": bid, "comboMidAbs": micros(round(abs(mid), 6)) if price_type else None,
        "comboAskAbs": ask, "comboSpreadAbs": micros(passive - natural),
        "spreadPctOfMid": float(100 * (passive - natural) / abs(mid)) if mid else None,
    }


def close_reference(legs, entry_micros, qty):
    closing = [dict(item, side="sell" if item["side"] == "buy" else "buy") for item in legs]
    bounds = quotes_reference(closing)
    if isinstance(bounds, dict):
        return bounds
    if qty < 1:
        return {"ok": False, "reason": "INVALID_ORDER_QTY"}
    natural, passive = bounds
    mid = (natural + passive) / 2
    entry = None if entry_micros is None else Decimal(entry_micros) / MICROS
    return {
        "ok": True, "currentMidCloseDebit": micros(round(-mid, 6)),
        "currentNaturalCloseDebit": micros(-natural),
        "unrealizedPnlMid": micros((entry + mid) * (100 * qty)) if entry is not None else None,
        "unrealizedPnlNatural": micros((entry + natural) * (100 * qty)) if entry is not None else None,
        "creditCapturedPct": float(100 * (entry + mid) / entry) if entry is not None and entry > 0 else None,
    }


def rational_micros(value):
    value *= MICROS
    return {"numeratorMicros": str(value.numerator), "denominator": str(value.denominator)}


def expiration_reference(positions, entry_cash):
    """Integrate the slope of the option strip as strikes are crossed."""
    value, slope = Fraction(entry_cash), 0
    strike_changes = Counter()
    for item, contracts in positions:
        strike = Fraction(int(item["strikeMicros"]), MICROS)
        strike_changes[strike] += contracts
        if item["optionType"] == "P":
            value += contracts * strike
            slope -= contracts
    lo, profit, loss = Fraction(0), value, value
    breakevens, zero_intervals = set(), []
    for hi, change in sorted(strike_changes.items()):
        if hi > lo:
            if slope:
                root = lo - value / slope
                if lo <= root <= hi:
                    breakevens.add(root)
            elif not value:
                zero_intervals.append((lo, hi))
        value += slope * (hi - lo)
        profit, loss = max(profit, value), min(loss, value)
        slope += change
        lo = hi
    if slope:
        root = lo - value / slope
        if root >= lo:
            breakevens.add(root)
    elif not value:
        zero_intervals.append((lo, None))
    merged = []
    for start, end in zero_intervals:
        if merged and merged[-1][1] == start:
            merged[-1] = (merged[-1][0], end)
        else:
            merged.append((start, end))
    return {
        "maxLossMicros": None if slope < 0 else micros(max(0, -loss) * 100),
        "maxProfitMicros": None if slope > 0 else micros(max(0, profit) * 100),
        "breakevens": [
            rational_micros(root) for root in sorted(breakevens)
            if not any(a <= root and (b is None or root <= b) for a, b in merged)
        ],
        "zeroPayoffIntervals": [
            {"fromMicros": micros(a), "toMicros": None if b is None else micros(b)}
            for a, b in merged
        ],
    }


def risk_reference(order):
    if order["qty"] < 1:
        return {"ok": False, "reason": "INVALID_ORDER_QTY"}
    if not 2 <= len(order["legs"]) <= 4:
        return {"ok": False, "reason": "INVALID_LEG_COUNT"}
    opening = order["action"] == "OPEN"
    if not opening and not (order["strategyId"] or "").strip():
        return {"ok": False, "reason": "CLOSE_REQUIRES_STRATEGY_ID"}
    positions = Counter()
    for sym, qty in order["openPositionsBySymbol"]:
        positions[describe_occ(sym)["compactSymbol"]] += qty
    changes, legs, options = {}, [], []
    for item in order["legs"]:
        parsed = describe_occ(item["symbol"])
        if parsed is None:
            return {"ok": False, "reason": "INVALID_OCC_SYMBOL"}
        sym = parsed["compactSymbol"]
        if sym in changes:
            return {"ok": False, "reason": "DUPLICATE_OCC_SYMBOL"}
        if item["ratioQty"] < 1:
            return {"ok": False, "reason": "INVALID_RATIO_QTY"}
        if parsed["expiration"] < order["todayEt"]:
            return {"ok": False, "reason": "EXPIRED_OPTION_LEG"}
        delta = order["qty"] * item["ratioQty"] * (1 if item["side"] == "buy" else -1)
        held = positions[sym]
        if opening and held * delta < 0:
            return {"ok": False, "reason": "OPPOSITE_POSITION_EXISTS_USE_CLOSE"}
        if not opening and (held * delta >= 0 or abs(delta) > abs(held)):
            return {"ok": False, "reason": "CROSSING_ZERO_FORBIDDEN"}
        changes[sym] = delta
        legs.append(dict(item, symbol=sym, positionIntent=item["side"] + ("_to_open" if opening else "_to_close")))
        options.append((parsed, delta))
    if opening and len({(p["underlying"], p["expiration"]) for p, _ in options}) != 1:
        return {"ok": False, "reason": "MIXED_OPEN_UNDERLYING_OR_EXPIRATION"}

    def bucket(parsed):
        return parsed["underlying"], parsed["expiration"], parsed["optionType"]

    for group in {bucket(parsed) for parsed, _ in options}:
        if opening and sum(delta for parsed, delta in options if bucket(parsed) == group) < 0:
            return {"ok": False, "reason": "NAKED_SHORT_OR_UNPROTECTED_WING"}
        symbols = {sym for sym in positions.keys() | changes.keys() if bucket(describe_occ(sym)) == group}
        before = [positions[sym] for sym in symbols]
        after = [positions[sym] + changes.get(sym, 0) for sym in symbols]
        if sum(after) < 0 and (group[2] == "C" or sum(after) < sum(before)
                               or sum(max(0, n) for n in after) < sum(max(0, n) for n in before)):
            return {"ok": False, "reason": "NAKED_SHORT_OR_UNPROTECTED_WING"}

    payoff, risk_pct, warnings = None, None, []
    bp = Decimal(order["buyingPowerMicros"]) / MICROS
    equity = Decimal(order["equityMicros"]) / MICROS
    if opening:
        premium = Decimal(order["limitPriceAbsMicros"]) / MICROS
        entry = premium * order["qty"] * (1 if order["priceType"] == "CREDIT" else -1)
        payoff = expiration_reference(options, entry)
        if payoff["maxProfitMicros"] == "0":
            return {"ok": False, "reason": "NON_POSITIVE_MAX_PROFIT"}
        loss = Decimal(payoff["maxLossMicros"]) / MICROS
        if loss > bp:
            return {"ok": False, "reason": "INSUFFICIENT_BUYING_POWER"}
        risk_pct = 100 * loss / equity
        if risk_pct > Decimal(order["maxRiskPerTradePct"]):
            return {"ok": False, "reason": "MAX_RISK_PCT_EXCEEDED"}
        bp -= loss
    if equity > 0 and bp < equity / 10:
        warnings.append("LOW_BP_BUFFER_LT_10PCT")
    if risk_pct is not None and risk_pct > 2:
        warnings.append("RISK_ABOVE_2PCT_WARN")
    prices = order.get("comboPricing")
    if prices is not None:
        natural, passive = (Decimal(prices[key]) / MICROS for key in ("naturalSigned", "passiveSigned"))
        spread, mid = passive - natural, (natural + passive) / 2
        if spread > Decimal(".15") or spread > abs(mid) / 5:
            warnings.append("WIDE_COMBO_SPREAD_WARN")
    return {"ok": True, "resolvedLegs": legs, "payoff": payoff,
            "buyingPowerAfterMicros": micros(bp), "riskPctOfEquity": None if risk_pct is None else float(risk_pct),
            "warnings": warnings}


def position(root, kind, strike, qty, basis=None):
    return {"symbol": occ(root, kind, strike), "assetClass": "us_option",
            "signedQty": qty, "averageEntryPrice": basis}


def ledger(strategy_id, qty, legs, basis):
    return {"strategyId": strategy_id, "strategyType": "CUSTOM_DEFINED",
            "openQty": qty, "legs": legs, "entryNetPriceSigned": basis}


def grouping_reference(positions, strategies):
    """Enumerate candidate tuples from the inventory and consume complete combos."""
    collateral, inventory, specs, basis, pending = [], Counter(), {}, {}, []
    for item in positions:
        if not item["signedQty"]:
            continue
        if item["assetClass"] == "us_equity":
            collateral.append(item)
            continue
        parsed = describe_occ(item["symbol"])
        if parsed is None:
            pending.append(item)
            continue
        sym = parsed["compactSymbol"]
        inventory[sym] = item["signedQty"]
        specs[sym] = (parsed["underlying"], parsed["expiration"], parsed["optionType"], int(parsed["strikeMicros"]))
        basis[sym] = item["averageEntryPrice"]

    combos = []
    used_ids = {strategy["strategyId"] for strategy in strategies}

    def summarize(sym_legs, qty, classification, strategy=None):
        first = specs[sym_legs[0]["symbol"]]
        if strategy is None:
            key = "_".join("{side}-{symbol}".format(**item) for item in sym_legs).encode("ascii")
            fingerprint = reduce(lambda acc, byte: ((acc ^ byte) * 1099511628211) % (2**64),
                                 key, 14695981039346656037)
            identity = f"h-{fingerprint:016x}"
            while identity in used_ids:
                fingerprint = (fingerprint + 1) % (2**64)
                identity = f"h-{fingerprint:016x}"
            used_ids.add(identity)
            origin = "HEURISTIC"
            cost = None
            if all(basis[x["symbol"]] is not None for x in sym_legs):
                cash = sum(Decimal(basis[x["symbol"]]) * (1 if x["side"] == "sell" else -1) for x in sym_legs)
                cost = wire(cash)
        else:
            origin, identity, cost = "LEDGER", strategy["strategyId"], strategy["entryNetPriceSigned"]
        for item in sym_legs:
            quantity = qty * item["ratioQty"]
            inventory[item["symbol"]] -= quantity if item["side"] == "buy" else -quantity
        combos.append({"strategyId": identity, "source": origin, "strategyType": classification, "underlying": first[0],
                       "expiration": first[1], "openQty": qty, "legs": sym_legs, "entryNetPriceSigned": cost})

    for strategy in sorted(strategies, key=lambda x: x["strategyId"]):
        sym_legs = [dict(item, symbol=describe_occ(item["symbol"])["compactSymbol"]) for item in strategy["legs"]]
        size = strategy["openQty"]
        if size > 0 and all((inventory[x["symbol"]] if x["side"] == "buy" else -inventory[x["symbol"]])
                            >= size * x["ratioQty"] for x in sym_legs):
            summarize(sym_legs, size, strategy["strategyType"], strategy)

    for group in sorted({item[:2] for item in specs.values()}):
        scope = [sym for sym in inventory if specs[sym][:2] == group]
        verticals = []
        for first, second in combinations(scope, 2):
            if specs[first][2] != specs[second][2] or inventory[first] * inventory[second] >= 0:
                continue
            verticals.append((first, second) if inventory[first] > 0 else (second, first))
        strike = lambda sym: specs[sym][3]
        key = lambda pair: (strike(pair[1]), abs(strike(pair[1]) - strike(pair[0])), strike(pair[0]))
        puts = sorted((p for p in verticals if specs[p[0]][2] == "P"), key=key)
        calls = sorted((p for p in verticals if specs[p[0]][2] == "C"), key=key)
        for lp, sp in puts:
            for lc, sc in calls:
                if not strike(lp) < strike(sp) < strike(sc) < strike(lc):
                    continue
                qty = min(inventory[lp], -inventory[sp], inventory[lc], -inventory[sc])
                if qty > 0:
                    summarize([leg(lp, "buy"), leg(sp, "sell"), leg(sc, "sell"), leg(lc, "buy")],
                              qty, "IRON_CONDOR")
        for long, short in puts + calls:
            qty = min(inventory[long], -inventory[short])
            if qty > 0:
                classification = {
                    ("P", True): "BULL_PUT_CREDIT", ("P", False): "BEAR_PUT_DEBIT",
                    ("C", True): "BULL_CALL_DEBIT", ("C", False): "BEAR_CALL_CREDIT",
                }[(specs[long][2], strike(long) < strike(short))]
                summarize([leg(long, "buy"), leg(short, "sell")], qty, classification)
    for sym, qty in inventory.items():
        if qty:
            pending.append({"symbol": sym, "assetClass": "us_option", "signedQty": qty,
                            "averageEntryPrice": basis[sym]})
    pending = [dict(item, warning="NAKED_OR_UNGROUPED_LEG") for item in pending]
    return {"combos": combos, "collateral": sorted(collateral, key=lambda x: x["symbol"]),
            "ungroupedOptions": sorted(pending, key=lambda x: x["symbol"])}


def build_vectors():
    vectors = []

    def add(operation, name, input_data, expected):
        vectors.append({"operation": operation, "id": name, "input": input_data, "expected": expected})

    for raw in ["", "NaN", "1e3", "1.0000000", " -1.55", "2\n", ".1", "1.", "0", "-0",
                "114", "-1.550000", "+0.125500", "0001.000001", "9007199254740993.999999", "12345678901234567890123456789.123456"]:
        parsed = decimal_value(raw)
        add("decimal", repr(raw), {"raw": raw},
            {"micros": micros(parsed) if parsed is not None else None,
             "positive": micros(parsed) if parsed is not None and parsed > 0 else None,
             "formatted": wire(parsed) if parsed is not None else None})
    for raw, places in [("114", 0), ("-1.55", 4), ("0.1255", 6), ("0", 5)]:
        add("format", f"{raw}/{places}", {"micros": micros(Decimal(raw)), "minDecimals": places},
            wire(Decimal(raw), places))
    modes = {"NEAREST_HALF_EVEN": ROUND_HALF_EVEN, "FLOOR": ROUND_FLOOR, "CEIL": ROUND_CEILING}
    for amount, tick in [("1.245", ".01"), ("1.255", ".01"), ("-1.245", ".01"),
                         ("-1.255", ".01"), ("-.001", ".05"), ("1.25", ".05"), ("0.025", ".05")]:
        a, t = Decimal(amount), Decimal(tick)
        for mode, policy in modes.items():
            add("round", f"{amount}/{tick}/{mode}", {"micros": micros(a), "tickMicros": micros(t), "mode": mode},
                micros((a / t).to_integral_value(rounding=policy) * t))
    for ratios in [[], [1], [6, 9, 12], [2, 3], [4, 0], [1, -2], [MAX_SAFE + 1, 2]]:
        add("gcd", str(ratios), {"values": ratios},
            gcd(*ratios) if all(1 <= qty <= MAX_SAFE for qty in ratios) else 0)
    nvda = (leg(occ("NVDA", "P", 114), "sell"), leg(occ("NVDA", "P", 110), "buy"))
    spy = (leg(occ("SPY", "C", 605), "sell"), leg(occ("SPY", "C", 610), "buy"))
    gld = (leg(occ("GLD", "P", 185), "buy"), leg(occ("GLD", "P", 190), "sell"),
           leg(occ("GLD", "C", 205), "sell"), leg(occ("GLD", "C", 210), "buy"))
    for raw in [nvda[0]["symbol"], "NVDA  261218P00114000", "ABCDEF240229C99999999",
                "X     000229C00000000", "SPY250229C00605000", "SPY261231C00605000\n",
                "SPY  261218C00605000", "SPY   261218X00605000", "spy261218C00605000",
                "SPY260431C00605000", "ABCDEF 261218C00605000", "SPY261218C00605A00"]:
        add("occ", repr(raw), {"raw": raw}, describe_occ(raw))
    for qty, ratios in [(3, [2, 4]), (1, [1, 2]), (1, [0, 2]), (2**52, [2, 2]), (0, [2, 2]), (1, [])]:
        legs = [dict(item, ratioQty=r) for item, r in zip(nvda, ratios)]
        divisor = gcd(*ratios)
        expected = None
        if qty > 0 and ratios and all(r > 0 for r in ratios) and qty * divisor <= MAX_SAFE:
            expected = {"qty": qty * divisor, "legs": [dict(item, ratioQty=item["ratioQty"] // divisor) for item in legs]}
        add("normalize", f"{qty}/{ratios}", {"qty": qty, "legs": legs}, expected)

    def order(name, legs=nvda, resolved_legs=None, **overrides):
        request = {"env": "PAPER", "strategyId": "demo", "action": "OPEN", "nonce": "a-1",
                   "qty": 2, "type": "limit", "priceType": "CREDIT", "limitPriceAbs": "1.55",
                   "legs": resolved_legs if resolved_legs is not None else
                   [dict(item, positionIntent=item["side"] + "_to_open") for item in legs]}
        request.update(overrides)
        add("order", name, request, order_reference(request))

    order("nvda-credit")
    order("wide-credit", limitPriceAbs="12345678901234567890123456789.123456")
    order("gld-condor", gld, qty=1)
    order("spy-debit", spy, priceType="DEBIT", limitPriceAbs="0.39")
    order("duplicate-padded", (nvda[0], leg("NVDA  261218P00114000", "buy")))
    order("non-coprime", [dict(item, ratioQty=2) for item in nvda])
    order("coprime", [dict(nvda[0], ratioQty=2), nvda[1]])
    order("single-leg", nvda[:1])
    order("zero-order", qty=0)
    order("market-disabled", type="market")
    order("market-enabled", type="market", emergencyMarketOverride=True)
    order("bad-price", limitPriceAbs="-1.55")
    order("bad-price-type", priceType="INVALID")
    order("bad-symbol", (nvda[0], leg("NVDA", "buy")))
    order("bad-ratio", (dict(nvda[0], ratioQty=0), nvda[1]))
    order("bad-intent", action="REDUCE")
    order("long-id", strategyId="a" * 40)
    order("max-id", strategyId="a" * 29)
    order("unsafe-id", nonce="bad id")
    order("null-strategy-id", strategyId=None)
    order("numeric-nonce", nonce=23)
    order("text-nonce", nonce="23")
    order("ambiguous-id-nonce", strategyId="alpha", nonce="beta_CLOSE_xyz")
    closing_intents = [dict(item, positionIntent=item["side"] + "_to_close") for item in nvda]
    order("ambiguous-id-strategy", strategyId="alpha_OPEN_beta", action="CLOSE", nonce="xyz",
          resolved_legs=closing_intents)
    order("overlapping-action-delimiters", strategyId="alpha_OPEN")

    def bench_quotes(rows):
        return [{"side": side, "ratioQty": qty, "bidMicros": bid, "askMicros": ask}
                for side, qty, bid, ask in rows]

    credit = bench_quotes([("sell", 1, "1800000", "1850000"), ("buy", 1, "200000", "250000")])
    debit = bench_quotes([("buy", 2, "800000", "1000000"), ("sell", 1, "200000", "240000")])
    odd = bench_quotes([("sell", 1, "8", "9"), ("buy", 1, "3", "3")])
    missing = bench_quotes([("buy", 1, None, "3"), ("sell", 1, "3", None),
                            ("sell", 1, "0", "2"), ("sell", 1, "5", "4")])
    for name, quotes in [
        ("credit", credit), ("debit", debit), ("odd-mid", odd), ("multiple-invalid", missing),
        ("crosses-zero", bench_quotes([("buy", 1, "2", "8"), ("sell", 1, "5", "6")])),
        ("zero-mid", bench_quotes([("buy", 1, "2", "4"), ("sell", 1, "3", "3")])),
        ("zero-edge", bench_quotes([("buy", 1, "2", "3"), ("sell", 1, "3", "5")])),
        ("locked", bench_quotes([("buy", 1, "2", "2"), ("sell", 1, "3", "3")])),
        ("small-relative-spread", bench_quotes([("sell", 1, str(10**25), str(10**25 + 1)),
                                                ("buy", 1, "1", "1")])),
        ("empty", []), ("invalid-ratio", [dict(odd[0], ratioQty=0), odd[1]]),
    ]:
        add("quotes", name, {"legs": quotes}, quote_output(quotes))
    for name, quotes, entry, qty in [
        ("credit-pnl", credit, "1600000", 3), ("debit-pnl", debit, "-1300000", 2),
        ("unknown-entry", credit, None, 1), ("odd-exact-pnl", odd, "8", 2),
        ("no-quote", missing, "5", 1), ("invalid-qty", credit, "1500000", 0),
    ]:
        add("valuation", name, {"legs": quotes, "entryMicros": entry, "qty": qty},
            close_reference(quotes, entry, qty))

    for qty, percent in [(0, 100), (1, 100), (1, 50), (2, 50), (3, 50), (5, 50), (5, 100)]:
        error = ("CLOSE_50_PCT_REQUIRES_MIN_QTY_2" if percent == 50 and qty < 2
                 else "INVALID_ORDER_QTY" if qty < 1 else None)
        add("closeQty", f"{qty}/{percent}", {"qty": qty, "percent": percent},
            {"ok": False, "reason": error} if error else {"ok": True, "qty": qty if percent == 100 else qty // 2})

    def risk(name, legs=nvda, quote_endpoints=None, **overrides):
        inputs = {"action": "OPEN", "qty": 1, "strategyId": None, "priceType": "CREDIT",
                  "limitPriceAbsMicros": "1550000", "legs": legs, "todayEt": "2026-12-11",
                  "buyingPowerMicros": "8000000000", "equityMicros": "20000000000",
                  "maxRiskPerTradePct": "8", "openPositionsBySymbol": []}
        inputs.update(overrides)
        if quote_endpoints is not None:
            natural, passive = quote_endpoints
            inputs["comboPricing"] = {"naturalSigned": str(natural), "passiveSigned": str(passive)}
        add("risk", name, inputs, risk_reference(inputs))

    risk("nvda-bull-put")
    risk("spy-bear-call", spy, qty=2)
    risk("gld-condor", gld)
    risk("spy-bull-call-debit", [leg(spy[0]["symbol"], "buy"), leg(spy[1]["symbol"], "sell")],
         priceType="DEBIT", limitPriceAbsMicros="390000")
    risk("non-integral-root", [dict(spy[0], side="buy", ratioQty=3), spy[1]],
         priceType="DEBIT", limitPriceAbsMicros="1000000")
    risk("zero-payoff-interval", limitPriceAbsMicros="4000000")
    risk("flat-tail-break-evens", [leg(occ("SPY", "C", 605), "buy"), leg(occ("SPY", "C", 610), "sell"),
                                  leg(occ("SPY", "P", 605), "buy"), leg(occ("SPY", "P", 600), "sell")],
         priceType="DEBIT", limitPriceAbsMicros="5000000")
    risk("opening-short-ratio", [dict(spy[0], ratioQty=2), spy[1]])
    risk("opening-put-ratio", [dict(nvda[0], ratioQty=2), nvda[1]])
    risk("guaranteed-loss", spy, priceType="DEBIT")
    risk("expired", todayEt="2026-12-19")
    risk("same-day", todayEt="2026-12-18")
    risk("mixed-roots", (nvda[0], spy[1]))
    risk("mixed-expiry", (nvda[0], leg(occ("NVDA", "P", 110, "270115"), "buy")))
    risk("opposite-position", openPositionsBySymbol=[["NVDA  261218P00114000", 3]])
    risk("insufficient-bp", buyingPowerMicros="244999999")
    risk("excess-equity", maxRiskPerTradePct="1.224999")
    risk("limits-equal", buyingPowerMicros="245000000", maxRiskPerTradePct="1.225")
    risk("risk-bp-and-spread-warnings", qty=2, buyingPowerMicros="2000000000",
         quote_endpoints=(920000, 1080000))
    risk("warning-spread-percent", quote_endpoints=(425000, 575000))
    risk("warning-odd-spread", quote_endpoints=(925000, 1075001))
    risk("warning-zero-mid", quote_endpoints=(-5000, 5000))
    risk("warning-boundaries", equityMicros="12250000000", buyingPowerMicros="1470000000",
         quote_endpoints=(675000, 825000))
    closing_nvda = [leg(nvda[0]["symbol"], "buy"), leg(nvda[1]["symbol"], "sell")]
    open_nvda = [[nvda[0]["symbol"], -3], [nvda[1]["symbol"], 3]]
    risk("buy-and-sell-to-close", closing_nvda, action="CLOSE", qty=3, strategyId="nvda",
         openPositionsBySymbol=open_nvda)
    risk("close-without-usable-equity", closing_nvda, action="CLOSE", qty=3, strategyId="nvda",
         equityMicros="0", maxRiskPerTradePct="NaN", openPositionsBySymbol=open_nvda)
    risk("crossing-zero", closing_nvda, action="REDUCE", qty=4, strategyId="nvda", openPositionsBySymbol=open_nvda)
    risk("missing-strategy", closing_nvda, action="CLOSE", strategyId=" ", openPositionsBySymbol=open_nvda)
    risk("wing-legging", [closing_nvda[1], leg(occ("NVDA", "C", 120), "sell")],
         action="REDUCE", strategyId="nvda", openPositionsBySymbol=open_nvda + [[occ("NVDA", "C", 120), 1]])
    risk("unlimited-projected-call-tail", [closing_nvda[0], leg(spy[0]["symbol"], "buy")],
         action="REDUCE", strategyId="multiple", openPositionsBySymbol=[[nvda[0]["symbol"], -3], [spy[0]["symbol"], -3]])
    spy_put = occ("SPY", "P", 580)
    risk("reduce-finite-put-overhang", [closing_nvda[0], leg(spy_put, "buy")],
         action="REDUCE", strategyId="multiple", openPositionsBySymbol=[[nvda[0]["symbol"], -3], [spy_put, -3]])

    gld_positions = [position("GLD", "P", 185, 4, "0.65"), position("GLD", "P", 190, -3, "1.20"),
                     position("GLD", "C", 205, -2, "1.30"), position("GLD", "C", 210, 2, "0.50")]
    spy_positions = [position("SPY", "C", 605, -3, "2.00"), position("SPY", "C", 610, 4, "1.20")]
    nvda_positions = [position("NVDA", "P", 114, -3, "2.00"), position("NVDA", "P", 110, 3, "0.85")]
    collateral = [{"symbol": sym, "assetClass": "us_equity", "signedQty": qty, "averageEntryPrice": value}
                  for sym, qty, value in [("SGOV", "2.5", "100.50"), ("IEF", "-2", None), ("SPY", "10", "604.00")]]
    observed_id = grouping_reference(nvda_positions, [])["combos"][0]["strategyId"]
    for name, positions, strategies in [
        ("gld-spy-nvda-and-collateral", gld_positions + spy_positions + nvda_positions + collateral, []),
        ("reversed-inventory", list(reversed(gld_positions + spy_positions + nvda_positions)), []),
        ("ledger-first", nvda_positions, [ledger("nvda-1", 2, nvda, "1.15")]),
        ("ledger-adopts-heuristic", nvda_positions, [ledger(observed_id, 2, nvda, "1.15")]),
        ("ledger-padded", nvda_positions, [ledger("nvda-2", 2, [dict(nvda[0], symbol="NVDA  261218P00114000"), nvda[1]], None)]),
        ("insufficient-ledger", nvda_positions, [ledger("nvda-2", 4, nvda, "1.15")]),
        ("ledger-ratio", [dict(nvda_positions[0], signedQty=-4), nvda_positions[1]],
         [ledger("nvda-ratio", 2, [dict(nvda[0], ratioQty=2), nvda[1]], "2.50")]),
        ("debit-and-missing-basis", [position("QQQ", "C", 400, 2), position("QQQ", "C", 410, -2, "1.30"),
                                    position("IWM", "P", 190, 2, "2.50"), position("IWM", "P", 185, -1, "1.50")], []),
        ("invalid-option-visible", [{"symbol": "BAD", "assetClass": "us_option", "signedQty": -2, "averageEntryPrice": None}], []),
        ("empty", [], []),
    ]:
        add("group", name, {"positions": positions, "ledger": strategies}, grouping_reference(positions, strategies))
    return vectors


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    vectors = build_vectors()
    rendered = render_fixture(vectors)
    if args.check:
        if not FIXTURE.is_file() or FIXTURE.read_bytes() != rendered or b"\r" in rendered:
            parser.exit(1, "Fixture differs from the canonical LF reference.\n")
        print(f"Verified {FIXTURE.name} ({len(vectors)} vectors, byte-exact LF)")
    else:
        FIXTURE.write_bytes(rendered)
        print(f"Generated {FIXTURE.name} ({len(vectors)} vectors)")


def render_fixture(vectors):
    return (json.dumps(vectors, sort_keys=True, indent=2, allow_nan=False) + "\n").encode("ascii")


if __name__ == "__main__":
    main()
