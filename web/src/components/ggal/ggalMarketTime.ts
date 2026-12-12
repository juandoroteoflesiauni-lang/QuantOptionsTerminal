import { getBuenosAiresParts, isValidUtcSec } from '../../../../src/core/ggal/types.js';
import { resolveBymaScheduleWindow } from '../../../../src/core/pitCalendar.js';
import { formatMarketTime } from '../../presentation/marketTime.js';

/** Render the existing BYMA wall-clock boundaries on the source's trading date in ET. */
export function bymaClockLabels(asOfUtcSec: number | undefined) {
  if (asOfUtcSec === undefined || !isValidUtcSec(asOfUtcSec)) {
    return { pin: '—', session: '—' };
  }
  const local = getBuenosAiresParts(asOfUtcSec);
  const schedule = resolveBymaScheduleWindow(local.dateKey, 'T1_24H');
  const dayStart = asOfUtcSec - local.minutesOfDay * 60 - local.second;
  const open = formatMarketTime(dayStart + schedule.openMinutesArt * 60);
  const close = formatMarketTime(dayStart + schedule.closeMinutesArt * 60);
  const pin = formatMarketTime(dayStart + (15 * 60 + 30) * 60);
  return {
    pin: pin.slice(0, 5) + ' ET',
    session: open.slice(0, 5) + '–' + close.slice(0, 5) + ' ET',
  };
}
