import React, { useEffect, useMemo, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import {
  sortUsRadarRows,
  type UsRadarPlaybook,
  type UsRadarSortField,
} from '../../../src/core/options/usOpportunityRadarCore';
import type { UsOpportunityRadarDto, UsOpportunityRadarRowDto } from '../data/liveTypes';
import { requestUsOpportunityRadar } from '../data/liveRuntimeBridge';
import { createVisibilityAwareInterval } from '../data/visibilityLifecycle';
import { fmtNum } from '../data/marketData';

const PLAYBOOK_FILTERS: readonly { readonly id: 'ALL' | UsRadarPlaybook; readonly label: string }[] = [
  { id: 'ALL', label: 'Todos' },
  { id: 'SHORT_VRP_DEFINED', label: 'Short VRP Definido' },
  { id: 'LONG_CONVEXITY', label: 'Long Convexity' },
  { id: 'EVENT_VOL', label: 'Event Vol (≤7d)' },
  { id: 'STRESS_INVERTED', label: 'Stress / Invertida' },
  { id: 'NEUTRAL_WAIT', label: 'Espera Neutral' },
];

function fmtNullable(value: number | null | undefined, digits = 2, suffix = ''): string {
  return value !== null && value !== undefined && Number.isFinite(value)
    ? `${fmtNum(value, digits)}${suffix}`
    : '—';
}

function fmtSignedPts(value: number | null | undefined, digits = 1, suffix = ' pp'): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  const sign = value > 0 ? '+' : '';
  return `${sign}${fmtNum(value, digits)}${suffix}`;
}

function playbookBadgeStyle(playbook: UsRadarPlaybook): string {
  switch (playbook) {
    case 'SHORT_VRP_DEFINED':
      return 'border-emerald-500/45 bg-emerald-950/35 text-emerald-300';
    case 'LONG_CONVEXITY':
      return 'border-sky-500/45 bg-sky-950/35 text-sky-300';
    case 'EVENT_VOL':
      return 'border-amber-500/45 bg-amber-950/35 text-amber-300';
    case 'STRESS_INVERTED':
      return 'border-rose-500/50 bg-rose-950/40 text-rose-300';
    default:
      return 'border-[#2D3343] bg-[#131722] text-[#9CA3AF]';
  }
}

function accountFitBadgeStyle(fit: UsOpportunityRadarRowDto['accountFit10k']): string {
  switch (fit) {
    case 'FIT':
      return 'border-emerald-500/40 bg-emerald-950/30 text-emerald-300';
    case 'TIGHT':
      return 'border-amber-500/40 bg-amber-950/30 text-amber-300';
    case 'TOO_WIDE_OR_ILLIQUID':
      return 'border-rose-500/40 bg-rose-950/30 text-rose-300';
    default:
      return 'border-[#2D3343] bg-[#131722] text-[#787B86]';
  }
}

function toCoreSortableRow(row: UsOpportunityRadarRowDto) {
  return {
    ...row,
    spot: row.spot ?? Number.NaN,
    vrpNetPts: row.vrpNetPts ?? Number.NaN,
    v22AnnualizedVol5d: row.v22AnnualizedVol5d ?? Number.NaN,
    iv30d: row.iv30d ?? Number.NaN,
    exErnIv30d: row.exErnIv30d ?? Number.NaN,
    iv10d: row.iv10d ?? Number.NaN,
    ivRank1m: row.ivRank1m ?? Number.NaN,
    ivRank1y: row.ivRank1y ?? Number.NaN,
    ivPct1y: row.ivPct1y ?? Number.NaN,
    termContango: row.termContango ?? Number.NaN,
    earningsJumpPts: row.earningsJumpPts ?? Number.NaN,
    daysToEarnings: row.daysToEarnings ?? Number.NaN,
    daysToExDiv: row.daysToExDiv ?? Number.NaN,
    divAmt: row.divAmt ?? Number.NaN,
    betaToSpy: row.betaToSpy ?? Number.NaN,
    mktWidthVol: row.mktWidthVol ?? Number.NaN,
    estMinSpreadWidthUsd: row.estMinSpreadWidthUsd ?? Number.NaN,
    estMinSpreadRiskUsd: row.estMinSpreadRiskUsd ?? Number.NaN,
  };
}

export const UsOpportunityRadarPanel: React.FC<{
  readonly onSelectStock: (ticker: string) => void;
  readonly onOpenOptions?: (ticker: string) => void;
  readonly initialRadar?: UsOpportunityRadarDto | null;
}> = ({ onSelectStock, onOpenOptions, initialRadar = null }) => {
  const [radar, setRadar] = useState<UsOpportunityRadarDto | null>(initialRadar);
  const [loading, setLoading] = useState(initialRadar === null);
  const [playbookFilter, setPlaybookFilter] = useState<'ALL' | UsRadarPlaybook>('ALL');
  const [onlyBudgetFit, setOnlyBudgetFit] = useState(false);
  const [sortBy, setSortBy] = useState<UsRadarSortField>('vrpNetPts');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');

  const triggerFetch = async (force: boolean, signal?: AbortSignal): Promise<void> => {
    setLoading(true);
    try {
      const next = await requestUsOpportunityRadar(force, signal);
      if (next !== null && !signal?.aborted) {
        setRadar(next);
      }
    } finally {
      if (!signal?.aborted) {
        setLoading(false);
      }
    }
  };

  useEffect(() => {
    if (initialRadar !== null) return;
    const stop = createVisibilityAwareInterval(
      async (signal) => {
        await triggerFetch(false, signal);
      },
      60_000,
      { runImmediately: true, reconcileAfterMs: 60_000 },
    );
    return () => stop();
  }, [initialRadar]);

  const sortedRows = useMemo(() => {
    if (!radar) return [];
    const bySymbol = new Map(radar.rows.map((r) => [r.symbol, r]));
    const filtered = radar.rows.filter((row) => {
      if (playbookFilter !== 'ALL' && row.playbook !== playbookFilter) return false;
      if (onlyBudgetFit && row.accountFit10k !== 'FIT' && row.accountFit10k !== 'TIGHT') return false;
      return true;
    });
    const sorted = sortUsRadarRows(filtered.map(toCoreSortableRow), sortBy, sortDir);
    return sorted.map((s) => bySymbol.get(s.symbol)!).filter(Boolean);
  }, [radar, playbookFilter, onlyBudgetFit, sortBy, sortDir]);

  return (
    <section
      aria-label="Radar Oportunidades v2-2"
      data-testid="us-opportunity-radar"
      className="rounded-[12px] border border-[#232733] bg-[#0F131D] p-3.5 space-y-3"
    >
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-[#1E222D] pb-2.5">
        <div className="space-y-0.5">
          <h3 className="text-[14px] font-semibold text-white">
            Radar Transversal US_FULL · Motor v2-2 + ORATS Batch
          </h3>
          <p className="text-[11px] text-[#8B93A7]">
            Clasificación basada exclusivamente en pronóstico promovido <code className="text-[#C4B5FD]">v2-2</code>, superficie <code className="text-[#38BDF8]">ORATS</code> (sin look-ahead) y ajuste definido a cuenta USD 10,000.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-[11px] font-mono-num">
          <span className="rounded border border-[#232733] bg-[#0B0E14] px-2 py-0.5 text-[#D1D4DC]">
            ORATS Batch: <strong>{radar ? `${radar.oratsActiveCount}/${radar.universeCount}` : '—'}</strong>
          </span>
          <span className="rounded border border-[#232733] bg-[#0B0E14] px-2 py-0.5 text-[#C4B5FD]">
            v2-2 Hidr.: <strong>{radar ? `${radar.v22HydratedCount}/${radar.universeCount}` : '—'}</strong>
          </span>
          <span className="rounded border border-[#232733] bg-[#0B0E14] px-2 py-0.5 text-[#9CA3AF]">
            Estado: <strong>{radar?.status ?? '—'}</strong>
            {radar?.cacheState ? ` (${radar.cacheState})` : ''}
          </span>
          <button
            type="button"
            disabled={loading}
            onClick={() => void triggerFetch(true)}
            className="inline-flex items-center gap-1 rounded border border-[#38BDF8]/40 bg-[#0B0E14] px-2.5 py-1 text-[11px] font-semibold text-[#38BDF8] hover:border-[#38BDF8] disabled:opacity-50 cursor-pointer"
          >
            <RefreshCw className={`w-3 h-3 ${loading ? 'animate-spin' : ''}`} />
            {loading ? 'Actualizando…' : 'Actualizar'}
          </button>
        </div>
      </header>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Filtrar playbook">
          {PLAYBOOK_FILTERS.map((f) => (
            <button
              key={f.id}
              type="button"
              aria-pressed={playbookFilter === f.id}
              onClick={() => setPlaybookFilter(f.id)}
              className={`rounded-full border px-2.5 py-1 text-[11px] font-medium transition-colors cursor-pointer ${
                playbookFilter === f.id
                  ? 'border-[#38BDF8] bg-[#38BDF8]/15 text-white'
                  : 'border-[#232733] bg-[#0B0E14] text-[#9CA3AF] hover:text-white'
              }`}
            >
              {f.label}
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-3 text-[11px]">
          <label className="inline-flex items-center gap-1.5 text-[#CBD0E4] cursor-pointer">
            <input
              type="checkbox"
              checked={onlyBudgetFit}
              onChange={(e) => setOnlyBudgetFit(e.target.checked)}
            />
            Solo Fit / Tight USD 10k
          </label>
          <label className="inline-flex items-center gap-1.5 text-[#9CA3AF]">
            Orden
            <select
              aria-label="Ordenar radar"
              value={sortBy}
              onChange={(e) => {
                const next = e.target.value as UsRadarSortField;
                setSortBy(next);
                setSortDir(next === 'mktWidthVol' || next === 'symbol' ? 'asc' : 'desc');
              }}
              className="rounded border border-[#232733] bg-[#0B0E14] px-2 py-0.5 text-[#E5E7EB]"
            >
              <option value="vrpNetPts">VRP Net (ex-Ern IV − v2-2)</option>
              <option value="ivRank1y">IV Rank 1Y</option>
              <option value="mktWidthVol">Menor Ancho Mkt Vol</option>
              <option value="earningsJumpPts">Jump Earnings (IV10 − exErn)</option>
              <option value="symbol">Ticker A-Z</option>
            </select>
          </label>
        </div>
      </div>

      {!radar && loading && (
        <p role="status" className="py-6 text-center text-[12px] text-[#9CA3AF]">
          Cargando radar batch de 44 subyacentes promovidos US_FULL…
        </p>
      )}

      {radar && (
        <div className="overflow-x-auto rounded-[8px] border border-[#1E222D]">
          <table className="w-full text-left border-collapse text-[11.5px] font-mono-num tabular-nums">
            <thead className="bg-[#0B0E14] text-[10.5px] uppercase tracking-wider text-[#787B86] border-b border-[#1E222D]">
              <tr>
                <th className="px-2.5 py-2">Ticker</th>
                <th className="px-2.5 py-2 text-right">Spot</th>
                <th className="px-2.5 py-2 text-right">exErn IV30</th>
                <th className="px-2.5 py-2 text-right">v2-2 Vol 5D</th>
                <th className="px-2.5 py-2 text-right">VRP Net</th>
                <th className="px-2.5 py-2">Régimen v2-2</th>
                <th className="px-2.5 py-2 text-right">IVR 1Y</th>
                <th className="px-2.5 py-2 text-right">Ern / Div</th>
                <th className="px-2.5 py-2 text-right">Ancho Mkt</th>
                <th className="px-2.5 py-2">Fit USD 10k</th>
                <th className="px-2.5 py-2">Playbook</th>
                <th className="px-2.5 py-2 text-right">Acciones</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#1E222D]/60">
              {sortedRows.map((row) => (
                <tr key={row.symbol} className="hover:bg-[#161B28]/70">
                  <td className="px-2.5 py-1.5 font-semibold text-white">
                    <button
                      type="button"
                      onClick={() => onSelectStock('US:' + row.symbol)}
                      className="hover:text-[#38BDF8] cursor-pointer"
                    >
                      {row.symbol}
                    </button>
                  </td>
                  <td className="px-2.5 py-1.5 text-right text-[#E5E7EB]">
                    {row.spot !== null ? `$${fmtNum(row.spot, 2)}` : '—'}
                  </td>
                  <td className="px-2.5 py-1.5 text-right text-[#D1D4DC]">
                    {row.exErnIv30d !== null ? `${fmtNum(row.exErnIv30d * 100, 1)}%` : '—'}
                  </td>
                  <td className="px-2.5 py-1.5 text-right text-[#C4B5FD]">
                    {row.v22AnnualizedVol5d !== null ? `${fmtNum(row.v22AnnualizedVol5d * 100, 1)}%` : '—'}
                  </td>
                  <td
                    className={`px-2.5 py-1.5 text-right font-semibold ${
                      row.vrpNetPts === null
                        ? 'text-[#787B86]'
                        : row.vrpNetPts > 0
                          ? 'text-emerald-400'
                          : 'text-rose-400'
                    }`}
                  >
                    {fmtSignedPts(row.vrpNetPts, 1, ' pts')}
                  </td>
                  <td className="px-2.5 py-1.5 text-[#D1D4DC]">{row.vrpRegimeV22}</td>
                  <td className="px-2.5 py-1.5 text-right text-[#D1D4DC]">
                    {fmtNullable(row.ivRank1y, 0, '%')}
                  </td>
                  <td className="px-2.5 py-1.5 text-right text-[#9CA3AF]">
                    {row.daysToEarnings !== null && row.daysToEarnings >= 0 && row.daysToEarnings <= 60
                      ? `Ern ${fmtNum(row.daysToEarnings, 0)}d`
                      : row.daysToExDiv !== null && row.daysToExDiv >= 0 && row.daysToExDiv <= 10
                        ? `ExD ${fmtNum(row.daysToExDiv, 0)}d`
                        : '—'}
                  </td>
                  <td className="px-2.5 py-1.5 text-right text-[#D1D4DC]">
                    {row.mktWidthVol !== null ? `${fmtNum(row.mktWidthVol * 100, 2)}%` : '—'}
                  </td>
                  <td className="px-2.5 py-1.5">
                    <span
                      title={
                        row.estMinSpreadRiskUsd !== null
                          ? `Spread mínimo est. ${row.estMinSpreadWidthUsd !== null ? '$' + fmtNum(row.estMinSpreadWidthUsd, 0) : '—'} (riesgo $${fmtNum(row.estMinSpreadRiskUsd, 0)})`
                          : 'Sin estimación de riesgo'
                      }
                      className={`inline-block rounded border px-1.5 py-0.5 text-[10px] font-semibold ${accountFitBadgeStyle(row.accountFit10k)}`}
                    >
                      {row.accountFit10k}
                    </span>
                  </td>
                  <td className="px-2.5 py-1.5">
                    <span
                      className={`inline-block rounded border px-1.5 py-0.5 text-[10px] font-semibold ${playbookBadgeStyle(row.playbook)}`}
                    >
                      {row.playbook}
                    </span>
                  </td>
                  <td className="px-2.5 py-1.5 text-right whitespace-nowrap space-x-1.5">
                    <button
                      type="button"
                      onClick={() => onSelectStock('US:' + row.symbol)}
                      className="rounded border border-[#8B7CF6]/45 bg-[#8B7CF6]/10 px-2 py-0.5 text-[10.5px] font-semibold text-[#C4B5FD] hover:border-[#8B7CF6] cursor-pointer"
                    >
                      Ver Cono
                    </button>
                    {onOpenOptions && (
                      <button
                        type="button"
                        onClick={() => onOpenOptions(row.symbol)}
                        className="rounded border border-sky-400/45 bg-sky-500/10 px-2 py-0.5 text-[10.5px] font-semibold text-sky-300 hover:border-sky-400 cursor-pointer"
                      >
                        Estructurar
                      </button>
                    )}
                  </td>
                </tr>
              ))}
              {sortedRows.length === 0 && (
                <tr>
                  <td colSpan={12} className="px-3 py-5 text-center text-[#8B93A7]">
                    Ningún subyacente coincide con los filtros activos.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
};
