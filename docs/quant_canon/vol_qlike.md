# QOT Quant Canon — Volatility & Direct-QLIKE (`v2-1` / `v2-2`)

Single source of truth for volatility modeling conventions across Python offline research (`research/`) and pure TypeScript production (`src/core/`).

## 1. Variance & Volatility Units
- **Daily unannualized variance (`daily_rv_intraday`):**
  $$\mathrm{RV}_{5\mathrm{m},\text{total},t} = \mathrm{RV}_{5\mathrm{m},\text{intraday},t} + r_{\text{overnight},t}^2$$
  Verified exact to `2.776e-17` against `daily_rv_intraday.rv_5m_total`.
- **Annualized conversion (`252` trading days):**
  $$\sigma_{\text{ann}} = \sqrt{252 \cdot v_{\text{daily}}}, \qquad v_{\text{daily}} = \frac{\sigma_{\text{ann}}^2}{252}$$
- **Multi-day forward target (`H ∈ {2, 5}`):** average daily variance over the next `H` consecutive admitted NYSE sessions (`t+1 .. t+H`, `label_end = t + H`), strictly `NaN` across missing sessions, delistings, or `UNVERIFIED_SPLIT`.
- **Horizon standard deviation for return dispersion:** $\hat{\sigma}_{t, H} = \sqrt{H \cdot \hat{f}_{t, H}}$.

## 2. Strictly Positive Direct-QLIKE Exp-Link Ridge
- **QLIKE loss (lower is better; scale-invariant):**
  $$\mathrm{QLIKE}(f, y) = \frac{y}{f} - \ln\!\left(\frac{y}{f}\right) - 1 \ge 0, \qquad f > 0,\; y > 0$$
  Never use unconstrained linear OLS that collapses to `1e-10`.
- **Risk-Everywhere selective centering (mandatory in train, predict, and inner CV):**
  - Symbol baseline log-level $m_s = \ln(\text{mean}_{t < b}(\mathrm{RV}_{s, t}))$ computed strictly `< boundary`.
  - Pure-RV backbones (`Pool_C_C`, `Pool_HExp_C`, 9 cols): center columns `(0, 1, 2)` by $m_s$.
  - ORATS-augmented models (`+ORATS_{IV,TERM,FULL}`, 10/11/13 cols): center columns `(0, 1, 2, 9)` by $m_s$ — `ln_iv_xern_20d_daily` (col 9) IS centered; `asinh_contango`, `asinh_r_slp_30`, `asinh_skewing` (cols 10–12) are **NOT** centered.
- **Prediction & overflow isolation:** $\hat{f}_{t,s} = \exp(m_s + \eta_{t,s})$ evaluated with row-isolated dot products; normalized overflow/underflow yields `NaN` for that row without poisoning neighbors.
- **Inner CV ridge selection:** 4 blocks / 3 forward-only expanding folds, `warmup=21`, `embargo=22`, `label_end < val_start` and `label_end < boundary`; tie-break strictly picks **largest `λ`** independent of input order.

## 3. Winning OOS Backbones (`v2-2 P3`, `2022-02-16 .. 2026-05-27`, `holdout_access: false`)
- **`Pool_C_C_ORATS_FULL`** (`λ = 0.01`): #1 QLIKE on `US_FULL` (`0.29700` H=2, `0.23324` H=5; `MCS p = 1.0`, `PBO = 0.00%`).
- **`Pool_HExp_C_ORATS_FULL`** (`λ = 0.01`): only other `US_FULL MCS 90%` survivor (`0.29831` / `0.23461`), #1 on `QQQ`, best net utility vs pure-RV across all 5 universes.
- Both survive `MCS 90%` in `10/10` cells (`US_FULL`, `US_INDEX`, `SPY`, `QQQ`, `ADR_DUAL` × `H=2, 5`).
- **Known post-P5 research direction:** hierarchical intercept shrinkage by `asset_class` (`ETF` / `Single Stock` / `ADR`) to eliminate the `+8–10%` `US_FULL -> SPY/QQQ` level bias, plus causal vol-of-vol (`Δln(IV)`).
