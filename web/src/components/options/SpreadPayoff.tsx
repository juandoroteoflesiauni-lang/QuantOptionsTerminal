import { useId } from 'react';
import { fmtNum } from '../../data/marketData';
import { spreadChart, type SpreadRow } from './spreadComparison';

export const curveColors = ['var(--sp-line)', 'var(--sp-second)', 'var(--sp-third)'];

export function SpreadPayoff({ rows, spot }: { rows: readonly SpreadRow[]; spot: number }) {
  const id = useId();
  const chart = spreadChart(rows, spot);
  const active = rows[0];
  if (!active || !chart) {
    return <p className="sp-empty">Sin curva de resultado. Se necesitan precio del activo, lote y primas de todas las patas.</p>;
  }
  const { xMin, xMax, yMin, yMax, series } = chart;
  const x = (price: number) => 82 + 452 * (price - xMin) / (xMax - xMin);
  const y = (pnl: number) => 205 - 159 * (pnl - yMin) / (yMax - yMin);
  const zero = y(0);
  const spotX = x(spot);
  const paths = series.map(({ points }) => points.map(point => x(point.price) + ',' + y(point.pnl)).join(' '));
  const area = '82,' + zero + ' ' + paths[0] + ' 534,' + zero;

  return (
    <svg viewBox="0 0 566 244" className="sp-chart" role="img" data-testid="spread-chart"
      data-active={active.id} aria-label={'Resultado al vencimiento por lote de ' + rows.map(r => r.label).join(', ')}>
      <defs>
        <clipPath id={id + '-gain'}><rect width="566" height={zero} /></clipPath>
        <clipPath id={id + '-loss'}><rect y={zero} width="566" height={244 - zero} /></clipPath>
      </defs>
      {[0, 1, 2, 3, 4].map(i => {
        const price = xMin + i * (xMax - xMin) / 4;
        const pnl = yMin + i * (yMax - yMin) / 4;
        return <g key={i}>
          <path d={`M82 ${y(pnl)}H534 M${x(price)} 35V211`} stroke="var(--qot-line)" strokeDasharray="2 4" />
          {Math.abs(y(pnl) - zero) > 15 && <text x={72} y={y(pnl) + 4} textAnchor="end">{fmtNum(pnl, yMax - yMin < 50 ? 2 : 0)}</text>}
          <text x={x(price)} y={232} textAnchor="middle">{fmtNum(price, xMax - xMin < 10 ? 2 : 0)}</text>
        </g>;
      })}
      <polygon points={area} fill="var(--sp-up)" opacity=".15" clipPath={`url(#${id}-gain)`} />
      <polygon points={area} fill="var(--sp-down)" opacity=".13" clipPath={`url(#${id}-loss)`} />
      <text x={72} y={zero + 4} textAnchor="end">0</text>
      <path d={'M82 ' + zero + 'H534'} stroke="var(--qot-muted)" strokeOpacity=".6" />
      <path d={'M' + spotX + ' 27V211'} stroke="var(--qot-muted)" strokeDasharray="4 4" />
      <text x={Math.max(80, Math.min(490, spotX))} y={18} textAnchor="middle">Spot {fmtNum(spot)}</text>
      {series.map(({ id: key }, i) => (
        <polyline key={key} points={paths[i]} data-structure={key} fill="none" stroke={curveColors[i]}
          strokeWidth={i ? 1.7 : 2.5} strokeDasharray={i === 1 ? '7 4' : i === 2 ? '2 4' : undefined}
          strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
      ))}
      {active.breakevens.filter(Number.isFinite).map(price =>
        <circle key={price} cx={x(price)} cy={zero} r={4.5} fill="var(--qot-bg)" stroke={curveColors[0]} strokeWidth="2">
          <title>Equilibrio {fmtNum(price)}</title>
        </circle>)}
    </svg>
  );
}
