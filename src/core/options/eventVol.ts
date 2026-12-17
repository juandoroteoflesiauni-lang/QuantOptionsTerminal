import { usHistoricalSession } from '../usHistorical.js';
import type { ForwardIvSegmentResult } from './volSurface.js';

/** Use the latest release known when the chain was priced. Prefer the embedded
 * snapshot on equal timestamps. Observation time differs from event time. */
export function eventSnapshotAtChain<T extends {
  readonly asOfUtcSec: number; readonly symbol?: string; readonly available?: boolean;
}>(symbol: string, chain: number, capture: number, sources: readonly (T | null | undefined)[]) {
  const seconds = (t: number) => Number.isSafeInteger(t) && t > 0 && t < 1e11;
  const asOfUtcSec = seconds(chain) && seconds(capture) && chain <= capture ? chain : NaN;
  let catalysts: T | null = null;
  for (const source of sources) {
    if (!source || !seconds(source.asOfUtcSec) || !(source.asOfUtcSec <= asOfUtcSec)
        || (source.symbol !== undefined && source.symbol !== symbol)) continue;
    if (!catalysts || source.asOfUtcSec > catalysts.asOfUtcSec) catalysts = source;
  }
  return { asOfUtcSec, catalysts: catalysts?.available === false ? null : catalysts };
}

export interface EventCatalyst {
  readonly kind: 'Earnings' | 'FOMC' | 'CPI';
  readonly utcSec: number;
}

export interface EventSegment {
  readonly nearIv: number;
  readonly farIv: number;
  readonly nearTimeToExpiry: number;
  readonly farTimeToExpiry: number;
  readonly nearExpirySec: number;
  readonly farExpirySec: number;
  readonly asOfUtcSec: number;
  readonly sessions: number;
  readonly sigmaDiff: number;
  readonly catalysts: readonly EventCatalyst[];
}

export function eventVol(s: EventSegment) {
  const { nearIv, farIv, nearTimeToExpiry: t1, farTimeToExpiry: t2,
    nearExpirySec: start, farExpirySec: end, asOfUtcSec, sessions, sigmaDiff } = s;
  const valid = [nearIv,farIv,t1,t2].every(v => Number.isFinite(v) && v > 0) && t2 > t1;
  const w1 = nearIv**2*t1, w2 = farIv**2*t2;
  const diff = valid ? w2-w1 : NaN;
  // Suppress only machine rounding at the equal-total-variance boundary.
  const dw = Number.isFinite(diff) && Math.abs(diff) <= 4*Number.EPSILON*Math.max(w1,w2) ? 0 : diff;
  const seconds = (t: number) => Number.isSafeInteger(t) && t > 0 && t < 1e11;
  const timed = [asOfUtcSec,start,end].every(seconds) && asOfUtcSec < start && start < end;
  const events = s.catalysts.filter(e => timed && seconds(e.utcSec) && e.utcSec > start && e.utcSec <= end);
  const frontEvents = s.catalysts.filter(e => timed && seconds(e.utcSec) && e.utcSec > asOfUtcSec && e.utcSec <= start);
  const canMeasure = timed && Number.isSafeInteger(sessions) && sessions > 0 &&
    Number.isFinite(sigmaDiff) && sigmaDiff >= 0 && Number.isFinite(dw);
  // Signed diagnostic also available on placebo segments. One joint premium per interval.
  const diffusion = canMeasure ? sigmaDiff**2*sessions/252 : NaN;
  const excess = dw-diffusion;
  const signedVarianceResidual = Number.isFinite(excess) ? excess : NaN;
  const eventVariance = events.length > 0 && dw >= 0 && Number.isFinite(signedVarianceResidual)
    ? signedVarianceResidual > 4*Number.EPSILON*Math.max(w1,w2,diffusion) ? signedVarianceResidual : 0
    : NaN;
  // Front events affect both expiries. Never allocate their premium to the forward segment.
  const status = !Number.isFinite(dw) ? 'INVALID' : dw < 0 ? 'CALENDAR_ARB'
    : nearIv <= farIv ? 'NORMAL'
    : frontEvents.length > 0 || eventVariance > 0 ? 'EVENT_INVERSION' : 'IV_INVERSION';
  return { status, events, frontEvents, sessions, sigmaDiff, deltaVariance: dw, signedVarianceResidual, eventVariance,
    impliedEventMovePct: 100*Math.sqrt(eventVariance) } as const;
}

export interface EventContext {
  readonly asOfUtcSec: number;
  readonly sigmaDiff: number;
  readonly expirySeconds: ReadonlyMap<string,number>;
  readonly nextEarnings?: { readonly utcSec: number } | null | undefined;
  readonly macroEvents?: readonly EventCatalyst[] | null | undefined;
}

/** US desk adapter. Resolve ISO expiry dates at the published close when no timestamp exists. */
export function classifyForward(segment: Pick<ForwardIvSegmentResult,
  'nearIv'|'farIv'|'nearTimeToExpiry'|'farTimeToExpiry'|'nearExpiryCode'|'farExpiryCode'>,
  context?: EventContext) {
  const resolve = (code: string | null) => {
    if (!code || !context) return NaN;
    const supplied = context.expirySeconds.get(code);
    if (supplied !== undefined) return supplied;
    if (!/^202[0-8]-\d\d-\d\d$/.test(code)) return NaN;
    const noon = Date.parse(code+'T12:00:00Z')/1000;
    if (!Number.isFinite(noon)) return NaN;
    const day = usHistoricalSession(noon);
    return day?.dateKey === code ? day.close : NaN;
  };
  const start = resolve(segment.nearExpiryCode), end = resolve(segment.farExpiryCode);
  let sessions = NaN;
  if (start >= 1577923200 && end < 1861920000 && end > start) {
    sessions = 0;
    for (let day = Math.floor(start/86400)*86400+43200; day <= end+43200; day += 86400) {
      const session = usHistoricalSession(day);
      if (session && session.close > start && session.close <= end) sessions++;
    }
  }
  const catalysts: EventCatalyst[] = [...(context?.macroEvents ?? [])];
  if (context?.nextEarnings) catalysts.push({ kind: 'Earnings', utcSec: context.nextEarnings.utcSec });
  const result = eventVol({ ...segment, nearExpirySec: start, farExpirySec: end, sessions,
    sigmaDiff: context?.sigmaDiff ?? NaN, asOfUtcSec: context?.asOfUtcSec ?? NaN, catalysts });
  const forwardVariance = result.deltaVariance/(segment.farTimeToExpiry-segment.nearTimeToExpiry);
  const status = !Number.isFinite(forwardVariance) ? 'INVALID' : forwardVariance < 0 ? 'CALENDAR_ARB' : 'OK';
  return { ...segment, event: result, status, forwardVariance, calendarArbFlag: status === 'CALENDAR_ARB',
    forwardIv: status === 'OK' ? Math.sqrt(forwardVariance) : null } as const;
}
