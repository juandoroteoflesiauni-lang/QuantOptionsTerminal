import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { formatMicrosToDecimal, parseDecimalToMicros, roundToTickMicros } from '../../core/execution/index.js';
import type { EnvMode, ExecutionContextSnapshot, LegIntentInput, LimitWalkerConfigDto, OrderAction, StrategyType,
  SyntheticRuleDto } from '../../core/execution/index.js';

export interface JournalStrategy {
  readonly env: EnvMode;
  readonly strategyId: string;
  readonly source: 'LEDGER' | 'HEURISTIC';
  readonly label?: string | null;
  readonly strategyType: StrategyType;
  readonly underlying: string;
  readonly expiration: string;
  readonly initialQty: number;
  readonly openQty: number;
  readonly openedAtUtcMs: number;
  readonly status: 'PENDING_OPEN' | 'OPEN' | 'PARTIALLY_CLOSED' | 'CLOSED' | 'CANCELED';
  /** A credit to the account is positive. */
  readonly entryPriceSigned: string | null;
  readonly legs: readonly LegIntentInput[];
  readonly contextSnapshot?: ExecutionContextSnapshot | null;
}

export interface JournalOrder {
  readonly env: EnvMode;
  readonly orderId: string;
  readonly strategyId: string;
  readonly alpacaOrderId: string | null;
  readonly clientOrderId: string;
  readonly action: OrderAction;
  readonly qty: number;
  readonly submittedAtUtcMs: number;
  /** These four prices use the Alpaca convention: paid debit is positive. */
  readonly midAtClickSigned: string;
  readonly naturalAtClickSigned: string;
  readonly initialLimitSigned: string;
  readonly legs: readonly LegIntentInput[];
  readonly contextSnapshot?: ExecutionContextSnapshot | null;
}

export type RuleBranch = 'TP' | 'SL' | 'STRUCTURAL';

export type SyntheticRuleInput = SyntheticRuleDto & {
  readonly walkerConfig?: LimitWalkerConfigDto | null;
  readonly structural: (NonNullable<SyntheticRuleDto['structural']> & { readonly level?: string }) | null;
};

export interface WatchedRule {
  readonly env: EnvMode;
  readonly rule_id: string;
  readonly strategy_id: string;
  readonly mode: SyntheticRuleDto['mode'];
  readonly auto_exec_confirmed_at_utc_ms: number | null;
  readonly tp_close_debit_abs: string | null;
  readonly sl_close_debit_abs: string | null;
  readonly debounce_seconds: number;
  readonly structural_timeframe: NonNullable<SyntheticRuleDto['structural']>['timeframe'] | null;
  readonly structural_direction: NonNullable<SyntheticRuleDto['structural']>['direction'] | null;
  readonly structural_level: string | null;
  readonly last_evaluated_bar_open_sec: number | null;
  readonly walker_config_json: string | null;
  readonly watch_revision: string | null;
}
export interface JournalFill {
  readonly alpacaOrderId: string;
  /** Broker cumulative quantity. Accepted PATCH successors can share the predecessor's cumulative stream. */
  readonly filledQty: number;
  readonly avgFillPriceSigned: string;
  readonly occurredAtUtcMs: number;
}

export interface JournalOrderEvent {
  readonly eventType: string;
  readonly alpacaOrderId?: string | null;
  readonly status?: string | null;
  readonly limitSigned?: string | null;
  readonly filledQty?: number | null;
  readonly avgFillPriceSigned?: string | null;
  readonly occurredAtUtcMs: number;
}

interface OrderRow {
  readonly order_id: string;
  readonly env: EnvMode;
  readonly strategy_id: string;
  readonly action: OrderAction;
  readonly status: string;
  readonly active_alpaca_order_id: string | null;
  readonly active_client_order_id: string | null;
  readonly client_order_id: string;
  readonly walker_steps: number;
  readonly qty: number;
  readonly filled_qty: number;
  readonly avg_fill_price_signed: string | null;
  readonly mid_at_click_signed: string;
  readonly submitted_at_utc_ms: number;
  readonly updated_at_utc_ms: number;
  readonly execution_cash_micros: string;
  readonly slippage_vs_mid_usd: string | null;
  readonly slippage_vs_mid_bps: string | null;
}

interface StrategyRow {
  readonly initial_qty: number;
  readonly open_qty: number;
  readonly entry_price_signed: string | null;
  readonly open_basis_micros: string | null;
  readonly open_basis_denominator: string;
  readonly closed_basis_micros: string | null;
  readonly closed_basis_denominator: string;
  readonly realized_pnl_usd: string | null;
  readonly closed_qty: number;
  readonly exit_cash_micros: string;
}

const SCHEMA = [
  'CREATE TABLE IF NOT EXISTS exec_strategies (',
  '  env TEXT NOT NULL CHECK (env IN (\'PAPER\', \'LIVE\')), strategy_id TEXT NOT NULL,',
  '  source TEXT NOT NULL CHECK (source IN (\'LEDGER\', \'HEURISTIC\')), label TEXT,',
  '  underlying TEXT NOT NULL, strategy_type TEXT NOT NULL, expiration TEXT NOT NULL,',
  '  initial_qty INTEGER NOT NULL CHECK(initial_qty >= 0), open_qty INTEGER NOT NULL CHECK(open_qty >= 0),',
  '  seed_initial_qty INTEGER NOT NULL, seed_open_qty INTEGER NOT NULL, seed_entry_price_signed TEXT,',
  '  seed_basis_micros TEXT, seed_status TEXT NOT NULL,',
  '  opened_at_utc_ms INTEGER NOT NULL, closed_at_utc_ms INTEGER,',
  '  status TEXT NOT NULL CHECK (status IN (\'PENDING_OPEN\', \'OPEN\', \'PARTIALLY_CLOSED\', \'CLOSED\', \'CANCELED\')),',
  '  entry_price_signed TEXT, exit_price_signed TEXT, realized_pnl_usd TEXT,',
  '  open_basis_micros TEXT, open_basis_denominator TEXT NOT NULL DEFAULT \'1\',',
  '  closed_basis_micros TEXT DEFAULT \'0\', closed_basis_denominator TEXT NOT NULL DEFAULT \'1\',',
  '  closed_qty INTEGER NOT NULL DEFAULT 0, exit_cash_micros TEXT NOT NULL DEFAULT \'0\',',
  '  legs_template_json TEXT NOT NULL, context_json TEXT, PRIMARY KEY(env, strategy_id)',
  ') STRICT;',
  'CREATE TABLE IF NOT EXISTS exec_orders (',
  '  order_id TEXT PRIMARY KEY NOT NULL, env TEXT NOT NULL, strategy_id TEXT NOT NULL,',
  '  action TEXT NOT NULL CHECK (action IN (\'OPEN\', \'REDUCE\', \'CLOSE\')),',
  '  root_alpaca_order_id TEXT, active_alpaca_order_id TEXT, client_order_id TEXT NOT NULL UNIQUE,',
  '  qty INTEGER NOT NULL CHECK(qty > 0), filled_qty INTEGER NOT NULL DEFAULT 0 CHECK(filled_qty BETWEEN 0 AND qty),',
  '  submitted_at_utc_ms INTEGER NOT NULL, updated_at_utc_ms INTEGER NOT NULL,',
  '  mid_at_click_signed TEXT NOT NULL, natural_at_click_signed TEXT NOT NULL,',
  '  initial_limit_signed TEXT NOT NULL, final_limit_signed TEXT NOT NULL,',
  '  avg_fill_price_signed TEXT, slippage_vs_mid_usd TEXT, slippage_vs_mid_bps TEXT,',
  '  execution_cash_micros TEXT NOT NULL DEFAULT \'0\',',
  '  walker_steps INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL, raw_legs_json TEXT NOT NULL, context_json TEXT,',
  '  FOREIGN KEY(env, strategy_id) REFERENCES exec_strategies(env, strategy_id)',
  ') STRICT;',
  'CREATE INDEX IF NOT EXISTS exec_orders_journal ON exec_orders(env, submitted_at_utc_ms DESC, order_id DESC);',
  'CREATE UNIQUE INDEX IF NOT EXISTS exec_orders_active_alpaca_id ON exec_orders(env, active_alpaca_order_id);',
  'CREATE TABLE IF NOT EXISTS exec_order_events (',
  '  event_seq INTEGER PRIMARY KEY, order_id TEXT NOT NULL REFERENCES exec_orders(order_id),',
  '  alpaca_order_id TEXT, event_type TEXT NOT NULL, alpaca_status TEXT, limit_price_signed TEXT,',
  '  filled_qty INTEGER, avg_fill_price_signed TEXT, occurred_at_utc_ms INTEGER NOT NULL,',
  '  applied_fill INTEGER NOT NULL DEFAULT 0 CHECK(applied_fill IN (0,1))',
  ') STRICT;',
  'CREATE INDEX IF NOT EXISTS exec_order_events_order ON exec_order_events(order_id, event_seq);',
  'CREATE INDEX IF NOT EXISTS exec_order_events_broker ON exec_order_events(alpaca_order_id,order_id,event_seq);',
  'CREATE TABLE IF NOT EXISTS exec_rules (',
  '  env TEXT NOT NULL, rule_id TEXT NOT NULL, strategy_id TEXT NOT NULL,',
  '  enabled INTEGER NOT NULL CHECK(enabled IN (0, 1)),',
  '  mode TEXT NOT NULL CHECK(mode IN (\'ALERT_ONLY\', \'SEMI_AUTO\', \'AUTO_EXEC\')),',
  '  auto_exec_confirmed_at_utc_ms INTEGER, tp_close_debit_abs TEXT, sl_close_debit_abs TEXT,',
  '  structural_anchor TEXT, structural_direction TEXT, structural_timeframe TEXT,',
  '  last_evaluated_bar_open_sec INTEGER, debounce_seconds INTEGER NOT NULL CHECK(debounce_seconds >= 0),',
  '  triggered_branch TEXT CHECK(triggered_branch IN (\'TP\', \'SL\', \'STRUCTURAL\')), triggered_at_utc_ms INTEGER,',
  '  created_at_utc_ms INTEGER NOT NULL, updated_at_utc_ms INTEGER NOT NULL,',
  '  PRIMARY KEY(env, rule_id), FOREIGN KEY(env, strategy_id) REFERENCES exec_strategies(env, strategy_id)',
  ') STRICT;',
].join('\n');

function micros(value: string): bigint {
  const parsed = parseDecimalToMicros(value);
  if (parsed === null) throw new Error('INVALID_JOURNAL_DECIMAL');
  return parsed;
}

function wire(value: string | null): string | null {
  return value === null ? null : formatMicrosToDecimal(micros(value));
}

function optionalPositive(value: string | null): string | null {
  if (value === null) return null;
  const amount = micros(value);
  if (amount <= 0n) throw new Error('INVALID_RULE_PRICE');
  return formatMicrosToDecimal(amount);
}

function integer(value: number, min = 0): number {
  if (!Number.isSafeInteger(value) || value < min) throw new Error('INVALID_JOURNAL_INTEGER');
  return value;
}

/** Round an exact quotient to an integer using the same tick policy as the core. */
function divide(numerator: bigint, denominator: bigint): bigint {
  return roundToTickMicros(numerator, denominator, 'NEAREST_HALF_EVEN') / denominator;
}

function terminalStatus(status: string): 'CANCELED' | 'EXPIRED' | 'REJECTED' | 'DONE_FOR_DAY' | null {
  const normalized = status.toUpperCase();
  return normalized === 'CANCELED' || normalized === 'EXPIRED' || normalized === 'REJECTED' || normalized === 'DONE_FOR_DAY'
    ? normalized : null;
}

function reduceRatio(top: bigint, bottom: bigint): [bigint, bigint] {
  let divisor = top < 0n ? -top : top;
  let remainder = bottom;
  while (remainder !== 0n) [divisor, remainder] = [remainder, divisor % remainder];
  return [top / divisor, bottom / divisor];
}

function addRatio(a: bigint, b: bigint, c: bigint, d: bigint): [bigint, bigint] {
  return reduceRatio(a * d + b * c, b * d);
}

export class JournalStore {
  private readonly db: DatabaseSync;

  public constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    try {
      this.db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
      if (path !== ':memory:') {
        const journal = this.db.prepare('PRAGMA journal_mode = WAL').get();
        if (journal?.['journal_mode'] !== 'wal') throw new Error('SQLITE_WAL_UNAVAILABLE');
      }
      this.db.exec('PRAGMA synchronous = NORMAL;');
      this.transaction(() => {
        this.db.exec(SCHEMA);
        const migrations = [
          ['exec_orders', 'active_client_order_id', 'TEXT'],
          ['exec_order_events', 'fill_stream_id', 'TEXT'],
          ['exec_rules', 'structural_level', 'TEXT'],
          ['exec_rules', 'walker_config_json', 'TEXT'],
          ['exec_rules', 'watch_revision', 'TEXT'],
          ['exec_rules', 'disabled_reason', 'TEXT'],
          ['exec_rules', 'last_notice_code', 'TEXT'],
          ['exec_rules', 'last_notice_at_utc_ms', 'INTEGER'],
        ] as const;
        for (const [table, column, type] of migrations) {
          if (!this.db.prepare('PRAGMA table_info(' + table + ')').all().some(row => row['name'] === column)) {
            this.db.exec('ALTER TABLE ' + table + ' ADD COLUMN ' + column + ' ' + type);
          }
        }
        this.db.exec('CREATE INDEX IF NOT EXISTS exec_fill_stream ON exec_order_events(order_id, fill_stream_id, filled_qty)');
      });
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  private transaction<T>(write: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = write();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  public close(): void { this.db.close(); }

  public getStrategy(env: EnvMode, strategyId: string) {
    return this.db.prepare('SELECT * FROM exec_strategies WHERE env = ? AND strategy_id = ?').get(env, strategyId);
  }

  public upsertStrategy(input: JournalStrategy): void {
    this.transaction(() => {
      const initialQty = integer(input.initialQty);
      const openQty = integer(input.openQty);
      if (openQty > initialQty) throw new Error('INVALID_STRATEGY_QUANTITY');
      const price = wire(input.entryPriceSigned);
      const basis = price === null ? (openQty === 0 ? '0' : null) : String(micros(price) * BigInt(openQty) * 100n);
      const context = input.contextSnapshot == null ? null : JSON.stringify(input.contextSnapshot);
      // Economic fields of an existing strategy belong to the fill ledger.
      this.db.prepare([
        'INSERT INTO exec_strategies(env,strategy_id,source,label,underlying,strategy_type,expiration,initial_qty,',
        'open_qty,opened_at_utc_ms,status,entry_price_signed,open_basis_micros,legs_template_json,context_json,',
        'seed_initial_qty,seed_open_qty,seed_entry_price_signed,seed_basis_micros,seed_status)',
        'VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        'ON CONFLICT(env,strategy_id) DO UPDATE SET source=excluded.source,label=excluded.label,',
        'strategy_type=excluded.strategy_type,context_json=COALESCE(excluded.context_json,exec_strategies.context_json),',
        'entry_price_signed=CASE WHEN exec_strategies.source=\'HEURISTIC\' AND excluded.entry_price_signed IS NOT NULL',
        'AND exec_strategies.closed_qty=0 AND exec_strategies.open_qty=excluded.open_qty THEN excluded.entry_price_signed',
        'ELSE exec_strategies.entry_price_signed END,',
        'open_basis_micros=CASE WHEN exec_strategies.source=\'HEURISTIC\' AND excluded.entry_price_signed IS NOT NULL',
        'AND exec_strategies.closed_qty=0 AND exec_strategies.open_qty=excluded.open_qty THEN excluded.open_basis_micros',
        'ELSE exec_strategies.open_basis_micros END,',
        'seed_entry_price_signed=CASE WHEN exec_strategies.source=\'HEURISTIC\' AND excluded.entry_price_signed IS NOT NULL',
        'AND exec_strategies.open_qty=excluded.open_qty THEN excluded.entry_price_signed ELSE exec_strategies.seed_entry_price_signed END,',
        'seed_basis_micros=CASE WHEN exec_strategies.source=\'HEURISTIC\' AND excluded.entry_price_signed IS NOT NULL',
        'AND exec_strategies.open_qty=excluded.open_qty THEN excluded.open_basis_micros ELSE exec_strategies.seed_basis_micros END',
        'WHERE exec_strategies.source=\'HEURISTIC\' OR excluded.source=\'LEDGER\'',
      ].join(' ')).run(input.env, input.strategyId, input.source, input.label ?? null, input.underlying, input.strategyType,
        input.expiration, initialQty, openQty, integer(input.openedAtUtcMs), input.status,
        price, basis, JSON.stringify(input.legs), context, initialQty, openQty, price, basis, input.status);
    });
  }

  public registerOrder(input: JournalOrder): void {
    this.transaction(() => {
      if (input.alpacaOrderId !== null) this.requireNewBrokerId(input.env, input.alpacaOrderId);
      const initialLimit = formatMicrosToDecimal(micros(input.initialLimitSigned));
      const t = integer(input.submittedAtUtcMs);
      this.db.prepare([
        'INSERT INTO exec_orders(order_id,env,strategy_id,action,root_alpaca_order_id,active_alpaca_order_id,',
        'client_order_id,qty,submitted_at_utc_ms,updated_at_utc_ms,mid_at_click_signed,natural_at_click_signed,',
        'initial_limit_signed,final_limit_signed,status,raw_legs_json,context_json)',
        'VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,COALESCE(?,(SELECT context_json FROM exec_strategies WHERE env=? AND strategy_id=?)))',
      ].join(' ')).run(input.orderId, input.env, input.strategyId, input.action, input.alpacaOrderId, input.alpacaOrderId,
        input.clientOrderId, integer(input.qty, 1), t, t, wire(input.midAtClickSigned), wire(input.naturalAtClickSigned),
        initialLimit, initialLimit, 'SUBMITTED', JSON.stringify(input.legs),
        input.contextSnapshot == null ? null : JSON.stringify(input.contextSnapshot), input.env, input.strategyId);
      this.insertEvent(input.orderId, { eventType: 'submitted', alpacaOrderId: input.alpacaOrderId, occurredAtUtcMs: t });
    });
  }

  private requireOrder(orderId: string): OrderRow {
    const row = this.db.prepare('SELECT * FROM exec_orders WHERE order_id=?').get(orderId) as unknown as OrderRow | undefined;
    if (row === undefined) throw new Error('JOURNAL_ORDER_NOT_FOUND');
    return row;
  }

  public getOrder(env: EnvMode, orderId: string): OrderRow | undefined {
    return this.db.prepare('SELECT * FROM exec_orders WHERE env=? AND order_id=?').get(env, orderId) as unknown as OrderRow | undefined;
  }

  public getOrderByBrokerId(env: EnvMode, brokerId: string): OrderRow | undefined {
    const id = this.brokerOwner(env, brokerId);
    return typeof id === 'string' ? this.getOrder(env, id) : undefined;
  }

  public getFillStreamQty(orderId: string, brokerId: string): number {
    const stream = this.getFillStream(orderId, brokerId);
    const row = this.db.prepare([
      'SELECT MAX(filled_qty) AS qty FROM exec_order_events WHERE order_id=? AND applied_fill=1',
      'AND (fill_stream_id=? OR (fill_stream_id IS NULL AND alpaca_order_id=?))',
    ].join(' ')).get(orderId, stream, stream);
    return Number(row?.['qty'] ?? 0);
  }

  private getFillStream(orderId: string, brokerId: string): string {
    const found = this.db.prepare([
      "SELECT fill_stream_id FROM exec_order_events WHERE order_id=? AND alpaca_order_id=? AND event_type IN ('submitted','replaced')",
    ].join(' ')).get(orderId, brokerId)?.['fill_stream_id'];
    return typeof found === 'string' ? found : brokerId;
  }

  private brokerOwner(env: EnvMode, brokerId: string) {
    return this.db.prepare([
      'SELECT e.order_id FROM exec_order_events e JOIN exec_orders o USING(order_id)',
      'WHERE o.env=? AND e.alpaca_order_id=? AND e.event_type IN (\'submitted\',\'replaced\') LIMIT 1',
    ].join(' ')).get(env, brokerId)?.['order_id'];
  }

  private requireNewBrokerId(env: EnvMode, brokerId: string): void {
    if (brokerId === '' || this.brokerOwner(env, brokerId) !== undefined) throw new Error('DUPLICATE_BROKER_ORDER_ID');
  }

  private insertEvent(orderId: string, event: JournalOrderEvent, appliedFill = false, fillStream?: string): void {
    this.db.prepare([
      'INSERT INTO exec_order_events(order_id,alpaca_order_id,event_type,alpaca_status,limit_price_signed,',
      'filled_qty,avg_fill_price_signed,occurred_at_utc_ms,applied_fill,fill_stream_id) VALUES(?,?,?,?,?,?,?,?,?,?)',
    ].join(' ')).run(orderId, event.alpacaOrderId ?? null, event.eventType, event.status ?? null,
      wire(event.limitSigned ?? null), event.filledQty == null ? null : integer(event.filledQty),
      wire(event.avgFillPriceSigned ?? null), integer(event.occurredAtUtcMs), Number(appliedFill), fillStream ?? null);
  }

  public appendOrderEvent(orderId: string, event: JournalOrderEvent): void {
    this.transaction(() => {
      if (['submitted', 'replaced', 'filled', 'partial_fill'].includes(event.eventType)) {
        throw new Error('RESERVED_JOURNAL_EVENT');
      }
      const order = this.requireOrder(orderId);
      if (event.alpacaOrderId != null && this.brokerOwner(order.env, event.alpacaOrderId) !== orderId) {
        throw new Error('UNKNOWN_BROKER_ORDER_ID');
      }
      const terminal = terminalStatus(event.status ?? event.eventType);
      if (event.alpacaOrderId != null && event.alpacaOrderId === order.active_alpaca_order_id && terminal !== null
          && order.filled_qty < order.qty) {
        this.db.prepare('UPDATE exec_orders SET status=?,updated_at_utc_ms=? WHERE order_id=?')
          .run(terminal, Math.max(integer(event.occurredAtUtcMs), order.updated_at_utc_ms), orderId);
      }
      this.insertEvent(orderId, event);
    });
  }

  public recordSuccessorConflict(orderId: string, details: Omit<JournalOrderEvent, 'eventType'>): void {
    this.transaction(() => {
      this.requireOrder(orderId);
      this.insertEvent(orderId, { ...details, eventType: 'successor_conflict' });
    });
  }

  public listOrderEvents(orderId: string) {
    return this.db.prepare('SELECT * FROM exec_order_events WHERE order_id=? ORDER BY event_seq').all(orderId);
  }

  public replaceOrderChain(orderId: string, newAlpacaOrderId: string, newLimitSigned: string, stepCount: number,
    occurredAtUtcMs?: number, successor?: {
      readonly predecessorId: string; readonly clientId: string | null;
      readonly canceledRemainderQty?: number; readonly inheritFills?: boolean;
    }): void {
    this.transaction(() => {
      const order = this.requireOrder(orderId);
      if (order.active_alpaca_order_id === newAlpacaOrderId && order.walker_steps === stepCount) return;
      const remainder = successor?.canceledRemainderQty;
      if (integer(stepCount, 1) <= order.walker_steps || order.filled_qty === order.qty
          || (successor !== undefined && successor.predecessorId !== order.active_alpaca_order_id)
          || (remainder === undefined ? terminalStatus(order.status) !== null
            : order.status !== 'CANCELED' || integer(remainder, 1) !== order.qty - order.filled_qty)) {
        throw new Error('INVALID_ORDER_REPLACEMENT');
      }
      this.requireNewBrokerId(order.env, newAlpacaOrderId);
      const t = occurredAtUtcMs === undefined ? order.updated_at_utc_ms : Math.max(integer(occurredAtUtcMs), order.updated_at_utc_ms);
      const stream = successor?.inheritFills === true ? this.getFillStream(orderId, successor.predecessorId) : undefined;
      const status = remainder === undefined ? order.status : order.filled_qty === 0 ? 'SUBMITTED' : 'PARTIALLY_FILLED';
      const limit = wire(newLimitSigned);
      this.db.prepare([
        'UPDATE exec_orders SET root_alpaca_order_id=COALESCE(root_alpaca_order_id,?),active_alpaca_order_id=?,',
        'final_limit_signed=?,walker_steps=?,updated_at_utc_ms=?,status=?,active_client_order_id=? WHERE order_id=?',
      ].join(' ')).run(newAlpacaOrderId, newAlpacaOrderId, limit, stepCount, t, status, successor?.clientId ?? null, orderId);
      this.insertEvent(orderId, { eventType: 'replaced', alpacaOrderId: newAlpacaOrderId,
        limitSigned: limit, occurredAtUtcMs: t }, false, stream);
    });
  }

  public recordFill(orderId: string, fill: JournalFill): boolean {
    return this.transaction(() => {
      const order = this.requireOrder(orderId);
      if (this.brokerOwner(order.env, fill.alpacaOrderId) !== orderId) throw new Error('UNKNOWN_BROKER_ORDER_ID');
      const stream = this.getFillStream(orderId, fill.alpacaOrderId);
      const prior = this.db.prepare([
        'SELECT filled_qty, avg_fill_price_signed, occurred_at_utc_ms FROM exec_order_events',
        'WHERE order_id=? AND (fill_stream_id=? OR (fill_stream_id IS NULL AND alpaca_order_id=?))',
        'AND applied_fill=1 ORDER BY filled_qty DESC,event_seq DESC LIMIT 1',
      ].join(' ')).get(orderId, stream, stream) as {
        filled_qty: number; avg_fill_price_signed: string; occurred_at_utc_ms: number;
      } | undefined;
      const legFilled = integer(fill.filledQty, 1);
      const brokerTime = integer(fill.occurredAtUtcMs);
      const deltaQty = legFilled - (prior?.filled_qty ?? 0);
      if (deltaQty <= 0) {
        if (prior === undefined || deltaQty === 0 || brokerTime >= prior.occurred_at_utc_ms) return false;
        const duplicate = this.db.prepare([
          'SELECT 1 FROM exec_order_events WHERE order_id=? AND (fill_stream_id=? OR (fill_stream_id IS NULL AND alpaca_order_id=?))',
          'AND applied_fill=1 AND filled_qty=?',
        ].join(' ')).get(orderId, stream, stream, legFilled);
        if (duplicate !== undefined) return false;
        this.insertEvent(orderId, { eventType: 'partial_fill', alpacaOrderId: fill.alpacaOrderId,
          status: 'PARTIALLY_FILLED', filledQty: legFilled, avgFillPriceSigned: fill.avgFillPriceSigned,
          occurredAtUtcMs: brokerTime }, true, stream);
        this.replayStrategyFills(order.env, order.strategy_id);
        return true;
      }
      const filled = integer(order.filled_qty + deltaQty);
      if (filled > order.qty) throw new Error('FILL_EXCEEDS_ORDER_QTY');
      const t = Math.max(brokerTime, order.updated_at_utc_ms);
      const priorCash = prior === undefined ? 0n : micros(prior.avg_fill_price_signed) * BigInt(prior.filled_qty);
      const cash = (priorCash - micros(fill.avgFillPriceSigned) * BigInt(legFilled)) * 100n;
      const executionCash = BigInt(order.execution_cash_micros) + cash;
      const avg = divide(-executionCash, 100n * BigInt(filled));
      const mid = micros(order.mid_at_click_signed);
      const slippage = mid * BigInt(filled) * 100n + executionCash;
      const bp = mid === 0n ? null : formatMicrosToDecimal(divide(slippage * 100_000_000n,
        (mid < 0n ? -mid : mid) * BigInt(filled)));
      const status = filled === order.qty ? 'FILLED' : terminalStatus(order.status) ?? 'PARTIALLY_FILLED';
      const strategyHistory = this.db.prepare([
        'SELECT max(e.occurred_at_utc_ms) AS latest FROM exec_order_events e JOIN exec_orders o USING(order_id)',
        'WHERE o.env=? AND o.strategy_id=? AND e.applied_fill=1',
      ].join(' ')).get(order.env, order.strategy_id)?.['latest'];
      this.db.prepare([
        'UPDATE exec_orders SET filled_qty=?,avg_fill_price_signed=?,slippage_vs_mid_usd=?,slippage_vs_mid_bps=?,',
        'status=?,updated_at_utc_ms=?,execution_cash_micros=? WHERE order_id=?',
      ].join(' ')).run(filled, formatMicrosToDecimal(avg), formatMicrosToDecimal(slippage),
        bp, status, t, String(executionCash), orderId);
      this.insertEvent(orderId, { eventType: status === 'FILLED' ? 'filled' : 'partial_fill', alpacaOrderId: fill.alpacaOrderId,
        status, filledQty: legFilled, avgFillPriceSigned: fill.avgFillPriceSigned, occurredAtUtcMs: brokerTime }, true, stream);
      if (typeof strategyHistory === 'number' && brokerTime <= strategyHistory) {
        this.replayStrategyFills(order.env, order.strategy_id);
      } else {
        this.applyStrategyFill(order, deltaQty, cash, brokerTime);
      }
      return true;
    });
  }

  private replayStrategyFills(env: EnvMode, strategyId: string): void {
    this.db.prepare([
      'UPDATE exec_strategies SET initial_qty=seed_initial_qty,open_qty=seed_open_qty,status=seed_status,',
      'entry_price_signed=seed_entry_price_signed,open_basis_micros=seed_basis_micros,open_basis_denominator=\'1\',',
      'closed_basis_micros=\'0\',closed_basis_denominator=\'1\',closed_qty=0,exit_cash_micros=\'0\',',
      'closed_at_utc_ms=NULL,exit_price_signed=NULL,realized_pnl_usd=NULL WHERE env=? AND strategy_id=?',
    ].join(' ')).run(env, strategyId);
    const events = this.db.prepare([
      'SELECT o.action,coalesce(e.fill_stream_id,e.alpaca_order_id) AS fill_stream,e.filled_qty,e.avg_fill_price_signed,e.occurred_at_utc_ms',
      'FROM exec_order_events e JOIN exec_orders o USING(order_id) WHERE o.env=? AND o.strategy_id=? AND e.applied_fill=1',
      'ORDER BY e.occurred_at_utc_ms, CASE o.action WHEN \'OPEN\' THEN 0 ELSE 1 END, e.filled_qty, e.event_seq',
    ].join(' ')).all(env, strategyId) as unknown as readonly {
      readonly action: OrderAction; readonly fill_stream: string;
      readonly filled_qty: number; readonly avg_fill_price_signed: string; readonly occurred_at_utc_ms: number;
    }[];
    const previousById = new Map<string, { qty: number; notional: bigint }>();
    for (const event of events) {
      const qty = event.filled_qty;
      const notional = micros(event.avg_fill_price_signed) * BigInt(qty);
      const previous = previousById.get(event.fill_stream);
      const delta = qty - (previous?.qty ?? 0);
      if (delta <= 0) continue;
      const cash = ((previous?.notional ?? 0n) - notional) * 100n;
      this.applyStrategyFill({ env, strategy_id: strategyId, action: event.action }, delta, cash, event.occurred_at_utc_ms);
      previousById.set(event.fill_stream, { qty, notional });
    }
  }

  private applyStrategyFill(order: Pick<OrderRow, 'env' | 'strategy_id' | 'action'>,
    quantity: number, cash: bigint, t: number): void {
    const strategy = this.getStrategy(order.env, order.strategy_id) as unknown as StrategyRow | undefined;
    if (strategy === undefined) throw new Error('JOURNAL_STRATEGY_NOT_FOUND');
    const basis = strategy.open_basis_micros === null ? null : BigInt(strategy.open_basis_micros);
    const denominator = BigInt(strategy.open_basis_denominator);
    if (order.action === 'OPEN') {
      const openQty = integer(strategy.open_qty + quantity);
      const initialQty = Math.max(strategy.initial_qty, integer(openQty + strategy.closed_qty));
      const nextBasis = basis === null ? null : basis + cash * denominator;
      const basisPrice = nextBasis === null ? null
        : formatMicrosToDecimal(divide(nextBasis, denominator * BigInt(openQty) * 100n));
      this.db.prepare([
        'UPDATE exec_strategies SET open_qty=?,initial_qty=?,entry_price_signed=?,open_basis_micros=?,',
        'status=?,source=\'LEDGER\',closed_at_utc_ms=NULL WHERE env=? AND strategy_id=?',
      ].join(' ')).run(openQty, initialQty, basisPrice, nextBasis?.toString() ?? null,
        strategy.closed_qty > 0 ? 'PARTIALLY_CLOSED' : 'OPEN', order.env, order.strategy_id);
      return;
    }

    const remaining = strategy.open_qty - quantity;
    if (remaining < 0) throw new Error('FILL_EXCEEDS_STRATEGY_QTY');
    const baseDen = denominator * BigInt(strategy.open_qty);
    const [nextBasis, nextDen] = basis === null ? [null, 1n] : reduceRatio(basis * BigInt(remaining), baseDen);
    const [closedBasis, closedDen] = basis === null || strategy.closed_basis_micros === null ? [null, 1n]
      : addRatio(BigInt(strategy.closed_basis_micros), BigInt(strategy.closed_basis_denominator),
        basis * BigInt(quantity), baseDen);
    const closed = integer(strategy.closed_qty + quantity);
    const exitCash = BigInt(strategy.exit_cash_micros) + cash;
    const pnl = closedBasis === null ? null
      : formatMicrosToDecimal(divide(closedBasis + exitCash * closedDen, closedDen));
    this.db.prepare([
      'UPDATE exec_strategies SET open_qty=?,open_basis_micros=?,open_basis_denominator=?,closed_basis_micros=?,',
      'closed_basis_denominator=?,closed_qty=?,exit_cash_micros=?,exit_price_signed=?,',
      'realized_pnl_usd=?,status=?,source=\'LEDGER\',closed_at_utc_ms=? WHERE env=? AND strategy_id=?',
    ].join(' ')).run(remaining, nextBasis?.toString() ?? null, String(nextDen), closedBasis?.toString() ?? null,
      String(closedDen), closed, String(exitCash),
      formatMicrosToDecimal(divide(exitCash, BigInt(closed) * 100n)), pnl,
      remaining === 0 ? 'CLOSED' : 'PARTIALLY_CLOSED', remaining === 0 ? t : null, order.env, order.strategy_id);
  }

  public upsertRule(rule: SyntheticRuleInput, nowUtcMs: number): void {
    this.transaction(() => {
      const t = integer(nowUtcMs);
      if (rule.mode === 'AUTO_EXEC' && rule.autoExecConfirmedAtUtcMs === null) {
        throw new Error('AUTO_EXEC_REQUIRES_CONFIRMATION');
      }
      const confirmation = rule.autoExecConfirmedAtUtcMs === null ? null : integer(rule.autoExecConfirmedAtUtcMs, 1);
      this.db.prepare([
        'INSERT INTO exec_rules(env,rule_id,strategy_id,enabled,mode,auto_exec_confirmed_at_utc_ms,tp_close_debit_abs,',
        'sl_close_debit_abs,structural_anchor,structural_direction,structural_timeframe,debounce_seconds,created_at_utc_ms,',
        'updated_at_utc_ms,structural_level,walker_config_json,watch_revision)',
        'VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(env,rule_id) DO UPDATE SET',
        'last_evaluated_bar_open_sec=CASE WHEN exec_rules.strategy_id IS excluded.strategy_id',
        'AND exec_rules.structural_anchor IS excluded.structural_anchor AND exec_rules.structural_level IS excluded.structural_level',
        'AND exec_rules.structural_timeframe IS excluded.structural_timeframe',
        'AND exec_rules.structural_direction IS excluded.structural_direction THEN exec_rules.last_evaluated_bar_open_sec ELSE NULL END,',
        'structural_level=excluded.structural_level,walker_config_json=excluded.walker_config_json,watch_revision=excluded.watch_revision,',
        'disabled_reason=NULL,last_notice_code=NULL,last_notice_at_utc_ms=NULL,',
        'strategy_id=excluded.strategy_id,enabled=excluded.enabled,mode=excluded.mode,',
        'auto_exec_confirmed_at_utc_ms=excluded.auto_exec_confirmed_at_utc_ms,tp_close_debit_abs=excluded.tp_close_debit_abs,',
        'sl_close_debit_abs=excluded.sl_close_debit_abs,structural_anchor=excluded.structural_anchor,',
        'structural_direction=excluded.structural_direction,structural_timeframe=excluded.structural_timeframe,',
        'debounce_seconds=excluded.debounce_seconds,updated_at_utc_ms=excluded.updated_at_utc_ms',
        'WHERE exec_rules.triggered_branch IS NULL',
      ].join(' ')).run(rule.env, rule.ruleId, rule.strategyId, Number(rule.enabled), rule.mode, confirmation,
        optionalPositive(rule.tpCloseDebitAbs), optionalPositive(rule.slCloseDebitAbs), rule.structural?.anchor ?? null,
        rule.structural?.direction ?? null, rule.structural?.timeframe ?? null, integer(rule.debounceSeconds), t, t,
        optionalPositive(rule.structural?.level ?? null), rule.walkerConfig == null ? null : JSON.stringify(rule.walkerConfig), randomUUID());
    });
  }

  public getRule(env: EnvMode, ruleId: string) {
    return this.db.prepare('SELECT * FROM exec_rules WHERE env=? AND rule_id=?').get(env, ruleId);
  }

  public listRules(env: EnvMode) {
    return this.db.prepare('SELECT * FROM exec_rules WHERE env=? ORDER BY rule_id').all(env);
  }

  public listWatchedRules(env: EnvMode): readonly WatchedRule[] {
    return this.db.prepare('SELECT * FROM exec_rules WHERE env=? AND enabled=1 AND triggered_branch IS NULL ORDER BY rule_id')
      .all(env) as unknown as WatchedRule[];
  }

  public disableOrphanedRule(rule: WatchedRule, nowUtcMs: number): boolean {
    const time = integer(nowUtcMs);
    return this.transaction(() => this.db.prepare([
      "UPDATE exec_rules SET enabled=0,updated_at_utc_ms=?,disabled_reason='AUTO_DISABLED_NO_OPEN_POSITION',",
      "last_notice_code='AUTO_DISABLED_NO_OPEN_POSITION',last_notice_at_utc_ms=?",
      'WHERE env=? AND rule_id=? AND watch_revision IS ? AND enabled=1 AND triggered_branch IS NULL',
    ].join(' ')).run(time, time, rule.env, rule.rule_id, rule.watch_revision).changes === 1);
  }

  public recordRuleNotice(rule: WatchedRule, code: string, nowUtcMs: number): boolean {
    return this.transaction(() => this.db.prepare([
      'UPDATE exec_rules SET last_notice_code=?,last_notice_at_utc_ms=?',
      'WHERE env=? AND rule_id=? AND watch_revision IS ?',
    ].join(' ')).run(code, integer(nowUtcMs), rule.env, rule.rule_id, rule.watch_revision).changes === 1);
  }

  public deleteRule(env: EnvMode, ruleId: string): boolean {
    return this.transaction(() => this.db.prepare('DELETE FROM exec_rules WHERE env=? AND rule_id=?').run(env, ruleId).changes === 1);
  }

  public markRuleBarEvaluated(env: EnvMode, ruleId: string, barOpenSec: number, revision?: string | null): boolean {
    const bar = integer(barOpenSec, 1);
    if (bar >= 10_000_000_000) throw new Error('INVALID_RULE_BAR_SECONDS');
    return this.transaction(() => this.db.prepare([
      'UPDATE exec_rules SET last_evaluated_bar_open_sec=? WHERE env=? AND rule_id=? AND enabled=1',
      'AND (last_evaluated_bar_open_sec IS NULL OR last_evaluated_bar_open_sec < ?)',
      'AND (?=0 OR watch_revision IS ?)',
    ].join(' ')).run(bar, env, ruleId, bar, Number(revision !== undefined), revision ?? null).changes === 1);
  }

  public claimRuleTriggerAtomic(env: EnvMode, ruleId: string, branch: RuleBranch, nowUtcMs: number,
    guard?: { readonly revision: string | null; readonly barOpenSec?: number }): boolean {
    const t = integer(nowUtcMs);
    const bar = guard?.barOpenSec === undefined ? null : integer(guard.barOpenSec, 1);
    if (bar !== null && (branch !== 'STRUCTURAL' || bar > Math.floor(t / 1000))) throw new Error('INVALID_RULE_BAR_SECONDS');
    return this.transaction(() => this.db.prepare([
      'UPDATE exec_rules SET triggered_branch=?,triggered_at_utc_ms=?,enabled=0,updated_at_utc_ms=?,',
      'last_evaluated_bar_open_sec=COALESCE(?,last_evaluated_bar_open_sec)',
      'WHERE env=? AND rule_id=? AND enabled=1 AND triggered_branch IS NULL',
      'AND (mode!=\'AUTO_EXEC\' OR auto_exec_confirmed_at_utc_ms <= ?)',
      'AND (?=0 OR watch_revision IS ?)',
      'AND (? IS NULL OR last_evaluated_bar_open_sec IS NULL OR last_evaluated_bar_open_sec < ?)',
      'AND CASE ? WHEN \'TP\' THEN tp_close_debit_abs IS NOT NULL WHEN \'SL\' THEN sl_close_debit_abs IS NOT NULL',
      'WHEN \'STRUCTURAL\' THEN structural_anchor IS NOT NULL ELSE 0 END',
    ].join(' ')).run(branch, t, t, bar, env, ruleId, t, Number(guard !== undefined), guard?.revision ?? null, bar, bar, branch).changes === 1);
  }

  public listJournal(env: EnvMode, page: { readonly limit: number; readonly offset: number }) {
    const limit = integer(page.limit, 1);
    const offset = integer(page.offset);
    if (limit > 500) throw new Error('INVALID_JOURNAL_PAGE');
    // A single SELECT keeps the aggregate and page on the same SQLite read snapshot.
    const rows = this.db.prepare('SELECT * FROM exec_orders WHERE env=? ORDER BY submitted_at_utc_ms DESC, order_id DESC')
      .iterate(env) as unknown as Iterable<OrderRow>;
    const entries: OrderRow[] = [];
    let count = 0;
    let totalUsd = 0n;
    let bpsNumerator = 0n;
    let bpsDenominator = 1n;
    let fills = 0;
    let bpsCount = 0;
    let completed = 0;
    let steps = 0n;
    let atOrBetter = 0n;
    let completedUsd = 0n;
    let completedBpsNumerator = 0n;
    let completedBpsDenominator = 1n;
    let completedBpsCount = 0;
    for (const row of rows) {
      if (count >= offset && entries.length < limit) entries.push(row);
      count++;
      if (row.slippage_vs_mid_usd === null) continue;
      const slippage = micros(row.slippage_vs_mid_usd);
      totalUsd += slippage;
      fills++;
      const mid = micros(row.mid_at_click_signed);
      if (row.status === 'FILLED') {
        completed++;
        completedUsd += slippage;
        steps += BigInt(row.walker_steps);
        if (slippage >= 0n) atOrBetter++;
        if (mid !== 0n) {
          [completedBpsNumerator, completedBpsDenominator] = addRatio(completedBpsNumerator, completedBpsDenominator,
            slippage * 100_000_000n, (mid < 0n ? -mid : mid) * BigInt(row.filled_qty));
          completedBpsCount++;
        }
      }
      if (mid !== 0n) {
        [bpsNumerator, bpsDenominator] = addRatio(bpsNumerator, bpsDenominator, slippage * 100_000_000n,
          (mid < 0n ? -mid : mid) * BigInt(row.filled_qty));
        bpsCount++;
      }
    }
    return { entries, total: count, metrics: { ordersWithFills: fills, slippageTotalUsd: formatMicrosToDecimal(totalUsd),
      slippageMeanBps: bpsCount === 0 ? null : formatMicrosToDecimal(divide(bpsNumerator, bpsDenominator * BigInt(bpsCount))),
      totalFilledOrders: completed, netSlippageVsMidUsd: formatMicrosToDecimal(completedUsd),
      meanSlippageBps: completedBpsCount === 0 ? null
        : formatMicrosToDecimal(divide(completedBpsNumerator, completedBpsDenominator * BigInt(completedBpsCount))),
      avgWalkerSteps: completed === 0 ? null : Number(steps) / completed,
      pctFilledAtOrBetterThanMid: completed === 0 ? null : Number(atOrBetter) * 100 / completed } };
  }
}
