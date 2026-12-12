import type { ArOptionContractDto } from '../../data/liveTypes';
import { fmtNum } from '../../data/marketData';
import {
  greeksAmericanFiniteDiffOrAnalytical,
  priceAmericanBjerksund2002,
} from '../../../../src/core/options/american';
import { greeksBsm, priceBsm } from '../../../../src/core/options/blackScholes';
import { normCdf } from '../../../../src/core/options/math';
import { getMarketParts } from '../../../../src/core/sessions';
import type { OptionGreeksResult } from '../../../../src/core/options/types';
import {
  buildVolSlice,
  buildVolSurface,
  evaluateSliceIvAtStrike,
  evaluateSurfaceIvAtStrike,
  type VolQuoteInput,
  type VolSlice,
  type VolSliceInput,
  type VolSurface,
} from '../../../../src/core/options/volSurface';
import {
  DEFAULT_MAX_BID_ASK_PCT_OF_MID,
  DEFAULT_MIN_SPREAD_DEBIT,
  classifyLiquiditySemaphore,
  computeLegBidAskPctOfMid,
  isValidButterflyStrikes,
  type LiquiditySemaphore,
} from '../../../../src/core/options/verticalSpreads';
import {
  CURRENT_CURRENCY_PREFIX,
  CURRENT_MARKET_IS_US,
  CURRENT_SYNCED_TICKER,
  HIST_IV_SAMPLES,
  HIST_MEDIAN_IV,
  HIST_VOL,
  LIVE_CONTINUOUS_RATE,
  LIVE_DIVIDEND_YIELD,
  TERM_STRUCTURE,
  liveExpiryCodesSet,
  liveOptionContractIndex,
  syncOptionEngineMarket,
  syncedExpiriesByCode,
  type LiveOptionQuoteEntry,
  type SyncedChainExpirySnapshot,
  type TermStructureNode,
} from './optionsEngineState';

export {
  CURRENT_CURRENCY_PREFIX,
  CURRENT_MARKET_IS_US,
  CURRENT_SYNCED_TICKER,
  HIST_IV_SAMPLES,
  HIST_MEDIAN_IV,
  HIST_VOL,
  LIVE_CONTINUOUS_RATE,
  LIVE_DIVIDEND_YIELD,
  TERM_STRUCTURE,
  syncOptionEngineMarket,
  type LiveOptionQuoteEntry,
  type SyncedChainExpirySnapshot,
  type TermStructureNode,
};

/* ============================================================================
   Motor cuantitativo compartido por la suite de Opciones (Pieza P1-5).
   Unificado sobre BSM canónico con dividendo continuo `q` (`blackScholes.ts`),
   Bjerksund-Stensland 2002 americano (`american.ts`), `normCdf` de precisión
   `erfc` (`math.ts`) y superficie PCHIP en log-moneyness forward `k = ln(K/F)`.
   ============================================================================ */

export type OptionExerciseStyle = 'EUROPEAN' | 'AMERICAN';

export const LOT = 100;
/** Derechos de mercado BYMA opciones (0,20 %) + IVA 21 % = 0,242 %. */
export const COMMISSION_RATE = 0.0020 * 1.21;
/** Para "servir", lo que ganás en tu precio tiene que ser al menos este múltiplo de lo que arriesgás. */
export const MIN_REWARD_RISK = 0.3;
export const FX_EASE = [0.16, 1, 0.3, 1] as const;

export interface Market {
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
  if (clean === CURRENT_SYNCED_TICKER) {
    return CURRENT_MARKET_IS_US;
  }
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
  const d = new Date(mkt.expiryDate.getTime() - (mkt.days - elapsed) * 86400000);
  if (!Number.isFinite(d.getTime())) return '—';
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
}

export function makeMarket(
  ticker: string,
  spot: number,
  days = 39,
  rate = Number.NaN,
  expiryLabel = '—',
  expiryCode = '—',
  strikesOverride?: readonly number[],
  marketOverride?: 'US' | 'AR',
  asOfUtcSec = Math.floor(Date.now() / 1000),
): Market {
  const isUs = isUsOptionsTicker(ticker, marketOverride);
  const market: 'US' | 'AR' = isUs ? 'US' : 'AR';
  const currencyPrefix: 'US$' | '$' = isUs ? 'US$' : '$';
  const codePrefix = ticker === 'GGAL' && !isUs ? 'GFG' : ticker.slice(0, 3);
  if (!Number.isFinite(spot) || spot <= 0) {
    return {
      ticker,
      market,
      currencyPrefix,
      lotSize: LOT,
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
    const step = Number.isFinite(minDiff) && minDiff > 0 ? Math.max(0.5, minDiff) : 1;
    return {
      ticker,
      market,
      currencyPrefix,
      lotSize: LOT,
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

  const raw = spot * 0.04;
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw * 0.75) ?? 10 * mag;
  const lo = Math.round((spot * 0.82) / step) * step;
  const hi = Math.round((spot * 1.22) / step) * step;
  const strikes: number[] = [];
  for (let k = lo; k <= hi + 1e-9; k += step) strikes.push(Math.round(k * 100) / 100);
  return {
    ticker,
    market,
    currencyPrefix,
    lotSize: LOT,
    spot,
    days,
    rate,
    expiryLabel,
    expiryCode,
    codePrefix,
    step,
    strikes,
    expiryDate: parseExpiry(expiryLabel, expiryCode, asOfUtcSec),
  };
}

export const fk = (k: number) =>
  Number.isInteger(k) ? fmtNum(k, 0) : fmtNum(k, Math.abs(k * 10 - Math.round(k * 10)) < 1e-6 ? 1 : 2);
export const money = (v: number, decimals = 0, prefix: 'US$' | '$' = CURRENT_CURRENCY_PREFIX) =>
  Number.isFinite(v) ? `${v < 0 ? '-' : ''}${prefix}${fmtNum(Math.abs(v), decimals)}` : '—';
export const signedMoney = (v: number, prefix: 'US$' | '$' = CURRENT_CURRENCY_PREFIX) =>
  Number.isFinite(v) ? `${v > 0.5 ? '+' : v < -0.5 ? '-' : ''}${prefix}${fmtNum(Math.abs(v), 0)}` : '—';
export const pct = (p: number, decimals = 0) =>
  Number.isFinite(p) ? `${fmtNum(p * 100, decimals)}%` : '—';

export function ncdf(x: number): number {
  return normCdf(x);
}

export function atmIv(days: number): number {
  const t = TERM_STRUCTURE;
  const first = t[0];
  if (!first) return Number.NaN;
  if (days <= first.days) return first.atm;
  for (let i = 1; i < t.length; i++) {
    const b = t[i];
    const a = t[i - 1];
    if (b && a && days <= b.days) {
      const span = Math.max(1, b.days - a.days);
      return a.atm + ((b.atm - a.atm) * (days - a.days)) / span;
    }
  }
  const last = t[t.length - 1];
  return last ? last.atm : Number.NaN;
}

export interface SmileIvResolveOptions {
  readonly slice?: VolSlice;
  readonly surface?: VolSurface;
  readonly expiryCode?: string;
  readonly forward?: number;
  readonly rate?: number;
  readonly dividendYield?: number;
}

function buildQuoteInputFromContract(
  c: ArOptionContractDto,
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
        : 1;
  const oi = c.openInterest !== null && Number.isFinite(c.openInterest) && c.openInterest >= 0 ? c.openInterest : 0;
  if (hasBbo && c.bid !== null && c.ask !== null) {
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
      : Number.isFinite(snap.dividendYield)
        ? snap.dividendYield
        : 0;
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
  if (syncedExpiriesByCode.size === 0) {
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
  const sample = sampleOverride ?? HIST_IV_SAMPLES;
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
  const dividendYield = options?.dividendYield !== undefined ? options.dividendYield : 0;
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
  const dividendYield = options?.dividendYield !== undefined ? options.dividendYield : 0;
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
      : Number.isFinite(LIVE_DIVIDEND_YIELD)
        ? LIVE_DIVIDEND_YIELD
        : 0;
  const exerciseStyle = mkt.exerciseStyle ?? resolveDefaultExerciseStyle(mkt.ticker, mkt.market);

  return legs.map((l) => {
    const legExpCode = l.expiryCode ?? mkt.expiryCode;
    const legDays = l.days !== undefined && Number.isFinite(l.days) && l.days > 0 ? l.days : mkt.days;
    const live = liveOptionContractIndex.get(`${legExpCode}|${l.type}|${String(l.K)}`)?.contract;
    const iv =
      live?.iv !== null && live?.iv !== undefined && Number.isFinite(live.iv) && live.iv > 0
        ? live.iv
        : smileIv(mkt.spot, l.K, legDays, {
            expiryCode: legExpCode,
            rate,
            dividendYield,
          });

    const hasLiveBbo =
      live?.bid !== null &&
      live?.bid !== undefined &&
      Number.isFinite(live.bid) &&
      live.bid > 0 &&
      live?.ask !== null &&
      live?.ask !== undefined &&
      Number.isFinite(live.ask) &&
      live.ask >= live.bid;
    const bboExecPrice = hasLiveBbo ? (l.side > 0 ? live.ask : live.bid) : null;
    const livePrice =
      bboExecPrice ??
      live?.mark ??
      live?.last ??
      (live?.bid != null && live?.ask != null ? (live.bid + live.ask) / 2 : null);

    const modelGreeks = greeksOptionCanonical(l.type, mkt.spot, l.K, legDays, iv, rate, {
      dividendYield,
      exerciseStyle,
    });
    const pModel = modelGreeks.price;
    const premiumRaw = livePrice !== null && Number.isFinite(livePrice) ? livePrice : pModel;
    const legBidAskPct =
      live?.bid != null && live?.ask != null
        ? computeLegBidAskPctOfMid(live.bid, live.ask)
        : Number.NaN;

    const delta =
      live?.delta !== null && live?.delta !== undefined && Number.isFinite(live.delta)
        ? live.delta
        : modelGreeks.delta;

    const thetaDay =
      live?.thetaDaily !== null && live?.thetaDaily !== undefined && Number.isFinite(live.thetaDaily)
        ? live.thetaDaily
        : modelGreeks.thetaDaily;

    return {
      ...l,
      premium: Number.isFinite(premiumRaw) ? Math.max(0.01, Math.round(premiumRaw * 100) / 100) : Number.NaN,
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
      : Number.isFinite(LIVE_DIVIDEND_YIELD)
        ? LIVE_DIVIDEND_YIELD
        : 0;
  const exerciseStyle = mkt.exerciseStyle ?? resolveDefaultExerciseStyle(mkt.ticker, mkt.market);
  const iv =
    Number.isFinite(l.iv) && l.iv > 0
      ? l.iv
      : smileIv(mkt.spot, l.K, daysLeft, {
          expiryCode: l.expiryCode ?? mkt.expiryCode,
          rate: mkt.rate,
          dividendYield,
        });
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
      v += l.side * l.ratio * LOT * (valueAt(mkt, l, S, dl) - l.premium);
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
  const allPriced = legs.every((l) => Number.isFinite(l.premium));
  const commission = allPriced
    ? legs.reduce((a, l) => a + Math.abs(l.premium * l.ratio * LOT) * COMMISSION_RATE, 0)
    : Number.NaN;
  const cash = allPriced
    ? legs.reduce((a, l) => a - l.side * l.premium * l.ratio * LOT, 0)
    : Number.NaN;
  const horizon = Math.max(0, Math.min(mkt.days, elapsed));
  const daysLeft = mkt.days - horizon;

  const legPcts = legs
    .map((l) => l.bidAskPctOfMid ?? Number.NaN)
    .filter((v) => Number.isFinite(v));
  const bidAskPctOfMid =
    legPcts.length === legs.length && legs.length > 0
      ? legPcts.reduce((acc, v) => acc + v, 0) / legs.length
      : Number.NaN;
  const liquiditySemaphore = classifyLiquiditySemaphore(bidAskPctOfMid);

  const hasLiveChainForExpiry = liveExpiryCodesSet.has(mkt.expiryCode);
  const perShareNetDebitOrCredit = Number.isFinite(cash) ? Math.abs(cash) / LOT : 0;
  const meetsDebitFloor = perShareNetDebitOrCredit >= DEFAULT_MIN_SPREAD_DEBIT - 1e-12;
  const meetsLiveLiquidity =
    !hasLiveChainForExpiry ||
    (legs.every((l) => l.hasPositiveBid === true) &&
      Number.isFinite(bidAskPctOfMid) &&
      bidAskPctOfMid <= DEFAULT_MAX_BID_ASK_PCT_OF_MID + 1e-9);
  const eligibleForAutoRanking = allPriced && meetsDebitFloor && meetsLiveLiquidity;

  const pnlAt = makePnlAt(mkt, legs, commission, valueAt);
  const pnl = (S: number) => pnlAt(S, horizon);

  if (!Number.isFinite(mkt.spot) || mkt.spot <= 0 || !allPriced) {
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
      : Number.isFinite(LIVE_DIVIDEND_YIELD)
        ? LIVE_DIVIDEND_YIELD
        : 0;

  return {
    strategy,
    legs,
    cash,
    commission,
    ...projectOptionPayoff(mkt.spot, horizon, pnl, atmIv(mkt.days), mkt.rate - evalDivYield, HIST_VOL),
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
): Pick<Evaluation, 'maxGain' | 'maxLoss' | 'zones' | 'breakevens' | 'pop' | 'popHist'> {
  let maxG = -Infinity;
  let minL = Infinity;
  for (let i = 0; i <= 600; i++) {
    const v = pnl(spot * (0.2 + i * 0.004));
    if (v > maxG) maxG = v;
    if (v < minL) minL = v;
  }
  const far1 = pnl(spot * 3);
  const far2 = pnl(spot * 4);
  const slope = far2 - far1;
  const maxGain = slope > 1 ? null : Math.max(maxG, far2);
  const maxLoss = slope < -1 ? null : Math.max(0, -Math.min(minL, far2));

  const lo0 = spot * 0.4;
  const hi0 = spot * 1.8;
  const N = 700;
  const zones: Zone[] = [];
  const breakevens: number[] = [];
  let prevS = lo0;
  let prevV = pnl(lo0);
  let cur: { lo: number; openLo: boolean } | null = prevV > 0 ? { lo: lo0, openLo: true } : null;
  for (let i = 1; i <= N; i++) {
    const S = lo0 + ((hi0 - lo0) * i) / N;
    const v = pnl(S);
    if (prevV > 0 !== v > 0) {
      const x = prevS + ((S - prevS) * (0 - prevV)) / (v - prevV);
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
    let w = 0;
    let tot = 0;
    for (let z = -4.5; z <= 4.5; z += 0.03) {
      const f = Math.exp((-z * z) / 2);
      tot += f;
      if (pnl(spot * Math.exp(mu + sd * z)) > 0) w += f;
    }
    return tot > 0 ? w / tot : Number.NaN;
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
              id: `bps-${lo}-${hi}`,
              family: 'Bear spread',
              name: `Bear spread puts ${fk(lo)}/${fk(hi)}`,
              desc: 'Bajista con riesgo acotado: comprás el put alto y lo financiás vendiendo el bajo',
              legs: [
                { side: 1, type: 'P', K: hi, ratio: 1 },
                { side: -1, type: 'P', K: lo, ratio: 1 },
              ],
            }
          : {
              id: `bcs-${lo}-${hi}`,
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
            id: `bfly-${type}-${lo}-${c}-${hi}`,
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
        id: `condor-${k1}-${k2}-${k3}-${k4}`,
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
          id: `lp-${k}`,
          family: 'Comprada' as const,
          name: `Put comprado ${fk(k)}`,
          desc: 'Bajista simple: ganás más cuanto más baja; lo más que perdés es la prima',
          legs: [{ side: 1 as const, type: 'P' as const, K: k, ratio: 1 }],
        }
      : {
          id: `lc-${k}`,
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
      id: `straddle-${k}`,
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
        id: `strangle-${kp}-${kc}`,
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
  const strategies = candidatesForGoal(mkt, goal);
  const target = goalCenter(mkt, goal);
  const remaining = mkt.days - elapsed;
  if (!(remaining > 0)) return strategies.map(strategy => {
    const ev = evaluate(mkt, strategy, target, elapsed);
    if (remaining !== 0 || ev.legs.some(leg => leg.days !== undefined && leg.days !== elapsed)) return ev;
    // For common expiry, the entire payoff is affine between strikes. Include
    // S=0 (especially for puts) and use the exact call exposure on the right.
    const vertices = [ev.pnl(0), ...ev.legs.map(leg => ev.pnl(leg.K))];
    if (!vertices.every(Number.isFinite)) return ev;
    const slope = ev.legs.reduce((n, leg) => n + (leg.type === 'C' ? leg.side * leg.ratio : 0), 0);
    const gain = Math.max(...vertices);
    const loss = Math.max(0, -Math.min(...vertices));
    return {
      ...ev,
      maxGain: slope > 0 ? null : ev.maxGain === null ? gain : Math.max(gain, ev.maxGain),
      maxLoss: slope < 0 ? null : ev.maxLoss === null ? loss : Math.max(loss, ev.maxLoss),
    };
  });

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

/** Interpolación monótona cúbica (Fritsch–Carlson) en coordenadas de pantalla. */
export function monotonePath(pts: { x: number; y: number }[]): string {
  const n = pts.length;
  const p0 = pts[0];
  if (n < 2 || !p0 || !Number.isFinite(p0.x) || !Number.isFinite(p0.y)) return '';
  const dx: number[] = [];
  const m: number[] = [];
  for (let i = 0; i < n - 1; i++) {
    const curr = pts[i];
    const next = pts[i + 1];
    if (!curr || !next) return '';
    const dxi = next.x - curr.x;
    dx[i] = dxi;
    m[i] = dxi !== 0 ? (next.y - curr.y) / dxi : 0;
  }
  const t: number[] = new Array<number>(n).fill(0);
  t[0] = m[0] ?? 0;
  t[n - 1] = m[n - 2] ?? 0;
  for (let i = 1; i < n - 1; i++) {
    const mPrev = m[i - 1] ?? 0;
    const mCurr = m[i] ?? 0;
    t[i] = mPrev * mCurr <= 0 ? 0 : (mPrev + mCurr) / 2;
  }
  for (let i = 0; i < n - 1; i++) {
    const mi = m[i] ?? 0;
    if (mi === 0) {
      t[i] = 0;
      t[i + 1] = 0;
      continue;
    }
    const ti = t[i] ?? 0;
    const ti1 = t[i + 1] ?? 0;
    const a = ti / mi;
    const b = ti1 / mi;
    const s = a * a + b * b;
    if (s > 9) {
      const tau = 3 / Math.sqrt(s);
      t[i] = tau * a * mi;
      t[i + 1] = tau * b * mi;
    }
  }
  let d = `M ${p0.x.toFixed(1)} ${p0.y.toFixed(1)}`;
  for (let i = 0; i < n - 1; i++) {
    const curr = pts[i];
    const next = pts[i + 1];
    const dxi = dx[i];
    const ti = t[i];
    const ti1 = t[i + 1];
    if (!curr || !next || dxi === undefined || ti === undefined || ti1 === undefined) continue;
    const h = dxi / 3;
    d += ` C ${(curr.x + h).toFixed(1)} ${(curr.y + ti * h).toFixed(1)}, ${(next.x - h).toFixed(1)} ${(
      next.y -
      ti1 * h
    ).toFixed(1)}, ${next.x.toFixed(1)} ${next.y.toFixed(1)}`;
  }
  return d;
}
