# QOT Quant Canon — FHS Cones, Discrete BGK `P(touch)`, `FZ0` & `Z2` (`v2-2 P5`)

Single source of truth for asymmetric excursion cones, discrete barrier touch probabilities, and strictly proper tail scoring rules.

## 1. Multi-Day Excursions & Causal Calendar Steps (`H ∈ {2, 5}`)
- Built strictly from split-continuous adjusted `rth_5m` prices (`price_adj = price_raw * price_split_factor`, `NaN` on `UNVERIFIED_SPLIT`, missing sessions, or delistings):
  - Close-to-close log return: $R_{t,H} = \ln(C^{\text{adj}}_{t+H} / C^{\text{adj}}_t)$
  - 3 monitoring extrema pairs: `daily_close`, `close_5m` (5m bar closes), `hl_5m` (5m intrabar high/low).
  - Unconditional per-session invariant: $\text{high} \ge \text{close}_{5\mathrm{m},\max} \ge \text{close} \ge \text{close}_{5\mathrm{m},\min} \ge \text{low}$.
- **`expected_5m_steps[t]` (zero look-ahead):** deterministic sum of `get_session_bounds(day).rth_minutes // 5` over the `H` scheduled NYSE sessions after `dates[t]` (`120`/`156` for `H=2`; `354`/`390` for `H=5`). Never use observed future `n_bars` in a forecast.

## 2. Causal Asymmetric `FHS` Cones & Expected Shortfall (`ES`)
- Quantiles: `(0.05, 0.10, 0.25, 0.50, 0.75, 0.90, 0.95)`; `ES` tails: `alpha ∈ {0.05, 0.10}`; intervals: `50%` `[0.25, 0.75]`, `80%` `[0.10, 0.90]`, `90%` `[0.05, 0.95]`.
- Standardized innovations $z_{s,H} = R_{s,H} / \hat{\sigma}_{s,H}$ enter the empirical pool at origin $t$ **iff** $0 \le \text{label\_end}(s) < t$ and finite.
- **Primary mode (`FHS_POOL`, `min_history = 200`):** pooled across symbols in the same universe pool (`US_FULL` or `ADR_DUAL`); avoids early-symbol `FZ0` domain collapses and gives Day-1 coverage for IPO/post-quarantine tickers (`META`, `HOOD`, `NU`, `GGAL`).
- Quantiles use Type-7 linear interpolation (`x_lo + w * (x_hi - x_lo)`); left `ES` = mean of `z <= v_z`; reflected right `ES` runs identically on `-z` so `es_right_reflected <= var_right_reflected`.

## 3. Exact `P(touch)` Hierarchy (`BARRIER_KS = (0.5, 1.0, 1.5, 2.0)`)
- **Broadie-Glasserman-Kou (1997) continuity constant:**
  $$\beta_1 = -\frac{\zeta(1/2)}{\sqrt{2\pi}} = 0.5825971579390107$$
- Shifted effective log-barrier distance for $m \ge 1$ discrete monitoring steps ($m = +\infty$ gives Continuous Reflection):
  $$b_{\text{eff}} = b + \beta_1 \frac{\hat{\sigma}}{\sqrt{m}}$$
- **Zero-drift BGK:** $P = \operatorname{erfc}(b_{\text{eff}} / (\hat{\sigma}\sqrt{2})) = 2\Phi(-b_{\text{eff}} / \hat{\sigma})$.
- **GBM-drift BGK** ($\mu_{\text{eff}} = -\tfrac{1}{2}\hat{\sigma}^2$ for `side="up"`, $+\tfrac{1}{2}\hat{\sigma}^2$ for `side="down"`):
  With $x = b_{\text{eff}}/\hat{\sigma}$, $d = \mu_{\text{eff}}/\hat{\sigma}$, $a = x - d$, $c = x + d$:
  - Branch $c \ge 0$ (overflow-immune): $\Phi(-a) + \tfrac{1}{2}e^{-a^2/2}\operatorname{erfcx}(c/\sqrt{2})$.
  - Branch $c < 0$ ($d < 0$, exponent strictly $< 0$): $\Phi(-a) + \exp(2xd + \ln\Phi(-c))$.
- **Causal `FHS-Extrema` `P(touch)`:** Jeffreys-smoothed empirical survival $(c + 0.5)/(N + 1)$ strictly inside `(0, 1)` so binary `Log-Loss` is always finite without ad-hoc clipping.
- **Common binary event rule:** when comparing two volatility backbones on `P(touch)`, define the physical log-barrier $b = k \cdot \hat{\sigma}_{\text{ref}}$ once so BOTH models are scored on the exact same binary touch event $Y(b)$.

## 4. Strictly Proper Tail Scoring & Sign Conventions (CRITICAL)
- **Pinball / Tick loss (`>= 0`, lower better):** $\rho_\alpha(y, q) = (\alpha - \mathbf{1}_{\{y < q\}})(y - q)$.
- **Winkler Interval Score (`>= 0`, lower better, `lo <= hi`):** $(hi - lo) + \tfrac{2}{\alpha_{\text{int}}}\max(lo - y, 0) + \tfrac{2}{\alpha_{\text{int}}}\max(y - hi, 0)$.
- **Patton-Ziegel-Chen `FZ0` (lower is better; strict domain `e <= v < 0` -> else `NaN`, NEVER clamp):**
  $$L_{\text{FZ0}}(y; v, e) = -\frac{1}{\alpha e}\mathbf{1}_{\{y \le v\}}(v - y) + \frac{v}{e} + \ln(-e) - 1$$
  **MDE/MRE unit rule:** Because $\ln(-e) < 0$ for small return tails, $\mathbb{E}[L_{\text{FZ0}}] < 0$. Never divide `mde_abs` by negative `mean_L_base`; `FZ0` differentials are already dimensionless in **nats** (`mde_nats`).
- **Acerbi-Szekely `Z2` (signed-return convention `e <= v < 0`; target = `0.0`):**
  $$Z_{2,t} = 1 - \frac{y_t\,\mathbf{1}_{\{y_t \le v_t\}}}{\alpha e_t}$$
  `Z2 < 0` means tail risk is **underestimated** (realized crashes worse than `e`); `Z2 > 0` means overly conservative.
- **Brier (`p ∈ [0, 1]`) & Binary Log-Loss (`p ∈ (0, 1)` strict, `p ∈ {0, 1} -> NaN`):** never clip probabilities silently.
