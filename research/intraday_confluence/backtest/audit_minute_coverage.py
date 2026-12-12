from argparse import ArgumentParser
from collections import Counter
from datetime import date, timedelta
from pathlib import Path
import csv
import json
import sys

import duckdb
import polars as pl

parser = ArgumentParser(description="Audit the sealed-cutoff IQCE minute-bar input.")
parser.add_argument("--data-root", required=True, type=Path)
parser.add_argument("--out", required=True, type=Path)
args = parser.parse_args()
source_checkout = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(source_checkout / "research/avwap_oracle/src"))
from avwap_oracle.math_core.nyse_calendar import get_session_bounds

cutoff_date = date(2026, 5, 27)
cutoff_seconds = 1779912000
first_date = date(2021, 1, 15)
tickers = ("SPY", "QQQ")
root = args.data_root / "raw/massive_1m"
partitions = [str(root / ticker / f"{year}.parquet") for ticker in tickers for year in range(2021, 2027)
              if (root / ticker / f"{year}.parquet").is_file()]
sessions = []
day = first_date
while day <= cutoff_date:
    session = get_session_bounds(day)
    if session:
        sessions.append((day, session.ext_open_utc_s, session.rth_open_utc_s, session.rth_close_utc_s, session.ext_close_utc_s))
    day += timedelta(days=1)
calendar = pl.DataFrame(sessions, schema=["trade_date", "ext_open", "rth_open", "rth_close", "ext_close"], orient="row").to_arrow()
sql = """
WITH source AS (
  SELECT ticker, ts_utc_s, ts_utc_s + 60 AS effective_at_utc_s,
    CAST(timezone('America/New_York', to_timestamp(ts_utc_s)) AS DATE) AS trade_date,
    o, h, l, c, v, vw
  FROM read_parquet(?)
  WHERE ticker IN ('SPY', 'QQQ') AND ts_utc_s <= 1779911940
), pit AS (
  SELECT s.*, cal.ext_open, cal.rth_open, cal.rth_close, cal.ext_close,
    ts_utc_s % 60 = 0 AND isfinite(o) AND isfinite(h) AND isfinite(l)
      AND isfinite(c) AND isfinite(v) AND l > 0 AND v >= 0
      AND l <= least(o,c) AND h >= greatest(o,c) AND h >= l AS valid_ohlcv,
    ts_utc_s >= cal.rth_open AND ts_utc_s < cal.rth_close AS rth
  FROM source s JOIN calendar cal USING (trade_date)
  WHERE s.trade_date <= DATE '2026-05-27' AND effective_at_utc_s <= 1779912000
), per_minute AS (
  SELECT ticker, trade_date, ts_utc_s, rth, ext_open, rth_open, rth_close, ext_close,
    count(*) AS raw_rows, count(*) FILTER (WHERE NOT coalesce(valid_ohlcv, false)) AS invalid_ohlcv_rows,
    count(*) FILTER (WHERE NOT coalesce(isfinite(vw) AND vw > 0, false)) AS invalid_vw_rows,
    count(DISTINCT (o,h,l,c,v,vw)) AS distinct_values, bool_and(coalesce(valid_ohlcv,false)) AS usable,
    max(effective_at_utc_s) AS effective_at_utc_s
  FROM pit GROUP BY ALL
)
SELECT ticker, trade_date, sum(raw_rows), count(*) FILTER (WHERE ts_utc_s >= ext_open AND ts_utc_s < rth_open AND usable AND distinct_values = 1),
    count(*) FILTER (WHERE rth AND usable AND distinct_values = 1),
    count(*) FILTER (WHERE ts_utc_s >= rth_close AND ts_utc_s < ext_close AND usable AND distinct_values = 1),
    sum(raw_rows - 1), count(*) FILTER (WHERE distinct_values > 1),
    sum(invalid_ohlcv_rows), sum(invalid_vw_rows), max(effective_at_utc_s)
FROM per_minute GROUP BY ticker, trade_date ORDER BY ticker, trade_date
"""
with duckdb.connect() as con:
    con.register("calendar", calendar)
    source_rows = con.execute(sql, [partitions]).fetchall()
if any(row[1] > cutoff_date or row[-1] > cutoff_seconds for row in source_rows):
    raise RuntimeError("HoldoutBarrierBreachError")
index = {(row[0], row[1]): row[2:-1] for row in source_rows}
header = ("symbol","trade_date","expected_rth_minutes","raw_rows","usable_premarket_minutes",
          "usable_rth_minutes","usable_afterhours_minutes","duplicate_rows","conflicting_minutes",
          "invalid_ohlcv_rows","invalid_vw_rows","missing_rth_minutes","status")
output = []
summary = {}
for ticker in tickers:
    totals = Counter()
    for day, _, opened, closed, _ in sessions:
        expected = (closed - opened) // 60
        row = index.get((ticker, day), (0,) * 8)
        raw, pre, rth, post, dup, conflict, invalid, invalid_vw = row
        missing = expected - rth
        if missing < 0:
            raise ValueError("RTH observed exceeds verified calendar")
        status = ("NO_ROWS" if raw == 0 else "CONFLICTING_DUPLICATE" if conflict
                  else "INVALID_OHLCV" if invalid else "INCOMPLETE_RTH" if missing else "COMPLETE_RTH")
        output.append((ticker, day, expected, *row, missing, status))
        totals.update({"sessions":1, "raw_rows":raw, "premarket":pre, "rth":rth, "afterhours":post,
                       "duplicate_rows":dup, "conflicting_minutes":conflict, "invalid_ohlcv_rows":invalid,
                       "invalid_vw_rows":invalid_vw, "missing_rth_minutes":missing, status:1})
    summary[ticker] = dict(totals)

if not all(summary[t]["raw_rows"] > 0 for t in tickers):
    raise ValueError("Missing required history")
target = args.out
target.mkdir(parents=True, exist_ok=True)
with (target / "00_data_coverage.csv").open("w", encoding="utf-8", newline="") as stream:
    writer = csv.writer(stream, lineterminator="\n")
    writer.writerow(header)
    writer.writerows(output)
print(json.dumps({"totals":summary,"last_availability":max(row[-1] for row in source_rows),
                  "table_rows":len(output),"start":str(first_date),"end":str(cutoff_date)},sort_keys=True))
