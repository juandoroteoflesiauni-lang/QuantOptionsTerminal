import { classifyForward, type EventContext } from '../../../../src/core/options/eventVol';
import React, { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { fmtNum } from '../../data/marketData';
import { computeForwardIvTermStructure } from '../../../../src/core/options/volSurface';
import { formatDteLabel } from '../../../../src/core/options/zeroDteFixes';
import {
  type VolAnalyticsExpirySuiteDto,
  type VolAnalyticsSuiteDto,
  type VolSuiteCompositeSmilePointDto,
  type VolSuiteMatrixRowDto,
  type VolSuiteSmilePointDto,
  buildSvgLinePath,
  fmtNullableNumber,
  fmtSignedNullable,
} from './optionsDerived';
import { smileScale, smileSeries, type SmileXAxisMode } from './volatilitySmileModel';
import './volatilitySmile.css';

export type { SmileXAxisMode } from './volatilitySmileModel';

const axisNames = { MONEYNESS: 'Moneyness %', STRIKE: 'Strike', DELTA: 'Delta Δ', TERM: 'Días al vencimiento' };
const regimes = { CONTANGO: 'Contango', BACKWARDATION: 'Backwardation', FLAT: 'Plana', NO_DATA: '—' };

type Point = { x: number; y: number | null };
type Sample = Point & (
  | { side: 'CALL' | 'PUT'; point: VolSuiteSmilePointDto }
  | { side: 'ATM'; point: VolSuiteMatrixRowDto }
);
type Prior = Point & { point: VolSuiteCompositeSmilePointDto };

function SmilePlot({ lines, axis, prior, spot, currency, current, choose }: {
  lines: readonly (readonly Sample[])[];
  axis: SmileXAxisMode | 'TERM';
  prior?: readonly Prior[];
  spot: number;
  currency: string;
  current?: string;
  choose: (id: string) => void;
}) {
  // Measure the plotting surface so the type and point hit areas stay readable at any zoom.
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(430);
  const [cursor, setCursor] = useState<string>();
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry && entry.contentRect.width > 0) setWidth(Math.round(entry.contentRect.width));
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  const isTerm = axis === 'TERM';
  const height = isTerm ? 182 : width < 500 ? 198 : 235;
  const bottom = height - 31;
  const points = useMemo(() => lines.flat().flatMap(p =>
    p.y === null ? [] : [{ ...p, y: p.y, id: p.side === 'ATM' ? p.point.expiryCode : p.side + p.point.strike }]),
  [lines]);
  const scales = useMemo(() => {
    const all = prior ? [...points, ...prior.filter(p => p.y !== null)] : points;
    const t = Math.max(2, Math.min(8, Math.floor((width - 82) / (axis === 'STRIKE' ? 95 : 72))));
    return {
      x: smileScale(all.map(p => p.x), 61, width - 22, t, axis === 'DELTA' ? .2 : isTerm ? 4 : 2),
      y: smileScale(all.map(p => p.y), bottom, 17, 4, 4),
    };
  }, [axis, bottom, isTerm, points, prior, width]);
  const { x, y } = scales;
  const initial = isTerm ? points.find(p => p.id === current) :
    points.reduce<(typeof points)[number] | undefined>((best, p) => {
      if (p.side === 'ATM') return best;
      return !best || best.side === 'ATM' || Math.abs(p.point.moneynessPct) < Math.abs(best.point.moneynessPct)
        ? p : best;
    }, undefined);
  const active = points.find(p => p.id === cursor) ?? initial ?? points[0];
  const reference = axis === 'MONEYNESS' ? 0 : axis === 'STRIKE' ? spot : NaN;
  if (!active || !x || !y) {
    return <div ref={ref} className="vs-empty" role="status">{isTerm
      ? 'Sin IV ATM por vencimiento.'
      : axis === 'DELTA' ? 'No hay contratos con delta e IV para este vencimiento.'
        : 'Sin puntos de IV para este vencimiento.'}</div>;
  }

  return <div className="vs-plot" ref={ref}>
    <svg data-testid={isTerm ? 'smile-term' : 'smile-chart'} width="100%" height={height}
      aria-label={isTerm ? 'IV ATM por vencimiento' : 'IV por ' + axisNames[axis]}
      role="group" viewBox={`0 0 ${width} ${height}`}>
      {y.ticks.map(v => <g key={v}>
        <line className="vs-grid" x1={55} x2={width - 13} y1={y.map(v)} y2={y.map(v)} />
        <text x={49} y={y.map(v) + 3.5} textAnchor="end">{fmtNum(v, Math.max(1, y.digits))}%</text>
      </g>)}
      {x.ticks.map((v, i) => <text key={v} x={x.map(v)}
        y={height - 10} textAnchor={i === 0 ? 'start' : i === x.ticks.length - 1 ? 'end' : 'middle'}>
        {isTerm ? fmtNum(v, Number.isInteger(v) ? 0 : 1) + 'd'
          : axis === 'MONEYNESS' ? fmtSignedNullable(v, x.digits, '%')
          : axis === 'DELTA' ? fmtNum(v, Math.max(2, x.digits)) : currency + fmtNum(v, x.digits)}
      </text>)}
      {reference >= x.low && reference <= x.high &&
        <g className="vs-spot">
          <line x1={x.map(reference)} x2={x.map(reference)} y1={8} y2={bottom} />
          <text x={x.map(reference)} y={11} textAnchor="middle">Spot</text>
        </g>}
      {prior && prior.length > 0 && <g className="vs-prior">
        <path data-testid="smile-prior-path" d={buildSvgLinePath(prior, x.map, y.map)} />
        {prior.map(p => p.y === null ? null : <circle key={p.point.strike} cx={x.map(p.x)} cy={y.map(p.y)} r={2.5}>
          <title>OTM anterior · {currency}{fmtNum(p.point.strike, 2)} · {fmtNum(p.y, 2)}%</title>
        </circle>)}
      </g>}
      {lines.map(line => line[0] && <path key={line[0].side} data-tone={line[0].side}
        d={buildSvgLinePath(line, x.map, y.map)} />)}
      <line className="vs-guide" x1={x.map(active.x)} x2={x.map(active.x)} y1={y.map(active.y)} y2={bottom} />
      <g>
        {points.map((datum, i) => {
          const { point, side, id } = datum;
          const selected = id === active.id;
          const label = side === 'ATM' ? point.expiryLabel : side + ' ' + currency + fmtNum(point.strike, 2);
          const activate = () => {
            setCursor(id);
            if (side === 'ATM') choose(point.expiryCode);
          };
          return <g key={id} className="vs-point" transform={`translate(${x.map(datum.x)},${y.map(datum.y)})`}
            role="button" aria-label={label + ' · IV ' + fmtNum(datum.y, 2) + '%'}
            tabIndex={selected ? 0 : -1} aria-pressed={side === 'ATM' ? id === current : selected}
            data-smile-side={side} data-iv={datum.y} data-strike={side === 'ATM' ? undefined : point.strike}
            data-tone={side} data-expiry={side === 'ATM' ? id : undefined}
            onMouseEnter={() => setCursor(id)} onFocus={() => setCursor(id)} onClick={activate}
            onKeyDown={event => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                activate();
                return;
              }
              const target = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? i + 1
                : event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? i - 1
                : event.key === 'Home' ? 0 : event.key === 'End' ? points.length - 1 : null;
              if (target === null) return;
              event.preventDefault();
              const next = event.currentTarget.parentElement?.children[target];
              if (next instanceof SVGElement) next.focus();
            }}>
            <circle r={10} fill="transparent" />
            {selected && <circle className="vs-ring" r={8} />}
            {side === 'PUT' ? <rect className="vs-node" x={-3.8} y={-3.8} width={7.6} height={7.6} transform="rotate(45)" />
              : <circle className="vs-node" r={selected || id === current ? 5 : 3.8} />}
          </g>;
        })}
      </g>
    </svg>
    {active.side === 'ATM'
      ? <div className="vs-data vs-day">
          <b>{active.point.expiryLabel}</b>
          <span>{formatDteLabel(active.x)}</span>
          <b>{fmtNum(active.y, 2)}%</b>
        </div>
      : <div className="vs-data" data-testid="smile-detail">
          <b data-tone={active.side}>{active.side} {currency}{fmtNum(active.point.strike, 2)}</b>
          <span>IV <b>{fmtNum(active.y, 2)}%</b></span>
          <span>vs. spot <b>{fmtSignedNullable(active.point.moneynessPct, 2, '%')}</b></span>
          <span>Δ <b>{fmtNullableNumber(active.point.delta, 3)}</b></span>
          <span>Bid / Ask <b>{fmtNullableNumber(active.point.bid)} / {fmtNullableNumber(active.point.ask)}</b></span>
          <span>Vol. <b>{fmtNullableNumber(active.point.volume, 0)}</b></span>
          <span>OI <b>{fmtNullableNumber(active.point.openInterest, 0)}</b></span>
        </div>}
  </div>;
}

export const Tab2SonrisaMatriz: React.FC<{
  readonly suite: VolAnalyticsSuiteDto;
  readonly expirySuite: VolAnalyticsExpirySuiteDto | null;
  readonly spot: number;
  readonly currencyPrefix: string;
  readonly onlyOtm: boolean;
  readonly onToggleOnlyOtm: (next: boolean) => void;
  readonly xAxisMode: SmileXAxisMode;
  readonly onChangeXAxisMode: (next: SmileXAxisMode) => void;
  readonly showPriorSmile: boolean;
  readonly onTogglePriorSmile: (next: boolean) => void;
  readonly eventContext?: EventContext | undefined;
  readonly onSelectExpiry: (expiryId: string) => void;
}> = ({
  suite,
  expirySuite,
  spot,
  currencyPrefix,
  onlyOtm,
  onToggleOnlyOtm,
  xAxisMode,
  onChangeXAxisMode,
  showPriorSmile,
  onTogglePriorSmile,
  onSelectExpiry, eventContext,
}) => {
  const rawSmile = onlyOtm ? expirySuite?.smileOtmOnly : expirySuite?.smileAll;
  const smile = suite.status === 'OK' && rawSmile?.status === 'OK' ? rawSmile : null;
  const prior = smile ? expirySuite?.priorSmile : null;
  const source = onlyOtm ? suite.moneynessMatrixOtm : suite.moneynessMatrixAll;
  const matrix = suite.status === 'OK' && source?.status === 'OK' ? source : null;
  const scope = [suite.market, suite.underlying, expirySuite?.expiryCode, onlyOtm].join(':');
  const curves = useMemo(() => [
    smileSeries(smile?.putPoints ?? [], xAxisMode).map(p => ({ ...p, side: 'PUT' as const })),
    smileSeries(smile?.callPoints ?? [], xAxisMode).map(p => ({ ...p, side: 'CALL' as const })),
  ], [smile, xAxisMode]);
  const priorLine = useMemo(() => smileSeries(prior?.compositeOtmPoints ?? [], xAxisMode), [prior, xAxisMode]);
  const priorAvailable = prior && priorLine.some(p => p.y !== null);
  const terms = useMemo(() => {
    const rows = (matrix?.rows ?? []).filter(row => Number.isFinite(row.daysToExpiry) && row.daysToExpiry >= 0)
      .sort((a, b) => a.daysToExpiry - b.daysToExpiry);
    const line = rows.map(point => ({
      point, side: 'ATM' as const, x: point.daysToExpiry, y: Number.isFinite(point.atmIvPct) ? point.atmIvPct : null,
    }));
    const forward = computeForwardIvTermStructure(rows.flatMap(row =>
      row.atmIvPct !== null && row.atmIvPct > 0 && row.daysToExpiry > 0
        ? [{ expiryCode: row.expiryCode, dte: row.daysToExpiry, timeToExpiry: row.daysToExpiry / 365, atmIv: row.atmIvPct / 100 }]
        : []));
    return { lines: [line], forward: forward.map(s => classifyForward(s, eventContext)) };
  }, [matrix, eventContext]);
  return <div className="vs-root" data-testid="vol-smile">
    <div className="vs-layout">
      <section className="vs-card">
        <header className="vs-header">
          <h3>Sonrisa de IV</h3>
          <div className="vs-switch" role="group" aria-label="Eje horizontal de la sonrisa">
            {(['MONEYNESS', 'STRIKE', 'DELTA'] as const).map(axis =>
              <button key={axis} data-smile-axis={axis} type="button" aria-pressed={axis === xAxisMode}
                onClick={() => onChangeXAxisMode(axis)}>{axisNames[axis]}</button>)}
          </div>
        </header>
        <div className="vs-controls">
          <label><input type="checkbox" data-testid="smile-otm" checked={onlyOtm}
            onChange={event => onToggleOnlyOtm(event.target.checked)} /> Solo OTM</label>
          {onlyOtm && smile && smile.excludedItmCount > 0 && <span>{smile.excludedItmCount} ITM excluidas</span>}
          <label>
            <input type="checkbox" data-testid="smile-prior" disabled={!priorAvailable}
              checked={!!priorAvailable && showPriorSmile} onChange={event => onTogglePriorSmile(event.target.checked)} />
            Curva anterior
          </label>
          <span>{xAxisMode === 'DELTA' ? 'Sin delta histórica' : prior && priorAvailable
            ? prior.dateKey + ' · hace ' + prior.tradingDaysAgo + ' ruedas'
            : 'Sin curva de las últimas 5–10 ruedas'}</span>
        </div>
        {!onlyOtm && smile?.isShortDteSlice && <p className="vs-alert" role="status">
          Plazo corto ({expirySuite ? formatDteLabel(expirySuite.daysToExpiry) : '—'}). El bajo valor extrínseco y las puntas
          amplias de contratos ITM pueden distorsionar la curva.
        </p>}
        <div className="vs-legend">
          <div data-tone="PUT">
            <b>◆ Puts</b>
            <span>IV 25Δ <b>{fmtNullableNumber(smile?.iv25DeltaPutPct, 1, '%')}</b></span>
            <span>Ala <b>{fmtNullableNumber(smile?.putWingAvgIvPct, 1, '%')}</b></span>
          </div>
          <div>
            <span>RR 25Δ · Call − Put</span>
            <b>{fmtSignedNullable(smile?.riskReversal25DeltaPp, 1, ' pp')}</b>
          </div>
          <div data-tone="CALL">
            <b>● Calls</b>
            <span>IV 25Δ <b>{fmtNullableNumber(smile?.iv25DeltaCallPct, 1, '%')}</b></span>
            <span>Ala <b>{fmtNullableNumber(smile?.callWingAvgIvPct, 1, '%')}</b></span>
          </div>
        </div>
        <SmilePlot key={scope + xAxisMode} lines={curves} axis={xAxisMode} spot={spot} currency={currencyPrefix}
          choose={onSelectExpiry} prior={priorAvailable && showPriorSmile ? priorLine : undefined} />
      </section>

      <section className="vs-card">
        <header className="vs-header">
          <h3>Estructura temporal ATM</h3>
          <b className="vs-regime">{matrix ? regimes[matrix.termRegime] : '—'}</b>
        </header>
        <p className="vs-spread">IV larga − corta <b>{fmtSignedNullable(matrix?.termSpreadPp, 1, ' pp')}</b></p>
        <SmilePlot key={scope} lines={terms.lines} axis="TERM" spot={spot} currency={currencyPrefix}
          choose={onSelectExpiry} current={expirySuite?.expiryCode} />
        <h4>IV forward entre vencimientos</h4>
        {terms.forward.length > 0
          ? <ul className="vs-forward" data-testid="smile-forward">
            {terms.forward.map(segment =>
              <li key={segment.nearExpiryCode + '-' + segment.farExpiryCode}>
                <span>{segment.nearExpiryCode} → {segment.farExpiryCode}</span>
                {segment.calendarArbFlag ? <strong>Arbitraje de calendario · Δw &lt; 0</strong>
                  : <b>{segment.event.status === 'EVENT_INVERSION' && 'Inversión por evento · '}
                    {segment.event.events.length > 0 && <>Evento (RV20) {fmtNullableNumber(segment.event.impliedEventMovePct, 2, '%')} · </>}
                    {fmtNullableNumber(segment.forwardIv == null ? null : segment.forwardIv * 100, 1, '%')}</b>}
              </li>)}
          </ul>
          : <p className="vs-help">Se necesitan dos plazos positivos distintos con IV ATM.</p>}
      </section>
    </div>

    <section className="vs-card">
      <header className="vs-header">
        <h3>Matriz de IV por moneyness</h3>
        <span>Distancia de la base al spot · Seleccioná un vencimiento</span>
      </header>
      {matrix && matrix.rows.length > 0
        ? <div className="vs-scroll" tabIndex={0} role="region" aria-label="Vencimientos y distancias al spot">
          <table data-testid="smile-matrix" aria-label="IV normalizada por moneyness">
            <thead><tr>
              <th scope="col">Vencimiento</th>
              <th scope="col">Días</th>
              {matrix.offsetsPct.map(off => <th scope="col" key={off} data-atm={off === 0}>
                {off === 0 ? 'ATM 0%' : (off > 0 ? '+' : '') + String(off).replace('.', ',') + '%'}
              </th>)}
            </tr></thead>
            <tbody>{matrix.rows.map(row => {
              const selected = row.expiryCode === expirySuite?.expiryCode;
              const cells = new Map(row.cells.map(cell => [cell.offsetPct, cell.ivPct]));
              return <tr key={row.expiryCode} data-expiry={row.expiryCode} data-active={selected}
                onClick={() => onSelectExpiry(row.expiryCode)}>
                <th scope="row"><button type="button" aria-pressed={selected}>
                  {row.expiryLabel}
                </button></th>
                <td>{Number.isFinite(row.daysToExpiry) ? formatDteLabel(row.daysToExpiry) : '—'}</td>
                {matrix.offsetsPct.map(off => {
                  const iv = cells.get(off);
                  return <td key={off} data-atm={off === 0}
                    data-tone={Number.isFinite(iv) ? off === 0 ? 'ATM' : off < 0 ? 'PUT' : 'CALL' : undefined}>
                    {fmtNullableNumber(iv, 1, '%')}
                  </td>;
                })}
              </tr>;
            })}</tbody>
          </table>
        </div>
        : <p className="vs-help" role="status">Sin matriz para los vencimientos disponibles.</p>}
      {matrix && <p className="vs-help">Interpolación lineal dentro del rango observado. El guion indica falta de cobertura.</p>}
    </section>
  </div>;
};
