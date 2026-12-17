import type { ComboPositionViewDto } from '../../../../src/core/execution/index';
import type { ExecPortfolioAnalytics } from '../../api/alpacaExecClient';
import {
  clearMutedPositions,
  refreshPortfolioAnalytics,
  toggleMutedPosition,
} from '../../data/alpacaExecStore';
import { action, panel } from './AlpacaMlegTicketBuilder';
import {
  buildStressMatrixGrid,
  formatSignedUsd,
  stressCellKey,
} from './execPortfolioViewModel';

export interface PortfolioStressMatrixPanelProps {
  readonly analytics: ExecPortfolioAnalytics | null;
  readonly combos: readonly ComboPositionViewDto[];
  readonly mutedIds: readonly string[];
  readonly onToggleMute?: (strategyId: string) => void;
  readonly onClearMuted?: () => void;
  readonly onRefresh?: () => void;
}

export function PortfolioStressMatrixPanel({
  analytics,
  combos,
  mutedIds,
  onToggleMute,
  onClearMuted,
  onRefresh,
}: PortfolioStressMatrixPanelProps) {
  const grid = buildStressMatrixGrid(analytics);
  const comboMap = new Map(combos.map((c) => [c.strategyId, c]));

  return (
    <section className={panel + ' grid gap-3 p-3'} aria-label="Matriz de Stress-Test del Portafolio Completo">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-[13px] font-semibold">Matriz de Estrés Multi-Activo (Spot SPY × Shock IV)</h3>
          {grid !== null && (
            <span
              className={
                'rounded border px-1.5 py-0.5 font-mono-num text-[10px] font-bold ' +
                (grid.coverageStatus === 'COMPLETE'
                  ? 'border-emerald-500/50 bg-emerald-950/30 text-emerald-300'
                  : grid.coverageStatus === 'PARTIAL'
                    ? 'border-amber-500/60 bg-amber-950/40 text-amber-200'
                    : 'border-[var(--border-subtle)] text-[var(--text-secondary)]')
              }
            >
              Cobertura: {grid.coverageStatus} ({grid.coveredPositionsCount}/{grid.activePositionsCount})
            </span>
          )}
          {grid !== null && grid.anyFinra4210Deficit && (
            <span role="alert" className="rounded border border-red-500 bg-red-950 px-1.5 py-0.5 font-mono-num text-[10px] font-bold text-red-200">
              ALERTA TEMPRANA FINRA 4210 IMD
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {grid !== null && (
            <span className="font-mono-num text-[11px] text-[var(--text-secondary)] tabular-nums">
              Worst-Case P&amp;L:{' '}
              <strong className={grid.worstTotalPnlUsd !== null && grid.worstTotalPnlUsd < 0 ? 'text-red-300' : 'text-[var(--text-primary)]'}>
                {formatSignedUsd(grid.worstTotalPnlUsd)}
              </strong>
            </span>
          )}
          <button
            type="button"
            className={action}
            onClick={() => {
              if (onRefresh !== undefined) onRefresh();
              else void refreshPortfolioAnalytics();
            }}
          >
            Recalcular
          </button>
        </div>
      </div>

      {/* Epistemic transparency banners: never fabricate beta=1.0 or missing IV */}
      {grid !== null && (grid.missingBetaSymbols.length > 0 || grid.missingIvSymbols.length > 0) && (
        <div className="rounded border border-amber-500/50 bg-amber-950/30 px-2.5 py-1.5 text-[11px] text-amber-200">
          {grid.missingBetaSymbols.length > 0 && (
            <div>
              Cobertura parcial — Sin <code>betaToSpy</code> ORATS para:{' '}
              <strong className="font-mono-num">{grid.missingBetaSymbols.join(', ')}</strong> (las celdas con shock de Spot muestran <code>—</code> sin fabricar β = 1.0).
            </div>
          )}
          {grid.missingIvSymbols.length > 0 && (
            <div>
              Sin IV válida en memoria para: <strong className="font-mono-num">{grid.missingIvSymbols.join(', ')}</strong>.
            </div>
          )}
        </div>
      )}

      {/* Sandbox Mute Pills */}
      {mutedIds.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 rounded border border-amber-500/40 bg-amber-950/20 px-2.5 py-1.5 text-[11px]">
          <span className="font-semibold text-amber-200">Sandbox Mute (excluidos del estrés):</span>
          {mutedIds.map((id) => {
            const c = comboMap.get(id);
            return (
              <button
                key={id}
                type="button"
                className="rounded border border-amber-400/50 bg-[var(--bg-app)] px-1.5 py-0.5 font-mono-num text-[10px] text-amber-200 hover:border-amber-300"
                onClick={() => {
                  if (onToggleMute !== undefined) onToggleMute(id);
                  else void toggleMutedPosition(id);
                }}
              >
                {c !== undefined ? `${c.underlying} (${c.label ?? c.strategyType})` : id} ×
              </button>
            );
          })}
          <button
            type="button"
            className={action + ' ml-auto'}
            onClick={() => {
              if (onClearMuted !== undefined) onClearMuted();
              else void clearMutedPositions();
            }}
          >
            Restaurar todos
          </button>
        </div>
      )}

      {grid === null ? (
        <p className="text-[12px] text-[var(--text-secondary)]">
          Matriz de estrés en espera de analítica de portafolio (<code>/api/v1/exec/portfolio/analytics</code>).
        </p>
      ) : grid.spyShocksPct.length === 0 || grid.ivShocksPts.length === 0 ? (
        <p className="text-[12px] text-[var(--text-secondary)]">Sin escenarios de estrés disponibles.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[680px] border-collapse text-center font-mono-num text-[11px] tabular-nums">
            <thead>
              <tr className="text-[var(--text-secondary)]">
                <th className="border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2 py-1.5 text-left">
                  IV \ Spot SPY
                </th>
                {grid.spyShocksPct.map((s) => (
                  <th
                    key={s}
                    className={
                      'border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2 py-1.5 ' +
                      (s === 0 ? 'text-sky-300' : '')
                    }
                  >
                    {s > 0 ? '+' : ''}{(s * 100).toFixed(0)} %
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {grid.ivShocksPts.map((iv) => (
                <tr key={iv}>
                  <th
                    scope="row"
                    className="border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2 py-1.5 text-left text-[var(--text-secondary)]"
                  >
                    IV {iv > 0 ? '+' : ''}{iv} pp
                  </th>
                  {grid.spyShocksPct.map((s) => {
                    const cell = grid.cellByKey[stressCellKey(s, iv)];
                    const pnl = cell?.totalPnlUsd ?? null;
                    const isDeficit = cell?.finra4210DeficitActive === true;
                    const isBase = s === 0 && iv === 0;
                    const tone = isDeficit
                      ? 'bg-red-950/75 text-red-200 ring-1 ring-inset ring-red-500/80'
                      : pnl === null || !Number.isFinite(pnl)
                        ? 'bg-[var(--bg-app)]/70 text-[var(--text-secondary)]'
                        : pnl > 25
                          ? 'bg-emerald-950/55 text-emerald-300'
                          : pnl < -25
                            ? 'bg-rose-950/55 text-rose-300'
                            : 'bg-[var(--bg-sidebar)] text-[var(--text-primary)]';
                    return (
                      <td
                        key={`${String(s)}:${String(iv)}`}
                        className={
                          'border border-[var(--border-subtle)] px-1.5 py-1.5 align-middle ' +
                          tone +
                          (isBase ? ' outline outline-1 outline-sky-400/70' : '')
                        }
                      >
                        <div className="font-semibold">{formatSignedUsd(pnl)}</div>
                        {cell !== undefined && (
                          <div className="text-[10px] opacity-80">
                            EL ${cell.excessLiquidityPostShockUsd}
                          </div>
                        )}
                        {isDeficit && (
                          <div className="mt-0.5 text-[9px] font-bold text-red-200">
                            IMD ${cell.intradayMarginDeficitUsd}
                          </div>
                        )}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
