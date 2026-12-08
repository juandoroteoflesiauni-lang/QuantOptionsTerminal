# QOT Quant Canon — Statistical Inference, Multiplicity, Economics & Holdout Lock

Single source of truth for OOS inference, power gates, economic diagnostics, and promotion governance.

## 1. Blind Pilot HAC Power Gate (`<= 2022-01-13`)
- Bartlett HAC variance of centered loss differential $d_t = L_{\text{base},t} - L_{\text{cand},t}$ with lag $L = H - 1$ (`1` for `H=2`, `4` for `H=5`) over common equal-date symbol support.
- One-sided $\alpha = 0.05$, power $0.80$, Bonferroni family sizes $K \in \{2, 4, 8\}$, projected to exact NYSE calendar OOS length $T_{\text{oos}}$ without reading any OOS row.
- **Strict candidate blindness:** never output `mean_L_cand`, `mean_d`, `t_stat`, `p_value`, or empirical hit rates; redact `mean_L_base`, `gamma_0`, `omega`, and relative `mde_abs_*` to `null` on learned-model comparisons.
- **Metric-scaling calibration (`v2-2 P5c` lesson):** relative Pinball 7q gain scales down by **`12.3x–15.2x`** relative to variance QLIKE gain (`+18–21%` QLIKE maps analytically to `+1.2–1.5%` `mean_pinball_7q`); calibrate pre-registered MRE thresholds to the metric's physical sensitivity (e.g., `1.0%` for `mean_pinball_7q`, not `2.0%`).

## 2. OOS Multiplicity & Overfitting Controls (`2022-02-16 .. 2026-05-27`)
- **Date weighting:** equal weight across common finite symbols within each date, then equal weight across dates.
- **Paired Diebold-Mariano + Delta-Method CI95:** HAC Bartlett lag `H - 1`, centered scores with zero-padded calendar gaps normalized by observed pairs; 95% CI on relative gain $g = (\bar{b} - \bar{c})/\bar{b}$ via HAC SE of influence function $(d_t - g b_t)/\bar{b}$ (captures $\mathrm{Cov}(d, L_{\text{base}})$).
- **Holm step-down:** reject `±inf` with `ValueError`; preserve `NaN` with fixed family size `len(p)`.
- **Politis-Romano circular stationary bootstrap:** `B = 2000`, block length $\max(H, \operatorname{round}(T^{1/3}))$ (`H = 5` for joint `H=2, 5` inference).
- **Hansen `SPA` (2005), `MCS 90%` (`T_max`, HLN 2011), `Romano-Wolf` (FWER 5%):**
  - *Anti-paradox lesson (`v2-2 P3`):* never include strictly stronger un-preregistered variants in the same `MCS 90%` gate that evaluates a simpler primary candidate unless the primary family covers the winning surface! Audit with `qot-prereg-critic` BEFORE freezing `prereg.yaml`.
- **Purged CSCV `PBO`:** `S = 10` blocks (`C(10,5) = 252` splits), purge `H - 1`, embargo `22` sessions, passed `-loss` (higher = better), `include_zero_logits = True`, threshold `PBO < 0.30`.
- **Deflated Sharpe Ratio (`DSR`):** Bailey & López de Prado (2014) on **non-annualized periodic** Sharpe ratios, **Pearson non-excess kurtosis** (Normal = `3.0`), `M` = total trial count; informational cutoff `DSR >= 0.95`.

## 3. Economic Diagnostics & Regime-Stress Stratification
- **Turnover alignment:** compute chronological $|w_t - w_{t-1}|$ on the full symbol series, aggregate `mean_turnover` strictly over finite `net` dates (and common finite `net` support in pairwise comparisons).
- **No-trade buffer sensitivity:** include `buffer ∈ {0%, 12%, 15%}` in future vol-targeting sleeves so daily micro-rebalancing does not mask forecast quality.
- **Volatility payoff vehicle (preferred for vol/tail models):** synthetic Variance Swap / delta-hedged straddle (`RV - IV^2`) with `VRP v2` regime filter and explicit parametric spread stress grid (`1 / 2 / 4 / 8` vol-pts).
- **Mandatory regime-stress breakdown (zero extra DOF):** stratify OOS metrics by calendar regime (`2022` bear vs `2023–2024` calm vs `2025–2026` stress), causal `VRP v2` regime (`STRESS_INVERTED` vs others), `asset_class` (`ETF` / `Single Stock` / `ADR`), and causal 30d earnings window (`is_pre_ern_30d_causal = (iv_30d_dec > 0) & (ex_ern_iv_30d_dec > 0) & ((iv_30d_dec - ex_ern_iv_30d_dec) > 1e-6)` vs ex-earnings; NEVER use `orats_cores.days_to_next_ern`, which is 100% constant `0` in local catalog).

## 4. Atomic Sealed Holdout Lock (`2026-05-28 .. 2026-11-24`)
- Closed domains: `VOL_FORECAST`, `TAIL_CONES_VRP`, `INTRADAY_ZONES`, `OPTIONS_FLOW_GEX`.
- Atomic lock key: `(symbol, target_domain, holdout_window_id)`.
- Nested universes (`SPY ⊂ US_INDEX ⊂ US_FULL`) promote strictly via single-shot **Bundle-Shot** (locking the union until `>= 126` new prospective sessions accumulate) with the mandatory 6-artifact dossier in `promotions/<exp_id>/`.
