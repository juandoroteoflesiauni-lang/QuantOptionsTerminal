import { useEffect, useState } from 'react';
import type { BrokerVenue, EnvMode } from '../../../../src/core/execution/index';
import { useAlpacaExec } from '../../data/alpacaExecStore';
import { action, control, panel } from './AlpacaMlegTicketBuilder';
import { formatExecValue, journalV2Meta, journalView } from './alpacaExecViewModel';
import type { JournalRow } from './alpacaExecViewModel';

type VenueFilter = BrokerVenue | 'ALL';

type JournalPage = {
  env: EnvMode;
  venue?: VenueFilter;
  entries: JournalRow[];
  total: number;
  metrics: {
    totalFilledOrders: number;
    netSlippageVsMidUsd: string;
    meanSlippageBps: string | null;
    pctFilledAtOrBetterThanMid: number | null;
    avgWalkerSteps: number | null;
    totalFeesUsd?: string | null;
  };
};
const pageSize = 25;
async function page(
  env: EnvMode,
  venueFilter: VenueFilter,
  offset: number,
  limit: number,
  signal: AbortSignal,
): Promise<JournalPage> {
  const qs = new URLSearchParams({ offset: String(offset), limit: String(limit) });
  if (env !== 'LIVE') qs.set('venue', venueFilter);
  const response = await fetch('/api/v1/exec/journal?' + qs.toString(), { signal });
  if (!response.ok) throw new Error('La bitácora no está disponible.');
  const result = await response.json() as JournalPage;
  if (result.env !== env) throw new Error('Cambió el entorno. Volvé a consultar.');
  return result;
}
async function readJournal(
  env: EnvMode,
  venueFilter: VenueFilter,
  symbol: string,
  offset: number,
  signal: AbortSignal,
) {
  if (symbol === '') return page(env, venueFilter, offset, pageSize, signal);
  const first = await page(env, venueFilter, 0, 500, signal);
  const matches = new Map<string, JournalRow>();
  for (let start = 0; start < Math.max(1, first.total); start += 500) {
    const batch = start === 0 ? first : await page(env, venueFilter, start, 500, signal);
    for (const row of batch.entries) if (journalView(row).underlying === symbol) matches.set(row.order_id, row);
  }
  return { ...first, total: matches.size, entries: [...matches.values()].slice(offset, offset + pageSize) };
}

export function ExecutionJournalPanel({ changeEnv }: { readonly changeEnv: (env: EnvMode) => void }) {
  const env = useAlpacaExec(s => s.env);
  const activeVenue = useAlpacaExec(s => s.venue);
  const revision = useAlpacaExec(s => s.journalRevision);
  const busy = useAlpacaExec(s => s.busy);
  const [venueFilter, setVenueFilter] = useState<VenueFilter>('ALL');
  const [search, setSearch] = useState('');
  const [symbol, setSymbol] = useState('');
  const [offset, setOffset] = useState(0);
  const [reload, refresh] = useState(0);
  const [result, setResult] = useState<JournalPage | null>(null);
  const [error, setError] = useState(false);
  useEffect(() => { setOffset(0); }, [env, venueFilter]);
  useEffect(() => {
    if (env === null) return;
    const controller = new AbortController();
    setResult(null);
    setError(false);
    void readJournal(env, venueFilter, symbol, offset, controller.signal).then(data => {
      if (controller.signal.aborted) return;
      if (offset > 0 && offset >= data.total) { setOffset(Math.max(0, Math.ceil(data.total / pageSize) - 1) * pageSize); return; }
      setResult(data);
    }).catch(() => { if (!controller.signal.aborted) setError(true); });
    return () => { controller.abort(); };
  }, [env, venueFilter, symbol, offset, reload, revision]);
  const data = result?.env === env ? result : null;
  const metrics = data?.metrics;
  return <section className={panel + ' grid gap-3 p-3'} aria-label="Bitácora de ejecución">
    <h2 className="font-semibold">Bitácora de ejecución, Fees IBKR &amp; slippage</h2>
    <form className="flex flex-wrap items-end gap-2" onSubmit={event => {
      event.preventDefault(); setOffset(0); setSymbol(search.trim().toUpperCase());
    }}>
      <label className="grid gap-1 text-[12px]">Venue
        <select className={control} aria-label="Filtro de venue en bitácora" value={venueFilter} disabled={env === null}
          onChange={event => { setVenueFilter(event.target.value as VenueFilter); }}>
          <option value="ALL">Todos (ALL)</option>
          <option value="LOCAL_SIM">LOCAL_SIM</option>
          <option value="IBKR_PAPER">IBKR_PAPER</option>
          <option value="IBKR_LIVE">IBKR_LIVE</option>
          <option value="ALPACA_PAPER">ALPACA_PAPER</option>
        </select>
      </label>
      <label className="grid gap-1 text-[12px]">Entorno Alpaca
        <select className={control} value={env ?? ''} disabled={env === null || busy !== null || activeVenue === 'LOCAL_SIM'}
          onChange={event => { changeEnv(event.target.value === 'LIVE' ? 'LIVE' : 'PAPER'); }}>
          {env === null && <option value="">—</option>}<option>PAPER</option><option>LIVE</option>
        </select>
      </label>
      <label className="grid gap-1 text-[12px]">Subyacente
        <input className={control} value={search} onChange={event => { setSearch(event.target.value); }} />
      </label>
      <button className={action} type="submit">Filtrar</button>
      <button className={action} type="button" onClick={() => { refresh(n => n + 1); }}>Actualizar</button>
    </form>
    <dl className="grid grid-cols-2 gap-3 text-[12px] sm:grid-cols-6" aria-label="Indicadores del entorno">
      {[
        ['Órdenes Ejecutadas', metrics?.totalFilledOrders],
        ['Fees Totales ($)', metrics?.totalFeesUsd],
        ['Slippage Neto vs Mid ($)', metrics?.netSlippageVsMidUsd],
        ['Slippage Medio (bps)', metrics?.meanSlippageBps],
        ['% Fills >= Mid', metrics?.pctFilledAtOrBetterThanMid],
        ['Pasos Promedio de Walker', metrics?.avgWalkerSteps],
      ].map(([label, value]) => <div key={label}><dt className="text-[var(--text-secondary)]">{label}</dt>
        <dd className="font-mono-num font-semibold tabular-nums">{formatExecValue(value)}</dd></div>)}
    </dl>
    {error ? <p role="alert">No se pudo cargar la bitácora.</p> : data === null ? <p role="status">{env === null ? '—' : 'Cargando…'}</p>
      : data.entries.length === 0 ? <p>Sin órdenes para este filtro.</p> : <div className="overflow-x-auto">
        <table className="w-full min-w-[1060px] text-left text-[12px]">
          <thead><tr>{['Fecha/hora ET', 'Venue', 'Estrategia', 'Acción', 'Qty', 'Mid al Clic', 'Natural al Clic', 'Avg Fill',
            'Fees IBKR', 'Slippage ($ y bps)', 'Régimen VRP v2-2', 'Pasos Walker', 'Contexto'].map(label =>
            <th className="pr-2" scope="col" key={label}>{label}</th>)}</tr></thead>
          <tbody>{data.entries.map(row => {
            const view = journalView(row);
            const meta = journalV2Meta(row);
            const fb = meta.feeBreakdown;
            return <tr className="border-t border-[var(--border-subtle)] align-top font-mono-num tabular-nums" key={row.order_id}>
              <td className="py-2 pr-2">{view.date}</td>
              <td className="pr-2">{meta.venue}</td>
              <td className="pr-2" title={view.strategy}>{view.underlying || '—'}<br />{view.strategy}</td>
              <td>{view.action}</td><td>{view.qty}</td><td>{view.mid}</td><td>{view.natural}</td><td>{view.fill}</td>
              <td title={fb === null ? undefined : `Base $${fb.commissionBaseUsd} · Exch $${fb.exchangeFeeUsd} · Reg $${fb.regulatoryFeeUsd}`}>
                {meta.totalFeeUsd}
              </td>
              <td className={view.tone === 'improvement' ? 'text-emerald-400' : view.tone === 'concession' ? 'text-red-400' : ''}>
                {view.usd} / {view.bps}</td>
              <td>{meta.v22VrpRegime}</td>
              <td>{view.steps}</td>
              <td><details><summary className="cursor-pointer">Ver contexto</summary>
                <dl>{view.context.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
              </details></td>
            </tr>;
          })}</tbody>
        </table>
      </div>}
    {data !== null && data.total > 0 && <div className="flex items-center gap-2 text-[12px]">
      <button className={action} type="button" disabled={offset === 0} onClick={() => { setOffset(offset - pageSize); }}>Anterior</button>
      <span>{offset + 1}–{Math.min(data.total, offset + pageSize)} de {data.total}</span>
      <button className={action} type="button" disabled={offset + pageSize >= data.total}
        onClick={() => { setOffset(offset + pageSize); }}>Siguiente</button>
    </div>}
  </section>;
}
