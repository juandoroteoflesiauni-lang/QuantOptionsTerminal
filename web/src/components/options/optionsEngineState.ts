import type { ArOptionContractDto, ArOptionsResponse } from '../../data/liveTypes';

/**
 * Pieza P1-5 — Estado sincronizado liviano del motor de opciones web (`runtime-shared`).
 *
 * Separado de la matemática pesada (`engine.ts` -> `core-options-quant`) para preservar
 * estrictamente las fronteras de code-splitting y aciclicidad DAG de `Perf-3` cuando
 * `liveRuntimeBridge.ts` actualiza la cadena activa.
 */

export interface TermStructureNode {
  days: number;
  label: string;
  atm: number;
}

export interface LiveOptionQuoteEntry {
  readonly contract: ArOptionContractDto;
}

export interface SyncedChainExpirySnapshot {
  readonly expiryCode: string;
  readonly daysToExpiry: number;
  readonly spot: number;
  readonly continuousRate: number;
  readonly dividendYield: number;
  readonly calls: readonly ArOptionContractDto[];
  readonly puts: readonly ArOptionContractDto[];
}

export let CURRENT_MARKET_IS_US = false;
export let CURRENT_CURRENCY_PREFIX: 'US$' | '$' = '$';
export let CURRENT_SYNCED_TICKER = '';
export let HIST_VOL = Number.NaN;
export let HIST_MEDIAN_IV = Number.NaN;
export let LIVE_DIVIDEND_YIELD = Number.NaN;
export let LIVE_CONTINUOUS_RATE = Number.NaN;

export const TERM_STRUCTURE: TermStructureNode[] = [];
export const HIST_IV_SAMPLES: number[] = [];
export const liveOptionContractIndex = new Map<string, LiveOptionQuoteEntry>();
export const liveExpiryCodesSet = new Set<string>();
export const syncedExpiriesByCode = new Map<string, SyncedChainExpirySnapshot>();

/**
 * Sincroniza el estado del motor de opciones a partir de la respuesta canónica `/api/ar/options`
 * (o el snapshot US adaptado), preservando únicamente observaciones finitas reales.
 */
export function syncOptionEngineMarket(
  res: ArOptionsResponse & { readonly historicalIvSamples?: readonly number[] },
): void {
  CURRENT_SYNCED_TICKER = res.underlying.trim().toUpperCase();
  CURRENT_MARKET_IS_US = res.market === 'US';
  CURRENT_CURRENCY_PREFIX = CURRENT_MARKET_IS_US ? 'US$' : '$';

  LIVE_DIVIDEND_YIELD = Number.isFinite(res.dividendYield) ? res.dividendYield : Number.NaN;
  LIVE_CONTINUOUS_RATE =
    res.continuousRate !== null && Number.isFinite(res.continuousRate)
      ? res.continuousRate
      : Number.NaN;

  TERM_STRUCTURE.splice(
    0,
    TERM_STRUCTURE.length,
    ...res.termStructure
      .filter((pt) => Number.isFinite(pt.days) && pt.days > 0 && Number.isFinite(pt.atm) && pt.atm > 0)
      .sort((a, b) => a.days - b.days)
      .map((pt) => ({ days: pt.days, label: pt.label, atm: pt.atm })),
  );

  HIST_VOL =
    res.realizedVol20d !== null && Number.isFinite(res.realizedVol20d)
      ? res.realizedVol20d
      : res.realizedVol60d !== null && Number.isFinite(res.realizedVol60d)
        ? res.realizedVol60d
        : Number.NaN;

  HIST_MEDIAN_IV =
    res.histMedianIv !== null && Number.isFinite(res.histMedianIv) ? res.histMedianIv : Number.NaN;

  liveOptionContractIndex.clear();
  liveExpiryCodesSet.clear();
  syncedExpiriesByCode.clear();

  const observedIvs: number[] = [];
  const hasExplicitHistory = res.historicalIvSamples !== undefined;
  if (res.historicalIvSamples !== undefined) {
    for (const v of res.historicalIvSamples) {
      if (Number.isFinite(v) && v > 0) {
        observedIvs.push(v);
      }
    }
  }

  const spotVal = res.spot !== null && Number.isFinite(res.spot) && res.spot > 0 ? res.spot : Number.NaN;

  for (const exp of res.expiries) {
    liveExpiryCodesSet.add(exp.expiryCode);
    syncedExpiriesByCode.set(exp.expiryCode, {
      expiryCode: exp.expiryCode,
      daysToExpiry: exp.days,
      spot: spotVal,
      continuousRate: LIVE_CONTINUOUS_RATE,
      dividendYield: LIVE_DIVIDEND_YIELD,
      calls: exp.calls,
      puts: exp.puts,
    });
    for (const c of exp.calls) {
      liveOptionContractIndex.set(`${exp.expiryCode}|C|${String(c.strike)}`, { contract: c });
      if (!hasExplicitHistory && c.iv !== null && Number.isFinite(c.iv) && c.iv > 0) {
        observedIvs.push(c.iv);
      }
    }
    for (const p of exp.puts) {
      liveOptionContractIndex.set(`${exp.expiryCode}|P|${String(p.strike)}`, { contract: p });
      if (!hasExplicitHistory && p.iv !== null && Number.isFinite(p.iv) && p.iv > 0) {
        observedIvs.push(p.iv);
      }
    }
  }

  HIST_IV_SAMPLES.splice(0, HIST_IV_SAMPLES.length, ...observedIvs);
}
