import WebSocket from 'ws';
import type {
  AssetClass,
  BrokerAccountSnapshot,
  BrokerErrorCode,
  BrokerOrderStatusResult,
  BrokerPositionSnapshot,
  CanonicalOrderState,
  ContractDescriptor,
  ExecutionBroker,
  ExerciseStyle,
  Micros,
  NormalizedBrokerError,
  NormalizedOrderIntent,
  WhatIfMarginPreview,
} from '../../../core/execution/index.js';

export type IbkrVenue = 'IBKR_PAPER' | 'IBKR_LIVE';

const DEFAULT_IBKR_BRIDGE_URL = 'http://127.0.0.1:8789';
const DEFAULT_HTTP_TIMEOUT_MS = 8_000;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

export interface IbkrPriceIncrementStep {
  readonly lowEdgeMicros: Micros;
  readonly incrementMicros: Micros;
}

export interface IbkrResolvedContractDto extends ContractDescriptor {
  readonly tradingClass: string;
  readonly marketRuleId: number | null;
  readonly priceIncrements: readonly IbkrPriceIncrementStep[];
}

export interface IbkrSidecarHealth {
  readonly ok: boolean;
  readonly venue: IbkrVenue;
  readonly host: string;
  readonly port: number;
  readonly connected: boolean;
  readonly synchronized: boolean;
  readonly needsResync: boolean;
  readonly accountId: string | null;
  readonly lastGatewayTimeUtcSec: number | null;
  readonly lastTruthProbeMs: number | null;
  readonly truthProbeCount: number;
  readonly fullResyncCount: number;
  readonly retainedReconnectCount: number;
}

export type IbkrSidecarEvent =
  | {
      readonly type: 'health';
      readonly venue: IbkrVenue;
      readonly occurredAtUtcMs: number;
      readonly data: IbkrSidecarHealth;
    }
  | {
      readonly type: 'orderStatus';
      readonly venue: IbkrVenue;
      readonly occurredAtUtcMs: number;
      readonly data: BrokerOrderStatusResult & {
        readonly limitNetDebitMicros?: Micros;
        readonly totalFeeMicros?: Micros | null;
      };
    }
  | {
      readonly type: 'execDetails';
      readonly venue: IbkrVenue;
      readonly occurredAtUtcMs: number;
      readonly data: {
        readonly executionId: string;
        readonly orderId: string;
        readonly clientOrderId: string;
        readonly venueOrderId: string;
        readonly symbol: string;
        readonly side: 'buy' | 'sell';
        readonly filledQty: number;
        readonly fillNetDebitMicros: Micros;
        readonly isComboLegFill?: boolean;
        readonly cumulativeFilledQty?: number;
        readonly avgFillNetDebitMicros?: Micros | null;
        readonly totalFeeMicros: Micros | null;
        readonly occurredAtUtcMs: number;
      };
    }
  | {
      readonly type: 'commissionReport';
      readonly venue: IbkrVenue;
      readonly occurredAtUtcMs: number;
      readonly data: {
        readonly executionId: string;
        readonly orderId: string | null;
        readonly clientOrderId: string | null;
        readonly commissionMicros: Micros;
        readonly orderTotalFeeMicros: Micros | null;
        readonly currency: string;
      };
    }
  | {
      readonly type: 'error';
      readonly venue: IbkrVenue;
      readonly occurredAtUtcMs: number;
      readonly data: NormalizedBrokerError & {
        readonly reqId?: number;
        readonly orderId?: string | null;
      };
    };

export interface IbkrBrokerAdapterOptions {
  readonly venue: IbkrVenue;
  readonly baseUrl?: string;
  readonly bridgeToken?: string | null;
  readonly timeoutMs?: number;
  readonly fetchFn?: typeof fetch;
  readonly reconnectDelayMs?: number;
  readonly maxReconnectAttempts?: number;
}

export class IbkrAdapterError extends Error {
  public readonly code: BrokerErrorCode;
  public readonly httpStatus: number;
  public readonly retryable: boolean;
  public readonly venueCode: string | undefined;
  public readonly details: Readonly<Record<string, unknown>> | undefined;

  public constructor(
    code: BrokerErrorCode,
    message: string,
    opts?: {
      readonly httpStatus?: number;
      readonly retryable?: boolean;
      readonly venueCode?: string;
      readonly details?: Readonly<Record<string, unknown>>;
    },
  ) {
    super(message);
    this.name = 'IbkrAdapterError';
    this.code = code;
    this.httpStatus = opts?.httpStatus ?? 502;
    this.retryable = opts?.retryable ?? false;
    this.venueCode = opts?.venueCode;
    this.details = opts?.details;
  }

  public toNormalized(): NormalizedBrokerError {
    return {
      code: this.code,
      message: this.message,
      retryable: this.retryable,
      ...(this.venueCode === undefined ? {} : { venueCode: this.venueCode }),
      ...(this.details === undefined ? {} : { details: this.details }),
    };
  }
}

/**
 * Exact BigInt floor toward -infinity in `NetDebitMicros` convention:
 * - Debit (`> 0n`): never pays more debit than requested.
 * - Credit (`< 0n`): never accepts less credit than requested.
 */
export function floorToTickMicros(valueMicros: Micros, tickMicros: Micros): Micros {
  if (tickMicros <= 0n) {
    throw new RangeError('INVALID_TICK_MICROS');
  }
  const rem = valueMicros % tickMicros;
  if (rem === 0n) return valueMicros;
  return valueMicros > 0n ? valueMicros - rem : valueMicros - (tickMicros + rem);
}

/**
 * Enforces strictly loopback URL (`127.0.0.1`, `localhost`, or `::1`) for sidecar communication.
 */
export function assertLoopbackSidecarUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new IbkrAdapterError('VENUE_UNAVAILABLE', 'Invalid IBKR sidecar URL', {
      httpStatus: 503,
    });
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new IbkrAdapterError(
      'VENUE_UNAVAILABLE',
      `Unsupported IBKR sidecar protocol: ${parsed.protocol}`,
      { httpStatus: 503 },
    );
  }
  const bareHost = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!LOOPBACK_HOSTS.has(bareHost)) {
    throw new IbkrAdapterError(
      'VENUE_UNAVAILABLE',
      `IBKR sidecar URL must strictly target loopback (127.0.0.1/localhost/::1), rejected host: ${bareHost}`,
      { httpStatus: 503 },
    );
  }
  return parsed;
}

/**
 * Translates raw IBKR numeric error codes and sidecar error payloads into canonical `BrokerErrorCode`.
 */
export function translateIbkrError(input: {
  readonly code?: string;
  readonly venueCode?: string | number;
  readonly message?: string;
  readonly httpStatus?: number;
  readonly details?: Readonly<Record<string, unknown>>;
}): IbkrAdapterError {
  const venueCodeStr =
    input.venueCode === undefined ? undefined : String(input.venueCode).trim();
  const message = input.message ?? 'IBKR bridge error';

  if (venueCodeStr === '110' || input.code === 'INVALID_TICK_SIZE') {
    return new IbkrAdapterError('INVALID_TICK_SIZE', message, {
      httpStatus: 422,
      retryable: true,
      venueCode: venueCodeStr ?? '110',
      ...(input.details === undefined ? {} : { details: input.details }),
    });
  }
  if (venueCodeStr === '201' || input.code === 'INSUFFICIENT_BUYING_POWER') {
    return new IbkrAdapterError('INSUFFICIENT_BUYING_POWER', message, {
      httpStatus: 409,
      retryable: false,
      venueCode: venueCodeStr ?? '201',
      ...(input.details === undefined ? {} : { details: input.details }),
    });
  }
  if (venueCodeStr === '202' || input.code === 'CANCELED') {
    return new IbkrAdapterError('CANCELED', message, {
      httpStatus: 200,
      retryable: false,
      venueCode: venueCodeStr ?? '202',
      ...(input.details === undefined ? {} : { details: input.details }),
    });
  }
  if (venueCodeStr === '103' || input.code === 'DUPLICATE_CLIENT_ORDER_ID') {
    return new IbkrAdapterError('DUPLICATE_CLIENT_ORDER_ID', message, {
      httpStatus: 409,
      retryable: false,
      venueCode: venueCodeStr ?? '103',
      ...(input.details === undefined ? {} : { details: input.details }),
    });
  }
  if (
    venueCodeStr === '1100' ||
    input.code === 'VENUE_UNAVAILABLE' ||
    input.httpStatus === 503 ||
    input.httpStatus === 502 ||
    input.httpStatus === 504
  ) {
    return new IbkrAdapterError('VENUE_UNAVAILABLE', message, {
      httpStatus: 503,
      retryable: true,
      venueCode: venueCodeStr ?? '1100',
      ...(input.details === undefined ? {} : { details: input.details }),
    });
  }

  const knownCodes = new Set<BrokerErrorCode>([
    'INSUFFICIENT_BUYING_POWER',
    'INSUFFICIENT_EXCESS_LIQUIDITY',
    'NON_STANDARD_OR_BINARY_CONTRACT',
    'INVALID_CONTRACT_SPEC',
    'INVALID_ORDER_INTENT',
    'INVALID_PRICE_TICK',
    'INVALID_TICK_SIZE',
    'CANCELED',
    'STALE_OR_MISSING_QUOTES',
    'LOCKED_OR_CROSSED_BOOK',
    'ONE_SIDED_NO_BID_SELL',
    'PRICE_CAP_EXCEEDED',
    'UNSUPPORTED_ORDER_STATE',
    'DUPLICATE_CLIENT_ORDER_ID',
    'ORDER_NOT_FOUND',
    'VENUE_UNAVAILABLE',
    'RATE_LIMITED',
    'INTERNAL_BROKER_ERROR',
  ]);
  const mappedCode: BrokerErrorCode =
    input.code !== undefined && knownCodes.has(input.code as BrokerErrorCode)
      ? (input.code as BrokerErrorCode)
      : 'INTERNAL_BROKER_ERROR';

  return new IbkrAdapterError(mappedCode, message, {
    httpStatus: input.httpStatus ?? (mappedCode === 'ORDER_NOT_FOUND' ? 404 : 400),
    retryable: mappedCode === 'RATE_LIMITED',
    ...(venueCodeStr === undefined ? {} : { venueCode: venueCodeStr }),
    ...(input.details === undefined ? {} : { details: input.details }),
  });
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return {};
  }
  return value as Record<string, unknown>;
}

function asStr(value: unknown, fallback = ''): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'bigint' || typeof value === 'boolean') {
    return String(value);
  }
  return fallback;
}

function parseMicrosField(value: unknown, fieldName: string): Micros {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value);
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) return BigInt(value.trim());
  throw new IbkrAdapterError('INTERNAL_BROKER_ERROR', `Invalid bigint micros field: ${fieldName}`, {
    httpStatus: 502,
  });
}

function parseNullableMicrosField(value: unknown, fieldName: string): Micros | null {
  if (value === null || value === undefined) return null;
  return parseMicrosField(value, fieldName);
}

function tickForContractMagnitude(contract: IbkrResolvedContractDto, absPriceMicros: Micros): Micros {
  if (contract.priceIncrements.length === 0) return contract.minTickMicros;
  let chosen = contract.minTickMicros;
  for (const step of contract.priceIncrements) {
    if (absPriceMicros >= step.lowEdgeMicros) {
      chosen = step.incrementMicros;
    } else {
      break;
    }
  }
  return chosen > 0n ? chosen : contract.minTickMicros;
}

/**
 * TypeScript `ExecutionBroker` adapter speaking strictly loopback HTTP + WS to the
 * isolated Python IB Gateway sidecar (`127.0.0.1:8789`).
 */
export class IbkrBrokerAdapter implements ExecutionBroker {
  public readonly venue: IbkrVenue;
  private readonly baseUrl: URL;
  private readonly bridgeToken: string | null;
  private readonly timeoutMs: number;
  private readonly fetchFn: typeof fetch;
  private readonly reconnectDelayMs: number;
  private readonly maxReconnectAttempts: number;
  private activeWs: WebSocket | null = null;
  private wsClosed = false;

  public constructor(opts: IbkrBrokerAdapterOptions) {
    this.venue = opts.venue;
    this.baseUrl = assertLoopbackSidecarUrl(opts.baseUrl ?? DEFAULT_IBKR_BRIDGE_URL);
    this.bridgeToken = opts.bridgeToken?.trim() || null;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
    this.fetchFn = opts.fetchFn ?? globalThis.fetch.bind(globalThis);
    this.reconnectDelayMs = opts.reconnectDelayMs ?? 1_500;
    this.maxReconnectAttempts = opts.maxReconnectAttempts ?? 10;
  }

  public get sidecarBaseUrl(): string {
    return this.baseUrl.origin;
  }

  private buildHeaders(includeJsonBody: boolean): Record<string, string> {
    const headers: Record<string, string> = {};
    if (includeJsonBody) {
      headers['Content-Type'] = 'application/json';
    }
    if (this.bridgeToken !== null) {
      headers['X-IBKR-Bridge-Token'] = this.bridgeToken;
    }
    return headers;
  }

  private async requestJson(
    method: 'GET' | 'POST',
    pathname: string,
    body?: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const url = new URL(pathname, this.baseUrl);
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, this.timeoutMs);
    timer.unref();

    let response: Response;
    try {
      response = await this.fetchFn(url.toString(), {
        method,
        headers: this.buildHeaders(body !== undefined),
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      const msg = err instanceof Error ? err.message : 'Sidecar unreachable';
      throw new IbkrAdapterError('VENUE_UNAVAILABLE', `IBKR sidecar unreachable: ${msg}`, {
        httpStatus: 503,
        retryable: true,
        venueCode: '1100',
      });
    } finally {
      clearTimeout(timer);
    }

    const rawText = await response.text().catch(() => '');
    let parsed: Record<string, unknown> = {};
    if (rawText.length > 0) {
      try {
        parsed = asRecord(JSON.parse(rawText) as unknown);
      } catch {
        parsed = { message: rawText };
      }
    }

    if (!response.ok) {
      const detail = asRecord(parsed['detail']);
      const code =
        typeof parsed['code'] === 'string'
          ? parsed['code']
          : typeof detail['code'] === 'string'
            ? detail['code']
            : undefined;
      const venueCode =
        parsed['venueCode'] !== undefined
          ? (parsed['venueCode'] as string | number)
          : (detail['venueCode'] as string | number | undefined);
      const message =
        typeof parsed['message'] === 'string'
          ? parsed['message']
          : typeof detail['message'] === 'string'
            ? detail['message']
            : `IBKR sidecar HTTP ${String(response.status)}`;
      throw translateIbkrError({
        ...(code === undefined ? {} : { code }),
        ...(venueCode === undefined ? {} : { venueCode }),
        message,
        httpStatus: response.status,
        ...(parsed['details'] !== undefined ? { details: asRecord(parsed['details']) } : {}),
      });
    }

    return parsed;
  }

  public async checkHealth(): Promise<IbkrSidecarHealth> {
    const raw = await this.requestJson('GET', '/health');
    const health = this.parseHealth(raw);
    if (!health.ok || !health.connected) {
      throw new IbkrAdapterError(
        'VENUE_UNAVAILABLE',
        'IBKR sidecar is up but IB Gateway is not connected',
        { httpStatus: 503, retryable: true, venueCode: '1100' },
      );
    }
    if (health.venue !== this.venue) {
      throw new IbkrAdapterError(
        'VENUE_UNAVAILABLE',
        `IBKR sidecar venue mismatch: sidecar runs ${health.venue}, requested ${this.venue}`,
        { httpStatus: 503, retryable: false },
      );
    }
    return health;
  }

  public async resolveContract(
    symbol: string,
    opts?: {
      readonly assetClass?: AssetClass;
      readonly isBinary?: boolean;
      readonly forceRefresh?: boolean;
    },
  ): Promise<IbkrResolvedContractDto> {
    const raw = await this.requestJson('POST', '/contracts/resolve', {
      symbol,
      ...(opts?.assetClass === undefined ? {} : { assetClass: opts.assetClass }),
      ...(opts?.isBinary === undefined ? {} : { isBinary: opts.isBinary }),
      forceRefresh: opts?.forceRefresh === true,
    });
    const rawSteps = Array.isArray(raw['priceIncrements']) ? raw['priceIncrements'] : [];
    const priceIncrements: IbkrPriceIncrementStep[] = rawSteps.map(item => {
      const rec = asRecord(item);
      return {
        lowEdgeMicros: parseMicrosField(rec['lowEdgeMicros'], 'lowEdgeMicros'),
        incrementMicros: parseMicrosField(rec['incrementMicros'], 'incrementMicros'),
      };
    });
    const strikeMicros = parseNullableMicrosField(raw['strikeMicros'], 'strikeMicros');
    const expiration = typeof raw['expiration'] === 'string' ? raw['expiration'] : undefined;
    const optionType = raw['optionType'] === 'C' || raw['optionType'] === 'P' ? raw['optionType'] : undefined;

    return {
      symbol: asStr(raw['symbol'], symbol),
      assetClass: raw['assetClass'] === 'US_EQUITY' ? 'US_EQUITY' : 'US_OPTION',
      underlying: asStr(raw['underlying'], symbol),
      ...(expiration === undefined ? {} : { expiration }),
      ...(optionType === undefined ? {} : { optionType }),
      ...(strikeMicros === null ? {} : { strikeMicros }),
      multiplier: Number(raw['multiplier'] ?? 100),
      minTickMicros: parseMicrosField(raw['minTickMicros'], 'minTickMicros'),
      exerciseStyle: (typeof raw['exerciseStyle'] === 'string' ? raw['exerciseStyle'] : 'AMERICAN') as ExerciseStyle,
      settlementType: raw['settlementType'] === 'CASH' ? 'CASH' : 'PHYSICAL',
      settlementTime: raw['settlementTime'] === 'AM' ? 'AM' : 'PM',
      isStandard: raw['isStandard'] !== false,
      ibkrConId: Number(raw['ibkrConId']),
      tradingClass: asStr(raw['tradingClass'], ''),
      marketRuleId: typeof raw['marketRuleId'] === 'number' ? raw['marketRuleId'] : null,
      priceIncrements,
    };
  }

  public async getAccount(): Promise<BrokerAccountSnapshot> {
    const raw = await this.requestJson('GET', '/account');
    return {
      venue: this.venue,
      accountId: asStr(raw['accountId'], `${this.venue}-DEFAULT`),
      asOfUtcMs: Number(raw['asOfUtcMs'] ?? Date.now()),
      cashBalanceMicros: parseMicrosField(raw['cashBalanceMicros'], 'cashBalanceMicros'),
      netLiquidationMicros: parseMicrosField(raw['netLiquidationMicros'], 'netLiquidationMicros'),
      equityWithLoanMicros: parseMicrosField(raw['equityWithLoanMicros'], 'equityWithLoanMicros'),
      initialMarginReqMicros: parseMicrosField(raw['initialMarginReqMicros'], 'initialMarginReqMicros'),
      maintenanceMarginReqMicros: parseMicrosField(raw['maintenanceMarginReqMicros'], 'maintenanceMarginReqMicros'),
      openOrderReserveMicros: parseMicrosField(raw['openOrderReserveMicros'] ?? '0', 'openOrderReserveMicros'),
      availableFundsMicros: parseMicrosField(raw['availableFundsMicros'], 'availableFundsMicros'),
      excessLiquidityMicros: parseMicrosField(raw['excessLiquidityMicros'], 'excessLiquidityMicros'),
      intradayMarginDeficitMicros: parseMicrosField(
        raw['intradayMarginDeficitMicros'] ?? '0',
        'intradayMarginDeficitMicros',
      ),
      marginCallActive: Boolean(raw['marginCallActive']),
    };
  }

  public async listPositions(): Promise<readonly BrokerPositionSnapshot[]> {
    const raw = await this.requestJson('GET', '/positions');
    const items = Array.isArray(raw['positions']) ? raw['positions'] : [];
    return items.map(entry => {
      const rec = asRecord(entry);
      const strikeMicros = parseNullableMicrosField(rec['strikeMicros'], 'strikeMicros');
      const expiration = typeof rec['expiration'] === 'string' ? rec['expiration'] : undefined;
      const optionType = rec['optionType'] === 'C' || rec['optionType'] === 'P' ? rec['optionType'] : undefined;
      const exerciseStyle =
        rec['exerciseStyle'] === 'AMERICAN' ||
        rec['exerciseStyle'] === 'EUROPEAN' ||
        rec['exerciseStyle'] === 'EQUITY_SPOT'
          ? rec['exerciseStyle']
          : undefined;
      return {
        symbol: asStr(rec['symbol'], ''),
        assetClass: rec['assetClass'] === 'US_EQUITY' ? 'US_EQUITY' : 'US_OPTION',
        underlying: asStr(rec['underlying'], ''),
        signedQty: parseMicrosField(rec['signedQty'], 'signedQty'),
        multiplier: Number(rec['multiplier'] ?? 100),
        avgNetDebitPerUnitMicros: parseMicrosField(
          rec['avgNetDebitPerUnitMicros'],
          'avgNetDebitPerUnitMicros',
        ),
        marketValueMicros: parseNullableMicrosField(rec['marketValueMicros'], 'marketValueMicros'),
        unrealizedPnlMicros: parseNullableMicrosField(rec['unrealizedPnlMicros'], 'unrealizedPnlMicros'),
        ...(expiration === undefined ? {} : { expiration }),
        ...(optionType === undefined ? {} : { optionType }),
        ...(strikeMicros === null ? {} : { strikeMicros }),
        ...(exerciseStyle === undefined ? {} : { exerciseStyle }),
        isStandard: rec['isStandard'] !== false,
      };
    });
  }

  public async listOpenOrders(): Promise<readonly BrokerOrderStatusResult[]> {
    const raw = await this.requestJson('GET', '/orders');
    const items = Array.isArray(raw['orders']) ? raw['orders'] : [];
    return items.map(entry => this.parseOrderStatus(asRecord(entry)));
  }

  public async whatIfMargin(intent: NormalizedOrderIntent): Promise<WhatIfMarginPreview> {
    const raw = await this.requestJson('POST', '/whatif', this.serializeIntentPayload(intent));
    const rejectCode =
      typeof raw['rejectCode'] === 'string' ? (raw['rejectCode'] as BrokerErrorCode) : undefined;
    const rejectReason = typeof raw['rejectReason'] === 'string' ? raw['rejectReason'] : undefined;
    return {
      ok: Boolean(raw['ok']),
      strategyKind: asStr(raw['strategyKind'], 'IBKR_MLEG'),
      initMarginChangeMicros: parseMicrosField(raw['initMarginChangeMicros'], 'initMarginChangeMicros'),
      maintMarginChangeMicros: parseMicrosField(raw['maintMarginChangeMicros'], 'maintMarginChangeMicros'),
      cashBalanceAfterMicros: parseMicrosField(raw['cashBalanceAfterMicros'], 'cashBalanceAfterMicros'),
      equityWithLoanAfterMicros: parseMicrosField(raw['equityWithLoanAfterMicros'], 'equityWithLoanAfterMicros'),
      initialMarginReqAfterMicros: parseMicrosField(
        raw['initialMarginReqAfterMicros'],
        'initialMarginReqAfterMicros',
      ),
      maintenanceMarginReqAfterMicros: parseMicrosField(
        raw['maintenanceMarginReqAfterMicros'],
        'maintenanceMarginReqAfterMicros',
      ),
      availableFundsAfterMicros: parseMicrosField(raw['availableFundsAfterMicros'], 'availableFundsAfterMicros'),
      excessLiquidityAfterMicros: parseMicrosField(
        raw['excessLiquidityAfterMicros'],
        'excessLiquidityAfterMicros',
      ),
      intradayMarginDeficitAfterMicros: parseMicrosField(
        raw['intradayMarginDeficitAfterMicros'],
        'intradayMarginDeficitAfterMicros',
      ),
      commissionEstimateMicros: parseMicrosField(raw['commissionEstimateMicros'], 'commissionEstimateMicros'),
      ...(rejectCode === undefined ? {} : { rejectCode }),
      ...(rejectReason === undefined ? {} : { rejectReason }),
    };
  }

  public async submitOrder(intent: NormalizedOrderIntent): Promise<BrokerOrderStatusResult> {
    const payload = this.serializeIntentPayload(intent);
    try {
      const raw = await this.requestJson('POST', '/orders/submit', payload);
      return this.parseOrderStatus(raw);
    } catch (error) {
      // IBKR error 110 (INVALID_TICK_SIZE): strictly ONE safe retry after refreshing marketRule
      // and conservatively re-rounding limitNetDebitMicros toward -infinity.
      if (!(error instanceof IbkrAdapterError) || error.code !== 'INVALID_TICK_SIZE') {
        throw error;
      }

      const refreshedLegs = await Promise.all(
        intent.legs.map(leg =>
          this.resolveContract(leg.symbol, {
            assetClass: leg.assetClass,
            forceRefresh: true,
          }),
        ),
      );
      const absMag = intent.limitNetDebitMicros < 0n ? -intent.limitNetDebitMicros : intent.limitNetDebitMicros;
      const legTicks = refreshedLegs.map(c => tickForContractMagnitude(c, absMag));
      let effectiveTick: Micros;
      if (intent.legs.length === 1) {
        effectiveTick = legTicks[0] ?? 10_000n;
      } else {
        let minLegTick = legTicks[0] ?? 10_000n;
        for (const t of legTicks) {
          if (t < minLegTick) minLegTick = t;
        }
        effectiveTick = minLegTick > 10_000n ? minLegTick : 10_000n;
      }

      const roundedLimit = floorToTickMicros(intent.limitNetDebitMicros, effectiveTick);
      if (intent.legs.length === 1) {
        const singleLeg = intent.legs[0];
        if (singleLeg?.side === 'buy' && roundedLimit <= 0n) throw error;
        if (singleLeg?.side === 'sell' && roundedLimit >= 0n) throw error;
      }

      const retryRaw = await this.requestJson('POST', '/orders/submit', {
        ...payload,
        limitNetDebitMicros: roundedLimit.toString(),
        comboTickMicros: effectiveTick.toString(),
        forceRefreshRules: false,
      });
      return this.parseOrderStatus(retryRaw);
    }
  }

  public async replaceOrder(
    orderId: string,
    patch: { readonly limitNetDebitMicros?: Micros; readonly qty?: number },
  ): Promise<BrokerOrderStatusResult> {
    const body: Record<string, unknown> = {
      ...(patch.limitNetDebitMicros === undefined
        ? {}
        : { limitNetDebitMicros: patch.limitNetDebitMicros.toString() }),
      ...(patch.qty === undefined ? {} : { qty: patch.qty }),
    };
    const raw = await this.requestJson('POST', `/orders/${encodeURIComponent(orderId)}/replace`, body);
    return this.parseOrderStatus(raw);
  }

  public async cancelOrder(orderId: string): Promise<BrokerOrderStatusResult> {
    const raw = await this.requestJson('POST', `/orders/${encodeURIComponent(orderId)}/cancel`);
    return this.parseOrderStatus(raw);
  }

  public async getOrderStatus(orderId: string): Promise<BrokerOrderStatusResult> {
    const raw = await this.requestJson('GET', `/orders/${encodeURIComponent(orderId)}`);
    return this.parseOrderStatus(raw);
  }

  public connectEventStream(listener: (event: IbkrSidecarEvent) => void): () => void {
    this.wsClosed = false;
    let reconnectAttempts = 0;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;

    const wsUrl = new URL('/ws/events', this.baseUrl);
    wsUrl.protocol = this.baseUrl.protocol === 'https:' ? 'wss:' : 'ws:';

    const openSocket = (): void => {
      if (this.wsClosed) return;
      const headers: Record<string, string> = {};
      if (this.bridgeToken !== null) {
        headers['X-IBKR-Bridge-Token'] = this.bridgeToken;
      }
      const socket = new WebSocket(wsUrl.toString(), { headers });
      this.activeWs = socket;

      socket.on('open', () => {
        reconnectAttempts = 0;
      });

      socket.on('message', rawData => {
        try {
          const text =
            typeof rawData === 'string'
              ? rawData
              : Buffer.isBuffer(rawData)
                ? rawData.toString('utf8')
                : Array.isArray(rawData)
                  ? Buffer.concat(rawData).toString('utf8')
                  : Buffer.from(rawData).toString('utf8');
          const parsed = asRecord(JSON.parse(text) as unknown);
          const ev = this.parseSidecarEvent(parsed);
          if (ev !== null) listener(ev);
        } catch {
          // Ignore malformed frame safely.
        }
      });

      const handleDisconnect = (): void => {
        if (this.activeWs === socket) {
          this.activeWs = null;
        }
        if (this.wsClosed) return;
        listener({
          type: 'health',
          venue: this.venue,
          occurredAtUtcMs: Date.now(),
          data: {
            ok: false,
            venue: this.venue,
            host: this.baseUrl.hostname,
            port: Number(this.baseUrl.port || (this.venue === 'IBKR_LIVE' ? 4001 : 4002)),
            connected: false,
            synchronized: false,
            needsResync: true,
            accountId: null,
            lastGatewayTimeUtcSec: null,
            lastTruthProbeMs: null,
            truthProbeCount: 0,
            fullResyncCount: 0,
            retainedReconnectCount: 0,
          },
        });
        if (reconnectAttempts < this.maxReconnectAttempts) {
          reconnectAttempts += 1;
          reconnectTimer = setTimeout(openSocket, this.reconnectDelayMs);
          reconnectTimer.unref();
        }
      };

      socket.on('close', handleDisconnect);
      socket.on('error', () => {
        // Error is followed by close; do not crash process with unhandled WS error.
      });
    };

    openSocket();

    return () => {
      this.wsClosed = true;
      if (reconnectTimer !== undefined) {
        clearTimeout(reconnectTimer);
        reconnectTimer = undefined;
      }
      if (this.activeWs !== null) {
        try {
          this.activeWs.close();
        } catch {
          // Ignore close error on teardown.
        }
        this.activeWs = null;
      }
    };
  }

  private serializeIntentPayload(intent: NormalizedOrderIntent): Record<string, unknown> {
    return {
      orderId: intent.orderId,
      clientOrderId: intent.clientOrderId,
      underlying: intent.underlying,
      qty: intent.qty,
      legs: intent.legs.map(leg => ({
        symbol: leg.symbol,
        side: leg.side,
        ratioQty: leg.ratioQty,
        assetClass: leg.assetClass,
        positionIntent: leg.positionIntent,
      })),
      limitNetDebitMicros: intent.limitNetDebitMicros.toString(),
      timeInForce: intent.timeInForce,
      ...(intent.expireAtUtcMs === undefined ? {} : { expireAtUtcMs: intent.expireAtUtcMs }),
      ...(intent.ocaGroupId === undefined ? {} : { ocaGroupId: intent.ocaGroupId }),
      ...(intent.nativeConditions === undefined ? {} : { nativeConditions: intent.nativeConditions }),
      ...(intent.routingPolicy.comboTickMicros === undefined
        ? {}
        : { comboTickMicros: intent.routingPolicy.comboTickMicros.toString() }),
      nonGuaranteed: false,
    };
  }

  private parseHealth(raw: Record<string, unknown>): IbkrSidecarHealth {
    return {
      ok: Boolean(raw['ok']),
      venue: raw['venue'] === 'IBKR_LIVE' ? 'IBKR_LIVE' : 'IBKR_PAPER',
      host: asStr(raw['host'], '127.0.0.1'),
      port: Number(raw['port'] ?? 4002),
      connected: Boolean(raw['connected']),
      synchronized: Boolean(raw['synchronized']),
      needsResync: Boolean(raw['needsResync']),
      accountId: typeof raw['accountId'] === 'string' ? raw['accountId'] : null,
      lastGatewayTimeUtcSec:
        typeof raw['lastGatewayTimeUtcSec'] === 'number' ? raw['lastGatewayTimeUtcSec'] : null,
      lastTruthProbeMs: typeof raw['lastTruthProbeMs'] === 'number' ? raw['lastTruthProbeMs'] : null,
      truthProbeCount: Number(raw['truthProbeCount'] ?? 0),
      fullResyncCount: Number(raw['fullResyncCount'] ?? 0),
      retainedReconnectCount: Number(raw['retainedReconnectCount'] ?? 0),
    };
  }

  private parseOrderStatus(raw: Record<string, unknown>): BrokerOrderStatusResult {
    const rawError = raw['error'] !== undefined && raw['error'] !== null ? asRecord(raw['error']) : null;
    const error =
      rawError === null
        ? undefined
        : translateIbkrError({
            ...(typeof rawError['code'] === 'string' ? { code: rawError['code'] } : {}),
            ...(rawError['venueCode'] !== undefined
              ? { venueCode: rawError['venueCode'] as string | number }
              : {}),
            ...(typeof rawError['message'] === 'string' ? { message: rawError['message'] } : {}),
          }).toNormalized();
    const state = asStr(raw['state'], 'WORKING') as CanonicalOrderState;
    const qty = Number(raw['qty'] ?? 0);
    const filledQty = Number(raw['filledQty'] ?? 0);
    const remainingQty =
      raw['remainingQty'] !== undefined ? Number(raw['remainingQty']) : Math.max(0, qty - filledQty);
    return {
      orderId: asStr(raw['orderId'], ''),
      clientOrderId: asStr(raw['clientOrderId'], ''),
      venueOrderId: typeof raw['venueOrderId'] === 'string' ? raw['venueOrderId'] : null,
      venue: this.venue,
      state,
      qty,
      filledQty,
      remainingQty,
      avgFillNetDebitMicros: parseNullableMicrosField(
        raw['avgFillNetDebitMicros'],
        'avgFillNetDebitMicros',
      ),
      revision: Number(raw['revision'] ?? 1),
      updatedAtUtcMs: Number(raw['updatedAtUtcMs'] ?? Date.now()),
      ...(error === undefined ? {} : { error }),
    };
  }

  private parseSidecarEvent(raw: Record<string, unknown>): IbkrSidecarEvent | null {
    const type = raw['type'];
    const occurredAtUtcMs = Number(raw['occurredAtUtcMs'] ?? Date.now());
    const data = asRecord(raw['data']);

    if (type === 'health') {
      return {
        type: 'health',
        venue: this.venue,
        occurredAtUtcMs,
        data: this.parseHealth(data),
      };
    }
    if (type === 'orderStatus') {
      const base = this.parseOrderStatus(data);
      const limitNetDebitMicros = parseNullableMicrosField(
        data['limitNetDebitMicros'],
        'limitNetDebitMicros',
      );
      const totalFeeMicros = parseNullableMicrosField(data['totalFeeMicros'], 'totalFeeMicros');
      return {
        type: 'orderStatus',
        venue: this.venue,
        occurredAtUtcMs,
        data: {
          ...base,
          ...(limitNetDebitMicros === null ? {} : { limitNetDebitMicros }),
          ...('totalFeeMicros' in data ? { totalFeeMicros } : {}),
        },
      };
    }
    if (type === 'execDetails') {
      const avgFillNetDebitMicros =
        data['avgFillNetDebitMicros'] !== undefined
          ? parseNullableMicrosField(data['avgFillNetDebitMicros'], 'avgFillNetDebitMicros')
          : undefined;
      return {
        type: 'execDetails',
        venue: this.venue,
        occurredAtUtcMs,
        data: {
          executionId: asStr(data['executionId'], ''),
          orderId: asStr(data['orderId'], ''),
          clientOrderId: asStr(data['clientOrderId'], ''),
          venueOrderId: asStr(data['venueOrderId'], ''),
          symbol: asStr(data['symbol'], ''),
          side: data['side'] === 'sell' ? 'sell' : 'buy',
          filledQty: Number(data['filledQty'] ?? 0),
          fillNetDebitMicros: parseMicrosField(data['fillNetDebitMicros'], 'fillNetDebitMicros'),
          ...(typeof data['isComboLegFill'] === 'boolean'
            ? { isComboLegFill: data['isComboLegFill'] }
            : {}),
          ...(typeof data['cumulativeFilledQty'] === 'number' &&
          Number.isSafeInteger(data['cumulativeFilledQty'])
            ? { cumulativeFilledQty: data['cumulativeFilledQty'] }
            : {}),
          ...(avgFillNetDebitMicros === undefined ? {} : { avgFillNetDebitMicros }),
          totalFeeMicros: parseNullableMicrosField(data['totalFeeMicros'], 'totalFeeMicros'),
          occurredAtUtcMs: Number(data['occurredAtUtcMs'] ?? occurredAtUtcMs),
        },
      };
    }
    if (type === 'commissionReport') {
      return {
        type: 'commissionReport',
        venue: this.venue,
        occurredAtUtcMs,
        data: {
          executionId: asStr(data['executionId'], ''),
          orderId: typeof data['orderId'] === 'string' ? data['orderId'] : null,
          clientOrderId: typeof data['clientOrderId'] === 'string' ? data['clientOrderId'] : null,
          commissionMicros: parseMicrosField(data['commissionMicros'], 'commissionMicros'),
          orderTotalFeeMicros: parseNullableMicrosField(
            data['orderTotalFeeMicros'],
            'orderTotalFeeMicros',
          ),
          currency: asStr(data['currency'], 'USD'),
        },
      };
    }
    if (type === 'error') {
      const translated = translateIbkrError({
        ...(typeof data['code'] === 'string' ? { code: data['code'] } : {}),
        ...(data['venueCode'] !== undefined ? { venueCode: data['venueCode'] as string | number } : {}),
        ...(typeof data['message'] === 'string' ? { message: data['message'] } : {}),
      });
      return {
        type: 'error',
        venue: this.venue,
        occurredAtUtcMs,
        data: {
          ...translated.toNormalized(),
          ...(typeof data['reqId'] === 'number' ? { reqId: data['reqId'] } : {}),
          ...(data['orderId'] === undefined
            ? {}
            : { orderId: typeof data['orderId'] === 'string' ? data['orderId'] : null }),
        },
      };
    }
    return null;
  }
}
