import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { ArOverviewResponse, OptionsUnderlyingMetaDto } from '../web/src/data/liveTypes.js';
import { instrumentMetadata } from '../web/src/presentation/instrumentCatalogStatic.js';
import {
  buildInstrumentCatalog,
  searchInstruments,
  type RemoteInstrument,
} from '../web/src/presentation/instrumentCatalog.js';

const bytes = readFileSync('fixtures/instrumentCatalog.json');
const fixture = JSON.parse(bytes.toString('utf8')) as {
  keys: string[];
  rawKeys: string[];
  funds: { key: string; category: string; kind: string; currency: string }[];
  aliases: { rows: ArOverviewResponse['cedears']; expected: { key: string; symbol: string; price: number; changePct: number } }[];
  subset: string[];
  favorites: string[];
  metadata: RemoteInstrument[];
  snapshot: ArOverviewResponse;
  examples: { query: string; keys: string[] }[];
};

const sample = buildInstrumentCatalog(fixture.snapshot, [], fixture.metadata);
const subset = Object.freeze(sample.filter(row => fixture.subset.includes(row.key)));

describe('Qualified instrument catalog', () => {
  it('covers server securities, ADRs, CEDEARs and local UI metadata offline', () => {
    expect(execFileSync('python', ['tools/gen_instrumentCatalog_fixture.py', '--stdout'])).toEqual(bytes);
    const current = readFileSync('web/src/presentation/instrumentCatalogStatic.ts', 'utf8');
    expect(current.replaceAll('\r\n', '\n')).toBe(execFileSync('python', ['tools/gen_instrumentCatalog.py', '--stdout'], { encoding: 'utf8' }));
    expect(instrumentMetadata.map(([market, symbol]) => market + ':' + symbol).sort()).toEqual(fixture.rawKeys);
    const rows = buildInstrumentCatalog(null, []);
    expect(rows.map(row => row.key).sort()).toEqual(fixture.keys);
    expect(rows.every(row => Number.isNaN(row.price) && Number.isNaN(row.changePct))).toBe(true);
  });

  it.each(fixture.funds)('finds $key from the logo inventory offline with its own market and type', (fund) => {
    const rows = searchInstruments(buildInstrumentCatalog(null, []), fund.key, []);
    expect(rows).toMatchObject([{ ...fund, price: Number.NaN, changePct: Number.NaN }]);
    expect(rows[0]?.name).toContain('ETF');
    expect(rows[0]?.ratio).toBeUndefined();
  });

  it.each(fixture.aliases)('retains the available BYMA feed row for Vista (%#) without merging the ADR', ({ rows, expected }) => {
    const all = buildInstrumentCatalog({ ...fixture.snapshot, cedears: rows }, [], [
      { market: 'AR', symbol: 'VISTA', name: 'Vista' }, { market: 'AR', symbol: 'VIST', name: 'Vista' },
    ]);
    for (const query of ['AR:VIST', 'AR:VISTA']) {
      expect(searchInstruments(all, query, [])).toMatchObject([expected]);
    }
    // Vistra matches by company name, but the exact ADR symbol must rank first.
    expect(searchInstruments(all, 'US:VIST', [])).toMatchObject([
      { key: 'US:VIST', currency: 'USD', price: Number.NaN }, { key: 'US:VST', name: 'Vistra Corp.' },
    ]);
    expect(searchInstruments(all, '', ['AR:VISTA'])[0]).toMatchObject(expected);
  });

  it.each(fixture.examples)('finds $query across markets without conditioning on the visible sector', ({ query, keys }) => {
    expect(searchInstruments(subset, query, fixture.favorites).map(row => row.key)).toEqual(keys);
  });

  it('retains zero, null, local metadata and currency separation when sources overlap', () => {
    const index = new Map(sample.map(row => [row.key, row]));
    expect(index.get('AR:GGAL')).toMatchObject({ price: 0, changePct: 0, ratio: 10, currency: 'ARS', cclImplicit: Number.NaN });
    expect(index.get('US:GGAL')).toMatchObject({ price: Number.NaN, currency: 'USD', kind: 'ADR' });
    expect(index.get('AR:NVDA')).toMatchObject({ price: Number.NaN, changePct: Number.NaN, currency: 'ARS', category: 'cedear', ratio: 24, cclImplicit: 1025 });
    expect(index.get('US:NVDA')).toMatchObject({ currency: 'USD', exchange: 'NASDAQ', category: 'us' });
    expect(index.get('US:FONDOX')).toMatchObject({ price: Number.NaN, category: 'etf', exchange: 'NYSE ARCA' });
    expect(index.size).toBe(fixture.keys.length + 1);
  });

  it('keeps the qualified options symbol and exchange when newer remote metadata arrives', () => {
    const base: OptionsUnderlyingMetaDto = {
      key: 'EXT1', market: 'US', symbol: 'EXT1', sector: 'Energía', name: 'Exterior',
      color: '#000', venue: 'OPRA', currency: 'USD',
    };
    const remote = Object.freeze([{ ...base, exchange: 'NASDAQ' }, { ...base, symbol: 'BAD/KEY' }]);
    const catalog = buildInstrumentCatalog(null, Object.freeze([base]), remote);
    expect(catalog.filter(row => row.symbol === 'EXT1')).toMatchObject([{ key: 'US:EXT1', exchange: 'NASDAQ' }]);
    expect(catalog).toHaveLength(fixture.keys.length + 1);
    expect(searchInstruments(catalog, '', ['US:EXT1'])[0]?.key).toBe('US:EXT1');
    expect(searchInstruments(catalog, 'V', ['US:NVDA'])[0]?.key).toBe('AR:V');
  });
});
