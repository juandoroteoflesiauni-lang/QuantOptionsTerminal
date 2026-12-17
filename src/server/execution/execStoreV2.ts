import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import type {
  AssetClass,
  BrokerExecutionLegFill,
  BrokerPositionSnapshot,
  BrokerVenue,
  CanonicalOrderState,
  ExerciseStyle,
  FeeBreakdownMicros,
  Micros,
  NativeOrderCondition,
  NormalizedBrokerError,
  NormalizedOrderLeg,
  OrderTimeInForce,
  RoutingPolicy,
} from '../../core/execution/brokerContract.js';
import type { ShadowVenue } from '../../core/execution/shadowMetrics.js';
import { validateTrailingTpConfig } from '../../core/execution/advancedRules.js';
import type { LimitWalkerConfigDto, OrderAction } from '../../core/execution/types.js';

export type ExecStrategyStatusV2 = 'PENDING_OPEN' | 'OPEN' | 'PARTIALLY_CLOSED' | 'CLOSED' | 'CANCELED';
export type PositionLotStatusV2 = 'OPEN' | 'CLOSED' | 'ASSIGNED' | 'EXERCISED' | 'EXPIRED';
export type RuleKindV2 = 'BRACKET' | 'TRAILING_TP' | 'SPOT_TRIGGER';
export type RuleTriggerModeV2 = 'TICK_SPOT' | 'BAR_CLOSE' | 'COMBO_MARK';
export type RuleStatusV2 = 'ARMED' | 'TRIGGERED' | 'CANCELED_OCO' | 'DISABLED';
export type TriggeredRuleBranchV2 = 'TP' | 'SL' | 'STRUCTURAL' | 'TRAILING_TP';
export type RuleModeV2 = 'ALERT_ONLY' | 'SEMI_AUTO' | 'AUTO_EXEC';

export interface UpsertRuleV2Input {
  readonly ruleId: string;
  readonly venue: BrokerVenue;
  readonly strategyId: string;
  readonly ocaGroupId?: string | null;
  readonly enabled: boolean;
  readonly mode: RuleModeV2;
  readonly autoExecConfirmedAtUtcMs?: number | null;
  readonly ruleKind: RuleKindV2;
  readonly triggerMode: RuleTriggerModeV2;
  readonly ruleQty?: number | null;
  readonly tpCloseDebitMicros?: Micros | null;
  readonly slCloseDebitMicros?: Micros | null;
  readonly highWaterMarkMicros?: Micros | null;
  readonly activationProfitMicros?: Micros;
  readonly trailingArmed?: boolean;
  readonly trailingOffsetMicros?: Micros | null;
  readonly trailingPctBps?: number | null;
  readonly structuralAnchor?: string | null;
  readonly structuralDirection?: 'ABOVE' | 'BELOW' | null;
  readonly structuralTimeframe?: '1m' | '5m' | '15m' | '1h' | null;
  readonly structuralLevelMicros?: Micros | null;
  readonly debounceMs?: number;
  readonly hysteresisBps?: number;
  readonly walkerConfig?: LimitWalkerConfigDto | null;
  readonly legs: readonly NormalizedOrderLeg[];
  readonly underlying: string;
  readonly status?: RuleStatusV2;
  readonly nowUtcMs: number;
}

export interface RuleRecordV2 {
  readonly ruleId: string;
  readonly venue: BrokerVenue;
  readonly strategyId: string;
  readonly ocaGroupId: string | null;
  readonly enabled: boolean;
  readonly mode: RuleModeV2;
  readonly autoExecConfirmedAtUtcMs: number | null;
  readonly ruleKind: RuleKindV2;
  readonly triggerMode: RuleTriggerModeV2;
  readonly ruleQty: number | null;
  readonly tpCloseDebitMicros: Micros | null;
  readonly slCloseDebitMicros: Micros | null;
  readonly highWaterMarkMicros: Micros | null;
  readonly activationProfitMicros: Micros;
  readonly trailingArmed: boolean;
  readonly trailingOffsetMicros: Micros | null;
  readonly trailingPctBps: number | null;
  readonly structuralAnchor: string | null;
  readonly structuralDirection: 'ABOVE' | 'BELOW' | null;
  readonly structuralTimeframe: '1m' | '5m' | '1h' | '15m' | null;
  readonly structuralLevelMicros: Micros | null;
  readonly debounceMs: number;
  readonly hysteresisBps: number;
  readonly lastEvaluatedBarOpenSec: number | null;
  readonly walkerConfig: LimitWalkerConfigDto | null;
  readonly legs: readonly NormalizedOrderLeg[];
  readonly underlying: string;
  readonly status: RuleStatusV2;
  readonly triggeredBranch: TriggeredRuleBranchV2 | null;
  readonly triggeredAtUtcMs: number | null;
  readonly lastNoticeCode: string | null;
  readonly lastNoticeAtUtcMs: number | null;
  readonly revision: number;
  readonly createdAtUtcMs: number;
  readonly updatedAtUtcMs: number;
}

export interface ClaimRuleTriggerV2Result {
  readonly claimed: boolean;
  readonly rule: RuleRecordV2 | undefined;
  readonly canceledSiblingRuleIds: readonly string[];
}

export interface OcaCanceledOrderRecord {
  readonly order: OrderRecordV2;
  readonly reserveReleasedMicros: Micros;
}

export interface AccountRecordV2 {
  readonly accountId: string;
  readonly venue: BrokerVenue;
  readonly cashBalanceMicros: Micros;
  readonly initialMarginReqMicros: Micros;
  readonly maintenanceMarginReqMicros: Micros;
  readonly openOrderReserveMicros: Micros;
  readonly updatedAtUtcMs: number;
}

export interface StrategyRecordV2 {
  readonly strategyId: string;
  readonly venue: BrokerVenue;
  readonly strategyType: string;
  readonly underlying: string;
  readonly multiplier: number;
  readonly openQty: number;
  readonly openNetDebitMicros: Micros;
  readonly realizedPnlMicros: Micros;
  readonly status: ExecStrategyStatusV2;
  readonly legs: readonly NormalizedOrderLeg[];
  readonly openedAtUtcMs: number;
  readonly updatedAtUtcMs: number;
}

export interface CreateOrderV2Input {
  readonly orderId: string;
  readonly clientOrderId: string;
  readonly venue: BrokerVenue;
  readonly strategyId?: string | null;
  readonly venueOrderId?: string | null;
  readonly action: OrderAction;
  readonly underlying: string;
  readonly qty: number;
  readonly limitNetDebitMicros: Micros;
  readonly timeInForce: OrderTimeInForce;
  readonly expireAtUtcMs?: number | null;
  readonly ocaGroupId?: string | null;
  readonly nativeConditions?: readonly NativeOrderCondition[] | null;
  readonly routingPolicy: RoutingPolicy;
  readonly legs: readonly NormalizedOrderLeg[];
  readonly stagedExitRules?: readonly UpsertRuleV2Input[] | null;
  readonly initialState?: CanonicalOrderState;
  readonly submittedAtUtcMs: number;
  readonly metadataPayload?: Readonly<Record<string, unknown>> | null;
}

export interface OrderRecordV2 {
  readonly orderId: string;
  readonly clientOrderId: string;
  readonly venue: BrokerVenue;
  readonly strategyId: string | null;
  readonly venueOrderId: string | null;
  readonly action: OrderAction;
  readonly underlying: string;
  readonly qty: number;
  readonly filledQty: number;
  readonly limitNetDebitMicros: Micros;
  readonly timeInForce: OrderTimeInForce;
  readonly expireAtUtcMs: number | null;
  readonly ocaGroupId: string | null;
  readonly nativeConditions: readonly NativeOrderCondition[] | null;
  readonly routingPolicy: RoutingPolicy;
  readonly legs: readonly NormalizedOrderLeg[];
  readonly stagedExitRules: readonly UpsertRuleV2Input[] | null;
  readonly stagedRulesArmedAtUtcMs: number | null;
  readonly state: CanonicalOrderState;
  readonly revision: number;
  readonly cumulativeFillNotionalPerUnitMicros: Micros;
  readonly avgFillNetDebitMicros: Micros | null;
  readonly totalFeeMicros: Micros;
  readonly cobAttempts: number;
  readonly cobBestAlpha: number | null;
  readonly error: NormalizedBrokerError | null;
  readonly submittedAtUtcMs: number;
  readonly updatedAtUtcMs: number;
}

export interface UpsertPositionLotV2Input {
  readonly lotId: string;
  readonly venue: BrokerVenue;
  readonly assetClass: AssetClass;
  readonly symbol: string;
  readonly underlying: string;
  readonly signedQty: bigint;
  readonly multiplier: number;
  readonly avgNetDebitPerUnitMicros: Micros;
  readonly totalCostMicros: Micros;
  readonly feesPaidMicros?: Micros;
  readonly expiration?: string | null;
  readonly optionType?: 'C' | 'P' | null;
  readonly strikeMicros?: Micros | null;
  readonly exerciseStyle?: ExerciseStyle | null;
  readonly isStandard: boolean;
  readonly strategyId?: string | null;
  readonly sourceExecutionId?: string | null;
  readonly status?: PositionLotStatusV2;
  readonly openedAtUtcMs: number;
  readonly closedAtUtcMs?: number | null;
  readonly updatedAtUtcMs?: number;
}

export interface PositionLotRecordV2 extends BrokerPositionSnapshot {
  readonly lotId: string;
  readonly venue: BrokerVenue;
  readonly totalCostMicros: Micros;
  readonly feesPaidMicros: Micros;
  readonly strategyId: string | null;
  readonly sourceExecutionId: string | null;
  readonly status: PositionLotStatusV2;
  readonly openedAtUtcMs: number;
  readonly closedAtUtcMs: number | null;
  readonly updatedAtUtcMs: number;
}

export interface FillRecordV2 {
  readonly executionId: string;
  readonly orderId: string;
  readonly clientOrderId: string;
  readonly venue: BrokerVenue;
  readonly occurredAtUtcMs: number;
  readonly filledQty: number;
  readonly fillNetDebitMicros: Micros;
  readonly fees: FeeBreakdownMicros;
  readonly legFills: readonly BrokerExecutionLegFill[];
}

export interface OrderEventRecordV2 {
  readonly eventSeq: number;
  readonly orderId: string;
  readonly eventType: string;
  readonly state: CanonicalOrderState;
  readonly payloadJson: string | null;
  readonly occurredAtUtcMs: number;
}

export interface RecordFillWithLotUpdatesInput {
  readonly executionId: string;
  readonly orderId: string;
  readonly filledQty: number;
  readonly fillNetDebitMicros: Micros;
  readonly fees: FeeBreakdownMicros;
  readonly legFills: readonly BrokerExecutionLegFill[];
  readonly occurredAtUtcMs: number;
  readonly upsertLots?: readonly UpsertPositionLotV2Input[];
  readonly accountUpdate?: AccountRecordV2;
  readonly strategyUpdate?: StrategyRecordV2;
  readonly extraStrategyUpserts?: readonly StrategyRecordV2[];
  readonly armStagedRules?: readonly UpsertRuleV2Input[];
}

export interface AssignOptionLotToEquityInput {
  readonly optionLotId: string;
  readonly nextOptionStatus: 'ASSIGNED' | 'EXERCISED';
  readonly equityLotId: string;
  readonly equitySignedQty: bigint;
  readonly strikeMicros: Micros;
  readonly equityFeesMicros: Micros;
  readonly occurredAtUtcMs: number;
}

export interface UpsertShadowComparisonV2Input {
  readonly comparisonId: string;
  readonly venue: ShadowVenue;
  readonly realOrderId: string;
  readonly simOrderId?: string | null;
  readonly strategyId?: string | null;
  readonly underlying: string;
  readonly legs: readonly NormalizedOrderLeg[];
  readonly qty: number;
  readonly limitNetDebitMicros: Micros;
  readonly submittedAtUtcMs: number;
  readonly realState: CanonicalOrderState;
  readonly simState: CanonicalOrderState;
  readonly realFilledQty?: number;
  readonly simFilledQty?: number;
  readonly realAvgFillNetDebitMicros?: Micros | null;
  readonly simAvgFillNetDebitMicros?: Micros | null;
  readonly realTotalFeeMicros?: Micros | null;
  readonly simTotalFeeMicros?: Micros | null;
  readonly realTtfMs?: number | null;
  readonly simTtfMs?: number | null;
  readonly updatedAtUtcMs?: number;
}

export interface ShadowComparisonRecordV2 {
  readonly comparisonId: string;
  readonly venue: ShadowVenue;
  readonly realOrderId: string;
  readonly simOrderId: string | null;
  readonly strategyId: string | null;
  readonly underlying: string;
  readonly legs: readonly NormalizedOrderLeg[];
  readonly qty: number;
  readonly limitNetDebitMicros: Micros;
  readonly submittedAtUtcMs: number;
  readonly realState: CanonicalOrderState;
  readonly simState: CanonicalOrderState;
  readonly realFilledQty: number;
  readonly simFilledQty: number;
  readonly realAvgFillNetDebitMicros: Micros | null;
  readonly simAvgFillNetDebitMicros: Micros | null;
  readonly realTotalFeeMicros: Micros | null;
  readonly simTotalFeeMicros: Micros | null;
  readonly realTtfMs: number | null;
  readonly simTtfMs: number | null;
  readonly updatedAtUtcMs: number;
}

const SCHEMA_V2_SQL = [
  'CREATE TABLE IF NOT EXISTS accounts_v2 (',
  '  account_id TEXT PRIMARY KEY NOT NULL,',
  '  venue TEXT NOT NULL,',
  '  cash_balance_micros INTEGER NOT NULL,',
  '  initial_margin_req_micros INTEGER NOT NULL,',
  '  maintenance_margin_req_micros INTEGER NOT NULL,',
  '  open_order_reserve_micros INTEGER NOT NULL,',
  '  updated_at_utc_ms INTEGER NOT NULL',
  ') STRICT;',
  'CREATE TABLE IF NOT EXISTS strategies_v2 (',
  '  strategy_id TEXT PRIMARY KEY NOT NULL,',
  '  venue TEXT NOT NULL,',
  '  strategy_type TEXT NOT NULL,',
  '  underlying TEXT NOT NULL,',
  '  multiplier INTEGER NOT NULL CHECK(multiplier > 0),',
  '  open_qty INTEGER NOT NULL CHECK(open_qty >= 0),',
  '  open_net_debit_micros INTEGER NOT NULL,',
  '  realized_pnl_micros INTEGER NOT NULL DEFAULT 0,',
  "  status TEXT NOT NULL CHECK(status IN ('PENDING_OPEN', 'OPEN', 'PARTIALLY_CLOSED', 'CLOSED', 'CANCELED')),",
  '  legs_json TEXT NOT NULL,',
  '  opened_at_utc_ms INTEGER NOT NULL,',
  '  updated_at_utc_ms INTEGER NOT NULL',
  ') STRICT;',
  'CREATE TABLE IF NOT EXISTS orders_v2 (',
  '  order_id TEXT PRIMARY KEY NOT NULL,',
  '  client_order_id TEXT NOT NULL UNIQUE,',
  '  venue TEXT NOT NULL,',
  '  strategy_id TEXT REFERENCES strategies_v2(strategy_id),',
  '  venue_order_id TEXT,',
  "  action TEXT NOT NULL CHECK(action IN ('OPEN', 'CLOSE', 'REDUCE', 'ROLL')),",
  '  underlying TEXT NOT NULL,',
  '  qty INTEGER NOT NULL CHECK(qty > 0),',
  '  filled_qty INTEGER NOT NULL DEFAULT 0 CHECK(filled_qty BETWEEN 0 AND qty),',
  '  limit_net_debit_micros INTEGER NOT NULL,',
  "  time_in_force TEXT NOT NULL CHECK(time_in_force IN ('DAY', 'GTC', 'IOC', 'GTD')),",
  '  expire_at_utc_ms INTEGER,',
  '  oca_group_id TEXT,',
  '  native_conditions_json TEXT,',
  '  routing_policy_json TEXT NOT NULL,',
  '  legs_json TEXT NOT NULL,',
  '  staged_exit_rules_json TEXT,',
  '  staged_rules_armed_at_utc_ms INTEGER,',
  '  state TEXT NOT NULL,',
  '  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),',
  '  cumulative_fill_notional_per_unit_micros INTEGER NOT NULL DEFAULT 0,',
  '  avg_fill_net_debit_micros INTEGER,',
  '  total_fee_micros INTEGER NOT NULL DEFAULT 0,',
  '  cob_attempts INTEGER NOT NULL DEFAULT 0 CHECK(cob_attempts >= 0),',
  '  cob_best_alpha REAL,',
  '  error_json TEXT,',
  '  submitted_at_utc_ms INTEGER NOT NULL,',
  '  updated_at_utc_ms INTEGER NOT NULL',
  ') STRICT;',
  'CREATE INDEX IF NOT EXISTS idx_orders_v2_oca ON orders_v2(oca_group_id);',
  'CREATE INDEX IF NOT EXISTS idx_orders_v2_state ON orders_v2(venue, state, updated_at_utc_ms DESC);',
  'CREATE TABLE IF NOT EXISTS fills_v2 (',
  '  execution_id TEXT PRIMARY KEY NOT NULL,',
  '  order_id TEXT NOT NULL REFERENCES orders_v2(order_id),',
  '  client_order_id TEXT NOT NULL,',
  '  venue TEXT NOT NULL,',
  '  occurred_at_utc_ms INTEGER NOT NULL,',
  '  filled_qty INTEGER NOT NULL CHECK(filled_qty > 0),',
  '  fill_net_debit_micros INTEGER NOT NULL,',
  '  commission_base_micros INTEGER NOT NULL,',
  '  exchange_fee_micros INTEGER NOT NULL,',
  '  occ_fee_micros INTEGER NOT NULL,',
  '  orf_fee_micros INTEGER NOT NULL,',
  '  cat_fee_micros INTEGER NOT NULL,',
  '  taf_fee_micros INTEGER NOT NULL,',
  '  sec31_fee_micros INTEGER NOT NULL,',
  '  regulatory_fee_micros INTEGER NOT NULL,',
  '  total_fee_micros INTEGER NOT NULL,',
  '  leg_fills_json TEXT NOT NULL',
  ') STRICT;',
  'CREATE INDEX IF NOT EXISTS idx_fills_v2_order ON fills_v2(order_id, occurred_at_utc_ms);',
  'CREATE TABLE IF NOT EXISTS positions_lots (',
  '  lot_id TEXT PRIMARY KEY NOT NULL,',
  '  venue TEXT NOT NULL,',
  "  asset_class TEXT NOT NULL CHECK(asset_class IN ('US_OPTION', 'US_EQUITY')),",
  '  symbol TEXT NOT NULL,',
  '  underlying TEXT NOT NULL,',
  '  signed_qty INTEGER NOT NULL,',
  '  multiplier INTEGER NOT NULL CHECK(multiplier > 0),',
  '  avg_net_debit_per_unit_micros INTEGER NOT NULL,',
  '  total_cost_micros INTEGER NOT NULL,',
  '  fees_paid_micros INTEGER NOT NULL DEFAULT 0,',
  '  expiration TEXT,',
  "  option_type TEXT CHECK(option_type IS NULL OR option_type IN ('C', 'P')),",
  '  strike_micros INTEGER,',
  "  exercise_style TEXT CHECK(exercise_style IS NULL OR exercise_style IN ('AMERICAN', 'EUROPEAN', 'EQUITY_SPOT')),",
  '  is_standard INTEGER NOT NULL CHECK(is_standard IN (0, 1)),',
  '  strategy_id TEXT REFERENCES strategies_v2(strategy_id),',
  '  source_execution_id TEXT REFERENCES fills_v2(execution_id),',
  "  status TEXT NOT NULL CHECK(status IN ('OPEN', 'CLOSED', 'ASSIGNED', 'EXERCISED', 'EXPIRED')),",
  '  opened_at_utc_ms INTEGER NOT NULL,',
  '  closed_at_utc_ms INTEGER,',
  '  updated_at_utc_ms INTEGER NOT NULL',
  ') STRICT;',
  'CREATE INDEX IF NOT EXISTS idx_lots_v2_lookup ON positions_lots(venue, asset_class, status, symbol);',
  'CREATE TABLE IF NOT EXISTS order_events_v2 (',
  '  event_seq INTEGER PRIMARY KEY,',
  '  order_id TEXT NOT NULL REFERENCES orders_v2(order_id),',
  '  event_type TEXT NOT NULL,',
  '  state TEXT NOT NULL,',
  '  payload_json TEXT,',
  '  occurred_at_utc_ms INTEGER NOT NULL',
  ') STRICT;',
  'CREATE INDEX IF NOT EXISTS idx_events_v2_order ON order_events_v2(order_id, event_seq);',
  'CREATE TABLE IF NOT EXISTS rules_v2 (',
  '  rule_id TEXT PRIMARY KEY NOT NULL,',
  '  venue TEXT NOT NULL,',
  '  strategy_id TEXT NOT NULL,',
  '  oca_group_id TEXT,',
  '  enabled INTEGER NOT NULL CHECK(enabled IN (0, 1)),',
  "  mode TEXT NOT NULL CHECK(mode IN ('ALERT_ONLY', 'SEMI_AUTO', 'AUTO_EXEC')),",
  '  auto_exec_confirmed_at_utc_ms INTEGER,',
  "  rule_kind TEXT NOT NULL CHECK(rule_kind IN ('BRACKET', 'TRAILING_TP', 'SPOT_TRIGGER')),",
  "  trigger_mode TEXT NOT NULL CHECK(trigger_mode IN ('TICK_SPOT', 'BAR_CLOSE', 'COMBO_MARK')),",
  '  rule_qty INTEGER CHECK(rule_qty IS NULL OR rule_qty > 0),',
  '  tp_close_debit_micros INTEGER,',
  '  sl_close_debit_micros INTEGER,',
  '  high_water_mark_micros INTEGER,',
  '  activation_profit_micros INTEGER NOT NULL DEFAULT 1 CHECK(activation_profit_micros >= 0),',
  '  trailing_armed INTEGER NOT NULL DEFAULT 0 CHECK(trailing_armed IN (0, 1)),',
  '  trailing_offset_micros INTEGER CHECK(trailing_offset_micros IS NULL OR trailing_offset_micros > 0),',
  '  trailing_pct_bps INTEGER CHECK(trailing_pct_bps IS NULL OR (trailing_pct_bps > 0 AND trailing_pct_bps < 10000)),',
  '  structural_anchor TEXT,',
  "  structural_direction TEXT CHECK(structural_direction IS NULL OR structural_direction IN ('ABOVE', 'BELOW')),",
  "  structural_timeframe TEXT CHECK(structural_timeframe IS NULL OR structural_timeframe IN ('1m', '5m', '15m', '1h')),",
  '  structural_level_micros INTEGER,',
  '  debounce_ms INTEGER NOT NULL DEFAULT 1500 CHECK(debounce_ms >= 0),',
  '  hysteresis_bps INTEGER NOT NULL DEFAULT 0 CHECK(hysteresis_bps >= 0 AND hysteresis_bps < 10000),',
  '  last_evaluated_bar_open_sec INTEGER,',
  '  walker_config_json TEXT,',
  '  legs_json TEXT NOT NULL,',
  '  underlying TEXT NOT NULL,',
  "  status TEXT NOT NULL CHECK(status IN ('ARMED', 'TRIGGERED', 'CANCELED_OCO', 'DISABLED')),",
  "  triggered_branch TEXT CHECK(triggered_branch IS NULL OR triggered_branch IN ('TP', 'SL', 'STRUCTURAL', 'TRAILING_TP')),",
  '  triggered_at_utc_ms INTEGER,',
  '  last_notice_code TEXT,',
  '  last_notice_at_utc_ms INTEGER,',
  '  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),',
  '  created_at_utc_ms INTEGER NOT NULL,',
  '  updated_at_utc_ms INTEGER NOT NULL',
  ') STRICT;',
  'CREATE INDEX IF NOT EXISTS idx_rules_v2_lookup ON rules_v2(venue, status, enabled, strategy_id);',
  'CREATE INDEX IF NOT EXISTS idx_rules_v2_oca ON rules_v2(oca_group_id, venue, status);',
  'CREATE TABLE IF NOT EXISTS shadow_comparisons_v2 (',
  '  comparison_id TEXT PRIMARY KEY NOT NULL,',
  "  venue TEXT NOT NULL CHECK(venue IN ('IBKR_PAPER', 'IBKR_LIVE')),",
  '  real_order_id TEXT NOT NULL UNIQUE,',
  '  sim_order_id TEXT,',
  '  strategy_id TEXT,',
  '  underlying TEXT NOT NULL,',
  '  legs_json TEXT NOT NULL,',
  '  qty INTEGER NOT NULL CHECK(qty > 0),',
  '  limit_net_debit_micros INTEGER NOT NULL,',
  '  submitted_at_utc_ms INTEGER NOT NULL,',
  '  real_state TEXT NOT NULL,',
  '  sim_state TEXT NOT NULL,',
  '  real_filled_qty INTEGER NOT NULL DEFAULT 0 CHECK(real_filled_qty >= 0),',
  '  sim_filled_qty INTEGER NOT NULL DEFAULT 0 CHECK(sim_filled_qty >= 0),',
  '  real_avg_fill_net_debit_micros INTEGER,',
  '  sim_avg_fill_net_debit_micros INTEGER,',
  '  real_total_fee_micros INTEGER,',
  '  sim_total_fee_micros INTEGER,',
  '  real_ttf_ms INTEGER,',
  '  sim_ttf_ms INTEGER,',
  '  updated_at_utc_ms INTEGER NOT NULL',
  ') STRICT;',
  'CREATE INDEX IF NOT EXISTS idx_shadow_v2_venue ON shadow_comparisons_v2(venue, submitted_at_utc_ms DESC);',
].join('\n');

const OPEN_STATES: readonly CanonicalOrderState[] = [
  'PENDING_NEW',
  'PRE_SUBMITTED',
  'WORKING',
  'PARTIALLY_FILLED',
  'PENDING_REPLACE',
  'PENDING_CANCEL',
];

function serializeBigIntJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    typeof v === 'bigint' ? { __bigint: v.toString() } : v,
  );
}

function parseBigIntJson(raw: string): unknown {
  return JSON.parse(raw, (_key, v: unknown) => {
    if (
      v !== null &&
      typeof v === 'object' &&
      '__bigint' in v &&
      typeof (v as { readonly __bigint?: unknown }).__bigint === 'string'
    ) {
      return BigInt((v as { readonly __bigint: string }).__bigint);
    }
    return v;
  });
}

function asBigInt(row: Record<string, SQLOutputValue>, col: string): bigint {
  const val = row[col];
  if (typeof val === 'bigint') {
    return val;
  }
  if (typeof val === 'number' && Number.isSafeInteger(val)) {
    return BigInt(val);
  }
  throw new Error(`INVALID_SQLITE_BIGINT:${col}`);
}

function asNullableBigInt(row: Record<string, SQLOutputValue>, col: string): bigint | null {
  const val = row[col];
  if (val === null || val === undefined) {
    return null;
  }
  return asBigInt(row, col);
}

function asSafeInt(row: Record<string, SQLOutputValue>, col: string): number {
  const big = asBigInt(row, col);
  const num = Number(big);
  if (!Number.isSafeInteger(num)) {
    throw new Error(`UNSAFE_SQLITE_INT:${col}`);
  }
  return num;
}

function asNullableSafeInt(row: Record<string, SQLOutputValue>, col: string): number | null {
  const val = row[col];
  if (val === null || val === undefined) {
    return null;
  }
  return asSafeInt(row, col);
}

function asString(row: Record<string, SQLOutputValue>, col: string): string {
  const val = row[col];
  if (typeof val === 'string') {
    return val;
  }
  throw new Error(`INVALID_SQLITE_TEXT:${col}`);
}

function asNullableString(row: Record<string, SQLOutputValue>, col: string): string | null {
  const val = row[col];
  if (val === null || val === undefined) {
    return null;
  }
  return asString(row, col);
}

function asNullableReal(row: Record<string, SQLOutputValue>, col: string): number | null {
  const val = row[col];
  if (val === null || val === undefined) {
    return null;
  }
  if (typeof val === 'number' && Number.isFinite(val)) {
    return val;
  }
  if (typeof val === 'bigint') {
    return Number(val);
  }
  throw new Error(`INVALID_SQLITE_REAL:${col}`);
}

export function resolveExecV2SqlitePath(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env['EXEC_V2_SQLITE_PATH']?.trim();
  if (explicit !== undefined && explicit !== '') {
    return explicit;
  }
  return env['VITEST'] === 'true' ? ':memory:' : 'data/execution/qot_exec_v2.sqlite';
}

function mapAccountRow(row: Record<string, SQLOutputValue>): AccountRecordV2 {
  return {
    accountId: asString(row, 'account_id'),
    venue: asString(row, 'venue') as BrokerVenue,
    cashBalanceMicros: asBigInt(row, 'cash_balance_micros'),
    initialMarginReqMicros: asBigInt(row, 'initial_margin_req_micros'),
    maintenanceMarginReqMicros: asBigInt(row, 'maintenance_margin_req_micros'),
    openOrderReserveMicros: asBigInt(row, 'open_order_reserve_micros'),
    updatedAtUtcMs: asSafeInt(row, 'updated_at_utc_ms'),
  };
}

function mapStrategyRow(row: Record<string, SQLOutputValue>): StrategyRecordV2 {
  return {
    strategyId: asString(row, 'strategy_id'),
    venue: asString(row, 'venue') as BrokerVenue,
    strategyType: asString(row, 'strategy_type'),
    underlying: asString(row, 'underlying'),
    multiplier: asSafeInt(row, 'multiplier'),
    openQty: asSafeInt(row, 'open_qty'),
    openNetDebitMicros: asBigInt(row, 'open_net_debit_micros'),
    realizedPnlMicros: asBigInt(row, 'realized_pnl_micros'),
    status: asString(row, 'status') as ExecStrategyStatusV2,
    legs: JSON.parse(asString(row, 'legs_json')) as readonly NormalizedOrderLeg[],
    openedAtUtcMs: asSafeInt(row, 'opened_at_utc_ms'),
    updatedAtUtcMs: asSafeInt(row, 'updated_at_utc_ms'),
  };
}

function mapOrderRow(row: Record<string, SQLOutputValue>): OrderRecordV2 {
  const conditionsRaw = asNullableString(row, 'native_conditions_json');
  const stagedRulesRaw = asNullableString(row, 'staged_exit_rules_json');
  const errorRaw = asNullableString(row, 'error_json');
  return {
    orderId: asString(row, 'order_id'),
    clientOrderId: asString(row, 'client_order_id'),
    venue: asString(row, 'venue') as BrokerVenue,
    strategyId: asNullableString(row, 'strategy_id'),
    venueOrderId: asNullableString(row, 'venue_order_id'),
    action: asString(row, 'action') as OrderAction,
    underlying: asString(row, 'underlying'),
    qty: asSafeInt(row, 'qty'),
    filledQty: asSafeInt(row, 'filled_qty'),
    limitNetDebitMicros: asBigInt(row, 'limit_net_debit_micros'),
    timeInForce: asString(row, 'time_in_force') as OrderTimeInForce,
    expireAtUtcMs: asNullableSafeInt(row, 'expire_at_utc_ms'),
    ocaGroupId: asNullableString(row, 'oca_group_id'),
    nativeConditions:
      conditionsRaw === null
        ? null
        : (JSON.parse(conditionsRaw) as readonly NativeOrderCondition[]),
    routingPolicy: parseBigIntJson(asString(row, 'routing_policy_json')) as RoutingPolicy,
    legs: JSON.parse(asString(row, 'legs_json')) as readonly NormalizedOrderLeg[],
    stagedExitRules:
      stagedRulesRaw === null
        ? null
        : (parseBigIntJson(stagedRulesRaw) as readonly UpsertRuleV2Input[]),
    stagedRulesArmedAtUtcMs: asNullableSafeInt(row, 'staged_rules_armed_at_utc_ms'),
    state: asString(row, 'state') as CanonicalOrderState,
    revision: asSafeInt(row, 'revision'),
    cumulativeFillNotionalPerUnitMicros: asBigInt(
      row,
      'cumulative_fill_notional_per_unit_micros',
    ),
    avgFillNetDebitMicros: asNullableBigInt(row, 'avg_fill_net_debit_micros'),
    totalFeeMicros: asBigInt(row, 'total_fee_micros'),
    cobAttempts: asSafeInt(row, 'cob_attempts'),
    cobBestAlpha: asNullableReal(row, 'cob_best_alpha'),
    error: errorRaw === null ? null : (JSON.parse(errorRaw) as NormalizedBrokerError),
    submittedAtUtcMs: asSafeInt(row, 'submitted_at_utc_ms'),
    updatedAtUtcMs: asSafeInt(row, 'updated_at_utc_ms'),
  };
}

function mapPositionLotRow(row: Record<string, SQLOutputValue>): PositionLotRecordV2 {
  const expiration = asNullableString(row, 'expiration');
  const optionType = asNullableString(row, 'option_type') as 'C' | 'P' | null;
  const strikeMicros = asNullableBigInt(row, 'strike_micros');
  const exerciseStyle = asNullableString(row, 'exercise_style') as ExerciseStyle | null;
  return {
    lotId: asString(row, 'lot_id'),
    positionId: asString(row, 'lot_id'),
    venue: asString(row, 'venue') as BrokerVenue,
    assetClass: asString(row, 'asset_class') as AssetClass,
    symbol: asString(row, 'symbol'),
    underlying: asString(row, 'underlying'),
    signedQty: asBigInt(row, 'signed_qty'),
    multiplier: asSafeInt(row, 'multiplier'),
    avgNetDebitPerUnitMicros: asBigInt(row, 'avg_net_debit_per_unit_micros'),
    totalCostMicros: asBigInt(row, 'total_cost_micros'),
    feesPaidMicros: asBigInt(row, 'fees_paid_micros'),
    marketValueMicros: null,
    unrealizedPnlMicros: null,
    ...(expiration !== null ? { expiration } : {}),
    ...(optionType !== null ? { optionType } : {}),
    ...(strikeMicros !== null ? { strikeMicros } : {}),
    ...(exerciseStyle !== null ? { exerciseStyle } : {}),
    isStandard: asSafeInt(row, 'is_standard') === 1,
    strategyId: asNullableString(row, 'strategy_id'),
    sourceExecutionId: asNullableString(row, 'source_execution_id'),
    status: asString(row, 'status') as PositionLotStatusV2,
    openedAtUtcMs: asSafeInt(row, 'opened_at_utc_ms'),
    closedAtUtcMs: asNullableSafeInt(row, 'closed_at_utc_ms'),
    updatedAtUtcMs: asSafeInt(row, 'updated_at_utc_ms'),
  };
}

function mapFillRow(row: Record<string, SQLOutputValue>): FillRecordV2 {
  const commissionBaseMicros = asBigInt(row, 'commission_base_micros');
  const exchangeFeeMicros = asBigInt(row, 'exchange_fee_micros');
  const occFeeMicros = asBigInt(row, 'occ_fee_micros');
  const orfFeeMicros = asBigInt(row, 'orf_fee_micros');
  const catFeeMicros = asBigInt(row, 'cat_fee_micros');
  const tafFeeMicros = asBigInt(row, 'taf_fee_micros');
  const sec31FeeMicros = asBigInt(row, 'sec31_fee_micros');
  const regulatoryFeeMicros = asBigInt(row, 'regulatory_fee_micros');
  const totalFeeMicros = asBigInt(row, 'total_fee_micros');
  return {
    executionId: asString(row, 'execution_id'),
    orderId: asString(row, 'order_id'),
    clientOrderId: asString(row, 'client_order_id'),
    venue: asString(row, 'venue') as BrokerVenue,
    occurredAtUtcMs: asSafeInt(row, 'occurred_at_utc_ms'),
    filledQty: asSafeInt(row, 'filled_qty'),
    fillNetDebitMicros: asBigInt(row, 'fill_net_debit_micros'),
    fees: {
      commissionBaseMicros,
      exchangeFeeMicros,
      occFeeMicros,
      orfFeeMicros,
      catFeeMicros,
      tafFeeMicros,
      sec31FeeMicros,
      regulatoryFeeMicros,
      totalFeeMicros,
    },
    legFills: parseBigIntJson(asString(row, 'leg_fills_json')) as readonly BrokerExecutionLegFill[],
  };
}

function mapEventRow(row: Record<string, SQLOutputValue>): OrderEventRecordV2 {
  return {
    eventSeq: asSafeInt(row, 'event_seq'),
    orderId: asString(row, 'order_id'),
    eventType: asString(row, 'event_type'),
    state: asString(row, 'state') as CanonicalOrderState,
    payloadJson: asNullableString(row, 'payload_json'),
    occurredAtUtcMs: asSafeInt(row, 'occurred_at_utc_ms'),
  };
}

function mapRuleV2Row(row: Record<string, SQLOutputValue>): RuleRecordV2 {
  const walkerJson = asNullableString(row, 'walker_config_json');
  return {
    ruleId: asString(row, 'rule_id'),
    venue: asString(row, 'venue') as BrokerVenue,
    strategyId: asString(row, 'strategy_id'),
    ocaGroupId: asNullableString(row, 'oca_group_id'),
    enabled: asSafeInt(row, 'enabled') === 1,
    mode: asString(row, 'mode') as RuleModeV2,
    autoExecConfirmedAtUtcMs: asNullableSafeInt(row, 'auto_exec_confirmed_at_utc_ms'),
    ruleKind: asString(row, 'rule_kind') as RuleKindV2,
    triggerMode: asString(row, 'trigger_mode') as RuleTriggerModeV2,
    ruleQty: asNullableSafeInt(row, 'rule_qty'),
    tpCloseDebitMicros: asNullableBigInt(row, 'tp_close_debit_micros'),
    slCloseDebitMicros: asNullableBigInt(row, 'sl_close_debit_micros'),
    highWaterMarkMicros: asNullableBigInt(row, 'high_water_mark_micros'),
    activationProfitMicros: asBigInt(row, 'activation_profit_micros'),
    trailingArmed: asSafeInt(row, 'trailing_armed') === 1,
    trailingOffsetMicros: asNullableBigInt(row, 'trailing_offset_micros'),
    trailingPctBps: asNullableSafeInt(row, 'trailing_pct_bps'),
    structuralAnchor: asNullableString(row, 'structural_anchor'),
    structuralDirection: asNullableString(row, 'structural_direction') as 'ABOVE' | 'BELOW' | null,
    structuralTimeframe: asNullableString(row, 'structural_timeframe') as '1m' | '5m' | '15m' | '1h' | null,
    structuralLevelMicros: asNullableBigInt(row, 'structural_level_micros'),
    debounceMs: asSafeInt(row, 'debounce_ms'),
    hysteresisBps: asSafeInt(row, 'hysteresis_bps'),
    lastEvaluatedBarOpenSec: asNullableSafeInt(row, 'last_evaluated_bar_open_sec'),
    walkerConfig: walkerJson === null ? null : (JSON.parse(walkerJson) as LimitWalkerConfigDto),
    legs: JSON.parse(asString(row, 'legs_json')) as readonly NormalizedOrderLeg[],
    underlying: asString(row, 'underlying'),
    status: asString(row, 'status') as RuleStatusV2,
    triggeredBranch: asNullableString(row, 'triggered_branch') as TriggeredRuleBranchV2 | null,
    triggeredAtUtcMs: asNullableSafeInt(row, 'triggered_at_utc_ms'),
    lastNoticeCode: asNullableString(row, 'last_notice_code'),
    lastNoticeAtUtcMs: asNullableSafeInt(row, 'last_notice_at_utc_ms'),
    revision: asSafeInt(row, 'revision'),
    createdAtUtcMs: asSafeInt(row, 'created_at_utc_ms'),
    updatedAtUtcMs: asSafeInt(row, 'updated_at_utc_ms'),
  };
}

function mapShadowComparisonV2Row(row: Record<string, SQLOutputValue>): ShadowComparisonRecordV2 {
  return {
    comparisonId: asString(row, 'comparison_id'),
    venue: asString(row, 'venue') as ShadowVenue,
    realOrderId: asString(row, 'real_order_id'),
    simOrderId: asNullableString(row, 'sim_order_id'),
    strategyId: asNullableString(row, 'strategy_id'),
    underlying: asString(row, 'underlying'),
    legs: JSON.parse(asString(row, 'legs_json')) as readonly NormalizedOrderLeg[],
    qty: asSafeInt(row, 'qty'),
    limitNetDebitMicros: asBigInt(row, 'limit_net_debit_micros'),
    submittedAtUtcMs: asSafeInt(row, 'submitted_at_utc_ms'),
    realState: asString(row, 'real_state') as CanonicalOrderState,
    simState: asString(row, 'sim_state') as CanonicalOrderState,
    realFilledQty: asSafeInt(row, 'real_filled_qty'),
    simFilledQty: asSafeInt(row, 'sim_filled_qty'),
    realAvgFillNetDebitMicros: asNullableBigInt(row, 'real_avg_fill_net_debit_micros'),
    simAvgFillNetDebitMicros: asNullableBigInt(row, 'sim_avg_fill_net_debit_micros'),
    realTotalFeeMicros: asNullableBigInt(row, 'real_total_fee_micros'),
    simTotalFeeMicros: asNullableBigInt(row, 'sim_total_fee_micros'),
    realTtfMs: asNullableSafeInt(row, 'real_ttf_ms'),
    simTtfMs: asNullableSafeInt(row, 'sim_ttf_ms'),
    updatedAtUtcMs: asSafeInt(row, 'updated_at_utc_ms'),
  };
}

/**
 * Execution v2 SQLite transactional store built on `node:sqlite` (`DatabaseSync`)
 * with `WAL`, `STRICT` tables, `foreign_keys = ON`, `busy_timeout = 5000`,
 * `BEGIN IMMEDIATE` write isolation, exact `BigInt` (`Micros`) persistence,
 * and unified `US_OPTION` + `US_EQUITY` position lots.
 */
export class ExecStoreV2 {
  private readonly db: DatabaseSync;
  private txDepth = 0;
  private closed = false;

  public constructor(path: string = resolveExecV2SqlitePath()) {
    if (path !== ':memory:') {
      mkdirSync(dirname(path), { recursive: true });
    }
    this.db = new DatabaseSync(path, { readBigInts: true });
    try {
      this.db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
      if (path !== ':memory:') {
        const journal = this.db.prepare('PRAGMA journal_mode = WAL').get();
        if (journal?.['journal_mode'] !== 'wal') {
          throw new Error('SQLITE_WAL_UNAVAILABLE');
        }
        this.db.exec('PRAGMA synchronous = NORMAL;');
      }
      this.transaction(() => {
        this.db.exec(SCHEMA_V2_SQL);
        this.migrateSchemaV2Internal();
      });
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  private migrateSchemaV2Internal(): void {
    const orderCols = new Set(
      this.db.prepare('PRAGMA table_info(orders_v2)').all().map((r) => asString(r, 'name')),
    );
    if (!orderCols.has('staged_exit_rules_json')) {
      this.db.exec('ALTER TABLE orders_v2 ADD COLUMN staged_exit_rules_json TEXT;');
    }
    if (!orderCols.has('staged_rules_armed_at_utc_ms')) {
      this.db.exec('ALTER TABLE orders_v2 ADD COLUMN staged_rules_armed_at_utc_ms INTEGER;');
    }
    const ruleCols = new Set(
      this.db.prepare('PRAGMA table_info(rules_v2)').all().map((r) => asString(r, 'name')),
    );
    if (!ruleCols.has('rule_qty')) {
      this.db.exec('ALTER TABLE rules_v2 ADD COLUMN rule_qty INTEGER CHECK(rule_qty IS NULL OR rule_qty > 0);');
    }
  }

  public close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  public transaction<T>(fn: () => T): T {
    if (this.txDepth > 0) {
      const savepoint = `qot_sp_${String(this.txDepth)}`;
      this.txDepth += 1;
      this.db.exec(`SAVEPOINT ${savepoint}`);
      try {
        const result = fn();
        this.db.exec(`RELEASE SAVEPOINT ${savepoint}`);
        return result;
      } catch (error) {
        try {
          this.db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}; RELEASE SAVEPOINT ${savepoint};`);
        } catch {
          // Keep the original error rather than masking it with a secondary rollback failure.
        }
        throw error;
      } finally {
        this.txDepth -= 1;
      }
    }
    this.db.exec('BEGIN IMMEDIATE');
    this.txDepth = 1;
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Keep the original error rather than masking it with a secondary rollback failure.
      }
      throw error;
    } finally {
      this.txDepth = 0;
    }
  }

  public upsertAccount(input: AccountRecordV2): void {
    this.transaction(() => {
      this.upsertAccountInternal(input);
    });
  }

  private upsertAccountInternal(input: AccountRecordV2): void {
    this.db
      .prepare(
        [
          'INSERT INTO accounts_v2(account_id, venue, cash_balance_micros, initial_margin_req_micros,',
          'maintenance_margin_req_micros, open_order_reserve_micros, updated_at_utc_ms)',
          'VALUES (?, ?, ?, ?, ?, ?, ?)',
          'ON CONFLICT(account_id) DO UPDATE SET',
          'venue = excluded.venue, cash_balance_micros = excluded.cash_balance_micros,',
          'initial_margin_req_micros = excluded.initial_margin_req_micros,',
          'maintenance_margin_req_micros = excluded.maintenance_margin_req_micros,',
          'open_order_reserve_micros = excluded.open_order_reserve_micros,',
          'updated_at_utc_ms = excluded.updated_at_utc_ms',
        ].join(' '),
      )
      .run(
        input.accountId,
        input.venue,
        input.cashBalanceMicros,
        input.initialMarginReqMicros,
        input.maintenanceMarginReqMicros,
        input.openOrderReserveMicros,
        input.updatedAtUtcMs,
      );
  }

  public getAccount(accountId: string): AccountRecordV2 | undefined {
    const row = this.db
      .prepare('SELECT * FROM accounts_v2 WHERE account_id = ?')
      .get(accountId);
    return row === undefined ? undefined : mapAccountRow(row);
  }

  public upsertStrategy(input: StrategyRecordV2): void {
    this.transaction(() => {
      this.upsertStrategyInternal(input);
    });
  }

  private upsertStrategyInternal(input: StrategyRecordV2): void {
    this.db
      .prepare(
        [
          'INSERT INTO strategies_v2(strategy_id, venue, strategy_type, underlying, multiplier,',
          'open_qty, open_net_debit_micros, realized_pnl_micros, status, legs_json, opened_at_utc_ms, updated_at_utc_ms)',
          'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          'ON CONFLICT(strategy_id) DO UPDATE SET',
          'open_qty = excluded.open_qty, open_net_debit_micros = excluded.open_net_debit_micros,',
          'realized_pnl_micros = excluded.realized_pnl_micros, status = excluded.status,',
          'legs_json = excluded.legs_json, updated_at_utc_ms = excluded.updated_at_utc_ms',
        ].join(' '),
      )
      .run(
        input.strategyId,
        input.venue,
        input.strategyType,
        input.underlying,
        input.multiplier,
        input.openQty,
        input.openNetDebitMicros,
        input.realizedPnlMicros,
        input.status,
        JSON.stringify(input.legs),
        input.openedAtUtcMs,
        input.updatedAtUtcMs,
      );
  }

  public getStrategy(strategyId: string): StrategyRecordV2 | undefined {
    const row = this.db
      .prepare('SELECT * FROM strategies_v2 WHERE strategy_id = ?')
      .get(strategyId);
    return row === undefined ? undefined : mapStrategyRow(row);
  }

  public listStrategies(
    venue?: BrokerVenue,
    statuses?: readonly ExecStrategyStatusV2[],
  ): readonly StrategyRecordV2[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (venue !== undefined) {
      clauses.push('venue = ?');
      params.push(venue);
    }
    if (statuses !== undefined && statuses.length > 0) {
      clauses.push(`status IN (${statuses.map(() => '?').join(', ')})`);
      params.push(...statuses);
    }
    const where = clauses.length === 0 ? '' : ` WHERE ${clauses.join(' AND ')}`;
    const rows = this.db
      .prepare(`SELECT * FROM strategies_v2${where} ORDER BY opened_at_utc_ms, strategy_id`)
      .all(...params);
    return rows.map(mapStrategyRow);
  }

  public createOrder(input: CreateOrderV2Input): OrderRecordV2 {
    return this.transaction(() => {
      const state: CanonicalOrderState = input.initialState ?? 'PENDING_NEW';
      this.db
        .prepare(
          [
            'INSERT INTO orders_v2(order_id, client_order_id, venue, strategy_id, venue_order_id, action,',
            'underlying, qty, filled_qty, limit_net_debit_micros, time_in_force, expire_at_utc_ms,',
            'oca_group_id, native_conditions_json, routing_policy_json, legs_json,',
            'staged_exit_rules_json, staged_rules_armed_at_utc_ms, state, revision,',
            'cumulative_fill_notional_per_unit_micros, avg_fill_net_debit_micros, total_fee_micros,',
            'cob_attempts, cob_best_alpha, error_json, submitted_at_utc_ms, updated_at_utc_ms)',
            'VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, 1, 0, NULL, 0, 0, NULL, NULL, ?, ?)',
          ].join(' '),
        )
        .run(
          input.orderId,
          input.clientOrderId,
          input.venue,
          input.strategyId ?? null,
          input.venueOrderId ?? null,
          input.action,
          input.underlying,
          input.qty,
          input.limitNetDebitMicros,
          input.timeInForce,
          input.expireAtUtcMs ?? null,
          input.ocaGroupId ?? null,
          input.nativeConditions == null ? null : JSON.stringify(input.nativeConditions),
          serializeBigIntJson(input.routingPolicy),
          JSON.stringify(input.legs),
          input.stagedExitRules == null || input.stagedExitRules.length === 0
            ? null
            : serializeBigIntJson(input.stagedExitRules),
          state,
          input.submittedAtUtcMs,
          input.submittedAtUtcMs,
        );

      this.insertOrderEvent(
        input.orderId,
        'ORDER_CREATED',
        state,
        serializeBigIntJson({
          clientOrderId: input.clientOrderId,
          limitNetDebitMicros: input.limitNetDebitMicros.toString(),
          ...(input.metadataPayload ?? {}),
        }),
        input.submittedAtUtcMs,
      );

      const created = this.getOrder(input.orderId);
      if (created === undefined) {
        throw new Error('ORDER_PERSISTENCE_ERROR');
      }
      return created;
    });
  }

  public getOrder(orderId: string): OrderRecordV2 | undefined {
    const row = this.db.prepare('SELECT * FROM orders_v2 WHERE order_id = ?').get(orderId);
    return row === undefined ? undefined : mapOrderRow(row);
  }

  public getOrderByClientOrderId(clientOrderId: string): OrderRecordV2 | undefined {
    const row = this.db
      .prepare('SELECT * FROM orders_v2 WHERE client_order_id = ?')
      .get(clientOrderId);
    return row === undefined ? undefined : mapOrderRow(row);
  }

  public listOpenOrders(venue?: BrokerVenue): readonly OrderRecordV2[] {
    const placeholders = OPEN_STATES.map(() => '?').join(', ');
    const sql =
      venue === undefined
        ? `SELECT * FROM orders_v2 WHERE state IN (${placeholders}) ORDER BY submitted_at_utc_ms, order_id`
        : `SELECT * FROM orders_v2 WHERE venue = ? AND state IN (${placeholders}) ORDER BY submitted_at_utc_ms, order_id`;
    const stmt = this.db.prepare(sql);
    const rows =
      venue === undefined
        ? stmt.all(...OPEN_STATES)
        : stmt.all(venue, ...OPEN_STATES);
    return rows.map(mapOrderRow);
  }

  public syncExternalOrderSnapshot(
    orderId: string,
    patch: {
      readonly state?: CanonicalOrderState;
      readonly venueOrderId?: string | null;
      readonly filledQty?: number;
      readonly avgFillNetDebitMicros?: Micros | null;
      readonly limitNetDebitMicros?: Micros;
      readonly totalFeeMicros?: Micros;
      readonly revision?: number;
      readonly error?: NormalizedBrokerError | null;
      readonly updatedAtUtcMs: number;
    },
  ): OrderRecordV2 | undefined {
    return this.transaction(() => {
      const existing = this.getOrder(orderId);
      if (existing === undefined) return undefined;
      const nextState = patch.state ?? existing.state;
      const nextVenueOrderId =
        patch.venueOrderId !== undefined ? patch.venueOrderId : existing.venueOrderId;
      const nextFilledQty =
        patch.filledQty !== undefined ? Math.min(existing.qty, Math.max(0, patch.filledQty)) : existing.filledQty;
      const nextAvg =
        patch.avgFillNetDebitMicros !== undefined
          ? patch.avgFillNetDebitMicros
          : existing.avgFillNetDebitMicros;
      const nextLimit = patch.limitNetDebitMicros ?? existing.limitNetDebitMicros;
      const nextTotalFee = patch.totalFeeMicros ?? existing.totalFeeMicros;
      const nextRev = patch.revision ?? existing.revision;
      const nextErrJson =
        patch.error !== undefined
          ? patch.error === null
            ? null
            : JSON.stringify(patch.error)
          : existing.error === null
            ? null
            : JSON.stringify(existing.error);

      this.db
        .prepare(
          [
            'UPDATE orders_v2 SET state = ?, venue_order_id = ?, filled_qty = ?,',
            'avg_fill_net_debit_micros = ?, limit_net_debit_micros = ?, total_fee_micros = ?,',
            'revision = ?, error_json = ?, updated_at_utc_ms = ? WHERE order_id = ?',
          ].join(' '),
        )
        .run(
          nextState,
          nextVenueOrderId,
          nextFilledQty,
          nextAvg,
          nextLimit,
          nextTotalFee,
          nextRev,
          nextErrJson,
          patch.updatedAtUtcMs,
          orderId,
        );
      return this.getOrder(orderId);
    });
  }

  public updateOrderState(
    orderId: string,
    nextState: CanonicalOrderState,
    updatedAtUtcMs: number,
    options: {
      readonly venueOrderId?: string | null;
      readonly error?: NormalizedBrokerError | null;
      readonly cobAttempts?: number;
      readonly cobBestAlpha?: number | null;
    } = {},
  ): OrderRecordV2 {
    return this.transaction(() => {
      const existing = this.getOrder(orderId);
      if (existing === undefined) {
        throw new Error('ORDER_NOT_FOUND');
      }
      const nextVenueOrderId =
        options.venueOrderId !== undefined ? options.venueOrderId : existing.venueOrderId;
      const nextError =
        options.error !== undefined
          ? options.error === null
            ? null
            : JSON.stringify(options.error)
          : existing.error === null
            ? null
            : JSON.stringify(existing.error);
      const nextCobAttempts = options.cobAttempts ?? existing.cobAttempts;
      const nextCobBestAlpha =
        options.cobBestAlpha !== undefined ? options.cobBestAlpha : existing.cobBestAlpha;

      this.db
        .prepare(
          [
            'UPDATE orders_v2 SET state = ?, venue_order_id = ?, error_json = ?,',
            'cob_attempts = ?, cob_best_alpha = ?, updated_at_utc_ms = ? WHERE order_id = ?',
          ].join(' '),
        )
        .run(
          nextState,
          nextVenueOrderId,
          nextError,
          nextCobAttempts,
          nextCobBestAlpha,
          updatedAtUtcMs,
          orderId,
        );

      this.insertOrderEvent(
        orderId,
        'STATE_TRANSITION',
        nextState,
        nextError,
        updatedAtUtcMs,
      );

      const updated = this.getOrder(orderId);
      if (updated === undefined) {
        throw new Error('ORDER_NOT_FOUND');
      }
      return updated;
    });
  }

  public replaceOrder(
    orderId: string,
    patch: {
      readonly limitNetDebitMicros?: Micros;
      readonly qty?: number;
      readonly state?: CanonicalOrderState;
      readonly cobAttempts?: number;
      readonly cobBestAlpha?: number | null;
      readonly updatedAtUtcMs: number;
    },
  ): OrderRecordV2 {
    return this.transaction(() => {
      const existing = this.getOrder(orderId);
      if (existing === undefined) {
        throw new Error('ORDER_NOT_FOUND');
      }
      const nextQty = patch.qty ?? existing.qty;
      if (!Number.isSafeInteger(nextQty) || nextQty < existing.filledQty || nextQty <= 0) {
        throw new Error('INVALID_REPLACE_QTY');
      }
      const nextLimit = patch.limitNetDebitMicros ?? existing.limitNetDebitMicros;
      const nextRevision = existing.revision + 1;
      const nextState = patch.state ?? existing.state;
      const nextCobAttempts = patch.cobAttempts ?? existing.cobAttempts;
      const nextCobBestAlpha =
        patch.cobBestAlpha !== undefined ? patch.cobBestAlpha : existing.cobBestAlpha;

      this.db
        .prepare(
          [
            'UPDATE orders_v2 SET qty = ?, limit_net_debit_micros = ?, state = ?, revision = ?,',
            'cob_attempts = ?, cob_best_alpha = ?, updated_at_utc_ms = ? WHERE order_id = ?',
          ].join(' '),
        )
        .run(
          nextQty,
          nextLimit,
          nextState,
          nextRevision,
          nextCobAttempts,
          nextCobBestAlpha,
          patch.updatedAtUtcMs,
          orderId,
        );

      this.insertOrderEvent(
        orderId,
        'ORDER_REPLACED',
        nextState,
        JSON.stringify({
          revision: nextRevision,
          qty: nextQty,
          limitNetDebitMicros: nextLimit.toString(),
        }),
        patch.updatedAtUtcMs,
      );

      const updated = this.getOrder(orderId);
      if (updated === undefined) {
        throw new Error('ORDER_NOT_FOUND');
      }
      return updated;
    });
  }

  public recordFillAndApplyLots(input: RecordFillWithLotUpdatesInput): FillRecordV2 {
    return this.transaction(() => {
      const order = this.getOrder(input.orderId);
      if (order === undefined) {
        throw new Error('ORDER_NOT_FOUND');
      }
      if (!OPEN_STATES.includes(order.state)) {
        throw new Error('ORDER_NOT_OPEN');
      }
      if (!Number.isSafeInteger(input.filledQty) || input.filledQty <= 0) {
        throw new Error('INVALID_FILL_QTY');
      }
      const nextFilledQty = order.filledQty + input.filledQty;
      if (nextFilledQty > order.qty) {
        throw new Error('FILL_EXCEEDS_ORDER_QTY');
      }

      this.db
        .prepare(
          [
            'INSERT INTO fills_v2(execution_id, order_id, client_order_id, venue, occurred_at_utc_ms,',
            'filled_qty, fill_net_debit_micros, commission_base_micros, exchange_fee_micros,',
            'occ_fee_micros, orf_fee_micros, cat_fee_micros, taf_fee_micros, sec31_fee_micros,',
            'regulatory_fee_micros, total_fee_micros, leg_fills_json)',
            'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          ].join(' '),
        )
        .run(
          input.executionId,
          input.orderId,
          order.clientOrderId,
          order.venue,
          input.occurredAtUtcMs,
          input.filledQty,
          input.fillNetDebitMicros,
          input.fees.commissionBaseMicros,
          input.fees.exchangeFeeMicros,
          input.fees.occFeeMicros,
          input.fees.orfFeeMicros,
          input.fees.catFeeMicros,
          input.fees.tafFeeMicros,
          input.fees.sec31FeeMicros,
          input.fees.regulatoryFeeMicros,
          input.fees.totalFeeMicros,
          serializeBigIntJson(input.legFills),
        );

      const nextCumulativeNotional =
        order.cumulativeFillNotionalPerUnitMicros +
        BigInt(input.filledQty) * input.fillNetDebitMicros;
      const nextAvg = nextCumulativeNotional / BigInt(nextFilledQty);
      const nextTotalFee = order.totalFeeMicros + input.fees.totalFeeMicros;
      const nextState: CanonicalOrderState =
        nextFilledQty === order.qty ? 'FILLED' : 'PARTIALLY_FILLED';

      this.db
        .prepare(
          [
            'UPDATE orders_v2 SET filled_qty = ?, cumulative_fill_notional_per_unit_micros = ?,',
            'avg_fill_net_debit_micros = ?, total_fee_micros = ?, state = ?, updated_at_utc_ms = ?',
            'WHERE order_id = ?',
          ].join(' '),
        )
        .run(
          nextFilledQty,
          nextCumulativeNotional,
          nextAvg,
          nextTotalFee,
          nextState,
          input.occurredAtUtcMs,
          input.orderId,
        );

      this.insertOrderEvent(
        input.orderId,
        nextState === 'FILLED' ? 'ORDER_FILLED' : 'ORDER_PARTIAL_FILL',
        nextState,
        JSON.stringify({
          executionId: input.executionId,
          filledQty: input.filledQty,
          fillNetDebitMicros: input.fillNetDebitMicros.toString(),
        }),
        input.occurredAtUtcMs,
      );

      for (const lot of input.upsertLots ?? []) {
        this.upsertLotInternal({
          ...lot,
          sourceExecutionId: lot.sourceExecutionId ?? input.executionId,
        });
      }

      if (input.strategyUpdate !== undefined) {
        this.upsertStrategyInternal(input.strategyUpdate);
      }
      for (const extraStrat of input.extraStrategyUpserts ?? []) {
        this.upsertStrategyInternal(extraStrat);
      }
      if (
        nextState === 'FILLED' &&
        input.armStagedRules !== undefined &&
        input.armStagedRules.length > 0
      ) {
        this.armStagedExitRulesForOrderInternal(
          input.orderId,
          input.armStagedRules,
          input.occurredAtUtcMs,
        );
      }
      if (order.ocaGroupId !== null) {
        const canceledSiblings = this.cancelOpenOcaSiblingsInternal(
          order.orderId,
          order.venue,
          order.ocaGroupId,
          input.executionId,
          input.occurredAtUtcMs,
        );
        if (input.accountUpdate === undefined && canceledSiblings.length > 0) {
          const totalReleased = canceledSiblings.reduce((s, x) => s + x.reserveReleasedMicros, 0n);
          if (totalReleased > 0n) {
            const accRow = this.db
              .prepare('SELECT * FROM accounts_v2 WHERE venue = ? LIMIT 1')
              .get(order.venue);
            if (accRow !== undefined) {
              const acc = mapAccountRow(accRow);
              const nextReserve = acc.openOrderReserveMicros - totalReleased;
              this.upsertAccountInternal({
                ...acc,
                openOrderReserveMicros: nextReserve > 0n ? nextReserve : 0n,
                updatedAtUtcMs: input.occurredAtUtcMs,
              });
            }
          }
        }
      }
      if (input.accountUpdate !== undefined) {
        this.upsertAccountInternal(input.accountUpdate);
      }

      const row = this.db
        .prepare('SELECT * FROM fills_v2 WHERE execution_id = ?')
        .get(input.executionId);
      if (row === undefined) {
        throw new Error('FILL_PERSISTENCE_ERROR');
      }
      return mapFillRow(row);
    });
  }

  public upsertPositionLot(lot: UpsertPositionLotV2Input): PositionLotRecordV2 {
    return this.transaction(() => {
      this.upsertLotInternal(lot);
      const saved = this.getPositionLot(lot.lotId);
      if (saved === undefined) {
        throw new Error('LOT_PERSISTENCE_ERROR');
      }
      return saved;
    });
  }

  public getPositionLot(lotId: string): PositionLotRecordV2 | undefined {
    const row = this.db
      .prepare('SELECT * FROM positions_lots WHERE lot_id = ?')
      .get(lotId);
    return row === undefined ? undefined : mapPositionLotRow(row);
  }

  public listPositionLots(
    filter: {
      readonly venue?: BrokerVenue;
      readonly assetClass?: AssetClass;
      readonly status?: PositionLotStatusV2;
      readonly underlying?: string;
    } = {},
  ): readonly PositionLotRecordV2[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (filter.venue !== undefined) {
      clauses.push('venue = ?');
      params.push(filter.venue);
    }
    if (filter.assetClass !== undefined) {
      clauses.push('asset_class = ?');
      params.push(filter.assetClass);
    }
    if (filter.status !== undefined) {
      clauses.push('status = ?');
      params.push(filter.status);
    }
    if (filter.underlying !== undefined) {
      clauses.push('underlying = ?');
      params.push(filter.underlying);
    }
    const where = clauses.length === 0 ? '' : ` WHERE ${clauses.join(' AND ')}`;
    const rows = this.db
      .prepare(`SELECT * FROM positions_lots${where} ORDER BY opened_at_utc_ms, lot_id`)
      .all(...params);
    return rows.map(mapPositionLotRow);
  }

  /**
   * Atomically closes/marks an option lot as `ASSIGNED` or `EXERCISED` (`signed_qty = 0`)
   * and records the resulting physical `US_EQUITY` stock lot (e.g. SPY shares from assignment).
   */
  public assignOptionLotToEquity(
    input: AssignOptionLotToEquityInput,
  ): { readonly optionLot: PositionLotRecordV2; readonly equityLot: PositionLotRecordV2 } {
    return this.transaction(() => {
      const optionLot = this.getPositionLot(input.optionLotId);
      if (optionLot === undefined || optionLot.assetClass !== 'US_OPTION') {
        throw new Error('OPTION_LOT_NOT_FOUND');
      }
      if (optionLot.status !== 'OPEN' || optionLot.signedQty === 0n) {
        throw new Error('OPTION_LOT_NOT_OPEN');
      }
      if (input.equitySignedQty === 0n) {
        throw new Error('INVALID_ASSIGNED_EQUITY_QTY');
      }

      this.db
        .prepare(
          [
            'UPDATE positions_lots SET signed_qty = 0, status = ?, closed_at_utc_ms = ?, updated_at_utc_ms = ?',
            'WHERE lot_id = ?',
          ].join(' '),
        )
        .run(input.nextOptionStatus, input.occurredAtUtcMs, input.occurredAtUtcMs, input.optionLotId);

      // NetDebit convention: buying assigned shares pays +strike per share; selling shares delivers -strike per share.
      const equityNetDebitPerShare =
        input.equitySignedQty > 0n ? input.strikeMicros : -input.strikeMicros;
      const absEquityQty = input.equitySignedQty > 0n ? input.equitySignedQty : -input.equitySignedQty;
      const totalEquityCost = equityNetDebitPerShare * absEquityQty;

      this.upsertLotInternal({
        lotId: input.equityLotId,
        venue: optionLot.venue,
        assetClass: 'US_EQUITY',
        symbol: optionLot.underlying,
        underlying: optionLot.underlying,
        signedQty: input.equitySignedQty,
        multiplier: 1,
        avgNetDebitPerUnitMicros: equityNetDebitPerShare,
        totalCostMicros: totalEquityCost,
        feesPaidMicros: input.equityFeesMicros,
        exerciseStyle: 'EQUITY_SPOT',
        isStandard: true,
        strategyId: optionLot.strategyId,
        sourceExecutionId: optionLot.sourceExecutionId,
        status: 'OPEN',
        openedAtUtcMs: input.occurredAtUtcMs,
        updatedAtUtcMs: input.occurredAtUtcMs,
      });

      const nextOption = this.getPositionLot(input.optionLotId);
      const nextEquity = this.getPositionLot(input.equityLotId);
      if (nextOption === undefined || nextEquity === undefined) {
        throw new Error('ASSIGNMENT_LOT_PERSISTENCE_ERROR');
      }
      return { optionLot: nextOption, equityLot: nextEquity };
    });
  }

  public listFillsByOrder(orderId: string): readonly FillRecordV2[] {
    const rows = this.db
      .prepare('SELECT * FROM fills_v2 WHERE order_id = ? ORDER BY occurred_at_utc_ms, execution_id')
      .all(orderId);
    return rows.map(mapFillRow);
  }

  public listFills(venue?: BrokerVenue): readonly FillRecordV2[] {
    const rows =
      venue === undefined
        ? this.db.prepare('SELECT * FROM fills_v2 ORDER BY occurred_at_utc_ms, execution_id').all()
        : this.db
            .prepare('SELECT * FROM fills_v2 WHERE venue = ? ORDER BY occurred_at_utc_ms, execution_id')
            .all(venue);
    return rows.map(mapFillRow);
  }

  public listOrders(
    venue?: BrokerVenue,
    page: { readonly limit?: number; readonly offset?: number } = {},
  ): { readonly entries: readonly OrderRecordV2[]; readonly total: number } {
    const allRows =
      venue === undefined
        ? this.db
            .prepare('SELECT * FROM orders_v2 ORDER BY submitted_at_utc_ms DESC, order_id DESC')
            .all()
        : this.db
            .prepare('SELECT * FROM orders_v2 WHERE venue = ? ORDER BY submitted_at_utc_ms DESC, order_id DESC')
            .all(venue);
    const offset = page.offset ?? 0;
    const limit = page.limit ?? allRows.length;
    const entries = allRows.slice(offset, offset + limit).map(mapOrderRow);
    return { entries, total: allRows.length };
  }

  public listOrderEvents(orderId: string): readonly OrderEventRecordV2[] {
    const rows = this.db
      .prepare('SELECT * FROM order_events_v2 WHERE order_id = ? ORDER BY event_seq')
      .all(orderId);
    return rows.map(mapEventRow);
  }

  public appendOrderEvent(
    orderId: string,
    eventType: string,
    state: CanonicalOrderState,
    payload: Readonly<Record<string, unknown>> | null,
    occurredAtUtcMs: number,
  ): void {
    this.transaction(() => {
      this.insertOrderEvent(
        orderId,
        eventType,
        state,
        payload === null ? null : serializeBigIntJson(payload),
        occurredAtUtcMs,
      );
    });
  }

  public expirePositionLot(input: {
    readonly lotId: string;
    readonly status: 'CLOSED' | 'EXPIRED';
    readonly closedAtUtcMs: number;
  }): PositionLotRecordV2 {
    return this.transaction(() => {
      const existing = this.getPositionLot(input.lotId);
      if (existing === undefined) {
        throw new Error('POSITION_LOT_NOT_FOUND');
      }
      this.db
        .prepare(
          [
            'UPDATE positions_lots SET signed_qty = 0, total_cost_micros = 0, status = ?,',
            'closed_at_utc_ms = ?, updated_at_utc_ms = ? WHERE lot_id = ?',
          ].join(' '),
        )
        .run(input.status, input.closedAtUtcMs, input.closedAtUtcMs, input.lotId);
      const updated = this.getPositionLot(input.lotId);
      if (updated === undefined) {
        throw new Error('POSITION_LOT_PERSISTENCE_ERROR');
      }
      return updated;
    });
  }

  public resetVenueState(input: {
    readonly accountId: string;
    readonly venue: BrokerVenue;
    readonly initialCashMicros: Micros;
    readonly updatedAtUtcMs: number;
  }): AccountRecordV2 {
    return this.transaction(() => {
      this.db
        .prepare(
          'DELETE FROM order_events_v2 WHERE order_id IN (SELECT order_id FROM orders_v2 WHERE venue = ?)',
        )
        .run(input.venue);
      this.db.prepare('DELETE FROM positions_lots WHERE venue = ?').run(input.venue);
      this.db.prepare('DELETE FROM fills_v2 WHERE venue = ?').run(input.venue);
      this.db.prepare('DELETE FROM orders_v2 WHERE venue = ?').run(input.venue);
      this.db.prepare('DELETE FROM strategies_v2 WHERE venue = ?').run(input.venue);
      this.db.prepare('DELETE FROM rules_v2 WHERE venue = ?').run(input.venue);
      const account: AccountRecordV2 = {
        accountId: input.accountId,
        venue: input.venue,
        cashBalanceMicros: input.initialCashMicros,
        initialMarginReqMicros: 0n,
        maintenanceMarginReqMicros: 0n,
        openOrderReserveMicros: 0n,
        updatedAtUtcMs: input.updatedAtUtcMs,
      };
      this.upsertAccountInternal(account);
      return account;
    });
  }

  private readLatestReserveMicrosInternal(orderId: string): Micros {
    const events = this.db
      .prepare('SELECT payload_json FROM order_events_v2 WHERE order_id = ? ORDER BY event_seq DESC')
      .all(orderId);
    for (const ev of events) {
      const json = asNullableString(ev, 'payload_json');
      if (json === null) continue;
      try {
        const parsed = JSON.parse(json) as Readonly<Record<string, unknown>>;
        const raw = parsed['reserveMicros'];
        if (typeof raw === 'string' && /^-?\d+$/.test(raw)) {
          return BigInt(raw);
        }
      } catch {
        // Ignore unparseable historical payloads.
      }
    }
    return 0n;
  }

  private cancelOpenOcaSiblingsInternal(
    filledOrderId: string,
    venue: BrokerVenue,
    ocaGroupId: string,
    executionId: string,
    occurredAtUtcMs: number,
  ): readonly OcaCanceledOrderRecord[] {
    const placeholders = OPEN_STATES.map(() => '?').join(', ');
    const rows = this.db
      .prepare(
        `SELECT * FROM orders_v2 WHERE venue = ? AND oca_group_id = ? AND order_id != ? AND state IN (${placeholders})`,
      )
      .all(venue, ocaGroupId, filledOrderId, ...OPEN_STATES);

    const out: OcaCanceledOrderRecord[] = [];
    for (const row of rows) {
      const sibling = mapOrderRow(row);
      const reserveReleasedMicros = this.readLatestReserveMicrosInternal(sibling.orderId);
      this.db
        .prepare('UPDATE orders_v2 SET state = ?, error_json = ?, updated_at_utc_ms = ? WHERE order_id = ?')
        .run(
          'CANCELED',
          JSON.stringify({
            code: 'CANCELED_OCO',
            message: `Canceled atomically by OCO sibling ${filledOrderId}`,
            retryable: false,
          }),
          occurredAtUtcMs,
          sibling.orderId,
        );
      this.insertOrderEvent(
        sibling.orderId,
        'ORDER_CANCELED_OCO',
        'CANCELED',
        JSON.stringify({
          canceledByOrderId: filledOrderId,
          canceledByExecutionId: executionId,
          ocaGroupId,
          reserveReleasedMicros: reserveReleasedMicros.toString(),
        }),
        occurredAtUtcMs,
      );
      if (sibling.strategyId !== null) {
        const openForStrat = this.db
          .prepare(
            `SELECT 1 AS hit FROM orders_v2 WHERE strategy_id = ? AND state IN (${placeholders}) LIMIT 1`,
          )
          .get(sibling.strategyId, ...OPEN_STATES);
        if (openForStrat === undefined) {
          const strat = this.getStrategy(sibling.strategyId);
          if (strat !== undefined && strat.status === 'PENDING_OPEN' && strat.openQty === 0) {
            this.upsertStrategyInternal({
              ...strat,
              status: 'CANCELED',
              updatedAtUtcMs: occurredAtUtcMs,
            });
          }
        }
      }
      const updatedSibling = this.getOrder(sibling.orderId);
      if (updatedSibling !== undefined) {
        out.push({ order: updatedSibling, reserveReleasedMicros });
      }
    }
    return out;
  }

  public listOcaCanceledSiblingsForExecution(
    executionId: string,
    venue?: BrokerVenue,
  ): readonly OcaCanceledOrderRecord[] {
    const sql =
      venue === undefined
        ? "SELECT o.*, e.payload_json AS oco_payload FROM order_events_v2 e JOIN orders_v2 o USING(order_id) WHERE e.event_type = 'ORDER_CANCELED_OCO' ORDER BY e.event_seq"
        : "SELECT o.*, e.payload_json AS oco_payload FROM order_events_v2 e JOIN orders_v2 o USING(order_id) WHERE e.event_type = 'ORDER_CANCELED_OCO' AND o.venue = ? ORDER BY e.event_seq";
    const rows = venue === undefined ? this.db.prepare(sql).all() : this.db.prepare(sql).all(venue);
    const out: OcaCanceledOrderRecord[] = [];
    for (const row of rows) {
      const payloadStr = asNullableString(row, 'oco_payload');
      if (payloadStr === null) continue;
      try {
        const parsed = JSON.parse(payloadStr) as Readonly<Record<string, unknown>>;
        if (parsed['canceledByExecutionId'] !== executionId) continue;
        const relStr = parsed['reserveReleasedMicros'];
        const reserveReleasedMicros =
          typeof relStr === 'string' && /^-?\d+$/.test(relStr) ? BigInt(relStr) : 0n;
        out.push({ order: mapOrderRow(row), reserveReleasedMicros });
      } catch {
        // Ignore malformed event payload.
      }
    }
    return out;
  }

  public armStagedExitRulesForOrder(
    orderId: string,
    rulesToArm: readonly UpsertRuleV2Input[],
    occurredAtUtcMs: number,
  ): readonly RuleRecordV2[] {
    if (rulesToArm.length === 0) return [];
    return this.transaction(() =>
      this.armStagedExitRulesForOrderInternal(orderId, rulesToArm, occurredAtUtcMs),
    );
  }

  private armStagedExitRulesForOrderInternal(
    orderId: string,
    rulesToArm: readonly UpsertRuleV2Input[],
    occurredAtUtcMs: number,
  ): readonly RuleRecordV2[] {
    if (rulesToArm.length === 0) return [];
    const cas = this.db
      .prepare(
        'UPDATE orders_v2 SET staged_rules_armed_at_utc_ms = ?, updated_at_utc_ms = ? WHERE order_id = ? AND staged_rules_armed_at_utc_ms IS NULL',
      )
      .run(occurredAtUtcMs, occurredAtUtcMs, orderId);
    if (Number(cas.changes) !== 1) {
      return [];
    }
    const armed: RuleRecordV2[] = [];
    for (const ruleInput of rulesToArm) {
      armed.push(
        this.upsertRuleV2Internal({
          ...ruleInput,
          nowUtcMs: occurredAtUtcMs,
        }),
      );
    }
    const order = this.getOrder(orderId);
    this.insertOrderEvent(
      orderId,
      'STAGED_RULES_ARMED',
      order?.state ?? 'FILLED',
      JSON.stringify({ ruleIds: armed.map((r) => r.ruleId) }),
      occurredAtUtcMs,
    );
    return armed;
  }

  public upsertRuleV2(input: UpsertRuleV2Input): RuleRecordV2 {
    return this.transaction(() => this.upsertRuleV2Internal(input));
  }

  private upsertRuleV2Internal(input: UpsertRuleV2Input): RuleRecordV2 {
    if (input.ruleQty !== undefined && input.ruleQty !== null) {
      if (!Number.isSafeInteger(input.ruleQty) || input.ruleQty <= 0) {
        throw new RangeError('INVALID_RULE_QTY');
      }
    }
    if (input.ruleKind === 'TRAILING_TP') {
      const validTrail = validateTrailingTpConfig({
        trailingOffsetMicros: input.trailingOffsetMicros,
        trailingPctBps: input.trailingPctBps,
        activationProfitMicros: input.activationProfitMicros ?? 1n,
      });
      if (!validTrail.ok) {
        throw new RangeError(validTrail.code);
      }
    }
    if (
      input.mode === 'AUTO_EXEC' &&
      (input.autoExecConfirmedAtUtcMs === null || input.autoExecConfirmedAtUtcMs === undefined)
    ) {
      throw new RangeError('AUTO_EXEC_REQUIRES_CONFIRMATION');
    }

    const existing = this.getRuleV2(input.ruleId);
    if (existing !== undefined && existing.status === 'TRIGGERED') {
      throw new Error('RULE_ALREADY_TRIGGERED');
    }
    const nextStatus: RuleStatusV2 = input.status ?? (input.enabled ? 'ARMED' : 'DISABLED');
    const nextRev = existing === undefined ? 1 : existing.revision + 1;
    const activation = input.activationProfitMicros ?? 1n;
    const debounceMs = input.debounceMs ?? 1500;
    const hysteresisBps = input.hysteresisBps ?? 0;

    this.db
      .prepare(
        [
          'INSERT INTO rules_v2 (',
          '  rule_id, venue, strategy_id, oca_group_id, enabled, mode, auto_exec_confirmed_at_utc_ms,',
          '  rule_kind, trigger_mode, rule_qty, tp_close_debit_micros, sl_close_debit_micros,',
          '  high_water_mark_micros, activation_profit_micros, trailing_armed,',
          '  trailing_offset_micros, trailing_pct_bps, structural_anchor, structural_direction,',
          '  structural_timeframe, structural_level_micros, debounce_ms, hysteresis_bps,',
          '  last_evaluated_bar_open_sec, walker_config_json, legs_json, underlying,',
          '  status, triggered_branch, triggered_at_utc_ms, last_notice_code, last_notice_at_utc_ms,',
          '  revision, created_at_utc_ms, updated_at_utc_ms',
          ') VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          'ON CONFLICT(rule_id) DO UPDATE SET',
          '  venue = excluded.venue, strategy_id = excluded.strategy_id, oca_group_id = excluded.oca_group_id,',
          '  enabled = excluded.enabled, mode = excluded.mode, auto_exec_confirmed_at_utc_ms = excluded.auto_exec_confirmed_at_utc_ms,',
          '  rule_kind = excluded.rule_kind, trigger_mode = excluded.trigger_mode, rule_qty = excluded.rule_qty,',
          '  tp_close_debit_micros = excluded.tp_close_debit_micros, sl_close_debit_micros = excluded.sl_close_debit_micros,',
          '  high_water_mark_micros = excluded.high_water_mark_micros, activation_profit_micros = excluded.activation_profit_micros,',
          '  trailing_armed = excluded.trailing_armed, trailing_offset_micros = excluded.trailing_offset_micros,',
          '  trailing_pct_bps = excluded.trailing_pct_bps, structural_anchor = excluded.structural_anchor,',
          '  structural_direction = excluded.structural_direction, structural_timeframe = excluded.structural_timeframe,',
          '  structural_level_micros = excluded.structural_level_micros, debounce_ms = excluded.debounce_ms,',
          '  hysteresis_bps = excluded.hysteresis_bps, walker_config_json = excluded.walker_config_json,',
          '  legs_json = excluded.legs_json, underlying = excluded.underlying, status = excluded.status,',
          '  revision = excluded.revision, updated_at_utc_ms = excluded.updated_at_utc_ms',
        ].join(' '),
      )
      .run(
        input.ruleId,
        input.venue,
        input.strategyId,
        input.ocaGroupId ?? null,
        input.enabled ? 1 : 0,
        input.mode,
        input.autoExecConfirmedAtUtcMs ?? null,
        input.ruleKind,
        input.triggerMode,
        input.ruleQty ?? null,
        input.tpCloseDebitMicros ?? null,
        input.slCloseDebitMicros ?? null,
        input.highWaterMarkMicros ?? existing?.highWaterMarkMicros ?? null,
        activation,
        input.trailingArmed !== undefined ? (input.trailingArmed ? 1 : 0) : existing?.trailingArmed ? 1 : 0,
        input.trailingOffsetMicros ?? null,
        input.trailingPctBps ?? null,
        input.structuralAnchor ?? null,
        input.structuralDirection ?? null,
        input.structuralTimeframe ?? null,
        input.structuralLevelMicros ?? null,
        debounceMs,
        hysteresisBps,
        existing?.lastEvaluatedBarOpenSec ?? null,
        input.walkerConfig == null ? null : JSON.stringify(input.walkerConfig),
        JSON.stringify(input.legs),
        input.underlying.trim().toUpperCase(),
        nextStatus,
        null,
        null,
        null,
        null,
        nextRev,
        existing?.createdAtUtcMs ?? input.nowUtcMs,
        input.nowUtcMs,
      );

    const saved = this.getRuleV2(input.ruleId);
    if (saved === undefined) throw new Error('RULE_V2_PERSISTENCE_ERROR');
    return saved;
  }

  public getRuleV2(ruleId: string): RuleRecordV2 | undefined {
    const row = this.db.prepare('SELECT * FROM rules_v2 WHERE rule_id = ?').get(ruleId);
    return row === undefined ? undefined : mapRuleV2Row(row);
  }

  public listRulesV2(
    filter: {
      readonly venue?: BrokerVenue;
      readonly status?: RuleStatusV2;
      readonly enabledOnly?: boolean;
      readonly strategyId?: string;
    } = {},
  ): readonly RuleRecordV2[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter.venue !== undefined) {
      clauses.push('venue = ?');
      params.push(filter.venue);
    }
    if (filter.status !== undefined) {
      clauses.push('status = ?');
      params.push(filter.status);
    }
    if (filter.enabledOnly === true) {
      clauses.push('enabled = 1');
    }
    if (filter.strategyId !== undefined) {
      clauses.push('strategy_id = ?');
      params.push(filter.strategyId);
    }
    const where = clauses.length === 0 ? '' : ` WHERE ${clauses.join(' AND ')}`;
    const rows = this.db
      .prepare(`SELECT * FROM rules_v2${where} ORDER BY created_at_utc_ms, rule_id`)
      .all(...params);
    return rows.map(mapRuleV2Row);
  }

  public deleteRuleV2(ruleId: string): boolean {
    return this.transaction(
      () => Number(this.db.prepare('DELETE FROM rules_v2 WHERE rule_id = ?').run(ruleId).changes) === 1,
    );
  }

  public updateTrailingRuleHwmV2(input: {
    readonly ruleId: string;
    readonly revision: number;
    readonly highWaterMarkMicros: Micros | null;
    readonly armed: boolean;
    readonly nowUtcMs: number;
  }): boolean {
    return this.transaction(() =>
      Number(
        this.db
          .prepare(
            [
              'UPDATE rules_v2 SET high_water_mark_micros = ?, trailing_armed = ?, updated_at_utc_ms = ?',
              "WHERE rule_id = ? AND status = 'ARMED' AND revision = ?",
            ].join(' '),
          )
          .run(
            input.highWaterMarkMicros,
            input.armed ? 1 : 0,
            input.nowUtcMs,
            input.ruleId,
            input.revision,
          ).changes,
      ) === 1,
    );
  }

  public markRuleV2BarEvaluated(
    ruleId: string,
    barOpenSec: number,
    revision: number,
    nowUtcMs: number,
  ): boolean {
    return this.transaction(() =>
      Number(
        this.db
          .prepare(
            [
              'UPDATE rules_v2 SET last_evaluated_bar_open_sec = ?, updated_at_utc_ms = ?',
              "WHERE rule_id = ? AND status = 'ARMED' AND revision = ?",
              'AND (last_evaluated_bar_open_sec IS NULL OR last_evaluated_bar_open_sec < ?)',
            ].join(' '),
          )
          .run(barOpenSec, nowUtcMs, ruleId, revision, barOpenSec).changes,
      ) === 1,
    );
  }

  public recordRuleV2Notice(ruleId: string, code: string, nowUtcMs: number): boolean {
    return this.transaction(() =>
      Number(
        this.db
          .prepare('UPDATE rules_v2 SET last_notice_code = ?, last_notice_at_utc_ms = ? WHERE rule_id = ?')
          .run(code, nowUtcMs, ruleId).changes,
      ) === 1,
    );
  }

  /**
   * Atomically claims an ARMED rule -> TRIGGERED inside `BEGIN IMMEDIATE` and cancels all
   * sibling ARMED rules sharing the same `ocaGroupId` (`ARMED -> CANCELED_OCO`, 0 overfills).
   */
  public claimRuleTriggerAtomicV2(input: {
    readonly ruleId: string;
    readonly venue: BrokerVenue;
    readonly branch: TriggeredRuleBranchV2;
    readonly occurredAtUtcMs: number;
    readonly revision?: number;
    readonly barOpenSec?: number;
  }): ClaimRuleTriggerV2Result {
    return this.transaction(() => {
      const existing = this.getRuleV2(input.ruleId);
      if (
        existing === undefined ||
        existing.venue !== input.venue ||
        existing.status !== 'ARMED' ||
        !existing.enabled
      ) {
        return { claimed: false, rule: existing, canceledSiblingRuleIds: [] };
      }

      const revClause = input.revision !== undefined ? ' AND revision = ?' : '';
      const barOpenVal = input.barOpenSec ?? null;
      const barClause =
        barOpenVal !== null
          ? ' AND (last_evaluated_bar_open_sec IS NULL OR last_evaluated_bar_open_sec < ?)'
          : '';

      const res = this.db
        .prepare(
          [
            "UPDATE rules_v2 SET status = 'TRIGGERED', triggered_branch = ?, triggered_at_utc_ms = ?, enabled = 0, updated_at_utc_ms = ?,",
            'last_evaluated_bar_open_sec = COALESCE(?, last_evaluated_bar_open_sec)',
            "WHERE rule_id = ? AND venue = ? AND status = 'ARMED' AND enabled = 1",
            "AND (mode != 'AUTO_EXEC' OR auto_exec_confirmed_at_utc_ms <= ?)",
            revClause,
            barClause,
          ].join(' '),
        )
        .run(
          input.branch,
          input.occurredAtUtcMs,
          input.occurredAtUtcMs,
          barOpenVal,
          input.ruleId,
          input.venue,
          input.occurredAtUtcMs,
          ...(input.revision !== undefined ? [input.revision] : []),
          ...(barOpenVal !== null ? [barOpenVal] : []),
        );

      if (Number(res.changes) !== 1) {
        return { claimed: false, rule: this.getRuleV2(input.ruleId), canceledSiblingRuleIds: [] };
      }

      const canceledSiblingRuleIds: string[] = [];
      if (existing.ocaGroupId !== null) {
        const siblings = this.db
          .prepare(
            "SELECT rule_id FROM rules_v2 WHERE venue = ? AND oca_group_id = ? AND rule_id != ? AND status = 'ARMED'",
          )
          .all(input.venue, existing.ocaGroupId, input.ruleId);
        for (const row of siblings) {
          canceledSiblingRuleIds.push(asString(row, 'rule_id'));
        }
        if (canceledSiblingRuleIds.length > 0) {
          this.db
            .prepare(
              "UPDATE rules_v2 SET status = 'CANCELED_OCO', enabled = 0, updated_at_utc_ms = ? WHERE venue = ? AND oca_group_id = ? AND rule_id != ? AND status = 'ARMED'",
            )
            .run(input.occurredAtUtcMs, input.venue, existing.ocaGroupId, input.ruleId);
        }
      }

      return {
        claimed: true,
        rule: this.getRuleV2(input.ruleId),
        canceledSiblingRuleIds,
      };
    });
  }

  public disableRulesForStrategyV2(
    venue: BrokerVenue,
    strategyId: string,
    status: 'DISABLED' | 'CANCELED_OCO',
    nowUtcMs: number,
  ): readonly string[] {
    return this.transaction(() => {
      const rows = this.db
        .prepare("SELECT rule_id FROM rules_v2 WHERE venue = ? AND strategy_id = ? AND status = 'ARMED'")
        .all(venue, strategyId);
      const ids = rows.map((r) => asString(r, 'rule_id'));
      if (ids.length > 0) {
        this.db
          .prepare(
            "UPDATE rules_v2 SET status = ?, enabled = 0, updated_at_utc_ms = ? WHERE venue = ? AND strategy_id = ? AND status = 'ARMED'",
          )
          .run(status, nowUtcMs, venue, strategyId);
      }
      return ids;
    });
  }

  public disableOrphanedRuleV2(
    ruleId: string,
    venue: BrokerVenue,
    revision: number,
    nowUtcMs: number,
  ): boolean {
    const res = this.db
      .prepare(
        "UPDATE rules_v2 SET status = 'DISABLED', enabled = 0, last_notice_code = 'AUTO_DISABLED_NO_OPEN_POSITION', last_notice_at_utc_ms = ?, updated_at_utc_ms = ? WHERE rule_id = ? AND venue = ? AND revision = ? AND status = 'ARMED'",
      )
      .run(nowUtcMs, nowUtcMs, ruleId, venue, revision);
    return Number(res.changes) === 1;
  }

  public upsertShadowComparison(input: UpsertShadowComparisonV2Input): ShadowComparisonRecordV2 {
    const updatedAt = input.updatedAtUtcMs ?? input.submittedAtUtcMs;
    return this.transaction(() => {
      this.db
        .prepare(
          [
            'INSERT INTO shadow_comparisons_v2(',
            'comparison_id, venue, real_order_id, sim_order_id, strategy_id, underlying, legs_json,',
            'qty, limit_net_debit_micros, submitted_at_utc_ms, real_state, sim_state,',
            'real_filled_qty, sim_filled_qty, real_avg_fill_net_debit_micros, sim_avg_fill_net_debit_micros,',
            'real_total_fee_micros, sim_total_fee_micros, real_ttf_ms, sim_ttf_ms, updated_at_utc_ms)',
            'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
            'ON CONFLICT(real_order_id) DO UPDATE SET',
            'sim_order_id = COALESCE(excluded.sim_order_id, shadow_comparisons_v2.sim_order_id),',
            'limit_net_debit_micros = excluded.limit_net_debit_micros,',
            'real_state = excluded.real_state,',
            'sim_state = excluded.sim_state,',
            'real_filled_qty = excluded.real_filled_qty,',
            'sim_filled_qty = excluded.sim_filled_qty,',
            'real_avg_fill_net_debit_micros = COALESCE(excluded.real_avg_fill_net_debit_micros, shadow_comparisons_v2.real_avg_fill_net_debit_micros),',
            'sim_avg_fill_net_debit_micros = COALESCE(excluded.sim_avg_fill_net_debit_micros, shadow_comparisons_v2.sim_avg_fill_net_debit_micros),',
            'real_total_fee_micros = COALESCE(excluded.real_total_fee_micros, shadow_comparisons_v2.real_total_fee_micros),',
            'sim_total_fee_micros = COALESCE(excluded.sim_total_fee_micros, shadow_comparisons_v2.sim_total_fee_micros),',
            'real_ttf_ms = COALESCE(excluded.real_ttf_ms, shadow_comparisons_v2.real_ttf_ms),',
            'sim_ttf_ms = COALESCE(excluded.sim_ttf_ms, shadow_comparisons_v2.sim_ttf_ms),',
            'updated_at_utc_ms = excluded.updated_at_utc_ms',
          ].join(' '),
        )
        .run(
          input.comparisonId,
          input.venue,
          input.realOrderId,
          input.simOrderId ?? null,
          input.strategyId ?? null,
          input.underlying,
          JSON.stringify(input.legs),
          input.qty,
          input.limitNetDebitMicros,
          input.submittedAtUtcMs,
          input.realState,
          input.simState,
          input.realFilledQty ?? 0,
          input.simFilledQty ?? 0,
          input.realAvgFillNetDebitMicros ?? null,
          input.simAvgFillNetDebitMicros ?? null,
          input.realTotalFeeMicros ?? null,
          input.simTotalFeeMicros ?? null,
          input.realTtfMs ?? null,
          input.simTtfMs ?? null,
          updatedAt,
        );
      const saved = this.getShadowComparisonByRealOrderId(input.realOrderId);
      if (saved === undefined) throw new Error('SHADOW_COMPARISON_SAVE_FAILED');
      return saved;
    });
  }

  public getShadowComparisonByRealOrderId(realOrderId: string): ShadowComparisonRecordV2 | undefined {
    const row = this.db
      .prepare('SELECT * FROM shadow_comparisons_v2 WHERE real_order_id = ?')
      .get(realOrderId);
    return row === undefined ? undefined : mapShadowComparisonV2Row(row);
  }

  public updateShadowRealOutcome(
    realOrderId: string,
    patch: {
      readonly realState?: CanonicalOrderState;
      readonly realFilledQty?: number;
      readonly realAvgFillNetDebitMicros?: Micros | null;
      readonly realTotalFeeMicros?: Micros | null;
      readonly realTtfMs?: number | null;
      readonly limitNetDebitMicros?: Micros;
      readonly qty?: number;
      readonly updatedAtUtcMs: number;
    },
  ): ShadowComparisonRecordV2 | undefined {
    return this.transaction(() => {
      const existing = this.getShadowComparisonByRealOrderId(realOrderId);
      if (existing === undefined) return undefined;
      this.db
        .prepare(
          [
            'UPDATE shadow_comparisons_v2 SET',
            'real_state = ?, real_filled_qty = ?, real_avg_fill_net_debit_micros = ?,',
            'real_total_fee_micros = ?, real_ttf_ms = ?, limit_net_debit_micros = ?, qty = ?, updated_at_utc_ms = ?',
            'WHERE real_order_id = ?',
          ].join(' '),
        )
        .run(
          patch.realState ?? existing.realState,
          patch.realFilledQty ?? existing.realFilledQty,
          patch.realAvgFillNetDebitMicros !== undefined
            ? patch.realAvgFillNetDebitMicros
            : existing.realAvgFillNetDebitMicros,
          patch.realTotalFeeMicros !== undefined ? patch.realTotalFeeMicros : existing.realTotalFeeMicros,
          patch.realTtfMs !== undefined ? patch.realTtfMs : existing.realTtfMs,
          patch.limitNetDebitMicros ?? existing.limitNetDebitMicros,
          patch.qty ?? existing.qty,
          patch.updatedAtUtcMs,
          realOrderId,
        );
      return this.getShadowComparisonByRealOrderId(realOrderId);
    });
  }

  public updateShadowSimOutcome(
    realOrderId: string,
    patch: {
      readonly simOrderId?: string | null;
      readonly simState?: CanonicalOrderState;
      readonly simFilledQty?: number;
      readonly simAvgFillNetDebitMicros?: Micros | null;
      readonly simTotalFeeMicros?: Micros | null;
      readonly simTtfMs?: number | null;
      readonly updatedAtUtcMs: number;
    },
  ): ShadowComparisonRecordV2 | undefined {
    return this.transaction(() => {
      const existing = this.getShadowComparisonByRealOrderId(realOrderId);
      if (existing === undefined) return undefined;
      this.db
        .prepare(
          [
            'UPDATE shadow_comparisons_v2 SET',
            'sim_order_id = ?, sim_state = ?, sim_filled_qty = ?, sim_avg_fill_net_debit_micros = ?,',
            'sim_total_fee_micros = ?, sim_ttf_ms = ?, updated_at_utc_ms = ?',
            'WHERE real_order_id = ?',
          ].join(' '),
        )
        .run(
          patch.simOrderId !== undefined ? patch.simOrderId : existing.simOrderId,
          patch.simState ?? existing.simState,
          patch.simFilledQty ?? existing.simFilledQty,
          patch.simAvgFillNetDebitMicros !== undefined
            ? patch.simAvgFillNetDebitMicros
            : existing.simAvgFillNetDebitMicros,
          patch.simTotalFeeMicros !== undefined ? patch.simTotalFeeMicros : existing.simTotalFeeMicros,
          patch.simTtfMs !== undefined ? patch.simTtfMs : existing.simTtfMs,
          patch.updatedAtUtcMs,
          realOrderId,
        );
      return this.getShadowComparisonByRealOrderId(realOrderId);
    });
  }

  public listShadowComparisons(
    venueFilter?: ShadowVenue | 'ALL',
    limit = 500,
  ): readonly ShadowComparisonRecordV2[] {
    const safeLimit = Math.max(1, Math.min(5_000, Math.trunc(limit)));
    if (venueFilter !== undefined && venueFilter !== 'ALL') {
      const rows = this.db
        .prepare(
          'SELECT * FROM shadow_comparisons_v2 WHERE venue = ? ORDER BY submitted_at_utc_ms DESC, comparison_id DESC LIMIT ?',
        )
        .all(venueFilter, safeLimit);
      return rows.map(mapShadowComparisonV2Row);
    }
    const rows = this.db
      .prepare(
        'SELECT * FROM shadow_comparisons_v2 ORDER BY submitted_at_utc_ms DESC, comparison_id DESC LIMIT ?',
      )
      .all(safeLimit);
    return rows.map(mapShadowComparisonV2Row);
  }

  private upsertLotInternal(lot: UpsertPositionLotV2Input): void {
    const status = lot.status ?? 'OPEN';
    const updatedAt = lot.updatedAtUtcMs ?? lot.openedAtUtcMs;
    this.db
      .prepare(
        [
          'INSERT INTO positions_lots(lot_id, venue, asset_class, symbol, underlying, signed_qty, multiplier,',
          'avg_net_debit_per_unit_micros, total_cost_micros, fees_paid_micros, expiration, option_type,',
          'strike_micros, exercise_style, is_standard, strategy_id, source_execution_id, status,',
          'opened_at_utc_ms, closed_at_utc_ms, updated_at_utc_ms)',
          'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          'ON CONFLICT(lot_id) DO UPDATE SET',
          'signed_qty = excluded.signed_qty,',
          'avg_net_debit_per_unit_micros = excluded.avg_net_debit_per_unit_micros,',
          'total_cost_micros = excluded.total_cost_micros,',
          'fees_paid_micros = excluded.fees_paid_micros,',
          'status = excluded.status,',
          'closed_at_utc_ms = excluded.closed_at_utc_ms,',
          'updated_at_utc_ms = excluded.updated_at_utc_ms',
        ].join(' '),
      )
      .run(
        lot.lotId,
        lot.venue,
        lot.assetClass,
        lot.symbol,
        lot.underlying,
        lot.signedQty,
        lot.multiplier,
        lot.avgNetDebitPerUnitMicros,
        lot.totalCostMicros,
        lot.feesPaidMicros ?? 0n,
        lot.expiration ?? null,
        lot.optionType ?? null,
        lot.strikeMicros ?? null,
        lot.exerciseStyle ?? null,
        lot.isStandard ? 1 : 0,
        lot.strategyId ?? null,
        lot.sourceExecutionId ?? null,
        status,
        lot.openedAtUtcMs,
        lot.closedAtUtcMs ?? null,
        updatedAt,
      );
  }

  private insertOrderEvent(
    orderId: string,
    eventType: string,
    state: CanonicalOrderState,
    payloadJson: string | null,
    occurredAtUtcMs: number,
  ): void {
    this.db
      .prepare(
        [
          'INSERT INTO order_events_v2(order_id, event_type, state, payload_json, occurred_at_utc_ms)',
          'VALUES (?, ?, ?, ?, ?)',
        ].join(' '),
      )
      .run(orderId, eventType, state, payloadJson, occurredAtUtcMs);
  }
}
