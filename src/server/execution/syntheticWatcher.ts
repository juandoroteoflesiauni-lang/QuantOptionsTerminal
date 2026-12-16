import { parseDecimalToMicros } from '../../core/execution/index.js';
import type { ComboPositionViewDto, EnvMode } from '../../core/execution/index.js';
import {
  evaluateSpotTriggerStep,
  evaluateTrailingTpStep,
} from '../../core/execution/advancedRules.js';
import type { BrokerVenue, Micros } from '../../core/execution/brokerContract.js';
import type { OptionPinMutationResult } from '../../core/optionSubscriptionPlanner.js';
import { getUsEquitySessionPhase } from '../../core/sessions.js';
import { usHistoricalSession } from '../../core/usHistorical.js';
import type {
  ExecStoreV2,
  RuleRecordV2,
  TriggeredRuleBranchV2,
} from './execStoreV2.js';
import type { JournalStore, RuleBranch, WatchedRule } from './journalStore.js';

type Timeframe = NonNullable<WatchedRule['structural_timeframe']>;
type Candle = { readonly time: number; readonly close: number };
interface ClosedBarSnapshot {
  readonly bars: readonly Candle[];
  readonly asOfUtcSec: number;
}

export type ClosedBarProvider = (underlying: string, timeframe: Timeframe) => Promise<ClosedBarSnapshot>;
export type RuleNoticeCode = 'AUTO_DISABLED_NO_OPEN_POSITION' | 'QUOTE_UNAVAILABLE' | 'STRUCTURAL_LEVEL_UNAVAILABLE'
  | 'CLOSED_BARS_UNAVAILABLE' | 'RULE_ACTION_FAILED' | 'OPEN_POSITION_ATTRIBUTION_UNCERTAIN';
type State = 'WAITING_FOR_BROKER' | 'PAUSED_OFF_HOURS' | 'MONITORING' | 'STOPPED';
type Streak = { readonly branch: 'TP' | 'SL'; readonly since: number; readonly last: number; readonly revision: string | null };

type QuoteObservation = { readonly debit: string | null; readonly at: number };

interface WatcherOptions {
  readonly env: EnvMode;
  readonly journal: JournalStore;
  readonly now: () => number;
  readonly isReady: () => boolean;
  readonly positions: (rules: readonly WatchedRule[]) => Promise<{
    readonly combos: readonly ComboPositionViewDto[];
    readonly unresolved: ReadonlySet<string>;
  }>;
  readonly quote: (combo: ComboPositionViewDto) => Promise<string | null>;
  readonly bars?: ClosedBarProvider;
  readonly trigger: (rule: WatchedRule, branch: RuleBranch, canAct: () => boolean) => Promise<void>;
  readonly notice: (rule: WatchedRule, code: RuleNoticeCode) => void;
  readonly intervalMs?: number;
}

const barSeconds = { '5m': 300, '15m': 900, '1h': 3600 } as const;

function watcherSession(nowMs: number): string | null {
  const now = Math.floor(nowMs / 1000);
  if (!Number.isSafeInteger(now)) return null;
  try {
    if (getUsEquitySessionPhase(now) !== 'RTH') return null;
    const session = usHistoricalSession(now);
    return session !== null && now >= session.open && now < session.close ? session.dateKey : null;
  } catch { return null; }
}

function latestClosedBar(bars: readonly Candle[], timeframe: Timeframe, nowSec: number): Candle | undefined {
  let latest: Candle | undefined;
  for (const bar of bars) {
    if (!Number.isSafeInteger(bar.time) || bar.time > nowSec || (latest !== undefined && bar.time <= latest.time)) continue;
    const session = usHistoricalSession(bar.time);
    if (session !== null && bar.time >= session.open && bar.time < session.close
        && (bar.time - session.open) % barSeconds[timeframe] === 0
        && Math.min(bar.time + barSeconds[timeframe], session.close) <= nowSec) latest = bar;
  }
  return latest;
}

function testPremium(rule: WatchedRule, debit: bigint): 'TP' | 'SL' | null {
  const tp = rule.tp_close_debit_abs === null ? null : parseDecimalToMicros(rule.tp_close_debit_abs);
  const sl = rule.sl_close_debit_abs === null ? null : parseDecimalToMicros(rule.sl_close_debit_abs);
  if (tp !== null && debit <= tp) return 'TP';
  return sl !== null && debit >= sl ? 'SL' : null;
}

export class SyntheticWatcher {
  private state: State = 'WAITING_FOR_BROKER';
  private stopped = false;
  private generation = 0;
  private needsReconcile = true;
  private busy: Promise<void> | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private readonly interval: number;
  private readonly streaks = new Map<string, Streak>();
  private readonly notices = new Map<string, RuleNoticeCode>();

  public constructor(private readonly options: WatcherOptions) {
    this.interval = options.intervalMs ?? 3000;
    if (!Number.isSafeInteger(this.interval) || this.interval <= 0 || this.interval > 2_147_483_647) {
      throw new RangeError('INVALID_WATCHER_INTERVAL');
    }
  }

  public get status(): State { return this.state; }
  public get inFlight(): Promise<void> | undefined { return this.busy; }

  public start(): void {
    if (this.stopped || this.timer !== undefined) return;
    this.timer = setInterval(() => {
      void this.tickOnce(this.options.now()).catch(() => { this.pause(); });
    }, this.interval);
    this.timer.unref();
  }

  public pause(): void {
    if (this.stopped) return;
    this.generation++;
    this.needsReconcile = true;
    this.state = 'WAITING_FOR_BROKER';
    this.streaks.clear();
    this.notices.clear();
  }

  public stop(): void {
    this.pause();
    this.stopped = true;
    this.state = 'STOPPED';
    clearInterval(this.timer);
    this.timer = undefined;
  }

  public reconcileActiveRules(nowUtcMs: number): Promise<void> {
    this.needsReconcile = true;
    return this.run(nowUtcMs, true);
  }

  public tickOnce(nowUtcMs: number): Promise<void> { return this.run(nowUtcMs, false); }

  private run(now: number, reconcileOnly: boolean): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (!this.options.isReady()) {
      this.pause();
      return Promise.resolve();
    }
    const session = watcherSession(now);
    const rth = session !== null;
    this.state = rth ? 'MONITORING' : 'PAUSED_OFF_HOURS';
    if (!rth) this.streaks.clear();
    if (this.busy !== undefined) return this.busy;
    if (!rth && !this.needsReconcile) return Promise.resolve();
    const generation = this.generation;
    const valid = () => generation === this.generation && !this.stopped && this.options.isReady();
    const canAct = () => valid() && session !== null && watcherSession(this.options.now()) === session;
    const task = Promise.resolve().then(() => this.cycle(now, valid, canAct, reconcileOnly))
      .finally(() => { this.busy = undefined; });
    this.busy = task;
    return task;
  }

  private async cycle(now: number, valid: () => boolean, canAct: () => boolean, reconcileOnly: boolean): Promise<void> {
    if (!valid()) return;
    const { env, journal } = this.options;
    const rules = journal.listWatchedRules(env);
    const activeIds = new Set(rules.map(rule => rule.rule_id));
    for (const id of this.streaks.keys()) if (!activeIds.has(id)) this.streaks.delete(id);
    for (const id of this.notices.keys()) if (!activeIds.has(id)) this.notices.delete(id);
    let positions: Awaited<ReturnType<WatcherOptions['positions']>>;
    if (rules.length === 0) { this.needsReconcile = false; return; }
    try { positions = await this.options.positions(rules); }
    catch { this.streaks.clear(); return; }
    const open = new Map(positions.combos.filter(combo => combo.openQty > 0).map(combo => [combo.strategyId, combo]));
    if (!valid()) return;
    if (this.needsReconcile || canAct()) {
      for (const rule of rules) {
        if (!valid()) return;
        if (open.has(rule.strategy_id)) {
          if (this.notices.get(rule.rule_id) === 'OPEN_POSITION_ATTRIBUTION_UNCERTAIN') this.notices.delete(rule.rule_id);
          continue;
        }
        this.streaks.delete(rule.rule_id);
        if (positions.unresolved.has(rule.strategy_id)) {
          this.warn(rule, 'OPEN_POSITION_ATTRIBUTION_UNCERTAIN', this.options.now());
        } else if (journal.disableOrphanedRule(rule, this.options.now())) {
          this.notices.delete(rule.rule_id);
          this.options.notice(rule, 'AUTO_DISABLED_NO_OPEN_POSITION');
        }
      }
      this.needsReconcile = false;
    }
    if (reconcileOnly || !canAct()) return;

    const quotes = new Map<string, Promise<QuoteObservation>>();
    const bars = new Map<string, Promise<ClosedBarSnapshot>>();
    for (const rule of rules) {
      if (!canAct()) return;
      const combo = open.get(rule.strategy_id);
      if (combo === undefined) continue;
      const branch = await this.premiumBranch(rule, combo, quotes, now, canAct);
      if (!canAct()) return;
      if (branch !== null && journal.claimRuleTriggerAtomic(env, rule.rule_id, branch.branch, branch.at,
        { revision: rule.watch_revision })) {
        await this.trigger(rule, branch.branch, canAct);
        continue;
      }
      await this.evaluateBar(rule, combo, bars, now, canAct);
    }
  }

  private async premiumBranch(rule: WatchedRule, combo: ComboPositionViewDto, quotes: Map<string, Promise<QuoteObservation>>,
    now: number, canAct: () => boolean): Promise<{ branch: 'TP' | 'SL'; at: number } | null> {
    if (rule.tp_close_debit_abs === null && rule.sl_close_debit_abs === null) return null;
    const pending = quotes.get(combo.strategyId) ?? this.options.quote(combo).catch(() => null)
      .then(debit => ({ debit, at: Math.max(now, this.options.now()) }));
    quotes.set(combo.strategyId, pending);
    const observed = await pending;
    if (!canAct()) return null;
    const id = rule.rule_id;
    const debit = observed.debit === null || this.options.now() - observed.at >= 2 * this.interval
      ? null : parseDecimalToMicros(observed.debit);
    if (debit === null) {
      this.streaks.delete(id);
      this.warn(rule, 'QUOTE_UNAVAILABLE', observed.at);
      return null;
    }
    if (this.notices.get(id) === 'QUOTE_UNAVAILABLE') this.notices.delete(id);
    const branch = testPremium(rule, debit);
    if (branch === null) { this.streaks.delete(id); return null; }
    const prior = this.streaks.get(id);
    const at = observed.at;
    const since = prior?.branch === branch && prior.revision === rule.watch_revision && at >= prior.last
      && at - prior.last < 2 * this.interval ? prior.since : at;
    this.streaks.set(id, { branch, since, last: at, revision: rule.watch_revision });
    return at - since >= rule.debounce_seconds * 1000 ? { branch, at } : null;
  }

  private async evaluateBar(rule: WatchedRule, combo: ComboPositionViewDto, cache: Map<string, Promise<ClosedBarSnapshot>>,
    now: number, canAct: () => boolean): Promise<void> {
    const timeframe = rule.structural_timeframe;
    const direction = rule.structural_direction;
    if (timeframe === null || direction === null) return;
    const level = rule.structural_level === null ? NaN : Number(rule.structural_level);
    if (!Number.isFinite(level) || level <= 0) { this.warn(rule, 'STRUCTURAL_LEVEL_UNAVAILABLE', now); return; }
    const bars = this.options.bars;
    if (bars === undefined) { this.warn(rule, 'CLOSED_BARS_UNAVAILABLE', now); return; }
    const key = combo.underlying + '/' + timeframe;
    const pending = cache.get(key) ?? Promise.resolve().then(() => bars(combo.underlying, timeframe));
    cache.set(key, pending);
    let bar: Candle | undefined;
    try {
      const snapshot = await pending;
      if (!Number.isSafeInteger(snapshot.asOfUtcSec)) throw new Error('INVALID_CLOSED_BAR_SNAPSHOT');
      const cutoff = Math.min(Math.floor(now / 1000), snapshot.asOfUtcSec);
      bar = latestClosedBar(snapshot.bars, timeframe, cutoff);
    }
    catch { if (canAct()) this.warn(rule, 'CLOSED_BARS_UNAVAILABLE', now); return; }
    if (!canAct() || bar === undefined || !Number.isFinite(bar.close)
        || rule.last_evaluated_bar_open_sec !== null && bar.time <= rule.last_evaluated_bar_open_sec) return;
    const { journal, env } = this.options;
    if (this.notices.get(rule.rule_id) === 'CLOSED_BARS_UNAVAILABLE') this.notices.delete(rule.rule_id);
    if (direction === 'ABOVE' ? bar.close > level : bar.close < level) {
      if (journal.claimRuleTriggerAtomic(env, rule.rule_id, 'STRUCTURAL', Math.max(now, this.options.now()),
        { revision: rule.watch_revision, barOpenSec: bar.time })) await this.trigger(rule, 'STRUCTURAL', canAct);
    } else journal.markRuleBarEvaluated(env, rule.rule_id, bar.time, rule.watch_revision);
  }

  private async trigger(rule: WatchedRule, branch: RuleBranch, canAct: () => boolean): Promise<void> {
    this.streaks.delete(rule.rule_id);
    try { await this.options.trigger(rule, branch, canAct); }
    catch { this.warn(rule, 'RULE_ACTION_FAILED', this.options.now()); }
  }

  private warn(rule: WatchedRule, code: RuleNoticeCode, now: number): void {
    if (this.notices.get(rule.rule_id) === code || !this.options.journal.recordRuleNotice(rule, code, now)) return;
    this.notices.set(rule.rule_id, code);
    this.options.notice(rule, code);
  }
}

export type V2ClosedBarTimeframe = '1m' | '5m' | '15m' | '1h';
export type V2ClosedBarProvider = (underlying: string, timeframe: V2ClosedBarTimeframe) => Promise<ClosedBarSnapshot>;

const barSecondsV2: Readonly<Record<V2ClosedBarTimeframe, number>> = {
  '1m': 60,
  '5m': 300,
  '15m': 900,
  '1h': 3600,
};

function latestClosedBarV2(
  bars: readonly Candle[],
  timeframe: V2ClosedBarTimeframe,
  nowSec: number,
): Candle | undefined {
  const sec = barSecondsV2[timeframe];
  let latest: Candle | undefined;
  for (const bar of bars) {
    if (!Number.isSafeInteger(bar.time) || bar.time > nowSec || (latest !== undefined && bar.time <= latest.time)) {
      continue;
    }
    const session = usHistoricalSession(bar.time);
    if (
      session !== null &&
      bar.time >= session.open &&
      bar.time < session.close &&
      (bar.time - session.open) % sec === 0 &&
      Math.min(bar.time + sec, session.close) <= nowSec
    ) {
      latest = bar;
    }
  }
  return latest;
}

function testBracketRuleV2(rule: RuleRecordV2, closeNetDebitMicros: Micros): 'TP' | 'SL' | null {
  if (rule.tpCloseDebitMicros !== null && closeNetDebitMicros <= rule.tpCloseDebitMicros) {
    return 'TP';
  }
  if (rule.slCloseDebitMicros !== null && closeNetDebitMicros >= rule.slCloseDebitMicros) {
    return 'SL';
  }
  return null;
}

interface V2BracketStreak {
  readonly branch: 'TP' | 'SL';
  readonly since: number;
  readonly last: number;
  readonly revision: number;
}

interface V2SpotStreak {
  readonly sinceMs: number;
  readonly revision: number;
}

export interface V2RuleWatcherOptions {
  readonly venue: BrokerVenue;
  readonly store: ExecStoreV2;
  readonly now: () => number;
  readonly isReady: () => boolean;
  readonly enforceRth?: boolean;
  readonly positions: (rules: readonly RuleRecordV2[]) => Promise<{
    readonly combos: readonly ComboPositionViewDto[];
    readonly unresolved: ReadonlySet<string>;
  }>;
  readonly quoteCloseNetDebitMicros: (combo: ComboPositionViewDto) => Promise<Micros | null>;
  readonly latestSpotPrice?: (underlying: string) => number | null | undefined;
  readonly bars?: V2ClosedBarProvider;
  readonly pinning?: {
    unpinOptionContracts(ownerKey: string, contracts?: readonly string[]): OptionPinMutationResult;
  };
  readonly trigger: (rule: RuleRecordV2, branch: TriggeredRuleBranchV2, canAct: () => boolean) => Promise<void>;
  readonly notice: (rule: RuleRecordV2, code: RuleNoticeCode) => void;
  readonly intervalMs?: number;
}

export class V2RuleWatcher {
  private state: State = 'WAITING_FOR_BROKER';
  private stopped = false;
  private generation = 0;
  private needsReconcile = true;
  private busy: Promise<void> | undefined;
  private spotQueue: Promise<void> = Promise.resolve();
  private timer: ReturnType<typeof setInterval> | undefined;
  private readonly interval: number;
  private readonly enforceRth: boolean;
  private readonly bracketStreaks = new Map<string, V2BracketStreak>();
  private readonly spotStreaks = new Map<string, V2SpotStreak>();
  private readonly notices = new Map<string, RuleNoticeCode>();
  private readonly latestSpotByUnderlying = new Map<string, Micros>();

  public constructor(private readonly options: V2RuleWatcherOptions) {
    this.interval = options.intervalMs ?? 1_000;
    this.enforceRth = options.enforceRth ?? true;
    if (!Number.isSafeInteger(this.interval) || this.interval <= 0 || this.interval > 2_147_483_647) {
      throw new RangeError('INVALID_WATCHER_INTERVAL');
    }
  }

  public get status(): State { return this.state; }
  public get inFlight(): Promise<void> | undefined { return this.busy; }

  public start(): void {
    if (this.stopped || this.timer !== undefined) return;
    this.timer = setInterval(() => {
      void this.tickOnce(this.options.now()).catch(() => { this.pause(); });
    }, this.interval);
    this.timer.unref();
  }

  public pause(): void {
    if (this.stopped) return;
    this.generation++;
    this.needsReconcile = true;
    this.state = 'WAITING_FOR_BROKER';
    this.bracketStreaks.clear();
    this.spotStreaks.clear();
    this.notices.clear();
  }

  public stop(): void {
    this.pause();
    this.stopped = true;
    this.state = 'STOPPED';
    clearInterval(this.timer);
    this.timer = undefined;
  }

  public clearRuleState(ruleId?: string): void {
    if (ruleId === undefined) {
      this.bracketStreaks.clear();
      this.spotStreaks.clear();
      this.notices.clear();
      return;
    }
    this.bracketStreaks.delete(ruleId);
    this.spotStreaks.delete(ruleId);
    this.notices.delete(ruleId);
  }

  public reconcileActiveRules(nowUtcMs: number): Promise<void> {
    this.needsReconcile = true;
    return this.run(nowUtcMs, true);
  }

  public tickOnce(nowUtcMs: number): Promise<void> {
    return this.run(nowUtcMs, false);
  }

  public ingestSpotTick(underlying: string, spotPrice: number, nowUtcMs = this.options.now()): Promise<void> {
    if (this.stopped || !this.options.isReady()) return Promise.resolve();
    if (!Number.isFinite(spotPrice) || spotPrice <= 0) return Promise.resolve();
    const sym = underlying.trim().toUpperCase();
    const spotMicros = parseDecimalToMicros(spotPrice.toFixed(6));
    if (sym === '' || spotMicros === null || spotMicros <= 0n) return Promise.resolve();
    this.latestSpotByUnderlying.set(sym, spotMicros);

    const activeTickRules = this.options.store.listRulesV2({
      venue: this.options.venue,
      status: 'ARMED',
      enabledOnly: true,
    }).filter((r) => r.underlying === sym && r.ruleKind === 'SPOT_TRIGGER' && r.triggerMode === 'TICK_SPOT');
    if (activeTickRules.length === 0) {
      return Promise.resolve();
    }

    const session = watcherSession(nowUtcMs);
    if (this.enforceRth && session === null) {
      this.spotStreaks.clear();
      return Promise.resolve();
    }
    const generation = this.generation;
    const canAct = () =>
      generation === this.generation &&
      !this.stopped &&
      this.options.isReady() &&
      (!this.enforceRth || session !== null);

    const queued = this.spotQueue.then(async () => {
      if (!canAct()) return;
      for (const candidate of activeTickRules) {
        if (!canAct()) return;
        const freshRule = this.options.store.getRuleV2(candidate.ruleId);
        if (freshRule === undefined || freshRule.status !== 'ARMED' || !freshRule.enabled) continue;
        const strat = this.options.store.getStrategy(freshRule.strategyId);
        if (strat === undefined || strat.openQty <= 0) continue;
        await this.evaluateTickSpotRule(freshRule, spotMicros, nowUtcMs, canAct);
      }
    });
    this.spotQueue = queued.catch(() => undefined);
    return queued;
  }

  private run(now: number, reconcileOnly: boolean): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (!this.options.isReady()) {
      this.pause();
      return Promise.resolve();
    }
    const session = watcherSession(now);
    const rth = !this.enforceRth || session !== null;
    this.state = rth ? 'MONITORING' : 'PAUSED_OFF_HOURS';
    if (!rth) {
      this.bracketStreaks.clear();
      this.spotStreaks.clear();
    }
    if (this.busy !== undefined) return this.busy;
    if (!rth && !this.needsReconcile) return Promise.resolve();
    const generation = this.generation;
    const valid = () => generation === this.generation && !this.stopped && this.options.isReady();
    const canAct = () =>
      valid() && (!this.enforceRth || (session !== null && watcherSession(this.options.now()) === session));
    const task = Promise.resolve()
      .then(() => this.cycle(now, valid, canAct, reconcileOnly))
      .finally(() => { this.busy = undefined; });
    this.busy = task;
    return task;
  }

  private async cycle(
    now: number,
    valid: () => boolean,
    canAct: () => boolean,
    reconcileOnly: boolean,
  ): Promise<void> {
    await this.spotQueue.catch(() => undefined);
    if (!valid()) return;
    const { store, venue } = this.options;
    const rules = store.listRulesV2({ venue, status: 'ARMED', enabledOnly: true });
    const activeIds = new Set(rules.map((r) => r.ruleId));
    for (const id of this.bracketStreaks.keys()) if (!activeIds.has(id)) this.bracketStreaks.delete(id);
    for (const id of this.spotStreaks.keys()) if (!activeIds.has(id)) this.spotStreaks.delete(id);
    for (const id of this.notices.keys()) if (!activeIds.has(id)) this.notices.delete(id);
    if (rules.length === 0) {
      this.needsReconcile = false;
      return;
    }

    let positions: Awaited<ReturnType<V2RuleWatcherOptions['positions']>>;
    try {
      positions = await this.options.positions(rules);
    } catch {
      this.bracketStreaks.clear();
      return;
    }
    const open = new Map(positions.combos.filter((c) => c.openQty > 0).map((c) => [c.strategyId, c]));
    if (!valid()) return;

    if (this.needsReconcile || canAct()) {
      for (const rule of rules) {
        if (!valid()) return;
        if (open.has(rule.strategyId)) {
          if (this.notices.get(rule.ruleId) === 'OPEN_POSITION_ATTRIBUTION_UNCERTAIN') {
            this.notices.delete(rule.ruleId);
          }
          continue;
        }
        this.clearRuleState(rule.ruleId);
        if (positions.unresolved.has(rule.strategyId)) {
          this.warn(rule, 'OPEN_POSITION_ATTRIBUTION_UNCERTAIN', this.options.now());
        } else if (store.disableOrphanedRuleV2(rule.ruleId, venue, rule.revision, this.options.now())) {
          this.notices.delete(rule.ruleId);
          this.options.pinning?.unpinOptionContracts(`RULE:${rule.ruleId}`);
          this.options.notice(rule, 'AUTO_DISABLED_NO_OPEN_POSITION');
        }
      }
      this.needsReconcile = false;
    }
    if (reconcileOnly || !canAct()) return;

    const closeDebits = new Map<string, Promise<Micros | null>>();
    const bars = new Map<string, Promise<ClosedBarSnapshot>>();

    for (const ruleSnapshot of rules) {
      if (!canAct()) return;
      const rule = store.getRuleV2(ruleSnapshot.ruleId);
      if (rule === undefined || rule.status !== 'ARMED' || !rule.enabled) continue;
      const combo = open.get(rule.strategyId);
      if (combo === undefined) continue;

      if (rule.ruleKind === 'TRAILING_TP') {
        const triggered = await this.evaluateTrailingTpRule(rule, combo, closeDebits, now, canAct);
        if (triggered) continue;
      } else if (rule.ruleKind === 'BRACKET') {
        const branch = await this.evaluateBracketRule(rule, combo, closeDebits, now, canAct);
        if (!canAct()) return;
        if (branch !== null) {
          const claim = store.claimRuleTriggerAtomicV2({
            ruleId: rule.ruleId,
            venue,
            branch: branch.branch,
            occurredAtUtcMs: branch.at,
            revision: rule.revision,
          });
          if (claim.claimed && claim.rule !== undefined) {
            this.unpinClaimedAndSiblings(claim.rule.ruleId, claim.canceledSiblingRuleIds);
            await this.trigger(claim.rule, branch.branch, canAct);
            continue;
          }
        }
        if (rule.structuralTimeframe !== null && rule.structuralDirection !== null) {
          await this.evaluateBarCloseRule(rule, combo, bars, now, canAct);
        }
      } else {
        // SPOT_TRIGGER
        if (rule.triggerMode === 'TICK_SPOT') {
          const spotOverride = this.options.latestSpotPrice?.(rule.underlying);
          const spotMicros =
            spotOverride !== undefined && spotOverride !== null && Number.isFinite(spotOverride) && spotOverride > 0
              ? parseDecimalToMicros(spotOverride.toFixed(6))
              : (this.latestSpotByUnderlying.get(rule.underlying) ?? null);
          if (spotMicros !== null && spotMicros > 0n) {
            await this.evaluateTickSpotRule(rule, spotMicros, Math.max(now, this.options.now()), canAct);
          }
        } else if (rule.triggerMode === 'BAR_CLOSE') {
          await this.evaluateBarCloseRule(rule, combo, bars, now, canAct);
        }
      }
    }
  }

  private resolveCloseNetDebit(
    combo: ComboPositionViewDto,
    cache: Map<string, Promise<Micros | null>>,
  ): Promise<Micros | null> {
    const existing = cache.get(combo.strategyId);
    if (existing !== undefined) return existing;
    const pending = this.options.quoteCloseNetDebitMicros(combo).catch(() => null);
    cache.set(combo.strategyId, pending);
    return pending;
  }

  private async evaluateTrailingTpRule(
    rule: RuleRecordV2,
    combo: ComboPositionViewDto,
    closeDebits: Map<string, Promise<Micros | null>>,
    now: number,
    canAct: () => boolean,
  ): Promise<boolean> {
    const closeNetDebitMicros = await this.resolveCloseNetDebit(combo, closeDebits);
    if (!canAct()) return false;
    const observedAt = Math.max(now, this.options.now());
    if (closeNetDebitMicros === null) {
      this.warn(rule, 'QUOTE_UNAVAILABLE', observedAt);
      return false;
    }
    if (this.notices.get(rule.ruleId) === 'QUOTE_UNAVAILABLE') {
      this.notices.delete(rule.ruleId);
    }

    const strat = this.options.store.getStrategy(rule.strategyId);
    let openNetDebitMicros: Micros | null = strat !== undefined ? strat.openNetDebitMicros : null;
    if (openNetDebitMicros === null && combo.entryNetPriceSigned !== null) {
      const parsedCredit = parseDecimalToMicros(combo.entryNetPriceSigned);
      openNetDebitMicros = parsedCredit === null ? null : -parsedCredit;
    }
    if (openNetDebitMicros === null) {
      this.warn(rule, 'RULE_ACTION_FAILED', observedAt);
      return false;
    }

    const step = evaluateTrailingTpStep({
      openNetDebitMicros,
      closeNetDebitMicros,
      prevHighWaterMarkMicros: rule.highWaterMarkMicros,
      prevArmed: rule.trailingArmed,
      activationProfitMicros: rule.activationProfitMicros,
      trailingOffsetMicros: rule.trailingOffsetMicros,
      trailingPctBps: rule.trailingPctBps,
    });
    if (!step.ok) {
      this.warn(rule, 'RULE_ACTION_FAILED', observedAt);
      return false;
    }

    if (step.armed !== rule.trailingArmed || step.hwmMicros !== rule.highWaterMarkMicros) {
      this.options.store.updateTrailingRuleHwmV2({
        ruleId: rule.ruleId,
        revision: rule.revision,
        highWaterMarkMicros: step.hwmMicros,
        armed: step.armed,
        nowUtcMs: observedAt,
      });
    }

    if (!step.triggered) {
      return false;
    }

    const claim = this.options.store.claimRuleTriggerAtomicV2({
      ruleId: rule.ruleId,
      venue: this.options.venue,
      branch: 'TRAILING_TP',
      occurredAtUtcMs: observedAt,
      revision: rule.revision,
    });
    if (!claim.claimed || claim.rule === undefined) {
      return false;
    }
    this.unpinClaimedAndSiblings(claim.rule.ruleId, claim.canceledSiblingRuleIds);
    await this.trigger(claim.rule, 'TRAILING_TP', canAct);
    return true;
  }

  private async evaluateBracketRule(
    rule: RuleRecordV2,
    combo: ComboPositionViewDto,
    closeDebits: Map<string, Promise<Micros | null>>,
    now: number,
    canAct: () => boolean,
  ): Promise<{ readonly branch: 'TP' | 'SL'; readonly at: number } | null> {
    if (rule.tpCloseDebitMicros === null && rule.slCloseDebitMicros === null) return null;
    const closeNetDebitMicros = await this.resolveCloseNetDebit(combo, closeDebits);
    if (!canAct()) return null;
    const at = Math.max(now, this.options.now());
    const id = rule.ruleId;
    if (closeNetDebitMicros === null) {
      this.bracketStreaks.delete(id);
      this.warn(rule, 'QUOTE_UNAVAILABLE', at);
      return null;
    }
    if (this.notices.get(id) === 'QUOTE_UNAVAILABLE') this.notices.delete(id);
    const branch = testBracketRuleV2(rule, closeNetDebitMicros);
    if (branch === null) {
      this.bracketStreaks.delete(id);
      return null;
    }
    const prior = this.bracketStreaks.get(id);
    const maxGap = Math.max(2 * this.interval, 5_000);
    const since =
      prior?.branch === branch &&
      prior.revision === rule.revision &&
      at >= prior.last &&
      at - prior.last < maxGap
        ? prior.since
        : at;
    this.bracketStreaks.set(id, { branch, since, last: at, revision: rule.revision });
    return at - since >= rule.debounceMs ? { branch, at } : null;
  }

  private async evaluateTickSpotRule(
    rule: RuleRecordV2,
    spotMicros: Micros,
    nowUtcMs: number,
    canAct: () => boolean,
  ): Promise<boolean> {
    if (!canAct()) return false;
    if (
      rule.structuralDirection === null ||
      rule.structuralLevelMicros === null ||
      rule.structuralLevelMicros <= 0n
    ) {
      this.warn(rule, 'STRUCTURAL_LEVEL_UNAVAILABLE', nowUtcMs);
      return false;
    }
    const prior = this.spotStreaks.get(rule.ruleId);
    const prevConditionSinceMs =
      prior !== undefined && prior.revision === rule.revision ? prior.sinceMs : null;

    const evalRes = evaluateSpotTriggerStep({
      direction: rule.structuralDirection,
      levelMicros: rule.structuralLevelMicros,
      hysteresisBps: rule.hysteresisBps,
      debounceMs: rule.debounceMs,
      spotMicros,
      nowUtcMs,
      prevConditionSinceMs,
    });
    if (!evalRes.ok) {
      this.spotStreaks.delete(rule.ruleId);
      this.warn(rule, 'STRUCTURAL_LEVEL_UNAVAILABLE', nowUtcMs);
      return false;
    }
    if (evalRes.conditionMet && evalRes.conditionSinceMs !== null) {
      this.spotStreaks.set(rule.ruleId, {
        sinceMs: evalRes.conditionSinceMs,
        revision: rule.revision,
      });
    } else {
      this.spotStreaks.delete(rule.ruleId);
    }

    if (!evalRes.triggered) return false;

    const claim = this.options.store.claimRuleTriggerAtomicV2({
      ruleId: rule.ruleId,
      venue: this.options.venue,
      branch: 'STRUCTURAL',
      occurredAtUtcMs: nowUtcMs,
      revision: rule.revision,
    });
    if (!claim.claimed || claim.rule === undefined) return false;
    this.unpinClaimedAndSiblings(claim.rule.ruleId, claim.canceledSiblingRuleIds);
    await this.trigger(claim.rule, 'STRUCTURAL', canAct);
    return true;
  }

  private async evaluateBarCloseRule(
    rule: RuleRecordV2,
    combo: ComboPositionViewDto,
    cache: Map<string, Promise<ClosedBarSnapshot>>,
    now: number,
    canAct: () => boolean,
  ): Promise<void> {
    const timeframe = rule.structuralTimeframe;
    const direction = rule.structuralDirection;
    const levelMicros = rule.structuralLevelMicros;
    if (timeframe === null || direction === null) return;
    const level = levelMicros === null ? NaN : Number(levelMicros) / 1_000_000;
    if (!Number.isFinite(level) || level <= 0) {
      this.warn(rule, 'STRUCTURAL_LEVEL_UNAVAILABLE', now);
      return;
    }
    const bars = this.options.bars;
    if (bars === undefined) {
      this.warn(rule, 'CLOSED_BARS_UNAVAILABLE', now);
      return;
    }
    const key = combo.underlying + '/' + timeframe;
    const pending = cache.get(key) ?? Promise.resolve().then(() => bars(combo.underlying, timeframe));
    cache.set(key, pending);
    let bar: Candle | undefined;
    try {
      const snapshot = await pending;
      if (!Number.isSafeInteger(snapshot.asOfUtcSec)) throw new Error('INVALID_CLOSED_BAR_SNAPSHOT');
      const cutoff = Math.min(Math.floor(now / 1000), snapshot.asOfUtcSec);
      bar = latestClosedBarV2(snapshot.bars, timeframe, cutoff);
    } catch {
      if (canAct()) this.warn(rule, 'CLOSED_BARS_UNAVAILABLE', now);
      return;
    }
    if (
      !canAct() ||
      bar === undefined ||
      !Number.isFinite(bar.close) ||
      (rule.lastEvaluatedBarOpenSec !== null && bar.time <= rule.lastEvaluatedBarOpenSec)
    ) {
      return;
    }
    if (this.notices.get(rule.ruleId) === 'CLOSED_BARS_UNAVAILABLE') {
      this.notices.delete(rule.ruleId);
    }
    const barMicros = parseDecimalToMicros(bar.close.toFixed(6));
    let triggered = direction === 'ABOVE' ? bar.close > level : bar.close < level;
    if (levelMicros !== null && levelMicros > 0n && barMicros !== null && barMicros > 0n) {
      const bandDelta = (levelMicros * BigInt(rule.hysteresisBps)) / 10_000n;
      const thresholdMicros =
        direction === 'ABOVE' ? levelMicros + bandDelta : levelMicros - bandDelta;
      triggered =
        direction === 'ABOVE'
          ? rule.hysteresisBps === 0
            ? barMicros > thresholdMicros
            : barMicros >= thresholdMicros
          : rule.hysteresisBps === 0
            ? barMicros < thresholdMicros
            : barMicros <= thresholdMicros;
    }
    if (triggered) {
      const claim = this.options.store.claimRuleTriggerAtomicV2({
        ruleId: rule.ruleId,
        venue: this.options.venue,
        branch: 'STRUCTURAL',
        occurredAtUtcMs: Math.max(now, this.options.now()),
        revision: rule.revision,
        barOpenSec: bar.time,
      });
      if (claim.claimed && claim.rule !== undefined) {
        this.unpinClaimedAndSiblings(claim.rule.ruleId, claim.canceledSiblingRuleIds);
        await this.trigger(claim.rule, 'STRUCTURAL', canAct);
      }
    } else {
      this.options.store.markRuleV2BarEvaluated(
        rule.ruleId,
        bar.time,
        rule.revision,
        Math.max(now, this.options.now()),
      );
    }
  }

  private unpinClaimedAndSiblings(ruleId: string, siblingIds: readonly string[]): void {
    this.clearRuleState(ruleId);
    this.options.pinning?.unpinOptionContracts(`RULE:${ruleId}`);
    for (const sid of siblingIds) {
      this.clearRuleState(sid);
      this.options.pinning?.unpinOptionContracts(`RULE:${sid}`);
    }
  }

  private async trigger(
    rule: RuleRecordV2,
    branch: TriggeredRuleBranchV2,
    canAct: () => boolean,
  ): Promise<void> {
    this.clearRuleState(rule.ruleId);
    try {
      await this.options.trigger(rule, branch, canAct);
    } catch {
      this.warn(rule, 'RULE_ACTION_FAILED', this.options.now());
    }
  }

  private warn(rule: RuleRecordV2, code: RuleNoticeCode, now: number): void {
    if (
      this.notices.get(rule.ruleId) === code ||
      !this.options.store.recordRuleV2Notice(rule.ruleId, code, now)
    ) {
      return;
    }
    this.notices.set(rule.ruleId, code);
    this.options.notice(rule, code);
  }
}
