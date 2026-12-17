"""Independent offline OPT-QUANT-5.1 oracle. All observations are synthetic."""
import argparse
import json
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal as D, localcontext
from pathlib import Path
from statistics import mean


def calendar():
    # NYSE Oct-Nov 2024. Fall DST and the shortened Friday after Thanksgiving.
    for day in (date(2024, 10, 1) + timedelta(days=i) for i in range(60)):
        if day.weekday() > 4 or day == date(2024, 11, 28):
            continue
        ny = timezone(timedelta(hours=-4 if day < date(2024, 11, 3) else -5))
        opening = datetime(day.year, day.month, day.day, 9, 30, tzinfo=ny)
        ending = opening.replace(hour=13 if day == date(2024, 11, 29) else 16, minute=0)
        yield dict(time=int(opening.timestamp()), closeUtcSec=int(ending.timestamp()))


def distribution(prices, h, strikes):
    # Enumerate historical endpoints using log price levels and rolling RMS.
    logs = [x.ln() for x in prices]
    squares = [(b-a)**2 for a, b in zip(logs, logs[1:])]
    sigma = (D(h) / 2500).sqrt()
    paths = []
    for end in range(22+h, len(logs)):
        start = end-h
        rms = mean(squares[start-22:start]).sqrt()
        shock = (logs[end]-logs[start]) / rms
        paths.append(prices[-1] * (shock / 50).exp())
    cdf = [0] + [sum(x <= k for x in paths) for k in strikes] + [len(paths)]
    return dict(h=h, sigma=float(sigma), paths=list(map(float, paths)),
                mass=[(b-a)/len(paths) for a, b in zip(cdf, cdf[1:])])


def reference():
    sessions = list(calendar())
    prices = [D(100) + D(i*i % 31 - i % 7)/10 for i in range(len(sessions))]
    strikes = [98, 100, 102, 104]
    return dict(sessions=sessions, prices=list(map(float, prices)), strikes=strikes,
                distributions=[distribution(prices, h, strikes) for h in (2, 5)])


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", type=Path, default=Path(__file__).resolve().parents[1]
                        / "fixtures/opt_quant51_reference.json")
    with localcontext() as ctx:
        ctx.prec = 60
        parser.parse_args().out.write_text(
            json.dumps(reference(), allow_nan=False, indent=2) + "\n",
            encoding="utf-8", newline="\n")
