/**
 * Reglas puras y deterministas de precedencia y cálculo para cotizaciones US
 * (Pieza WS-MASSIVE-STOCKS-1).
 *
 * Funciones 100 % puras: sin red, sin UI, sin mutar argumentos y sin valores de
 * respaldo silenciosos que oculten `NaN`. Todos los timestamps son segundos UTC
 * enteros (`<= MAX_TIME_SECONDS`); valores en milisegundos o no enteros se
 * rechazan explícitamente.
 */

import {
  MAX_TIME_SECONDS,
  isExtendedHoursPhase,
  type UsEquitySessionPhase,
} from './sessions.js';

export type UsQuoteCanonicalSource =
  | 'MASSIVE_WS'
  | 'TRADIER_WS'
  | 'FMP_ENTERPRISE_REST'
  | 'MASSIVE_BATCH';

export interface UsQuoteCandidate {
  readonly market?: 'AR' | 'US';
  readonly symbol: string;
  readonly kind?: 'stock' | 'index' | 'bond' | 'note' | 'corp';
  readonly currency?: 'ARS' | 'USD' | null;
  readonly price: number;
  readonly previousClose?: number | null;
  readonly changePct?: number | null;
  readonly dayLow?: number | null;
  readonly dayHigh?: number | null;
  readonly volume?: number | null;
  readonly turnover?: number | null;
  readonly asOfUtcSec: number | null;
  readonly source: string;
  readonly exchange?: string | null;
  readonly settlement?: string | null;
  readonly regularClose?: number | null;
  readonly extendedPrice?: number | null;
  readonly extendedChangePct?: number | null;
  readonly sessionPhase?: UsEquitySessionPhase;
  readonly bid?: number | null;
  readonly ask?: number | null;
}

export interface ResolvedUsQuote {
  readonly market: 'AR' | 'US';
  readonly symbol: string;
  readonly kind: 'stock' | 'index' | 'bond' | 'note' | 'corp';
  readonly currency: 'ARS' | 'USD' | null;
  readonly price: number;
  readonly previousClose: number | null;
  readonly changePct: number | null;
  readonly dayLow: number | null;
  readonly dayHigh: number | null;
  readonly volume: number | null;
  readonly turnover: number | null;
  readonly asOfUtcSec: number | null;
  readonly source: string;
  readonly exchange?: string | null;
  readonly settlement?: string | null;
  readonly regularClose: number | null;
  readonly extendedPrice: number | null;
  readonly extendedChangePct: number | null;
  readonly sessionPhase: UsEquitySessionPhase;
  readonly bid?: number | null;
  readonly ask?: number | null;
}

const SOURCE_PRIORITY_RANKS: Readonly<Record<string, number>> = {
  MASSIVE_WS: 4,
  MASSIVE_WS_QUOTE: 4,
  TRADIER_WS: 3,
  FMP_ENTERPRISE_REST: 2,
  MASSIVE_BATCH: 1,
  MASSIVE_PANEL: 0,
};

function isFinitePositive(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

export function isValidUtcSeconds(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    Number.isInteger(value) &&
    value > 0 &&
    value <= MAX_TIME_SECONDS
  );
}

/**
 * Valida estrictamente que un timestamp esté expresado en segundos UTC enteros.
 * Milisegundos (`> 1e11`), floats, negativos o no finitos devuelven `NaN`.
 */
export function validateUtcSecondsOrNaN(value: unknown): number {
  return isValidUtcSeconds(value) ? value : Number.NaN;
}

export function normalizeUsQuoteSource(source: string): string {
  const clean = source.trim().toUpperCase();
  if (clean === 'MASSIVE_WS_QUOTE') {
    return 'MASSIVE_WS';
  }
  return clean;
}

export function getUsQuoteSourcePriority(source: string): number {
  const rank = SOURCE_PRIORITY_RANKS[source.trim().toUpperCase()];
  return rank !== undefined ? rank : 0;
}

/**
 * Variación porcentual de sesión extendida según fase (`PRE_MARKET` vs `previousClose`,
 * `AFTER_HOURS`/`CLOSED` vs `regularClose`). Devuelve `NaN` en `RTH` o sin referencia positiva válida.
 */
export function computeUsExtendedChangePct(
  price: number,
  regularClose: number,
  previousClose: number,
  sessionPhase: UsEquitySessionPhase,
): number {
  if (!isFinitePositive(price) || sessionPhase === 'RTH') {
    return Number.NaN;
  }
  const hasReg = isFinitePositive(regularClose);
  const hasPrev = isFinitePositive(previousClose);
  let ref = Number.NaN;
  if (sessionPhase === 'PRE_MARKET') {
    if (hasPrev) {
      ref = previousClose;
    } else if (hasReg) {
      ref = regularClose;
    }
  } else if (hasReg) {
    ref = regularClose;
  } else if (hasPrev) {
    ref = previousClose;
  }
  if (!isFinitePositive(ref)) {
    return Number.NaN;
  }
  return ((price - ref) / ref) * 100;
}

/**
 * Variación porcentual diaria regular frente a `previousClose`. Devuelve `NaN` si faltan datos válidos.
 */
export function computeUsRegularChangePct(price: number, previousClose: number): number {
  if (!isFinitePositive(price) || !isFinitePositive(previousClose)) {
    return Number.NaN;
  }
  return ((price - previousClose) / previousClose) * 100;
}

/**
 * Midpoint NBBO puro para eventos `Q`. Rechaza bid/ask cruzados o no positivos devolviendo `NaN`.
 */
export function computeUsQuoteMid(bid: number, ask: number): number {
  if (!isFinitePositive(bid) || typeof ask !== 'number' || !Number.isFinite(ask) || ask < bid) {
    return Number.NaN;
  }
  return 0.5 * (bid + ask);
}

interface RankedCandidate {
  readonly candidate: UsQuoteCandidate;
  readonly index: number;
  readonly validTimestamp: number | null;
  readonly sourceRank: number;
}

function compareRankedCandidatesDesc(a: RankedCandidate, b: RankedCandidate): number {
  const hasTsA = a.validTimestamp !== null;
  const hasTsB = b.validTimestamp !== null;
  if (hasTsA !== hasTsB) {
    return hasTsA ? -1 : 1;
  }
  if (a.validTimestamp !== null && b.validTimestamp !== null && a.validTimestamp !== b.validTimestamp) {
    return b.validTimestamp - a.validTimestamp;
  }
  if (a.sourceRank !== b.sourceRank) {
    return b.sourceRank - a.sourceRank;
  }
  return a.index - b.index;
}

function firstValidPositive(
  winner: UsQuoteCandidate,
  peers: readonly UsQuoteCandidate[],
  pick: (c: UsQuoteCandidate) => unknown,
): number | null {
  const wVal = pick(winner);
  if (isFinitePositive(wVal)) return wVal;
  for (const peer of peers) {
    const pVal = pick(peer);
    if (isFinitePositive(pVal)) return pVal;
  }
  return null;
}

function firstValidNonNegative(
  winner: UsQuoteCandidate,
  peers: readonly UsQuoteCandidate[],
  pick: (c: UsQuoteCandidate) => unknown,
): number | null {
  const wVal = pick(winner);
  if (isFiniteNonNegative(wVal)) return wVal;
  for (const peer of peers) {
    const pVal = pick(peer);
    if (isFiniteNonNegative(pVal)) return pVal;
  }
  return null;
}

function firstNonEmptyString(
  winner: UsQuoteCandidate,
  peers: readonly UsQuoteCandidate[],
  pick: (c: UsQuoteCandidate) => unknown,
): string | null {
  const wVal = pick(winner);
  if (typeof wVal === 'string' && wVal.trim() !== '') return wVal;
  for (const peer of peers) {
    const pVal = pick(peer);
    if (typeof pVal === 'string' && pVal.trim() !== '') return pVal;
  }
  return null;
}

/**
 * Selecciona la cotización ganadora dentro de un único balde (`regular` o `extended`).
 *
 * Orden determinista:
 * 1) Timestamp válido (`asOfUtcSec` entero en segundos) le gana a cualquier candidato sin timestamp.
 * 2) Entre timestamps válidos, manda el mayor `asOfUtcSec`.
 * 3) Ante empate exacto de timestamp, desempata `MASSIVE_WS > TRADIER_WS > FMP_ENTERPRISE_REST > MASSIVE_BATCH`.
 *
 * Candidatos con `asOfUtcSec` numérico inválido (por ejemplo milisegundos `> 1e11`)
 * o `price <= 0` / no finito se descartan por completo sin mezclar unidades.
 */
export function resolveUsBucketQuote(
  candidates: readonly UsQuoteCandidate[],
): UsQuoteCandidate | null {
  const ranked: RankedCandidate[] = [];
  for (let idx = 0; idx < candidates.length; idx += 1) {
    const candidate = candidates[idx];
    if (candidate === undefined || !isFinitePositive(candidate.price)) {
      continue;
    }
    if (candidate.asOfUtcSec !== null && !isValidUtcSeconds(candidate.asOfUtcSec)) {
      continue;
    }
    ranked.push({
      candidate,
      index: idx,
      validTimestamp: candidate.asOfUtcSec,
      sourceRank: getUsQuoteSourcePriority(candidate.source),
    });
  }
  if (ranked.length === 0) {
    return null;
  }

  const ordered = [...ranked].sort(compareRankedCandidatesDesc);
  const firstRanked = ordered[0];
  if (firstRanked === undefined) {
    return null;
  }
  const winner = firstRanked.candidate;
  const peers = ordered.slice(1).map((item) => item.candidate);

  const previousClose = firstValidPositive(winner, peers, (c) => c.previousClose);
  const regularClose = firstValidPositive(winner, peers, (c) => c.regularClose);

  let dayLow: number | null = null;
  let dayHigh: number | null = null;
  for (const item of ordered) {
    const low = item.candidate.dayLow;
    if (isFinitePositive(low)) {
      dayLow = dayLow === null ? low : Math.min(dayLow, low);
    }
    const high = item.candidate.dayHigh;
    if (isFinitePositive(high)) {
      dayHigh = dayHigh === null ? high : Math.max(dayHigh, high);
    }
  }

  const regChangePct = computeUsRegularChangePct(
    winner.price,
    previousClose ?? Number.NaN,
  );
  const changePct = Number.isFinite(regChangePct)
    ? regChangePct
    : typeof winner.changePct === 'number' && Number.isFinite(winner.changePct)
      ? winner.changePct
      : null;

  const mid = computeUsQuoteMid(
    winner.bid ?? Number.NaN,
    winner.ask ?? Number.NaN,
  );
  const hasValidNbbo = Number.isFinite(mid);

  const settlement = firstNonEmptyString(winner, peers, (c) => c.settlement);

  return {
    market: winner.market ?? 'US',
    symbol: winner.symbol.trim().toUpperCase(),
    kind: winner.kind ?? 'stock',
    currency: winner.currency !== undefined ? winner.currency : 'USD',
    price: winner.price,
    previousClose,
    changePct,
    dayLow,
    dayHigh,
    volume: firstValidNonNegative(winner, peers, (c) => c.volume),
    turnover: firstValidNonNegative(winner, peers, (c) => c.turnover),
    asOfUtcSec: firstRanked.validTimestamp,
    source: normalizeUsQuoteSource(winner.source),
    exchange: firstNonEmptyString(winner, peers, (c) => c.exchange),
    ...(settlement !== null ? { settlement } : {}),
    regularClose,
    ...(winner.extendedPrice !== undefined ? { extendedPrice: winner.extendedPrice } : {}),
    ...(winner.extendedChangePct !== undefined ? { extendedChangePct: winner.extendedChangePct } : {}),
    ...(winner.sessionPhase !== undefined ? { sessionPhase: winner.sessionPhase } : {}),
    bid: hasValidNbbo ? (winner.bid as number) : null,
    ask: hasValidNbbo ? (winner.ask as number) : null,
  };
}

/**
 * Fusiona un candidato `regular` (cierre RTH/batch) y un candidato `extended` (`PRE_MARKET`/`AFTER_HOURS`)
 * preservando `regularClose`, `extendedPrice`, `extendedChangePct` y `sessionPhase`.
 */
export function mergeUsRegularAndExtendedQuotePure(input: {
  readonly regular: UsQuoteCandidate | null;
  readonly extended: UsQuoteCandidate | null;
  readonly sessionPhase: UsEquitySessionPhase;
}): ResolvedUsQuote | null {
  const { regular, extended, sessionPhase } = input;
  if (regular === null && extended === null) {
    return null;
  }

  const previousClose = regular?.previousClose ?? extended?.previousClose ?? null;
  const regularClose =
    sessionPhase === 'PRE_MARKET'
      ? (regular?.previousClose ??
        regular?.regularClose ??
        (regular !== null && isFinitePositive(regular.price) ? regular.price : null) ??
        extended?.regularClose ??
        null)
      : sessionPhase === 'RTH'
        ? (regular?.regularClose ?? previousClose)
        : (regular?.regularClose ??
          (regular !== null && isFinitePositive(regular.price) ? regular.price : null) ??
          extended?.regularClose ??
          previousClose);

  if (isExtendedHoursPhase(sessionPhase) && extended !== null && isFinitePositive(extended.price)) {
    const extPctNum = computeUsExtendedChangePct(
      extended.price,
      regularClose ?? Number.NaN,
      previousClose ?? Number.NaN,
      sessionPhase,
    );
    const extendedChangePct = Number.isFinite(extPctNum)
      ? extPctNum
      : (extended.extendedChangePct ?? extended.changePct ?? null);
    const mergedChangePct =
      sessionPhase === 'PRE_MARKET'
        ? (extendedChangePct ?? regular?.changePct ?? null)
        : (regular?.changePct ?? extendedChangePct);

    return {
      market: regular?.market ?? extended.market ?? 'US',
      symbol: extended.symbol.trim().toUpperCase(),
      kind: regular?.kind ?? extended.kind ?? 'stock',
      currency: regular?.currency ?? extended.currency ?? 'USD',
      price: extended.price,
      previousClose: previousClose ?? null,
      changePct: mergedChangePct ?? null,
      dayLow: regular?.dayLow ?? extended.dayLow ?? null,
      dayHigh: regular?.dayHigh ?? extended.dayHigh ?? null,
      volume: extended.volume ?? regular?.volume ?? null,
      turnover: regular?.turnover ?? extended.turnover ?? null,
      asOfUtcSec: extended.asOfUtcSec ?? regular?.asOfUtcSec ?? null,
      source: normalizeUsQuoteSource(extended.source),
      exchange: regular?.exchange ?? extended.exchange ?? null,
      ...(regular?.settlement !== undefined || extended.settlement !== undefined
        ? { settlement: regular?.settlement ?? extended.settlement ?? null }
        : {}),
      regularClose: regularClose ?? null,
      extendedPrice: extended.price,
      extendedChangePct: extendedChangePct ?? null,
      sessionPhase,
      bid: extended.bid ?? regular?.bid ?? null,
      ask: extended.ask ?? regular?.ask ?? null,
    };
  }

  const base = regular ?? extended;
  if (base === null) {
    return null;
  }

  if (sessionPhase === 'CLOSED') {
    const extPrice =
      extended !== null && isFinitePositive(extended.price)
        ? extended.price
        : isFinitePositive(base.extendedPrice)
          ? base.extendedPrice
          : null;
    const extPctNum =
      extPrice !== null
        ? computeUsExtendedChangePct(
            extPrice,
            regularClose ?? Number.NaN,
            previousClose ?? Number.NaN,
            'CLOSED',
          )
        : Number.NaN;
    const extChangePct =
      extPrice !== null
        ? Number.isFinite(extPctNum)
          ? extPctNum
          : (extended?.extendedChangePct ?? base.extendedChangePct ?? null)
        : null;

    return {
      market: base.market ?? 'US',
      symbol: base.symbol.trim().toUpperCase(),
      kind: base.kind ?? 'stock',
      currency: base.currency !== undefined ? base.currency : 'USD',
      price: base.price,
      previousClose: previousClose ?? null,
      changePct: base.changePct ?? null,
      dayLow: base.dayLow ?? null,
      dayHigh: base.dayHigh ?? null,
      volume: base.volume ?? null,
      turnover: base.turnover ?? null,
      asOfUtcSec: base.asOfUtcSec ?? null,
      source: normalizeUsQuoteSource(base.source),
      ...(base.exchange !== undefined ? { exchange: base.exchange } : {}),
      ...(base.settlement !== undefined ? { settlement: base.settlement } : {}),
      regularClose: regularClose ?? null,
      extendedPrice: extPrice,
      extendedChangePct: extChangePct,
      sessionPhase: 'CLOSED',
      ...(base.bid !== undefined ? { bid: base.bid } : {}),
      ...(base.ask !== undefined ? { ask: base.ask } : {}),
    };
  }

  return {
    market: base.market ?? 'US',
    symbol: base.symbol.trim().toUpperCase(),
    kind: base.kind ?? 'stock',
    currency: base.currency !== undefined ? base.currency : 'USD',
    price: base.price,
    previousClose: previousClose ?? null,
    changePct: base.changePct ?? null,
    dayLow: base.dayLow ?? null,
    dayHigh: base.dayHigh ?? null,
    volume: base.volume ?? null,
    turnover: base.turnover ?? null,
    asOfUtcSec: base.asOfUtcSec ?? null,
    source: normalizeUsQuoteSource(base.source),
    ...(base.exchange !== undefined ? { exchange: base.exchange } : {}),
    ...(base.settlement !== undefined ? { settlement: base.settlement } : {}),
    regularClose: regularClose ?? null,
    extendedPrice: null,
    extendedChangePct: null,
    sessionPhase: 'RTH',
    ...(base.bid !== undefined ? { bid: base.bid } : {}),
    ...(base.ask !== undefined ? { ask: base.ask } : {}),
  };
}

/**
 * Resuelve en una sola llamada pura la precedencia dentro de `regularCandidates` y
 * `extendedCandidates` y fusiona el resultado final para la fase de sesión dada.
 */
export function resolveUsQuotePrecedence(input: {
  readonly regularCandidates: readonly UsQuoteCandidate[];
  readonly extendedCandidates: readonly UsQuoteCandidate[];
  readonly sessionPhase: UsEquitySessionPhase;
}): ResolvedUsQuote | null {
  const regular = resolveUsBucketQuote(input.regularCandidates);
  const extended = resolveUsBucketQuote(input.extendedCandidates);
  return mergeUsRegularAndExtendedQuotePure({
    regular,
    extended,
    sessionPhase: input.sessionPhase,
  });
}
