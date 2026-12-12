import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { buildSvgLinePath, computeNumericExtent, fmtNullableNumber as num } from './optionsDerived';
import { nearestVolPoint } from './volatilityReading';

type Value = number | null;
interface Sample {
  readonly x: number;
  readonly label: string;
  readonly values: readonly Value[];
}
interface Line {
  readonly name: string;
  readonly color: 'call' | 'put' | 'mark';
  readonly dashed?: boolean;
}

interface Props {
  name: 'cone' | 'density' | 'history' | 'dual';
  title: string;
  rows: readonly Sample[];
  lines: readonly Line[];
  suffix?: string;
  spot?: number;
  reference?: number;
  note: string;
}

/** The pointer and the keyboard share a single observed sample, even for nonuniform strikes. */
export function VolatilityPlot({ name, title, rows, lines, suffix = '', spot, reference, note }: Props) {
  const root = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(540);
  const [selected, select] = useState<number>();
  const density = name === 'density';
  const cone = name === 'cone';
  const h = cone || density ? 220 : 246;
  const left = density ? 12 : 60;
  const right = width - 12;
  const bottom = h - 29;
  useLayoutEffect(() => {
    const el = root.current;
    if (!el) return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry && entry.contentRect.width > 0) setWidth(Math.max(260, Math.round(entry.contentRect.width)));
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const { xs, px, py, paths, ticks, bands, marks } = useMemo(() => {
    const xs = rows.map(r => r.x);
    const dx = computeNumericExtent(xs, 0.01);
    const dy = computeNumericExtent([...rows.flatMap(r => r.values), reference, density ? 0 : null], .1);
    const px = (x: number) => left + (x - dx.min) / (dx.max - dx.min) * (right - left);
    const py = (y: number) => bottom - (y - dy.min) / (dy.max - dy.min) * (bottom - 16);
    const paths = lines.map((_, j) => buildSvgLinePath(rows.map(r => ({ x: r.x, y: r.values[j] ?? null })), px, py));
    const ticks = Array.from({ length: 5 }, (_, i) => dy.min + i * (dy.max - dy.min) / 4);
    const bands = cone ? [0,1].map(j => [
      ...rows.map(r => px(r.x) + ',' + py(Number(r.values[j]))),
      ...[...rows].reverse().map(r => px(r.x) + ',' + py(Number(r.values[3 - j]))),
    ].join(' ')) : [];
    const count = Math.min(xs.length, Math.max(2, Math.floor((right - left) / (name === 'history' || cone ? 112 : 85))));
    // A strike grid is not uniformly spaced. Reserve both endpoints, then fit
    // interior labels in screen coordinates without dropping any chart samples.
    const marks: number[] = [];
    const last = rows.length - 1;
    const labelWidths = rows.map(row => (row.label.split(' · ')[0]?.length ?? 0) * 7);
    const endLeft = px(Number(xs[last])) - Number(labelWidths[last]) - 10;
    let limit = px(Number(xs[0])) + Number(labelWidths[0]) + 10;
    if (rows.length) marks.push(0);
    for (let i = 1; i < count - 1; i++) {
      const index = Math.round(last * i / (count - 1));
      const x = px(Number(xs[index]));
      const half = Number(labelWidths[index]) / 2;
      if (x - half < limit || x + half > endLeft) continue;
      marks.push(index);
      limit = x + half + 10;
    }
    if (last > 0) marks.push(last);
    return { xs, px, py, paths, ticks, bands, marks };
  }, [rows, lines, left, right, bottom, cone, density, name, reference]);

  const current = selected === undefined ? undefined : rows[selected];
  const digits = density ? 6 : 2;
  const readout = current && [current.label, ...lines.map((line,j) =>
    line.name + ' ' + num(current.values[j], digits, suffix))].join(' · ');
  const guideX = spot != null && Number.isFinite(spot) ? px(spot) : NaN;
  const missing = rows.length < 2 || !paths.some(path => path.includes('L'));
  return <div ref={root} className="vol-plot">
    {missing ? <div className="vol-blank">Sin observaciones suficientes para trazar {title.toLowerCase()}.</div> : <>
      <svg viewBox={'0 0 ' + width + ' ' + h} data-vol-chart={name}
        data-lower={cone ? rows[rows.length - 1]?.values[1] : undefined} data-upper={cone ? rows[rows.length - 1]?.values[2] : undefined} tabIndex={0} role="slider"
        aria-label={title} aria-valuemin={1} aria-valuemax={rows.length} aria-valuenow={(current ? Number(selected) : 0) + 1}
        aria-valuetext={readout ?? note}
        onFocus={() => select(i => i ?? 0)} onBlur={() => select(undefined)}
        onKeyDown={e => {
          if (e.key === 'Escape') { select(undefined); return; }
          if (!['Home','End','ArrowDown','ArrowUp','ArrowLeft','ArrowRight'].includes(e.key)) return;
          e.preventDefault();
          const step = ['ArrowLeft','ArrowDown'].includes(e.key) ? -1 : 1;
          select(i => e.key === 'Home' ? 0 : e.key === 'End' ? rows.length - 1 : Math.min(rows.length - 1, Math.max(0, (i ?? 0) + step)));
        }}
        onPointerLeave={e => { if (e.pointerType === 'mouse' && document.activeElement !== e.currentTarget) select(undefined); }}
        onPointerMove={track} onPointerDown={track}>
        {ticks.map((tick,i) => <g key={i}>
          <line x1={left} x2={right} y1={py(tick)} y2={py(tick)} stroke="var(--qot-line)" strokeDasharray="3 4"/>
          {!density && <text x={left - 7} y={py(tick) + 3} textAnchor="end">{num(tick, Math.abs(tick) >= 1000 ? 0 : 1, suffix)}</text>}
        </g>)}
        {bands.map((points,i) => <polygon key={i} points={points} fill={i ? 'var(--vol-call)' : 'var(--vol-put)'} fillOpacity={i ? .17 : .08} />)}
        {paths.map((path,j) => <path key={j} d={path} fill="none" stroke={'var(--vol-' + lines[j]?.color + ')'}
          strokeWidth={lines[j]?.dashed ? 1.6 : 2.1} strokeDasharray={lines[j]?.dashed ? '5 4' : undefined} />)}
        {reference != null && Number.isFinite(reference) &&
          <line x1={left} x2={right} y1={py(reference)} y2={py(reference)} stroke="var(--vol-mark)" strokeDasharray="5 4" />}
        {guideX >= left && guideX <= right && <line x1={guideX} x2={guideX} y1={14} y2={bottom} stroke="var(--vol-mark)" strokeDasharray="5 4" />}
        {marks.map((idx,i) => {
          const point = rows[idx];
          if (!point) return null;
          const end = i === marks.length - 1;
          return <text key={i} x={px(point.x)} y={h - 7} textAnchor={i === 0 ? 'start' : end ? 'end' : 'middle'}>
            {point.label.split(' · ')[0]}
          </text>;
        })}
        {name === 'dual' && rows.map(r => <g key={r.x}>{dots(r, 3)}</g>)}
        {current && <g>
          <line x1={px(current.x)} x2={px(current.x)} y1={12} y2={bottom} stroke="var(--qot-muted)" strokeDasharray="3 3" />
          {dots(current, 4)}
        </g>}
      </svg>
      <p className="vol-note">{readout ?? note}</p>
    </>}
  </div>;

  function track(e: React.PointerEvent<SVGSVGElement>) {
    const matrix = e.currentTarget.getScreenCTM();
    if (!matrix) return;
    const mouse = new DOMPoint(e.clientX, e.clientY).matrixTransform(matrix.inverse());
    const start = xs[0];
    const end = xs[xs.length - 1];
    if (start == null || end == null || end <= start) return;
    select(nearestVolPoint(xs, start + (end - start) * (mouse.x - px(start)) / (px(end) - px(start))));
  }

  function dots(point: Sample, radius: number) {
    return point.values.map((value, i) => value != null && Number.isFinite(value) &&
      <circle key={i} cx={px(point.x)} cy={py(value)} r={radius} stroke="var(--qot-panel)"
        fill={'var(--vol-' + lines[i]?.color + ')'} />);
  }
}
