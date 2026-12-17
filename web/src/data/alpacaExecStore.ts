import { useSyncExternalStore } from 'react';
import { requestTerminalBars } from './liveRuntimeBridge';
import { contextDecimal, semiAutoPreviewAction, storedRuleWalker } from '../components/execution/alpacaExecViewModel';
import { formatMicrosToDecimal } from '../../../src/core/execution/decimalMicros';
import { parseOccSymbol } from '../../../src/core/execution/occ';
import type {
  AtomicRollPacketSpec, BrokerVenue, CobTelemetryDto, CollateralPositionViewDto, ComboPositionViewDto, EnvMode,
  ExecWsEventDto, ExecutionContextSnapshot, LegIntentInput, LimitWalkerConfigDto, OrderIntentRequestDto,
  OrderTimeInForce, PriceType, StagedExitRuleDto, StrategyType, UngroupedOptionPositionDto, VenueCapabilitiesDto,
} from '../../../src/core/execution/index';
import { AlpacaExecRequestError, alpacaExecClient, alpacaExecSocketUrl } from '../api/alpacaExecClient';
import type {
  ExecAccount, ExecOratsQuota, ExecOrder, ExecPortfolioAnalytics, ExecPortfolioGreeks, ExecPositions, ExecPreview,
  ExecRiskAlert, ExecRule, ExecRuleFields, ExecSimConfig,
} from '../api/alpacaExecClient';
import type { FloatingPosition } from '../components/execution/alpacaExecViewModel';

interface OptionsDesk {
  readonly expiry: string;
  readonly aggregate: boolean;
  readonly project: boolean;
  readonly strikes: readonly number[];
  readonly breakevens: readonly number[];
}
const emptyDesk: OptionsDesk = { expiry: '', aggregate: true, project: false, strikes: [], breakevens: [] };
const desks = new Map<string, OptionsDesk>();
const deskListeners = new Set<() => void>();
function subscribeDesk(listener: () => void) {
  deskListeners.add(listener);
  return () => { deskListeners.delete(listener); };
}
export function useOptionsDesk(key: string) {
  return useSyncExternalStore(subscribeDesk, () => desks.get(key) ?? emptyDesk, () => emptyDesk);
}
export function updateOptionsDesk(key: string, patch: Partial<OptionsDesk>) {
  const prev = desks.get(key) ?? emptyDesk;
  const next = { ...prev, ...patch };
  if (prev.expiry === next.expiry && prev.aggregate === next.aggregate && prev.project === next.project
      && prev.strikes.join() === next.strikes.join() && prev.breakevens.join() === next.breakevens.join()) return;
  desks.set(key, next);
  for (const listener of deskListeners) listener();
}

export type FloatingMode = 'CLOSED' | 'MINIMIZED' | 'EXPANDED';
export interface ExecDraft {
  readonly underlying: string;
  readonly expiration: string;
  readonly strategyType: StrategyType;
  readonly ticketPreset?: 'LONG_SINGLE' | null;
  readonly legs: readonly LegIntentInput[];
  readonly qty: number;
  readonly priceType: PriceType;
  readonly limitPriceAbs: string;
  readonly timeInForce?: OrderTimeInForce;
  readonly expireAtUtcMs?: number | null;
  readonly ocaGroupId?: string | null;
  readonly ocoPreset?: {
    readonly tpLimitAbs: string;
    readonly slTriggerAbs: string;
    readonly label: string;
  } | null;
  readonly stagedExitRules?: readonly StagedExitRuleDto[] | null;
  readonly autoArmOco?: boolean;
  readonly trancheSplitEnabled?: boolean;
  readonly walkerConfig: LimitWalkerConfigDto | null;
  readonly contextSnapshot: ExecutionContextSnapshot | null;
}

type Health = Extract<ExecWsEventDto, { type: 'system_health' }>;
type Walker = Extract<ExecWsEventDto, { type: 'walker_tick' }>;
type RuleEvent = Extract<ExecWsEventDto, { type: 'rule_triggered' }>;
type EventWithNotice = ExecWsEventDto & {
  readonly ruleNotice?: { readonly ruleId: string; readonly strategyId: string; readonly code: string };
};

export interface RuleTrigger {
  readonly id: string;
  readonly event: RuleEvent;
  readonly combo: ExecPositions['combos'][number] | null;
  readonly preview: ExecPreview | null;
  readonly sentOrderId: string | null;
  readonly actionFailed: boolean;
  readonly uncertain: boolean;
  readonly blocked: boolean;
  readonly error: string | null;
}

export interface ExecState {
  readonly env: EnvMode | null;
  readonly venue: BrokerVenue;
  readonly venueCapabilities: VenueCapabilitiesDto | null;
  readonly atomicRollSupported?: boolean;
  readonly simConfig: ExecSimConfig | null;
  readonly account: ExecAccount | null;
  readonly positions: ExecPositions | null;
  readonly greeks: ExecPortfolioGreeks | null;
  readonly portfolioAnalytics?: ExecPortfolioAnalytics | null;
  readonly mutedPositionIds?: readonly string[];
  readonly riskAlerts: readonly ExecRiskAlert[] | null;
  readonly oratsQuota: ExecOratsQuota | null;
  readonly orders: readonly ExecOrder[] | null;
  readonly cobByOrderId: Readonly<Record<string, CobTelemetryDto>>;
  readonly journalRevision: number;
  readonly walkers: Readonly<Record<string, Walker>>;
  readonly rules: readonly ExecRule[] | null;
  readonly ruleTriggers: readonly RuleTrigger[];
  readonly rest: 'idle' | 'loading' | 'online' | 'offline';
  readonly ws: 'connecting' | 'connected' | 'offline';
  readonly health: Health | null;
  readonly windowMode: FloatingMode;
  readonly ticketRequest: number;
  readonly position: FloatingPosition;
  readonly draftTicket: ExecDraft;
  readonly ocoStrategyId?: string | null;
  readonly preview: ExecPreview | null;
  readonly busy: string | null;
  readonly error: string | null;
  readonly notice: string | null;
}

function freshDraft(underlying = '', contextSnapshot: ExecutionContextSnapshot | null = null): ExecDraft {
  return { underlying, expiration: '', strategyType: 'CUSTOM_DEFINED', ticketPreset: null, legs: [], qty: 1,
    priceType: 'CREDIT', limitPriceAbs: '', timeInForce: 'DAY', expireAtUtcMs: null, ocaGroupId: null,
    ocoPreset: null, stagedExitRules: null, autoArmOco: true, trancheSplitEnabled: false, walkerConfig: null, contextSnapshot };
}
const INITIAL: ExecState = {
  env: null, venue: 'LOCAL_SIM', venueCapabilities: null, simConfig: null, account: null, positions: null,
  greeks: null, riskAlerts: null, oratsQuota: null, orders: null, cobByOrderId: {}, walkers: {}, rest: 'idle',
  ws: 'offline', health: null, journalRevision: 0, rules: null, ruleTriggers: [], windowMode: 'CLOSED',
  ticketRequest: 0, position: { x: 24, y: 72 }, draftTicket: freshDraft(), preview: null,
  busy: null, error: null, notice: null,
};

const ERRORS: Readonly<Record<string, string>> = {
  ALPACA_LIVE_NOT_ARMED: 'Habilitá la sesión LIVE para continuar.',
  ALPACA_LIVE_PROFILE_INVALID: 'Alpaca rechazó el perfil LIVE.',
  AUTO_EXEC_REQUIRES_CONFIRMATION: 'El servidor exige una confirmación válida de envío automático. Verificá la hora del equipo.',
  AUTO_EXEC_REQUIRES_WALKER: 'Configurá un LimitWalker activo para el envío automático.',
  RULE_ALREADY_TRIGGERED: 'Esta regla ya se disparó.',
  RULE_NOT_FOUND: 'La regla ya no está disponible.',
  RULE_TRIGGER_SESSION_CHANGED: 'La acción precargada perdió su sesión de ejecución.',
  RULE_CLOSE_PREVIEW_INVALID: 'El servidor no pudo preparar un cierre válido.',
  CLOSE_50_PCT_REQUIRES_MIN_QTY_2: 'Se necesitan al menos dos combos para cerrar el 50 %.',
  COMBO_CHANGED: 'El combo cambió. Volvé a solicitar la vista previa.',
  EXECUTION_UNAVAILABLE: 'La conexión con ejecución no está disponible.',
  EXECUTION_ENV_MISMATCH: 'El entorno de Alpaca cambió. Verificá el modo y volvé a intentar.',
  EXECUTION_KILL_SWITCH_ACTIVE: 'El interruptor de emergencia está activo.',
  INVALID_OR_EXPIRED_PREVIEW: 'La vista previa venció. Generá una nueva.',
  INVALID_PREVIEW_TOKEN: 'La sesión ya no reconoce esta vista previa.',
  IDEMPOTENCY_KEY_CONFLICT: 'Este disparo ya está asociado a otro intento de cierre. Revisá las órdenes activas.',
  INSUFFICIENT_BUYING_POWER: 'Buying power insuficiente.',
  MISSING_OR_CROSSED_OPRA_QUOTE: 'Falta NBBO OPRA válido en una o más patas.',
  NAKED_SHORT_OR_UNPROTECTED_WING: 'La orden dejaría una posición corta sin cobertura.',
  NON_COPRIME_RATIO_QTY: 'Normalizá las cantidades de las patas.',
  OPPOSITE_POSITION_EXISTS_USE_CLOSE: 'Ya existe una posición opuesta. Usá el cierre de combo.',
  PREVIEW_RISK_CHANGED: 'El riesgo cambió. Generá una nueva vista previa.',
  ALPACA_SUBMIT_OUTCOME_UNKNOWN: 'Alpaca aún no confirmó el resultado. Reintentá con la misma vista previa.',
  ALPACA_KILL_SWITCH_INCOMPLETE: 'Alpaca informó una cancelación incompleta. Revisá las órdenes activas.',
  OPENING_AUCTION_GUARD_0930_0935_ET: 'Guardrail 09:30–09:35 ET: esperá al cierre de subasta de apertura para abrir posiciones.',
  NON_STANDARD_OR_BINARY_CONTRACT: 'Contrato ajustado, no estándar o binario rechazado.',
  VENUE_NOT_IMPLEMENTED: 'El adaptador IBKR TWS aún no está habilitado (próxima pieza EXEC-V2-P6).',
  LIVE_NOT_ARMED: 'Habilitá EXEC_ALLOW_LIVE y confirmá ENABLE_LIVE_TRADING para operar en LIVE.',
  VENUE_UNAVAILABLE: 'El venue seleccionado no está disponible en este servidor.',
  INVALID_SIM_CASH: 'Ingresá un monto inicial positivo válido en USD.',
  INVALID_TRAILING_CONFIG: 'Configuración Trailing TP inválida (elegí offset USD XOR bps en (0, 10000)).',
  EXECUTION_VENUE_NOT_LOCAL_SIM: 'Acción disponible únicamente en venue LOCAL_SIM.',
  INVALID_GTD_EXPIRY: 'Ingresá una expiración GTD futura válida.',
  INSUFFICIENT_EXCESS_LIQUIDITY: 'Excess Liquidity insuficiente bajo Reg-T.',
  NO_QUOTE: 'Sin cotización OPRA disponible.',
  STALE_QUOTE: 'Cotización OPRA vencida.',
  LOCKED_QUOTE: 'Libro OPRA bloqueado (bid === ask); sin matching automático.',
  CROSSED_QUOTE: 'Libro OPRA cruzado (bid > ask); sin matching automático.',
  ATOMIC_ROLL_UNSUPPORTED_ON_VENUE: 'El venue activo (Alpaca) no soporta Roll atómico nativo.',
  REDUCE_EXCEEDS_OPEN_QTY: 'La cantidad a reducir supera los lotes abiertos del combo.',
  INVALID_REDUCE_QTY: 'Ingresá una cantidad entera válida de lotes para reducir.',
  INVALID_ROLL_STRUCTURE: 'La estructura del Roll no es válida o dejaría patas sin cobertura.',
  INVALID_RULE_QTY: 'La cantidad por tramo de la regla debe estar entre 1 y los lotes de la orden.',
  STAGED_RULES_OPEN_ONLY: 'Las reglas Auto-Arm OCO solo se adjuntan en órdenes OPEN.',
  TOO_MANY_STAGED_RULES: 'Se admiten como máximo 4 reglas escalonadas por orden.',
  DUPLICATE_STAGED_RULE_ID: 'Los identificadores de las reglas escalonadas deben ser únicos.',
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
let rulesRevision = 0;
let journalTimer: ReturnType<typeof setTimeout> | undefined;
let ruleRequest = 0;
const seenRuleEvents = new Set<string>();
let killInFlight = false;

function update(next: Partial<ExecState>): void {
  state = { ...state, ...next };
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function getAlpacaExecState(): ExecState {
  return state;
}

export function useAlpacaExec<T>(select: (view: ExecState) => T): T {
  return useSyncExternalStore(subscribe, () => select(state), () => select(INITIAL));
}

function adoptSessionContext(env: EnvMode, nextVenue?: BrokerVenue): void {
  const venueChanged = nextVenue !== undefined && nextVenue !== state.venue;
  if (state.env === env && !venueChanged) return;
  operation++;
  rulesRevision++;
  seenRuleEvents.clear();
  update({
    ocoStrategyId: null,
    rules: null,
    ruleTriggers: [],
    env,
    ...(nextVenue !== undefined ? { venue: nextVenue } : {}),
    account: null,
    positions: null,
    greeks: null,
    portfolioAnalytics: null,
    mutedPositionIds: [],
    riskAlerts: null,
    orders: null,
    cobByOrderId: {},
    walkers: {},
    preview: null,
    health: null,
    busy: null,
  });
}

export async function refreshAlpacaExec(): Promise<void> {
  refreshController?.abort();
  const controller = new AbortController();
  refreshController = controller;
  const id = ++refreshId;
  const revision = eventRevision;
  if (state.rest === 'idle' || state.rest === 'offline') update({ rest: 'loading' });
  const includeGreeks = state.venue === 'LOCAL_SIM';
  const [account, positions, orders, riskAlerts, greeks] = await Promise.allSettled([
    alpacaExecClient.account(controller.signal),
    alpacaExecClient.positions(controller.signal),
    alpacaExecClient.activeOrders(controller.signal),
    alpacaExecClient.riskAlerts(controller.signal),
    includeGreeks ? alpacaExecClient.greeks(controller.signal) : Promise.resolve(null),
  ]);
  if (controller.signal.aborted || id !== refreshId) return;
  const env = state.ws === 'connected' && state.health !== null ? state.health.env
    : account.status === 'fulfilled' ? account.value.env : state.env;
  const nextVenue = account.status === 'fulfilled' && account.value.venue !== undefined
    ? account.value.venue
    : state.ws === 'connected' && state.health?.venue !== undefined
      ? state.health.venue
      : state.venue;
  if (env !== null) adoptSessionContext(env, nextVenue);
  const cobMap: Record<string, CobTelemetryDto> = revision !== eventRevision ? { ...state.cobByOrderId } : {};
  if (revision === eventRevision && orders.status === 'fulfilled' && orders.value.env === env) {
    for (const o of orders.value.orders) {
      if (o.cobTelemetry != null) cobMap[o.orderId] = o.cobTelemetry;
    }
  }
  update({
    rest: account.status === 'fulfilled' ? 'online' : 'offline',
    ...(account.status === 'fulfilled' && account.value.env === env
      ? {
          account: account.value,
          ...(account.value.simConfig !== undefined ? { simConfig: account.value.simConfig } : {}),
          ...(account.value.venueCapabilities !== undefined ? { venueCapabilities: account.value.venueCapabilities } : {}),
          ...(account.value.atomicRollSupported !== undefined ? { atomicRollSupported: account.value.atomicRollSupported } : {}),
        }
      : { account: null }),
    ...(positions.status === 'fulfilled' && positions.value.env === env ? { positions: positions.value } : { positions: null }),
    ...(riskAlerts.status === 'fulfilled' && riskAlerts.value.env === env
      ? {
          riskAlerts: riskAlerts.value.alerts,
          oratsQuota: riskAlerts.value.oratsQuota ?? state.oratsQuota,
        }
      : {}),
    ...(nextVenue !== 'LOCAL_SIM'
      ? { greeks: null }
      : greeks.status === 'fulfilled' && greeks.value !== null && greeks.value.env === env
        ? { greeks: greeks.value }
        : {}),
    ...(revision !== eventRevision ? {}
      : orders.status === 'fulfilled' && orders.value.env === env
        ? { orders: orders.value.orders, cobByOrderId: cobMap }
        : { orders: null }),
  });
  if (account.status === 'fulfilled' && !includeGreeks && nextVenue === 'LOCAL_SIM') {
    queueRefresh(0);
  }
}

function queueRefresh(delay = 120): void {
  if (consumers < 1 || refreshTimer !== null) return;
  refreshTimer = setTimeout(() => { refreshTimer = null; void refreshAlpacaExec(); }, delay);
}

function refreshJournalSoon(): void {
  if (journalTimer !== undefined) return;
  journalTimer = setTimeout(() => {
    journalTimer = undefined;
    update({ journalRevision: state.journalRevision + 1 });
  }, 300);
}

function receive(raw: unknown): void {
  if (typeof raw !== 'string') return;
  let event: EventWithNotice;
  try { event = JSON.parse(raw) as EventWithNotice; } catch { return; }
  if (event == null || (event.env !== 'PAPER' && event.env !== 'LIVE')) return;
  if (event.type === 'system_health') {
    const changed = state.env !== event.env || state.health?.isSynchronized !== event.isSynchronized
      || (event.venue !== undefined && event.venue !== state.venue);
    adoptSessionContext(event.env, event.venue);
    if (event.isKillSwitchActive) operation++;
    update({
      health: event,
      ...(event.venueCapabilities !== undefined ? { venueCapabilities: event.venueCapabilities } : {}),
      ...(event.atomicRollSupported !== undefined ? { atomicRollSupported: event.atomicRollSupported } : {}),
      ...(event.isKillSwitchActive
        ? { preview: null, busy: null, walkers: {}, cobByOrderId: {}, ruleTriggers: invalidatedRuleTriggers('Interruptor de emergencia activo.') }
        : {}),
    });
    if (event.ruleNotice !== undefined) {
      if (event.ruleNotice.code === 'RULE_ACTION_FAILED') {
        const notice = event.ruleNotice;
        update({ ruleTriggers: state.ruleTriggers.map(trigger => trigger.event.ruleId === notice.ruleId
          && trigger.event.strategyId === notice.strategyId ? { ...trigger, actionFailed: true } : trigger) });
      }
      void refreshSyntheticRules().catch(() => undefined);
    }
    if (changed) { queueRefresh(); refreshJournalSoon(); }
    return;
  }
  if (event.env !== state.env) return;
  if (event.type === 'combo_pnl_tick' && state.positions !== null) {
    if (!state.positions.combos.some(combo => combo.strategyId === event.combo.strategyId)) return;
    update({ positions: { ...state.positions, combos: state.positions.combos.map(combo =>
      combo.strategyId === event.combo.strategyId ? event.combo : combo) } });
  } else if (event.type === 'order_update') {
    eventRevision++;
    refreshJournalSoon();
    const isTerminal = ['filled', 'canceled', 'expired', 'rejected', 'done_for_day'].includes(event.status.toLowerCase());
    const remaining = { orderId: event.orderId, status: event.status, filled_qty: String(event.filledQty) };
    const previous = state.orders;
    const tick = state.walkers[event.orderId];
    if (isTerminal) update({
      walkers: Object.fromEntries(Object.entries(state.walkers).filter(([id]) => id !== event.orderId)),
      cobByOrderId: Object.fromEntries(Object.entries(state.cobByOrderId).filter(([id]) => id !== event.orderId)),
    });
    else if (tick !== undefined) update({ walkers: { ...state.walkers, [event.orderId]: { ...tick,
      filledQty: Math.max(tick.filledQty ?? 0, event.filledQty),
    } } });
    if (previous !== null) {
      const matches = previous.some(order => order.orderId === event.orderId);
      update({
        orders: isTerminal ? previous.filter(order => order.orderId !== event.orderId) : matches
          ? previous.map(order => order.orderId === event.orderId ? { ...order, ...remaining } : order) : [...previous, remaining],
      });
    }
    queueRefresh();
  } else if (event.type === 'order_cob_tick') {
    const prevWalker = state.walkers[event.orderId];
    update({
      cobByOrderId: { ...state.cobByOrderId, [event.orderId]: event.cobTelemetry },
      ...(prevWalker === undefined ? {} : { walkers: { ...state.walkers, [event.orderId]: { ...prevWalker, cobTelemetry: event.cobTelemetry } } }),
    });
  } else if (event.type === 'walker_tick') {
    if (event.status === 'FILLED' || event.status === 'CANCELED' || event.status === 'FAILED') {
      update({
        walkers: Object.fromEntries(Object.entries(state.walkers).filter(([id]) => id !== event.orderId)),
        cobByOrderId: Object.fromEntries(Object.entries(state.cobByOrderId).filter(([id]) => id !== event.orderId)),
      });
    } else {
      update({
        walkers: { ...state.walkers, [event.orderId]: event },
        ...(event.cobTelemetry != null ? { cobByOrderId: { ...state.cobByOrderId, [event.orderId]: event.cobTelemetry } } : {}),
      });
    }
  } else if (event.type === 'rule_triggered') {
    const id = event.env + '/' + event.ruleId + '/' + String(event.occurredAtUtcMs);
    if (seenRuleEvents.has(id)) return;
    seenRuleEvents.add(id);
    if (seenRuleEvents.size > 128) {
      const oldest = seenRuleEvents.values().next().value;
      if (oldest !== undefined) seenRuleEvents.delete(oldest);
    }
    const combo = state.positions?.combos.find(item => item.strategyId === event.strategyId) ?? null;
    const preview = event.preview as ExecPreview | null;
    const blocked = preview !== null && (state.health?.isKillSwitchActive === true || killInFlight);
    const trigger: RuleTrigger = { id, event, combo, preview, sentOrderId: null,
      actionFailed: false, uncertain: false, blocked, error: blocked ? 'Interruptor de emergencia activo.' : null };
    update({ ruleTriggers: [...state.ruleTriggers, trigger] });
    void refreshSyntheticRules().catch(() => undefined);
    queueRefresh();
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
    update({ ws: 'offline', health: null, walkers: {}, ruleTriggers: invalidatedRuleTriggers('Se perdió la sesión de eventos de ejecución.'),
      ...(isRulePreviewOpen() ? { preview: null } : {}) });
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
  update({ ...(patch.legs || patch.underlying || patch.contextSnapshot !== undefined ? { ocoStrategyId: null } : {}),
    draftTicket: { ...state.draftTicket, ...patch }, preview: null, error: null, busy: null, notice: null });
}
export function openAlpacaTicket(seed?: Partial<ExecDraft> & Pick<ExecDraft, 'underlying'>): void {
  if (seed !== undefined && state.busy !== null && state.busy !== 'preview' && state.busy !== 'close-preview') {
    update({ error: 'Esperá a que termine la operación y volvé a abrir el ticket.' });
    setFloatingMode('EXPANDED');
    return;
  }
  if (seed !== undefined) {
    operation++;
    const expiration = seed.expiration ?? seed.legs?.map(l => parseOccSymbol(l.symbol)?.expiration).sort()[0] ?? '';
    const draftTicket = { ...freshDraft(seed.underlying), ...seed, expiration };
    update({ draftTicket, ocoStrategyId: null, preview: null, error: null, busy: null, notice: null });
    const context = draftTicket.contextSnapshot;
    if (context !== null && context.sma200_1h === null) {
      void requestTerminalBars(draftTicket.underlying, '1h', { market: 'US', visibleBars: 2 }).then(bars => {
        if (state.ocoStrategyId || state.draftTicket.contextSnapshot !== context || state.preview !== null || state.busy !== null) return;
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
  const {
    expiration: _selectedExpiration,
    ticketPreset: _preset,
    ocoPreset: _ocoPreset,
    stagedExitRules,
    autoArmOco,
    trancheSplitEnabled: _trancheSplit,
    ocaGroupId,
    expireAtUtcMs,
    timeInForce,
    ...fields
  } = draftTicket;
  const activeStagedRules =
    autoArmOco !== false && stagedExitRules != null && stagedExitRules.length > 0
      ? stagedExitRules
      : undefined;
  const intent: OrderIntentRequestDto = {
    ...fields,
    env,
    action: 'OPEN',
    ...(timeInForce !== undefined ? { timeInForce } : {}),
    ...(expireAtUtcMs !== undefined && expireAtUtcMs !== null ? { expireAtUtcMs } : {}),
    ...(ocaGroupId !== undefined && ocaGroupId !== null && ocaGroupId.trim() !== ''
      ? { ocaGroupId: ocaGroupId.trim() }
      : {}),
    ...(activeStagedRules !== undefined ? { stagedExitRules: activeStagedRules } : {}),
  };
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

export function previewComboCloseQty(
  strategyId: string,
  closeQty: number,
  priceMode: 'MID' | 'NATURAL' = 'NATURAL',
): Promise<void> {
  if (state.busy !== null || killInFlight) return Promise.resolve();
  const env = state.env;
  if (env === null || !Number.isSafeInteger(closeQty) || closeQty < 1) return Promise.resolve();
  update({ windowMode: 'EXPANDED', ticketRequest: state.ticketRequest + 1, preview: null });
  return perform('close-preview', async () => {
    await verifyAlpacaEnvironment(env);
    const preview = await alpacaExecClient.closePreviewByQty(strategyId, closeQty, priceMode);
    if (preview.env !== env) throw new AlpacaExecRequestError(409, 'EXECUTION_ENV_MISMATCH');
    return preview;
  }, preview => { update({ preview }); });
}

export function previewAtomicRollPacket(
  packet: AtomicRollPacketSpec,
  underlying: string,
  strategyType: StrategyType,
  timeInForce: OrderTimeInForce = 'DAY',
): Promise<void> {
  if (state.busy !== null || killInFlight) return Promise.resolve();
  const env = state.env;
  if (env === null) return Promise.resolve();
  const intent: OrderIntentRequestDto = {
    env,
    action: 'ROLL',
    strategyId: packet.strategyId,
    underlying,
    strategyType,
    qty: packet.qty,
    priceType: packet.priceType,
    limitPriceAbs: formatMicrosToDecimal(packet.limitPriceAbsMicros),
    timeInForce,
    legs: packet.legs.map(l => ({ symbol: l.symbol, side: l.side, ratioQty: l.ratioQty })),
    walkerConfig: null,
    contextSnapshot: null,
  };
  update({ windowMode: 'EXPANDED', ticketRequest: state.ticketRequest + 1, preview: null });
  return perform('roll-preview', async () => {
    await verifyAlpacaEnvironment(env);
    const preview = await alpacaExecClient.preview(intent);
    if (preview.env !== env) throw new AlpacaExecRequestError(409, 'EXECUTION_ENV_MISMATCH');
    return preview;
  }, preview => {
    update({ preview, notice: `Vista previa Roll atómico lista (${packet.legs.length} patas).` });
  });
}

export function preloadScaleInDraft(combo: ComboPositionViewDto, qtyToAdd = 1): void {
  const safeQty = Number.isSafeInteger(qtyToAdd) && qtyToAdd >= 1 ? qtyToAdd : 1;
  const entryNum = combo.entryNetPriceSigned != null ? Number(combo.entryNetPriceSigned) : Number.NaN;
  const priceType: PriceType = Number.isFinite(entryNum) && entryNum > 0 ? 'DEBIT' : 'CREDIT';
  const curMid = combo.currentMidCloseDebit != null ? Number(combo.currentMidCloseDebit) : Number.NaN;
  const limitPriceAbs = Number.isFinite(curMid) && curMid !== 0 ? Math.abs(curMid).toFixed(2) : '';
  setExecDraft({
    underlying: combo.underlying,
    expiration: combo.expiration,
    strategyType: combo.strategyType,
    ticketPreset: combo.legs.length === 1 ? 'LONG_SINGLE' : null,
    legs: combo.legs.map(l => ({ symbol: l.symbol, side: l.side, ratioQty: l.ratioQty })),
    qty: safeQty,
    priceType,
    limitPriceAbs,
    stagedExitRules: null,
    contextSnapshot: null,
  });
  update({
    notice: `Scale-in +${String(safeQty)} lote precargado para ${combo.underlying} (${combo.label ?? combo.strategyType}). Verificá Reg-T y EV antes de enviar.`,
  });
}

export function preloadSpyBetaHedgeDraft(
  direction: 'BEARISH_SPY_SPREAD' | 'BULLISH_SPY_SPREAD',
  hedgeLots: number,
): void {
  const safeLots = Number.isSafeInteger(hedgeLots) && hedgeLots >= 1 ? hedgeLots : 1;
  setExecDraft({
    underlying: 'SPY',
    expiration: '',
    strategyType: direction === 'BEARISH_SPY_SPREAD' ? 'BEAR_PUT_DEBIT' : 'BULL_CALL_DEBIT',
    ticketPreset: null,
    legs: [],
    qty: safeLots,
    priceType: 'DEBIT',
    limitPriceAbs: '',
    stagedExitRules: null,
    contextSnapshot: null,
  });
  update({
    notice: `Cobertura β-Δ preparada en SPY (${direction === 'BEARISH_SPY_SPREAD' ? 'Bear Put Débito' : 'Bull Call Débito'} × ${String(safeLots)} lotes). Elegí los strikes en la cadena.`,
  });
}

export async function refreshPortfolioAnalytics(mutedIds?: readonly string[]): Promise<ExecPortfolioAnalytics | null> {
  const effectiveMuted = mutedIds ?? state.mutedPositionIds ?? [];
  try {
    const analytics = await alpacaExecClient.portfolioAnalytics(effectiveMuted);
    if (state.env !== null && analytics.env !== state.env) return null;
    update({ portfolioAnalytics: analytics, mutedPositionIds: effectiveMuted });
    return analytics;
  } catch {
    return null;
  }
}

export async function toggleMutedPosition(strategyId: string): Promise<void> {
  const current = state.mutedPositionIds ?? [];
  const next = current.includes(strategyId)
    ? current.filter(id => id !== strategyId)
    : [...current, strategyId];
  update({ mutedPositionIds: next });
  await refreshPortfolioAnalytics(next);
}

export async function clearMutedPositions(): Promise<void> {
  update({ mutedPositionIds: [] });
  await refreshPortfolioAnalytics([]);
}

export async function createTrancheSplitRules(
  tp1Fields: ExecRuleFields,
  runnerFields: ExecRuleFields,
): Promise<void> {
  const env = state.env;
  if (env === null || state.busy !== null || killInFlight) return;
  await perform('split-tranches', async () => {
    await mutateSyntheticRule(env, { kind: 'create', fields: tp1Fields });
    await mutateSyntheticRule(env, { kind: 'create', fields: runnerFields });
  }, () => {
    update({ notice: `Tramos TP1 (${String(tp1Fields.ruleQty ?? 1)}L) + Runner (${String(runnerFields.ruleQty ?? 1)}L) armados.` });
  });
}

export function submitAlpacaPreview(): Promise<void> {
  const { preview, env, health } = state;
  if (preview?.previewToken != null) {
    const trigger = state.ruleTriggers.find(item => item.preview?.previewToken === preview.previewToken);
    if (trigger !== undefined) return runRuleClose(trigger.id, false);
  }
  if (preview === null || !preview.isValid || preview.previewToken === null || preview.expiresAtUtcMs === null
      || Date.now() >= preview.expiresAtUtcMs || env === null || env !== preview.env || health?.isKillSwitchActive
      || (env === 'LIVE' && (state.ws !== 'connected' || health?.isLiveArmed !== true))) return Promise.resolve();
  const token = preview.previewToken;
  return perform('submit', () => alpacaExecClient.submit(token, env), result => {
    update({ ...(preview.action === 'OPEN' ? { ocoStrategyId: preview.strategyId } : {}),
      preview: null, notice: 'Orden enviada · ' + result.orderId });
    queueRefresh();
  });
}

export function changeAlpacaMode(env: EnvMode, confirmPhrase?: string): Promise<void> {
  return perform('session', () => alpacaExecClient.setMode(env, confirmPhrase), result => {
    adoptSessionContext(result.env);
    update({ health: { type: 'system_health', env: result.env, occurredAtUtcMs: Date.now(), isSynchronized: false,
      isLiveArmed: result.isLiveArmed, isKillSwitchActive: result.isKillSwitchActive }, preview: null, walkers: {},
      ruleTriggers: invalidatedRuleTriggers('La sesión de ejecución cambió.') });
    queueRefresh();
  });
}

export function changeExecutionVenue(venue: BrokerVenue, confirmPhrase?: string): Promise<void> {
  return perform('venue', () => alpacaExecClient.setVenue(venue, confirmPhrase), result => {
    adoptSessionContext(result.env, result.venue);
    update({
      venue: result.venue,
      ...(result.venueCapabilities !== undefined ? { venueCapabilities: result.venueCapabilities } : {}),
      health: {
        type: 'system_health',
        env: result.env,
        venue: result.venue,
        ...(result.venueCapabilities !== undefined ? { venueCapabilities: result.venueCapabilities } : {}),
        occurredAtUtcMs: Date.now(),
        isSynchronized: result.venue === 'LOCAL_SIM',
        isLiveArmed: result.isLiveArmed,
        isKillSwitchActive: result.isKillSwitchActive,
      },
      preview: null,
      walkers: {},
      cobByOrderId: {},
      notice: `Venue activo: ${result.venue}.`,
      ruleTriggers: invalidatedRuleTriggers('El venue de ejecución cambió.'),
    });
    queueRefresh(0);
  });
}

export function resetSimAccount(initialCashUsd?: string | number): Promise<void> {
  return perform('sim-reset', () => alpacaExecClient.resetSim(initialCashUsd), account => {
    operation++;
    update({
      busy: null,
      journalRevision: state.journalRevision + 1,
      account,
      ...(account.simConfig !== undefined ? { simConfig: account.simConfig } : {}),
      ...(account.riskAlerts !== undefined ? { riskAlerts: account.riskAlerts } : { riskAlerts: [] }),
      positions: null,
      greeks: null,
      orders: null,
      cobByOrderId: {},
      walkers: {},
      preview: null,
      notice: 'Cuenta LOCAL_SIM reiniciada.',
    });
    queueRefresh(0);
  });
}

export function updateSimConfig(patch: Partial<ExecSimConfig>): Promise<void> {
  return perform('sim-config', () => alpacaExecClient.updateSimConfig(patch), result => {
    update({
      simConfig: result.simConfig,
      account: state.account === null ? null : { ...state.account, simConfig: result.simConfig },
      notice: 'Configuración LOCAL_SIM actualizada.',
    });
  });
}

export function preloadRiskAlertClose(alert: ExecRiskAlert): Promise<void> {
  if (typeof alert.strategyId === 'string' && alert.strategyId !== '') {
    return previewComboClose(alert.strategyId, 100);
  }
  openAlpacaTicket({ underlying: alert.underlying });
  return Promise.resolve();
}

export interface TickerExecSummary {
  readonly ticker: string;
  readonly venue: BrokerVenue;
  readonly combos: readonly ComboPositionViewDto[];
  readonly collateral: readonly CollateralPositionViewDto[];
  readonly ungroupedOptions: readonly UngroupedOptionPositionDto[];
  readonly orders: readonly ExecOrder[];
  readonly rules: readonly ExecRule[];
  readonly alerts: readonly ExecRiskAlert[];
  readonly netDeltaShares: number | null;
  readonly spyBetaWeightedDelta: number | null;
}

function normalizeExecTicker(raw: string): string {
  const upper = raw.trim().toUpperCase();
  return upper.startsWith('US:') ? upper.slice(3) : upper;
}

function occUnderlying(rawSymbol: string): string {
  const upper = rawSymbol.trim().toUpperCase();
  const compact = upper.startsWith('O:') ? upper.slice(2) : upper;
  return normalizeExecTicker(parseOccSymbol(compact)?.underlying ?? '');
}

export function selectExecByTicker(view: ExecState, rawTicker: string): TickerExecSummary {
  const ticker = normalizeExecTicker(rawTicker);
  const matchingCombos = view.positions?.combos.filter(c => normalizeExecTicker(c.underlying) === ticker) ?? [];
  const strategyIds = new Set(matchingCombos.map(c => c.strategyId));
  const collateral = view.positions?.collateral.filter(c => normalizeExecTicker(c.symbol) === ticker) ?? [];
  const ungroupedOptions = view.positions?.ungroupedOptions.filter(
    u => occUnderlying(u.symbol) === ticker,
  ) ?? [];
  const orders = (view.orders ?? []).filter(o => {
    if (o.symbol !== undefined && normalizeExecTicker(o.symbol) === ticker) return true;
    return o.legs?.some(l => occUnderlying(l.symbol) === ticker) ?? false;
  });
  const rules = (view.rules ?? []).filter(r => strategyIds.has(r.strategy_id));
  const alerts = (view.riskAlerts ?? []).filter(a => normalizeExecTicker(a.underlying) === ticker);

  let netDeltaShares: number | null = null;
  let spyBetaWeightedDelta: number | null = null;
  const matchingGreeks = view.greeks?.positions.filter(p => normalizeExecTicker(p.underlying) === ticker) ?? [];
  if (matchingGreeks.length > 0 && matchingGreeks.every(p => p.status === 'OK')) {
    let deltaSum = 0;
    let betaSum = 0;
    let betaValid = true;
    for (const p of matchingGreeks) {
      if (p.deltaShares === null || !Number.isFinite(p.deltaShares)) {
        deltaSum = Number.NaN;
        break;
      }
      deltaSum += p.deltaShares;
      if (p.spyBetaWeightedDelta === null || !Number.isFinite(p.spyBetaWeightedDelta)) {
        betaValid = false;
      } else {
        betaSum += p.spyBetaWeightedDelta;
      }
    }
    netDeltaShares = Number.isFinite(deltaSum) ? deltaSum : null;
    spyBetaWeightedDelta = betaValid && Number.isFinite(betaSum) ? betaSum : null;
  }

  return {
    ticker,
    venue: view.venue,
    combos: matchingCombos,
    collateral,
    ungroupedOptions,
    orders,
    rules,
    alerts,
    netDeltaShares,
    spyBetaWeightedDelta,
  };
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
  update({ preview: null, notice: null, busy: 'kill', error: null, walkers: {},
    ruleTriggers: invalidatedRuleTriggers('Interruptor de emergencia solicitado.') });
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


export async function refreshSyntheticRules(expected = state.env): Promise<readonly ExecRule[]> {
  if (expected === null) return [];
  if (state.env !== expected) throw new AlpacaExecRequestError(409, 'EXECUTION_ENV_MISMATCH');
  const revision = rulesRevision;
  const id = ++ruleRequest;
  const response = await alpacaExecClient.rules();
  if (state.env !== expected || response.env !== expected || rulesRevision !== revision) {
    throw new AlpacaExecRequestError(409, 'EXECUTION_ENV_MISMATCH');
  }
  if (id === ruleRequest) update({ rules: response.rules });
  return response.rules;
}

type RuleMutation =
  | { readonly kind: 'create'; readonly fields: ExecRuleFields }
  | { readonly kind: 'update'; readonly id: string; readonly fields: Partial<ExecRuleFields> }
  | { readonly kind: 'delete'; readonly id: string };

export async function mutateSyntheticRule(env: EnvMode, mutation: RuleMutation): Promise<void> {
  await verifyAlpacaEnvironment(env);
  const revision = rulesRevision;
  if (mutation.kind === 'create') {
    await alpacaExecClient.createRule(env, 'rule-' + env + '-' + crypto.randomUUID(), mutation.fields);
  } else if (mutation.kind === 'update') {
    await alpacaExecClient.updateRule(env, mutation.id, mutation.fields);
  } else await alpacaExecClient.deleteRule(mutation.id, env);
  if (state.env !== env || revision !== rulesRevision) return;
  // A failed refresh does not turn a committed write into a retryable mutation.
  ++ruleRequest;
  try { await refreshSyntheticRules(env); }
  catch { if (state.env === env && revision === rulesRevision) update({ rules: null }); }
}

export function ruleForTrigger(rules: readonly ExecRule[] | null, event: RuleEvent): ExecRule | undefined {
  return rules?.find(rule => rule.env === event.env && rule.rule_id === event.ruleId && rule.strategy_id === event.strategyId
    && rule.triggered_branch === event.branch && rule.triggered_at_utc_ms !== null
    && rule.triggered_at_utc_ms <= event.occurredAtUtcMs);
}

export function dismissRuleTrigger(id: string): void {
  update({ ruleTriggers: state.ruleTriggers.filter(trigger => trigger.id !== id),
    ...(isRulePreviewOpen(id) ? { preview: null } : {}) });
}

function isRulePreviewOpen(id?: string): boolean {
  return state.preview?.previewToken != null && state.ruleTriggers.some(trigger =>
    (id === undefined || trigger.id === id) && trigger.preview?.previewToken === state.preview?.previewToken);
}

function invalidatedRuleTriggers(reason: string): readonly RuleTrigger[] {
  return state.ruleTriggers.map(trigger => trigger.preview === null || trigger.sentOrderId !== null || trigger.blocked ? trigger
    : { ...trigger, blocked: true, error: reason });
}

function patchRuleTrigger(id: string, patch: Partial<RuleTrigger>): void {
  update({ ruleTriggers: state.ruleTriggers.map(trigger => trigger.id === id ? { ...trigger, ...patch } : trigger) });
}

function checkRuleCloseAccess(env: EnvMode): void {
  if (state.env !== env) throw new AlpacaExecRequestError(409, 'EXECUTION_ENV_MISMATCH');
  if (state.health?.isKillSwitchActive || killInFlight) {
    throw new AlpacaExecRequestError(409, 'EXECUTION_KILL_SWITCH_ACTIVE');
  }
  if (env === 'LIVE' && (state.ws !== 'connected' || state.health?.isLiveArmed !== true || !state.health.isSynchronized)) {
    throw new AlpacaExecRequestError(409, 'ALPACA_LIVE_NOT_ARMED');
  }
}

function checkRulePreview(preview: ExecPreview, event: RuleEvent): void {
  if (preview.env !== event.env || preview.strategyId !== event.strategyId || preview.action !== 'CLOSE'
      || !preview.isValid || preview.previewToken === null) {
    throw new AlpacaExecRequestError(409, 'RULE_CLOSE_PREVIEW_INVALID');
  }
}

async function ruleCloseKey(event: RuleEvent): Promise<string> {
  const identity = JSON.stringify([event.env, event.ruleId, event.occurredAtUtcMs]);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(identity));
  return 'ruleclose-' + Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

export function runRuleClose(id: string, openFloating: boolean): Promise<void> {
  const trigger = state.ruleTriggers.find(item => item.id === id);
  if (trigger?.preview == null || trigger.sentOrderId !== null || trigger.blocked || (openFloating && trigger.uncertain)) {
    return Promise.resolve();
  }
  const { env } = trigger.event;
  const original = trigger.preview;
  return perform('rule-close', async () => {
    const generation = operation;
    const guard = () => {
      checkRuleCloseAccess(env);
      if (operation !== generation || state.ruleTriggers.find(item => item.id === id)?.blocked !== false) {
        throw new AlpacaExecRequestError(409, 'RULE_TRIGGER_SESSION_CHANGED');
      }
    };
    let attempted: ExecPreview | null = null;
    patchRuleTrigger(id, { error: null });
    try {
      guard();
      await verifyAlpacaEnvironment(env);
      guard();
      checkRulePreview(original, trigger.event);
      const action = semiAutoPreviewAction(original, Date.now(), trigger.uncertain);
      if (action === null) throw new AlpacaExecRequestError(409, 'RULE_CLOSE_PREVIEW_INVALID');
      let preview = original;
      if (action.kind === 'renew') {
        const known = ruleForTrigger(await refreshSyntheticRules(env), trigger.event);
        guard();
        if (known?.mode !== 'SEMI_AUTO') throw new AlpacaExecRequestError(409, 'RULE_NOT_FOUND');
        preview = await alpacaExecClient.closePreview(trigger.event.strategyId, 100, 'MID', storedRuleWalker(known));
        guard();
        checkRulePreview(preview, trigger.event);
        if (!openFloating && preview.qty !== original.qty) throw new AlpacaExecRequestError(409, 'COMBO_CHANGED');
      }
      if (openFloating) return { preview, orderId: null };
      const key = await ruleCloseKey(trigger.event);
      guard();
      const token = preview.previewToken;
      if (token === null || (action.kind !== 'retry' && semiAutoPreviewAction(preview, Date.now())?.kind !== 'submit')) {
        throw new AlpacaExecRequestError(409, 'INVALID_OR_EXPIRED_PREVIEW');
      }
      attempted = preview;
      const result = await alpacaExecClient.submit(token, env, key);
      return { preview, orderId: result.orderId };
    } catch (error) {
      if (operation === generation) {
        const ambiguous = attempted !== null && (!(error instanceof AlpacaExecRequestError)
          || error.status >= 500 || error.code === 'ALPACA_SUBMIT_OUTCOME_UNKNOWN');
        const blocked = state.ruleTriggers.find(item => item.id === id)?.blocked !== false
          || error instanceof AlpacaExecRequestError && error.code === 'IDEMPOTENCY_KEY_CONFLICT';
        patchRuleTrigger(id, { error: execErrorMessage(error), blocked,
          ...(attempted !== null ? { uncertain: ambiguous || trigger.uncertain, preview: attempted } : {}) });
      }
      throw error;
    }
  }, ({ preview, orderId }) => {
    patchRuleTrigger(id, { preview, sentOrderId: orderId, error: null, uncertain: false });
    if (orderId === null) {
      update({ preview, windowMode: 'EXPANDED', ticketRequest: state.ticketRequest + 1 });
    } else {
      if (state.preview?.previewToken === original.previewToken) update({ preview: null });
      update({ notice: 'Orden enviada · ' + orderId });
      queueRefresh();
    }
  });
}
