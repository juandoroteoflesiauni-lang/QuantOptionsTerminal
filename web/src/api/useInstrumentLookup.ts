import { useEffect, useState } from 'react';
import type { RemoteInstrument } from '../presentation/instrumentCatalog';
import { isSearchHit } from '../presentation/instrumentLibrary';

type Lookup = {
  query: string;
  status: 'IDLE' | 'SEARCHING' | 'OK' | 'PARTIAL' | 'UNAVAILABLE' | 'LIMIT';
  results: readonly RemoteInstrument[];
};
const empty: Lookup = { query: '', status: 'IDLE', results: [] };
const cache = new Map<string, { value: Lookup; expires: number }>();

export function useInstrumentLookup(text: string): Lookup {
  const query = text.trim().toUpperCase().replace(/^(AR|US):\s*/, '$1:');
  const [lookup, setLookup] = useState<Lookup>(empty);
  useEffect(() => {
    if (query.replace(/^(AR|US):/, '').length < 2) {
      setLookup(empty);
      return;
    }
    const entry = cache.get(query);
    if (entry && entry.expires > Date.now()) {
      setLookup(entry.value);
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    setLookup({ ...empty, query, status: 'SEARCHING' });
    const timer = setTimeout(async () => {
      const timeout = setTimeout(() => {
        if (signal.aborted) return;
        controller.abort();
        setLookup({ ...empty, query, status: 'UNAVAILABLE' });
      }, 8000);
      try {
        const response = await fetch('/api/instruments/search?q=' + encodeURIComponent(query), { signal });
        if (signal.aborted) return;
        if (response.status === 429) {
          const partial = await response.json().catch(() => null);
          const results = Array.isArray(partial?.results) ? partial.results.filter(isSearchHit).slice(0, 40) : [];
          if (!signal.aborted) setLookup({ query, status: 'LIMIT', results });
          return;
        }
        if (!response.ok) throw new Error('SEARCH_UNAVAILABLE');
        const data = await response.json();
        if (signal.aborted) return;
        if (!Array.isArray(data?.results) || !['OK', 'PARTIAL'].includes(data.status)) throw new Error('NO_DIRECTORY');
        const value: Lookup = { query, status: data.status, results: data.results.filter(isSearchHit).slice(0, 40) };
        if (value.status === 'OK') {
          if (cache.size >= 128) cache.delete(cache.keys().next().value!);
          cache.set(query, { value, expires: Date.now() + 900_000 });
        }
        setLookup(value);
      } catch {
        if (!signal.aborted) setLookup({ ...empty, query, status: 'UNAVAILABLE' });
      } finally {
        clearTimeout(timeout);
      }
    }, 300);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [query]);
  return lookup.query === query ? lookup : empty;
}
