import { Suspense, useMemo, useState, type ComponentType } from 'react';
import { ChevronRight } from 'lucide-react';
import { formatDteLabel } from '../../../../src/core/options/zeroDteFixes';
import { validateChainIntegrity } from '../../../../src/core/options/chainIntegrity';
import { fmtNum, fmtPct, type OptionExpiryGroup } from '../../data/marketData';
import { parseOptionsUnderlyingKey } from '../../data/optionsUnderlying';
import type { ArOptionsResponse } from '../../data/liveTypes';
import { ModuleLoadErrorBoundary } from '../common/ModuleLoadErrorBoundary';
import { ModuleViewFallback } from '../common/ModuleViewFallback';
import { buildEnrichedChainForExpiry, computeInlineMarkersForRows, formatSpanishExpiryDate,
  type ChainExpirySummary, type EnrichedChainRow } from './optionsDerived';
import { chainWindow, type ChainBand, type ChainMode } from './chainReading';
import type { VirtualizedOptionChainTableProps } from './VirtualizedOptionChainTable';
import './chain.css';

interface Props {
  instrument: string;
  currency: 'ARS' | 'USD';
  options: ArOptionsResponse | undefined;
  active: OptionExpiryGroup | null;
  expiries: readonly OptionExpiryGroup[];
  spot: number;
  rate: number;
  holdingsAvailable?: boolean;
  holdings: ReadonlyMap<string, number>;
  marketState: string;
  density: VirtualizedOptionChainTableProps['density'];
  loading: Readonly<Record<string, boolean>>;
  Table: ComponentType<VirtualizedOptionChainTableProps>;
  IntegrityBanner: ComponentType<{ context: string; medianStrike: number; spot: number; ratio: number }>;
  onSelectExpiry: (id: string) => void;
  onQuote: (expiry: string, item: EnrichedChainRow, type: 'Call' | 'Put', side: 'Compra' | 'Venta',
    price: number, ticker: string, trade: boolean) => void;
}

const modes = [
  ['completa', 'Completa'], ['griegas', 'Griegas'], ['valortiempo', 'Valor tiempo'], ['liquidez', 'Liquidez'],
] as const;
const bands = [[null, 'Todas'], [1, '±1σ'], [1.5, '±1,5σ'], [2, '±2σ']] as const;
const raw = (n: number) => Number.isFinite(n) ? n : '';
const percent = (n: number) => Number.isFinite(n) ? fmtNum(n, 1) + '%' : '—';

function ChainSummary({ data: s, currency }: { data: ChainExpirySummary; currency: string }) {
  return <div data-testid="chain-summary" className="oc-summary">
    <div className="oc-participation">
      <div className="oc-between">
        <span>Volumen{s.volumePartial && ' parcial'}</span>
        <span>{s.turnoverEstimated ? 'Prima estimada' : 'Monto'}{s.turnoverPartial && ' parcial'} · {currency}</span>
      </div>
      <div className="oc-ratio" aria-hidden="true">
        {Number.isFinite(s.callSharePct) && <><i style={{width: s.callSharePct + '%'}} /><i style={{width: s.putSharePct + '%'}} /></>}
      </div>
      {(['call','put'] as const).map(key => {
        const lots = key === 'call' ? s.callLots : s.putLots;
        const pct = key === 'call' ? s.callSharePct : s.putSharePct;
        const amount = key === 'call' ? s.callTurnoverArsM : s.putTurnoverArsM;
        return <div className="oc-side-totals" key={key}>
          <b className={'oc-' + key}>{key === 'call' ? 'Calls' : 'Puts'}</b>
          <span data-field={key + 'SharePct'} data-value={raw(pct)}>{percent(pct)}</span>
          <span data-field={key + 'Lots'} data-value={raw(lots)}>{fmtNum(lots,0)} lotes</span>
          <span title={fmtNum(amount * 1e6)}>{Number.isFinite(amount) ? fmtNum(amount, 2) + ' M' : '—'}</span>
        </div>;
      })}
    </div>
    <dl className="oc-figures">
      <div><dt>IV ATM</dt><dd data-field="atmIvPct" data-value={raw(s.atmIvPct)}>{percent(s.atmIvPct)}</dd>
        <small>Implícita</small></div>
      <div><dt>Movimiento 1σ</dt><dd data-field="oneSigmaMoveAbs" data-value={raw(s.oneSigmaMoveAbs)}>
        {Number.isFinite(s.oneSigmaMoveAbs) ? '±' + fmtNum(s.oneSigmaMoveAbs) : '—'}</dd>
        <small>{percent(s.oneSigmaMovePct)} del spot</small></div>
      <div><dt>Interés abierto</dt><dd data-field="totalOi" data-value={raw(s.totalOi)}>{fmtNum(s.totalOi,0)}</dd>
        <small>{s.oiPartial ? 'Contratos · parcial' : 'Contratos'}</small></div>
      <div><dt>Max pain</dt><dd data-field="maxPainStrike" data-value={raw(s.maxPainStrike)}>{fmtNum(s.maxPainStrike)}</dd>
        <small>{Number.isFinite(s.maxPainDistPct) ? fmtPct(s.maxPainDistPct, 1) + ' vs. spot' : '—'}</small></div>
    </dl>
  </div>;
}

type SliceProps = Props & { exp: OptionExpiryGroup; mode: ChainMode; band: ChainBand; ticket: boolean; disarm: () => void };

function ChainSlice({ exp, spot, options, rate, holdings, marketState, currency, band, mode, ticket, density,
  Table, IntegrityBanner, instrument, onQuote, disarm }: SliceProps) {
  const integrity = useMemo(() => validateChainIntegrity(exp.rows, spot), [exp, spot]);
  // Only an open expiry needs pricing. View switches never rerun the pricing model.
  const book = useMemo(() => integrity.reason === 'SCALE_MISMATCH' ? null : buildEnrichedChainForExpiry({
    exp, rawExpiry: options?.expiries.find(r => r.expiryCode === exp.id), liveOptions: options, spot,
    rateDec: rate, holdingsBySymbol: holdings, marketStateLabel: marketState,
  }), [integrity, options, exp, spot, rate, holdings, marketState]);
  const view = useMemo(() => {
    if (!book) return null;
    const band1SigmaAbs = book.summary.band1SigmaAbs;
    const window = chainWindow(book.rows, spot, band1SigmaAbs, band);
    const markers = computeInlineMarkersForRows({ rows: window.visible, spot, band1SigmaAbs,
      onlySigmaRange: band !== null && window.canFilter, sigmaMultiplier: band ?? 1 });
    return { ...window, ...markers };
  }, [book, spot, band]);
  if (!book || !view) return <IntegrityBanner context={'Cadena ' + instrument + ' ' + exp.id}
    medianStrike={integrity.medianStrike} spot={spot} ratio={integrity.ratio} />;
  return <>
    <ChainSummary data={book.summary} currency={currency} />
    <ModuleLoadErrorBoundary moduleId="opciones:cadena" resetKey={instrument + exp.id} variant="options-subview">
      <Suspense fallback={<ModuleViewFallback moduleId="opciones:cadena" variant="options-subview" />}>
        <Table filteredRows={view.visible} afterIndex={view.afterIndex} beforeFirst={view.beforeFirst}
          atm={view.nearest} band={band} canFilter={view.canFilter} colMode={mode} density={density}
          displaySpot={spot} effectiveRateDec={rate} daysToExpiry={exp.daysToExpiry}
          total={exp.rows.length} leader={book.summary.flowLeaderLabel} expiry={exp.expiryDate}
          currency={currency} ticket={ticket} instrument={instrument}
          onQuoteClick={(e, item, type, side, price, ticker) => {
            disarm();
            onQuote(exp.id, item, type, side, price, ticker, ticket && !e.shiftKey);
          }} />
      </Suspense>
    </ModuleLoadErrorBoundary>
  </>;
}

export function ChainWorkspace(props: Props) {
  const { active, expiries, onSelectExpiry, instrument, loading, options } = props;
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [mode, setMode] = useState<ChainMode>('completa');
  const [band, setBand] = useState<ChainBand>(null);
  const [ticket, setTicket] = useState(false);
  const lookup = parseOptionsUnderlyingKey(instrument).key;
  // A provider outage can leave hydrated expiries in the cache. Never expose their actions.
  if (!options || options.feedStatus === 'NO_DATA') {
    return <div className="oc-root"><h2>Cadena completa</h2>
      <p className="oc-card oc-blank" role="status">
        {instrument} · {options ? 'Sin datos de opciones. Podés elegir otro activo en los accesos rápidos.' : 'Esperando la cadena de opciones'}
      </p>
    </div>;
  }
  const ordered = active ? [active, ...expiries.filter(exp => exp.id !== active.id)] : expiries;
  const trading = mode === 'completa' || mode === 'liquidez';
  return <div className="oc-root" data-ticket={ticket}>
    <header className="oc-between oc-controls">
      <h2>Cadena completa</h2>
      {props.currency === 'USD' && <small>Tenencias Alpaca · {props.holdingsAvailable ? 'sincronizadas' : '—'}</small>}
      <div className="oc-switch" role="group" aria-label="Columnas de la cadena">
        {modes.map(([value, label]) => <button type="button" key={value} aria-pressed={mode === value}
          onClick={() => { setMode(value); setTicket(false); }}>{label}</button>)}
      </div>
      <div className="oc-switch" role="group" aria-label="Bases por distancia al spot">
        {bands.map(([value, label]) => <button type="button" key={label} aria-pressed={value === band}
          onClick={() => { setBand(value); setTicket(false); }}>{label}</button>)}
      </div>
      {trading && <div className="oc-switch oc-actions" role="group" aria-label="Acción al pulsar una punta">
        <button type="button" aria-pressed={!ticket} onClick={() => setTicket(false)}>Agregar pata</button>
        <button type="button" aria-pressed={ticket} onClick={() => setTicket(true)}>Operar próxima punta</button>
      </div>}
    </header>
    {ticket && <div role="status" className="oc-notice">La próxima punta abre el ticket simulado. Mayús + clic agrega una pata a Planificación.</div>}
    {!ordered.length && <p className="oc-blank" role="status">{instrument} · Sin vencimientos disponibles</p>}
    {ordered.map(exp => {
      const pending = exp.rows.length === 0 && !exp.loaded;
      const busy = !!loading[lookup + ':' + exp.id];
      const expanded = !pending && (open[exp.id] ?? exp.id === active?.id);
      return <section data-testid="chain-expiry" data-expiry={exp.id} className="oc-card" key={exp.id}>
        <button type="button" className="oc-toggle" data-testid="chain-toggle" aria-expanded={expanded}
          disabled={busy} onClick={() => {
            setTicket(false);
            if (!expanded && !exp.loaded) onSelectExpiry(exp.id);
            if (!pending) setOpen(prev => ({ ...prev, [exp.id]: !expanded }));
          }}>
          <ChevronRight aria-hidden="true" size={15} />
          <strong>{formatSpanishExpiryDate(exp.expiryDate, exp.label)} {exp.expiryDate?.slice(0, 4)}</strong>
          <span className="oc-days">{formatDteLabel(exp.daysToExpiry)}</span>
          <span className="oc-spacer" />
          {!expanded && !pending && <span>IV ATM {percent(exp.atmIV)}</span>}
          <span>{busy ? 'Cargando…' : pending ? 'Cargar cadena' : exp.rows.length + ' bases'}</span>
        </button>
        {expanded && (exp.rows.length > 0
          ? <ChainSlice {...props} exp={exp} band={band} mode={mode} ticket={ticket} disarm={() => setTicket(false)} />
          : <p className="oc-blank">Sin contratos para este vencimiento.</p>)}
      </section>;
    })}
  </div>;
}
