import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { MouseEvent } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { Crosshair, X } from 'lucide-react';
import { normalizeOptionContractKey } from '../../../../src/core/atomicQuoteStore';
import type { AmericanIvStatus } from '../../../../src/core/options/ivContract';
import { setVisibleMarketSymbols, useAtomicOptionQuote } from '../../api/useMarketLiveStream';
import { fmtNum } from '../../data/marketData';
import { ImperativePriceCell } from '../ImperativePriceCell';
import { type EnrichedChainRow, type InlineAxisMarker, extrinsicValue } from './optionsDerived';
import { chainSideMeasures, percentOfSpot, type ChainBand, type ChainMode } from './chainReading';

type Type = 'Call' | 'Put';
type Entry =
  | { kind: 'marker'; key: string; marker: InlineAxisMarker }
  | { kind: 'row'; key: string; item: EnrichedChainRow };

export interface ExecSelectedLegBadge {
  readonly side: 'buy' | 'sell';
  readonly ratioQty: number;
}

export interface VirtualizedOptionChainTableProps {
  readonly filteredRows: readonly EnrichedChainRow[];
  readonly beforeFirst: readonly InlineAxisMarker[];
  readonly afterIndex: ReadonlyMap<number, readonly InlineAxisMarker[]>;
  readonly colMode: ChainMode;
  readonly density: 'densa' | 'normal' | 'comoda';
  readonly displaySpot: number;
  readonly daysToExpiry: number;
  readonly effectiveRateDec: number;
  readonly band: ChainBand;
  readonly canFilter: boolean;
  readonly atm: number;
  readonly leader: string;
  readonly total: number;
  readonly expiry: string;
  readonly instrument: string;
  readonly currency: string;
  readonly ticket: boolean;
  readonly execSelectedLegs?: Readonly<Record<string, ExecSelectedLegBadge>>;
  readonly onExecAdjustRatio?: (symbol: string, delta: -1 | 1) => void;
  readonly onExecNudgeStrike?: (symbol: string, direction: -1 | 1) => void;
  readonly onQuoteClick: (
    e: MouseEvent, item: EnrichedChainRow, type: Type, side: 'Compra' | 'Venta', price: number, ticker: string,
  ) => void;
}

type RowProps = Pick<VirtualizedOptionChainTableProps,
  'displaySpot' | 'daysToExpiry' | 'effectiveRateDec' | 'colMode' | 'ticket' | 'execSelectedLegs'> & {
    item: EnrichedChainRow;
    isAtm: boolean;
  };

const ivReason: Partial<Record<AmericanIvStatus, string>> = {
  BELOW_INTRINSIC: 'Prima por debajo de la cota americana',
  ABOVE_UPPER_BOUND: 'Prima por encima de la cota superior americana',
  UNIDENTIFIABLE_AMERICAN_IV: 'La prima no identifica una IV americana única',
  SOLVER_FAILURE: 'La inversión americana no convergió',
  INVALID_INPUT: 'Cotización o parámetros inválidos',
  STALE_INPUT: 'Cotización desactualizada',
};

// Label, full name, decimal places. Both the header and row use the same column list.
const fields = {
  Holdings: ['Ten.', 'Tenencia neta · lotes', 0],
  Last: ['Último', 'Última operación', 2],
  Mark: ['Marca', 'Precio de referencia', 2],
  Change: ['Var. %', 'Variación', 1],
  Bid: ['Compra', 'Precio comprador · bid', 2],
  BidSize: ['Cant.', 'Tamaño de compra', 0],
  Ask: ['Venta', 'Precio vendedor · ask', 2],
  AskSize: ['Cant.', 'Tamaño de venta', 0],
  Theo: ['Teórico', 'Precio teórico', 2],
  IV: ['IV %', 'Volatilidad implícita', 1],
  Delta: ['Delta', 'Delta', 2],
  Gamma: ['Gamma', 'Gamma', 5],
  Vega: ['Vega', 'Vega · por 1 pp de IV', 2],
  Theta: ['Theta / d', 'Theta diario', 2],
  Intrinsic: ['Intrínseco', 'Valor intrínseco', 2],
  TimeValue: ['Tiempo', 'Valor tiempo', 2],
  TimeValuePct: ['% spot', 'Tiempo / spot', 2],
  Rotation: ['Rotación', 'Rotación de OI', 1],
  OI: ['Int. abierto', 'Interés abierto', 0],
  Volume: ['Lotes hoy', 'Volumen · lotes', 0],
} as const;
type Field = keyof typeof fields;
const columns: Record<ChainMode, Record<Type, readonly Field[]>> = {
  completa: {
    Call: ['Holdings','Delta','IV','Theo','Last','Change','Bid','Ask'],
    Put: ['Bid','Ask','Change','Last','Theo','IV','Delta','Holdings'],
  },
  griegas: {
    Call: ['Gamma','Vega','Theta','IV','Delta'],
    Put: ['Delta','IV','Theta','Vega','Gamma'],
  },
  liquidez: {
    Call: ['Rotation','OI','Volume','Bid','Ask'],
    Put: ['Bid','Ask','Volume','OI','Rotation'],
  },
  valortiempo: {
    Call: ['Theo','Last','TimeValuePct','Intrinsic','TimeValue'],
    Put: ['TimeValue','Intrinsic','TimeValuePct','Last','Theo'],
  },
};
const groups: readonly [string, readonly Field[]][] = [
  ['Mercado', ['Bid','BidSize','Ask','AskSize','Last','Mark','Change','Holdings']],
  ['Actividad', ['Volume','OI','Rotation']],
  ['Sensibilidad', ['IV','Delta','Gamma','Theta','Vega']],
  ['Valoración', ['Theo','Intrinsic','TimeValue','TimeValuePct']],
];
const strikeLabel = (n: number) => fmtNum(n, Number.isInteger(n) ? 0 : 2);
function formatted(field: Field, n: number): string {
  if (!Number.isFinite(n)) return '—';
  const percent = field === 'IV' || field === 'Change' || field === 'Rotation' || field === 'TimeValuePct';
  const signed = field === 'Change' || field === 'Holdings' || field === 'Theta';
  return (signed && n > 0 ? '+' : '') + fmtNum(n, fields[field][2]) + (percent ? '%' : '');
}

function useSide({ item, displaySpot, daysToExpiry, effectiveRateDec }: RowProps, type: Type) {
  const { row } = item;
  const key = type === 'Call' ? 'call' : 'put';
  const present = item[`${key}Present`];
  const ticker = present ? row[`${key}Ticker`] : '';
  const live = useAtomicOptionQuote(ticker, 250);
  const symbol = normalizeOptionContractKey(ticker);
  const book = live?.quoteQuality === 'VALID_TWO_SIDED' ? live : null;
  const iv = row[`${key}IV`];
  const status = row[`${key}IvStatus`];
  const rawGamma = row[`${key}Gamma`];
  const estimate = present && !Number.isFinite(rawGamma) && status === undefined &&
    daysToExpiry >= 0 && Number.isFinite(daysToExpiry) && Number.isFinite(effectiveRateDec);
  const lots = row[`${key}VolumeLots`];
  const oi = row[`${key}OpenInterest`];
  const { intrinsic, rotation } = chainSideMeasures(type, displaySpot, row.strike, lots, oi);
  const bid = book ? book.bid ?? NaN : row[`${key}Bid`];
  const ask = book ? book.ask ?? NaN : row[`${key}Ask`];
  const timeValue = extrinsicValue(bid, ask, intrinsic);
  const values: Record<Field, number> = {
    Holdings: item[`${key}Holdings`],
    Bid: bid,
    Ask: ask,
    BidSize: book ? book.bidSize ?? NaN : item[`${key}BidSize`],
    AskSize: book ? book.askSize ?? NaN : item[`${key}AskSize`],
    Last: live?.last ?? item[`${key}TradeLast`],
    Mark: item[`${key}Mark`],
    Change: item[`${key}ChangePct`],
    Theo: item[`${key}TheoreticalPrice`],
    IV: iv,
    Delta: row[`${key}Delta`],
    Gamma: estimate ? item[`${key}ModelGamma`] : rawGamma,
    Theta: daysToExpiry === 0 ? item[`${key}ModelTheta`] : row[`${key}Theta`],
    Vega: row[`${key}Vega`],
    Intrinsic: intrinsic,
    TimeValue: timeValue,
    TimeValuePct: percentOfSpot(timeValue, displaySpot),
    Rotation: rotation,
    OI: oi >= 0 ? oi : NaN,
    Volume: lots >= 0 ? lots : NaN,
  };
  const reason = !Number.isFinite(iv) && status ? ivReason[status] : undefined;
  return { type, key, ticker, symbol, values, reason, present, estimate, strike: row.strike };
}
type Reading = ReturnType<typeof useSide>;

function Quote({ side, field, ticket }: { side: Reading; field: 'Bid' | 'Ask'; ticket: boolean }) {
  const { values, type, strike, symbol, ticker } = side;
  const button = useRef<HTMLButtonElement>(null);
  const isBid = field === 'Bid';
  const action = isBid ? 'Venta' : 'Compra';
  const id = strike + ':' + type + ':' + action;
  const px = values[field];
  const size = isBid ? values.BidSize : values.AskSize;
  const available = Number.isFinite(px) && px > 0;
  const label = (ticket ? 'Operar' : 'Agregar pata') + ' · ' + action + ' · ' + type + ' ' + ticker;
  // Keep the delegated action on the exact price painted by the live cell registry.
  const mutate = useCallback((next: number) => {
    const el = button.current;
    if (!el) return;
    el.disabled = !Number.isFinite(next) || next <= 0;
    if (el.disabled) {
      delete el.dataset['px'];
      delete el.dataset['quoteId'];
    } else {
      el.dataset['px'] = String(next);
      el.dataset['quoteId'] = id;
    }
  }, [id]);
  return <button type="button" ref={button} className="oc-quote" data-col={field}
    title={label} aria-label={label + ' · ' + formatted(field, px)} disabled={!available}
    data-quote-id={available ? id : undefined} data-px={available ? px : undefined}
    data-strike={strike} data-opt-type={type} data-side={action} data-ticker={ticker}>
    <ImperativePriceCell cellKey={'OPT:' + symbol + ':' + field.toUpperCase()} symbol={symbol}
      field={isBid ? 'bid' : 'ask'} pulseTier="table" value={available ? px : NaN} decimals={2}
      onMutate={mutate} />
    <small>{available && Number.isFinite(size) && size >= 0 ? '×' + fmtNum(size, 0) : '—'}</small>
  </button>;
}

function Half({ type, data }: { type: Type; data: RowProps }) {
  const side = useSide(data, type);
  const compactSym = side.symbol.startsWith('O:') ? side.symbol.slice(2) : side.symbol;
  const activeLeg = data.execSelectedLegs?.[compactSym] ?? data.execSelectedLegs?.[side.symbol];
  return <div className={'oc-half oc-' + side.key + (activeLeg !== undefined ? (activeLeg.side === 'buy' ? ' bg-emerald-950/35 ring-1 ring-emerald-500/45' : ' bg-rose-950/35 ring-1 ring-rose-500/45') : '')}>
    {activeLeg !== undefined && (
      <span className="inline-flex items-center gap-0.5 rounded px-1 font-mono-num text-[10px] font-bold tabular-nums">
        <span className={activeLeg.side === 'buy' ? 'text-emerald-300' : 'text-rose-300'}>
          {activeLeg.side === 'buy' ? '+' : '-'}{activeLeg.ratioQty}{type === 'Call' ? 'C' : 'P'}
        </span>
        <button type="button" data-exec-act="ratio-dec" data-exec-sym={compactSym}
          aria-label={'Reducir ratio ' + compactSym} className="rounded border border-white/15 px-1 text-[9px] hover:border-sky-400">-</button>
        <button type="button" data-exec-act="ratio-inc" data-exec-sym={compactSym}
          aria-label={'Aumentar ratio ' + compactSym} className="rounded border border-white/15 px-1 text-[9px] hover:border-sky-400">+</button>
        <button type="button" data-exec-act="nudge-down" data-exec-sym={compactSym}
          aria-label={'Correr strike abajo ' + compactSym} className="rounded border border-white/15 px-1 text-[9px] hover:border-sky-400">◀</button>
        <button type="button" data-exec-act="nudge-up" data-exec-sym={compactSym}
          aria-label={'Correr strike arriba ' + compactSym} className="rounded border border-white/15 px-1 text-[9px] hover:border-sky-400">▶</button>
      </span>
    )}
    {columns[data.colMode][type].map(field => {
      if (!side.present) return <span key={field} data-col={field} title="Sin contrato">—</span>;
      if (field === 'Bid' || field === 'Ask') return <Quote key={field} side={side} field={field} ticket={data.ticket} />;
      const value = side.values[field];
      const highlight = field === 'Holdings' || field === 'Change' || field === 'Theta';
      const cheap = field === 'Theo' && side.values.Ask > 0 && side.values.Ask < value * 0.98;
      return <span key={field} data-col={field}
        data-tone={cheap || (highlight && value > 0) ? 'up' : highlight && value < 0 ? 'down' : undefined}
        title={field === 'IV' && side.reason ? side.reason : side.ticker + ' · ' + fields[field][1] + ' ' + formatted(field, value)}>
        {field === 'Last' ? <ImperativePriceCell cellKey={'OPT:' + side.symbol + ':LAST:' + data.colMode}
          symbol={side.symbol} field="last" pulseTier="table" value={value} decimals={2} />
          : formatted(field, value)}
      </span>;
    })}
  </div>;
}

const ChainRow = memo(function ChainRow(props: RowProps) {
  const { row } = props.item;
  const distance = percentOfSpot(row.strike - props.displaySpot, props.displaySpot);
  return <div className="oc-grid oc-row" data-testid="chain-row" data-strike={row.strike} data-atm={props.isAtm}>
    <Half type="Call" data={props} />
    <button type="button" data-testid="chain-base" className="oc-base" data-open-strike={row.strike}
      aria-label={'Detalle de base ' + strikeLabel(row.strike) + (props.isAtm ? ' ATM' : '')} aria-haspopup="dialog">
      <b>{strikeLabel(row.strike)}</b>
      <small>{props.isAtm && 'ATM '}{Number.isFinite(distance)
        ? (distance > 0 ? '+' : '') + fmtNum(distance, 1) + '%' : '—'}</small>
    </button>
    <Half type="Put" data={props} />
  </div>;
});

function BaseDetail({ data, currency, expiry, instrument, close }: {
  data: RowProps; currency: string; expiry: string; instrument: string; close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const call = useSide(data, 'Call');
  const put = useSide(data, 'Put');
  useLayoutEffect(() => {
    const node = dialog.current;
    node?.showModal();
    return () => node?.close();
  }, []);
  const metric = (side: Reading, field: Field) => {
    const value = side.present ? side.values[field] : NaN;
    return <td data-field={side.key + field} data-value={Number.isFinite(value) ? value : ''}>
      {formatted(field, value)}
      {side.present && field === 'IV' && side.reason && <small>{side.reason}</small>}
      {field === 'Gamma' && side.estimate && Number.isFinite(value) && <small>Estimación BSM</small>}
    </td>;
  };
  return <dialog ref={dialog} data-testid="chain-detail" className="oc-detail" aria-labelledby="oc-detail-title"
    onClose={close}>
    <header className="oc-between">
      <div><h3 id="oc-detail-title">Base {strikeLabel(call.strike)}{data.isAtm && ' · ATM'}</h3>
        <small>{instrument} · {expiry} · {currency}</small></div>
      <button type="button" aria-label="Cerrar detalle" onClick={() => dialog.current?.close()}><X size={18} /></button>
    </header>
    <table>
      <thead><tr><th>Contrato</th><th className="oc-call">Call<small>{call.ticker || 'Sin contrato'}</small></th>
        <th className="oc-put">Put<small>{put.ticker || 'Sin contrato'}</small></th></tr></thead>
      {groups.map(([label, keys]) => <tbody key={label}>
        <tr><th className="oc-group" colSpan={3}>{label}</th></tr>
        {keys.map(key => <tr key={key}><th scope="row">{fields[key][1]}</th>
          {metric(call, key)}{metric(put, key)}</tr>)}
      </tbody>)}
    </table>
  </dialog>;
}

function Head({ mode, type }: { mode: ChainMode; type: Type }) {
  return <div className={'oc-half oc-' + type.toLowerCase()}>
    {columns[mode][type].map(field => <span key={field} data-col={field} title={fields[field][1]}>{fields[field][0]}</span>)}
  </div>;
}

const heights = { densa: 37, normal: 42, comoda: 48 };
const markerHeight = 23;
export const VirtualizedOptionChainTable = memo(function VirtualizedOptionChainTable({
  filteredRows, beforeFirst, afterIndex, colMode, density, displaySpot, daysToExpiry, effectiveRateDec,
  onQuoteClick, band, canFilter, atm, leader, total, expiry, instrument, currency, ticket,
  execSelectedLegs, onExecAdjustRatio, onExecNudgeStrike,
}: VirtualizedOptionChainTableProps) {
  const viewport = useRef<HTMLDivElement>(null);
  const head = useRef<HTMLDivElement>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const { entries, byStrike } = useMemo(() => {
    const list: Entry[] = [];
    const map = new Map<number, EnrichedChainRow>();
    const add = (marker: InlineAxisMarker) => list.push({ kind: 'marker', key: marker.id, marker });
    beforeFirst.forEach(add);
    filteredRows.forEach((item, i) => {
      const { row } = item;
      map.set(row.strike, item);
      list.push({ kind: 'row', key: [row.callTicker, row.putTicker, row.strike].join(':'), item });
      afterIndex.get(i)?.forEach(add);
    });
    return { entries: list, byStrike: map };
  }, [beforeFirst, afterIndex, filteredRows]);

  const height = heights[density];
  const virtual = useVirtualizer({
    count: entries.length,
    getScrollElement: () => viewport.current,
    estimateSize: i => entries[i]?.kind === 'marker' ? markerHeight : height,
    overscan: 6,
    getItemKey: i => entries[i]?.key ?? i,
  });
  const items = virtual.getVirtualItems();
  const consumer = 'option-chain:' + instrument + ':' + expiry;
  useEffect(() => {
    const visible: string[] = [];
    for (const { index } of items) {
      const entry = entries[index];
      if (entry?.kind !== 'row') continue;
      const { row, callPresent, putPresent } = entry.item;
      if (callPresent) visible.push(normalizeOptionContractKey(row.callTicker));
      if (putPresent) visible.push(normalizeOptionContractKey(row.putTicker));
    }
    setVisibleMarketSymbols(visible, consumer);
  }, [consumer, entries, items]);
  useEffect(() => () => setVisibleMarketSymbols([], consumer), [consumer]);

  const center = useCallback(() => {
    const node = viewport.current;
    if (!node || !Number.isFinite(atm)) return;
    const starts: number[] = [];
    let offset = 0;
    for (const entry of entries) {
      starts.push(offset);
      if (entry.kind === 'row' && entry.item.row.strike === atm) {
        const available = node.clientHeight - (head.current?.offsetHeight ?? 0);
        // Keep the first quote fully visible below the sticky column labels.
        const target = offset - (available - height) / 2;
        node.scrollTop = starts.reduce((best, top) => Math.abs(top - target) < Math.abs(best - target) ? top : best, 0);
        return;
      }
      offset += entry.kind === 'marker' ? markerHeight : height;
    }
  }, [atm, entries, height]);
  // Recenter on opening or a band change, never on each incoming quote.
  const centered = useRef<ChainBand | undefined>(undefined);
  useLayoutEffect(() => {
    if (!Number.isFinite(atm)) { centered.current = undefined; return; }
    if (centered.current === band) return;
    center();
    centered.current = band;
  }, [atm, band, center]);

  const activate = (e: MouseEvent<HTMLDivElement>) => {
    const cell = (e.target as HTMLElement).closest<HTMLButtonElement>('button');
    if (!cell || cell.disabled) return;
    const execAct = cell.dataset['execAct'];
    const execSym = cell.dataset['execSym'];
    if (execAct !== undefined && execSym !== undefined) {
      if (execAct === 'ratio-dec') onExecAdjustRatio?.(execSym, -1);
      else if (execAct === 'ratio-inc') onExecAdjustRatio?.(execSym, 1);
      else if (execAct === 'nudge-down') onExecNudgeStrike?.(execSym, -1);
      else if (execAct === 'nudge-up') onExecNudgeStrike?.(execSym, 1);
      return;
    }
    const base = cell.dataset['openStrike'];
    if (base !== undefined) { setSelected(Number(base)); return; }
    if (!cell.dataset['quoteId']) return;
    const { strike, px, optType, side, ticker } = cell.dataset;
    const item = byStrike.get(Number(strike));
    const price = Number(px);
    if (!item || !ticker || !Number.isFinite(price) || price <= 0 ||
      (side !== 'Compra' && side !== 'Venta') || (optType !== 'Call' && optType !== 'Put')) return;
    if (ticker !== (optType === 'Call' ? item.row.callTicker : item.row.putTicker)) return;
    onQuoteClick(e, item, optType, side, price, ticker);
  };
  const detail = selected === null ? undefined : byStrike.get(selected);
  const shared = { colMode, displaySpot, daysToExpiry, effectiveRateDec, ticket, execSelectedLegs };
  return <div className="oc-table" data-mode={colMode}>
    <div className="oc-context oc-between">
      <span>{leader}</span>
      <span>{filteredRows.length} de {total} bases · {currency}</span>
      <button type="button" data-testid="chain-center" disabled={!Number.isFinite(atm)} onClick={center}>
        <Crosshair size={14} aria-hidden="true" /> Centrar ATM
      </button>
    </div>
    {band !== null && !canFilter &&
      <p className="oc-notice" role="status">Sin banda calculable para esta fecha. Se muestran todas las bases.</p>}
    <div data-testid="chain-viewport" ref={viewport} className="oc-scroll perf-table-viewport"
      tabIndex={0} role="region" aria-label={'Cadena de opciones del ' + expiry}>
      <div ref={head} className="oc-sticky">
        <div className="oc-grid oc-title">
          <b className="oc-call">Calls</b><span>Base</span><b className="oc-put">Puts</b>
        </div>
        <div className="oc-grid oc-head">
          <Head mode={colMode} type="Call" /><span>vs. spot</span><Head mode={colMode} type="Put" />
        </div>
      </div>
      {!entries.length ? <p role="status" className="oc-blank">Sin bases en esta banda. Elegí Todas o ampliá el rango.</p> :
        <div onClick={activate} style={{ height: virtual.getTotalSize(), position: 'relative' }}>
          {items.map(v => {
            const entry = entries[v.index];
            if (!entry) return null;
            return <div key={v.key} className="perf-virtual-row oc-virtual"
              style={{ height: v.size, transform: 'translateY(' + v.start + 'px)' }}>
              {entry.kind === 'marker' ?
                <div className="oc-marker" data-testid={'chain-' + entry.marker.kind} title={entry.marker.tooltip}>
                  <span>{entry.marker.kind === 'spot' ? 'Spot' : entry.marker.label} {fmtNum(entry.marker.thresholdValue)}</span>
                </div>
                : <ChainRow {...shared} item={entry.item} isAtm={entry.item.row.strike === atm} />}
            </div>;
          })}
        </div>}
    </div>
    <footer className="oc-between">
      <span>Seleccioná una base para comparar todos los datos del call y el put.</span>
      {(colMode === 'completa' || colMode === 'liquidez') &&
        <span>Compra · vendés al bid &nbsp; / &nbsp; Venta · comprás al ask</span>}
    </footer>
    {detail && <BaseDetail data={{ ...shared, item: detail, isAtm: selected === atm }}
      instrument={instrument} expiry={expiry} currency={currency} close={() => setSelected(null)} />}
  </div>;
});
