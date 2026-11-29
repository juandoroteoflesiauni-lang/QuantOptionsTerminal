/**
 * Pieza F2-1 — Máquina de Estados de Salud del Feed (7 Estados) y Matriz de Gating.
 *
 * Garantías:
 *  - Determinista, pura, independiente por clave `(providerId, symbol)`.
 *  - Cero reloj oculto (`Date.now()` prohibido; todo reloj entra como parámetro `nowUtcMs`).
 *  - Aislamiento estricto por proveedor: rechaza cualquier envelope con `providerId` distinto
 *    sin contaminar estado ni acumuladores.
 *  - Purga inmediata de acumuladores secuenciales (`cumOfi`, `cvd`, `prevBook`) ante
 *    degradación, frescura vencida (`STALE`), desconexión o reconexión (`accumulatorsReset = true`).
 *  - Regla de gobernanza Nivel 1 vs. Nivel 3: las señales microestructurales L1/L2 emiten
 *    siempre `regimeTag: 'EXPERIMENT_ONLY'` y `executionAuthorized: false`.
 */

import {
  computeL1OfiStep,
  computePriceAlignedMlofi,
  createEmptyCvdState,
  createPurgedCvdState,
  DEFAULT_MAX_BOOK_LEVELS,
  DEFAULT_PRICE_TICK,
  safePriceCmp,
  updateCvdState,
} from './orderBookMetrics.js';
import type {
  ExperimentalMicrostructureMetricId,
  FeedState,
  FeedTransitionState,
  InstrumentKind,
  L1Quote,
  MarketDataEventEnvelope,
  MetricStatus,
  MicrostructureGovernanceLevel,
  MicrostructureMetricId,
  MicrostructureMetricValidity,
  MicrostructureRegimeTag,
  PreTradeControlMetricId,
  PrevBookSnapshot,
  PriceLevel,
  ProviderId,
  ReasonCode,
  SizeUnit,
  UniverseId,
} from './types.js';

export const LOCKED_OR_CROSSED_PERSISTENCE_LIMIT_MS = 2_000;
export const BYMA_L2_MIN_DEPTH_LEVELS = 3;
export const DEFAULT_MAX_UNCLASSIFIED_VOLUME_SHARE = 0.3;

export const EXPERIMENTAL_METRIC_IDS: readonly ExperimentalMicrostructureMetricId[] = [
  'us_l1_ofi_tradier',
  'us_l1_wmid',
  'us_l1_leeready_cvd',
  'byma_l2_multilevel_ofi_xoms',
  'byma_l2_wobi_dist',
] as const;

export const PRE_TRADE_CONTROL_METRIC_IDS: readonly PreTradeControlMetricId[] = [
  'feed_health_state',
  'bbo_spread_state',
  'byma_l2_walk_the_book_cost',
] as const;

export interface MetricGovernanceSpec {
  readonly metricId: MicrostructureMetricId;
  readonly regimeTag: MicrostructureRegimeTag;
  readonly governanceLevel: MicrostructureGovernanceLevel;
  readonly executionAuthorized: boolean;
  readonly isPreTradeControl: boolean;
}

const METRIC_GOVERNANCE_MAP: Readonly<Record<MicrostructureMetricId, MetricGovernanceSpec>> = {
  us_l1_ofi_tradier: {
    metricId: 'us_l1_ofi_tradier',
    regimeTag: 'EXPERIMENT_ONLY',
    governanceLevel: 'LEVEL_3_EXPERIMENTAL',
    executionAuthorized: false,
    isPreTradeControl: false,
  },
  us_l1_wmid: {
    metricId: 'us_l1_wmid',
    regimeTag: 'EXPERIMENT_ONLY',
    governanceLevel: 'LEVEL_3_EXPERIMENTAL',
    executionAuthorized: false,
    isPreTradeControl: false,
  },
  us_l1_leeready_cvd: {
    metricId: 'us_l1_leeready_cvd',
    regimeTag: 'EXPERIMENT_ONLY',
    governanceLevel: 'LEVEL_3_EXPERIMENTAL',
    executionAuthorized: false,
    isPreTradeControl: false,
  },
  byma_l2_multilevel_ofi_xoms: {
    metricId: 'byma_l2_multilevel_ofi_xoms',
    regimeTag: 'EXPERIMENT_ONLY',
    governanceLevel: 'LEVEL_3_EXPERIMENTAL',
    executionAuthorized: false,
    isPreTradeControl: false,
  },
  byma_l2_wobi_dist: {
    metricId: 'byma_l2_wobi_dist',
    regimeTag: 'EXPERIMENT_ONLY',
    governanceLevel: 'LEVEL_3_EXPERIMENTAL',
    executionAuthorized: false,
    isPreTradeControl: false,
  },
  feed_health_state: {
    metricId: 'feed_health_state',
    regimeTag: 'PRODUCTION',
    governanceLevel: 'LEVEL_1_PRE_TRADE_CONTROL',
    executionAuthorized: false,
    isPreTradeControl: true,
  },
  bbo_spread_state: {
    metricId: 'bbo_spread_state',
    regimeTag: 'CONTEXT_ONLY',
    governanceLevel: 'LEVEL_1_PRE_TRADE_CONTROL',
    executionAuthorized: false,
    isPreTradeControl: true,
  },
  byma_l2_walk_the_book_cost: {
    metricId: 'byma_l2_walk_the_book_cost',
    regimeTag: 'PRODUCTION',
    governanceLevel: 'LEVEL_1_PRE_TRADE_CONTROL',
    executionAuthorized: false,
    isPreTradeControl: true,
  },
};

export interface WarmupPolicy {
  readonly minWarmupMs: number;
  readonly minValidUpdates: number;
  readonly maxLagMs: number;
}

export interface FeedStateMachineConfig {
  readonly providerId: ProviderId;
  readonly universeId: UniverseId;
  readonly symbol: string;
  readonly instrumentKind?: InstrumentKind;
  readonly defaultSizeUnit?: SizeUnit;
  readonly defaultTickSize?: number;
  readonly createdAtUtcMs?: number;
}

export type FeedEventRejectionReason =
  | 'CROSS_PROVIDER_CONTAMINATION'
  | 'SYMBOL_MISMATCH'
  | 'INVALID_TIMESTAMP';

export interface FeedTransitionEvent {
  readonly key: string;
  readonly providerId: ProviderId;
  readonly symbol: string;
  readonly fromState: FeedState;
  readonly toState: FeedState;
  readonly atUtcMs: number;
  readonly reasonCodes: readonly ReasonCode[];
  readonly accumulatorsReset: boolean;
}

export interface FeedEventStepResult {
  readonly state: FeedTransitionState;
  readonly accepted: boolean;
  readonly rejectionReason: FeedEventRejectionReason | null;
  readonly transition: FeedTransitionEvent | null;
}

export interface MetricGateInput {
  readonly metricId: MicrostructureMetricId;
  readonly feedState: FeedState;
  readonly providerId: ProviderId;
  readonly sizeUnit: SizeUnit;
  readonly depthCoverage: number;
  readonly evaluatedAtUtcMs?: number;
  readonly bookLockedOrCrossed?: boolean;
  readonly feedReasonCodes?: readonly ReasonCode[];
  readonly unclassifiedVolumeShare?: number;
  readonly maxUnclassifiedVolumeShare?: number;
}

export interface FeedMetricGateOptions {
  readonly sizeUnitOverride?: SizeUnit;
  readonly maxUnclassifiedVolumeShare?: number;
}

export function getMetricGovernance(metricId: MicrostructureMetricId): MetricGovernanceSpec {
  return METRIC_GOVERNANCE_MAP[metricId];
}

export function resolveDefaultInstrumentKind(universeId: UniverseId): InstrumentKind {
  if (universeId === 'BYMA_OPTIONS' || universeId === 'GGAL_SPECIALIST') {
    return 'OPTION';
  }
  return 'EQUITY';
}

export function resolveDefaultSizeUnit(
  providerId: ProviderId,
  instrumentKind: InstrumentKind,
): SizeUnit {
  if (providerId === 'PRIMARY_XOMS_WS') {
    return instrumentKind === 'OPTION' ? 'OPTION_CONTRACTS_100' : 'SHARES';
  }
  return 'UNVERIFIED';
}

export function getWarmupPolicy(providerId: ProviderId, universeId: UniverseId): WarmupPolicy {
  const isUsStream = universeId === 'US_FULL' || universeId === 'ADR_DUAL';
  const minWarmupMs = isUsStream ? 30_000 : 60_000;
  const minValidUpdates = isUsStream ? 20 : 5;

  let maxLagMs: number;
  if (providerId === 'TRADIER_WS') {
    maxLagMs = 1_500;
  } else if (providerId === 'PRIMARY_XOMS_WS') {
    maxLagMs = 2_500;
  } else {
    maxLagMs = Number.NaN;
  }

  return {
    minWarmupMs,
    minValidUpdates,
    maxLagMs,
  };
}

/**
 * TTL máximo de frescura intradiaria (ms) por proveedor, universo y tipo de instrumento:
 *  - `DATA912_REST`: 25_000 ms (siempre degradado con `POLLING_OR_DELAYED_SOURCE`)
 *  - `IAMC_EOD`: `NaN` (fuente EOD sin historial intradiario)
 *  - `US_FULL`: 5_000 ms
 *  - `ADR_DUAL`: 15_000 ms
 *  - `BYMA_LITE` / `GGAL_SPECIALIST` acciones: 30_000 ms
 *  - `BYMA_OPTIONS` / `GGAL_SPECIALIST` opciones: 60_000 ms
 */
export function getFeedTtlMs(
  providerId: ProviderId,
  universeId: UniverseId,
  instrumentKind?: InstrumentKind,
): number {
  if (providerId === 'DATA912_REST') {
    return 25_000;
  }
  if (providerId === 'IAMC_EOD') {
    return Number.NaN;
  }
  if (universeId === 'US_FULL') {
    return 5_000;
  }
  if (universeId === 'ADR_DUAL') {
    return 15_000;
  }
  if (universeId === 'BYMA_LITE') {
    return 30_000;
  }
  if (universeId === 'BYMA_OPTIONS') {
    return 60_000;
  }
  // GGAL_SPECIALIST
  const resolvedKind = instrumentKind ?? resolveDefaultInstrumentKind(universeId);
  return resolvedKind === 'EQUITY' ? 30_000 : 60_000;
}

function dedupeReasonCodes(codes: readonly ReasonCode[]): readonly ReasonCode[] {
  const unique: ReasonCode[] = [];
  for (const code of codes) {
    if (!unique.includes(code)) {
      unique.push(code);
    }
  }
  return unique;
}

function isPollingOrDelayedProvider(providerId: ProviderId): boolean {
  return providerId === 'DATA912_REST' || providerId === 'IAMC_EOD';
}

interface ParsedEnvelopeBook {
  readonly hasBookData: boolean;
  readonly isValidBook: boolean;
  readonly isLockedOrCrossed: boolean;
  readonly l1: L1Quote | null;
  readonly bids: readonly PriceLevel[];
  readonly asks: readonly PriceLevel[];
  readonly depthCoverage: number;
}

function extractValidLevels(
  levels: readonly PriceLevel[] | undefined,
  descending: boolean,
): readonly PriceLevel[] {
  if (levels === undefined || levels.length === 0) {
    return [];
  }
  const valid: PriceLevel[] = [];
  for (const level of levels) {
    if (
      Number.isFinite(level.price) &&
      Number.isFinite(level.size) &&
      level.price > 0 &&
      level.size > 0
    ) {
      valid.push({ price: level.price, size: level.size });
    }
  }
  return valid.sort((a, b) => (descending ? b.price - a.price : a.price - b.price)).slice(0, DEFAULT_MAX_BOOK_LEVELS);
}

function parseEnvelopeBook(envelope: MarketDataEventEnvelope, tick: number): ParsedEnvelopeBook {
  const hasArrays = envelope.bids !== undefined || envelope.asks !== undefined;
  const hasL1Fields =
    envelope.bestBid !== undefined ||
    envelope.bestAsk !== undefined ||
    envelope.bestBidSize !== undefined ||
    envelope.bestAskSize !== undefined;

  if (!hasArrays && !hasL1Fields) {
    return {
      hasBookData: false,
      isValidBook: false,
      isLockedOrCrossed: false,
      l1: null,
      bids: [],
      asks: [],
      depthCoverage: 0,
    };
  }

  if (hasArrays) {
    const bids = extractValidLevels(envelope.bids, true);
    const asks = extractValidLevels(envelope.asks, false);
    const topBid = bids[0];
    const topAsk = asks[0];
    if (topBid === undefined || topAsk === undefined) {
      return {
        hasBookData: true,
        isValidBook: false,
        isLockedOrCrossed: false,
        l1: null,
        bids,
        asks,
        depthCoverage: Math.min(bids.length, asks.length),
      };
    }
    const isLockedOrCrossed = safePriceCmp(topBid.price, topAsk.price, tick) >= 0;
    const l1: L1Quote = {
      bidPrice: topBid.price,
      bidSize: topBid.size,
      askPrice: topAsk.price,
      askSize: topAsk.size,
    };
    return {
      hasBookData: true,
      isValidBook: !isLockedOrCrossed,
      isLockedOrCrossed,
      l1,
      bids,
      asks,
      depthCoverage: Math.min(bids.length, asks.length),
    };
  }

  const bidPrice = envelope.bestBid ?? Number.NaN;
  const askPrice = envelope.bestAsk ?? Number.NaN;
  const bidSize = envelope.bestBidSize ?? Number.NaN;
  const askSize = envelope.bestAskSize ?? Number.NaN;

  const finitePositive =
    Number.isFinite(bidPrice) &&
    Number.isFinite(askPrice) &&
    Number.isFinite(bidSize) &&
    Number.isFinite(askSize) &&
    bidPrice > 0 &&
    askPrice > 0 &&
    bidSize > 0 &&
    askSize > 0;

  if (!finitePositive) {
    const pricesPositive =
      Number.isFinite(bidPrice) &&
      Number.isFinite(askPrice) &&
      bidPrice > 0 &&
      askPrice > 0;
    return {
      hasBookData: true,
      isValidBook: false,
      isLockedOrCrossed: pricesPositive && safePriceCmp(bidPrice, askPrice, tick) >= 0,
      l1: null,
      bids: [],
      asks: [],
      depthCoverage: 0,
    };
  }

  const isLockedOrCrossed = safePriceCmp(bidPrice, askPrice, tick) >= 0;
  const l1: L1Quote = { bidPrice, bidSize, askPrice, askSize };
  const bids: readonly PriceLevel[] = [{ price: bidPrice, size: bidSize }];
  const asks: readonly PriceLevel[] = [{ price: askPrice, size: askSize }];

  return {
    hasBookData: true,
    isValidBook: !isLockedOrCrossed,
    isLockedOrCrossed,
    l1,
    bids,
    asks,
    depthCoverage: isLockedOrCrossed ? 0 : 1,
  };
}

function buildTransitionEvent(
  state: FeedTransitionState,
  toState: FeedState,
  atUtcMs: number,
  reasonCodes: readonly ReasonCode[],
  accumulatorsReset: boolean,
): FeedTransitionEvent | null {
  if (state.state === toState) {
    return null;
  }
  return {
    key: state.key,
    providerId: state.providerId,
    symbol: state.symbol,
    fromState: state.state,
    toState,
    atUtcMs,
    reasonCodes,
    accumulatorsReset,
  };
}

/**
 * Crea el estado inicial (`CONNECTING`) para una clave aislada `(providerId, symbol)`.
 */
export function createFeedState(config: FeedStateMachineConfig): FeedTransitionState {
  const instrumentKind = config.instrumentKind ?? resolveDefaultInstrumentKind(config.universeId);
  const sizeUnit =
    config.defaultSizeUnit ?? resolveDefaultSizeUnit(config.providerId, instrumentKind);
  const defaultTickSize =
    config.defaultTickSize !== undefined &&
    Number.isFinite(config.defaultTickSize) &&
    config.defaultTickSize > 0
      ? config.defaultTickSize
      : DEFAULT_PRICE_TICK;
  const isDelayed = isPollingOrDelayedProvider(config.providerId);
  const initialReasons: ReasonCode[] = ['FEED_NOT_HEALTHY'];
  if (config.providerId === 'DATA912_REST') {
    initialReasons.push('POLLING_OR_DELAYED_SOURCE');
  } else if (config.providerId === 'IAMC_EOD') {
    initialReasons.push('NO_INTRADAY_HISTORY', 'POLLING_OR_DELAYED_SOURCE');
  }

  return {
    key: `${config.providerId}:${config.symbol}`,
    providerId: config.providerId,
    universeId: config.universeId,
    symbol: config.symbol,
    instrumentKind,
    defaultTickSize,
    state: 'CONNECTING',
    previousState: null,
    reasonCodes: dedupeReasonCodes(initialReasons),
    accumulatorsReset: true,
    lastTransitionUtcMs: config.createdAtUtcMs ?? Number.NaN,
    warmupStartedUtcMs: Number.NaN,
    validUpdateCount: 0,
    lastEventTimeUtcMs: Number.NaN,
    lastReceiveTimeUtcMs: Number.NaN,
    lastValidUpdateReceiveUtcMs: Number.NaN,
    lastObservedLagMs: Number.NaN,
    lastProviderSeq: Number.NaN,
    lockedOrCrossedSinceUtcMs: Number.NaN,
    depthCoverage: 0,
    sizeUnit,
    sessionPhase: 'CLOSED',
    isDelayedOrCached: isDelayed,
    rejectedCrossProviderCount: 0,
    prevBook: null,
    lastOfiStep: Number.NaN,
    cumOfi: Number.NaN,
    lastMlofi: Number.NaN,
    cvdState: createPurgedCvdState(),
  };
}

function purgeToDegraded(
  state: FeedTransitionState,
  nowUtcMs: number,
  reasonCodes: readonly ReasonCode[],
  updates: Partial<FeedTransitionState>,
): FeedTransitionState {
  const deduped = dedupeReasonCodes(reasonCodes);
  const changed = state.state !== 'DEGRADED';
  return {
    ...state,
    ...updates,
    state: 'DEGRADED',
    previousState: changed ? state.state : state.previousState,
    reasonCodes: deduped,
    accumulatorsReset: true,
    lastTransitionUtcMs: changed ? nowUtcMs : state.lastTransitionUtcMs,
    prevBook: null,
    lastOfiStep: Number.NaN,
    cumOfi: Number.NaN,
    lastMlofi: Number.NaN,
    cvdState: createPurgedCvdState(),
  };
}

/**
 * Procesa un evento de mercado de manera pura sobre el estado del feed `(providerId, symbol)`.
 * Rechaza explícitamente eventos de otro proveedor sin mutar ni contaminar el estado.
 */
export function ingestFeedEvent(
  state: FeedTransitionState,
  envelope: MarketDataEventEnvelope,
  nowUtcMs?: number,
): FeedEventStepResult {
  // 1. Aislamiento estricto por proveedor
  if (envelope.providerId !== state.providerId) {
    return {
      state: {
        ...state,
        rejectedCrossProviderCount: state.rejectedCrossProviderCount + 1,
      },
      accepted: false,
      rejectionReason: 'CROSS_PROVIDER_CONTAMINATION',
      transition: null,
    };
  }

  // 2. Aislamiento por símbolo
  if (envelope.symbol !== state.symbol) {
    return {
      state,
      accepted: false,
      rejectionReason: 'SYMBOL_MISMATCH',
      transition: null,
    };
  }

  const effectiveNowUtcMs = nowUtcMs ?? envelope.receiveTimeUtcMs;
  if (
    !Number.isFinite(envelope.eventTimeUtcMs) ||
    !Number.isFinite(envelope.receiveTimeUtcMs) ||
    !Number.isFinite(effectiveNowUtcMs)
  ) {
    return {
      state,
      accepted: false,
      rejectionReason: 'INVALID_TIMESTAMP',
      transition: null,
    };
  }

  // 3. Si está DISCONNECTED, requiere `beginFeedRecovery` explícito antes de aceptar flujo
  if (state.state === 'DISCONNECTED') {
    return {
      state: {
        ...state,
        accumulatorsReset: false,
        reasonCodes: dedupeReasonCodes(['FEED_NOT_HEALTHY']),
        prevBook: null,
        lastOfiStep: Number.NaN,
        cumOfi: Number.NaN,
        lastMlofi: Number.NaN,
        cvdState: createPurgedCvdState(),
      },
      accepted: false,
      rejectionReason: null,
      transition: null,
    };
  }

  const tick =
    envelope.tickSize !== undefined && Number.isFinite(envelope.tickSize) && envelope.tickSize > 0
      ? envelope.tickSize
      : state.defaultTickSize;
  const sizeUnit = envelope.sizeUnit ?? state.sizeUnit;
  const isDelayed =
    isPollingOrDelayedProvider(state.providerId) || envelope.isDelayedOrCached === true;
  const lagMs = envelope.receiveTimeUtcMs - envelope.eventTimeUtcMs;
  const parsedBook = parseEnvelopeBook(envelope, tick);
  const nextDepthCoverage = parsedBook.hasBookData
    ? parsedBook.depthCoverage
    : state.depthCoverage;

  // Detección de brecha de secuencia o evento fuera de orden
  const hasPrevSeq = Number.isFinite(state.lastProviderSeq);
  const seqProvided =
    envelope.providerSeq !== undefined && Number.isFinite(envelope.providerSeq);
  const isSequenceViolation =
    seqProvided && hasPrevSeq && envelope.providerSeq !== state.lastProviderSeq + 1;
  const isOutOfOrderEvent =
    Number.isFinite(state.lastEventTimeUtcMs) &&
    envelope.eventTimeUtcMs < state.lastEventTimeUtcMs;

  const nextProviderSeq = seqProvided
    ? (envelope.providerSeq ?? state.lastProviderSeq)
    : state.lastProviderSeq;

  // Caso especial: fuentes polling/delayed (DATA912_REST / IAMC_EOD) o flag isDelayedOrCached
  if (isDelayed) {
    const delayedReasons: ReasonCode[] = ['POLLING_OR_DELAYED_SOURCE'];
    if (state.providerId === 'IAMC_EOD') {
      delayedReasons.push('NO_INTRADAY_HISTORY');
    }
    if (isSequenceViolation || isOutOfOrderEvent) {
      delayedReasons.push('SEQUENCE_GAP_OR_OUT_OF_ORDER');
    }
    if (parsedBook.isLockedOrCrossed) {
      delayedReasons.push('LOCKED_OR_CROSSED_BOOK');
    }

    const validPollingQuote =
      parsedBook.hasBookData &&
      parsedBook.isValidBook &&
      !isSequenceViolation &&
      !isOutOfOrderEvent;

    const nextState = purgeToDegraded(state, effectiveNowUtcMs, delayedReasons, {
      lastEventTimeUtcMs: isOutOfOrderEvent ? state.lastEventTimeUtcMs : envelope.eventTimeUtcMs,
      lastReceiveTimeUtcMs: envelope.receiveTimeUtcMs,
      lastValidUpdateReceiveUtcMs: validPollingQuote
        ? envelope.receiveTimeUtcMs
        : state.lastValidUpdateReceiveUtcMs,
      lastObservedLagMs: lagMs,
      lastProviderSeq: nextProviderSeq,
      depthCoverage: nextDepthCoverage,
      sizeUnit,
      sessionPhase: envelope.sessionPhase,
      isDelayedOrCached: true,
    });

    return {
      state: nextState,
      accepted: true,
      rejectionReason: null,
      transition: buildTransitionEvent(
        state,
        'DEGRADED',
        effectiveNowUtcMs,
        nextState.reasonCodes,
        true,
      ),
    };
  }

  // 4. CONNECTING / RECOVERING -> WARMUP al primer quote/snapshot válido
  if (state.state === 'CONNECTING' || state.state === 'RECOVERING') {
    const isQuoteOrSnapshot =
      envelope.eventType === 'QUOTE' || envelope.eventType === 'BOOK_SNAPSHOT';
    const hasRequiredL2 =
      state.providerId !== 'PRIMARY_XOMS_WS' ||
      (envelope.eventType !== 'BOOK_SNAPSHOT' &&
        envelope.bids === undefined &&
        envelope.asks === undefined) ||
      parsedBook.depthCoverage >= BYMA_L2_MIN_DEPTH_LEVELS;

    if (isQuoteOrSnapshot && parsedBook.isValidBook && parsedBook.l1 !== null && hasRequiredL2) {
      const initialBook: PrevBookSnapshot = {
        l1: parsedBook.l1,
        bids: parsedBook.bids,
        asks: parsedBook.asks,
        eventTimeUtcMs: envelope.eventTimeUtcMs,
        receiveTimeUtcMs: envelope.receiveTimeUtcMs,
      };
      const warmupReasons: readonly ReasonCode[] = ['WARMUP_INCOMPLETE'];
      const nextState: FeedTransitionState = {
        ...state,
        state: 'WARMUP',
        previousState: state.state,
        reasonCodes: warmupReasons,
        accumulatorsReset: true,
        lastTransitionUtcMs: effectiveNowUtcMs,
        warmupStartedUtcMs: envelope.receiveTimeUtcMs,
        validUpdateCount: 1,
        lastEventTimeUtcMs: envelope.eventTimeUtcMs,
        lastReceiveTimeUtcMs: envelope.receiveTimeUtcMs,
        lastValidUpdateReceiveUtcMs: envelope.receiveTimeUtcMs,
        lastObservedLagMs: lagMs,
        lastProviderSeq: nextProviderSeq,
        lockedOrCrossedSinceUtcMs: Number.NaN,
        depthCoverage: nextDepthCoverage,
        sizeUnit,
        sessionPhase: envelope.sessionPhase,
        isDelayedOrCached: false,
        prevBook: initialBook,
        lastOfiStep: Number.NaN,
        cumOfi: Number.NaN,
        lastMlofi: Number.NaN,
        cvdState: createPurgedCvdState(),
      };
      return {
        state: nextState,
        accepted: true,
        rejectionReason: null,
        transition: buildTransitionEvent(
          state,
          'WARMUP',
          effectiveNowUtcMs,
          warmupReasons,
          true,
        ),
      };
    }

    // Sigue en CONNECTING / RECOVERING si el primer evento no es un quote/snapshot válido
    const waitReasons: ReasonCode[] = ['FEED_NOT_HEALTHY'];
    if (parsedBook.isLockedOrCrossed) {
      waitReasons.push('LOCKED_OR_CROSSED_BOOK');
    }
    if (!hasRequiredL2) {
      waitReasons.push('INSUFFICIENT_DEPTH_COVERAGE');
    }
    return {
      state: {
        ...state,
        reasonCodes: dedupeReasonCodes(waitReasons),
        accumulatorsReset: false,
        lastReceiveTimeUtcMs: envelope.receiveTimeUtcMs,
        lastObservedLagMs: lagMs,
        depthCoverage: nextDepthCoverage,
        sizeUnit,
        sessionPhase: envelope.sessionPhase,
      },
      accepted: true,
      rejectionReason: null,
      transition: null,
    };
  }

  // 5. WARMUP -> HEALTHY (requiere simultáneamente los 5 criterios)
  if (state.state === 'WARMUP') {
    if (isSequenceViolation || isOutOfOrderEvent) {
      // Reinicia ventana de calentamiento y purga acumuladores
      const resetReasons: readonly ReasonCode[] = [
        'SEQUENCE_GAP_OR_OUT_OF_ORDER',
        'WARMUP_INCOMPLETE',
      ];
      return {
        state: {
          ...state,
          reasonCodes: resetReasons,
          accumulatorsReset: true,
          warmupStartedUtcMs: Number.NaN,
          validUpdateCount: 0,
          lastEventTimeUtcMs: envelope.eventTimeUtcMs,
          lastReceiveTimeUtcMs: envelope.receiveTimeUtcMs,
          lastObservedLagMs: lagMs,
          lastProviderSeq: nextProviderSeq,
          lockedOrCrossedSinceUtcMs: Number.NaN,
          depthCoverage: nextDepthCoverage,
          sizeUnit,
          sessionPhase: envelope.sessionPhase,
          prevBook: null,
          lastOfiStep: Number.NaN,
          cumOfi: Number.NaN,
          lastMlofi: Number.NaN,
          cvdState: createPurgedCvdState(),
        },
        accepted: true,
        rejectionReason: null,
        transition: null,
      };
    }

    const isQuoteOrSnapshot =
      envelope.eventType === 'QUOTE' || envelope.eventType === 'BOOK_SNAPSHOT';
    const hasRequiredL2 =
      state.providerId !== 'PRIMARY_XOMS_WS' ||
      (envelope.eventType !== 'BOOK_SNAPSHOT' &&
        envelope.bids === undefined &&
        envelope.asks === undefined) ||
      parsedBook.depthCoverage >= BYMA_L2_MIN_DEPTH_LEVELS;

    const isValidWarmupUpdate = isQuoteOrSnapshot && parsedBook.isValidBook && hasRequiredL2;

    const warmupStartedUtcMs = Number.isFinite(state.warmupStartedUtcMs)
      ? state.warmupStartedUtcMs
      : isValidWarmupUpdate
        ? envelope.receiveTimeUtcMs
        : Number.NaN;
    const nextValidUpdateCount = isValidWarmupUpdate
      ? state.validUpdateCount + 1
      : state.validUpdateCount;

    const policy = getWarmupPolicy(state.providerId, state.universeId);
    const warmupElapsedMs = Number.isFinite(warmupStartedUtcMs)
      ? envelope.receiveTimeUtcMs - warmupStartedUtcMs
      : 0;
    const lagBounded =
      Number.isFinite(lagMs) &&
      Number.isFinite(policy.maxLagMs) &&
      lagMs >= 0 &&
      lagMs <= policy.maxLagMs;

    const nextBookSnapshot: PrevBookSnapshot | null =
      isValidWarmupUpdate && parsedBook.l1 !== null
        ? {
            l1: parsedBook.l1,
            bids: parsedBook.bids,
            asks: parsedBook.asks,
            eventTimeUtcMs: envelope.eventTimeUtcMs,
            receiveTimeUtcMs: envelope.receiveTimeUtcMs,
          }
        : state.prevBook;

    const canPromoteToHealthy =
      isValidWarmupUpdate &&
      envelope.sessionPhase === 'CONTINUOUS' &&
      warmupElapsedMs >= policy.minWarmupMs &&
      nextValidUpdateCount >= policy.minValidUpdates &&
      lagBounded;

    if (canPromoteToHealthy) {
      const okReasons: readonly ReasonCode[] = ['OK'];
      const nextState: FeedTransitionState = {
        ...state,
        state: 'HEALTHY',
        previousState: 'WARMUP',
        reasonCodes: okReasons,
        accumulatorsReset: false,
        lastTransitionUtcMs: effectiveNowUtcMs,
        warmupStartedUtcMs,
        validUpdateCount: nextValidUpdateCount,
        lastEventTimeUtcMs: envelope.eventTimeUtcMs,
        lastReceiveTimeUtcMs: envelope.receiveTimeUtcMs,
        lastValidUpdateReceiveUtcMs: envelope.receiveTimeUtcMs,
        lastObservedLagMs: lagMs,
        lastProviderSeq: nextProviderSeq,
        lockedOrCrossedSinceUtcMs: Number.NaN,
        depthCoverage: nextDepthCoverage,
        sizeUnit,
        sessionPhase: envelope.sessionPhase,
        isDelayedOrCached: false,
        prevBook: nextBookSnapshot,
        lastOfiStep: Number.NaN,
        cumOfi: 0,
        lastMlofi: Number.NaN,
        cvdState: createEmptyCvdState(),
      };
      return {
        state: nextState,
        accepted: true,
        rejectionReason: null,
        transition: buildTransitionEvent(state, 'HEALTHY', effectiveNowUtcMs, okReasons, false),
      };
    }

    const pendingReasons: ReasonCode[] = ['WARMUP_INCOMPLETE'];
    if (parsedBook.isLockedOrCrossed) {
      pendingReasons.push('LOCKED_OR_CROSSED_BOOK');
    }
    if (!hasRequiredL2) {
      pendingReasons.push('INSUFFICIENT_DEPTH_COVERAGE');
    }

    return {
      state: {
        ...state,
        reasonCodes: dedupeReasonCodes(pendingReasons),
        accumulatorsReset: false,
        warmupStartedUtcMs,
        validUpdateCount: nextValidUpdateCount,
        lastEventTimeUtcMs: envelope.eventTimeUtcMs,
        lastReceiveTimeUtcMs: envelope.receiveTimeUtcMs,
        lastValidUpdateReceiveUtcMs: isValidWarmupUpdate
          ? envelope.receiveTimeUtcMs
          : state.lastValidUpdateReceiveUtcMs,
        lastObservedLagMs: lagMs,
        lastProviderSeq: nextProviderSeq,
        lockedOrCrossedSinceUtcMs: parsedBook.isLockedOrCrossed
          ? Number.isFinite(state.lockedOrCrossedSinceUtcMs)
            ? state.lockedOrCrossedSinceUtcMs
            : envelope.receiveTimeUtcMs
          : Number.NaN,
        depthCoverage: nextDepthCoverage,
        sizeUnit,
        sessionPhase: envelope.sessionPhase,
        prevBook: nextBookSnapshot,
        lastOfiStep: Number.NaN,
        cumOfi: Number.NaN,
        lastMlofi: Number.NaN,
        cvdState: createPurgedCvdState(),
      },
      accepted: true,
      rejectionReason: null,
      transition: null,
    };
  }

  // 6. HEALTHY: evalúa degradaciones obligatorias o acumula métricas secuenciales
  if (state.state === 'HEALTHY') {
    const degradeReasons: ReasonCode[] = [];
    if (isSequenceViolation || isOutOfOrderEvent) {
      degradeReasons.push('SEQUENCE_GAP_OR_OUT_OF_ORDER');
    }
    if (envelope.sessionPhase !== 'CONTINUOUS') {
      degradeReasons.push('FEED_NOT_HEALTHY');
    }

    const isPrimaryL2Shallow =
      state.providerId === 'PRIMARY_XOMS_WS' &&
      (envelope.eventType === 'BOOK_SNAPSHOT' ||
        envelope.bids !== undefined ||
        envelope.asks !== undefined) &&
      parsedBook.depthCoverage < BYMA_L2_MIN_DEPTH_LEVELS;
    if (isPrimaryL2Shallow) {
      degradeReasons.push('INSUFFICIENT_DEPTH_COVERAGE');
    }

    let nextLockedSince = state.lockedOrCrossedSinceUtcMs;
    if (parsedBook.hasBookData) {
      if (parsedBook.isLockedOrCrossed) {
        nextLockedSince = Number.isFinite(state.lockedOrCrossedSinceUtcMs)
          ? state.lockedOrCrossedSinceUtcMs
          : envelope.receiveTimeUtcMs;
        if (envelope.receiveTimeUtcMs - nextLockedSince > LOCKED_OR_CROSSED_PERSISTENCE_LIMIT_MS) {
          degradeReasons.push('LOCKED_OR_CROSSED_BOOK');
        }
      } else if (parsedBook.isValidBook) {
        nextLockedSince = Number.NaN;
      }
    } else if (
      Number.isFinite(state.lockedOrCrossedSinceUtcMs) &&
      envelope.receiveTimeUtcMs - state.lockedOrCrossedSinceUtcMs >
        LOCKED_OR_CROSSED_PERSISTENCE_LIMIT_MS
    ) {
      degradeReasons.push('LOCKED_OR_CROSSED_BOOK');
    }

    if (degradeReasons.length > 0) {
      const nextState = purgeToDegraded(state, effectiveNowUtcMs, degradeReasons, {
        lastEventTimeUtcMs: isOutOfOrderEvent ? state.lastEventTimeUtcMs : envelope.eventTimeUtcMs,
        lastReceiveTimeUtcMs: envelope.receiveTimeUtcMs,
        lastObservedLagMs: lagMs,
        lastProviderSeq: nextProviderSeq,
        lockedOrCrossedSinceUtcMs: nextLockedSince,
        depthCoverage: nextDepthCoverage,
        sizeUnit,
        sessionPhase: envelope.sessionPhase,
      });
      return {
        state: nextState,
        accepted: true,
        rejectionReason: null,
        transition: buildTransitionEvent(
          state,
          'DEGRADED',
          effectiveNowUtcMs,
          nextState.reasonCodes,
          true,
        ),
      };
    }

    // Sigue en HEALTHY: actualiza libro, OFI, MLOFI y CVD según tipo de evento
    if (parsedBook.hasBookData && parsedBook.isLockedOrCrossed) {
      // Libro bloqueado/cruzado transitorio (<= 2_000 ms): paso devuelve NaN sin acumular sobre NaN
      return {
        state: {
          ...state,
          reasonCodes: ['LOCKED_OR_CROSSED_BOOK'],
          accumulatorsReset: false,
          lastEventTimeUtcMs: envelope.eventTimeUtcMs,
          lastReceiveTimeUtcMs: envelope.receiveTimeUtcMs,
          lastObservedLagMs: lagMs,
          lastProviderSeq: nextProviderSeq,
          lockedOrCrossedSinceUtcMs: nextLockedSince,
          depthCoverage: nextDepthCoverage,
          sizeUnit,
          sessionPhase: envelope.sessionPhase,
          lastOfiStep: Number.NaN,
          lastMlofi: Number.NaN,
        },
        accepted: true,
        rejectionReason: null,
        transition: null,
      };
    }

    let nextPrevBook = state.prevBook;
    let nextOfiStep = state.lastOfiStep;
    let nextCumOfi = state.cumOfi;
    let nextMlofi = state.lastMlofi;
    let nextCvdState = state.cvdState;
    let nextValidReceiveMs = state.lastValidUpdateReceiveUtcMs;

    if (parsedBook.hasBookData && parsedBook.isValidBook && parsedBook.l1 !== null) {
      if (state.prevBook !== null) {
        nextOfiStep = computeL1OfiStep(state.prevBook.l1, parsedBook.l1, true, tick);
        if (Number.isFinite(nextOfiStep) && Number.isFinite(state.cumOfi)) {
          nextCumOfi = state.cumOfi + nextOfiStep;
        }
        if (
          state.providerId === 'PRIMARY_XOMS_WS' &&
          state.prevBook.bids.length > 0 &&
          state.prevBook.asks.length > 0 &&
          parsedBook.bids.length > 0 &&
          parsedBook.asks.length > 0
        ) {
          nextMlofi = computePriceAlignedMlofi(
            state.prevBook.bids,
            state.prevBook.asks,
            parsedBook.bids,
            parsedBook.asks,
            true,
            tick,
          );
        }
      }
      nextPrevBook = {
        l1: parsedBook.l1,
        bids: parsedBook.bids,
        asks: parsedBook.asks,
        eventTimeUtcMs: envelope.eventTimeUtcMs,
        receiveTimeUtcMs: envelope.receiveTimeUtcMs,
      };
      nextValidReceiveMs = envelope.receiveTimeUtcMs;
    }

    if (
      envelope.eventType === 'TRADE' &&
      envelope.tradePrice !== undefined &&
      envelope.tradeSize !== undefined
    ) {
      const refBid = parsedBook.l1?.bidPrice ?? state.prevBook?.l1.bidPrice ?? Number.NaN;
      const refAsk = parsedBook.l1?.askPrice ?? state.prevBook?.l1.askPrice ?? Number.NaN;
      const isCurrentlyLocked = Number.isFinite(nextLockedSince);
      nextCvdState = updateCvdState(state.cvdState, {
        tradePrice: envelope.tradePrice,
        tradeSize: envelope.tradeSize,
        bidPrice: refBid,
        askPrice: refAsk,
        prevTradePrice: state.cvdState.prevTradePrice,
        quoteHealthy: !isCurrentlyLocked,
        isCancelOrCorrection: envelope.isCancelOrCorrection === true,
        tick,
      });
      nextValidReceiveMs = envelope.receiveTimeUtcMs;
    }

    return {
      state: {
        ...state,
        reasonCodes: ['OK'],
        accumulatorsReset: false,
        validUpdateCount: state.validUpdateCount + 1,
        lastEventTimeUtcMs: envelope.eventTimeUtcMs,
        lastReceiveTimeUtcMs: envelope.receiveTimeUtcMs,
        lastValidUpdateReceiveUtcMs: nextValidReceiveMs,
        lastObservedLagMs: lagMs,
        lastProviderSeq: nextProviderSeq,
        lockedOrCrossedSinceUtcMs: nextLockedSince,
        depthCoverage: nextDepthCoverage,
        sizeUnit,
        sessionPhase: envelope.sessionPhase,
        prevBook: nextPrevBook,
        lastOfiStep: nextOfiStep,
        cumOfi: nextCumOfi,
        lastMlofi: nextMlofi,
        cvdState: nextCvdState,
      },
      accepted: true,
      rejectionReason: null,
      transition: null,
    };
  }

  // 7. DEGRADED / STALE: permanece sin resucitar silenciosamente (requiere recuperación + WARMUP)
  return {
    state: {
      ...state,
      accumulatorsReset: false,
      lastEventTimeUtcMs: isOutOfOrderEvent ? state.lastEventTimeUtcMs : envelope.eventTimeUtcMs,
      lastReceiveTimeUtcMs: envelope.receiveTimeUtcMs,
      lastObservedLagMs: lagMs,
      lastProviderSeq: nextProviderSeq,
      depthCoverage: nextDepthCoverage,
      sizeUnit,
      sessionPhase: envelope.sessionPhase,
      prevBook: null,
      lastOfiStep: Number.NaN,
      cumOfi: Number.NaN,
      lastMlofi: Number.NaN,
      cvdState: createPurgedCvdState(),
    },
    accepted: true,
    rejectionReason: null,
    transition: null,
  };
}

/**
 * Evalúa frescura intradiaria (TTL) y persistencia de libro bloqueado/cruzado en `nowUtcMs`.
 * Transiciona `HEALTHY / DEGRADED -> STALE` cuando el TTL del universo/proveedor se excede,
 * purgando acumuladores y forzando `NaN` / `ABSTAIN`.
 */
export function evaluateFreshness(
  state: FeedTransitionState,
  nowUtcMs: number,
): FeedTransitionState {
  if (!Number.isFinite(nowUtcMs)) {
    return state;
  }

  if (state.state !== 'HEALTHY' && state.state !== 'DEGRADED') {
    return {
      ...state,
      accumulatorsReset: false,
    };
  }

  const ttlMs = getFeedTtlMs(state.providerId, state.universeId, state.instrumentKind);
  const freshnessAnchor = Number.isFinite(state.lastValidUpdateReceiveUtcMs)
    ? state.lastValidUpdateReceiveUtcMs
    : state.lastReceiveTimeUtcMs;

  if (Number.isFinite(ttlMs) && Number.isFinite(freshnessAnchor)) {
    const ageMs = nowUtcMs - freshnessAnchor;
    if (ageMs > ttlMs) {
      const staleReasons: ReasonCode[] = ['STALE_TTL_EXCEEDED'];
      if (state.isDelayedOrCached || state.providerId === 'DATA912_REST') {
        staleReasons.push('POLLING_OR_DELAYED_SOURCE');
      }
      return {
        ...state,
        state: 'STALE',
        previousState: state.state,
        reasonCodes: dedupeReasonCodes(staleReasons),
        accumulatorsReset: true,
        lastTransitionUtcMs: nowUtcMs,
        prevBook: null,
        lastOfiStep: Number.NaN,
        cumOfi: Number.NaN,
        lastMlofi: Number.NaN,
        cvdState: createPurgedCvdState(),
      };
    }
  }

  // Persistencia de libro locked/crossed > 2_000 ms en HEALTHY -> DEGRADED
  if (
    state.state === 'HEALTHY' &&
    Number.isFinite(state.lockedOrCrossedSinceUtcMs) &&
    nowUtcMs - state.lockedOrCrossedSinceUtcMs > LOCKED_OR_CROSSED_PERSISTENCE_LIMIT_MS
  ) {
    return purgeToDegraded(state, nowUtcMs, ['LOCKED_OR_CROSSED_BOOK'], {});
  }

  return {
    ...state,
    accumulatorsReset: false,
  };
}

/**
 * Transiciona a `DISCONNECTED`, purga acumuladores secuenciales (`accumulatorsReset = true`)
 * y emite `FEED_NOT_HEALTHY`.
 */
export function markFeedDisconnected(
  state: FeedTransitionState,
  nowUtcMs: number,
  extraReasons: readonly ReasonCode[] = [],
): FeedTransitionState {
  const reasons = dedupeReasonCodes(['FEED_NOT_HEALTHY', ...extraReasons]);
  const changed = state.state !== 'DISCONNECTED';
  return {
    ...state,
    state: 'DISCONNECTED',
    previousState: changed ? state.state : state.previousState,
    reasonCodes: reasons,
    accumulatorsReset: true,
    lastTransitionUtcMs: Number.isFinite(nowUtcMs) ? nowUtcMs : state.lastTransitionUtcMs,
    warmupStartedUtcMs: Number.NaN,
    validUpdateCount: 0,
    lastProviderSeq: Number.NaN,
    lockedOrCrossedSinceUtcMs: Number.NaN,
    prevBook: null,
    lastOfiStep: Number.NaN,
    cumOfi: Number.NaN,
    lastMlofi: Number.NaN,
    cvdState: createPurgedCvdState(),
  };
}

/**
 * Inicia recuperación (`DISCONNECTED / DEGRADED / STALE -> RECOVERING`), purga acumuladores
 * secuenciales (`accumulatorsReset = true`), emite `FEED_NOT_HEALTHY` y exige un nuevo `WARMUP`.
 */
export function beginFeedRecovery(
  state: FeedTransitionState,
  nowUtcMs: number,
): FeedTransitionState {
  const reasons: readonly ReasonCode[] = ['FEED_NOT_HEALTHY'];
  const changed = state.state !== 'RECOVERING';
  return {
    ...state,
    state: 'RECOVERING',
    previousState: changed ? state.state : state.previousState,
    reasonCodes: reasons,
    accumulatorsReset: true,
    lastTransitionUtcMs: Number.isFinite(nowUtcMs) ? nowUtcMs : state.lastTransitionUtcMs,
    warmupStartedUtcMs: Number.NaN,
    validUpdateCount: 0,
    lastEventTimeUtcMs: Number.NaN,
    lastProviderSeq: Number.NaN,
    lockedOrCrossedSinceUtcMs: Number.NaN,
    prevBook: null,
    lastOfiStep: Number.NaN,
    cumOfi: Number.NaN,
    lastMlofi: Number.NaN,
    cvdState: createPurgedCvdState(),
  };
}

const DATA912_UNSUPPORTED_METRICS: ReadonlySet<MicrostructureMetricId> = new Set<MicrostructureMetricId>([
  'us_l1_ofi_tradier',
  'us_l1_wmid',
  'us_l1_leeready_cvd',
  'byma_l2_multilevel_ofi_xoms',
  'byma_l2_wobi_dist',
  'byma_l2_walk_the_book_cost',
]);

const US_L1_METRICS: ReadonlySet<MicrostructureMetricId> = new Set<MicrostructureMetricId>([
  'us_l1_ofi_tradier',
  'us_l1_wmid',
  'us_l1_leeready_cvd',
]);

const BYMA_L2_METRICS: ReadonlySet<MicrostructureMetricId> = new Set<MicrostructureMetricId>([
  'byma_l2_multilevel_ofi_xoms',
  'byma_l2_wobi_dist',
  'byma_l2_walk_the_book_cost',
]);

function makeValidity(
  input: MetricGateInput,
  status: MetricStatus,
  reasonCodes: readonly ReasonCode[],
): MicrostructureMetricValidity {
  const governance = getMetricGovernance(input.metricId);
  return {
    metricId: input.metricId,
    status,
    reasonCodes: dedupeReasonCodes(reasonCodes),
    regimeTag: governance.regimeTag,
    governanceLevel: governance.governanceLevel,
    executionAuthorized: governance.executionAuthorized,
    isPreTradeControl: governance.isPreTradeControl,
    providerId: input.providerId,
    feedState: input.feedState,
    sizeUnit: input.sizeUnit,
    depthCoverage: input.depthCoverage,
    evaluatedAtUtcMs: input.evaluatedAtUtcMs ?? Number.NaN,
  };
}

/**
 * Evaluador puro de matriz de autorización por `(metricId, feedState, providerId, sizeUnit, depthCoverage)`.
 */
export function evaluateMetricGate(input: MetricGateInput): MicrostructureMetricValidity {
  const { metricId, feedState, providerId, sizeUnit, depthCoverage } = input;
  const maxUnclassShare =
    input.maxUnclassifiedVolumeShare ?? DEFAULT_MAX_UNCLASSIFIED_VOLUME_SHARE;

  // 1. Capacidades estructurales por proveedor
  if (providerId === 'IAMC_EOD') {
    if (metricId === 'feed_health_state') {
      return makeValidity(input, 'DEGRADED', ['NO_INTRADAY_HISTORY', 'POLLING_OR_DELAYED_SOURCE']);
    }
    return makeValidity(input, 'DISABLED_UNSUPPORTED', [
      'NO_INTRADAY_HISTORY',
      'POLLING_OR_DELAYED_SOURCE',
    ]);
  }

  if (providerId === 'DATA912_REST') {
    if (DATA912_UNSUPPORTED_METRICS.has(metricId)) {
      return makeValidity(input, 'DISABLED_UNSUPPORTED', ['POLLING_OR_DELAYED_SOURCE']);
    }
    if (feedState === 'STALE') {
      return makeValidity(input, 'ABSTAIN', ['STALE_TTL_EXCEEDED', 'POLLING_OR_DELAYED_SOURCE']);
    }
    if (feedState === 'CONNECTING' || feedState === 'DISCONNECTED' || feedState === 'RECOVERING') {
      return makeValidity(input, 'ABSTAIN', ['FEED_NOT_HEALTHY', 'POLLING_OR_DELAYED_SOURCE']);
    }
    if (metricId === 'bbo_spread_state' && input.bookLockedOrCrossed === true) {
      return makeValidity(input, 'INVALID', ['LOCKED_OR_CROSSED_BOOK', 'POLLING_OR_DELAYED_SOURCE']);
    }
    return makeValidity(input, 'DEGRADED', ['POLLING_OR_DELAYED_SOURCE']);
  }

  if (providerId === 'TRADIER_WS' && BYMA_L2_METRICS.has(metricId)) {
    return makeValidity(input, 'DISABLED_UNSUPPORTED', ['INSUFFICIENT_DEPTH_COVERAGE']);
  }

  if (providerId === 'PRIMARY_XOMS_WS' && US_L1_METRICS.has(metricId)) {
    return makeValidity(input, 'DISABLED_UNSUPPORTED', ['FEED_NOT_HEALTHY']);
  }

  // 2. Estado del feed de salud intradiario (control Nivel 1 `feed_health_state`)
  if (metricId === 'feed_health_state') {
    if (feedState === 'HEALTHY') {
      return makeValidity(input, 'VALID', ['OK']);
    }
    if (feedState === 'DEGRADED') {
      const reasons =
        input.feedReasonCodes !== undefined && input.feedReasonCodes.length > 0
          ? input.feedReasonCodes
          : (['FEED_NOT_HEALTHY'] as const);
      return makeValidity(input, 'DEGRADED', reasons);
    }
    if (feedState === 'STALE') {
      return makeValidity(input, 'ABSTAIN', ['STALE_TTL_EXCEEDED']);
    }
    if (feedState === 'WARMUP') {
      return makeValidity(input, 'ABSTAIN', ['WARMUP_INCOMPLETE']);
    }
    return makeValidity(input, 'ABSTAIN', ['FEED_NOT_HEALTHY']);
  }

  // 3. Frescura vencida (`STALE`): fuerza `ABSTAIN` en toda métrica intradiaria
  if (feedState === 'STALE') {
    const reasons: ReasonCode[] = ['STALE_TTL_EXCEEDED'];
    if (
      providerId === 'TRADIER_WS' &&
      sizeUnit === 'UNVERIFIED' &&
      (metricId === 'us_l1_ofi_tradier' || metricId === 'us_l1_wmid')
    ) {
      reasons.push('UNVERIFIED_SIZE_UNITS');
    }
    return makeValidity(input, 'ABSTAIN', reasons);
  }

  // 4. Feed no sano (`WARMUP`, `DEGRADED`, `CONNECTING`, `DISCONNECTED`, `RECOVERING`)
  if (feedState === 'WARMUP') {
    const reasons: ReasonCode[] = ['WARMUP_INCOMPLETE'];
    if (
      providerId === 'TRADIER_WS' &&
      sizeUnit === 'UNVERIFIED' &&
      (metricId === 'us_l1_ofi_tradier' || metricId === 'us_l1_wmid')
    ) {
      reasons.push('UNVERIFIED_SIZE_UNITS');
    }
    return makeValidity(input, 'ABSTAIN', reasons);
  }

  if (feedState !== 'HEALTHY') {
    const reasons: ReasonCode[] = [];
    if (input.feedReasonCodes !== undefined && input.feedReasonCodes.length > 0) {
      reasons.push(...input.feedReasonCodes);
    } else {
      reasons.push('FEED_NOT_HEALTHY');
    }
    if (BYMA_L2_METRICS.has(metricId) && depthCoverage < BYMA_L2_MIN_DEPTH_LEVELS) {
      reasons.push('INSUFFICIENT_DEPTH_COVERAGE');
    }
    return makeValidity(input, 'ABSTAIN', reasons);
  }

  // 5. Reglas específicas bajo feed HEALTHY
  if (input.bookLockedOrCrossed === true) {
    return makeValidity(input, 'INVALID', ['LOCKED_OR_CROSSED_BOOK']);
  }

  if (
    providerId === 'TRADIER_WS' &&
    sizeUnit === 'UNVERIFIED' &&
    (metricId === 'us_l1_ofi_tradier' || metricId === 'us_l1_wmid')
  ) {
    return makeValidity(input, 'ABSTAIN', ['UNVERIFIED_SIZE_UNITS']);
  }

  if (BYMA_L2_METRICS.has(metricId)) {
    if (!Number.isFinite(depthCoverage) || depthCoverage < BYMA_L2_MIN_DEPTH_LEVELS) {
      return makeValidity(input, 'ABSTAIN', ['INSUFFICIENT_DEPTH_COVERAGE']);
    }
    if (sizeUnit === 'UNVERIFIED') {
      return makeValidity(input, 'ABSTAIN', ['UNVERIFIED_SIZE_UNITS']);
    }
  } else {
    if (!Number.isFinite(depthCoverage) || depthCoverage < 1) {
      return makeValidity(input, 'ABSTAIN', ['INSUFFICIENT_DEPTH_COVERAGE']);
    }
  }

  if (
    metricId === 'us_l1_leeready_cvd' &&
    input.unclassifiedVolumeShare !== undefined &&
    Number.isFinite(input.unclassifiedVolumeShare) &&
    input.unclassifiedVolumeShare > maxUnclassShare
  ) {
    return makeValidity(input, 'ABSTAIN', ['HIGH_UNCLASSIFIED_VOLUME_SHARE']);
  }

  return makeValidity(input, 'VALID', ['OK']);
}

/**
 * Helper conveniente que evalúa frescura y gating de una métrica directamente desde `FeedTransitionState`.
 */
export function evaluateMetricGateFromFeed(
  state: FeedTransitionState,
  metricId: MicrostructureMetricId,
  nowUtcMs: number,
  options: FeedMetricGateOptions = {},
): MicrostructureMetricValidity {
  const freshState = evaluateFreshness(state, nowUtcMs);
  const gateInput: MetricGateInput = {
    metricId,
    feedState: freshState.state,
    providerId: freshState.providerId,
    sizeUnit: options.sizeUnitOverride ?? freshState.sizeUnit,
    depthCoverage: freshState.depthCoverage,
    evaluatedAtUtcMs: nowUtcMs,
    bookLockedOrCrossed: Number.isFinite(freshState.lockedOrCrossedSinceUtcMs),
    feedReasonCodes: freshState.reasonCodes,
    ...(Number.isFinite(freshState.cvdState.unclassifiedShare)
      ? { unclassifiedVolumeShare: freshState.cvdState.unclassifiedShare }
      : {}),
    ...(options.maxUnclassifiedVolumeShare !== undefined
      ? { maxUnclassifiedVolumeShare: options.maxUnclassifiedVolumeShare }
      : {}),
  };
  return evaluateMetricGate(gateInput);
}
