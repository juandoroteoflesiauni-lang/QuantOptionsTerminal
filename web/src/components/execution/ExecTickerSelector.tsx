import { useEffect, useMemo, useRef, useState } from 'react';
import { Search, Star, X } from 'lucide-react';
import { useInstrumentLookup } from '../../api/useInstrumentLookup';
import { useLiveOptionsUniverse, requestUsOpportunityRadar } from '../../data/liveRuntimeBridge';
import type { OptionsUnderlyingMetaDto, UsOpportunityRadarRowDto } from '../../data/liveTypes';
import { useAlpacaExec } from '../../data/alpacaExecStore';
import { CompanyLogo } from '../common/CompanyLogo';
import { action, control, panel } from './AlpacaMlegTicketBuilder';
import { formatExecValue } from './alpacaExecViewModel';
import {
  buildExecTickerRows,
  filterExecTickerRows,
  type ExecTickerFilter,
  type ExecTickerRowView,
  type StructuralContextReading,
} from './execWorkstationViewModel';

export interface ExecTickerSelectorProps {
  readonly selectedUnderlying: string;
  readonly onSelectUnderlying: (symbol: string) => void;
  readonly structuralContext: StructuralContextReading | null;
  readonly radarRowsOverride?: readonly UsOpportunityRadarRowDto[];
  readonly underlyingsOverride?: readonly OptionsUnderlyingMetaDto[];
  readonly defaultOpen?: boolean;
}

const FILTER_CHIPS: readonly { readonly id: ExecTickerFilter; readonly label: string }[] = [
  { id: 'ALL', label: 'Todos' },
  { id: 'OPEN_POSITIONS', label: 'Con Posición' },
  { id: 'SHORT_VRP', label: 'Short VRP (+Edge)' },
  { id: 'LONG_CONVEXITY', label: 'Long Convexity' },
  { id: 'EVENT_VOL', label: 'Event Vol (≤7d)' },
  { id: 'FIT_10K', label: 'Fit ≤10k' },
  { id: 'FAVORITES', label: 'Favoritos' },
];

function fmtOptNum(v: number | null | undefined, decimals = 2, suffix = '', signed = false): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  const sign = signed && v > 0 ? '+' : '';
  return `${sign}${v.toFixed(decimals)}${suffix}`;
}

function playbookBadgeClass(playbook: UsOpportunityRadarRowDto['playbook'] | null): string {
  switch (playbook) {
    case 'SHORT_VRP_DEFINED':
      return 'border-emerald-500/50 bg-emerald-950/40 text-emerald-300';
    case 'LONG_CONVEXITY':
      return 'border-sky-500/50 bg-sky-950/40 text-sky-300';
    case 'EVENT_VOL':
      return 'border-amber-500/50 bg-amber-950/40 text-amber-300';
    case 'STRESS_INVERTED':
      return 'border-red-500/50 bg-red-950/40 text-red-300';
    default:
      return 'border-[var(--border-subtle)] bg-[var(--bg-app)] text-[var(--text-secondary)]';
  }
}

function fitBadgeClass(fit: UsOpportunityRadarRowDto['accountFit10k'] | null): string {
  if (fit === 'FIT') return 'border-emerald-500/50 text-emerald-300';
  if (fit === 'TIGHT') return 'border-amber-500/50 text-amber-300';
  if (fit === 'TOO_WIDE_OR_ILLIQUID') return 'border-red-500/50 text-red-400';
  return 'border-[var(--border-subtle)] text-[var(--text-secondary)]';
}

export function ExecTickerSelector({
  selectedUnderlying,
  onSelectUnderlying,
  structuralContext,
  radarRowsOverride,
  underlyingsOverride,
  defaultOpen = false,
}: ExecTickerSelectorProps) {
  const [open, setOpen] = useState(defaultOpen);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<ExecTickerFilter>('ALL');
  const [favorites, setFavorites] = useState<ReadonlySet<string>>(() => new Set(['SPY', 'QQQ', 'NVDA']));
  const [radarRows, setRadarRows] = useState<readonly UsOpportunityRadarRowDto[]>(radarRowsOverride ?? []);
  const inputRef = useRef<HTMLInputElement>(null);

  const liveUniverse = useLiveOptionsUniverse();
  const positions = useAlpacaExec((s) => s.positions);
  const lookup = useInstrumentLookup(open ? query : '');

  const underlyings = underlyingsOverride ?? liveUniverse.underlyings;
  const activeRadarRows = radarRowsOverride ?? radarRows;

  // Hydrate 60s SWR opportunity radar on mount/open without extra ORATS quota calls
  useEffect(() => {
    if (radarRowsOverride !== undefined || typeof window === 'undefined') return;
    const ctrl = new AbortController();
    void requestUsOpportunityRadar(false, ctrl.signal)
      .then((res) => {
        if (!ctrl.signal.aborted && res !== null) {
          setRadarRows(res.rows);
        }
      })
      .catch(() => undefined);
    return () => {
      ctrl.abort();
    };
  }, [radarRowsOverride]);

  // Global `/` shortcut inside Execution workstation to jump into ticker search
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== '/' || event.ctrlKey || event.metaKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      const tag = target?.tagName ?? '';
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable) return;
      event.preventDefault();
      setOpen(true);
      setTimeout(() => {
        inputRef.current?.focus();
      }, 0);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
    };
  }, []);

  const allRows = useMemo(
    () =>
      buildExecTickerRows({
        underlyings,
        radarRows: activeRadarRows,
        openCombos: positions?.combos ?? [],
        favoriteSymbols: favorites,
      }),
    [underlyings, activeRadarRows, positions?.combos, favorites],
  );

  const filteredRows = useMemo(
    () => filterExecTickerRows(allRows, filter, query),
    [allRows, filter, query],
  );

  const selectedRow: ExecTickerRowView | undefined = useMemo(
    () => allRows.find((r) => r.symbol === selectedUnderlying.trim().toUpperCase()),
    [allRows, selectedUnderlying],
  );

  const remoteExtraHits = useMemo(() => {
    const known = new Set(allRows.map((r) => r.symbol));
    return lookup.results
      .filter((r) => r.market === 'US' && !known.has(r.symbol.toUpperCase()))
      .slice(0, 8);
  }, [allRows, lookup.results]);

  const pickTicker = (symbol: string): void => {
    const clean = symbol.trim().toUpperCase().replace(/[^A-Z]/g, '');
    if (clean === '') return;
    onSelectUnderlying(clean);
    setOpen(false);
    setQuery('');
  };

  const toggleFav = (symbol: string): void => {
    setFavorites((prev) => {
      const next = new Set(prev);
      if (next.has(symbol)) next.delete(symbol);
      else next.add(symbol);
      return next;
    });
  };

  const cleanSelected = selectedUnderlying.trim().toUpperCase();

  return (
    <section className={panel + ' grid gap-2.5 p-3'} aria-label="Selector Profesional de Ticker y Contexto Estructural">
      <div className="flex flex-wrap items-center gap-2.5">
        <div className="relative flex items-center gap-2">
          <button
            type="button"
            className={action + ' flex items-center gap-2 px-3 py-1.5'}
            aria-expanded={open}
            aria-haspopup="listbox"
            aria-label="Seleccionar subyacente para operar"
            onClick={() => {
              setOpen((prev) => !prev);
              setTimeout(() => {
                inputRef.current?.focus();
              }, 0);
            }}
          >
            {cleanSelected !== '' ? (
              <>
                <CompanyLogo ticker={cleanSelected} size="sm" />
                <span className="font-mono-num text-[14px] font-bold tracking-tight">{cleanSelected}</span>
              </>
            ) : (
              <span className="text-[13px] text-[var(--text-secondary)]">Elegir subyacente…</span>
            )}
            <Search size={14} className="text-[var(--text-secondary)]" aria-hidden="true" />
            <kbd className="rounded border border-[var(--border-subtle)] px-1 font-mono-num text-[10px] text-[var(--text-secondary)]">
              /
            </kbd>
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-3 font-mono-num text-[12px] tabular-nums">
          <span className="text-[15px] font-bold text-[var(--text-primary)]">
            {structuralContext?.spot != null
              ? `$${structuralContext.spot.toFixed(2)}`
              : selectedRow?.spot != null
                ? `$${selectedRow.spot.toFixed(2)}`
                : '—'}
          </span>
          {selectedRow?.marketPhase != null && (
            <span className="rounded border border-[var(--border-subtle)] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--text-secondary)]">
              {selectedRow.marketPhase}
            </span>
          )}
          <span className="text-[var(--text-secondary)]">
            VRP v2-2:{' '}
            <strong className={selectedRow?.vrpNetPts != null && selectedRow.vrpNetPts > 0 ? 'text-emerald-300' : 'text-[var(--text-primary)]'}>
              {fmtOptNum(selectedRow?.vrpNetPts, 1, ' pp', true)}
            </strong>
          </span>
          <span className="text-[var(--text-secondary)]">
            IVR 1Y: <strong className="text-[var(--text-primary)]">{fmtOptNum(selectedRow?.ivRank1y, 0, '%')}</strong>
          </span>
          {selectedRow?.playbook != null && (
            <span className={'rounded border px-1.5 py-0.5 text-[10px] font-semibold ' + playbookBadgeClass(selectedRow.playbook)}>
              {selectedRow.playbook}
            </span>
          )}
          {selectedRow?.daysToEarnings != null && selectedRow.daysToEarnings >= 0 && selectedRow.daysToEarnings <= 21 && (
            <span className="rounded border border-amber-500/60 bg-amber-950/40 px-1.5 py-0.5 text-[10px] font-semibold text-amber-300">
              Earnings E-{selectedRow.daysToEarnings}d
            </span>
          )}
          {selectedRow?.daysToExDiv != null && selectedRow.daysToExDiv >= 0 && selectedRow.daysToExDiv <= 14 && (
            <span className="rounded border border-sky-500/50 bg-sky-950/40 px-1.5 py-0.5 text-[10px] font-semibold text-sky-300">
              Ex-Div T-{selectedRow.daysToExDiv}d
            </span>
          )}
          {selectedRow?.accountFit10k != null && (
            <span className={'rounded border px-1.5 py-0.5 text-[10px] font-semibold ' + fitBadgeClass(selectedRow.accountFit10k)}>
              Fit 10k: {selectedRow.accountFit10k}
            </span>
          )}
        </div>
      </div>

      {/* Structural Context Tape */}
      <dl
        className="flex flex-wrap items-center gap-x-4 gap-y-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-1.5 font-mono-num text-[11px] tabular-nums"
        aria-label="Cinta de Contexto Estructural"
      >
        <div className="flex items-center gap-1">
          <dt className="text-[var(--text-secondary)]">Mov ±1σ:</dt>
          <dd className="font-semibold">
            {structuralContext?.oneSigmaMoveAbs != null && structuralContext.oneSigmaMovePct != null
              ? `±$${structuralContext.oneSigmaMoveAbs.toFixed(2)} (${structuralContext.oneSigmaMovePct.toFixed(1)}%)`
              : '—'}
          </dd>
        </div>
        <div className="flex items-center gap-1">
          <dt className="text-[var(--text-secondary)]">Cono v2-2 [p05, p95]:</dt>
          <dd className="font-semibold text-sky-300">
            {structuralContext?.coneP05 != null && structuralContext.coneP95 != null
              ? `[${structuralContext.coneP05.toFixed(2)}, ${structuralContext.coneP95.toFixed(2)}]`
              : '—'}
          </dd>
        </div>
        <div className="flex items-center gap-1">
          <dt className="text-[var(--text-secondary)]">Put Wall:</dt>
          <dd className="font-semibold text-emerald-300">{formatExecValue(structuralContext?.putWall)}</dd>
        </div>
        <div className="flex items-center gap-1">
          <dt className="text-[var(--text-secondary)]">Zero-γ:</dt>
          <dd className="font-semibold text-amber-300">{formatExecValue(structuralContext?.zeroGamma)}</dd>
        </div>
        <div className="flex items-center gap-1">
          <dt className="text-[var(--text-secondary)]">Call Wall:</dt>
          <dd className="font-semibold text-rose-300">{formatExecValue(structuralContext?.callWall)}</dd>
        </div>
        <div className="flex items-center gap-1">
          <dt className="text-[var(--text-secondary)]">SMA 200 1H:</dt>
          <dd className="font-semibold">{formatExecValue(structuralContext?.sma200_1h)}</dd>
        </div>
        <div className="flex items-center gap-1">
          <dt className="text-[var(--text-secondary)]">Gamma Dealer:</dt>
          <dd
            className={
              'font-semibold ' +
              (structuralContext?.gammaRegime === 'POSITIVE'
                ? 'text-emerald-300'
                : structuralContext?.gammaRegime === 'NEGATIVE'
                  ? 'text-rose-300'
                  : 'text-[var(--text-secondary)]')
            }
          >
            {structuralContext?.gammaRegimeLabel ?? '—'}
          </dd>
        </div>
      </dl>

      {/* Institutional Dropdown Selector */}
      {open && (
        <div
          className="grid gap-2 rounded-md border border-sky-500/40 bg-[var(--bg-app)] p-2.5 shadow-lg"
          role="region"
          aria-label="Buscador institucional de subyacentes"
        >
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative flex-1 min-w-[12rem]">
              <input
                ref={inputRef}
                type="text"
                className={control + ' w-full font-mono-num uppercase'}
                placeholder="Buscar ticker US (ej. SPY, NVDA, QQQ, IWM)…"
                aria-label="Filtrar ticker por símbolo o nombre"
                value={query}
                maxLength={16}
                onChange={(event) => {
                  setQuery(event.target.value);
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Escape') {
                    setOpen(false);
                  } else if (event.key === 'Enter') {
                    const top = filteredRows[0]?.symbol ?? query.trim().toUpperCase();
                    if (/^[A-Z]{1,6}$/.test(top)) {
                      pickTicker(top);
                    }
                  }
                }}
              />
            </div>
            {query.trim() !== '' && /^[A-Za-z]{1,6}$/.test(query.trim()) && (
              <button
                type="button"
                className={action + ' border-sky-400/60'}
                onClick={() => {
                  pickTicker(query);
                }}
              >
                Abrir {query.trim().toUpperCase()}
              </button>
            )}
            <button
              type="button"
              className={action}
              aria-label="Cerrar selector de ticker"
              onClick={() => {
                setOpen(false);
              }}
            >
              <X size={14} aria-hidden="true" />
            </button>
          </div>

          <div className="flex flex-wrap gap-1" role="group" aria-label="Filtros rápidos del selector">
            {FILTER_CHIPS.map((chip) => (
              <button
                key={chip.id}
                type="button"
                aria-pressed={filter === chip.id}
                className={
                  'rounded border px-2 py-0.5 text-[11px] font-medium transition-colors ' +
                  (filter === chip.id
                    ? 'border-sky-400 bg-sky-950/50 text-sky-200'
                    : 'border-[var(--border-subtle)] bg-[var(--bg-sidebar)] text-[var(--text-secondary)] hover:border-sky-400/50')
                }
                onClick={() => {
                  setFilter(chip.id);
                }}
              >
                {chip.label}
              </button>
            ))}
          </div>

          <div className="max-h-72 overflow-auto rounded border border-[var(--border-subtle)]">
            <table className="w-full text-left font-mono-num text-[11px] tabular-nums">
              <thead className="sticky top-0 bg-[var(--bg-sidebar)] text-[10px] text-[var(--text-secondary)]">
                <tr>
                  <th className="px-2 py-1.5">Ticker</th>
                  <th className="px-2 py-1.5 text-right">Spot</th>
                  <th className="px-2 py-1.5 text-right">IV30 / v2-2</th>
                  <th className="px-2 py-1.5 text-right">VRP Neto</th>
                  <th className="px-2 py-1.5 text-right">IVR 1Y</th>
                  <th className="px-2 py-1.5">Playbook</th>
                  <th className="px-2 py-1.5">Eventos / Fit 10k</th>
                </tr>
              </thead>
              <tbody>
                {filteredRows.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="px-3 py-4 text-center text-[var(--text-secondary)]">
                      Sin activos coincidentes en el filtro activo.
                    </td>
                  </tr>
                ) : (
                  filteredRows.slice(0, 40).map((row) => (
                    <tr
                      key={row.symbol}
                      className={
                        'cursor-pointer border-t border-[var(--border-subtle)] hover:bg-sky-950/25 ' +
                        (row.symbol === cleanSelected ? 'bg-sky-950/35' : '')
                      }
                      onClick={() => {
                        pickTicker(row.symbol);
                      }}
                    >
                      <td className="px-2 py-1.5">
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            aria-label={(row.isFavorite ? 'Quitar de favoritos ' : 'Marcar favorito ') + row.symbol}
                            className="text-[var(--text-secondary)] hover:text-amber-300"
                            onClick={(e) => {
                              e.stopPropagation();
                              toggleFav(row.symbol);
                            }}
                          >
                            <Star
                              size={12}
                              className={row.isFavorite ? 'fill-amber-400 text-amber-400' : ''}
                              aria-hidden="true"
                            />
                          </button>
                          <CompanyLogo ticker={row.symbol} size="xs" />
                          <span className="font-bold text-[var(--text-primary)]">{row.symbol}</span>
                          {row.openCombosCount > 0 && (
                            <span className="rounded border border-sky-400/50 bg-sky-950/50 px-1 py-0.2 text-[9px] font-semibold text-sky-200">
                              {row.openQtyTotal}L · {fmtOptNum(row.openUnrealizedPnlUsd, 0, '$', true)}
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="px-2 py-1.5 text-right">{fmtOptNum(row.spot, 2)}</td>
                      <td className="px-2 py-1.5 text-right text-[var(--text-secondary)]">
                        {fmtOptNum(row.iv30d, 1, '%')} / {fmtOptNum(row.v22AnnualizedVol5d, 1, '%')}
                      </td>
                      <td
                        className={
                          'px-2 py-1.5 text-right font-semibold ' +
                          (row.vrpNetPts != null && row.vrpNetPts > 0
                            ? 'text-emerald-300'
                            : row.vrpNetPts != null && row.vrpNetPts < 0
                              ? 'text-sky-300'
                              : 'text-[var(--text-secondary)]')
                        }
                      >
                        {fmtOptNum(row.vrpNetPts, 1, ' pp', true)}
                      </td>
                      <td className="px-2 py-1.5 text-right">{fmtOptNum(row.ivRank1y, 0, '%')}</td>
                      <td className="px-2 py-1.5">
                        {row.playbook !== null ? (
                          <span className={'rounded border px-1 py-0.5 text-[10px] ' + playbookBadgeClass(row.playbook)}>
                            {row.playbook}
                          </span>
                        ) : (
                          '—'
                        )}
                      </td>
                      <td className="px-2 py-1.5">
                        <div className="flex flex-wrap items-center gap-1">
                          {row.daysToEarnings != null && row.daysToEarnings >= 0 && (
                            <span className="rounded border border-amber-500/40 px-1 text-[9px] text-amber-300">
                              E-{row.daysToEarnings}d
                            </span>
                          )}
                          {row.daysToExDiv != null && row.daysToExDiv >= 0 && (
                            <span className="rounded border border-sky-500/40 px-1 text-[9px] text-sky-300">
                              Div T-{row.daysToExDiv}d
                            </span>
                          )}
                          {row.accountFit10k !== null && (
                            <span className={'rounded border px-1 text-[9px] ' + fitBadgeClass(row.accountFit10k)}>
                              {row.accountFit10k}
                            </span>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))
                )}
                {remoteExtraHits.map((hit) => (
                  <tr
                    key={'remote:' + hit.symbol}
                    className="cursor-pointer border-t border-[var(--border-subtle)] hover:bg-sky-950/25"
                    onClick={() => {
                      pickTicker(hit.symbol);
                    }}
                  >
                    <td className="px-2 py-1.5">
                      <div className="flex items-center gap-1.5">
                        <CompanyLogo ticker={hit.symbol} size="xs" />
                        <span className="font-bold">{hit.symbol}</span>
                        <span className="truncate text-[10px] text-[var(--text-secondary)]">{hit.name}</span>
                      </div>
                    </td>
                    <td colSpan={6} className="px-2 py-1.5 text-right text-[10px] text-[var(--text-secondary)]">
                      Directorio US · Seleccionar para hidratar cadena OPRA
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </section>
  );
}
