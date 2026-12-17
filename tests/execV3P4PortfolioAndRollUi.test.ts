import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ComboPositionViewDto } from '../src/core/execution/index.js';
import type { ExecChainRow, ExecPortfolioAnalytics } from '../web/src/api/alpacaExecClient.js';
import {
  buildRollCandidatesForCombo,
  buildStressMatrixGrid,
  buildThetaHarvestRows,
  buildTrancheSplitRulePair,
  computeLotActionTargets,
  estimatePartialReduceMetrics,
  evaluateScaleInRiskCheck,
  stressCellKey,
} from '../web/src/components/execution/execPortfolioViewModel.js';

const POSITION_MANAGER_SPEC = '../web/src/components/execution/LiveStrategyPositionManager.tsx';
const ROLL_MODAL_SPEC = '../web/src/components/execution/StrategyRollModal.tsx';
const RISK_BUDGET_SPEC = '../web/src/components/execution/PortfolioRiskBudgetBar.tsx';
const STRESS_MATRIX_SPEC = '../web/src/components/execution/PortfolioStressMatrixPanel.tsx';
const THETA_HARVEST_SPEC = '../web/src/components/execution/ThetaHarvestScannerPanel.tsx';
const EXEC_MODULE_SPEC = '../web/src/components/execution/AlpacaExecutionModule.tsx';
const FLOATING_SPEC = '../web/src/components/execution/AlpacaFloatingExecWindow.tsx';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const webRequire = createRequire(new URL('../web/package.json', import.meta.url));
const reactRuntime = webRequire('react') as {
  createElement(type: unknown, props: Record<string, unknown> | null, ...children: unknown[]): unknown;
};
const reactDomServer = webRequire('react-dom/server') as {
  renderToStaticMarkup(element: unknown): string;
};

const NOW_MS = Date.parse('2026-12-11T15:30:00Z');

function makeBullPutCombo(openQty = 4): ComboPositionViewDto {
  return {
    strategyId: 'strat-nvda-bp-1',
    source: 'LEDGER',
    strategyType: 'BULL_PUT_CREDIT',
    label: 'NVDA 114/110 Put Credit',
    underlying: 'NVDA',
    expiration: '2026-12-18',
    openQty,
    legs: [
      { symbol: 'NVDA261218P00114000', side: 'sell', ratioQty: 1 },
      { symbol: 'NVDA261218P00110000', side: 'buy', ratioQty: 1 },
    ],
    entryNetPriceSigned: '-1.10',
    currentMidCloseDebit: '0.28',
    currentNaturalCloseDebit: '0.32',
    unrealizedPnlMid: ((1.10 - 0.28) * 100 * openQty).toFixed(2),
    unrealizedPnlNatural: ((1.10 - 0.32) * 100 * openQty).toFixed(2),
    creditCapturedPct: 74.5,
  };
}

function makeIronCondorCombo(): ComboPositionViewDto {
  return {
    strategyId: 'strat-nvda-ic-1',
    source: 'LEDGER',
    strategyType: 'IRON_CONDOR',
    label: 'NVDA 110/114/126/130 IC',
    underlying: 'NVDA',
    expiration: '2026-12-18',
    openQty: 2,
    legs: [
      { symbol: 'NVDA261218P00110000', side: 'buy', ratioQty: 1 },
      { symbol: 'NVDA261218P00114000', side: 'sell', ratioQty: 1 },
      { symbol: 'NVDA261218C00126000', side: 'sell', ratioQty: 1 },
      { symbol: 'NVDA261218C00130000', side: 'buy', ratioQty: 1 },
    ],
    entryNetPriceSigned: '-2.18',
    currentMidCloseDebit: '0.95',
    currentNaturalCloseDebit: '1.05',
    unrealizedPnlMid: '246.00',
    unrealizedPnlNatural: '226.00',
    creditCapturedPct: 56.4,
  };
}

function makeRollChainByExpiry(): Readonly<Record<string, readonly ExecChainRow[]>> {
  const exp1 = '2026-12-18';
  const exp2 = '2027-01-15';
  return {
    [exp1]: [
      { ticker: 'O:NVDA261218P00106000', strike: 106, expirationDate: exp1, contractType: 'put', bid: 0.14, ask: 0.18, bidSize: 30, askSize: 30, quoteQuality: 'VALID_TWO_SIDED' },
      { ticker: 'O:NVDA261218P00110000', strike: 110, expirationDate: exp1, contractType: 'put', bid: 0.44, ask: 0.48, bidSize: 40, askSize: 40, quoteQuality: 'VALID_TWO_SIDED' },
      { ticker: 'O:NVDA261218P00112000', strike: 112, expirationDate: exp1, contractType: 'put', bid: 0.90, ask: 0.96, bidSize: 40, askSize: 40, quoteQuality: 'VALID_TWO_SIDED' },
      { ticker: 'O:NVDA261218P00114000', strike: 114, expirationDate: exp1, contractType: 'put', bid: 1.54, ask: 1.60, bidSize: 40, askSize: 40, quoteQuality: 'VALID_TWO_SIDED' },
      { ticker: 'O:NVDA261218P00116000', strike: 116, expirationDate: exp1, contractType: 'put', bid: 2.30, ask: 2.38, bidSize: 40, askSize: 40, quoteQuality: 'VALID_TWO_SIDED' },
      { ticker: 'O:NVDA261218P00118000', strike: 118, expirationDate: exp1, contractType: 'put', bid: 3.12, ask: 3.20, bidSize: 40, askSize: 40, quoteQuality: 'VALID_TWO_SIDED' },
      { ticker: 'O:NVDA261218C00124000', strike: 124, expirationDate: exp1, contractType: 'call', bid: 2.34, ask: 2.40, bidSize: 40, askSize: 40, quoteQuality: 'VALID_TWO_SIDED' },
      { ticker: 'O:NVDA261218C00126000', strike: 126, expirationDate: exp1, contractType: 'call', bid: 1.56, ask: 1.62, bidSize: 40, askSize: 40, quoteQuality: 'VALID_TWO_SIDED' },
      { ticker: 'O:NVDA261218C00130000', strike: 130, expirationDate: exp1, contractType: 'call', bid: 0.46, ask: 0.50, bidSize: 40, askSize: 40, quoteQuality: 'VALID_TWO_SIDED' },
    ],
    [exp2]: [
      { ticker: 'O:NVDA270115P00110000', strike: 110, expirationDate: exp2, contractType: 'put', bid: 1.80, ask: 1.88, bidSize: 40, askSize: 40, quoteQuality: 'VALID_TWO_SIDED' },
      { ticker: 'O:NVDA270115P00114000', strike: 114, expirationDate: exp2, contractType: 'put', bid: 3.45, ask: 3.55, bidSize: 40, askSize: 40, quoteQuality: 'VALID_TWO_SIDED' },
      { ticker: 'O:NVDA270115C00126000', strike: 126, expirationDate: exp2, contractType: 'call', bid: 3.60, ask: 3.70, bidSize: 40, askSize: 40, quoteQuality: 'VALID_TWO_SIDED' },
      { ticker: 'O:NVDA270115C00130000', strike: 130, expirationDate: exp2, contractType: 'call', bid: 1.90, ask: 1.98, bidSize: 40, askSize: 40, quoteQuality: 'VALID_TWO_SIDED' },
    ],
  };
}

function makeMockPortfolioAnalytics(): ExecPortfolioAnalytics {
  return {
    env: 'PAPER',
    venue: 'LOCAL_SIM',
    computedAtUtcMs: NOW_MS,
    mutedPositionIds: ['strat-nvda-ic-1'],
    spySpot: 600,
    riskBudget: {
      netLiquidationUsd: '10000.00',
      availableFundsUsd: '8200.00',
      excessLiquidityUsd: '8400.00',
      openDefinedRiskUsd: '1720.00',
      openDefinedRiskPctOfNlv: 17.2,
      status: 'AMBER',
      spyBetaWeightedDelta: 42.5,
      betaDeltaNotionalUsd: 25500,
      betaDeltaNotionalPctOfNlv: 255.0,
      byUnderlying: [
        { underlying: 'NVDA', definedRiskUsd: '1160.00', pctOfNlv: 11.6, count: 1 },
        { underlying: 'SPY', definedRiskUsd: '560.00', pctOfNlv: 5.6, count: 1 },
      ],
      byDteBucket: {
        '0_2_DTE': { definedRiskUsd: '0.00', pctOfNlv: 0, count: 0 },
        '3_7_DTE': { definedRiskUsd: '1160.00', pctOfNlv: 11.6, count: 1 },
        '8_21_DTE': { definedRiskUsd: '560.00', pctOfNlv: 5.6, count: 1 },
        '22_PLUS_DTE': { definedRiskUsd: '0.00', pctOfNlv: 0, count: 0 },
      },
    },
    stressMatrix: {
      coverageStatus: 'PARTIAL',
      activePositionsCount: 2,
      coveredPositionsCount: 1,
      missingBetaSymbols: ['IREN'],
      missingIvSymbols: [],
      worstTotalPnlUsd: -1450.5,
      cells: [
        {
          spyShockPct: -0.05,
          ivShockPts: 10,
          totalPnlUsd: null,
          coveredPnlUsd: -1450.5,
          excessLiquidityPostShockUsd: '-120.00',
          excessLiquidityPostShockMicros: '-120000000',
          intradayMarginDeficitUsd: '120.00',
          finra4210DeficitActive: true,
        },
        {
          spyShockPct: 0,
          ivShockPts: 0,
          totalPnlUsd: 0,
          coveredPnlUsd: 0,
          excessLiquidityPostShockUsd: '8400.00',
          excessLiquidityPostShockMicros: '8400000000',
          intradayMarginDeficitUsd: '0.00',
          finra4210DeficitActive: false,
        },
        {
          spyShockPct: 0.05,
          ivShockPts: -5,
          totalPnlUsd: 380.25,
          coveredPnlUsd: 380.25,
          excessLiquidityPostShockUsd: '8780.25',
          excessLiquidityPostShockMicros: '8780250000',
          intradayMarginDeficitUsd: '0.00',
          finra4210DeficitActive: false,
        },
        {
          spyShockPct: -0.05,
          ivShockPts: 0,
          totalPnlUsd: null,
          coveredPnlUsd: -900,
          excessLiquidityPostShockUsd: '7500.00',
          excessLiquidityPostShockMicros: '7500000000',
          intradayMarginDeficitUsd: '0.00',
          finra4210DeficitActive: false,
        },
        {
          spyShockPct: 0,
          ivShockPts: 10,
          totalPnlUsd: -140.0,
          coveredPnlUsd: -140.0,
          excessLiquidityPostShockUsd: '8260.00',
          excessLiquidityPostShockMicros: '8260000000',
          intradayMarginDeficitUsd: '0.00',
          finra4210DeficitActive: false,
        },
        {
          spyShockPct: 0.05,
          ivShockPts: 0,
          totalPnlUsd: 290.0,
          coveredPnlUsd: 290.0,
          excessLiquidityPostShockUsd: '8690.00',
          excessLiquidityPostShockMicros: '8690000000',
          intradayMarginDeficitUsd: '0.00',
          finra4210DeficitActive: false,
        },
      ],
    },
    spyHedge: {
      ok: true,
      direction: 'BEARISH_SPY_SPREAD',
      referenceSpreadDeltaPerLot: -20,
      hedgeLots: 2,
      residualBetaDelta: 2.5,
    },
    thetaHarvest: [
      {
        strategyId: 'strat-nvda-ic-1',
        creditCapturedPct: 56.4,
        dteElapsedPct: 48.0,
        remainingNetGainUsd: '185.00',
        remainingRiskUsd: '610.00',
        remainingGainToRiskRatio: 0.30,
        dailyThetaPer1kRemainingRiskUsd: 11.4,
        signal: 'WATCH_HARVEST',
        reason: 'APPROACHING_HARVEST_ZONE',
      },
      {
        strategyId: 'strat-nvda-bp-1',
        creditCapturedPct: 74.5,
        dteElapsedPct: 35.0,
        remainingNetGainUsd: '108.00',
        remainingRiskUsd: '1488.00',
        remainingGainToRiskRatio: 0.073,
        dailyThetaPer1kRemainingRiskUsd: 4.1,
        signal: 'HARVEST_NOW',
        reason: 'CAPTURED_70PCT_LOW_REMAINING_ASYMMETRY',
      },
    ],
  };
}

describe('EXEC-V3-P4 — Live Position/Lot Manager, Atomic Roll Modal & Real-Time Portfolio Console', () => {
  it('1. Computes exact K-of-N lot targets, partial reduce metrics, scale-in Reg-T check, 2-tranche split, and stress/harvest projections', () => {
    const bp4 = makeBullPutCombo(4);
    const targets4 = computeLotActionTargets(4);
    expect(targets4).toEqual({
      openQty: 4,
      canDecrementOne: true,
      qty25Pct: 1,
      qty50Pct: 2,
      qty100Pct: 4,
      canSplitTranches: true,
      tp1Qty: 2,
      runnerQty: 2,
    });

    const targets1 = computeLotActionTargets(1);
    expect(targets1.canDecrementOne).toBe(false);
    expect(targets1.canSplitTranches).toBe(false);
    expect(targets1.qty25Pct).toBeNull();

    // Exact K=3 of 4 lots partial reduce
    const est3 = estimatePartialReduceMetrics(bp4, 3);
    expect(est3.valid).toBe(true);
    expect(est3.remainingQty).toBe(1);
    expect(est3.closeSharePct).toBeCloseTo(75, 6);
    expect(est3.estimatedRealizedPnlNaturalUsd).toBeCloseTo(234.0, 2);

    // Invalid K > openQty -> NaN (zero fabricated fallback!)
    const estInvalid = estimatePartialReduceMetrics(bp4, 5);
    expect(estInvalid.valid).toBe(false);
    expect(Number.isNaN(estInvalid.estimatedRealizedPnlNaturalUsd)).toBe(true);

    // Scale-in risk check: FIT vs WARN_CONCENTRATION vs EXCEEDS_FUNDS
    expect(
      evaluateScaleInRiskCheck({
        combo: bp4,
        qtyToAdd: 1,
        availableFundsUsd: 8000,
        nlvUsd: 10000,
        openDefinedRiskUsd: 1200,
      }).status,
    ).toBe('FIT');
    expect(
      evaluateScaleInRiskCheck({
        combo: bp4,
        qtyToAdd: 1,
        availableFundsUsd: 8000,
        nlvUsd: 10000,
        openDefinedRiskUsd: 1850,
        maxRiskPctOfNlv: 20,
      }).status,
    ).toBe('WARN_CONCENTRATION');
    expect(
      evaluateScaleInRiskCheck({
        combo: bp4,
        qtyToAdd: 1,
        availableFundsUsd: 150,
        nlvUsd: 10000,
        openDefinedRiskUsd: 1200,
      }).status,
    ).toBe('EXCEEDS_FUNDS');

    // 2-Tranche Split (TP1 BRACKET 2L + Runner TRAILING_TP 2L)
    const split = buildTrancheSplitRulePair(bp4);
    expect(split.ok).toBe(true);
    expect(split.tp1Fields?.ruleQty).toBe(2);
    expect(split.tp1Fields?.ruleKind).toBe('BRACKET');
    expect(split.runnerFields?.ruleQty).toBe(2);
    expect(split.runnerFields?.ruleKind).toBe('TRAILING_TP');

    // Stress matrix grid pivot & Theta harvest sorting (HARVEST_NOW first!)
    const analytics = makeMockPortfolioAnalytics();
    const grid = buildStressMatrixGrid(analytics);
    expect(grid?.anyFinra4210Deficit).toBe(true);
    expect(grid?.missingBetaSymbols).toEqual(['IREN']);
    expect(grid?.cellByKey[stressCellKey(-0.05, 10)]?.totalPnlUsd).toBeNull();
    expect(grid?.cellByKey[stressCellKey(-0.05, 10)]?.finra4210DeficitActive).toBe(true);

    const harvestRows = buildThetaHarvestRows(analytics, [makeIronCondorCombo(), bp4]);
    expect(harvestRows[0]?.strategyId).toBe('strat-nvda-bp-1');
    expect(harvestRows[0]?.signal).toBe('HARVEST_NOW');
    expect(harvestRows[1]?.strategyId).toBe('strat-nvda-ic-1');
    expect(harvestRows[1]?.signal).toBe('WATCH_HARVEST');
  });

  it('2. Builds live Roll candidates (ROLL_OUT 4-leg BAG, ROLL_STRIKE_DEFEND, and IC 2x4 ATOMIC_WING_PAIR + ROLL_UNTESTED_SIDE)', () => {
    const chainByExpiry = makeRollChainByExpiry();
    const bp = makeBullPutCombo(2);
    const bpCandidates = buildRollCandidatesForCombo({
      combo: bp,
      chainByExpiry,
      spot: 120,
      nowMs: NOW_MS,
      tradeDate: '2026-12-11',
      buyingPowerUsd: 9000,
      equityUsd: 10000,
    });
    expect(bpCandidates.some((c) => c.rollKind === 'ROLL_OUT' && c.executionMode === 'ATOMIC_SINGLE_BAG')).toBe(true);
    expect(bpCandidates.some((c) => c.rollKind === 'ROLL_STRIKE_DEFEND' && c.executionMode === 'ATOMIC_SINGLE_BAG')).toBe(true);

    const ic = makeIronCondorCombo();
    const icCandidates = buildRollCandidatesForCombo({
      combo: ic,
      chainByExpiry,
      spot: 124.5, // Spot closer to Call wing -> Put wing is untested!
      nowMs: NOW_MS,
      tradeDate: '2026-12-11',
      buyingPowerUsd: 9000,
      equityUsd: 10000,
    });
    // Untested Put wing roll fits in 1 single 4-leg atomic BAG
    expect(icCandidates.some((c) => c.rollKind === 'ROLL_UNTESTED_SIDE' && c.executionMode === 'ATOMIC_SINGLE_BAG')).toBe(true);
    // Full IC Roll Out splits into 2x4 atomic wing pairs (never exceeding 4-leg OPRA COB ceiling!)
    const icRollOut = icCandidates.find((c) => c.rollKind === 'ROLL_OUT');
    expect(icRollOut?.executionMode).toBe('ATOMIC_WING_PAIR');
    expect(icRollOut?.packetCount).toBe(2);
    expect(icRollOut?.packets).toHaveLength(2);
  });

  it('3. Renders all EXEC-V3-P4 UI components via SSR with zero NaN leaks, honest Alpaca 409 guard, and full Spanish hygiene', async () => {
    const [
      { LiveStrategyPositionManager },
      { StrategyRollModal },
      { PortfolioRiskBudgetBar },
      { PortfolioStressMatrixPanel },
      { ThetaHarvestScannerPanel },
      { AlpacaExecutionModule },
      { ComboCloseControls },
    ] = await Promise.all([
      import(/* @vite-ignore */ POSITION_MANAGER_SPEC) as Promise<{ LiveStrategyPositionManager: unknown }>,
      import(/* @vite-ignore */ ROLL_MODAL_SPEC) as Promise<{ StrategyRollModal: unknown }>,
      import(/* @vite-ignore */ RISK_BUDGET_SPEC) as Promise<{ PortfolioRiskBudgetBar: unknown }>,
      import(/* @vite-ignore */ STRESS_MATRIX_SPEC) as Promise<{ PortfolioStressMatrixPanel: unknown }>,
      import(/* @vite-ignore */ THETA_HARVEST_SPEC) as Promise<{ ThetaHarvestScannerPanel: unknown }>,
      import(/* @vite-ignore */ EXEC_MODULE_SPEC) as Promise<{ AlpacaExecutionModule: unknown }>,
      import(/* @vite-ignore */ FLOATING_SPEC) as Promise<{ ComboCloseControls: unknown }>,
    ]);

    const bp4 = makeBullPutCombo(4);
    const ic = makeIronCondorCombo();
    const analytics = makeMockPortfolioAnalytics();

    const posHtml = reactDomServer.renderToStaticMarkup(
      reactRuntime.createElement(LiveStrategyPositionManager, {
        combos: [bp4, ic],
        envKey: 'PAPER',
        now: NOW_MS,
        spots: { NVDA: 120 },
        analytics,
        mutedIds: ['strat-nvda-ic-1'],
        onOpenRollModal: () => undefined,
      }),
    );
    expect(posHtml).not.toContain('NaN');
    expect(posHtml).toContain('Gestor Dinámico de Lotes y Roll');
    expect(posHtml).toContain('COSECHAR');
    expect(posHtml).toContain('Roll ↻');
    expect(posHtml).toContain('25 %');
    expect(posHtml).toContain('Cerrar 50 %');
    expect(posHtml).toContain('Cerrar 100 %');
    expect(posHtml).toContain('Sandbox activo · 1 combo muteado');

    const rollCandidates = buildRollCandidatesForCombo({
      combo: ic,
      chainByExpiry: makeRollChainByExpiry(),
      spot: 124.5,
      nowMs: NOW_MS,
      tradeDate: '2026-12-11',
      buyingPowerUsd: 9000,
      equityUsd: 10000,
    });

    const rollSimHtml = reactDomServer.renderToStaticMarkup(
      reactRuntime.createElement(StrategyRollModal, {
        combo: ic,
        spot: 124.5,
        nowMs: NOW_MS,
        atomicRollSupportedOverride: true,
        candidatesOverride: rollCandidates,
        ssrInline: true,
        onClose: () => undefined,
      }),
    );
    expect(rollSimHtml).not.toContain('NaN');
    expect(rollSimHtml).toContain('Asistente de Roll Atómico');
    expect(rollSimHtml).toContain('Previsualizar Roll Atómico (BAG)');
    expect(rollSimHtml).toContain('Roll Ala Put Atómico (1/2)');
    expect(rollSimHtml).toContain('Roll Ala Call Atómico (2/2)');

    // Alpaca guard renders explicit 409 warning and sequential fallback!
    const rollAlpacaHtml = reactDomServer.renderToStaticMarkup(
      reactRuntime.createElement(StrategyRollModal, {
        combo: ic,
        spot: 124.5,
        nowMs: NOW_MS,
        atomicRollSupportedOverride: false,
        candidatesOverride: rollCandidates,
        ssrInline: true,
        onClose: () => undefined,
      }),
    );
    expect(rollAlpacaHtml).not.toContain('NaN');
    expect(rollAlpacaHtml).toContain('ATOMIC_ROLL_UNSUPPORTED_ON_VENUE');
    expect(rollAlpacaHtml).toContain('Fallback Secuencial (Cerrar 100 %)');

    const budgetHtml = reactDomServer.renderToStaticMarkup(
      reactRuntime.createElement(PortfolioRiskBudgetBar, { analytics }),
    );
    expect(budgetHtml).not.toContain('NaN');
    expect(budgetHtml).toContain('PRECAUCIÓN (15–20 % NLV)');
    expect(budgetHtml).toContain('Neutralizar β-Δ con SPY (2 lotes Bear Put)');
    expect(budgetHtml).toContain('NVDA');

    const stressHtml = reactDomServer.renderToStaticMarkup(
      reactRuntime.createElement(PortfolioStressMatrixPanel, {
        analytics,
        combos: [bp4, ic],
        mutedIds: ['strat-nvda-ic-1'],
      }),
    );
    expect(stressHtml).not.toContain('NaN');
    expect(stressHtml).toContain('ALERTA TEMPRANA FINRA 4210 IMD');
    expect(stressHtml).toContain('Cobertura: PARTIAL (1/2)');
    expect(stressHtml).toContain('IREN');
    expect(stressHtml).toContain('IMD $120.00');
    expect(stressHtml).toContain('Restaurar todos');

    const harvestHtml = reactDomServer.renderToStaticMarkup(
      reactRuntime.createElement(ThetaHarvestScannerPanel, {
        analytics,
        combos: [bp4, ic],
      }),
    );
    expect(harvestHtml).not.toContain('NaN');
    expect(harvestHtml).toContain('1 lista para COSECHAR');
    expect(harvestHtml).toContain('COSECHAR (+EV agotado)');

    const quickDeskControlsHtml = reactDomServer.renderToStaticMarkup(
      reactRuntime.createElement(ComboCloseControls, { combo: bp4 }),
    );
    expect(quickDeskControlsHtml).not.toContain('NaN');
    expect(quickDeskControlsHtml).toContain('-1');
    expect(quickDeskControlsHtml).toContain('Cerrar 1/4');
    expect(quickDeskControlsHtml).toContain('Cerrar 50 %');
    expect(quickDeskControlsHtml).toContain('Cerrar 100 %');

    const fullModuleHtml = reactDomServer.renderToStaticMarkup(
      reactRuntime.createElement(AlpacaExecutionModule, null),
    );
    expect(fullModuleHtml).not.toContain('NaN');
    expect(fullModuleHtml).toContain('Presupuesto de Riesgo, Concentración y Correlación β-Δ');
    expect(fullModuleHtml).toContain('Matriz de Estrés Multi-Activo (Spot SPY × Shock IV)');
    expect(fullModuleHtml).toContain('Escáner de Cosecha Theta / Riesgo Remanente');
  });

  it('4. Enforces strict Perf-3 chunk isolation across all EXEC-V3-P4 modules and web/dist/.vite/manifest.json', () => {
    for (const rel of [
      'web/src/components/execution/execPortfolioViewModel.ts',
      'web/src/components/execution/LiveStrategyPositionManager.tsx',
      'web/src/components/execution/StrategyRollModal.tsx',
      'web/src/components/execution/PortfolioRiskBudgetBar.tsx',
      'web/src/components/execution/PortfolioStressMatrixPanel.tsx',
      'web/src/components/execution/ThetaHarvestScannerPanel.tsx',
      'web/src/components/execution/AlpacaFloatingExecWindow.tsx',
    ]) {
      const src = readFileSync(path.resolve(REPO_ROOT, rel), 'utf8');
      expect(src, `${rel} must never import OptionsModule`).not.toContain('OptionsModule');
      expect(src, `${rel} must never import WhatIfPayoffSimulator`).not.toContain('WhatIfPayoffSimulator');
      expect(src, `${rel} must never import OptionsSymbolSelector`).not.toContain('OptionsSymbolSelector');
      expect(src, `${rel} must never import VirtualizedOptionChainTable`).not.toContain('VirtualizedOptionChainTable');
    }

    const manifestPath = path.resolve(REPO_ROOT, 'web/dist/.vite/manifest.json');
    expect(existsSync(manifestPath)).toBe(true);
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<
      string,
      { readonly file: string; readonly imports?: readonly string[] }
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
    const floatKey = Object.keys(manifest).find((k) => k.endsWith('AlpacaFloatingExecWindow.tsx'));
    expect(execKey).toBeDefined();
    expect(floatKey).toBeDefined();
    for (const key of [execKey, floatKey]) {
      if (key === undefined) continue;
      expect(indexClosure.has(key)).toBe(false);
      for (const dep of collectStatic(key)) {
        expect(dep).not.toContain('OptionsModule.tsx');
        expect(dep).not.toContain('VirtualizedOptionChainTable.tsx');
      }
    }
  });
});
