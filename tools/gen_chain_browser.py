"""Independent offline ledger for the option-chain browser assertions."""
from decimal import Decimal as D
import json
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[1] / "fixtures"
markets = json.loads((ROOT / "planning_browser.json").read_text("utf8"), parse_float=D)
activity = json.loads((ROOT / "flow_browser.json").read_text("utf8"))


def expiry_reference(market, term, ledger):
    quotes, strikes = term["quotes"], ledger["strikes"]
    assert [q["strike"] for q in quotes] == strikes
    spot = market["spot"]
    atm = strikes.index(spot)
    quote = quotes[atm]
    calls, puts = ledger["calls"], ledger["puts"]
    total = sum(calls + puts)
    call_oi, put_oi = ledger["callOi"], ledger["putOi"]
    # Weighted median of strikes. The payout slope rises by call OI + put OI
    # at each crossing, starting at -sum(put OI).
    slope = -sum(put_oi)
    for strike, c, p in zip(strikes, call_oi, put_oi):
        slope += c + p
        if slope >= 0:
            assert slope > 0
            max_pain = strike
            break
    variance = market["iv"] ** 2 * spot ** 2 * term["days"] / 365
    bands = {}
    for label, n in (("±1σ", D(1)), ("±1,5σ", D("1.5")), ("±2σ", D(2))):
        bands[label] = [k for k in strikes if (k - spot)**2 <= variance * n**2]
    fields = {}
    for key, lots, oi in (("call", calls, call_oi), ("put", puts, put_oi)):
        price = quote[key]["mid"]
        turnover = sum(q[key]["mid"] * 100 * n for q, n in zip(quotes, lots))
        fields[key] = dict(
            sideLots=sum(lots), share=float(D(100) * sum(lots) / total),
            turnoverM=float(turnover / 1_000_000),
            lots=lots[atm], oi=oi[atm], turnover=float(D(100) * lots[atm] / oi[atm]),
            delta=float(quote[key]["delta"]), timeValue=float(price),
            timePct=float(100 * price / spot),
            symbol=market["symbol"] + term["date"].replace("-", "") + key[0].upper() + str(spot),
            # Limit prices on a 10-lot ticket. Multipliers are 100 for both fixtures.
            buyCents=int(quote[key]["ask"] * 100), sellCents=int(quote[key]["bid"] * 100),
            buyGrossCents=int(quote[key]["ask"] * 100_000),
        )
    return dict(date=term["date"], atm=spot, oi=sum(call_oi + put_oi), bands=bands,
                maxPain=max_pain, sigma=float(variance.sqrt()), iv=float(100 * market["iv"]),
                gamma=float(quote["gamma"]), vega=float(quote["vegaPer1Pct"]),
                **fields)


books = {
    key: [expiry_reference(markets[key], term, ledger)
          for term, ledger in zip(markets[key]["expirations"], activity[key], strict=True)]
    for key in ("ar", "us")
}
data = (json.dumps(books, ensure_ascii=False, indent=2, allow_nan=False) + "\n").encode("utf8")
if "--stdout" in sys.argv:
    sys.stdout.buffer.write(data)
else:
    (ROOT / "chain_browser.json").write_bytes(data)
