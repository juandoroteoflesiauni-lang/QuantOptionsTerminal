import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  formatMarketDateTime, formatMarketTime, MARKET_TIME_ZONE, nysePhaseAt,
} from '../web/src/presentation/marketTime.js';

const bytes = readFileSync(new URL('../fixtures/market_time_reference.json', import.meta.url));
const rows = JSON.parse(bytes.toString('utf8')) as {
  utc: number; time: string; datetime: string; phase: string;
}[];

describe('NYSE clock and ET labels', () => {
  it('regenerates the independent zoneinfo oracle byte for byte', () => {
    const oracle = fileURLToPath(new URL('../tools/gen_market_time_fixture.py', import.meta.url));
    expect(execFileSync('python', [oracle, '--stdout'])).toEqual(bytes);
    expect(MARKET_TIME_ZONE).toBe('America/New_York');
  });

  it.each(rows)('renders $datetime and $phase at $utc', ({ utc, time, datetime, phase }) => {
    expect(formatMarketTime(utc)).toBe(time);
    expect(formatMarketDateTime(utc)).toBe(datetime);
    expect(nysePhaseAt(utc)).toBe(phase);
  });

  it.each([undefined, null, Number.NaN, Infinity, -Infinity, 123.75, 1779824700000])(
    'rejects missing, invalid and millisecond timestamps %s',
    (time) => {
      expect(formatMarketTime(time)).toBe('—');
      expect(formatMarketDateTime(time)).toBe('—');
      expect(nysePhaseAt(time)).toBe('UNKNOWN');
    },
  );
});
