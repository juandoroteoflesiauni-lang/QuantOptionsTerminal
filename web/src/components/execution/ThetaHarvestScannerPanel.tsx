import type { ComboPositionViewDto } from '../../../../src/core/execution/index';
import type { ExecPortfolioAnalytics } from '../../api/alpacaExecClient';
import { previewComboClose, useAlpacaExec } from '../../data/alpacaExecStore';
import { action, panel } from './AlpacaMlegTicketBuilder';
import { formatExecValue } from './alpacaExecViewModel';
import {
  buildThetaHarvestRows,
  formatPctOrDash,
  harvestReasonLabelEs,
} from './execPortfolioViewModel';

export interface ThetaHarvestScannerPanelProps {
  readonly analytics: ExecPortfolioAnalytics | null;
  readonly combos: readonly ComboPositionViewDto[];
  readonly onHarvestClose?: (strategyId: string) => void;
}

export function ThetaHarvestScannerPanel({
  analytics,
  combos,
  onHarvestClose,
}: ThetaHarvestScannerPanelProps) {
  const busy = useAlpacaExec((s) => s.busy);
  const kill = useAlpacaExec((s) => s.health?.isKillSwitchActive === true);
  const rows = buildThetaHarvestRows(analytics, combos);
  const harvestNowCount = rows.filter((r) => r.signal === 'HARVEST_NOW').length;
  const disabled = busy !== null || kill;

  return (
    <section className={panel + ' grid gap-2.5 p-3'} aria-label="Escáner de Eficiencia Theta y Zona de Cosecha">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h3 className="text-[13px] font-semibold">Escáner de Cosecha Theta / Riesgo Remanente</h3>
          {harvestNowCount > 0 && (
            <span className="rounded border border-emerald-400/60 bg-emerald-950/50 px-1.5 py-0.5 font-mono-num text-[10px] font-bold text-emerald-300">
              {harvestNowCount} lista{harvestNowCount === 1 ? '' : 's'} para COSECHAR
            </span>
          )}
        </div>
        <span className="text-[11px] text-[var(--text-secondary)]">
          Detecta crédito capturado con asimetría remanente agotada
        </span>
      </div>

      {rows.length === 0 ? (
        <p className="text-[12px] text-[var(--text-secondary)]">
          Sin estrategias de crédito elegibles en el escáner de cosecha.
        </p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[780px] text-left text-[12px]">
            <thead className="text-[11px] text-[var(--text-secondary)]">
              <tr>
                <th>Estrategia</th>
                <th>Crédito Capturado</th>
                <th>DTE Transcurrido</th>
                <th>Ganancia Rem. Neta</th>
                <th>Riesgo Remanente</th>
                <th>Θ/día por $1k Riesgo</th>
                <th>Señal</th>
                <th>Acción</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.strategyId} className="border-t border-[var(--border-subtle)]">
                  <td className="py-2 pr-2">
                    <div className="font-semibold">
                      {row.underlying} · {row.label}
                    </div>
                    <div className="font-mono-num text-[10px] text-[var(--text-secondary)] tabular-nums">
                      {row.openQty}L · Vto {row.expiration}
                    </div>
                  </td>
                  <td className="py-2 pr-2 font-mono-num font-semibold tabular-nums">
                    {formatPctOrDash(row.creditCapturedPct)}
                  </td>
                  <td className="py-2 pr-2 font-mono-num tabular-nums">
                    {formatPctOrDash(row.dteElapsedPct)}
                  </td>
                  <td className="py-2 pr-2 font-mono-num tabular-nums">
                    ${formatExecValue(row.remainingNetGainUsd)}
                  </td>
                  <td className="py-2 pr-2 font-mono-num tabular-nums">
                    ${formatExecValue(row.remainingRiskUsd)}
                  </td>
                  <td className="py-2 pr-2 font-mono-num tabular-nums">
                    {row.dailyThetaPer1kRemainingRiskUsd !== null && Number.isFinite(row.dailyThetaPer1kRemainingRiskUsd)
                      ? `$${row.dailyThetaPer1kRemainingRiskUsd.toFixed(2)}`
                      : '—'}
                  </td>
                  <td className="py-2 pr-2">
                    <span
                      className={
                        'inline-block rounded border px-1.5 py-0.5 font-mono-num text-[10px] font-bold ' +
                        (row.signal === 'HARVEST_NOW'
                          ? 'border-emerald-400/70 bg-emerald-950/60 text-emerald-300'
                          : row.signal === 'WATCH_HARVEST'
                            ? 'border-amber-400/60 bg-amber-950/40 text-amber-300'
                            : 'border-[var(--border-subtle)] bg-[var(--bg-app)] text-[var(--text-secondary)]')
                      }
                    >
                      {row.signal === 'HARVEST_NOW'
                        ? 'COSECHAR (+EV agotado)'
                        : row.signal === 'WATCH_HARVEST'
                          ? 'VIGILAR COSECHA'
                          : 'MANTENER'}
                    </span>
                    <div className="mt-0.5 text-[10px] text-[var(--text-secondary)]">
                      {harvestReasonLabelEs(row.reason)}
                    </div>
                  </td>
                  <td className="py-2">
                    <button
                      type="button"
                      className={
                        action +
                        (row.signal === 'HARVEST_NOW' ? ' border-emerald-400/70 bg-emerald-950/50 text-emerald-200 font-semibold' : '')
                      }
                      disabled={disabled}
                      onClick={() => {
                        if (onHarvestClose !== undefined) onHarvestClose(row.strategyId);
                        else void previewComboClose(row.strategyId, 100);
                      }}
                    >
                      {row.signal === 'HARVEST_NOW' ? 'COSECHAR' : 'Cerrar 100 %'}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
