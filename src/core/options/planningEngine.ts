import {
  greeksAmericanFiniteDiffOrAnalytical,
  priceAmericanBjerksund2002,
} from './american.js';
import { greeksBsm, priceBsm } from './blackScholes.js';
import { normCdf } from './math.js';
import { getMarketParts } from '../sessions.js';
import type { OptionGreeksResult } from './types.js';
import {
  buildVolSlice,
  buildVolSurface,
  evaluateSliceIvAtStrike,
  evaluateSurfaceIvAtStrike,
  type VolQuoteInput,
  type VolSlice,
  type VolSliceInput,
  type VolSurface,
} from './volSurface.js';
import {
  DEFAULT_MAX_BID_ASK_PCT_OF_MID,
  DEFAULT_MIN_SPREAD_DEBIT,
  classifyLiquiditySemaphore,
  computeLegBidAskPctOfMid,
  isValidButterflyStrikes,
  type LiquiditySemaphore,
} from './verticalSpreads.js';

import { computeForwardIvPair } from './volSurface.js';
import { todayEtDate_UtcSec, etExpiryUtcSecFromDate } from './zeroDteFixes.js';
import { resolveUsExchangeCalendarDay } from '../usHistorical.js';
import { computeUsEquityFeeRate, DEFAULT_US_FEE_SCHEDULE, isFinraTafSuspendedUtc } from '../ggal/types.js';

export function pricingDays(days: number, asOfUtcSec: number, market: 'US' | 'AR', expiryUtcSec?: number): number {
  if (days !== 0) return days > 0 ? days : NaN;
  if (!Number.isSafeInteger(asOfUtcSec) || asOfUtcSec <= 0 || asOfUtcSec > 1e10) return NaN;
  if (market === 'AR') return Math.max(0, ((expiryUtcSec ?? NaN) - asOfUtcSec) / 86400);
  const date = todayEtDate_UtcSec(asOfUtcSec);
  if (!date) return NaN;
  const session = resolveUsExchangeCalendarDay(date);
  if (!session.isVerifiedCoverage || !session.isTradingDay) return NaN;
  const close = etExpiryUtcSecFromDate(date, { isEarlyClose: session.isEarlyCloseDay });
  return Math.max(0, (close - asOfUtcSec) / 86400);
}

export interface PlanningContract {
  readonly strike: number;
  readonly symbol: string;
  readonly contractMultiplier?: number;
  readonly bid: number | null;
  readonly ask: number | null;
  readonly mark: number | null;
  readonly last: number | null;
  readonly iv: number | null;
  readonly openInterest: number | null;
  readonly delta: number | null;
  readonly thetaDaily: number | null;
}

export interface OptionMarketSnapshot {
  readonly ticker: string;
  readonly asOfUtcSec: number;
  readonly market: 'US' | 'AR';
  readonly lotSize: number;
  readonly dividendYield: number;
  readonly historicalVol: number;
  readonly historicalIvSamples: readonly number[];
  readonly termStructure: readonly Readonly<TermStructureNode>[];
  readonly expiries: Pick<ReadonlyMap<string, SyncedChainExpirySnapshot>, 'get' | 'has' | 'values' | 'size'>;
  readonly quotes: Pick<ReadonlyMap<string, PlanningContract>, 'get'>;
}

export function entryFee(market: 'US' | 'AR', asOf: number, stock: boolean, buy: boolean,
  quantity: number, premium: number, multiplier: number): number {
  const gross = quantity * premium * (stock ? 1 : multiplier);
  if (!Number.isFinite(gross) || gross < 0 || !(multiplier > 0)) return NaN;
  if (market === 'AR') return gross * (stock ? 0.0008 * 1.21 : COMMISSION_RATE);
  if (!Number.isSafeInteger(asOf) || asOf <= 0 || asOf > 1e10) return NaN;
  if (stock) return gross * computeUsEquityFeeRate(asOf, premium, buy ? 'BUY' : 'SELL');
  const f = DEFAULT_US_FEE_SCHEDULE;
  const fixed = f.occFeePerContractUsd + f.orfFeePerContractUsd + f.exchangeFeePerContractUsd + f.brokerOptionPerContractUsd;
  const taf = buy || isFinraTafSuspendedUtc(asOf) ? 0 : f.finraTafOptionPerContractUsd;
  return quantity * (fixed + taf) + (buy ? 0 : gross * f.secSection31Rate);
}

export function extrinsicValue(bid: number, ask: number, intrinsic: number): number {
  return bid >= 0 && ask >= bid && Number.isFinite(ask) && Number.isFinite(intrinsic)
    ? Math.max(0, (bid + ask) / 2 - intrinsic) : NaN;
}

export function residualIv(front: number, far: number, nearIv: number, farIv: number): number {
  return computeForwardIvPair({ nearTimeToExpiry: front / 365, farTimeToExpiry: far / 365,
    nearIv, farIv }).forwardIv ?? NaN;
}

const fk = (strike: number) => String(strike);
export interface TermStructureNode {
  days: number;
  label: string;
  atm: number;
}
export interface SyncedChainExpirySnapshot {
  readonly expiryCode: string;
  readonly daysToExpiry: number;
  readonly spot: number;
  readonly continuousRate: number;
  readonly dividendYield: number;
  readonly calls: readonly PlanningContract[];
  readonly puts: readonly PlanningContract[];
}
export type OptionExerciseStyle = 'EUROPEAN' | 'AMERICAN';

export const LOT = 100;
/** Derechos de mercado BYMA opciones (0,20 %) + IVA 21 % = 0,242 %. */
export const COMMISSION_RATE = 0.0020 * 1.21;
/** Para "servir", lo que ganás en tu precio tiene que ser al menos este múltiplo de lo que arriesgás. */
export const MIN_REWARD_RISK = 0.3;
export const FX_EASE = [0.16, 1, 0.3, 1] as const;

export interface Market {
  readonly snapshot?: OptionMarketSnapshot;
  ticker: string;
  market?: 'US' | 'AR';
  currencyPrefix?: 'US$' | '$';
  lotSize?: number;
  spot: number;
  days: number;
  rate: number;
  dividendYield?: number;
  exerciseStyle?: OptionExerciseStyle;
  expiryLabel: string;
  expiryCode: string;
  codePrefix: string;
  step: number;
  strikes: number[];
  expiryDate: Date;
}

const KNOWN_US_OPTIONS_TICKERS = new Set([
  'SPY',
  'QQQ',
  'IWM',
  'DIA',
  'NVDA',
  'AAPL',
  'MSFT',
  'META',
  'TSLA',
  'AMD',
  'AMZN',
  'GOOGL',
  'GOOG',
  'IREN',
  'MSTR',
  'COIN',
  'PLTR',
  'AVGO',
  'NFLX',
  'SMCI',
  'ARM',
  'MU',
  'INTC',
  'QCOM',
  'TSM',
  'GLD',
  'SLV',
  'TLT',
  'XLF',
  'XLE',
  'XLK',
  'IBIT',
]);

const EUROPEAN_US_INDEX_ROOTS = new Set([
  'SPX',
  'SPXW',
  'NDX',
  'NDXP',
  'NQX',
  'RUT',
  'MRUT',
  'XSP',
  'VIX',
  'VIXW',
  'DJX',
]);

export function isUsOptionsTicker(ticker: string, marketOverride?: 'US' | 'AR'): boolean {
  if (marketOverride !== undefined) {
    return marketOverride === 'US';
  }
  const clean = ticker.trim().toUpperCase();
  return KNOWN_US_OPTIONS_TICKERS.has(clean);
}

export function resolveDefaultExerciseStyle(
  ticker: string,
  marketOverride?: 'US' | 'AR',
): OptionExerciseStyle {
  const isUs = isUsOptionsTicker(ticker, marketOverride);
  if (!isUs) {
    return 'AMERICAN';
  }
  const cleanRoot = ticker.trim().toUpperCase().replace(/^I:/, '');
  return EUROPEAN_US_INDEX_ROOTS.has(cleanRoot) ? 'EUROPEAN' : 'AMERICAN';
}

const MONTHS = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'] as const;

// Expiries are civil dates. UTC midnight is only the storage convention for date arithmetic.
function parseExpiry(label: string, code: string, asOfUtcSec: number): Date {
  const isoPattern = /^(\d{4})-(\d{2})-(\d{2})(?=$|\s|T)/;
  const iso = isoPattern.exec(label.trim()) ?? isoPattern.exec(code.trim());
  let year: number;
  let month: number;
  let day: number;
  if (iso) {
    year = Number(iso[1]);
    month = Number(iso[2]) - 1;
    day = Number(iso[3]);
  } else {
    const legacy = /^(\d{1,2})\s+([a-z]{3})(?:\s+(\d{4}))?(?=$|\s)/.exec(label.trim().toLowerCase());
    if (!legacy) return new Date(Number.NaN);
    day = Number(legacy[1]);
    month = MONTHS.findIndex(value => value === legacy[2]);
    if (legacy[3]) year = Number(legacy[3]);
    else {
      if (!Number.isSafeInteger(asOfUtcSec) || asOfUtcSec <= 0 || asOfUtcSec > 1e10) return new Date(NaN);
      const today = getMarketParts(asOfUtcSec, 'EQUITY');
      const passed = month + 1 < today.month || (month + 1 === today.month && day < today.day);
      year = today.year + (passed ? 1 : 0);
    }
  }
  const date = new Date(Date.UTC(year, month, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month && date.getUTCDate() === day
    ? date : new Date(Number.NaN);
}

/** Fecha corta ("18 dic") a `elapsed` días desde hoy. */
export function dateAt(mkt: Market, elapsed: number): string {
  const d = new Date(mkt.expiryDate.getTime() - Math.floor(mkt.days - elapsed) * 86400000);
  if (!Number.isFinite(d.getTime())) return '—';
  return `${String(d.getUTCDate())} ${String(MONTHS[d.getUTCMonth()])}`;
}

export function makeMarket(
  ticker: string,
  spot: number,
  days = Number.NaN,
  rate = Number.NaN,
  expiryLabel = '—',
  expiryCode = '—',
  strikesOverride?: readonly number[],
  marketOverride?: 'US' | 'AR',
  asOfUtcSec = Number.NaN,
  snapshot?: OptionMarketSnapshot,
): Market {
  const isUs = isUsOptionsTicker(ticker, marketOverride ?? snapshot?.market);
  const market: 'US' | 'AR' = isUs ? 'US' : 'AR';
  const currencyPrefix: 'US$' | '$' = isUs ? 'US$' : '$';
  const codePrefix = ticker === 'GGAL' && !isUs ? 'GFG' : ticker.slice(0, 3);
  if (!Number.isFinite(spot) || spot <= 0) {
    return {
      ticker,
      market,
      currencyPrefix,
      lotSize: snapshot?.lotSize ?? LOT,
      ...(snapshot && { snapshot, dividendYield: snapshot.dividendYield }),
      spot: Number.NaN,
      days,
      rate,
      expiryLabel,
      expiryCode,
      codePrefix,
      step: 0,
      strikes: [],
      expiryDate: parseExpiry(expiryLabel, expiryCode, asOfUtcSec),
    };
  }
  const cleanOverride = [...new Set((strikesOverride ?? []).filter((k) => Number.isFinite(k) && k > 0))].sort(
    (a, b) => a - b,
  );

  if (cleanOverride.length >= 2) {
    let minDiff = Number.POSITIVE_INFINITY;
    for (let i = 1; i < cleanOverride.length; i += 1) {
      const prev = cleanOverride[i - 1];
      const curr = cleanOverride[i];
      if (prev !== undefined && curr !== undefined && curr - prev > 1e-6 && curr - prev < minDiff) {
        minDiff = curr - prev;
      }
    }
    const step = Number.isFinite(minDiff) && minDiff > 0 ? minDiff : NaN;
    return {
      ticker,
      market,
      currencyPrefix,
      lotSize: snapshot?.lotSize ?? LOT,
      ...(snapshot && { snapshot, dividendYield: snapshot.dividendYield }),
      spot,
      days,
      rate,
      expiryLabel,
      expiryCode,
      codePrefix,
      step,
      strikes: cleanOverride,
      expiryDate: parseExpiry(expiryLabel, expiryCode, asOfUtcSec),
    };
  }

  return {
    ticker, market, currencyPrefix, lotSize: snapshot?.lotSize ?? LOT,
    ...(snapshot && { snapshot, dividendYield: snapshot.dividendYield }),
    spot, days, rate, expiryLabel, expiryCode, codePrefix,
    step: Number.NaN, strikes: cleanOverride, expiryDate: parseExpiry(expiryLabel, expiryCode, asOfUtcSec),
  };
}

export function ncdf(x: number): number {
  return normCdf(x);
}

export function atmIv(days: number, snapshot?: OptionMarketSnapshot): number {
  if (!(days > 0)) return NaN;
  return snapshot?.termStructure.find(node => node.days === days)?.atm ?? NaN;
}

export interface SmileIvResolveOptions {
  readonly snapshot?: OptionMarketSnapshot | undefined;
  readonly slice?: VolSlice;
  readonly surface?: VolSurface;
  readonly expiryCode?: string;
  readonly forward?: number;
  readonly rate?: number;
  readonly dividendYield?: number;
}

function buildQuoteInputFromContract(
  c: PlanningContract,
  contractType: 'call' | 'put',
): VolQuoteInput | null {
  if (c.iv === null || !Number.isFinite(c.iv) || c.iv <= 0 || !Number.isFinite(c.strike) || c.strike <= 0) {
    return null;
  }
  const hasBbo =
    c.bid !== null &&
    c.ask !== null &&
    Number.isFinite(c.bid) &&
    c.bid > 0 &&
    Number.isFinite(c.ask) &&
    c.ask >= c.bid;
  const refMid =
    c.mark !== null && Number.isFinite(c.mark) && c.mark > 0
      ? c.mark
      : c.last !== null && Number.isFinite(c.last) && c.last > 0
        ? c.last
        : Number.NaN;
  const oi = c.openInterest ?? Number.NaN;
  if (hasBbo) {
    return {
      strike: c.strike,
      contractType,
      iv: c.iv,
      bid: c.bid,
      ask: c.ask,
      openInterest: oi,
    };
  }
  return {
    strike: c.strike,
    contractType,
    iv: c.iv,
    bid: Number.NaN,
    ask: Number.NaN,
    mid: refMid,
    openInterest: oi,
  };
}

function buildSyncedSliceInput(
  snap: SyncedChainExpirySnapshot,
  spotOverride: number,
  options?: SmileIvResolveOptions,
): VolSliceInput | null {
  if (!Number.isFinite(snap.daysToExpiry) || snap.daysToExpiry <= 0) {
    return null;
  }
  const timeToExpiry = snap.daysToExpiry / 365;
  const effSpot = Number.isFinite(spotOverride) && spotOverride > 0 ? spotOverride : snap.spot;
  const effRate = options?.rate !== undefined ? options.rate : snap.continuousRate;
  const effDiv =
    options?.dividendYield !== undefined
      ? options.dividendYield
      : snap.dividendYield;
  const effForward =
    options?.forward !== undefined && Number.isFinite(options.forward) && options.forward > 0
      ? options.forward
      : Number.isFinite(effSpot) &&
          effSpot > 0 &&
          Number.isFinite(effRate) &&
          Number.isFinite(effDiv)
        ? effSpot * Math.exp((effRate - effDiv) * timeToExpiry)
        : Number.NaN;
  if (!Number.isFinite(effForward) || effForward <= 0) {
    return null;
  }

  const quotes: VolQuoteInput[] = [];
  for (const c of snap.calls) {
    const q = buildQuoteInputFromContract(c, 'call');
    if (q !== null) quotes.push(q);
  }
  for (const p of snap.puts) {
    const q = buildQuoteInputFromContract(p, 'put');
    if (q !== null) quotes.push(q);
  }
  if (quotes.length === 0) {
    return null;
  }

  return {
    timeToExpiry,
    forward: effForward,
    ...(Number.isFinite(effSpot) && effSpot > 0 ? { spot: effSpot } : {}),
    ...(Number.isFinite(effRate) ? { rate: effRate } : {}),
    ...(Number.isFinite(effDiv) ? { dividendYield: effDiv } : {}),
    quotes,
  };
}

/**
 * Resuelve la IV desde una `VolSlice` / `VolSurface` PCHIP parametrizada en
 * log-moneyness respecto al forward `k = ln(K / F)` o desde la cadena sincronizada.
 * Sin parábola sintética de respaldo: devuelve `NaN` cuando no hay cadena/superficie válida.
 */
export function smileIv(
  spot: number,
  K: number,
  days: number,
  options?: SmileIvResolveOptions,
): number {
  if (!Number.isFinite(K) || K <= 0 || !Number.isFinite(days) || days <= 0) {
    return Number.NaN;
  }
  if (options?.slice !== undefined) {
    return evaluateSliceIvAtStrike(options.slice, K);
  }
  if (options?.surface !== undefined) {
    return evaluateSurfaceIvAtStrike(options.surface, days / 365, K);
  }
  const syncedExpiriesByCode = options?.snapshot?.expiries;
  if (!syncedExpiriesByCode?.size) {
    return Number.NaN;
  }

  const filterOpts = {
    allowReferenceMidWithoutBbo: true,
    requirePositiveBid: false,
    minOpenInterest: 0,
    maxSpreadRatio: 1.0,
    minPoints: 3,
  } as const;

  if (options?.expiryCode !== undefined) {
    const exactSnap = syncedExpiriesByCode.get(options.expiryCode);
    if (exactSnap !== undefined) {
      const sliceInput = buildSyncedSliceInput(exactSnap, spot, options);
      if (sliceInput !== null) {
        const preferCall = K >= sliceInput.forward;
        const primaryList = preferCall ? exactSnap.calls : exactSnap.puts;
        const secondaryList = preferCall ? exactSnap.puts : exactSnap.calls;
        const exactPrimary = primaryList.find(
          (c) => Math.abs(c.strike - K) <= 1e-9 && c.iv !== null && Number.isFinite(c.iv) && c.iv > 0,
        );
        if (exactPrimary?.iv !== null && exactPrimary?.iv !== undefined) {
          return exactPrimary.iv;
        }
        const exactSecondary = secondaryList.find(
          (c) => Math.abs(c.strike - K) <= 1e-9 && c.iv !== null && Number.isFinite(c.iv) && c.iv > 0,
        );
        if (exactSecondary?.iv !== null && exactSecondary?.iv !== undefined) {
          return exactSecondary.iv;
        }
        const builtSlice = buildVolSlice(sliceInput, {
          ...filterOpts,
          forward: sliceInput.forward,
        });
        return evaluateSliceIvAtStrike(builtSlice, K);
      }
    }
  }

  const sliceInputs: VolSliceInput[] = [];
  for (const snap of syncedExpiriesByCode.values()) {
    const inp = buildSyncedSliceInput(snap, spot, options);
    if (inp !== null) {
      sliceInputs.push(inp);
    }
  }
  if (sliceInputs.length === 0) {
    return Number.NaN;
  }
  const surface = buildVolSurface(sliceInputs, { filter: filterOpts });
  return evaluateSurfaceIvAtStrike(surface, days / 365, K);
}

/**
 * Percentil empírico exacto `100 * count(x <= iv) / N` sobre observaciones válidas (`x > 0`).
 * Devuelve `NaN` si la muestra está vacía o si `iv` no es finito / positivo.
 */
export function ivPercentile(iv: number, sampleOverride?: readonly number[]): number {
  if (!Number.isFinite(iv) || iv <= 0) {
    return Number.NaN;
  }
  const sample = sampleOverride ?? [];
  let validCount = 0;
  let leCount = 0;
  for (const x of sample) {
    if (Number.isFinite(x) && x > 0) {
      validCount += 1;
      if (x <= iv) {
        leCount += 1;
      }
    }
  }
  if (validCount === 0) {
    return Number.NaN;
  }
  return (100 * leCount) / validCount;
}

export type IvDiagnosis = 'Barata' | 'En rango' | 'Cara' | '—';
export const diagnose = (p: number | null | undefined): IvDiagnosis =>
  p === null || p === undefined || !Number.isFinite(p)
    ? '—'
    : p < 25
      ? 'Barata'
      : p > 75
        ? 'Cara'
        : 'En rango';

export type OptType = 'C' | 'P';

export interface CanonicalOptionPricingOptions {
  readonly dividendYield?: number;
  readonly exerciseStyle?: OptionExerciseStyle;
}

const NAN_CANONICAL_GREEKS: OptionGreeksResult = Object.freeze({
  price: Number.NaN,
  delta: Number.NaN,
  gamma: Number.NaN,
  theta: Number.NaN,
  thetaDaily: Number.NaN,
  vega: Number.NaN,
  vegaPer1Pct: Number.NaN,
  rho: Number.NaN,
  vanna: Number.NaN,
  charm: Number.NaN,
  vomma: NaN, speed: NaN, zomma: NaN, color: NaN,
});

/**
 * Valuación canónica unificada: delega en `priceBsm` (`EUROPEAN`) o
 * `priceAmericanBjerksund2002` (`AMERICAN`), preservando `dividendYield` (`q`) explícito
 * y devolviendo `NaN` sin fallbacks ante parámetros inválidos o tasas no finitas.
 */
export function priceOptionCanonical(
  type: OptType,
  spot: number,
  strike: number,
  days: number,
  volatility: number,
  rate: number,
  options?: CanonicalOptionPricingOptions,
): number {
  const dividendYield = options?.dividendYield ?? Number.NaN;
  if (
    !Number.isFinite(spot) ||
    spot <= 0 ||
    !Number.isFinite(strike) ||
    strike <= 0 ||
    !Number.isFinite(days) ||
    days <= 0 ||
    !Number.isFinite(volatility) ||
    volatility <= 0 ||
    !Number.isFinite(rate) ||
    !Number.isFinite(dividendYield)
  ) {
    return Number.NaN;
  }
  const input = {
    spot,
    strike,
    timeToExpiry: days / 365,
    rate,
    dividendYield,
    volatility,
    contractType: type === 'C' ? ('call' as const) : ('put' as const),
  };
  const style = options?.exerciseStyle ?? 'EUROPEAN';
  return style === 'AMERICAN' ? priceAmericanBjerksund2002(input) : priceBsm(input);
}

/**
 * Griegas canónicas unificadas: delega en `greeksBsm` (`EUROPEAN`) o
 * `greeksAmericanFiniteDiffOrAnalytical` (`AMERICAN`), sin fallbacks silenciosos.
 */
export function greeksOptionCanonical(
  type: OptType,
  spot: number,
  strike: number,
  days: number,
  volatility: number,
  rate: number,
  options?: CanonicalOptionPricingOptions,
): OptionGreeksResult {
  const dividendYield = options?.dividendYield ?? Number.NaN;
  if (
    !Number.isFinite(spot) ||
    spot <= 0 ||
    !Number.isFinite(strike) ||
    strike <= 0 ||
    !Number.isFinite(days) ||
    days <= 0 ||
    !Number.isFinite(volatility) ||
    volatility <= 0 ||
    !Number.isFinite(rate) ||
    !Number.isFinite(dividendYield)
  ) {
    return NAN_CANONICAL_GREEKS;
  }
  const input = {
    spot,
    strike,
    timeToExpiry: days / 365,
    rate,
    dividendYield,
    volatility,
    contractType: type === 'C' ? ('call' as const) : ('put' as const),
  };
  const style = options?.exerciseStyle ?? 'EUROPEAN';
  return style === 'AMERICAN'
    ? greeksAmericanFiniteDiffOrAnalytical(input)
    : greeksBsm(input);
}

export interface StratLeg {
  side: 1 | -1;
  type: OptType;
  K: number;
  ratio: number;
  expiryCode?: string;
  expiryLabel?: string;
  days?: number;
}

export type Family =
  | 'Bear spread'
  | 'Bull spread'
  | 'Mariposa'
  | 'Comprada'
  | 'Cuña'
  | 'Cono'
  | 'Cóndor'
  | 'Calendario';

export interface Strategy {
  id: string;
  family: Family;
  name: string;
  desc: string;
  legs: StratLeg[];
}

export interface PricedLeg extends StratLeg {
  multiplier: number;
  premium: number;
  iv: number;
  code: string;
  delta: number;
  thetaDay: number;
  bid?: number | null;
  ask?: number | null;
  bidAskPctOfMid?: number;
  hasPositiveBid?: boolean;
}

export function priceLegs(mkt: Market, legs: StratLeg[]): PricedLeg[] {
  const rate = mkt.rate;
  const dividendYield =
    mkt.dividendYield !== undefined
      ? mkt.dividendYield
      : mkt.snapshot?.dividendYield ?? Number.NaN;
  const exerciseStyle = mkt.exerciseStyle ?? resolveDefaultExerciseStyle(mkt.ticker, mkt.market);

  return legs.map((l) => {
    const legExpCode = l.expiryCode ?? mkt.expiryCode;
    const legDays = l.days !== undefined && Number.isFinite(l.days) && l.days > 0 ? l.days : mkt.days;
    const live = mkt.snapshot?.quotes.get(`${legExpCode}|${l.type}|${String(l.K)}`);
    const iv =
      live?.iv !== null && live?.iv !== undefined && Number.isFinite(live.iv) && live.iv > 0
        ? live.iv
        : smileIv(mkt.spot, l.K, legDays, {
            snapshot: mkt.snapshot,
            expiryCode: legExpCode,
            rate,
            dividendYield,
          });

    const hasLiveBbo =
      live?.bid !== null &&
      live?.bid !== undefined &&
      Number.isFinite(live.bid) &&
      live.bid > 0 &&
      live.ask !== null &&
      Number.isFinite(live.ask) &&
      live.ask >= live.bid;
    const bboExecPrice = hasLiveBbo ? (l.side > 0 ? live.ask : live.bid) : null;
    const livePrice =
      bboExecPrice ??
      live?.mark ??
      live?.last ??
      (live?.bid != null && live.ask != null ? (live.bid + live.ask) / 2 : null);

    const modelGreeks = greeksOptionCanonical(l.type, mkt.spot, l.K, legDays, iv, rate, {
      dividendYield,
      exerciseStyle,
    });
    const pModel = modelGreeks.price;
    const premiumRaw = livePrice ?? pModel;
    const legBidAskPct =
      live?.bid != null && live.ask != null
        ? computeLegBidAskPctOfMid(live.bid, live.ask)
        : Number.NaN;

    const delta =
      live?.delta !== null && live?.delta !== undefined && Number.isFinite(live.delta)
        ? live.delta
        : modelGreeks.delta;

    const thetaDay =
      legDays >= 1 && live?.thetaDaily !== null && live?.thetaDaily !== undefined && Number.isFinite(live.thetaDaily)
        ? live.thetaDaily
        : modelGreeks.thetaDaily;

    return {
      ...l,
      multiplier: live?.contractMultiplier ?? mkt.lotSize ?? LOT,
      premium: premiumRaw,
      iv,
      code: live?.symbol ?? `${mkt.codePrefix}${l.type === 'C' ? 'C' : 'V'}${fk(l.K)}${legExpCode}`,
      delta,
      thetaDay,
      bid: live?.bid ?? null,
      ask: live?.ask ?? null,
      bidAskPctOfMid: legBidAskPct,
      hasPositiveBid: hasLiveBbo,
    };
  });
}

function legValue(mkt: Market, l: PricedLeg, S: number, daysLeft: number): number {
  if (!Number.isFinite(S) || S < 0) return Number.NaN;
  if (daysLeft <= 0) return l.type === 'C' ? Math.max(0, S - l.K) : Math.max(0, l.K - S);
  const dividendYield =
    mkt.dividendYield !== undefined
      ? mkt.dividendYield
      : mkt.snapshot?.dividendYield ?? Number.NaN;
  const exerciseStyle = mkt.exerciseStyle ?? resolveDefaultExerciseStyle(mkt.ticker, mkt.market);
  const far = l.days ?? mkt.days;
  const iv = far > mkt.days && daysLeft <= far - mkt.days
    ? residualIv(mkt.days, far, atmIv(mkt.days, mkt.snapshot), l.iv) : l.iv;
  if (S === 0) return l.type === 'C' ? 0 :
    l.K * Math.max(exerciseStyle === 'AMERICAN' ? 1 : 0, Math.exp(-mkt.rate * daysLeft / 365));
  return priceOptionCanonical(l.type, S, l.K, daysLeft, iv, mkt.rate, {
    dividendYield,
    exerciseStyle,
  });
}

export interface Zone {
  lo: number;
  hi: number;
  openLo: boolean;
  openHi: boolean;
}

export interface Evaluation {
  strategy: Strategy;
  legs: PricedLeg[];
  cash: number;
  commission: number;
  maxGain: number | null;
  maxLoss: number | null;
  zones: Zone[];
  breakevens: number[];
  pop: number;
  popHist: number;
  gainAtTarget: number;
  daysLeft: number;
  bidAskPctOfMid: number;
  liquiditySemaphore: LiquiditySemaphore;
  eligibleForAutoRanking: boolean;
  pnl: (S: number) => number;
  pnlAt: (S: number, elapsed: number) => number;
}

export function makePnlAt(mkt: Market, legs: PricedLeg[], commission: number, valueAt = legValue) {
  return (S: number, elapsed: number) => {
    let v = -commission;
    for (const l of legs) {
      if (!Number.isFinite(l.premium)) return Number.NaN;
      const baseDays = l.days !== undefined && Number.isFinite(l.days) && l.days > 0 ? l.days : mkt.days;
      const dl = Math.max(0, baseDays - elapsed);
      v += l.side * l.ratio * l.multiplier * (valueAt(mkt, l, S, dl) - l.premium);
    }
    return v;
  };
}

/** Probabilidad de terminar arriba de `p` dentro de `elapsed` días. */
export function probAbove(mkt: Market, p: number, elapsed: number, sigma: number, drift: number): number {
  if (!Number.isFinite(mkt.spot) || mkt.spot <= 0 || !Number.isFinite(p) || p <= 0) return Number.NaN;
  if (elapsed <= 0) return mkt.spot > p ? 1 : 0;
  if (!Number.isFinite(sigma) || sigma <= 0 || !Number.isFinite(drift)) return Number.NaN;
  const t = elapsed / 365;
  const d2 = (Math.log(mkt.spot / p) + (drift - (sigma * sigma) / 2) * t) / (sigma * Math.sqrt(t));
  return ncdf(d2);
}

/** Evalúa una estrategia (1 unidad) en el horizonte `elapsed` días desde hoy. */
export function evaluate(
  mkt: Market, strategy: Strategy, target: number, elapsed = mkt.days, valueAt = legValue,
): Evaluation {
  const legs = priceLegs(mkt, strategy.legs);
  const allPriced = legs.every((l) => Number.isFinite(l.premium) && l.multiplier > 0 && Number.isFinite(l.multiplier));
  const commission = allPriced
    ? legs.reduce((a, l) => a + entryFee(mkt.market ?? 'AR', mkt.snapshot?.asOfUtcSec ?? NaN,
        false, l.side > 0, l.ratio, l.premium, l.multiplier), 0)
    : Number.NaN;
  const cash = allPriced
    ? legs.reduce((a, l) => a - l.side * l.premium * l.ratio * l.multiplier, 0)
    : Number.NaN;
  const horizon = Math.max(0, Math.min(mkt.days, elapsed));
  const daysLeft = mkt.days - horizon;

  const legPcts = legs
    .map((l) => l.bidAskPctOfMid ?? Number.NaN)
    .filter((v) => Number.isFinite(v));
  const bidAskPctOfMid =
    legPcts.length === legs.length && legs.length > 0
      ? Math.max(...legPcts)
      : Number.NaN;
  const liquiditySemaphore = classifyLiquiditySemaphore(bidAskPctOfMid);

  const hasLiveChainForExpiry = mkt.snapshot?.expiries.has(mkt.expiryCode);
  const perShareNetDebitOrCredit = Number.isFinite(cash) ? Math.abs(cash) / (legs[0]?.multiplier ?? NaN) : NaN;
  const meetsDebitFloor = perShareNetDebitOrCredit >= DEFAULT_MIN_SPREAD_DEBIT - 1e-12;
  const meetsLiveLiquidity =
    !hasLiveChainForExpiry ||
    (legs.every((l) => l.hasPositiveBid === true) &&
      Number.isFinite(bidAskPctOfMid) &&
      bidAskPctOfMid <= DEFAULT_MAX_BID_ASK_PCT_OF_MID + 1e-9);
  const eligibleForAutoRanking = allPriced && Number.isFinite(commission) && meetsDebitFloor && meetsLiveLiquidity;

  const pnlAt = makePnlAt(mkt, legs, commission, valueAt);
  const pnl = (S: number) => pnlAt(S, horizon);

  if (!Number.isFinite(mkt.spot) || mkt.spot <= 0 || !allPriced || !Number.isFinite(commission)) {
    return {
      strategy,
      legs,
      cash,
      commission,
      maxGain: null,
      maxLoss: null,
      zones: [],
      breakevens: [],
      pop: Number.NaN,
      popHist: Number.NaN,
      gainAtTarget: Number.NaN,
      daysLeft,
      bidAskPctOfMid,
      liquiditySemaphore,
      eligibleForAutoRanking: false,
      pnl,
      pnlAt,
    };
  }

  const evalDivYield =
    mkt.dividendYield !== undefined
      ? mkt.dividendYield
      : mkt.snapshot?.dividendYield ?? Number.NaN;

  const positions = legs.map((l): BuilderLeg => ({
    id: l.code, type: l.type === 'C' ? 'Call' : 'Put', side: l.side > 0 ? 'Compra' : 'Venta',
    strike: l.K, qty: l.ratio, premium: l.premium, iv: l.iv * 100, delta: l.delta,
    theta: l.thetaDay, days: l.days ?? mkt.days, multiplier: l.multiplier,
  }));
  return {
    strategy,
    legs,
    cash,
    commission,
    ...projectBuilderPayoff(positions, pnl, mkt.spot, mkt.days, horizon, mkt.rate, evalDivYield,
      atmIv(mkt.days, mkt.snapshot), mkt.snapshot?.historicalVol ?? NaN,
      mkt.exerciseStyle ?? resolveDefaultExerciseStyle(mkt.ticker, mkt.market)),
    gainAtTarget: pnl(target),
    daysLeft,
    bidAskPctOfMid,
    liquiditySemaphore,
    eligibleForAutoRanking,
    pnl,
    pnlAt,
  };
}

/**
 * Numerical projection used by the map when an option still has time value.
 * Pricing and volatility inputs belong to the caller, including edited positions.
 */
export function projectOptionPayoff(
  spot: number,
  horizon: number,
  pnl: (price: number) => number,
  volatility: number,
  drift: number,
  historicalVolatility: number,
  strikes: readonly number[] = [],
  tailSlope?: number,
): Pick<Evaluation, 'maxGain' | 'maxLoss' | 'zones' | 'breakevens' | 'pop' | 'popHist'> {
  const lo0 = 0;
  const hi0 = Math.max(spot * 4, ...strikes.map(k => k * 2));
  const nodes = [...new Set([...strikes, ...Array.from({length: 801}, (_,i) => hi0 * i / 800)])]
    .sort((a,b) => a-b);
  const values = nodes.map(pnl);
  if (!values.every(Number.isFinite)) {
    return { maxGain: NaN, maxLoss: NaN, zones: [], breakevens: [], pop: NaN, popHist: NaN };
  }
  const slope = tailSlope ?? (pnl(hi0) - pnl(hi0 * .75));
  const maxGain = slope > 0 ? null : Math.max(...values);
  const maxLoss = slope < 0 ? null : Math.max(0, -Math.min(...values));

  const zones: Zone[] = [];
  const breakevens: number[] = [];
  let prevS = lo0;
  let prevV = pnl(lo0);
  let cur: { lo: number; openLo: boolean } | null = prevV > 0 ? { lo: lo0, openLo: true } : null;
  for (const [i,S] of nodes.entries()) {
    if (i === 0) continue;
    const v = values[i] ?? NaN;
    if (prevV > 0 !== v > 0) {
      let left = prevS;
      let right = S;
      for (let step = 0; step < 50; step++) {
        const mid = (left + right) / 2;
        if ((pnl(mid) > 0) === (prevV > 0)) left = mid;
        else right = mid;
      }
      const x = (left + right) / 2;
      breakevens.push(x);
      if (v > 0) cur = { lo: x, openLo: false };
      else if (cur) {
        zones.push({ lo: cur.lo, hi: x, openLo: cur.openLo, openHi: false });
        cur = null;
      }
    }
    prevS = S;
    prevV = v;
  }
  if (cur) zones.push({ lo: cur.lo, hi: hi0, openLo: cur.openLo, openHi: true });

  const prob = (sigma: number, drift: number) => {
    if (!Number.isFinite(sigma) || sigma <= 0 || !Number.isFinite(drift)) return Number.NaN;
    if (horizon <= 0) return pnl(spot) > 0 ? 1 : 0;
    const t = horizon / 365;
    const sd = sigma * Math.sqrt(t);
    const mu = (drift - (sigma * sigma) / 2) * t;
    const cdf = (x: number) => normCdf((Math.log(x / spot) - mu) / sd);
    return zones.reduce((sum, zone) => sum + (zone.openHi ? 1 : cdf(zone.hi)) -
      (zone.openLo ? 0 : cdf(zone.lo)), 0);
  };

  return {
    maxGain, maxLoss, zones, breakevens,
    pop: prob(volatility, drift),
    popHist: prob(historicalVolatility, 0),
  };
}

function verticals(mkt: Market, down: boolean): Strategy[] {
  const ks = [...new Set(mkt.strikes.filter((k) => Number.isFinite(k) && k > 0))].sort((a, b) => a - b);
  const out: Strategy[] = [];
  for (let i = 0; i < ks.length; i++) {
    for (let j = i + 1; j < ks.length; j++) {
      const lo = ks[i];
      const hi = ks[j];
      if (lo === undefined || hi === undefined || !(lo < hi - 1e-9)) continue;
      if (hi - lo > mkt.step * 6) continue;
      out.push(
        down
          ? {
              id: `bps-${String(lo)}-${String(hi)}`,
              family: 'Bear spread',
              name: `Bear spread puts ${fk(lo)}/${fk(hi)}`,
              desc: 'Bajista con riesgo acotado: comprás el put alto y lo financiás vendiendo el bajo',
              legs: [
                { side: 1, type: 'P', K: hi, ratio: 1 },
                { side: -1, type: 'P', K: lo, ratio: 1 },
              ],
            }
          : {
              id: `bcs-${String(lo)}-${String(hi)}`,
              family: 'Bull spread',
              name: `Bull spread calls ${fk(lo)}/${fk(hi)}`,
              desc: 'Alcista con riesgo acotado: comprás el call bajo y vendés el alto',
              legs: [
                { side: 1, type: 'C', K: lo, ratio: 1 },
                { side: -1, type: 'C', K: hi, ratio: 1 },
              ],
            }
      );
    }
  }
  return out;
}

export function butterflies(mkt: Market): Strategy[] {
  const ks = [...new Set(mkt.strikes.filter((k) => Number.isFinite(k) && k > 0))].sort((a, b) => a - b);
  if (ks.length < 3) return [];
  const out: Strategy[] = [];
  const maxWing = Math.max(mkt.step * 4, mkt.spot * 0.12);
  for (let i = 0; i < ks.length - 2; i += 1) {
    const lo = ks[i];
    if (lo === undefined) continue;
    for (let j = i + 1; j < ks.length - 1; j += 1) {
      const c = ks[j];
      if (c === undefined) continue;
      const wL = c - lo;
      if (wL <= 1e-9 || wL > maxWing + 1e-6) continue;
      for (let m = j + 1; m < ks.length; m += 1) {
        const hi = ks[m];
        if (hi === undefined) continue;
        if (!isValidButterflyStrikes(lo, c, hi, true)) continue;
        const lLo = fk(lo);
        const lMid = fk(c);
        const lHi = fk(hi);
        if (lLo === lMid || lMid === lHi || lLo === lHi) continue;
        for (const type of ['C', 'P'] as const) {
          out.push({
            id: `bfly-${type}-${String(lo)}-${String(c)}-${String(hi)}`,
            family: 'Mariposa',
            name: `Mariposa ${type === 'C' ? 'calls' : 'puts'} ${lLo}/${lMid}/${lHi}`,
            desc: 'Zona de precios: la ganancia máxima está en la base del medio',
            legs: [
              { side: 1, type, K: lo, ratio: 1 },
              { side: -1, type, K: c, ratio: 2 },
              { side: 1, type, K: hi, ratio: 1 },
            ],
          });
        }
      }
    }
  }
  return out;
}

function condors(mkt: Market): Strategy[] {
  const ks = [...new Set(mkt.strikes.filter((k) => Number.isFinite(k) && k > 0))].sort((a, b) => a - b);
  if (ks.length < 4) return [];
  const strikeSet = new Set(ks);
  const out: Strategy[] = [];
  const w = mkt.step;
  for (let i = 1; i < ks.length - 2; i++) {
    for (let j = i + 1; j < ks.length - 1; j++) {
      const k2 = ks[i];
      const k3 = ks[j];
      if (k2 === undefined || k3 === undefined || !(k2 < k3 - 1e-9)) continue;
      if (k3 - k2 > mkt.step * 6) continue;
      const k1 = k2 - w;
      const k4 = k3 + w;
      if (!(k1 < k2 - 1e-9 && k3 < k4 - 1e-9)) continue;
      if (!strikeSet.has(k1) || !strikeSet.has(k4)) continue;
      out.push({
        id: `condor-${String(k1)}-${String(k2)}-${String(k3)}-${String(k4)}`,
        family: 'Cóndor',
        name: `Cóndor calls ${fk(k1)}/${fk(k2)}/${fk(k3)}/${fk(k4)}`,
        desc: 'Zona de ganancia amplia entre las dos bases vendidas',
        legs: [
          { side: 1, type: 'C', K: k1, ratio: 1 },
          { side: -1, type: 'C', K: k2, ratio: 1 },
          { side: -1, type: 'C', K: k3, ratio: 1 },
          { side: 1, type: 'C', K: k4, ratio: 1 },
        ],
      });
    }
  }
  return out;
}

function singles(mkt: Market, down: boolean): Strategy[] {
  return mkt.strikes.map((k) =>
    down
      ? {
          id: `lp-${String(k)}`,
          family: 'Comprada' as const,
          name: `Put comprado ${fk(k)}`,
          desc: 'Bajista simple: ganás más cuanto más baja; lo más que perdés es la prima',
          legs: [{ side: 1 as const, type: 'P' as const, K: k, ratio: 1 }],
        }
      : {
          id: `lc-${String(k)}`,
          family: 'Comprada' as const,
          name: `Call comprado ${fk(k)}`,
          desc: 'Alcista simple: ganás más cuanto más sube; lo más que perdés es la prima',
          legs: [{ side: 1 as const, type: 'C' as const, K: k, ratio: 1 }],
        }
  );
}

function longVol(mkt: Market): Strategy[] {
  const ks = mkt.strikes;
  const out: Strategy[] = [];
  for (const k of ks.filter((x) => Math.abs(x - mkt.spot) <= mkt.step * 2)) {
    out.push({
      id: `straddle-${String(k)}`,
      family: 'Cono',
      name: `Cono comprado ${fk(k)}`,
      desc: 'Ganás si se mueve fuerte para cualquier lado; lo peor es que termine en la base',
      legs: [
        { side: 1, type: 'P', K: k, ratio: 1 },
        { side: 1, type: 'C', K: k, ratio: 1 },
      ],
    });
  }
  for (const kp of ks.filter((x) => x < mkt.spot && mkt.spot - x <= mkt.step * 5)) {
    for (const kc of ks.filter((x) => x > mkt.spot && x - mkt.spot <= mkt.step * 5)) {
      out.push({
        id: `strangle-${String(kp)}-${String(kc)}`,
        family: 'Cuña',
        name: `Cuña comprada ${fk(kp)}/${fk(kc)}`,
        desc: 'Más barata que el cono: necesita un movimiento más grande para ganar',
        legs: [
          { side: 1, type: 'P', K: kp, ratio: 1 },
          { side: 1, type: 'C', K: kc, ratio: 1 },
        ],
      });
    }
  }
  return out;
}

export function generateCandidates(mkt: Market, target: number): Strategy[] {
  if (!Number.isFinite(mkt.spot) || mkt.strikes.length === 0) return [];
  const down = target < mkt.spot;
  return [...verticals(mkt, down), ...butterflies(mkt), ...singles(mkt, down)];
}

export type MapMode = 'precio' | 'rango' | 'mueve';

export interface MapGoal {
  mode: MapMode;
  price: number | null;
  range: [number, number] | null;
  move: number | null;
}

export const goalReady = (g: MapGoal) =>
  g.mode === 'precio'
    ? g.price != null
    : g.mode === 'rango'
    ? g.range != null && g.range[1] - g.range[0] > 0
    : g.move != null && g.move > 0;

export function goalCenter(mkt: Market, g: MapGoal): number {
  if (g.mode === 'precio') return g.price ?? mkt.spot;
  if (g.mode === 'rango' && g.range) return (g.range[0] + g.range[1]) / 2;
  return mkt.spot;
}

export function goalGain(mkt: Market, g: MapGoal, pnl: (S: number) => number): number {
  if (g.mode === 'rango' && g.range) {
    const [lo, hi] = g.range;
    let acc = 0;
    for (let i = 0; i <= 12; i++) acc += pnl(lo + ((hi - lo) * i) / 12);
    return acc / 13;
  }
  if (g.mode === 'mueve' && g.move != null) return Math.min(pnl(mkt.spot + g.move), pnl(mkt.spot - g.move));
  return pnl(g.price ?? mkt.spot);
}

export function candidatesForGoal(mkt: Market, g: MapGoal): Strategy[] {
  if (!Number.isFinite(mkt.spot) || mkt.strikes.length === 0) return [];
  if (g.mode === 'rango') return [...butterflies(mkt), ...condors(mkt)];
  if (g.mode === 'mueve') return longVol(mkt);
  return generateCandidates(mkt, g.price ?? mkt.spot);
}

/**
 * Each candidate visits the same price grid. Reuse just the model value of a
 * contract on that grid, never the side-specific execution premium or the P&L.
 * The cache lives only for this synchronous ranking, even if a caller retains
 * a candidate's pnlAt function for later inspection.
 */
export function evaluatePlanningCandidates(mkt: Market, goal: MapGoal, elapsed: number): Evaluation[] {
  const target = goalCenter(mkt, goal);
  const strategies = candidatesForGoal(nearTarget(mkt, target), goal);
  const remaining = mkt.days - elapsed;
  if (!(remaining > 0)) return strategies.map(strategy => evaluate(mkt, strategy, target, elapsed));

  const contracts = new Map<string, Map<number, number>>();
  let grids: Map<PricedLeg, Map<number, number>> | undefined = new Map();
  const valueAt: typeof legValue = (market, leg, price, daysLeft) => {
    if (!grids || daysLeft !== remaining || !(leg.iv > 0) || !Number.isFinite(leg.iv)) {
      return legValue(market, leg, price, daysLeft);
    }
    let grid = grids.get(leg);
    if (!grid) {
      const key = JSON.stringify([leg.expiryCode ?? market.expiryCode, leg.type, leg.K, leg.iv]);
      grid = contracts.get(key);
      if (!grid) {
        grid = new Map();
        contracts.set(key, grid);
      }
      grids.set(leg, grid);
    }
    const cached = grid.get(price);
    if (cached !== undefined) return cached;
    const value = legValue(market, leg, price, daysLeft);
    grid.set(price, value);
    return value;
  };
  const evaluated = strategies.map(strategy => evaluate(mkt, strategy, target, elapsed, valueAt));
  grids = undefined;
  contracts.clear();
  return evaluated;
}

export interface Sized {
  ev: Evaluation;
  units: number;
  gain: number;
  risk: number;
}

export function sizeForBudget(
  evs: Evaluation[],
  budget: number,
  gainOf: (ev: Evaluation) => number = (ev) => ev.gainAtTarget
): Sized[] {
  const out: Sized[] = [];
  for (const ev of evs) {
    if (!ev.eligibleForAutoRanking) continue;
    const g = gainOf(ev);
    if (!Number.isFinite(g) || ev.maxLoss == null || ev.maxLoss <= 0 || g < ev.maxLoss * MIN_REWARD_RISK) continue;
    const units = Math.floor(budget / ev.maxLoss);
    if (units < 1) continue;
    out.push({ ev, units, gain: g * units, risk: ev.maxLoss * units });
  }
  return out;
}

export function pickThree(list: Sized[]): { seguido?: Sized; medio?: Sized; grande?: Sized } {
  if (!list.length) return {};
  const byPop = [...list].sort((a, b) => b.ev.pop - a.ev.pop || b.gain - a.gain);
  const byGain = [...list].sort((a, b) => b.gain - a.gain || b.ev.pop - a.ev.pop);
  const seguido = byPop[0];
  const grande = byGain[0];
  if (!seguido || !grande) return {};

  const between = list.filter(
    (s) => s !== seguido && s !== grande && s.ev.pop < seguido.ev.pop && s.ev.pop > grande.ev.pop
  );
  const rest = list.filter((s) => s !== seguido && s !== grande);
  const pool = between.length ? between : rest.length ? rest : list;
  const mid = (seguido.ev.pop + grande.ev.pop) / 2;
  const medio = [...pool].sort(
    (a, b) => Math.abs(a.ev.pop - mid) - Math.abs(b.ev.pop - mid) || b.gain - a.gain
  )[0];
  return {
    seguido,
    ...(medio !== undefined ? { medio } : {}),
    grande,
  };
}
export type StrategyFamilyId =
  | 'sugeridas'
  | 'bull_spread'
  | 'bear_spread'
  | 'mariposas'
  | 'condores'
  | 'conos'
  | 'cunas'
  | 'sinteticos'
  | 'ratios'
  | 'calendarios'
  | 'compradas'
  | 'lanzadas'
  | 'lanz_cubierto'
  | 'married_put'
  | 'collar';

export interface BuilderLeg {
  readonly multiplier?: number;
  expiryCode?: string;
  expiryLabel?: string;
  days?: number;
  id: string;
  side: 'Compra' | 'Venta';
  type: 'Call' | 'Put' | 'Subyacente';
  strike: number;
  qty: number;
  premium: number;
  iv: number;
  delta: number;
  theta: number;
}

export interface GreekComponentRow {
  global: number;
  call: number;
  put: number;
  stock: number;
}

export type PopMeasure = 'RISK_NEUTRAL_Q';

export interface WinningPayoffInterval {
  readonly lo: number;
  readonly hi: number | null;
  readonly probability: number;
}

export interface BuilderAnalyticsOptions {
  readonly snapshot?: OptionMarketSnapshot;
  /** Starting price for the distribution. A scenario target changes the stress grid only. */
  readonly probabilitySpot?: number;
  /** Front ATM volatility, in decimal units, captured with the selected chain. */
  readonly atmIvDec?: number;
  readonly dividendYield?: number;
  readonly rateCont?: number;
  readonly exerciseStyle?: OptionExerciseStyle;
}

export interface BuilderAnalytics {
  payoffGrid: { spot: number; pnlFinish: number; pnlTheo: number }[];
  stressRows: { stepPct: number; projSpot: number; finishPnl: number; theoNow: number }[];
  oiByGridSpot: { callOi: number; putOi: number }[];
  netCash: number;
  totalCommission: number;
  maxGain: number;
  maxLoss: number;
  unlimitedGain: boolean;
  unlimitedLoss: boolean;
  breakevens: number[];
  pop: number;
  popMeasure: PopMeasure;
  dividendYield: number;
  expectedMoveAbs: number;
  expectedMovePct: number;
  delta: GreekComponentRow;
  gamma: GreekComponentRow;
  vega: GreekComponentRow;
  theta: GreekComponentRow;
  rho: GreekComponentRow;
}

export function legBsValue(
  leg: BuilderLeg,
  spot: number,
  daysLeft: number,
  ivShiftPts: number,
  rateDec: number,
  floorDays = 0,
  dividendYield = Number.NaN,
  exerciseStyle: OptionExerciseStyle = 'EUROPEAN',
): number {
  if (!Number.isFinite(spot) || spot < 0) return Number.NaN;
  if (leg.type === 'Subyacente') return spot;
  if (!Number.isFinite(daysLeft) || daysLeft < 0) return Number.NaN;
  if (!Number.isFinite(leg.strike) || leg.strike <= 0) return Number.NaN;
  const optType = leg.type === 'Call' ? 'C' : 'P';
  // At the zero-day label, only an explicit intraday time can give a nonzero maturity.
  const effectiveDays = daysLeft > 0 ? daysLeft : floorDays;
  if (effectiveDays <= 0) {
    return optType === 'C' ? Math.max(0, spot - leg.strike) : Math.max(0, leg.strike - spot);
  }
  if (spot === 0) return optType === 'C' ? 0 : leg.strike * Math.max(exerciseStyle === 'AMERICAN' ? 1 : 0, Math.exp(-rateDec * effectiveDays / 365));
  if (!Number.isFinite(leg.iv) || leg.iv <= 0 || !Number.isFinite(ivShiftPts)) {
    return Number.NaN;
  }
  const shiftedIvPct = leg.iv + ivShiftPts;
  if (shiftedIvPct <= 0) {
    return Number.NaN;
  }
  const sigma = shiftedIvPct / 100;
  return priceOptionCanonical(optType, spot, leg.strike, effectiveDays, sigma, rateDec, {
    dividendYield,
    exerciseStyle,
  });
}

const BREAKEVEN_ZERO_EPS = 1e-12;
const BREAKEVEN_DEDUP_TOL = 1e-9;

/**
 * Pieza P1-5: resolución analítica exacta de todas las raíces reales `S_T > 0`
 * del payoff continuo lineal por tramos al vencimiento `Π(S_T) = 0`, incluyendo
 * la semirrecta derecha `(K_m, +∞)` sin techo `1.85·S` ni piso `0.35·S`.
 */
export function solvePiecewiseLinearBreakevens(
  legs: readonly BuilderLeg[],
  pnlAtSpot: (spotAtExpiry: number) => number,
): {
  readonly breakevens: number[];
  readonly tailSlope: number;
  readonly nodes: readonly number[];
  readonly hasValidPayoff: boolean;
} {
  if (legs.length === 0) {
    return { breakevens: [], tailSlope: Number.NaN, nodes: [], hasValidPayoff: false };
  }
  for (const leg of legs) {
    if (
      !Number.isFinite(leg.premium) ||
      !Number.isFinite(leg.qty) ||
      leg.qty <= 0 ||
      (leg.type !== 'Subyacente' && (!Number.isFinite(leg.strike) || leg.strike <= 0))
    ) {
      return { breakevens: [], tailSlope: Number.NaN, nodes: [], hasValidPayoff: false };
    }
  }

  const strikes = [
    ...new Set(
      legs
        .filter((leg) => leg.type !== 'Subyacente' && Number.isFinite(leg.strike) && leg.strike > 0)
        .map((leg) => leg.strike),
    ),
  ].sort((a, b) => a - b);

  const nodes: number[] = [0, ...strikes];
  let tailSlope = 0;
  for (const leg of legs) {
    if (leg.type !== 'Put') {
      const shares = leg.type === 'Call' ? leg.qty * (leg.multiplier ?? LOT) : leg.qty;
      tailSlope += leg.side === 'Compra' ? shares : -shares;
    }
  }
  if (!Number.isFinite(tailSlope)) {
    return { breakevens: [], tailSlope: Number.NaN, nodes, hasValidPayoff: false };
  }

  const vals = nodes.map((x) => pnlAtSpot(x));
  if (vals.some((v) => !Number.isFinite(v))) {
    return { breakevens: [], tailSlope: Number.NaN, nodes, hasValidPayoff: false };
  }

  const allZero =
    vals.every((v) => Math.abs(v) <= BREAKEVEN_ZERO_EPS) &&
    Math.abs(tailSlope) <= BREAKEVEN_ZERO_EPS;

  const rawRoots: number[] = [];
  if (!allZero) {
    for (let i = 0; i < nodes.length; i += 1) {
      const xCurr = nodes[i];
      const yCurr = vals[i];
      if (xCurr === undefined || yCurr === undefined) continue;
      if (xCurr > BREAKEVEN_ZERO_EPS && Math.abs(yCurr) <= BREAKEVEN_ZERO_EPS) {
        rawRoots.push(xCurr);
      }
      if (i + 1 < nodes.length) {
        const xNext = nodes[i + 1];
        const yNext = vals[i + 1];
        if (xNext === undefined || yNext === undefined) continue;
        if (
          Math.abs(yCurr) > BREAKEVEN_ZERO_EPS &&
          Math.abs(yNext) > BREAKEVEN_ZERO_EPS &&
          ((yCurr < 0 && yNext > 0) || (yCurr > 0 && yNext < 0))
        ) {
          const root = xCurr - (yCurr * (xNext - xCurr)) / (yNext - yCurr);
          if (Number.isFinite(root) && root > BREAKEVEN_ZERO_EPS) {
            rawRoots.push(root);
          }
        }
      }
    }

    const xLast = nodes[nodes.length - 1];
    const yLast = vals[vals.length - 1];
    if (
      xLast !== undefined &&
      yLast !== undefined &&
      Math.abs(yLast) > BREAKEVEN_ZERO_EPS &&
      Math.abs(tailSlope) > BREAKEVEN_ZERO_EPS &&
      ((yLast < 0 && tailSlope > 0) || (yLast > 0 && tailSlope < 0))
    ) {
      const rootTail = xLast - yLast / tailSlope;
      if (Number.isFinite(rootTail) && rootTail > xLast + BREAKEVEN_ZERO_EPS) {
        rawRoots.push(rootTail);
      }
    }
  }

  rawRoots.sort((a, b) => a - b);
  const breakevens: number[] = [];
  for (const r of rawRoots) {
    const prev = breakevens[breakevens.length - 1];
    if (prev === undefined || Math.abs(r - prev) > BREAKEVEN_DEDUP_TOL) {
      breakevens.push(r);
    }
  }

  return { breakevens, tailSlope, nodes, hasValidPayoff: true };
}

/**
 * Pieza P1-5: integración lognormal multi-intervalo exacta sobre `0 = b_0 < b_1 < ... < b_k < +∞`
 * bajo medida neutral al riesgo `ℚ` con drift `(r - q - 0.5·σ²)·T` y `normCdf` de precisión `erfc`.
 */
export function computeExactLognormalPop(params: {
  readonly spot: number;
  readonly timeToExpiryYears: number;
  readonly rate: number;
  readonly dividendYield: number;
  readonly volatility: number;
  readonly breakevens: readonly number[];
  readonly nodes: readonly number[];
  readonly hasValidPayoff: boolean;
  readonly pnlAtSpot: (spotAtExpiry: number) => number;
}): { readonly pop: number; readonly winningIntervals: readonly WinningPayoffInterval[] } {
  const {
    spot,
    timeToExpiryYears,
    rate,
    dividendYield,
    volatility,
    breakevens,
    nodes,
    hasValidPayoff,
    pnlAtSpot,
  } = params;

  if (
    !hasValidPayoff ||
    !Number.isFinite(spot) ||
    spot <= 0 ||
    !Number.isFinite(timeToExpiryYears) ||
    timeToExpiryYears <= 0 ||
    !Number.isFinite(volatility) ||
    volatility <= 0 ||
    !Number.isFinite(rate) ||
    !Number.isFinite(dividendYield)
  ) {
    return { pop: Number.NaN, winningIntervals: [] };
  }

  const volSqrtT = volatility * Math.sqrt(timeToExpiryYears);
  if (!Number.isFinite(volSqrtT) || volSqrtT <= 0) {
    return { pop: Number.NaN, winningIntervals: [] };
  }

  const driftTerm = (rate - dividendYield - 0.5 * volatility * volatility) * timeToExpiryYears;
  const zAt = (bound: number): number => (Math.log(bound / spot) - driftTerm) / volSqrtT;

  const intervalProb = (lo: number, hi: number | null): number => {
    if (hi !== null && hi <= lo) {
      return 0;
    }
    if (lo <= 0) {
      return hi === null ? 1 : Math.min(1, Math.max(0, normCdf(zAt(hi))));
    }
    const zLo = zAt(lo);
    if (hi === null) {
      return Math.min(1, Math.max(0, normCdf(-zLo)));
    }
    const zHi = zAt(hi);
    // Evita cancelación catastrófica `1 - Φ` cuando ambos bordes están en la cola derecha (`z > 0`).
    const rawDiff = zLo > 0 ? normCdf(-zLo) - normCdf(-zHi) : normCdf(zHi) - normCdf(zLo);
    return Math.min(1, Math.max(0, rawDiff));
  };

  const boundaries: (number | null)[] = [0, ...breakevens, null];
  const lastNode = nodes[nodes.length - 1] ?? 0;
  const lastBe = breakevens[breakevens.length - 1] ?? 0;
  const maxRef = Math.max(lastNode, lastBe, spot);

  let popSum = 0;
  const winningIntervals: WinningPayoffInterval[] = [];

  for (let j = 0; j < boundaries.length - 1; j += 1) {
    const loBound = boundaries[j];
    const hiBound = boundaries[j + 1];
    const loNum = loBound ?? 0;
    const midSpot =
      hiBound !== null && hiBound !== undefined
        ? 0.5 * (loNum + hiBound)
        : Math.max(loNum, maxRef) + Math.max(1, 0.25 * maxRef);
    const pnlMid = pnlAtSpot(midSpot);
    if (Number.isFinite(pnlMid) && pnlMid > BREAKEVEN_ZERO_EPS) {
      const prob = intervalProb(loNum, hiBound ?? null);
      popSum += prob;
      winningIntervals.push({
        lo: loNum,
        hi: hiBound ?? null,
        probability: prob,
      });
    }
  }

  return {
    pop: Math.min(1, Math.max(0, popSum)),
    winningIntervals,
  };
}

/** A calendar is always valued at the selected (front) date. */
export function horizonLeg(leg: BuilderLeg, days: number, left: number, frontIv: number, shift: number): BuilderLeg {
  if (left !== 0 || leg.days === undefined || leg.days <= days || leg.type === 'Subyacente') return leg;
  const sigma = residualIv(days, leg.days, frontIv + shift / 100, (leg.iv + shift) / 100);
  return { ...leg, iv: sigma * 100 - shift };
}

export function builderDaysLeft(leg: BuilderLeg, baseDays: number, frontDaysLeft: number): number {
  if (leg.days === undefined) return frontDaysLeft;
  if (!Number.isFinite(leg.days) || !Number.isFinite(baseDays) || leg.days < baseDays) return Number.NaN;
  return frontDaysLeft + (leg.days - baseDays);
}

/** Cash flows include option lots, single shares and their respective entry fees exactly once. */
function positionUnits(legs: readonly BuilderLeg[], snapshot?: OptionMarketSnapshot): readonly BuilderLeg[] {
  if (!snapshot) return legs;
  return legs.map(leg => {
    if (leg.type === 'Subyacente') return leg;
    const key = [leg.expiryCode, leg.type === 'Call' ? 'C' : 'P', leg.strike].join('|');
    const multiplier = snapshot.quotes.get(key)?.contractMultiplier ?? leg.multiplier ?? snapshot.lotSize;
    return { ...leg, multiplier: multiplier > 0 && Number.isFinite(multiplier) ? multiplier : NaN };
  });
}

export function createBuilderPayoff(
  legs: readonly BuilderLeg[],
  baseDays: number,
  ivShift: number,
  rate: number,
  dividendYield: number,
  exerciseStyle: OptionExerciseStyle,
  snapshot?: OptionMarketSnapshot,
  frontIv = atmIv(baseDays, snapshot),
) {
  let netCash = 0;
  let totalCommission = 0;
  const positions = positionUnits(legs, snapshot).map((leg) => {
    const shares = leg.type === 'Subyacente' ? leg.qty : leg.qty * (leg.multiplier ?? LOT);
    const exposure = leg.side === 'Compra' ? shares : -shares;
    const gross = -exposure * leg.premium;
    netCash += gross;
    totalCommission += entryFee(snapshot?.market ?? 'AR', snapshot?.asOfUtcSec ?? NaN,
      leg.type === 'Subyacente', leg.side === 'Compra', leg.qty, leg.premium, leg.multiplier ?? snapshot?.lotSize ?? LOT);
    return { leg, exposure };
  });
  const pnlAtDaysLeft = (spot: number, frontDaysLeft: number, floorDays = 0): number => {
    let total = -totalCommission;
    for (const { leg, exposure } of positions) {
      const remaining = builderDaysLeft(leg, baseDays, frontDaysLeft);
      const repriced = horizonLeg(leg, baseDays, frontDaysLeft, frontIv, ivShift);
      const price = legBsValue(repriced, spot, remaining, ivShift, rate, floorDays, dividendYield, exerciseStyle);
      total += (price - leg.premium) * exposure;
    }
    return total;
  };
  return { netCash, totalCommission, pnlAtDaysLeft };
}

/** Same IV convention for the map and editor, in decimal units. */
export function builderVolatility(legs: readonly BuilderLeg[], ivShift: number, atmIvDec: number): number {
  if (!Number.isFinite(ivShift) || !legs.length) return Number.NaN;
  if (legs.some(l => l.type !== 'Subyacente' && (!Number.isFinite(l.iv) || l.iv <= 0 || l.iv + ivShift <= 0))) return NaN;
  const shifted = atmIvDec + ivShift / 100;
  return atmIvDec > 0 && shifted > 0 ? shifted : NaN;
}

/**
 * Intrinsic payoffs are piecewise linear only when all options have expired.
 * A calendar keeps its far leg's time value at the front expiry.
 */
export function projectBuilderPayoff(
  legs: readonly BuilderLeg[],
  pnl: (spot: number) => number,
  spot: number,
  baseDays: number,
  elapsed: number,
  rate: number,
  dividendYield: number,
  volatility: number,
  historicalVolatility = Number.NaN,
  exerciseStyle: OptionExerciseStyle = 'EUROPEAN',
): ReturnType<typeof projectOptionPayoff> {
  if (legs.some(leg => leg.type !== 'Subyacente' && (leg.days ?? baseDays) > elapsed)) {
    if (!Number.isFinite(pnl(spot))) {
      return { maxGain: NaN, maxLoss: NaN, zones: [], breakevens: [], pop: NaN, popHist: NaN };
    }
    const slope = legs.reduce((sum,leg) => {
      const units = leg.qty * (leg.side === 'Compra' ? 1 : -1);
      if (leg.type === 'Subyacente') return sum + units;
      if (leg.type === 'Put') return sum;
      const remaining = Math.max(0, (leg.days ?? baseDays) - elapsed);
      const carry = Math.exp(-dividendYield * remaining / 365);
      return sum + units * (leg.multiplier ?? LOT) * (exerciseStyle === 'AMERICAN' ? Math.max(1, carry) : carry);
    }, 0);
    return projectOptionPayoff(spot, elapsed, pnl, volatility, rate - dividendYield, historicalVolatility,
      legs.filter(l => l.type !== 'Subyacente').map(l => l.strike), slope);
  }
  const solved = solvePiecewiseLinearBreakevens(legs, pnl);
  const { nodes, breakevens, tailSlope, hasValidPayoff } = solved;
  if (!hasValidPayoff) {
    return { maxGain: NaN, maxLoss: NaN, zones: [], breakevens: [], pop: NaN, popHist: NaN };
  }
  const values = nodes.map(pnl);
  const probabilities = (sigma: number, drift: number) => computeExactLognormalPop({
    spot, timeToExpiryYears: elapsed / 365, rate: drift, dividendYield: 0, volatility: sigma,
    breakevens, nodes, hasValidPayoff, pnlAtSpot: pnl,
  }).pop;
  // Sign intervals are still valid if the volatility (and thus POP) is missing.
  const zones: Evaluation['zones'] = [];
  let lo = 0;
  for (const hi of [...breakevens, Infinity]) {
    const middle = Number.isFinite(hi) ? (lo + hi) / 2 : Math.max(lo, ...nodes) + 1;
    if (pnl(middle) > BREAKEVEN_ZERO_EPS) zones.push({ lo, hi, openLo: lo === 0, openHi: hi === Infinity });
    lo = hi;
  }
  return {
    maxGain: tailSlope > 0 ? null : Math.max(...values),
    maxLoss: tailSlope < 0 ? null : Math.max(0, -Math.min(...values)),
    zones, breakevens,
    pop: probabilities(volatility, rate - dividendYield),
    popHist: probabilities(historicalVolatility, 0),
  };
}

export function computeBuilderAnalytics(
  inputLegs: readonly BuilderLeg[],
  simSpot: number,
  simDaysLeft: number,
  simIvShiftPts: number,
  simTlrPct: number,
  baseSpot: number,
  baseDays: number,
  rows: readonly { strike: number; callOpenInterest: number; putOpenInterest: number }[],
  /** Pieza 50.3: piso de días para la valuación teórica cuando `simDaysLeft === 0` (0DTE). */
  bsFloorDays = 0,
  options?: BuilderAnalyticsOptions,
): BuilderAnalytics {
  const legs = positionUnits(inputLegs, options?.snapshot);
  const safeSpot =
    Number.isFinite(simSpot) && simSpot > 0
      ? simSpot
      : Number.isFinite(baseSpot) && baseSpot > 0
        ? baseSpot
        : Number.NaN;
  const rateDec =
    options?.rateCont !== undefined
      ? Number.isFinite(options.rateCont)
        ? options.rateCont
        : Number.NaN
      : Number.isFinite(simTlrPct) && simTlrPct > -100
        ? Math.log1p(simTlrPct / 100)
        : Number.NaN;
  const dividendYield = options?.dividendYield ?? options?.snapshot?.dividendYield ?? Number.NaN;
  const exerciseStyle: OptionExerciseStyle = options?.exerciseStyle ?? 'EUROPEAN';

  const { netCash, totalCommission, pnlAtDaysLeft } = createBuilderPayoff(
    legs, baseDays, simIvShiftPts, rateDec, dividendYield, exerciseStyle, options?.snapshot, options?.atmIvDec,
  );
  const delta: GreekComponentRow = { global: 0, call: 0, put: 0, stock: 0 };
  const gamma: GreekComponentRow = { global: 0, call: 0, put: 0, stock: 0 };
  const vega: GreekComponentRow = { global: 0, call: 0, put: 0, stock: 0 };
  const theta: GreekComponentRow = { global: 0, call: 0, put: 0, stock: 0 };
  const rho: GreekComponentRow = { global: 0, call: 0, put: 0, stock: 0 };

  for (const leg of legs) {
    const dir = leg.side === 'Compra' ? 1 : -1;
    const shares = leg.type === 'Subyacente' ? leg.qty : leg.qty * (leg.multiplier ?? LOT);
    if (leg.type === 'Subyacente') {
      const legDelta = dir * shares;
      delta.stock += legDelta;
      delta.global += legDelta;
      continue;
    }

    const bucket = leg.type === 'Call' ? 'call' : 'put';
    const remaining = builderDaysLeft(leg, baseDays, simDaysLeft);
    const shifted = horizonLeg(leg, baseDays, simDaysLeft, options?.atmIvDec ?? NaN, simIvShiftPts);
    const g = greeksOptionCanonical(leg.type === 'Call' ? 'C' : 'P', safeSpot, leg.strike,
      remaining > 0 ? remaining : bsFloorDays, (shifted.iv + simIvShiftPts) / 100, rateDec, { dividendYield, exerciseStyle });
    const { delta: dPerShare, gamma: gPerShare, vegaPer1Pct: vegPerShare, thetaDaily: thPerShare } = g;
    const rhoPerShare = g.rho / 100;

    const lDelta = dir * shares * dPerShare;
    const lGamma = dir * shares * gPerShare;
    const lVega = dir * shares * vegPerShare;
    const lTheta = dir * shares * thPerShare;
    const lRho = dir * shares * rhoPerShare;

    delta[bucket] += lDelta;
    delta.global += lDelta;
    gamma[bucket] += lGamma;
    gamma.global += lGamma;
    vega[bucket] += lVega;
    vega.global += lVega;
    theta[bucket] += lTheta;
    theta.global += lTheta;
    rho[bucket] += lRho;
    rho.global += lRho;
  }

  const pnlFinishAt = (value: number) => pnlAtDaysLeft(value, 0);
  const pnlTheoAt = (value: number) => pnlAtDaysLeft(value, simDaysLeft, bsFloorDays);

  const loSpot = safeSpot * 0.78;
  const hiSpot = safeSpot * 1.24;
  const gridSteps = 24;
  const payoffGrid: { spot: number; pnlFinish: number; pnlTheo: number }[] = [];
  for (let i = 0; i <= gridSteps; i += 1) {
    const sp = loSpot + ((hiSpot - loSpot) * i) / gridSteps;
    payoffGrid.push({
      spot: sp,
      pnlFinish: pnlFinishAt(sp),
      pnlTheo: pnlTheoAt(sp),
    });
  }

  const oiByGridSpot = payoffGrid.map((pt) => {
    const step = (hiSpot - loSpot) / gridSteps;
    let callOi = 0;
    let putOi = 0;
    for (const r of rows) {
      if (Math.abs(r.strike - pt.spot) <= step * 0.65) {
        callOi += r.callOpenInterest;
        putOi += r.putOpenInterest;
      }
    }
    return { callOi, putOi };
  });

  const stressSteps = [-20, -16, -12, -8, -4, 0, 4, 8, 12, 16, 20];
  const stressRows = stressSteps.map((stepPct) => {
    const projSpot = safeSpot * (1 + stepPct / 100);
    return {
      stepPct,
      projSpot,
      finishPnl: pnlFinishAt(projSpot),
      theoNow: pnlTheoAt(projSpot),
    };
  });

  const origin = options?.probabilitySpot === undefined ? safeSpot : options.probabilitySpot;
  const probabilitySpot = Number.isFinite(origin) && origin > 0 ? origin : Number.NaN;
  const underlyingIv = options?.atmIvDec === undefined ? atmIv(baseDays, options?.snapshot) : options.atmIvDec;
  const effIv = builderVolatility(legs, simIvShiftPts, underlyingIv);
  const { maxGain, maxLoss, breakevens, pop } = projectBuilderPayoff(
    legs, pnlFinishAt, probabilitySpot, baseDays, baseDays, rateDec, dividendYield, effIv, NaN, exerciseStyle,
  );
  const timeToExpiryYears =
    Number.isFinite(baseDays) && baseDays > 0 ? baseDays / 365 : Number.NaN;
  const expectedMovePct =
    Number.isFinite(effIv) && effIv > 0 && Number.isFinite(timeToExpiryYears)
      ? effIv * Math.sqrt(timeToExpiryYears) * 100
      : Number.NaN;
  const expectedMoveAbs =
    Number.isFinite(expectedMovePct) && Number.isFinite(probabilitySpot)
      ? (probabilitySpot * expectedMovePct) / 100
      : Number.NaN;

  return {
    payoffGrid,
    stressRows,
    oiByGridSpot,
    netCash,
    totalCommission,
    maxGain: maxGain === null ? Number.NaN : maxGain,
    maxLoss: maxLoss === null ? Number.NaN : maxLoss,
    unlimitedGain: maxGain === null,
    unlimitedLoss: maxLoss === null,
    breakevens,
    pop,
    popMeasure: 'RISK_NEUTRAL_Q',
    dividendYield,
    expectedMoveAbs,
    expectedMovePct,
    delta,
    gamma,
    vega,
    theta,
    rho,
  };
}

/** The map needs a payoff, without assigning an artificial strategy family to a manual edit. */
export type PlanningEvaluation = Pick<Evaluation,
  | 'cash' | 'commission' | 'maxGain' | 'maxLoss' | 'zones' | 'breakevens'
  | 'pop' | 'popHist' | 'gainAtTarget' | 'daysLeft' | 'pnl' | 'pnlAt'
>;

/** Quantities include every selected lot or share. The chart must use one unit. */
export function evaluatePlanningLegs(
  mkt: Market,
  inputLegs: readonly BuilderLeg[],
  target: number,
  elapsed: number,
  ivShift: number,
  ratePct: number,
  dividendYield: number,
  exerciseStyle: OptionExerciseStyle,
  atmIvDec = Number.NaN,
  historicalVolDec = Number.NaN,
): PlanningEvaluation | null {
  const { spot, days, expiryCode } = mkt;
  const legs = positionUnits(inputLegs, mkt.snapshot);
  if (!legs.length || !Number.isFinite(spot) || spot <= 0 || !Number.isFinite(days) || days < 0 ||
      !Number.isFinite(elapsed) || elapsed < 0 || elapsed > days) return null;
  for (const leg of legs) {
    if (!Number.isFinite(leg.premium) || leg.premium < 0 || !Number.isInteger(leg.qty) || leg.qty <= 0) return null;
    if (leg.type === 'Subyacente') continue;
    if (!Number.isFinite(leg.strike) || leg.strike <= 0) return null;
    // Unlabelled options belong to this expiry. Calendars require an explicit later expiry.
    if (leg.expiryCode !== undefined && leg.expiryCode !== expiryCode) {
      if (!leg.expiryCode || leg.days === undefined || !Number.isFinite(leg.days) || leg.days <= days) return null;
    } else if (leg.days !== undefined && leg.days !== days) return null;
  }
  const rate = Number.isFinite(ratePct) && ratePct > -100 ? Math.log1p(ratePct / 100) : Number.NaN;
  const { netCash, totalCommission, pnlAtDaysLeft } = createBuilderPayoff(
    legs, days, ivShift, rate, dividendYield, exerciseStyle, mkt.snapshot, atmIvDec,
  );
  const pnlAt = (price: number, when: number) =>
    Number.isFinite(when) && when >= 0 && when <= days ? pnlAtDaysLeft(price, days - when) : Number.NaN;
  const pnl = (price: number) => pnlAt(price, elapsed);
  if (!Number.isFinite(pnl(spot))) return null;
  const volatility = builderVolatility(legs, ivShift, atmIvDec);
  return {
    cash: netCash,
    commission: totalCommission,
    ...projectBuilderPayoff(legs, pnl, spot, days, elapsed, rate, dividendYield, volatility, historicalVolDec, exerciseStyle),
    gainAtTarget: Number.isFinite(target) && target > 0 ? pnl(target) : Number.NaN,
    daysLeft: days - elapsed,
    pnl,
    pnlAt,
  };
}

export function planningUtility(pop: number, ev: number, loss: number, weight: number): number {
  if (![pop, ev, loss, weight].every(Number.isFinite) || loss <= 0 || pop < 0 || pop > 1 || weight < 0 || weight > 1) return NaN;
  return weight * pop + (1 - weight) * Math.tanh(ev / loss);
}

export function expectedPnl(mkt: Market, ev: Evaluation): number {
  const sigma = atmIv(mkt.days, mkt.snapshot);
  const drift = mkt.rate - (mkt.dividendYield ?? NaN);
  const t = mkt.days / 365;
  if (!(sigma > 0 && t > 0) || !Number.isFinite(drift)) return NaN;
  // Conditional expectation at the front date cancels the remaining European discount.
  const european = (mkt.exerciseStyle ?? resolveDefaultExerciseStyle(mkt.ticker, mkt.market)) === 'EUROPEAN';
  if (european || ev.legs.every(l => (l.days ?? mkt.days) === mkt.days)) {
    return ev.legs.reduce((sum, l) => {
      const days = l.days ?? mkt.days;
      const iv = days > mkt.days ? l.iv : sigma;
      if (days > mkt.days && !(residualIv(mkt.days, days, sigma, iv) > 0)) return NaN;
      const price = priceOptionCanonical(l.type, mkt.spot, l.K, days, iv, mkt.rate,
        { dividendYield: mkt.dividendYield ?? NaN });
      return sum + l.side * l.ratio * l.multiplier * price * Math.exp(mkt.rate * t);
    }, ev.cash - ev.commission);
  }
  // Integrate the residual option value under the same front lognormal law.
  const sd = sigma * Math.sqrt(t);
  const mu = Math.log(mkt.spot) + drift * t - sd * sd / 2;
  const densityPnl = (z: number) => ev.pnl(Math.exp(mu + sd * z)) * Math.exp(-z*z/2) / Math.sqrt(2*Math.PI);
  const breaks = [-10, ...ev.legs.map(l => (Math.log(l.K) - mu) / sd)
    .filter(z => z > -10 && z < 10).sort((a,b) => a-b), 10];
  let sum = 0;
  for (let i=1; i<breaks.length; i++) {
    const a = breaks[i-1];
    const b = breaks[i];
    if (a === undefined || b === undefined) return NaN;
    const steps = 4096;
    const h = (b-a)/steps;
    for (let j=0; j<=steps; j++) {
      sum += densityPnl(a+j*h) * h/3 * (j === 0 || j === steps ? 1 : j%2 ? 4 : 2);
    }
  }
  return sum;
}

export function rankStrategies(mkt: Market, candidates: readonly Strategy[], target: number,
  probabilityWeight: number, maxRiskInput: string): Evaluation[] {
  const risk = maxRiskInput.trim().toLowerCase();
  const limit = risk === 'sin tope' ? Infinity : Number(risk.replace(',', '.'));
  if (!(limit > 0 && target > 0 && mkt.spot > 0)) return [];
  const ranked: { ev: Evaluation; score: number }[] = [];
  const seen = new Set<string>();
  for (const strategy of candidates) {
    if (seen.has(strategy.id)) continue;
    seen.add(strategy.id);
    if (!strategy.legs.every(l => {
      const q = mkt.snapshot?.quotes.get([l.expiryCode ?? mkt.expiryCode, l.type, l.K].join('|'));
      return q?.bid != null && q.ask != null && q.bid > 0 && q.ask >= q.bid &&
        computeLegBidAskPctOfMid(q.bid, q.ask) <= DEFAULT_MAX_BID_ASK_PCT_OF_MID;
    })) continue;
    const ev = evaluate(mkt, strategy, target);
    if (!ev.eligibleForAutoRanking || ev.maxLoss === null || !(ev.maxLoss > 0 && ev.maxLoss <= limit)) continue;
    const score = planningUtility(ev.pop, expectedPnl(mkt, ev), ev.maxLoss, probabilityWeight / 100);
    if (Number.isFinite(score)) ranked.push({ ev, score });
  }
  return ranked.sort((a,b) => b.score - a.score || a.ev.strategy.id.localeCompare(b.ev.strategy.id)).map(x => x.ev);
}

export function nearTarget(mkt: Market, target: number): Market {
  // Keep the path to the target plus room for the widest generated vertical on either side.
  const width = Math.max(6 * mkt.step, mkt.spot * atmIv(mkt.days, mkt.snapshot) * Math.sqrt(mkt.days / 365));
  const strikes = mkt.strikes.filter(k => k >= Math.min(mkt.spot, target) - width && k <= Math.max(mkt.spot, target) + width);
  return { ...mkt, strikes };
}
