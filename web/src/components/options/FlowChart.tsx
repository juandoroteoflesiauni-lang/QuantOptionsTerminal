import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { fmtNum } from '../../data/marketData';
import { VirtualizedRows } from '../common/VirtualizedRows';
import type { FlowDistribution, FlowEntry, FlowStrike } from './flowDistribution';

type Metric = keyof FlowDistribution['max'];
interface Props {
  distribution: FlowDistribution;
  currency: string;
  expiryLabel: string;
  exposureScope: string;
  globalExposure: boolean;
  outsideCount: number;
  callWall: number;
  putWall: number;
  pin: number | null | undefined;
  charmPin: number | null | undefined;
  selected: FlowStrike | undefined;
  onSelect: (strike: number) => void;
}

const rowHeight = 34;
const markerHeight = 24;
const choices = [
  ['volume', 'Volumen'], ['oi', 'Interés abierto'], ['gex', 'GEX'], ['vex', 'VEX'], ['cex', 'CEX'],
] as const;
const measure = (entry: FlowEntry) => entry.kind === 'strike' ? rowHeight : markerHeight;
const raw = (value: number) => Number.isFinite(value) ? value : '';
const compact = new Intl.NumberFormat('es-AR', { notation: 'compact', maximumFractionDigits: 2 });
const strikeText = (v: number) => fmtNum(v, Number.isInteger(v) ? 0 : 2);
const barText = (v: number) => !Number.isFinite(v) ? '—' : Math.abs(v) >= 1e5 ? compact.format(v)
  : fmtNum(v, Number.isInteger(v) ? 0 : 2);

function Track({ value, max, side }: { value: number; max: number; side: string }) {
  const percent = max > 0 && Number.isFinite(value) ? Math.abs(value) / max * 100 : 0;
  return <span className={'flow-track ' + side} aria-hidden="true">
    <i style={{ width: percent + '%' }} />
  </span>;
}

export function FlowChart({ distribution, currency, expiryLabel, exposureScope, globalExposure,
  outsideCount, callWall, putWall,
  pin, charmPin, selected, onSelect }: Props) {
  const [metric, setMetric] = useState<Metric>('volume');
  // Attach the viewport first so VirtualizedRows applies its initial offset before we center.
  const [viewport, setViewport] = useState<HTMLDivElement | null>(null);
  const scroll = useMemo(() => ({ current: viewport }), [viewport]);
  const { entries, max } = distribution;
  const amounts = metric === 'volume' || metric === 'premium';
  const paired = amounts || metric === 'oi';
  const units = {
    volume: 'Lotes negociados', oi: 'Contratos abiertos', premium: 'Primas brutas estimadas · ' + currency,
    gex: 'Gamma neta · ' + currency + ' por 1% del spot',
    vex: 'Vanna neta · delta en ' + currency + ' por 1 pp de IV',
    cex: 'Charm neto · delta en ' + currency + ' por día',
  };
  const peak = metric === 'volume' ? distribution.peakVolumeStrike : metric === 'oi' ? distribution.peakOiStrike : NaN;
  const scope = paired ? expiryLabel : exposureScope;
  const centered = useRef(false);
  const center = useCallback((index: number) => {
    if (!viewport || index < 0) return;
    let top = 0;
    for (let i = 0; i < index; ++i) {
      const entry = entries[i];
      if (entry) top += measure(entry);
    }
    viewport.scrollTop = Math.max(0, top - (viewport.clientHeight - rowHeight) / 2);
  }, [entries, viewport]);
  useLayoutEffect(() => {
    if (centered.current || !viewport) return;
    const atm = entries.findIndex(e => e.kind === 'strike' && e.isAtm);
    if (atm < 0) return;
    center(atm);
    centered.current = true;
  }, [center, entries, viewport]);

  return <section className="flow-card flow-panel">
    <header className="flow-between">
      <h3>Distribución por base</h3>
      {amounts && <div className="flow-switch" role="group" aria-label="Unidad de volumen">
        <button type="button" aria-pressed={metric === 'volume'} onClick={() => setMetric('volume')}>Lotes</button>
        <button type="button" aria-pressed={metric === 'premium'} onClick={() => setMetric('premium')}>{currency}</button>
      </div>}
    </header>
    <div className="flow-tools" role="group" aria-label="Métrica por base">
      {choices.map(([id, label]) => <button key={id} type="button"
        aria-pressed={id === 'volume' ? amounts : metric === id}
        onClick={() => setMetric(id)}>{label}</button>)}
      <button type="button" className="flow-center" disabled={!entries.some(e => e.kind === 'spot')}
        onClick={() => {
          const i = entries.findIndex(e => e.kind === 'strike' && e.isAtm);
          const item = entries[i];
          if (item?.kind === 'strike') { center(i); onSelect(item.strike); }
        }}>Centrar spot</button>
    </div>
    <div className="flow-axis">
      <span className={paired ? 'flow-call' : 'flow-down'}>{paired ? 'Calls' : 'Negativa'}</span>
      <span>{units[metric]} · {scope}
        {!paired && globalExposure && <span data-testid="flow-scope"> · Bases del vencimiento elegido
          {outsideCount > 0 && ' (' + outsideCount + ' fuera del gráfico)'}</span>}
      </span>
      <span className={paired ? 'flow-put' : 'flow-up'}>{paired ? 'Puts' : 'Positiva'}</span>
    </div>
    <div data-testid="flow-chart" data-metric={metric} className="flow-chart perf-table-viewport"
      ref={setViewport} tabIndex={0} role="region" aria-label={units[metric]}>
      {entries.length ? viewport && <VirtualizedRows scrollRef={scroll} items={entries} overscan={10}
        getKey={e => e.kind === 'strike' ? String(e.strike) : e.kind} estimateSize={(_, item) => measure(item)}>
        {entry => {
          if (entry.kind !== 'strike') return (
            <div data-testid={'flow-' + entry.kind} className={'flow-marker flow-' + entry.kind}
              style={{ height: markerHeight }}>
              <span>{entry.kind === 'spot' ? 'Spot' : 'Zero Gamma'} {fmtNum(entry.price)}
                {entry.kind === 'flip' && globalExposure && ' · global'}</span>
            </div>
          );
          const k = entry.strike;
          const call = metric === 'volume' ? entry.callVolume : metric === 'oi' ? entry.callOi : entry.callPremium;
          const put = metric === 'volume' ? entry.putVolume : metric === 'oi' ? entry.putOi : entry.putPremium;
          const net = paired ? NaN : entry[metric];
          const flags = [
            k === callWall && 'CW', k === putWall && 'PW', k === pin && 'PIN',
            k === charmPin && 'CPIN', k === peak && 'Máx.',
          ].filter(Boolean).join(' ');
          const exact = paired ? 'Calls ' + fmtNum(call) + ' · Puts ' + fmtNum(put) : fmtNum(net);
          return (
            <button type="button" className="flow-bar" style={{ height: rowHeight }}
              aria-label={'Base ' + fmtNum(k) + ' · ' + units[metric] + ' · ' + exact + ' ' + flags}
              data-testid="flow-row" data-strike={k} data-call={paired ? raw(call) : ''}
              data-put={paired ? raw(put) : ''} data-net={raw(net)} data-atm={entry.isAtm}
              aria-pressed={k === selected?.strike} onClick={() => onSelect(k)} title={exact + ' · ' + scope}>
              <span className={paired ? 'flow-call' : 'flow-down'}>
                {paired ? barText(call) : net < 0 ? barText(net) : ''}
              </span>
              <Track max={max[metric]} side={paired ? 'flow-call' : 'flow-down'} value={paired ? call : net < 0 ? net : NaN} />
              <span className="flow-base">{strikeText(k)}{flags && <small>{flags}</small>}</span>
              <Track max={max[metric]} side={paired ? 'flow-put' : 'flow-up'} value={paired ? put : net > 0 ? net : NaN} />
              <span className={paired ? 'flow-put' : 'flow-up'}>
                {paired ? barText(put) : net < 0 ? '' : barText(net)}
              </span>
            </button>
          );
        }}
      </VirtualizedRows> : <p className="flow-empty">Sin bases disponibles para el activo y vencimiento elegidos.</p>}
    </div>
    <footer className="flow-between">
      <span>{entries.length > 0 && !Number.isFinite(max[metric]) ? 'Sin datos por base para esta métrica.'
        : metric === 'premium' ? 'Estimación con precio de referencia por contrato.'
        : Number.isFinite(peak) ? 'Máx. · mayor suma de calls y puts' : 'Escala común para ambos lados'}</span>
      <span>CW · Call Wall &nbsp; PW · Put Wall &nbsp; CPIN · Charm{globalExposure && ' (niveles globales)'}
        {Number.isFinite(pin) && '   PIN · Gamma y charm'}</span>
    </footer>
  </section>;
}
