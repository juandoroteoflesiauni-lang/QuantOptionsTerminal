# QOT PIT Contract & Schema Cheatsheet

Single source of truth for offline research (Python 3.12, `research/`) and pure core calculations (TypeScript, `src/core/`). Read on demand instead of re-running `DESCRIBE` across experiments.

## 1. Sealed Holdout & Hard SQL Barrier
- **Sealed holdout window:** `2026-05-28 .. 2026-11-24` (NEVER read/inspect/count in exploratory runs).
- **Mandatory SQL pushdown cutoff:** `trade_date <= DATE '2026-05-27'` and `effective_at_utc_s <= 1779912000` (20:00:00 UTC on `2026-05-27`) **inside every query**, plus a post-query runtime barrier guard (`HoldoutBarrierBreachError`).
- **Connection mode:** always open DuckDB with `read_only=True`; pass catalog paths via explicit argument or env var (never copy `.duckdb` files into worktrees, never create NTFS junctions).

## 2. DuckDB Catalog Paths & Verified Schemas
1. **Daily / ORATS catalog:** `research/options_pit_pipeline/out/pit_catalog.duckdb`
   - Tables/views: `ohlcv`, `splits`, `orats_cores`, `orats_summaries`, `orats_gex_opex`, `orats_wham`, `v_pit_spy_qqq_panel`.
   - **`ohlcv`:** `DATE` (`trade_date`, `source_trade_date`, `available_trade_date`, `effective_trade_date`), `VARCHAR` (`symbol`, `availability_status`, `availability_timing`, `source_dataset`, `source_observation_timing`), `BIGINT` (`time` = open UTC s), `INTEGER` (`bucket_id`, `bar_count`), `DOUBLE` (`open`, `high`, `low`, `close`, `volume`, `mu`, `M2_within`), `BOOLEAN` (`pit_eligible`, `is_quality_eligible`). Note: labeled `EOD_T` with `NEXT_SESSION_OPEN`; 45 rows on `2026-05-27` have `availability_status = 'NEXT_SESSION_BEYOND_PIT_CUTOFF'`.
2. **Intraday / Flow catalog (Track 1B):** `research/options_pit_pipeline/out/intraday_flow/pit_intraday_flow_catalog.duckdb`
   - Tables/views: `rth_5m`, `rth_15m`, `rth_65m`, `daily_rv_intraday`, `massive_oi`, `reconciled_oi`, `massive_unusual`, `v_pit_spy_qqq_intraday_flow_daily`.
   - **`rth_5m`:** `DATE` (`trade_date`, `source_trade_date`, `available_trade_date`, `effective_trade_date`), `VARCHAR` (`symbol`, `availability_timing`, `availability_status`, `source_dataset`, `split_status`, `session_coverage_status`), `BIGINT` (`effective_at_utc_s` = bar close = `time + 300`, `bar_start_utc_s`, `bar_end_utc_s`, `session_open_utc_s`, `session_close_utc_s`, `time` = bar open UTC s), `INTEGER` (`bucket_id`, `n_source_minutes`, `expected_source_minutes`), `DOUBLE` (`open`, `high`, `low`, `close`, `volume`, `vw`, `m2_within`, `price_split_factor`, `split_ratio_on_trade_date`), `BOOLEAN` (`pit_eligible`, `is_quality_eligible`, `is_early_close`).
   - **`daily_rv_intraday`** (`62,570` quality-eligible sessions pre-cutoff; NO `time` column; available at `session_close_utc_s`): `DATE` (`trade_date`, ...), `VARCHAR` (`symbol`, ...), `BIGINT` (`effective_at_utc_s`, `session_open_utc_s`, `session_close_utc_s`), `INTEGER` (`n_bars_rth`, `n_source_minutes_session`, `expected_session_minutes`, `n_expected_bars_rth`), `DOUBLE` (`rv_5m_intraday`, `bv_5m`, `r_overnight_sq`, `rv_5m_total`, `jump_5m`), `BOOLEAN` (`pit_eligible`, `is_quality_eligible`, `is_rth_15m_consistent`, `is_early_close`, `is_full_5m_grid`, `is_full_source_minutes`, `is_full_rth_session`, `is_overnight_eligible`).

## 3. Mandatory Quarantines
- `META` pre-`2022-06-09` (`148` sessions, ticker reuse): exclude in SQL with `NOT (symbol = 'META' AND trade_date < DATE '2022-06-09')`.
- `3` unsafe splits: `split_status = 'UNVERIFIED_SPLIT'` (`safe_to_apply = False`, `split_ratio_on_trade_date IS NULL`) — break continuity (`NaN`).
- `float_snapshots`: `83` blocked rows.
- `orats_gex_opex`: `47` ineligible rows.
- `orats_summaries` feed sentinels: `5` rows with `contango = 3.4028234663852886e+40` (`FLT_MAX * 100`: `CERN` `2022-01-19/20`, `2022-02-14`, `2022-04-20`; `VMW` `2023-11-22`) — quarantine `|val| > 1e6 -> NaN` on `contango`, `r_slp_30`, and `skewing` before transforms.

## 4. Known Schema, Unit & Price Traps
- **Column renames:** `rth_5m` uses `vw` / `m2_within` and `is_early_close`; `ohlcv` uses `mu` / `M2_within`.
- **Daily variance vs annualized:** `daily_rv_intraday` stores **daily unannualized variance** (`rv_5m_total = rv_5m_intraday + r_overnight_sq`, verified to `2.776e-17`). Annualized variance = `252 * var_daily`; annualized vol = `sqrt(252 * var_daily)`.
- **ORATS calendar basis:** `orats_wham` (`iv_d1..d15`, `ivExMacro_d1..d15`) is annualized on **365 calendar days**; `hv` and `rv_5m_total` use **252 trading days**.
- **ORATS skew vs smirk:** `orats_summaries.r_slp_30` (and `slope`) measure **strike smirk**; `skewing` measures **term tension (`30d` vs `2y`)**.
- **ORATS earnings fields (`days_to_next_ern` trap):** `orats_cores.days_to_next_ern` is **100% constant `0`** (`next_ern = '0000-00-00'`) in local catalog. Use causal `is_pre_ern_30d_causal = (iv_30d_dec > 0) & (ex_ern_iv_30d_dec > 0) & ((iv_30d_dec - ex_ern_iv_30d_dec) > 1e-6)` instead.
- **Raw prices + causal splits:** `rth_5m` stores **raw unadjusted prices**. Strictly prefix-causal forward split adjustment: `price_adj = price_raw * price_split_factor`, `volume_adj = volume_raw / price_split_factor` (depends only on verified splits `<= trade_date`).
- **`massive_unusual`:** **0% intraday RTH availability** (`57.1%` post-close, `42.9%` next open) — always split `POST_CLOSE` vs `NEXT_OPEN` cohorts. **`net_directional_premium` is `NULL` in 100% of rows (`3,458/3,458`)** — derive directional bias from `call_premium` vs `put_premium`.
- **Unavailable data (NEVER assume or synthesize):** no full historical daily OPRA option chain; local historical `BYMA_LITE` = `DATA_UNAVAILABLE`.
- **Early close sessions:** `42` expected 5m bars (`210` min) vs `78` bars (`390` min) regular.

## 5. Pilot Universes (`56` Physical Symbols, `2021-01-15 .. 2026-05-27`)
- `SPY` (1), `QQQ` (1), `US_INDEX` (6 ETFs ⊂ `US_FULL`), `US_FULL` (44, includes delisted e.g. `SIVB`, `FRC`), `ADR_DUAL` (12), `BYMA_LITE` (`DATA_UNAVAILABLE`).
- Nesting: `SPY ⊂ US_INDEX ⊂ US_FULL` (holdout promotion requires atomic **Bundle-Shot**).

## 6. Legacy `pytest` Deselect List (Holdout-Pre-Filter Loaders)
`research/volatility_vrp/src/volatility_vrp/dataset_loader.py` reads full Parquet files before filtering at lines `554/572` (OHLCV) and `737/758` (ORATS). Do NOT modify these legacy tests or `dataset_loader.py` inside v2 branches; pass `--import-mode=importlib` and deselect:
1. `research/volatility_vrp/tests/test_empirical_runner.py::test_enforce_holdout_barrier_excludes_all_holdout_bars_and_blocks_breaches`
2. `research/volatility_vrp/tests/test_empirical_runner.py::test_byma_lite_honest_data_unavailable_and_causal_orats_iv30_alignment`
3. `research/volatility_vrp/tests/test_empirical_runner.py::test_experiment_registry_single_shot_sealed_holdout_lock`
4. `research/volatility_vrp/tests/test_empirical_runner.py::test_deterministic_reproducibility_and_strict_json_on_real_subset`
5. `research/volatility_vrp/tests/test_v2_exploratory.py::test_exploratory_sealed_holdout_barrier_zero_rows_and_breach_rejection`
6. `research/volatility_vrp/tests/test_v2_exploratory.py::test_exact_causal_truncation_and_immutability_real_and_synthetic`
7. `research/volatility_vrp/tests/test_v2_exploratory.py::test_deterministic_reproducibility_on_real_subset`
