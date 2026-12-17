import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ExecChainRow, ExecUnderlying } from '../web/src/api/alpacaExecClient.js';
import type { OptionsUnderlyingMetaDto, UsOpportunityRadarRowDto } from '../web/src/data/liveTypes.js';
import {
  adjustDraftLegRatio,
  applyViablePresetToDraft,
  buildExecPayoffCurves,
  buildExecTickerRows,
  buildStagedRulesFromRegimeTpSl,
  buildViablePresetsForChain,
  buildWhatIfLegsFromDraft,
  countDraftLegsByExpiry,
  detectDraftProtectionState,
  evaluateDraftRegimeTpSl,
  extractStructuralContextFromSnapshot,
  filterExecTickerRows,
  nudgeDraftLegStrike,
  suggestProtectiveWingForDraft,
  toggleChainLegInDraft,
} from '../web/src/components/execution/execWorkstationViewModel.js';
const EXEC_TICKER_SELECTOR_SPEC = '../web/src/components/execution/ExecTickerSelector.tsx';
const VIABLE_PRESETS_SPEC = '../web/src/components/execution/ViablePresetsStrip.tsx';
const INTERACTIVE_CHAIN_SPEC = '../web/src/components/execution/InteractiveExecChain.tsx';
const PAYOFF_SVG_SPEC = '../web/src/components/execution/ExecPayoffDiagramSvg.tsx';
const REGIME_TPSL_SPEC = '../web/src/components/execution/RegimeTpSlDesigner.tsx';
const EXEC_MODULE_SPEC = '../web/src/components/execution/AlpacaExecutionModule.tsx';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const webRequire = createRequire(new URL('../web/package.json', import.meta.url));
const reactRuntime = webRequire('react') as {
  createElement(type: unknown, props: Record<string, unknown> | null, ...children: unknown[]): unknown;
};
const reactDomServer = webRequire('react-dom/server') as {
  renderToStaticMarkup(element: unknown): string;
};

const NOW_MS = Date.parse('2026-12-11T15:30:00Z');

function makeChainRows(): readonly ExecChainRow[] {
  const exp1 = '2026-12-18';
  const exp2 = '2027-01-15';
  return [
    // Dec 18 Puts (including ONE_SIDED_ZERO_BID OTM wing 106P)
    { ticker: 'O:NVDA261218P00106000', strike: 106, expirationDate: exp1, contractType: 'put', bid: 0, ask: 0.14, mid: 0.07, bidSize: 0, askSize: 30, iv: 0.46, delta: -0.05, quoteQuality: 'ONE_SIDED_ZERO_BID' },
    { ticker: 'O:NVDA261218P00110000', strike: 110, expirationDate: exp1, contractType: 'put', bid: 0.46, ask: 0.50, mid: 0.48, bidSize: 40, askSize: 40, iv: 0.43, delta: -0.11, quoteQuality: 'VALID_TWO_SIDED' },
    { ticker: 'O:NVDA261218P00114000', strike: 114, expirationDate: exp1, contractType: 'put', bid: 1.56, ask: 1.62, mid: 1.59, bidSize: 50, askSize: 50, iv: 0.41, delta: -0.24, quoteQuality: 'VALID_TWO_SIDED' },
    { ticker: 'O:NVDA261218P00118000', strike: 118, expirationDate: exp1, contractType: 'put', bid: 3.15, ask: 3.23, mid: 3.19, bidSize: 50, askSize: 50, iv: 0.39, delta: -0.41, quoteQuality: 'VALID_TWO_SIDED' },
    { ticker: 'O:NVDA261218P00120000', strike: 120, expirationDate: exp1, contractType: 'put', bid: 4.18, ask: 4.26, mid: 4.22, bidSize: 50, askSize: 50, iv: 0.38, delta: -0.50, quoteQuality: 'VALID_TWO_SIDED' },
    // Dec 18 Calls
    { ticker: 'O:NVDA261218C00120000', strike: 120, expirationDate: exp1, contractType: 'call', bid: 4.30, ask: 4.38, mid: 4.34, bidSize: 50, askSize: 50, iv: 0.38, delta: 0.50, quoteQuality: 'VALID_TWO_SIDED' },
    { ticker: 'O:NVDA261218C00124000', strike: 124, expirationDate: exp1, contractType: 'call', bid: 2.38, ask: 2.44, mid: 2.41, bidSize: 50, askSize: 50, iv: 0.37, delta: 0.33, quoteQuality: 'VALID_TWO_SIDED' },
    { ticker: 'O:NVDA261218C00126000', strike: 126, expirationDate: exp1, contractType: 'call', bid: 1.58, ask: 1.64, mid: 1.61, bidSize: 50, askSize: 50, iv: 0.37, delta: 0.24, quoteQuality: 'VALID_TWO_SIDED' },
    { ticker: 'O:NVDA261218C00130000', strike: 130, expirationDate: exp1, contractType: 'call', bid: 0.48, ask: 0.52, mid: 0.50, bidSize: 40, askSize: 40, iv: 0.38, delta: 0.11, quoteQuality: 'VALID_TWO_SIDED' },
    // Jan 15 Calls (for Calendar / Multi-expiry test)
    { ticker: 'O:NVDA270115C00120000', strike: 120, expirationDate: exp2, contractType: 'call', bid: 7.10, ask: 7.20, mid: 7.15, bidSize: 40, askSize: 40, iv: 0.36, delta: 0.52, quoteQuality: 'VALID_TWO_SIDED' },
  ];
}

function makeMockSnapshot(withV22 = true): ExecUnderlying {
  return {
    optionsChain: {
      availableExpirations: [
        { expirationDate: '2026-12-18', daysToExpiry: 7, loaded: true },
        { expirationDate: '2027-01-15', daysToExpiry: 35, loaded: true },
      ],
    },
    volSurfaceSummary: {
      atmIv: 0.38,
      contracts: makeChainRows(),
    },
    marketContext: { spot: 120, riskFreeRate: 0.045, dividendYield: 0, marketPhase: 'RTH' },
    exposureSummary: {
      gammaRegime: 'POSITIVE',
      gammaFlipSpot: 117.5,
      putWallStrike: 114,
      callWallStrike: 126,
    },
    dr1Volatility: { status: 'VALID', vrpSpreadPts: 7.2, iv30dPct: 38.0 },
    v22Promoted: withV22
      ? {
          status: 'VALID',
          vrpRegime: 'ELEVATED_VRP',
          h2: { value: 0.00024, staleness_flag: false, cone: { p05: 115.2, p95: 125.1 } },
          h5: { value: 0.00024, staleness_flag: false, cone: { p05: 114.2, p95: 125.8 } },
        }
      : { status: 'UNAVAILABLE', vrpRegime: 'UNAVAILABLE' },
    envelope: { snapshot: { metrics: { spot: 120 } } },
  };
}

describe('EXEC-V3-P3 — Workstation ViewModel, Coupled Chain, Viable Presets, Payoff SVG & Auto-Arm OCO', () => {
  it('1. Builds and filters ExecTickerSelector rows pinning open positions first with zero fabricated metrics', () => {
    const underlyings: readonly OptionsUnderlyingMetaDto[] = [
      { key: 'US:SPY', symbol: 'SPY', market: 'US', venue: 'OPRA', currency: 'USD', name: 'SPDR S&P 500', sector: 'ETF', color: '#38bdf8' },
      { key: 'US:NVDA', symbol: 'NVDA', market: 'US', venue: 'OPRA', currency: 'USD', name: 'NVIDIA Corp', sector: 'Tech', color: '#34d399' },
      { key: 'US:IREN', symbol: 'IREN', market: 'US', venue: 'OPRA', currency: 'USD', name: 'Iris Energy', sector: 'Crypto', color: '#f59e0b' },
    ];
    const radarRows: readonly UsOpportunityRadarRowDto[] = [
      {
        symbol: 'NVDA', spot: 120, spotSource: 'MASSIVE_WS', vrpNetPts: 7.2, vrpRegimeV22: 'ELEVATED_VRP',
        v22AnnualizedVol5d: 31.0, iv30d: 38.2, exErnIv30d: 36.0, iv10d: 37.5, ivRank1m: 72, ivRank1y: 68, ivPct1y: 70,
        termContango: 1.2, earningsJumpPts: 6.5, daysToEarnings: 5, earnDate: '2026-12-16', divDate: null, daysToExDiv: null,
        divAmt: null, betaToSpy: 1.75, mktWidthVol: 0.02, estMinSpreadWidthUsd: 4, estMinSpreadRiskUsd: 290,
        accountFit10k: 'FIT', playbook: 'SHORT_VRP_DEFINED',
      },
      {
        symbol: 'SPY', spot: 600, spotSource: 'MASSIVE_WS', vrpNetPts: -2.1, vrpRegimeV22: 'COMPRESSED_VRP',
        v22AnnualizedVol5d: 14.5, iv30d: 12.4, exErnIv30d: 12.4, iv10d: 12.0, ivRank1m: 15, ivRank1y: 12, ivPct1y: 14,
        termContango: 0.8, earningsJumpPts: null, daysToEarnings: null, earnDate: null, divDate: '2026-12-18', daysToExDiv: 7,
        divAmt: 1.7, betaToSpy: 1.0, mktWidthVol: 0.005, estMinSpreadWidthUsd: 5, estMinSpreadRiskUsd: 350,
        accountFit10k: 'FIT', playbook: 'LONG_CONVEXITY',
      },
    ];
    const rows = buildExecTickerRows({
      underlyings,
      radarRows,
      openCombos: [
        {
          strategyId: 'c-iren-1', source: 'LEDGER', strategyType: 'CUSTOM_DEFINED', underlying: 'IREN',
          expiration: '2026-12-18', openQty: 3, legs: [], entryNetPriceSigned: '-0.84', unrealizedPnlNatural: '45.00',
        },
      ],
      favoriteSymbols: new Set(['SPY']),
    });

    // IREN has an open combo -> MUST be pinned first even without radar data, and missing metrics stay null
    expect(rows[0]?.symbol).toBe('IREN');
    expect(rows[0]?.openQtyTotal).toBe(3);
    expect(rows[0]?.vrpNetPts).toBeNull();
    expect(rows[0]?.iv30d).toBeNull();

    expect(filterExecTickerRows(rows, 'OPEN_POSITIONS', '').map((r) => r.symbol)).toEqual(['IREN']);
    expect(filterExecTickerRows(rows, 'SHORT_VRP', '').map((r) => r.symbol)).toEqual(['NVDA']);
    expect(filterExecTickerRows(rows, 'LONG_CONVEXITY', '').map((r) => r.symbol)).toEqual(['SPY']);
    expect(filterExecTickerRows(rows, 'EVENT_VOL', '').map((r) => r.symbol)).toEqual(['NVDA']);
    expect(filterExecTickerRows(rows, 'FIT_10K', '').map((r) => r.symbol).sort()).toEqual(['NVDA', 'SPY']);
    expect(filterExecTickerRows(rows, 'FAVORITES', '').map((r) => r.symbol)).toEqual(['SPY']);
    expect(filterExecTickerRows(rows, 'ALL', 'nvid').map((r) => r.symbol)).toEqual(['NVDA']);
  });

  it('2. Supports 1-click coupled chain toggle, ±1 strike nudge, multi-expiry counts, and non-intrusive protective wing suggestion', () => {
    const chain = makeChainRows();

    // Click Bid on 114P -> sells 114P (uncovered short -> triggers non-intrusive assistant!)
    const s1 = toggleChainLegInDraft([], 'O:NVDA261218P00114000', 'sell');
    expect(s1.changed).toBe(true);
    expect(s1.legs).toEqual([{ symbol: 'NVDA261218P00114000', side: 'sell', ratioQty: 1 }]);
    expect(detectDraftProtectionState(s1.legs).status).toBe('UNCOVERED_SHORT_BUILDING');

    // Non-intrusive protective wing suggestion finds liquid 110P (width $4)
    const wing = suggestProtectiveWingForDraft(s1.legs, chain, 120);
    expect(wing?.wing).toEqual({ symbol: 'NVDA261218P00110000', side: 'buy', ratioQty: 1 });
    expect(wing?.widthUsd).toBe(4);

    // Click Ask on 110P -> Bull Put Credit defined-risk detected automatically
    const s2 = toggleChainLegInDraft(s1.legs, 'O:NVDA261218P00110000', 'buy');
    expect(s2.strategyType).toBe('BULL_PUT_CREDIT');
    expect(s2.priceType).toBe('CREDIT');
    expect(detectDraftProtectionState(s2.legs).status).toBe('DEFINED_RISK');

    // Nudge 110P down 1 strike -> lands on ONE_SIDED_ZERO_BID 106P cleanly
    const nudged = nudgeDraftLegStrike(s2.legs, 1, -1, chain);
    expect(nudged?.[1]?.symbol).toBe('NVDA261218P00106000');

    // Increment & decrement ratio inline
    const inc = adjustDraftLegRatio(s2.legs, 'NVDA261218P00114000', 1);
    expect(inc[0]?.ratioQty).toBe(2);
    const dec = adjustDraftLegRatio(inc, 'NVDA261218P00114000', -1);
    expect(dec[0]?.ratioQty).toBe(1);

    // Multi-expiry leg counts across Dec 18 + Jan 15
    const multi = [
      { symbol: 'NVDA261218C00120000', side: 'sell' as const, ratioQty: 1 },
      { symbol: 'NVDA270115C00120000', side: 'buy' as const, ratioQty: 1 },
    ];
    expect(countDraftLegsByExpiry(multi)).toEqual({ '2026-12-18': 1, '2027-01-15': 1 });
    expect(detectDraftProtectionState(multi).status).toBe('DEFINED_RISK');
  });

  it('3. Ranks viable strategies from live chain and builds T+0/Expiry payoff curves + 2-tranche Auto-Arm OCO rules', () => {
    const chain = makeChainRows();
    const snap = makeMockSnapshot(true);
    const rowsByExpiry = {
      '2026-12-18': chain.filter((c) => c.expirationDate === '2026-12-18'),
      '2027-01-15': chain.filter((c) => c.expirationDate === '2027-01-15'),
    };

    const presets = buildViablePresetsForChain({
      underlying: 'NVDA',
      spot: 120,
      tradeDate: '2026-12-11',
      rowsByExpiry,
      nowMs: NOW_MS,
      snapshot: snap,
      nlvUsd: 10_000,
      availableFundsUsd: 9_000,
      thesisFilter: 'OPTIMAL_TODAY',
    });
    expect(presets.ranked.length).toBeGreaterThanOrEqual(1);
    const top = presets.ranked[0];
    expect(top).toBeDefined();
    if (top === undefined) return;
    expect(top.rankingBasis).toBe('PHYSICAL_NET_EV_ON_RISK');

    // One-click apply loads legs + optimal qty + calibrated Auto-Arm OCO rules
    const ctx = extractStructuralContextFromSnapshot(snap, 120, 7, 112.4);
    const applied = applyViablePresetToDraft(top, 'NVDA', ctx.snapshotDto);
    expect(applied.legs.length).toBeGreaterThanOrEqual(1);
    expect(applied.autoArmOco).toBe(true);
    expect(applied.stagedExitRules.length).toBeGreaterThanOrEqual(1);

    // Without v2-2, honest degradation to STRUCTURAL_LIQUIDITY_FALLBACK with NaN netReturnOnRiskPct
    const fallbackPresets = buildViablePresetsForChain({
      underlying: 'NVDA',
      spot: 120,
      tradeDate: '2026-12-11',
      rowsByExpiry,
      nowMs: NOW_MS,
      snapshot: makeMockSnapshot(false),
      nlvUsd: 10_000,
      thesisFilter: 'ALL',
    });
    expect(fallbackPresets.ranked.length).toBeGreaterThanOrEqual(1);
    expect(fallbackPresets.ranked[0]?.rankingBasis).toBe('STRUCTURAL_LIQUIDITY_FALLBACK');
    expect(Number.isNaN(fallbackPresets.ranked[0]?.netReturnOnRiskPct)).toBe(true);

    // Build T+0 + Expiry payoff curves and 2-tranche TP1+Runner staged rules
    const draftLegs = [
      { symbol: 'NVDA261218P00114000', side: 'sell' as const, ratioQty: 1 },
      { symbol: 'NVDA261218P00110000', side: 'buy' as const, ratioQty: 1 },
    ];
    const whatIfLegs = buildWhatIfLegsFromDraft({ legs: draftLegs, chainRows: chain, nowMs: NOW_MS });
    expect(whatIfLegs).not.toBeNull();
    const regime = evaluateDraftRegimeTpSl({
      legs: draftLegs,
      priceType: 'CREDIT',
      limitPriceAbs: '1.10',
      qty: 4,
      dteDays: 7,
      roundTripFeesMicros: 4_200_000n,
      comboSpreadMicros: 60_000n,
      gammaRegime: 'POSITIVE',
      v22Regime: 'ELEVATED_VRP',
      daysToEarnings: 5,
      t0Legs: whatIfLegs,
      spot: 120,
    });
    expect(regime?.ok).toBe(true);
    if (regime?.ok !== true || whatIfLegs === null) return;
    expect(regime.warnings).toContain('EVENT_GAP_HAZARD');

    const curves = buildExecPayoffCurves({
      spot: 120,
      legs: whatIfLegs,
      qty: 4,
      tpGrossPnlUsd: Number(regime.tpGrossPnlMicros) / 1e6,
      slGrossPnlUsd: Number(regime.slGrossPnlMicros) / 1e6,
    });
    expect(curves.ok).toBe(true);
    expect(curves.points).toHaveLength(61);
    expect(curves.breakevens.length).toBeGreaterThanOrEqual(1);

    const tranches = buildStagedRulesFromRegimeTpSl({
      underlying: 'NVDA',
      strategyFamily: 'CREDIT_SPREAD',
      qty: 4,
      mode: 'SEMI_AUTO',
      tpCloseNetDebitMicros: regime.tpCloseNetDebitMicros,
      slCloseNetDebitMicros: regime.slCloseNetDebitMicros,
      ruleKind: 'BRACKET',
      trancheSplitEnabled: true,
      ocaGroupId: 'oco-nvda-split',
    });
    expect(tranches).toHaveLength(2);
    expect(tranches[0]?.ruleQty).toBe(2);
    expect(tranches[0]?.ruleKind).toBe('BRACKET');
    expect(tranches[1]?.ruleQty).toBe(2);
    expect(tranches[1]?.ruleKind).toBe('TRAILING_TP');
  });

  it('4. Renders all EXEC-V3-P3 UI components cleanly via SSR with zero NaN leaks and full Spanish/numeric hygiene', async () => {
    const [{ ExecTickerSelector }, { ViablePresetsStrip }, { InteractiveExecChain }, { ExecPayoffDiagramSvg }, { RegimeTpSlDesigner }, { AlpacaExecutionModule }] = await Promise.all([
      import(/* @vite-ignore */ EXEC_TICKER_SELECTOR_SPEC) as Promise<{ ExecTickerSelector: unknown }>,
      import(/* @vite-ignore */ VIABLE_PRESETS_SPEC) as Promise<{ ViablePresetsStrip: unknown }>,
      import(/* @vite-ignore */ INTERACTIVE_CHAIN_SPEC) as Promise<{ InteractiveExecChain: unknown }>,
      import(/* @vite-ignore */ PAYOFF_SVG_SPEC) as Promise<{ ExecPayoffDiagramSvg: unknown }>,
      import(/* @vite-ignore */ REGIME_TPSL_SPEC) as Promise<{ RegimeTpSlDesigner: unknown }>,
      import(/* @vite-ignore */ EXEC_MODULE_SPEC) as Promise<{ AlpacaExecutionModule: unknown }>,
    ]);
    const chain = makeChainRows();
    const snap = makeMockSnapshot(true);
    const ctx = extractStructuralContextFromSnapshot(snap, 120, 7, 112.4);
    const radarRows: readonly UsOpportunityRadarRowDto[] = [
      {
        symbol: 'NVDA', spot: 120, spotSource: 'MASSIVE_WS', vrpNetPts: 7.2, vrpRegimeV22: 'ELEVATED_VRP',
        v22AnnualizedVol5d: 31.0, iv30d: 38.2, exErnIv30d: 36.0, iv10d: 37.5, ivRank1m: 72, ivRank1y: 68, ivPct1y: 70,
        termContango: 1.2, earningsJumpPts: 6.5, daysToEarnings: 5, earnDate: '2026-12-16', divDate: null, daysToExDiv: null,
        divAmt: null, betaToSpy: 1.75, mktWidthVol: 0.02, estMinSpreadWidthUsd: 4, estMinSpreadRiskUsd: 290,
        accountFit10k: 'FIT', playbook: 'SHORT_VRP_DEFINED',
      },
    ];

    const selectorHtml = reactDomServer.renderToStaticMarkup(
      reactRuntime.createElement(ExecTickerSelector, {
        selectedUnderlying: 'NVDA',
        onSelectUnderlying: () => undefined,
        structuralContext: ctx,
        radarRowsOverride: radarRows,
        underlyingsOverride: [],
        defaultOpen: true,
      }),
    );
    expect(selectorHtml).not.toContain('NaN');
    expect(selectorHtml).toContain('NVDA');
    expect(selectorHtml).toContain('SHORT_VRP_DEFINED');
    expect(selectorHtml).toContain('Earnings E-5d');
    expect(selectorHtml).toContain('Positiva Amortiguadora');
    expect(selectorHtml).toContain('[114.20, 125.80]');

    const presets = buildViablePresetsForChain({
      underlying: 'NVDA',
      spot: 120,
      tradeDate: '2026-12-11',
      rowsByExpiry: { '2026-12-18': chain.filter((c) => c.expirationDate === '2026-12-18') },
      nowMs: NOW_MS,
      snapshot: snap,
      nlvUsd: 10_000,
      thesisFilter: 'OPTIMAL_TODAY',
    });
    const presetsHtml = reactDomServer.renderToStaticMarkup(
      reactRuntime.createElement(ViablePresetsStrip, {
        underlying: 'NVDA',
        ranked: presets.ranked,
        totalEvaluated: presets.totalEvaluated,
        thesisFilter: 'OPTIMAL_TODAY',
        onChangeThesisFilter: () => undefined,
        onSelectPreset: () => undefined,
      }),
    );
    expect(presetsHtml).not.toContain('NaN');
    expect(presetsHtml).toContain('Estrategias Viables · NVDA');
    expect(presetsHtml).toContain('Auto-Arm OCO');

    const chainHtml = reactDomServer.renderToStaticMarkup(
      reactRuntime.createElement(InteractiveExecChain, {
        underlying: 'NVDA',
        activeExpiration: '2026-12-18',
        expirations: [
          { expirationDate: '2026-12-18', daysToExpiry: 7, atmIvPct: 38.0, forwardIvInverted: true },
          { expirationDate: '2027-01-15', daysToExpiry: 35, atmIvPct: 36.0 },
        ],
        rows: chain.filter((c) => c.expirationDate === '2026-12-18'),
        draftLegs: [{ symbol: 'NVDA261218P00114000', side: 'sell', ratioQty: 1 }],
        spot: 120,
        structuralContext: ctx,
        onSelectExpiration: () => undefined,
        onToggleLeg: () => undefined,
        onAdjustRatio: () => undefined,
        onNudgeStrike: () => undefined,
        onAddProtectiveWing: () => undefined,
      }),
    );
    expect(chainHtml).not.toContain('NaN');
    expect(chainHtml).toContain('Tira Multi-Vencimiento');
    expect(chainHtml).toContain('EN ARMADO · Pata corta sin cobertura');
    expect(chainHtml).toContain('+ Sugerir ala protectora óptima');
    expect(chainHtml).toContain('INV');
    expect(chainHtml).toContain('• 1 pata');

    const draftLegs = [
      { symbol: 'NVDA261218P00114000', side: 'sell' as const, ratioQty: 1 },
      { symbol: 'NVDA261218P00110000', side: 'buy' as const, ratioQty: 1 },
    ];
    const whatIfLegs = buildWhatIfLegsFromDraft({ legs: draftLegs, chainRows: chain, nowMs: NOW_MS });
    const regime = evaluateDraftRegimeTpSl({
      legs: draftLegs,
      priceType: 'CREDIT',
      limitPriceAbs: '1.10',
      qty: 2,
      dteDays: 7,
      roundTripFeesMicros: 4_200_000n,
      comboSpreadMicros: 60_000n,
      gammaRegime: 'POSITIVE',
      v22Regime: 'ELEVATED_VRP',
      daysToEarnings: 5,
      t0Legs: whatIfLegs,
      spot: 120,
    });
    const curves = whatIfLegs !== null && regime?.ok === true
      ? buildExecPayoffCurves({
          spot: 120,
          legs: whatIfLegs,
          qty: 2,
          tpGrossPnlUsd: Number(regime.tpGrossPnlMicros) / 1e6,
          slGrossPnlUsd: Number(regime.slGrossPnlMicros) / 1e6,
        })
      : null;

    const svgHtml = reactDomServer.renderToStaticMarkup(
      reactRuntime.createElement(ExecPayoffDiagramSvg, { curves, structuralContext: ctx }),
    );
    expect(svgHtml).not.toContain('NaN');
    expect(svgHtml).toContain('<svg');
    expect(svgHtml).toContain('Payoff Hoy (T+0) vs. Vencimiento');
    expect(svgHtml).toContain('Spot Implicado T+0 TP');

    const designerHtml = reactDomServer.renderToStaticMarkup(
      reactRuntime.createElement(RegimeTpSlDesigner, {
        underlying: 'NVDA',
        venueSupportsAutoArm: true,
        priceType: 'CREDIT',
        openLimitAbs: '1.10',
        qty: 2,
        roundTripFeesMicros: 4_200_000n,
        regimeResult: regime,
        autoArmOco: true,
        trancheSplitEnabled: false,
        ocaGroupId: 'oco-nvda-1',
        stagedExitRules: null,
        onChangeAutoArm: () => undefined,
        onChangeTrancheSplit: () => undefined,
        onChangeStagedRules: () => undefined,
      }),
    );
    expect(designerHtml).not.toContain('NaN');
    expect(designerHtml).toContain('Armar OCO TP/SL automáticamente al ejecutar');
    expect(designerHtml).toContain('Dividir en 2 Tramos (TP1 1L + Runner 1L)');
    expect(designerHtml).toContain('EVENT_GAP_HAZARD');

    // Full workstation module SSR smoke check
    const moduleHtml = reactDomServer.renderToStaticMarkup(
      reactRuntime.createElement(AlpacaExecutionModule, null),
    );
    expect(moduleHtml).not.toContain('NaN');
    expect(moduleHtml).toContain('Selector Profesional de Ticker y Contexto Estructural');
    expect(moduleHtml).toContain('Estrategias Predeterminadas Viables');
    expect(moduleHtml).toContain('Cadena Completa Interactiva de Opciones');
  });

  it('5. Enforces strict Perf-3 chunk isolation (never drags mod-options / OptionsModule into Ejecución or index.html)', () => {
    for (const rel of [
      'web/src/components/execution/AlpacaExecutionModule.tsx',
      'web/src/components/execution/AlpacaMlegTicketBuilder.tsx',
      'web/src/components/execution/ExecTickerSelector.tsx',
      'web/src/components/execution/ViablePresetsStrip.tsx',
      'web/src/components/execution/InteractiveExecChain.tsx',
      'web/src/components/execution/ExecPayoffDiagramSvg.tsx',
      'web/src/components/execution/RegimeTpSlDesigner.tsx',
      'web/src/components/execution/execWorkstationViewModel.ts',
    ]) {
      const src = readFileSync(path.resolve(REPO_ROOT, rel), 'utf8');
      expect(src, `${rel} must never import OptionsModule`).not.toContain('OptionsModule');
      expect(src, `${rel} must never import WhatIfPayoffSimulator`).not.toContain('WhatIfPayoffSimulator');
      expect(src, `${rel} must never import OptionsSymbolSelector`).not.toContain('OptionsSymbolSelector');
      expect(src, `${rel} must never statically import VirtualizedOptionChainTable`).not.toMatch(
        /^\s*import\s+(?!type\b).*VirtualizedOptionChainTable/m,
      );
    }

    const manifestPath = path.resolve(REPO_ROOT, 'web/dist/.vite/manifest.json');
    expect(existsSync(manifestPath)).toBe(true);
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<
      string,
      { readonly file: string; readonly imports?: readonly string[]; readonly dynamicImports?: readonly string[] }
    >;

    const collectStatic = (start: string): Set<string> => {
      const visited = new Set<string>();
      const queue = [start];
      while (queue.length > 0) {
        const cur = queue.shift();
        if (cur === undefined || visited.has(cur)) continue;
        visited.add(cur);
        for (const dep of manifest[cur]?.imports ?? []) {
          if (!visited.has(dep)) queue.push(dep);
        }
      }
      return visited;
    };

    const indexClosure = collectStatic('index.html');
    const execKey = Object.keys(manifest).find((k) => k.endsWith('AlpacaExecutionModule.tsx'));
    const bridgeKey = Object.keys(manifest).find((k) => k.endsWith('ExecCoupledChainBridge.tsx'));
    expect(execKey).toBeDefined();
    expect(bridgeKey).toBeDefined();
    if (execKey !== undefined) {
      expect(indexClosure.has(execKey)).toBe(false);
      const execClosure = collectStatic(execKey);
      // OptionsModule & VirtualizedOptionChainTable must NOT be in AlpacaExecutionModule static closure!
      for (const k of execClosure) {
        expect(k).not.toContain('OptionsModule.tsx');
        expect(k).not.toContain('VirtualizedOptionChainTable.tsx');
      }
    }
    if (bridgeKey !== undefined) {
      expect(indexClosure.has(bridgeKey)).toBe(false);
    }
  });
});
