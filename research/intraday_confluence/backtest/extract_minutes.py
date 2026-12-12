"""Stream observed minute bars to the offline TypeScript replay."""
from argparse import ArgumentParser
from datetime import date
from itertools import groupby
from pathlib import Path
import csv
import json
import sys

import duckdb

CUT_DATE = date(2026, 5, 27)
CUT_S = 1779912000
SYMBOLS = ("SPY", "QQQ")
COVERAGE = Path(__file__).resolve().parent / "reports/00_data_coverage.csv"

SQL = """
WITH source AS (
  SELECT ticker, ts_utc_s, ts_utc_s + 60 AS effective_at_utc_s, o, h, l, c, v, vw,
    CAST(timezone('America/New_York', to_timestamp(ts_utc_s)) AS DATE) AS trade_date
  FROM read_parquet(?)
  WHERE ticker IN ('SPY', 'QQQ') AND ts_utc_s <= 1779911940
)
SELECT trade_date, ticker, ts_utc_s, o, h, l, c, v, vw, effective_at_utc_s
FROM source
WHERE trade_date <= DATE '2026-05-27' AND effective_at_utc_s <= 1779912000
  AND trade_date BETWEEN ? AND ?
ORDER BY trade_date, ticker, ts_utc_s
"""

def iter_rows(cursor):
    while batch := cursor.fetchmany(10_000):
        yield from batch

def main():
    parser = ArgumentParser(description=__doc__)
    parser.add_argument("--data-root", type=Path, required=True)
    parser.add_argument("--from-date", type=date.fromisoformat, default=date(2021, 1, 15))
    parser.add_argument("--through-date", type=date.fromisoformat, default=CUT_DATE)
    args = parser.parse_args()
    if args.through_date > CUT_DATE or args.from_date > args.through_date:
        parser.error("interval must be chronological and within the research cutoff")
    with COVERAGE.open(encoding="utf-8", newline="") as stream:
        coverage = {(r["symbol"], r["trade_date"]): r["status"] for r in csv.DictReader(stream)}
    dataset = args.data_root / "raw/massive_1m"
    partitions = [str(dataset / ticker / f"{year}.parquet") for ticker in SYMBOLS
                  for year in range(args.from_date.year, args.through_date.year + 1)]
    with duckdb.connect() as con:
        cursor = con.execute(SQL, [partitions, args.from_date, args.through_date])
        for day, group in groupby(iter_rows(cursor), key=lambda r: r[0]):
            daily = {ticker: [] for ticker in SYMBOLS}
            for _, ticker, time, opened, high, low, close, volume, vw, available in group:
                if day > CUT_DATE or available > CUT_S:
                    raise RuntimeError("HoldoutBarrierBreachError")
                daily[ticker].append(dict(time=time, open=opened, high=high, low=low,
                                          close=close, volume=volume, vw=vw))
            key = day.isoformat()
            eligible = all(coverage.get((ticker, key)) == "COMPLETE_RTH" for ticker in SYMBOLS)
            sys.stdout.write(json.dumps(dict(trade_date=key, eligible=eligible, **daily),
                                        separators=(",", ":"), allow_nan=False) + "\n")

if __name__ == "__main__":
    main()
