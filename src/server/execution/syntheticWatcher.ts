import { parseDecimalToMicros } from '../../core/execution/index.js';
import type { ComboPositionViewDto, EnvMode } from '../../core/execution/index.js';
import { getUsEquitySessionPhase } from '../../core/sessions.js';
import { usHistoricalSession } from '../../core/usHistorical.js';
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
