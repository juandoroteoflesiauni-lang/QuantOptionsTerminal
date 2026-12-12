import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isSearchHit, LIBRARY_KEY, readLibrary, updateLibrary, type Library } from '../web/src/presentation/instrumentLibrary.js';
import type { RemoteInstrument } from '../web/src/presentation/instrumentCatalog.js';

const bytes = readFileSync('fixtures/instrument_library.json');
const sample = JSON.parse(bytes.toString('utf8')) as {
  vista: { saved: string[]; identities: string[]; metadata: RemoteInstrument[] };
  visits: string[];
  stars: string[];
  recent: string[];
  favorites: string[];
  badKeys: string[];
  storage: unknown;
  expectedMetadata: RemoteInstrument[];
  validHits: unknown[];
  invalidHits: unknown[];
};
const empty = Object.freeze({ favorites: Object.freeze([]), recent: Object.freeze([]), metadata: Object.freeze([]) });

describe('Local instrument favorites and recents', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('reproduces the independent history oracle exactly', () => {
    expect(execFileSync('python', ['tools/gen_instrument_library_fixture.py', '--stdout'])).toEqual(bytes);
  });

  it('distinguishes the local symbol, CEDEAR, ADR and underlying, including repeated visits and toggles', () => {
    let library: Library = empty;
    for (const key of sample.stars) library = updateLibrary(library, 'star', key);
    for (const key of sample.visits) library = updateLibrary(library, 'visit', key);
    expect(library.favorites).toEqual(sample.favorites);
    expect(library.recent).toEqual(sample.recent);
    expect(library.recent).toHaveLength(12);
    for (const key of sample.badKeys) {
      expect(updateLibrary(library, 'star', key)).toBe(library);
      expect(updateLibrary(library, 'visit', key)).toBe(library);
    }
  });

  it('migrates both CEDEAR aliases to one favorite, keeps the feed symbol and separates the ADR', () => {
    const { saved, identities, metadata } = sample.vista;
    vi.stubGlobal('localStorage', { getItem: () => JSON.stringify({ favorites: saved, recent: saved, metadata }) });
    const library = readLibrary();
    expect(library).toEqual({ favorites: identities, recent: identities, metadata: metadata.slice(0, 2) });
    const changed = updateLibrary(library, 'visit', 'AR:VIST', metadata[2]);
    expect(changed.recent).toEqual(identities);
    expect(changed.metadata).toEqual([metadata[2], metadata[1]]);
    for (const spelling of ['AR:VISTA', 'AR:VIST']) {
      const unstarred = updateLibrary(changed, 'star', spelling);
      expect(unstarred.favorites).toEqual(['US:VIST']);
      expect(updateLibrary(unstarred, 'star', spelling).favorites).toEqual(identities);
    }
  });

  it('retains only valid identities and whitelisted metadata after reload', () => {
    const getItem = vi.fn(() => JSON.stringify(sample.storage));
    vi.stubGlobal('localStorage', { getItem });
    const library = readLibrary();
    expect(getItem).toHaveBeenCalledWith(LIBRARY_KEY);
    expect(library.favorites).toEqual(sample.favorites);
    expect(library.recent).toEqual(sample.recent);
    expect(JSON.parse(JSON.stringify(library.metadata))).toEqual(sample.expectedMetadata);
    // Removing a favorite must not erase a symbol still in the last 12 visits.
    const unstarred = updateLibrary(library, 'star', 'US:GGAL');
    expect(unstarred.metadata.some(row => row.symbol === 'GGAL')).toBe(true);
    const cleared = updateLibrary(unstarred, 'visit', 'US:IBIT');
    expect(cleared.metadata.some(row => row.symbol === 'GGAL')).toBe(false);
    expect(library.metadata).toHaveLength(2);
  });

  it('retains a remote favorite without persisting volatile fields and updates its metadata on a new visit', () => {
    const info = { market: 'US', symbol: 'EXAMPLE', name: 'First', price: 1, changePct: 0 } as const;
    const starred = updateLibrary(empty, 'star', 'US:EXAMPLE', info);
    const current = updateLibrary(starred, 'visit', 'US:EXAMPLE', { ...info, name: 'Latest' });
    expect(JSON.parse(JSON.stringify(current.metadata))).toEqual([{ market: 'US', symbol: 'EXAMPLE', name: 'Latest' }]);
    expect(starred.metadata[0]?.name).toBe('First');
  });

  it('validates the market, identifier and metadata for external hits', () => {
    for (const hit of sample.validHits) expect(isSearchHit(hit)).toBe(true);
    for (const hit of sample.invalidHits) expect(isSearchHit(hit)).toBe(false);
  });

  it.each(['{', 'null', '{}', '{"favorites":false,"metadata":42,"recent":"USD"}'])('recovers unreadable storage %s', (raw) => {
    vi.stubGlobal('localStorage', { getItem: () => raw });
    expect(readLibrary()).toEqual(empty);
  });

  it('survives blocked browser storage', () => {
    vi.stubGlobal('localStorage', { getItem: () => { throw new Error('blocked'); } });
    expect(readLibrary()).toEqual(empty);
  });
});
