import type { RemoteInstrument } from './instrumentCatalog.js';

export type Library = {
  readonly favorites: readonly string[];
  readonly recent: readonly string[];
  readonly metadata: readonly RemoteInstrument[];
};

export const LIBRARY_KEY = 'qot.instruments.v1';
const keyPattern = /^(AR|US):[A-Z0-9][A-Z0-9._-]{0,23}$/;

// BYMA can publish this CEDEAR under either symbol. Use one persistent
// identity while leaving the current feed symbol intact in its metadata.
export function instrumentIdentity(key: string): string {
  return key === 'AR:VISTA' ? 'AR:VIST' : key;
}

export function isSearchHit(item: unknown): item is RemoteInstrument {
  if (!item || typeof item !== 'object') return false;
  const r = item as Partial<Record<keyof RemoteInstrument, unknown>>;
  return (r.market === 'AR' || r.market === 'US') && typeof r.symbol === 'string' &&
    keyPattern.test(r.market + ':' + r.symbol) && typeof r.name === 'string' && !!r.name.trim() &&
    [r.exchange, r.sector, r.kind, r.currency].every(v => v === undefined || typeof v === 'string');
}

// Remove orphaned metadata and never persist a price or indicator as a fresh quote.
function cleanLibrary({ favorites, recent, metadata }: Library): Library {
  const unique = (values: readonly string[]) => Array.isArray(values)
    ? [...new Set(values.filter(key => typeof key === 'string' && keyPattern.test(key)).map(instrumentIdentity))] : [];
  const fav = unique(favorites);
  const last = unique(recent).slice(0, 12);
  const wanted = new Set([...fav, ...last]);
  const records: RemoteInstrument[] = [];
  if (Array.isArray(metadata)) {
    for (const item of metadata) {
      if (!isSearchHit(item) || !wanted.delete(instrumentIdentity(item.market + ':' + item.symbol))) continue;
      const { market, symbol, name, exchange, currency, sector, kind } = item;
      records.push({ market, symbol, name, ...(exchange && { exchange }),
        ...(currency && { currency }), ...(sector && { sector }), ...(kind && { kind }) });
    }
  }
  return { favorites: fav, recent: last, metadata: records };
}

export function readLibrary(): Library {
  try {
    return cleanLibrary(JSON.parse(localStorage.getItem(LIBRARY_KEY) ?? '{}') as Library);
  } catch {
    return { favorites: [], recent: [], metadata: [] };
  }
}

export function updateLibrary(library: Library, action: 'visit' | 'star', rawKey: string, info?: RemoteInstrument): Library {
  const { favorites, recent, metadata } = library;
  const key = instrumentIdentity(rawKey);
  if (!keyPattern.test(key)) return library;
  return cleanLibrary({
    favorites: action === 'visit' ? favorites : favorites.includes(key)
      ? favorites.filter(old => old !== key) : [key, ...favorites],
    recent: action === 'visit' ? [key, ...recent] : recent,
    metadata: info ? [info, ...metadata] : metadata,
  });
}
