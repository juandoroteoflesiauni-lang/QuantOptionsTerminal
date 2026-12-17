"""Independent Event Vol oracle: exact rational variance budgets, synthetic dates."""
import argparse
import json
from datetime import datetime
from decimal import Decimal, localcontext
from fractions import Fraction as Q
from pathlib import Path


def epoch(date):
    return int(datetime.fromisoformat(date + "T21:00:00+00:00").timestamp())


def build():
    cut, start, end = map(epoch, ["2025-01-10", "2025-01-17", "2025-01-24"])
    # Four NYSE closes after the Martin Luther King Jr. holiday.
    closes = [epoch(f"2025-01-{d}") for d in (21, 22, 23, 24)]
    results = []
    for far, rv in [(24, 12), (15, 12), (24, 200), (32, 0)]:
        # Accumulate the calendar and business day budgets one day at a time.
        calendar = sum(Q(far**2 - (30**2 if day <= 7 else 0), 3650000)
                       for day in range(1, 15))
        excess = calendar - sum(Q(rv**2, 2520000) for _ in closes)
        variance = max(Q(0), excess) if calendar >= 0 else None
        move = None if variance is None else 100*(Decimal(variance.numerator)/variance.denominator).sqrt()
        results.append(dict(far=far/100, rv=rv/100, delta=float(calendar),
                            residual=float(excess), variance=None if variance is None else float(variance),
                            move=None if move is None else float(move)))
    publications = [cut-600, cut-1, cut+1, cut+3600]
    prefixes = []
    for t in [cut-601, cut-600, cut-2, cut-1, cut, cut+1, cut+3599]:
        eligible = sorted(x for x in publications if x <= t)
        prefixes.append(dict(cut=t, latest=eligible[-1] if eligible else None))
    # Jan 15 to Jan 17 and Feb 7. Three weeks minus MLK Day.
    balance = Q(23*18**2 - 2*21**2, 3650000) - Q(14*18**2, 2520000)
    assert balance == 0
    return dict(balance=float(balance), cut=cut, start=start, end=end, sessions=len(closes), budgets=results,
                publications=publications, prefixes=prefixes)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", type=Path, default=Path(__file__).resolve().parents[1]
                        / "fixtures/opt_quant54_reference.json")
    with localcontext() as ctx:
        ctx.prec = 60
        parser.parse_args().out.write_text(json.dumps(build(), allow_nan=False, indent=2)+"\n",
                                          encoding="utf-8", newline="\n")
