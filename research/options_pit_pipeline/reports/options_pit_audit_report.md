# Options PIT audit — Track 1

```json
{
  "phase": "EXPLORATORY",
  "owner_engine": "DR-1",
  "used_sealed_holdout": false,
  "is_holdout_consumed": false,
  "universe_selection_mode": "RETROSPECTIVE_QUOTA",
  "holdout_start": "2026-05-28",
  "holdout_end": "2026-11-24",
  "max_pit_date": "2026-05-27"
}
```

Data root: `C:\dev\QuantOptionsTerminal\research\avwap_oracle\data`

## Temporal policy and limitations

- EXPLORATORY / DR-1. No sealed holdout evaluation or registry write. Dates > 2026-05-27 excluded at the source boundary.
- NEXT_SESSION_OPEN uses the approved local NYSE 2020-2028 calendar. At the cutoff the EOD row remains, effective_trade_date=null, availability_status=NEXT_SESSION_BEYOND_PIT_CUTOFF.
- t_eod means the snapshot of source day t, including WHAM morning snapshots identified by wham_timing_bucket. It is not opening information. Complete daily high/low/close/volume are t_eod only.
- t_lag1 joins only effective_trade_date=t (the immediately preceding verified US session), without ASOF joins or forward fills. Missing GEX/WHAM sessions remain null.
- Cores/summaries updated_at_raw is an observed near-close timestamp, not evidence of historical receipt/publication. GEX uses the same-day Massive close. WHAM quoteDate is preserved in ET; nextSession.date never controls availability.
- ORATS spots are diagnostics/moneyness inputs only under orats_spot_. No ORATS price overwrites OHLCV. GEX massive_spot is a source diagnostic and may be unavailable.
- GEX quality-ineligible rows remain flagged in Parquet/base tables and are excluded from PIT views. Holdout and quality counts are separate, not additive across populations.
- Splits retain safe_to_apply and reconciliation diagnostics; no price adjustment is performed. Effective-date-only evidence does not establish historical announcement time. Historical adjustment factors are not applied.
- Float snapshots are quarantined at metadata level, pit_eligible=false, and never materialized. BYMA has no local coverage; no prices or history are fabricated.
- RETROSPECTIVE_QUOTA is not a PIT security master. Ticker reuse, survivorship and historical vendor revisions remain upstream limitations; this catalog provides causal alignment, not certification against those risks.
- Undefined source numbers remain undefined in tables. Only strict JSON reports serialize them as null, with null/nonfinite counts. Logical hashes distinguish null from NaN.
- Input SHA-256 seals original file bytes (including sealed dates without evaluating values); inventories inspect schema/date projections only. Report seal omits its own report_sha256 field; paths/timestamps of output runs are excluded.

## Seals

- input_snapshot_sha256: `698b5fff3625194b57fd40e368a7f1a7599e45fd387948e880ff3013b874a8c5`
- parquet_manifest_sha256: `8f05e9b3c1c2ed2b812bf2f6f1d906f3ca4a3cfaa42930217af780bae50a88f1`
- logical_data_sha256: `248a235a68eebb2a2b7d2c08ba386e25c95e116802989ff23afb0b1bd96aef2f`
- report_sha256: `9ad4746d4b0d589b591a2ee22de7d90a0f26f57e74ca54fd9911cd2c399a945e`

## Holdout and quality accounting

| Dataset | Read | Retained | Holdout excluded | Quality excluded from views |
|---|---:|---:|---:|---:|
| ohlcv | 73692 | 68022 | 5670 | 0 |
| splits | 133 | 132 | 1 | 3 |
| orats_cores | 73541 | 67874 | 5667 | 0 |
| orats_summaries | 73455 | 67788 | 5667 | 0 |
| orats_gex_opex | 3606 | 3330 | 276 | 47 |
| orats_wham | 1158 | 991 | 167 | 0 |

## Float quarantine

```json
{
  "file_present": true,
  "rows": 83,
  "non_pit_rows": 83,
  "availability_quality_counts": {
    "CURRENT_SNAPSHOT_ONLY": 83
  },
  "pit_eligible": false,
  "materialized": false,
  "reason": "FLOAT_CURRENT_SNAPSHOT_ONLY"
}
```

## ohlcv: full universe coverage

| Symbol | Rows | First source date | Last source date | Last effective date | Quality excluded | Cutoff-null effective |
|---|---:|---|---|---|---:|---:|
| AAPL | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| AMD | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| AMZN | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| ANET | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| APP | 1285 | 2021-04-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| ASML | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| ATVI | 690 | 2021-01-15 | 2023-10-12 | 2023-10-13 | 0 | 0 |
| AVGO | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| BABA | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| BMA | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| CERN | 351 | 2021-01-15 | 2022-06-07 | 2022-06-08 | 0 | 0 |
| CMG | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| COIN | 1286 | 2021-04-14 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| COST | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| CRWD | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| DDOG | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| DFS | 1089 | 2021-01-15 | 2025-05-16 | 2025-05-19 | 0 | 0 |
| DIA | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| FRC | 575 | 2021-01-15 | 2023-04-28 | 2023-05-01 | 0 | 0 |
| GGAL | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| GOOGL | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| HES | 1130 | 2021-01-15 | 2025-07-17 | 2025-07-18 | 0 | 0 |
| HOOD | 1212 | 2021-07-29 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| IWM | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| JPM | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| LLY | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| MELI | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| META | 1142 | 2021-06-30 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| MRO | 970 | 2021-01-15 | 2024-11-21 | 2024-11-22 | 0 | 0 |
| MSFT | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| MSTR | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| NFLX | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| NU | 1119 | 2021-12-09 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| NVDA | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| NVO | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| PAM | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| PANW | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| PBR | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| PLTR | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| PXD | 829 | 2021-01-15 | 2024-05-02 | 2024-05-03 | 0 | 0 |
| QQQ | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| SHOP | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| SIVB | 540 | 2021-01-15 | 2023-03-09 | 2023-03-10 | 0 | 0 |
| SNOW | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| SPLK | 796 | 2021-01-15 | 2024-03-15 | 2024-03-18 | 0 | 0 |
| SPY | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| TSLA | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| TSM | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| TWTR | 450 | 2021-01-15 | 2022-10-27 | 2022-10-28 | 0 | 0 |
| UBER | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| VIST | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| VMW | 718 | 2021-01-15 | 2023-11-21 | 2023-11-22 | 0 | 0 |
| VRT | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| XLF | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| XLK | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| YPF | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |

Final schema / null and nonfinite counts:

| Column | Type | Null | Nonfinite |
|---|---|---:|---:|
| symbol | String | 0 | 0 |
| trade_date | Date | 0 | 0 |
| bucket_id | Int32 | 0 | 0 |
| time | Int64 | 0 | 0 |
| open | Float64 | 0 | 0 |
| high | Float64 | 0 | 0 |
| low | Float64 | 0 | 0 |
| close | Float64 | 0 | 0 |
| volume | Float64 | 0 | 0 |
| mu | Float64 | 0 | 0 |
| M2_within | Float64 | 0 | 0 |
| bar_count | Int32 | 0 | 0 |
| source_trade_date | Date | 0 | 0 |
| available_trade_date | Date | 0 | 0 |
| effective_trade_date | Date | 45 | 0 |
| availability_status | String | 0 | 0 |
| availability_timing | String | 0 | 0 |
| source_dataset | String | 0 | 0 |
| pit_eligible | Boolean | 0 | 0 |
| is_quality_eligible | Boolean | 0 | 0 |
| source_observation_timing | String | 0 | 0 |

## splits: full universe coverage

| Symbol | Rows | First source date | Last source date | Last effective date | Quality excluded | Cutoff-null effective |
|---|---:|---|---|---|---:|---:|
| AAPL | 5 | 1987-06-16 | 2020-08-31 | 2020-08-31 | 0 | 0 |
| AMD | 12 | 1978-09-19 | 2000-08-22 | 2000-08-22 | 0 | 0 |
| AMZN | 4 | 1998-06-02 | 2022-06-06 | 2022-06-06 | 0 | 0 |
| ANET | 2 | 2021-11-18 | 2024-12-04 | 2024-12-04 | 0 | 0 |
| APP | 0 | — | — | — | 0 | 0 |
| ASML | 5 | 1997-05-12 | 2012-11-29 | 2012-11-29 | 0 | 0 |
| ATVI | 6 | 2001-11-21 | 2008-09-08 | 2008-09-08 | 0 | 0 |
| AVGO | 1 | 2024-07-15 | 2024-07-15 | 2024-07-15 | 0 | 0 |
| BABA | 1 | 2012-04-03 | 2012-04-03 | 2012-04-03 | 0 | 0 |
| BMA | 0 | — | — | — | 0 | 0 |
| CERN | 6 | 1992-05-12 | 2013-07-01 | 2013-07-01 | 0 | 0 |
| CMG | 1 | 2024-06-26 | 2024-06-26 | 2024-06-26 | 0 | 0 |
| COIN | 0 | — | — | — | 0 | 0 |
| COST | 6 | 1984-06-13 | 2000-01-14 | 2000-01-14 | 0 | 0 |
| CRWD | 0 | — | — | — | 0 | 0 |
| DDOG | 0 | — | — | — | 0 | 0 |
| DFS | 0 | — | — | — | 0 | 0 |
| DIA | 0 | — | — | — | 0 | 0 |
| FRC | 1 | 2005-03-16 | 2005-03-16 | 2005-03-16 | 0 | 0 |
| GGAL | 0 | — | — | — | 0 | 0 |
| GOOGL | 2 | 2014-04-03 | 2022-07-18 | 2022-07-18 | 0 | 0 |
| HES | 7 | 1975-06-05 | 2006-06-01 | 2006-06-01 | 0 | 0 |
| HOOD | 0 | — | — | — | 0 | 0 |
| IWM | 1 | 2005-06-09 | 2005-06-09 | 2005-06-09 | 0 | 0 |
| JPM | 4 | 1982-04-16 | 2000-06-12 | 2000-06-12 | 0 | 0 |
| LLY | 4 | 1986-01-30 | 1997-10-16 | 1997-10-16 | 0 | 0 |
| MELI | 0 | — | — | — | 0 | 0 |
| META | 0 | — | — | — | 0 | 0 |
| MRO | 7 | 1962-05-15 | 2011-07-01 | 2011-07-01 | 0 | 0 |
| MSFT | 9 | 1987-09-21 | 2003-02-18 | 2003-02-18 | 0 | 0 |
| MSTR | 3 | 2000-01-27 | 2024-08-08 | 2024-08-08 | 0 | 0 |
| NFLX | 3 | 2004-02-12 | 2025-11-17 | 2025-11-17 | 0 | 0 |
| NU | 0 | — | — | — | 0 | 0 |
| NVDA | 6 | 2000-06-27 | 2024-06-10 | 2024-06-10 | 0 | 0 |
| NVO | 5 | 1994-04-18 | 2023-09-20 | 2023-09-20 | 0 | 0 |
| PAM | 0 | — | — | — | 0 | 0 |
| PANW | 2 | 2022-09-14 | 2024-12-16 | 2024-12-16 | 0 | 0 |
| PBR | 2 | 2007-07-02 | 2008-05-08 | 2008-05-08 | 0 | 0 |
| PLTR | 0 | — | — | — | 0 | 0 |
| PXD | 1 | 1991-02-20 | 1991-02-20 | 1991-02-20 | 0 | 0 |
| QQQ | 1 | 2000-03-20 | 2000-03-20 | 2000-03-20 | 0 | 0 |
| SHOP | 1 | 2022-06-29 | 2022-06-29 | 2022-06-29 | 0 | 0 |
| SIVB | 8 | 1988-05-12 | 2000-05-16 | 2000-05-16 | 0 | 0 |
| SNOW | 0 | — | — | — | 0 | 0 |
| SPLK | 0 | — | — | — | 0 | 0 |
| SPY | 0 | — | — | — | 0 | 0 |
| TSLA | 2 | 2020-08-31 | 2022-08-25 | 2022-08-25 | 0 | 0 |
| TSM | 12 | 1998-08-26 | 2009-07-15 | 2009-07-15 | 2 | 0 |
| TWTR | 0 | — | — | — | 0 | 0 |
| UBER | 0 | — | — | — | 0 | 0 |
| VIST | 0 | — | — | — | 0 | 0 |
| VMW | 0 | — | — | — | 0 | 0 |
| VRT | 0 | — | — | — | 0 | 0 |
| XLF | 1 | 2016-09-19 | 2016-09-19 | 2016-09-19 | 1 | 0 |
| XLK | 1 | 2025-12-05 | 2025-12-05 | 2025-12-05 | 0 | 0 |
| YPF | 0 | — | — | — | 0 | 0 |

Final schema / null and nonfinite counts:

| Column | Type | Null | Nonfinite |
|---|---|---:|---:|
| symbol | String | 0 | 0 |
| trade_date | Date | 0 | 0 |
| status | String | 0 | 0 |
| safe_to_apply | Boolean | 0 | 0 |
| split_from_massive | Float64 | 0 | 76 |
| split_to_massive | Float64 | 0 | 76 |
| k_massive | Float64 | 0 | 76 |
| split_from_fmp | Float64 | 0 | 11 |
| split_to_fmp | Float64 | 0 | 11 |
| k_fmp | Float64 | 0 | 11 |
| k_canonical | Float64 | 0 | 3 |
| split_from_canonical | Float64 | 0 | 3 |
| split_to_canonical | Float64 | 0 | 3 |
| historical_adjustment_factor | Float64 | 0 | 76 |
| conflict_reason | String | 0 | 0 |
| source_trade_date | Date | 0 | 0 |
| available_trade_date | Date | 0 | 0 |
| effective_trade_date | Date | 0 | 0 |
| availability_status | String | 0 | 0 |
| availability_timing | String | 0 | 0 |
| source_dataset | String | 0 | 0 |
| pit_eligible | Boolean | 0 | 0 |
| is_quality_eligible | Boolean | 0 | 0 |
| source_observation_timing | String | 0 | 0 |

## orats_cores: full universe coverage

| Symbol | Rows | First source date | Last source date | Last effective date | Quality excluded | Cutoff-null effective |
|---|---:|---|---|---|---:|---:|
| AAPL | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| AMD | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| AMZN | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| ANET | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| APP | 1166 | 2021-10-04 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| ASML | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| ATVI | 691 | 2021-01-15 | 2023-10-13 | 2023-10-16 | 0 | 0 |
| AVGO | 1345 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| BABA | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| BMA | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| CERN | 352 | 2021-01-15 | 2022-06-08 | 2022-06-09 | 0 | 0 |
| CMG | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| COIN | 1276 | 2021-04-28 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| COST | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| CRWD | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| DDOG | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| DFS | 1090 | 2021-01-15 | 2025-05-19 | 2025-05-20 | 0 | 0 |
| DIA | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| FRC | 575 | 2021-01-15 | 2023-05-01 | 2023-05-02 | 0 | 0 |
| GGAL | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| GOOGL | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| HES | 1130 | 2021-01-15 | 2025-07-18 | 2025-07-21 | 0 | 0 |
| HOOD | 1200 | 2021-08-16 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| IWM | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| JPM | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| LLY | 1345 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| MELI | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| META | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| MRO | 971 | 2021-01-15 | 2024-11-22 | 2024-11-25 | 0 | 0 |
| MSFT | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| MSTR | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| NFLX | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| NU | 1111 | 2021-12-21 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| NVDA | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| NVO | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| PAM | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| PANW | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| PBR | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| PLTR | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| PXD | 830 | 2021-01-15 | 2024-05-03 | 2024-05-06 | 0 | 0 |
| QQQ | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| SHOP | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| SIVB | 541 | 2021-01-15 | 2023-03-10 | 2023-03-13 | 0 | 0 |
| SNOW | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| SPLK | 797 | 2021-01-15 | 2024-03-18 | 2024-03-19 | 0 | 0 |
| SPY | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| TSLA | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| TSM | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| TWTR | 451 | 2021-01-15 | 2022-10-28 | 2022-10-31 | 0 | 0 |
| UBER | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| VIST | 1136 | 2021-11-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| VMW | 719 | 2021-01-15 | 2023-11-22 | 2023-11-24 | 0 | 0 |
| VRT | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| XLF | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| XLK | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| YPF | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |

Final schema / null and nonfinite counts:

| Column | Type | Null | Nonfinite |
|---|---|---:|---:|
| symbol | String | 0 | 0 |
| trade_date | Date | 0 | 0 |
| imp_ern_mv_dec | Float64 | 0 | 0 |
| cores_implied_earnings_move_dec | Float64 | 0 | 0 |
| or_iv_xern_20d_dec | Float64 | 0 | 0 |
| iv_30d_dec | Float64 | 0 | 0 |
| ex_ern_iv_30d_dec | Float64 | 0 | 0 |
| or_hv_5d_dec | Float64 | 0 | 0 |
| or_hv_5d_raw | Float64 | 0 | 0 |
| abs_avg_ern_mv_dec | Float64 | 0 | 0 |
| abs_avg_ern_mv_raw | Float64 | 0 | 0 |
| iv_pctile_1m_pct | Float64 | 0 | 0 |
| iv_pctile_1y_pct | Float64 | 0 | 0 |
| contango | Float64 | 0 | 0 |
| slope | Float64 | 0 | 0 |
| c_oi | Int64 | 0 | 0 |
| p_oi | Int64 | 0 | 0 |
| total_oi | Int64 | 0 | 0 |
| c_volu | Int64 | 0 | 0 |
| p_volu | Int64 | 0 | 0 |
| days_to_next_ern | Int64 | 0 | 0 |
| next_ern | String | 0 | 0 |
| last_ern | String | 0 | 0 |
| updated_at_raw | String | 0 | 0 |
| orats_spot_px_atm_iv | Float64 | 0 | 0 |
| orats_spot_px_cls | Float64 | 0 | 0 |
| source_trade_date | Date | 0 | 0 |
| available_trade_date | Date | 0 | 0 |
| effective_trade_date | Date | 45 | 0 |
| availability_status | String | 0 | 0 |
| availability_timing | String | 0 | 0 |
| source_dataset | String | 0 | 0 |
| pit_eligible | Boolean | 0 | 0 |
| is_quality_eligible | Boolean | 0 | 0 |
| source_quote_ts_utc_s | Int64 | 0 | 0 |
| source_observation_timing | String | 0 | 0 |

## orats_summaries: full universe coverage

| Symbol | Rows | First source date | Last source date | Last effective date | Quality excluded | Cutoff-null effective |
|---|---:|---|---|---|---:|---:|
| AAPL | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| AMD | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| AMZN | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| ANET | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| APP | 1170 | 2021-09-28 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| ASML | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| ATVI | 691 | 2021-01-15 | 2023-10-13 | 2023-10-16 | 0 | 0 |
| AVGO | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| BABA | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| BMA | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| CERN | 353 | 2021-01-15 | 2022-06-09 | 2022-06-10 | 0 | 0 |
| CMG | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| COIN | 1280 | 2021-04-22 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| COST | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| CRWD | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| DDOG | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| DFS | 1090 | 2021-01-15 | 2025-05-19 | 2025-05-20 | 0 | 0 |
| DIA | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| FRC | 578 | 2021-01-15 | 2023-05-03 | 2023-05-04 | 0 | 0 |
| GGAL | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| GOOGL | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| HES | 1132 | 2021-01-15 | 2025-07-21 | 2025-07-22 | 0 | 0 |
| HOOD | 1204 | 2021-08-10 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| IWM | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| JPM | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| LLY | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| MELI | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| META | 1221 | 2021-07-16 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| MRO | 972 | 2021-01-15 | 2024-11-25 | 2024-11-26 | 0 | 0 |
| MSFT | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| MSTR | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| NFLX | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| NU | 1113 | 2021-12-17 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| NVDA | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| NVO | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| PAM | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| PANW | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| PBR | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| PLTR | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| PXD | 831 | 2021-01-15 | 2024-05-06 | 2024-05-07 | 0 | 0 |
| QQQ | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| SHOP | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| SIVB | 553 | 2021-01-15 | 2023-03-28 | 2023-03-29 | 0 | 0 |
| SNOW | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| SPLK | 797 | 2021-01-15 | 2024-03-18 | 2024-03-19 | 0 | 0 |
| SPY | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| TSLA | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| TSM | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| TWTR | 452 | 2021-01-15 | 2022-10-31 | 2022-11-01 | 0 | 0 |
| UBER | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| VIST | 1138 | 2021-11-11 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| VMW | 719 | 2021-01-15 | 2023-11-22 | 2023-11-24 | 0 | 0 |
| VRT | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| XLF | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| XLK | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |
| YPF | 1346 | 2021-01-15 | 2026-05-27 | 2026-05-27 | 0 | 1 |

Final schema / null and nonfinite counts:

| Column | Type | Null | Nonfinite |
|---|---|---:|---:|
| symbol | String | 0 | 0 |
| trade_date | Date | 0 | 0 |
| implied_earnings_move_dec | Float64 | 0 | 0 |
| implied_move_dec | Float64 | 0 | 0 |
| iv_30d_summary_dec | Float64 | 0 | 0 |
| ex_ern_iv_30d_summary_dec | Float64 | 0 | 0 |
| contango | Float64 | 0 | 0 |
| skewing | Float64 | 0 | 0 |
| r_slp_30 | Float64 | 0 | 0 |
| r_vol_30 | Float64 | 0 | 0 |
| risk_free_30 | Float64 | 0 | 0 |
| updated_at_raw | String | 0 | 0 |
| orats_spot_stock_price | Float64 | 0 | 0 |
| source_trade_date | Date | 0 | 0 |
| available_trade_date | Date | 0 | 0 |
| effective_trade_date | Date | 45 | 0 |
| availability_status | String | 0 | 0 |
| availability_timing | String | 0 | 0 |
| source_dataset | String | 0 | 0 |
| pit_eligible | Boolean | 0 | 0 |
| is_quality_eligible | Boolean | 0 | 0 |
| source_quote_ts_utc_s | Int64 | 0 | 0 |
| source_observation_timing | String | 0 | 0 |

## orats_gex_opex: full universe coverage

| Symbol | Rows | First source date | Last source date | Last effective date | Quality excluded | Cutoff-null effective |
|---|---:|---|---|---|---:|---:|
| AAPL | 64 | 2021-02-18 | 2026-05-14 | 2026-05-15 | 0 | 0 |
| AMD | 64 | 2021-02-18 | 2026-05-14 | 2026-05-15 | 0 | 0 |
| AMZN | 64 | 2021-02-18 | 2026-05-14 | 2026-05-15 | 0 | 0 |
| ANET | 64 | 2021-02-18 | 2026-05-14 | 2026-05-15 | 0 | 0 |
| APP | 64 | 2021-02-18 | 2026-05-14 | 2026-05-15 | 8 | 0 |
| ASML | 64 | 2021-02-18 | 2026-05-14 | 2026-05-15 | 0 | 0 |
| ATVI | 32 | 2021-02-18 | 2023-09-14 | 2023-09-15 | 0 | 0 |
| AVGO | 64 | 2021-02-18 | 2026-05-14 | 2026-05-15 | 0 | 0 |
| BABA | 64 | 2021-02-18 | 2026-05-14 | 2026-05-15 | 0 | 0 |
| BMA | 64 | 2021-02-18 | 2026-05-14 | 2026-05-15 | 0 | 0 |
| CERN | 16 | 2021-02-18 | 2022-05-19 | 2022-05-20 | 0 | 0 |
| CMG | 64 | 2021-02-18 | 2026-05-14 | 2026-05-15 | 0 | 0 |
| COIN | 64 | 2021-02-18 | 2026-05-14 | 2026-05-15 | 3 | 0 |
| COST | 64 | 2021-02-18 | 2026-05-14 | 2026-05-15 | 0 | 0 |
| CRWD | 64 | 2021-02-18 | 2026-05-14 | 2026-05-15 | 0 | 0 |
| DDOG | 64 | 2021-02-18 | 2026-05-14 | 2026-05-15 | 0 | 0 |
| DFS | 52 | 2021-02-18 | 2025-05-15 | 2025-05-16 | 0 | 0 |
| DIA | 64 | 2021-02-18 | 2026-05-14 | 2026-05-15 | 0 | 0 |
| FRC | 27 | 2021-02-18 | 2023-04-20 | 2023-04-21 | 0 | 0 |
| GGAL | 64 | 2021-02-18 | 2026-05-14 | 2026-05-15 | 0 | 0 |
| GOOGL | 64 | 2021-02-18 | 2026-05-14 | 2026-05-15 | 0 | 0 |
| HES | 54 | 2021-02-18 | 2025-07-17 | 2025-07-18 | 0 | 0 |
| HOOD | 64 | 2021-02-18 | 2026-05-14 | 2026-05-15 | 6 | 0 |
| IWM | 64 | 2021-02-18 | 2026-05-14 | 2026-05-15 | 0 | 0 |
| JPM | 64 | 2021-02-18 | 2026-05-14 | 2026-05-15 | 0 | 0 |
| LLY | 64 | 2021-02-18 | 2026-05-14 | 2026-05-15 | 0 | 0 |
| MELI | 64 | 2021-02-18 | 2026-05-14 | 2026-05-15 | 0 | 0 |
| META | 64 | 2021-02-18 | 2026-05-14 | 2026-05-15 | 9 | 0 |
| MRO | 46 | 2021-02-18 | 2024-11-14 | 2024-11-15 | 0 | 0 |
| MSFT | 64 | 2021-02-18 | 2026-05-14 | 2026-05-15 | 0 | 0 |
| MSTR | 64 | 2021-02-18 | 2026-05-14 | 2026-05-15 | 0 | 0 |
| NFLX | 64 | 2021-02-18 | 2026-05-14 | 2026-05-15 | 0 | 0 |
| NU | 64 | 2021-02-18 | 2026-05-14 | 2026-05-15 | 11 | 0 |
| NVDA | 64 | 2021-02-18 | 2026-05-14 | 2026-05-15 | 0 | 0 |
| NVO | 64 | 2021-02-18 | 2026-05-14 | 2026-05-15 | 0 | 0 |
| PAM | 64 | 2021-02-18 | 2026-05-14 | 2026-05-15 | 0 | 0 |
| PANW | 64 | 2021-02-18 | 2026-05-14 | 2026-05-15 | 0 | 0 |
| PBR | 64 | 2021-02-18 | 2026-05-14 | 2026-05-15 | 0 | 0 |
| PLTR | 64 | 2021-02-18 | 2026-05-14 | 2026-05-15 | 0 | 0 |
| PXD | 39 | 2021-02-18 | 2024-04-18 | 2024-04-19 | 0 | 0 |
| QQQ | 64 | 2021-02-18 | 2026-05-14 | 2026-05-15 | 0 | 0 |
| SHOP | 64 | 2021-02-18 | 2026-05-14 | 2026-05-15 | 0 | 0 |
| SIVB | 26 | 2021-02-18 | 2023-03-16 | 2023-03-17 | 1 | 0 |
| SNOW | 64 | 2021-02-18 | 2026-05-14 | 2026-05-15 | 0 | 0 |
| SPLK | 38 | 2021-02-18 | 2024-03-14 | 2024-03-15 | 0 | 0 |
| SPY | 129 | 2021-01-19 | 2026-05-18 | 2026-05-19 | 0 | 0 |
| TSLA | 64 | 2021-02-18 | 2026-05-14 | 2026-05-15 | 0 | 0 |
| TSM | 64 | 2021-02-18 | 2026-05-14 | 2026-05-15 | 0 | 0 |
| TWTR | 21 | 2021-02-18 | 2022-10-20 | 2022-10-21 | 0 | 0 |
| UBER | 64 | 2021-02-18 | 2026-05-14 | 2026-05-15 | 0 | 0 |
| VIST | 64 | 2021-02-18 | 2026-05-14 | 2026-05-15 | 9 | 0 |
| VMW | 34 | 2021-02-18 | 2023-11-16 | 2023-11-17 | 0 | 0 |
| VRT | 64 | 2021-02-18 | 2026-05-14 | 2026-05-15 | 0 | 0 |
| XLF | 64 | 2021-02-18 | 2026-05-14 | 2026-05-15 | 0 | 0 |
| XLK | 64 | 2021-02-18 | 2026-05-14 | 2026-05-15 | 0 | 0 |
| YPF | 64 | 2021-02-18 | 2026-05-14 | 2026-05-15 | 0 | 0 |

Final schema / null and nonfinite counts:

| Column | Type | Null | Nonfinite |
|---|---|---:|---:|
| symbol | String | 0 | 0 |
| trade_date | Date | 0 | 0 |
| sampling_mode | String | 0 | 0 |
| is_quad_witching | Boolean | 0 | 0 |
| massive_spot | Float64 | 0 | 30 |
| abs_gex_total | Float64 | 0 | 47 |
| abs_gex_raw_total | Float64 | 0 | 38 |
| net_gex_raw_gamma_oi | Float64 | 0 | 38 |
| expiring_gex_share | Float64 | 0 | 39 |
| nearest_expir_date | String | 0 | 0 |
| monthly_opex_expir_date | String | 0 | 0 |
| monthly_opex_gex_share | Float64 | 0 | 104 |
| call_wall_strike | Float64 | 0 | 39 |
| put_wall_strike | Float64 | 0 | 39 |
| zero_gamma_est | Float64 | 0 | 483 |
| zero_gamma_reason | String | 0 | 0 |
| total_call_oi | Int64 | 0 | 0 |
| total_put_oi | Int64 | 0 | 0 |
| total_call_vol | Int64 | 0 | 0 |
| total_put_vol | Int64 | 0 | 0 |
| strike_rows_processed | Int64 | 0 | 0 |
| contract_multiplier | Float64 | 0 | 0 |
| dealer_assumption | String | 0 | 0 |
| gex_unit_status | String | 0 | 0 |
| coverage_status | String | 0 | 0 |
| quality_reason | String | 0 | 0 |
| source_trade_date | Date | 0 | 0 |
| available_trade_date | Date | 0 | 0 |
| effective_trade_date | Date | 0 | 0 |
| availability_status | String | 0 | 0 |
| availability_timing | String | 0 | 0 |
| source_dataset | String | 0 | 0 |
| pit_eligible | Boolean | 0 | 0 |
| is_quality_eligible | Boolean | 0 | 0 |
| source_observation_timing | String | 0 | 0 |

## orats_wham: full universe coverage

| Symbol | Rows | First source date | Last source date | Last effective date | Quality excluded | Cutoff-null effective |
|---|---:|---|---|---|---:|---:|
| AAPL | 0 | — | — | — | 0 | 0 |
| AMD | 0 | — | — | — | 0 | 0 |
| AMZN | 0 | — | — | — | 0 | 0 |
| ANET | 0 | — | — | — | 0 | 0 |
| APP | 0 | — | — | — | 0 | 0 |
| ASML | 0 | — | — | — | 0 | 0 |
| ATVI | 0 | — | — | — | 0 | 0 |
| AVGO | 0 | — | — | — | 0 | 0 |
| BABA | 0 | — | — | — | 0 | 0 |
| BMA | 0 | — | — | — | 0 | 0 |
| CERN | 0 | — | — | — | 0 | 0 |
| CMG | 0 | — | — | — | 0 | 0 |
| COIN | 0 | — | — | — | 0 | 0 |
| COST | 0 | — | — | — | 0 | 0 |
| CRWD | 0 | — | — | — | 0 | 0 |
| DDOG | 0 | — | — | — | 0 | 0 |
| DFS | 0 | — | — | — | 0 | 0 |
| DIA | 0 | — | — | — | 0 | 0 |
| FRC | 0 | — | — | — | 0 | 0 |
| GGAL | 0 | — | — | — | 0 | 0 |
| GOOGL | 0 | — | — | — | 0 | 0 |
| HES | 0 | — | — | — | 0 | 0 |
| HOOD | 0 | — | — | — | 0 | 0 |
| IWM | 215 | 2024-04-24 | 2026-05-27 | 2026-05-21 | 0 | 1 |
| JPM | 0 | — | — | — | 0 | 0 |
| LLY | 0 | — | — | — | 0 | 0 |
| MELI | 0 | — | — | — | 0 | 0 |
| META | 0 | — | — | — | 0 | 0 |
| MRO | 0 | — | — | — | 0 | 0 |
| MSFT | 0 | — | — | — | 0 | 0 |
| MSTR | 0 | — | — | — | 0 | 0 |
| NFLX | 0 | — | — | — | 0 | 0 |
| NU | 0 | — | — | — | 0 | 0 |
| NVDA | 0 | — | — | — | 0 | 0 |
| NVO | 0 | — | — | — | 0 | 0 |
| PAM | 0 | — | — | — | 0 | 0 |
| PANW | 0 | — | — | — | 0 | 0 |
| PBR | 0 | — | — | — | 0 | 0 |
| PLTR | 0 | — | — | — | 0 | 0 |
| PXD | 0 | — | — | — | 0 | 0 |
| QQQ | 352 | 2023-01-04 | 2026-05-27 | 2026-05-21 | 0 | 1 |
| SHOP | 0 | — | — | — | 0 | 0 |
| SIVB | 0 | — | — | — | 0 | 0 |
| SNOW | 0 | — | — | — | 0 | 0 |
| SPLK | 0 | — | — | — | 0 | 0 |
| SPY | 424 | 2023-01-04 | 2026-05-27 | 2026-05-21 | 0 | 1 |
| TSLA | 0 | — | — | — | 0 | 0 |
| TSM | 0 | — | — | — | 0 | 0 |
| TWTR | 0 | — | — | — | 0 | 0 |
| UBER | 0 | — | — | — | 0 | 0 |
| VIST | 0 | — | — | — | 0 | 0 |
| VMW | 0 | — | — | — | 0 | 0 |
| VRT | 0 | — | — | — | 0 | 0 |
| XLF | 0 | — | — | — | 0 | 0 |
| XLK | 0 | — | — | — | 0 | 0 |
| YPF | 0 | — | — | — | 0 | 0 |

Final schema / null and nonfinite counts:

| Column | Type | Null | Nonfinite |
|---|---|---:|---:|
| symbol | String | 0 | 0 |
| trade_date | Date | 0 | 0 |
| wham_status | String | 0 | 0 |
| source_trade_date | Date | 0 | 0 |
| available_trade_date | Date | 0 | 0 |
| effective_trade_date | Date | 3 | 0 |
| availability_status | String | 0 | 0 |
| availability_timing | String | 0 | 0 |
| source_dataset | String | 0 | 0 |
| pit_eligible | Boolean | 0 | 0 |
| is_quality_eligible | Boolean | 0 | 0 |
| wham_quote_ts_et | Datetime(time_unit='us', time_zone='America/New_York') | 0 | 0 |
| wham_timing_bucket | String | 0 | 0 |
| hv_as_of | Date | 0 | 0 |
| contango10d | Float64 | 0 | 0 |
| macroShare10d | Float64 | 0 | 0 |
| orats_spot_wham | Float64 | 0 | 0 |
| impliedVsRealized_d5 | Float64 | 0 | 0 |
| impliedVsRealized_d10 | Float64 | 0 | 0 |
| exMacroCurveR2_line | Float64 | 0 | 0 |
| exMacroCurveR2_quadratic | Float64 | 0 | 0 |
| hv_d1 | Float64 | 0 | 0 |
| hv_d5 | Float64 | 0 | 0 |
| hv_d10 | Float64 | 0 | 0 |
| hv_d20 | Float64 | 0 | 0 |
| iv_d1 | Float64 | 0 | 0 |
| iv_d3 | Float64 | 0 | 0 |
| iv_d5 | Float64 | 0 | 0 |
| iv_d10 | Float64 | 0 | 0 |
| iv_d15 | Float64 | 0 | 0 |
| ivExMacro_d1 | Float64 | 0 | 0 |
| ivExMacro_d3 | Float64 | 0 | 0 |
| ivExMacro_d5 | Float64 | 0 | 0 |
| ivExMacro_d10 | Float64 | 0 | 0 |
| ivExMacro_d15 | Float64 | 0 | 0 |
| today_moveMultiple | Float64 | 0 | 0 |
| today_moveMultipleMedian | Float64 | 86 | 0 |
| today_restOfDayMovePct | Float64 | 0 | 0 |
| nextSession_impliedMovePct | Float64 | 0 | 0 |
| nextSession_moveMultiple | Float64 | 0 | 0 |
| nextSession_moveMultipleMedian | Float64 | 86 | 0 |
| wham_quality_reason | String | 0 | 0 |

## v_pit_spy_qqq_panel schema

| Column | DuckDB type |
|---|---|
| symbol | VARCHAR |
| trade_date | DATE |
| source_trade_date | DATE |
| available_trade_date | DATE |
| effective_trade_date | DATE |
| availability_timing | VARCHAR |
| availability_status | VARCHAR |
| source_dataset | VARCHAR |
| pit_eligible | BOOLEAN |
| time | BIGINT |
| open | DOUBLE |
| high_t_eod | DOUBLE |
| low_t_eod | DOUBLE |
| close_t_eod | DOUBLE |
| volume_t_eod | DOUBLE |
| orats_cores_trade_date_t_eod | DATE |
| orats_cores_imp_ern_mv_dec_t_eod | DOUBLE |
| orats_cores_cores_implied_earnings_move_dec_t_eod | DOUBLE |
| orats_cores_or_iv_xern_20d_dec_t_eod | DOUBLE |
| orats_cores_iv_30d_dec_t_eod | DOUBLE |
| orats_cores_ex_ern_iv_30d_dec_t_eod | DOUBLE |
| orats_cores_or_hv_5d_dec_t_eod | DOUBLE |
| orats_cores_or_hv_5d_raw_t_eod | DOUBLE |
| orats_cores_abs_avg_ern_mv_dec_t_eod | DOUBLE |
| orats_cores_abs_avg_ern_mv_raw_t_eod | DOUBLE |
| orats_cores_iv_pctile_1m_pct_t_eod | DOUBLE |
| orats_cores_iv_pctile_1y_pct_t_eod | DOUBLE |
| orats_cores_contango_t_eod | DOUBLE |
| orats_cores_slope_t_eod | DOUBLE |
| orats_cores_c_oi_t_eod | BIGINT |
| orats_cores_p_oi_t_eod | BIGINT |
| orats_cores_total_oi_t_eod | BIGINT |
| orats_cores_c_volu_t_eod | BIGINT |
| orats_cores_p_volu_t_eod | BIGINT |
| orats_cores_days_to_next_ern_t_eod | BIGINT |
| orats_cores_next_ern_t_eod | VARCHAR |
| orats_cores_last_ern_t_eod | VARCHAR |
| orats_cores_updated_at_raw_t_eod | VARCHAR |
| orats_cores_orats_spot_px_atm_iv_t_eod | DOUBLE |
| orats_cores_orats_spot_px_cls_t_eod | DOUBLE |
| orats_cores_source_trade_date_t_eod | DATE |
| orats_cores_available_trade_date_t_eod | DATE |
| orats_cores_effective_trade_date_t_eod | DATE |
| orats_cores_availability_status_t_eod | VARCHAR |
| orats_cores_availability_timing_t_eod | VARCHAR |
| orats_cores_source_dataset_t_eod | VARCHAR |
| orats_cores_pit_eligible_t_eod | BOOLEAN |
| orats_cores_is_quality_eligible_t_eod | BOOLEAN |
| orats_cores_source_quote_ts_utc_s_t_eod | BIGINT |
| orats_cores_source_observation_timing_t_eod | VARCHAR |
| orats_cores_trade_date_t_lag1 | DATE |
| orats_cores_imp_ern_mv_dec_t_lag1 | DOUBLE |
| orats_cores_cores_implied_earnings_move_dec_t_lag1 | DOUBLE |
| orats_cores_or_iv_xern_20d_dec_t_lag1 | DOUBLE |
| orats_cores_iv_30d_dec_t_lag1 | DOUBLE |
| orats_cores_ex_ern_iv_30d_dec_t_lag1 | DOUBLE |
| orats_cores_or_hv_5d_dec_t_lag1 | DOUBLE |
| orats_cores_or_hv_5d_raw_t_lag1 | DOUBLE |
| orats_cores_abs_avg_ern_mv_dec_t_lag1 | DOUBLE |
| orats_cores_abs_avg_ern_mv_raw_t_lag1 | DOUBLE |
| orats_cores_iv_pctile_1m_pct_t_lag1 | DOUBLE |
| orats_cores_iv_pctile_1y_pct_t_lag1 | DOUBLE |
| orats_cores_contango_t_lag1 | DOUBLE |
| orats_cores_slope_t_lag1 | DOUBLE |
| orats_cores_c_oi_t_lag1 | BIGINT |
| orats_cores_p_oi_t_lag1 | BIGINT |
| orats_cores_total_oi_t_lag1 | BIGINT |
| orats_cores_c_volu_t_lag1 | BIGINT |
| orats_cores_p_volu_t_lag1 | BIGINT |
| orats_cores_days_to_next_ern_t_lag1 | BIGINT |
| orats_cores_next_ern_t_lag1 | VARCHAR |
| orats_cores_last_ern_t_lag1 | VARCHAR |
| orats_cores_updated_at_raw_t_lag1 | VARCHAR |
| orats_cores_orats_spot_px_atm_iv_t_lag1 | DOUBLE |
| orats_cores_orats_spot_px_cls_t_lag1 | DOUBLE |
| orats_cores_source_trade_date_t_lag1 | DATE |
| orats_cores_available_trade_date_t_lag1 | DATE |
| orats_cores_effective_trade_date_t_lag1 | DATE |
| orats_cores_availability_status_t_lag1 | VARCHAR |
| orats_cores_availability_timing_t_lag1 | VARCHAR |
| orats_cores_source_dataset_t_lag1 | VARCHAR |
| orats_cores_pit_eligible_t_lag1 | BOOLEAN |
| orats_cores_is_quality_eligible_t_lag1 | BOOLEAN |
| orats_cores_source_quote_ts_utc_s_t_lag1 | BIGINT |
| orats_cores_source_observation_timing_t_lag1 | VARCHAR |
| orats_summaries_trade_date_t_eod | DATE |
| orats_summaries_implied_earnings_move_dec_t_eod | DOUBLE |
| orats_summaries_implied_move_dec_t_eod | DOUBLE |
| orats_summaries_iv_30d_summary_dec_t_eod | DOUBLE |
| orats_summaries_ex_ern_iv_30d_summary_dec_t_eod | DOUBLE |
| orats_summaries_contango_t_eod | DOUBLE |
| orats_summaries_skewing_t_eod | DOUBLE |
| orats_summaries_r_slp_30_t_eod | DOUBLE |
| orats_summaries_r_vol_30_t_eod | DOUBLE |
| orats_summaries_risk_free_30_t_eod | DOUBLE |
| orats_summaries_updated_at_raw_t_eod | VARCHAR |
| orats_summaries_orats_spot_stock_price_t_eod | DOUBLE |
| orats_summaries_source_trade_date_t_eod | DATE |
| orats_summaries_available_trade_date_t_eod | DATE |
| orats_summaries_effective_trade_date_t_eod | DATE |
| orats_summaries_availability_status_t_eod | VARCHAR |
| orats_summaries_availability_timing_t_eod | VARCHAR |
| orats_summaries_source_dataset_t_eod | VARCHAR |
| orats_summaries_pit_eligible_t_eod | BOOLEAN |
| orats_summaries_is_quality_eligible_t_eod | BOOLEAN |
| orats_summaries_source_quote_ts_utc_s_t_eod | BIGINT |
| orats_summaries_source_observation_timing_t_eod | VARCHAR |
| orats_summaries_trade_date_t_lag1 | DATE |
| orats_summaries_implied_earnings_move_dec_t_lag1 | DOUBLE |
| orats_summaries_implied_move_dec_t_lag1 | DOUBLE |
| orats_summaries_iv_30d_summary_dec_t_lag1 | DOUBLE |
| orats_summaries_ex_ern_iv_30d_summary_dec_t_lag1 | DOUBLE |
| orats_summaries_contango_t_lag1 | DOUBLE |
| orats_summaries_skewing_t_lag1 | DOUBLE |
| orats_summaries_r_slp_30_t_lag1 | DOUBLE |
| orats_summaries_r_vol_30_t_lag1 | DOUBLE |
| orats_summaries_risk_free_30_t_lag1 | DOUBLE |
| orats_summaries_updated_at_raw_t_lag1 | VARCHAR |
| orats_summaries_orats_spot_stock_price_t_lag1 | DOUBLE |
| orats_summaries_source_trade_date_t_lag1 | DATE |
| orats_summaries_available_trade_date_t_lag1 | DATE |
| orats_summaries_effective_trade_date_t_lag1 | DATE |
| orats_summaries_availability_status_t_lag1 | VARCHAR |
| orats_summaries_availability_timing_t_lag1 | VARCHAR |
| orats_summaries_source_dataset_t_lag1 | VARCHAR |
| orats_summaries_pit_eligible_t_lag1 | BOOLEAN |
| orats_summaries_is_quality_eligible_t_lag1 | BOOLEAN |
| orats_summaries_source_quote_ts_utc_s_t_lag1 | BIGINT |
| orats_summaries_source_observation_timing_t_lag1 | VARCHAR |
| orats_gex_opex_trade_date_t_eod | DATE |
| orats_gex_opex_sampling_mode_t_eod | VARCHAR |
| orats_gex_opex_is_quad_witching_t_eod | BOOLEAN |
| orats_gex_opex_massive_spot_t_eod | DOUBLE |
| orats_gex_opex_abs_gex_total_t_eod | DOUBLE |
| orats_gex_opex_abs_gex_raw_total_t_eod | DOUBLE |
| orats_gex_opex_net_gex_raw_gamma_oi_t_eod | DOUBLE |
| orats_gex_opex_expiring_gex_share_t_eod | DOUBLE |
| orats_gex_opex_nearest_expir_date_t_eod | VARCHAR |
| orats_gex_opex_monthly_opex_expir_date_t_eod | VARCHAR |
| orats_gex_opex_monthly_opex_gex_share_t_eod | DOUBLE |
| orats_gex_opex_call_wall_strike_t_eod | DOUBLE |
| orats_gex_opex_put_wall_strike_t_eod | DOUBLE |
| orats_gex_opex_zero_gamma_est_t_eod | DOUBLE |
| orats_gex_opex_zero_gamma_reason_t_eod | VARCHAR |
| orats_gex_opex_total_call_oi_t_eod | BIGINT |
| orats_gex_opex_total_put_oi_t_eod | BIGINT |
| orats_gex_opex_total_call_vol_t_eod | BIGINT |
| orats_gex_opex_total_put_vol_t_eod | BIGINT |
| orats_gex_opex_strike_rows_processed_t_eod | BIGINT |
| orats_gex_opex_contract_multiplier_t_eod | DOUBLE |
| orats_gex_opex_dealer_assumption_t_eod | VARCHAR |
| orats_gex_opex_gex_unit_status_t_eod | VARCHAR |
| orats_gex_opex_coverage_status_t_eod | VARCHAR |
| orats_gex_opex_quality_reason_t_eod | VARCHAR |
| orats_gex_opex_source_trade_date_t_eod | DATE |
| orats_gex_opex_available_trade_date_t_eod | DATE |
| orats_gex_opex_effective_trade_date_t_eod | DATE |
| orats_gex_opex_availability_status_t_eod | VARCHAR |
| orats_gex_opex_availability_timing_t_eod | VARCHAR |
| orats_gex_opex_source_dataset_t_eod | VARCHAR |
| orats_gex_opex_pit_eligible_t_eod | BOOLEAN |
| orats_gex_opex_is_quality_eligible_t_eod | BOOLEAN |
| orats_gex_opex_source_observation_timing_t_eod | VARCHAR |
| orats_gex_opex_trade_date_t_lag1 | DATE |
| orats_gex_opex_sampling_mode_t_lag1 | VARCHAR |
| orats_gex_opex_is_quad_witching_t_lag1 | BOOLEAN |
| orats_gex_opex_massive_spot_t_lag1 | DOUBLE |
| orats_gex_opex_abs_gex_total_t_lag1 | DOUBLE |
| orats_gex_opex_abs_gex_raw_total_t_lag1 | DOUBLE |
| orats_gex_opex_net_gex_raw_gamma_oi_t_lag1 | DOUBLE |
| orats_gex_opex_expiring_gex_share_t_lag1 | DOUBLE |
| orats_gex_opex_nearest_expir_date_t_lag1 | VARCHAR |
| orats_gex_opex_monthly_opex_expir_date_t_lag1 | VARCHAR |
| orats_gex_opex_monthly_opex_gex_share_t_lag1 | DOUBLE |
| orats_gex_opex_call_wall_strike_t_lag1 | DOUBLE |
| orats_gex_opex_put_wall_strike_t_lag1 | DOUBLE |
| orats_gex_opex_zero_gamma_est_t_lag1 | DOUBLE |
| orats_gex_opex_zero_gamma_reason_t_lag1 | VARCHAR |
| orats_gex_opex_total_call_oi_t_lag1 | BIGINT |
| orats_gex_opex_total_put_oi_t_lag1 | BIGINT |
| orats_gex_opex_total_call_vol_t_lag1 | BIGINT |
| orats_gex_opex_total_put_vol_t_lag1 | BIGINT |
| orats_gex_opex_strike_rows_processed_t_lag1 | BIGINT |
| orats_gex_opex_contract_multiplier_t_lag1 | DOUBLE |
| orats_gex_opex_dealer_assumption_t_lag1 | VARCHAR |
| orats_gex_opex_gex_unit_status_t_lag1 | VARCHAR |
| orats_gex_opex_coverage_status_t_lag1 | VARCHAR |
| orats_gex_opex_quality_reason_t_lag1 | VARCHAR |
| orats_gex_opex_source_trade_date_t_lag1 | DATE |
| orats_gex_opex_available_trade_date_t_lag1 | DATE |
| orats_gex_opex_effective_trade_date_t_lag1 | DATE |
| orats_gex_opex_availability_status_t_lag1 | VARCHAR |
| orats_gex_opex_availability_timing_t_lag1 | VARCHAR |
| orats_gex_opex_source_dataset_t_lag1 | VARCHAR |
| orats_gex_opex_pit_eligible_t_lag1 | BOOLEAN |
| orats_gex_opex_is_quality_eligible_t_lag1 | BOOLEAN |
| orats_gex_opex_source_observation_timing_t_lag1 | VARCHAR |
| orats_wham_trade_date_t_eod | DATE |
| orats_wham_wham_status_t_eod | VARCHAR |
| orats_wham_source_trade_date_t_eod | DATE |
| orats_wham_available_trade_date_t_eod | DATE |
| orats_wham_effective_trade_date_t_eod | DATE |
| orats_wham_availability_status_t_eod | VARCHAR |
| orats_wham_availability_timing_t_eod | VARCHAR |
| orats_wham_source_dataset_t_eod | VARCHAR |
| orats_wham_pit_eligible_t_eod | BOOLEAN |
| orats_wham_is_quality_eligible_t_eod | BOOLEAN |
| orats_wham_wham_quote_ts_et_t_eod | TIMESTAMP WITH TIME ZONE |
| orats_wham_wham_timing_bucket_t_eod | VARCHAR |
| orats_wham_hv_as_of_t_eod | DATE |
| orats_wham_contango10d_t_eod | DOUBLE |
| orats_wham_macroShare10d_t_eod | DOUBLE |
| orats_wham_orats_spot_wham_t_eod | DOUBLE |
| orats_wham_impliedVsRealized_d5_t_eod | DOUBLE |
| orats_wham_impliedVsRealized_d10_t_eod | DOUBLE |
| orats_wham_exMacroCurveR2_line_t_eod | DOUBLE |
| orats_wham_exMacroCurveR2_quadratic_t_eod | DOUBLE |
| orats_wham_hv_d1_t_eod | DOUBLE |
| orats_wham_hv_d5_t_eod | DOUBLE |
| orats_wham_hv_d10_t_eod | DOUBLE |
| orats_wham_hv_d20_t_eod | DOUBLE |
| orats_wham_iv_d1_t_eod | DOUBLE |
| orats_wham_iv_d3_t_eod | DOUBLE |
| orats_wham_iv_d5_t_eod | DOUBLE |
| orats_wham_iv_d10_t_eod | DOUBLE |
| orats_wham_iv_d15_t_eod | DOUBLE |
| orats_wham_ivExMacro_d1_t_eod | DOUBLE |
| orats_wham_ivExMacro_d3_t_eod | DOUBLE |
| orats_wham_ivExMacro_d5_t_eod | DOUBLE |
| orats_wham_ivExMacro_d10_t_eod | DOUBLE |
| orats_wham_ivExMacro_d15_t_eod | DOUBLE |
| orats_wham_today_moveMultiple_t_eod | DOUBLE |
| orats_wham_today_moveMultipleMedian_t_eod | DOUBLE |
| orats_wham_today_restOfDayMovePct_t_eod | DOUBLE |
| orats_wham_nextSession_impliedMovePct_t_eod | DOUBLE |
| orats_wham_nextSession_moveMultiple_t_eod | DOUBLE |
| orats_wham_nextSession_moveMultipleMedian_t_eod | DOUBLE |
| orats_wham_wham_quality_reason_t_eod | VARCHAR |
| orats_wham_trade_date_t_lag1 | DATE |
| orats_wham_wham_status_t_lag1 | VARCHAR |
| orats_wham_source_trade_date_t_lag1 | DATE |
| orats_wham_available_trade_date_t_lag1 | DATE |
| orats_wham_effective_trade_date_t_lag1 | DATE |
| orats_wham_availability_status_t_lag1 | VARCHAR |
| orats_wham_availability_timing_t_lag1 | VARCHAR |
| orats_wham_source_dataset_t_lag1 | VARCHAR |
| orats_wham_pit_eligible_t_lag1 | BOOLEAN |
| orats_wham_is_quality_eligible_t_lag1 | BOOLEAN |
| orats_wham_wham_quote_ts_et_t_lag1 | TIMESTAMP WITH TIME ZONE |
| orats_wham_wham_timing_bucket_t_lag1 | VARCHAR |
| orats_wham_hv_as_of_t_lag1 | DATE |
| orats_wham_contango10d_t_lag1 | DOUBLE |
| orats_wham_macroShare10d_t_lag1 | DOUBLE |
| orats_wham_orats_spot_wham_t_lag1 | DOUBLE |
| orats_wham_impliedVsRealized_d5_t_lag1 | DOUBLE |
| orats_wham_impliedVsRealized_d10_t_lag1 | DOUBLE |
| orats_wham_exMacroCurveR2_line_t_lag1 | DOUBLE |
| orats_wham_exMacroCurveR2_quadratic_t_lag1 | DOUBLE |
| orats_wham_hv_d1_t_lag1 | DOUBLE |
| orats_wham_hv_d5_t_lag1 | DOUBLE |
| orats_wham_hv_d10_t_lag1 | DOUBLE |
| orats_wham_hv_d20_t_lag1 | DOUBLE |
| orats_wham_iv_d1_t_lag1 | DOUBLE |
| orats_wham_iv_d3_t_lag1 | DOUBLE |
| orats_wham_iv_d5_t_lag1 | DOUBLE |
| orats_wham_iv_d10_t_lag1 | DOUBLE |
| orats_wham_iv_d15_t_lag1 | DOUBLE |
| orats_wham_ivExMacro_d1_t_lag1 | DOUBLE |
| orats_wham_ivExMacro_d3_t_lag1 | DOUBLE |
| orats_wham_ivExMacro_d5_t_lag1 | DOUBLE |
| orats_wham_ivExMacro_d10_t_lag1 | DOUBLE |
| orats_wham_ivExMacro_d15_t_lag1 | DOUBLE |
| orats_wham_today_moveMultiple_t_lag1 | DOUBLE |
| orats_wham_today_moveMultipleMedian_t_lag1 | DOUBLE |
| orats_wham_today_restOfDayMovePct_t_lag1 | DOUBLE |
| orats_wham_nextSession_impliedMovePct_t_lag1 | DOUBLE |
| orats_wham_nextSession_moveMultiple_t_lag1 | DOUBLE |
| orats_wham_nextSession_moveMultipleMedian_t_lag1 | DOUBLE |
| orats_wham_wham_quality_reason_t_lag1 | VARCHAR |

## Track 1B: read-only inventory

No additional tables or views were materialized.

### massive_oi

Source: `C:\dev\QuantOptionsTerminal\research\avwap_oracle\data\derivatives\massive_oi`; files: 56; pre-cutoff rows: 45729; holdout excluded: 5670; pre-cutoff unavailable: 0; range: 2022-09-01 .. 2026-05-27.

Schema (56 files):

| Column | Type |
|---|---|
| ticker | String |
| trade_date | String |
| total_call_oi | Int64 |
| total_put_oi | Int64 |
| total_oi | Int64 |

### massive_unusual

Source: `C:\dev\QuantOptionsTerminal\research\avwap_oracle\data\derivatives\massive_unusual`; files: 56; pre-cutoff rows: 3460; holdout excluded: 372; pre-cutoff unavailable: 0; range: 2022-09-01 .. 2026-05-27.

Schema (56 files):

| Column | Type |
|---|---|
| ticker | String |
| trade_date | String |
| trigger_reason | String |
| opt_vol_ratio_20d | Float64 |
| delta_oi_z | Float64 |
| eligible_print_count | Int64 |
| block_count | Int64 |
| iso_count | Int64 |
| call_premium | Float64 |
| put_premium | Float64 |
| net_directional_premium | Float64 |
| net_directional_reason | String |
| max_single_premium | Float64 |
| first_shock_ts_utc_s | Int64 |
| unverified_adj_root_count | Int64 |
| pages_fetched | Int64 |
| raw_rows_scanned | Int64 |
| is_complete_day | Boolean |
| available_at_utc_s | Int64 |

### reconciled_oi

Source: `C:\dev\QuantOptionsTerminal\research\avwap_oracle\data\derivatives\reconciled_oi`; files: 56; pre-cutoff rows: 67898; holdout excluded: 5670; pre-cutoff unavailable: 0; range: 2021-01-15 .. 2026-05-27.

Schema (56 files):

| Column | Type |
|---|---|
| ticker | String |
| trade_date | String |
| orats_total_oi_raw | Int64 |
| massive_total_oi_raw | Int64 |
| effective_total_oi | Int64 |
| oi_source | String |
| oi_asof_date | String |
| oi_reconciliation_reason | String |

### rth_5m

Source: `C:\dev\QuantOptionsTerminal\research\avwap_oracle\data\canonical\rth_5m`; files: 56; pre-cutoff rows: 5253633; holdout excluded: 440213; pre-cutoff unavailable: 0; range: 2021-01-15 .. 2026-05-27.

Schema (56 files):

| Column | Type |
|---|---|
| ticker | String |
| trade_date | String |
| bucket_id | Int32 |
| ts_open_utc_s | Int64 |
| o | Float64 |
| h | Float64 |
| l | Float64 |
| c | Float64 |
| W | Float64 |
| mu | Float64 |
| M2_within | Float64 |
| bar_count | Int32 |

### rth_15m

Source: `C:\dev\QuantOptionsTerminal\research\avwap_oracle\data\canonical\rth_15m`; files: 56; pre-cutoff rows: 1761796; holdout excluded: 147359; pre-cutoff unavailable: 0; range: 2021-01-15 .. 2026-05-27.

Schema (56 files):

| Column | Type |
|---|---|
| ticker | String |
| trade_date | String |
| bucket_id | Int32 |
| ts_open_utc_s | Int64 |
| o | Float64 |
| h | Float64 |
| l | Float64 |
| c | Float64 |
| W | Float64 |
| mu | Float64 |
| M2_within | Float64 |
| bar_count | Int32 |

### rth_65m

Source: `C:\dev\QuantOptionsTerminal\research\avwap_oracle\data\canonical\rth_65m`; files: 56; pre-cutoff rows: 407142; holdout excluded: 34020; pre-cutoff unavailable: 0; range: 2021-01-15 .. 2026-05-27.

Schema (56 files):

| Column | Type |
|---|---|
| ticker | String |
| trade_date | String |
| bucket_id | Int32 |
| ts_open_utc_s | Int64 |
| o | Float64 |
| h | Float64 |
| l | Float64 |
| c | Float64 |
| W | Float64 |
| mu | Float64 |
| M2_within | Float64 |
| bar_count | Int32 |
