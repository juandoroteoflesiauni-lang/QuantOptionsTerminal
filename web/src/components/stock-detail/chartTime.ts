import { TickMarkType, type TickMarkFormatter, type TimeFormatterFn } from 'lightweight-charts';
import { formatMarketDateTime, formatMarketTime } from '../../presentation/marketTime.js';

export { TickMarkType };

// The data layer always supplies UTC seconds. Neither axis may alter chart coordinates.
const formatIntradayTick: TickMarkFormatter = (time, kind) => {
  if (typeof time !== 'number') return null;
  if (kind === TickMarkType.Time || kind === TickMarkType.TimeWithSeconds) {
    return formatMarketTime(time).slice(0, kind === TickMarkType.Time ? 5 : 8);
  }
  const date = formatMarketDateTime(time);
  if (date === '—') return date;
  if (kind === TickMarkType.Year) return date.slice(0, 4);
  if (kind === TickMarkType.Month) return date.slice(5, 7) + '/' + date.slice(2, 4);
  return date.slice(8, 10) + '/' + date.slice(5, 7);
};

const formatIntradayCursor: TimeFormatterFn = (time) => {
  if (typeof time !== 'number') return '—';
  const value = formatMarketDateTime(time);
  return value === '—' ? value : value.slice(8, 10) + '/' + value.slice(5, 7) + ' ' + value.slice(11, 16) + ' ET';
};

// Returning null from the tick formatter restores the library's civil-date labels
// when the chart switches back from an intraday series to daily or weekly bars.
const defaultTick: TickMarkFormatter = () => null;
export function chartTimeOptions(timeframe: string) {
  const intraday = timeframe !== '1D' && timeframe !== '1W';
  return {
    localization: { timeFormatter: intraday ? formatIntradayCursor : null },
    timeScale: {
      timeVisible: intraday,
      secondsVisible: false,
      tickMarkFormatter: intraday ? formatIntradayTick : defaultTick,
    },
  };
}
