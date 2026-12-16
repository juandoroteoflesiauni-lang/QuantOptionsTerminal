import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import type {
  BrokerVenue,
  CobTelemetryDto,
  CollateralPositionViewDto,
  ComboPositionViewDto,
  EnvMode,
  ExecWsEventDto,
  ExecutionContextSnapshot,
  LegIntentInput,
  LimitWalkerConfigDto,
  OrderTimeInForce,
  PriceType,
  StrategyType,
  UngroupedOptionPositionDto,
  VenueCapabilitiesDto,
} from '../src/core/execution/index.js';
import { computeIbkrComboExecutionFees } from '../src/core/execution/ibkrFees.js';
import type { LiveOptionQuoteSnapshot } from '../src/core/opraOptionIntegrity.js';
import { createHttpWsServer } from '../src/server/httpWsServer.js';
import { MarketRuntime } from '../src/server/marketRuntime.js';
import {
  createDefaultExecutionService,
  ExecutionService,
} from '../src/server/execution/executionService.js';
import { loadAlpacaConfig } from '../src/server/execution/alpacaConfig.js';
import { AlpacaBrokerClient } from '../src/server/execution/alpacaBrokerClient.js';
import { AlpacaPricingService } from '../src/server/execution/alpacaPricingService.js';
import { ExecStoreV2 } from '../src/server/execution/execStoreV2.js';
import { JournalStore } from '../src/server/execution/journalStore.js';
import {
  LivePricingService,
  type LivePricingRuntimePort,
} from '../src/server/execution/livePricingService.js';
import { ExpirationRiskDaemon } from '../src/server/execution/sim/expirationDaemon.js';
import { LocalSimBroker } from '../src/server/execution/sim/localSimBroker.js';
import { SessionLifecycleDaemon } from '../src/server/execution/sessionLifecycleDaemon.js';
import {
  alpacaExecClient,
  type ExecAccount,
  type ExecOratsQuota,
  type ExecOrder,
  type ExecPortfolioGreeks,
  type ExecPositions,
  type ExecPreview,
  type ExecRiskAlert,
  type ExecRule,
  type ExecSimConfig,
} from '../web/src/api/alpacaExecClient.js';
import {
  createBridgeLegs,
  formatCobScalar,
  formatQueueStateLabel,
  isExecRuleEnabled,
  journalV2Meta,
  journalView,
  legQuoteQualityBadge,
  formatLocalDateTimeInput,
  projectFeeBreakdown,
  projectLotEfficiency,
  projectPortfolioGreeksSummary,
  projectRegTMetrics,
  projectRiskAlertItems,
  ruleDraft,
  supportsMultiVenueSingleLeg,
  validateRuleDraft,
  walkerTelemetryView,
} from '../web/src/components/execution/alpacaExecViewModel.js';

interface TestExecDraft {
  readonly underlying: string;
  readonly expiration: string;
  readonly strategyType: StrategyType;
  readonly ticketPreset?: 'LONG_SINGLE' | null;
  readonly legs: readonly LegIntentInput[];
  readonly qty: number;
  readonly priceType: PriceType;
  readonly limitPriceAbs: string;
  readonly timeInForce?: OrderTimeInForce;
  readonly expireAtUtcMs?: number | null;
  readonly ocaGroupId?: string | null;
  readonly walkerConfig: LimitWalkerConfigDto | null;
  readonly contextSnapshot: ExecutionContextSnapshot | null;
}

interface TestExecState {
  readonly env: EnvMode | null;
  readonly venue: BrokerVenue;
  readonly venueCapabilities: VenueCapabilitiesDto | null;
  readonly simConfig: ExecSimConfig | null;
  readonly account: ExecAccount | null;
  readonly positions: ExecPositions | null;
  readonly greeks: ExecPortfolioGreeks | null;
  readonly riskAlerts: readonly ExecRiskAlert[] | null;
  readonly oratsQuota: ExecOratsQuota | null;
  readonly orders: readonly ExecOrder[] | null;
  readonly cobByOrderId: Readonly<Record<string, CobTelemetryDto>>;
  readonly journalRevision: number;
  readonly walkers: Readonly<Record<string, Extract<ExecWsEventDto, { type: 'walker_tick' }>>>;
  readonly rules: readonly ExecRule[] | null;
  readonly ruleTriggers: readonly unknown[];
  readonly rest: 'idle' | 'loading' | 'online' | 'offline';
  readonly ws: 'connecting' | 'connected' | 'offline';
  readonly health: Extract<ExecWsEventDto, { type: 'system_health' }> | null;
  readonly windowMode: 'CLOSED' | 'MINIMIZED' | 'EXPANDED';
  readonly ticketRequest: number;
  readonly position: { readonly x: number; readonly y: number };
  readonly draftTicket: TestExecDraft;
  readonly ocoStrategyId?: string | null;
  readonly preview: ExecPreview | null;
  readonly busy: string | null;
  readonly error: string | null;
  readonly notice: string | null;
}

interface TickerExecSummaryView {
  readonly ticker: string;
  readonly venue: BrokerVenue;
  readonly combos: readonly ComboPositionViewDto[];
  readonly collateral: readonly CollateralPositionViewDto[];
  readonly ungroupedOptions: readonly UngroupedOptionPositionDto[];
  readonly orders: readonly ExecOrder[];
  readonly rules: readonly ExecRule[];
  readonly alerts: readonly ExecRiskAlert[];
  readonly netDeltaShares: number | null;
  readonly spyBetaWeightedDelta: number | null;
}

interface StoreModuleExports {
  readonly changeExecutionVenue: (venue: BrokerVenue, confirmPhrase?: string) => Promise<void>;
  readonly getAlpacaExecState: () => TestExecState;
  readonly preloadRiskAlertClose: (alert: ExecRiskAlert) => Promise<void>;
  readonly refreshAlpacaExec: () => Promise<void>;
  readonly resetSimAccount: (initialCashUsd?: string) => Promise<void>;
  readonly selectExecByTicker: (view: TestExecState, rawTicker: string) => TickerExecSummaryView;
  readonly updateSimConfig: (patch: Partial<ExecSimConfig>) => Promise<void>;
  readonly useAlpacaExec: <T>(select: (view: TestExecState) => T) => T;
}

const ssrStoreOverride = vi.hoisted(() => ({
  value: null as TestExecState | null,
}));

vi.mock('../web/src/data/alpacaExecStore.js', async () => {
  const actual = await vi.importActual<StoreModuleExports>(
    '../web/src/data/alpacaExecStore.js',
  );
  return {
    ...actual,
    useAlpacaExec: <T>(select: (view: TestExecState) => T): T =>
      ssrStoreOverride.value !== null ? select(ssrStoreOverride.value) : actual.useAlpacaExec(select),
  };
});

const STORE_SPEC: string = '../web/src/data/alpacaExecStore.js';
const MODULE_SPEC: string = '../web/src/components/execution/AlpacaExecutionModule.tsx';
const FLOATING_SPEC: string = '../web/src/components/execution/AlpacaFloatingExecWindow.tsx';
const TICKET_SPEC: string = '../web/src/components/execution/AlpacaMlegTicketBuilder.tsx';
const WALKERS_SPEC: string = '../web/src/components/execution/ActiveWalkersPanel.tsx';
const JOURNAL_SPEC: string = '../web/src/components/execution/ExecutionJournalPanel.tsx';
const RULES_SPEC: string = '../web/src/components/execution/SyntheticRulesPanel.tsx';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const webRequire = createRequire(new URL('../web/package.json', import.meta.url));
const reactRuntime = webRequire('react') as {
  createElement(type: unknown, props: Record<string, unknown> | null, ...children: unknown[]): unknown;
};
const reactDomServer = webRequire('react-dom/server') as {
  renderToStaticMarkup(element: unknown): string;
};

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  ssrStoreOverride.value = null;
  vi.unstubAllGlobals();
  for (const fn of cleanups.splice(0)) {
    await fn();
  }
});

function toOpra(sym: string): string {
  const clean = sym.trim().toUpperCase();
  return clean.startsWith('O:') ? clean : `O:${clean}`;
}

function makeBaseExecState(overrides: Partial<TestExecState> = {}): TestExecState {
  return {
    env: 'PAPER',
    venue: 'LOCAL_SIM',
    venueCapabilities: {
      localSim: true,
      alpacaPaper: false,
      alpacaLive: false,
      ibkrPaper: false,
      ibkrLive: false,
    },
    simConfig: {
      initialCashUsd: '10000.00',
      initialCashMicros: '10000000000',
      matchingPolicy: 'CALIBRATED_COB',
      exchangeProfile: 'PRO_RATA_NEUTRAL',
      latencyMs: 250,
      seed: 42,
      allowLeaps: false,
      enforceLegacyPdtUnder25k: false,
      simulateIbkrAutoLiquidation: true,
      allowOpeningWindowForTest: false,
    },
    account: null,
    positions: null,
    greeks: null,
    riskAlerts: null,
    oratsQuota: null,
    orders: null,
    cobByOrderId: {},
    journalRevision: 0,
    walkers: {},
    rules: null,
    ruleTriggers: [],
    rest: 'online',
    ws: 'connected',
    health: {
      type: 'system_health',
      env: 'PAPER',
      occurredAtUtcMs: Date.parse('2026-12-16T15:00:00Z'),
      isSynchronized: true,
      isLiveArmed: false,
      isKillSwitchActive: false,
      venue: 'LOCAL_SIM',
    },
    windowMode: 'EXPANDED',
    ticketRequest: 0,
    position: { x: 24, y: 72 },
    draftTicket: {
      underlying: 'SPY',
      expiration: '2026-12-18',
      strategyType: 'CUSTOM_DEFINED',
      ticketPreset: null,
      legs: [],
      qty: 1,
      priceType: 'CREDIT',
      limitPriceAbs: '',
      timeInForce: 'DAY',
      expireAtUtcMs: null,
      ocaGroupId: null,
      walkerConfig: null,
      contextSnapshot: null,
    },
    ocoStrategyId: null,
    preview: null,
    busy: null,
    error: null,
    notice: null,
    ...overrides,
  };
}

describe('EXEC-V2-P4 Pure ViewModels & Selectors', () => {
  it('supports single-leg vs 2..4 leg capability, quote quality badges and null/NaN -> — formatting', () => {
    expect(supportsMultiVenueSingleLeg('LOCAL_SIM')).toBe(true);
    expect(supportsMultiVenueSingleLeg('IBKR_PAPER')).toBe(true);
    expect(supportsMultiVenueSingleLeg('IBKR_LIVE')).toBe(true);
    expect(supportsMultiVenueSingleLeg('ALPACA_PAPER')).toBe(false);
    expect(supportsMultiVenueSingleLeg(null)).toBe(false);

    const singleCandidate = [
      { expiration: '2026-12-18', strike: 600, optionType: 'C' as const, side: 'buy' as const, qty: 1 },
    ];
    expect(createBridgeLegs('SPY', singleCandidate)).toBeNull();
    expect(createBridgeLegs('SPY', singleCandidate, 1)?.legs).toHaveLength(1);

    expect(legQuoteQualityBadge({ quoteQuality: 'ONE_SIDED_ZERO_BID' })).toEqual({
      label: 'Bid $0.00 · Ala OTM',
      tone: 'warn',
    });
    expect(legQuoteQualityBadge({ quoteQuality: 'LOCKED_QUOTE' })).toEqual({
      label: 'LOCKED · Bloqueado',
      tone: 'error',
    });
    expect(legQuoteQualityBadge({ quoteQuality: 'CROSSED_QUOTE' })).toEqual({
      label: 'CROSSED · Cruzado',
      tone: 'error',
    });
    expect(legQuoteQualityBadge({ quoteQuality: 'VALID_TWO_SIDED' })).toBeNull();
    expect(legQuoteQualityBadge(null)).toBeNull();

    expect(formatCobScalar(Number.NaN)).toBe('—');
    expect(formatCobScalar(null)).toBe('—');
    expect(formatCobScalar(0.8426, 3)).toBe('0.843');
    expect(formatQueueStateLabel('AWAITING_WS_ACTIVITY')).toBe('Esperando WS ν60');
    expect(formatQueueStateLabel('COB_EVALUATED')).toBe('COB evaluando');
    expect(formatQueueStateLabel(null)).toBe('—');
  });

  it('projects walkerTelemetryView honestly without fabricating COB values when WS is absent', () => {
    const tick = {
      type: 'walker_tick' as const,
      env: 'PAPER' as const,
      orderId: 'ord-cob-1',
      occurredAtUtcMs: 1_000,
      step: 1,
      priceType: 'CREDIT' as const,
      status: 'WALKING' as const,
      startPriceAbs: '1.20',
      hardPriceCapAbs: '1.00',
      currentLimitPriceAbs: '1.10',
      filledQty: 0,
      totalQty: 2,
      nextStepAtUtcMs: 6_000,
      deferredReason: null,
    };

    const uncalibrated: CobTelemetryDto = {
      alpha: 0.72,
      alphaEff: null,
      x0: null,
      pFill: null,
      qAvail: 8,
      attemptCount: 0,
      revision: 1,
      queueState: 'AWAITING_WS_ACTIVITY',
      matchingPolicy: 'CALIBRATED_COB',
      updatedAtUtcMs: 1_500,
    };
    expect(walkerTelemetryView(tick, uncalibrated, 2_000)).toMatchObject({
      cobAlpha: '0.720',
      cobAlphaEff: '—',
      cobX0: '—',
      cobPFill: '—',
      cobQAvail: '8',
      cobAttempt: '0',
      cobRevision: '1',
      cobQueueState: 'Esperando WS ν60',
    });

    const evaluated: CobTelemetryDto = {
      alpha: 0.85,
      alphaEff: 0.81,
      x0: 0.625,
      pFill: 0.864,
      qAvail: 12,
      attemptCount: 2,
      revision: 3,
      queueState: 'COB_EVALUATED',
      matchingPolicy: 'CALIBRATED_COB',
      updatedAtUtcMs: 2_000,
    };
    expect(walkerTelemetryView(tick, evaluated, 2_000)).toMatchObject({
      cobAlpha: '0.850',
      cobAlphaEff: '0.810',
      cobX0: '0.625',
      cobPFill: '86.4%',
      cobQAvail: '12',
      cobAttempt: '2',
      cobRevision: '3',
      cobQueueState: 'COB evaluando',
    });
  });

  it('projects Reg-T IMD, Portfolio Greeks, Fee Breakdown, Lot Efficiency (> 12%), Risk Alerts and Journal metadata', () => {
    const regT = projectRegTMetrics({
      env: 'PAPER',
      venue: 'LOCAL_SIM',
      equity: '9800.00',
      buyingPower: '4200.00',
      openDefinedRiskUsd: '500.00',
      openDefinedRiskPct: 5.1,
      wsConnected: true,
      netLiquidationUsd: '9800.00',
      equityWithLoanUsd: '9800.00',
      initialMarginReqUsd: '1500.00',
      maintenanceMarginReqUsd: '10000.00',
      openOrderReserveUsd: '300.00',
      availableFundsUsd: '-500.00',
      excessLiquidityUsd: '-200.00',
      intradayMarginDeficitUsd: '200.00',
    });
    expect(regT).toMatchObject({
      nlv: '9800.00',
      elv: '9800.00',
      availableFunds: '-500.00',
      excessLiquidity: '-200.00',
      imdUsd: '200.00',
      hasImd: true,
    });
    expect(projectRegTMetrics(null)).toMatchObject({
      nlv: '—',
      elv: '—',
      availableFunds: '—',
      excessLiquidity: '—',
      hasImd: false,
    });

    const partialGreeks: ExecPortfolioGreeks = {
      env: 'PAPER',
      venue: 'LOCAL_SIM',
      computedAtUtcMs: 1_000,
      spySpot: null,
      coveredLegs: 1,
      totalLegs: 2,
      summaryStatus: 'PARTIAL_OR_UNAVAILABLE',
      units: { netDeltaShares: 'SHARES' },
      netDeltaShares: -14.25,
      spyBetaWeightedDelta: Number.NaN,
      netGammaDollarsPer1Pct: -3.5,
      netThetaDollarsPerDay: 18.4,
      netVegaDollarsPer1VolPt: -11.2,
      netVannaDollarsPer1VolPt: null,
      netCharmDollarsPerDay: null,
      positions: [],
    };
    expect(projectPortfolioGreeksSummary(partialGreeks)).toEqual({
      netDelta: '-14.25',
      spyBetaDelta: '—',
      gamma1Pct: '-3.50',
      thetaDay: '18.40',
      vega1Pt: '-11.20',
      coverageText: '1/2 patas',
      status: 'PARTIAL_OR_UNAVAILABLE',
    });

    expect(
      projectFeeBreakdown(
        {
          commissionBaseUsd: '2.00',
          exchangeFeeUsd: '-0.40',
          occFeeUsd: '0.00',
          orfFeeUsd: '0.03',
          catFeeUsd: '0.01',
          tafFeeUsd: '0.00',
          sec31FeeUsd: '0.02',
          regulatoryFeeUsd: '0.06',
          totalFeeUsd: '1.66',
          commissionBaseMicros: '2000000',
          totalFeeMicros: '1660000',
        },
        null,
      ),
    ).toMatchObject({
      baseUsd: '2.00',
      exchangeUsd: '-0.40',
      regulatoryUsd: '0.06',
      oneWayTotalUsd: '1.66',
      roundTripTotalUsd: '—',
    });

    expect(
      projectLotEfficiency({
        lots1RoundTripFeeUsd: '4.10',
        lots2PerLotRoundTripFeeUsd: '2.10',
        lots1PctOfCredit: 13.67,
        lots2PctOfCredit: 7.0,
        warnAbove12Pct: true,
      }),
    ).toEqual({
      lots1FeeUsd: '4.10',
      lots2PerLotFeeUsd: '2.10',
      lots1PctText: '13.7%',
      lots2PctText: '7.0%',
      warnAbove12Pct: true,
    });
    expect(
      projectLotEfficiency({
        lots1RoundTripFeeUsd: '4.10',
        lots2PerLotRoundTripFeeUsd: '2.10',
        lots1PctOfCredit: null,
        lots2PctOfCredit: null,
        warnAbove12Pct: false,
      }),
    ).toMatchObject({
      lots1PctText: '—',
      lots2PctText: '—',
      warnAbove12Pct: false,
    });

    const sortedAlerts = projectRiskAlertItems([
      {
        alertId: 'a-warn',
        kind: 'EARLY_ASSIGNMENT_WARN',
        severity: 'WARN',
        underlying: 'AAPL',
        strategyId: 'st-aapl',
        message: 'Ex-div tomorrow',
        occurredAtUtcMs: 2_000,
      },
      {
        alertId: 'a-crit',
        kind: 'PIN_RISK_CRITICAL',
        severity: 'CRITICAL',
        underlying: 'SPY',
        strategyId: 'st-spy',
        message: 'Spot pinned at short strike',
        occurredAtUtcMs: 1_000,
      },
    ]);
    expect(sortedAlerts.map((item) => item.alert.alertId)).toEqual(['a-crit', 'a-warn']);
    expect(sortedAlerts[0]).toMatchObject({
      tone: 'critical',
      canPreloadClose: true,
      actionLabel: 'Pre-cargar cierre Pin Risk',
    });
    expect(sortedAlerts[1]).toMatchObject({
      tone: 'warn',
      canPreloadClose: true,
      actionLabel: 'Pre-cargar cierre Ex-Div T-1',
    });

    expect(
      journalV2Meta({
        order_id: 'ord-j-1',
        venue: 'LOCAL_SIM',
        feesMicros: '2150000',
        context_json: JSON.stringify({ v22VrpRegime: 'RICH_IV' }),
      }),
    ).toEqual({
      venue: 'LOCAL_SIM',
      totalFeeUsd: '2.15',
      feeBreakdown: null,
      v22VrpRegime: 'RICH_IV',
    });
    expect(journalV2Meta({ order_id: 'ord-j-2', context_json: '{"v22VrpRegime":null}' })).toEqual({
      venue: '—',
      totalFeeUsd: '—',
      feeBreakdown: null,
      v22VrpRegime: '—',
    });

    // Slippage tone convention: LOCAL_SIM/IBKR use cost-sign (<0 improvement, >0 concession), Alpaca/legacy preserves inverse
    expect(journalView({ order_id: 's-conc', venue: 'LOCAL_SIM', slippage_vs_mid_usd: '24.00' })).toMatchObject({
      tone: 'concession',
    });
    expect(journalView({ order_id: 's-imp', venue: 'LOCAL_SIM', slippage_vs_mid_usd: '-10.00' })).toMatchObject({
      tone: 'improvement',
    });
    expect(journalView({ order_id: 'a-imp', venue: 'ALPACA_PAPER', slippage_vs_mid_usd: '24.00' })).toMatchObject({
      tone: 'improvement',
    });
    expect(journalView({ order_id: 'a-conc', slippage_vs_mid_usd: '-10.00' })).toMatchObject({
      tone: 'concession',
    });

    // Controlled datetime-local formatting helper
    expect(formatLocalDateTimeInput(null)).toBe('');
    expect(formatLocalDateTimeInput(Number.NaN)).toBe('');
    const sampleDt = Date.UTC(2026, 11, 18, 18, 30, 0);
    expect(formatLocalDateTimeInput(sampleDt)).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
  });

  it('validates TRAILING_TP XOR config, SPOT_TRIGGER modes, isExecRuleEnabled and selectExecByTicker', async () => {
    const storeMod = (await import(/* @vite-ignore */ STORE_SPEC)) as StoreModuleExports;
    const now = Date.parse('2026-12-16T15:00:00Z');
    const base = ruleDraft('combo-spy-1');

    // TRAILING_TP XOR: neither OR both rejected
    expect(validateRuleDraft({ ...base, ruleKind: 'TRAILING_TP' }, now)).toMatchObject({ ok: false });
    expect(
      validateRuleDraft({
        ...base,
        ruleKind: 'TRAILING_TP',
        trailingOffsetUsd: '0.25',
        trailingPctBps: '1500',
      }, now),
    ).toMatchObject({ ok: false });
    expect(
      validateRuleDraft({
        ...base,
        ruleKind: 'TRAILING_TP',
        trailingPctBps: '2500',
        activationProfitUsd: '0.20',
        ocaGroupId: 'oca-spy-exit',
      }, now),
    ).toMatchObject({
      ok: true,
      fields: {
        ruleKind: 'TRAILING_TP',
        triggerMode: 'COMBO_MARK',
        ocaGroupId: 'oca-spy-exit',
        trailingOffsetUsd: null,
        trailingPctBps: 2500,
        activationProfitUsd: '0.20',
      },
    });

    // SPOT_TRIGGER: TICK_SPOT vs BAR_CLOSE
    expect(
      validateRuleDraft({
        ...base,
        ruleKind: 'SPOT_TRIGGER',
        triggerMode: 'TICK_SPOT',
        anchor: 'PUT_WALL',
        direction: 'BELOW',
        level: '590.50',
        debounceMs: '1500',
        hysteresisBps: '15',
        ocaGroupId: 'oca-spy-exit',
      }, now),
    ).toMatchObject({
      ok: true,
      fields: {
        ruleKind: 'SPOT_TRIGGER',
        triggerMode: 'TICK_SPOT',
        debounceMs: 1500,
        hysteresisBps: 15,
        structural: { anchor: 'PUT_WALL', timeframe: null, direction: 'BELOW', level: '590.50' },
      },
    });

    expect(isExecRuleEnabled({ enabled: true })).toBe(true);
    expect(isExecRuleEnabled({ enabled: 1 })).toBe(true);
    expect(isExecRuleEnabled({ enabled: 0 })).toBe(false);
    expect(isExecRuleEnabled({ enabled: false })).toBe(false);

    const view = makeBaseExecState({
      positions: {
        env: 'PAPER',
        venue: 'LOCAL_SIM',
        combos: [
          {
            strategyId: 'st-spy-1',
            source: 'LEDGER',
            strategyType: 'BULL_PUT_CREDIT',
            underlying: 'SPY',
            expiration: '2026-12-18',
            openQty: 1,
            legs: [{ symbol: 'SPY261218P00595000', side: 'sell', ratioQty: 1 }],
            entryNetPriceSigned: '0.80',
          },
          {
            strategyId: 'st-qqq-1',
            source: 'LEDGER',
            strategyType: 'BEAR_CALL_CREDIT',
            underlying: 'QQQ',
            expiration: '2026-12-18',
            openQty: 1,
            legs: [{ symbol: 'QQQ261218C00520000', side: 'sell', ratioQty: 1 }],
            entryNetPriceSigned: '0.90',
          },
        ],
        collateral: [
          { assetClass: 'us_equity', symbol: 'US:SPY', signedQty: '100', averageEntryPrice: '595.00' },
          { assetClass: 'us_equity', symbol: 'QQQ', signedQty: '100', averageEntryPrice: '510.00' },
        ],
        ungroupedOptions: [
          { assetClass: 'us_option', symbol: 'O:SPY261218C00610000', signedQty: 1, averageEntryPrice: '1.20', warning: 'NAKED_OR_UNGROUPED_LEG' },
        ],
      },
      orders: [
        {
          orderId: 'ord-spy-1',
          legs: [{ symbol: 'SPY261218P00595000', side: 'buy', ratioQty: 1 }],
        },
        {
          orderId: 'ord-aapl-1',
          symbol: 'AAPL',
        },
      ],
      rules: [
        {
          env: 'PAPER',
          rule_id: 'r-spy',
          strategy_id: 'st-spy-1',
          enabled: true,
          mode: 'SEMI_AUTO',
          tp_close_debit_abs: '0.40',
          sl_close_debit_abs: null,
          debounce_seconds: 10,
          structural_anchor: null,
          structural_timeframe: null,
          structural_direction: null,
          structural_level: null,
          auto_exec_confirmed_at_utc_ms: null,
          walker_config_json: null,
          triggered_branch: null,
          triggered_at_utc_ms: null,
          last_notice_code: null,
        },
      ],
      riskAlerts: [
        {
          alertId: 'ra-spy',
          kind: 'PIN_RISK_CRITICAL',
          severity: 'CRITICAL',
          underlying: 'SPY',
          strategyId: 'st-spy-1',
          message: 'Pin risk near 595',
          occurredAtUtcMs: 1_000,
        },
      ],
      greeks: {
        env: 'PAPER',
        venue: 'LOCAL_SIM',
        computedAtUtcMs: 1_000,
        spySpot: 600,
        coveredLegs: 2,
        totalLegs: 2,
        summaryStatus: 'COMPLETE',
        units: {},
        netDeltaShares: 120,
        spyBetaWeightedDelta: 120,
        netGammaDollarsPer1Pct: 1,
        netThetaDollarsPerDay: 2,
        netVegaDollarsPer1VolPt: 3,
        netVannaDollarsPer1VolPt: 0,
        netCharmDollarsPerDay: 0,
        positions: [
          {
            id: 'p1',
            assetClass: 'US_EQUITY',
            symbol: 'SPY',
            underlying: 'SPY',
            signedQty: 100,
            multiplier: 1,
            status: 'OK',
            model: 'SPOT_DELTA_1',
            deltaShares: 100,
            spyBetaWeightedDelta: 100,
            gammaDollarsPer1Pct: 0,
            thetaDollarsPerDay: 0,
            vegaDollarsPer1VolPt: 0,
            vannaDollarsPer1VolPt: 0,
            charmDollarsPerDay: 0,
          },
          {
            id: 'p2',
            assetClass: 'US_OPTION',
            symbol: 'SPY261218P00595000',
            underlying: 'SPY',
            signedQty: -1,
            multiplier: 100,
            status: 'OK',
            model: 'AMERICAN_CRR',
            deltaShares: 20,
            spyBetaWeightedDelta: 20,
            gammaDollarsPer1Pct: 1,
            thetaDollarsPerDay: 2,
            vegaDollarsPer1VolPt: 3,
            vannaDollarsPer1VolPt: 0,
            charmDollarsPerDay: 0,
          },
        ],
      },
    });
    const spySlice = storeMod.selectExecByTicker(view, 'US:spy');
    expect(spySlice.ticker).toBe('SPY');
    expect(spySlice.combos).toHaveLength(1);
    expect(spySlice.collateral).toHaveLength(1);
    expect(spySlice.ungroupedOptions).toHaveLength(1);
    expect(spySlice.orders.map((o) => o.orderId)).toEqual(['ord-spy-1']);
    expect(spySlice.rules.map((r) => r.rule_id)).toEqual(['r-spy']);
    expect(spySlice.alerts.map((a) => a.alertId)).toEqual(['ra-spy']);
    expect(spySlice.netDeltaShares).toBe(120);
    expect(spySlice.spyBetaWeightedDelta).toBe(120);
  });
});

describe('EXEC-V2-P4 Backend & End-to-End Store/Client Integration', () => {
  it('exposes venueCapabilities, roundTripFeeBreakdown (flipped exit), lotEfficiency (>12%), quoteQuality, cobTelemetry WS/REST & ?venue= journal filter', async () => {
    const storeMod = (await import(/* @vite-ignore */ STORE_SPEC)) as StoreModuleExports;
    const origin = 'http://127.0.0.1:5173';
    let tsMs = Date.now();
    const hrStart = 50_000_000_000n;
    const startWall = tsMs;
    const spyLong = 'SPY270219P00590000';
    const spyShort = 'SPY270219P00595000';

    const optionSnapshots = new Map<string, LiveOptionQuoteSnapshot>([
      [
        toOpra(spyLong),
        {
          symbol: toOpra(spyLong),
          underlying: 'SPY',
          time: Math.floor(tsMs / 1_000),
          bid: 0.0,
          ask: 0.35,
          mid: null,
          last: 0.35,
          size: 5,
          bidSize: 0,
          askSize: 25,
          quoteTimestampMs: tsMs,
          quoteTimestamp: Math.floor(tsMs / 1_000),
          quoteSeq: 1,
          quoteQuality: 'ONE_SIDED_ZERO_BID',
          tradeTimestampMs: tsMs,
          tradeTimestamp: Math.floor(tsMs / 1_000),
          tradeVolume: 5,
          tradeCount: 3,
        },
      ],
      [
        toOpra(spyShort),
        {
          symbol: toOpra(spyShort),
          underlying: 'SPY',
          time: Math.floor(tsMs / 1_000),
          bid: 5.9,
          ask: 6.1,
          mid: 6.0,
          last: 6.0,
          size: 8,
          bidSize: 18,
          askSize: 18,
          quoteTimestampMs: tsMs,
          quoteTimestamp: Math.floor(tsMs / 1_000),
          quoteSeq: 1,
          quoteQuality: 'VALID_TWO_SIDED',
          tradeTimestampMs: tsMs,
          tradeTimestamp: Math.floor(tsMs / 1_000),
          tradeVolume: 8,
          tradeCount: 4,
        },
      ],
    ]);

    const runtime = new MarketRuntime({
      apiKey: '',
      enableWs: false,
      nowMsFn: () => tsMs,
    });
    const tradeCountBySymbol = new Map<string, number>([
      [spyLong, 10],
      [spyShort, 10],
    ]);

    const port: LivePricingRuntimePort = {
      getLiveOptionQuoteSnapshot: (sym) => optionSnapshots.get(toOpra(sym)),
      getLiveUnderlyingQuote: (sym) =>
        sym.trim().toUpperCase() === 'SPY'
          ? { symbol: 'SPY', price: 602.0, asOfUtcMs: tsMs }
          : undefined,
      fetchOptionsUnifiedSnapshot: () => Promise.resolve({ stocks: [], options: [] }),
      nowWallMs: () => tsMs,
      hrtimeNs: () => hrStart + BigInt(tsMs - startWall) * 1_000_000n,
    };
    const pricing = new LivePricingService(port, {
      maxQuoteAgeMs: 60_000,
    });
    const simStore = new ExecStoreV2(':memory:');
    const journal = new JournalStore(':memory:');
    cleanups.push(() => {
      simStore.close();
      journal.close();
    });

    // Seed 1 historical filled ALPACA_PAPER row in journal to test ?venue=ALL merging & slippage sign normalization
    // Alpaca convention: credit mid = -1.10, credit fill = -1.20 => collected $0.10 extra credit => +10.00 USD improvement
    journal.upsertStrategy({
      env: 'PAPER',
      strategyId: 'alpaca-st-1',
      source: 'LEDGER',
      underlying: 'SPY',
      strategyType: 'BULL_PUT_CREDIT',
      expiration: '2027-02-19',
      initialQty: 1,
      openQty: 1,
      openedAtUtcMs: tsMs - 60_000,
      status: 'OPEN',
      entryPriceSigned: '1.10',
      legs: [{ symbol: spyShort, side: 'sell', ratioQty: 1 }],
      contextSnapshot: null,
    });
    journal.registerOrder({
      orderId: 'alpaca-hist-1',
      env: 'PAPER',
      strategyId: 'alpaca-st-1',
      action: 'OPEN',
      alpacaOrderId: 'alpaca-brk-1',
      clientOrderId: 'cli-alpaca-1',
      qty: 1,
      submittedAtUtcMs: tsMs - 60_000,
      midAtClickSigned: '-1.10',
      naturalAtClickSigned: '-1.00',
      initialLimitSigned: '-1.10',
      legs: [{ symbol: spyShort, side: 'sell', ratioQty: 1 }],
      contextSnapshot: null,
    });
    journal.recordFill('alpaca-hist-1', {
      alpacaOrderId: 'alpaca-brk-1',
      filledQty: 1,
      avgFillPriceSigned: '-1.20',
      occurredAtUtcMs: tsMs - 55_000,
    });

    const localSim = new LocalSimBroker({
      store: simStore,
      pricing,
      pinning: runtime,
      nowMs: () => tsMs,
      env: { VITEST: 'true', EXEC_LOCAL_SIM_INITIAL_CASH_USD: '10000' },
      config: {
        latencyMs: 0,
        seed: 1234,
        allowOpeningWindowForTest: true,
      },
      getLegTradeCount60s: (sym) => tradeCountBySymbol.get(sym),
    });

    const configNoAlpaca = loadAlpacaConfig({ VITEST: 'true' });
    const execNoAlpaca = createDefaultExecutionService({ VITEST: 'true' }, runtime);
    cleanups.push(() => execNoAlpaca.close());
    expect(execNoAlpaca.health().venueCapabilities).toEqual({
      localSim: true,
      alpacaPaper: false,
      alpacaLive: false,
      ibkrPaper: false,
      ibkrLive: false,
    });

    const alpacaReadyEnv = {
      VITEST: 'true',
      ALPACA_PAPER_KEY_ID: 'PKTEST_EXEC_V2',
      ALPACA_PAPER_SECRET_KEY: 'SKTEST_EXEC_V2',
      EXEC_ALLOW_LIVE: 'false',
    };
    const alpacaCfg = loadAlpacaConfig(alpacaReadyEnv);
    const expirationDaemon = new ExpirationRiskDaemon({
      broker: localSim,
      store: simStore,
      pricing,
      nowMs: () => tsMs,
    });
    const sessionLifecycleDaemon = new SessionLifecycleDaemon({
      store: simStore,
      broker: localSim,
      pinning: runtime,
      nowMs: () => tsMs,
    });
    const service = new ExecutionService({
      config: alpacaCfg,
      pricing: new AlpacaPricingService({
        fetchOptionChain: () => Promise.resolve([]),
        fetchOptionQuotesByOcc: () => Promise.resolve({}),
        nowSec: () => Math.floor(tsMs / 1_000),
      } as unknown as ConstructorParameters<typeof AlpacaPricingService>[0]),
      broker: new AlpacaBrokerClient(configNoAlpaca),
      journal,
      defaultVenue: 'LOCAL_SIM',
      localSim,
      simStore,
      livePricing: pricing,
      expirationDaemon,
      sessionLifecycleDaemon,
      pinning: runtime,
      simMatchIntervalMs: 0,
    });
    cleanups.push(() => service.close());

    const server = createHttpWsServer({
      host: '127.0.0.1',
      port: 0,
      runtime,
      executionService: service,
      env: { ALLOWED_ORIGINS: origin },
      startRuntimeWs: false,
      enableBackgroundWarmup: false,
    });
    cleanups.push(() => server.stop());
    const addr = await server.start();
    const base = `http://127.0.0.1:${String(addr.port)}`;

    const ws = new WebSocket(`${base.replace('http:', 'ws:')}/ws/exec`, { origin });
    const wsEvents: ExecWsEventDto[] = [];
    ws.on('message', (raw: Buffer) => {
      wsEvents.push(JSON.parse(raw.toString()) as ExecWsEventDto);
    });
    await once(ws, 'open');
    cleanups.push(() => {
      ws.close();
    });

    const realFetch = globalThis.fetch.bind(globalThis);
    vi.stubGlobal('fetch', (input: string | URL | { readonly url: string }, init?: RequestInit) => {
      const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const resolvedUrl = rawUrl.startsWith('/') ? `${base}${rawUrl}` : rawUrl;
      const headers = new Headers(init?.headers);
      if (!headers.has('origin')) headers.set('origin', origin);
      return realFetch(resolvedUrl, { ...init, headers });
    });

    // 1. Account & venueCapabilities + honest IBKR_PAPER / IBKR_LIVE errors
    const acc = await alpacaExecClient.account(new AbortController().signal);
    expect(acc.venue).toBe('LOCAL_SIM');
    expect(acc.venueCapabilities).toEqual({
      localSim: true,
      alpacaPaper: true,
      alpacaLive: false,
      ibkrPaper: false,
      ibkrLive: false,
    });
    expect(acc.netLiquidationUsd).toBe('10000.00');
    expect(acc.availableFundsUsd).toBe('10000.00');

    await storeMod.changeExecutionVenue('IBKR_PAPER');
    await expect(alpacaExecClient.setVenue('IBKR_PAPER')).rejects.toMatchObject({
      status: 409,
      code: 'VENUE_NOT_IMPLEMENTED',
    });
    await expect(alpacaExecClient.setVenue('IBKR_LIVE')).rejects.toMatchObject({
      status: 409,
      code: 'LIVE_NOT_ARMED',
    });

    // 2. Preview BULL_PUT_CREDIT with ONE_SIDED_ZERO_BID wing + verify flipped-side roundTripFeeBreakdown & >12% lotEfficiency warning
    const previewCredit: ExecPreview = await alpacaExecClient.preview({
      env: 'PAPER',
      action: 'OPEN',
      strategyType: 'BULL_PUT_CREDIT',
      underlying: 'SPY',
      qty: 1,
      legs: [
        { symbol: spyShort, side: 'sell', ratioQty: 1 },
        { symbol: spyLong, side: 'buy', ratioQty: 1 },
      ],
      priceType: 'CREDIT',
      limitPriceAbs: '0.25',
    });
    expect(previewCredit.isValid).toBe(true);
    expect(previewCredit.venue).toBe('LOCAL_SIM');
    expect(previewCredit.resolvedLegs[0]).toMatchObject({
      symbol: spyShort,
      quoteQuality: 'VALID_TWO_SIDED',
      bidSize: 18,
      askSize: 18,
    });
    expect(previewCredit.resolvedLegs[1]).toMatchObject({
      symbol: spyLong,
      quoteQuality: 'ONE_SIDED_ZERO_BID',
      bidSize: 0,
      askSize: 25,
    });

    const tradeDate = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/New_York',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(Date.now());
    const entryFees = computeIbkrComboExecutionFees({
      filledOrderQty: 1,
      tradeDate,
      exchangeProfile: 'PRO_RATA_NEUTRAL',
      legs: [
        { symbol: spyShort, assetClass: 'US_OPTION', side: 'sell', ratioQty: 1, fillPriceMicros: 6_100_000n, multiplier: 100 },
        { symbol: spyLong, assetClass: 'US_OPTION', side: 'buy', ratioQty: 1, fillPriceMicros: 350_000n, multiplier: 100 },
      ],
    }).orderFees;
    const exitFeesFlipped = computeIbkrComboExecutionFees({
      filledOrderQty: 1,
      tradeDate,
      exchangeProfile: 'PRO_RATA_NEUTRAL',
      legs: [
        { symbol: spyShort, assetClass: 'US_OPTION', side: 'buy', ratioQty: 1, fillPriceMicros: 6_100_000n, multiplier: 100 },
        { symbol: spyLong, assetClass: 'US_OPTION', side: 'sell', ratioQty: 1, fillPriceMicros: 350_000n, multiplier: 100 },
      ],
    }).orderFees;
    expect(previewCredit.feeBreakdown?.totalFeeMicros).toBe(entryFees.totalFeeMicros.toString());
    expect(previewCredit.roundTripFeeBreakdown?.totalFeeMicros).toBe(
      (entryFees.totalFeeMicros + exitFeesFlipped.totalFeeMicros).toString(),
    );
    expect(entryFees.regulatoryFeeMicros).not.toBe(exitFeesFlipped.regulatoryFeeMicros);
    expect(previewCredit.lotEfficiency).toMatchObject({
      warnAbove12Pct: true,
    });
    expect(previewCredit.lotEfficiency?.lots1PctOfCredit ?? 0).toBeGreaterThan(12);

    // Verify 1-leg LONG_SINGLE + 0.00 DEBIT omits lotEfficiency % cleanly
    const previewDebitZero = await alpacaExecClient.preview({
      env: 'PAPER',
      action: 'OPEN',
      strategyType: 'CUSTOM_DEFINED',
      underlying: 'SPY',
      qty: 1,
      legs: [{ symbol: spyLong, side: 'buy', ratioQty: 1 }],
      priceType: 'DEBIT',
      limitPriceAbs: '0.00',
    });
    expect(previewDebitZero.isValid).toBe(true);
    expect(previewDebitZero.lotEfficiency).toMatchObject({
      lots1PctOfCredit: null,
      lots2PctOfCredit: null,
      warnAbove12Pct: false,
    });

    // 3. Submit passive CREDIT order with alpha_eff <= 0 -> waits deterministically in COB queue, inspect active orders & deduplicated order_cob_tick WS
    const prevPassive = await alpacaExecClient.preview({
      env: 'PAPER',
      action: 'OPEN',
      strategyType: 'BULL_PUT_CREDIT',
      underlying: 'SPY',
      qty: 1,
      legs: [
        { symbol: spyShort, side: 'sell', ratioQty: 1 },
        { symbol: spyLong, side: 'buy', ratioQty: 1 },
      ],
      priceType: 'CREDIT',
      limitPriceAbs: '6.09',
      walkerConfig: {
        enabled: true,
        startAt: 'CUSTOM',
        stepSize: '0.05',
        intervalSeconds: 10,
        maxConcessionFromStart: '0.20',
        hardPriceCapAbs: '5.80',
        cancelOnCap: false,
      },
    });
    expect(prevPassive.isValid).toBe(true);
    if (prevPassive.previewToken === null) {
      throw new Error('Expected non-null previewToken');
    }
    const subPassive = await alpacaExecClient.submit(prevPassive.previewToken, 'PAPER', 'p4-passive-cob-1');
    tsMs = Math.max(tsMs, Date.now() + 50);

    // Run 2 identical pulses -> deduplicated inside cooldown, and verify orders/active carries cobTelemetry
    await localSim.evaluateWorkingOrders(tsMs + 100);
    await localSim.evaluateWorkingOrders(tsMs + 200);
    const activeOrders = await alpacaExecClient.activeOrders(new AbortController().signal);
    expect(activeOrders.orders).toHaveLength(1);
    expect(activeOrders.orders[0]?.cobTelemetry).toBeDefined();
    expect(activeOrders.orders[0]?.cobTelemetry?.revision).toBe(1);
    expect(['COB_EVALUATED', 'COB_COOLDOWN']).toContain(activeOrders.orders[0]?.cobTelemetry?.queueState);

    await vi.waitFor(() => {
      expect(wsEvents.some((e) => e.type === 'order_cob_tick' && e.orderId === subPassive.orderId)).toBe(true);
    });
    const cobWsTicksForOrder = wsEvents.filter((e) => e.type === 'order_cob_tick' && e.orderId === subPassive.orderId);
    expect(cobWsTicksForOrder.length).toBeLessThanOrEqual(2);

    // Without WS nu_60 -> queueState becomes AWAITING_WS_ACTIVITY and pFill/x0 MUST be null (never 0)
    tradeCountBySymbol.delete(spyShort);
    tsMs += 600;
    await localSim.evaluateWorkingOrders(tsMs);
    const activeNoWs = await alpacaExecClient.activeOrders(new AbortController().signal);
    expect(activeNoWs.orders[0]?.cobTelemetry).toMatchObject({
      queueState: 'AWAITING_WS_ACTIVITY',
      x0: null,
      pFill: null,
    });

    // 3b. Submit 1 immediate filled LOCAL_SIM order to verify normalized ?venue=ALL metrics (SIM + Alpaca signs harmonized)
    // Restore WS activity on spyShort; with ask=6.10 bid=5.90 on spyShort and ask=0.35 bid=0.00 (ONE_SIDED_ZERO_BID) on spyLong:
    // P_nat = -5.55, P_pass = -6.10 => pMid = -5.825. Crossing natural at 5.52 gives alpha_eff >= 1.0 (fills deterministically at P_nat = -5.55 => +27.50 concession).
    tradeCountBySymbol.set(spyShort, 10);
    const prevFilledSim = await alpacaExecClient.preview({
      env: 'PAPER',
      action: 'OPEN',
      strategyType: 'BULL_PUT_CREDIT',
      underlying: 'SPY',
      qty: 1,
      legs: [
        { symbol: spyShort, side: 'sell', ratioQty: 1 },
        { symbol: spyLong, side: 'buy', ratioQty: 1 },
      ],
      priceType: 'CREDIT',
      limitPriceAbs: '5.52',
    });
    expect(prevFilledSim.isValid).toBe(true);
    if (prevFilledSim.previewToken === null) {
      throw new Error('Expected previewToken for filled sim order');
    }
    const subFilledSim = await alpacaExecClient.submit(prevFilledSim.previewToken, 'PAPER', 'p4-filled-sim-1');
    tsMs = Math.max(tsMs, Date.now() + 50);
    await localSim.evaluateWorkingOrders(tsMs);

    // 4. Test ?venue= filter on GET /api/v1/exec/journal (LOCAL_SIM, ALPACA_PAPER, ALL, IBKR_PAPER, and 400 on invalid)
    const jLocal = await realFetch(`${base}/api/v1/exec/journal?venue=LOCAL_SIM`, { headers: { origin } });
    expect(jLocal.status).toBe(200);
    const jLocalJson = (await jLocal.json()) as { venue: string; entries: Array<{ order_id: string; venue?: string }> };
    expect(jLocalJson.venue).toBe('LOCAL_SIM');
    expect(jLocalJson.entries.some((r) => r.order_id === subPassive.orderId)).toBe(true);
    expect(jLocalJson.entries.some((r) => r.order_id === subFilledSim.orderId)).toBe(true);
    expect(jLocalJson.entries.some((r) => r.order_id === 'alpaca-hist-1')).toBe(false);

    const jAlpaca = await realFetch(`${base}/api/v1/exec/journal?venue=ALPACA_PAPER`, { headers: { origin } });
    expect(jAlpaca.status).toBe(200);
    const jAlpacaJson = (await jAlpaca.json()) as {
      venue: string;
      entries: Array<{ order_id: string; slippage_vs_mid_usd?: string }>;
      metrics: { netSlippageVsMidUsd: string; totalFilledOrders: number; pctFilledAtOrBetterThanMid: number | null };
    };
    expect(jAlpacaJson.venue).toBe('ALPACA_PAPER');
    expect(jAlpacaJson.entries.map((r) => r.order_id)).toEqual(['alpaca-hist-1']);
    expect(jAlpacaJson.metrics).toMatchObject({
      totalFilledOrders: 1,
      netSlippageVsMidUsd: '10.00',
      pctFilledAtOrBetterThanMid: 100,
    });

    const jAll = await realFetch(`${base}/api/v1/exec/journal?venue=ALL`, { headers: { origin } });
    expect(jAll.status).toBe(200);
    const jAllJson = (await jAll.json()) as {
      venue: string;
      entries: Array<{ order_id: string; venue?: string }>;
      metrics: { netSlippageVsMidUsd: string; totalFilledOrders: number; pctFilledAtOrBetterThanMid: number | null };
    };
    expect(jAllJson.venue).toBe('ALL');
    expect(jAllJson.entries.map((r) => r.order_id)).toEqual([subFilledSim.orderId, subPassive.orderId, 'alpaca-hist-1']);
    // 1 filled SIM (+27.50 concession) + 1 filled Alpaca (+10.00 improvement => -10.00 cost) = +17.50 net cost concession, 50% at/better!
    expect(jAllJson.metrics).toMatchObject({
      totalFilledOrders: 2,
      netSlippageVsMidUsd: '17.50',
      pctFilledAtOrBetterThanMid: 50,
    });

    const jIbkrPaper = await realFetch(`${base}/api/v1/exec/journal?venue=IBKR_PAPER`, { headers: { origin } });
    expect(jIbkrPaper.status).toBe(200);
    const jIbkrPaperJson = (await jIbkrPaper.json()) as { entries: unknown[]; total: number };
    expect(jIbkrPaperJson).toMatchObject({ total: 0, entries: [] });

    const jInvalid = await realFetch(`${base}/api/v1/exec/journal?venue=INVALID_VENUE`, { headers: { origin } });
    expect(jInvalid.status).toBe(400);

    // 5. Store end-to-end methods: refreshAlpacaExec, updateSimConfig, riskAlerts, greeks, resetSimAccount -> verify busy===null & journalRevision bump
    await storeMod.refreshAlpacaExec();
    await storeMod.updateSimConfig({ exchangeProfile: 'CONSERVATIVE_TAKER' });
    const riskAlertsResp = await alpacaExecClient.riskAlerts();
    expect(riskAlertsResp.venue).toBe('LOCAL_SIM');
    expect('oratsQuota' in riskAlertsResp).toBe(true);
    const greeksResp = await alpacaExecClient.greeks();
    expect(greeksResp.venue).toBe('LOCAL_SIM');

    const journalRevBeforeReset = storeMod.getAlpacaExecState().journalRevision;
    await storeMod.resetSimAccount('11337.86');
    expect(storeMod.getAlpacaExecState().busy).toBeNull();
    expect(storeMod.getAlpacaExecState().journalRevision).toBe(journalRevBeforeReset + 1);

    // Subsequent store action must NOT be blocked by a stale busy='sim-reset'
    await storeMod.updateSimConfig({ exchangeProfile: 'PASSIVE_MAKER' });
    const accAfterReset = await alpacaExecClient.account(new AbortController().signal);
    expect(accAfterReset.netLiquidationUsd).toBe('11337.86');
    expect(accAfterReset.simConfig?.initialCashUsd).toBe('11337.86');
    expect(accAfterReset.simConfig?.exchangeProfile).toBe('PASSIVE_MAKER');

    await expect(
      storeMod.preloadRiskAlertClose({
        alertId: 'ra-missing',
        kind: 'PIN_RISK_CRITICAL',
        severity: 'CRITICAL',
        underlying: 'SPY',
        strategyId: 'nonexistent-strategy',
        message: 'Pin test',
        occurredAtUtcMs: tsMs,
      }),
    ).resolves.toBeUndefined();
  });
});

describe('EXEC-V2-P4 SSR Rendering (renderToStaticMarkup) & Perf-3 Code-Splitting Isolation', () => {
  it('renders empty INITIAL state cleanly with — placeholders and zero NaN leaks', async () => {
    const modMod = (await import(/* @vite-ignore */ MODULE_SPEC)) as { AlpacaExecutionModule: unknown };
    const winMod = (await import(/* @vite-ignore */ FLOATING_SPEC)) as { AlpacaFloatingExecWindow: unknown };

    ssrStoreOverride.value = null;
    const modHtml = reactDomServer.renderToStaticMarkup(reactRuntime.createElement(modMod.AlpacaExecutionModule, null));
    expect(modHtml).not.toContain('NaN');
    expect(modHtml).toContain('LOCAL_SIM');
    expect(modHtml).toContain('—');
    expect(modHtml).toContain('tabular-nums');

    const winHtml = reactDomServer.renderToStaticMarkup(
      reactRuntime.createElement(winMod.AlpacaFloatingExecWindow, { openStation: () => undefined }),
    );
    expect(winHtml).toBe('');
  });

  it('renders populated LOCAL_SIM & IBKR_LIVE states across all P4 components accurately', async () => {
    const modMod = (await import(/* @vite-ignore */ MODULE_SPEC)) as { AlpacaExecutionModule: unknown };
    const winMod = (await import(/* @vite-ignore */ FLOATING_SPEC)) as {
      AlpacaFloatingExecWindow: unknown;
      AlpacaGlobalChrome: unknown;
    };
    const ticketMod = (await import(/* @vite-ignore */ TICKET_SPEC)) as {
      AlpacaMlegTicketBuilder: unknown;
      ExecPreviewPanel: unknown;
    };
    const walkersMod = (await import(/* @vite-ignore */ WALKERS_SPEC)) as { ActiveWalkersPanel: unknown };
    const journalMod = (await import(/* @vite-ignore */ JOURNAL_SPEC)) as { ExecutionJournalPanel: unknown };
    const rulesMod = (await import(/* @vite-ignore */ RULES_SPEC)) as {
      RuleEditor: unknown;
      SyntheticRulesPanel: unknown;
    };

    const populated: TestExecState = makeBaseExecState({
      windowMode: 'CLOSED',
      venueCapabilities: {
        localSim: true,
        alpacaPaper: false,
        alpacaLive: false,
        ibkrPaper: true,
        ibkrLive: false,
      },
      account: {
        env: 'PAPER',
        venue: 'LOCAL_SIM',
        equity: '10150.00',
        cash: '10400.00',
        buyingPower: '8900.00',
        openDefinedRiskUsd: '500.00',
        openDefinedRiskPct: 4.93,
        wsConnected: true,
        netLiquidationUsd: '10150.00',
        equityWithLoanUsd: '10400.00',
        initialMarginReqUsd: '500.00',
        maintenanceMarginReqUsd: '500.00',
        openOrderReserveUsd: '300.00',
        availableFundsUsd: '9600.00',
        excessLiquidityUsd: '-250.00',
        intradayMarginDeficitUsd: '250.00',
      },
      greeks: {
        env: 'PAPER',
        venue: 'LOCAL_SIM',
        computedAtUtcMs: 1_000,
        spySpot: 600,
        coveredLegs: 2,
        totalLegs: 2,
        summaryStatus: 'COMPLETE',
        units: {},
        netDeltaShares: 12.5,
        spyBetaWeightedDelta: 12.5,
        netGammaDollarsPer1Pct: -4.2,
        netThetaDollarsPerDay: 22.15,
        netVegaDollarsPer1VolPt: -9.8,
        netVannaDollarsPer1VolPt: 0.4,
        netCharmDollarsPerDay: -0.2,
        positions: [],
      },
      riskAlerts: [
        {
          alertId: 'pin-spy-1',
          kind: 'PIN_RISK_CRITICAL',
          severity: 'CRITICAL',
          underlying: 'SPY',
          strategyId: 'st-spy-1',
          message: 'Shock ±1% excede 90% Available Funds',
          occurredAtUtcMs: 2_000,
        },
      ],
      oratsQuota: {
        rateLimitLimit: 1000,
        rateLimitRemaining: 950,
        monthlyQuotaLimit: 100000,
        monthlyQuotaRemaining: 5000,
        effectiveTier: 'LIVE',
      },
      positions: {
        env: 'PAPER',
        venue: 'LOCAL_SIM',
        combos: [
          {
            strategyId: 'st-spy-1',
            source: 'LEDGER',
            strategyType: 'BULL_PUT_CREDIT',
            underlying: 'SPY',
            expiration: '2026-12-18',
            openQty: 1,
            legs: [
              { symbol: 'SPY261218P00595000', side: 'sell', ratioQty: 1 },
              { symbol: 'SPY261218P00590000', side: 'buy', ratioQty: 1 },
            ],
            entryNetPriceSigned: '0.25',
            currentMidCloseDebit: '0.18',
            currentNaturalCloseDebit: '0.25',
            unrealizedPnlMid: '7.00',
            unrealizedPnlNatural: '0.00',
            creditCapturedPct: 28,
          },
        ],
        collateral: [
          {
            assetClass: 'us_equity',
            symbol: 'SPY',
            signedQty: '100',
            averageEntryPrice: '595.00',
            marketValue: '60000.00',
          },
        ],
        ungroupedOptions: [],
      },
      walkers: {
        'ord-w-1': {
          type: 'walker_tick',
          env: 'PAPER',
          orderId: 'ord-w-1',
          occurredAtUtcMs: 1_000,
          step: 2,
          priceType: 'CREDIT',
          status: 'WALKING',
          startPriceAbs: '0.30',
          hardPriceCapAbs: '0.20',
          currentLimitPriceAbs: '0.25',
          filledQty: 0,
          totalQty: 1,
          nextStepAtUtcMs: Date.now() + 8_000,
          deferredReason: null,
          cobTelemetry: {
            alpha: 0.81,
            alphaEff: 0.77,
            x0: 0.58,
            pFill: 0.87,
            qAvail: 15,
            attemptCount: 2,
            revision: 3,
            queueState: 'COB_EVALUATED',
            matchingPolicy: 'CALIBRATED_COB',
            updatedAtUtcMs: 1_000,
          },
        },
      },
      rules: [
        {
          env: 'PAPER',
          venue: 'LOCAL_SIM',
          rule_id: 'rule-trail-1',
          strategy_id: 'st-spy-1',
          ocaGroupId: 'oca-spy-1',
          enabled: true,
          mode: 'SEMI_AUTO',
          ruleKind: 'TRAILING_TP',
          triggerMode: 'COMBO_MARK',
          tp_close_debit_abs: null,
          sl_close_debit_abs: null,
          highWaterMarkUsd: '0.15',
          activationProfitUsd: '0.05',
          trailingArmed: true,
          trailingOffsetUsd: null,
          trailingPctBps: 2000,
          debounce_seconds: 0,
          structural_anchor: null,
          structural_timeframe: null,
          structural_direction: null,
          structural_level: null,
          auto_exec_confirmed_at_utc_ms: null,
          walker_config_json: null,
          triggered_branch: null,
          triggered_at_utc_ms: null,
          last_notice_code: null,
        },
      ],
      preview: {
        env: 'PAPER',
        venue: 'LOCAL_SIM',
        action: 'OPEN',
        strategyId: null,
        resolvedLegs: [
          { symbol: 'SPY261218P00595000', side: 'sell', ratioQty: 1, positionIntent: 'sell_to_open', quoteQuality: 'VALID_TWO_SIDED', bidSize: 10, askSize: 12 },
          { symbol: 'SPY261218P00590000', side: 'buy', ratioQty: 1, positionIntent: 'buy_to_open', quoteQuality: 'ONE_SIDED_ZERO_BID', bidSize: 0, askSize: 20 },
        ],
        qty: 1,
        priceType: 'CREDIT',
        limitPriceAbs: '0.25',
        signedAlpacaLimit: '-0.25',
        maxLoss: '475.00',
        maxProfit: '25.00',
        unlimitedProfit: false,
        breakevens: ['594.75'],
        buyingPowerAfter: '9125.00',
        riskPctOfEquity: 4.68,
        whatIfMargin: {
          ok: true,
          strategyKind: 'VERTICAL_CREDIT',
          initMarginChangeUsd: '500.00',
          maintMarginChangeUsd: '500.00',
          availableFundsAfterUsd: '9125.00',
          excessLiquidityAfterUsd: '9625.00',
          intradayMarginDeficitAfterUsd: '0.00',
        },
        feeBreakdown: {
          commissionBaseUsd: '2.00',
          exchangeFeeUsd: '0.00',
          occFeeUsd: '0.05',
          orfFeeUsd: '0.03',
          catFeeUsd: '0.00',
          tafFeeUsd: '0.01',
          sec31FeeUsd: '0.01',
          regulatoryFeeUsd: '0.10',
          totalFeeUsd: '2.10',
          commissionBaseMicros: '2000000',
          totalFeeMicros: '2100000',
        },
        roundTripFeeBreakdown: {
          commissionBaseUsd: '4.00',
          exchangeFeeUsd: '0.00',
          occFeeUsd: '0.10',
          orfFeeUsd: '0.06',
          catFeeUsd: '0.00',
          tafFeeUsd: '0.02',
          sec31FeeUsd: '0.02',
          regulatoryFeeUsd: '0.20',
          totalFeeUsd: '4.20',
          commissionBaseMicros: '4000000',
          totalFeeMicros: '4200000',
        },
        lotEfficiency: {
          lots1RoundTripFeeUsd: '4.20',
          lots2PerLotRoundTripFeeUsd: '2.15',
          lots1PctOfCredit: 16.8,
          lots2PctOfCredit: 8.6,
          warnAbove12Pct: true,
        },
        warnings: [],
        errors: [],
        isValid: true,
        previewToken: 'prev-tok-p4',
        expiresAtUtcMs: Date.now() + 30_000,
      },
    });
    ssrStoreOverride.value = populated;

    const fullHtml = reactDomServer.renderToStaticMarkup(reactRuntime.createElement(modMod.AlpacaExecutionModule, null));
    expect(fullHtml).not.toContain('NaN');
    expect(fullHtml).toContain('LOCAL_SIM');
    expect(fullHtml).toContain('INTRADAY MARGIN DEFICIT ACTIVO');
    expect(fullHtml).toContain('IMD $250.00');
    expect(fullHtml).toContain('Griegas Sub-Segundo del Portafolio');
    expect(fullHtml).toContain('2/2 patas');
    expect(fullHtml).toContain('PIN_RISK_CRITICAL');
    expect(fullHtml).toContain('Pre-cargar cierre Pin Risk');
    expect(fullHtml).toContain('ORATS Quota');
    expect(fullHtml).toContain('Resetear Sim (USD 10000.00)');
    expect(fullHtml).toContain('Long 1-Leg (Call/Put)');
    expect(fullHtml).toContain('Costos IBKR Pro Tiered');
    expect(fullHtml).toContain('Eficiencia de Lote (1 vs. 2 lotes)');
    expect(fullHtml).toContain('Comisiones &gt; 12 % del crédito');
    expect(fullHtml).toContain('Bid $0.00 · Ala OTM');
    expect(fullHtml).toContain('TRAILING_TP');
    expect(fullHtml).toContain('OCO oca-spy-1');
    expect(fullHtml).toContain('Trailing ARMADO');
    expect(fullHtml).toContain('α / α_eff');
    expect(fullHtml).toContain('0.810 / 0.770');
    expect(fullHtml).toContain('COB evaluando');

    // Quick Desk minimized pill
    ssrStoreOverride.value = { ...populated, windowMode: 'MINIMIZED' };
    const minHtml = reactDomServer.renderToStaticMarkup(
      reactRuntime.createElement(winMod.AlpacaFloatingExecWindow, { openStation: () => undefined }),
    );
    expect(minHtml).toContain('Quick Desk minimizado');
    expect(minHtml).toContain('NLV');
    expect(minHtml).toContain('10150.00');
    expect(minHtml).toContain('Avail');
    expect(minHtml).toContain('9600.00');
    expect(minHtml).toContain('Θ/día');
    expect(minHtml).toContain('22.15');
    expect(minHtml).toContain('Alertas');

    // Permanent red banner under IBKR_LIVE
    ssrStoreOverride.value = { ...populated, venue: 'IBKR_LIVE', windowMode: 'CLOSED' };
    const liveChromeHtml = reactDomServer.renderToStaticMarkup(
      reactRuntime.createElement(winMod.AlpacaGlobalChrome, {
        openStation: () => undefined,
        stationVisible: false,
        openRequest: 0,
      }),
    );
    expect(liveChromeHtml).toContain('MODO LIVE ACTIVO — ÓRDENES REALES EN IBKR');

    // Sub-components direct SSR sanity
    ssrStoreOverride.value = populated;
    const walkerHtml = reactDomServer.renderToStaticMarkup(reactRuntime.createElement(walkersMod.ActiveWalkersPanel, null));
    expect(walkerHtml).toContain('ord-w-1');
    expect(walkerHtml).toContain('rev 3');

    const rulesHtml = reactDomServer.renderToStaticMarkup(reactRuntime.createElement(rulesMod.SyntheticRulesPanel, {}));
    expect(rulesHtml).toContain('HWM');
    expect(rulesHtml).toContain('OCO oca-spy-1');

    const ticketHtml = reactDomServer.renderToStaticMarkup(
      reactRuntime.createElement(ticketMod.AlpacaMlegTicketBuilder, { showPreview: true }),
    );
    expect(ticketHtml).toContain('Time In Force');
    expect(ticketHtml).toContain('OCA Group');

    const previewHtml = reactDomServer.renderToStaticMarkup(reactRuntime.createElement(ticketMod.ExecPreviewPanel, null));
    expect(previewHtml).toContain('Total ida $2.10');
    expect(previewHtml).toContain('Est. ida y vuelta $4.20');

    const journalHtml = reactDomServer.renderToStaticMarkup(
      reactRuntime.createElement(journalMod.ExecutionJournalPanel, { changeEnv: () => undefined }),
    );
    expect(journalHtml).toContain('Filtro de venue en bitácora');
    expect(journalHtml).toContain('Fees Totales ($)');

    // Minimized Quick Desk pill shows '—' (NEVER 0) for Alertas when both riskAlerts and account are null
    ssrStoreOverride.value = makeBaseExecState({
      windowMode: 'MINIMIZED',
      riskAlerts: null,
      account: null,
    });
    const minNullAlertsHtml = reactDomServer.renderToStaticMarkup(
      reactRuntime.createElement(winMod.AlpacaFloatingExecWindow, { openStation: () => undefined }),
    );
    expect(minNullAlertsHtml).toContain('Alertas</span> —');
    expect(minNullAlertsHtml).not.toContain('Alertas</span> <span');

    // Controlled GTD datetime-local input in AlpacaMlegTicketBuilder
    const gtdUtc = Date.UTC(2026, 11, 18, 18, 45, 0);
    ssrStoreOverride.value = makeBaseExecState({
      venue: 'LOCAL_SIM',
      draftTicket: {
        ...makeBaseExecState().draftTicket,
        timeInForce: 'GTD',
        expireAtUtcMs: gtdUtc,
      },
    });
    const gtdTicketHtml = reactDomServer.renderToStaticMarkup(
      reactRuntime.createElement(ticketMod.AlpacaMlegTicketBuilder, { showPreview: false }),
    );
    expect(gtdTicketHtml).toContain('aria-label="Expira GTD"');
    expect(gtdTicketHtml).toContain(`value="${formatLocalDateTimeInput(gtdUtc)}"`);

    // SyntheticRulesPanel + RuleEditor under venue ALPACA_PAPER hides TRAILING_TP, SPOT_TRIGGER, OCA Group and 1m timeframe
    const alpacaCombo = populated.positions?.combos[0];
    ssrStoreOverride.value = makeBaseExecState({
      venue: 'ALPACA_PAPER',
      rules: [],
    });
    const alpacaRulesPanelHtml = reactDomServer.renderToStaticMarkup(
      reactRuntime.createElement(rulesMod.SyntheticRulesPanel, {}),
    );
    expect(alpacaRulesPanelHtml).not.toContain('TRAILING_TP');
    expect(alpacaRulesPanelHtml).not.toContain('SPOT_TRIGGER');

    if (alpacaCombo !== undefined) {
      const alpacaEditorHtml = reactDomServer.renderToStaticMarkup(
        reactRuntime.createElement(rulesMod.RuleEditor, {
          combo: alpacaCombo,
          venue: 'ALPACA_PAPER',
          activate: false,
          pending: false,
          save: () => undefined,
          cancel: () => undefined,
        }),
      );
      expect(alpacaEditorHtml).toContain('BRACKET');
      expect(alpacaEditorHtml).not.toContain('TRAILING_TP');
      expect(alpacaEditorHtml).not.toContain('SPOT_TRIGGER');
      expect(alpacaEditorHtml).not.toContain('Grupo OCO vinculado');

      const simEditorHtml = reactDomServer.renderToStaticMarkup(
        reactRuntime.createElement(rulesMod.RuleEditor, {
          combo: alpacaCombo,
          venue: 'LOCAL_SIM',
          activate: false,
          pending: false,
          save: () => undefined,
          cancel: () => undefined,
        }),
      );
      expect(simEditorHtml).toContain('TRAILING_TP');
      expect(simEditorHtml).toContain('SPOT_TRIGGER');
      expect(simEditorHtml).toContain('Grupo OCO vinculado');
    }
  });

  it('preserves Perf-3 dynamic lazy code-splitting in App.tsx and web/dist/.vite/manifest.json', () => {
    const appSrc = readFileSync(path.resolve(REPO_ROOT, 'web/src/App.tsx'), 'utf8');
    expect(appSrc).not.toMatch(/^\s*import\s+(?!type\b).*components\/execution\//m);
    expect(appSrc).not.toMatch(/^\s*import\s+(?!type\b).*api\/alpacaExecClient/m);
    expect(appSrc).not.toMatch(/^\s*import\s+(?!type\b).*data\/alpacaExecStore/m);
    expect(appSrc).toContain("import('./components/execution/AlpacaExecutionModule')");
    expect(appSrc).toContain("import('./components/execution/AlpacaFloatingExecWindow')");

    const distDir = path.resolve(REPO_ROOT, 'web/dist');
    const manifestPath = path.resolve(distDir, '.vite/manifest.json');
    expect(existsSync(manifestPath)).toBe(true);

    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<
      string,
      {
        readonly file: string;
        readonly name?: string;
        readonly imports?: readonly string[];
      }
    >;

    const collectStaticClosure = (startKey: string): Set<string> => {
      const visited = new Set<string>();
      const queue: string[] = [startKey];
      while (queue.length > 0) {
        const current = queue.shift();
        if (current === undefined || visited.has(current)) continue;
        visited.add(current);
        for (const imp of manifest[current]?.imports ?? []) {
          if (!visited.has(imp)) queue.push(imp);
        }
      }
      return visited;
    };

    const execModKey = Object.keys(manifest).find((k) => k.endsWith('AlpacaExecutionModule.tsx'));
    const execFloatKey = Object.keys(manifest).find((k) => k.endsWith('AlpacaFloatingExecWindow.tsx'));
    expect(execModKey).toBeDefined();
    expect(execFloatKey).toBeDefined();

    const indexClosure = collectStaticClosure('index.html');
    const execModRec = execModKey === undefined ? undefined : manifest[execModKey];
    const execFloatRec = execFloatKey === undefined ? undefined : manifest[execFloatKey];
    if (execModKey !== undefined && execModRec !== undefined) {
      expect(indexClosure.has(execModKey)).toBe(false);
      expect(existsSync(path.resolve(distDir, execModRec.file))).toBe(true);
    }
    if (execFloatKey !== undefined && execFloatRec !== undefined) {
      expect(indexClosure.has(execFloatKey)).toBe(false);
      expect(existsSync(path.resolve(distDir, execFloatRec.file))).toBe(true);
    }
  });
});
