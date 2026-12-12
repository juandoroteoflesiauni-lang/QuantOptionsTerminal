"""Independent browser ledger for Flujo using the existing offline option chains."""
from decimal import Decimal
import json
from pathlib import Path

FIXTURES = Path(__file__).resolve().parents[1] / "fixtures"
chains = json.loads((FIXTURES / "planning_browser.json").read_text(encoding="utf8"), parse_float=Decimal)
# Fixed per-side positions and activity are inputs, not inferred from the UI.
profiles = {
    "calls": [0, 49, 76, 112, 130, 289, 424, 650, 1440, 1220, 1950, 996, 874, 420, 656, 200, 20],
    "puts": [71, 130, 114, 160, 631, 700, 1430, 1290, 900, 606, 463, 200, 152, 96, 66, 31, 0],
    "callOi": [37, 88, 0, 792, 600, 1930, 1744, 3330, 6790, 4250, 8200, 3760, 8531, 1290, 2210, 951, 892],
    "putOi": [148, 781, 900, 1680, 2490, 3280, 9090, 7596, 3775, 6190, 4070, 2999, 1410, 977, 402, 256, 0],
}


def ledger(expiry, factor, invert):
    quotes = expiry["quotes"]
    assert {len(values) for values in profiles.values()} == {len(quotes)}
    rows = {"strikes": [q["strike"] for q in quotes]}
    for key, values in profiles.items():
        rows[key] = [v * factor for v in values]
    for side in ("call", "put"):
        # Option mids with two decimals. Each cent per share equals one unit
        # of the underlying currency for a 100-share contract.
        costs = [int(100 * q[side]["mid"]) for q in quotes]
        rows[side + "Premium"] = [lots * price for lots, price in zip(rows[side + "s"], costs)]
    # Explicit signed exposures published by a fixture service, independent of
    # the quote Greeks. Net values and summary totals use the ledger only.
    upside = [factor * n for n in [20, 53, 0, 89, 178, 1020, 1920, 2500, 9000, 6700, 12800, 4150, 4370, 1315, 815, 390, 86]]
    downside = [factor * n for n in [58, 92, 238, 340, 1650, 2500, 9900, 7200, 5100, 4400, 2780, 1010, 545, 260, 162, 114, 0]]
    rows["callGex"] = upside
    rows["putGex"] = [(-2 if invert else -1) * n for n in downside]
    rows["gex"] = [a+b for a, b in zip(upside, rows["putGex"])]
    rows["vex"] = [factor * n for n in [-20, -50, -154, -260, -525, -720, -1250, -915, 0, 1950, 670, 813, 700, 480, 160, 90, 30]]
    rows["cex"] = [factor * n for n in [0, 15, 84, 122, 152, 335, 480, 920, -1650, -480, -220, -160, -128, -80, -60, -12, -5]]
    summary = {
        "volume": sum(rows["calls"]) + sum(rows["puts"]),
        "oi": sum(rows["callOi"]) + sum(rows["putOi"]),
        "premium": sum(rows["callPremium"]) + sum(rows["putPremium"]),
        "gex": sum(rows["gex"]),
        "vex": sum(rows["vex"]),
        "cex": sum(rows["cex"]),
        "callWall": rows["strikes"][upside.index(max(upside))],
        "putWall": rows["strikes"][downside.index(max(downside))],
        "flip": (rows["strikes"][7] + rows["strikes"][8]) / 2,
        "pin": rows["strikes"][8],
        "aggression": -11 if invert else 17,
        # Independent signed balances at the money (buy minus sell).
        "atmCallNet": (72 - 85 if invert else 87 - 19) * factor,
        "atmPutNet": (63 - 30 if invert else 27 - 75) * factor,
    }
    return {"date": expiry["date"], **rows, "summary": summary}


result = {
    key: [ledger(expiry, multiplier * (term+1), bool(term)) for term, expiry in enumerate(chains[key]["expirations"])]
    for key, multiplier in [("ar", 3), ("us", 1)]
}
(FIXTURES / "flow_browser.json").write_bytes((json.dumps(result, allow_nan=False) + "\n").encode())
