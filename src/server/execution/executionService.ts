import { createHash, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import {
  computeCloseComboQty, computeComboCloseValuation, computeReduceComboQty, computeShadowCalibrationReport,
  computeSpyBetaDeltaHedge, evaluateCompositeRegTMargin, evaluateDefinedRisk, evaluatePortfolioStressMatrix,
  evaluateThetaHarvestScanner, formatMicrosToDecimal, groupOptionPositions, parseDecimalToMicros, parseOccSymbol,
  roundToTickMicros, serializeAlpacaMlegOrder,
} from '../../core/execution/index.js';
import type {
  AlpacaMlegOrder, BrokerPositionInput, BrokerVenue, CobTelemetryDto, ComboPositionViewDto, DryRunPreviewResponseDto,
  EnvMode, ExecWsEventDto, FeeBreakdownMicros, LedgerComboInput, LegIntentInput, LimitWalkerConfigDto, LotEfficiencyDto, Micros,
  NormalizedOrderIntent, NormalizedOrderLeg, OrderIntentRequestDto, ShadowVenue, StagedExitRuleDto, StrategyType,
  StressPositionInput, ThetaHarvestComboInput, VenueCapabilitiesDto,
} from '../../core/execution/index.js';
import {
  validateTrailingTpConfig,
  type SpotTriggerDirection,
} from '../../core/execution/advancedRules.js';
import { computeIbkrComboExecutionFees } from '../../core/execution/ibkrFees.js';
import {
  computePortfolioGreeks,
  PORTFOLIO_GREEKS_UNITS,
  type PortfolioPositionGreeksInput,
} from '../../core/execution/portfolioGreeks.js';
import type { MarginLegSpec } from '../../core/execution/regTMargin.js';
import type { DiscreteCashDividend } from '../../core/options/american.js';
import type { LiveOptionQuoteSnapshot } from '../../core/opraOptionIntegrity.js';
import type { OptionPinMutationResult, PinnedOptionContractsSnapshot } from '../../core/optionSubscriptionPlanner.js';
import type { OratsHybridClient } from '../oratsHybridClient.js';
import type { AlpacaStreamEvent, BrokerRecord } from './alpacaBrokerClient.js';
import { AlpacaBrokerClient, AlpacaHttpError } from './alpacaBrokerClient.js';
import type { AlpacaConfig } from './alpacaConfig.js';
import { loadAlpacaConfig, requireAlpacaProfile } from './alpacaConfig.js';
import { AlpacaPricingService, createMarketRuntimeOpraQuoteProvider } from './alpacaPricingService.js';
import type { OpraQuoteProvider } from './alpacaPricingService.js';
import {
  ExecStoreV2,
  resolveExecV2SqlitePath,
  type RuleKindV2,
  type RuleRecordV2,
  type RuleTriggerModeV2,
  type TriggeredRuleBranchV2,
  type UpsertRuleV2Input,
} from './execStoreV2.js';
import { JournalStore } from './journalStore.js';
import type { RuleBranch, SyntheticRuleInput, WatchedRule } from './journalStore.js';
import { LivePricingService, type LivePricingLegSpec, type LivePricingRuntimePort } from './livePricingService.js';
import { SessionLifecycleDaemon } from './sessionLifecycleDaemon.js';
import { ExpirationRiskDaemon } from './sim/expirationDaemon.js';
import {
  computePostRollStrategyLegs,
  getEtDateTimeParts,
  LocalSimBroker,
  type LocalSimConfig,
} from './sim/localSimBroker.js';
import {
  IbkrAdapterError,
  IbkrBrokerAdapter,
  type IbkrSidecarEvent,
  type IbkrVenue,
} from './ibkr/ibkrBrokerAdapter.js';
import {
  ShadowComparator,
  type SerializedShadowReportDto,
} from './calibration/shadowComparator.js';
import {
  SyntheticWatcher,
  V2RuleWatcher,
  type ClosedBarProvider,
  type RuleNoticeCode,
  type V2ClosedBarProvider,
  type V2ClosedBarTimeframe,
} from './syntheticWatcher.js';
import type { MarketRuntime } from '../marketRuntime.js';
import { LimitWalker, prepareWalker } from './limitWalker.js';
import type { WalkerClock, WalkerPlan } from './limitWalker.js';
import { TRADIER_LIVE_TOKEN_ENV_NAMES, TRADIER_PROD_REST_BASE, TRADIER_WS_BASE } from '../tradierAdapter.js';

export class ExecutionError extends Error {
  public constructor(
    public readonly status: number,
    public readonly code: string,
    public readonly reason?: string,
  ) { super(code); }
}

type Broker = Pick<AlpacaBrokerClient, 'getAccount' | 'listPositions' | 'listOpenOrders' | 'getOrderByClientOrderId'
  | 'submitMlegOrder' | 'replaceOrder' | 'cancelOrder' | 'cancelAllOrders' | 'subscribeTradeUpdates'>;
type Pricing = Pick<AlpacaPricingService, 'priceCombo'>;
type PriceResult = Awaited<ReturnType<Pricing['priceCombo']>>;
type Health = Extract<ExecWsEventDto, { type: 'system_health' }>;
type ExecutionEvent =
  | ExecWsEventDto
  | (Health & {
      readonly ruleNotice: { readonly ruleId: string; readonly strategyId: string; readonly code: RuleNoticeCode };
    })
  | (Extract<ExecWsEventDto, { type: 'rule_triggered' }> & {
      readonly branchV2?: TriggeredRuleBranchV2;
    });
type Session = { readonly env: EnvMode; readonly epoch: number };
type Preview = DryRunPreviewResponseDto & { readonly signedAlpacaLimit: string | null };
type PreviewV2 = Preview & {
  readonly venue?: BrokerVenue;
  readonly netDebitMicros?: string;
  readonly whatIfMargin?: Readonly<Record<string, unknown>>;
  readonly feeBreakdown?: ReturnType<typeof serializeFeeBreakdown>;
  readonly roundTripFeeBreakdown?: ReturnType<typeof serializeFeeBreakdown>;
  readonly lotEfficiency?: LotEfficiencyDto;
  readonly stagedExitRulesCount?: number;
};
type SubmitResult = {
  readonly orderId: string; readonly alpacaOrderId: string; readonly clientOrderId: string;
  readonly walkerId: string | null; readonly status: string;
};
type BrokerUpdate = { readonly row: BrokerRecord; readonly event: string; readonly timestamp: number };
type PendingSuccessor = {
  readonly orderId: string;
  readonly env: EnvMode;
  readonly updates: BrokerUpdate[];
  accept: (row: BrokerRecord) => boolean;
  waiting: boolean;
};
type PreviewEntry = {
  readonly session: Session; readonly venue: BrokerVenue; readonly intent: OrderIntentRequestDto; readonly expires: number;
  readonly intentSha256: string; readonly orderId: string; readonly order: AlpacaMlegOrder;
  readonly strategyId: string; readonly mid: string; readonly natural: string;
  readonly normalizedIntent?: NormalizedOrderIntent;
  readonly midNetDebitMicros?: Micros;
  readonly naturalNetDebitMicros?: Micros;
  readonly stagedExitRules?: readonly UpsertRuleV2Input[];
  sent: boolean; rejected?: boolean; pending?: Promise<SubmitResult>; result?: SubmitResult; idempotencyKey?: string;
  readonly earlyUpdates: BrokerUpdate[];
  readonly walker?: WalkerPlan;
  autoGuard?: () => boolean;
};
type CloseRequest = {
  readonly closePct?: 50 | 100;
  readonly closeQty?: number;
  readonly priceMode: 'MID' | 'NATURAL';
  readonly limitPriceOverrideAbs?: string; readonly walkerConfig?: LimitWalkerConfigDto | null;
  readonly ocaGroupId?: string | null;
  readonly timeInForce?: 'DAY' | 'GTC' | 'IOC' | 'GTD';
  readonly expireAtUtcMs?: number | null;
};

export interface V2RuleUpsertRequest {
  readonly env: EnvMode;
  readonly ruleId: string;
  readonly strategyId: string;
  readonly ocaGroupId?: string | null;
  readonly enabled: boolean;
  readonly mode: SyntheticRuleInput['mode'];
  readonly autoExecConfirmedAtUtcMs: number | null;
  readonly ruleKind: RuleKindV2;
  readonly triggerMode: RuleTriggerModeV2;
  readonly ruleQty?: number | null;
  readonly tpCloseDebitAbs?: string | null;
  readonly slCloseDebitAbs?: string | null;
  readonly tpCloseNetDebit?: string | null;
  readonly slCloseNetDebit?: string | null;
  readonly activationProfitUsd?: string | null;
  readonly trailingOffsetUsd?: string | null;
  readonly trailingPctBps?: number | null;
  readonly debounceMs?: number;
  readonly hysteresisBps?: number;
  readonly structural: {
    readonly timeframe: V2ClosedBarTimeframe | null;
    readonly anchor: NonNullable<SyntheticRuleInput['structural']>['anchor'];
    readonly direction: SpotTriggerDirection;
    readonly level?: string | null;
  } | null;
  readonly walkerConfig?: LimitWalkerConfigDto | null;
}

export interface ExecutionServiceOptions {
  readonly config: AlpacaConfig;
  readonly broker: Broker;
  readonly pricing: Pricing;
  readonly journal: JournalStore;
  readonly nowMs?: () => number;
  readonly scheduleWalker?: WalkerClock['schedule'];
  readonly walkerTickMicros?: bigint;
  readonly closedBars?: ClosedBarProvider;
  readonly v2ClosedBars?: V2ClosedBarProvider;
  readonly watcherIntervalMs?: number;
  readonly ruleWatcherIntervalMs?: number;
  readonly ruleWatcherEnforceRth?: boolean;
  readonly closeJournal?: boolean;
  readonly defaultVenue?: BrokerVenue;
  readonly localSim?: LocalSimBroker;
  readonly simStore?: ExecStoreV2;
  readonly livePricing?: LivePricingService;
  readonly expirationDaemon?: ExpirationRiskDaemon;
  readonly sessionLifecycleDaemon?: SessionLifecycleDaemon;
  readonly oratsClient?: OratsHybridClient | null;
  readonly subscribeUsQuoteTicks?: (
    listener: (quote: { readonly symbol: string; readonly price: number; readonly asOfUtcSec: number | null }) => void,
  ) => () => void;
  readonly pinning?: {
    pinOptionContracts(ownerKey: string, contracts: readonly string[]): OptionPinMutationResult;
    unpinOptionContracts(ownerKey: string, contracts?: readonly string[]): OptionPinMutationResult;
  };
  readonly closeSimStore?: boolean;
  readonly allowIbkrVenues?: boolean;
  readonly simMatchIntervalMs?: number;
  readonly ibkrPaper?: IbkrBrokerAdapter;
  readonly ibkrLive?: IbkrBrokerAdapter;
  readonly shadowComparator?: ShadowComparator;
  readonly closeShadowComparator?: boolean;
  readonly shadowEvalIntervalMs?: number;
}

const PREVIEW_TTL_MS = 30_000;
const SUBMIT_CACHE_MS = 10 * 60_000;
const et = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' });
const structuralAnchorKeys = {
  ZERO_GAMMA: 'zeroGamma', PUT_WALL: 'putWall', CALL_WALL: 'callWall', SMA_200: 'sma200_1h',
} as const;
import { definedTimeSpread } from '../../core/execution/riskGate.js';

const strategies = new Set(['BULL_PUT_CREDIT', 'BEAR_CALL_CREDIT', 'BULL_CALL_DEBIT', 'BEAR_PUT_DEBIT', 'IRON_CONDOR', 'CUSTOM_DEFINED']);
const terminal = new Set(['FILLED', 'CANCELED', 'EXPIRED', 'REJECTED', 'DONE_FOR_DAY']);
const transitional = new Set(['accepted', 'pending_new', 'pending_cancel', 'pending_replace']);
const submitted = new Set(['new', 'accepted', 'pending_new', 'accepted_for_bidding', 'partially_filled',
  'filled', 'canceled', 'expired', 'rejected', 'pending_cancel', 'pending_replace', 'done_for_day', 'replaced']);

function asRecord(value: unknown): BrokerRecord | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as BrokerRecord : undefined;
}

function requiredText(value: unknown, error = 'INVALID_BROKER_RESPONSE'): string {
  if (typeof value !== 'string' || value === '') throw new ExecutionError(502, error);
  return value;
}

function toMoney(value: unknown, status = 502): bigint {
  const result = typeof value === 'string' ? parseDecimalToMicros(value) : null;
  if (result === null) throw new ExecutionError(status, status === 400 ? 'INVALID_DECIMAL' : 'INVALID_BROKER_DECIMAL');
  return result;
}

function optionalPrice(value: unknown): string | null {
  return value === null || value === undefined ? null : formatMicrosToDecimal(toMoney(value));
}

function brokerQty(value: unknown): number {
  const n = typeof value === 'string' && /^-?\d+$/.test(value) ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isSafeInteger(n)) throw new ExecutionError(502, 'INVALID_BROKER_QTY');
  return n;
}

function signedQuantity(raw: BrokerRecord): number {
  const quantity = brokerQty(raw['qty']);
  return raw['side'] === 'short' ? -Math.abs(quantity) : quantity;
}

function positionInput(raw: BrokerRecord): BrokerPositionInput | null {
  const symbol = requiredText(raw['symbol']);
  const cls = raw['asset_class'];
  if (cls === 'us_equity') {
    const value = requiredText(raw['qty']);
    const qty = raw['side'] === 'short' && !value.startsWith('-') ? '-' + value : value;
    return { assetClass: cls, symbol, signedQty: qty, averageEntryPrice: optionalPrice(raw['avg_entry_price']),
      marketValue: optionalPrice(raw['market_value']) };
  }
  if (cls !== 'us_option' && cls !== 'option') return null;
  const parsed = parseOccSymbol(symbol);
  return { assetClass: 'us_option', symbol: parsed?.compactSymbol ?? symbol,
    signedQty: signedQuantity(raw), averageEntryPrice: optionalPrice(raw['avg_entry_price']) };
}

function roundQuotient(top: bigint, bottom: bigint): bigint {
  return roundToTickMicros(top, bottom, 'NEAREST_HALF_EVEN') / bottom;
}

function gcdBigInt(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) {
    const r = x % y;
    x = y;
    y = r;
  }
  return x === 0n ? 1n : x;
}

function addExactRatio(numA: bigint, denA: bigint, numB: bigint, denB: bigint): readonly [bigint, bigint] {
  const num = numA * denB + numB * denA;
  const den = denA * denB;
  const d = gcdBigInt(num, den);
  return [num / d, den / d];
}

function parseMicrosMetadataField(value: unknown): bigint | null {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'string' && /^-?\d+$/.test(value)) {
    return BigInt(value);
  }
  const rec = asRecord(value);
  if (rec !== undefined && typeof rec['__bigint'] === 'string' && /^-?\d+$/.test(rec['__bigint'])) {
    return BigInt(rec['__bigint']);
  }
  return null;
}

function toSimWalkerBrokerStatus(state: string): string {
  const upper = state.toUpperCase();
  if (upper === 'WORKING' || upper === 'PENDING_NEW' || upper === 'PRE_SUBMITTED') return 'new';
  if (upper === 'PARTIALLY_FILLED') return 'partially_filled';
  if (upper === 'FILLED') return 'filled';
  if (upper === 'CANCELED') return 'canceled';
  if (upper === 'EXPIRED') return 'expired';
  if (upper === 'REJECTED') return 'rejected';
  return upper.toLowerCase();
}

function sha(intent: OrderIntentRequestDto): string {
  return createHash('sha256').update(JSON.stringify(intent)).digest('hex');
}

function quoteLegs(legs: readonly LegIntentInput[], quote: PriceResult) {
  return legs.map((leg, index) => ({
    side: leg.side, ratioQty: leg.ratioQty,
    bidMicros: quote.quotes[index]?.bidMicros ?? null, askMicros: quote.quotes[index]?.askMicros ?? null,
  }));
}

function cloneIntent(intent: OrderIntentRequestDto): OrderIntentRequestDto {
  return {
    ...intent, legs: intent.legs.map(leg => ({ ...leg })),
    ...(intent.contextSnapshot == null ? {} : { contextSnapshot: { ...intent.contextSnapshot } }),
    ...(intent.walkerConfig == null ? {} : { walkerConfig: { ...intent.walkerConfig } }),
    ...(intent.stagedExitRule == null ? {} : { stagedExitRule: { ...intent.stagedExitRule } }),
    ...(intent.stagedExitRules == null ? {} : { stagedExitRules: intent.stagedExitRules.map(r => ({ ...r })) }),
  };
}

function parseLeg(raw: unknown): LegIntentInput | null {
  const row = asRecord(raw);
  if (row === undefined) return null;
  const symbol = row['symbol']; const side = row['side']; const ratioQty = row['ratioQty'];
  if (typeof symbol !== 'string' || (side !== 'buy' && side !== 'sell') || typeof ratioQty !== 'number') return null;
  return { symbol, side, ratioQty };
}

function ledgerCombo(row: BrokerRecord): LedgerComboInput | null {
  const { strategy_id: strategyId, open_qty: openQty, legs_template_json: raw, strategy_type: type } = row;
  if (typeof strategyId !== 'string' || typeof raw !== 'string' || typeof type !== 'string' || !strategies.has(type)
      || typeof openQty !== 'number' || openQty < 1 || !Number.isSafeInteger(openQty)) return null;
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) return null;
  const legs: LegIntentInput[] = [];
  for (const item of parsed) {
    const leg = parseLeg(item);
    if (leg === null) return null;
    legs.push(leg);
  }
  return { strategyId, openQty, legs, strategyType: type as LedgerComboInput['strategyType'],
    entryNetPriceSigned: optionalPrice(row['entry_price_signed']), label: typeof row['label'] === 'string' ? row['label'] : null };
}

export class ExecutionService {
  private env: EnvMode = 'PAPER';
  private activeVenue: BrokerVenue = 'ALPACA_PAPER';
  private epoch = 0;
  private armed = false;
  private synchronized = false;
  private kill = false;
  private killVersion = 0;
  private stopUpdates: (() => void) | undefined;
  private stopSimEvents: (() => void) | undefined;
  private stopIbkrEvents: (() => void) | undefined;
  private stopUsTickFeed: (() => void) | undefined;
  private simMatchTimer: ReturnType<typeof setTimeout> | undefined;
  private simMatchInFlight = false;
  private simMatchStopped = true;
  private shadowMatchTimer: ReturnType<typeof setTimeout> | undefined;
  private shadowMatchInFlight = false;
  private shadowMatchStopped = true;
  private readonly previews = new Map<string, PreviewEntry>();
  private readonly keys = new Map<string, string>();
  private readonly listeners = new Set<(event: ExecutionEvent) => void>();
  private readonly knownStrategies = new Map<EnvMode, Set<string>>([['PAPER', new Set()], ['LIVE', new Set()]]);
  private readonly orderIndex = new Map<string, { orderId: string; strategyId: string; alpacaId: string }>();
  private readonly inFlight = new Set<Promise<SubmitResult>>();
  private readonly pendingByClientId = new Map<string, PreviewEntry>();
  private readonly walkers = new Map<string, LimitWalker>();
  private readonly successors = new Map<string, PendingSuccessor>();
  private readonly cancelRequested = new Set<string>();
  private readonly unwantedChildren = new Set<string>();
  private submitTail: Promise<unknown> = Promise.resolve();
  private readonly now: () => number;
  private watcher: SyntheticWatcher | undefined;
  private v2Watcher: V2RuleWatcher | undefined;
  private usTickFeedStoppedByKill = false;
  private closed = false;
  private killTask: Promise<{ readonly env: EnvMode; readonly results: readonly BrokerRecord[] }> | undefined;
  public readonly walkerRegistry = new Map<string, () => void>();
  public readonly watcherRegistry = new Map<string, () => void>();

  public constructor(private readonly opts: ExecutionServiceOptions) {
    this.now = opts.nowMs ?? Date.now;
    this.activeVenue = opts.defaultVenue ?? (opts.localSim !== undefined ? 'LOCAL_SIM' : 'ALPACA_PAPER');
    if (this.activeVenue === 'LOCAL_SIM') {
      this.synchronized = true;
    }
  }

  public get sessionEnv(): EnvMode { return this.env; }
  public get venue(): BrokerVenue { return this.activeVenue; }
  public get isLocalSimVenue(): boolean { return this.isLocalSimActive(); }
  public get allowsSingleLegAndZeroDebit(): boolean {
    return this.activeVenue === 'LOCAL_SIM' || this.activeVenue === 'IBKR_PAPER' || this.activeVenue === 'IBKR_LIVE';
  }
  public get localSimBroker(): LocalSimBroker | undefined { return this.opts.localSim; }
  public get simRiskDaemon(): ExpirationRiskDaemon | undefined { return this.opts.expirationDaemon; }
  public get shadowComparator(): ShadowComparator | undefined { return this.opts.shadowComparator; }
  public get liveSessionArmed(): boolean { return this.armed; }

  private isKillSwitchActive(): boolean {
    return this.kill;
  }

  private isLocalSimActive(): boolean {
    return this.activeVenue === 'LOCAL_SIM' && this.opts.localSim !== undefined && this.opts.simStore !== undefined && this.opts.livePricing !== undefined;
  }

  private getActiveIbkrAdapter(): IbkrBrokerAdapter | undefined {
    if (this.activeVenue === 'IBKR_PAPER') return this.opts.ibkrPaper;
    if (this.activeVenue === 'IBKR_LIVE') return this.opts.ibkrLive;
    return undefined;
  }

  private isIbkrActive(): boolean {
    return this.getActiveIbkrAdapter() !== undefined;
  }

  private rethrowIbkrError(err: unknown): never {
    if (err instanceof ExecutionError) throw err;
    if (err instanceof IbkrAdapterError) {
      throw new ExecutionError(err.httpStatus, err.code, err.message);
    }
    throw new ExecutionError(503, 'VENUE_UNAVAILABLE', err instanceof Error ? err.message : 'IBKR sidecar error');
  }

  private getVenueCapabilities(): VenueCapabilitiesDto {
    const hasAlpaca = (mode: EnvMode): boolean => {
      try {
        requireAlpacaProfile(this.opts.config, mode);
        return true;
      } catch {
        return false;
      }
    };
    const ibkrPaperReady = this.opts.ibkrPaper !== undefined || this.opts.allowIbkrVenues === true;
    const ibkrLiveReady =
      this.opts.config.allowLiveEnv &&
      (this.opts.ibkrLive !== undefined || this.opts.allowIbkrVenues === true);
    return {
      localSim: this.opts.localSim !== undefined && this.opts.simStore !== undefined,
      alpacaPaper: hasAlpaca('PAPER'),
      alpacaLive: this.opts.config.allowLiveEnv && hasAlpaca('LIVE'),
      ibkrPaper: ibkrPaperReady,
      ibkrLive: ibkrLiveReady,
    };
  }

  private isAtomicRollSupportedOnActiveVenue(): boolean {
    return (
      this.activeVenue === 'LOCAL_SIM' ||
      this.activeVenue === 'IBKR_PAPER' ||
      this.activeVenue === 'IBKR_LIVE'
    );
  }

  public health(): Health {
    return {
      type: 'system_health',
      env: this.env,
      occurredAtUtcMs: this.now(),
      isSynchronized: this.synchronized,
      isLiveArmed: this.armed,
      isKillSwitchActive: this.kill,
      venue: this.activeVenue,
      venueCapabilities: this.getVenueCapabilities(),
      atomicRollSupported: this.isAtomicRollSupportedOnActiveVenue(),
    };
  }

  public subscribe(listener: (event: ExecutionEvent) => void): () => void {
    this.listeners.add(listener);
    listener(this.health());
    return () => { this.listeners.delete(listener); };
  }

  public publish(event: ExecutionEvent): void {
    if (event.env !== this.env) return;
    for (const listener of this.listeners) {
      try { listener(event); } catch { this.listeners.delete(listener); }
    }
  }

  private startSimMatchLoop(): void {
    this.stopSimMatchLoop();
    const intervalMs = this.opts.simMatchIntervalMs ?? 250;
    if (!Number.isFinite(intervalMs) || intervalMs <= 0 || !this.isLocalSimActive() || this.kill) {
      return;
    }
    this.simMatchStopped = false;
    const scheduleNext = () => {
      if (this.simMatchStopped || this.kill || !this.isLocalSimActive()) return;
      const timer = setTimeout(() => {
        this.simMatchTimer = undefined;
        if (this.simMatchStopped || this.kill || !this.isLocalSimActive()) return;
        const simStore = this.opts.simStore;
        const localSim = this.opts.localSim;
        if (simStore === undefined || localSim === undefined) return;
        if (this.simMatchInFlight || simStore.listOpenOrders('LOCAL_SIM').length === 0) {
          scheduleNext();
          return;
        }
        this.simMatchInFlight = true;
        void localSim
          .evaluateWorkingOrders()
          .catch(() => undefined)
          .finally(() => {
            this.simMatchInFlight = false;
            scheduleNext();
          });
      }, intervalMs);
      timer.unref();
      this.simMatchTimer = timer;
    };
    scheduleNext();
  }

  private stopSimMatchLoop(): void {
    this.simMatchStopped = true;
    if (this.simMatchTimer !== undefined) {
      clearTimeout(this.simMatchTimer);
      this.simMatchTimer = undefined;
    }
  }

  private startShadowMatchLoop(): void {
    const intervalMs = this.opts.shadowEvalIntervalMs ?? 250;
    if (intervalMs <= 0 || this.opts.shadowComparator === undefined || !this.isIbkrActive()) return;
    if (!this.shadowMatchStopped) return;
    this.shadowMatchStopped = false;
    const scheduleNext = (): void => {
      if (this.shadowMatchStopped || !this.isIbkrActive() || this.kill) {
        this.shadowMatchTimer = undefined;
        return;
      }
      this.shadowMatchTimer = setTimeout(() => {
        this.shadowMatchTimer = undefined;
        if (this.shadowMatchStopped || !this.isIbkrActive() || this.kill) return;
        if (this.shadowMatchInFlight) {
          scheduleNext();
          return;
        }
        this.shadowMatchInFlight = true;
        void Promise.resolve(this.opts.shadowComparator?.evaluateShadowWorkingOrders(this.now()))
          .catch(() => { /* Passive shadow loop never disrupts execution. */ })
          .finally(() => {
            this.shadowMatchInFlight = false;
            scheduleNext();
          });
      }, intervalMs);
      this.shadowMatchTimer.unref();
    };
    scheduleNext();
  }

  private stopShadowMatchLoop(): void {
    this.shadowMatchStopped = true;
    if (this.shadowMatchTimer !== undefined) {
      clearTimeout(this.shadowMatchTimer);
      this.shadowMatchTimer = undefined;
    }
  }

  private syncIbkrStrategyFill(
    orderId: string,
    prevFilledQty: number,
    nextFilledQty: number,
    avgFillNetDebitMicros: Micros | null,
    updatedAtUtcMs: number,
  ): void {
    const simStore = this.opts.simStore;
    if (simStore === undefined || nextFilledQty <= 0) return;
    const order = simStore.getOrder(orderId);
    if (order === undefined || order.strategyId === null) return;
    const strat = simStore.getStrategy(order.strategyId);
    if (strat === undefined || strat.venue !== order.venue) return;

    const fillDelta = Math.max(0, nextFilledQty - prevFilledQty);
    if (order.action === 'OPEN') {
      const nextOpenQty =
        strat.status === 'PENDING_OPEN'
          ? Math.max(strat.openQty, nextFilledQty)
          : strat.openQty + fillDelta;
      simStore.upsertStrategy({
        ...strat,
        openQty: nextOpenQty,
        openNetDebitMicros: avgFillNetDebitMicros ?? strat.openNetDebitMicros,
        status: 'OPEN',
        updatedAtUtcMs,
      });
      if (
        nextFilledQty >= order.qty &&
        order.stagedExitRules !== null &&
        order.stagedExitRules.length > 0 &&
        order.stagedRulesArmedAtUtcMs === null
      ) {
        const armed = simStore.armStagedExitRulesForOrder(
          order.orderId,
          order.stagedExitRules.map((stagedRule) => ({
            ...stagedRule,
            venue: order.venue,
            strategyId: strat.strategyId,
            legs: strat.legs,
            underlying: order.underlying,
            nowUtcMs: updatedAtUtcMs,
          })),
          updatedAtUtcMs,
        );
        for (const r of armed) {
          if (r.enabled && r.status === 'ARMED') {
            this.opts.pinning?.pinOptionContracts(
              `RULE:${r.ruleId}`,
              r.legs.map((l) => l.symbol),
            );
          }
        }
      }
    } else if (order.action === 'ROLL') {
      if (fillDelta > 0) {
        const postRollLegs = computePostRollStrategyLegs(strat.legs, order.legs);
        if (postRollLegs !== null) {
          if (nextFilledQty >= strat.openQty) {
            simStore.upsertStrategy({
              ...strat,
              legs: postRollLegs,
              status: 'OPEN',
              updatedAtUtcMs,
            });
          } else {
            const nextOpenQty = Math.max(0, strat.openQty - fillDelta);
            simStore.upsertStrategy({
              ...strat,
              openQty: nextOpenQty,
              status: nextOpenQty === 0 ? 'CLOSED' : 'PARTIALLY_CLOSED',
              updatedAtUtcMs,
            });
          }
        }
      }
    } else if (fillDelta > 0) {
      const nextOpenQty = Math.max(0, strat.openQty - fillDelta);
      simStore.upsertStrategy({
        ...strat,
        openQty: nextOpenQty,
        status: nextOpenQty === 0 ? 'CLOSED' : 'PARTIALLY_CLOSED',
        updatedAtUtcMs,
      });
    }
  }

  private handleIbkrSidecarEvent(venue: IbkrVenue, ev: IbkrSidecarEvent): void {
    if (this.activeVenue !== venue) return;
    if (ev.type === 'health') {
      this.synchronized = ev.data.connected && ev.data.synchronized;
      this.publish(this.health());
      return;
    }
    if (ev.type === 'error') {
      if (ev.data.code === 'VENUE_UNAVAILABLE') {
        this.synchronized = false;
        this.publish(this.health());
      }
      if (ev.data.orderId !== undefined && ev.data.orderId !== null) {
        const nextState = ev.data.code === 'CANCELED' ? 'CANCELED' : undefined;
        this.opts.simStore?.syncExternalOrderSnapshot(ev.data.orderId, {
          ...(nextState === undefined ? {} : { state: nextState }),
          error: ev.data,
          updatedAtUtcMs: ev.occurredAtUtcMs,
        });
        if (nextState !== undefined) {
          this.opts.shadowComparator?.recordRealOrderUpdate({
            realOrderId: ev.data.orderId,
            state: nextState,
            filledQty: this.opts.simStore?.getOrder(ev.data.orderId)?.filledQty ?? 0,
            avgFillNetDebitMicros: this.opts.simStore?.getOrder(ev.data.orderId)?.avgFillNetDebitMicros ?? null,
            occurredAtUtcMs: ev.occurredAtUtcMs,
          });
        }
      }
      return;
    }
    if (ev.type === 'orderStatus') {
      const d = ev.data;
      const existing = this.opts.simStore?.getOrder(d.orderId);
      const prevFilled = existing?.filledQty ?? 0;
      const nextFilled =
        existing === undefined ? d.filledQty : Math.min(existing.qty, Math.max(prevFilled, d.filledQty));
      const hasValidFee = d.totalFeeMicros !== undefined && d.totalFeeMicros !== null;
      this.opts.simStore?.syncExternalOrderSnapshot(d.orderId, {
        state: d.state,
        venueOrderId: d.venueOrderId,
        filledQty: nextFilled,
        avgFillNetDebitMicros: d.avgFillNetDebitMicros,
        ...(d.limitNetDebitMicros === undefined ? {} : { limitNetDebitMicros: d.limitNetDebitMicros }),
        ...(hasValidFee ? { totalFeeMicros: d.totalFeeMicros } : {}),
        revision: d.revision,
        ...(d.error === undefined ? {} : { error: d.error }),
        updatedAtUtcMs: d.updatedAtUtcMs,
      });
      if (nextFilled > 0) {
        this.syncIbkrStrategyFill(d.orderId, prevFilled, nextFilled, d.avgFillNetDebitMicros, d.updatedAtUtcMs);
      }
      this.opts.shadowComparator?.recordRealOrderUpdate({
        realOrderId: d.orderId,
        state: d.state,
        filledQty: nextFilled,
        avgFillNetDebitMicros: d.avgFillNetDebitMicros,
        ...(hasValidFee && nextFilled > 0 ? { totalFeeMicros: d.totalFeeMicros } : {}),
        occurredAtUtcMs: d.updatedAtUtcMs,
      });
      const walker = this.walkers.get(d.orderId);
      if (walker !== undefined) {
        walker.observe(d.orderId, toSimWalkerBrokerStatus(d.state), d.updatedAtUtcMs, nextFilled);
        if (walker.isFinished() && walker.busy === undefined) {
          this.walkers.delete(d.orderId);
          this.walkerRegistry.delete(d.orderId);
        }
      }
      const persisted = this.opts.simStore?.getOrder(d.orderId);
      this.publish({
        type: 'order_update',
        env: this.env,
        occurredAtUtcMs: ev.occurredAtUtcMs,
        orderId: d.orderId,
        strategyId: persisted?.strategyId ?? d.orderId,
        status: d.state.toLowerCase(),
        filledQty: nextFilled,
        avgFillPriceSigned: d.avgFillNetDebitMicros === null
          ? null
          : formatMicrosToDecimal(d.avgFillNetDebitMicros),
      });
      return;
    }
    if (ev.type === 'execDetails') {
      const d = ev.data;
      if (d.isComboLegFill === true) {
        if (d.totalFeeMicros !== null) {
          this.opts.simStore?.syncExternalOrderSnapshot(d.orderId, {
            totalFeeMicros: d.totalFeeMicros,
            updatedAtUtcMs: d.occurredAtUtcMs,
          });
        }
        return;
      }
      const existing = this.opts.simStore?.getOrder(d.orderId);
      const prevFilled = existing?.filledQty ?? 0;
      let nextFilled: number;
      let nextAvg: Micros;
      if (d.cumulativeFilledQty !== undefined) {
        nextFilled =
          existing === undefined
            ? d.cumulativeFilledQty
            : Math.min(existing.qty, Math.max(prevFilled, d.cumulativeFilledQty));
        nextAvg =
          d.avgFillNetDebitMicros !== undefined && d.avgFillNetDebitMicros !== null
            ? d.avgFillNetDebitMicros
            : d.fillNetDebitMicros;
      } else {
        const addedQty = Math.max(0, d.filledQty);
        nextFilled = existing === undefined ? addedQty : Math.min(existing.qty, prevFilled + addedQty);
        const effectiveAdded = Math.max(0, nextFilled - prevFilled);
        const prevAvg = existing?.avgFillNetDebitMicros ?? null;
        nextAvg =
          prevFilled > 0 && prevAvg !== null && effectiveAdded > 0 && nextFilled > 0
            ? roundQuotient(
                prevAvg * BigInt(prevFilled) + d.fillNetDebitMicros * BigInt(effectiveAdded),
                BigInt(nextFilled),
              )
            : d.fillNetDebitMicros;
      }
      const nextState = existing !== undefined && nextFilled >= existing.qty ? 'FILLED' : 'PARTIALLY_FILLED';
      this.opts.simStore?.syncExternalOrderSnapshot(d.orderId, {
        state: nextState,
        filledQty: nextFilled,
        avgFillNetDebitMicros: nextAvg,
        ...(d.totalFeeMicros === null ? {} : { totalFeeMicros: d.totalFeeMicros }),
        updatedAtUtcMs: d.occurredAtUtcMs,
      });
      if (nextFilled > 0) {
        this.syncIbkrStrategyFill(d.orderId, prevFilled, nextFilled, nextAvg, d.occurredAtUtcMs);
      }
      this.opts.shadowComparator?.recordRealOrderUpdate({
        realOrderId: d.orderId,
        state: nextState,
        filledQty: nextFilled,
        avgFillNetDebitMicros: nextAvg,
        ...(d.totalFeeMicros === null ? {} : { totalFeeMicros: d.totalFeeMicros }),
        occurredAtUtcMs: d.occurredAtUtcMs,
      });
      void this.opts.shadowComparator?.evaluateShadowWorkingOrders(d.occurredAtUtcMs);
      return;
    }
    const d = ev.data;
    if (d.orderId !== null && d.orderTotalFeeMicros !== null) {
      this.opts.simStore?.syncExternalOrderSnapshot(d.orderId, {
        totalFeeMicros: d.orderTotalFeeMicros,
        updatedAtUtcMs: ev.occurredAtUtcMs,
      });
      this.opts.shadowComparator?.recordRealCommission(
        d.orderId,
        d.orderTotalFeeMicros,
        ev.occurredAtUtcMs,
      );
    }
  }

  public start(): void {
    if (this.isLocalSimActive()) {
      if (this.stopSimEvents !== undefined) return;
      this.synchronized = true;
      this.stopSimEvents = this.opts.localSim?.subscribeEvents(ev => {
        if (this.activeVenue !== 'LOCAL_SIM') return;
        if (ev.type === 'order_cob_tick' && ev.orderId !== undefined && ev.cobTelemetry !== undefined) {
          this.publish({
            type: 'order_cob_tick',
            env: this.env,
            occurredAtUtcMs: ev.occurredAtUtcMs,
            orderId: ev.orderId,
            cobTelemetry: ev.cobTelemetry,
          });
          return;
        }
        if (ev.order === undefined) return;
        const walker = this.walkers.get(ev.order.orderId);
        if (walker !== undefined) {
          walker.observe(
            ev.order.orderId,
            toSimWalkerBrokerStatus(ev.order.state),
            ev.occurredAtUtcMs,
            ev.order.filledQty,
          );
          if (walker.isFinished() && walker.busy === undefined) {
            this.walkers.delete(ev.order.orderId);
            this.walkerRegistry.delete(ev.order.orderId);
          }
        }
        this.publish({
          type: 'order_update',
          env: this.env,
          occurredAtUtcMs: ev.occurredAtUtcMs,
          orderId: ev.order.orderId,
          strategyId: ev.strategyId ?? ev.order.orderId,
          status: ev.order.state.toLowerCase(),
          filledQty: ev.order.filledQty,
          avgFillPriceSigned: ev.order.avgFillNetDebitMicros === null
            ? null : formatMicrosToDecimal(ev.order.avgFillNetDebitMicros),
        });
      });
      this.opts.sessionLifecycleDaemon?.hydrateOnStartup();
      this.opts.sessionLifecycleDaemon?.start();
      this.opts.expirationDaemon?.start();
      this.startV2Watcher(this.session());
      this.usTickFeedStoppedByKill = false;
      this.ensureUsTickFeed();
      this.startSimMatchLoop();
      this.publish(this.health());
      return;
    }
    const ibkrAdapter = this.getActiveIbkrAdapter();
    if (ibkrAdapter !== undefined) {
      if (this.stopIbkrEvents !== undefined) return;
      this.stopIbkrEvents = ibkrAdapter.connectEventStream(ev => {
        this.handleIbkrSidecarEvent(ibkrAdapter.venue, ev);
      });
      this.startShadowMatchLoop();
      this.publish(this.health());
      return;
    }
    if (this.stopUpdates !== undefined) return;
    try {
      requireAlpacaProfile(this.opts.config, this.env);
      const session = this.session();
      this.startWatcher(session);
      this.stopUpdates = this.opts.broker.subscribeTradeUpdates(this.env, async event => {
        if (!this.sameSession(session)) return;
        await this.handleBrokerEvent(event);
      });
    } catch {
      this.synchronized = false;
      this.watcher?.stop();
      this.publish(this.health());
    }
  }

  private startWatcher(session: Session): void {
    const { pricing, journal, closedBars, watcherIntervalMs } = this.opts;
    const { env } = session;
    const watcher = new SyntheticWatcher({ env, journal, now: this.now,
      isReady: () => this.sameSession(session) && this.synchronized && !this.kill && (env !== 'LIVE' || this.armed),
      positions: rules => this.watcherPositions(session, rules),
      quote: async combo => {
        const priced = await pricing.priceCombo(combo.legs);
        if (!priced.pricing.ok) return null;
        const value = computeComboCloseValuation(quoteLegs(combo.legs, priced), null, combo.openQty);
        return value.ok ? formatMicrosToDecimal(value.currentNaturalCloseDebit) : null;
      },
      notice: (rule, code) => {
        if (this.sameSession(session) && !this.kill) {
          this.publish({ ...this.health(), ruleNotice: { ruleId: rule.rule_id, strategyId: rule.strategy_id, code } });
        }
      },
      trigger: (rule, branch, canAct) => this.actOnRule(rule, branch, canAct),
      ...(closedBars === undefined ? {} : { bars: closedBars }),
      ...(watcherIntervalMs === undefined ? {} : { intervalMs: watcherIntervalMs }),
    });
    this.watcher = watcher;
    this.watcherRegistry.set('synthetic', () => { watcher.stop(); });
    watcher.start();
  }

  private async watcherPositions(session: Session, rules: readonly WatchedRule[]) {
    const raw = await this.opts.broker.listPositions(session.env);
    const { combos } = await this.getCombos(session, raw, false);
    const attributed = new Set(combos.map(combo => combo.strategyId));
    const unmatched = rules.filter(rule => !attributed.has(rule.strategy_id));
    const unresolved = new Set<string>();
    if (unmatched.length === 0) return { combos, unresolved };
    const signs = new Map<string, number>();
    for (const row of raw) {
      if (row['asset_class'] !== 'us_option' && row['asset_class'] !== 'option') continue;
      const symbol = parseOccSymbol(requiredText(row['symbol']))?.compactSymbol;
      if (symbol === undefined || signs.has(symbol)) throw new ExecutionError(502, 'INVALID_BROKER_OPTION');
      signs.set(symbol, signedQuantity(row));
    }
    for (const rule of unmatched) {
      const strategy = this.opts.journal.getStrategy(session.env, rule.strategy_id);
      const legsJson = strategy?.['legs_template_json'];
      const legs = typeof legsJson === 'string' ? JSON.parse(legsJson) as unknown : undefined;
      if (!Array.isArray(legs) || legs.length === 0) throw new ExecutionError(502, 'INVALID_WATCHED_STRATEGY_LEGS');
      for (const item of legs) {
        const leg = parseLeg(item);
        const symbol = leg === null ? undefined : parseOccSymbol(leg.symbol)?.compactSymbol;
        if (leg === null || symbol === undefined) throw new ExecutionError(502, 'INVALID_WATCHED_STRATEGY_LEGS');
        const qty = signs.get(symbol);
        if (qty !== undefined && (leg.side === 'buy' ? qty > 0 : qty < 0)) unresolved.add(rule.strategy_id);
      }
    }
    return { combos, unresolved };
  }

  private startV2Watcher(session: Session): void {
    const simStore = this.opts.simStore;
    const localSim = this.opts.localSim;
    const livePricing = this.opts.livePricing;
    if (simStore === undefined || localSim === undefined || livePricing === undefined) return;
    const fallbackBars = this.opts.closedBars;
    const v2ClosedBars: V2ClosedBarProvider | undefined =
      this.opts.v2ClosedBars ??
      (fallbackBars === undefined
        ? undefined
        : (underlying, timeframe) => {
            if (timeframe === '1m') {
              return Promise.reject(new Error('1M_BARS_UNAVAILABLE'));
            }
            return fallbackBars(underlying, timeframe);
          });
    const watcher = new V2RuleWatcher({
      venue: 'LOCAL_SIM',
      store: simStore,
      now: this.now,
      isReady: () => this.sameSession(session) && this.synchronized && !this.kill && this.isLocalSimActive(),
      positions: async () => {
        const grouped = await this.getCombos(session, [], false);
        return { combos: grouped.combos, unresolved: new Set<string>() };
      },
      quoteCloseNetDebitMicros: async (combo) => {
        const closeSpecs: LivePricingLegSpec[] = combo.legs.map((leg) => ({
          symbol: leg.symbol,
          side: leg.side === 'buy' ? 'sell' : 'buy',
          ratioQty: leg.ratioQty,
          minTickMicros: localSim.describeContract(leg.symbol).minTickMicros,
        }));
        const priced = await livePricing.priceCombo(combo.underlying, closeSpecs);
        return priced.nbbo.ok ? priced.nbbo.pNatMicros : null;
      },
      latestSpotPrice: (underlying) => livePricing.getLiveUnderlyingQuote(underlying)?.price ?? null,
      ...(v2ClosedBars === undefined ? {} : { bars: v2ClosedBars }),
      ...(this.opts.pinning === undefined ? {} : { pinning: this.opts.pinning }),
      ...(this.opts.ruleWatcherEnforceRth === undefined
        ? {}
        : { enforceRth: this.opts.ruleWatcherEnforceRth }),
      ...(this.opts.ruleWatcherIntervalMs !== undefined
        ? { intervalMs: this.opts.ruleWatcherIntervalMs }
        : this.opts.watcherIntervalMs !== undefined
          ? { intervalMs: this.opts.watcherIntervalMs }
          : {}),
      notice: (rule, code) => {
        if (this.sameSession(session) && !this.kill) {
          this.publish({
            ...this.health(),
            ruleNotice: { ruleId: rule.ruleId, strategyId: rule.strategyId, code },
          });
        }
      },
      trigger: (rule, branch, canAct) => this.actOnRuleV2(rule, branch, canAct),
    });
    this.v2Watcher = watcher;
    this.watcherRegistry.set('v2rules', () => {
      watcher.stop();
      if (this.v2Watcher === watcher) {
        this.v2Watcher = undefined;
      }
    });
    watcher.start();
  }

  private ensureUsTickFeed(): void {
    if (this.stopUsTickFeed !== undefined || this.opts.subscribeUsQuoteTicks === undefined) {
      return;
    }
    this.stopUsTickFeed = this.opts.subscribeUsQuoteTicks((q) => {
      void this.v2Watcher?.ingestSpotTick(q.symbol, q.price, this.now()).catch(() => undefined);
    });
  }

  private stopUsTickSubscription(stoppedByKill = false): void {
    const hadFeed = this.stopUsTickFeed !== undefined;
    if (this.stopUsTickFeed !== undefined) {
      this.stopUsTickFeed();
      this.stopUsTickFeed = undefined;
    }
    this.usTickFeedStoppedByKill = stoppedByKill
      ? hadFeed || this.usTickFeedStoppedByKill
      : false;
  }

  public tickSyntheticWatcher(nowUtcMs: number): Promise<void> {
    if (this.isLocalSimActive()) {
      return this.v2Watcher?.tickOnce(nowUtcMs) ?? Promise.resolve();
    }
    return this.watcher?.tickOnce(nowUtcMs) ?? Promise.resolve();
  }

  public get syntheticWatcherStatus() {
    return this.isLocalSimActive() ? this.v2Watcher?.status : this.watcher?.status;
  }

  public async reconcileSessionLifecycle(nowUtcMs = this.now()) {
    if (!this.isLocalSimActive() || this.opts.sessionLifecycleDaemon === undefined) {
      return null;
    }
    return await this.opts.sessionLifecycleDaemon.tick(nowUtcMs);
  }

  public async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.kill = true;
    this.killVersion++;
    this.epoch++;
    this.stopUpdates?.();
    this.stopUpdates = undefined;
    this.stopSimEvents?.();
    this.stopSimEvents = undefined;
    this.stopIbkrEvents?.();
    this.stopIbkrEvents = undefined;
    this.stopUsTickSubscription(false);
    this.stopSimMatchLoop();
    this.stopShadowMatchLoop();
    this.opts.expirationDaemon?.stop();
    this.opts.sessionLifecycleDaemon?.stop();
    this.listeners.clear();
    const walkerOperations = this.walkerOperations();
    const watcherOperation = this.watcher?.inFlight;
    const v2WatcherOperation = this.v2Watcher?.inFlight;
    this.stopAll(this.walkerRegistry);
    this.stopAll(this.watcherRegistry);
    await Promise.allSettled([
      ...this.inFlight,
      ...walkerOperations,
      ...(watcherOperation === undefined ? [] : [watcherOperation]),
      ...(v2WatcherOperation === undefined ? [] : [v2WatcherOperation]),
      ...(this.killTask === undefined ? [] : [this.killTask]),
    ]);
    if (this.opts.closeShadowComparator) this.opts.shadowComparator?.close();
    if (this.opts.closeJournal) this.opts.journal.close();
    if (this.opts.closeSimStore) this.opts.simStore?.close();
  }

  private hasPendingOperations(): boolean {
    return this.inFlight.size > 0 || this.killTask !== undefined || this.pendingByClientId.size > 0
      || this.walkerOperations().length > 0 || this.successors.size > 0;
  }

  private walkerOperations(): Promise<void>[] {
    return [...this.walkers.values()].flatMap(walker => walker.busy === undefined ? [] : [walker.busy]);
  }

  public async setSessionEnv(env: EnvMode, options: { readonly confirmPhrase?: string } = {}): Promise<Health> {
    if (this.hasPendingOperations()) throw new ExecutionError(409, 'EXECUTION_BUSY');
    const session = this.session();
    const version = this.killVersion;
    if (env === 'LIVE') {
      if (options.confirmPhrase !== 'ENABLE_LIVE_TRADING' || !this.opts.config.allowLiveEnv) {
        throw new ExecutionError(409, 'ALPACA_LIVE_NOT_ARMED');
      }
      try {
        requireAlpacaProfile(this.opts.config, 'LIVE');
        await this.opts.broker.getAccount('LIVE');
      } catch { throw new ExecutionError(409, 'ALPACA_LIVE_PROFILE_INVALID'); }
      this.checkSession(session);
      if (version !== this.killVersion || this.hasPendingOperations()) {
        throw new ExecutionError(409, 'EXECUTION_BUSY');
      }
    }
    this.stopAll(this.walkerRegistry);
    this.stopAll(this.watcherRegistry);
    this.epoch++;
    this.stopUpdates?.();
    this.stopUpdates = undefined;
    this.stopSimEvents?.();
    this.stopSimEvents = undefined;
    this.stopUsTickSubscription(false);
    this.stopSimMatchLoop();
    this.opts.expirationDaemon?.stop();
    this.opts.sessionLifecycleDaemon?.stop();
    this.env = env;
    this.activeVenue = env === 'PAPER' && this.opts.localSim !== undefined && this.activeVenue === 'LOCAL_SIM'
      ? 'LOCAL_SIM' : 'ALPACA_PAPER';
    this.armed = env === 'LIVE';
    this.kill = false;
    this.synchronized = this.activeVenue === 'LOCAL_SIM';
    this.orderIndex.clear();
    this.successors.clear();
    this.cancelRequested.clear();
    this.unwantedChildren.clear();
    this.start();
    const result = this.health();
    this.publish(result);
    return result;
  }

  public async setSessionVenue(input: { readonly venue: BrokerVenue; readonly confirmPhrase?: string }) {
    if (this.hasPendingOperations()) throw new ExecutionError(409, 'EXECUTION_BUSY');
    if (input.venue === 'IBKR_LIVE') {
      if (!this.opts.config.allowLiveEnv || input.confirmPhrase !== 'ENABLE_LIVE_TRADING') {
        throw new ExecutionError(409, 'LIVE_NOT_ARMED');
      }
      if (this.opts.ibkrLive === undefined && this.opts.allowIbkrVenues !== true) {
        throw new ExecutionError(409, 'VENUE_NOT_IMPLEMENTED');
      }
      if (this.opts.ibkrLive === undefined) {
        throw new ExecutionError(503, 'VENUE_UNAVAILABLE', 'IBKR_LIVE sidecar adapter is not configured');
      }
      let sidecarHealth;
      try {
        sidecarHealth = await this.opts.ibkrLive.checkHealth();
      } catch (err) {
        this.rethrowIbkrError(err);
      }
      this.stopAll(this.walkerRegistry);
      this.stopAll(this.watcherRegistry);
      this.epoch++;
      this.stopUpdates?.();
      this.stopUpdates = undefined;
      this.stopSimEvents?.();
      this.stopSimEvents = undefined;
      this.stopIbkrEvents?.();
      this.stopIbkrEvents = undefined;
      this.stopUsTickSubscription(false);
      this.stopSimMatchLoop();
      this.stopShadowMatchLoop();
      this.opts.expirationDaemon?.stop();
      this.opts.sessionLifecycleDaemon?.stop();
      this.activeVenue = 'IBKR_LIVE';
      this.env = 'LIVE';
      this.armed = true;
      this.kill = false;
      this.synchronized = sidecarHealth.synchronized;
      this.start();
      const h = { ...this.health(), venue: this.activeVenue };
      this.publish(this.health());
      return h;
    }
    if (input.venue === 'IBKR_PAPER') {
      if (this.opts.ibkrPaper === undefined && this.opts.allowIbkrVenues !== true) {
        throw new ExecutionError(409, 'VENUE_NOT_IMPLEMENTED');
      }
      if (this.opts.ibkrPaper === undefined) {
        throw new ExecutionError(503, 'VENUE_UNAVAILABLE', 'IBKR_PAPER sidecar adapter is not configured');
      }
      let sidecarHealth;
      try {
        sidecarHealth = await this.opts.ibkrPaper.checkHealth();
      } catch (err) {
        this.rethrowIbkrError(err);
      }
      this.stopAll(this.walkerRegistry);
      this.stopAll(this.watcherRegistry);
      this.epoch++;
      this.stopUpdates?.();
      this.stopUpdates = undefined;
      this.stopSimEvents?.();
      this.stopSimEvents = undefined;
      this.stopIbkrEvents?.();
      this.stopIbkrEvents = undefined;
      this.stopUsTickSubscription(false);
      this.stopSimMatchLoop();
      this.stopShadowMatchLoop();
      this.opts.expirationDaemon?.stop();
      this.opts.sessionLifecycleDaemon?.stop();
      this.activeVenue = 'IBKR_PAPER';
      this.env = 'PAPER';
      this.armed = false;
      this.kill = false;
      this.synchronized = sidecarHealth.synchronized;
      this.start();
      const h = { ...this.health(), venue: this.activeVenue };
      this.publish(this.health());
      return h;
    }
    if (input.venue === 'LOCAL_SIM') {
      if (this.opts.localSim === undefined) {
        throw new ExecutionError(409, 'VENUE_UNAVAILABLE');
      }
      this.stopAll(this.walkerRegistry);
      this.stopAll(this.watcherRegistry);
      this.epoch++;
      this.stopUpdates?.();
      this.stopUpdates = undefined;
      this.stopSimEvents?.();
      this.stopSimEvents = undefined;
      this.stopIbkrEvents?.();
      this.stopIbkrEvents = undefined;
      this.stopUsTickSubscription(false);
      this.stopSimMatchLoop();
      this.stopShadowMatchLoop();
      this.activeVenue = 'LOCAL_SIM';
      this.env = 'PAPER';
      this.armed = false;
      this.kill = false;
      this.synchronized = true;
      this.start();
      const h = { ...this.health(), venue: this.activeVenue };
      this.publish(this.health());
      return h;
    }
    try {
      requireAlpacaProfile(this.opts.config, 'PAPER');
    } catch {
      throw new ExecutionError(409, 'ALPACA_PAPER_PROFILE_INVALID');
    }
    this.stopAll(this.walkerRegistry);
    this.stopAll(this.watcherRegistry);
    this.epoch++;
    this.stopUpdates?.();
    this.stopUpdates = undefined;
    this.stopSimEvents?.();
    this.stopSimEvents = undefined;
    this.stopIbkrEvents?.();
    this.stopIbkrEvents = undefined;
    this.stopUsTickSubscription(false);
    this.stopSimMatchLoop();
    this.stopShadowMatchLoop();
    this.opts.expirationDaemon?.stop();
    this.opts.sessionLifecycleDaemon?.stop();
    this.activeVenue = 'ALPACA_PAPER';
    this.env = 'PAPER';
    this.armed = false;
    this.kill = false;
    this.synchronized = false;
    this.start();
    const h = { ...this.health(), venue: this.activeVenue };
    this.publish(this.health());
    return h;
  }

  public async resetSimAccount(initialCashUsd?: number | string) {
    if (!this.isLocalSimActive() || this.opts.localSim === undefined) {
      throw new ExecutionError(409, 'EXECUTION_VENUE_NOT_LOCAL_SIM');
    }
    if (this.hasPendingOperations()) throw new ExecutionError(409, 'EXECUTION_BUSY');
    let cashMicros = this.opts.localSim.getConfig().initialCashMicros;
    if (initialCashUsd !== undefined) {
      let parsed: bigint | null = null;
      if (typeof initialCashUsd === 'number') {
        if (Number.isFinite(initialCashUsd) && initialCashUsd > 0) {
          parsed = parseDecimalToMicros(initialCashUsd.toFixed(6));
        }
      } else if (typeof initialCashUsd === 'string') {
        parsed = parseDecimalToMicros(initialCashUsd.trim());
      }
      if (parsed === null || parsed <= 0n) {
        throw new ExecutionError(400, 'INVALID_SIM_CASH');
      }
      cashMicros = parsed;
    }
    this.stopAll(this.walkerRegistry);
    this.v2Watcher?.clearRuleState();
    if (this.opts.pinning !== undefined && this.opts.simStore !== undefined) {
      for (const existingRule of this.opts.simStore.listRulesV2({ venue: 'LOCAL_SIM', status: 'ARMED' })) {
        this.opts.pinning.unpinOptionContracts(`RULE:${existingRule.ruleId}`);
      }
    }
    this.previews.clear();
    this.keys.clear();
    await this.opts.localSim.resetAccount(cashMicros);
    this.opts.expirationDaemon?.clearAlerts();
    this.kill = false;
    this.opts.sessionLifecycleDaemon?.start();
    if (this.v2Watcher === undefined) {
      this.startV2Watcher(this.session());
    }
    if (this.usTickFeedStoppedByKill && this.stopUsTickFeed === undefined) {
      this.ensureUsTickFeed();
    }
    this.usTickFeedStoppedByKill = false;
    this.startSimMatchLoop();
    return await this.getAccountSummary();
  }

  public updateSimConfig(patch: Partial<LocalSimConfig>) {
    if (!this.isLocalSimActive() || this.opts.localSim === undefined) {
      throw new ExecutionError(409, 'EXECUTION_VENUE_NOT_LOCAL_SIM');
    }
    const next = this.opts.localSim.updateConfig(patch);
    if (patch.simulateIbkrAutoLiquidation !== undefined) {
      this.opts.expirationDaemon?.updateConfig({
        simulateIbkrAutoLiquidation: patch.simulateIbkrAutoLiquidation,
      });
    }
    return {
      venue: 'LOCAL_SIM' as const,
      simConfig: serializeSimConfig(next),
    };
  }

  public getShadowReport(venueFilter: ShadowVenue | 'ALL' = 'ALL'): SerializedShadowReportDto {
    if (this.opts.shadowComparator !== undefined) {
      return this.opts.shadowComparator.getSerializedReport(venueFilter);
    }
    const records = this.opts.simStore?.listShadowComparisons(venueFilter) ?? [];
    const report = computeShadowCalibrationReport(
      records.map(r => ({
        comparisonId: r.comparisonId,
        venue: r.venue,
        realState: r.realState,
        simState: r.simState,
        realFilledQty: r.realFilledQty,
        simFilledQty: r.simFilledQty,
        realAvgFillNetDebitMicros: r.realAvgFillNetDebitMicros,
        simAvgFillNetDebitMicros: r.simAvgFillNetDebitMicros,
        realTotalFeeMicros: r.realTotalFeeMicros,
        simTotalFeeMicros: r.simTotalFeeMicros,
        realTtfMs: r.realTtfMs,
        simTtfMs: r.simTtfMs,
      })),
      { venueFilter },
    );
    return {
      venue: venueFilter,
      generatedAtUtcMs: this.now(),
      status: report.status,
      breachedMetrics: report.breachedMetrics,
      ordersTotal: report.ordersTotal,
      realFilledCount: report.realFilledCount,
      simFilledCount: report.simFilledCount,
      pairedSlippageCount: report.pairedSlippageCount,
      pairedFeeCount: report.pairedFeeCount,
      pairedTtfCount: report.pairedTtfCount,
      fillRateReal: finiteOrNull(report.fillRateReal),
      fillRateSim: finiteOrNull(report.fillRateSim),
      fillRateErrorPp: finiteOrNull(report.fillRateErrorPp),
      sumSlippageDiffMicros: report.sumSlippageDiffMicros.toString(),
      meanSlippageErrorTicks: finiteOrNull(report.meanSlippageErrorTicks),
      sumAbsFeeErrorMicros: report.sumAbsFeeErrorMicros.toString(),
      meanAbsFeeErrorMicros: report.meanAbsFeeErrorMicros === null ? null : report.meanAbsFeeErrorMicros.toString(),
      meanAbsFeeErrorUsd: finiteOrNull(report.meanAbsFeeErrorUsd),
      medianTtfErrorMs: finiteOrNull(report.medianTtfErrorMs),
      thresholds: report.thresholds,
      comparisons: records.map(r => ({
        comparisonId: r.comparisonId,
        venue: r.venue,
        realOrderId: r.realOrderId,
        simOrderId: r.simOrderId,
        underlying: r.underlying,
        qty: r.qty,
        limitNetDebitUsd: formatMicrosToDecimal(r.limitNetDebitMicros),
        submittedAtUtcMs: r.submittedAtUtcMs,
        realState: r.realState,
        simState: r.simState,
        realFilledQty: r.realFilledQty,
        simFilledQty: r.simFilledQty,
        realAvgFillNetDebitUsd: r.realAvgFillNetDebitMicros === null ? null : formatMicrosToDecimal(r.realAvgFillNetDebitMicros),
        simAvgFillNetDebitUsd: r.simAvgFillNetDebitMicros === null ? null : formatMicrosToDecimal(r.simAvgFillNetDebitMicros),
        realTotalFeeUsd: r.realTotalFeeMicros === null ? null : formatMicrosToDecimal(r.realTotalFeeMicros),
        simTotalFeeUsd: r.simTotalFeeMicros === null ? null : formatMicrosToDecimal(r.simTotalFeeMicros),
        realTtfMs: r.realTtfMs,
        simTtfMs: r.simTtfMs,
      })),
    };
  }

  public getRiskAlerts() {
    return {
      env: this.env,
      venue: this.activeVenue,
      alerts: this.opts.expirationDaemon?.getAlerts() ?? [],
      oratsQuota: this.opts.oratsClient?.getQuotaTelemetrySnapshot() ?? null,
    };
  }

  public async evaluateSimWorkingOrders(nowUtcMs?: number) {
    if (this.opts.localSim === undefined) {
      return [];
    }
    return await this.opts.localSim.evaluateWorkingOrders(nowUtcMs);
  }

  /**
   * Sub-second portfolio Greeks read purely from cached WS/ORATS state and ExecStoreV2 open lots
   * (zero external HTTP requests on the hot path).
   */
  public getPortfolioGreeks(nowUtcMs = this.now()) {
    if (!this.isLocalSimActive() || this.opts.localSim === undefined || this.opts.simStore === undefined || this.opts.livePricing === undefined) {
      throw new ExecutionError(409, 'EXECUTION_VENUE_NOT_LOCAL_SIM');
    }
    const localSim = this.opts.localSim;
    const simStore = this.opts.simStore;
    const livePricing = this.opts.livePricing;
    const orats = this.opts.oratsClient ?? null;

    const spySpotRaw =
      livePricing.getLiveUnderlyingQuote('SPY')?.price ??
      orats?.getCachedLiveSummarySnapshot('SPY')?.row?.stockPrice ??
      orats?.getCachedBatchCoreRow('SPY')?.stockPrice ??
      orats?.getCachedHybridSurface('SPY')?.stockPrice ??
      null;
    const spySpot = spySpotRaw !== null && Number.isFinite(spySpotRaw) && spySpotRaw > 0 ? spySpotRaw : null;

    const openLots = simStore.listPositionLots({ venue: 'LOCAL_SIM', status: 'OPEN' });
    const inputs: PortfolioPositionGreeksInput[] = [];

    for (const lot of openLots) {
      if (lot.signedQty === 0n) continue;
      const underlying = lot.underlying.trim().toUpperCase();
      const batchCore = orats?.getCachedBatchCoreRow(underlying);
      const liveSummary = orats?.getCachedLiveSummarySnapshot(underlying)?.row ?? null;
      const liveStrikes = orats?.getCachedLiveStrikesSnapshot(underlying)?.rows;
      const liveOptQuote = orats?.getCachedLiveOptionQuote(lot.symbol);
      const hybridSurface = orats?.getCachedHybridSurface(underlying);

      const spotCandidate =
        livePricing.getLiveUnderlyingQuote(underlying)?.price ??
        liveSummary?.stockPrice ??
        batchCore?.stockPrice ??
        liveOptQuote?.stockPrice ??
        hybridSurface?.stockPrice ??
        Number.NaN;

      const betaCandidate = firstFiniteNumber(batchCore?.betaToSpy, liveSummary?.betaToSpy);

      if (lot.assetClass === 'US_EQUITY') {
        inputs.push({
          id: lot.lotId,
          assetClass: 'US_EQUITY',
          symbol: lot.symbol,
          underlying,
          signedQty: Number(lot.signedQty),
          multiplier: lot.multiplier,
          spot: spotCandidate,
          betaToSpy: betaCandidate,
        });
        continue;
      }

      const desc = localSim.describeContract(lot.symbol);
      const strike = lot.strikeMicros !== undefined ? Number(lot.strikeMicros) / 1_000_000 : Number.NaN;
      const expirationStr = lot.expiration ?? null;
      const settlementMs =
        expirationStr !== null
          ? etWallTimeToUtcMs(
              expirationStr,
              desc.settlementTime === 'AM' ? 9 : 16,
              desc.settlementTime === 'AM' ? 30 : 0,
            )
          : null;
      const timeToExpiryYears =
        settlementMs !== null && settlementMs > nowUtcMs
          ? (settlementMs - nowUtcMs) / (365 * 86_400_000)
          : Number.NaN;

      const optionType = lot.optionType === 'C' ? 'call' : lot.optionType === 'P' ? 'put' : undefined;
      const matchingLiveStrike =
        expirationStr !== null && Number.isFinite(strike) && liveStrikes !== undefined
          ? liveStrikes.find(
              (r) => r.expirDate === expirationStr && Math.abs(r.strike - strike) <= 1e-6,
            )
          : undefined;
      const matchingHybridStrike =
        expirationStr !== null && Number.isFinite(strike) && hybridSurface !== undefined
          ? hybridSurface.strikes.find(
              (r) => r.expirDate === expirationStr && Math.abs(r.strike - strike) <= 1e-6,
            )
          : undefined;

      const ivCandidate = firstPositiveNumber(
        liveOptQuote?.smvVol,
        liveOptQuote?.iv,
        optionType === 'call' ? matchingLiveStrike?.callMidIv : matchingLiveStrike?.putMidIv,
        matchingLiveStrike?.smvVol,
        optionType === 'call' ? matchingHybridStrike?.callMidIv : matchingHybridStrike?.putMidIv,
        matchingHybridStrike?.smvVol,
      );

      const rateCandidate = firstFiniteNumber(
        liveOptQuote?.riskFree30,
        matchingLiveStrike?.riskFree30,
        liveSummary?.riskFree30,
        batchCore?.riskFree30,
      );

      const discreteDividends: DiscreteCashDividend[] = [];
      if (
        batchCore !== undefined &&
        Number.isFinite(batchCore.divAmt) &&
        batchCore.divAmt > 0 &&
        batchCore.divDate !== null &&
        Number.isFinite(timeToExpiryYears) &&
        timeToExpiryYears > 0
      ) {
        const exDivMs = etWallTimeToUtcMs(batchCore.divDate, 9, 30);
        if (exDivMs !== null && exDivMs > nowUtcMs) {
          const divTimeYears = (exDivMs - nowUtcMs) / (365 * 86_400_000);
          if (divTimeYears > 0 && divTimeYears <= timeToExpiryYears) {
            discreteDividends.push({ time: divTimeYears, amount: batchCore.divAmt });
          }
        }
      }

      const rawYield = firstNonNegativeNumber(
        liveOptQuote?.yieldRate,
        matchingLiveStrike?.yieldRate,
        liveSummary?.yieldRate,
        batchCore?.yieldRate,
        hybridSurface?.yieldRate,
      );
      const dividendYield = discreteDividends.length > 0 ? 0 : (rawYield ?? Number.NaN);

      const exerciseStyle: 'AMERICAN' | 'EUROPEAN' | undefined =
        lot.exerciseStyle === 'EUROPEAN'
          ? 'EUROPEAN'
          : lot.exerciseStyle === 'AMERICAN'
            ? 'AMERICAN'
            : desc.exerciseStyle === 'EUROPEAN'
              ? 'EUROPEAN'
              : desc.exerciseStyle === 'AMERICAN'
                ? 'AMERICAN'
                : undefined;

      inputs.push({
        id: lot.lotId,
        assetClass: 'US_OPTION',
        symbol: lot.symbol,
        underlying,
        signedQty: Number(lot.signedQty),
        multiplier: lot.multiplier,
        spot: spotCandidate,
        betaToSpy: betaCandidate,
        ...(Number.isFinite(strike) ? { strike } : {}),
        ...(Number.isFinite(timeToExpiryYears) ? { timeToExpiryYears } : {}),
        ...(rateCandidate !== null ? { rate: rateCandidate } : {}),
        ...(Number.isFinite(dividendYield) ? { dividendYield } : {}),
        ...(ivCandidate !== null ? { iv: ivCandidate } : {}),
        ...(optionType !== undefined ? { optionType } : {}),
        ...(exerciseStyle !== undefined ? { exerciseStyle } : {}),
        ...(discreteDividends.length > 0 ? { discreteDividends } : {}),
      });
    }

    const summary = computePortfolioGreeks({ spySpot, positions: inputs });
    return {
      env: this.env,
      venue: this.activeVenue,
      computedAtUtcMs: nowUtcMs,
      spySpot,
      coveredLegs: summary.coveredLegs,
      totalLegs: summary.totalLegs,
      summaryStatus:
        summary.totalLegs === 0
          ? ('EMPTY' as const)
          : summary.coveredLegs === summary.totalLegs && Number.isFinite(summary.netDeltaShares)
            ? ('COMPLETE' as const)
            : ('PARTIAL_OR_UNAVAILABLE' as const),
      units: PORTFOLIO_GREEKS_UNITS,
      netDeltaShares: finiteOrNull(summary.netDeltaShares),
      spyBetaWeightedDelta: finiteOrNull(summary.spyBetaWeightedDelta),
      netGammaDollarsPer1Pct: finiteOrNull(summary.netGammaDollarsPer1Pct),
      netThetaDollarsPerDay: finiteOrNull(summary.netThetaDollarsPerDay),
      netVegaDollarsPer1VolPt: finiteOrNull(summary.netVegaDollarsPer1VolPt),
      netVannaDollarsPer1VolPt: finiteOrNull(summary.netVannaDollarsPer1VolPt),
      netCharmDollarsPerDay: finiteOrNull(summary.netCharmDollarsPerDay),
      positions: summary.positions.map((p) => ({
        id: p.id,
        assetClass: p.assetClass,
        symbol: p.symbol,
        underlying: p.underlying,
        signedQty: p.signedQty,
        multiplier: p.multiplier,
        status: p.status,
        model: p.model,
        deltaShares: finiteOrNull(p.deltaShares),
        spyBetaWeightedDelta: finiteOrNull(p.spyBetaWeightedDelta),
        gammaDollarsPer1Pct: finiteOrNull(p.gammaDollarsPer1Pct),
        thetaDollarsPerDay: finiteOrNull(p.thetaDollarsPerDay),
        vegaDollarsPer1VolPt: finiteOrNull(p.vegaDollarsPer1VolPt),
        vannaDollarsPer1VolPt: finiteOrNull(p.vannaDollarsPer1VolPt),
        charmDollarsPerDay: finiteOrNull(p.charmDollarsPerDay),
      })),
    };
  }

  /**
   * Computes live portfolio risk budget, SPY-beta x IV stress matrix, beta-delta hedge recommendation,
   * and Theta-to-Remaining-Risk harvest scanner strictly from in-memory caches and SQLite state
   * (zero external REST/HTTP calls on the hot path).
   */
  public async getPortfolioAnalytics(opts?: {
    readonly mutedPositionIds?: readonly string[];
    readonly nowUtcMs?: number;
  }) {
    if (
      this.opts.localSim === undefined ||
      this.opts.simStore === undefined ||
      this.opts.livePricing === undefined ||
      (!this.isLocalSimActive() && !this.isIbkrActive())
    ) {
      throw new ExecutionError(409, 'PORTFOLIO_ANALYTICS_UNAVAILABLE_ON_VENUE');
    }
    const nowUtcMs = opts?.nowUtcMs ?? this.now();
    const localSim = this.opts.localSim;
    const simStore = this.opts.simStore;
    const livePricing = this.opts.livePricing;
    const orats = this.opts.oratsClient ?? null;
    const venue = this.activeVenue;
    const mutedSet = new Set(opts?.mutedPositionIds ?? []);

    const acctSnapshot = this.isLocalSimActive()
      ? await localSim.getAccount()
      : (() => {
          const stored = simStore.getAccount(venue);
          const cash = stored?.cashBalanceMicros ?? 0n;
          const initM = stored?.initialMarginReqMicros ?? 0n;
          const maintM = stored?.maintenanceMarginReqMicros ?? 0n;
          const res = stored?.openOrderReserveMicros ?? 0n;
          const el = cash - maintM;
          return {
            venue,
            accountId: stored?.accountId ?? venue,
            asOfUtcMs: nowUtcMs,
            cashBalanceMicros: cash,
            netLiquidationMicros: cash,
            equityWithLoanMicros: cash,
            initialMarginReqMicros: initM,
            maintenanceMarginReqMicros: maintM,
            openOrderReserveMicros: res,
            availableFundsMicros: cash - initM - res,
            excessLiquidityMicros: el,
            intradayMarginDeficitMicros: el < 0n ? -el : 0n,
            marginCallActive: el < 0n,
          };
        })();

    const spySpotRaw =
      livePricing.getLiveUnderlyingQuote('SPY')?.price ??
      orats?.getCachedLiveSummarySnapshot('SPY')?.row?.stockPrice ??
      orats?.getCachedBatchCoreRow('SPY')?.stockPrice ??
      orats?.getCachedHybridSurface('SPY')?.stockPrice ??
      null;
    const spySpot = spySpotRaw !== null && Number.isFinite(spySpotRaw) && spySpotRaw > 0 ? spySpotRaw : null;

    const openLots = simStore.listPositionLots({ venue, status: 'OPEN' });
    const openStrategies = simStore
      .listStrategies(venue, ['OPEN', 'PARTIALLY_CLOSED'])
      .filter((s) => s.openQty > 0);

    const stressInputs: StressPositionInput[] = [];
    const lotStrategyById = new Map<string, string | null>();
    for (const lot of openLots) {
      if (lot.signedQty === 0n) continue;
      lotStrategyById.set(lot.lotId, lot.strategyId);
      const underlying = lot.underlying.trim().toUpperCase();
      const batchCore = orats?.getCachedBatchCoreRow(underlying);
      const liveSummary = orats?.getCachedLiveSummarySnapshot(underlying)?.row ?? null;
      const liveStrikes = orats?.getCachedLiveStrikesSnapshot(underlying)?.rows;
      const liveOptQuote = orats?.getCachedLiveOptionQuote(lot.symbol);
      const hybridSurface = orats?.getCachedHybridSurface(underlying);
      const liveSnap = livePricing.getLiveOptionQuoteSnapshot(lot.symbol);

      const spotCandidate =
        livePricing.getLiveUnderlyingQuote(underlying)?.price ??
        liveSummary?.stockPrice ??
        batchCore?.stockPrice ??
        liveOptQuote?.stockPrice ??
        hybridSurface?.stockPrice ??
        Number.NaN;

      const betaCandidate = firstFiniteNumber(batchCore?.betaToSpy, liveSummary?.betaToSpy);

      if (lot.assetClass === 'US_EQUITY') {
        stressInputs.push({
          id: lot.lotId,
          assetClass: 'US_EQUITY',
          symbol: lot.symbol,
          underlying,
          signedQty: Number(lot.signedQty),
          multiplier: lot.multiplier,
          spot: spotCandidate,
          betaToSpy: betaCandidate,
          isStandard: lot.isStandard,
        });
        continue;
      }

      const desc = localSim.describeContract(lot.symbol);
      const strike = lot.strikeMicros !== undefined ? Number(lot.strikeMicros) / 1_000_000 : Number.NaN;
      const expirationStr = lot.expiration ?? null;
      const settlementMs =
        expirationStr !== null
          ? etWallTimeToUtcMs(
              expirationStr,
              desc.settlementTime === 'AM' ? 9 : 16,
              desc.settlementTime === 'AM' ? 30 : 0,
            )
          : null;
      const timeToExpiryYears =
        settlementMs !== null && settlementMs > nowUtcMs
          ? (settlementMs - nowUtcMs) / (365 * 86_400_000)
          : Number.NaN;
      const optionType = lot.optionType === 'C' ? 'call' : lot.optionType === 'P' ? 'put' : undefined;
      const matchingLiveStrike =
        expirationStr !== null && Number.isFinite(strike) && liveStrikes !== undefined
          ? liveStrikes.find(
              (r) => r.expirDate === expirationStr && Math.abs(r.strike - strike) <= 1e-6,
            )
          : undefined;
      const matchingHybridStrike =
        expirationStr !== null && Number.isFinite(strike) && hybridSurface !== undefined
          ? hybridSurface.strikes.find(
              (r) => r.expirDate === expirationStr && Math.abs(r.strike - strike) <= 1e-6,
            )
          : undefined;

      const ivCandidate = firstPositiveNumber(
        liveOptQuote?.smvVol,
        liveOptQuote?.iv,
        liveSnap?.iv,
        optionType === 'call' ? matchingLiveStrike?.callMidIv : matchingLiveStrike?.putMidIv,
        matchingLiveStrike?.smvVol,
        optionType === 'call' ? matchingHybridStrike?.callMidIv : matchingHybridStrike?.putMidIv,
        matchingHybridStrike?.smvVol,
      );
      const rateCandidate = firstFiniteNumber(
        liveOptQuote?.riskFree30,
        matchingLiveStrike?.riskFree30,
        liveSummary?.riskFree30,
        batchCore?.riskFree30,
      );
      const discreteDividends: DiscreteCashDividend[] = [];
      if (
        batchCore !== undefined &&
        Number.isFinite(batchCore.divAmt) &&
        batchCore.divAmt > 0 &&
        batchCore.divDate !== null &&
        Number.isFinite(timeToExpiryYears) &&
        timeToExpiryYears > 0
      ) {
        const exDivMs = etWallTimeToUtcMs(batchCore.divDate, 9, 30);
        if (exDivMs !== null && exDivMs > nowUtcMs) {
          const divTimeYears = (exDivMs - nowUtcMs) / (365 * 86_400_000);
          if (divTimeYears > 0 && divTimeYears <= timeToExpiryYears) {
            discreteDividends.push({ time: divTimeYears, amount: batchCore.divAmt });
          }
        }
      }
      const rawYield = firstNonNegativeNumber(
        liveOptQuote?.yieldRate,
        matchingLiveStrike?.yieldRate,
        liveSummary?.yieldRate,
        batchCore?.yieldRate,
        hybridSurface?.yieldRate,
      );
      const dividendYield = discreteDividends.length > 0 ? 0 : (rawYield ?? 0);
      const exerciseStyle: 'AMERICAN' | 'EUROPEAN' | undefined =
        lot.exerciseStyle === 'EUROPEAN'
          ? 'EUROPEAN'
          : lot.exerciseStyle === 'AMERICAN'
            ? 'AMERICAN'
            : desc.exerciseStyle === 'EUROPEAN'
              ? 'EUROPEAN'
              : desc.exerciseStyle === 'AMERICAN'
                ? 'AMERICAN'
                : undefined;

      stressInputs.push({
        id: lot.lotId,
        assetClass: 'US_OPTION',
        symbol: lot.symbol,
        underlying,
        signedQty: Number(lot.signedQty),
        multiplier: lot.multiplier,
        spot: spotCandidate,
        betaToSpy: betaCandidate,
        isStandard: lot.isStandard,
        ...(Number.isFinite(strike) ? { strike } : {}),
        ...(Number.isFinite(timeToExpiryYears) ? { timeToExpiryYears } : {}),
        ...(rateCandidate !== null ? { rate: rateCandidate } : {}),
        dividendYield,
        ...(ivCandidate !== null ? { iv: ivCandidate } : {}),
        ...(optionType !== undefined ? { optionType } : {}),
        ...(exerciseStyle !== undefined ? { exerciseStyle } : {}),
        ...(discreteDividends.length > 0 ? { discreteDividends } : {}),
      });
    }

    const stress = evaluatePortfolioStressMatrix({
      positions: stressInputs,
      account: {
        cashBalanceMicros: acctSnapshot.cashBalanceMicros,
        maintenanceMarginReqMicros: acctSnapshot.maintenanceMarginReqMicros,
        allowLeaps: localSim.getConfig().allowLeaps,
      },
      mutedPositionIds: mutedSet,
    });

    const activeGreeksInputs = stressInputs.filter((p) => !mutedSet.has(p.id));
    const activeGreeks = computePortfolioGreeks({ spySpot, positions: activeGreeksInputs });

    // Risk budget decomposition by underlying and DTE bucket (purely in-memory)
    const nlvMicros = acctSnapshot.netLiquidationMicros;
    const nlvUsd = Number(nlvMicros) / 1_000_000;
    const byUnderlyingMap = new Map<string, { riskMicros: Micros; count: number }>();
    const dteBuckets = {
      '0_2_DTE': { riskMicros: 0n, count: 0 },
      '3_7_DTE': { riskMicros: 0n, count: 0 },
      '8_21_DTE': { riskMicros: 0n, count: 0 },
      '22_PLUS_DTE': { riskMicros: 0n, count: 0 },
    };
    const classifyDte = (dteDays: number): keyof typeof dteBuckets =>
      dteDays <= 2 ? '0_2_DTE' : dteDays <= 7 ? '3_7_DTE' : dteDays <= 21 ? '8_21_DTE' : '22_PLUS_DTE';

    const coveredStrategyIds = new Set<string>();
    const harvestInputs: ThetaHarvestComboInput[] = [];
    const simConfig = localSim.getConfig();
    const tradeDateEt = getEtDateTimeParts(nowUtcMs).tradeDateEt;
    let totalDefinedRiskMicros: Micros | null = 0n;

    for (const strat of openStrategies) {
      const stratLots = openLots.filter((l) => l.strategyId === strat.strategyId);
      const isStratMuted = stratLots.length > 0 && stratLots.every((l) => mutedSet.has(l.lotId));
      if (isStratMuted) continue;

      const marginLegs: MarginLegSpec[] = strat.legs.map((leg) => ({
        side: leg.side,
        ratioQty: leg.ratioQty,
        descriptor: localSim.describeContract(leg.symbol),
      }));
      const margin = evaluateCompositeRegTMargin(marginLegs, strat.openQty, strat.openNetDebitMicros);
      if (margin.ok) {
        coveredStrategyIds.add(strat.strategyId);
        const scale = BigInt(margin.multiplier) * BigInt(strat.openQty);
        const rawRisk = margin.initMarginReqMicros + strat.openNetDebitMicros * scale;
        const posRisk = rawRisk > 0n ? rawRisk : 0n;
        if (totalDefinedRiskMicros !== null) {
          totalDefinedRiskMicros += posRisk;
        }
        const prevU = byUnderlyingMap.get(strat.underlying) ?? { riskMicros: 0n, count: 0 };
        byUnderlyingMap.set(strat.underlying, {
          riskMicros: prevU.riskMicros + posRisk,
          count: prevU.count + 1,
        });

        let minRemainingDte = Number.POSITIVE_INFINITY;
        let minSettlementMs: number | null = null;
        for (const ml of marginLegs) {
          const exp = ml.descriptor.expiration;
          if (exp === undefined) continue;
          const setMs = etWallTimeToUtcMs(
            exp,
            ml.descriptor.settlementTime === 'AM' ? 9 : 16,
            ml.descriptor.settlementTime === 'AM' ? 30 : 0,
          );
          if (setMs !== null) {
            const remDte = Math.max(0, (setMs - nowUtcMs) / 86_400_000);
            if (remDte < minRemainingDte) {
              minRemainingDte = remDte;
              minSettlementMs = setMs;
            }
          }
        }
        const bucketKey = classifyDte(Number.isFinite(minRemainingDte) ? minRemainingDte : 30);
        dteBuckets[bucketKey].riskMicros += posRisk;
        dteBuckets[bucketKey].count += 1;

        // Theta harvest candidate for defined-risk credit strategies (in-memory mid close quote)
        if (strat.openNetDebitMicros < 0n && margin.widthPerShareMicros > 0n) {
          let closeMidPerUnitUsd = 0;
          let quotesComplete = true;
          const exitFeeLegs = [];
          for (const leg of strat.legs) {
            const snap = livePricing.getLiveOptionQuoteSnapshot(leg.symbol);
            const bid = snap?.bid;
            const ask = snap?.ask;
            if (bid === undefined || bid === null || ask === undefined || ask === null || !Number.isFinite(bid) || !Number.isFinite(ask)) {
              quotesComplete = false;
              break;
            }
            const mid = (bid + ask) / 2;
            const closeSide = leg.side === 'buy' ? ('sell' as const) : ('buy' as const);
            closeMidPerUnitUsd += (closeSide === 'buy' ? 1 : -1) * mid * leg.ratioQty;
            const desc = localSim.describeContract(leg.symbol);
            exitFeeLegs.push({
              symbol: leg.symbol,
              assetClass: 'US_OPTION' as const,
              side: closeSide,
              ratioQty: leg.ratioQty,
              multiplier: desc.multiplier,
              fillPriceMicros: parseDecimalToMicros(Math.max(0.01, mid).toFixed(6)) ?? 100_000n,
              isIndex: desc.settlementType === 'CASH',
            });
          }
          if (quotesComplete && exitFeeLegs.length >= 1 && exitFeeLegs.length <= 4) {
            const closeDebitMicros = parseDecimalToMicros(closeMidPerUnitUsd.toFixed(6)) ?? 0n;
            const exitFees = computeIbkrComboExecutionFees({
              filledOrderQty: strat.openQty,
              legs: exitFeeLegs,
              tradeDate: tradeDateEt,
              exchangeProfile: simConfig.exchangeProfile,
            }).orderFees.totalFeeMicros;
            const stratTheta = activeGreeks.positions
              .filter((gp) => lotStrategyById.get(gp.id) === strat.strategyId)
              .reduce((sum, gp) => sum + (Number.isFinite(gp.thetaDollarsPerDay) ? gp.thetaDollarsPerDay : 0), 0);
            const remDte = Number.isFinite(minRemainingDte) ? minRemainingDte : 0;
            const entryDte =
              minSettlementMs !== null
                ? Math.max(remDte, (minSettlementMs - strat.openedAtUtcMs) / 86_400_000)
                : remDte;
            harvestInputs.push({
              strategyId: strat.strategyId,
              entryCreditPerUnitMicros: -strat.openNetDebitMicros,
              currentCloseDebitPerUnitMicros: closeDebitMicros,
              widthPerUnitMicros: margin.widthPerShareMicros,
              openQty: strat.openQty,
              multiplier: margin.multiplier,
              entryDteDays: entryDte,
              remainingDteDays: remDte,
              netThetaDailyUsd: stratTheta,
              estimatedExitFeesMicros: exitFees,
            });
          }
        }
      } else {
        totalDefinedRiskMicros = null;
      }
    }

    if (totalDefinedRiskMicros !== null) {
      for (const lot of openLots) {
        if (lot.signedQty === 0n || mutedSet.has(lot.lotId)) continue;
        if (lot.strategyId !== null && coveredStrategyIds.has(lot.strategyId) && lot.assetClass === 'US_OPTION') {
          continue;
        }
        if (lot.signedQty < 0n) {
          totalDefinedRiskMicros = null;
          break;
        }
        if (lot.totalCostMicros > 0n) {
          totalDefinedRiskMicros += lot.totalCostMicros;
          const prevU = byUnderlyingMap.get(lot.underlying) ?? { riskMicros: 0n, count: 0 };
          byUnderlyingMap.set(lot.underlying, {
            riskMicros: prevU.riskMicros + lot.totalCostMicros,
            count: prevU.count + 1,
          });
        }
      }
    }

    const openDefinedRiskPctOfNlv =
      totalDefinedRiskMicros !== null && nlvMicros > 0n
        ? Number(roundQuotient(totalDefinedRiskMicros * 100_000_000n, nlvMicros)) / 1e6
        : null;
    const budgetStatus: 'OK' | 'AMBER' | 'RED' | 'UNKNOWN' =
      openDefinedRiskPctOfNlv === null
        ? 'UNKNOWN'
        : openDefinedRiskPctOfNlv > 20
          ? 'RED'
          : openDefinedRiskPctOfNlv > 15
            ? 'AMBER'
            : 'OK';

    const betaDelta = activeGreeks.spyBetaWeightedDelta;
    const betaDeltaNotionalUsd =
      spySpot !== null && Number.isFinite(betaDelta) ? betaDelta * spySpot : null;
    const betaDeltaNotionalPctOfNlv =
      betaDeltaNotionalUsd !== null && nlvUsd > 0 ? (betaDeltaNotionalUsd / nlvUsd) * 100 : null;
    const refSpreadDelta = Number.isFinite(betaDelta) && betaDelta < 0 ? 25 : -25;
    const spyHedge = computeSpyBetaDeltaHedge({
      spyBetaWeightedDelta: betaDelta,
      hedgeSpreadDeltaSharesPerLot: refSpreadDelta,
    });
    const harvestEvals = evaluateThetaHarvestScanner(harvestInputs);

    const pctFromMicros = (m: Micros): number | null =>
      nlvMicros > 0n ? Number(roundQuotient(m * 100_000_000n, nlvMicros)) / 1e6 : null;

    return {
      env: this.env,
      venue,
      computedAtUtcMs: nowUtcMs,
      mutedPositionIds: [...mutedSet],
      spySpot,
      riskBudget: {
        netLiquidationUsd: formatMicrosToDecimal(nlvMicros),
        availableFundsUsd: formatMicrosToDecimal(acctSnapshot.availableFundsMicros),
        excessLiquidityUsd: formatMicrosToDecimal(acctSnapshot.excessLiquidityMicros),
        openDefinedRiskUsd:
          totalDefinedRiskMicros === null ? null : formatMicrosToDecimal(totalDefinedRiskMicros),
        openDefinedRiskPctOfNlv,
        status: budgetStatus,
        spyBetaWeightedDelta: finiteOrNull(betaDelta),
        betaDeltaNotionalUsd,
        betaDeltaNotionalPctOfNlv,
        byUnderlying: [...byUnderlyingMap.entries()].map(([underlying, entry]) => ({
          underlying,
          definedRiskUsd: formatMicrosToDecimal(entry.riskMicros),
          pctOfNlv: pctFromMicros(entry.riskMicros),
          count: entry.count,
        })),
        byDteBucket: {
          '0_2_DTE': {
            definedRiskUsd: formatMicrosToDecimal(dteBuckets['0_2_DTE'].riskMicros),
            pctOfNlv: pctFromMicros(dteBuckets['0_2_DTE'].riskMicros),
            count: dteBuckets['0_2_DTE'].count,
          },
          '3_7_DTE': {
            definedRiskUsd: formatMicrosToDecimal(dteBuckets['3_7_DTE'].riskMicros),
            pctOfNlv: pctFromMicros(dteBuckets['3_7_DTE'].riskMicros),
            count: dteBuckets['3_7_DTE'].count,
          },
          '8_21_DTE': {
            definedRiskUsd: formatMicrosToDecimal(dteBuckets['8_21_DTE'].riskMicros),
            pctOfNlv: pctFromMicros(dteBuckets['8_21_DTE'].riskMicros),
            count: dteBuckets['8_21_DTE'].count,
          },
          '22_PLUS_DTE': {
            definedRiskUsd: formatMicrosToDecimal(dteBuckets['22_PLUS_DTE'].riskMicros),
            pctOfNlv: pctFromMicros(dteBuckets['22_PLUS_DTE'].riskMicros),
            count: dteBuckets['22_PLUS_DTE'].count,
          },
        },
      },
      stressMatrix: {
        coverageStatus: stress.coverageStatus,
        activePositionsCount: stress.activePositionsCount,
        coveredPositionsCount: stress.coveredPositionsCount,
        missingBetaSymbols: stress.missingBetaSymbols,
        missingIvSymbols: stress.missingIvSymbols,
        worstTotalPnlUsd: finiteOrNull(stress.worstTotalPnlUsd),
        cells: stress.cells.map((c) => ({
          spyShockPct: c.spyShockPct,
          ivShockPts: c.ivShockPts,
          totalPnlUsd: finiteOrNull(c.totalPnlUsd),
          coveredPnlUsd: finiteOrNull(c.coveredPnlUsd),
          excessLiquidityPostShockUsd: formatMicrosToDecimal(c.excessLiquidityPostShockMicros),
          excessLiquidityPostShockMicros: c.excessLiquidityPostShockMicros.toString(),
          intradayMarginDeficitUsd: formatMicrosToDecimal(c.intradayMarginDeficitMicros),
          finra4210DeficitActive: c.finra4210DeficitActive,
        })),
      },
      spyHedge: {
        ok: spyHedge.ok,
        direction: refSpreadDelta < 0 ? ('BEARISH_SPY_SPREAD' as const) : ('BULLISH_SPY_SPREAD' as const),
        referenceSpreadDeltaPerLot: refSpreadDelta,
        hedgeLots: spyHedge.hedgeLots,
        residualBetaDelta: finiteOrNull(spyHedge.residualBetaDelta),
      },
      thetaHarvest: harvestEvals.map((e) => ({
        strategyId: e.strategyId,
        creditCapturedPct: finiteOrNull(e.creditCapturedPct),
        dteElapsedPct: finiteOrNull(e.dteElapsedPct),
        remainingNetGainUsd: formatMicrosToDecimal(e.remainingNetGainMicros),
        remainingRiskUsd: formatMicrosToDecimal(e.remainingRiskMicros),
        remainingGainToRiskRatio: finiteOrNull(e.remainingGainToRiskRatio),
        dailyThetaPer1kRemainingRiskUsd: finiteOrNull(e.dailyThetaPer1kRemainingRiskUsd),
        signal: e.signal,
        reason: e.reason,
      })),
    };
  }

  private session(): Session { return { env: this.env, epoch: this.epoch }; }
  private sameSession(session: Session): boolean { return session.env === this.env && session.epoch === this.epoch; }
  private checkSession(session: Session): void {
    if (!this.sameSession(session)) throw new ExecutionError(409, 'EXECUTION_SESSION_CHANGED');
  }

  private ledgerRows(env: EnvMode): readonly BrokerRecord[] {
    const path = this.opts.config.sqlitePath;
    if (path !== ':memory:') {
      const db = new DatabaseSync(path, { readOnly: true });
      try {
        return db.prepare("SELECT * FROM exec_strategies WHERE env=? AND open_qty>0 AND status IN ('OPEN','PARTIALLY_CLOSED')")
          .all(env);
      } finally { db.close(); }
    }
    const rows: BrokerRecord[] = [];
    const ids = this.knownStrategies.get(env);
    for (const id of ids ?? []) {
      const row = this.opts.journal.getStrategy(env, id);
      if (row !== undefined) rows.push(row);
    }
    return rows;
  }

  private group(env: EnvMode, raw: readonly BrokerRecord[]) {
    const positions = raw.flatMap(value => {
      const p = positionInput(value); return p === null ? [] : [p];
    });
    const ledger = this.ledgerRows(env).flatMap(row => {
      const parsed = ledgerCombo(row); return parsed === null ? [] : [parsed];
    });
    return groupOptionPositions(positions, ledger);
  }

  private buildLocalSimPositionsAndLedger(): {
    readonly positions: readonly BrokerPositionInput[];
    readonly ledger: readonly LedgerComboInput[];
    readonly openLotsJson: readonly Readonly<Record<string, unknown>>[];
  } {
    const simStore = this.opts.simStore;
    const livePricing = this.opts.livePricing;
    if (simStore === undefined || livePricing === undefined) {
      return { positions: [], ledger: [], openLotsJson: [] };
    }
    const openLots = simStore.listPositionLots({ venue: 'LOCAL_SIM', status: 'OPEN' });
    const optionAgg = new Map<string, { signedQty: bigint; totalCost: bigint; multiplier: number }>();
    const equityAgg = new Map<string, { signedQty: bigint; totalCost: bigint }>();
    const openLotsJson: Readonly<Record<string, unknown>>[] = [];

    for (const lot of openLots) {
      if (lot.signedQty === 0n) continue;
      openLotsJson.push({
        lotId: lot.lotId,
        venue: lot.venue,
        assetClass: lot.assetClass,
        symbol: lot.symbol,
        underlying: lot.underlying,
        signedQty: lot.signedQty.toString(),
        multiplier: lot.multiplier,
        avgNetDebitPerUnitUsd: formatMicrosToDecimal(lot.avgNetDebitPerUnitMicros),
        totalCostUsd: formatMicrosToDecimal(lot.totalCostMicros),
        feesPaidUsd: formatMicrosToDecimal(lot.feesPaidMicros),
        strategyId: lot.strategyId,
        status: lot.status,
      });

      if (lot.assetClass === 'US_EQUITY') {
        const cur = equityAgg.get(lot.symbol) ?? { signedQty: 0n, totalCost: 0n };
        cur.signedQty += lot.signedQty;
        cur.totalCost += lot.totalCostMicros;
        equityAgg.set(lot.symbol, cur);
      } else {
        const cur = optionAgg.get(lot.symbol) ?? { signedQty: 0n, totalCost: 0n, multiplier: lot.multiplier };
        cur.signedQty += lot.signedQty;
        cur.totalCost += lot.totalCostMicros;
        optionAgg.set(lot.symbol, cur);
      }
    }

    const positions: BrokerPositionInput[] = [];
    for (const [symbol, agg] of optionAgg.entries()) {
      if (agg.signedQty === 0n) continue;
      const absQty = agg.signedQty < 0n ? -agg.signedQty : agg.signedQty;
      const absCost = agg.totalCost < 0n ? -agg.totalCost : agg.totalCost;
      const avgMicros = absCost / (absQty * BigInt(agg.multiplier));
      positions.push({
        assetClass: 'us_option',
        symbol,
        signedQty: Number(agg.signedQty),
        averageEntryPrice: formatMicrosToDecimal(avgMicros),
      });
    }
    for (const [symbol, agg] of equityAgg.entries()) {
      if (agg.signedQty === 0n) continue;
      const absQty = agg.signedQty < 0n ? -agg.signedQty : agg.signedQty;
      const absCost = agg.totalCost < 0n ? -agg.totalCost : agg.totalCost;
      const avgMicros = absCost / absQty;
      const spotObs = livePricing.getLiveUnderlyingQuote(symbol);
      const spotMicros =
        spotObs !== undefined && spotObs.price !== null && Number.isFinite(spotObs.price) && spotObs.price > 0
          ? parseDecimalToMicros(spotObs.price.toFixed(6))
          : null;
      positions.push({
        assetClass: 'us_equity',
        symbol,
        signedQty: agg.signedQty.toString(),
        averageEntryPrice: formatMicrosToDecimal(avgMicros),
        ...(spotMicros !== null ? { marketValue: formatMicrosToDecimal(agg.signedQty * spotMicros) } : {}),
      });
    }

    const validStratTypes = strategies as ReadonlySet<string>;
    const ledger: LedgerComboInput[] = simStore
      .listStrategies('LOCAL_SIM', ['OPEN', 'PARTIALLY_CLOSED'])
      .filter(s => s.openQty > 0 && s.legs.length >= 2)
      .map(s => ({
        strategyId: s.strategyId,
        strategyType: validStratTypes.has(s.strategyType) ? s.strategyType as StrategyType : 'CUSTOM_DEFINED',
        openQty: s.openQty,
        legs: s.legs.map(l => ({ symbol: l.symbol, side: l.side, ratioQty: l.ratioQty })),
        entryNetPriceSigned: formatMicrosToDecimal(-s.openNetDebitMicros),
      }));

    return { positions, ledger, openLotsJson };
  }

  private async getCombos(session: Session, raw: readonly BrokerRecord[], quotes: boolean) {
    if (this.isLocalSimActive() && this.opts.localSim !== undefined && this.opts.livePricing !== undefined && this.opts.simStore !== undefined) {
      const localSim = this.opts.localSim;
      const livePricing = this.opts.livePricing;
      const simStore = this.opts.simStore;
      const { positions, ledger, openLotsJson } = this.buildLocalSimPositionsAndLedger();
      const grouped = groupOptionPositions(positions, ledger);

      // Include single-leg OPEN strategies from strategies_v2 in combos if not already grouped
      const seenComboIds = new Set(grouped.combos.map(c => c.strategyId));
      const allCombos: ComboPositionViewDto[] = [...grouped.combos];
      for (const strat of simStore.listStrategies('LOCAL_SIM', ['OPEN', 'PARTIALLY_CLOSED'])) {
        if (strat.openQty <= 0 || strat.legs.length !== 1 || seenComboIds.has(strat.strategyId)) continue;
        const firstLeg = strat.legs[0];
        if (firstLeg === undefined) continue;
        const parsed = parseOccSymbol(firstLeg.symbol);
        if (parsed === null) continue;
        allCombos.push({
          strategyId: strat.strategyId,
          source: 'LEDGER',
          strategyType: 'CUSTOM_DEFINED',
          underlying: strat.underlying,
          expiration: parsed.expiration,
          openQty: strat.openQty,
          legs: [{ symbol: firstLeg.symbol, side: firstLeg.side, ratioQty: firstLeg.ratioQty }],
          entryNetPriceSigned: formatMicrosToDecimal(-strat.openNetDebitMicros),
        });
      }

      const combos = quotes ? await Promise.all(allCombos.map(async combo => {
        const closeSpecs: LivePricingLegSpec[] = combo.legs.map(leg => ({
          symbol: leg.symbol,
          side: leg.side === 'buy' ? 'sell' : 'buy',
          ratioQty: leg.ratioQty,
          minTickMicros: localSim.describeContract(leg.symbol).minTickMicros,
        }));
        const priced = await livePricing.priceCombo(combo.underlying, closeSpecs);
        if (!priced.nbbo.ok) {
          return {
            ...combo,
            currentMidCloseDebit: null,
            currentNaturalCloseDebit: null,
            unrealizedPnlMid: null,
            unrealizedPnlNatural: null,
            creditCapturedPct: null,
          };
        }
        const entryCredit = combo.entryNetPriceSigned === null ? null : toMoney(combo.entryNetPriceSigned);
        const mult = localSim.describeContract(combo.legs[0]?.symbol ?? '').multiplier;
        const scale = BigInt(mult) * BigInt(combo.openQty);
        const unrealizedMid = entryCredit === null ? null : (entryCredit - priced.nbbo.pMidMicros) * scale;
        const unrealizedNat = entryCredit === null ? null : (entryCredit - priced.nbbo.pNatMicros) * scale;
        const creditPct = entryCredit !== null && entryCredit > 0n
          ? Number(((entryCredit - priced.nbbo.pMidMicros) * 100_000_000n) / entryCredit) / 1e6
          : null;
        return {
          ...combo,
          currentMidCloseDebit: formatMicrosToDecimal(priced.nbbo.pMidMicros),
          currentNaturalCloseDebit: formatMicrosToDecimal(priced.nbbo.pNatMicros),
          unrealizedPnlMid: unrealizedMid === null ? null : formatMicrosToDecimal(unrealizedMid),
          unrealizedPnlNatural: unrealizedNat === null ? null : formatMicrosToDecimal(unrealizedNat),
          creditCapturedPct: creditPct,
        };
      })) : allCombos;

      this.checkSession(session);
      return {
        env: session.env,
        venue: 'LOCAL_SIM' as const,
        combos,
        collateral: grouped.collateral,
        ungroupedOptions: grouped.ungroupedOptions,
        openLots: openLotsJson,
      };
    }

    const grouped = this.group(session.env, raw);
    const combos = quotes ? await Promise.all(grouped.combos.map(async combo => {
      const price = await this.opts.pricing.priceCombo(combo.legs);
      const entry = combo.entryNetPriceSigned === null ? null : toMoney(combo.entryNetPriceSigned);
      const valuation = computeComboCloseValuation(quoteLegs(combo.legs, price), entry, combo.openQty);
      const money = (v: bigint | null): string | null => v === null ? null : formatMicrosToDecimal(v);
      return valuation.ok ? { ...combo, currentMidCloseDebit: money(valuation.currentMidCloseDebit),
        currentNaturalCloseDebit: money(valuation.currentNaturalCloseDebit), unrealizedPnlMid: money(valuation.unrealizedPnlMid),
        unrealizedPnlNatural: money(valuation.unrealizedPnlNatural), creditCapturedPct: valuation.creditCapturedPct }
        : { ...combo, currentMidCloseDebit: null, currentNaturalCloseDebit: null, unrealizedPnlMid: null,
          unrealizedPnlNatural: null, creditCapturedPct: null };
    })) : grouped.combos;
    this.checkSession(session);
    return { env: session.env, ...grouped, combos };
  }

  public async getGroupedPositions() {
    const session = this.session();
    if (this.isLocalSimActive()) {
      const grouped = await this.getCombos(session, [], true);
      for (const combo of grouped.combos) this.publish({ type: 'combo_pnl_tick', env: session.env, occurredAtUtcMs: this.now(), combo });
      return grouped;
    }
    const ibkrAdapter = this.getActiveIbkrAdapter();
    if (ibkrAdapter !== undefined) {
      let rawPositions;
      try {
        rawPositions = await ibkrAdapter.listPositions();
      } catch (err) {
        this.rethrowIbkrError(err);
      }
      this.checkSession(session);
      const inputs: BrokerPositionInput[] = rawPositions.map(pos => {
        const absAvg = pos.avgNetDebitPerUnitMicros < 0n ? -pos.avgNetDebitPerUnitMicros : pos.avgNetDebitPerUnitMicros;
        return pos.assetClass === 'US_EQUITY'
          ? {
              assetClass: 'us_equity' as const,
              symbol: pos.symbol,
              signedQty: pos.signedQty.toString(),
              averageEntryPrice: formatMicrosToDecimal(absAvg),
              marketValue: pos.marketValueMicros === null ? null : formatMicrosToDecimal(pos.marketValueMicros),
            }
          : {
              assetClass: 'us_option' as const,
              symbol: pos.symbol,
              signedQty: Number(pos.signedQty),
              averageEntryPrice: formatMicrosToDecimal(absAvg),
            };
      });
      const ledger: LedgerComboInput[] = (this.opts.simStore?.listStrategies(ibkrAdapter.venue, ['OPEN', 'PARTIALLY_CLOSED']) ?? [])
        .filter(s => s.openQty > 0)
        .map(s => ({
          strategyId: s.strategyId,
          strategyType: (strategies.has(s.strategyType) ? s.strategyType : 'CUSTOM_DEFINED') as StrategyType,
          underlying: s.underlying,
          expiration: parseOccSymbol(s.legs[0]?.symbol ?? '')?.expiration ?? '',
          openQty: s.openQty,
          entryNetPriceSigned: formatMicrosToDecimal(-s.openNetDebitMicros),
          legs: s.legs.map(l => ({ symbol: l.symbol, side: l.side, ratioQty: l.ratioQty })),
        }));
      const grouped = groupOptionPositions(inputs, ledger);
      return {
        env: session.env,
        venue: ibkrAdapter.venue,
        combos: grouped.combos,
        collateral: grouped.collateral,
        ungroupedOptions: grouped.ungroupedOptions,
      };
    }
    const grouped = await this.getCombos(session, await this.opts.broker.listPositions(session.env), true);
    for (const combo of grouped.combos) this.publish({ type: 'combo_pnl_tick', env: session.env, occurredAtUtcMs: this.now(), combo });
    return grouped;
  }

  public async getAccountSummary() {
    const session = this.session();
    if (this.isLocalSimActive() && this.opts.localSim !== undefined && this.opts.simStore !== undefined) {
      const localSim = this.opts.localSim;
      const simStore = this.opts.simStore;
      const account = await localSim.getAccount();
      const openStrategies = simStore
        .listStrategies('LOCAL_SIM', ['OPEN', 'PARTIALLY_CLOSED'])
        .filter(s => s.openQty > 0);
      const openLots = simStore.listPositionLots({ venue: 'LOCAL_SIM', status: 'OPEN' });
      const coveredStrategyIds = new Set<string>();

      let total: bigint | null = 0n;
      for (const strat of openStrategies) {
        const marginLegs: MarginLegSpec[] = strat.legs.map(leg => ({
          side: leg.side,
          ratioQty: leg.ratioQty,
          descriptor: localSim.describeContract(leg.symbol),
        }));
        const margin = evaluateCompositeRegTMargin(marginLegs, strat.openQty, strat.openNetDebitMicros);
        if (!margin.ok) {
          total = null;
          break;
        }
        coveredStrategyIds.add(strat.strategyId);
        const scale = BigInt(margin.multiplier) * BigInt(strat.openQty);
        const rawRisk = margin.initMarginReqMicros + strat.openNetDebitMicros * scale;
        if (rawRisk > 0n) {
          total += rawRisk;
        }
      }
      if (total !== null) {
        for (const lot of openLots) {
          if (lot.signedQty === 0n) continue;
          if (lot.strategyId !== null && coveredStrategyIds.has(lot.strategyId) && lot.assetClass === 'US_OPTION') {
            continue;
          }
          if (lot.signedQty < 0n) {
            total = null;
            break;
          }
          if (lot.totalCostMicros > 0n) {
            total += lot.totalCostMicros;
          }
        }
      }
      const nlv = account.netLiquidationMicros;
      return {
        env: session.env,
        venue: 'LOCAL_SIM' as const,
        equity: formatMicrosToDecimal(nlv),
        cash: formatMicrosToDecimal(account.cashBalanceMicros),
        buyingPower: formatMicrosToDecimal(account.availableFundsMicros),
        openDefinedRiskUsd: total === null ? null : formatMicrosToDecimal(total),
        openDefinedRiskPct: total === null || nlv <= 0n ? null : Number(roundQuotient(total * 100_000_000n, nlv)) / 1e6,
        wsConnected: this.synchronized,
        netLiquidationUsd: formatMicrosToDecimal(nlv),
        equityWithLoanUsd: formatMicrosToDecimal(account.equityWithLoanMicros),
        initialMarginReqUsd: formatMicrosToDecimal(account.initialMarginReqMicros),
        maintenanceMarginReqUsd: formatMicrosToDecimal(account.maintenanceMarginReqMicros),
        openOrderReserveUsd: formatMicrosToDecimal(account.openOrderReserveMicros),
        availableFundsUsd: formatMicrosToDecimal(account.availableFundsMicros),
        excessLiquidityUsd: formatMicrosToDecimal(account.excessLiquidityMicros),
        intradayMarginDeficitUsd: formatMicrosToDecimal(account.intradayMarginDeficitMicros),
        marginCallActive: account.marginCallActive,
        simConfig: serializeSimConfig(localSim.getConfig()),
        riskAlerts: this.opts.expirationDaemon?.getAlerts() ?? [],
        venueCapabilities: this.getVenueCapabilities(),
        atomicRollSupported: this.isAtomicRollSupportedOnActiveVenue(),
      };
    }

    const ibkrAdapter = this.getActiveIbkrAdapter();
    if (ibkrAdapter !== undefined) {
      let account;
      try {
        account = await ibkrAdapter.getAccount();
      } catch (err) {
        this.rethrowIbkrError(err);
      }
      this.checkSession(session);
      const nlv = account.netLiquidationMicros;
      return {
        env: session.env,
        venue: ibkrAdapter.venue,
        equity: formatMicrosToDecimal(nlv),
        cash: formatMicrosToDecimal(account.cashBalanceMicros),
        buyingPower: formatMicrosToDecimal(account.availableFundsMicros),
        openDefinedRiskUsd: null,
        openDefinedRiskPct: null,
        wsConnected: this.synchronized,
        netLiquidationUsd: formatMicrosToDecimal(nlv),
        equityWithLoanUsd: formatMicrosToDecimal(account.equityWithLoanMicros),
        initialMarginReqUsd: formatMicrosToDecimal(account.initialMarginReqMicros),
        maintenanceMarginReqUsd: formatMicrosToDecimal(account.maintenanceMarginReqMicros),
        openOrderReserveUsd: formatMicrosToDecimal(account.openOrderReserveMicros),
        availableFundsUsd: formatMicrosToDecimal(account.availableFundsMicros),
        excessLiquidityUsd: formatMicrosToDecimal(account.excessLiquidityMicros),
        intradayMarginDeficitUsd: formatMicrosToDecimal(account.intradayMarginDeficitMicros),
        marginCallActive: account.marginCallActive,
        simConfig: null,
        riskAlerts: [],
        venueCapabilities: this.getVenueCapabilities(),
        atomicRollSupported: this.isAtomicRollSupportedOnActiveVenue(),
      };
    }

    const [account, positions] = await Promise.all([
      this.opts.broker.getAccount(session.env), this.opts.broker.listPositions(session.env),
    ]);
    const grouped = await this.getCombos(session, positions, false);
    const equity = toMoney(account['equity']);
    const bp = toMoney(account['buying_power']);
    let total: bigint | null = 0n;
    for (const combo of grouped.combos) {
      const entry = combo.entryNetPriceSigned === null ? null : toMoney(combo.entryNetPriceSigned);
      if (entry === null || entry === 0n) { total = null; break; }
      const ceiling = 10n ** 40n;
      const risk = evaluateDefinedRisk({ action: 'OPEN',
        timeSpread: combo.strategyType === 'CUSTOM_DEFINED' ? definedTimeSpread(combo.legs) : null, qty: combo.openQty, legs: combo.legs,
        priceType: entry > 0n ? 'CREDIT' : 'DEBIT', limitPriceAbsMicros: entry < 0n ? -entry : entry,
        todayEt: et.format(this.now()), openPositionsBySymbol: new Map(), equityMicros: ceiling,
        buyingPowerMicros: ceiling, maxRiskPerTradePct: '100' });
      if (!risk.ok || risk.payoff === null) { total = null; break; }
      total += risk.payoff.maxLossMicros;
    }
    return { env: session.env, venue: this.activeVenue, venueCapabilities: this.getVenueCapabilities(),
      atomicRollSupported: this.isAtomicRollSupportedOnActiveVenue(),
      equity: formatMicrosToDecimal(equity), buyingPower: formatMicrosToDecimal(bp),
      openDefinedRiskUsd: total === null ? null : formatMicrosToDecimal(total),
      openDefinedRiskPct: total === null || equity <= 0n ? null : Number(roundQuotient(total * 100_000_000n, equity)) / 1e6,
      wsConnected: this.synchronized };
  }

  private async getCombo(session: Session, strategyId: string): Promise<ComboPositionViewDto> {
    if (this.isIbkrActive()) {
      const { combos } = await this.getGroupedPositions();
      const combo = combos.find(item => item.strategyId === strategyId);
      if (combo === undefined) throw new ExecutionError(404, 'COMBO_NOT_FOUND');
      return combo;
    }
    const positions = this.isLocalSimActive() ? [] : await this.opts.broker.listPositions(session.env);
    const { combos } = await this.getCombos(session, positions, false);
    const combo = combos.find(item => item.strategyId === strategyId);
    if (combo === undefined) throw new ExecutionError(404, 'COMBO_NOT_FOUND');
    return combo;
  }

  private saveCombo(env: EnvMode, combo: ComboPositionViewDto, label: string | null, basis: string | null): void {
    this.opts.journal.upsertStrategy({ env, strategyId: combo.strategyId, source: 'LEDGER', label,
      strategyType: combo.strategyType, underlying: combo.underlying, expiration: combo.expiration,
      initialQty: combo.openQty, openQty: combo.openQty, openedAtUtcMs: this.now(), status: 'OPEN',
      entryPriceSigned: basis, legs: combo.legs });
    this.knownStrategies.get(env)?.add(combo.strategyId);
  }

  public async updateHeuristicComboMetadata(strategyId: string, patch: { readonly label?: string | null;
    readonly entryNetPriceSigned?: string | null }) {
    const session = this.session();
    const combo = await this.getCombo(session, strategyId);
    const basis = patch.entryNetPriceSigned === undefined ? combo.entryNetPriceSigned
      : patch.entryNetPriceSigned === null ? null : formatMicrosToDecimal(toMoney(patch.entryNetPriceSigned, 400));
    if (combo.source === 'LEDGER' && patch.entryNetPriceSigned !== undefined && basis !== combo.entryNetPriceSigned) {
      throw new ExecutionError(409, 'LEDGER_BASIS_IMMUTABLE');
    }
    const label = patch.label === undefined ? combo.label ?? null : patch.label;
    this.saveCombo(session.env, combo, label, basis);
    return { ...combo, label, entryNetPriceSigned: basis, source: 'LEDGER' as const };
  }

  public async getComboQuotes(legs: readonly LegIntentInput[]) {
    if ((this.isLocalSimActive() || this.isIbkrActive()) && this.opts.livePricing !== undefined) {
      const underlying = parseOccSymbol(legs[0]?.symbol ?? '')?.underlying ?? '';
      const specs: LivePricingLegSpec[] = legs.map(leg => ({
        symbol: leg.symbol,
        side: leg.side,
        ratioQty: leg.ratioQty,
        minTickMicros: this.opts.localSim?.describeContract(leg.symbol).minTickMicros ?? 10_000n,
      }));
      const priced = await this.opts.livePricing.priceCombo(underlying, specs);
      const quotes = priced.legs.map(q => q.bidMicros === null || q.askMicros === null ? null : {
        symbol: q.symbol,
        quoteSource: 'MASSIVE_OPRA' as const,
        quoteTimestampSec: q.quoteTimestampMs === null ? 0 : Math.floor(q.quoteTimestampMs / 1_000),
        bid: formatMicrosToDecimal(q.bidMicros),
        ask: formatMicrosToDecimal(q.askMicros),
        bidSize: q.bidSize,
        askSize: q.askSize,
        quoteQuality: q.quoteQuality,
      });
      if (!priced.nbbo.ok) {
        return { quotes, pricing: { ok: false as const, reason: priced.nbbo.reason } };
      }
      const n = priced.nbbo;
      const naturalSigned = -n.pNatMicros;
      const passiveSigned = -n.pPassMicros;
      const midSigned = -n.pMidMicros;
      const priceType = naturalSigned >= 0n && passiveSigned > 0n ? ('CREDIT' as const)
        : naturalSigned < 0n && passiveSigned <= 0n ? ('DEBIT' as const) : null;
      const absTwiceMid = n.pMidMicros < 0n ? -2n * n.pMidMicros : 2n * n.pMidMicros;
      const spreadPctOfMid = absTwiceMid === 0n ? null
        : Number((2n * n.wComboMicros * 100_000_000n) / absTwiceMid) / 1e6;
      return {
        quotes,
        pricing: {
          ok: true as const,
          priceType,
          naturalSigned: formatMicrosToDecimal(naturalSigned),
          passiveSigned: formatMicrosToDecimal(passiveSigned),
          midSigned: formatMicrosToDecimal(midSigned),
          comboSpreadAbs: formatMicrosToDecimal(n.wComboMicros),
          comboBidAbs: priceType === 'CREDIT' ? formatMicrosToDecimal(naturalSigned)
            : priceType === 'DEBIT' ? formatMicrosToDecimal(-passiveSigned) : null,
          comboMidAbs: priceType === 'CREDIT' ? formatMicrosToDecimal(midSigned)
            : priceType === 'DEBIT' ? formatMicrosToDecimal(-midSigned) : null,
          comboAskAbs: priceType === 'CREDIT' ? formatMicrosToDecimal(passiveSigned)
            : priceType === 'DEBIT' ? formatMicrosToDecimal(-naturalSigned) : null,
          spreadPctOfMid,
          netDebitMicros: {
            pNatMicros: n.pNatMicros.toString(),
            pPassMicros: n.pPassMicros.toString(),
            pMidMicros: n.pMidMicros.toString(),
            wComboMicros: n.wComboMicros.toString(),
            qAvail: n.qAvail,
          },
        },
      };
    }

    const result = await this.opts.pricing.priceCombo(legs);
    return { quotes: result.quotes.map(q => q === null ? null : { symbol: q.symbol,
      quoteSource: q.quoteSource, quoteTimestampSec: q.quoteTimestampSec,
      bid: formatMicrosToDecimal(q.bidMicros), ask: formatMicrosToDecimal(q.askMicros) }),
      pricing: result.pricing.ok ? {
        ...result.pricing,
        naturalSigned: formatMicrosToDecimal(result.pricing.naturalSigned),
        passiveSigned: formatMicrosToDecimal(result.pricing.passiveSigned),
        midSigned: formatMicrosToDecimal(result.pricing.midSigned),
        comboSpreadAbs: formatMicrosToDecimal(result.pricing.comboSpreadAbs),
        comboBidAbs: result.pricing.comboBidAbs === null ? null : formatMicrosToDecimal(result.pricing.comboBidAbs),
        comboMidAbs: result.pricing.comboMidAbs === null ? null : formatMicrosToDecimal(result.pricing.comboMidAbs),
        comboAskAbs: result.pricing.comboAskAbs === null ? null : formatMicrosToDecimal(result.pricing.comboAskAbs),
      } : result.pricing };
  }

  public async createDryRunPreview(raw: OrderIntentRequestDto): Promise<PreviewV2> {
    const session = this.session();
    const intent = cloneIntent(raw);
    this.checkIntentEnv(session, intent.env);
    if (this.isLocalSimActive()) {
      return await this.buildLocalSimPreview(session, intent);
    }
    const ibkrAdapter = this.getActiveIbkrAdapter();
    if (ibkrAdapter !== undefined) {
      return await this.buildLocalSimPreview(session, intent, ibkrAdapter);
    }
    if (intent.action === 'ROLL') {
      throw new ExecutionError(
        409,
        'ATOMIC_ROLL_UNSUPPORTED_ON_VENUE',
        'Alpaca venue does not support native atomic roll combos',
      );
    }
    const [account, positions, quote] = await Promise.all([this.opts.broker.getAccount(session.env),
      this.opts.broker.listPositions(session.env), this.opts.pricing.priceCombo(intent.legs)]);
    this.checkSession(session);
    return this.buildPreview(session, intent, account, positions, quote);
  }

  private checkIntentEnv(session: Session, env: EnvMode): void {
    if (env === 'LIVE' && !this.armed) throw new ExecutionError(409, 'ALPACA_LIVE_NOT_ARMED');
    if (env !== session.env) throw new ExecutionError(409, 'EXECUTION_ENV_MISMATCH');
  }

  private evaluate(intent: OrderIntentRequestDto, account: BrokerRecord, positions: readonly BrokerRecord[], quote: PriceResult) {
    const openPositionsBySymbol = new Map<string, number>();
    for (const row of positions) {
      if (row['asset_class'] !== 'us_option' && row['asset_class'] !== 'option') continue;
      const symbol = parseOccSymbol(requiredText(row['symbol']))?.compactSymbol;
      if (symbol === undefined || openPositionsBySymbol.has(symbol)) throw new ExecutionError(502, 'INVALID_BROKER_OPTION');
      openPositionsBySymbol.set(symbol, signedQuantity(row));
    }
    return evaluateDefinedRisk({ action: intent.action,
      timeSpread: intent.strategyType === 'CUSTOM_DEFINED' ? definedTimeSpread(intent.legs, intent.action !== 'OPEN') : null, strategyId: intent.strategyId ?? null, qty: intent.qty,
      legs: intent.legs, priceType: intent.priceType, limitPriceAbsMicros: toMoney(intent.limitPriceAbs, 400),
      todayEt: et.format(this.now()), openPositionsBySymbol, buyingPowerMicros: toMoney(account['buying_power']),
      equityMicros: toMoney(account['equity']),
      maxRiskPerTradePct: String(intent.env === 'PAPER' ? this.opts.config.maxRiskPctPaper : this.opts.config.maxRiskPctLive),
      ...(quote.pricing.ok ? { comboPricing: quote.pricing } : {}) });
  }

  private prune(now: number): void {
    for (const [token, preview] of this.previews) {
      if (preview.pending !== undefined || now <= preview.expires + (preview.sent ? SUBMIT_CACHE_MS : 0)) continue;
      if (preview.sent && preview.result === undefined && preview.rejected !== true) continue;
      this.previews.delete(token);
      if (preview.idempotencyKey !== undefined) this.keys.delete(preview.session.env + '/' + preview.idempotencyKey);
    }
  }

  private evaluateWalker(intent: OrderIntentRequestDto, walker: WalkerPlan | undefined, account: BrokerRecord,
    positions: readonly BrokerRecord[], quote: PriceResult) {
    if (walker === undefined) return this.evaluate(intent, account, positions, quote);
    const direction = walker.priceType === 'DEBIT' ? 1n : -1n;
    const capDistance = (walker.hardCap - walker.start) * direction;
    const distance = capDistance < walker.maxConcession ? capDistance : walker.maxConcession;
    const worst = walker.start + direction * (distance / walker.step) * walker.step;
    return this.evaluate({ ...intent, limitPriceAbs: formatMicrosToDecimal(worst) }, account, positions, quote);
  }

  private buildPreview(session: Session, requested: OrderIntentRequestDto, account: BrokerRecord,
    positions: readonly BrokerRecord[], quote: PriceResult): Preview {
    const errors: string[] = [];
    if (!quote.pricing.ok) errors.push(quote.pricing.reason);
    let intent = requested;
    let walker: WalkerPlan | undefined;
    if (requested.walkerConfig?.enabled && quote.pricing.ok) {
      try {
        walker = prepareWalker(requested.walkerConfig, requested.priceType, requested.limitPriceAbs, -quote.pricing.midSigned,
          this.opts.walkerTickMicros);
        intent = { ...requested, limitPriceAbs: formatMicrosToDecimal(walker.start) };
      } catch { errors.push('INVALID_LIMIT_WALKER'); }
    }
    if (intent.legs.some(leg => parseOccSymbol(leg.symbol)?.underlying !== intent.underlying)) errors.push('UNDERLYING_MISMATCH');
    const risk = this.evaluate(intent, account, positions, quote);
    if (!risk.ok) errors.push(risk.reason);
    if (risk.ok && walker !== undefined) {
      const worstRisk = this.evaluateWalker(intent, walker, account, positions, quote);
      if (!worstRisk.ok) errors.push(worstRisk.reason);
    }
    const orderId = randomBytes(8).toString('hex');
    const strategyId = intent.strategyId ?? 's-' + orderId;
    const resolvedLegs = risk.ok ? risk.resolvedLegs.map((leg, index) => {
      const q = quote.quotes[index];
      return q == null ? leg : { ...leg, quoteSource: q.quoteSource,
        bid: formatMicrosToDecimal(q.bidMicros), ask: formatMicrosToDecimal(q.askMicros) };
    }) : [];
    let order: AlpacaMlegOrder | undefined;
    if (errors.length === 0) {
      try {
        order = serializeAlpacaMlegOrder({ ...intent, strategyId, nonce: orderId.slice(0, 8), type: 'limit', legs: resolvedLegs });
      } catch (error) { errors.push(error instanceof RangeError ? error.message : 'INVALID_MLEG_ORDER'); }
    }
    const payoff = risk.ok ? risk.payoff : null;
    if (intent.action !== 'OPEN' && !this.matchesClosingCombo(session.env, intent, positions)) errors.push('COMBO_CHANGED');
    const now = this.now();
    let previewToken: string | null = null;
    let expiresAtUtcMs: number | null = null;
    if (errors.length === 0 && order !== undefined && quote.pricing.ok) {
      this.prune(now);
      if (this.previews.size >= 10_000) throw new ExecutionError(429, 'TOO_MANY_PREVIEWS');
      previewToken = randomBytes(24).toString('base64url');
      expiresAtUtcMs = now + PREVIEW_TTL_MS;
      this.previews.set(previewToken, { session, venue: this.activeVenue, intent, order, expires: expiresAtUtcMs,
        intentSha256: sha(intent), orderId, strategyId, mid: formatMicrosToDecimal(-quote.pricing.midSigned),
        natural: formatMicrosToDecimal(-quote.pricing.naturalSigned), sent: false, earlyUpdates: [],
        ...(walker === undefined ? {} : { walker }) });
    }
    return { env: session.env, action: intent.action, strategyId, resolvedLegs, qty: intent.qty,
      priceType: intent.priceType, limitPriceAbs: intent.limitPriceAbs, signedAlpacaLimit: order?.limit_price ?? null,
      maxLoss: payoff === null ? null : formatMicrosToDecimal(payoff.maxLossMicros),
      maxProfit: payoff?.maxProfitMicros == null ? null : formatMicrosToDecimal(payoff.maxProfitMicros),
      unlimitedProfit: payoff !== null && payoff.maxProfitMicros === null && !payoff.profitIndeterminate,
      breakevens: payoff?.breakevens.map(x => formatMicrosToDecimal(roundQuotient(x.numeratorMicros, x.denominator))) ?? [],
      buyingPowerAfter: risk.ok ? formatMicrosToDecimal(risk.buyingPowerAfterMicros) : null,
      riskPctOfEquity: risk.ok ? risk.riskPctOfEquity : null, warnings: risk.ok ? risk.warnings : [],
      errors, isValid: previewToken !== null, previewToken, expiresAtUtcMs };
  }

  private async buildLocalSimPreview(
    session: Session,
    requested: OrderIntentRequestDto,
    ibkrAdapter?: IbkrBrokerAdapter,
  ): Promise<PreviewV2> {
    const localSim = this.opts.localSim;
    const livePricing = this.opts.livePricing;
    if (localSim === undefined || livePricing === undefined) {
      throw new ExecutionError(503, 'LOCAL_SIM_UNAVAILABLE');
    }
    const targetVenue: 'LOCAL_SIM' | 'IBKR_PAPER' | 'IBKR_LIVE' = ibkrAdapter?.venue ?? 'LOCAL_SIM';
    const simConfig = localSim.getConfig();
    const specs: LivePricingLegSpec[] = requested.legs.map(leg => ({
      symbol: leg.symbol,
      side: leg.side,
      ratioQty: leg.ratioQty,
      minTickMicros: localSim.describeContract(leg.symbol).minTickMicros,
    }));
    const priced = await livePricing.priceCombo(requested.underlying, specs);
    this.checkSession(session);

    const errors: string[] = [];
    if (!priced.nbbo.ok) errors.push(priced.nbbo.reason);

    let intent = requested;
    let walker: WalkerPlan | undefined;
    if (requested.walkerConfig?.enabled && priced.nbbo.ok) {
      try {
        walker = prepareWalker(requested.walkerConfig, requested.priceType, requested.limitPriceAbs,
          priced.nbbo.pMidMicros, this.opts.walkerTickMicros);
        intent = { ...requested, limitPriceAbs: formatMicrosToDecimal(walker.start) };
      } catch { errors.push('INVALID_LIMIT_WALKER'); }
    }
    if (intent.legs.some(leg => parseOccSymbol(leg.symbol)?.underlying !== intent.underlying)) {
      errors.push('UNDERLYING_MISMATCH');
    }

    const orderId = randomBytes(8).toString('hex');
    const strategyId = intent.strategyId ?? 's-' + orderId;
    const now = this.now();
    const limitAbsMicros = toMoney(intent.limitPriceAbs, 400);
    const limitNetDebitMicros = intent.priceType === 'CREDIT' ? -limitAbsMicros : limitAbsMicros;

    let normalizedLegs: NormalizedOrderLeg[] = intent.legs.map(leg => {
      const parsed = parseOccSymbol(leg.symbol);
      const compactSym = parsed?.compactSymbol ?? leg.symbol.trim().toUpperCase();
      return {
        symbol: compactSym,
        side: leg.side,
        ratioQty: leg.ratioQty,
        assetClass: 'US_OPTION',
        positionIntent: intent.action === 'OPEN'
          ? (leg.side === 'buy' ? 'buy_to_open' : 'sell_to_open')
          : (leg.side === 'buy' ? 'buy_to_close' : 'sell_to_close'),
      };
    });

    let rollRiskPayoff: {
      readonly maxLossMicros: Micros;
      readonly maxProfitMicros: Micros | null;
      readonly profitIndeterminate?: boolean;
      readonly breakevens: readonly { readonly numeratorMicros: Micros; readonly denominator: bigint }[];
    } | null = null;

    if (intent.action === 'ROLL') {
      const openPositionsBySymbol = new Map<string, number>();
      if (ibkrAdapter !== undefined) {
        let ibkrPositions;
        try {
          ibkrPositions = await ibkrAdapter.listPositions();
        } catch (err) {
          this.rethrowIbkrError(err);
        }
        this.checkSession(session);
        for (const pos of ibkrPositions) {
          if (pos.assetClass !== 'US_OPTION') continue;
          const compact = parseOccSymbol(pos.symbol)?.compactSymbol ?? pos.symbol.trim().toUpperCase();
          openPositionsBySymbol.set(compact, (openPositionsBySymbol.get(compact) ?? 0) + Number(pos.signedQty));
        }
      } else if (this.opts.simStore !== undefined) {
        for (const lot of this.opts.simStore.listPositionLots({
          venue: 'LOCAL_SIM',
          assetClass: 'US_OPTION',
          status: 'OPEN',
        })) {
          const compact = parseOccSymbol(lot.symbol)?.compactSymbol ?? lot.symbol.trim().toUpperCase();
          openPositionsBySymbol.set(compact, (openPositionsBySymbol.get(compact) ?? 0) + Number(lot.signedQty));
        }
      }

      const ceiling = 10n ** 40n;
      const rollRisk = evaluateDefinedRisk({
        action: 'ROLL',
        timeSpread: null,
        strategyId: intent.strategyId ?? null,
        qty: intent.qty,
        legs: intent.legs,
        priceType: intent.priceType,
        limitPriceAbsMicros: limitAbsMicros,
        todayEt: et.format(now),
        openPositionsBySymbol,
        buyingPowerMicros: ceiling,
        equityMicros: ceiling,
        maxRiskPerTradePct: '100',
      });
      if (!rollRisk.ok) {
        errors.push(rollRisk.reason);
      } else {
        normalizedLegs = rollRisk.resolvedLegs.map((rl) => ({
          symbol: rl.symbol,
          side: rl.side,
          ratioQty: rl.ratioQty,
          assetClass: 'US_OPTION',
          positionIntent: rl.positionIntent,
        }));
        rollRiskPayoff = rollRisk.payoff;
      }
    }

    const preparedStagedRules: UpsertRuleV2Input[] = [];
    const rawStagedList: StagedExitRuleDto[] = [
      ...(intent.stagedExitRule != null ? [intent.stagedExitRule] : []),
      ...(intent.stagedExitRules ?? []),
    ];
    if (rawStagedList.length > 0) {
      if (intent.action !== 'OPEN') {
        errors.push('STAGED_RULES_OPEN_ONLY');
      } else if (rawStagedList.length > 4) {
        errors.push('TOO_MANY_STAGED_RULES');
      } else {
        const seenRuleIds = new Set<string>();
        for (const [idx, rawRule] of rawStagedList.entries()) {
          const prepared = this.prepareStagedExitRuleInput(
            rawRule,
            idx,
            targetVenue,
            strategyId,
            intent,
            normalizedLegs,
            now,
          );
          if (!prepared.ok) {
            errors.push(prepared.errorCode);
          } else if (seenRuleIds.has(prepared.rule.ruleId)) {
            errors.push('DUPLICATE_STAGED_RULE_ID');
          } else {
            seenRuleIds.add(prepared.rule.ruleId);
            preparedStagedRules.push(prepared.rule);
          }
        }
      }
    }

    const timeInForce = intent.timeInForce ?? 'DAY';
    const expireAtUtcMs = intent.expireAtUtcMs ?? null;
    if (timeInForce === 'GTD' && (expireAtUtcMs === null || !Number.isSafeInteger(expireAtUtcMs) || expireAtUtcMs <= now)) {
      errors.push('INVALID_GTD_EXPIRY');
    }

    const normalizedIntent: NormalizedOrderIntent = {
      orderId,
      clientOrderId: 'qot_' + session.env + '_' + orderId,
      venue: targetVenue,
      strategyId,
      action: intent.action,
      underlying: intent.underlying,
      qty: intent.qty,
      legs: normalizedLegs,
      limitNetDebitMicros,
      timeInForce,
      ...(expireAtUtcMs !== null ? { expireAtUtcMs } : {}),
      ...(intent.ocaGroupId !== undefined && intent.ocaGroupId !== null
        ? { ocaGroupId: intent.ocaGroupId }
        : {}),
      routingPolicy: {
        matchingPolicy: simConfig.matchingPolicy,
        algorithm: walker === undefined ? 'DIRECT_COB' : 'LIMIT_WALKER',
        exchangeProfile: simConfig.exchangeProfile,
      },
      submittedAtUtcMs: now,
    };

    let whatIf;
    try {
      whatIf = await (ibkrAdapter ?? localSim).whatIfMargin(normalizedIntent);
    } catch (err) {
      this.rethrowIbkrError(err);
    }
    if (!whatIf.ok) {
      errors.push(whatIf.rejectReason === 'OPENING_AUCTION_GUARD_0930_0935_ET'
        ? 'OPENING_AUCTION_GUARD_0930_0935_ET'
        : (whatIf.rejectCode ?? 'MARGIN_REJECTED'));
    }

    if (intent.action === 'ROLL') {
      const combos =
        ibkrAdapter !== undefined
          ? (await this.getGroupedPositions()).combos
          : (await this.getCombos(session, [], false)).combos;
      const matchingCombo = combos.find(c => c.strategyId === intent.strategyId);
      const comboNormalizedLegs: NormalizedOrderLeg[] =
        matchingCombo === undefined
          ? []
          : matchingCombo.legs.map((l) => ({
              symbol: parseOccSymbol(l.symbol)?.compactSymbol ?? l.symbol.trim().toUpperCase(),
              side: l.side,
              ratioQty: l.ratioQty,
              assetClass: 'US_OPTION',
              positionIntent: l.side === 'buy' ? 'buy_to_open' : 'sell_to_open',
            }));
      const okRoll =
        matchingCombo !== undefined &&
        intent.qty >= 1 &&
        intent.qty <= matchingCombo.openQty &&
        computePostRollStrategyLegs(comboNormalizedLegs, normalizedLegs) !== null;
      if (!okRoll) errors.push('COMBO_CHANGED');
    } else if (intent.action !== 'OPEN') {
      const combos =
        ibkrAdapter !== undefined
          ? (await this.getGroupedPositions()).combos
          : (await this.getCombos(session, [], false)).combos;
      const matchingCombo = combos.find(c => c.strategyId === intent.strategyId);
      const okClose = matchingCombo !== undefined
        && intent.legs.length === matchingCombo.legs.length
        && (intent.action === 'CLOSE' ? intent.qty === matchingCombo.openQty : intent.qty < matchingCombo.openQty)
        && matchingCombo.legs.every(leg => intent.legs.some(cand => cand.side !== leg.side
          && leg.ratioQty === cand.ratioQty && leg.symbol === parseOccSymbol(cand.symbol)?.compactSymbol));
      if (!okClose) errors.push('COMBO_CHANGED');
    }

    let maxLossMicros: Micros | null = null;
    let maxProfitMicros: Micros | null = null;
    let unlimitedProfit = false;
    let breakevens: string[] = [];

    if (intent.action === 'ROLL') {
      if (rollRiskPayoff !== null) {
        maxLossMicros = rollRiskPayoff.maxLossMicros;
        maxProfitMicros = rollRiskPayoff.maxProfitMicros;
        unlimitedProfit =
          rollRiskPayoff.maxProfitMicros === null && !rollRiskPayoff.profitIndeterminate;
        breakevens = rollRiskPayoff.breakevens.map(x =>
          formatMicrosToDecimal(roundQuotient(x.numeratorMicros, x.denominator)),
        );
      }
    } else if (intent.legs.length === 1) {
      const single = intent.legs[0];
      if (ibkrAdapter !== undefined && intent.action === 'OPEN' && single?.side === 'sell') {
        errors.push('NAKED_SHORT_OPTION');
      }
      const parsed = single === undefined ? null : parseOccSymbol(single.symbol);
      const desc = single === undefined ? undefined : localSim.describeContract(single.symbol);
      if (single !== undefined && parsed !== null && desc !== undefined) {
        const scale = BigInt(desc.multiplier) * BigInt(intent.qty * single.ratioQty);
        if (single.side === 'buy') {
          const debit = limitNetDebitMicros > 0n ? limitNetDebitMicros : 0n;
          maxLossMicros = debit * scale + whatIf.commissionEstimateMicros;
          if (parsed.optionType === 'C') {
            unlimitedProfit = true;
            maxProfitMicros = null;
            breakevens = [formatMicrosToDecimal(parsed.strikeMicros + debit)];
          } else {
            maxProfitMicros = (parsed.strikeMicros - debit) * scale - whatIf.commissionEstimateMicros;
            breakevens = [formatMicrosToDecimal(parsed.strikeMicros - debit)];
          }
        }
      }
    } else {
      const ceiling = 10n ** 40n;
      const risk = evaluateDefinedRisk({
        action: intent.action,
        timeSpread: intent.strategyType === 'CUSTOM_DEFINED' ? definedTimeSpread(intent.legs, intent.action !== 'OPEN') : null,
        strategyId: intent.strategyId ?? null,
        qty: intent.qty,
        legs: intent.legs,
        priceType: intent.priceType,
        limitPriceAbsMicros: limitAbsMicros,
        todayEt: et.format(now),
        openPositionsBySymbol: new Map(),
        buyingPowerMicros: ceiling,
        equityMicros: ceiling,
        maxRiskPerTradePct: '100',
      });
      if (!risk.ok) {
        if (ibkrAdapter !== undefined && intent.action === 'OPEN') {
          errors.push(risk.reason);
        }
      } else if (risk.payoff !== null) {
        maxLossMicros = risk.payoff.maxLossMicros;
        maxProfitMicros = risk.payoff.maxProfitMicros;
        unlimitedProfit = risk.payoff.maxProfitMicros === null && !risk.payoff.profitIndeterminate;
        breakevens = risk.payoff.breakevens.map(x => formatMicrosToDecimal(roundQuotient(x.numeratorMicros, x.denominator)));
      }
    }

    const resolvedLegs = normalizedLegs.map((leg, idx) => {
      const q = priced.legs[idx];
      return {
        symbol: leg.symbol,
        side: leg.side,
        ratioQty: leg.ratioQty,
        positionIntent: leg.positionIntent,
        quoteSource: 'MASSIVE_OPRA' as const,
        bid: q?.bidMicros == null ? null : formatMicrosToDecimal(q.bidMicros),
        ask: q?.askMicros == null ? null : formatMicrosToDecimal(q.askMicros),
        quoteQuality: q?.quoteQuality ?? null,
        bidSize: q?.bidSize ?? null,
        askSize: q?.askSize ?? null,
      };
    });

    const placeholderOrder: AlpacaMlegOrder = {
      order_class: 'mleg',
      qty: String(intent.qty),
      type: 'limit',
      time_in_force: 'day',
      limit_price: formatMicrosToDecimal(limitNetDebitMicros),
      client_order_id: normalizedIntent.clientOrderId,
      legs: resolvedLegs.map(l => ({ symbol: l.symbol, ratio_qty: String(l.ratioQty), side: l.side, position_intent: l.positionIntent })),
    };

    let acctPre;
    try {
      acctPre = await (ibkrAdapter ?? localSim).getAccount();
    } catch (err) {
      this.rethrowIbkrError(err);
    }
    const riskPctOfEquity = maxLossMicros !== null && acctPre.netLiquidationMicros > 0n
      ? Number(roundQuotient(maxLossMicros * 100_000_000n, acctPre.netLiquidationMicros)) / 1e6
      : null;

    let previewToken: string | null = null;
    let expiresAtUtcMs: number | null = null;
    if (errors.length === 0 && priced.nbbo.ok) {
      this.prune(now);
      if (this.previews.size >= 10_000) throw new ExecutionError(429, 'TOO_MANY_PREVIEWS');
      previewToken = randomBytes(24).toString('base64url');
      expiresAtUtcMs = now + PREVIEW_TTL_MS;
      this.previews.set(previewToken, {
        session,
        venue: targetVenue,
        intent,
        order: placeholderOrder,
        normalizedIntent,
        midNetDebitMicros: priced.nbbo.pMidMicros,
        naturalNetDebitMicros: priced.nbbo.pNatMicros,
        expires: expiresAtUtcMs,
        intentSha256: sha(intent),
        orderId,
        strategyId,
        mid: formatMicrosToDecimal(priced.nbbo.pMidMicros),
        natural: formatMicrosToDecimal(priced.nbbo.pNatMicros),
        sent: false,
        earlyUpdates: [],
        ...(preparedStagedRules.length > 0 ? { stagedExitRules: preparedStagedRules } : {}),
        ...(walker === undefined ? {} : { walker }),
      });
    }

    const tradeDate = getEtDateTimeParts(now).tradeDateEt;
    const buildFeeLegs = (flipSides: boolean) =>
      normalizedLegs.map((leg, i) => {
        const desc = localSim.describeContract(leg.symbol);
        const q = priced.legs[i];
        const estP = q?.askMicros ?? q?.bidMicros ?? 100_000n;
        return {
          symbol: leg.symbol,
          assetClass: 'US_OPTION' as const,
          side: flipSides ? (leg.side === 'buy' ? ('sell' as const) : ('buy' as const)) : leg.side,
          ratioQty: leg.ratioQty,
          multiplier: desc.multiplier,
          fillPriceMicros: estP,
          isIndex: desc.settlementType === 'CASH',
        };
      });
    const entryLegs = buildFeeLegs(false);
    const exitLegs = buildFeeLegs(true);
    const estFees = computeIbkrComboExecutionFees({
      filledOrderQty: intent.qty,
      legs: entryLegs,
      tradeDate,
      exchangeProfile: simConfig.exchangeProfile,
    }).orderFees;
    const estExitFees = computeIbkrComboExecutionFees({
      filledOrderQty: intent.qty,
      legs: exitLegs,
      tradeDate,
      exchangeProfile: simConfig.exchangeProfile,
    }).orderFees;
    const roundTripFees = addFeeBreakdowns(estFees, estExitFees);

    const rt1Micros =
      computeIbkrComboExecutionFees({
        filledOrderQty: 1,
        legs: entryLegs,
        tradeDate,
        exchangeProfile: simConfig.exchangeProfile,
      }).orderFees.totalFeeMicros +
      computeIbkrComboExecutionFees({
        filledOrderQty: 1,
        legs: exitLegs,
        tradeDate,
        exchangeProfile: simConfig.exchangeProfile,
      }).orderFees.totalFeeMicros;
    const rt2Micros =
      computeIbkrComboExecutionFees({
        filledOrderQty: 2,
        legs: entryLegs,
        tradeDate,
        exchangeProfile: simConfig.exchangeProfile,
      }).orderFees.totalFeeMicros +
      computeIbkrComboExecutionFees({
        filledOrderQty: 2,
        legs: exitLegs,
        tradeDate,
        exchangeProfile: simConfig.exchangeProfile,
      }).orderFees.totalFeeMicros;
    const lots2PerLotMicros = roundQuotient(rt2Micros, 2n);
    const firstMult = localSim.describeContract(normalizedLegs[0]?.symbol ?? '').multiplier;
    const creditPerLotMicros =
      intent.priceType === 'CREDIT' && limitAbsMicros > 0n ? limitAbsMicros * BigInt(firstMult) : null;
    const lotEfficiency: LotEfficiencyDto = {
      lots1RoundTripFeeUsd: formatMicrosToDecimal(rt1Micros),
      lots2PerLotRoundTripFeeUsd: formatMicrosToDecimal(lots2PerLotMicros),
      lots1PctOfCredit:
        creditPerLotMicros === null
          ? null
          : Number(roundQuotient(rt1Micros * 100_000_000n, creditPerLotMicros)) / 1e6,
      lots2PctOfCredit:
        creditPerLotMicros === null
          ? null
          : Number(roundQuotient(lots2PerLotMicros * 100_000_000n, creditPerLotMicros)) / 1e6,
      warnAbove12Pct: creditPerLotMicros !== null && rt1Micros * 100n > 12n * creditPerLotMicros,
    };

    return {
      env: session.env,
      venue: targetVenue,
      action: intent.action,
      strategyId,
      resolvedLegs,
      qty: intent.qty,
      priceType: intent.priceType,
      limitPriceAbs: intent.limitPriceAbs,
      signedAlpacaLimit: formatMicrosToDecimal(limitNetDebitMicros),
      netDebitMicros: limitNetDebitMicros.toString(),
      maxLoss: maxLossMicros === null ? null : formatMicrosToDecimal(maxLossMicros),
      maxProfit: maxProfitMicros === null ? null : formatMicrosToDecimal(maxProfitMicros),
      unlimitedProfit,
      breakevens,
      buyingPowerAfter: whatIf.ok ? formatMicrosToDecimal(whatIf.availableFundsAfterMicros) : null,
      riskPctOfEquity,
      warnings: [],
      errors,
      isValid: previewToken !== null,
      previewToken,
      expiresAtUtcMs,
      whatIfMargin: {
        ok: whatIf.ok,
        strategyKind: whatIf.strategyKind,
        initMarginChangeUsd: formatMicrosToDecimal(whatIf.initMarginChangeMicros),
        maintMarginChangeUsd: formatMicrosToDecimal(whatIf.maintMarginChangeMicros),
        availableFundsAfterUsd: formatMicrosToDecimal(whatIf.availableFundsAfterMicros),
        excessLiquidityAfterUsd: formatMicrosToDecimal(whatIf.excessLiquidityAfterMicros),
        intradayMarginDeficitAfterUsd: formatMicrosToDecimal(whatIf.intradayMarginDeficitAfterMicros),
        ...(whatIf.rejectCode !== undefined ? { rejectCode: whatIf.rejectCode } : {}),
        ...(whatIf.rejectReason !== undefined ? { rejectReason: whatIf.rejectReason } : {}),
      },
      feeBreakdown: serializeFeeBreakdown(estFees),
      roundTripFeeBreakdown: serializeFeeBreakdown(roundTripFees),
      lotEfficiency,
      stagedExitRulesCount: preparedStagedRules.length,
    };
  }

  private prepareStagedExitRuleInput(
    raw: StagedExitRuleDto,
    idx: number,
    venue: BrokerVenue,
    strategyId: string,
    intent: OrderIntentRequestDto,
    normalizedLegs: readonly NormalizedOrderLeg[],
    nowUtcMs: number,
  ): { readonly ok: true; readonly rule: UpsertRuleV2Input } | { readonly ok: false; readonly errorCode: string } {
    if (raw.mode === 'AUTO_EXEC') {
      if (raw.autoExecConfirmedAtUtcMs == null || raw.autoExecConfirmedAtUtcMs > nowUtcMs) {
        return { ok: false, errorCode: 'AUTO_EXEC_REQUIRES_CONFIRMATION' };
      }
      if (raw.walkerConfig?.enabled !== true) {
        return { ok: false, errorCode: 'AUTO_EXEC_REQUIRES_WALKER' };
      }
    }
    const ruleQty = raw.ruleQty ?? null;
    if (ruleQty !== null && (!Number.isSafeInteger(ruleQty) || ruleQty < 1 || ruleQty > intent.qty)) {
      return { ok: false, errorCode: 'INVALID_RULE_QTY' };
    }

    const parseOptionalMicros = (signedStr: string | null | undefined, absStr: string | null | undefined): Micros | null | 'INVALID' => {
      if (signedStr !== undefined && signedStr !== null) {
        const parsed = parseDecimalToMicros(signedStr);
        return parsed === null ? 'INVALID' : parsed;
      }
      if (absStr !== undefined && absStr !== null) {
        const parsed = parseDecimalToMicros(absStr);
        return parsed === null || parsed <= 0n ? 'INVALID' : parsed;
      }
      return null;
    };

    const tpMicros = parseOptionalMicros(raw.tpCloseNetDebit, raw.tpCloseDebitAbs);
    const slMicros = parseOptionalMicros(raw.slCloseNetDebit, raw.slCloseDebitAbs);
    if (tpMicros === 'INVALID' || slMicros === 'INVALID') {
      return { ok: false, errorCode: 'INVALID_DECIMAL' };
    }

    let activationProfitMicros: Micros = 1n;
    let trailingOffsetMicros: Micros | null = null;
    let trailingPctBps: number | null = null;
    if (raw.ruleKind === 'TRAILING_TP') {
      if (raw.activationProfitUsd !== undefined && raw.activationProfitUsd !== null) {
        const parsedAct = parseDecimalToMicros(raw.activationProfitUsd);
        if (parsedAct === null || parsedAct < 0n) {
          return { ok: false, errorCode: 'INVALID_TRAILING_CONFIG' };
        }
        activationProfitMicros = parsedAct;
      }
      if (raw.trailingOffsetUsd !== undefined && raw.trailingOffsetUsd !== null) {
        const parsedOff = parseDecimalToMicros(raw.trailingOffsetUsd);
        if (parsedOff === null || parsedOff <= 0n) {
          return { ok: false, errorCode: 'INVALID_TRAILING_CONFIG' };
        }
        trailingOffsetMicros = parsedOff;
      }
      trailingPctBps = raw.trailingPctBps ?? null;
      const validTrail = validateTrailingTpConfig({
        trailingOffsetMicros,
        trailingPctBps,
        activationProfitMicros,
      });
      if (!validTrail.ok) {
        return { ok: false, errorCode: 'INVALID_TRAILING_CONFIG' };
      }
    }

    let structuralAnchor: string | null = null;
    let structuralDirection: SpotTriggerDirection | null = null;
    let structuralTimeframe: V2ClosedBarTimeframe | null = null;
    let structuralLevelMicros: Micros | null = null;
    if (raw.structural != null) {
      structuralAnchor = raw.structural.anchor;
      structuralDirection = raw.structural.direction;
      structuralTimeframe = raw.structural.timeframe ?? null;
      if (raw.triggerMode === 'BAR_CLOSE' && structuralTimeframe === null) {
        return { ok: false, errorCode: 'INVALID_RULE_TIMEFRAME' };
      }
      let levelStr: string | null = raw.structural.level ?? null;
      if (levelStr === null && raw.structural.anchor === 'SHORT_STRIKE') {
        const shortStrikes = normalizedLegs
          .filter((l) => l.side === 'sell')
          .map((l) => parseOccSymbol(l.symbol)?.strikeMicros)
          .filter((s): s is Micros => s !== undefined);
        if (shortStrikes.length === 1 && shortStrikes[0] !== undefined) {
          levelStr = formatMicrosToDecimal(shortStrikes[0]);
        }
      }
      if (levelStr === null && raw.structural.anchor !== 'SHORT_STRIKE') {
        const ctxKey = structuralAnchorKeys[raw.structural.anchor];
        const ctxRecord = intent.contextSnapshot as Readonly<Record<string, unknown>> | null | undefined;
        const val = ctxRecord?.[ctxKey];
        if (typeof val === 'string') levelStr = val;
      }
      if (levelStr === null) {
        return { ok: false, errorCode: 'STRUCTURAL_LEVEL_UNAVAILABLE' };
      }
      const parsedLevel = parseDecimalToMicros(levelStr);
      if (parsedLevel === null || parsedLevel <= 0n) {
        return { ok: false, errorCode: 'STRUCTURAL_LEVEL_UNAVAILABLE' };
      }
      structuralLevelMicros = parsedLevel;
    } else if (raw.ruleKind === 'SPOT_TRIGGER') {
      return { ok: false, errorCode: 'STRUCTURAL_LEVEL_UNAVAILABLE' };
    }

    const ruleId = raw.ruleId ?? `staged-${strategyId}-${String(idx + 1)}`;
    return {
      ok: true,
      rule: {
        ruleId,
        venue,
        strategyId,
        ocaGroupId: raw.ocaGroupId ?? null,
        enabled: raw.enabled ?? true,
        mode: raw.mode,
        autoExecConfirmedAtUtcMs: raw.autoExecConfirmedAtUtcMs ?? null,
        ruleKind: raw.ruleKind,
        triggerMode: raw.triggerMode,
        ruleQty,
        tpCloseDebitMicros: tpMicros,
        slCloseDebitMicros: slMicros,
        activationProfitMicros,
        trailingOffsetMicros,
        trailingPctBps,
        structuralAnchor,
        structuralDirection,
        structuralTimeframe,
        structuralLevelMicros,
        debounceMs: raw.debounceMs ?? (raw.ruleKind === 'SPOT_TRIGGER' ? 1_500 : 0),
        hysteresisBps: raw.hysteresisBps ?? 0,
        walkerConfig: raw.walkerConfig ?? null,
        legs: normalizedLegs,
        underlying: intent.underlying,
        nowUtcMs,
      },
    };
  }

  public async createCloseComboPreview(strategyId: string, req: CloseRequest): Promise<PreviewV2> {
    const session = this.session();
    if ((this.isLocalSimActive() || this.isIbkrActive()) && this.opts.localSim !== undefined && this.opts.livePricing !== undefined) {
      const combo = await this.getCombo(session, strategyId);
      const qty =
        req.closeQty !== undefined
          ? computeReduceComboQty(combo.openQty, req.closeQty)
          : computeCloseComboQty(combo.openQty, req.closePct ?? 100);
      if (!qty.ok) throw new ExecutionError(400, qty.reason);
      const legs = combo.legs.map<LegIntentInput>(leg => ({ ...leg, side: leg.side === 'buy' ? 'sell' : 'buy' }));
      const specs: LivePricingLegSpec[] = legs.map(leg => ({
        symbol: leg.symbol,
        side: leg.side,
        ratioQty: leg.ratioQty,
        minTickMicros: this.opts.localSim?.describeContract(leg.symbol).minTickMicros ?? 10_000n,
      }));
      const priced = await this.opts.livePricing.priceCombo(combo.underlying, specs);
      this.checkSession(session);
      if (!priced.nbbo.ok) throw new ExecutionError(400, priced.nbbo.reason);
      const selected = req.priceMode === 'MID' ? priced.nbbo.pMidMicros : priced.nbbo.pNatMicros;
      const limitPriceAbs = req.limitPriceOverrideAbs ?? formatMicrosToDecimal(selected < 0n ? -selected : selected);
      return await this.buildLocalSimPreview(session, {
        env: session.env,
        strategyId,
        action: qty.qty === combo.openQty ? 'CLOSE' : 'REDUCE',
        strategyType: combo.strategyType,
        underlying: combo.underlying,
        qty: qty.qty,
        legs,
        limitPriceAbs,
        priceType: selected < 0n ? 'CREDIT' : 'DEBIT',
        ...(req.timeInForce === undefined ? {} : { timeInForce: req.timeInForce }),
        ...(req.expireAtUtcMs === undefined ? {} : { expireAtUtcMs: req.expireAtUtcMs }),
        ...(req.ocaGroupId === undefined ? {} : { ocaGroupId: req.ocaGroupId }),
        ...(req.walkerConfig === undefined ? {} : { walkerConfig: req.walkerConfig }),
      }, this.getActiveIbkrAdapter());
    }
    const [positions, account] = await Promise.all([this.opts.broker.listPositions(session.env), this.opts.broker.getAccount(session.env)]);
    const { combos } = await this.getCombos(session, positions, false);
    const combo = combos.find(item => item.strategyId === strategyId);
    if (combo === undefined) throw new ExecutionError(404, 'COMBO_NOT_FOUND');
    const qty =
      req.closeQty !== undefined
        ? computeReduceComboQty(combo.openQty, req.closeQty)
        : computeCloseComboQty(combo.openQty, req.closePct ?? 100);
    if (!qty.ok) throw new ExecutionError(400, qty.reason);
    const legs = combo.legs.map<LegIntentInput>(leg => ({ ...leg, side: leg.side === 'buy' ? 'sell' : 'buy' }));
    const quote = await this.opts.pricing.priceCombo(legs);
    this.checkSession(session);
    if (!quote.pricing.ok) throw new ExecutionError(400, quote.pricing.reason);
    const selected = req.priceMode === 'MID' ? quote.pricing.midSigned : quote.pricing.naturalSigned;
    // A price override supplies magnitude only and cannot invert the direction of the close.
    if (selected === 0n) throw new ExecutionError(400, 'ZERO_CLOSE_PRICE');
    const limitPriceAbs = req.limitPriceOverrideAbs ?? formatMicrosToDecimal(selected < 0n ? -selected : selected);
    return this.buildPreview(session, {
      env: session.env, strategyId, action: qty.qty === combo.openQty ? 'CLOSE' : 'REDUCE',
      strategyType: combo.strategyType, underlying: combo.underlying, qty: qty.qty, legs, limitPriceAbs,
      priceType: selected > 0n ? 'CREDIT' : 'DEBIT', ...(req.walkerConfig === undefined ? {} : { walkerConfig: req.walkerConfig }),
    }, account, positions, quote);
  }

  private matchesClosingCombo(env: EnvMode, intent: OrderIntentRequestDto, positions: readonly BrokerRecord[]): boolean {
    const combo = this.group(env, positions).combos.find(item => item.strategyId === intent.strategyId);
    if (combo === undefined || intent.legs.length !== combo.legs.length) return false;
    if (intent.action === 'CLOSE' ? intent.qty !== combo.openQty : intent.qty >= combo.openQty) return false;
    return combo.legs.every(leg => intent.legs.some(candidate => candidate.side !== leg.side
      && leg.ratioQty === candidate.ratioQty && leg.symbol === parseOccSymbol(candidate.symbol)?.compactSymbol));
  }

  public submitPreview(input: { readonly previewToken: string; readonly confirmEnv: EnvMode; readonly idempotencyKey?: string }) {
    const preview = this.previews.get(input.previewToken);
    if (preview === undefined) throw new ExecutionError(409, 'INVALID_PREVIEW_TOKEN');
    this.checkIntentEnv(this.session(), input.confirmEnv);
    this.checkSession(preview.session);
    if (input.confirmEnv !== preview.session.env) throw new ExecutionError(409, 'EXECUTION_ENV_MISMATCH');
    if (preview.result === undefined && preview.pending === undefined
        && (this.now() > preview.expires && !preview.sent || preview.rejected === true || sha(preview.intent) !== preview.intentSha256)) {
      throw new ExecutionError(409, 'INVALID_OR_EXPIRED_PREVIEW');
    }
    if (input.idempotencyKey !== undefined) {
      const key = input.confirmEnv + '/' + input.idempotencyKey;
      const bound = this.keys.get(key);
      if (bound !== undefined && bound !== input.previewToken) {
        throw new ExecutionError(409, 'IDEMPOTENCY_KEY_CONFLICT');
      }
      if (preview.idempotencyKey === undefined) {
        this.keys.set(key, input.previewToken);
        preview.idempotencyKey = input.idempotencyKey;
      }
    }
    if (preview.result !== undefined) return Promise.resolve(preview.result);
    if (preview.pending !== undefined) return preview.pending;
    if (this.kill && !preview.sent) throw new ExecutionError(409, 'EXECUTION_KILL_SWITCH_ACTIVE');

    const task = this.submitTail.then(() => this.executePreview(preview)).finally(() => {
      this.inFlight.delete(task);
      delete preview.pending;
    });
    this.submitTail = task.catch(() => undefined);
    preview.pending = task;
    this.inFlight.add(task);
    return task;
  }

  private async executePreview(p: PreviewEntry): Promise<SubmitResult> {
    if (p.venue === 'LOCAL_SIM') {
      if (this.activeVenue !== 'LOCAL_SIM' || this.opts.localSim === undefined) {
        throw new ExecutionError(409, 'EXECUTION_VENUE_CHANGED');
      }
      if (this.kill || this.now() > p.expires) throw new ExecutionError(409, 'INVALID_OR_EXPIRED_PREVIEW');
      if (p.normalizedIntent === undefined) throw new ExecutionError(500, 'INVALID_PREVIEW');
      if (p.autoGuard !== undefined && !p.autoGuard()) throw new ExecutionError(409, 'AUTO_EXEC_PAUSED');
      p.sent = true;
      const submitted = await this.opts.localSim.submitOrder(
        {
          ...p.normalizedIntent,
          submittedAtUtcMs: this.now(),
        },
        {
          ...(p.midNetDebitMicros !== undefined && p.naturalNetDebitMicros !== undefined
            ? {
                metadataPayload: {
                  midAtClickNetDebitMicros: p.midNetDebitMicros.toString(),
                  naturalAtClickNetDebitMicros: p.naturalNetDebitMicros.toString(),
                  ...(p.intent.contextSnapshot === undefined
                    ? {}
                    : { contextSnapshot: p.intent.contextSnapshot }),
                },
              }
            : {}),
          ...(p.stagedExitRules !== undefined && p.stagedExitRules.length > 0
            ? { stagedExitRules: p.stagedExitRules }
            : {}),
        },
      );
      if (submitted.state === 'REJECTED') {
        p.rejected = true;
        throw new ExecutionError(409, submitted.error?.code ?? 'ORDER_REJECTED', submitted.error?.message);
      }
      if (
        p.walker !== undefined &&
        !this.isKillSwitchActive() &&
        !terminal.has(submitted.state) &&
        !this.walkers.has(submitted.orderId)
      ) {
        this.startSimWalker(p, submitted.orderId, p.walker, submitted);
      }
      const result: SubmitResult = {
        orderId: submitted.orderId,
        alpacaOrderId: submitted.venueOrderId ?? submitted.orderId,
        clientOrderId: submitted.clientOrderId,
        walkerId: p.walker === undefined ? null : submitted.orderId,
        status: submitted.state.toLowerCase(),
      };
      p.result = result;
      return result;
    }

    if (p.venue === 'IBKR_PAPER' || p.venue === 'IBKR_LIVE') {
      const adapter = this.getActiveIbkrAdapter();
      if (adapter === undefined || this.activeVenue !== p.venue) {
        throw new ExecutionError(409, 'EXECUTION_VENUE_CHANGED');
      }
      if (this.kill || this.now() > p.expires) throw new ExecutionError(409, 'INVALID_OR_EXPIRED_PREVIEW');
      if (p.normalizedIntent === undefined) throw new ExecutionError(500, 'INVALID_PREVIEW');
      if (p.autoGuard !== undefined && !p.autoGuard()) throw new ExecutionError(409, 'AUTO_EXEC_PAUSED');
      p.sent = true;

      const submittedAtUtcMs = this.now();
      const submittedIntent: NormalizedOrderIntent = {
        ...p.normalizedIntent,
        venue: p.venue,
        submittedAtUtcMs,
      };
      let submitted;
      try {
        submitted = await adapter.submitOrder(submittedIntent);
      } catch (err) {
        p.rejected = true;
        this.rethrowIbkrError(err);
      }
      if (submitted.state === 'REJECTED') {
        p.rejected = true;
        throw new ExecutionError(409, submitted.error?.code ?? 'ORDER_REJECTED', submitted.error?.message);
      }

      if (this.opts.simStore !== undefined) {
        if (submittedIntent.action === 'OPEN' && submittedIntent.strategyId !== undefined) {
          const existingStrat = this.opts.simStore.getStrategy(submittedIntent.strategyId);
          if (existingStrat === undefined) {
            this.opts.simStore.upsertStrategy({
              strategyId: submittedIntent.strategyId,
              venue: p.venue,
              strategyType: p.intent.strategyType,
              underlying: submittedIntent.underlying,
              multiplier: this.opts.localSim?.describeContract(submittedIntent.legs[0]?.symbol ?? '').multiplier ?? 100,
              openQty: 0,
              openNetDebitMicros: submittedIntent.limitNetDebitMicros,
              realizedPnlMicros: 0n,
              status: 'PENDING_OPEN',
              legs: submittedIntent.legs,
              openedAtUtcMs: submittedAtUtcMs,
              updatedAtUtcMs: submittedAtUtcMs,
            });
          }
        }
        if (this.opts.simStore.getOrder(submitted.orderId) === undefined) {
          this.opts.simStore.createOrder({
            orderId: submitted.orderId,
            clientOrderId: submitted.clientOrderId,
            venue: p.venue,
            ...(submittedIntent.strategyId === undefined ? {} : { strategyId: submittedIntent.strategyId }),
            ...(submitted.venueOrderId === null ? {} : { venueOrderId: submitted.venueOrderId }),
            action: submittedIntent.action,
            underlying: submittedIntent.underlying,
            qty: submittedIntent.qty,
            limitNetDebitMicros: submittedIntent.limitNetDebitMicros,
            timeInForce: submittedIntent.timeInForce,
            ...(submittedIntent.expireAtUtcMs === undefined ? {} : { expireAtUtcMs: submittedIntent.expireAtUtcMs }),
            ...(submittedIntent.ocaGroupId === undefined ? {} : { ocaGroupId: submittedIntent.ocaGroupId }),
            ...(submittedIntent.nativeConditions === undefined ? {} : { nativeConditions: submittedIntent.nativeConditions }),
            routingPolicy: submittedIntent.routingPolicy,
            legs: submittedIntent.legs,
            ...(p.stagedExitRules !== undefined && p.stagedExitRules.length > 0
              ? { stagedExitRules: p.stagedExitRules }
              : {}),
            initialState: submitted.state,
            submittedAtUtcMs,
            ...(p.midNetDebitMicros !== undefined && p.naturalNetDebitMicros !== undefined
              ? {
                  metadataPayload: {
                    midAtClickNetDebitMicros: p.midNetDebitMicros.toString(),
                    naturalAtClickNetDebitMicros: p.naturalNetDebitMicros.toString(),
                    ...(p.intent.contextSnapshot === undefined
                      ? {}
                      : { contextSnapshot: p.intent.contextSnapshot }),
                  },
                }
              : {}),
          });
        }
      }

      // Passive non-blocking parallel calibration mirror (never sends duplicate IBKR order)
      void this.opts.shadowComparator
        ?.mirrorSubmittedOrder(submittedIntent, submitted.state)
        .catch(() => { /* Shadow mirror is strictly passive and isolated. */ });

      if (
        p.walker !== undefined &&
        !this.isKillSwitchActive() &&
        !terminal.has(submitted.state) &&
        !this.walkers.has(submitted.orderId)
      ) {
        this.startIbkrWalker(p, submitted.orderId, p.walker, submitted, adapter);
      }

      this.publish({
        type: 'order_update',
        env: this.env,
        occurredAtUtcMs: submitted.updatedAtUtcMs,
        orderId: submitted.orderId,
        strategyId: submittedIntent.strategyId ?? submitted.orderId,
        status: submitted.state.toLowerCase(),
        filledQty: submitted.filledQty,
        avgFillPriceSigned: submitted.avgFillNetDebitMicros === null
          ? null
          : formatMicrosToDecimal(submitted.avgFillNetDebitMicros),
      });

      const result: SubmitResult = {
        orderId: submitted.orderId,
        alpacaOrderId: submitted.venueOrderId ?? submitted.orderId,
        clientOrderId: submitted.clientOrderId,
        walkerId: p.walker === undefined ? null : submitted.orderId,
        status: submitted.state.toLowerCase(),
      };
      p.result = result;
      return result;
    }

    const { intent, session, order, orderId, strategyId } = p;
    const { env } = session;
    const broker = this.opts.broker;
    let response: BrokerRecord;
    if (p.sent) {
      response = await this.recoverOrder(env, order.client_order_id);
    } else {
      const [account, positions, quote, openOrders] = await Promise.all([
        broker.getAccount(env), broker.listPositions(env), this.opts.pricing.priceCombo(intent.legs), broker.listOpenOrders(env),
      ]);
      this.checkSession(session);
      if (this.kill || this.now() > p.expires) throw new ExecutionError(409, 'INVALID_OR_EXPIRED_PREVIEW');
      this.checkIntentEnv(session, env);
      const liveRisk = this.evaluate(intent, account, positions, quote);
      const worstRisk = p.walker === undefined ? liveRisk : this.evaluateWalker(intent, p.walker, account, positions, quote);
      if (!quote.pricing.ok || !liveRisk.ok || !worstRisk.ok || liveRisk.resolvedLegs.some((leg, i) => leg.positionIntent !== order.legs[i]?.position_intent)) {
        throw new ExecutionError(409, 'PREVIEW_RISK_CHANGED');
      }
      const symbols = new Set(order.legs.map(leg => leg.symbol));
      if (openOrders.some(item => {
        const legs = item['legs'];
        return symbols.has(typeof item['symbol'] === 'string' ? item['symbol'] : '')
          || Array.isArray(legs) && legs.some(leg => {
            const symbol = asRecord(leg)?.['symbol'];
            return typeof symbol === 'string' && symbols.has(parseOccSymbol(symbol)?.compactSymbol ?? symbol);
          });
      })) throw new ExecutionError(409, 'EXECUTION_LEGS_HAVE_WORKING_ORDERS');
      if (intent.action !== 'OPEN' && !this.matchesClosingCombo(env, intent, positions)) {
        throw new ExecutionError(409, 'COMBO_CHANGED');
      }
      if (intent.action === 'OPEN') {
        const existing = this.opts.journal.getStrategy(env, strategyId);
        if (existing !== undefined && existing['status'] !== 'PENDING_OPEN') {
          throw new ExecutionError(409, 'EXECUTION_STRATEGY_ALREADY_EXISTS');
        }
        const expiry = intent.legs.map(leg => parseOccSymbol(leg.symbol)?.expiration).sort()[0];
        if (expiry === undefined) throw new ExecutionError(409, 'INVALID_PREVIEW');
        this.opts.journal.upsertStrategy({ env, strategyId, source: 'LEDGER', strategyType: intent.strategyType,
          underlying: intent.underlying, expiration: expiry, initialQty: intent.qty, openQty: 0,
          openedAtUtcMs: this.now(), status: 'PENDING_OPEN', entryPriceSigned: null, legs: intent.legs,
          contextSnapshot: intent.contextSnapshot ?? null });
        this.knownStrategies.get(env)?.add(strategyId);
      } else if (this.opts.journal.getStrategy(env, strategyId) === undefined) {
        const combo = this.group(env, positions).combos.find(item => item.strategyId === strategyId);
        if (combo === undefined) throw new ExecutionError(409, 'COMBO_CHANGED');
        this.saveCombo(env, combo, combo.label ?? null, combo.entryNetPriceSigned);
      }
      if (p.autoGuard !== undefined && !p.autoGuard()) throw new ExecutionError(409, 'AUTO_EXEC_PAUSED');
      // Once POST begins, retries may only look up this same broker ID.
      p.sent = true;
      this.pendingByClientId.set(order.client_order_id, p);
      try { response = await broker.submitMlegOrder(env, order); }
      catch (error) {
        if (error instanceof AlpacaHttpError && error.statusCode >= 400 && error.statusCode < 500
            && ![408, 409, 422, 429].includes(error.statusCode)) {
          p.rejected = true;
          this.pendingByClientId.delete(order.client_order_id);
          throw error;
        }
        response = await this.recoverOrder(env, order.client_order_id);
      }
    }
    const alpacaOrderId = requiredText(response['id']);
    const status = typeof response['status'] === 'string' && submitted.has(response['status'])
      ? response['status'] : 'submitted';
    const initial = order.limit_price;
    if (initial === undefined) throw new ExecutionError(500, 'INVALID_PREVIEW');
    if (!this.orderIndex.has(order.client_order_id)) {
      this.opts.journal.registerOrder({ env, orderId, strategyId, alpacaOrderId, clientOrderId: order.client_order_id,
        action: intent.action, qty: intent.qty, submittedAtUtcMs: this.now(), midAtClickSigned: p.mid,
        naturalAtClickSigned: p.natural, initialLimitSigned: initial, legs: intent.legs,
        ...(intent.contextSnapshot === undefined ? {} : { contextSnapshot: intent.contextSnapshot }) });
      this.orderIndex.set(order.client_order_id, { orderId, strategyId, alpacaId: alpacaOrderId });
    }
    if (p.walker !== undefined && !this.kill && !this.walkers.has(orderId)) this.startWalker(p, alpacaOrderId, p.walker);
    const result = { orderId, alpacaOrderId, clientOrderId: order.client_order_id, walkerId: p.walker === undefined ? null : orderId, status };
    this.applyBrokerOrder(env, response, status, this.responseTime(response, p.earlyUpdates), order.client_order_id);
    for (const update of p.earlyUpdates) this.applyBrokerOrder(env, update.row, update.event, update.timestamp);
    p.earlyUpdates.length = 0;
    this.pendingByClientId.delete(order.client_order_id);
    p.result = result;
    return result;
  }

  private startWalker(p: PreviewEntry, id: string, plan: WalkerPlan): void {
    const { orderId, intent, session } = p;
    const { env } = session;
    const clock: WalkerClock = { now: this.now, schedule: this.opts.scheduleWalker ?? ((callback, delay) => {
      const timer = setTimeout(callback, delay);
      timer.unref();
      return () => { clearTimeout(timer); };
    }) };
    const walker: LimitWalker = new LimitWalker(id, intent.qty, plan, clock, {
      synchronized: () => !this.kill && this.sameSession(session) && this.synchronized && (env !== 'LIVE' || this.armed),
      replace: (previous, limit, step) => this.advanceWalker(p, walker, previous, limit, step),
      cancel: previous => this.opts.broker.cancelOrder(env, previous),
      reconcile: async previous => {
        const row = this.opts.journal.getOrder(env, orderId);
        if (row === undefined || row.active_alpaca_order_id !== previous) return;
        const resolved = await this.opts.broker.getOrderByClientOrderId(env, row.active_client_order_id ?? row.client_order_id);
        if (!this.sameSession(session) || resolved['id'] !== previous) return;
        this.applyBrokerOrder(env, resolved, this.brokerState(resolved, ''), this.orderTime(resolved));
      },
      resubmit: (previous, qty, limit, step) => this.advanceWalker(p, walker, previous, limit, step, qty),
      tick: fields => {
        this.reportWalkerTick({ ...fields, env, orderId });
        if (walker.isFinished() && walker.busy === undefined) remove();
      },
      idle: () => { if (walker.isFinished() && walker.busy === undefined) remove(); },
    });
    const remove = () => { this.walkers.delete(orderId); this.walkerRegistry.delete(orderId); };
    this.walkers.set(orderId, walker);
    this.walkerRegistry.set(orderId, () => {
      walker.stop();
      if (walker.busy === undefined) remove();
    });
    // The initial POST is performed by executePreview so the existing idempotency guard covers it.
    walker.start();
  }

  private startSimWalker(
    p: PreviewEntry,
    orderId: string,
    plan: WalkerPlan,
    initialStatus: Awaited<ReturnType<LocalSimBroker['submitOrder']>>,
  ): void {
    const { intent, session } = p;
    const { env } = session;
    const clock: WalkerClock = {
      now: this.now,
      schedule: this.opts.scheduleWalker ?? ((callback, delay) => {
        const timer = setTimeout(callback, delay);
        timer.unref();
        return () => { clearTimeout(timer); };
      }),
    };
    const walker: LimitWalker = new LimitWalker(orderId, intent.qty, plan, clock, {
      synchronized: () =>
        !this.kill && this.sameSession(session) && this.synchronized && this.activeVenue === 'LOCAL_SIM',
      replace: async (previousId, limitStr, step) => {
        const cur = this.opts.simStore?.getOrder(previousId);
        if (cur !== undefined && terminal.has(cur.state)) {
          walker.observe(previousId, toSimWalkerBrokerStatus(cur.state), cur.updatedAtUtcMs, cur.filledQty);
          return;
        }
        const parsed = parseDecimalToMicros(limitStr);
        if (parsed === null) throw new RangeError('INVALID_WALKER_LIMIT');
        const abs = parsed < 0n ? -parsed : parsed;
        const limitNetDebitMicros = plan.priceType === 'CREDIT' ? -abs : abs;
        const localSim = this.opts.localSim;
        if (localSim === undefined) throw new Error('LOCAL_SIM_UNAVAILABLE');
        const replaced = await localSim.replaceOrder(previousId, { limitNetDebitMicros });
        this.opts.simStore?.appendOrderEvent(
          previousId,
          'WALKER_STEP',
          replaced.state,
          { step, limitNetDebitMicros: limitNetDebitMicros.toString() },
          this.now(),
        );
        walker.adopt(replaced.orderId, limitStr, step);
        walker.observe(
          replaced.orderId,
          toSimWalkerBrokerStatus(replaced.state),
          replaced.updatedAtUtcMs,
          replaced.filledQty,
        );
      },
      cancel: async previousId => {
        const cur = this.opts.simStore?.getOrder(previousId);
        if (cur !== undefined && terminal.has(cur.state)) return;
        await this.opts.localSim?.cancelOrder(previousId);
      },
      reconcile: previousId => {
        const cur = this.opts.simStore?.getOrder(previousId);
        if (cur !== undefined) {
          walker.observe(
            cur.orderId,
            toSimWalkerBrokerStatus(cur.state),
            cur.updatedAtUtcMs,
            cur.filledQty,
          );
        }
        return Promise.resolve();
      },
      resubmit: () => Promise.resolve(),
      tick: fields => {
        this.reportWalkerTick({ ...fields, env, orderId });
        if (walker.isFinished() && walker.busy === undefined) remove();
      },
      idle: () => { if (walker.isFinished() && walker.busy === undefined) remove(); },
    });
    const remove = () => { this.walkers.delete(orderId); this.walkerRegistry.delete(orderId); };
    this.walkers.set(orderId, walker);
    this.walkerRegistry.set(orderId, () => {
      walker.stop();
      if (walker.busy === undefined) remove();
    });
    walker.start();
    walker.observe(
      orderId,
      toSimWalkerBrokerStatus(initialStatus.state),
      initialStatus.updatedAtUtcMs,
      initialStatus.filledQty,
    );
  }

  private startIbkrWalker(
    p: PreviewEntry,
    orderId: string,
    plan: WalkerPlan,
    initialStatus: Awaited<ReturnType<IbkrBrokerAdapter['submitOrder']>>,
    adapter: IbkrBrokerAdapter,
  ): void {
    const { intent, session } = p;
    const { env } = session;
    const clock: WalkerClock = {
      now: this.now,
      schedule: this.opts.scheduleWalker ?? ((callback, delay) => {
        const timer = setTimeout(callback, delay);
        timer.unref();
        return () => { clearTimeout(timer); };
      }),
    };
    const walker: LimitWalker = new LimitWalker(orderId, intent.qty, plan, clock, {
      synchronized: () =>
        !this.kill && this.sameSession(session) && this.synchronized && this.activeVenue === adapter.venue,
      replace: async (previousId, limitStr, step) => {
        const parsed = parseDecimalToMicros(limitStr);
        if (parsed === null) throw new RangeError('INVALID_WALKER_LIMIT');
        const abs = parsed < 0n ? -parsed : parsed;
        const limitNetDebitMicros = plan.priceType === 'CREDIT' ? -abs : abs;
        const replaced = await adapter.replaceOrder(previousId, { limitNetDebitMicros });
        this.opts.simStore?.syncExternalOrderSnapshot(previousId, {
          state: replaced.state,
          limitNetDebitMicros,
          revision: replaced.revision,
          updatedAtUtcMs: replaced.updatedAtUtcMs,
        });
        this.opts.simStore?.appendOrderEvent(
          previousId,
          'WALKER_STEP',
          replaced.state,
          { step, limitNetDebitMicros: limitNetDebitMicros.toString() },
          this.now(),
        );
        void this.opts.shadowComparator?.mirrorReplacedOrder(previousId, { limitNetDebitMicros });
        walker.adopt(replaced.orderId, limitStr, step);
        walker.observe(
          replaced.orderId,
          toSimWalkerBrokerStatus(replaced.state),
          replaced.updatedAtUtcMs,
          replaced.filledQty,
        );
      },
      cancel: async previousId => {
        await adapter.cancelOrder(previousId);
        void this.opts.shadowComparator?.mirrorCanceledOrder(previousId);
      },
      reconcile: async previousId => {
        const cur = await adapter.getOrderStatus(previousId);
        walker.observe(cur.orderId, toSimWalkerBrokerStatus(cur.state), cur.updatedAtUtcMs, cur.filledQty);
      },
      resubmit: () => Promise.resolve(),
      tick: fields => {
        this.reportWalkerTick({ ...fields, env, orderId });
        if (walker.isFinished() && walker.busy === undefined) remove();
      },
      idle: () => { if (walker.isFinished() && walker.busy === undefined) remove(); },
    });
    const remove = () => { this.walkers.delete(orderId); this.walkerRegistry.delete(orderId); };
    this.walkers.set(orderId, walker);
    this.walkerRegistry.set(orderId, () => {
      walker.stop();
      if (walker.busy === undefined) remove();
    });
    walker.start();
    walker.observe(
      orderId,
      toSimWalkerBrokerStatus(initialStatus.state),
      initialStatus.updatedAtUtcMs,
      initialStatus.filledQty,
    );
  }

  private async advanceWalker(p: PreviewEntry, walker: LimitWalker, predecessorId: string,
    limit: string, step: number, remainder?: number): Promise<void> {
    const { orderId, order, session } = p;
    const { env } = session;
    const suffix = '_w' + String(step);
    // Keep the original preview identity in the bounded client ID across resubmissions.
    const childClientId = remainder === undefined ? undefined : 'qot_' + env + '_' + orderId + suffix;
    const key = childClientId ?? predecessorId;
    const broker = this.opts.broker;
    const pending: PendingSuccessor = {
      env, orderId, updates: [], waiting: false,
      accept: row => {
        const child = requiredText(row['id']);
        if (child === predecessorId || (remainder === undefined && row['replaces'] !== predecessorId)
            || (childClientId !== undefined && row['client_order_id'] !== childClientId)) {
          throw new ExecutionError(502, 'INVALID_WALKER_SUCCESSOR');
        }
        const journal = this.opts.journal;
        const local = journal.getOrder(env, orderId);
        if (local === undefined) throw new ExecutionError(502, 'UNKNOWN_WALKER_ORDER');
        const status = this.brokerState(row, 'submitted');
        const reportedLimit = optionalPrice(row['limit_price']);
        if (local.filled_qty === local.qty || remainder !== undefined && (local.qty - local.filled_qty !== remainder
            || row['qty'] != null && brokerQty(row['qty']) !== remainder)
            || remainder === undefined && terminal.has(local.status) || reportedLimit !== null && reportedLimit !== limit) {
          journal.recordSuccessorConflict(orderId, { alpacaOrderId: child, status, limitSigned: reportedLimit,
            filledQty: row['filled_qty'] == null ? null : brokerQty(row['filled_qty']),
            avgFillPriceSigned: optionalPrice(row['filled_avg_price']), occurredAtUtcMs: this.orderTime(row) });
          this.successors.delete(key);
          if (!terminal.has(status.toUpperCase())) this.unwantedChildren.add(child);
          return false;
        }
        const clientId = typeof row['client_order_id'] === 'string' ? row['client_order_id'] : childClientId ?? null;
        const inheritFills = remainder === undefined && (
          row['qty'] === undefined || brokerQty(row['qty']) !== local.qty - local.filled_qty
          || journal.getFillStreamQty(orderId, predecessorId) === 0);
        journal.replaceOrderChain(orderId, child, limit, step, this.now(), { predecessorId, clientId, inheritFills,
          ...(remainder === undefined ? {} : { canceledRemainderQty: remainder }) });
        this.successors.delete(key);
        walker.adopt(child, limit, step);
        this.applyBrokerOrder(env, row, remainder === undefined && !terminal.has(status.toUpperCase()) ? 'pending_replace' : status,
          this.responseTime(row, pending.updates));
        for (const update of pending.updates) {
          this.applyBrokerOrder(env, update.row, update.event, update.timestamp);
        }
        return true;
      },
    };
    this.successors.set(key, pending);
    try {
      let child: BrokerRecord;
      if (childClientId === undefined) {
        try {
          child = await broker.replaceOrder(env, predecessorId, { limit_price: limit });
        } catch (error) {
          if (error instanceof AlpacaHttpError && error.statusCode >= 400 && error.statusCode < 500
              && error.statusCode !== 408 && error.statusCode !== 429) throw error;
          const observed = pending.updates.at(-1)?.row ?? await broker.listOpenOrders(env).then(
            rows => rows.find(row => row['replaces'] === predecessorId), () => undefined);
          if (observed === undefined) throw error;
          child = observed;
          if (pending.updates.length === 0) pending.updates.push({
            row: child, event: this.brokerState(child, 'submitted'), timestamp: this.orderTime(child),
          });
        }
      } else {
        try {
          child = await broker.submitMlegOrder(env, { ...order, qty: String(remainder), limit_price: limit, client_order_id: childClientId });
        } catch {
          child = pending.updates.at(-1)?.row ?? await this.recoverOrder(env, childClientId);
        }
      }
      if (!pending.accept(child)) {
        await this.cancelObserved(env, child, this.brokerState(child, ''));
        throw new ExecutionError(409, 'WALKER_SUCCESSOR_CONFLICT');
      }
    } catch (error) {
      const rejected = error instanceof AlpacaHttpError && error.statusCode >= 400 && error.statusCode < 500
        && ![408, 409, 429].includes(error.statusCode) && (childClientId === undefined || error.statusCode !== 422);
      if (rejected) this.successors.delete(key);
      else if (this.successors.get(key) === pending) pending.waiting = true;
      throw error;
    }
  }

  private brokerState(row: BrokerRecord, event: string): string {
    if (event === 'fill') return 'filled';
    if (event === 'order_cancel_rejected' || event === 'order_replace_rejected' || terminal.has(event.toUpperCase())) return event;
    const status = typeof row['status'] === 'string' ? row['status'] : undefined;
    if (status !== undefined && transitional.has(status)) return status;
    if (event === 'partial_fill') return 'partially_filled';
    return submitted.has(event) ? event : status ?? event;
  }

  private orderTime(row: BrokerRecord): number {
    const raw = row['updated_at'] ?? row['filled_at'];
    const timestamp = typeof raw === 'string' ? Date.parse(raw) : NaN;
    return Number.isFinite(timestamp) ? timestamp : this.now();
  }

  private responseTime(row: BrokerRecord, updates: readonly BrokerUpdate[]): number {
    // A POST/PATCH response cannot supersede a WS update buffered while that request was in flight.
    return updates.reduce((timestamp, update) => Math.min(timestamp, update.timestamp), this.orderTime(row));
  }

  private async recoverOrder(env: EnvMode, clientId: string): Promise<BrokerRecord> {
    try { return await this.opts.broker.getOrderByClientOrderId(env, clientId); }
    catch { throw new ExecutionError(409, 'ALPACA_SUBMIT_OUTCOME_UNKNOWN'); }
  }

  private findOrder(env: EnvMode, brokerId: string, clientId: string | undefined) {
    const order = this.opts.journal.getOrderByBrokerId(env, brokerId);
    if (order !== undefined) return { orderId: order.order_id, strategyId: order.strategy_id, alpacaId: order.active_alpaca_order_id };
    if (clientId !== undefined) {
      const found = this.orderIndex.get(clientId);
      if (found?.alpacaId === brokerId) return found;
    }
    for (const row of this.journalOrders(env)) {
      if (row['active_alpaca_order_id'] !== brokerId && row['root_alpaca_order_id'] !== brokerId) continue;
      const orderId = row['order_id']; const strategyId = row['strategy_id']; const active = row['active_alpaca_order_id'];
      if (typeof orderId === 'string' && typeof strategyId === 'string' && typeof active === 'string') {
        return { orderId, strategyId, alpacaId: active };
      }
    }
    return undefined;
  }

  private applyBrokerOrder(env: EnvMode, row: BrokerRecord, event: string, timestamp: number, suppliedId?: string): void {
    const alpacaId = row['id'];
    if (typeof alpacaId !== 'string') return;
    const clientId = suppliedId ?? (typeof row['client_order_id'] === 'string' ? row['client_order_id'] : undefined);
    const local = this.findOrder(env, alpacaId, clientId);
    if (local === undefined) {
      const predecessor = typeof row['replaces'] === 'string' ? row['replaces'] : undefined;
      const successor = (clientId === undefined ? undefined : this.successors.get(clientId))
        ?? (predecessor === undefined ? undefined : this.successors.get(predecessor));
      if (successor?.env === env) {
        if (successor.updates.length >= 1_000) throw new ExecutionError(502, 'BROKER_UPDATES_OVERFLOW');
        successor.updates.push({ row, event, timestamp });
        if (successor.waiting) successor.accept(row);
        return;
      }
      const pending = clientId === undefined ? undefined : this.pendingByClientId.get(clientId);
      if (pending !== undefined && pending.session.env === env) {
        if (pending.earlyUpdates.length >= 1_000) throw new ExecutionError(502, 'BROKER_UPDATES_OVERFLOW');
        pending.earlyUpdates.push({ row, event, timestamp });
      }
      return;
    }
    const walker = this.walkers.get(local.orderId);
    const priorOrder = this.opts.journal.getOrder(env, local.orderId);
    const priorFilled = priorOrder?.filled_qty;
    const priorStatus = priorOrder?.status;
    const qty = row['filled_qty'] == null ? null : brokerQty(row['filled_qty']);
    const avg = optionalPrice(row['filled_avg_price']);
    const openQty = row['qty'] === undefined ? null : brokerQty(row['qty']);
    if (qty !== null && qty > 0 && avg !== null) {
      this.opts.journal.recordFill(local.orderId, { alpacaOrderId: alpacaId, filledQty: qty,
        avgFillPriceSigned: avg, occurredAtUtcMs: timestamp });
    }
    const replacement = row['replaced_by'];
    if (walker === undefined && !this.successors.has(alpacaId)
        && event === 'replaced' && typeof replacement === 'string' && replacement !== local.alpacaId
        && alpacaId === local.alpacaId && (openQty === null || (qty ?? 0) < openQty)) {
      const steps = priorOrder?.['walker_steps'];
      const limit = optionalPrice(row['limit_price']);
      if (typeof steps === 'number' && limit !== null) {
        this.opts.journal.replaceOrderChain(local.orderId, replacement, limit, steps + 1);
        if (clientId !== undefined) this.orderIndex.set(clientId, { ...local, alpacaId: replacement });
      }
    }
    const brokerStatus = this.brokerState(row, event);
    if (brokerStatus === 'canceled' && walker?.waitingForCancel && alpacaId === walker.currentBrokerId
        && (qty === null || qty !== this.opts.journal.getFillStreamQty(local.orderId, alpacaId))) return;
    if (terminal.has(brokerStatus.toUpperCase()) && brokerStatus !== 'filled') {
      this.opts.journal.appendOrderEvent(local.orderId, { alpacaOrderId: alpacaId, eventType: brokerStatus, occurredAtUtcMs: timestamp });
    }
    const updated = this.opts.journal.getOrder(env, local.orderId);
    if (walker !== undefined && updated !== undefined) {
      const observed = updated.status === 'CANCELED' && walker.waitingForCancel ? 'canceled' : brokerStatus;
      walker.observe(alpacaId, observed, timestamp, updated.filled_qty);
    }
    const state = updated?.['status'];
    const done = typeof state === 'string' && terminal.has(state);
    const alreadyDone = typeof priorStatus === 'string' && terminal.has(priorStatus);
    if (alreadyDone && priorFilled === updated?.['filled_qty'] && priorStatus === state) return;
    if (alpacaId !== updated?.active_alpaca_order_id && priorFilled === updated?.filled_qty) return;
    if (walker === undefined && typeof priorFilled === 'number' && priorFilled > (qty ?? 0) && alpacaId === local.alpacaId && !done
        && event !== 'replaced') return;
    this.publish({ type: 'order_update', env, occurredAtUtcMs: timestamp, orderId: local.orderId,
      strategyId: local.strategyId, status: walker?.waitingForCancel === true && brokerStatus !== 'filled'
        ? 'fallback_canceling' : done ? state.toLowerCase() : event,
      filledQty: updated?.filled_qty ?? qty ?? 0,
      avgFillPriceSigned: optionalPrice(updated?.['avg_fill_price_signed']) });
  }

  private async handleBrokerEvent(event: AlpacaStreamEvent): Promise<void> {
    const session = this.session();
    if (event.type === 'health') {
      this.synchronized = event.synchronized;
      if (event.state === 'AUTH_FAILED' && event.env === 'LIVE') this.armed = false;
      if (this.synchronized) {
        for (const walker of this.walkers.values()) walker.resume();
      } else this.watcher?.pause();
      this.publish(this.health());
      if (this.synchronized) await this.watcher?.reconcileActiveRules(this.now());
    } else if (event.type === 'snapshot') {
      this.synchronized = false;
      this.watcher?.pause();
      const seen = new Set(event.openOrders.map(order => order['id']));
      for (const order of event.openOrders) {
        const status = this.brokerState(order, 'submitted');
        this.applyBrokerOrder(event.env, order, status, this.orderTime(order));
        await this.cancelObserved(event.env, order, status);
      }
      for (const local of this.journalOrders(event.env)) {
        const clientId = local['active_client_order_id'] ?? local['client_order_id'];
        const status = local['status'];
        const orderId = local['order_id'];
        const awaitingCancel = typeof orderId === 'string' && this.walkers.get(orderId)?.waitingForCancel === true;
        if (typeof clientId !== 'string' || typeof status !== 'string' || seen.has(local['active_alpaca_order_id'])
            || terminal.has(status) && !awaitingCancel) continue;
        try {
          const order = await this.opts.broker.getOrderByClientOrderId(event.env, clientId);
          if (!this.sameSession(session)) return;
          const state = this.brokerState(order, 'submitted');
          const rawTime = order['filled_at'] ?? order['updated_at'];
          const brokerTime = typeof rawTime === 'string' ? Date.parse(rawTime) : Number.NaN;
          this.applyBrokerOrder(event.env, order, state, Number.isFinite(brokerTime) ? brokerTime : this.now(), clientId);
          await this.cancelObserved(event.env, order, state);
        } catch (error) {
          if (!(error instanceof AlpacaHttpError) || error.statusCode !== 404) throw error;
        }
      }
    } else {
      if (!event.synchronized && this.synchronized) {
        this.synchronized = false;
        this.watcher?.pause();
      }
      const order = asRecord(event.data['order']);
      const type = event.data['event'];
      if (order === undefined || typeof type !== 'string') return;
      const raw = event.data['timestamp'];
      const parsed = typeof raw === 'string' ? Date.parse(raw) : Number.NaN;
      this.applyBrokerOrder(event.env, order, type, Number.isFinite(parsed) ? parsed : this.now());
      await this.cancelObserved(event.env, order, this.brokerState(order, type));
    }
  }

  private async cancelObserved(env: EnvMode, order: BrokerRecord, status: string): Promise<void> {
    const id = order['id'];
    if (typeof id !== 'string') return;
    const local = this.opts.journal.getOrderByBrokerId(env, id);
    if (terminal.has(status.toUpperCase())) {
      this.unwantedChildren.delete(id);
      if (local?.active_alpaca_order_id === id && terminal.has(local.status)
          && ![...this.successors.values()].some(pending => pending.orderId === local.order_id)) {
        this.cancelRequested.delete(local.order_id);
      }
      return;
    }
    if (this.kill || this.unwantedChildren.has(id) || local?.active_alpaca_order_id === id
        && this.cancelRequested.has(local.order_id) && (status === 'new' || status === 'partially_filled')) {
      await this.cancelAfterKill(env, order);
    }
  }

  private async cancelAfterKill(env: EnvMode, order: BrokerRecord): Promise<void> {
    const id = order['id'];
    if (typeof id !== 'string') return;
    try { await this.opts.broker.cancelOrder(env, id); }
    catch (error) {
      if (!(error instanceof AlpacaHttpError) || error.statusCode !== 404 && error.statusCode !== 422) throw error;
    }
  }

  private *journalOrders(env: EnvMode): Iterable<BrokerRecord> {
    const path = this.opts.config.sqlitePath;
    if (path !== ':memory:') {
      const db = new DatabaseSync(path, { readOnly: true });
      try { yield* db.prepare('SELECT * FROM exec_orders WHERE env=?').iterate(env); }
      finally { db.close(); }
      return;
    }
    for (let offset = 0; ; offset += 500) {
      const { entries, total } = this.opts.journal.listJournal(env, { offset, limit: 500 });
      for (const entry of entries) yield { ...entry };
      if (offset + 500 >= total) break;
    }
  }

  public async listActiveOrders() {
    const session = this.session();
    if (this.isLocalSimActive() && this.opts.simStore !== undefined) {
      const openOrders = this.opts.simStore.listOpenOrders('LOCAL_SIM');
      return {
        env: session.env,
        venue: 'LOCAL_SIM' as const,
        orders: openOrders.map(o => ({
          id: o.venueOrderId ?? o.orderId,
          orderId: o.orderId,
          client_order_id: o.clientOrderId,
          symbol: o.underlying,
          qty: String(o.qty),
          filled_qty: String(o.filledQty),
          limit_price: formatMicrosToDecimal(o.limitNetDebitMicros),
          status: o.state.toLowerCase(),
          state: o.state,
          revision: o.revision,
          timeInForce: o.timeInForce,
          netDebitMicros: o.limitNetDebitMicros.toString(),
          submittedAtUtcMs: o.submittedAtUtcMs,
          legs: o.legs,
          cobTelemetry: this.opts.localSim?.getOrderCobTelemetry(o.orderId) ?? null,
        })),
      };
    }
    const ibkrAdapter = this.getActiveIbkrAdapter();
    if (ibkrAdapter !== undefined) {
      let openOrders;
      try {
        openOrders = await ibkrAdapter.listOpenOrders();
      } catch (err) {
        this.rethrowIbkrError(err);
      }
      this.checkSession(session);
      return {
        env: session.env,
        venue: ibkrAdapter.venue,
        orders: openOrders
          .filter(o => !terminal.has(o.state))
          .map(o => {
            const persisted = this.opts.simStore?.getOrder(o.orderId);
            return {
              id: o.venueOrderId ?? o.orderId,
              orderId: o.orderId,
              client_order_id: o.clientOrderId,
              symbol: persisted?.underlying ?? '',
              qty: String(o.qty),
              filled_qty: String(o.filledQty),
              limit_price: persisted === undefined ? null : formatMicrosToDecimal(persisted.limitNetDebitMicros),
              status: o.state.toLowerCase(),
              state: o.state,
              revision: o.revision,
              timeInForce: persisted?.timeInForce ?? 'DAY',
              submittedAtUtcMs: persisted?.submittedAtUtcMs ?? o.updatedAtUtcMs,
              legs: persisted?.legs ?? [],
              cobTelemetry: null,
            };
          }),
      };
    }
    const orders = await this.opts.broker.listOpenOrders(session.env);
    this.checkSession(session);
    return { env: session.env, orders: orders.map(order => {
      const id = requiredText(order['id']);
      const client = typeof order['client_order_id'] === 'string' ? order['client_order_id'] : undefined;
      return { ...order, orderId: this.findOrder(session.env, id, client)?.orderId ?? id };
    }) };
  }

  public async cancelActiveOrder(orderId: string): Promise<void> {
    if (this.isLocalSimActive() && this.opts.localSim !== undefined) {
      const busy = this.walkers.get(orderId)?.busy;
      const stop = this.walkerRegistry.get(orderId);
      this.walkerRegistry.delete(orderId);
      this.walkers.delete(orderId);
      stop?.();
      if (busy !== undefined) await busy;
      try {
        await this.opts.localSim.cancelOrder(orderId);
      } catch (err) {
        if (err instanceof Error && err.message === 'ORDER_NOT_FOUND') {
          throw new ExecutionError(404, 'ACTIVE_ORDER_NOT_FOUND');
        }
        throw new ExecutionError(409, err instanceof Error ? err.message : 'CANCEL_FAILED');
      }
      return;
    }
    const ibkrAdapter = this.getActiveIbkrAdapter();
    if (ibkrAdapter !== undefined) {
      const busy = this.walkers.get(orderId)?.busy;
      const stop = this.walkerRegistry.get(orderId);
      this.walkerRegistry.delete(orderId);
      this.walkers.delete(orderId);
      stop?.();
      if (busy !== undefined) await busy;
      let canceled;
      try {
        canceled = await ibkrAdapter.cancelOrder(orderId);
      } catch (err) {
        if (err instanceof IbkrAdapterError && err.code === 'ORDER_NOT_FOUND') {
          throw new ExecutionError(404, 'ACTIVE_ORDER_NOT_FOUND');
        }
        this.rethrowIbkrError(err);
      }
      this.opts.simStore?.syncExternalOrderSnapshot(orderId, {
        state: canceled.state,
        updatedAtUtcMs: canceled.updatedAtUtcMs,
      });
      void this.opts.shadowComparator?.mirrorCanceledOrder(orderId);
      return;
    }
    const env = this.env;
    const session = this.session();
    const busy = this.walkers.get(orderId)?.busy;
    const stop = this.walkerRegistry.get(orderId);
    this.walkerRegistry.delete(orderId);
    stop?.();
    if (busy !== undefined) await busy;
    this.checkSession(session);
    const row = this.opts.journal.getOrder(env, orderId);
    if (row !== undefined && terminal.has(row.status)) {
      if ([...this.successors.values()].some(pending => pending.orderId === orderId)) this.cancelRequested.add(orderId);
      return;
    }
    if (row !== undefined) this.cancelRequested.add(orderId);
    const alpacaId = row?.active_alpaca_order_id;
    if (typeof alpacaId !== 'string') {
      const orders = await this.opts.broker.listOpenOrders(env);
      this.checkSession(session);
      if (!orders.some(item => item['id'] === orderId)) throw new ExecutionError(404, 'ACTIVE_ORDER_NOT_FOUND');
    }
    await this.opts.broker.cancelOrder(env, typeof alpacaId === 'string' ? alpacaId : orderId);
  }

  private stopAll(registry: Map<string, () => void>): void {
    const stops = [...registry.values()];
    registry.clear();
    for (const stop of stops) {
      try { stop(); } catch { /* Continue stopping the remaining workers. */ }
    }
  }

  public triggerKillSwitch() {
    if (this.killTask !== undefined) return this.killTask;
    const env = this.env;
    this.kill = true;
    this.killVersion++;
    this.armed = false;
    this.stopUsTickSubscription(true);
    this.opts.sessionLifecycleDaemon?.stop();
    this.stopSimMatchLoop();
    this.stopShadowMatchLoop();
    this.stopAll(this.walkerRegistry);
    this.stopAll(this.watcherRegistry);
    this.publish(this.health());
    if (this.isLocalSimActive() && this.opts.localSim !== undefined) {
      const task = this.opts.localSim.cancelAllOpenOrders().then(canceled => ({
        env,
        venue: 'LOCAL_SIM' as const,
        results: canceled.map(item => ({
          id: item.orderId,
          status: 200,
          state: item.state,
        })) as unknown as readonly BrokerRecord[],
      })).finally(() => { this.killTask = undefined; });
      this.killTask = task;
      return task;
    }
    const ibkrAdapter = this.getActiveIbkrAdapter();
    if (ibkrAdapter !== undefined) {
      const task = (async () => {
        let open;
        try {
          open = await ibkrAdapter.listOpenOrders();
        } catch (err) {
          this.rethrowIbkrError(err);
        }
        const results: BrokerRecord[] = [];
        for (const item of open) {
          if (terminal.has(item.state)) continue;
          try {
            const canceled = await ibkrAdapter.cancelOrder(item.orderId);
            this.opts.simStore?.syncExternalOrderSnapshot(item.orderId, {
              state: canceled.state,
              updatedAtUtcMs: canceled.updatedAtUtcMs,
            });
            void this.opts.shadowComparator?.mirrorCanceledOrder(item.orderId);
            results.push({ id: item.orderId, status: 200, state: canceled.state });
          } catch (err) {
            results.push({
              id: item.orderId,
              status: err instanceof IbkrAdapterError ? err.httpStatus : 503,
              code: err instanceof IbkrAdapterError ? err.code : 'VENUE_UNAVAILABLE',
            });
          }
        }
        return { env, venue: ibkrAdapter.venue, results };
      })().finally(() => { this.killTask = undefined; });
      this.killTask = task;
      return task;
    }
    const inFlight = [...this.inFlight, ...this.walkerOperations()];
    const sweep = this.opts.broker.cancelAllOrders(env);
    const task = (inFlight.length === 0 ? sweep : Promise.allSettled([sweep, ...inFlight])
      .then(() => this.opts.broker.cancelAllOrders(env)))
      .then(results => {
        if (results.some(item => typeof item['status'] !== 'number' || item['status'] < 200 || item['status'] >= 300)) {
          throw new ExecutionError(502, 'ALPACA_KILL_SWITCH_INCOMPLETE');
        }
        return { env, results };
      }).finally(() => { this.killTask = undefined; });
    this.killTask = task;
    return task;
  }

  public reportWalkerTick(event: Omit<Extract<ExecWsEventDto, { type: 'walker_tick' }>, 'type' | 'occurredAtUtcMs'>): void {
    if (this.kill || !this.walkerRegistry.has(event.orderId)) return;
    const cobTelemetry: CobTelemetryDto | null | undefined =
      event.cobTelemetry !== undefined
        ? event.cobTelemetry
        : this.isLocalSimActive()
          ? (this.opts.localSim?.getOrderCobTelemetry(event.orderId) ?? null)
          : undefined;
    this.publish({
      ...event,
      ...(cobTelemetry !== undefined ? { cobTelemetry } : {}),
      type: 'walker_tick',
      occurredAtUtcMs: this.now(),
    });
  }

  public reportRuleTrigger(ruleId: string, branch: 'TP' | 'SL' | 'STRUCTURAL', preview: DryRunPreviewResponseDto | null): boolean {
    if (this.kill) return false;
    const rule = this.getRule(ruleId);
    const strategyId = requiredText(rule['strategy_id']);
    if (preview !== null && (preview.env !== this.env || preview.strategyId !== strategyId)) {
      throw new ExecutionError(409, 'RULE_PREVIEW_MISMATCH');
    }
    const timestamp = this.now();
    if (!this.opts.journal.claimRuleTriggerAtomic(this.env, ruleId, branch, timestamp)) return false;
    this.publish({ type: 'rule_triggered', env: this.env, occurredAtUtcMs: timestamp, ruleId, strategyId, branch, preview });
    return true;
  }

  private async actOnRule(rule: WatchedRule, branch: RuleBranch, canAct: () => boolean): Promise<void> {
    if (!canAct()) throw new ExecutionError(409, 'RULE_ACTION_PAUSED');
    const { env, rule_id: ruleId, strategy_id: strategyId } = rule;
    const emit = (preview: DryRunPreviewResponseDto | null) => {
      this.publish({ type: 'rule_triggered', env, occurredAtUtcMs: this.now(), ruleId, strategyId, branch, preview });
    };
    if (rule.mode === 'ALERT_ONLY') { emit(null); return; }

    const walkerConfig = rule.walker_config_json === null ? null : JSON.parse(rule.walker_config_json) as LimitWalkerConfigDto;
    if (rule.mode === 'AUTO_EXEC' && (rule.auto_exec_confirmed_at_utc_ms === null || walkerConfig?.enabled !== true)) {
      emit(null);
      throw new ExecutionError(400, 'AUTO_EXEC_REQUIRES_CONFIRMATION_AND_WALKER');
    }
    let preview: Preview;
    try { preview = await this.createCloseComboPreview(strategyId, { closePct: 100, priceMode: 'MID', walkerConfig }); }
    catch (error) { if (canAct()) emit(null); throw error; }
    if (!canAct()) throw new ExecutionError(409, 'RULE_ACTION_PAUSED');
    const token = preview.previewToken;
    if (!preview.isValid || token === null) {
      emit(null);
      throw new ExecutionError(409, 'RULE_CLOSE_PREVIEW_INVALID');
    }
    if (rule.mode === 'SEMI_AUTO') { emit(preview); return; }

    const pending = this.previews.get(token);
    if (pending?.walker === undefined) {
      emit(null);
      throw new ExecutionError(409, 'AUTO_EXEC_REQUIRES_WALKER');
    }
    pending.autoGuard = canAct;
    emit(null);
    await this.submitPreview({ previewToken: token, confirmEnv: env });
  }

  private async actOnRuleV2(
    rule: RuleRecordV2,
    branch: TriggeredRuleBranchV2,
    canAct: () => boolean,
  ): Promise<void> {
    if (!canAct()) throw new ExecutionError(409, 'RULE_ACTION_PAUSED');
    const env = this.env;
    const { ruleId, strategyId } = rule;
    const wsBranch: 'TP' | 'SL' | 'STRUCTURAL' = branch === 'TRAILING_TP' ? 'TP' : branch;
    const emit = (preview: DryRunPreviewResponseDto | null) => {
      this.publish({
        type: 'rule_triggered',
        env,
        occurredAtUtcMs: this.now(),
        ruleId,
        strategyId,
        branch: wsBranch,
        branchV2: branch,
        preview,
      });
    };
    if (rule.mode === 'ALERT_ONLY') {
      emit(null);
      return;
    }

    const walkerConfig = rule.walkerConfig;
    if (
      rule.mode === 'AUTO_EXEC' &&
      (rule.autoExecConfirmedAtUtcMs === null || walkerConfig?.enabled !== true)
    ) {
      emit(null);
      throw new ExecutionError(400, 'AUTO_EXEC_REQUIRES_CONFIRMATION_AND_WALKER');
    }

    let preview: PreviewV2;
    try {
      let trancheCloseReq: CloseRequest;
      if (rule.ruleQty !== null) {
        const stratOpenQty = this.opts.simStore?.getStrategy(strategyId)?.openQty;
        const resolvedOpenQty =
          stratOpenQty !== undefined && stratOpenQty > 0
            ? stratOpenQty
            : (await this.getCombo(this.session(), strategyId)).openQty;
        const clampedQty = Math.min(rule.ruleQty, Math.max(1, resolvedOpenQty));
        trancheCloseReq = {
          closeQty: clampedQty,
          priceMode: 'MID',
          walkerConfig,
          ...(rule.ocaGroupId !== null ? { ocaGroupId: rule.ocaGroupId } : {}),
        };
      } else {
        trancheCloseReq = {
          closePct: 100,
          priceMode: 'MID',
          walkerConfig,
          ...(rule.ocaGroupId !== null ? { ocaGroupId: rule.ocaGroupId } : {}),
        };
      }
      preview = await this.createCloseComboPreview(strategyId, trancheCloseReq);
    } catch (error) {
      if (canAct()) emit(null);
      throw error;
    }
    if (!canAct()) throw new ExecutionError(409, 'RULE_ACTION_PAUSED');
    const token = preview.previewToken;
    if (!preview.isValid || token === null) {
      emit(null);
      throw new ExecutionError(409, 'RULE_CLOSE_PREVIEW_INVALID');
    }
    if (rule.mode === 'SEMI_AUTO') {
      emit(preview);
      return;
    }

    const pending = this.previews.get(token);
    if (pending?.walker === undefined) {
      emit(null);
      throw new ExecutionError(409, 'AUTO_EXEC_REQUIRES_WALKER');
    }
    pending.autoGuard = canAct;
    emit(null);
    await this.submitPreview({ previewToken: token, confirmEnv: env });
  }

  public listRules() {
    if ((this.isLocalSimActive() || this.isIbkrActive()) && this.opts.simStore !== undefined) {
      const venue = this.activeVenue;
      return {
        env: this.env,
        venue,
        rules: this.opts.simStore.listRulesV2({ venue }).map((r) => serializeRuleV2(r, this.env)),
      };
    }
    return { env: this.env, venue: this.activeVenue, rules: this.opts.journal.listRules(this.env) };
  }

  public getRule(ruleId: string) {
    if ((this.isLocalSimActive() || this.isIbkrActive()) && this.opts.simStore !== undefined) {
      const rule = this.opts.simStore.getRuleV2(ruleId);
      if (rule === undefined || rule.venue !== this.activeVenue) throw new ExecutionError(404, 'RULE_NOT_FOUND');
      return serializeRuleV2(rule, this.env);
    }
    const rule = this.opts.journal.getRule(this.env, ruleId);
    if (rule === undefined) throw new ExecutionError(404, 'RULE_NOT_FOUND');
    return rule;
  }

  public async upsertRule(rule: SyntheticRuleInput, mode: 'create' | 'update') {
    if (this.isLocalSimActive()) {
      const inferredKind: RuleKindV2 =
        rule.structural !== null && rule.tpCloseDebitAbs === null && rule.slCloseDebitAbs === null
          ? 'SPOT_TRIGGER'
          : 'BRACKET';
      const inferredMode: RuleTriggerModeV2 =
        inferredKind === 'SPOT_TRIGGER' ? 'BAR_CLOSE' : 'COMBO_MARK';
      return this.upsertRuleV2(
        {
          env: rule.env,
          ruleId: rule.ruleId,
          strategyId: rule.strategyId,
          enabled: rule.enabled,
          mode: rule.mode,
          autoExecConfirmedAtUtcMs: rule.autoExecConfirmedAtUtcMs,
          ruleKind: inferredKind,
          triggerMode: inferredMode,
          tpCloseDebitAbs: rule.tpCloseDebitAbs,
          slCloseDebitAbs: rule.slCloseDebitAbs,
          debounceMs: rule.debounceSeconds * 1_000,
          hysteresisBps: 0,
          structural:
            rule.structural === null
              ? null
              : {
                  timeframe: rule.structural.timeframe,
                  anchor: rule.structural.anchor,
                  direction: rule.structural.direction,
                  level: rule.structural.level ?? null,
                },
          walkerConfig: rule.walkerConfig ?? null,
        },
        mode,
      );
    }
    const session = this.session();
    this.checkIntentEnv(session, rule.env);
    if (rule.mode === 'AUTO_EXEC') {
      if (rule.autoExecConfirmedAtUtcMs === null || rule.autoExecConfirmedAtUtcMs > this.now()) {
        throw new ExecutionError(400, 'AUTO_EXEC_REQUIRES_CONFIRMATION');
      }
      if (rule.walkerConfig?.enabled !== true) throw new ExecutionError(400, 'AUTO_EXEC_REQUIRES_WALKER');
    }
    if (this.opts.journal.getStrategy(session.env, rule.strategyId) === undefined) {
      const combo = await this.getCombo(session, rule.strategyId);
      this.saveCombo(session.env, combo, combo.label ?? null, combo.entryNetPriceSigned);
    }
    this.checkSession(session);
    const previous = this.opts.journal.getRule(session.env, rule.ruleId);
    if (mode === 'create' && previous !== undefined) throw new ExecutionError(409, 'RULE_ALREADY_EXISTS');
    if (mode === 'update' && previous === undefined) throw new ExecutionError(404, 'RULE_NOT_FOUND');
    if (previous?.['triggered_branch'] != null) throw new ExecutionError(409, 'RULE_ALREADY_TRIGGERED');
    const structural = rule.structural;
    if (structural === null) this.opts.journal.upsertRule(rule, this.now());
    else {
      const rawContext = this.opts.journal.getStrategy(session.env, rule.strategyId)?.['context_json'];
      const context = typeof rawContext === 'string' ? asRecord(JSON.parse(rawContext) as unknown) : undefined;
      const value = structural.level ?? (structural.anchor === 'SHORT_STRIKE'
        ? undefined : context?.[structuralAnchorKeys[structural.anchor]]);
      if (typeof value !== 'string' || toMoney(value, 400) <= 0n) {
        throw new ExecutionError(400, 'STRUCTURAL_LEVEL_UNAVAILABLE');
      }
      this.opts.journal.upsertRule({ ...rule, structural: { ...structural, level: value } }, this.now());
    }
    return this.getRule(rule.ruleId);
  }

  public upsertRuleV2(rule: V2RuleUpsertRequest, mode: 'create' | 'update') {
    if (!this.isLocalSimActive() || this.opts.simStore === undefined) {
      throw new ExecutionError(409, 'EXECUTION_VENUE_NOT_LOCAL_SIM');
    }
    const simStore = this.opts.simStore;
    const session = this.session();
    this.checkIntentEnv(session, rule.env);
    if (rule.mode === 'AUTO_EXEC') {
      if (rule.autoExecConfirmedAtUtcMs === null || rule.autoExecConfirmedAtUtcMs > this.now()) {
        throw new ExecutionError(400, 'AUTO_EXEC_REQUIRES_CONFIRMATION');
      }
      if (rule.walkerConfig?.enabled !== true) {
        throw new ExecutionError(400, 'AUTO_EXEC_REQUIRES_WALKER');
      }
    }

    const strat = simStore.getStrategy(rule.strategyId);
    if (strat === undefined || strat.venue !== 'LOCAL_SIM') {
      throw new ExecutionError(404, 'COMBO_NOT_FOUND');
    }
    const previous = simStore.getRuleV2(rule.ruleId);
    if (mode === 'create' && previous !== undefined) throw new ExecutionError(409, 'RULE_ALREADY_EXISTS');
    if (mode === 'update' && (previous === undefined || previous.venue !== 'LOCAL_SIM')) {
      throw new ExecutionError(404, 'RULE_NOT_FOUND');
    }
    if (previous?.triggeredBranch !== null && previous !== undefined) {
      throw new ExecutionError(409, 'RULE_ALREADY_TRIGGERED');
    }

    const ruleQty = rule.ruleQty ?? null;
    if (ruleQty !== null && (!Number.isSafeInteger(ruleQty) || ruleQty < 1)) {
      throw new ExecutionError(400, 'INVALID_RULE_QTY');
    }

    const tpCloseDebitMicros =
      rule.tpCloseNetDebit !== undefined && rule.tpCloseNetDebit !== null
        ? (() => {
            const parsed = parseDecimalToMicros(rule.tpCloseNetDebit);
            if (parsed === null) throw new ExecutionError(400, 'INVALID_DECIMAL');
            return parsed;
          })()
        : rule.tpCloseDebitAbs === undefined || rule.tpCloseDebitAbs === null
          ? null
          : toMoney(rule.tpCloseDebitAbs, 400);
    const slCloseDebitMicros =
      rule.slCloseNetDebit !== undefined && rule.slCloseNetDebit !== null
        ? (() => {
            const parsed = parseDecimalToMicros(rule.slCloseNetDebit);
            if (parsed === null) throw new ExecutionError(400, 'INVALID_DECIMAL');
            return parsed;
          })()
        : rule.slCloseDebitAbs === undefined || rule.slCloseDebitAbs === null
          ? null
          : toMoney(rule.slCloseDebitAbs, 400);

    let activationProfitMicros: Micros = 1n;
    let trailingOffsetMicros: Micros | null = null;
    let trailingPctBps: number | null = null;

    if (rule.ruleKind === 'TRAILING_TP') {
      if (rule.activationProfitUsd !== undefined && rule.activationProfitUsd !== null) {
        const parsedAct = parseDecimalToMicros(rule.activationProfitUsd);
        if (parsedAct === null || parsedAct < 0n) {
          throw new ExecutionError(400, 'INVALID_TRAILING_CONFIG', 'activationProfitUsd must be >= 0');
        }
        activationProfitMicros = parsedAct;
      }
      if (rule.trailingOffsetUsd !== undefined && rule.trailingOffsetUsd !== null) {
        const parsedOff = parseDecimalToMicros(rule.trailingOffsetUsd);
        if (parsedOff === null || parsedOff <= 0n) {
          throw new ExecutionError(400, 'INVALID_TRAILING_CONFIG', 'trailingOffsetUsd must be > 0');
        }
        trailingOffsetMicros = parsedOff;
      }
      trailingPctBps = rule.trailingPctBps ?? null;
      const validTrail = validateTrailingTpConfig({
        trailingOffsetMicros,
        trailingPctBps,
        activationProfitMicros,
      });
      if (!validTrail.ok) {
        throw new ExecutionError(400, 'INVALID_TRAILING_CONFIG', validTrail.reason);
      }
    }

    let structuralAnchor: string | null = null;
    let structuralDirection: SpotTriggerDirection | null = null;
    let structuralTimeframe: V2ClosedBarTimeframe | null = null;
    let structuralLevelMicros: Micros | null = null;

    if (rule.structural !== null) {
      structuralAnchor = rule.structural.anchor;
      structuralDirection = rule.structural.direction;
      structuralTimeframe = rule.structural.timeframe;
      if (rule.triggerMode === 'BAR_CLOSE' && structuralTimeframe === null) {
        throw new ExecutionError(400, 'INVALID_RULE_TIMEFRAME');
      }
      let resolvedLevelStr: string | null = rule.structural.level ?? null;
      if (resolvedLevelStr === null && rule.structural.anchor === 'SHORT_STRIKE') {
        const shortStrikes = strat.legs
          .filter((l) => l.side === 'sell')
          .map((l) => parseOccSymbol(l.symbol)?.strikeMicros)
          .filter((s): s is Micros => s !== undefined);
        if (shortStrikes.length === 1 && shortStrikes[0] !== undefined) {
          resolvedLevelStr = formatMicrosToDecimal(shortStrikes[0]);
        }
      }
      if (resolvedLevelStr === null && rule.structural.anchor !== 'SHORT_STRIKE') {
        const context = resolveLatestContextSnapshotForStrategy(simStore, rule.strategyId);
        const val = context?.[structuralAnchorKeys[rule.structural.anchor]];
        if (typeof val === 'string') resolvedLevelStr = val;
      }
      if (resolvedLevelStr === null) {
        throw new ExecutionError(400, 'STRUCTURAL_LEVEL_UNAVAILABLE');
      }
      const parsedLevel = parseDecimalToMicros(resolvedLevelStr);
      if (parsedLevel === null || parsedLevel <= 0n) {
        throw new ExecutionError(400, 'STRUCTURAL_LEVEL_UNAVAILABLE');
      }
      structuralLevelMicros = parsedLevel;
    } else if (rule.ruleKind === 'SPOT_TRIGGER') {
      throw new ExecutionError(400, 'STRUCTURAL_LEVEL_UNAVAILABLE');
    }

    const saved = simStore.upsertRuleV2({
      ruleId: rule.ruleId,
      venue: 'LOCAL_SIM',
      strategyId: rule.strategyId,
      ocaGroupId: rule.ocaGroupId ?? null,
      enabled: rule.enabled,
      mode: rule.mode,
      autoExecConfirmedAtUtcMs: rule.autoExecConfirmedAtUtcMs,
      ruleKind: rule.ruleKind,
      triggerMode: rule.triggerMode,
      ruleQty,
      tpCloseDebitMicros,
      slCloseDebitMicros,
      activationProfitMicros,
      trailingOffsetMicros,
      trailingPctBps,
      structuralAnchor,
      structuralDirection,
      structuralTimeframe,
      structuralLevelMicros,
      debounceMs: rule.debounceMs ?? (rule.ruleKind === 'SPOT_TRIGGER' ? 1_500 : 0),
      hysteresisBps: rule.hysteresisBps ?? 0,
      walkerConfig: rule.walkerConfig ?? null,
      legs: strat.legs,
      underlying: strat.underlying,
      nowUtcMs: this.now(),
    });
    this.v2Watcher?.clearRuleState(saved.ruleId);
    if (saved.status === 'ARMED' && saved.enabled) {
      this.opts.pinning?.pinOptionContracts(
        `RULE:${saved.ruleId}`,
        saved.legs.map((l) => l.symbol),
      );
    } else {
      this.opts.pinning?.unpinOptionContracts(`RULE:${saved.ruleId}`);
    }
    return serializeRuleV2(saved, this.env);
  }

  public deleteRule(ruleId: string, expectedEnv?: EnvMode): void {
    if ((this.isLocalSimActive() || this.isIbkrActive()) && this.opts.simStore !== undefined) {
      if (expectedEnv !== undefined && expectedEnv !== this.env) {
        throw new ExecutionError(409, 'EXECUTION_ENV_MISMATCH');
      }
      const existing = this.opts.simStore.getRuleV2(ruleId);
      if (existing === undefined || existing.venue !== this.activeVenue || !this.opts.simStore.deleteRuleV2(ruleId)) {
        throw new ExecutionError(404, 'RULE_NOT_FOUND');
      }
      this.v2Watcher?.clearRuleState(ruleId);
      this.opts.pinning?.unpinOptionContracts(`RULE:${ruleId}`);
      return;
    }
    if (expectedEnv !== undefined ? expectedEnv !== this.env
      : this.opts.journal.getRule(this.env === 'PAPER' ? 'LIVE' : 'PAPER', ruleId) !== undefined) {
      throw new ExecutionError(409, 'EXECUTION_ENV_MISMATCH');
    }
    if (!this.opts.journal.deleteRule(this.env, ruleId)) throw new ExecutionError(404, 'RULE_NOT_FOUND');
  }
  private collectSimJournalRows(simVenue: BrokerVenue) {
    const simStore = this.opts.simStore;
    if (simStore === undefined) return [];
    const { entries: allOrders } = simStore.listOrders(simVenue);
    const allFills = simStore.listFills(simVenue);
    const fillsByOrder = new Map<string, ReturnType<ExecStoreV2['listFillsByOrder']>[number][]>();
    for (const fill of allFills) {
      const list = fillsByOrder.get(fill.orderId);
      if (list !== undefined) list.push(fill);
      else fillsByOrder.set(fill.orderId, [fill]);
    }
    return allOrders.map(order => {
      const orderFills = fillsByOrder.get(order.orderId) ?? [];
      const latestFee = orderFills.reduce<FeeBreakdownMicros | null>((acc, f) =>
        acc === null ? f.fees : addFeeBreakdowns(acc, f.fees), null);

      const events = simStore.listOrderEvents(order.orderId);
      let midAtClick: bigint | null = null;
      let naturalAtClick: bigint | null = null;
      let contextJson: string | null = null;
      let walkerSteps = 0;

      for (const ev of events) {
        if (ev.payloadJson === null) continue;
        let parsed: BrokerRecord | undefined;
        try {
          const raw: unknown = JSON.parse(ev.payloadJson);
          parsed = asRecord(raw);
        } catch {
          parsed = undefined;
        }
        if (parsed === undefined) continue;
        if (ev.eventType === 'ORDER_CREATED') {
          midAtClick = parseMicrosMetadataField(parsed['midAtClickNetDebitMicros']);
          naturalAtClick = parseMicrosMetadataField(parsed['naturalAtClickNetDebitMicros']);
          if (parsed['contextSnapshot'] !== undefined && parsed['contextSnapshot'] !== null) {
            contextJson = JSON.stringify(parsed['contextSnapshot']);
          }
        } else if (ev.eventType === 'WALKER_STEP') {
          const stepVal = parsed['step'];
          if (typeof stepVal === 'number' && Number.isSafeInteger(stepVal) && stepVal > walkerSteps) {
            walkerSteps = stepVal;
          }
        }
      }

      const mult = this.opts.localSim?.describeContract(order.legs[0]?.symbol ?? '').multiplier ?? 100;
      let slippageMicros: bigint | null = null;
      let slippageVsMidUsd: string | null = null;
      let slippageVsMidBps: string | null = null;
      let scaledBpsNum: bigint | null = null;
      let scaledBpsDenom: bigint | null = null;

      if (order.filledQty > 0 && order.avgFillNetDebitMicros !== null && midAtClick !== null) {
        slippageMicros =
          (order.avgFillNetDebitMicros - midAtClick) * BigInt(mult) * BigInt(order.filledQty);
        slippageVsMidUsd = formatMicrosToDecimal(slippageMicros);
        if (midAtClick !== 0n) {
          const absMid = midAtClick < 0n ? -midAtClick : midAtClick;
          scaledBpsDenom = absMid * BigInt(mult) * BigInt(order.filledQty);
          scaledBpsNum = slippageMicros * 10_000_000_000n;
          slippageVsMidBps = formatMicrosToDecimal(roundQuotient(scaledBpsNum, scaledBpsDenom));
        }
      }

      return {
        slippageMicros,
        scaledBpsNum,
        scaledBpsDenom,
        walkerSteps,
        feeTotalMicros: order.totalFeeMicros,
        entry: {
          order_id: order.orderId,
          strategy_id: order.strategyId,
          env: this.env,
          venue: simVenue,
          action: order.action,
          status: order.state,
          qty: order.qty,
          filled_qty: order.filledQty,
          raw_legs_json: JSON.stringify(order.legs),
          context_json: contextJson,
          submitted_at_utc_ms: order.submittedAtUtcMs,
          updated_at_utc_ms: order.updatedAtUtcMs,
          mid_at_click_signed: midAtClick === null ? null : formatMicrosToDecimal(midAtClick),
          natural_at_click_signed: naturalAtClick === null ? null : formatMicrosToDecimal(naturalAtClick),
          avg_fill_price_signed: order.avgFillNetDebitMicros === null
            ? null : formatMicrosToDecimal(order.avgFillNetDebitMicros),
          slippage_vs_mid_usd: slippageVsMidUsd,
          slippage_vs_mid_bps: slippageVsMidBps,
          walker_steps: walkerSteps,
          netDebitMicros: order.avgFillNetDebitMicros?.toString() ?? order.limitNetDebitMicros.toString(),
          feesMicros: order.totalFeeMicros.toString(),
          feeBreakdown: latestFee === null ? null : serializeFeeBreakdown(latestFee),
        },
      };
    });
  }

  public getJournal(limit: number, offset: number, venueFilter?: BrokerVenue | 'ALL') {
    const summarizeSimRows = (
      rows: ReturnType<ExecutionService['collectSimJournalRows']>,
      venueLabel: BrokerVenue | 'ALL',
      extraAlpacaRows: ReturnType<JournalStore['listJournal']>['entries'] = [],
    ) => {
      type CombinedRow =
        | { readonly kind: 'SIM'; readonly item: (typeof rows)[number] }
        | { readonly kind: 'ALPACA'; readonly item: (typeof extraAlpacaRows)[number] };
      const combined: CombinedRow[] = [
        ...rows.map((item): CombinedRow => ({ kind: 'SIM', item })),
        ...extraAlpacaRows.map((item): CombinedRow => ({ kind: 'ALPACA', item })),
      ];
      combined.sort((a, b) => {
        const tsA = a.kind === 'SIM' ? a.item.entry.submitted_at_utc_ms : a.item.submitted_at_utc_ms;
        const tsB = b.kind === 'SIM' ? b.item.entry.submitted_at_utc_ms : b.item.submitted_at_utc_ms;
        if (tsB !== tsA) return tsB - tsA;
        const idA = a.kind === 'SIM' ? a.item.entry.order_id : a.item.order_id;
        const idB = b.kind === 'SIM' ? b.item.entry.order_id : b.item.order_id;
        return idB > idA ? 1 : idB < idA ? -1 : 0;
      });

      let ordersWithFills = 0;
      let totalSlippageMicros = 0n;
      let completedSlippageMicros = 0n;
      let bpsNumerator = 0n;
      let bpsDenominator = 1n;
      let bpsCount = 0;
      let completedBpsNumerator = 0n;
      let completedBpsDenominator = 1n;
      let completedBpsCount = 0;
      let completed = 0;
      let completedWithMid = 0;
      let atOrBetterCount = 0;
      let completedWalkerSteps = 0;
      let totalFeesMicros = 0n;

      const entries = combined.map(c => {
        if (c.kind === 'SIM') {
          const item = c.item;
          totalFeesMicros += item.feeTotalMicros;
          if (item.slippageMicros !== null) {
            ordersWithFills += 1;
            totalSlippageMicros += item.slippageMicros;
            if (item.scaledBpsNum !== null && item.scaledBpsDenom !== null) {
              [bpsNumerator, bpsDenominator] = addExactRatio(bpsNumerator, bpsDenominator, item.scaledBpsNum, item.scaledBpsDenom);
              bpsCount += 1;
            }
          } else if (item.entry.filled_qty > 0) {
            ordersWithFills += 1;
          }
          if (item.entry.status === 'FILLED') {
            completed += 1;
            completedWalkerSteps += item.walkerSteps;
            if (item.slippageMicros !== null) {
              completedSlippageMicros += item.slippageMicros;
              completedWithMid += 1;
              if (item.slippageMicros <= 0n) atOrBetterCount += 1;
              if (item.scaledBpsNum !== null && item.scaledBpsDenom !== null) {
                [completedBpsNumerator, completedBpsDenominator] = addExactRatio(
                  completedBpsNumerator,
                  completedBpsDenominator,
                  item.scaledBpsNum,
                  item.scaledBpsDenom,
                );
                completedBpsCount += 1;
              }
            }
          }
          return item.entry;
        }
        const al = c.item;
        const slMicros = al.slippage_vs_mid_usd === null ? null : parseDecimalToMicros(al.slippage_vs_mid_usd);
        const normSlMicros = slMicros === null ? null : -slMicros;
        const mid = parseDecimalToMicros(al.mid_at_click_signed);
        if (normSlMicros !== null) {
          ordersWithFills += 1;
          totalSlippageMicros += normSlMicros;
          if (mid !== null && mid !== 0n && al.filled_qty > 0) {
            const num = normSlMicros * 100_000_000n;
            const den = (mid < 0n ? -mid : mid) * BigInt(al.filled_qty);
            [bpsNumerator, bpsDenominator] = addExactRatio(bpsNumerator, bpsDenominator, num, den);
            bpsCount += 1;
          }
        }
        if (al.status === 'FILLED') {
          completed += 1;
          completedWalkerSteps += al.walker_steps;
          if (normSlMicros !== null) {
            completedSlippageMicros += normSlMicros;
            completedWithMid += 1;
            if (normSlMicros <= 0n) atOrBetterCount += 1;
            if (mid !== null && mid !== 0n && al.filled_qty > 0) {
              const num = normSlMicros * 100_000_000n;
              const den = (mid < 0n ? -mid : mid) * BigInt(al.filled_qty);
              [completedBpsNumerator, completedBpsDenominator] = addExactRatio(completedBpsNumerator, completedBpsDenominator, num, den);
              completedBpsCount += 1;
            }
          }
        }
        return {
          ...al,
          venue: 'ALPACA_PAPER' as const,
          feesMicros: null,
          feeBreakdown: null,
        };
      });

      return {
        env: this.env,
        venue: venueLabel,
        entries: entries.slice(offset, offset + limit),
        total: entries.length,
        metrics: {
          ordersWithFills,
          slippageTotalUsd: formatMicrosToDecimal(totalSlippageMicros),
          slippageMeanBps: bpsCount === 0
            ? null
            : formatMicrosToDecimal(roundQuotient(bpsNumerator, bpsDenominator * BigInt(bpsCount))),
          totalFilledOrders: completed,
          netSlippageVsMidUsd: formatMicrosToDecimal(completedSlippageMicros),
          meanSlippageBps: completedBpsCount === 0
            ? null
            : formatMicrosToDecimal(
                roundQuotient(completedBpsNumerator, completedBpsDenominator * BigInt(completedBpsCount)),
              ),
          avgWalkerSteps: completed === 0 ? null : completedWalkerSteps / completed,
          pctFilledAtOrBetterThanMid: completedWithMid === 0
            ? null
            : (atOrBetterCount * 100) / completedWithMid,
          totalFeesUsd: formatMicrosToDecimal(totalFeesMicros),
        },
      };
    };

    if (venueFilter === 'ALPACA_PAPER') {
      const alpaca = this.opts.journal.listJournal('PAPER', { limit, offset });
      return {
        env: this.env,
        venue: 'ALPACA_PAPER' as const,
        entries: alpaca.entries.map(e => ({ ...e, venue: 'ALPACA_PAPER' as const, feesMicros: null, feeBreakdown: null })),
        total: alpaca.total,
        metrics: { ...alpaca.metrics, totalFeesUsd: null },
      };
    }
    if (venueFilter === 'LOCAL_SIM' || venueFilter === 'IBKR_PAPER' || venueFilter === 'IBKR_LIVE') {
      return summarizeSimRows(this.collectSimJournalRows(venueFilter), venueFilter);
    }
    if (venueFilter === 'ALL') {
      const simRows = [
        ...this.collectSimJournalRows('LOCAL_SIM'),
        ...this.collectSimJournalRows('IBKR_PAPER'),
        ...this.collectSimJournalRows('IBKR_LIVE'),
      ];
      const alpacaRows: ReturnType<JournalStore['listJournal']>['entries'][number][] = [];
      for (let off = 0; ; off += 500) {
        const batch = this.opts.journal.listJournal('PAPER', { offset: off, limit: 500 });
        alpacaRows.push(...batch.entries);
        if (off + 500 >= batch.total) break;
      }
      return summarizeSimRows(simRows, 'ALL', alpacaRows);
    }

    if (this.isLocalSimActive() && this.opts.simStore !== undefined) {
      return summarizeSimRows(this.collectSimJournalRows('LOCAL_SIM'), 'LOCAL_SIM');
    }
    if (this.isIbkrActive() && this.opts.simStore !== undefined) {
      const venue = this.activeVenue as 'IBKR_PAPER' | 'IBKR_LIVE';
      return summarizeSimRows(this.collectSimJournalRows(venue), venue);
    }
    return { env: this.env, ...this.opts.journal.listJournal(this.env, { limit, offset }) };
  }
}

function firstFiniteNumber(...candidates: readonly (number | null | undefined)[]): number | null {
  for (const val of candidates) {
    if (typeof val === 'number' && Number.isFinite(val)) return val;
  }
  return null;
}

function firstPositiveNumber(...candidates: readonly (number | null | undefined)[]): number | null {
  for (const val of candidates) {
    if (typeof val === 'number' && Number.isFinite(val) && val > 0) return val;
  }
  return null;
}

function firstNonNegativeNumber(...candidates: readonly (number | null | undefined)[]): number | null {
  for (const val of candidates) {
    if (typeof val === 'number' && Number.isFinite(val) && val >= 0) return val;
  }
  return null;
}

function finiteOrNull(value: number): number | null {
  return Number.isFinite(value) ? value : null;
}

function etWallTimeToUtcMs(dateStr: string, hour: number, minute: number): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return null;
  const parts = dateStr.split('-');
  const y = Number(parts[0]);
  const m = Number(parts[1]);
  const d = Number(parts[2]);
  if (!Number.isSafeInteger(y) || !Number.isSafeInteger(m) || !Number.isSafeInteger(d)) return null;
  const targetMidnightUtc = Date.UTC(y, m - 1, d);
  const targetMinOfDay = hour * 60 + minute;
  let guess = Date.UTC(y, m - 1, d, hour + 4, minute, 0, 0);
  for (let i = 0; i < 3; i++) {
    const cur = getEtDateTimeParts(guess);
    const curParts = cur.tradeDateEt.split('-');
    const curMidnightUtc = Date.UTC(Number(curParts[0]), Number(curParts[1]) - 1, Number(curParts[2]));
    const dayDiff = Math.round((targetMidnightUtc - curMidnightUtc) / 86_400_000);
    const minDiff = targetMinOfDay - cur.minuteOfDay;
    if (dayDiff === 0 && minDiff === 0) break;
    guess += dayDiff * 86_400_000 + minDiff * 60_000;
  }
  return guess;
}

function resolveLatestContextSnapshotForStrategy(
  simStore: ExecStoreV2,
  strategyId: string,
): BrokerRecord | undefined {
  const { entries } = simStore.listOrders('LOCAL_SIM');
  for (const order of entries) {
    if (order.strategyId !== strategyId) continue;
    for (const ev of simStore.listOrderEvents(order.orderId)) {
      if (ev.eventType !== 'ORDER_CREATED' || ev.payloadJson === null) continue;
      try {
        const parsed = asRecord(JSON.parse(ev.payloadJson) as unknown);
        const ctx = asRecord(parsed?.['contextSnapshot']);
        if (ctx !== undefined) return ctx;
      } catch {
        continue;
      }
    }
  }
  return undefined;
}

function serializeRuleV2(rule: RuleRecordV2, env: EnvMode) {
  return {
    env,
    venue: rule.venue,
    ruleId: rule.ruleId,
    strategyId: rule.strategyId,
    ocaGroupId: rule.ocaGroupId,
    enabled: rule.enabled,
    mode: rule.mode,
    ruleKind: rule.ruleKind,
    triggerMode: rule.triggerMode,
    ruleQty: rule.ruleQty,
    status: rule.status,
    tpCloseNetDebit:
      rule.tpCloseDebitMicros === null ? null : formatMicrosToDecimal(rule.tpCloseDebitMicros),
    slCloseNetDebit:
      rule.slCloseDebitMicros === null ? null : formatMicrosToDecimal(rule.slCloseDebitMicros),
    highWaterMarkUsd:
      rule.highWaterMarkMicros === null ? null : formatMicrosToDecimal(rule.highWaterMarkMicros),
    highWaterMarkMicros:
      rule.highWaterMarkMicros === null ? null : rule.highWaterMarkMicros.toString(),
    activationProfitUsd: formatMicrosToDecimal(rule.activationProfitMicros),
    activationProfitMicros: rule.activationProfitMicros.toString(),
    trailingArmed: rule.trailingArmed,
    trailingOffsetUsd:
      rule.trailingOffsetMicros === null ? null : formatMicrosToDecimal(rule.trailingOffsetMicros),
    trailingOffsetMicros:
      rule.trailingOffsetMicros === null ? null : rule.trailingOffsetMicros.toString(),
    trailingPctBps: rule.trailingPctBps,
    debounceMs: rule.debounceMs,
    hysteresisBps: rule.hysteresisBps,
    revision: rule.revision,
    rule_id: rule.ruleId,
    strategy_id: rule.strategyId,
    oca_group_id: rule.ocaGroupId,
    rule_qty: rule.ruleQty,
    auto_exec_confirmed_at_utc_ms: rule.autoExecConfirmedAtUtcMs,
    tp_close_debit_abs:
      rule.tpCloseDebitMicros === null ? null : formatMicrosToDecimal(rule.tpCloseDebitMicros),
    sl_close_debit_abs:
      rule.slCloseDebitMicros === null ? null : formatMicrosToDecimal(rule.slCloseDebitMicros),
    debounce_seconds: Math.round(rule.debounceMs / 1_000),
    structural_anchor: rule.structuralAnchor,
    structural_direction: rule.structuralDirection,
    structural_timeframe: rule.structuralTimeframe,
    structural_level:
      rule.structuralLevelMicros === null ? null : formatMicrosToDecimal(rule.structuralLevelMicros),
    last_evaluated_bar_open_sec: rule.lastEvaluatedBarOpenSec,
    walker_config_json: rule.walkerConfig === null ? null : JSON.stringify(rule.walkerConfig),
    triggered_branch: rule.triggeredBranch,
    triggered_at_utc_ms: rule.triggeredAtUtcMs,
    last_notice_code: rule.lastNoticeCode,
    last_notice_at_utc_ms: rule.lastNoticeAtUtcMs,
    created_at_utc_ms: rule.createdAtUtcMs,
    updated_at_utc_ms: rule.updatedAtUtcMs,
  };
}

function addFeeBreakdowns(a: FeeBreakdownMicros, b: FeeBreakdownMicros): FeeBreakdownMicros {
  return {
    commissionBaseMicros: a.commissionBaseMicros + b.commissionBaseMicros,
    exchangeFeeMicros: a.exchangeFeeMicros + b.exchangeFeeMicros,
    occFeeMicros: a.occFeeMicros + b.occFeeMicros,
    orfFeeMicros: a.orfFeeMicros + b.orfFeeMicros,
    catFeeMicros: a.catFeeMicros + b.catFeeMicros,
    tafFeeMicros: a.tafFeeMicros + b.tafFeeMicros,
    sec31FeeMicros: a.sec31FeeMicros + b.sec31FeeMicros,
    regulatoryFeeMicros: a.regulatoryFeeMicros + b.regulatoryFeeMicros,
    totalFeeMicros: a.totalFeeMicros + b.totalFeeMicros,
  };
}

function serializeFeeBreakdown(f: FeeBreakdownMicros) {
  return {
    commissionBaseUsd: formatMicrosToDecimal(f.commissionBaseMicros),
    exchangeFeeUsd: formatMicrosToDecimal(f.exchangeFeeMicros),
    occFeeUsd: formatMicrosToDecimal(f.occFeeMicros),
    orfFeeUsd: formatMicrosToDecimal(f.orfFeeMicros),
    catFeeUsd: formatMicrosToDecimal(f.catFeeMicros),
    tafFeeUsd: formatMicrosToDecimal(f.tafFeeMicros),
    sec31FeeUsd: formatMicrosToDecimal(f.sec31FeeMicros),
    regulatoryFeeUsd: formatMicrosToDecimal(f.regulatoryFeeMicros),
    totalFeeUsd: formatMicrosToDecimal(f.totalFeeMicros),
    commissionBaseMicros: f.commissionBaseMicros.toString(),
    totalFeeMicros: f.totalFeeMicros.toString(),
  };
}

function serializeSimConfig(cfg: LocalSimConfig) {
  return {
    initialCashUsd: formatMicrosToDecimal(cfg.initialCashMicros),
    initialCashMicros: cfg.initialCashMicros.toString(),
    matchingPolicy: cfg.matchingPolicy,
    exchangeProfile: cfg.exchangeProfile,
    latencyMs: cfg.latencyMs,
    seed: cfg.seed,
    allowLeaps: cfg.allowLeaps,
    enforceLegacyPdtUnder25k: cfg.enforceLegacyPdtUnder25k,
    simulateIbkrAutoLiquidation: cfg.simulateIbkrAutoLiquidation,
    allowOpeningWindowForTest: cfg.allowOpeningWindowForTest,
    autoEvaluateOnSubmit: cfg.autoEvaluateOnSubmit,
    maxQuoteAgeMs: cfg.maxQuoteAgeMs,
    equityInitialMarginRateBps: cfg.equityInitialMarginRateBps,
  };
}

export interface DefaultExecutionRuntimePort {
  readonly getSnapshot: OpraQuoteProvider['getSnapshot'];
  readonly getBars: MarketRuntime['getBars'];
  getOratsClient?(): OratsHybridClient | null;
  subscribeUsQuoteTicks?(
    listener: (quote: { readonly symbol: string; readonly price: number; readonly asOfUtcSec: number | null }) => void,
  ): () => void;
  getLiveOptionQuoteSnapshot?(symbol: string): LiveOptionQuoteSnapshot | undefined;
  getLiveUsQuotes?(): ReturnType<MarketRuntime['getLiveUsQuotes']>;
  getOptionsUnifiedSnapshotFetcher?(): LivePricingRuntimePort['fetchOptionsUnifiedSnapshot'];
  pinOptionContracts?(ownerKey: string, contracts: readonly string[]): OptionPinMutationResult;
  unpinOptionContracts?(ownerKey: string, contracts?: readonly string[]): OptionPinMutationResult;
  getPinnedOptionContractsSnapshot?(): PinnedOptionContractsSnapshot;
}

export function createDefaultExecutionService(env: NodeJS.ProcessEnv,
  runtime: DefaultExecutionRuntimePort): ExecutionService {
  const config = loadAlpacaConfig(env);
  const alpacaPaperReady = Boolean(env['ALPACA_PAPER_KEY_ID']?.trim()) && Boolean(env['ALPACA_PAPER_SECRET_KEY']?.trim());
  const requestedVenue = env['EXEC_DEFAULT_VENUE']?.trim().toUpperCase();
  const defaultVenue: BrokerVenue =
    requestedVenue === 'ALPACA_PAPER' && alpacaPaperReady ? 'ALPACA_PAPER' : 'LOCAL_SIM';

  const tokenEnvName = TRADIER_LIVE_TOKEN_ENV_NAMES.find(name => Boolean(env[name]?.trim())) ?? null;
  const accessToken = tokenEnvName === null ? null : env[tokenEnvName]?.trim() ?? null;
  const sandbox = env['TRADIER_ENV']?.trim().toLowerCase() === 'sandbox'
    || env['TRADIER_USE_SANDBOX']?.trim().toLowerCase() === 'true';
  const provider = createMarketRuntimeOpraQuoteProvider(runtime, { config: {
    configured: accessToken !== null && !sandbox, accessToken, tokenEnvName, apiEnv: sandbox ? 'sandbox' : 'prod',
    wsBaseUrl: TRADIER_WS_BASE, restBaseUrl: TRADIER_PROD_REST_BASE, tokenIsGeneric: false, sandboxFallbackAllowed: false,
  } });

  const simStore = new ExecStoreV2(resolveExecV2SqlitePath(env));
  const fetcher: LivePricingRuntimePort['fetchOptionsUnifiedSnapshot'] =
    runtime.getOptionsUnifiedSnapshotFetcher?.()
    ?? (() => Promise.resolve({ stocks: [], options: [] }));
  const livePricingPort: LivePricingRuntimePort = {
    getLiveOptionQuoteSnapshot: symbol => runtime.getLiveOptionQuoteSnapshot?.(symbol),
    getLiveUnderlyingQuote: symbol => {
      const target = symbol.trim().toUpperCase();
      const hit = runtime.getLiveUsQuotes?.().find(q => q.symbol.trim().toUpperCase() === target);
      if (hit === undefined || !Number.isFinite(hit.price) || hit.price <= 0) return undefined;
      return {
        symbol: hit.symbol,
        price: hit.price,
        asOfUtcMs: hit.asOfUtcSec === null ? null : hit.asOfUtcSec * 1_000,
      };
    },
    fetchOptionsUnifiedSnapshot: fetcher,
    nowWallMs: () => Date.now(),
    hrtimeNs: () => process.hrtime.bigint(),
  };
  const livePricing = new LivePricingService(livePricingPort);
  const pinOptionFn = runtime.pinOptionContracts?.bind(runtime);
  const unpinOptionFn = runtime.unpinOptionContracts?.bind(runtime);
  const snapFn = runtime.getPinnedOptionContractsSnapshot?.bind(runtime);
  const pinning = pinOptionFn !== undefined && unpinOptionFn !== undefined
    ? {
        pinOptionContracts: pinOptionFn,
        unpinOptionContracts: unpinOptionFn,
        ...(snapFn !== undefined ? { getPinnedOptionContractsSnapshot: snapFn } : {}),
      }
    : undefined;
  const localSim = new LocalSimBroker({
    store: simStore,
    pricing: livePricing,
    ...(pinning !== undefined ? { pinning } : {}),
    env,
  });
  const expirationDaemon = new ExpirationRiskDaemon({
    broker: localSim,
    store: simStore,
    pricing: livePricing,
  });
  const sessionLifecycleDaemon = new SessionLifecycleDaemon({
    store: simStore,
    broker: localSim,
    ...(pinning !== undefined ? { pinning } : {}),
  });

  const isVitest = env['VITEST'] === 'true';
  const explicitIbkrUrl = env['IBKR_BRIDGE_URL']?.trim();
  const explicitEnableIbkr = env['EXEC_ENABLE_IBKR']?.trim().toLowerCase() === 'true';
  const enableIbkr = !isVitest || Boolean(explicitIbkrUrl) || explicitEnableIbkr;
  const ibkrToken = env['IBKR_BRIDGE_TOKEN']?.trim() || null;
  const ibkrPaper = enableIbkr
    ? new IbkrBrokerAdapter({
        venue: 'IBKR_PAPER',
        baseUrl: explicitIbkrUrl || 'http://127.0.0.1:8789',
        bridgeToken: ibkrToken,
      })
    : undefined;
  const ibkrLive =
    enableIbkr && config.allowLiveEnv
      ? new IbkrBrokerAdapter({
          venue: 'IBKR_LIVE',
          baseUrl: env['IBKR_LIVE_BRIDGE_URL']?.trim() || explicitIbkrUrl || 'http://127.0.0.1:8789',
          bridgeToken: ibkrToken,
        })
      : undefined;
  const shadowComparator = enableIbkr
    ? new ShadowComparator({
        store: simStore,
        pricing: livePricing,
      })
    : undefined;

  return new ExecutionService({
    config,
    pricing: new AlpacaPricingService(provider),
    broker: new AlpacaBrokerClient(config),
    journal: new JournalStore(config.sqlitePath),
    closeJournal: true,
    defaultVenue,
    localSim,
    simStore,
    livePricing,
    expirationDaemon,
    sessionLifecycleDaemon,
    oratsClient: runtime.getOratsClient?.() ?? null,
    ...(runtime.subscribeUsQuoteTicks === undefined
      ? {}
      : { subscribeUsQuoteTicks: runtime.subscribeUsQuoteTicks.bind(runtime) }),
    ...(pinning === undefined ? {} : { pinning }),
    closeSimStore: true,
    ...(ibkrPaper === undefined ? {} : { ibkrPaper }),
    ...(ibkrLive === undefined ? {} : { ibkrLive }),
    ...(shadowComparator === undefined
      ? {}
      : { shadowComparator, closeShadowComparator: true }),
    closedBars: async (underlying, timeframe) => {
      const response = await runtime.getBars(underlying, timeframe,
        { rthOnly: true, includeOverlays: false, visibleBars: 2, fullHistory: false });
      return { bars: response.bars, asOfUtcSec: response.asOfUtcSec };
    },
    v2ClosedBars: async (underlying, timeframe) => {
      const response = await runtime.getBars(underlying, timeframe,
        { rthOnly: true, includeOverlays: false, visibleBars: 2, fullHistory: false });
      return { bars: response.bars, asOfUtcSec: response.asOfUtcSec };
    },
  });
}
