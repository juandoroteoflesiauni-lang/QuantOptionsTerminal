import { SingleFlightRuntimeCache } from './runtimeCache.js';

export interface SearchInstrument {
  readonly market: 'AR' | 'US';
  readonly symbol: string;
  readonly name: string;
  readonly exchange: string;
  readonly sector?: string;
  readonly kind: 'STOCK' | 'ETF' | 'ADR' | 'CEDEAR';
  readonly currency: 'ARS' | 'USD';
}

interface SearchResponse {
  readonly code: 200 | 400 | 429;
  readonly body: {
    readonly status: 'OK' | 'PARTIAL' | 'UNAVAILABLE';
    readonly results: readonly SearchInstrument[];
  };
}

const MIC_NAMES = new Map([
  ['XNAS', 'NASDAQ'], ['XNYS', 'NYSE'], ['ARCX', 'NYSE ARCA'], ['XASE', 'NYSE AMERICAN'],
]);
const EQUITY_KINDS = new Map<string, SearchInstrument['kind']>([
  ['CS', 'STOCK'], ['ETF', 'ETF'], ['ADRC', 'ADR'], ['ADR', 'ADR'],
]);

function massiveEquities(payload: unknown): readonly SearchInstrument[] {
  if (typeof payload !== 'object' || payload === null ||
      !('results' in payload) || !Array.isArray(payload.results) ||
      ('status' in payload && payload.status !== 'OK' && payload.status !== 'DELAYED')) {
    throw new Error('Invalid instrument reference');
  }
  const instruments: SearchInstrument[] = [];
  for (const row of payload.results as unknown[]) {
    if (!row || typeof row !== 'object') continue;
    const data = row as Record<string, unknown>;
    if (data['market'] !== 'stocks' || data['locale'] !== 'us' || data['active'] !== true ||
        String(data['currency_name']).toUpperCase() !== 'USD') continue;
    const kind = EQUITY_KINDS.get(String(data['type']));
    const ticker = data['ticker'];
    const name = data['name'];
    const mic = data['primary_exchange'];
    if (!kind || typeof ticker !== 'string' || !/^[A-Z][A-Z0-9.-]{0,23}$/.test(ticker) ||
        typeof name !== 'string' || !name.trim() || typeof mic !== 'string' || !/^[A-Z0-9]{4}$/.test(mic)) continue;
    instruments.push({ market: 'US', symbol: ticker, name: name.trim(), currency: 'USD',
      kind, exchange: MIC_NAMES.get(mic) ?? mic });
  }
  return instruments;
}

function normalized(text: string): string {
  return text.normalize('NFD').replace(/\p{M}/gu, '').trim().toUpperCase();
}

/** Presupuesto compartido por servidor. Las consultas repetidas comparten la llamada en curso. */
export class InstrumentSearchServer {
  private readonly remote: SingleFlightRuntimeCache<readonly SearchInstrument[]>;
  private requests: number[] = [];

  public constructor(
    private readonly readArgentina: () => readonly SearchInstrument[] | Promise<readonly SearchInstrument[]>,
    private readonly queryUs: (query: string) => Promise<unknown>,
    private readonly now: () => number = Date.now,
  ) {
    this.remote = new SingleFlightRuntimeCache({
      nowFn: now, maxEntries: 128, ttlResolver: () => 15 * 60_000,
    });
  }

  public async search(terms: readonly string[]): Promise<SearchResponse> {
    if (terms.length !== 1 || !terms[0]) {
      return { code: 400, body: { status: 'UNAVAILABLE', results: [] } };
    }
    const term = terms[0].trim();
    const scope = /^(AR|US):/i.exec(term)?.[1]?.toUpperCase();
    const raw = (scope ? term.slice(3) : term).trim();
    const query = normalized(raw).replace(/\s+/g, ' ');
    if (raw.length < 2 || raw.length > 80 || query.length < 2 || query.length > 80 ||
        !/^[\p{L}\p{N} .&'/-]+$/u.test(query) || !/[\p{L}\p{N}]/u.test(query)) {
      return { code: 400, body: { status: 'UNAVAILABLE', results: [] } };
    }

    const matches = new Map<string, SearchInstrument>();
    const [local, remote] = await Promise.allSettled([
      scope === 'US' ? null : Promise.resolve().then(this.readArgentina),
      scope === 'AR' ? null : this.remote.getOrCompute((scope ?? 'ALL') + ':' + query, async () => {
        const now = this.now();
        this.requests = this.requests.filter((time) => now - time < 10_000);
        if (this.requests.length >= 30) throw RATE_LIMIT;
        this.requests.push(now);
        return massiveEquities(await this.queryUs(query));
      }),
    ]);
    if (local.status === 'fulfilled' && local.value) {
      for (const item of local.value) {
        if (item.symbol.includes(query) || normalized(item.name).includes(query) ||
            (item.sector && normalized(item.sector).includes(query))) {
          matches.set('AR:' + item.symbol, item);
        }
      }
    }
    if (remote.status === 'fulfilled' && remote.value) {
      for (const item of remote.value.value) matches.set('US:' + item.symbol, item);
    }
    const limited = remote.status === 'rejected' && remote.reason === RATE_LIMIT;
    const results = [...matches.values()].sort((a, b) =>
      Number(b.symbol === query) - Number(a.symbol === query) ||
      Number(b.symbol.startsWith(query)) - Number(a.symbol.startsWith(query)) ||
      a.symbol.localeCompare(b.symbol) || a.market.localeCompare(b.market)
    ).slice(0, 40);
    const completed = Number(local.status === 'fulfilled' && local.value !== null) +
      Number(remote.status === 'fulfilled' && remote.value !== null);
    const status = completed === 0 ? 'UNAVAILABLE' : completed === (scope ? 1 : 2) ? 'OK' : 'PARTIAL';
    return { code: limited ? 429 : 200, body: { status, results } };
  }
}

const RATE_LIMIT = new Error('instrument-search-rate-limit');
