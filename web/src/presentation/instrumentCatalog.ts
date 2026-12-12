import type { ArOverviewResponse, OptionsUnderlyingMetaDto } from '../data/liveTypes.js';
import { instrumentIdentity } from './instrumentLibrary.js';
import { instrumentMetadata } from './instrumentCatalogStatic.js';

export type RemoteInstrument = Readonly<{
  market: 'AR' | 'US';
  symbol: string;
  name: string;
  exchange?: string;
  sector?: string;
  kind?: string;
  currency?: string;
}>;

export type Instrument = Readonly<{
  key: string;
  market: 'AR' | 'US';
  symbol: string;
  name: string;
  exchange: string;
  sector: string;
  kind: string;
  currency: string;
  price: number;
  changePct: number;
  category: 'lider' | 'general' | 'cedear' | 'us' | 'etf';
  ratio?: number;
  cclImplicit?: number;
}>;

const byMarket = new Map<string, Instrument>();
const aliases = new Map<string, string[]>();
for (const [market, symbol, name, sector, category, exchange, peer] of instrumentMetadata) {
  const key = instrumentIdentity(market + ':' + symbol);
  const kind = category === 'cedear' ? 'CEDEAR' : category === 'etf' ? 'ETF' : /\bADR\b/i.test(name) ? 'ADR' : 'Acción';
  byMarket.set(key, {
    key, market, symbol, name, sector, category, kind,
    currency: market === 'AR' ? 'ARS' : 'USD',
    exchange: exchange || 'EE. UU.',
    price: Number.NaN, changePct: Number.NaN,
  });
  if (peer && peer !== symbol) {
    const usKey = 'US:' + peer;
    aliases.set(key, [peer]);
    aliases.set(usKey, [...(aliases.get(usKey) ?? []), symbol]);
  }
}

// A single BYMA result must still match searches for either code.
aliases.set('AR:VIST', ['VISTA']);
aliases.set('US:GOOGL', ['GOOG', 'Google']);
aliases.set('AR:GOOGL', ['GOOG', 'Google']);
aliases.set('US:META', ['Facebook']);
aliases.set('AR:META', ['Facebook']);

function finite(n: number | null | undefined): number {
  return typeof n === 'number' && Number.isFinite(n) ? n : Number.NaN;
}

/** Metadata supplements never override a local quote or import the other leg's currency. */
export function buildInstrumentCatalog(
  overview: ArOverviewResponse | null,
  underlyings: readonly OptionsUnderlyingMetaDto[],
  remote: readonly RemoteInstrument[] = [],
): readonly Instrument[] {
  const items = new Map(byMarket);
  for (const source of [...underlyings, ...remote]) {
    if (!source || typeof source.symbol !== 'string' || typeof source.name !== 'string') continue;
    const market = source.market;
    const symbol = source.symbol.trim().toUpperCase();
    if ((market !== 'US' && market !== 'AR') || !/^[A-Z0-9][A-Z0-9._-]{0,23}$/.test(symbol)) continue;
    const key = instrumentIdentity(market + ':' + symbol);
    const base = items.get(key);
    const metadata: RemoteInstrument = source;
    const sector = base?.sector || (typeof metadata.sector === 'string' ? metadata.sector.trim() : '');
    const type = typeof metadata.kind === 'string' ? metadata.kind.toUpperCase() : '';
    const exchange = typeof metadata.exchange === 'string' ? metadata.exchange.trim() : '';
    const isFund = market === 'US' && (type === 'ETF' || sector === 'Índices / ETF');
    const isCedear = market === 'AR' && type === 'CEDEAR';
    const category = isFund ? 'etf' : isCedear ? 'cedear' : base?.category ?? (market === 'AR' ? 'general' : 'us');
    const kind = isFund ? 'ETF' : isCedear ? 'CEDEAR' : type === 'ADR' ? 'ADR' : base?.kind ?? 'Acción';
    items.set(key, {
      key, market, symbol, sector, category, kind,
      name: base?.name || source.name.trim() || symbol,
      currency: base?.currency ?? (market === 'AR' ? 'ARS' : 'USD'),
      exchange: market === 'AR' ? 'BYMA' : exchange || base?.exchange || 'EE. UU.',
      price: Number.NaN, changePct: Number.NaN,
    });
  }
  if (overview) {
    for (const [category, rows] of [
      ['lider', overview.mervalStocks],
      ['general', overview.generalPanelStocks],
      ['cedear', overview.cedears],
    ] as const) {
      for (const row of rows) {
        const symbol = row.ticker.trim().toUpperCase();
        if (!symbol) continue;
        const key = instrumentIdentity('AR:' + symbol);
        const base = items.get(key);
        const price = finite(row.last);
        // If both BYMA aliases arrive, prefer a quoted row, then the canonical
        // symbol. Never merge prices, changes or ratios across feed rows.
        if (base && base.symbol !== symbol && Number.isFinite(base.price)
          && (!Number.isFinite(price) || key === 'AR:' + base.symbol)) continue;
        const sector = row.sector === 'CEDEAR' ? base?.sector || row.sector : row.sector;
        items.set(key, {
          key, market: 'AR', symbol, category, sector,
          name: row.name.trim() || base?.name || symbol,
          kind: category === 'cedear' ? 'CEDEAR' : 'Acción',
          currency: 'ARS', exchange: 'BYMA',
          price, changePct: finite(row.deltaPct),
          ratio: finite(row.adrRatio), cclImplicit: finite(row.cclImplicit),
        });
      }
    }
  }
  return Array.from(items.values());
}

function normalize(value: string): string {
  return value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/[./_-]/g, '').trim();
}

/** Match all words across metadata. An explicit market prefix is a strict qualifier. */
export function searchInstruments(
  items: readonly Instrument[],
  query: string,
  favorites: readonly string[],
): readonly Instrument[] {
  const input = normalize(query);
  const market = /^(AR|US):/.exec(input)?.[1];
  const term = market ? input.slice(3).trim() : input;
  const words = term.split(/\s+/);
  const saved = new Set(favorites.map(instrumentIdentity));
  const ranked: Array<{ item: Instrument; ticker: string; rank: number; favorite: boolean }> = [];
  for (const item of items) {
    if (market && item.market !== market) continue;
    const ticker = normalize(item.symbol);
    const synonyms = aliases.get(item.key) ?? [];
    const place = item.market === 'AR' ? 'Argentina BYMA' : 'EEUU USA Estados Unidos';
    const text = normalize([item.key, item.name, item.sector, item.exchange, item.kind, item.currency, place,
      item.category, ...synonyms].join(' '));
    if (!words.every(word => text.includes(word))) continue;
    const rank = !term || words.includes(ticker) || words.includes(normalize(item.key.slice(3))) ? 0 : ticker.startsWith(term) ? 1
      : synonyms.some(alias => normalize(alias) === term) ? 2 : normalize(item.name).startsWith(term) ? 3 : 4;
    ranked.push({ item, ticker, rank, favorite: saved.has(item.key) });
  }
  return ranked.sort((a, b) => a.rank - b.rank || Number(b.favorite) - Number(a.favorite)
    || a.ticker.localeCompare(b.ticker, 'es') || a.item.market.localeCompare(b.item.market))
    .map(({ item }) => item);
}
