import type { IncomingMessage, ServerResponse } from 'node:http';
import type { BrokerVenue, EnvMode, ExecutionContextSnapshot, LegIntentInput, LimitWalkerConfigDto, OrderIntentRequestDto,
  ShadowVenue, StagedExitRuleDto, StrategyType } from '../../core/execution/index.js';
import { parseDecimalToMicros } from '../../core/execution/index.js';
import { validateTrailingTpConfig } from '../../core/execution/advancedRules.js';
import type { RuleKindV2, RuleTriggerModeV2 } from './execStoreV2.js';
import { AlpacaHttpError } from './alpacaBrokerClient.js';
import { ExecutionError } from './executionService.js';
import type { ExecutionService, V2RuleUpsertRequest } from './executionService.js';
import type { SyntheticRuleInput } from './journalStore.js';
import type { LocalSimConfig } from './sim/localSimBroker.js';

export const EXECUTION_API_PREFIX = '/api/v1/exec/';
const METHODS = 'GET, POST, PATCH, DELETE, OPTIONS';

type Obj = Readonly<Record<string, unknown>>;
const STRATEGIES = ['BULL_PUT_CREDIT', 'BEAR_CALL_CREDIT', 'BULL_CALL_DEBIT', 'BEAR_PUT_DEBIT', 'IRON_CONDOR', 'CUSTOM_DEFINED'] as const;

function invalid(code = 'INVALID_EXECUTION_REQUEST'): never { throw new ExecutionError(400, code); }
function obj(input: unknown): Obj {
  return typeof input === 'object' && input !== null && !Array.isArray(input) ? input as Obj : invalid();
}
function choice<const T extends string>(input: unknown, allowed: readonly T[]): T {
  const found = allowed.find(x => x === input);
  return found ?? invalid();
}
function text(input: unknown, limit = 128): string {
  return typeof input === 'string' && input.length > 0 && input.length <= limit ? input : invalid();
}
function key(input: unknown): string {
  const value = text(input);
  return /^[a-zA-Z0-9_-]+$/.test(value) ? value : invalid();
}
function int(input: unknown, min = 1, max = Number.MAX_SAFE_INTEGER): number {
  return typeof input === 'number' && Number.isSafeInteger(input) && input >= min && input <= max ? input : invalid();
}
function bool(input: unknown): boolean { return typeof input === 'boolean' ? input : invalid(); }
function price(input: unknown, positive = true): string {
  const value = text(input, 80);
  const micros = parseDecimalToMicros(value);
  return micros === null || positive && micros <= 0n ? invalid('INVALID_DECIMAL') : value;
}
function opt<T>(input: unknown, fn: (value: unknown) => T): T | null {
  return input === undefined || input === null ? null : fn(input);
}
function legs(input: unknown, minLegs = 2): readonly LegIntentInput[] {
  if (!Array.isArray(input) || input.length < minLegs || input.length > 4) return invalid('INVALID_LEG_COUNT');
  return input.map(item => {
    const row = obj(item);
    return { symbol: text(row['symbol'], 21), side: choice(row['side'], ['buy','sell']), ratioQty: int(row['ratioQty']) };
  });
}
function walker(input: unknown): LimitWalkerConfigDto {
  const row = obj(input);
  return { enabled: bool(row['enabled']), startAt: choice(row['startAt'], ['MID','CUSTOM']),
    stepSize: price(row['stepSize']), intervalSeconds: int(row['intervalSeconds'], 5, 120),
    maxConcessionFromStart: price(row['maxConcessionFromStart']), hardPriceCapAbs: price(row['hardPriceCapAbs']),
    ...(row['cancelOnCap'] === undefined ? {} : { cancelOnCap: bool(row['cancelOnCap']) }),
    splitFallbackQty: opt(row['splitFallbackQty'], int) };
}
function context(input: unknown): ExecutionContextSnapshot {
  const row = obj(input);
  return {
    spot: opt(row['spot'], x => price(x, false)), gammaRegime: opt(row['gammaRegime'], text),
    zeroGamma: opt(row['zeroGamma'], x => price(x, false)), callWall: opt(row['callWall'], x => price(x, false)),
    putWall: opt(row['putWall'], x => price(x, false)), sma200_1h: opt(row['sma200_1h'], x => price(x, false)),
    dr1VrpSpreadPts: opt(row['dr1VrpSpreadPts'], x => price(x, false)), v22VrpRegime: opt(row['v22VrpRegime'], text),
    v22Sigma2dPct: opt(row['v22Sigma2dPct'], x => price(x, false)),
  };
}
function parseStagedExitRule(input: unknown): StagedExitRuleDto {
  const row = obj(input);
  const mode = choice(row['mode'], ['ALERT_ONLY', 'SEMI_AUTO', 'AUTO_EXEC']);
  const ruleKind = choice<'BRACKET' | 'TRAILING_TP' | 'SPOT_TRIGGER'>(
    row['ruleKind'] ?? 'BRACKET',
    ['BRACKET', 'TRAILING_TP', 'SPOT_TRIGGER'],
  );
  const triggerMode = choice<'TICK_SPOT' | 'BAR_CLOSE' | 'COMBO_MARK'>(
    row['triggerMode'] ?? (ruleKind === 'SPOT_TRIGGER' ? 'BAR_CLOSE' : 'COMBO_MARK'),
    ['TICK_SPOT', 'BAR_CLOSE', 'COMBO_MARK'],
  );
  const ruleId = row['ruleId'] === undefined ? undefined : key(row['ruleId']);
  const ocaGroupId = opt(row['ocaGroupId'], key);
  const enabled = row['enabled'] === undefined ? true : bool(row['enabled']);
  const autoExecConfirmedAtUtcMs = opt(row['autoExecConfirmedAtUtcMs'], int);
  const ruleQty = opt(row['ruleQty'], x => int(x, 1));
  const tpCloseDebitAbs = opt(row['tpCloseDebitAbs'], price);
  const slCloseDebitAbs = opt(row['slCloseDebitAbs'], price);
  const tpCloseNetDebit = opt(row['tpCloseNetDebit'], x => price(x, false));
  const slCloseNetDebit = opt(row['slCloseNetDebit'], x => price(x, false));
  const activationProfitUsd = opt(row['activationProfitUsd'], parseTrailingDecimalStr);
  const trailingOffsetUsd = opt(row['trailingOffsetUsd'], parseTrailingDecimalStr);
  const trailingPctBps = opt(row['trailingPctBps'], x => int(x, 1, 9_999));
  const debounceMs = row['debounceMs'] === undefined ? undefined : int(row['debounceMs'], 0);
  const hysteresisBps = row['hysteresisBps'] === undefined ? undefined : int(row['hysteresisBps'], 0, 9_999);
  const parsedStruct = opt(row['structural'], x => v2Structural(x, true));
  const walkerConfig = opt(row['walkerConfig'], walker);
  return {
    ...(ruleId === undefined ? {} : { ruleId }),
    ocaGroupId,
    enabled,
    mode,
    autoExecConfirmedAtUtcMs,
    ruleKind,
    triggerMode,
    ruleQty,
    tpCloseDebitAbs,
    slCloseDebitAbs,
    tpCloseNetDebit,
    slCloseNetDebit,
    activationProfitUsd,
    trailingOffsetUsd,
    trailingPctBps,
    ...(debounceMs === undefined ? {} : { debounceMs }),
    ...(hysteresisBps === undefined ? {} : { hysteresisBps }),
    structural: parsedStruct,
    walkerConfig,
  };
}

function intent(body: Obj, allowSingleLegAndZeroDebit: boolean): OrderIntentRequestDto {
  const action = choice(body['action'], ['OPEN','CLOSE','REDUCE','ROLL']);
  const strategyId = opt(body['strategyId'], key);
  if (action !== 'OPEN' && strategyId === null) invalid('CLOSE_REQUIRES_STRATEGY_ID');
  const timeInForce = allowSingleLegAndZeroDebit && body['timeInForce'] !== undefined
    ? choice(body['timeInForce'], ['DAY', 'GTC', 'IOC', 'GTD'])
    : undefined;
  const expireAtUtcMs = allowSingleLegAndZeroDebit && body['expireAtUtcMs'] !== undefined
    ? opt(body['expireAtUtcMs'], x => int(x, 1))
    : undefined;
  const ocaGroupId = allowSingleLegAndZeroDebit && body['ocaGroupId'] !== undefined
    ? opt(body['ocaGroupId'], key)
    : undefined;
  const stagedExitRule =
    body['stagedExitRule'] === undefined || body['stagedExitRule'] === null
      ? undefined
      : parseStagedExitRule(body['stagedExitRule']);
  let stagedExitRules: readonly StagedExitRuleDto[] | undefined;
  if (body['stagedExitRules'] !== undefined && body['stagedExitRules'] !== null) {
    if (!Array.isArray(body['stagedExitRules']) || body['stagedExitRules'].length > 4) {
      invalid('INVALID_STAGED_RULES');
    }
    stagedExitRules = body['stagedExitRules'].map(parseStagedExitRule);
  }
  if (action !== 'OPEN' && (stagedExitRule !== undefined || (stagedExitRules !== undefined && stagedExitRules.length > 0))) {
    invalid('STAGED_RULES_OPEN_ONLY');
  }
  const allowZeroDebit = allowSingleLegAndZeroDebit || action === 'ROLL';
  return {
    action, strategyId, env: choice(body['env'], ['PAPER','LIVE']),
    strategyType: choice<StrategyType>(body['strategyType'], STRATEGIES), underlying: text(body['underlying'], 6),
    qty: int(body['qty']), legs: legs(body['legs'], allowSingleLegAndZeroDebit && action !== 'ROLL' ? 1 : 2),
    priceType: choice(body['priceType'], ['DEBIT','CREDIT']),
    limitPriceAbs: price(body['limitPriceAbs'], !allowZeroDebit),
    ...(timeInForce === undefined ? {} : { timeInForce }),
    ...(expireAtUtcMs === undefined ? {} : { expireAtUtcMs }),
    ...(ocaGroupId === undefined ? {} : { ocaGroupId }),
    ...(stagedExitRule === undefined ? {} : { stagedExitRule }),
    ...(stagedExitRules === undefined ? {} : { stagedExitRules }),
    walkerConfig: opt(body['walkerConfig'], walker),
    contextSnapshot: opt(body['contextSnapshot'], context),
  };
}

function simConfigPatch(body: Obj): Partial<LocalSimConfig> {
  return {
    ...('matchingPolicy' in body ? { matchingPolicy: choice(body['matchingPolicy'], ['CALIBRATED_COB', 'STRICT_NATURAL']) } : {}),
    ...('exchangeProfile' in body ? { exchangeProfile: choice(body['exchangeProfile'], ['CONSERVATIVE_TAKER', 'PRO_RATA_NEUTRAL', 'PASSIVE_MAKER']) } : {}),
    ...('latencyMs' in body ? { latencyMs: int(body['latencyMs'], 0, 60_000) } : {}),
    ...('simulateIbkrAutoLiquidation' in body ? { simulateIbkrAutoLiquidation: bool(body['simulateIbkrAutoLiquidation']) } : {}),
    ...('allowLeaps' in body ? { allowLeaps: bool(body['allowLeaps']) } : {}),
    ...('enforceLegacyPdtUnder25k' in body ? { enforceLegacyPdtUnder25k: bool(body['enforceLegacyPdtUnder25k']) } : {}),
    ...('allowOpeningWindowForTest' in body ? { allowOpeningWindowForTest: bool(body['allowOpeningWindowForTest']) } : {}),
    ...('autoEvaluateOnSubmit' in body ? { autoEvaluateOnSubmit: bool(body['autoEvaluateOnSubmit']) } : {}),
  };
}

function structural(value: unknown): NonNullable<SyntheticRuleInput['structural']> {
  const row = obj(value);
  const timeframe = choice(row['timeframe'] ?? '1h', ['5m','15m','1h','1H']);
  const level = opt(row['level'], price);
  return { timeframe: timeframe === '1H' ? '1h' : timeframe,
    anchor: choice(row['anchor'], ['ZERO_GAMMA','PUT_WALL','CALL_WALL','SMA_200','SHORT_STRIKE']),
    direction: choice(row['direction'], ['ABOVE','BELOW']), ...(level === null ? {} : { level }) };
}

function rule(body: Obj, env: EnvMode, ruleId: string, prior?: Obj): SyntheticRuleInput {
  const field = (json: string, sql: string): unknown => json in body ? body[json] : prior?.[sql];
  const strategyId = key(field('strategyId', 'strategy_id'));
  const oldStructural = prior?.['structural_anchor'] == null ? null : {
    anchor: prior['structural_anchor'], timeframe: prior['structural_timeframe'], direction: prior['structural_direction'],
    level: prior['strategy_id'] === strategyId ? prior['structural_level'] : null,
  };
  const enabled = field('enabled', 'enabled');
  const mode = choice(field('mode', 'mode'), ['ALERT_ONLY','SEMI_AUTO','AUTO_EXEC']);
  const confirmed = opt(field('autoExecConfirmedAtUtcMs', 'auto_exec_confirmed_at_utc_ms'), int);
  const active = enabled === 0 || enabled === 1 ? enabled === 1 : bool(enabled);
  if (mode === 'AUTO_EXEC' && confirmed === null) invalid('AUTO_EXEC_REQUIRES_CONFIRMATION');
  const savedWalker = prior?.['walker_config_json'];
  const walkerConfig = opt('walkerConfig' in body ? body['walkerConfig']
    : typeof savedWalker === 'string' ? JSON.parse(savedWalker) as unknown : null, walker);
  if (mode === 'AUTO_EXEC' && walkerConfig?.enabled !== true) invalid('AUTO_EXEC_REQUIRES_WALKER');
  if (body['env'] !== undefined && body['env'] !== env || body['ruleId'] !== undefined && body['ruleId'] !== ruleId) invalid();
  return { env, ruleId, strategyId, enabled: active, mode, walkerConfig,
    autoExecConfirmedAtUtcMs: confirmed, tpCloseDebitAbs: opt(field('tpCloseDebitAbs', 'tp_close_debit_abs'), price),
    slCloseDebitAbs: opt(field('slCloseDebitAbs', 'sl_close_debit_abs'), price),
    debounceSeconds: int(field('debounceSeconds', 'debounce_seconds') ?? 10, 0),
    structural: opt('structural' in body ? body['structural'] : oldStructural, structural) };
}

function v2Structural(value: unknown, allowNullTimeframe: boolean): NonNullable<V2RuleUpsertRequest['structural']> {
  const row = obj(value);
  const rawTf = row['timeframe'];
  let timeframe: '1m' | '5m' | '15m' | '1h' | null;
  if (rawTf === null || rawTf === undefined) {
    timeframe = allowNullTimeframe ? null : '1h';
  } else {
    const picked = choice(rawTf, ['1m', '5m', '15m', '1h', '1H']);
    timeframe = picked === '1H' ? '1h' : picked;
  }
  const level = opt(row['level'], price);
  return {
    timeframe,
    anchor: choice(row['anchor'], ['ZERO_GAMMA', 'PUT_WALL', 'CALL_WALL', 'SMA_200', 'SHORT_STRIKE']),
    direction: choice(row['direction'], ['ABOVE', 'BELOW']),
    level,
  };
}

function parseTrailingDecimalStr(raw: unknown): string {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) throw new ExecutionError(400, 'INVALID_TRAILING_CONFIG', 'Invalid trailing decimal');
    return raw.toFixed(6);
  }
  if (typeof raw === 'string' && raw.trim().length <= 80) {
    return raw.trim();
  }
  throw new ExecutionError(400, 'INVALID_TRAILING_CONFIG', 'Invalid trailing decimal');
}

function v2Rule(body: Obj, env: EnvMode, ruleId: string, prior?: Obj): V2RuleUpsertRequest {
  const field = (json: string, sql: string): unknown => json in body ? body[json] : prior?.[sql];
  if (body['env'] !== undefined && body['env'] !== env || body['ruleId'] !== undefined && body['ruleId'] !== ruleId) invalid();
  const strategyId = key(field('strategyId', 'strategy_id'));
  const enabled = field('enabled', 'enabled');
  const active = enabled === 0 || enabled === 1 ? enabled === 1 : bool(enabled);
  const mode = choice(field('mode', 'mode'), ['ALERT_ONLY', 'SEMI_AUTO', 'AUTO_EXEC']);
  const confirmed = opt(field('autoExecConfirmedAtUtcMs', 'auto_exec_confirmed_at_utc_ms'), int);
  if (mode === 'AUTO_EXEC' && confirmed === null) invalid('AUTO_EXEC_REQUIRES_CONFIRMATION');
  const savedWalker = prior?.['walker_config_json'];
  const walkerConfig = opt('walkerConfig' in body ? body['walkerConfig']
    : typeof savedWalker === 'string' ? JSON.parse(savedWalker) as unknown : null, walker);
  if (mode === 'AUTO_EXEC' && walkerConfig?.enabled !== true) invalid('AUTO_EXEC_REQUIRES_WALKER');

  const tpCloseDebitAbs = opt(field('tpCloseDebitAbs', 'tp_close_debit_abs'), price);
  const slCloseDebitAbs = opt(field('slCloseDebitAbs', 'sl_close_debit_abs'), price);
  const tpCloseNetDebit = opt(
    'tpCloseNetDebit' in body ? body['tpCloseNetDebit'] : prior?.['tpCloseNetDebit'],
    x => price(x, false),
  );
  const slCloseNetDebit = opt(
    'slCloseNetDebit' in body ? body['slCloseNetDebit'] : prior?.['slCloseNetDebit'],
    x => price(x, false),
  );
  const ruleQty = opt(
    'ruleQty' in body ? body['ruleQty'] : (prior?.['ruleQty'] ?? prior?.['rule_qty']),
    x => int(x, 1),
  );
  const oldStructural = prior?.['structural_anchor'] == null ? null : {
    anchor: prior['structural_anchor'],
    timeframe: prior['structural_timeframe'],
    direction: prior['structural_direction'],
    level: prior['strategy_id'] === strategyId ? prior['structural_level'] : null,
  };
  const rawStruct = 'structural' in body ? body['structural'] : oldStructural;
  const rawRuleKind = 'ruleKind' in body ? body['ruleKind'] : prior?.['ruleKind'];
  const hasTrailingInput =
    'trailingOffsetUsd' in body ||
    'trailingPctBps' in body ||
    prior?.['trailingOffsetUsd'] != null ||
    prior?.['trailingPctBps'] != null;
  const ruleKind: RuleKindV2 =
    rawRuleKind !== undefined
      ? choice<RuleKindV2>(rawRuleKind, ['BRACKET', 'TRAILING_TP', 'SPOT_TRIGGER'])
      : hasTrailingInput
        ? 'TRAILING_TP'
        : rawStruct !== null && rawStruct !== undefined && tpCloseDebitAbs === null && slCloseDebitAbs === null
          ? 'SPOT_TRIGGER'
          : 'BRACKET';

  const rawTriggerMode = 'triggerMode' in body ? body['triggerMode'] : prior?.['triggerMode'];
  const parsedStruct = opt(rawStruct, x => v2Structural(x, true));
  const triggerMode: RuleTriggerModeV2 =
    rawTriggerMode !== undefined
      ? choice<RuleTriggerModeV2>(rawTriggerMode, ['TICK_SPOT', 'BAR_CLOSE', 'COMBO_MARK'])
      : ruleKind === 'SPOT_TRIGGER'
        ? parsedStruct?.timeframe != null
          ? 'BAR_CLOSE'
          : 'TICK_SPOT'
        : 'COMBO_MARK';

  const ocaGroupId = opt('ocaGroupId' in body ? body['ocaGroupId'] : prior?.['ocaGroupId'], key);
  const hysteresisBps = int('hysteresisBps' in body ? body['hysteresisBps'] : (prior?.['hysteresisBps'] ?? 0), 0, 9_999);
  const debounceMs =
    'debounceMs' in body
      ? int(body['debounceMs'], 0)
      : 'debounceSeconds' in body
        ? int(body['debounceSeconds'], 0) * 1_000
        : typeof prior?.['debounceMs'] === 'number'
          ? prior['debounceMs']
          : ruleKind === 'SPOT_TRIGGER'
            ? 1_500
            : 0;

  let trailingOffsetUsd: string | null = null;
  let trailingPctBps: number | null = null;
  let activationProfitUsd: string | null = null;

  if (ruleKind === 'TRAILING_TP') {
    const rawOff = 'trailingOffsetUsd' in body ? body['trailingOffsetUsd'] : prior?.['trailingOffsetUsd'];
    const rawPct = 'trailingPctBps' in body ? body['trailingPctBps'] : prior?.['trailingPctBps'];
    const rawAct = 'activationProfitUsd' in body ? body['activationProfitUsd'] : prior?.['activationProfitUsd'];

    let offsetMicros: bigint | null = null;
    if (rawOff !== undefined && rawOff !== null) {
      const str = parseTrailingDecimalStr(rawOff);
      offsetMicros = parseDecimalToMicros(str);
      if (offsetMicros === null || offsetMicros <= 0n) {
        throw new ExecutionError(400, 'INVALID_TRAILING_CONFIG', 'trailingOffsetUsd must be > 0');
      }
      trailingOffsetUsd = str;
    }

    if (rawPct !== undefined && rawPct !== null) {
      if (typeof rawPct !== 'number' || !Number.isSafeInteger(rawPct)) {
        throw new ExecutionError(400, 'INVALID_TRAILING_CONFIG', 'trailingPctBps must be an integer in (0, 10000)');
      }
      trailingPctBps = rawPct;
    }

    let actMicros: bigint | null = null;
    if (rawAct !== undefined && rawAct !== null) {
      const actStr = parseTrailingDecimalStr(rawAct);
      actMicros = parseDecimalToMicros(actStr);
      if (actMicros === null || actMicros < 0n) {
        throw new ExecutionError(400, 'INVALID_TRAILING_CONFIG', 'activationProfitUsd must be >= 0');
      }
      activationProfitUsd = actStr;
    }

    const valid = validateTrailingTpConfig({
      trailingOffsetMicros: offsetMicros,
      trailingPctBps,
      activationProfitMicros: actMicros,
    });
    if (!valid.ok) {
      throw new ExecutionError(400, 'INVALID_TRAILING_CONFIG', valid.reason);
    }
  }

  return {
    env,
    ruleId,
    strategyId,
    ocaGroupId,
    enabled: active,
    mode,
    autoExecConfirmedAtUtcMs: confirmed,
    ruleKind,
    triggerMode,
    ruleQty,
    tpCloseDebitAbs,
    slCloseDebitAbs,
    tpCloseNetDebit,
    slCloseNetDebit,
    activationProfitUsd,
    trailingOffsetUsd,
    trailingPctBps,
    debounceMs,
    hysteresisBps,
    structural: parsedStruct,
    walkerConfig,
  };
}

function parseJson(value: string): unknown {
  try { return JSON.parse(value) as unknown; } catch { return invalid('INVALID_EXECUTION_JSON'); }
}

async function readBody(req: IncomingMessage): Promise<Obj> {
  const contentType = req.headers['content-type']?.split(';')[0]?.trim().toLowerCase();
  if (contentType !== 'application/json') throw new ExecutionError(415, 'EXECUTION_JSON_REQUIRED');
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    total += buf.length;
    if (total > 64 * 1024) throw new ExecutionError(413, 'EXECUTION_BODY_TOO_LARGE');
    chunks.push(buf);
  }
  return obj(parseJson(Buffer.concat(chunks).toString('utf8')));
}

function send(res: ServerResponse, status: number, value?: unknown): void {
  res.statusCode = status;
  res.setHeader('Cache-Control', 'no-store');
  if (value === undefined) { res.end(); return; }
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(value));
}

function queryInt(value: string | null, defaultValue: number, min: number, max: number): number {
  if (value === null) return defaultValue;
  if (!/^\d+$/.test(value)) return invalid();
  return int(Number(value), min, max);
}

function methodNotAllowed(res: ServerResponse, allow: string): void {
  res.setHeader('Allow', allow);
  send(res, 405, { code: 'EXECUTION_METHOD_NOT_ALLOWED' });
}

export async function routeExecution(req: IncomingMessage, res: ServerResponse, url: URL,
  service: ExecutionService | undefined): Promise<void> {
  res.setHeader('Access-Control-Allow-Methods', METHODS);
  const method = req.method;
  if (method === 'OPTIONS') { send(res, 204); return; }
  if (method !== 'GET' && method !== 'POST' && method !== 'PATCH' && method !== 'DELETE') {
    methodNotAllowed(res, METHODS); return;
  }
  if (service === undefined) { send(res, 503, { code: 'EXECUTION_UNAVAILABLE' }); return; }
  const path = url.pathname.slice(EXECUTION_API_PREFIX.length);
  const [resource, id, operation, ...rest] = path.split('/');
  try {
    if (method === 'GET') {
      if (path === 'account') { send(res, 200, await service.getAccountSummary()); return; }
      if (path === 'positions/grouped') { send(res, 200, await service.getGroupedPositions()); return; }
      if (path === 'orders/active') { send(res, 200, await service.listActiveOrders()); return; }
      if (path === 'rules') { send(res, 200, service.listRules()); return; }
      if (path === 'journal') {
        const rawVenue = url.searchParams.get('venue');
        const venueFilter = rawVenue === null ? undefined
          : choice<BrokerVenue | 'ALL'>(rawVenue, ['ALL', 'LOCAL_SIM', 'ALPACA_PAPER', 'IBKR_PAPER', 'IBKR_LIVE']);
        send(res, 200, service.getJournal(queryInt(url.searchParams.get('limit'), 50, 1, 500),
          queryInt(url.searchParams.get('offset'), 0, 0, Number.MAX_SAFE_INTEGER), venueFilter)); return;
      }
      if (path === 'quotes/combo') {
        send(res, 200, await service.getComboQuotes(legs(parseJson(text(url.searchParams.get('legs'), 4096)), service.allowsSingleLegAndZeroDebit ? 1 : 2))); return;
      }
      if (path === 'risk-alerts') {
        send(res, 200, service.getRiskAlerts()); return;
      }
      if (path === 'greeks') {
        send(res, 200, service.getPortfolioGreeks()); return;
      }
      if (path === 'portfolio/analytics') {
        const rawMuted = url.searchParams.get('mutedIds');
        const mutedPositionIds =
          rawMuted === null || rawMuted.trim().length === 0
            ? []
            : rawMuted
                .split(',')
                .map((s) => s.trim())
                .filter((s) => s.length > 0);
        send(res, 200, await service.getPortfolioAnalytics({ mutedPositionIds })); return;
      }
      if (path === 'shadow/report') {
        const rawVenue = url.searchParams.get('venue');
        const venueFilter: ShadowVenue | 'ALL' = rawVenue === null
          ? 'ALL'
          : choice<ShadowVenue | 'ALL'>(rawVenue, ['ALL', 'IBKR_PAPER', 'IBKR_LIVE']);
        send(res, 200, service.getShadowReport(venueFilter)); return;
      }
    }
    if (method === 'POST') {
      if (path === 'kill-switch') { send(res, 200, await service.triggerKillSwitch()); return; }
      if (path === 'session/mode') {
        const body = await readBody(req);
        send(res, 200, await service.setSessionEnv(choice(body['env'], ['PAPER','LIVE']), {
          ...(body['confirmPhrase'] === undefined ? {} : { confirmPhrase: text(body['confirmPhrase']) }),
        })); return;
      }
      if (path === 'session/venue') {
        const body = await readBody(req);
        send(res, 200, await service.setSessionVenue({
          venue: choice<BrokerVenue>(body['venue'], ['LOCAL_SIM', 'ALPACA_PAPER', 'IBKR_PAPER', 'IBKR_LIVE']),
          ...(body['confirmPhrase'] === undefined ? {} : { confirmPhrase: text(body['confirmPhrase']) }),
        })); return;
      }
      if (path === 'sim/reset') {
        const body = await readBody(req);
        const initialCashUsd = body['initialCashUsd'];
        let normalizedCash: number | string | undefined;
        if (initialCashUsd !== undefined) {
          if (typeof initialCashUsd === 'number') {
            if (!Number.isFinite(initialCashUsd) || initialCashUsd <= 0) invalid('INVALID_SIM_CASH');
            normalizedCash = initialCashUsd;
          } else if (typeof initialCashUsd === 'string') {
            const trimmed = initialCashUsd.trim();
            const parsed = parseDecimalToMicros(trimmed);
            if (parsed === null || parsed <= 0n) invalid('INVALID_SIM_CASH');
            normalizedCash = trimmed;
          } else {
            invalid('INVALID_SIM_CASH');
          }
        }
        send(res, 200, await service.resetSimAccount(normalizedCash)); return;
      }
      if (path === 'sim/config') {
        const body = await readBody(req);
        send(res, 200, service.updateSimConfig(simConfigPatch(body))); return;
      }
      if (path === 'preview') { send(res, 200, await service.createDryRunPreview(intent(await readBody(req), service.allowsSingleLegAndZeroDebit))); return; }
      if (path === 'submit') {
        const body = await readBody(req);
        send(res, 200, await service.submitPreview({ previewToken: key(body['previewToken']),
          confirmEnv: choice(body['confirmEnv'], ['PAPER','LIVE']),
          ...(body['idempotencyKey'] === undefined ? {} : { idempotencyKey: key(body['idempotencyKey']) }),
        })); return;
      }
      if (resource === 'combos' && id !== undefined && operation === 'close-preview' && rest.length === 0) {
        const body = await readBody(req);
        const hasCloseQty = 'closeQty' in body && body['closeQty'] !== undefined && body['closeQty'] !== null;
        let closeQty: number | undefined;
        let percent: 50 | 100 | undefined;
        if (hasCloseQty) {
          if (typeof body['closeQty'] !== 'number') invalid('INVALID_REDUCE_QTY');
          closeQty = body['closeQty'];
        } else {
          const rawPct = body['closePct'];
          if (rawPct !== 50 && rawPct !== 100) invalid('INVALID_CLOSE_PERCENT');
          percent = rawPct;
        }
        const tif = service.allowsSingleLegAndZeroDebit && body['timeInForce'] !== undefined
          ? choice(body['timeInForce'], ['DAY', 'GTC', 'IOC', 'GTD'])
          : undefined;
        const oca = service.allowsSingleLegAndZeroDebit && body['ocaGroupId'] !== undefined
          ? opt(body['ocaGroupId'], key)
          : undefined;
        send(res, 200, await service.createCloseComboPreview(key(id), {
          ...(closeQty === undefined ? {} : { closeQty }),
          ...(percent === undefined ? {} : { closePct: percent }),
          priceMode: choice(body['priceMode'], ['MID','NATURAL']),
          ...(body['limitPriceOverrideAbs'] === undefined ? {} : { limitPriceOverrideAbs: price(body['limitPriceOverrideAbs']) }),
          ...(tif === undefined ? {} : { timeInForce: tif }),
          ...(oca === undefined ? {} : { ocaGroupId: oca }),
          walkerConfig: opt(body['walkerConfig'], walker),
        })); return;
      }
      if (path === 'rules') {
        const body = await readBody(req);
        if (service.isLocalSimVenue) {
          const parsed = v2Rule(body, service.sessionEnv, key(body['ruleId']));
          send(res, 201, service.upsertRuleV2(parsed, 'create')); return;
        }
        const parsed = rule(body, service.sessionEnv, key(body['ruleId']));
        send(res, 201, await service.upsertRule(parsed, 'create')); return;
      }
    }
    if (method === 'PATCH' && id !== undefined) {
      if (resource === 'combos' && operation === 'metadata' && rest.length === 0) {
        const body = await readBody(req);
        send(res, 200, await service.updateHeuristicComboMetadata(key(id), {
          ...(!('label' in body) ? {} : { label: opt(body['label'], text) }),
          ...(!('entryNetPriceSigned' in body) ? {} : { entryNetPriceSigned: opt(body['entryNetPriceSigned'], x => price(x, false)) }),
        })); return;
      }
      if (resource === 'rules' && operation === undefined) {
        const session = service.sessionEnv;
        const body = await readBody(req);
        if (session !== service.sessionEnv) throw new ExecutionError(409, 'EXECUTION_SESSION_CHANGED');
        if (service.isLocalSimVenue) {
          const prior = service.getRule(key(id));
          send(res, 200, service.upsertRuleV2(v2Rule(body, session, key(id), prior), 'update')); return;
        }
        send(res, 200, await service.upsertRule(rule(body, session, key(id), service.getRule(key(id))), 'update')); return;
      }
    }
    if (method === 'DELETE' && id !== undefined && operation === undefined) {
      if (resource === 'orders' && id !== 'active') { await service.cancelActiveOrder(key(id)); send(res, 204); return; }
      if (resource === 'rules') {
        const env = url.searchParams.get('env');
        service.deleteRule(key(id), env === null ? undefined : choice(env, ['PAPER', 'LIVE']));
        send(res, 204); return;
      }
    }
    const expected = path === 'rules' ? 'GET, POST'
      : ['account','positions/grouped','quotes/combo','orders/active','journal','risk-alerts','greeks','portfolio/analytics','shadow/report'].includes(path) ? 'GET'
        : ['session/mode','session/venue','sim/reset','sim/config','preview','submit','kill-switch'].includes(path) ? 'POST'
          : resource === 'combos' && rest.length === 0 && operation === 'metadata' ? 'PATCH'
            : resource === 'combos' && rest.length === 0 && operation === 'close-preview' ? 'POST'
              : resource === 'orders' && id !== undefined && operation === undefined ? 'DELETE'
                : resource === 'rules' && id !== undefined && operation === undefined ? 'PATCH, DELETE' : null;
    if (expected !== null) methodNotAllowed(res, expected);
    else send(res, 404, { code: 'EXECUTION_ROUTE_NOT_FOUND' });
  } catch (error) {
    if (error instanceof ExecutionError) {
      send(res, error.status, error.reason === undefined ? { code: error.code } : { code: error.code, reason: error.reason });
    }
    else if (error instanceof AlpacaHttpError) send(res, 502, { code: 'ALPACA_UPSTREAM_ERROR', brokerStatus: error.statusCode });
    else send(res, 500, { code: 'EXECUTION_INTERNAL_ERROR' });
  }
}
