-- Run via qot_pit_duckdb against the intraday catalog at cutoff 2026-05-27.
-- A bucket is usable for RVOL when all 20 preceding NYSE sessions have a
-- quality-eligible observation at the same offset and a positive median.
WITH session_calendar AS (
    SELECT trade_date, row_number() OVER (ORDER BY trade_date) AS session_number
    FROM (
        SELECT DISTINCT trade_date
        FROM rth_5m
        WHERE symbol = 'SPY'
          AND trade_date BETWEEN DATE '2021-12-01' AND DATE '2026-05-27'
          AND effective_at_utc_s <= 1779912000
    )
), bars AS (
    SELECT b.symbol, b.trade_date, b.bucket_id, c.session_number,
           CASE WHEN isfinite(b.volume) AND b.volume >= 0
                     AND isfinite(b.price_split_factor) AND b.price_split_factor > 0
                     AND b.split_status <> 'UNVERIFIED_SPLIT'
                THEN b.volume / b.price_split_factor END AS adjusted_volume
    FROM rth_5m AS b
    JOIN session_calendar AS c USING (trade_date)
    WHERE b.symbol IN ('SPY', 'QQQ', 'IWM', 'DIA', 'XLK', 'XLF')
      AND b.trade_date BETWEEN DATE '2021-12-01' AND DATE '2026-05-27'
      AND b.effective_at_utc_s <= 1779912000
      AND b.effective_at_utc_s = b.bar_end_utc_s
      AND b.bar_start_utc_s = b.session_open_utc_s + 300 * b.bucket_id
      AND b.bar_end_utc_s = b.bar_start_utc_s + 300
      AND b.pit_eligible AND b.is_quality_eligible
), volume_history AS (
    SELECT *, count(adjusted_volume) OVER previous_sessions AS prior_count,
              median(adjusted_volume) OVER previous_sessions AS prior_median
    FROM bars
    WINDOW previous_sessions AS (
        PARTITION BY symbol, bucket_id ORDER BY session_number
        RANGE BETWEEN 20 PRECEDING AND 1 PRECEDING
    )
), session_features AS (
    SELECT symbol, trade_date, count(*) AS bars_5m,
           count(*) FILTER (WHERE isfinite(adjusted_volume) AND prior_count = 20
                                  AND isfinite(prior_median) AND prior_median > 0) AS rvol_ready,
           count(*) FILTER (WHERE isfinite(adjusted_volume) AND prior_count = 20
                                  AND isfinite(prior_median) AND prior_median > 0
                                  AND adjusted_volume >= 1.5 * prior_median) AS rvol_ge_1_5
    FROM volume_history
    WHERE trade_date BETWEEN DATE '2022-01-01' AND DATE '2026-05-27'
    GROUP BY symbol, trade_date
), rv_close AS (
    SELECT DISTINCT symbol, trade_date
    FROM daily_rv_intraday
    WHERE symbol IN ('SPY', 'QQQ', 'IWM', 'DIA', 'XLK', 'XLF')
      AND trade_date BETWEEN DATE '2022-01-01' AND DATE '2026-05-27'
      AND effective_at_utc_s <= 1779912000
      AND effective_at_utc_s = session_close_utc_s
      AND pit_eligible AND is_quality_eligible
)
SELECT f.symbol, year(f.trade_date) AS session_year,
       count(*) AS n_sessions_5m, sum(f.bars_5m)::BIGINT AS n_bars_5m,
       count(rv.trade_date) AS n_sessions_with_rv_at_close,
       sum(f.rvol_ready)::BIGINT AS n_bars_rvol_ready,
       sum(f.rvol_ge_1_5)::BIGINT AS n_bars_rvol_ge_1_5,
       count(*) FILTER (WHERE f.rvol_ge_1_5 > 0) AS n_sessions_rvol_ge_1_5
FROM session_features AS f
LEFT JOIN rv_close AS rv USING (symbol, trade_date)
GROUP BY f.symbol, session_year
ORDER BY f.symbol, session_year
