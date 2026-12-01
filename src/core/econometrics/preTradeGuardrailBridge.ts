/**
 * Pieza F2-7 — Puente Puro Determinista de Guardrail Pre-Trade Nivel 1:
 *  1. Walk-the-Book L2 (acciones mult=1 + opción BYMA opcional mult=100) sin extrapolar niveles.
 *  2. Benchmark CCL Leave-One-Out (mediana ponderada, cotas ejecutables, MAD y basis > 3σ).
 *  3. Compuerta de Iliquidez BYMA_LITE de 60 ruedas (preservando NO_INTRADAY_HISTORY).
 *
 * Convenciones estrictas (AGENTS.md):
 *  - Funciones 100 % puras, sin red, sin reloj oculto, sin mutación de argumentos.
 *  - `Number.NaN` internamente para valores no calculables; `null` únicamente en DTOs.
 *  - Gobernanza estricta Nivel 1 (`LEVEL_1_PRE_TRADE`, `executionAuthorized: false`,
 *    `containsExperimentalSignals: false`); cero señales experimentales de Nivel 3.
 *  - Desambiguación estricta: `conversionRatio` en todos los pares bimonetarios.
 */

import {
  BYMA_L1_CONCENTRATION_ALERT_THRESHOLD,
  computeWalkTheBookCost,
  DEFAULT_MAX_BOOK_LEVELS,
  DEFAULT_PRICE_TICK,
  safePriceCmp,
} from '../microstructure/orderBookMetrics.js';
import type { FeedState, PriceLevel, WalkTheBookCostResult } from '../microstructure/types.js';
import {
  evaluateBymaLiteIlliquidityGate,
  toBymaLiteIlliquidityDto,
} from './bymaLiteIlliquidityGate.js';
import {
  evaluateLooCclBenchmark,
  toCclBenchmarkDto,
} from './cclLooBenchmark.js';
import {
  toDtoNullable,
  type PreTradeGovernanceMeta,
  type PreTradeGuardrailBridgeInput,
  type PreTradeGuardrailReasonCode,
  type PreTradeGuardrailSnapshot,
  type PreTradeGuardrailSnapshotDto,
  type PreTradeOverallStatus,
  type WalkTheBookGuardrailBlock,
  type WalkTheBookGuardrailBlockDto,
  type WalkTheBookGuardrailInput,
  type WalkTheBookGuardrailReasonCode,
  type WalkTheBookGuardrailStatus,
  type WalkTheBookSideSummary,
  type WalkTheBookSideSummaryDto,
} from './types.js';

export const DEFAULT_PRETRADE_EQUITY_TARGET_QTY = 1_000;
export const DEFAULT_PRETRADE_EQUITY_FEE_BPS = 5.0;
export const DEFAULT_PRETRADE_OPTION_TARGET_LOTS = 10;
export const DEFAULT_PRETRADE_OPTION_FEE_BPS = 20.0;
export const DEFAULT_PRETRADE_OPTION_CONTRACT_MULTIPLIER = 100;
export const PRETRADE_CRITICAL_COVERAGE_FLOOR = 0.5;
export const PRETRADE_L1_CONCENTRATION_ALERT_THRESHOLD = BYMA_L1_CONCENTRATION_ALERT_THRESHOLD;

const MAX_PLAUSIBLE_UTC_SEC = 4_102_444_800;

const LEVEL_1_PRETRADE_GOVERNANCE: PreTradeGovernanceMeta = Object.freeze({
  level: 'LEVEL_1_PRE_TRADE',
  executionAuthorized: false,
  containsExperimentalSignals: false,
});

function dedupeCodes<T extends string>(codes: readonly T[]): readonly T[] {
  const out: T[] = [];
  for (const code of codes) {
    if (!out.includes(code)) {
      out.push(code);
    }
  }
  return out;
}

export function isValidPreTradeUtcSec(value: number): boolean {
  return Number.isInteger(value) && value >= 0 && value <= MAX_PLAUSIBLE_UTC_SEC;
}

function nanSideSummary(targetQty = Number.NaN): WalkTheBookSideSummary {
  return {
    targetQty,
    executedQty: Number.NaN,
    coverage: Number.NaN,
    executableFull: false,
    isPartialLowerBound: false,
    vwapPrice: Number.NaN,
    arrivalMidPrice: Number.NaN,
    notionalValue: Number.NaN,
    visibleSlippageBps: Number.NaN,
    totalCostBps: Number.NaN,
    level1ConcentrationRatio: Number.NaN,
    level1ConcentrationAlert: false,
  };
}

function mapCostResultToSideSummary(
  targetQty: number,
  result: WalkTheBookCostResult,
): WalkTheBookSideSummary {
  const conc = result.level1ConcentrationRatio;
  const level1ConcentrationAlert =
    Number.isFinite(conc) && conc > PRETRADE_L1_CONCENTRATION_ALERT_THRESHOLD;
  return {
    targetQty,
    executedQty: result.executedQty,
    coverage: result.coverage,
    executableFull: result.executableFull,
    isPartialLowerBound: result.isPartialLowerBound,
    vwapPrice: result.vwapPrice,
    arrivalMidPrice: result.arrivalMidPrice,
    notionalValue: result.notionalValue,
    visibleSlippageBps: result.visibleSlippageBps,
    totalCostBps: result.totalCostBps,
    level1ConcentrationRatio: conc,
    level1ConcentrationAlert,
  };
}

function hasPositiveDepthBothSides(
  bids: readonly PriceLevel[],
  asks: readonly PriceLevel[],
): {
  readonly hasPositiveDepth: boolean;
  readonly hasMalformedLevel: boolean;
  readonly bestBid: number;
  readonly bestAsk: number;
} {
  let bestBid = Number.NEGATIVE_INFINITY;
  let bestAsk = Number.POSITIVE_INFINITY;
  let validBidDepth = 0;
  let validAskDepth = 0;

  for (const lvl of bids) {
    if (!Number.isFinite(lvl.price) || !Number.isFinite(lvl.size) || lvl.price <= 0 || lvl.size < 0) {
      return { hasPositiveDepth: false, hasMalformedLevel: true, bestBid: Number.NaN, bestAsk: Number.NaN };
    }
    if (lvl.size > 0) {
      validBidDepth += lvl.size;
      if (lvl.price > bestBid) {
        bestBid = lvl.price;
      }
    }
  }

  for (const lvl of asks) {
    if (!Number.isFinite(lvl.price) || !Number.isFinite(lvl.size) || lvl.price <= 0 || lvl.size < 0) {
      return { hasPositiveDepth: false, hasMalformedLevel: true, bestBid: Number.NaN, bestAsk: Number.NaN };
    }
    if (lvl.size > 0) {
      validAskDepth += lvl.size;
      if (lvl.price < bestAsk) {
        bestAsk = lvl.price;
      }
    }
  }

  const hasPositiveDepth =
    validBidDepth > 0 &&
    validAskDepth > 0 &&
    Number.isFinite(bestBid) &&
    Number.isFinite(bestAsk);

  return {
    hasPositiveDepth,
    hasMalformedLevel: false,
    bestBid: hasPositiveDepth ? bestBid : Number.NaN,
    bestAsk: hasPositiveDepth ? bestAsk : Number.NaN,
  };
}

/**
 * Evalúa el bloque Walk-the-Book Nivel 1 sobre el subyacente (`contractMultiplier = 1`)
 * y opcionalmente sobre un contrato de opción BYMA foco (`contractMultiplier = 100`).
 * Nunca extrapola niveles más allá de las puntas visibles.
 */
export function evaluateWalkTheBookGuardrail(
  input: WalkTheBookGuardrailInput | null | undefined,
): WalkTheBookGuardrailBlock {
  if (input === null || input === undefined) {
    return {
      available: false,
      sourceProvider: 'NONE',
      feedState: 'DISCONNECTED',
      status: 'DISABLED_UNSUPPORTED',
      equityTargetQty: Number.NaN,
      equityFeeBps: Number.NaN,
      buy: nanSideSummary(),
      sell: nanSideSummary(),
      optionContractSymbol: null,
      optionTargetLots: Number.NaN,
      optionFeeBps: Number.NaN,
      optionContractMultiplier: Number.NaN,
      optionBuy: null,
      optionSell: null,
      reasonCodes: ['NO_BOOK_DATA'],
    };
  }

  const sourceProvider = input.sourceProvider;
  const feedState: FeedState = input.feedState;
  const rawEquityTargetQty = input.equityTargetQty ?? DEFAULT_PRETRADE_EQUITY_TARGET_QTY;
  const rawEquityFeeBps = input.equityFeeBps ?? DEFAULT_PRETRADE_EQUITY_FEE_BPS;
  const tick = input.tick ?? DEFAULT_PRICE_TICK;
  const maxLevels = input.maxLevels ?? DEFAULT_MAX_BOOK_LEVELS;

  const validTicketParams =
    Number.isFinite(rawEquityTargetQty) &&
    rawEquityTargetQty > 0 &&
    Number.isFinite(rawEquityFeeBps) &&
    rawEquityFeeBps >= 0 &&
    Number.isFinite(tick) &&
    tick > 0;

  // 1. Feed en STALE o DISCONNECTED -> ABSTAIN fail-closed
  if (feedState === 'STALE' || feedState === 'DISCONNECTED') {
    const reasons: WalkTheBookGuardrailReasonCode[] = ['FEED_NOT_HEALTHY'];
    if (sourceProvider === 'DATA912_REST') {
      reasons.push('POLLING_OR_DELAYED_SOURCE');
    }
    return {
      available: false,
      sourceProvider,
      feedState,
      status: 'ABSTAIN',
      equityTargetQty: Number.NaN,
      equityFeeBps: Number.NaN,
      buy: nanSideSummary(),
      sell: nanSideSummary(),
      optionContractSymbol: input.optionBook?.contractSymbol ?? null,
      optionTargetLots: Number.NaN,
      optionFeeBps: Number.NaN,
      optionContractMultiplier: Number.NaN,
      optionBuy: null,
      optionSell: null,
      reasonCodes: dedupeCodes(reasons),
    };
  }

  // 2. Sin proveedor de libro activo
  if (sourceProvider === 'NONE') {
    const reasons: WalkTheBookGuardrailReasonCode[] = ['NO_BOOK_DATA'];
    if (feedState !== 'HEALTHY') {
      reasons.push('FEED_NOT_HEALTHY');
    }
    return {
      available: false,
      sourceProvider,
      feedState,
      status: 'DISABLED_UNSUPPORTED',
      equityTargetQty: Number.NaN,
      equityFeeBps: Number.NaN,
      buy: nanSideSummary(),
      sell: nanSideSummary(),
      optionContractSymbol: null,
      optionTargetLots: Number.NaN,
      optionFeeBps: Number.NaN,
      optionContractMultiplier: Number.NaN,
      optionBuy: null,
      optionSell: null,
      reasonCodes: dedupeCodes(reasons),
    };
  }

  // 3. Fuente REST diferida / L1 sin profundidad L2 verificable -> DISABLED_UNSUPPORTED
  if (sourceProvider === 'DATA912_REST') {
    const reasons: WalkTheBookGuardrailReasonCode[] = [
      'POLLING_OR_DELAYED_SOURCE',
      'INSUFFICIENT_DEPTH_COVERAGE',
    ];
    if (feedState !== 'HEALTHY') {
      reasons.push('FEED_NOT_HEALTHY');
    }
    return {
      available: false,
      sourceProvider,
      feedState,
      status: 'DISABLED_UNSUPPORTED',
      equityTargetQty: Number.NaN,
      equityFeeBps: Number.NaN,
      buy: nanSideSummary(),
      sell: nanSideSummary(),
      optionContractSymbol: input.optionBook?.contractSymbol ?? null,
      optionTargetLots: Number.NaN,
      optionFeeBps: Number.NaN,
      optionContractMultiplier: Number.NaN,
      optionBuy: null,
      optionSell: null,
      reasonCodes: dedupeCodes(reasons),
    };
  }

  // 4. Feed en calentamiento / reconexión -> ABSTAIN
  if (feedState !== 'HEALTHY' && feedState !== 'DEGRADED') {
    return {
      available: false,
      sourceProvider,
      feedState,
      status: 'ABSTAIN',
      equityTargetQty: Number.NaN,
      equityFeeBps: Number.NaN,
      buy: nanSideSummary(),
      sell: nanSideSummary(),
      optionContractSymbol: input.optionBook?.contractSymbol ?? null,
      optionTargetLots: Number.NaN,
      optionFeeBps: Number.NaN,
      optionContractMultiplier: Number.NaN,
      optionBuy: null,
      optionSell: null,
      reasonCodes: ['FEED_NOT_HEALTHY'],
    };
  }

  // 5. PRIMARY_XOMS_WS: validar profundidad real L2 y ausencia de cruce
  const depthCheck = hasPositiveDepthBothSides(input.bids, input.asks);
  if (!validTicketParams || depthCheck.hasMalformedLevel || !depthCheck.hasPositiveDepth) {
    const reasons: WalkTheBookGuardrailReasonCode[] = ['INSUFFICIENT_DEPTH_COVERAGE'];
    if (feedState === 'DEGRADED') {
      reasons.push('FEED_NOT_HEALTHY');
    }
    return {
      available: false,
      sourceProvider,
      feedState,
      status: 'DISABLED_UNSUPPORTED',
      equityTargetQty: Number.NaN,
      equityFeeBps: Number.NaN,
      buy: nanSideSummary(),
      sell: nanSideSummary(),
      optionContractSymbol: input.optionBook?.contractSymbol ?? null,
      optionTargetLots: Number.NaN,
      optionFeeBps: Number.NaN,
      optionContractMultiplier: Number.NaN,
      optionBuy: null,
      optionSell: null,
      reasonCodes: dedupeCodes(reasons),
    };
  }

  if (safePriceCmp(depthCheck.bestBid, depthCheck.bestAsk, tick) >= 0) {
    return {
      available: false,
      sourceProvider,
      feedState,
      status: 'ABSTAIN',
      equityTargetQty: Number.NaN,
      equityFeeBps: Number.NaN,
      buy: nanSideSummary(),
      sell: nanSideSummary(),
      optionContractSymbol: input.optionBook?.contractSymbol ?? null,
      optionTargetLots: Number.NaN,
      optionFeeBps: Number.NaN,
      optionContractMultiplier: Number.NaN,
      optionBuy: null,
      optionSell: null,
      reasonCodes: ['LOCKED_OR_CROSSED_BOOK'],
    };
  }

  // Filtrar niveles de tamaño 0 manteniendo únicamente profundidad ejecutable real
  const cleanBids = input.bids.filter((lvl) => lvl.size > 0);
  const cleanAsks = input.asks.filter((lvl) => lvl.size > 0);

  const buyRaw = computeWalkTheBookCost({
    side: 'BUY',
    bids: cleanBids,
    asks: cleanAsks,
    targetQty: rawEquityTargetQty,
    contractMultiplier: 1,
    feeBps: rawEquityFeeBps,
    healthy: true,
    tick,
    maxLevels,
  });
  const sellRaw = computeWalkTheBookCost({
    side: 'SELL',
    bids: cleanBids,
    asks: cleanAsks,
    targetQty: rawEquityTargetQty,
    contractMultiplier: 1,
    feeBps: rawEquityFeeBps,
    healthy: true,
    tick,
    maxLevels,
  });

  const buy = mapCostResultToSideSummary(rawEquityTargetQty, buyRaw);
  const sell = mapCostResultToSideSummary(rawEquityTargetQty, sellRaw);

  // Evaluación opcional de contrato de opción BYMA foco (mult = 100) cuando exista L2
  let optionContractSymbol: string | null = null;
  let optionTargetLots = Number.NaN;
  let optionFeeBps = Number.NaN;
  let optionContractMultiplier = Number.NaN;
  let optionBuy: WalkTheBookSideSummary | null = null;
  let optionSell: WalkTheBookSideSummary | null = null;

  const optInput = input.optionBook;
  if (optInput !== null && optInput !== undefined && optInput.contractSymbol.trim() !== '') {
    const reqLots = optInput.targetLots ?? DEFAULT_PRETRADE_OPTION_TARGET_LOTS;
    const reqOptFee = optInput.feeBps ?? DEFAULT_PRETRADE_OPTION_FEE_BPS;
    const reqMult = optInput.contractMultiplier ?? DEFAULT_PRETRADE_OPTION_CONTRACT_MULTIPLIER;
    const optTick = optInput.tick ?? DEFAULT_PRICE_TICK;
    const optDepth = hasPositiveDepthBothSides(optInput.bids, optInput.asks);

    if (
      Number.isFinite(reqLots) &&
      reqLots > 0 &&
      Number.isFinite(reqOptFee) &&
      reqOptFee >= 0 &&
      Number.isFinite(reqMult) &&
      reqMult > 0 &&
      Number.isFinite(optTick) &&
      optTick > 0 &&
      !optDepth.hasMalformedLevel &&
      optDepth.hasPositiveDepth &&
      safePriceCmp(optDepth.bestBid, optDepth.bestAsk, optTick) < 0
    ) {
      const cleanOptBids = optInput.bids.filter((lvl) => lvl.size > 0);
      const cleanOptAsks = optInput.asks.filter((lvl) => lvl.size > 0);
      const optBuyRaw = computeWalkTheBookCost({
        side: 'BUY',
        bids: cleanOptBids,
        asks: cleanOptAsks,
        targetQty: reqLots,
        contractMultiplier: reqMult,
        feeBps: reqOptFee,
        healthy: true,
        tick: optTick,
        maxLevels,
      });
      const optSellRaw = computeWalkTheBookCost({
        side: 'SELL',
        bids: cleanOptBids,
        asks: cleanOptAsks,
        targetQty: reqLots,
        contractMultiplier: reqMult,
        feeBps: reqOptFee,
        healthy: true,
        tick: optTick,
        maxLevels,
      });

      if (Number.isFinite(optBuyRaw.vwapPrice) && Number.isFinite(optSellRaw.vwapPrice)) {
        optionContractSymbol = optInput.contractSymbol.trim();
        optionTargetLots = reqLots;
        optionFeeBps = reqOptFee;
        optionContractMultiplier = reqMult;
        optionBuy = mapCostResultToSideSummary(reqLots, optBuyRaw);
        optionSell = mapCostResultToSideSummary(reqLots, optSellRaw);
      }
    }
  }

  const evaluatedSides: WalkTheBookSideSummary[] = [buy, sell];
  if (optionBuy !== null) evaluatedSides.push(optionBuy);
  if (optionSell !== null) evaluatedSides.push(optionSell);

  const reasons: WalkTheBookGuardrailReasonCode[] = [];
  if (feedState === 'DEGRADED') {
    reasons.push('FEED_NOT_HEALTHY');
  }

  const anyCriticalShortfall = evaluatedSides.some(
    (s) => !s.executableFull && Number.isFinite(s.coverage) && s.coverage < PRETRADE_CRITICAL_COVERAGE_FLOOR,
  );
  const anyPartial = evaluatedSides.some((s) => s.isPartialLowerBound);
  const anyHighConc = evaluatedSides.some((s) => s.level1ConcentrationAlert);

  if (anyCriticalShortfall) {
    reasons.push('CRITICAL_DEPTH_LT_50PCT');
  }
  if (anyPartial) {
    reasons.push('PARTIAL_DEPTH_LOWER_BOUND');
  }
  if (anyHighConc) {
    reasons.push('LEVEL1_CONCENTRATION_HIGH');
  }
  if (reasons.length === 0) {
    reasons.push('OK');
  }

  const status: WalkTheBookGuardrailStatus =
    feedState === 'DEGRADED' || anyPartial ? 'DEGRADED' : 'VALID';

  return {
    available: true,
    sourceProvider,
    feedState,
    status,
    equityTargetQty: rawEquityTargetQty,
    equityFeeBps: rawEquityFeeBps,
    buy,
    sell,
    optionContractSymbol,
    optionTargetLots,
    optionFeeBps,
    optionContractMultiplier,
    optionBuy,
    optionSell,
    reasonCodes: dedupeCodes(reasons),
  };
}

/**
 * Evalúa el snapshot completo del Guardrail Pre-Trade Nivel 1 combinando:
 *  - Walk-the-Book L2 (`computeWalkTheBookCost`),
 *  - CCL Leave-One-Out (`evaluateLooCclBenchmark`),
 *  - Compuerta de Iliquidez BYMA_LITE (`evaluateBymaLiteIlliquidityGate`).
 */
export function evaluatePreTradeGuardrailSnapshot(
  input: PreTradeGuardrailBridgeInput,
): PreTradeGuardrailSnapshot {
  const validAsOfSec = isValidPreTradeUtcSec(input.asOfUtcSec) ? input.asOfUtcSec : Number.NaN;
  const symbol = input.symbol.trim().toUpperCase();
  const marketProfile = input.marketProfile;
  const cclTargetSymbol =
    input.cclTargetSymbol !== undefined
      ? input.cclTargetSymbol
      : marketProfile === 'GGAL_SPECIALIST'
        ? symbol
        : null;
  const hasAdr =
    input.hasAdr !== undefined
      ? input.hasAdr
      : marketProfile === 'GGAL_SPECIALIST' || cclTargetSymbol !== null;

  const wtbHasEvidence =
    input.walkTheBook !== null &&
    input.walkTheBook !== undefined &&
    (input.walkTheBook.sourceProvider !== 'NONE' ||
      input.walkTheBook.bids.length > 0 ||
      input.walkTheBook.asks.length > 0 ||
      input.walkTheBook.feedState === 'STALE' ||
      input.walkTheBook.feedState === 'DISCONNECTED');

  const cclPairs = input.cclBasketPairs ?? [];
  const cclHasEvidence = cclPairs.length > 0;

  const gateBars = input.bymaLiteBars ?? [];
  const gateHasEvidence = gateBars.length > 0;

  const walkTheBook = evaluateWalkTheBookGuardrail(input.walkTheBook);

  const cclAsOfMs =
    cclHasEvidence && Number.isFinite(validAsOfSec) ? validAsOfSec * 1_000 : Number.NaN;
  const cclLoo = evaluateLooCclBenchmark(cclPairs, {
    asOfUtcMs: cclAsOfMs,
    targetSymbol: cclTargetSymbol,
    ...input.cclOptions,
  });

  const bymaLiteGate = evaluateBymaLiteIlliquidityGate(gateBars, input.bymaLiteOptions);

  if (!wtbHasEvidence && !cclHasEvidence && !gateHasEvidence) {
    return {
      asOfUtcSec: Number.isFinite(validAsOfSec) ? validAsOfSec : Number.NaN,
      timestampUnit: 'UTC_SECONDS',
      symbol,
      marketProfile,
      hasAdr,
      overallStatus: 'UNAVAILABLE',
      reasonCodes: ['ALL_BLOCKS_UNAVAILABLE'],
      walkTheBook,
      cclLoo,
      bymaLiteGate,
      governance: LEVEL_1_PRETRADE_GOVERNANCE,
    };
  }

  const requiresBimonetaryCcl = marketProfile === 'GGAL_SPECIALIST' || hasAdr;
  const reasons: PreTradeGuardrailReasonCode[] = [];
  let isBlocked = false;
  let isCaution = false;

  // Reglas deterministas BLOCKED
  if (
    wtbHasEvidence &&
    (walkTheBook.feedState === 'STALE' || walkTheBook.feedState === 'DISCONNECTED')
  ) {
    isBlocked = true;
    reasons.push('FEED_STALE_OR_DISCONNECTED');
  }
  if (wtbHasEvidence && walkTheBook.reasonCodes.includes('LOCKED_OR_CROSSED_BOOK')) {
    isBlocked = true;
    reasons.push('FEED_STALE_OR_DISCONNECTED');
  }

  if (bymaLiteGate.gateStatus === 'ABSTAIN') {
    isBlocked = true;
    reasons.push('BYMA_LITE_GATE_ABSTAIN');
  }

  if (walkTheBook.status === 'VALID' || walkTheBook.status === 'DEGRADED') {
    const eqCritical =
      (!walkTheBook.buy.executableFull &&
        Number.isFinite(walkTheBook.buy.coverage) &&
        walkTheBook.buy.coverage < PRETRADE_CRITICAL_COVERAGE_FLOOR) ||
      (!walkTheBook.sell.executableFull &&
        Number.isFinite(walkTheBook.sell.coverage) &&
        walkTheBook.sell.coverage < PRETRADE_CRITICAL_COVERAGE_FLOOR);
    if (eqCritical) {
      isBlocked = true;
      reasons.push('WTB_CRITICAL_COVERAGE_LT_50PCT');
    }
  }

  if (cclLoo.status === 'INVALID' && requiresBimonetaryCcl) {
    isBlocked = true;
    reasons.push('CCL_LOO_INVALID_FOR_BIMONETARY');
  }

  // Reglas deterministas CAUTION
  if (walkTheBook.status === 'DEGRADED' || walkTheBook.status === 'DISABLED_UNSUPPORTED') {
    isCaution = true;
    reasons.push('WTB_DEGRADED_OR_UNSUPPORTED');
  }

  const evaluatedSides: WalkTheBookSideSummary[] = [];
  if (walkTheBook.status === 'VALID' || walkTheBook.status === 'DEGRADED') {
    evaluatedSides.push(walkTheBook.buy, walkTheBook.sell);
    if (walkTheBook.optionBuy !== null) evaluatedSides.push(walkTheBook.optionBuy);
    if (walkTheBook.optionSell !== null) evaluatedSides.push(walkTheBook.optionSell);
  }

  if (evaluatedSides.some((s) => s.isPartialLowerBound)) {
    isCaution = true;
    reasons.push('WTB_PARTIAL_LOWER_BOUND');
  }
  if (evaluatedSides.some((s) => s.level1ConcentrationAlert)) {
    isCaution = true;
    reasons.push('WTB_LEVEL1_CONCENTRATION_GT_70PCT');
  }

  if (cclLoo.status === 'DEGRADED' || (!requiresBimonetaryCcl && cclLoo.status === 'INVALID')) {
    isCaution = true;
    reasons.push('CCL_LOO_DEGRADED');
  }
  if (cclLoo.targetIsOutlier) {
    isCaution = true;
    reasons.push('CCL_TARGET_OUTLIER_GT_3SIGMA');
  }

  if (bymaLiteGate.gateStatus === 'DEGRADED') {
    isCaution = true;
    reasons.push('BYMA_LITE_GATE_DEGRADED');
  }

  let overallStatus: PreTradeOverallStatus;
  if (isBlocked) {
    overallStatus = 'BLOCKED';
  } else if (isCaution) {
    overallStatus = 'CAUTION';
  } else {
    overallStatus = 'CLEAR';
    reasons.push('OK');
  }

  return {
    asOfUtcSec: validAsOfSec,
    timestampUnit: 'UTC_SECONDS',
    symbol,
    marketProfile,
    hasAdr,
    overallStatus,
    reasonCodes: dedupeCodes(reasons),
    walkTheBook,
    cclLoo,
    bymaLiteGate,
    governance: LEVEL_1_PRETRADE_GOVERNANCE,
  };
}

export function toWalkTheBookSideSummaryDto(
  side: WalkTheBookSideSummary,
): WalkTheBookSideSummaryDto {
  return {
    targetQty: toDtoNullable(side.targetQty),
    executedQty: toDtoNullable(side.executedQty),
    coverage: toDtoNullable(side.coverage),
    executableFull: side.executableFull,
    isPartialLowerBound: side.isPartialLowerBound,
    vwapPrice: toDtoNullable(side.vwapPrice),
    arrivalMidPrice: toDtoNullable(side.arrivalMidPrice),
    notionalValue: toDtoNullable(side.notionalValue),
    visibleSlippageBps: toDtoNullable(side.visibleSlippageBps),
    totalCostBps: toDtoNullable(side.totalCostBps),
    level1ConcentrationRatio: toDtoNullable(side.level1ConcentrationRatio),
    level1ConcentrationAlert: side.level1ConcentrationAlert,
  };
}

export function toWalkTheBookGuardrailBlockDto(
  block: WalkTheBookGuardrailBlock,
): WalkTheBookGuardrailBlockDto {
  const emit = block.status === 'VALID' || block.status === 'DEGRADED';
  const emptySideDto: WalkTheBookSideSummaryDto = {
    targetQty: null,
    executedQty: null,
    coverage: null,
    executableFull: false,
    isPartialLowerBound: false,
    vwapPrice: null,
    arrivalMidPrice: null,
    notionalValue: null,
    visibleSlippageBps: null,
    totalCostBps: null,
    level1ConcentrationRatio: null,
    level1ConcentrationAlert: false,
  };

  return {
    available: block.available,
    sourceProvider: block.sourceProvider,
    feedState: block.feedState,
    status: block.status,
    equityTargetQty: emit ? toDtoNullable(block.equityTargetQty) : null,
    equityFeeBps: emit ? toDtoNullable(block.equityFeeBps) : null,
    buy: emit ? toWalkTheBookSideSummaryDto(block.buy) : emptySideDto,
    sell: emit ? toWalkTheBookSideSummaryDto(block.sell) : emptySideDto,
    optionContractSymbol: block.optionContractSymbol,
    optionTargetLots: emit ? toDtoNullable(block.optionTargetLots) : null,
    optionFeeBps: emit ? toDtoNullable(block.optionFeeBps) : null,
    optionContractMultiplier: emit ? toDtoNullable(block.optionContractMultiplier) : null,
    optionBuy: emit && block.optionBuy !== null ? toWalkTheBookSideSummaryDto(block.optionBuy) : null,
    optionSell:
      emit && block.optionSell !== null ? toWalkTheBookSideSummaryDto(block.optionSell) : null,
    reasonCodes: [...block.reasonCodes],
  };
}

/**
 * Frontera única de serialización JSON-safe (`NaN` / `±Infinity` -> `null`) para `PreTradeGuardrailSnapshot`.
 */
export function toPreTradeGuardrailSnapshotDto(
  snapshot: PreTradeGuardrailSnapshot,
): PreTradeGuardrailSnapshotDto {
  return {
    asOfUtcSec: toDtoNullable(snapshot.asOfUtcSec),
    timestampUnit: 'UTC_SECONDS',
    symbol: snapshot.symbol,
    marketProfile: snapshot.marketProfile,
    hasAdr: snapshot.hasAdr,
    overallStatus: snapshot.overallStatus,
    reasonCodes: [...snapshot.reasonCodes],
    walkTheBook: toWalkTheBookGuardrailBlockDto(snapshot.walkTheBook),
    cclLoo: toCclBenchmarkDto(snapshot.cclLoo),
    bymaLiteGate: toBymaLiteIlliquidityDto(snapshot.bymaLiteGate),
    governance: snapshot.governance,
  };
}
