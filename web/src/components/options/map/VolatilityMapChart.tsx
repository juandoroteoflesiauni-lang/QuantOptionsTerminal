import React, { memo, useCallback, useLayoutEffect, useMemo, useRef } from 'react';
import { motion } from 'motion/react';
import { Market, MapGoal, atmIv, dateAt, fk, money, pct } from '../engine';
import type { PlanningEvaluation } from '../planningEvaluation';
import { projectPlanningPointer, planningPointerValues } from './planningPointer';
import { MapGeometry, PointerStore } from './mapShared';
import { MapCrosshair } from './MapTooltip';

export const HISTORY_DAYS = 60;

export interface MapLayers {
  gain: boolean;
  loss: boolean;
  cone: boolean;
  hist: boolean;
}

export type MapTiming = 'vto' | 'antes';

export function useMapGeometry(mkt: Market, history: number[], zoom: number): MapGeometry {
  return useMemo(() => {
    const W = 1000;
    const H = 430;
    const L = 8;
    const T = 14;
    const B = 388;
    const xExp = 884;
    const xStrip = 910;
    const xAxis = 994;
    const xToday = L + 0.36 * (xExp - L);
    const days = Number.isFinite(mkt.days) && mkt.days > 0 ? mkt.days : Number.NaN;
    const rawSig = atmIv(days, mkt.snapshot);
    const sig = Number.isFinite(rawSig) && rawSig > 0 ? rawSig : Number.NaN;
    const safeSpot = Number.isFinite(mkt.spot) && mkt.spot > 0 ? mkt.spot : Number.NaN;
    const safeZoom = Number.isFinite(zoom) && zoom > 0 ? zoom : Number.NaN;
    const sT = sig * Math.sqrt(days / 365);
    const half = Math.max(0.05, (2.6 * sT) / safeZoom);
    let yMin = safeSpot * Math.exp(-half);
    let yMax = safeSpot * Math.exp(half);
    const validHist = history.filter((p) => Number.isFinite(p) && p > 0);
    if (safeZoom <= 1 && validHist.length > 0) {
      yMin = Math.min(yMin, ...validHist) * 0.98;
      yMax = Math.max(yMax, ...validHist) * 1.02;
    }
    const pToY = (p: number) => B - ((p - yMin) / (yMax - yMin)) * (B - T);
    const yToP = (y: number) => yMin + ((B - y) / (B - T)) * (yMax - yMin);
    const dayToX = (d: number) =>
      d <= 0 ? L + ((d + HISTORY_DAYS) / HISTORY_DAYS) * (xToday - L) : xToday + (d / days) * (xExp - xToday);
    const xToDay = (x: number) =>
      x <= xToday ? ((x - L) / (xToday - L)) * HISTORY_DAYS - HISTORY_DAYS : ((x - xToday) / (xExp - xToday)) * days;
    return { W, H, L, T, B, xToday, xExp, xStrip, xAxis, yMin, yMax, pToY, yToP, dayToX, xToDay };
  }, [mkt, history, zoom]);
}

function niceStep(range: number, target = 6) {
  const raw = range / target;
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  return [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? 10 * mag;
}

const AMBER = '#F59E0B';
const zoneEase = { duration: 0.18, ease: 'easeOut' as const };

const AxisBadge: React.FC<{ x: number; y: number; text: string; tone: 'amber' | 'spot' }> = ({ x, y, text, tone }) => (
  <g transform={`translate(${x}, ${y})`} pointerEvents="none">
    <g className="max-sm:scale-[1.4]">
      <rect
        x="-58"
        y="-10"
        width="58"
        height="20"
        rx="5"
        fill={tone === 'amber' ? AMBER : '#0B0E14'}
        stroke={tone === 'amber' ? 'none' : 'rgba(255,255,255,0.28)'}
      />
      <text
        x="-29"
        y="4"
        textAnchor="middle"
        fill={tone === 'amber' ? '#0B0E14' : '#FFFFFF'}
        fontSize="11.5"
        fontWeight="800"
        className="font-mono-num"
      >
        {text}
      </text>
    </g>
  </g>
);

const GoalPin: React.FC<{ x: number; y: number }> = ({ x, y }) => (
  <g pointerEvents="none">
    {/* Marcador estático: antes era un motion.circle con repeat: Infinity (Pieza 49.1). */}
    <circle cx={x} cy={y} r="20" fill="none" stroke={AMBER} strokeWidth="1" strokeOpacity="0.22" />
    <circle cx={x} cy={y} r="13" fill={AMBER} fillOpacity="0.14" />
    <circle cx={x} cy={y} r="7" fill="#0B0E14" stroke={AMBER} strokeWidth="2.5" />
    <circle data-testid="planning-map-target" cx={x} cy={y} r="2.6" fill={AMBER} />
  </g>
);

export const VolatilityMapChart: React.FC<{
  mkt: Market;
  geo: MapGeometry;
  history: number[];
  goal: MapGoal;
  timing: MapTiming;
  targetDate: number;
  showPayoff: boolean;
  layers: MapLayers;
  ev: PlanningEvaluation | null;
  estimated: boolean;
  units: number;
  store: PointerStore;
  onGoal: (g: MapGoal) => void;
  onTargetDate: (d: number) => void;
}> = memo(
  ({ mkt, geo, history, goal, timing, targetDate, showPayoff, layers, ev, estimated, units, store, onGoal, onTargetDate }) => {
    const svgRef = useRef<SVGSVGElement>(null);
    const { L, T, B, xToday, xExp, xStrip, xAxis, yMin, yMax, pToY, dayToX } = geo;
    const historicalVol = mkt.snapshot?.historicalVol ?? NaN;
    const sigma = atmIv(mkt.days, mkt.snapshot);
    const marketReady =
      Number.isFinite(mkt.spot) &&
      mkt.spot > 0 &&
      Number.isFinite(mkt.days) &&
      mkt.days > 0 &&
      Number.isFinite(sigma) &&
      sigma > 0 &&
      Number.isFinite(mkt.rate) &&
      Number.isFinite(yMin) &&
      Number.isFinite(yMax) &&
      yMax > yMin;

    /* ------------------------------ Interacción ------------------------------ */
    const drag = useRef<null | {
      pointerId: number;
      kind: 'precio' | 'mueve' | 'new' | 'lo' | 'hi';
      anchor: number;
    }>(null);
    const frame = useRef(0);
    const latest = useRef<{ x: number; y: number } | null>(null);
    const moved = useRef(false);

    // Read the *current* matrix and containing block together. Ancestor scrolling,
    // opening a panel or browser zoom can translate the SVG without resizing it.
    const sample = (clientX: number, clientY: number) => {
      const svg = svgRef.current;
      const matrix = svg?.getScreenCTM();
      const bounds = svg?.parentElement?.getBoundingClientRect();
      const p = matrix && bounds && projectPlanningPointer(clientX, clientY, matrix, bounds);
      const values = p && planningPointerValues(
        geo.yToP(Math.max(T, Math.min(B, p.y))),
        geo.xToDay(Math.max(xToday, Math.min(xExp, p.x))),
        mkt.market, mkt.spot, mkt.days, goal.mode === 'precio' && timing === 'antes',
      );
      if (!p || !values) {
        store.set(null);
        return null;
      }
      const inside = p.x >= L && p.x <= xStrip && p.y >= T && p.y <= B;
      // Historical points have no forward horizon. Keep the crosshair but skip pricing.
      store.set(inside ? { ...p, price: values.price, elapsed: p.x < xToday ? 0 : values.elapsed } : null);
      return { ...p, ...values };
    };

    const apply = ({ price, elapsed, step }: NonNullable<ReturnType<typeof sample>>, final = false) => {
      const d = drag.current;
      if (!d) return;
      if (d.kind === 'precio') {
        if (final || goal.price !== price) onGoal({ ...goal, price });
        if (timing === 'antes' && (final || targetDate !== elapsed)) onTargetDate(elapsed);
      } else if (d.kind === 'mueve') {
        const move = Math.max(step, Math.abs(price - mkt.spot));
        if (final || goal.move !== move) onGoal({ ...goal, move });
      } else {
        const lo = d.kind === 'lo' ? Math.min(price, d.anchor - step) : d.kind === 'hi' ? d.anchor : Math.min(d.anchor, price);
        const hi = d.kind === 'hi' ? Math.max(price, d.anchor + step) : d.kind === 'lo' ? d.anchor : Math.max(d.anchor, price);
        if (final || goal.range?.[0] !== lo || goal.range[1] !== hi) onGoal({ ...goal, range: [lo, hi] });
      }
    };

    // Coalesce moves before measuring. A resize alone must never move the goal.
    const flush = useRef<() => void>(() => {});
    useLayoutEffect(() => {
      flush.current = () => {
        const client = latest.current;
        const point = client && sample(client.x, client.y);
        if (point && moved.current) apply(point);
        moved.current = false;
      };
    });
    const schedule = useCallback(() => {
      if (!latest.current || frame.current) return;
      frame.current = requestAnimationFrame(() => {
        frame.current = 0;
        flush.current();
      });
    }, []);
    const cancelFrame = useCallback(() => {
      cancelAnimationFrame(frame.current);
      frame.current = 0;
      moved.current = false;
    }, []);
    const clearPointer = useCallback(() => {
      cancelFrame();
      latest.current = null;
      drag.current = null;
      store.set(null);
    }, [cancelFrame, store]);

    useLayoutEffect(() => {
      const svg = svgRef.current;
      if (!svg) return;
      const observer = new ResizeObserver(schedule);
      observer.observe(svg);
      window.addEventListener('scroll', schedule, { passive: true, capture: true });
      window.addEventListener('resize', schedule, { passive: true });
      return () => {
        observer.disconnect();
        window.removeEventListener('scroll', schedule, true);
        window.removeEventListener('resize', schedule);
        clearPointer();
      };
    }, [marketReady, clearPointer, schedule]);
    useLayoutEffect(schedule, [schedule, geo, goal.mode, timing]);

    const onPointerDown = (e: React.PointerEvent<SVGSVGElement>) => {
      if (e.button !== 0 || drag.current) return;
      cancelFrame();
      latest.current = { x: e.clientX, y: e.clientY };
      const p = sample(e.clientX, e.clientY);
      if (!p || p.x < xToday || p.x > xStrip || p.y < T || p.y > B) return;
      const { pointerId } = e;
      e.currentTarget.setPointerCapture(pointerId);
      const range = goal.range;
      if (goal.mode !== 'rango') {
        drag.current = { pointerId, kind: goal.mode, anchor: p.price };
      } else if (range && range[1] > range[0] && Math.abs(pToY(range[0]) - p.y) < 12) {
        drag.current = { pointerId, kind: 'lo', anchor: range[1] };
      } else if (range && range[1] > range[0] && Math.abs(pToY(range[1]) - p.y) < 12) {
        drag.current = { pointerId, kind: 'hi', anchor: range[0] };
      } else {
        // A one-tap range is itself the pending anchor, scoped to this scenario.
        const anchor = range && range[0] === range[1] ? range[0] : p.price;
        drag.current = { pointerId, kind: 'new', anchor };
      }
      apply(p);
    };

    const onPointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
      if (drag.current && drag.current.pointerId !== e.pointerId) return;
      latest.current = { x: e.clientX, y: e.clientY };
      moved.current = drag.current !== null;
      schedule();
    };

    const onPointerUp = (e: React.PointerEvent<SVGSVGElement>) => {
      if (drag.current?.pointerId !== e.pointerId) return;
      // Pointerup may arrive before the pending move frame, at a different position.
      cancelFrame();
      latest.current = { x: e.clientX, y: e.clientY };
      const p = sample(e.clientX, e.clientY);
      if (p) apply(p, true);
      drag.current = null;
      if (e.pointerType === 'touch') clearPointer();
    };

    /* ------------------------------ Derivados ------------------------------ */

    const ticks = useMemo(() => {
      if (!marketReady) return [];
      const st = niceStep(yMax - yMin);
      if (!Number.isFinite(st) || st <= 0) return [];
      const out: number[] = [];
      for (let v = Math.ceil(yMin / st) * st; v <= yMax && out.length < 32; v += st) out.push(v);
      return out;
    }, [marketReady, yMin, yMax]);

    const histPath = useMemo(() => {
      const valid = history.filter((p) => Number.isFinite(p) && p > 0).slice(-(HISTORY_DAYS + 1));
      if (valid.length < 2) return '';
      return valid
        .map((p, i) => `${dayToX(i - (valid.length - 1)).toFixed(1)},${pToY(p).toFixed(1)}`)
        .join(' ');
    }, [history, dayToX, pToY]);

    const cone = (k: number, sig: number) => {
      if (!marketReady || !Number.isFinite(sig) || sig <= 0) return '';
      const up: string[] = [];
      const dn: string[] = [];
      for (let i = 0; i <= Math.ceil(mkt.days); i++) {
        const d = Math.min(i, mkt.days);
        const s = sig * Math.sqrt(d / 365);
        up.push(`${dayToX(d).toFixed(1)},${pToY(mkt.spot * Math.exp(k * s)).toFixed(1)}`);
        dn.unshift(`${dayToX(d).toFixed(1)},${pToY(mkt.spot * Math.exp(-k * s)).toFixed(1)}`);
      }
      return [...up, ...dn].join(' ');
    };
    const coneLayers = useMemo(
      () => [3, 2.5, 2, 1.5, 1, 0.5].map((k) => ({ k, pts: cone(k, sigma) })),
      // eslint-disable-next-line react-hooks/exhaustive-deps
      [geo, sigma, mkt.spot, mkt.days, marketReady]
    );
    const histCone = useMemo(
      () => {
        if (!marketReady || !Number.isFinite(historicalVol) || historicalVol <= 0) {
          return { up: '', dn: '' };
        }
        const up: string[] = [];
        const dn: string[] = [];
        for (let i = 0; i <= Math.ceil(mkt.days); i++) {
        const d = Math.min(i, mkt.days);
          const s = historicalVol * Math.sqrt(d / 365);
          up.push(`${dayToX(d).toFixed(1)},${pToY(mkt.spot * Math.exp(s)).toFixed(1)}`);
          dn.push(`${dayToX(d).toFixed(1)},${pToY(mkt.spot * Math.exp(-s)).toFixed(1)}`);
        }
        return { up: up.join(' '), dn: dn.join(' ') };
      },
      // eslint-disable-next-line react-hooks/exhaustive-deps
      [geo, mkt.spot, mkt.days, marketReady, historicalVol]
    );

    // Campana de densidad log-normal al vencimiento, pegada al eje
    const bell = useMemo(() => {
      if (!marketReady) return { line: '', area: '' };
      const t = mkt.days / 365;
      const mu = Math.log(mkt.spot) + (mkt.rate - (mkt.dividendYield ?? NaN) - (sigma * sigma) / 2) * t;
      const sd = sigma * Math.sqrt(t);
      if (!Number.isFinite(sd) || sd <= 0) return { line: '', area: '' };
      const pts: { y: number; f: number }[] = [];
      for (let i = 0; i <= 90; i++) {
        const p = yMin + ((yMax - yMin) * i) / 90;
        if (!(p > 0)) continue;
        const z = (Math.log(p) - mu) / sd;
        const f = Math.exp((-z * z) / 2) / p;
        if (Number.isFinite(f)) pts.push({ y: pToY(p), f });
      }
      if (pts.length === 0) return { line: '', area: '' };
      const fmax = Math.max(...pts.map((q) => q.f));
      if (!(fmax > 0)) return { line: '', area: '' };
      const line = pts.map((q) => `${(xExp - (q.f / fmax) * 86).toFixed(1)},${q.y.toFixed(1)}`).join(' ');
      return { line, area: `${xExp},${B} ${line} ${xExp},${T}` };
    }, [marketReady, mkt.days, mkt.spot, mkt.rate, mkt.dividendYield, sigma, yMin, yMax, pToY, xExp, B, T]);

    const payoff = useMemo(() => {
      if (!ev) return null;
      const gain = ev.zones
        .map((z) => ({ lo: Math.max(z.lo, yMin), hi: Math.min(z.hi, yMax) }))
        .filter((z) => z.hi > z.lo);
      const loss: { lo: number; hi: number }[] = [];
      let cur = yMin;
      for (const z of gain) {
        if (z.lo > cur) loss.push({ lo: cur, hi: z.lo });
        cur = Math.max(cur, z.hi);
      }
      if (cur < yMax) loss.push({ lo: cur, hi: yMax });
      const biggest = (zs: { lo: number; hi: number }[]) =>
        [...zs].sort((a, b) => b.hi - b.lo - (a.hi - a.lo))[0];

      // At expiration a linear payoff can turn only at a strike. Never quote a
      // sampled grid point as an exact threshold or a pre-expiry estimate as a cap.
      let gainText = estimated ? 'Ganancia estimada' : 'Ganás sin techo';
      let peak: number | null = null;
      if (ev.maxGain != null && Number.isFinite(ev.maxGain)) {
        const base = money(ev.maxGain * units);
        gainText = estimated ? `Ganancia estimada · ${base}` : `Ganás hasta ${base}`;
        if (!estimated) {
          const strikes = mkt.strikes;
          const atPeak = (price: number) => Math.abs(ev.pnl(price) - Number(ev.maxGain)) <= 1e-7;
          const highs = strikes.filter(atPeak);
          const first = highs[0], last = highs[highs.length - 1];
          if (first !== undefined && last !== undefined) {
            const upper = strikes[strikes.length - 1];
            if (upper !== undefined && last === upper && atPeak(upper + mkt.step)) gainText += ` desde ${fk(first)}`;
            else if (atPeak(0)) gainText += ` hasta ${fk(last)}`;
            else if (first === last) {
              gainText += ` en ${fk(first)}`;
              if (first >= yMin && first <= yMax) peak = first;
            }
          }
        }
      }
      const paid = ev.commission - ev.cash;
      const lossText =
        estimated ? ev.maxLoss == null ? 'Pérdida sin cota estimada' : `Pérdida estimada · ${money(ev.maxLoss * units)}`
        : ev.maxLoss == null
          ? 'La pérdida no tiene techo'
          : ev.cash < 0 && Math.abs(ev.maxLoss - paid) < paid * 0.02
          ? `Perdés los ${money(ev.maxLoss * units)} que pagaste`
          : `Perdés hasta ${money(ev.maxLoss * units)}`;
      return {
        gain,
        loss,
        gz: biggest(gain),
        lz: biggest(loss),
        gainText,
        lossText,
        peak,
        bes: ev.breakevens.filter((b) => b > yMin && b < yMax),
      };
    }, [ev, units, yMin, yMax, estimated, mkt]);

    const showZones = showPayoff && payoff != null;

    // Badges del eje: se separan si se pisan y ocultan los niveles que quedarían tapados
    const badges = useMemo(() => {
      if (!marketReady) return [];
      const list: { y: number; text: string; tone: 'amber' | 'spot' }[] = [
        { y: pToY(mkt.spot), text: fk(mkt.spot), tone: 'spot' },
      ];
      if (goal.mode === 'precio' && goal.price != null) list.push({ y: pToY(goal.price), text: fk(goal.price), tone: 'amber' });
      if (goal.mode === 'mueve' && goal.move != null) {
        list.push({ y: pToY(mkt.spot + goal.move), text: fk(mkt.spot + goal.move), tone: 'amber' });
        list.push({ y: pToY(mkt.spot - goal.move), text: fk(mkt.spot - goal.move), tone: 'amber' });
      }
      if (goal.mode === 'rango' && goal.range) {
        list.push({ y: pToY(goal.range[1]), text: fk(goal.range[1]), tone: 'amber' });
        if (goal.range[1] > goal.range[0]) list.push({ y: pToY(goal.range[0]), text: fk(goal.range[0]), tone: 'amber' });
      }
      const sorted = [...list].sort((a, b) => a.y - b.y);
      for (let i = 1; i < sorted.length; i++) {
        const curr = sorted[i];
        const prev = sorted[i - 1];
        if (curr && prev && curr.y - prev.y < 30) sorted[i] = { ...curr, y: prev.y + 30 };
      }
      return sorted;
    }, [marketReady, goal, mkt.spot, pToY]);
    const tickHidden = (v: number) => badges.some((b) => Math.abs(b.y - pToY(v)) < 15);
    const spotY = pToY(mkt.spot);
    const pinX = goal.mode === 'precio' && timing === 'antes' ? dayToX(targetDate) : xExp;

    if (!marketReady) {
      return (
        <div className="h-[340px] flex items-center justify-center rounded-[12px] bg-[#0B0E14] border border-[#1E222D] text-[13px] text-[#9CA3AF]">
          Sincronizando cotizaciones reales de opciones para {mkt.ticker}...
        </div>
      );
    }

    return (
      <svg
        ref={svgRef}
        data-testid="planning-map-svg"
        viewBox={`0 0 ${geo.W} ${geo.H}`}
        className="w-full h-auto select-none touch-none"
        style={{ cursor: 'crosshair' }}
        onPointerEnter={onPointerMove}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={e => { if (drag.current?.pointerId === e.pointerId) clearPointer(); }}
        onLostPointerCapture={e => { if (drag.current?.pointerId === e.pointerId) clearPointer(); }}
        onPointerLeave={() => { if (!drag.current) clearPointer(); }}
      >
        <defs>
          <pattern id="vm-grid" width="14" height="14" patternUnits="userSpaceOnUse">
            <path d="M 14 0 L 0 0 0 14" fill="none" stroke="rgba(255,255,255,0.03)" strokeWidth="1" />
          </pattern>
          <pattern id="vm-stripes" width="8" height="8" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
            <line x1="0" y1="0" x2="0" y2="8" stroke="rgba(239,68,68,0.32)" strokeWidth="2" />
          </pattern>
          <clipPath id="vm-plot">
            <rect x={L} y={T} width={xStrip - L} height={B - T} />
          </clipPath>
          <clipPath id="vm-future">
            <rect x={xToday} y={T} width={xExp - xToday} height={B - T} />
          </clipPath>
          <clipPath id="vm-gainclip">
            {(payoff?.gain ?? []).map((z, i) => (
              <rect key={i} x={xToday} y={pToY(z.hi)} width={xExp - xToday} height={Math.max(0, pToY(z.lo) - pToY(z.hi))} />
            ))}
          </clipPath>
          <filter id="vm-shadow" x="-5%" y="-10%" width="110%" height="120%">
            <feDropShadow dx="0" dy="1.5" stdDeviation="2.5" floodColor="#000000" floodOpacity="0.7" />
          </filter>
        </defs>

        {/* Rejilla milimétrica + niveles */}
        <rect x={L} y={T} width={xStrip - L} height={B - T} fill="url(#vm-grid)" />
        {ticks.map((v) => (
          <g key={v}>
            <line x1={L} y1={pToY(v)} x2={xStrip} y2={pToY(v)} stroke="rgba(255,255,255,0.05)" />
            {!tickHidden(v) && (
              <text x={xAxis} y={pToY(v) + 4} textAnchor="end" fill="#9CA3AF" fontSize="11" className="font-mono-num max-sm:text-[18px]">
                {fk(v)}
              </text>
            )}
          </g>
        ))}

        <g clipPath="url(#vm-plot)">
          {/* Columna del vencimiento */}
          <rect x={xExp} y={T} width={xStrip - xExp} height={B - T} fill="rgba(255,255,255,0.035)" />

          {/* Cono de probabilidad (capas monocromáticas 4%–18%) */}
          {layers.cone &&
            coneLayers.map((c, i) => (
              <polygon key={c.k} points={c.pts} fill="#FFFFFF" fillOpacity={i === 0 ? 0.04 : 0.028} />
            ))}

          {/* Zonas de payoff */}
          {showZones && layers.gain &&
            payoff!.gain.map((z, i) => (
              <g key={`g-${i}`} clipPath="url(#vm-future)">
                <motion.rect
                  x={xToday}
                  width={xExp - xToday}
                  initial={{ opacity: 0, y: pToY(z.hi), height: Math.max(0, pToY(z.lo) - pToY(z.hi)) }}
                  animate={{ opacity: 1, y: pToY(z.hi), height: Math.max(0, pToY(z.lo) - pToY(z.hi)) }}
                  transition={zoneEase}
                  fill="#10B981"
                  fillOpacity="0.2"
                />
                <motion.line
                  x1={xToday}
                  x2={xExp}
                  initial={false}
                  animate={{ y1: pToY(z.hi), y2: pToY(z.hi) }}
                  transition={zoneEase}
                  stroke="#10B981"
                  strokeWidth="1.4"
                />
              </g>
            ))}
          {showZones && layers.loss &&
            payoff!.loss.map((z, i) => {
              const y = pToY(z.hi);
              const h = Math.max(0, pToY(z.lo) - y);
              return (
                <g key={`l-${i}`} clipPath="url(#vm-future)">
                  <motion.rect
                    x={xToday}
                    width={xExp - xToday}
                    initial={{ opacity: 0, y, height: h }}
                    animate={{ opacity: 1, y, height: h }}
                    transition={zoneEase}
                    fill="#EF4444"
                    fillOpacity="0.14"
                  />
                  <motion.rect
                    x={xToday}
                    width={xExp - xToday}
                    initial={{ opacity: 0, y, height: h }}
                    animate={{ opacity: 1, y, height: h }}
                    transition={zoneEase}
                    fill="url(#vm-stripes)"
                  />
                </g>
              );
            })}
          {showZones && layers.gain && payoff!.peak != null && (
            <line x1={xToday} y1={pToY(payoff!.peak)} x2={xExp} y2={pToY(payoff!.peak)} stroke="#34D399" strokeWidth="2.5" />
          )}

          {/* Cono según la historia */}
          {layers.hist && histCone.up !== '' && histCone.dn !== '' && (
            <g fill="none" stroke="rgba(255,255,255,0.55)" strokeDasharray="4 4" strokeWidth="1.1">
              <polyline points={histCone.up} />
              <polyline points={histCone.dn} />
            </g>
          )}

          {/* Campana de densidad al vencimiento */}
          {layers.cone && bell.line !== '' && (
            <g pointerEvents="none">
              <polygon points={bell.area} fill="#FFFFFF" fillOpacity="0.05" />
              {showZones && layers.gain && (
                <polygon points={bell.area} fill="#10B981" fillOpacity="0.55" clipPath="url(#vm-gainclip)" />
              )}
              <polyline points={bell.line} fill="none" stroke="rgba(255,255,255,0.75)" strokeDasharray="3 3" strokeWidth="1.2" />
            </g>
          )}

          {/* Empates */}
          {showZones &&
            payoff!.bes.map((b, i) => (
              <motion.line
                key={`be-${i}`}
                x1={xToday}
                x2={xExp}
                initial={false}
                animate={{ y1: pToY(b), y2: pToY(b) }}
                transition={zoneEase}
                stroke="rgba(255,255,255,0.7)"
                strokeWidth="1"
              />
            ))}

          {/* Spot e histórico */}
          <line x1={L} y1={spotY} x2={xToday} y2={spotY} stroke="rgba(255,255,255,0.32)" strokeDasharray="2 3" />
          {histPath !== '' && (
            <polyline
              points={histPath}
              fill="none"
              stroke="#FFFFFF"
              strokeWidth="1.5"
              strokeLinejoin="round"
              filter="url(#vm-shadow)"
            />
          )}

          {/* Trazas desde hoy hasta el objetivo */}
          {goal.mode === 'precio' && goal.price != null && (
            <line x1={xToday} y1={spotY} x2={pinX} y2={pToY(goal.price)} stroke={AMBER} strokeWidth="1.4" strokeDasharray="3 4" />
          )}
          {goal.mode === 'mueve' && goal.move != null &&
            [1, -1].map((s) => (
              <line
                key={s}
                x1={xToday}
                y1={spotY}
                x2={xExp}
                y2={pToY(mkt.spot + s * goal.move!)}
                stroke={AMBER}
                strokeWidth="1.4"
                strokeDasharray="3 4"
              />
            ))}
        </g>

        {/* Líneas de tiempo */}
        <line x1={xToday} y1={T} x2={xToday} y2={B} stroke="rgba(255,255,255,0.18)" />
        <line x1={xExp} y1={T - 6} x2={xExp} y2={B} stroke="#FFFFFF" strokeOpacity="0.85" strokeWidth="2" />
        {goal.mode === 'precio' && timing === 'antes' && goal.price != null && (
          <line x1={pinX} y1={T} x2={pinX} y2={B} stroke={AMBER} strokeOpacity="0.35" strokeDasharray="2 4" />
        )}

        {/* Textos de zonas (siguen el centro de cada área) y pills de empate */}
        {showZones && layers.gain && payoff!.gz && pToY(payoff!.gz.lo) - pToY(payoff!.gz.hi) > 16 && (
          <motion.text
            x={xToday + 12}
            initial={false}
            animate={{ y: (pToY(payoff!.gz.lo) + pToY(payoff!.gz.hi)) / 2 + 4 }}
            transition={zoneEase}
            fill="#34D399"
            fontSize="12.5"
            className="max-sm:text-[20px]"
            fontWeight="700"
            stroke="#0B0E14"
            strokeWidth="4"
            strokeLinejoin="round"
            paintOrder="stroke"
            pointerEvents="none"
          >
            {payoff!.gainText}
          </motion.text>
        )}
        {showZones && layers.loss && payoff!.lz && pToY(payoff!.lz.lo) - pToY(payoff!.lz.hi) > 16 && (
          <motion.text
            x={xToday + 12}
            initial={false}
            animate={{ y: (pToY(payoff!.lz.lo) + pToY(payoff!.lz.hi)) / 2 + 4 }}
            transition={zoneEase}
            fill="#FF6B78"
            fontSize="12.5"
            className="max-sm:text-[20px]"
            fontWeight="700"
            stroke="#0B0E14"
            strokeWidth="4"
            strokeLinejoin="round"
            paintOrder="stroke"
            pointerEvents="none"
          >
            {payoff!.lossText}
          </motion.text>
        )}
        {showZones &&
          payoff!.bes.map((b, i) => (
            <motion.g key={`bp-${i}`} initial={false} animate={{ y: pToY(b) - 10 }} transition={zoneEase} pointerEvents="none">
              <g transform={`translate(${xToday + 8}, 10)`}>
                <g className="max-sm:scale-[1.65]">
                  <rect y="-10" width="122" height="20" rx="10" fill="#0B0E14" stroke="rgba(245,158,11,0.7)" />
                  <text x="61" y="4" textAnchor="middle" fill={AMBER} fontSize="11" fontWeight="700" className="font-mono-num">
                    Empate ${fk(b)}
                  </text>
                </g>
              </g>
            </motion.g>
          ))}
        {showZones && layers.cone && ev && (
          <text x={xExp - 8} y={B - 8} textAnchor="end" fill="#FFFFFF" fontSize="11" className="max-sm:text-[19px]" fontWeight="700" pointerEvents="none">
            {pct(ev.pop, 1)} de ganar
          </text>
        )}

        {/* Marcadores del objetivo */}
        {goal.mode === 'precio' && goal.price != null && (
          <>
            <text x={pinX - 14} y={pToY(goal.price) - 14} textAnchor="end" fill="#FFFFFF" fontSize="11" className="max-sm:text-[19px]" fontWeight="700" pointerEvents="none">
              Tu objetivo{timing === 'antes' ? ` · ${dateAt(mkt, targetDate)}` : ''}
            </text>
            <GoalPin x={pinX} y={pToY(goal.price)} />
          </>
        )}
        {goal.mode === 'mueve' && goal.move != null && (
          <>
            <text x={xExp - 14} y={pToY(mkt.spot + goal.move) - 14} textAnchor="end" fill="#FFFFFF" fontSize="11" className="max-sm:text-[19px]" fontWeight="700" pointerEvents="none">
              Tu movida
            </text>
            <GoalPin x={xExp} y={pToY(mkt.spot + goal.move)} />
            <GoalPin x={xExp} y={pToY(mkt.spot - goal.move)} />
          </>
        )}
        {goal.mode === 'rango' && goal.range && (
          <g>
            {goal.range[1] > goal.range[0] && (
              <>
                <rect
                  x={xExp - 4}
                  y={pToY(goal.range[1])}
                  width="8"
                  height={Math.max(0, pToY(goal.range[0]) - pToY(goal.range[1]))}
                  rx="2"
                  fill={AMBER}
                  fillOpacity="0.85"
                />
                <rect x={xToday} y={pToY(goal.range[1])} width={xExp - xToday} height={Math.max(0, pToY(goal.range[0]) - pToY(goal.range[1]))} fill={AMBER} fillOpacity="0.05" pointerEvents="none" />
                <text x={xExp - 14} y={pToY(goal.range[1]) - 10} textAnchor="end" fill="#FFFFFF" fontSize="11" className="max-sm:text-[19px]" fontWeight="700" pointerEvents="none">
                  Tu rango
                </text>
              </>
            )}
            {[goal.range[0], goal.range[1]].map((v, i) => (
              <rect key={i} x={xExp - 11} y={pToY(v) - 3} width="22" height="6" rx="3" fill={AMBER} stroke="#0B0E14" strokeWidth="1" style={{ cursor: 'ns-resize' }} />
            ))}
          </g>
        )}

        {/* Badges del eje */}
        {badges.map((bd, i) => (
          <AxisBadge key={`${bd.tone}-${i}`} x={xAxis} y={bd.y} text={bd.text} tone={bd.tone} />
        ))}

        {/* Mira desacoplada */}
        <MapCrosshair store={store} geo={geo} />

        {/* Eje de tiempo */}
        <text x={xToday} y={B + 22} textAnchor="middle" fill="#9CA3AF" fontSize="11" className="max-sm:text-[19px]">
          hoy
        </text>
        <g transform={`translate(${xExp}, ${B + 20})`}>
          <g className="max-sm:scale-[1.65]">
            <rect x="-56" y="-11" width="112" height="22" rx="6" fill="#F3F4F6" />
            <text y="4" textAnchor="middle" fill="#0B0E14" fontSize="11.5" fontWeight="700">
              {mkt.expiryLabel} · {mkt.days < 1 ? (mkt.days * 24).toFixed(2) + ' h' : mkt.days + ' d'}
            </text>
          </g>
        </g>
      </svg>
    );
  }
);
VolatilityMapChart.displayName = 'VolatilityMapChart';
