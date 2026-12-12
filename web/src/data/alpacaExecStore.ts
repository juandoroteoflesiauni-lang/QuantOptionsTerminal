import { useSyncExternalStore } from 'react';
import { requestTerminalBars } from './liveRuntimeBridge';
import { contextDecimal } from '../components/execution/alpacaExecViewModel';
import { parseOccSymbol } from '../../../src/core/execution/occ';
import type {
  EnvMode, ExecWsEventDto, ExecutionContextSnapshot, LegIntentInput, LimitWalkerConfigDto,
  OrderIntentRequestDto, PriceType, StrategyType,
} from '../../../src/core/execution/index';
import { AlpacaExecRequestError, alpacaExecClient, alpacaExecSocketUrl } from '../api/alpacaExecClient';
import type { ExecAccount, ExecOrder, ExecPositions, ExecPreview } from '../api/alpacaExecClient';
import type { FloatingPosition } from '../components/execution/alpacaExecViewModel';

export type FloatingMode = 'CLOSED' | 'MINIMIZED' | 'EXPANDED';
export interface ExecDraft {
  readonly underlying: string;
  readonly expiration: string;
  readonly strategyType: StrategyType;
  readonly legs: readonly LegIntentInput[];
  readonly qty: number;
  readonly priceType: PriceType;
  readonly limitPriceAbs: string;
  readonly walkerConfig: LimitWalkerConfigDto | null;
  readonly contextSnapshot: ExecutionContextSnapshot | null;
}

type Health = Extract<ExecWsEventDto, { type: 'system_health' }>;
type Walker = Extract<ExecWsEventDto, { type: 'walker_tick' }>;

export interface ExecState {
  readonly env: EnvMode | null;
  readonly account: ExecAccount | null;
  readonly positions: ExecPositions | null;
  readonly orders: readonly ExecOrder[] | null;
  readonly walkers: Readonly<Record<string, Walker>>;
  readonly rest: 'idle' | 'loading' | 'online' | 'offline';
  readonly ws: 'connecting' | 'connected' | 'offline';
  readonly health: Health | null;
  readonly windowMode: FloatingMode;
  readonly ticketRequest: number;
  readonly position: FloatingPosition;
  readonly draftTicket: ExecDraft;
  readonly preview: ExecPreview | null;
  readonly busy: string | null;
  readonly error: string | null;
  readonly notice: string | null;
}

function freshDraft(underlying = '', contextSnapshot: ExecutionContextSnapshot | null = null): ExecDraft {
  return { underlying, expiration: '', strategyType: 'CUSTOM_DEFINED', legs: [], qty: 1,
    priceType: 'CREDIT', limitPriceAbs: '', walkerConfig: null, contextSnapshot };
}
const INITIAL: ExecState = {
  env: null, account: null, positions: null, orders: null, walkers: {}, rest: 'idle', ws: 'offline', health: null,
  windowMode: 'CLOSED', ticketRequest: 0, position: { x: 24, y: 72 }, draftTicket: freshDraft(), preview: null,
  busy: null, error: null, notice: null,
};

const ERRORS: Readonly<Record<string, string>> = {
  ALPACA_LIVE_NOT_ARMED: 'Habilitá la sesión LIVE para continuar.',
  ALPACA_LIVE_PROFILE_INVALID: 'Alpaca rechazó el perfil LIVE.',
  CLOSE_50_PCT_REQUIRES_MIN_QTY_2: 'Se necesitan al menos dos combos para cerrar el 50 %.',
  COMBO_CHANGED: 'El combo cambió. Volvé a solicitar la vista previa.',
  EXECUTION_UNAVAILABLE: 'La conexión con ejecución no está disponible.',
  EXECUTION_ENV_MISMATCH: 'El entorno de Alpaca cambió. Verificá el modo y volvé a intentar.',
  EXECUTION_KILL_SWITCH_ACTIVE: 'El interruptor de emergencia está activo.',
  INVALID_OR_EXPIRED_PREVIEW: 'La vista previa venció. Generá una nueva.',
  INVALID_PREVIEW_TOKEN: 'La sesión ya no reconoce esta vista previa.',
  INSUFFICIENT_BUYING_POWER: 'Buying power insuficiente.',
  MISSING_OR_CROSSED_OPRA_QUOTE: 'Falta NBBO OPRA válido en una o más patas.',
  NAKED_SHORT_OR_UNPROTECTED_WING: 'La orden dejaría una posición corta sin cobertura.',
  NON_COPRIME_RATIO_QTY: 'Normalizá las cantidades de las patas.',
  OPPOSITE_POSITION_EXISTS_USE_CLOSE: 'Ya existe una posición opuesta. Usá el cierre de combo.',
  PREVIEW_RISK_CHANGED: 'El riesgo cambió. Generá una nueva vista previa.',
  ALPACA_SUBMIT_OUTCOME_UNKNOWN: 'Alpaca aún no confirmó el resultado. Reintentá con la misma vista previa.',
  ALPACA_KILL_SWITCH_INCOMPLETE: 'Alpaca informó una cancelación incompleta. Revisá las órdenes activas.',
};
export function execErrorMessage(error: unknown): string {
  const code = typeof error === 'string' ? error : error instanceof AlpacaExecRequestError ? error.code : null;
  return code === null ? 'La operación no pudo completarse.' : ERRORS[code] ?? code;
}

let state = INITIAL;
const listeners = new Set<() => void>();
let operation = 0;
let refreshId = 0;
let refreshController: AbortController | null = null;
let socket: WebSocket | null = null;
let retry: ReturnType<typeof setTimeout> | null = null;
let refreshTimer: ReturnType<typeof setTimeout> | null = null;
let consumers = 0;
let attempts = 0;
let eventRevision = 0;
let killInFlight = false;

function update(next: Partial<ExecState>): void {
  state = { ...state, ...next };
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useAlpacaExec<T>(select: (view: ExecState) => T): T {
  return useSyncExternalStore(subscribe, () => select(state), () => select(INITIAL));
}

function adoptEnv(env: EnvMode): void {
  if (state.env === env) return;
  operation++;
  update({ env, account: null, positions: null, orders: null, walkers: {}, preview: null, health: null, busy: null });
}

export async function refreshAlpacaExec(): Promise<void> {
  refreshController?.abort();
  const controller = new AbortController();
  refreshController = controller;
  const id = ++refreshId;
  const revision = eventRevision;
  if (state.rest === 'idle' || state.rest === 'offline') update({ rest: 'loading' });
  const [account, positions, orders] = await Promise.allSettled([
    alpacaExecClient.account(controller.signal), alpacaExecClient.positions(controller.signal),
    alpacaExecClient.activeOrders(controller.signal),
  ]);
  if (controller.signal.aborted || id !== refreshId) return;
  const env = state.ws === 'connected' && state.health !== null ? state.health.env
    : account.status === 'fulfilled' ? account.value.env : state.env;
  if (env !== null) adoptEnv(env);
  update({
    rest: account.status === 'fulfilled' ? 'online' : 'offline',
    ...(account.status === 'fulfilled' && account.value.env === env ? { account: account.value } : { account: null }),
    ...(positions.status === 'fulfilled' && positions.value.env === env ? { positions: positions.value } : { positions: null }),
    ...(revision !== eventRevision ? {}
      : orders.status === 'fulfilled' && orders.value.env === env ? { orders: orders.value.orders } : { orders: null }),
  });
}

function queueRefresh(delay = 120): void {
  if (consumers < 1 || refreshTimer !== null) return;
  refreshTimer = setTimeout(() => { refreshTimer = null; void refreshAlpacaExec(); }, delay);
}

function receive(raw: unknown): void {
  if (typeof raw !== 'string') return;
  let event: ExecWsEventDto;
  try { event = JSON.parse(raw) as ExecWsEventDto; } catch { return; }
  if (event == null || (event.env !== 'PAPER' && event.env !== 'LIVE')) return;
  if (event.type === 'system_health') {
    const changed = state.env !== event.env || state.health?.isSynchronized !== event.isSynchronized;
    adoptEnv(event.env);
    if (event.isKillSwitchActive) operation++;
    update({ health: event, ...(event.isKillSwitchActive ? { preview: null, busy: null } : {}) });
    if (changed) queueRefresh();
    return;
  }
  if (event.env !== state.env) return;
  if (event.type === 'combo_pnl_tick' && state.positions !== null) {
    if (!state.positions.combos.some(combo => combo.strategyId === event.combo.strategyId)) return;
    update({ positions: { ...state.positions, combos: state.positions.combos.map(combo =>
      combo.strategyId === event.combo.strategyId ? event.combo : combo) } });
  } else if (event.type === 'order_update') {
    eventRevision++;
    const isTerminal = ['filled', 'canceled', 'expired', 'rejected', 'done_for_day'].includes(event.status.toLowerCase());
    const remaining = { orderId: event.orderId, status: event.status, filled_qty: String(event.filledQty) };
    const previous = state.orders;
    if (previous !== null) {
      const matches = previous.some(order => order.orderId === event.orderId);
      update({
        orders: isTerminal ? previous.filter(order => order.orderId !== event.orderId) : matches
          ? previous.map(order => order.orderId === event.orderId ? { ...order, ...remaining } : order) : [...previous, remaining],
        ...(isTerminal ? { walkers: Object.fromEntries(Object.entries(state.walkers).filter(([id]) => id !== event.orderId)) } : {}),
      });
    }
    queueRefresh();
  } else if (event.type === 'walker_tick') {
    update({ walkers: { ...state.walkers, [event.orderId]: event } });
  } else if (event.type === 'rule_triggered') {
    update({ notice: 'Regla activada · ' + event.ruleId });
  }
}

function scheduleReconnect(): void {
  if (consumers === 0 || retry !== null) return;
  const ms = Math.min(30_000, 1_000 * 2 ** Math.min(attempts++, 5));
  retry = setTimeout(() => { retry = null; connect(); }, ms);
}

function connect(): void {
  if (socket !== null || consumers === 0 || typeof window === 'undefined') return;
  update({ ws: 'connecting' });
  let next: WebSocket;
  try { next = new WebSocket(alpacaExecSocketUrl(window.location)); }
  catch { update({ ws: 'offline' }); scheduleReconnect(); return; }
  socket = next;
  next.onopen = () => {
    if (socket !== next) return;
    update({ ws: 'connected' });
    queueRefresh();
  };
  next.onmessage = event => {
    if (socket !== next) return;
    receive(event.data);
    if (state.health?.isSynchronized) attempts = 0;
  };
  next.onerror = () => { if (socket === next) next.close(); };
  next.onclose = () => {
    if (socket !== next) return;
    socket = null;
    update({ ws: 'offline', health: null });
    queueRefresh();
    scheduleReconnect();
  };
}

export function connectAlpacaExec(): () => void {
  consumers++;
  if (consumers === 1) {
    connect();
    void refreshAlpacaExec();
  }
  return () => {
    if (--consumers !== 0) return;
    if (retry !== null) clearTimeout(retry);
    if (refreshTimer !== null) clearTimeout(refreshTimer);
    retry = null;
    refreshTimer = null;
    const previous = socket;
    socket = null;
    previous?.close();
    refreshController?.abort();
  };
}

export function setFloatingMode(windowMode: FloatingMode): void { update({ windowMode }); }
export function setFloatingPosition(position: FloatingPosition): void {
  if (state.position.x !== position.x || state.position.y !== position.y) update({ position });
}
export function setExecDraft(patch: Partial<ExecDraft>): void {
  if (state.busy !== null) return;
  operation++;
  update({ draftTicket: { ...state.draftTicket, ...patch }, preview: null, error: null, busy: null, notice: null });
}
export function openAlpacaTicket(seed?: Partial<ExecDraft> & Pick<ExecDraft, 'underlying'>): void {
  if (seed !== undefined && state.busy !== null && state.busy !== 'preview' && state.busy !== 'close-preview') {
    update({ error: 'Esperá a que termine la operación y volvé a abrir el ticket.' });
    setFloatingMode('EXPANDED');
    return;
  }
  if (seed !== undefined) {
    operation++;
    const expiration = seed.expiration ?? parseOccSymbol(seed.legs?.[0]?.symbol ?? '')?.expiration ?? '';
    const draftTicket = { ...freshDraft(seed.underlying), ...seed, expiration };
    update({ draftTicket, preview: null, error: null, busy: null, notice: null });
    const context = draftTicket.contextSnapshot;
    if (context !== null && context.sma200_1h === null) {
      void requestTerminalBars(draftTicket.underlying, '1h', { market: 'US', visibleBars: 2 }).then(bars => {
        if (state.draftTicket.contextSnapshot !== context || state.preview !== null || state.busy !== null) return;
        const sma200_1h = contextDecimal(bars?.movingAverages?.values.sma200.at(-1));
        if (sma200_1h !== null) setExecDraft({ contextSnapshot: { ...context, sma200_1h } });
      }).catch(() => { /* The context keeps its original missing value when unavailable. */ });
    }
  }
  update({ windowMode: 'EXPANDED', ticketRequest: state.ticketRequest + 1 });
}
export function clearExecPreview(): void {
  if (state.busy !== null) return;
  operation++;
  update({ preview: null, error: null });
}

async function perform<T>(label: string, action: () => Promise<T>, commit: (value: T) => void): Promise<void> {
  if (state.busy !== null || killInFlight) return;
  const id = ++operation;
  update({ busy: label, error: null, notice: null });
  try {
    const result = await action();
    if (id === operation) commit(result);
  } catch (error) {
    if (id === operation) update({ error: execErrorMessage(error) });
  } finally {
    if (id === operation) update({ busy: null });
  }
}

export function previewExecDraft(): Promise<void> {
  const { env, draftTicket } = state;
  if (env === null || state.busy !== null || killInFlight) return Promise.resolve();
  const { expiration: _selectedExpiration, ...fields } = draftTicket;
  const intent: OrderIntentRequestDto = { ...fields, env, action: 'OPEN' };
  update({ preview: null });
  return perform('preview', () => alpacaExecClient.preview(intent), preview => { update({ preview }); });
}

export function previewComboClose(strategyId: string, percent: 50 | 100): Promise<void> {
  if (state.busy !== null || killInFlight) return Promise.resolve();
  const env = state.env;
  if (env === null) return Promise.resolve();
  update({ windowMode: 'EXPANDED', ticketRequest: state.ticketRequest + 1, preview: null });
  return perform('close-preview', async () => {
    await verifyAlpacaEnvironment(env);
    const preview = await alpacaExecClient.closePreview(strategyId, percent);
    if (preview.env !== env) throw new AlpacaExecRequestError(409, 'EXECUTION_ENV_MISMATCH');
    return preview;
  }, preview => { update({ preview }); });
}

export function submitAlpacaPreview(): Promise<void> {
  const { preview, env, health } = state;
  if (preview === null || !preview.isValid || preview.previewToken === null || preview.expiresAtUtcMs === null
      || Date.now() >= preview.expiresAtUtcMs || env === null || env !== preview.env || health?.isKillSwitchActive
      || (env === 'LIVE' && (state.ws !== 'connected' || health?.isLiveArmed !== true))) return Promise.resolve();
  const token = preview.previewToken;
  return perform('submit', () => alpacaExecClient.submit(token, env), result => {
    update({ preview: null, notice: 'Orden enviada · ' + result.orderId });
    queueRefresh();
  });
}

export function changeAlpacaMode(env: EnvMode, confirmPhrase?: string): Promise<void> {
  return perform('session', () => alpacaExecClient.setMode(env, confirmPhrase), result => {
    adoptEnv(result.env);
    update({ health: { type: 'system_health', env: result.env, occurredAtUtcMs: Date.now(), isSynchronized: false,
      isLiveArmed: result.isLiveArmed, isKillSwitchActive: result.isKillSwitchActive }, preview: null });
    queueRefresh();
  });
}

export async function verifyAlpacaEnvironment(expected: EnvMode): Promise<void> {
  if (state.env !== expected) throw new AlpacaExecRequestError(409, 'EXECUTION_ENV_MISMATCH');
  const account = await alpacaExecClient.account(AbortSignal.timeout(5_000));
  if (account.env !== expected || state.env !== expected) {
    queueRefresh(0);
    throw new AlpacaExecRequestError(409, 'EXECUTION_ENV_MISMATCH');
  }
}

export function cancelAlpacaOrder(orderId: string): Promise<void> {
  const env = state.env;
  if (env === null) return Promise.resolve();
  return perform('cancel', async () => {
    await verifyAlpacaEnvironment(env);
    await alpacaExecClient.cancel(orderId);
  }, () => {
    update({ notice: 'Cancelación solicitada.' });
    queueRefresh();
  });
}

export async function killAlpacaOrders(): Promise<void> {
  const env = state.env;
  if (killInFlight || env === null) return;
  killInFlight = true;
  operation++;
  update({ preview: null, notice: null, busy: 'kill', error: null });
  try {
    await verifyAlpacaEnvironment(env);
    await alpacaExecClient.kill();
    update({ notice: 'Interruptor de emergencia activado.' });
  } catch (error) {
    update({ error: execErrorMessage(error) });
  } finally {
    killInFlight = false;
    update({ busy: null });
    queueRefresh();
  }
}
