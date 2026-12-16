import type { ExecOrder, ExecPositions, ExecRiskAlert, ExecRule } from '../../api/alpacaExecClient';
import type { OptionChainRow, OptionExpiryGroup } from '../../data/marketData';
import type { V22PromotedBundleDto } from '../../../../src/core/volatility/context/v22PromotedBridge';
import {
  evaluateNetEdge,
  type NetEdgeEvaluationResult,
  type NetEdgeLegInput,
  type NetEdgeStrategyKind,
} from '../../../../src/core/options/netEdgeEvaluator';
import { parseOccSymbol } from '../../../../src/core/execution/occ';
import { parseDecimalToMicros, formatMicrosToDecimal } from '../../../../src/core/execution/decimalMicros';
import type { PriceType } from '../../../../src/core/execution/types';
import type { SpreadRow } from './spreadComparison';

export interface SpreadNetEdgeContext {
  readonly expiration: string;
  readonly daysToExpiry: number;
  readonly rows: readonly OptionChainRow[];
  readonly v22Bundle: V22PromotedBundleDto | null;
  readonly atmIvDec: number;
  readonly rateDec: number;
  readonly divYieldDec: number;
  readonly tradeDate: string;
  readonly isIndex?: boolean;
}

export interface ExecutionOverlayLevelItem {
  readonly id: string;
  readonly price: number;
  readonly kind: 'SHORT_STRIKE' | 'LONG_STRIKE' | 'BREAKEVEN' | 'OCO_TP' | 'OCO_SL' | 'SPOT_TRIGGER';
  readonly label: string;
  readonly sigmaDistance?: number | null;
}

export interface ExecutionOverlayData {
  readonly enabled: boolean;
  readonly ticker: string;
  readonly levels: readonly ExecutionOverlayLevelItem[];
}

export interface V22ConeStrikeSuggestion {
  readonly expiration: string;
  readonly daysToExpiry: number;
  readonly p05Level: number;
  readonly p95Level: number;
  readonly shortPutStrike: number;
  readonly longPutStrike: number;
  readonly shortCallStrike: number;
  readonly longCallStrike: number;
  readonly shortPutSigmaDist: number;
  readonly shortCallSigmaDist: number;
  readonly strategyType: 'IRON_CONDOR';
}

const ET_DATE_FMT = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

export function todayEtCalendarDate(nowMs = Date.now()): string {
  return ET_DATE_FMT.format(new Date(nowMs));
}

function mapSpreadRowKind(row: SpreadRow): NetEdgeStrategyKind {
  if (row.kind === 'IRON_CONDOR') return 'IRON_CONDOR';
  if (row.kind === 'BULL_PUT_SPREAD' || row.kind === 'BEAR_CALL_SPREAD') return 'VERTICAL_CREDIT';
  return 'VERTICAL_DEBIT';
}

export function evaluateSpreadRowNetEdge(
  row: SpreadRow,
  spot: number,
  multiplier: number,
  ctx: SpreadNetEdgeContext,
): NetEdgeEvaluationResult | null {
  if (!Number.isFinite(spot) || spot <= 0 || !Number.isFinite(multiplier) || multiplier <= 0) {
    return null;
  }
  const legs: NetEdgeLegInput[] = [];
  for (const leg of row.legs) {
    const rowQuote = ctx.rows.find((item) => Math.abs(item.strike - leg.strike) < 1e-6);
    if (!rowQuote) return null;
    const isCall = leg.contractType === 'call';
    const rawBid = isCall ? rowQuote.callBid : rowQuote.putBid;
    const rawAsk = isCall ? rowQuote.callAsk : rowQuote.putAsk;
    const rawIv = isCall ? rowQuote.callIV : rowQuote.putIV;
    if (!Number.isFinite(rawBid) || !Number.isFinite(rawAsk) || rawAsk <= 0 || rawBid < 0 || rawBid > rawAsk) {
      return null;
    }
    legs.push({
      symbol: isCall ? rowQuote.callTicker : rowQuote.putTicker,
      contractType: isCall ? 'C' : 'P',
      side: leg.quantity > 0 ? 'buy' : 'sell',
      ratioQty: Math.abs(leg.quantity),
      strike: leg.strike,
      expiration: ctx.expiration,
      dte: ctx.daysToExpiry,
      bid: rawBid,
      ask: rawAsk,
      bidSize: null,
      askSize: null,
      iv: Number.isFinite(rawIv) && rawIv > 0 ? rawIv / 100 : null,
      ...(ctx.isIndex !== undefined ? { isIndex: ctx.isIndex } : {}),
    });
  }

  const premMicros = Number.isFinite(row.premium) ? BigInt(Math.round(row.premium * 1_000_000)) : null;
  const limitNetDebitMicros =
    premMicros === null ? null : row.mode === 'CREDIT' ? -premMicros : premMicros;

  return evaluateNetEdge({
    strategyKind: mapSpreadRowKind(row),
    legs,
    spot,
    multiplier,
    qty: 1,
    tradeDate: ctx.tradeDate,
    limitNetDebitMicros,
    rate: Number.isFinite(ctx.rateDec) ? ctx.rateDec : 0,
    dividendYield: Number.isFinite(ctx.divYieldDec) ? ctx.divYieldDec : 0,
    marketIvAtm: Number.isFinite(ctx.atmIvDec) && ctx.atmIvDec > 0 ? ctx.atmIvDec : null,
    v22: ctx.v22Bundle ? { bundle: ctx.v22Bundle, regimeLabel: ctx.v22Bundle.regimeLabel } : null,
  });
}

export function evaluateQuotedTab5NetEdge(params: {
  readonly structureId: string;
  readonly quotedLegs: readonly {
    readonly leg: { readonly type: 'C' | 'P'; readonly side: 1 | -1; readonly ratio: number; readonly K: number };
    readonly row: OptionChainRow;
    readonly price: number;
  }[];
  readonly activeExpiry: OptionExpiryGroup | null;
  readonly spot: number;
  readonly multiplier: number;
  readonly v22Bundle: V22PromotedBundleDto | null;
  readonly atmIvDec: number;
  readonly rateDec: number;
  readonly divYieldDec: number;
  readonly tradeDate: string;
}): NetEdgeEvaluationResult | null {
  const { structureId, quotedLegs, activeExpiry, spot, multiplier } = params;
  if (!activeExpiry || quotedLegs.length < 1 || quotedLegs.length > 4 || !Number.isFinite(spot) || spot <= 0) {
    return null;
  }
  const hasMultipleRatios = quotedLegs.some((q) => q.leg.ratio > 1);
  if (hasMultipleRatios) {
    // 1x2x1 ratios/butterflies are outside pure defined-risk 1:1 vertical/condor evaluation.
    return null;
  }
  const legs: NetEdgeLegInput[] = [];
  for (const { leg, row } of quotedLegs) {
    const isCall = leg.type === 'C';
    const rawBid = isCall ? row.callBid : row.putBid;
    const rawAsk = isCall ? row.callAsk : row.putAsk;
    const rawIv = isCall ? row.callIV : row.putIV;
    if (!Number.isFinite(rawBid) || !Number.isFinite(rawAsk) || rawAsk <= 0 || rawBid < 0 || rawBid > rawAsk) {
      return null;
    }
    legs.push({
      symbol: isCall ? row.callTicker : row.putTicker,
      contractType: leg.type,
      side: leg.side > 0 ? 'buy' : 'sell',
      ratioQty: leg.ratio,
      strike: leg.K,
      expiration: activeExpiry.expiryDate,
      dte: activeExpiry.daysToExpiry,
      bid: rawBid,
      ask: rawAsk,
      bidSize: null,
      askSize: null,
      iv: Number.isFinite(rawIv) && rawIv > 0 ? rawIv / 100 : null,
    });
  }

  let strategyKind: NetEdgeStrategyKind = 'VERTICAL_DEBIT';
  if (legs.length === 1) {
    strategyKind = 'LONG_SINGLE';
  } else if (structureId.includes('IRON_CONDOR') || legs.length === 4) {
    strategyKind = 'IRON_CONDOR';
  } else if (legs.some((l) => l.side === 'sell') && legs.some((l) => l.side === 'buy')) {
    const netSign = quotedLegs.reduce((acc, q) => acc + q.leg.side * q.leg.ratio * q.price, 0);
    strategyKind = netSign < 0 ? 'VERTICAL_CREDIT' : 'VERTICAL_DEBIT';
  }

  return evaluateNetEdge({
    strategyKind,
    legs,
    spot,
    multiplier,
    qty: 1,
    tradeDate: params.tradeDate,
    rate: Number.isFinite(params.rateDec) ? params.rateDec : 0,
    dividendYield: Number.isFinite(params.divYieldDec) ? params.divYieldDec : 0,
    marketIvAtm: Number.isFinite(params.atmIvDec) && params.atmIvDec > 0 ? params.atmIvDec : null,
    v22: params.v22Bundle ? { bundle: params.v22Bundle, regimeLabel: params.v22Bundle.regimeLabel } : null,
  });
}

export function suggestOcoDraftPreset(
  priceType: PriceType | null | undefined,
  premiumAbs: number | string | null | undefined,
): { readonly tpLimitAbs: string; readonly slTriggerAbs: string; readonly label: string } | null {
  if (priceType !== 'CREDIT') return null;
  const micros =
    typeof premiumAbs === 'number'
      ? Number.isFinite(premiumAbs) && premiumAbs > 0
        ? BigInt(Math.round(premiumAbs * 1_000_000))
        : null
      : typeof premiumAbs === 'string'
        ? parseDecimalToMicros(premiumAbs)
        : null;
  if (micros === null || micros <= 0n) return null;
  const tpMicros = micros / 2n;
  const slMicros = micros * 2n;
  const tpLimitAbs = formatMicrosToDecimal(tpMicros);
  const slTriggerAbs = formatMicrosToDecimal(slMicros);
  return {
    tpLimitAbs,
    slTriggerAbs,
    label: `TP 50% crédito ($${tpLimitAbs}) · SL 2× crédito ($${slTriggerAbs})`,
  };
}

export function computeV22StrikeSigmaDistance(
  strike: number,
  spot: number | null | undefined,
  horizonSigma: number | null | undefined,
): number | null {
  if (
    spot === null ||
    spot === undefined ||
    horizonSigma === null ||
    horizonSigma === undefined ||
    !Number.isFinite(strike) ||
    !Number.isFinite(spot) ||
    !Number.isFinite(horizonSigma) ||
    strike <= 0 ||
    spot <= 0 ||
    horizonSigma <= 0
  ) {
    return null;
  }
  return Math.abs(Math.log(strike / spot)) / horizonSigma;
}

export function sortExpiriesForV22Cone(
  expiries: readonly OptionExpiryGroup[],
  v22: V22PromotedBundleDto | null | undefined,
): readonly OptionExpiryGroup[] {
  const h2Usable =
    v22 != null && !v22.h2.staleness_flag && v22.h2.value !== null && v22.h2.value > 0;
  const h5Usable =
    v22 != null && !v22.h5.staleness_flag && v22.h5.value !== null && v22.h5.value > 0;
  const targetCalDays = h5Usable ? 7 : h2Usable ? 3 : 7;
  return expiries
    .filter((exp) => Number.isFinite(exp.daysToExpiry) && exp.daysToExpiry >= 1)
    .sort((a, b) => Math.abs(a.daysToExpiry - targetCalDays) - Math.abs(b.daysToExpiry - targetCalDays));
}

export function suggestStrikesOutsideV22Cone(params: {
  readonly v22: V22PromotedBundleDto | null | undefined;
  readonly expiry: OptionExpiryGroup | null | undefined;
  readonly spot: number | null | undefined;
}): V22ConeStrikeSuggestion | null {
  const { v22, expiry, spot } = params;
  if (
    !v22 ||
    (v22.status !== 'VALID' && v22.status !== 'DEGRADED') ||
    !expiry ||
    expiry.rows.length < 4 ||
    spot === null ||
    spot === undefined ||
    !Number.isFinite(spot) ||
    spot <= 0
  ) {
    return null;
  }
  const estSessions = Math.max(1, Math.round((expiry.daysToExpiry * 252) / 365));
  const useH2 = estSessions <= 2 && !v22.h2.staleness_flag && v22.h2.value !== null && v22.h2.value > 0;
  const dto = useH2 ? v22.h2 : v22.h5;
  if (dto.staleness_flag || dto.value === null || !(dto.value > 0)) return null;
  const horizonDays = useH2 ? 2 : 5;
  const sigma = Math.sqrt(horizonDays * dto.value);
  const q05 = dto.gauss_quantiles.find((q) => Math.abs(q.probability - 0.05) < 1e-6)?.price ?? null;
  const q95 = dto.gauss_quantiles.find((q) => Math.abs(q.probability - 0.95) < 1e-6)?.price ?? null;
  if (q05 === null || q95 === null || !Number.isFinite(q05) || !Number.isFinite(q95) || q05 >= q95) {
    return null;
  }

  const putCandidates = expiry.rows
    .filter((r) => Number.isFinite(r.strike) && r.strike > 0 && r.putTicker !== '' && r.putAsk > 0 && r.putBid >= 0 && r.putBid <= r.putAsk)
    .sort((a, b) => a.strike - b.strike);
  const callCandidates = expiry.rows
    .filter((r) => Number.isFinite(r.strike) && r.strike > 0 && r.callTicker !== '' && r.callAsk > 0 && r.callBid >= 0 && r.callBid <= r.callAsk)
    .sort((a, b) => a.strike - b.strike);
  if (putCandidates.length < 2 || callCandidates.length < 2) return null;

  // Short strikes must carry a strictly positive bid; long OTM wings may have bid === 0 with ask > 0.
  const shortPutIdx = [...putCandidates]
    .reverse()
    .findIndex((r) => r.strike <= q05 && r.strike < spot && r.putBid > 0);
  const resolvedShortPut =
    shortPutIdx === -1 ? null : putCandidates[putCandidates.length - 1 - shortPutIdx] ?? null;
  const shortPutPos = resolvedShortPut ? putCandidates.indexOf(resolvedShortPut) : -1;
  const longPut = shortPutPos > 0 ? putCandidates[shortPutPos - 1] ?? null : null;

  const shortCallPos = callCandidates.findIndex((r) => r.strike >= q95 && r.strike > spot && r.callBid > 0);
  const resolvedShortCall = shortCallPos === -1 ? null : callCandidates[shortCallPos] ?? null;
  const longCall =
    shortCallPos >= 0 && shortCallPos + 1 < callCandidates.length
      ? callCandidates[shortCallPos + 1] ?? null
      : null;

  if (!resolvedShortPut || !longPut || !resolvedShortCall || !longCall) return null;
  if (!(longPut.strike < resolvedShortPut.strike && resolvedShortPut.strike < resolvedShortCall.strike && resolvedShortCall.strike < longCall.strike)) {
    return null;
  }

  const shortPutSigmaDist = computeV22StrikeSigmaDistance(resolvedShortPut.strike, spot, sigma);
  const shortCallSigmaDist = computeV22StrikeSigmaDistance(resolvedShortCall.strike, spot, sigma);
  if (shortPutSigmaDist === null || shortCallSigmaDist === null) return null;

  return {
    expiration: expiry.expiryDate,
    daysToExpiry: expiry.daysToExpiry,
    p05Level: q05,
    p95Level: q95,
    shortPutStrike: resolvedShortPut.strike,
    longPutStrike: longPut.strike,
    shortCallStrike: resolvedShortCall.strike,
    longCallStrike: longCall.strike,
    shortPutSigmaDist,
    shortCallSigmaDist,
    strategyType: 'IRON_CONDOR',
  };
}

export function buildExecutionOverlayFromState(params: {
  readonly enabled: boolean;
  readonly ticker: string;
  readonly spot: number | null | undefined;
  readonly horizonSigma: number | null | undefined;
  readonly positions: ExecPositions | null;
  readonly orders: readonly ExecOrder[] | null;
  readonly rules: readonly ExecRule[] | null;
  readonly riskAlerts?: readonly ExecRiskAlert[] | null;
}): ExecutionOverlayData | null {
  if (!params.enabled) return null;
  const cleanTicker = params.ticker.trim().toUpperCase();
  if (cleanTicker === '') return null;
  const levels: ExecutionOverlayLevelItem[] = [];
  const seen = new Set<string>();
  const pushLevel = (item: ExecutionOverlayLevelItem): void => {
    if (!Number.isFinite(item.price) || item.price <= 0) return;
    if (seen.has(item.id)) return;
    seen.add(item.id);
    levels.push(item);
  };

  const matchingCombos = (params.positions?.combos ?? []).filter((combo) => combo.underlying === cleanTicker);
  const matchingStrategyIds = new Set(matchingCombos.map((c) => c.strategyId));

  for (const combo of matchingCombos) {
    for (const leg of combo.legs) {
      const parsed = parseOccSymbol(leg.symbol);
      if (!parsed) continue;
      const strike = Number(parsed.strikeMicros) / 1_000_000;
      const isShort = leg.side === 'sell';
      const sigmaDist = isShort ? computeV22StrikeSigmaDistance(strike, params.spot, params.horizonSigma) : null;
      pushLevel({
        id: `pos:${combo.strategyId}:${leg.symbol}:${leg.side}`,
        price: strike,
        kind: isShort ? 'SHORT_STRIKE' : 'LONG_STRIKE',
        label: `${isShort ? 'SHORT' : 'LONG'} ${parsed.optionType} $${strike.toFixed(0)}${sigmaDist !== null ? ` · ${sigmaDist.toFixed(2)}σ` : ''}`,
        sigmaDistance: sigmaDist,
      });
    }
    const entryNetSigned = combo.entryNetPriceSigned == null ? null : Number(combo.entryNetPriceSigned);
    if (entryNetSigned !== null && Number.isFinite(entryNetSigned) && entryNetSigned !== 0) {
      const parsedLegs = combo.legs.flatMap((l) => {
        const p = parseOccSymbol(l.symbol);
        return p ? [{ side: l.side, optionType: p.optionType, strike: Number(p.strikeMicros) / 1_000_000 }] : [];
      });
      const shortPuts = parsedLegs.filter((l) => l.side === 'sell' && l.optionType === 'P').map((l) => l.strike);
      const shortCalls = parsedLegs.filter((l) => l.side === 'sell' && l.optionType === 'C').map((l) => l.strike);
      const longPuts = parsedLegs.filter((l) => l.side === 'buy' && l.optionType === 'P').map((l) => l.strike);
      const longCalls = parsedLegs.filter((l) => l.side === 'buy' && l.optionType === 'C').map((l) => l.strike);
      const [shortPut0] = shortPuts;
      const [shortCall0] = shortCalls;
      const [longPut0] = longPuts;
      const [longCall0] = longCalls;

      if (entryNetSigned > 0) {
        if (shortPuts.length === 1 && shortCalls.length === 0 && shortPut0 !== undefined) {
          const be = shortPut0 - entryNetSigned;
          pushLevel({ id: `be:${combo.strategyId}:p`, price: be, kind: 'BREAKEVEN', label: `BE $${be.toFixed(2)}` });
        } else if (shortCalls.length === 1 && shortPuts.length === 0 && shortCall0 !== undefined) {
          const be = shortCall0 + entryNetSigned;
          pushLevel({ id: `be:${combo.strategyId}:c`, price: be, kind: 'BREAKEVEN', label: `BE $${be.toFixed(2)}` });
        } else if (shortPuts.length === 1 && shortCalls.length === 1 && shortPut0 !== undefined && shortCall0 !== undefined) {
          const beLow = shortPut0 - entryNetSigned;
          const beHigh = shortCall0 + entryNetSigned;
          pushLevel({ id: `be:${combo.strategyId}:ic-low`, price: beLow, kind: 'BREAKEVEN', label: `BE Inf $${beLow.toFixed(2)}` });
          pushLevel({ id: `be:${combo.strategyId}:ic-high`, price: beHigh, kind: 'BREAKEVEN', label: `BE Sup $${beHigh.toFixed(2)}` });
        }
      } else {
        const debitPaid = -entryNetSigned;
        if (longCalls.length === 1 && longPuts.length === 0 && longCall0 !== undefined) {
          const be = longCall0 + debitPaid;
          pushLevel({ id: `be:${combo.strategyId}:dc`, price: be, kind: 'BREAKEVEN', label: `BE $${be.toFixed(2)}` });
        } else if (longPuts.length === 1 && longCalls.length === 0 && longPut0 !== undefined) {
          const be = longPut0 - debitPaid;
          if (be > 0) {
            pushLevel({ id: `be:${combo.strategyId}:dp`, price: be, kind: 'BREAKEVEN', label: `BE $${be.toFixed(2)}` });
          }
        }
      }
    }
  }

  for (const order of params.orders ?? []) {
    const orderLegs = order.legs ?? [];
    const belongsToTicker = orderLegs.some((leg) => parseOccSymbol(leg.symbol)?.underlying === cleanTicker)
      || order.symbol === cleanTicker;
    if (!belongsToTicker) continue;
    const statusStr = order.state ?? order.status ?? '';
    if (statusStr === 'FILLED' || statusStr === 'CANCELED' || statusStr === 'EXPIRED' || statusStr === 'REJECTED') {
      continue;
    }
    for (const leg of orderLegs) {
      const parsed = parseOccSymbol(leg.symbol);
      if (!parsed) continue;
      const strike = Number(parsed.strikeMicros) / 1_000_000;
      const isShort = leg.side === 'sell';
      pushLevel({
        id: `ord:${order.orderId}:${leg.symbol}:${leg.side}`,
        price: strike,
        kind: isShort ? 'SHORT_STRIKE' : 'LONG_STRIKE',
        label: `ORD ${isShort ? 'SHORT' : 'LONG'} ${parsed.optionType} $${strike.toFixed(0)}`,
        sigmaDistance: isShort ? computeV22StrikeSigmaDistance(strike, params.spot, params.horizonSigma) : null,
      });
    }
  }

  for (const rule of params.rules ?? []) {
    const isEnabled = rule.enabled === true || rule.enabled === 1;
    const belongsToTicker = matchingStrategyIds.has(rule.strategy_id);
    if (!isEnabled || !belongsToTicker) continue;
    if (rule.structural_level !== null && rule.structural_anchor !== null) {
      const price = Number(rule.structural_level);
      if (Number.isFinite(price) && price > 0) {
        pushLevel({
          id: `rule:${rule.rule_id}:struct`,
          price,
          kind: rule.ruleKind === 'SPOT_TRIGGER' ? 'SPOT_TRIGGER' : 'OCO_SL',
          label: `${rule.ruleKind === 'SPOT_TRIGGER' ? 'SPOT TRIG' : 'STRUCT'} ${rule.structural_anchor} $${price.toFixed(2)}`,
        });
      }
    }
  }

  return levels.length > 0 ? { enabled: true, ticker: cleanTicker, levels } : null;
}
