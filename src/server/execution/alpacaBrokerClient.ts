import WebSocket from 'ws';
import type { AlpacaMlegOrder, EnvMode } from '../../core/execution/index.js';
import { redactSecrets } from '../runtimeCache.js';
import { collectAlpacaSecrets, requireAlpacaProfile } from './alpacaConfig.js';
import type { AlpacaConfig } from './alpacaConfig.js';

export type BrokerRecord = Readonly<Record<string, unknown>>;

export interface AlpacaOrderPatch {
  readonly qty?: string;
  readonly limit_price?: string;
  readonly client_order_id?: string;
}

export class AlpacaHttpError extends Error {
  public constructor(
    public readonly statusCode: number,
    public readonly alpacaCode: string | null,
    public readonly safeMessage: string,
  ) {
    super(safeMessage);
    this.name = 'AlpacaHttpError';
  }
}

type SocketEvents = {
  open: () => void;
  message: (frame: unknown) => void;
  close: () => void;
  error: () => void;
};
export interface AlpacaSocket {
  on<K extends keyof SocketEvents>(event: K, listener: SocketEvents[K]): unknown;
  send(frame: string): void;
  close(): void;
}

export interface AlpacaBrokerOptions {
  readonly fetchFn?: typeof fetch;
  readonly wsFactory?: (url: string) => AlpacaSocket;
  readonly timeoutMs?: number;
  readonly reconnectInitialMs?: number;
  readonly reconnectMaxMs?: number;
}

export type AlpacaStreamEvent = { readonly env: EnvMode } & (
  | { readonly type: 'health'; readonly state: 'CONNECTING' | 'BACKOFF' | 'AUTH_FAILED' | 'STOPPED';
      readonly synchronized: false }
  | { readonly type: 'health'; readonly state: 'READY'; readonly synchronized: true }
  | { readonly type: 'snapshot'; readonly openOrders: readonly BrokerRecord[];
      readonly positions: readonly BrokerRecord[]; readonly synchronized: false }
  | { readonly type: 'trade_update'; readonly data: BrokerRecord; readonly synchronized: boolean }
);

function record(value: unknown): value is BrokerRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseJson(raw: string): unknown {
  try { return JSON.parse(raw) as unknown; } catch { return undefined; }
}

function parseFrame(frame: unknown): BrokerRecord | null {
  const raw = typeof frame === 'string' ? frame : frame instanceof Uint8Array ? Buffer.from(frame).toString('utf8') : null;
  if (raw === null) return null;
  const parsed = parseJson(raw);
  return record(parsed) ? parsed : null;
}

export class AlpacaBrokerClient {
  private readonly secrets: readonly string[];
  private readonly fetchFn: typeof fetch;
  private readonly wsFactory: NonNullable<AlpacaBrokerOptions['wsFactory']>;
  private readonly timeoutMs: number;
  private readonly reconnectInitialMs: number;
  private readonly reconnectMaxMs: number;

  public constructor(private readonly cfg: AlpacaConfig, options: AlpacaBrokerOptions = {}) {
    this.secrets = collectAlpacaSecrets(cfg);
    this.fetchFn = options.fetchFn ?? fetch;
    this.wsFactory = options.wsFactory ?? (url => new WebSocket(url, { followRedirects: false, handshakeTimeout: this.timeoutMs }));
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.reconnectInitialMs = options.reconnectInitialMs ?? 1_000;
    this.reconnectMaxMs = options.reconnectMaxMs ?? 30_000;
    if (![this.timeoutMs, this.reconnectInitialMs, this.reconnectMaxMs].every(
      value => Number.isSafeInteger(value) && value > 0 && value <= 2_147_483_647,
    ) || this.reconnectInitialMs > this.reconnectMaxMs) throw new Error('INVALID_ALPACA_TIMEOUT');
  }

  private safeText(raw: string): string {
    const normalized = raw.replace(/%[0-9a-f]{2}/gi, escape => escape.toUpperCase());
    const safe = redactSecrets(normalized, this.secrets);
    const decoded = safe.replace(/(?:%[0-9A-F]{2})+/g, escapes => {
      try { return decodeURIComponent(escapes); } catch { return escapes; }
    });
    const scrubbed = redactSecrets(decoded, this.secrets);
    return scrubbed === decoded ? safe : scrubbed;
  }

  private checkedUrl(raw: string): string {
    let decoded = raw;
    try { decoded = decodeURIComponent(raw); } catch { /* Only valid encodings are decoded. */ }
    if (this.safeText(raw) !== raw.replace(/%[0-9a-f]{2}/gi, escape => escape.toUpperCase())
        || redactSecrets(decoded, this.secrets) !== decoded) throw new Error('ALPACA_UNSAFE_URL');
    return raw;
  }

  private async request(env: EnvMode, method: string, route: string, body?: object, abort?: AbortSignal): Promise<unknown> {
    const profile = requireAlpacaProfile(this.cfg, env);
    const headers = { 'APCA-API-KEY-ID': profile.keyId, 'APCA-API-SECRET-KEY': profile.secretKey,
      'Accept': 'application/json', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) };
    const url = this.checkedUrl(profile.baseUrl.replace(/\/+$/, '') + route);
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const signal = abort === undefined ? timeout : AbortSignal.any([timeout, abort]);
    let response: Response;
    let raw: string;
    try {
      response = await this.fetchFn(url, {
        method, headers, signal, redirect: 'error', ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      raw = await response.text();
    } catch {
      throw new AlpacaHttpError(0, null, signal.aborted ? 'ALPACA_REQUEST_ABORTED' : 'ALPACA_TRANSPORT_ERROR');
    }
    const payload = parseJson(raw);
    if (!response.ok) {
      const code = record(payload) ? payload['code'] : null;
      const message = record(payload) && typeof payload['message'] === 'string'
        ? payload['message'] : 'ALPACA_HTTP_ERROR';
      throw new AlpacaHttpError(response.status,
        typeof code === 'string' || typeof code === 'number' ? this.safeText(String(code)) : null,
        this.safeText(message));
    }
    if (response.status === 204) return null;
    if (payload === undefined) throw new AlpacaHttpError(response.status, null, 'ALPACA_INVALID_JSON');
    return payload;
  }

  private async object(env: EnvMode, method: string, path: string, body?: object): Promise<BrokerRecord> {
    const payload = await this.request(env, method, path, body);
    if (!record(payload)) throw new AlpacaHttpError(0, null, 'ALPACA_INVALID_RESPONSE');
    return payload;
  }

  private async list(env: EnvMode, method: string, path: string, abort?: AbortSignal): Promise<readonly BrokerRecord[]> {
    const payload = await this.request(env, method, path, undefined, abort);
    if (!Array.isArray(payload) || !payload.every(record)) throw new AlpacaHttpError(0, null, 'ALPACA_INVALID_LIST');
    return payload;
  }

  public getAccount(env: EnvMode): Promise<BrokerRecord> {
    return this.object(env, 'GET', '/v2/account');
  }

  public listPositions(env: EnvMode, abort?: AbortSignal): Promise<readonly BrokerRecord[]> {
    return this.list(env, 'GET', '/v2/positions', abort);
  }

  public async listOpenOrders(env: EnvMode, abort?: AbortSignal): Promise<readonly BrokerRecord[]> {
    // At the API page limit a partial snapshot must never arm the stream.
    const orders = await this.list(env, 'GET', '/v2/orders?status=open&nested=true&limit=500', abort);
    if (orders.length >= 500) throw new AlpacaHttpError(0, null, 'ALPACA_OPEN_ORDER_SNAPSHOT_AT_LIMIT');
    return orders;
  }

  public getOrderByClientOrderId(env: EnvMode, clientOrderId: string): Promise<BrokerRecord> {
    return this.object(env, 'GET', '/v2/orders:by_client_order_id?' + new URLSearchParams({ client_order_id: clientOrderId }).toString());
  }

  public submitMlegOrder(env: EnvMode, payload: AlpacaMlegOrder): Promise<BrokerRecord> {
    requireOrderEnvironment(env, payload.client_order_id);
    return this.object(env, 'POST', '/v2/orders', payload);
  }

  public replaceOrder(env: EnvMode, alpacaOrderId: string, patch: AlpacaOrderPatch): Promise<BrokerRecord> {
    if (patch.client_order_id !== undefined) requireOrderEnvironment(env, patch.client_order_id);
    return this.object(env, 'PATCH', orderRoute(alpacaOrderId), patch);
  }

  public async cancelOrder(env: EnvMode, alpacaOrderId: string): Promise<void> {
    await this.request(env, 'DELETE', orderRoute(alpacaOrderId));
  }

  public cancelAllOrders(env: EnvMode): Promise<readonly BrokerRecord[]> {
    return this.list(env, 'DELETE', '/v2/orders');
  }

  public subscribeTradeUpdates(env: EnvMode, emit: (event: AlpacaStreamEvent) => void | Promise<void>): () => void {
    const profile = requireAlpacaProfile(this.cfg, env);
    const url = this.checkedUrl(profile.wsUrl);
    let stopped = false;
    let scheduled: ReturnType<typeof setTimeout> | undefined;
    let delay = this.reconnectInitialMs;
    let closeAttempt: (() => void) | undefined;

    const health = (state: Extract<AlpacaStreamEvent, { type: 'health'; synchronized: false }>['state']): void => {
      void Promise.resolve(emit({ type: 'health', env, state, synchronized: false })).catch(() => undefined);
    };
    const schedule = (): void => {
      if (stopped) return;
      const wait = delay;
      delay = Math.min(delay * 2, this.reconnectMaxMs);
      scheduled = setTimeout(connect, wait);
      health('BACKOFF');
    };

    const isStopped = (): boolean => stopped;
    const connect = (): void => {
      if (isStopped()) return;
      health('CONNECTING');
      if (isStopped()) return;
      let socket: AlpacaSocket;
      try { socket = this.wsFactory(url); } catch { schedule(); return; }
      const abort = new AbortController();
      let phase: 'OPENING' | 'AUTH' | 'LISTEN' | 'RECONCILING' | 'READY' | 'ENDED' = 'OPENING';
      const buffered: BrokerRecord[] = [];
      const handshake = setTimeout(() => { fail(false); }, this.timeoutMs);

      function end(): boolean {
        if (phase === 'ENDED') return false;
        phase = 'ENDED';
        clearTimeout(handshake);
        abort.abort();
        try { socket.close(); } catch { /* Already closed. */ }
        return true;
      }
      closeAttempt = end;
      function fail(auth: boolean): void {
        if (!end() || stopped) return;
        if (auth) health('AUTH_FAILED');
        else schedule();
      }
      function send(payload: object): void {
        try { socket.send(JSON.stringify(payload)); } catch { fail(false); }
      }
      const trade = (data: BrokerRecord, synchronized: boolean): void | Promise<void> =>
        emit({ type: 'trade_update', env, data, synchronized });
      const active = (): boolean => !abort.signal.aborted;

      const reconcile = async (): Promise<void> => {
        try {
          const [openOrders, positions] = await Promise.all([
            this.listOpenOrders(env, abort.signal), this.listPositions(env, abort.signal),
          ]);
          if (!active() || phase !== 'RECONCILING') return;
          // Subscribers install the snapshot and replay the backlog with execution still disabled.
          await emit({ type: 'snapshot', env, openOrders, positions, synchronized: false });
          for (const event of buffered) {
            if (!active()) return;
            await trade(event, false);
          }
          if (active()) {
            buffered.length = 0;
            clearTimeout(handshake);
            delay = this.reconnectInitialMs;
            phase = 'READY';
            await emit({ type: 'health', env, state: 'READY', synchronized: true });
          }
        } catch { fail(false); }
      };
      socket.on('open', () => {
        if (phase !== 'OPENING') return;
        phase = 'AUTH';
        send({ action: 'auth', key: profile.keyId, secret: profile.secretKey });
      });
      socket.on('message', frame => {
        if (phase === 'ENDED') return;
        const message = parseFrame(frame);
        if (message === null || !record(message['data'])) return;
        const data = message['data'];
        if (phase === 'AUTH' && message['stream'] === 'authorization') {
          if (data['status'] !== 'authorized') { fail(true); return; }
          phase = 'LISTEN';
          send({ action: 'listen', data: { streams: ['trade_updates'] } });
        } else if (phase === 'LISTEN' && message['stream'] === 'listening') {
          if (!Array.isArray(data['streams']) || !data['streams'].includes('trade_updates')) { fail(false); return; }
          phase = 'RECONCILING';
          void reconcile();
        } else if (message['stream'] === 'trade_updates' && typeof data['event'] === 'string') {
          if (phase === 'READY') {
            void Promise.resolve(trade(data, true)).catch(() => { fail(false); });
          }
          else if (phase === 'LISTEN' || phase === 'RECONCILING') {
            if (buffered.length >= 1_000) fail(false);
            else buffered.push(data);
          }
        }
      });
      socket.on('close', () => { fail(false); });
      socket.on('error', () => { fail(false); });
    };
    connect();
    return () => {
      if (stopped) return;
      stopped = true;
      clearTimeout(scheduled);
      closeAttempt?.();
      health('STOPPED');
    };
  }
}

function requireOrderEnvironment(env: EnvMode, id: string): void {
  if (!id.startsWith('qot_' + env + '_')) throw new Error('ALPACA_ORDER_ENV_MISMATCH');
}

function orderRoute(id: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error('INVALID_ALPACA_ORDER_ID');
  return '/v2/orders/' + id;
}
