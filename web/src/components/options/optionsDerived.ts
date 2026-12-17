import type {
  ArOptionContractDto,
  ArOptionExpiryDto,
  ArOptionsQuantEnginesDto,
  ArOptionsResponse,
  SerializedTerminalEnginesDto,
  UsSnapshotResponseDto,
} from '../../data/liveTypes';
import {
  type OptionChainRow,
  type OptionExpiryGroup,
  fmtNum,
} from '../../data/marketData';
import {
  DEFAULT_MIN_SPREAD_DEBIT,
  type LiquiditySemaphore,
} from '../../../../src/core/options/verticalSpreads';
import {
  type Evaluation, type Market, type PricedLeg, type Strategy, type StrategyFamilyId,
  atmIv, candidatesForGoal, fk, generateCandidates, greeksOptionCanonical, nearTarget, pricingDays,
  rankStrategies, resolveDefaultExerciseStyle,
} from './engine';
export * from '../../../../src/core/options/planningEngine';

export interface VisualPayoffCardData {
  id: string;
  title: string;
  subtitle: string;
  note?: string;
  family: StrategyFamilyId;
  bias: 'Alcista' | 'Lateral' | 'Bajista' | 'Se mueve';
  mode: 'familia' | 'objetivo' | 'both';
  yLabels: [string, string, string];
  xLabels: string[];
  breakevenLabels?: { xPct: number; label: string }[];
  targetLinePct?: number;
  spotLinePct: number;
  points: { x: number; y: number }[];
  metrics: {
    label1: string;
    val1: string;
    color1: 'green' | 'white';
    label2: string;
    val2: string;
    color2: 'red' | 'white';
    label3: string;
    val3: string;
    color3: 'green' | 'red' | 'white';
    label4: string;
    val4: string;
  };
  netPrice: number;
  pricedLegs: PricedLeg[];
  bidAskPctOfMid?: number;
  liquiditySemaphore?: LiquiditySemaphore;
}

export interface StrategyComparisonRow {
  id: string;
  name: string;
  tag?: string;
  desc: string;
  caja: string;
  cajaNum: number;
  maxGan: string;
  maxPerd: string;
  ganaPierde: string;
  crece: string;
  prob: string;
  delta: string;
  porDia: string;
  relacion: string;
  empates: [string, string?];
  pricedLegs: PricedLeg[];
  bidAskPctOfMid?: number;
  liquiditySemaphore?: LiquiditySemaphore;
}

export interface SpreadLadderRow {
  base: string;
  strikeNum: number;
  c4: number;
  c3: number;
  c2: number;
  c1: number;
  p1: number;
  p2: number;
  p3: number;
  p4: number;
  spotMarkerAfter?: string;
  sigmaMarkerAfter?: string;
}

function mapEngineFamilyToUi(ev: Evaluation): { family: StrategyFamilyId; bias: VisualPayoffCardData['bias'] } {
  const f = ev.strategy.family;
  if (f === 'Bull spread') return { family: 'bull_spread', bias: 'Alcista' };
  if (f === 'Bear spread') return { family: 'bear_spread', bias: 'Bajista' };
  if (f === 'Mariposa') return { family: 'mariposas', bias: 'Lateral' };
  if (f === 'Cóndor') return { family: 'condores', bias: 'Lateral' };
  if (f === 'Cono') return { family: 'conos', bias: 'Se mueve' };
  if (f === 'Cuña') return { family: 'cunas', bias: 'Se mueve' };
  if (f === 'Calendario') return { family: 'calendarios', bias: 'Lateral' };
  const firstLeg = ev.legs[0];
  if (firstLeg?.type === 'P') return { family: 'compradas', bias: 'Bajista' };
  return { family: 'compradas', bias: 'Alcista' };
}

function isFamilyMatch(cardFamily: StrategyFamilyId, selected: StrategyFamilyId): boolean {
  if (selected === 'calendarios') return cardFamily === 'calendarios';
  if (selected === 'sugeridas') return true;
  if (cardFamily === selected) return true;
  return false;
}

export function buildCalendarStrategies(
  mkt: Market,
  expiries: readonly OptionExpiryGroup[] = [],
): Strategy[] {
  if (!Number.isFinite(mkt.spot) || mkt.spot <= 0 || mkt.strikes.length === 0) {
    return [];
  }
  const farExpiries = expiries
    .filter((e) => e.id !== mkt.expiryCode && e.daysToExpiry > mkt.days)
    .sort((a, b) => a.daysToExpiry - b.daysToExpiry);
  const farExp = farExpiries[0];
  if (!farExp) {
    return [];
  }

  const farStrikeSet = new Set(farExp.rows.map((r) => r.strike));
  const sharedNearAtm = [...new Set(mkt.strikes)]
    .filter((k) => Number.isFinite(k) && k > 0 && (farStrikeSet.size === 0 || farStrikeSet.has(k)))
    .sort((a, b) => a - b);

  const candidateStrikes = sharedNearAtm;

  const out: Strategy[] = [];
  for (const k of candidateStrikes) {
    for (const type of ['C', 'P'] as const) {
      out.push({
        id: `cal-${type}-${k}-${mkt.expiryCode}-${farExp.id}`,
        family: 'Calendario',
        name: `Calendario ${type === 'C' ? 'calls' : 'puts'} ${fk(k)} (${mkt.days}d/${farExp.daysToExpiry}d)`,
        desc: `Vendés corto (${mkt.expiryLabel}) y comprás largo (${farExp.label}) en la misma base para capturar diferencial de Theta`,
        legs: [
          {
            side: -1,
            type,
            K: k,
            ratio: 1,
            expiryCode: mkt.expiryCode,
            expiryLabel: mkt.expiryLabel,
            days: mkt.days,
          },
          {
            side: 1,
            type,
            K: k,
            ratio: 1,
            expiryCode: farExp.id,
            expiryLabel: farExp.label,
            days: farExp.daysToExpiry,
          },
        ],
      });
    }
  }
  return out;
}

function buildStrategyPool(
  mkt: Market,
  strategyMode: 'familia' | 'objetivo',
  selectedFamily: StrategyFamilyId,
  marketBias: 'Alcista' | 'Lateral' | 'Bajista' | 'Se mueve',
  targetPrice: number,
  expiries: readonly OptionExpiryGroup[] = [],
): Strategy[] {
  if (selectedFamily === 'calendarios' && strategyMode === 'familia') {
    return buildCalendarStrategies(mkt, expiries);
  }
  if (strategyMode === 'objetivo') {
    const goalSpot = Number.isFinite(targetPrice) && targetPrice > 0 ? targetPrice : mkt.spot;
    return [
      ...candidatesForGoal(mkt, { mode: 'precio', price: goalSpot, range: null, move: null }),
      ...candidatesForGoal(mkt, {
        mode: 'rango',
        price: null,
        range: [mkt.spot * 0.93, mkt.spot * 1.07],
        move: null,
      }),
    ];
  }

  if (selectedFamily === 'mariposas' || selectedFamily === 'condores') {
    return candidatesForGoal(mkt, {
      mode: 'rango',
      price: null,
      range: [mkt.spot * 0.92, mkt.spot * 1.08],
      move: null,
    });
  }
  if (selectedFamily === 'conos' || selectedFamily === 'cunas') {
    return candidatesForGoal(mkt, {
      mode: 'mueve',
      price: null,
      range: null,
      move: mkt.spot * 0.12,
    });
  }
  if (selectedFamily === 'bear_spread') {
    return generateCandidates(mkt, mkt.spot * 0.85);
  }
  if (selectedFamily === 'bull_spread' || selectedFamily === 'compradas') {
    return generateCandidates(mkt, marketBias === 'Bajista' ? mkt.spot * 0.85 : mkt.spot * 1.15);
  }

  const biasTarget =
    marketBias === 'Bajista'
      ? mkt.spot * 0.88
      : marketBias === 'Alcista'
      ? mkt.spot * 1.12
      : mkt.spot;
  const pool: Strategy[] = [];
  if (marketBias === 'Lateral') {
    pool.push(
      ...candidatesForGoal(mkt, {
        mode: 'rango',
        price: null,
        range: [mkt.spot * 0.92, mkt.spot * 1.08],
        move: null,
      })
    );
  } else if (marketBias === 'Se mueve') {
    pool.push(
      ...candidatesForGoal(mkt, {
        mode: 'mueve',
        price: null,
        range: null,
        move: mkt.spot * 0.12,
      })
    );
  }
  pool.push(...generateCandidates(mkt, biasTarget));
  return pool;
}

export function buildLiveStrategyCardsAndRows(
  mkt: Market,
  opts: {
    strategyMode: 'familia' | 'objetivo';
    selectedFamily: StrategyFamilyId;
    marketBias: 'Alcista' | 'Lateral' | 'Bajista' | 'Se mueve';
    targetPrice: number;
    probabilityWeight?: number;
    maxRiskInput?: string;
    expiries?: readonly OptionExpiryGroup[];
  }
): { cards: VisualPayoffCardData[]; rows: StrategyComparisonRow[] } {
  const sig = atmIv(mkt.days, mkt.snapshot);
  if (!Number.isFinite(mkt.spot) || mkt.spot <= 0 || mkt.strikes.length < 3 || !Number.isFinite(sig) || sig <= 0) {
    return { cards: [], rows: [] };
  }

  const evalSpot =
    opts.strategyMode === 'objetivo' && Number.isFinite(opts.targetPrice) && opts.targetPrice > 0
      ? opts.targetPrice
      : opts.marketBias === 'Bajista'
      ? mkt.spot * 0.9
      : opts.marketBias === 'Alcista'
      ? mkt.spot * 1.1
      : mkt.spot;

  const rawStrategies = buildStrategyPool(
    nearTarget(mkt, evalSpot),
    opts.strategyMode,
    opts.selectedFamily,
    opts.marketBias,
    evalSpot,
    opts.expiries ?? [],
  );

  const evaluated = rankStrategies(mkt, rawStrategies, evalSpot, opts.probabilityWeight ?? 55, opts.maxRiskInput ?? 'sin tope')
    .filter(ev => opts.strategyMode !== 'familia' || isFamilyMatch(mapEngineFamilyToUi(ev).family, opts.selectedFamily));

  const loPrice = mkt.spot * 0.78;
  const hiPrice = mkt.spot * 1.24;
  const xRange = Math.max(1e-6, hiPrice - loPrice);
  const spotLinePct = Math.max(5, Math.min(95, ((mkt.spot - loPrice) / xRange) * 100));
  const targetLinePct =
    opts.strategyMode === 'objetivo' && Number.isFinite(opts.targetPrice) && opts.targetPrice > 0
      ? Math.max(5, Math.min(95, ((opts.targetPrice - loPrice) / xRange) * 100))
      : undefined;

  const currencyPrefix = mkt.currencyPrefix ?? (mkt.market === 'US' ? 'US$' : '$');
  const cards: VisualPayoffCardData[] = evaluated.slice(0, 6).map((ev) => {
    const mapped = mapEngineFamilyToUi(ev);
    const sampleSpots: number[] = [];
    const nPts = 24;
    for (let i = 0; i <= nPts; i += 1) {
      sampleSpots.push(loPrice + (xRange * i) / nPts);
    }
    const rawPnls = sampleSpots.map((s) => ev.pnl(s));
    const maxAbsPnl = Math.max(...rawPnls.map((v) => (Number.isFinite(v) ? Math.abs(v) : 0)), 1);
    const points = sampleSpots.map((s, i) => {
      const p = rawPnls[i] ?? 0;
      const xPct = ((s - loPrice) / xRange) * 100;
      const yNorm = Math.max(-0.98, Math.min(0.98, p / maxAbsPnl));
      return { x: xPct, y: yNorm };
    });

    const yTop = currencyPrefix + fmtNum(maxAbsPnl, mkt.market === 'US' ? 2 : 0);
    const yBot = '-' + yTop;

    const breakevenLabels = ev.breakevens
      .filter((be) => Number.isFinite(be) && be > loPrice && be < hiPrice)
      .slice(0, 2)
      .map((be) => ({
        xPct: ((be - loPrice) / xRange) * 100,
        label: fk(be),
      }));

    const maxGainLabel =
      ev.maxGain === null
        ? 'Ilimitada'
        : `${currencyPrefix}${fmtNum(ev.maxGain / 1000, 1)}k`;
    const maxLossLabel =
      ev.maxLoss === null
        ? 'Ilimitada'
        : `-${currencyPrefix}${fmtNum(ev.maxLoss / 1000, 1)}k`;
    const rewardRisk =
      ev.maxGain !== null && ev.maxLoss !== null && ev.maxLoss > 0
        ? `${fmtNum(ev.maxGain / ev.maxLoss, 2)}x`
        : '—';

    return {
      id: ev.strategy.id,
      title: ev.strategy.name,
      subtitle: ev.strategy.desc,
      family: mapped.family,
      bias: mapped.bias,
      mode: 'both',
      yLabels: [yTop, '0', yBot],
      xLabels: [0, 0.33, 0.66, 1].map((f) => `${currencyPrefix}${fk(loPrice + xRange * f)}`),
      ...(breakevenLabels.length > 0 ? { breakevenLabels } : {}),
      ...(targetLinePct !== undefined ? { targetLinePct } : {}),
      spotLinePct,
      points,
      metrics: {
        label1: 'máx gan',
        val1: maxGainLabel,
        color1: 'green',
        label2: 'máx pérd',
        val2: maxLossLabel,
        color2: 'red',
        label3: 'relación',
        val3: rewardRisk,
        color3: ev.cash >= 0 ? 'green' : 'white',
        label4: 'prob',
        val4: Number.isFinite(ev.pop) ? `${fmtNum(ev.pop * 100, 0)}%` : '—',
      },
      netPrice: Math.abs(ev.cash) / (ev.legs[0]?.multiplier ?? NaN),
      pricedLegs: ev.legs,
      bidAskPctOfMid: ev.bidAskPctOfMid,
      liquiditySemaphore: ev.liquiditySemaphore,
    };
  });

  const rows: StrategyComparisonRow[] = evaluated.slice(0, 8).map((ev) => {
    const netDelta = ev.legs.reduce(
      (acc, l) => acc + l.side * l.ratio * l.multiplier * l.delta,
      0
    );
    const netTheta = ev.legs.reduce(
      (acc, l) => acc + l.side * l.ratio * l.multiplier * l.thetaDay,
      0
    );
    const ratio =
      ev.maxGain !== null && ev.maxLoss !== null && ev.maxLoss > 0
        ? `${fmtNum(ev.maxGain / ev.maxLoss, 2)}x`
        : '—';
    const gainVsCash =
      ev.maxGain !== null && Math.abs(ev.cash) > 100
        ? `${fmtNum((ev.maxGain / Math.abs(ev.cash)) * 100, 0)}%`
        : '—';

    const be0 = ev.breakevens[0] !== undefined ? fk(ev.breakevens[0]) : '—';
    const be1 = ev.breakevens[1] !== undefined ? fk(ev.breakevens[1]) : undefined;

    return {
      id: `row-${ev.strategy.id}`,
      name: ev.strategy.name,
      tag: `${ev.legs.length}P`,
      desc: ev.strategy.desc,
      caja: fmtNum(ev.cash, 0),
      cajaNum: ev.cash,
      maxGan: ev.maxGain === null ? 'ilim.' : fmtNum(ev.maxGain, 0),
      maxPerd: ev.maxLoss === null ? 'ilim.' : `-${fmtNum(ev.maxLoss, 0)}`,
      ganaPierde: ratio,
      crece: gainVsCash,
      prob: Number.isFinite(ev.pop) ? `${fmtNum(ev.pop * 100, 0)}%` : '—',
      delta: Number.isFinite(netDelta) ? fmtNum(netDelta, 0) : '—',
      porDia: Number.isFinite(netTheta) ? fmtNum(netTheta, 0) : '—',
      relacion: ratio,
      empates: be1 !== undefined ? [be0, be1] : [be0],
      pricedLegs: ev.legs,
      bidAskPctOfMid: ev.bidAskPctOfMid,
      liquiditySemaphore: ev.liquiditySemaphore,
    };
  });

  return { cards, rows };
}

function callSpreadRatio(baseRow: OptionChainRow, longIdxRow: OptionChainRow | undefined): number {
  if (!longIdxRow) return Number.NaN;
  if (
    !Number.isFinite(baseRow.callBid) ||
    baseRow.callBid <= 0 ||
    !Number.isFinite(baseRow.callAsk) ||
    baseRow.callAsk < baseRow.callBid ||
    !Number.isFinite(longIdxRow.callBid) ||
    longIdxRow.callBid <= 0 ||
    !Number.isFinite(longIdxRow.callAsk) ||
    longIdxRow.callAsk < longIdxRow.callBid
  ) {
    return Number.NaN;
  }
  const width = Math.abs(longIdxRow.strike - baseRow.strike);
  const debit = baseRow.callAsk - longIdxRow.callBid;
  if (!Number.isFinite(width) || !Number.isFinite(debit) || width <= 0 || debit < DEFAULT_MIN_SPREAD_DEBIT - 1e-12) {
    return Number.NaN;
  }
  const r = width / debit;
  return Number.isFinite(r) && r > 0 && r < 50 ? r : Number.NaN;
}

function putSpreadRatio(baseRow: OptionChainRow, longIdxRow: OptionChainRow | undefined): number {
  if (!longIdxRow) return Number.NaN;
  if (
    !Number.isFinite(longIdxRow.putBid) ||
    longIdxRow.putBid <= 0 ||
    !Number.isFinite(longIdxRow.putAsk) ||
    longIdxRow.putAsk < longIdxRow.putBid ||
    !Number.isFinite(baseRow.putBid) ||
    baseRow.putBid <= 0 ||
    !Number.isFinite(baseRow.putAsk) ||
    baseRow.putAsk < baseRow.putBid
  ) {
    return Number.NaN;
  }
  const width = Math.abs(baseRow.strike - longIdxRow.strike);
  const debit = longIdxRow.putAsk - baseRow.putBid;
  if (!Number.isFinite(width) || !Number.isFinite(debit) || width <= 0 || debit < DEFAULT_MIN_SPREAD_DEBIT - 1e-12) {
    return Number.NaN;
  }
  const r = width / debit;
  return Number.isFinite(r) && r > 0 && r < 50 ? r : Number.NaN;
}

export function buildSpreadLadder(
  rows: readonly OptionChainRow[],
  spot: number,
  oneSigmaHigh: number,
  filterMode: 'donde_estoy' | 'cerca' | 'tenencia' | 'todas'
): SpreadLadderRow[] {
  if (rows.length === 0) return [];
  const sorted = [...rows].sort((a, b) => a.strike - b.strike);
  const filtered = sorted.filter((r) => {
    if (!Number.isFinite(spot) || spot <= 0) return true;
    const dist = Math.abs(r.strike / spot - 1);
    if (filterMode === 'donde_estoy') return dist <= 0.08;
    if (filterMode === 'cerca') return dist <= 0.2;
    return true;
  });

  return filtered.map((row, idx) => {
    const next = filtered[idx + 1];
    const spotMarkerAfter =
      Number.isFinite(spot) && spot > 0 && row.strike <= spot && (!next || next.strike > spot)
        ? fmtNum(spot, 2)
        : undefined;
    const sigmaMarkerAfter =
      Number.isFinite(oneSigmaHigh) &&
      oneSigmaHigh > 0 &&
      row.strike <= oneSigmaHigh &&
      next !== undefined &&
      next.strike > oneSigmaHigh
        ? '+1σ'
        : undefined;

    const fullIdx = sorted.findIndex((s) => s.strike === row.strike);
    const out: SpreadLadderRow = {
      base: fk(row.strike),
      strikeNum: row.strike,
      c1: callSpreadRatio(row, sorted[fullIdx + 1]),
      c2: callSpreadRatio(row, sorted[fullIdx + 2]),
      c3: callSpreadRatio(row, sorted[fullIdx + 3]),
      c4: callSpreadRatio(row, sorted[fullIdx + 4]),
      p1: putSpreadRatio(row, sorted[fullIdx - 1]),
      p2: putSpreadRatio(row, sorted[fullIdx - 2]),
      p3: putSpreadRatio(row, sorted[fullIdx - 3]),
      p4: putSpreadRatio(row, sorted[fullIdx - 4]),
      ...(spotMarkerAfter !== undefined ? { spotMarkerAfter } : {}),
      ...(sigmaMarkerAfter !== undefined ? { sigmaMarkerAfter } : {}),
    };
    return out;
  });
}


/* ============================================================================
   CADENA COMPLETA ("EL TEÓRICO"): HELPERS PUROS DE EXPIRACIÓN, PUNTAS, TEÓRICO Y TENENCIA
   ============================================================================ */

type ArContractWithExtras = ArOptionContractDto & {
  readonly theoreticalPrice?: number | null;
  readonly volumeArs?: number | null;
};

export interface ChainExpirySummary {
  readonly formattedDate: string;
  readonly isOperating: boolean;
  readonly statusText: 'Operando' | 'Cierre EOD' | 'Diferido 20 min' | 'Cobertura parcial' | 'Sin datos';
  readonly volumePartial: boolean;
  readonly oiPartial: boolean;
  readonly turnoverEstimated: boolean;
  readonly turnoverPartial: boolean;
  readonly callLots: number;
  readonly putLots: number;
  readonly totalLots: number;
  readonly callTurnoverArsM: number;
  readonly putTurnoverArsM: number;
  readonly callSharePct: number;
  readonly putSharePct: number;
  readonly flowLeaderLabel: string;
  readonly atmIvPct: number;
  readonly oneSigmaMoveAbs: number;
  readonly oneSigmaMovePct: number;
  readonly totalOi: number;
  readonly maxPainStrike: number;
  readonly maxPainDistPct: number;
  readonly band1SigmaAbs: number;
}

export interface EnrichedChainRow {
  readonly callPresent: boolean;
  readonly putPresent: boolean;
  readonly callTradeLast: number;
  readonly putTradeLast: number;
  readonly callMark: number;
  readonly putMark: number;
  readonly row: OptionChainRow;
  readonly callModelGamma: number;
  readonly putModelGamma: number;
  readonly callModelTheta: number;
  readonly putModelTheta: number;
  readonly callBidSize: number;
  readonly callAskSize: number;
  readonly callChangePct: number;
  readonly callTheoreticalPrice: number;
  readonly callHoldings: number;
  readonly putBidSize: number;
  readonly putAskSize: number;
  readonly putChangePct: number;
  readonly putTheoreticalPrice: number;
  readonly putHoldings: number;
}

export interface InlineAxisMarker {
  readonly id: string;
  readonly kind: 'spot' | 'sigma';
  readonly label: string;
  readonly thresholdValue: number;
  readonly tooltip: string;
}

const POSITIONS_STORAGE_KEY = 'quant_core_positions_v1';

const toFiniteOrNaN = (v: unknown): number =>
  typeof v === 'number' && Number.isFinite(v) ? v : Number.NaN;

export function readOptionHoldingsFromStorage(): ReadonlyMap<string, number> {
  const holdings = new Map<string, number>();
  if (typeof window === 'undefined' || !window.localStorage) {
    return holdings;
  }
  try {
    const raw = window.localStorage.getItem(POSITIONS_STORAGE_KEY);
    if (!raw) return holdings;
    const parsed: unknown = JSON.parse(raw);
    const items: unknown[] = Array.isArray(parsed)
      ? parsed
      : typeof parsed === 'object' &&
          parsed !== null &&
          Array.isArray((parsed as { positions?: unknown }).positions)
        ? ((parsed as { positions: unknown[] }).positions)
        : [];

    for (const item of items) {
      if (typeof item !== 'object' || item === null) continue;
      const rec = item as Record<string, unknown>;
      const symRaw = rec['ticker'] ?? rec['symbol'];
      if (typeof symRaw !== 'string' || symRaw.trim() === '') continue;
      const sym = symRaw.trim().toUpperCase();
      const qtyRaw = rec['qty'] ?? rec['quantity'] ?? rec['lots'] ?? rec['contracts'] ?? rec['netSize'];
      const qtyNum = typeof qtyRaw === 'number' ? qtyRaw : Number(qtyRaw);
      if (!Number.isFinite(qtyNum) || qtyNum === 0) continue;
      const sideRaw = typeof rec['side'] === 'string' ? rec['side'].trim().toUpperCase() : '';
      const signedQty =
        sideRaw === 'VENTA' || sideRaw === 'SHORT' || sideRaw === 'SELL'
          ? -Math.abs(qtyNum)
          : qtyNum;
      holdings.set(sym, (holdings.get(sym) ?? 0) + signedQty);
    }
  } catch {
    return holdings;
  }
  return holdings;
}

export function formatSpanishExpiryDate(
  expirationDate: string | undefined,
  fallbackLabel: string
): string {
  if (typeof expirationDate === 'string' && /^\d{4}-\d{2}-\d{2}/.test(expirationDate.trim())) {
    const parts = expirationDate.trim().slice(0, 10).split('-').map(Number);
    const y = parts[0] ?? 0;
    const m = parts[1] ?? 0;
    const d = parts[2] ?? 0;
    if (y > 2000 && m >= 1 && m <= 12 && d >= 1 && d <= 31) {
      const utcNoon = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
      try {
        return new Intl.DateTimeFormat('es-AR', {
          day: 'numeric',
          month: 'long',
          timeZone: 'UTC',
        }).format(utcNoon);
      } catch {
        // fallback below
      }
    }
  }
  return fallbackLabel;
}

export function computeMaxPainFromRows(
  rows: readonly OptionChainRow[],
  spot: number
): { readonly maxPainStrike: number; readonly maxPainDistPct: number } {
  let totalOi = 0;
  for (const r of rows) {
    if (Number.isFinite(r.callOpenInterest) && r.callOpenInterest > 0) totalOi += r.callOpenInterest;
    if (Number.isFinite(r.putOpenInterest) && r.putOpenInterest > 0) totalOi += r.putOpenInterest;
  }
  if (totalOi <= 0 || rows.length === 0) {
    return { maxPainStrike: Number.NaN, maxPainDistPct: Number.NaN };
  }

  let bestStrike = Number.NaN;
  let bestPayout = Number.POSITIVE_INFINITY;
  let bestDist = Number.POSITIVE_INFINITY;
  for (const cand of rows) {
    let payout = 0;
    for (const r of rows) {
      if (Number.isFinite(r.callOpenInterest) && r.callOpenInterest > 0 && cand.strike > r.strike) {
        payout += r.callOpenInterest * (cand.strike - r.strike);
      }
      if (Number.isFinite(r.putOpenInterest) && r.putOpenInterest > 0 && r.strike > cand.strike) {
        payout += r.putOpenInterest * (r.strike - cand.strike);
      }
    }
    const distSpot = Number.isFinite(spot) && spot > 0 ? Math.abs(cand.strike - spot) : 0;
    if (payout < bestPayout - 1e-6 || (Math.abs(payout - bestPayout) <= 1e-6 && distSpot < bestDist)) {
      bestPayout = payout;
      bestDist = distSpot;
      bestStrike = cand.strike;
    }
  }

  const maxPainDistPct =
    Number.isFinite(bestStrike) && Number.isFinite(spot) && spot > 0
      ? ((bestStrike - spot) / spot) * 100
      : Number.NaN;
  return { maxPainStrike: bestStrike, maxPainDistPct };
}

const nonNegative = (value: unknown): number => {
  const number = toFiniteOrNaN(value);
  return number >= 0 ? number : Number.NaN;
};

// Add only reported values. An observed zero is distinct from an empty ledger.
function subtotal(values: readonly number[]): number {
  let result = Number.NaN;
  for (const value of values) {
    if (Number.isFinite(value)) result = Number.isNaN(result) ? value : result + value;
  }
  return toFiniteOrNaN(result);
}

export function buildEnrichedChainForExpiry(params: {
  readonly exp: OptionExpiryGroup;
  readonly rawExpiry: ArOptionExpiryDto | undefined;
  readonly liveOptions: ArOptionsResponse | undefined;
  readonly spot: number;
  readonly rateDec: number;
  readonly holdingsBySymbol: ReadonlyMap<string, number>;
  readonly marketStateLabel: string;
}): {
  readonly summary: ChainExpirySummary;
  readonly rows: readonly EnrichedChainRow[];
} {
  const { exp, rawExpiry, liveOptions, spot, rateDec, holdingsBySymbol, marketStateLabel } = params;
  const sameTerm = rawExpiry?.expiryCode === exp.id ? rawExpiry : undefined;
  const calls = new Map(sameTerm?.calls.map(c => [c.strike, c]));
  const puts = new Map(sameTerm?.puts.map(p => [p.strike, p]));
  const effSpot = Number.isFinite(spot) && spot > 0 ? spot : Number.NaN;
  const atmIvPct = Number.isFinite(exp.atmIV) && exp.atmIV > 0 ? exp.atmIV : Number.NaN;
  const effExerciseStyle = resolveDefaultExerciseStyle(liveOptions?.underlying ?? '', liveOptions?.market);
  const days = pricingDays(exp.daysToExpiry, liveOptions?.asOfUtcSec ?? NaN, liveOptions?.market ?? 'AR', sameTerm?.expiryUtcSec);
  const model = (contract: ArContractWithExtras | undefined, contractIv: number) =>
    greeksOptionCanonical(contract?.contractType === 'call' ? 'C' : 'P', effSpot, contract?.strike ?? NaN,
      days, (Number.isFinite(contractIv) ? contractIv : atmIvPct) / 100, rateDec, {
        dividendYield: toFiniteOrNaN(liveOptions?.dividendYield), exerciseStyle: effExerciseStyle,
      });

  let turnoverEstimated = false;
  const turnover = (contract: ArContractWithExtras | undefined, lots: number): number => {
    if (!contract) return Number.NaN;
    // The BYMA loader constructs volumeArs from a quote except on the BMB bridge.
    const reported = nonNegative(contract.volumeArs);
    if (Number.isFinite(reported)) {
      if (reported > 0 && contract.quoteSource !== 'BMB_HOMEBROKER_BRIDGE') turnoverEstimated = true;
      return reported;
    }
    if (lots === 0) return 0;
    const multiplier = contract.contractMultiplier === undefined
      ? toFiniteOrNaN(liveOptions?.lotSize) : toFiniteOrNaN(contract.contractMultiplier);
    if (!Number.isFinite(lots) || !(multiplier > 0)) return Number.NaN;
    const bid = nonNegative(contract.bid);
    const ask = nonNegative(contract.ask);
    const last = nonNegative(contract.last);
    const mark = nonNegative(contract.mark);
    let reference = Number.NaN;
    if (last > 0) reference = last;
    else if (mark > 0) reference = mark;
    else if (bid > 0 && ask > 0) reference = bid <= ask ? (bid + ask) / 2 : Number.NaN;
    else if (bid > 0 || ask > 0) reference = bid > 0 ? bid : ask;
    const amount = toFiniteOrNaN(lots * multiplier * reference);
    if (Number.isFinite(amount)) turnoverEstimated = true;
    return amount;
  };

  const cVolume: number[] = [];
  const pVolume: number[] = [];
  const cTurnover: number[] = [];
  const pTurnover: number[] = [];
  const oi: number[] = [];
  let peakLots = 0;
  let leaderIndex = -1;
  const rows: EnrichedChainRow[] = exp.rows.map((row, index) => {
    // The adapter assigns an identifier to an absent side. Require the actual
    // contract from this expiry before using prices, holdings or derived values.
    const c = calls.get(row.strike);
    const p = puts.get(row.strike);
    const call = c?.symbol && c.symbol === row.callTicker && c.expiryCode === exp.id ? c : undefined;
    const put = p?.symbol && p.symbol === row.putTicker && p.expiryCode === exp.id ? p : undefined;
    const cLots = call ? nonNegative(row.callVolumeLots) : Number.NaN;
    const pLots = put ? nonNegative(row.putVolumeLots) : Number.NaN;
    cVolume.push(cLots);
    pVolume.push(pLots);
    cTurnover.push(turnover(call, cLots));
    pTurnover.push(turnover(put, pLots));
    oi.push(call ? nonNegative(row.callOpenInterest) : Number.NaN,
      put ? nonNegative(row.putOpenInterest) : Number.NaN);
    const rowLots = cLots + pLots;
    if (rowLots > peakLots) {
      peakLots = rowLots;
      leaderIndex = index;
    } else if (rowLots === peakLots) {
      leaderIndex = -1;
    }

    const cg = model(call, row.callIV);
    const pg = model(put, row.putIV);
    return {
      row,
      callModelGamma: cg.gamma, putModelGamma: pg.gamma,
      callModelTheta: cg.thetaDaily, putModelTheta: pg.thetaDaily,
      callPresent: !!call,
      putPresent: !!put,
      callTradeLast: nonNegative(call?.last),
      putTradeLast: nonNegative(put?.last),
      callMark: nonNegative(call?.mark),
      putMark: nonNegative(put?.mark),
      callBidSize: nonNegative(call?.bidSize),
      callAskSize: nonNegative(call?.askSize),
      callChangePct: toFiniteOrNaN(call?.changePct),
      callTheoreticalPrice: cg.price,
      callHoldings: call ? holdingsBySymbol.get(call.symbol.toUpperCase()) ?? 0 : Number.NaN,
      putBidSize: nonNegative(put?.bidSize),
      putAskSize: nonNegative(put?.askSize),
      putChangePct: toFiniteOrNaN(put?.changePct),
      putTheoreticalPrice: pg.price,
      putHoldings: put ? holdingsBySymbol.get(put.symbol.toUpperCase()) ?? 0 : Number.NaN,
    };
  });

  const callLots = subtotal(cVolume);
  const putLots = subtotal(pVolume);
  const totalLots = subtotal([...cVolume, ...pVolume]);
  const totalOi = subtotal(oi);
  const callTurnoverArsM = subtotal(cTurnover) / 1_000_000;
  const putTurnoverArsM = subtotal(pTurnover) / 1_000_000;
  const volumePartial = Number.isFinite(totalLots) && (cVolume.some(Number.isNaN) || pVolume.some(Number.isNaN));
  const oiPartial = Number.isFinite(totalOi) && oi.some(Number.isNaN);
  const turnoverPartial = (Number.isFinite(callTurnoverArsM) || Number.isFinite(putTurnoverArsM)) &&
    (cTurnover.some(Number.isNaN) || pTurnover.some(Number.isNaN));
  const callSharePct = !volumePartial && totalLots > 0 ? callLots / totalLots * 100 : Number.NaN;
  const putSharePct = !volumePartial && totalLots > 0 ? putLots / totalLots * 100 : Number.NaN;
  const band1SigmaAbs =
    Number.isFinite(effSpot) && Number.isFinite(atmIvPct) && days > 0
      ? effSpot * (atmIvPct / 100) * Math.sqrt(days / 365)
      : Number.isFinite(exp.oneSigmaLow) && Number.isFinite(exp.oneSigmaHigh)
        ? 0.5 * (exp.oneSigmaHigh - exp.oneSigmaLow)
        : Number.NaN;
  const oneSigmaMovePct = band1SigmaAbs / effSpot * 100;

  // A server strike may have been computed using a different spot. Always
  // express distance against the displayed spot and the selected strike.
  const providerPain = nonNegative(sameTerm?.maxPainStrike);
  const maxPainStrike = oiPartial || !(totalOi > 0) ? Number.NaN
    : providerPain > 0 && rows.some(r => r.row.strike === providerPain)
      ? providerPain : computeMaxPainFromRows(exp.rows, effSpot).maxPainStrike;
  const maxPainDistPct = (maxPainStrike - effSpot) / effSpot * 100;

  const upperState = marketStateLabel.toUpperCase();
  const feed = liveOptions?.feedStatus;
  const isOperating = feed === 'LIVE' && !upperState.includes('EOD') &&
    !upperState.includes('FIN DE SEMANA') && !upperState.includes('CERRAD') &&
    !upperState.includes('POST-CIERRE');
  const statusText = feed === 'PARTIAL' ? 'Cobertura parcial' : feed === 'DIFERIDO_20M' ? 'Diferido 20 min'
    : !feed || feed === 'NO_DATA' ? 'Sin datos' : isOperating ? 'Operando' : 'Cierre EOD';

  let flowLeaderLabel = 'Base más operada · —';
  if (!volumePartial && totalLots === 0) flowLeaderLabel = 'Sin actividad operada en la ventana';
  if (!volumePartial && peakLots > 0) {
    const leader = rows[leaderIndex]?.row;
    if (leader) {
      const callsPct = leader.callVolumeLots / peakLots * 100;
      const strike = fmtNum(leader.strike, Number.isInteger(leader.strike) ? 0 : 2);
      flowLeaderLabel = `Base más operada · ${strike} (${fmtNum(peakLots, 0)} lotes · ${fmtNum(callsPct, 0)}% C / ${fmtNum(100 - callsPct, 0)}% P)`;
    } else {
      flowLeaderLabel = `Empate en volumen máximo · ${fmtNum(peakLots, 0)} lotes`;
    }
  }

  return {
    summary: {
      formattedDate: formatSpanishExpiryDate(exp.expiryDate, exp.label),
      isOperating,
      statusText,
      callLots,
      putLots,
      totalLots,
      callTurnoverArsM,
      putTurnoverArsM,
      volumePartial,
      oiPartial,
      turnoverPartial,
      turnoverEstimated,
      callSharePct,
      putSharePct,
      flowLeaderLabel,
      atmIvPct,
      oneSigmaMoveAbs: band1SigmaAbs,
      oneSigmaMovePct,
      totalOi,
      maxPainStrike,
      maxPainDistPct,
      band1SigmaAbs,
    },
    rows,
  };
}

export function computeInlineMarkersForRows(params: {
  readonly rows: readonly EnrichedChainRow[];
  readonly spot: number;
  readonly band1SigmaAbs: number;
  readonly sigmaMultiplier: 1 | 1.5 | 2;
  readonly onlySigmaRange: boolean;
}): {
  readonly beforeFirst: readonly InlineAxisMarker[];
  readonly afterIndex: ReadonlyMap<number, readonly InlineAxisMarker[]>;
} {
  const { rows, spot, band1SigmaAbs, sigmaMultiplier, onlySigmaRange } = params;
  const beforeFirst: InlineAxisMarker[] = [];
  const afterIndex = new Map<number, InlineAxisMarker[]>();
  if (rows.length === 0) {
    return { beforeFirst, afterIndex };
  }

  const candidates: {
    readonly id: string;
    readonly kind: 'spot' | 'sigma';
    readonly label: string;
    readonly value: number;
    readonly tooltip: string;
    readonly sigmaOrder: number;
  }[] = [];

  if (Number.isFinite(spot) && spot > 0) {
    candidates.push({
      id: 'spot',
      kind: 'spot',
      label: fmtNum(spot, 2),
      value: spot,
      tooltip: `Spot Subyacente: $ ${fmtNum(spot, 2)}`,
      sigmaOrder: 0,
    });
    if (Number.isFinite(band1SigmaAbs) && band1SigmaAbs > 0) {
      candidates.push(
        {
          id: 'sigma-m2',
          kind: 'sigma',
          label: '-2σ',
          value: spot - 2 * band1SigmaAbs,
          tooltip: `Límite -2σ (95,4%): $ ${fmtNum(spot - 2 * band1SigmaAbs, 2)}`,
          sigmaOrder: 2,
        },
        {
          id: 'sigma-m1',
          kind: 'sigma',
          label: '-1σ',
          value: spot - band1SigmaAbs,
          tooltip: `Límite -1σ (68,2%): $ ${fmtNum(spot - band1SigmaAbs, 2)}`,
          sigmaOrder: 1,
        },
        {
          id: 'sigma-p1',
          kind: 'sigma',
          label: '+1σ',
          value: spot + band1SigmaAbs,
          tooltip: `Límite +1σ (68,2%): $ ${fmtNum(spot + band1SigmaAbs, 2)}`,
          sigmaOrder: 1,
        },
        {
          id: 'sigma-p2',
          kind: 'sigma',
          label: '+2σ',
          value: spot + 2 * band1SigmaAbs,
          tooltip: `Límite +2σ (95,4%): $ ${fmtNum(spot + 2 * band1SigmaAbs, 2)}`,
          sigmaOrder: 2,
        }
      );
    }
  }

  const visibleCandidates = candidates
    .filter((m) => m.kind === 'spot' || !onlySigmaRange || m.sigmaOrder <= sigmaMultiplier)
    .sort((a, b) => a.value - b.value);

  const firstStrike = rows[0]?.row.strike ?? 0;
  for (const m of visibleCandidates) {
    const marker: InlineAxisMarker = {
      id: m.id,
      kind: m.kind,
      label: m.label,
      thresholdValue: m.value,
      tooltip: m.tooltip,
    };
    if (m.value < firstStrike) {
      beforeFirst.push(marker);
      continue;
    }
    let placedIdx = rows.length - 1;
    for (let i = 0; i < rows.length - 1; i += 1) {
      const cur = rows[i]?.row.strike ?? 0;
      const nxt = rows[i + 1]?.row.strike ?? 0;
      if (m.value >= cur && m.value < nxt) {
        placedIdx = i;
        break;
      }
    }
    const existing = afterIndex.get(placedIdx) ?? [];
    afterIndex.set(placedIdx, [...existing, marker]);
  }

  return { beforeFirst, afterIndex };
}

// ============================================================================
// Pieza 27: DTOs y helpers puros para VolatilitySuiteView (6 sub-pestañas)
// ============================================================================

export interface VolSuiteSmilePointDto {
  readonly strike: number;
  readonly moneynessPct: number;
  readonly delta: number | null;
  readonly ivPct: number | null;
  readonly bid: number | null;
  readonly ask: number | null;
  readonly mid: number | null;
  readonly volume: number | null;
  readonly openInterest: number | null;
  readonly isOtm: boolean;
  readonly isShortDteItm: boolean;
}

export interface VolSuiteCompositeSmilePointDto {
  readonly strike: number;
  readonly moneynessPct: number;
  readonly ivPct: number | null;
  readonly sourceSide: 'PUT' | 'CALL' | 'ATM_AVG';
}

export interface VolSuiteSeparatedSmileDto {
  readonly status: 'OK' | 'NO_DATA';
  readonly onlyOtm: boolean;
  readonly isShortDteSlice: boolean;
  readonly excludedItmCount: number;
  readonly callPoints: readonly VolSuiteSmilePointDto[];
  readonly putPoints: readonly VolSuiteSmilePointDto[];
  readonly compositeOtmPoints: readonly VolSuiteCompositeSmilePointDto[];
  readonly atmIvPct: number | null;
  readonly callWingAvgIvPct: number | null;
  readonly putWingAvgIvPct: number | null;
  readonly callVsPutSkewPp: number | null;
  readonly iv25DeltaCallPct: number | null;
  readonly iv25DeltaPutPct: number | null;
  readonly riskReversal25DeltaPp: number | null;
}

export interface VolSuiteMatrixCellDto {
  readonly offsetPct: number;
  readonly ivPct: number | null;
}

export interface VolSuiteMatrixRowDto {
  readonly expiryCode: string;
  readonly expiryLabel: string;
  readonly daysToExpiry: number;
  readonly atmIvPct: number | null;
  readonly cells: readonly VolSuiteMatrixCellDto[];
}

export interface VolSuiteMoneynessMatrixDto {
  readonly status: 'OK' | 'NO_DATA';
  readonly offsetsPct: readonly number[];
  readonly rows: readonly VolSuiteMatrixRowDto[];
  readonly termRegime: 'CONTANGO' | 'BACKWARDATION' | 'FLAT' | 'NO_DATA';
  readonly termSpreadPp: number | null;
}

export interface VolSuiteHistoryPointDto {
  readonly time: number;
  readonly date: string;
  readonly close: number | null;
  readonly rvPct: number | null;
}

export interface VolSuiteQuintileBucketDto {
  readonly id: 'VERY_LOW' | 'LOW' | 'NORMAL' | 'HIGH' | 'EXTREME';
  readonly label: string;
  readonly rangeLabel: string;
  readonly minBoundPct: number | null;
  readonly maxBoundPct: number | null;
  readonly occurrences: number;
  readonly avgVolChange30dPts: number | null;
  readonly avgUnderlyingReturn30dPct: number | null;
  readonly pctVolDecreased: number | null;
  readonly isCurrent: boolean;
}

export type VolSuiteOperativeRegimeCode =
  | 'VENTA_PRIMA_CUBIERTA'
  | 'COMPRA_CONVEXIDAD_CALENDAR'
  | 'NEUTRAL_SELECTIVO'
  | 'NO_SHORT_PREMIUM_RISK'
  | 'NO_DATA';

export interface VolSuiteSeasonalityRowDto {
  readonly monthIndex: number;
  readonly monthLabel: string;
  readonly tradingDays: number;
  readonly monthsSampled: number;
  readonly meanDailyReturnPct: number | null;
  readonly avgMonthlyReturnPct: number | null;
  readonly annualizedVolPct: number | null;
  readonly positiveMonthRatePct: number | null;
}

export interface VolSuiteExtremeSessionDto {
  readonly time: number;
  readonly date: string;
  readonly logReturnPct: number | null;
  readonly simpleReturnPct: number | null;
  readonly zScore: number | null;
  readonly direction: 'UP' | 'DOWN';
}

export interface VolSuiteHistoricalCondDto {
  readonly status: 'OK' | 'NO_DATA';
  readonly barsUsed: number;
  readonly historyObservations: number;
  readonly pairedObservations: number;
  readonly currentEvalVolPct: number | null;
  readonly latestRv20Pct: number | null;
  readonly latestRv23Pct: number | null;
  readonly latestRv60Pct: number | null;
  readonly vrpVsRv23Pts: number | null;
  readonly ivRank: number | null;
  readonly ivPercentile: number | null;
  readonly quantiles: {
    readonly minPct: number | null;
    readonly p20Pct: number | null;
    readonly p40Pct: number | null;
    readonly p60Pct: number | null;
    readonly p80Pct: number | null;
    readonly maxPct: number | null;
    readonly medianPct: number | null;
  };
  readonly operativeRegime: {
    readonly code: VolSuiteOperativeRegimeCode;
    readonly label: string;
    readonly rationale: string;
  };
  readonly buckets: readonly VolSuiteQuintileBucketDto[];
  readonly historySeries: readonly VolSuiteHistoryPointDto[];
  readonly seasonalityMonths: readonly VolSuiteSeasonalityRowDto[];
  readonly extremeSessions: readonly VolSuiteExtremeSessionDto[];
}

export interface VolSuiteRvWindowDto {
  readonly minPct: number | null;
  readonly p25Pct: number | null;
  readonly medianPct: number | null;
  readonly p75Pct: number | null;
  readonly maxPct: number | null;
  readonly currentPct: number | null;
  readonly observations: number;
}

export interface VolSuiteExpectedConeDto {
  readonly status: 'OK' | 'NO_DATA';
  readonly dailyMoveAbs: number | null;
  readonly dailyMovePct: number | null;
  readonly horizonMove1SigmaPct: number | null;
  readonly upper1Sigma: number | null;
  readonly lower1Sigma: number | null;
  readonly upper2Sigma: number | null;
  readonly lower2Sigma: number | null;
  readonly probQAboveSpotPct: number | null;
  readonly probQBelowMinus10Pct: number | null;
  readonly comparisonNodes: readonly {
    readonly strike: number;
    readonly densityQ: number | null;
    readonly lognormalDensity: number | null;
    readonly probAboveQ: number | null;
  }[];
}

export interface VolSuiteParityStrikeDto {
  readonly strike: number;
  readonly callIvPct: number | null;
  readonly putIvPct: number | null;
  readonly ivSpreadPp: number | null;
  readonly callBid: number | null;
  readonly callAsk: number | null;
  readonly callMid: number | null;
  readonly putBid: number | null;
  readonly putAsk: number | null;
  readonly putMid: number | null;
  readonly syntheticForwardMid: number | null;
  readonly midImpliedTeaPct: number | null;
  readonly teaTomadoraPct: number | null;
  readonly teaColocadoraPct: number | null;
  readonly canLendAboveBenchmark: boolean;
  readonly canBorrowBelowBenchmark: boolean;
  readonly edgeColocadoraBps: number | null;
  readonly edgeTomadoraBps: number | null;
}

export interface VolSuiteParityDto {
  readonly status: 'OK' | 'NO_DATA';
  readonly impliedRateStatus?: 'OK' | 'BLOCKED_SHORT_DTE' | 'NO_DATA';
  readonly daysToExpiry: number;
  readonly benchmarkTeaPct: number | null;
  readonly benchmarkLabel: string;
  readonly medianMidTeaPct: number | null;
  readonly medianTeaTomadoraPct: number | null;
  readonly medianTeaColocadoraPct: number | null;
  readonly bestColocadoraStrike: number | null;
  readonly bestColocadoraTeaPct: number | null;
  readonly bestTomadoraStrike: number | null;
  readonly bestTomadoraTeaPct: number | null;
  readonly strikes: readonly VolSuiteParityStrikeDto[];
}

export interface VolSuiteRatioRowDto {
  readonly side: 'CALL' | 'PUT';
  readonly targetOffsetPct: number;
  readonly longStrike: number;
  readonly longPrice: number | null;
  readonly shortStrike: number;
  readonly shortMoneynessPct: number | null;
  readonly shortPrice: number | null;
  readonly priceSource: 'BBO' | 'MID';
  readonly otmLotsPerBought: number | null;
  readonly netCash1x2: number | null;
  readonly outerBreakeven1x2: number | null;
}

export interface VolSuiteStructureCostDto {
  readonly id: 'BULL_CALL_5' | 'BEAR_PUT_5' | 'BUTTERFLY_SYM';
  readonly name: string;
  readonly legsLabel: string;
  readonly strikes: readonly number[];
  readonly priceSource: 'BBO' | 'MID';
  readonly width: number | null;
  readonly netDebit: number | null;
  readonly maxProfit: number | null;
  readonly maxRisk: number | null;
  readonly costPctOfMaxProfit: number | null;
  readonly costPctOfWidth: number | null;
  readonly rewardRiskRatio: number | null;
  readonly breakevenLow: number | null;
  readonly breakevenHigh: number | null;
  readonly bs2002HistoricalPercentile: number | null;
  readonly bs2002HistoricalMinPct: number | null;
  readonly bs2002HistoricalMedianPct: number | null;
  readonly bs2002HistoricalMaxPct: number | null;
  readonly bs2002HistoricalObs: number;
}

export interface VolSuiteRatiosStructuresDto {
  readonly status: 'OK' | 'NO_DATA';
  readonly callRatios: readonly VolSuiteRatioRowDto[];
  readonly putRatios: readonly VolSuiteRatioRowDto[];
  readonly structures: readonly VolSuiteStructureCostDto[];
}

export interface VolSuiteDualSurfaceNodeDto {
  readonly offsetPct: number;
  readonly bymaIvPct: number | null;
  readonly opraAdrIvPct: number | null;
  readonly theoreticalBymaIvPct: number | null;
  readonly spreadBymaMinusOpraPp: number | null;
  readonly spreadBymaMinusTheoreticalPp: number | null;
}

export interface VolSuiteDualSurfaceDto {
  readonly status: 'OK' | 'NO_DATA';
  readonly arUnderlying: string;
  readonly adrTicker: string;
  readonly adrRatio: number | null;
  readonly bymaSpotArs: number | null;
  readonly adrSpotUsd: number | null;
  readonly cclImplicit: number | null;
  readonly bymaExpiryCode: string;
  readonly bymaDays: number;
  readonly opraExpiryDate: string;
  readonly opraDays: number;
  readonly cclAnnualVolPct: number | null;
  readonly corrAdrCcl: number | null;
  readonly bymaAtmIvPct: number | null;
  readonly opraAtmIvPct: number | null;
  readonly theoreticalAtmIvPct: number | null;
  readonly atmSpreadBymaVsOpraPp: number | null;
  readonly atmSpreadBymaVsTheoreticalPp: number | null;
  readonly nodes: readonly VolSuiteDualSurfaceNodeDto[];
}

export interface VolSuiteActiveExpiryVrpDto {
  readonly status: 'OK' | 'NO_DATA';
  readonly expiryCode: string | null;
  readonly daysToExpiry: number | null;
  readonly ivAtmActiveExpiryPct: number | null;
  readonly ivSource: 'INTERPOLATED_ATM' | 'SAME_EXPIRY_FALLBACK' | 'NO_DATA';
  readonly rvReferencePct: number | null;
  readonly rvReferenceLabel: string;
  readonly vrpActiveExpiryPts: number | null;
  readonly ivRankActiveExpiry: number | null;
  readonly ivPercentileActiveExpiry: number | null;
  readonly operativeRegime: {
    readonly code: VolSuiteOperativeRegimeCode;
    readonly label: string;
    readonly rationale: string;
  };
}

export interface VolAnalyticsExpirySuiteDto {
  readonly expiryCode: string;
  readonly expirationDate: string;
  readonly daysToExpiry: number;
  readonly smileOtmOnly: VolSuiteSeparatedSmileDto;
  readonly smileAll: VolSuiteSeparatedSmileDto;
  readonly priorSmile: {
    readonly dateKey: string;
    readonly tradingDaysAgo: number;
    readonly atmIvPct: number | null;
    readonly compositeOtmPoints: readonly VolSuiteCompositeSmilePointDto[];
  } | null;
  readonly expectedCone: VolSuiteExpectedConeDto;
  readonly parity: VolSuiteParityDto;
  readonly ratiosAndStructures: VolSuiteRatiosStructuresDto;
  readonly activeExpiryVrp?: VolSuiteActiveExpiryVrpDto;
}

export interface VolAnalyticsSuiteDto {
  readonly status: 'OK' | 'NO_DATA';
  readonly market: 'BYMA' | 'US';
  readonly underlying: string;
  readonly spot: number | null;
  readonly rateContinuous: number | null;
  readonly rateTeaPct: number | null;
  readonly benchmarkLabel: string;
  readonly dividendYield: number | null;
  readonly activeExpiryCode: string | null;
  readonly hasDualAdr: boolean;
  readonly nonDualMessage: string | null;
  readonly moneynessMatrixOtm: VolSuiteMoneynessMatrixDto;
  readonly moneynessMatrixAll: VolSuiteMoneynessMatrixDto;
  readonly historicalConditional: VolSuiteHistoricalCondDto;
  readonly rvWindows: {
    readonly rv20: VolSuiteRvWindowDto;
    readonly rv60: VolSuiteRvWindowDto;
    readonly rv120: VolSuiteRvWindowDto;
  };
  readonly dualSurface: VolSuiteDualSurfaceDto | null;
  readonly expiriesByCode: Readonly<Record<string, VolAnalyticsExpirySuiteDto>>;
}

export type UnifiedQuantEnginesDto = Pick<
  ArOptionsQuantEnginesDto,
  | 'qDistribution'
  | 'pDistribution'
  | 'pqDivergence'
  | 'volCone'
  | 'syntheticRates'
  | 'conversionReversal'
  | 'buyWrite'
  | 'calendarRoll'
  | 'confluenceClusters'
>;

export type VolHistoryHorizon = '1M' | '3M' | '6M' | '1A' | 'TODO';

const HORIZON_BAR_LIMITS: Readonly<Record<VolHistoryHorizon, number>> = {
  '1M': 23,
  '3M': 63,
  '6M': 126,
  '1A': 252,
  TODO: 750,
};

/** Resuelve el payload de Pieza 27 tanto desde motores BYMA como desde el snapshot US. */
export function resolveActiveVolAnalyticsSuite(params: {
  readonly liveOptions: ArOptionsResponse | undefined;
  readonly liveQuantEngines: ArOptionsQuantEnginesDto | null;
  readonly usSnapshot: UsSnapshotResponseDto | undefined;
}): VolAnalyticsSuiteDto | null {
  const fromActive = (
    params.liveQuantEngines as (ArOptionsQuantEnginesDto & {
      readonly volAnalyticsSuite?: VolAnalyticsSuiteDto | null;
    }) | null
  )?.volAnalyticsSuite;
  if (fromActive) return fromActive;

  const fromOptions = (
    params.liveOptions?.quantEngines as
      | (ArOptionsQuantEnginesDto & {
          readonly volAnalyticsSuite?: VolAnalyticsSuiteDto | null;
        })
      | null
      | undefined
  )?.volAnalyticsSuite;
  if (fromOptions) return fromOptions;

  const fromUs = (
    params.usSnapshot?.terminalEngines as
      | (SerializedTerminalEnginesDto & {
          readonly volAnalyticsSuite?: VolAnalyticsSuiteDto | null;
        })
      | null
      | undefined
  )?.volAnalyticsSuite;
  return fromUs ?? null;
}

/**
 * Resuelve el slice de vencimiento activo dentro de `expiriesByCode` sin silenciosos
 * falsos. Con `options.strict === true` y un `selectedExpiryCode` no vacío jamás cae al
 * front (`activeExpiryCode` / primera clave): devuelve `null` si el vencimiento pedido no
 * está en la suite. Sin `strict` conserva el comportamiento previo (retrocompatible).
 */
export function resolveExpiryVolSuite(
  suite: VolAnalyticsSuiteDto | null,
  selectedExpiryCode: string | null,
  options?: { readonly strict?: boolean },
): VolAnalyticsExpirySuiteDto | null {
  if (!suite) return null;
  if (options?.strict === true) {
    if (selectedExpiryCode === null || selectedExpiryCode === '') return null;
    return suite.expiriesByCode[selectedExpiryCode] ?? null;
  }
  if (selectedExpiryCode && suite.expiriesByCode[selectedExpiryCode]) {
    return suite.expiriesByCode[selectedExpiryCode] ?? null;
  }
  if (suite.activeExpiryCode && suite.expiriesByCode[suite.activeExpiryCode]) {
    return suite.expiriesByCode[suite.activeExpiryCode] ?? null;
  }
  const firstKey = Object.keys(suite.expiriesByCode)[0];
  return firstKey ? (suite.expiriesByCode[firstKey] ?? null) : null;
}

/**
 * Pieza 50.2: binding estricto de TIR/régimen sobre el vencimiento activo (funciones
 * puras en `activeExpiryBinding`).
 */
export {
  evaluateActiveExpiryHeaderTir,
  evaluateActiveExpiryRegimeAndBreaker,
  type ActiveExpiryHeaderTirInput,
  type ActiveExpiryHeaderTirResult,
  type ActiveExpiryRegimeBreakerInput,
  type ActiveExpiryRegimeBreakerResult,
} from './activeExpiryBinding';


/** Unifica motores cuantitativos AR (`activeQuantEngines`) y US (`terminalEngines`) para Tab 1 y Tab 4. */
export function resolveUnifiedQuantEngines(
  liveQuantEngines: ArOptionsQuantEnginesDto | null,
  usSnapshot: UsSnapshotResponseDto | undefined,
): UnifiedQuantEnginesDto | null {
  return liveQuantEngines ?? usSnapshot?.terminalEngines ?? null;
}

/** Recorta la serie histórica de RV/close según el horizonte seleccionado. */
export function sliceHistorySeriesByHorizon(
  series: readonly VolSuiteHistoryPointDto[],
  horizon: VolHistoryHorizon,
): readonly VolSuiteHistoryPointDto[] {
  if (series.length === 0) return [];
  const limit = HORIZON_BAR_LIMITS[horizon];
  return series.length > limit ? series.slice(-limit) : series;
}

/** Formateo estricto nulo-seguro (`'—'` ante `null`/`undefined`/`NaN`). */
export function fmtNullableNumber(
  value: number | null | undefined,
  decimals = 2,
  suffix = '',
  prefix = '',
): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return `${prefix}${fmtNum(value, decimals)}${suffix}`;
}

/** Formateo con signo explícito (`+` / `-`) o `'—'` ante falta de datos. */
export function fmtSignedNullable(
  value: number | null | undefined,
  decimals = 2,
  suffix = '',
): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  const sign = value > 0 ? '+' : '';
  return `${sign}${fmtNum(value, decimals)}${suffix}`;
}

/** Calcula dominio [min, max] con padding para gráficos SVG neutros sin colapsar en rango cero. */
export function computeNumericExtent(
  values: readonly (number | null | undefined)[],
  padRatio = 0.08,
  fallbackSpan = 1,
): { readonly min: number; readonly max: number } {
  let lo = Infinity;
  let hi = -Infinity;
  for (const v of values) {
    if (v !== null && v !== undefined && Number.isFinite(v)) {
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
  }
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) {
    return { min: 0, max: fallbackSpan };
  }
  const rawSpan = hi - lo;
  const span = rawSpan > 1e-9 ? rawSpan : Math.max(Math.abs(lo) * 0.1, fallbackSpan);
  const pad = span * padRatio;
  return { min: lo - pad, max: hi + pad };
}

/** Mapea puntos `(x, y)` finitos a path SVG `M ... L ...` con cortes si faltan valores. */
export function buildSvgLinePath(
  points: readonly { readonly x: number; readonly y: number | null | undefined }[],
  mapX: (x: number) => number,
  mapY: (y: number) => number,
): string {
  const parts: string[] = [];
  let penDown = false;
  for (const pt of points) {
    if (pt.y === null || pt.y === undefined || !Number.isFinite(pt.x) || !Number.isFinite(pt.y)) {
      penDown = false;
      continue;
    }
    const sx = mapX(pt.x);
    const sy = mapY(pt.y);
    if (!Number.isFinite(sx) || !Number.isFinite(sy)) {
      penDown = false;
      continue;
    }
    parts.push(`${penDown ? 'L' : 'M'}${sx.toFixed(1)},${sy.toFixed(1)}`);
    penDown = true;
  }
  return parts.join(' ');
}
