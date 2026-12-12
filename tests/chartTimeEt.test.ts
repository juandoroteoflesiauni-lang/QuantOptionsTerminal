import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { bymaClockLabels } from '../web/src/components/ggal/ggalMarketTime.js';
import { chartTimeOptions, TickMarkType } from '../web/src/components/stock-detail/chartTime.js';
import { MARKET_TIME_ZONE } from '../web/src/presentation/marketTime.js';

const rows = JSON.parse(readFileSync('fixtures/chart_time_et_reference.json', 'utf8')) as {
  time: number;
  cursor: string;
  ticks: string[];
  pin: string;
  session: string;
}[];

describe('ET chart presentation and BYMA civil-time boundaries', () => {
  it('applies the same ET labels to the intraday axis, pointer and AVWAP for AR and US', () => {
    const src = readFileSync('web/src/components/StockDetailView.tsx', 'utf8');
    const start = src.indexOf('function formatAvwapAnchorLabel(');
    const end = src.indexOf('function mergeArLiveOrderBookDto(', start);
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const label = runInNewContext(ts.transpile('(' + src.slice(start, end) + ')', {
      target: ts.ScriptTarget.ES2022,
    }), { AVWAP_DATE_FORMATTERS: new Map() }) as (t: number, tz: string, includeTime: boolean) => string;
    for (const { time, cursor, ticks } of rows) {
      const opts = chartTimeOptions('5m');
      const timestamp = time as Parameters<typeof opts.timeScale.tickMarkFormatter>[0];
      expect(opts.localization.timeFormatter?.(timestamp)).toBe(cursor);
      expect(label(time, MARKET_TIME_ZONE, true) + ' ET').toBe(cursor);
      const kinds = [TickMarkType.Year, TickMarkType.Month, TickMarkType.DayOfMonth, TickMarkType.Time, TickMarkType.TimeWithSeconds];
      expect(kinds.map((kind) => opts.timeScale.tickMarkFormatter(timestamp, kind, 'es-AR'))).toEqual(ticks);
    }
  });

  it('restores native civil dates for daily and weekly charts', () => {
    for (const tf of ['1D', '1W']) {
      const opts = chartTimeOptions(tf);
      expect(opts.localization.timeFormatter).toBeNull();
      expect(opts.timeScale.timeVisible).toBe(false);
      expect(opts.timeScale.tickMarkFormatter('2026-05-26', TickMarkType.DayOfMonth, 'es-AR')).toBeNull();
    }
  });

  it('shows the BYMA schedule and pin in ET on the matching Buenos Aires date', () => {
    for (const { time, pin, session } of rows) {
      expect(bymaClockLabels(time)).toEqual({ pin, session });
    }
    for (const invalid of [Number.NaN, undefined, 1_779_912_000_000]) {
      expect(bymaClockLabels(invalid)).toEqual({ pin: '—', session: '—' });
    }
  });
});
