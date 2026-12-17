import type { ExecPortfolioAnalytics } from '../../api/alpacaExecClient';
import { preloadSpyBetaHedgeDraft, useAlpacaExec } from '../../data/alpacaExecStore';
import { action, panel } from './AlpacaMlegTicketBuilder';
import { formatExecValue } from './alpacaExecViewModel';
import { formatPctOrDash } from './execPortfolioViewModel';

export interface PortfolioRiskBudgetBarProps {
  readonly analytics: ExecPortfolioAnalytics | null;
  readonly onLoadSpyHedge?: (direction: 'BEARISH_SPY_SPREAD' | 'BULLISH_SPY_SPREAD', hedgeLots: number) => void;
}

const DTE_BUCKET_LABELS: readonly { readonly key: '0_2_DTE' | '3_7_DTE' | '8_21_DTE' | '22_PLUS_DTE'; readonly label: string }[] = [
  { key: '0_2_DTE', label: '0–2 DTE' },
  { key: '3_7_DTE', label: '3–7 DTE' },
  { key: '8_21_DTE', label: '8–21 DTE' },
  { key: '22_PLUS_DTE', label: '22+ DTE' },
];

export function PortfolioRiskBudgetBar({ analytics, onLoadSpyHedge }: PortfolioRiskBudgetBarProps) {
  const busy = useAlpacaExec((s) => s.busy);
  const rb = analytics?.riskBudget ?? null;
  const hedge = analytics?.spyHedge ?? null;

  const pct = rb?.openDefinedRiskPctOfNlv ?? null;
  const barWidthPct = pct !== null && Number.isFinite(pct) ? Math.max(0, Math.min(100, (pct / 25) * 100)) : 0;
  const statusTone =
    rb?.status === 'RED'
      ? 'border-red-500/70 bg-red-950/50 text-red-200'
      : rb?.status === 'AMBER'
        ? 'border-amber-500/60 bg-amber-950/40 text-amber-200'
        : rb?.status === 'OK'
          ? 'border-emerald-500/50 bg-emerald-950/30 text-emerald-200'
          : 'border-[var(--border-subtle)] bg-[var(--bg-app)] text-[var(--text-secondary)]';
  const fillColor =
    rb?.status === 'RED'
      ? 'bg-red-500'
      : rb?.status === 'AMBER'
        ? 'bg-amber-400'
        : 'bg-emerald-400';

  const statusLabel =
    rb?.status === 'RED'
      ? 'EXCEDIDO (>20 % NLV)'
      : rb?.status === 'AMBER'
        ? 'PRECAUCIÓN (15–20 % NLV)'
        : rb?.status === 'OK'
          ? 'EN PRESUPUESTO (≤15 % NLV)'
          : 'SIN DATOS';

  return (
    <section className={panel + ' grid gap-3 p-3'} aria-label="Termómetro de Presupuesto de Riesgo y Concentración">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-[13px] font-semibold">Presupuesto de Riesgo, Concentración y Correlación β-Δ</h3>
          <span className={'rounded border px-1.5 py-0.5 font-mono-num text-[10px] font-bold ' + statusTone}>
            {statusLabel}
          </span>
        </div>

        {hedge !== null && hedge.ok && hedge.hedgeLots > 0 && (
          <button
            type="button"
            className={action + ' border-sky-400/60 text-sky-200'}
            disabled={busy !== null}
            onClick={() => {
              if (onLoadSpyHedge !== undefined) onLoadSpyHedge(hedge.direction, hedge.hedgeLots);
              else preloadSpyBetaHedgeDraft(hedge.direction, hedge.hedgeLots);
            }}
          >
            Neutralizar β-Δ con SPY ({hedge.hedgeLots} {hedge.hedgeLots === 1 ? 'lote' : 'lotes'}{' '}
            {hedge.direction === 'BEARISH_SPY_SPREAD' ? 'Bear Put' : 'Bull Call'})
          </button>
        )}
      </div>

      {/* Thermometer progress bar */}
      <div className="grid gap-1">
        <div className="flex flex-wrap items-center justify-between gap-2 font-mono-num text-[11px] tabular-nums">
          <span>
            Riesgo Definido Abierto:{' '}
            <strong>{rb?.openDefinedRiskUsd != null ? `$${formatExecValue(rb.openDefinedRiskUsd)}` : '—'}</strong>
            {' / NLV '}
            <strong>{rb?.netLiquidationUsd != null ? `$${formatExecValue(rb.netLiquidationUsd)}` : '—'}</strong>
          </span>
          <span className="font-semibold">{formatPctOrDash(pct)}</span>
        </div>
        <div className="relative h-2.5 w-full overflow-hidden rounded-full bg-[var(--bg-app)]">
          <div className={'h-full transition-all ' + fillColor} style={{ width: `${barWidthPct.toFixed(1)}%` }} />
          {/* 15% amber marker (60% of 25% scale) & 20% red marker (80% of 25% scale) */}
          <span className="pointer-events-none absolute top-0 bottom-0 left-[60%] w-px bg-amber-400/70" title="Tope ámbar 15 % NLV" />
          <span className="pointer-events-none absolute top-0 bottom-0 left-[80%] w-px bg-red-400/80" title="Tope rojo 20 % NLV" />
        </div>
      </div>

      {/* Correlated SPY Beta-Delta + Concentration breakdown */}
      <div className="grid gap-3 text-[11px] lg:grid-cols-3">
        <div className="rounded border border-[var(--border-subtle)] bg-[var(--bg-app)] p-2">
          <div className="text-[var(--text-secondary)]">Sesgo Direccional Correlacionado (SPY β-Δ)</div>
          <div className="mt-1 font-mono-num text-[13px] font-semibold tabular-nums">
            {rb?.spyBetaWeightedDelta != null && Number.isFinite(rb.spyBetaWeightedDelta)
              ? `${rb.spyBetaWeightedDelta >= 0 ? '+' : ''}${rb.spyBetaWeightedDelta.toFixed(2)} acc SPY`
              : '—'}
          </div>
          <div className="mt-0.5 font-mono-num text-[11px] text-[var(--text-secondary)] tabular-nums">
            Nocional: {rb?.betaDeltaNotionalUsd != null && Number.isFinite(rb.betaDeltaNotionalUsd)
              ? `$${rb.betaDeltaNotionalUsd.toFixed(0)} (${formatPctOrDash(rb.betaDeltaNotionalPctOfNlv)} NLV)`
              : '—'}
          </div>
          {hedge !== null && hedge.ok && (
            <div className="mt-0.5 font-mono-num text-[10px] text-sky-300 tabular-nums">
              {hedge.hedgeLots > 0
                ? `Residual tras ${String(hedge.hedgeLots)}L SPY: ${hedge.residualBetaDelta != null ? hedge.residualBetaDelta.toFixed(1) : '—'} acc`
                : 'Exposición β-Δ dentro de banda neutral.'}
            </div>
          )}
        </div>

        <div className="rounded border border-[var(--border-subtle)] bg-[var(--bg-app)] p-2">
          <div className="text-[var(--text-secondary)]">Concentración por Subyacente</div>
          {rb === null || rb.byUnderlying.length === 0 ? (
            <p className="mt-1 font-mono-num text-[var(--text-secondary)]">Sin posiciones activas.</p>
          ) : (
            <div className="mt-1 flex flex-wrap gap-1.5 font-mono-num tabular-nums">
              {rb.byUnderlying.map((item) => (
                <span
                  key={item.underlying}
                  className="rounded border border-[var(--border-subtle)] bg-[var(--bg-sidebar)] px-1.5 py-0.5 text-[11px]"
                >
                  <strong>{item.underlying}</strong> ${formatExecValue(item.definedRiskUsd)} ({formatPctOrDash(item.pctOfNlv)})
                </span>
              ))}
            </div>
          )}
        </div>

        <div className="rounded border border-[var(--border-subtle)] bg-[var(--bg-app)] p-2">
          <div className="text-[var(--text-secondary)]">Concentración por Cubeta DTE</div>
          <div className="mt-1 grid grid-cols-2 gap-1 font-mono-num tabular-nums">
            {DTE_BUCKET_LABELS.map(({ key, label }) => {
              const bucket = rb?.byDteBucket[key];
              return (
                <div
                  key={key}
                  className="flex items-center justify-between rounded border border-[var(--border-subtle)] bg-[var(--bg-sidebar)] px-1.5 py-0.5"
                >
                  <span className="text-[var(--text-secondary)]">{label}</span>
                  <span>
                    {bucket !== undefined && bucket.count > 0
                      ? `${formatPctOrDash(bucket.pctOfNlv)} (${String(bucket.count)})`
                      : '—'}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </section>
  );
}
