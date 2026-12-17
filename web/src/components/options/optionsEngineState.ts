import type { ArOptionsResponse } from '../../data/liveTypes';
import type { OptionMarketSnapshot, PlanningContract, SyncedChainExpirySnapshot } from '../../../../src/core/options/planningEngine';

type Source = ArOptionsResponse & { readonly historicalIvSamples?: readonly number[] };

export function createMarketSnapshot(res: Source, days0: number,
  selected?: { readonly id: string; readonly atmIV: number }): OptionMarketSnapshot {
  const expiries = new Map<string, SyncedChainExpirySnapshot>();
  const quotes = new Map<string, PlanningContract>();
  const termStructure = res.termStructure.map(pt => ({ ...pt, days: pt.days === 0 ? days0 : pt.days }))
    .filter(pt => pt.days > 0 && Number.isFinite(pt.days) && Number.isFinite(pt.atm) && pt.atm > 0);
  for (const exp of res.expiries) {
    const days = exp.days === 0 ? days0 : exp.days;
    if (days > 0 && selected?.id === exp.expiryCode && Number.isFinite(selected.atmIV) && selected.atmIV > 0) {
      termStructure.unshift({ days, atm: selected.atmIV / 100, label: exp.expiryLabel, expiryCode: exp.expiryCode });
    } else if (days > 0 && exp.ivAtm != null && Number.isFinite(exp.ivAtm) && exp.ivAtm > 0 && !termStructure.some(t => t.days === days)) {
      termStructure.push({ days, atm: exp.ivAtm, label: exp.expiryLabel, expiryCode: exp.expiryCode });
    }
    const collect = (type: 'C' | 'P', list: typeof exp.calls) => Object.freeze(list.map(c => {
      const quote = Object.freeze({ ...c });
      quotes.set([exp.expiryCode, type, c.strike].join('|'), quote);
      return quote;
    }));
    expiries.set(exp.expiryCode, Object.freeze({
      expiryCode: exp.expiryCode, daysToExpiry: days, spot: res.spot ?? NaN,
      continuousRate: res.continuousRate ?? NaN, dividendYield: res.dividendYield,
      calls: collect('C', exp.calls), puts: collect('P', exp.puts),
    }));
  }
  return Object.freeze({
    ticker: res.underlying.trim().toUpperCase(), market: res.market ?? 'AR',
    asOfUtcSec: res.asOfUtcSec, lotSize: res.lotSize, dividendYield: res.dividendYield,
    historicalVol: res.realizedVol20d ?? res.realizedVol60d ?? NaN,
    historicalIvSamples: Object.freeze((res.historicalIvSamples ?? []).filter(v => v > 0 && Number.isFinite(v))),
    termStructure: Object.freeze(termStructure.sort((a,b) => a.days - b.days).map(t => Object.freeze(t))),
    expiries: Object.freeze({ size: expiries.size, get: expiries.get.bind(expiries),
      has: expiries.has.bind(expiries), values: expiries.values.bind(expiries) }),
    quotes: Object.freeze({ get: quotes.get.bind(quotes) }),
  });
}

// Presentation metadata only. Pricing receives an explicit snapshot.
export let CURRENT_CURRENCY_PREFIX: 'US$' | '$' = '$';
export let CURRENT_MARKET_IS_US = false;
export function syncOptionEngineMarket(res: Source): void {
  CURRENT_MARKET_IS_US = res.market === 'US';
  CURRENT_CURRENCY_PREFIX = res.market === 'US' ? 'US$' : '$';
}
