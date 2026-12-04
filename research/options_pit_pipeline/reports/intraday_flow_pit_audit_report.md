# Track 1B PIT audit

Report SHA-256 `464a7e36ed03681ae02b829585c64179e906b193eb0facf881fd5102e84fb142`

Input manifest SHA-256 `8c500268683bf7d4b85df2d0df296197ce85cf7e0ea24610475ccbf78d7981d8`
Parquet manifest SHA-256 `cd9f33b301a4b351def2a12a8d0959745bb9370d29d1ed941776aaf8849554b6`
Logical manifest SHA-256 `327ea369fbdb44b1eaa5d1c6aa4774db53d6dab4057b338606e24cdaec6e3473`

## Governance

EXPLORATORY / DR-1 / BLOCKED_EXPLORATORY. implement_authorized=false.
used_sealed_holdout=false. is_holdout_consumed=false.
Cutoff 2026-05-27 at NYSE close (1779912000 UTC epoch seconds). Zero holdout rows admitted.

## Admission and hashes

| Dataset | Files | Source rows | Holdout excluded by source day | META excluded | Parquet rows | PIT view rows |
|---|---:|---:|---:|---:|---:|---:|
| rth_5m | 56 | 5693846 | 440213 | 10349 | 5243284 | 5243284 |
| rth_15m | 56 | 1909155 | 147359 | 3782 | 1758014 | 1758014 |
| rth_65m | 56 | 441162 | 34020 | 886 | 406256 | 406256 |
| massive_oi | 56 | 51399 | 5670 | 0 | 45729 | 45684 |
| reconciled_oi | 56 | 73568 | 5670 | 352 | 67546 | 67491 |
| massive_unusual | 56 | 3832 | 372 | 0 | 3458 | 3458 |
| daily_rv_intraday | — | — | — | — | 67874 | 62570 |

| Dataset | Logical SHA-256 | Parquet SHA-256 |
|---|---|---|
| rth_5m | `d36fbd752a606f4be6323de16592a56016ce07508dce4fc9ad02a4501ac48b22` | `1b66d45638e290cea3b1013557a8465a7e0ea56fdbadb34d60e1b017d546cc3c` |
| rth_15m | `2c592c6883b5d2ba4e14138f5481cf84d15c82de5125b935f117e0eb5b0bd592` | `4908eaececba4a04a5b7bcff8d4561f5efb4bb09f61779aae7df18ae69d69ea6` |
| rth_65m | `80f6a4de6f013601a0b5c26071f79b0062052f1991547f05cb0901d7e0d2d12b` | `a425ed5a2f9f9f2ab1b92f56434dbd8de61b0df83b4998fa8dcf62ab2f7cf2e5` |
| massive_oi | `ef5461b1c88eb613d279067ae06ed7fc3ab2db7c874111b8e6a9013f4329db76` | `3f96ead3fe4a05aa4cb205f750e50d5e607a90e91f81408f9e9bdae173df1212` |
| reconciled_oi | `f475548a826dfe69f57c356afc0c08ae13d6f9c9a8c91a2db42b706e5760df09` | `43bd91fbc55bd3eca7d1a6696eb9e103fc70b57d8231b6c927aa01c508af04df` |
| massive_unusual | `7d4c7c62da9ec993ff48a8663fbde887f8643fb0e037a00d65d8a59249e937cf` | `a243bcfcf50fb4900ec99e2cf5ff0e7a895c22aac30c7dd56548f5f8ac91cd58` |
| daily_rv_intraday | `b93cf75c30c9aea7389ad6fc6aa5103e8732f9c103d989d71ad7b584eb229ff1` | `846d31b237506fedaae17ce91cd2a5223872ab72cd70874855223fda19b8a488` |

## Realized variance coverage

| Universe | Observed sessions | Full 5m grid | Full source minutes | Full grid with fewer source minutes | RV eligible | Overnight eligible |
|---|---:|---:|---:|---:|---:|---:|
| SPY | 1346 | 1346 | 1344 | 2 | 1346 | 1345 |
| QQQ | 1346 | 1346 | 1346 | 0 | 1346 | 1345 |
| US_FULL | 51949 | 50650 | 35993 | 14657 | 50650 | 51888 |
| ADR_DUAL | 15925 | 11920 | 5849 | 6071 | 11920 | 15901 |

Symbol/year counts, null counts and source seals are in the accompanying JSON.

## Splits, event timing and quarantine

- RTH intervals use scheduled NYSE boundaries and UTC seconds. Bar views contain prefix coverage through bar end.
- Daily RV requires the full 5m grid and 5m-to-15m reconciliation. Source minute completeness is a separate flag.
- Returns start at the first open and continue between closes. BV uses the pi/2 and n/(n-1) factors.
- Overnight uses consecutive NYSE sessions, observed boundary bars and safe split ratios on the effective date.
- The forward price factor multiplies safe effective ratios through the row date. Stored bars retain raw OHLCV.
- META before 2022-06-09 is excluded consistently with F3-9 (TICKER_REUSE_ENTITY_MISMATCH_PRE_2022_06_09).
- OI uses the exact next NYSE opening, with the cutoff-day effective date and time left null.
- Source OI missing sentinels and unavailable or nonfinite metrics are stored as Arrow/SQL null.
- Unusual preserves the producer-assigned availability timestamp. Historical receipt time is unobserved.
- The SPY/QQQ panel uses exact effective sessions and literal UTC thresholds for unusual at open and by close.
- Source byte seals include the original files. Holdout observation values are excluded from analytical admission.
- The reproducibility test compares Parquet and report bytes and verifies every DuckDB schema and ordered relation.

Raw basis reconciled to Track 1 daily bars. Safe split rows 129, unsafe split rows 3.
Unusual observations by literal availability at source cutoff by date: 0 intraday, 1976 same-day post-close, 1484 later date. 2 further rows cross the UTC cutoff by availability.
Float snapshots blocked at the admission boundary: 83.

| Symbol | Effective date | Split status | Safe factor on date | Raw previous close/open | Adjusted overnight simple return |
|---|---|---|---:|---:|---:|
| AMZN | 2022-06-06 | SAFE_VERIFIED | 20.0 | 19.53770609605174 | 0.023661626481405795 |
| ANET | 2021-11-18 | SAFE_VERIFIED | 4.0 | 4.06323076923077 | -0.015561697777441319 |
| ANET | 2024-12-04 | SAFE_VERIFIED | 4.0 | 3.908593528912367 | 0.023386026306262853 |
| AVGO | 2024-07-15 | SAFE_VERIFIED | 10.0 | 10.005117647058823 | -0.0005115029367322999 |
| CMG | 2024-06-26 | SAFE_VERIFIED | 50.0 | 49.90396596261966 | 0.0019243768611951761 |
| GOOGL | 2022-07-18 | SAFE_VERIFIED | 20.0 | 19.848899147727273 | 0.007612555797082088 |
| MSTR | 2024-08-08 | SAFE_VERIFIED | 10.0 | 9.575366658987946 | 0.04434643143544492 |
| NFLX | 2025-11-17 | SAFE_VERIFIED | 10.0 | 10.04609480812641 | -0.004588330988985367 |
| NVDA | 2021-07-20 | SAFE_VERIFIED | 4.0 | 4.010624666310732 | -0.0026491300469920764 |
| NVDA | 2024-06-10 | SAFE_VERIFIED | 10.0 | 10.041123203456012 | -0.004095478426343502 |
| NVO | 2023-09-20 | SAFE_VERIFIED | 2.0 | 1.9746568109820486 | 0.012834224598930577 |
| PANW | 2022-09-14 | SAFE_VERIFIED | 3.0 | 2.9871020408163265 | 0.004317883690424074 |
| PANW | 2024-12-16 | SAFE_VERIFIED | 2.0 | 1.9830936159475143 | 0.008525257666369912 |
| SHOP | 2022-06-29 | SAFE_VERIFIED | 10.0 | 10.175 | -0.017199017199017175 |
| TSLA | 2022-08-25 | SAFE_VERIFIED | 3.0 | 2.9483066543193543 | 0.017533232374221663 |
| XLK | 2025-12-05 | SAFE_VERIFIED | 2.0 | 1.9906983106490663 | 0.004672576101147685 |
