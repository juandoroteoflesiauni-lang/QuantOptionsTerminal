/**
 * Pieza F2-1 — Núcleo Matemático Microestructural Puro O(1) / O(K) (K <= 5).
 *
 * Garantías:
 *  - Funciones puras, sin red, sin reloj, sin interfaz y sin mutar argumentos.
 *  - Convención estricta: `Number.NaN` en memoria ante entradas inválidas o feed no sano;
 *    traducción a `null` únicamente en los adaptadores DTO junto con `status`, `reasonCodes`
 *    y metadatos de gobernanza.
 *  - Paridad <= 1e-9 frente al oráculo independiente Python (`GV-01..GV-05`).
 */

import {
  toDtoNullable,
  type BboSpreadStateDto,
  type BboSpreadStateResult,
  type CvdMetricDto,
  type CvdState,
  type L1Quote,
  type MicrostructureMetricValidity,
  type OrderSide,
  type PriceLevel,
  type ScalarMicrostructureMetricDto,
  type WalkTheBookCostDto,
  type WalkTheBookCostResult,
} from './types.js';

export const DEFAULT_PRICE_TICK = 0.01;
export const DEFAULT_WOBI_LAMBDA_BPS = 0.05;
export const DEFAULT_MAX_BOOK_LEVELS = 5;
export const BYMA_L1_CONCENTRATION_ALERT_THRESHOLD = 0.7;

export interface LeeReadyStrictInput {
  readonly tradePrice: number;
  readonly bidPrice: number;
  readonly askPrice: number;
  readonly prevTradePrice: number;
  readonly quoteHealthy: boolean;
  readonly isCancelOrCorrection?: boolean;
  readonly tick?: number;
}

export interface CvdTradeUpdateInput extends LeeReadyStrictInput {
  readonly tradeSize: number;
}

export interface WalkTheBookCostInput {
  readonly side: OrderSide;
  readonly bids: readonly PriceLevel[];
  readonly asks: readonly PriceLevel[];
  readonly targetQty: number;
  readonly contractMultiplier: number;
  readonly feeBps: number;
  readonly healthy?: boolean;
  readonly arrivalMidPrice?: number;
  readonly tick?: number;
  readonly maxLevels?: number;
}

/**
 * Comparador de precios inmune al defecto binario IEEE-754 (e.g., `0.5 * (50.00 + 50.02)` > `50.01`).
 * Usa `eps = Math.max(1e-9, 1e-4 * tick)`.
 */
export function safePriceCmp(a: number, b: number, tick = DEFAULT_PRICE_TICK): -1 | 0 | 1 {
  const effectiveTick = Number.isFinite(tick) && tick > 0 ? tick : DEFAULT_PRICE_TICK;
  const eps = Math.max(1e-9, 1e-4 * effectiveTick);
  const diff = a - b;
  if (Math.abs(diff) <= eps) {
    return 0;
  }
  return diff > 0 ? 1 : -1;
}

function isValidTick(tick: number): boolean {
  return Number.isFinite(tick) && tick > 0;
}

/**
 * Valida una cotización L1: precios finitos positivos, tamaños finitos no negativos y libro
 * estrictamente no bloqueado ni cruzado (`bid < ask` según `safePriceCmp`).
 */
export function isValidL1Quote(quote: L1Quote, tick = DEFAULT_PRICE_TICK): boolean {
  if (!isValidTick(tick)) {
    return false;
  }
  if (
    !Number.isFinite(quote.bidPrice) ||
    !Number.isFinite(quote.askPrice) ||
    !Number.isFinite(quote.bidSize) ||
    !Number.isFinite(quote.askSize)
  ) {
    return false;
  }
  if (quote.bidPrice <= 0 || quote.askPrice <= 0 || quote.bidSize < 0 || quote.askSize < 0) {
    return false;
  }
  return safePriceCmp(quote.bidPrice, quote.askPrice, tick) < 0;
}

/**
 * Valida y normaliza un lado del libro de órdenes (sin mutar la entrada),
 * ordenando de mejor a peor precio y truncando a `maxLevels` niveles visibles.
 */
function normalizeBookSide(
  levels: readonly PriceLevel[],
  descending: boolean,
  maxLevels: number,
): readonly PriceLevel[] | null {
  if (levels.length === 0 || !Number.isInteger(maxLevels) || maxLevels <= 0) {
    return null;
  }
  for (const level of levels) {
    if (
      !Number.isFinite(level.price) ||
      !Number.isFinite(level.size) ||
      level.price <= 0 ||
      level.size < 0
    ) {
      return null;
    }
  }
  const sorted = [...levels].sort((a, b) => (descending ? b.price - a.price : a.price - b.price));
  return sorted.slice(0, maxLevels);
}

/**
 * Agrega tamaños por precio usando equivalencia `safePriceCmp` (para K <= 5, O(K^2) ~ O(1)).
 */
function aggregateLevelsBySafePrice(
  levels: readonly PriceLevel[],
  tick: number,
): readonly PriceLevel[] {
  const aggregated: { price: number; size: number }[] = [];
  for (const level of levels) {
    const existing = aggregated.find((item) => safePriceCmp(item.price, level.price, tick) === 0);
    if (existing !== undefined) {
      existing.size += level.size;
    } else {
      aggregated.push({ price: level.price, size: level.size });
    }
  }
  return aggregated;
}

function findSizeAtPrice(levels: readonly PriceLevel[], price: number, tick: number): number {
  let total = 0;
  for (const level of levels) {
    if (safePriceCmp(level.price, price, tick) === 0) {
      total += level.size;
    }
  }
  return total;
}

function collectDistinctSafePrices(
  first: readonly PriceLevel[],
  second: readonly PriceLevel[],
  tick: number,
): readonly number[] {
  const prices: number[] = [];
  const pushUnique = (price: number): void => {
    if (!prices.some((p) => safePriceCmp(p, price, tick) === 0)) {
      prices.push(price);
    }
  };
  for (const level of first) {
    pushUnique(level.price);
  }
  for (const level of second) {
    pushUnique(level.price);
  }
  return prices;
}

/**
 * Control pre-trade de estado BBO y spread (`CONTEXT_ONLY`).
 */
export function computeBboSpreadState(
  quote: L1Quote,
  healthy: boolean,
  tick = DEFAULT_PRICE_TICK,
): BboSpreadStateResult {
  const pricesFinite =
    Number.isFinite(quote.bidPrice) &&
    Number.isFinite(quote.askPrice) &&
    quote.bidPrice > 0 &&
    quote.askPrice > 0;
  const sizesFinite =
    Number.isFinite(quote.bidSize) &&
    Number.isFinite(quote.askSize) &&
    quote.bidSize >= 0 &&
    quote.askSize >= 0;
  const isLockedOrCrossed =
    pricesFinite && isValidTick(tick) && safePriceCmp(quote.bidPrice, quote.askPrice, tick) >= 0;

  if (!healthy || !pricesFinite || !sizesFinite || !isValidTick(tick) || isLockedOrCrossed) {
    return {
      bidPrice: Number.NaN,
      askPrice: Number.NaN,
      bidSize: Number.NaN,
      askSize: Number.NaN,
      midPrice: Number.NaN,
      spread: Number.NaN,
      spreadBps: Number.NaN,
      isLockedOrCrossed,
    };
  }

  const midPrice = 0.5 * (quote.bidPrice + quote.askPrice);
  const spread = quote.askPrice - quote.bidPrice;
  const spreadBps = (spread / midPrice) * 10_000;

  return {
    bidPrice: quote.bidPrice,
    askPrice: quote.askPrice,
    bidSize: quote.bidSize,
    askSize: quote.askSize,
    midPrice,
    spread,
    spreadBps,
    isLockedOrCrossed: false,
  };
}

/**
 * L1 Order Flow Imbalance paso a paso — Cont, Kukanov & Stoikov (2014), exacto con `safePriceCmp`.
 * Etiqueta de gobernanza: `EXPERIMENT_ONLY`, `executionAuthorized: false`.
 */
export function computeL1OfiStep(
  prev: L1Quote,
  curr: L1Quote,
  healthy: boolean,
  tick = DEFAULT_PRICE_TICK,
): number {
  if (!healthy || !isValidL1Quote(prev, tick) || !isValidL1Quote(curr, tick)) {
    return Number.NaN;
  }

  const bidCmp = safePriceCmp(curr.bidPrice, prev.bidPrice, tick);
  let eBid: number;
  if (bidCmp > 0) {
    eBid = curr.bidSize;
  } else if (bidCmp === 0) {
    eBid = curr.bidSize - prev.bidSize;
  } else {
    eBid = -prev.bidSize;
  }

  const askCmp = safePriceCmp(curr.askPrice, prev.askPrice, tick);
  let eAsk: number;
  if (askCmp > 0) {
    eAsk = -prev.askSize;
  } else if (askCmp === 0) {
    eAsk = curr.askSize - prev.askSize;
  } else {
    eAsk = curr.askSize;
  }

  return eBid - eAsk;
}

/**
 * Queue Imbalance L1 = `(bidSize - askSize) / (bidSize + askSize)`.
 * Etiqueta de gobernanza: `EXPERIMENT_ONLY`, `executionAuthorized: false`.
 */
export function computeQueueImbalance(
  quote: L1Quote,
  healthy: boolean,
  tick = DEFAULT_PRICE_TICK,
): number {
  if (!healthy || !isValidL1Quote(quote, tick)) {
    return Number.NaN;
  }
  const denom = quote.bidSize + quote.askSize;
  if (denom <= 0) {
    return Number.NaN;
  }
  return (quote.bidSize - quote.askSize) / denom;
}

/**
 * Weighted Mid-Price (Microprice) = `(ask * bidSize + bid * askSize) / (bidSize + askSize)`.
 * Etiqueta de gobernanza: `EXPERIMENT_ONLY`, `executionAuthorized: false`.
 */
export function computeWeightedMidPrice(
  quote: L1Quote,
  healthy: boolean,
  tick = DEFAULT_PRICE_TICK,
): number {
  if (!healthy || !isValidL1Quote(quote, tick)) {
    return Number.NaN;
  }
  const denom = quote.bidSize + quote.askSize;
  if (denom <= 0) {
    return Number.NaN;
  }
  return (quote.askPrice * quote.bidSize + quote.bidPrice * quote.askSize) / denom;
}

/**
 * Inicializa un acumulador CVD limpio (vacío) listo para una sesión `HEALTHY`.
 */
export function createEmptyCvdState(): CvdState {
  return {
    vBuy: 0,
    vSell: 0,
    vUnclass: 0,
    totalVolume: 0,
    cvd: 0,
    unclassifiedShare: Number.NaN,
    prevTradePrice: Number.NaN,
    lastSign: 0,
  };
}

/**
 * Crea un estado CVD purgado (`NaN`) usado ante feed no sano, gaps o desconexiones.
 */
export function createPurgedCvdState(): CvdState {
  return {
    vBuy: Number.NaN,
    vSell: Number.NaN,
    vUnclass: Number.NaN,
    totalVolume: Number.NaN,
    cvd: Number.NaN,
    unclassifiedShare: Number.NaN,
    prevTradePrice: Number.NaN,
    lastSign: 0,
  };
}

/**
 * Clasificador Lee-Ready estricto (Quote Rule + Tick Rule sin arrastre de zero-tick).
 * Devuelve `+1` (compra agresiva), `-1` (venta agresiva) o `0` (`V_unclass`).
 * Etiqueta de gobernanza: `EXPERIMENT_ONLY`, `executionAuthorized: false`.
 */
export function classifyLeeReadyStrict(input: LeeReadyStrictInput): -1 | 0 | 1 {
  const tick = input.tick ?? DEFAULT_PRICE_TICK;
  if (!input.quoteHealthy || input.isCancelOrCorrection === true || !isValidTick(tick)) {
    return 0;
  }
  if (
    !Number.isFinite(input.tradePrice) ||
    !Number.isFinite(input.bidPrice) ||
    !Number.isFinite(input.askPrice) ||
    input.tradePrice <= 0 ||
    input.bidPrice <= 0 ||
    input.askPrice <= 0
  ) {
    return 0;
  }
  // Libro locked o crossed -> no clasificable
  if (safePriceCmp(input.bidPrice, input.askPrice, tick) >= 0) {
    return 0;
  }

  const mid = 0.5 * (input.bidPrice + input.askPrice);
  const quoteCmp = safePriceCmp(input.tradePrice, mid, tick);
  if (quoteCmp > 0) {
    return 1;
  }
  if (quoteCmp < 0) {
    return -1;
  }

  // Exacto en punto medio: Tick Rule estricta contra prevTradePrice inmediato (cero arrastre en zero-tick)
  if (!Number.isFinite(input.prevTradePrice) || input.prevTradePrice <= 0) {
    return 0;
  }
  return safePriceCmp(input.tradePrice, input.prevTradePrice, tick);
}

/**
 * Actualiza el estado CVD estricto preservando `V_total = V_buy + V_sell + V_unclass`.
 * Nunca acumula sobre un estado purgado (`NaN`) ni con `tradeSize` inválido.
 * Etiqueta de gobernanza: `EXPERIMENT_ONLY`, `executionAuthorized: false`.
 */
export function updateCvdState(prev: CvdState, input: CvdTradeUpdateInput): CvdState {
  if (
    !Number.isFinite(prev.vBuy) ||
    !Number.isFinite(prev.vSell) ||
    !Number.isFinite(prev.vUnclass) ||
    !Number.isFinite(input.tradeSize) ||
    input.tradeSize <= 0
  ) {
    return createPurgedCvdState();
  }

  const sign = classifyLeeReadyStrict(input);
  const vBuy = prev.vBuy + (sign === 1 ? input.tradeSize : 0);
  const vSell = prev.vSell + (sign === -1 ? input.tradeSize : 0);
  const vUnclass = prev.vUnclass + (sign === 0 ? input.tradeSize : 0);
  const totalVolume = vBuy + vSell + vUnclass;
  const cvd = vBuy - vSell;
  const unclassifiedShare = totalVolume > 0 ? vUnclass / totalVolume : Number.NaN;

  let nextPrevTradePrice = prev.prevTradePrice;
  if (!input.quoteHealthy) {
    nextPrevTradePrice = Number.NaN;
  } else if (
    input.isCancelOrCorrection !== true &&
    Number.isFinite(input.tradePrice) &&
    input.tradePrice > 0
  ) {
    nextPrevTradePrice = input.tradePrice;
  }

  return {
    vBuy,
    vSell,
    vUnclass,
    totalVolume,
    cvd,
    unclassifiedShare,
    prevTradePrice: nextPrevTradePrice,
    lastSign: sign,
  };
}

/**
 * Price-Aligned Boundary-Safe Multi-Level OFI (para libros truncados K <= 5, Primary/XOMS).
 * Excluye revelaciones de borde (`p < bidFloor` en bids, `p > askCeil` en asks), eliminando
 * el conteo fantasma por desplazamiento de ranking.
 * Etiqueta de gobernanza: `EXPERIMENT_ONLY`, `executionAuthorized: false`.
 */
export function computePriceAlignedMlofi(
  prevBids: readonly PriceLevel[],
  prevAsks: readonly PriceLevel[],
  currBids: readonly PriceLevel[],
  currAsks: readonly PriceLevel[],
  healthy: boolean,
  tick = DEFAULT_PRICE_TICK,
  maxLevels = DEFAULT_MAX_BOOK_LEVELS,
): number {
  if (!healthy || !isValidTick(tick)) {
    return Number.NaN;
  }

  const normPrevBids = normalizeBookSide(prevBids, true, maxLevels);
  const normPrevAsks = normalizeBookSide(prevAsks, false, maxLevels);
  const normCurrBids = normalizeBookSide(currBids, true, maxLevels);
  const normCurrAsks = normalizeBookSide(currAsks, false, maxLevels);

  if (
    normPrevBids === null ||
    normPrevAsks === null ||
    normCurrBids === null ||
    normCurrAsks === null
  ) {
    return Number.NaN;
  }

  const prevBestBid = normPrevBids[0];
  const prevBestAsk = normPrevAsks[0];
  const currBestBid = normCurrBids[0];
  const currBestAsk = normCurrAsks[0];
  if (
    prevBestBid === undefined ||
    prevBestAsk === undefined ||
    currBestBid === undefined ||
    currBestAsk === undefined
  ) {
    return Number.NaN;
  }

  if (
    safePriceCmp(prevBestBid.price, prevBestAsk.price, tick) >= 0 ||
    safePriceCmp(currBestBid.price, currBestAsk.price, tick) >= 0
  ) {
    return Number.NaN;
  }

  const aggPrevBids = aggregateLevelsBySafePrice(normPrevBids, tick);
  const aggCurrBids = aggregateLevelsBySafePrice(normCurrBids, tick);
  const aggPrevAsks = aggregateLevelsBySafePrice(normPrevAsks, tick);
  const aggCurrAsks = aggregateLevelsBySafePrice(normCurrAsks, tick);

  const prevMinBid = aggPrevBids[aggPrevBids.length - 1];
  const currMinBid = aggCurrBids[aggCurrBids.length - 1];
  const prevMaxAsk = aggPrevAsks[aggPrevAsks.length - 1];
  const currMaxAsk = aggCurrAsks[aggCurrAsks.length - 1];
  if (
    prevMinBid === undefined ||
    currMinBid === undefined ||
    prevMaxAsk === undefined ||
    currMaxAsk === undefined
  ) {
    return Number.NaN;
  }

  const bidFloor = Math.max(prevMinBid.price, currMinBid.price);
  const askCeil = Math.min(prevMaxAsk.price, currMaxAsk.price);

  let deltaBid = 0;
  for (const price of collectDistinctSafePrices(aggPrevBids, aggCurrBids, tick)) {
    if (safePriceCmp(price, bidFloor, tick) >= 0) {
      deltaBid +=
        findSizeAtPrice(aggCurrBids, price, tick) - findSizeAtPrice(aggPrevBids, price, tick);
    }
  }

  let deltaAsk = 0;
  for (const price of collectDistinctSafePrices(aggPrevAsks, aggCurrAsks, tick)) {
    if (safePriceCmp(price, askCeil, tick) <= 0) {
      deltaAsk +=
        findSizeAtPrice(aggCurrAsks, price, tick) - findSizeAtPrice(aggPrevAsks, price, tick);
    }
  }

  return deltaBid - deltaAsk;
}

/**
 * Weighted Order Book Imbalance por distancia económica en bps al mid:
 * `w_b = sum(q_i * exp(-lambdaBps * |p_i - mid| / mid * 1e4))`, análogo `w_a`,
 * `WOBI_dist = (w_b - w_a) / (w_b + w_a)` en `[-1, +1]`.
 * Etiqueta de gobernanza: `EXPERIMENT_ONLY`, `executionAuthorized: false`.
 */
export function computeWobiEconomicDistance(
  bids: readonly PriceLevel[],
  asks: readonly PriceLevel[],
  healthy: boolean,
  lambdaBps = DEFAULT_WOBI_LAMBDA_BPS,
  tick = DEFAULT_PRICE_TICK,
  maxLevels = DEFAULT_MAX_BOOK_LEVELS,
): number {
  if (!healthy || !isValidTick(tick) || !Number.isFinite(lambdaBps) || lambdaBps < 0) {
    return Number.NaN;
  }

  const normBids = normalizeBookSide(bids, true, maxLevels);
  const normAsks = normalizeBookSide(asks, false, maxLevels);
  if (normBids === null || normAsks === null) {
    return Number.NaN;
  }

  const bestBid = normBids[0];
  const bestAsk = normAsks[0];
  if (bestBid === undefined || bestAsk === undefined) {
    return Number.NaN;
  }
  if (safePriceCmp(bestBid.price, bestAsk.price, tick) >= 0) {
    return Number.NaN;
  }

  const mid = 0.5 * (bestBid.price + bestAsk.price);
  if (!Number.isFinite(mid) || mid <= 0) {
    return Number.NaN;
  }

  let wBid = 0;
  for (const level of normBids) {
    const distBps = (Math.abs(level.price - mid) / mid) * 10_000;
    wBid += level.size * Math.exp(-lambdaBps * distBps);
  }

  let wAsk = 0;
  for (const level of normAsks) {
    const distBps = (Math.abs(level.price - mid) / mid) * 10_000;
    wAsk += level.size * Math.exp(-lambdaBps * distBps);
  }

  const denom = wBid + wAsk;
  if (!Number.isFinite(denom) || denom <= 0) {
    return Number.NaN;
  }
  return (wBid - wAsk) / denom;
}

function nanWalkTheBookResult(): WalkTheBookCostResult {
  return {
    executedQty: Number.NaN,
    coverage: Number.NaN,
    executableFull: false,
    vwapPrice: Number.NaN,
    arrivalMidPrice: Number.NaN,
    notionalValue: Number.NaN,
    visibleSlippageBps: Number.NaN,
    totalCostBps: Number.NaN,
    level1ConcentrationRatio: Number.NaN,
    isPartialLowerBound: false,
    highLevel1ConcentrationAlert: false,
  };
}

/**
 * Walk-the-Book Execution Cost — Control Pre-Trade Nivel 1 (`PRODUCTION`).
 * Consume secuencialmente los hasta K <= 5 niveles visibles sin extrapolar jamás el faltante.
 */
export function computeWalkTheBookCost(input: WalkTheBookCostInput): WalkTheBookCostResult {
  const healthy = input.healthy ?? true;
  const tick = input.tick ?? DEFAULT_PRICE_TICK;
  const maxLevels = input.maxLevels ?? DEFAULT_MAX_BOOK_LEVELS;

  if (
    !healthy ||
    !isValidTick(tick) ||
    !Number.isFinite(input.targetQty) ||
    input.targetQty <= 0 ||
    !Number.isFinite(input.contractMultiplier) ||
    input.contractMultiplier <= 0 ||
    !Number.isFinite(input.feeBps) ||
    input.feeBps < 0
  ) {
    return nanWalkTheBookResult();
  }

  const normBids = normalizeBookSide(input.bids, true, maxLevels);
  const normAsks = normalizeBookSide(input.asks, false, maxLevels);
  if (normBids === null || normAsks === null) {
    return nanWalkTheBookResult();
  }

  const bestBid = normBids[0];
  const bestAsk = normAsks[0];
  if (bestBid === undefined || bestAsk === undefined) {
    return nanWalkTheBookResult();
  }
  if (safePriceCmp(bestBid.price, bestAsk.price, tick) >= 0) {
    return nanWalkTheBookResult();
  }

  const arrivalMidPrice =
    input.arrivalMidPrice !== undefined ? input.arrivalMidPrice : 0.5 * (bestBid.price + bestAsk.price);
  if (!Number.isFinite(arrivalMidPrice) || arrivalMidPrice <= 0) {
    return nanWalkTheBookResult();
  }

  const consumedSide = input.side === 'BUY' ? normAsks : normBids;
  let totalVisibleDepthSide = 0;
  for (const level of consumedSide) {
    totalVisibleDepthSide += level.size;
  }
  if (!Number.isFinite(totalVisibleDepthSide) || totalVisibleDepthSide <= 0) {
    return nanWalkTheBookResult();
  }

  const level1 = consumedSide[0];
  if (level1 === undefined) {
    return nanWalkTheBookResult();
  }
  const level1ConcentrationRatio = level1.size / totalVisibleDepthSide;

  let remainingQty = input.targetQty;
  let executedQty = 0;
  let priceQtySum = 0;

  for (const level of consumedSide) {
    if (remainingQty <= 0) {
      break;
    }
    if (level.size <= 0) {
      continue;
    }
    const take = Math.min(remainingQty, level.size);
    executedQty += take;
    priceQtySum += take * level.price;
    remainingQty -= take;
  }

  if (executedQty <= 0) {
    return nanWalkTheBookResult();
  }

  const coverage = executedQty / input.targetQty;
  const executableFull = executedQty >= input.targetQty;
  const isPartialLowerBound = !executableFull;
  const vwapPrice = priceQtySum / executedQty;
  const notionalValue = priceQtySum * input.contractMultiplier;
  const signedPriceDiff =
    input.side === 'BUY' ? vwapPrice - arrivalMidPrice : arrivalMidPrice - vwapPrice;
  const visibleSlippageBps = (signedPriceDiff / arrivalMidPrice) * 10_000;
  const totalCostBps = visibleSlippageBps + input.feeBps;
  const highLevel1ConcentrationAlert =
    level1ConcentrationRatio > BYMA_L1_CONCENTRATION_ALERT_THRESHOLD;

  return {
    executedQty,
    coverage,
    executableFull,
    vwapPrice,
    arrivalMidPrice,
    notionalValue,
    visibleSlippageBps,
    totalCostBps,
    level1ConcentrationRatio,
    isPartialLowerBound,
    highLevel1ConcentrationAlert,
  };
}

// ============================================================================
// Adaptadores DTO (Única frontera de traducción NaN -> null + Gobernanza)
// ============================================================================

function isEmitAllowedByStatus(status: MicrostructureMetricValidity['status']): boolean {
  return status === 'VALID' || status === 'DEGRADED';
}

export function toScalarMetricDto(
  value: number,
  validity: MicrostructureMetricValidity,
): ScalarMicrostructureMetricDto {
  const nullableValue = isEmitAllowedByStatus(validity.status) ? toDtoNullable(value) : null;
  return {
    value: nullableValue,
    status: validity.status,
    reasonCodes: validity.reasonCodes,
    regimeTag: validity.regimeTag,
    governanceLevel: validity.governanceLevel,
    executionAuthorized: validity.executionAuthorized,
    isPreTradeControl: validity.isPreTradeControl,
    validity,
  };
}

export function toCvdMetricDto(
  cvdState: CvdState,
  validity: MicrostructureMetricValidity,
): CvdMetricDto {
  const emit = isEmitAllowedByStatus(validity.status);
  return {
    vBuy: emit ? toDtoNullable(cvdState.vBuy) : null,
    vSell: emit ? toDtoNullable(cvdState.vSell) : null,
    vUnclass: emit ? toDtoNullable(cvdState.vUnclass) : null,
    totalVolume: emit ? toDtoNullable(cvdState.totalVolume) : null,
    cvd: emit ? toDtoNullable(cvdState.cvd) : null,
    unclassifiedShare: emit ? toDtoNullable(cvdState.unclassifiedShare) : null,
    status: validity.status,
    reasonCodes: validity.reasonCodes,
    regimeTag: validity.regimeTag,
    governanceLevel: validity.governanceLevel,
    executionAuthorized: validity.executionAuthorized,
    isPreTradeControl: validity.isPreTradeControl,
    validity,
  };
}

export function toWalkTheBookCostDto(
  result: WalkTheBookCostResult,
  validity: MicrostructureMetricValidity,
): WalkTheBookCostDto {
  const emit = isEmitAllowedByStatus(validity.status);
  return {
    executedQty: emit ? toDtoNullable(result.executedQty) : null,
    coverage: emit ? toDtoNullable(result.coverage) : null,
    executableFull: emit ? result.executableFull : false,
    vwapPrice: emit ? toDtoNullable(result.vwapPrice) : null,
    arrivalMidPrice: emit ? toDtoNullable(result.arrivalMidPrice) : null,
    notionalValue: emit ? toDtoNullable(result.notionalValue) : null,
    visibleSlippageBps: emit ? toDtoNullable(result.visibleSlippageBps) : null,
    totalCostBps: emit ? toDtoNullable(result.totalCostBps) : null,
    level1ConcentrationRatio: emit ? toDtoNullable(result.level1ConcentrationRatio) : null,
    isPartialLowerBound: emit ? result.isPartialLowerBound : false,
    highLevel1ConcentrationAlert: emit ? result.highLevel1ConcentrationAlert : false,
    status: validity.status,
    reasonCodes: validity.reasonCodes,
    regimeTag: validity.regimeTag,
    governanceLevel: validity.governanceLevel,
    executionAuthorized: validity.executionAuthorized,
    isPreTradeControl: validity.isPreTradeControl,
    validity,
  };
}

export function toBboSpreadStateDto(
  result: BboSpreadStateResult,
  validity: MicrostructureMetricValidity,
): BboSpreadStateDto {
  const emit = isEmitAllowedByStatus(validity.status);
  return {
    bidPrice: emit ? toDtoNullable(result.bidPrice) : null,
    askPrice: emit ? toDtoNullable(result.askPrice) : null,
    bidSize: emit ? toDtoNullable(result.bidSize) : null,
    askSize: emit ? toDtoNullable(result.askSize) : null,
    midPrice: emit ? toDtoNullable(result.midPrice) : null,
    spread: emit ? toDtoNullable(result.spread) : null,
    spreadBps: emit ? toDtoNullable(result.spreadBps) : null,
    isLockedOrCrossed: result.isLockedOrCrossed,
    status: validity.status,
    reasonCodes: validity.reasonCodes,
    regimeTag: validity.regimeTag,
    governanceLevel: validity.governanceLevel,
    executionAuthorized: validity.executionAuthorized,
    isPreTradeControl: validity.isPreTradeControl,
    validity,
  };
}
