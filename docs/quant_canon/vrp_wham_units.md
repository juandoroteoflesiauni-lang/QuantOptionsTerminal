# QOT Quant Canon — ORATS `t_lag1`, `Log-VRP`, `WHAM 5d` & Schema Traps

Single source of truth for options surface alignment, calendar bases, and DuckDB data quarantines.

## 1. Strict PIT `t_lag1` Contract (`NEXT_SESSION_OPEN`)
- All ORATS daily tables (`orats_cores`, `orats_summaries`, `orats_wham`, `orats_gex_opex`) obey strict `t_lag1`:
  $$\text{source\_trade\_date} < \text{effective\_trade\_date} = t \le \text{CUTOFF}$$
- Exact join key for features evaluated at session $t$: `(symbol, effective_trade_date = t)` — NEVER join on `source_trade_date = t` or `t + 1`.
- Auxiliary date checks: `hv_as_of <= source_trade_date`, `available_trade_date <= effective_trade_date`, and hard SQL pushdown `<= DATE '2026-05-27'` / `<= 1779912000` UTC on every query.

## 2. Calendar Basis & Column Semantics (Zero Confusion)
- **`orats_cores.or_iv_xern_20d_dec`:** ex-earnings 20-day IV annualized on **`252` trading days** (decimal; filter `<= 0` outliers such as `-0.0662` to `NaN`).
  - Daily log-IV feature (col 9): $\ln(\text{or\_iv\_xern\_20d\_dec} / \sqrt{252})$ (centered by $m_s$!).
- **`orats_wham` (`SPY`, `QQQ`, `IWM` from `2023-01-04`):** `iv_d5`, `ivExMacro_d5` are annualized on **`365` calendar days**!
  - Exact conversion to `252`-day basis:
    $$\sigma_{252} = \sigma_{365}\sqrt{\frac{252}{365}}$$
  - Exact daily variance (avoid double-conversion!):
    $$v_{\text{daily}} = \frac{\sigma_{252}^2}{252} = \frac{\sigma_{365}^2}{365}$$
  - Empirical parity vs ORATS `impliedVsRealized_d5`: max abs diff `0.00499` (exact 2-decimal quote rounding).
  - Zero-DOF OOS finding (`v2-2 P3`): `WHAM raw` achieves QLIKE `0.17592` (`+2.69%` bias) on `WHAM_3ETF`, beating `Pool_C_C` (`0.17748`) and `ATR14` (`0.20358`); `WHAM exmacro` has `-13.46%` variance bias because macro-event variance is stripped.
- **Skew vs. Term Tension (`orats_summaries`):**
  - `r_slp_30` = **strike smirk** (30d skew slope across strikes).
  - `skewing` = **term tension** (`30d` vs `2y`), NOT strike skew!
  - `contango` = term structure slope (negative in backwardation/stress).
  - Transformed via `asinh` (cols 10–12) and left **uncentered**.

## 3. Homologated `Log-VRP` & Causal `VRP v2` Regimes
- **Trailing 20d (`orats_cores`):** $\mathrm{LogVRP}_{20\mathrm{d}} = \ln(\text{or\_iv\_xern\_20d\_dec}) - \ln(\text{hv\_20d})$ (both `252`-day basis).
- **Forecast-based (`H ∈ {2, 5}`):** $\ln(\text{or\_iv\_xern\_20d\_dec}) - \tfrac{1}{2}\ln(252 \cdot \hat{f}_{t,H})$.
- **Causal `VRP v2` classifier (`min_history = 40`, thresholds strictly through `t-1`):**
  - `STRESS_INVERTED` **iff** `log_vrp < 0 AND contango < 0` (cured Ola v1's `58–66%` saturation down to `11.9%` SPY / `15.4%` QQQ / `30.6%` US_FULL).
  - Otherwise quartile-classified on causal `log_vrp` history (`< p25` -> `COMPRESSED_VRP`, `> p75` -> `ELEVATED_VRP`, else `NEUTRAL_VRP`); `< min_history` or missing -> `UNAVAILABLE`.

## 4. Mandatory Quarantines & Data Limits
- `META` pre-`2022-06-09` (`148` rows): exclude in SQL (`NOT (symbol = 'META' AND trade_date < DATE '2022-06-09')`).
- `3` unsafe splits (`UNVERIFIED_SPLIT`): break continuity with `NaN`.
- `massive_unusual`: `0%` RTH availability — always separate `POST_CLOSE` vs `NEXT_OPEN`; `net_directional_premium` is `100% NULL` (derive bias from `call_premium` vs `put_premium`).
- **No historical daily OPRA option chain** in local catalogs: never invent strike bid/ask spreads; evaluate volatility payoffs via synthetic Variance Swap / delta-hedged straddle with explicit parametric cost stress grids.
