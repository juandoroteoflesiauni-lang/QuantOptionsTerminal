"""Offline flow oracle: manually reconciled books, Decimal ledger, no service access."""
from decimal import Decimal as D
import json
from pathlib import Path
import sys


def premium(lots, reference, lot_size=100):
    return float(lots * D(reference) * lot_size)


# Each strike has an independently identified reference. No quote selection or
# exposure model is reproduced here: the tests provide the raw books separately.
def line(strike, atm, volume, oi, prices, exposure=(None,) * 5):
    return dict(kind="strike", strike=strike, isAtm=atm,
                callVolume=volume[0], putVolume=volume[1], callOi=oi[0], putOi=oi[1],
                callPremium=prices[0], putPremium=prices[1],
                callGex=exposure[0], putGex=exposure[1], gex=exposure[2],
                vex=exposure[3], cex=exposure[4])


def book(entries=(), lots=(None, None, None), oi=(None, None, None),
         gross=None, delta=None, direction="—", peaks=(None, None),
         maxima=(None,) * 6, partial=(), ratios=(None, None)):
    return dict(entries=entries, totalCallLots=lots[0], totalPutLots=lots[1], totalLots=lots[2],
                totalCallOi=oi[0], totalPutOi=oi[1], totalOi=oi[2],
                totalPremium=gross, netDeltaEqShares=delta, dominantDirection=direction,
                callSharePct=ratios[0], putCallRatio=ratios[1],
                peakVolumeStrike=peaks[0], peakOiStrike=peaks[1],
                max=dict(zip("volume oi premium gex vex cex".split(), maxima)),
                partial={name: name in partial for name in "volume oi premium delta".split()})


# All six marks: last, bid-ask mid, lone bid, last, lone ask, bid-ask mid.
gross = 100 * (3*D("6.25") + 7*D("1.2") + 10*D("2.45") + 2*D("3") + D(".625") + 8*D("6.5"))
shares = 100 * (3*D(".8") - 7*D(".2") + 10*D(".55") - 2*D(".45") + D(".2") - 8*D(".8"))
reference = {
    "full": book(
        entries=[
            line(95.25, True, (3, 7), (0, 11), (premium(3, "6.25"), premium(7, "1.2")),
                 (155, -475, -320, 17, -21)),
            dict(kind="spot", price=97.625),
            dict(kind="flip", price=100),
            line(100, False, (10, 2), (21, 4), (premium(10, "2.45"), premium(2, "3")),
                 (140, -72, 68, -19.5, 0)),
            line(104.75, False, (1, 8), (15, 28), (premium(1, ".625"), premium(8, "6.5"))),
        ],
        lots=(14, 17, 31), oi=(36, 43, 79), gross=float(gross), delta=float(shares),
        direction="Mayor volumen en Puts", ratios=(float(D(1400)/31), float(D(17)/14)),
        peaks=(100, 104.75), maxima=(10, 28, 5200, 320, 19.5, 21),
    ),
    "partial": book(
        entries=[
            dict(kind="flip", price=60),
            line(90, False, (5, None), (None, 7), (premium(5, "4.60", 10), None),
                 (0, None, None, None, -50)),
            line(110, True, (0, 2), (None, 0), (0, None)),
            dict(kind="spot", price=120),
        ],
        lots=(5, 2, 7), oi=(None, 7, 7), gross=230, delta=35,
        maxima=(5, 7, 230, None, None, 50), partial=("volume", "oi", "premium", "delta"),
    ),
    "tie": book(
        entries=[
            dict(kind="spot", price=85), dict(kind="flip", price=85),
            line(90, True, (23, 20), (1, 1), (23, 20)),
            line(100, False, (23, 20), (0, 2), (23, 20)),
        ],
        lots=(46, 40, 86), oi=(1, 3, 4), gross=86, delta=3,
        direction="Volumen equilibrado Calls / Puts", ratios=(float(D(2300)/43), float(D(20)/23)),
        maxima=(23, 2, 23, None, None, None),
    ),
    "zero": book(entries=[line(95, False, (0, 0), (0, 0), (0, 0), (0, 0, 0, 0, 0))],
                 lots=(0, 0, 0), oi=(0, 0, 0), gross=0, delta=0,
                 direction="Sin volumen reportado", maxima=(0, 0, 0, 0, 0, 0)),
    "invalidMultiplier": book(
        entries=[line(95, True, (4, 1), (2, 1), (None, None)), dict(kind="spot", price=100)],
        lots=(4, 1, 5), oi=(2, 1, 3), direction="Mayor volumen en Calls",
        peaks=(95, 95), maxima=(4, 2, None, None, None, None), ratios=(80, 0.25),
    ),
    "onlyPuts": book(
        entries=[dict(kind="spot", price=100), line(100, True, (0, 3), (2, 0), (0, 300)),
                 dict(kind="flip", price=102)],
        lots=(0, 3, 3), oi=(2, 0, 2), gross=300, delta=-150,
        direction="Mayor volumen en Puts", peaks=(100, 100),
        maxima=(3, 2, 300, None, None, None), ratios=(0, None),
    ),
    "missing": book(entries=[line(100, False, (None, None), (None, None), (None, None))]),
    "empty": book(),
}

output = (json.dumps(reference, indent=2, ensure_ascii=False, allow_nan=False) + "\n").encode("utf-8")
if "--stdout" in sys.argv:
    sys.stdout.buffer.write(output)
else:
    (Path(__file__).resolve().parents[1] / "fixtures" / "flow_distribution.json").write_bytes(output)
