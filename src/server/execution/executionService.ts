import { createHash, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import {
  computeCloseComboQty, computeComboCloseValuation, evaluateDefinedRisk, formatMicrosToDecimal,
  groupOptionPositions, parseDecimalToMicros, parseOccSymbol, roundToTickMicros, serializeAlpacaMlegOrder,
} from '../../core/execution/index.js';
import type {
  AlpacaMlegOrder, BrokerPositionInput, ComboPositionViewDto, DryRunPreviewResponseDto, EnvMode, ExecWsEventDto,
  LedgerComboInput, LegIntentInput, LimitWalkerConfigDto, OrderIntentRequestDto,
} from '../../core/execution/index.js';
import type { AlpacaStreamEvent, BrokerRecord } from './alpacaBrokerClient.js';
import { AlpacaBrokerClient, AlpacaHttpError } from './alpacaBrokerClient.js';
import type { AlpacaConfig } from './alpacaConfig.js';
import { loadAlpacaConfig, requireAlpacaProfile } from './alpacaConfig.js';
import { AlpacaPricingService, createMarketRuntimeOpraQuoteProvider } from './alpacaPricingService.js';
import type { OpraQuoteProvider } from './alpacaPricingService.js';
import { JournalStore } from './journalStore.js';
import type { RuleBranch, SyntheticRuleInput, WatchedRule } from './journalStore.js';
import { SyntheticWatcher } from './syntheticWatcher.js';
import type { ClosedBarProvider, RuleNoticeCode } from './syntheticWatcher.js';
import type { MarketRuntime } from '../marketRuntime.js';
import { LimitWalker, prepareWalker } from './limitWalker.js';
import type { WalkerClock, WalkerPlan } from './limitWalker.js';
import { TRADIER_LIVE_TOKEN_ENV_NAMES, TRADIER_PROD_REST_BASE, TRADIER_WS_BASE } from '../tradierAdapter.js';

export class ExecutionError extends Error {
  public constructor(public readonly status: number, public readonly code: string) { super(code); }
}

type Broker = Pick<AlpacaBrokerClient, 'getAccount' | 'listPositions' | 'listOpenOrders' | 'getOrderByClientOrderId'
  | 'submitMlegOrder' | 'replaceOrder' | 'cancelOrder' | 'cancelAllOrders' | 'subscribeTradeUpdates'>;
type Pricing = Pick<AlpacaPricingService, 'priceCombo'>;
type PriceResult = Awaited<ReturnType<Pricing['priceCombo']>>;
type Health = Extract<ExecWsEventDto, { type: 'system_health' }>;
type ExecutionEvent = ExecWsEventDto | (Health & {
  readonly ruleNotice: { readonly ruleId: string; readonly strategyId: string; readonly code: RuleNoticeCode };
});
type Session = { readonly env: EnvMode; readonly epoch: number };
type Preview = DryRunPreviewResponseDto & { readonly signedAlpacaLimit: string | null };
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
  readonly session: Session; readonly intent: OrderIntentRequestDto; readonly expires: number;
  readonly intentSha256: string; readonly orderId: string; readonly order: AlpacaMlegOrder;
  readonly strategyId: string; readonly mid: string; readonly natural: string;
  sent: boolean; rejected?: boolean; pending?: Promise<SubmitResult>; result?: SubmitResult; idempotencyKey?: string;
  readonly earlyUpdates: BrokerUpdate[];
  readonly walker?: WalkerPlan;
  autoGuard?: () => boolean;
};
type CloseRequest = {
  readonly closePct: 50 | 100; readonly priceMode: 'MID' | 'NATURAL';
  readonly limitPriceOverrideAbs?: string; readonly walkerConfig?: LimitWalkerConfigDto | null;
};

export interface ExecutionServiceOptions {
  readonly config: AlpacaConfig;
  readonly broker: Broker;
  readonly pricing: Pricing;
  readonly journal: JournalStore;
  readonly nowMs?: () => number;
  readonly scheduleWalker?: WalkerClock['schedule'];
  readonly walkerTickMicros?: bigint;
  readonly closedBars?: ClosedBarProvider;
  readonly watcherIntervalMs?: number;
  readonly closeJournal?: boolean;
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
  private epoch = 0;
  private armed = false;
  private synchronized = false;
  private kill = false;
  private killVersion = 0;
  private stopUpdates: (() => void) | undefined;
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
  private killTask: Promise<{ readonly env: EnvMode; readonly results: readonly BrokerRecord[] }> | undefined;
  public readonly walkerRegistry = new Map<string, () => void>();
  public readonly watcherRegistry = new Map<string, () => void>();

  public constructor(private readonly opts: ExecutionServiceOptions) { this.now = opts.nowMs ?? Date.now; }

  public get sessionEnv(): EnvMode { return this.env; }
  public get liveSessionArmed(): boolean { return this.armed; }

  public health(): Health {
    return { type: 'system_health', env: this.env, occurredAtUtcMs: this.now(), isSynchronized: this.synchronized,
      isLiveArmed: this.armed, isKillSwitchActive: this.kill };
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

  public start(): void {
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

  public tickSyntheticWatcher(nowUtcMs: number): Promise<void> {
    return this.watcher?.tickOnce(nowUtcMs) ?? Promise.resolve();
  }

  public get syntheticWatcherStatus() { return this.watcher?.status; }

  public async close(): Promise<void> {
    this.kill = true;
    this.killVersion++;
    this.epoch++;
    this.stopUpdates?.();
    this.stopUpdates = undefined;
    this.listeners.clear();
    const walkerOperations = this.walkerOperations();
    const watcherOperation = this.watcher?.inFlight;
    this.stopAll(this.walkerRegistry);
    this.stopAll(this.watcherRegistry);
    await Promise.allSettled([...this.inFlight, ...walkerOperations,
      ...(watcherOperation === undefined ? [] : [watcherOperation]), ...(this.killTask === undefined ? [] : [this.killTask])]);
    if (this.opts.closeJournal) this.opts.journal.close();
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
    this.env = env;
    this.armed = env === 'LIVE';
    this.kill = false;
    this.synchronized = false;
    this.orderIndex.clear();
    this.successors.clear();
    this.cancelRequested.clear();
    this.unwantedChildren.clear();
    this.start();
    const result = this.health();
    this.publish(result);
    return result;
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

  private async getCombos(session: Session, raw: readonly BrokerRecord[], quotes: boolean) {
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
    const grouped = await this.getCombos(session, await this.opts.broker.listPositions(session.env), true);
    for (const combo of grouped.combos) this.publish({ type: 'combo_pnl_tick', env: session.env, occurredAtUtcMs: this.now(), combo });
    return grouped;
  }

  public async getAccountSummary() {
    const session = this.session();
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
    return { env: session.env, equity: formatMicrosToDecimal(equity), buyingPower: formatMicrosToDecimal(bp),
      openDefinedRiskUsd: total === null ? null : formatMicrosToDecimal(total),
      openDefinedRiskPct: total === null || equity <= 0n ? null : Number(roundQuotient(total * 100_000_000n, equity)) / 1e6,
      wsConnected: this.synchronized };
  }

  private async getCombo(session: Session, strategyId: string): Promise<ComboPositionViewDto> {
    const positions = await this.opts.broker.listPositions(session.env);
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

  public async createDryRunPreview(raw: OrderIntentRequestDto): Promise<Preview> {
    const session = this.session();
    const intent = cloneIntent(raw);
    this.checkIntentEnv(session, intent.env);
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
      this.previews.set(previewToken, { session, intent, order, expires: expiresAtUtcMs, intentSha256: sha(intent),
        orderId, strategyId, mid: formatMicrosToDecimal(-quote.pricing.midSigned),
        natural: formatMicrosToDecimal(-quote.pricing.naturalSigned), sent: false, earlyUpdates: [], ...(walker === undefined ? {} : { walker }) });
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

  public async createCloseComboPreview(strategyId: string, req: CloseRequest): Promise<Preview> {
    const session = this.session();
    const [positions, account] = await Promise.all([this.opts.broker.listPositions(session.env), this.opts.broker.getAccount(session.env)]);
    const { combos } = await this.getCombos(session, positions, false);
    const combo = combos.find(item => item.strategyId === strategyId);
    if (combo === undefined) throw new ExecutionError(404, 'COMBO_NOT_FOUND');
    const qty = computeCloseComboQty(combo.openQty, req.closePct);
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
    const orders = await this.opts.broker.listOpenOrders(session.env);
    this.checkSession(session);
    return { env: session.env, orders: orders.map(order => {
      const id = requiredText(order['id']);
      const client = typeof order['client_order_id'] === 'string' ? order['client_order_id'] : undefined;
      return { ...order, orderId: this.findOrder(session.env, id, client)?.orderId ?? id };
    }) };
  }

  public async cancelActiveOrder(orderId: string): Promise<void> {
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
    this.stopAll(this.walkerRegistry);
    this.stopAll(this.watcherRegistry);
    this.publish(this.health());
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
    this.publish({ ...event, type: 'walker_tick', occurredAtUtcMs: this.now() });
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

  public listRules() { return { env: this.env, rules: this.opts.journal.listRules(this.env) }; }
  public getRule(ruleId: string) {
    const rule = this.opts.journal.getRule(this.env, ruleId);
    if (rule === undefined) throw new ExecutionError(404, 'RULE_NOT_FOUND');
    return rule;
  }
  public async upsertRule(rule: SyntheticRuleInput, mode: 'create' | 'update') {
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
  public deleteRule(ruleId: string, expectedEnv?: EnvMode): void {
    if (expectedEnv !== undefined ? expectedEnv !== this.env
      : this.opts.journal.getRule(this.env === 'PAPER' ? 'LIVE' : 'PAPER', ruleId) !== undefined) {
      throw new ExecutionError(409, 'EXECUTION_ENV_MISMATCH');
    }
    if (!this.opts.journal.deleteRule(this.env, ruleId)) throw new ExecutionError(404, 'RULE_NOT_FOUND');
  }
  public getJournal(limit: number, offset: number) {
    return { env: this.env, ...this.opts.journal.listJournal(this.env, { limit, offset }) };
  }
}

export function createDefaultExecutionService(env: NodeJS.ProcessEnv,
  runtime: Pick<OpraQuoteProvider, 'getSnapshot'> & Pick<MarketRuntime, 'getBars'>): ExecutionService | undefined {
  if (![env['ALPACA_PAPER_KEY_ID'], env['ALPACA_LIVE_KEY_ID']].some(value => value?.trim())) return undefined;
  const config = loadAlpacaConfig(env);
  const tokenEnvName = TRADIER_LIVE_TOKEN_ENV_NAMES.find(name => Boolean(env[name]?.trim())) ?? null;
  const accessToken = tokenEnvName === null ? null : env[tokenEnvName]?.trim() ?? null;
  const sandbox = env['TRADIER_ENV']?.trim().toLowerCase() === 'sandbox'
    || env['TRADIER_USE_SANDBOX']?.trim().toLowerCase() === 'true';
  const provider = createMarketRuntimeOpraQuoteProvider(runtime, { config: {
    configured: accessToken !== null && !sandbox, accessToken, tokenEnvName, apiEnv: sandbox ? 'sandbox' : 'prod',
    wsBaseUrl: TRADIER_WS_BASE, restBaseUrl: TRADIER_PROD_REST_BASE, tokenIsGeneric: false, sandboxFallbackAllowed: false,
  } });
  return new ExecutionService({ config, pricing: new AlpacaPricingService(provider),
    broker: new AlpacaBrokerClient(config), journal: new JournalStore(config.sqlitePath), closeJournal: true,
    closedBars: async (underlying, timeframe) => {
      const response = await runtime.getBars(underlying, timeframe,
        { rthOnly: true, includeOverlays: false, visibleBars: 2, fullHistory: false });
      return { bars: response.bars, asOfUtcSec: response.asOfUtcSec };
    } });
}
