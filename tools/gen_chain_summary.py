"""Manually reconciled option-chain fixtures. No UI, network or TypeScript imports."""
from decimal import Decimal as D
from pathlib import Path
import json
from math import erf, sqrt, log
import sys


def case(lots, turnover, oi, pain=None, *, volatility=None, partial=(), estimated=False):
    # Inputs here are reconciled totals, including manually audited side coverage.
    return dict(
        callLots=lots[0], putLots=lots[1], totalLots=lots[2],
        callSharePct=lots[3], putSharePct=lots[4],
        callTurnoverArsM=turnover[0], putTurnoverArsM=turnover[1],
        totalOi=oi, maxPainStrike=pain,
        maxPainDistPct=100 * (D(pain) / spot - 1) if pain is not None else None,
        volumePartial="vol" in partial, oiPartial="oi" in partial,
        turnoverEstimated=estimated, turnoverPartial="cash" in partial,
        atmIvPct=volatility, band1SigmaAbs=band if volatility else None,
        oneSigmaMoveAbs=band if volatility else None, oneSigmaMovePct=100 * band / spot if volatility else None,
    )


spot = D("103.75")
band = spot * D("0.24") * (D(45) / D(365)).sqrt()
# Settlement costs tabulated at 90, 100, 110, independently of the UI strike sweep.
payout = {90: 5*10 + 2*20, 100: 4*10 + 2*10, 110: 4*20 + 6*10}
pain_strike = min(payout, key=payout.get)
full_lots = (23, 27, 50, 46, 54)
million = D(10)**6
full_cash = ((D("19875.45") + 9*10*4 + 3*25*D("1.20")) / million,
             (2*25*D("1.70") + 20*25*D("3.10") + 5*25*12) / million)
empty = (None,) * 5
two = (2, 2, 4, 50, 50)
# Closed-form identity for one at-the-money, zero-carry European contract.
atm_theo = 100 * erf(.20 / (2 * sqrt(2)))
# Zero rates and dividends: integrate the lognormal first moment above 100.
width = .24 * sqrt(45 / 365)
z = log(1.0375) / width
call = (103.75 * (1+erf((z+width/2)/sqrt(2))) - 100 * (1+erf((z-width/2)/sqrt(2)))) / 2
answers = {
    "full": case(full_lots, full_cash, 23, pain_strike, volatility=24, estimated=True),
    "server": case(full_lots, full_cash, 23, 110, volatility=24, estimated=True),
    "absent": case((11, None, 11, None, None), (D("19875.45")/million, None), 4,
                   partial=("vol", "cash", "oi")),
    "crossed": case(two, (None, 50*D("1.70")/million), 4, 90,
                    partial=("cash",), estimated=True),
    "zero": case((0, 0, 0, None, None), (0, 0), 0),
    "unknown": case(empty, (None, None), None),
    "noMultiplier": case(two, (None, None), 4, 90),
    "missingOi": case(two, (0, 0), 2, partial=("oi",)),
    "ties": case((4, 4, 8, 50, 50), (0, 0), 8, 100),
    "european": {"callTheoreticalPrice": atm_theo, "putTheoreticalPrice": atm_theo},
    "book": {"callTradeLast": 4, "putTradeLast": None, "callMark": None, "putMark": D("3.1"),
             "callHoldings": -2, "putHoldings": 3,
             "callBidSize": 0, "callAskSize": 7, "callChangePct": 0, "putChangePct": -2.5,
             "callTheoreticalPrice": call, "putTheoreticalPrice": call - 3.75},
}
blob = (json.dumps(answers, default=float, allow_nan=False, indent=2) + "\n").encode()
if "--stdout" in sys.argv:
    sys.stdout.buffer.write(blob)
else:
    (Path(__file__).resolve().parents[1] / "fixtures" / "chain_summary.json").write_bytes(blob)
