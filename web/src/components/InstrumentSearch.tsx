import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, ArrowUpRight, ChartCandlestick, Clock3, Command, CornerDownLeft, Search, Star, X } from 'lucide-react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { useLiveOptionsUniverse, useLiveOverview, useLiveStockDetail, useLiveUsSnapshot } from '../data/liveRuntimeBridge';
import { formatExtendedSessionBadge, useAtomicMarketQuote } from '../api/useMarketLiveStream';
import { useInstrumentLookup } from '../api/useInstrumentLookup';
import { fmtNum, US_MARKET_DATA, US_PANEL_ANALYTICS, AR_STOCKS, AR_GENERAL_PANEL_STOCKS } from '../data/marketData';
import { buildInstrumentCatalog, searchInstruments, type Instrument, type RemoteInstrument } from '../presentation/instrumentCatalog';
import { instrumentIdentity, type Library } from '../presentation/instrumentLibrary';
import { CompanyLogo } from './common/CompanyLogo';
import './instrumentSearch.css';

const groups = [
  ['all', 'Todos'], ['favorites', 'Favoritos'], ['recent', 'Recientes'],
  ['ar', 'Argentina'], ['us', 'EE. UU.'], ['etf', 'ETF'], ['cedear', 'CEDEARs'],
  ['lider', 'Panel Líder'], ['general', 'Panel General'],
] as const;
type Group = typeof groups[number][0];
const actions = [
  ['inicio', 'Inicio'], ['acciones', 'Detalle de acción'], ['opciones', 'Opciones'],
  ['monitoreo', 'Monitoreo'], ['macro', 'Macro'], ['eeuu', 'Mercado EE. UU.'],
  ['bonos', 'Bonos'], ['futuros', 'Futuros'], ['relaciones', 'Relaciones'],
  ['ggal-specialist', 'GGAL Specialist'], ['alertas', 'Alertas'],
  ['theme', 'Alternar tema claro u oscuro'], ['ticket', 'Abrir ticket de orden simulada'],
] as const;
const lookupLabels = {
  IDLE: '', SEARCHING: 'Consultando proveedores…', OK: 'Consulta completada',
  PARTIAL: 'Cobertura parcial', UNAVAILABLE: 'Solo catálogo local', LIMIT: 'Límite de consultas · cobertura parcial',
};
const ROW_HEIGHT = 60;
const initialKeys = ['AR:GGAL', 'US:GGAL', 'US:SPY', 'US:QQQ', 'US:NVDA', 'US:AAPL', 'AR:YPFD', 'AR:PAMP'];

type Props = {
  library: Library;
  chartClose: { key: string; value: number } | null;
  storageUnavailable: boolean;
  selectedKey: string;
  onClose: () => void;
  onStar: (key: string, info: RemoteInstrument) => void;
  onSelectStock: (key: string, info: RemoteInstrument) => void;
  onUnderlying?: (key: string, info: RemoteInstrument) => void;
  onNavigate: (page: string) => void;
  onOpenNewOrder: () => void;
  onToggleTheme: () => void;
};

// Only mounted rows subscribe to the quote for their own venue.
const Quote = memo(function Quote({ item, chartClose }: { item: Instrument; chartClose: number | undefined }) {
  const quote = useAtomicMarketQuote(item.market, item.symbol);
  const us = item.market === 'US' ? US_MARKET_DATA.find(row => row.ticker === item.symbol) : undefined;
  const ar = item.market === 'AR' && item.category !== 'cedear'
    ? AR_STOCKS.find(row => row.ticker === item.symbol) ?? AR_GENERAL_PANEL_STOCKS.find(row => row.ticker === item.symbol)
    : undefined;
  // Read existing per-symbol snapshots only. Scrolling must never initiate a price request.
  const local = useLiveStockDetail(item.market === 'AR' ? item.symbol : null);
  const snapshot = useLiveUsSnapshot(item.market === 'US' ? item.symbol : null);
  const snap = snapshot?.marketContext?.unifiedQuotes?.find(q => q.ticker.toUpperCase() === item.symbol);
  const extended = item.market === 'US' ? formatExtendedSessionBadge(quote?.sessionPhase ?? snap?.sessionPhase ?? null) : null;
  const extendedPrice = extended ? quote?.extendedPrice ?? snap?.extendedPrice : undefined;
  const price = extendedPrice ?? quote?.price ?? (item.market === 'AR'
    ? (Number.isFinite(item.price) ? item.price : local?.stock?.last ?? ar?.last)
    : snap?.price ?? snapshot?.envelope?.snapshot?.metrics?.spot ?? snapshot?.envelope?.metrics?.spot?.value ?? us?.price);
  const close = chartClose ?? local?.historicalBars.at(-1)?.close;
  const showClose = !Number.isFinite(price) && close !== undefined && Number.isFinite(close);
  const change = extendedPrice != null ? quote?.extendedChangePct ?? snap?.extendedChangePct
    : quote?.changePct ?? (item.market === 'AR'
      ? (Number.isFinite(item.changePct) ? item.changePct : local?.stock?.deltaPct ?? ar?.deltaPct)
      : snap?.changePct ?? US_PANEL_ANALYTICS?.rows.find(row => row.symbol === item.symbol)?.return1dPct);
  if (showClose) return <span className="is-quote"><span>{fmtNum(close, 2)}</span><span>Últ. cierre</span></span>;
  return (
    <span className="is-quote">
      <span>{extendedPrice != null ? extended + ' · ' : ''}{price != null && Number.isFinite(price) ? fmtNum(price, 2) : '—'}</span>
      <span data-sign={change != null && change > 0 ? 'up' : change != null && change < 0 ? 'down' : undefined}>
        {change != null && Number.isFinite(change) ? (change > 0 ? '+' : '') + fmtNum(change, 2) + ' %' : '—'}
      </span>
    </span>
  );
});

export default function InstrumentSearch({
  library, chartClose, storageUnavailable, onStar, onClose, onNavigate, onOpenNewOrder,
  onToggleTheme, onSelectStock, onUnderlying, selectedKey,
}: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [text, setText] = useState('');
  const [group, setGroup] = useState<Group>('all');
  const [activeKey, setActiveKey] = useState('');
  const [cursor, setCursor] = useState(0);
  const commands = text.trimStart().startsWith('>');
  const query = text.trim();
  const lookup = useInstrumentLookup(commands ? '' : query);
  const overview = useLiveOverview();
  const { underlyings, status } = useLiveOptionsUniverse();
  const keys = useMemo(() => new Map(underlyings.map(x => [instrumentIdentity(x.market + ':' + x.symbol), x.key])), [underlyings]);
  const catalog = useMemo(() => buildInstrumentCatalog(overview, underlyings, [...library.metadata, ...lookup.results]),
    [overview, underlyings, library.metadata, lookup.results]);
  const index = useMemo(() => new Map(catalog.map(item => [item.key, item])), [catalog]);
  const favoriteSet = useMemo(() => new Set(library.favorites), [library.favorites]);
  const rows = useMemo(() => {
    if (commands) return [];
    if (query) return searchInstruments(catalog, query, library.favorites);
    if (group === 'favorites' || group === 'recent') return library[group].flatMap(key => index.get(key) ?? []);
    if (group === 'all') {
      const top = new Set([instrumentIdentity(selectedKey), ...library.favorites, ...library.recent, ...initialKeys]);
      return [...Array.from(top).flatMap(key => index.get(key) ?? []), ...catalog.filter(item => !top.has(item.key))];
    }
    return catalog.filter(item => group === 'ar' || group === 'us' ? item.market === group.toUpperCase() : item.category === group);
  }, [catalog, commands, group, index, library, query, selectedKey]);
  const choices = actions.filter(([, title]) => title.toLowerCase().includes(query.slice(1).trim().toLowerCase()));
  const selectedIndex = Math.max(0, rows.findIndex(row => row.key === activeKey));
  const active = rows[selectedIndex];

  useLayoutEffect(() => {
    const modal = dialog.current!;
    const previous = document.activeElement;
    modal.showModal();
    input.current?.focus();
    return () => {
      modal.close();
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);
  const virtual = useVirtualizer({
    count: rows.length, getScrollElement: () => list.current,
    estimateSize: () => ROW_HEIGHT, overscan: 5,
    getItemKey: i => rows[i]!.key,
  });
  useEffect(() => {
    if (!commands && rows.length) virtual.scrollToIndex(selectedIndex, { align: 'auto' });
  }, [commands, selectedIndex, query, group, virtual, rows.length]);
  useEffect(() => {
    if (commands) list.current?.querySelector('[aria-current="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [commands, cursor]);

  function filter(next: Group) {
    setText('');
    setGroup(next);
    setActiveKey('');
    input.current?.focus();
    list.current?.scrollTo(0, 0);
  }

  function enter(item: Instrument, chart = false) {
    const underlying = keys.get(item.key);
    onClose();
    if (!chart && onUnderlying && underlying) onUnderlying(underlying, item);
    else onSelectStock(item.market + ':' + item.symbol, item);
  }

  function run(id: string) {
    onClose();
    if (id === 'theme') onToggleTheme();
    else if (id === 'ticket') onOpenNewOrder();
    else onNavigate(id);
  }

  function edit(value: string) {
    setText(value);
    setActiveKey('');
    setCursor(0);
    list.current?.scrollTo(0, 0);
  }

  const primaryAction = (item: Instrument) => onUnderlying && keys.has(item.key) ? 'Usar en Opciones' : 'Abrir gráfico';
  const statusText = storageUnavailable ? 'Guardado solo en esta sesión'
    : query && !commands ? lookupLabels[lookup.status]
    : onUnderlying && status !== 'OK' ? 'Sin universo de contratos confirmado' : '';
  const linked = (items: readonly string[]) => items.flatMap(key => index.get(key) ?? []);
  return (
    <dialog ref={dialog} className="qot-search" aria-label="Buscador de instrumentos"
      onCancel={e => { e.preventDefault(); onClose(); }}
      onClick={e => { if (e.target === e.currentTarget) onClose(); }}
      onKeyDown={e => {
        e.stopPropagation();
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); onClose(); }
      }}>
      <div className="is-shell">
        <div className="is-searchbar">
          <Search size={21} aria-hidden />
          <input ref={input} value={text} maxLength={80} autoComplete="off" spellCheck={false}
            aria-label="Buscar instrumentos" aria-controls="is-results" aria-describedby="is-help"
            placeholder={commands ? 'Buscar acción…' : 'Buscar por ticker, empresa o sector'}
            onChange={e => edit(e.target.value)}
            onKeyDown={e => {
              if (e.nativeEvent.isComposing) return;
              const length = commands ? choices.length : rows.length;
              if (!length) return;
              if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
                e.preventDefault();
                const next = ((commands ? cursor : selectedIndex) + (e.key === 'ArrowDown' ? 1 : -1) + length) % length;
                if (commands) setCursor(next);
                else setActiveKey(rows[next]!.key);
              } else if (e.key === 'Enter') {
                e.preventDefault();
                if (commands) { const choice = choices[cursor]; if (choice) run(choice[0]); }
                else if (active) enter(active, e.shiftKey);
              } else if (e.altKey && e.key.toLowerCase() === 'f' && active) {
                e.preventDefault();
                onStar(active.key, active);
              }
            }} />
          {text && <button type="button" className="is-icon" aria-label="Limpiar búsqueda" onClick={() => { edit(''); input.current?.focus(); }}><X size={16} /></button>}
          <button type="button" className="is-commands" aria-pressed={commands} aria-label="Comandos"
            onClick={() => { edit(commands ? '' : '> '); input.current?.focus(); }}>
            <Command size={14} /><span>Comandos</span>
          </button>
          <button type="button" className="is-icon" aria-label="Cerrar buscador" onClick={onClose}><X size={18} /></button>
        </div>
        <div className="is-body">
          <aside className="is-saved">
            {(['favorites', 'recent'] as const).map(id => (
              <section key={id}>
                <button type="button" className="is-section" onClick={() => filter(id)}>
                  {id === 'favorites' ? <Star size={15} /> : <Clock3 size={15} />}
                  {id === 'favorites' ? 'Favoritos' : 'Recientes'}
                  <span>{library[id].length}</span>
                </button>
                {library[id].length === 0 && <p>{id === 'favorites' ? 'Marcá la estrella de un activo para guardarlo acá.' : 'Acá verás los últimos 12 instrumentos que abras.'}</p>}
                {linked(library[id]).map(item => (
                  <button key={item.key} className="is-saved-row" type="button" title={item.name}
                    aria-label={primaryAction(item) + ' ' + item.key} onClick={() => enter(item)}>
                    <CompanyLogo ticker={item.key} name={item.name} size="xs" />
                    <b>{item.symbol}</b><small>{item.market === 'US' ? 'US' : item.kind === 'CEDEAR' ? 'CEDEAR' : 'BYMA'}</small>
                  </button>
                ))}
              </section>
            ))}
          </aside>
          <div className="is-main">
            {!commands && <div className="is-tabs" aria-label="Explorar instrumentos">
              {groups.map(([id, label]) => (
                <button type="button" key={id} data-category={id} aria-pressed={query ? id === 'all' : group === id}
                  onClick={() => filter(id)}>{label}</button>
              ))}
            </div>}
            <div className="is-caption">
              <strong>{commands ? 'Comandos' : query ? 'Todos los mercados' : groups.find(g => g[0] === group)?.[1]}
                <span>{commands ? choices.length : rows.length}</span>
              </strong>
              <span role="status">{statusText}</span>
              {!commands && <span className="is-numbers">Precio · Variación</span>}
            </div>
            <div id="is-results" ref={list} className="is-results" aria-label={commands ? 'Comandos disponibles' : 'Resultados'}>
              {commands ? choices.map(([id, label], i) => (
                <button key={id} type="button" className="is-command" aria-current={cursor === i}
                  onClick={() => run(id)}>{label}<ArrowUpRight size={16} /></button>
              )) : (
                <div style={{ height: virtual.getTotalSize(), position: 'relative' }}>
                  {virtual.getVirtualItems().map(({ index: i, start, size }) => {
                    const item = rows[i]!;
                    const starred = favoriteSet.has(item.key);
                    const option = onUnderlying && keys.has(item.key);
                    return (
                      <div key={item.key} className="is-row" data-instrument={item.key} data-active={i === selectedIndex}
                        style={{ height: size, transform: 'translateY(' + start + 'px)' }}>
                        <button type="button" className="is-star" aria-pressed={starred}
                          aria-label={(starred ? 'Quitar de favoritos ' : 'Agregar a favoritos ') + item.key}
                          onClick={() => { setActiveKey(item.key); onStar(item.key, item); }}>
                          <Star size={16} fill={starred ? 'currentColor' : 'none'}/>
                        </button>
                        <button type="button" className="is-instrument" aria-label={primaryAction(item) + ' ' + item.key}
                          onFocus={() => setActiveKey(item.key)} onClick={() => enter(item)}>
                          <CompanyLogo ticker={item.key} name={item.name} size="md"/>
                          <span className="is-identity">
                            <span><b>{item.symbol}</b><small>{item.kind}</small></span>
                            <span>{item.name}</span>
                          </span>
                          <span className="is-venue"><span>{item.exchange}</span><span>{item.currency}{option ? ' · Opciones' : ''}</span></span>
                          <Quote item={item} chartClose={chartClose?.key === item.market + ':' + item.symbol ? chartClose.value : undefined} />
                        </button>
                        {option && <button type="button" className="is-icon" aria-label={'Abrir gráfico ' + item.key}
                          title="Abrir gráfico" onClick={() => enter(item, true)}><ChartCandlestick size={16}/></button>}
                      </div>
                    );
                  })}
                </div>
              )}
              {!(commands ? choices.length : rows.length) && <div className="is-empty">
                <Search size={26} />
                <strong>{lookup.status === 'SEARCHING' ? 'Buscando…' : !query && group === 'favorites' ? 'Sin favoritos' : !query && group === 'recent' ? 'Sin recientes' : 'Sin coincidencias'}</strong>
                <span>{commands ? 'Probá con el nombre de un módulo.' : query ? 'Probá otro símbolo o nombre de empresa.' : 'Volvé a Todos para explorar activos.'}</span>
              </div>}
            </div>
          </div>
        </div>
        <footer id="is-help">
          <span aria-live="polite">{active && !commands ? [active.key, active.sector,
            active.ratio != null && Number.isFinite(active.ratio) ? 'Ratio ' + active.ratio + ':1' : '',
            active.cclImplicit != null && Number.isFinite(active.cclImplicit) ? 'CCL ' + fmtNum(active.cclImplicit, 2) : ''].filter(Boolean).join(' · ') : 'Navegación'}</span>
          <span><ArrowUp size={13}/><ArrowDown size={13}/> Mover</span>
          <span><CornerDownLeft size={14}/> {active && !commands ? primaryAction(active) : 'Abrir'}</span>
          <span>Esc · Cerrar</span>
        </footer>
      </div>
    </dialog>
  );
}
