import { formatMicrosToDecimal } from '../../../../src/core/execution/decimalMicros';
import type { StrategyThesisFilter } from '../../../../src/core/options/strategyViabilityRanker';
import { action, panel } from './AlpacaMlegTicketBuilder';
import {
  presetFamilyLabel,
  type RankedViablePreset,
} from './execWorkstationViewModel';

export interface ViablePresetsStripProps {
  readonly underlying: string;
  readonly ranked: readonly RankedViablePreset[];
  readonly totalEvaluated: number;
  readonly thesisFilter: StrategyThesisFilter;
  readonly onChangeThesisFilter: (filter: StrategyThesisFilter) => void;
  readonly onSelectPreset: (preset: RankedViablePreset) => void;
}

const THESIS_TABS: readonly { readonly id: StrategyThesisFilter; readonly label: string }[] = [
  { id: 'OPTIMAL_TODAY', label: 'Óptimas Hoy ★' },
  { id: 'NEUTRAL', label: 'Neutral' },
  { id: 'BULLISH', label: 'Alcista' },
  { id: 'BEARISH', label: 'Bajista' },
  { id: 'VOLATILITY', label: 'Volatilidad' },
];

function summarizePresetStrikes(preset: RankedViablePreset): string {
  const puts = preset.legs.filter((l) => l.contractType === 'P').sort((a, b) => a.strike - b.strike);
  const calls = preset.legs.filter((l) => l.contractType === 'C').sort((a, b) => a.strike - b.strike);
  const fmtSide = (list: typeof puts, label: string): string =>
    list.length === 0 ? '' : `${label} ${list.map((l) => `${l.side === 'buy' ? '+' : '-'}${l.strike}`).join('/')}`;
  return [fmtSide(puts, 'P'), fmtSide(calls, 'C')].filter((s) => s !== '').join(' · ');
}

export function ViablePresetsStrip({
  underlying,
  ranked,
  totalEvaluated,
  thesisFilter,
  onChangeThesisFilter,
  onSelectPreset,
}: ViablePresetsStripProps) {
  return (
    <section className={panel + ' grid gap-2.5 p-3'} aria-label="Estrategias Predeterminadas Viables">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h3 className="text-[13px] font-semibold">Estrategias Viables · {underlying || '—'}</h3>
          <span className="font-mono-num text-[11px] text-[var(--text-secondary)] tabular-nums">
            {ranked.length} de {totalEvaluated} candidatas
          </span>
        </div>
        <div className="flex flex-wrap gap-1" role="group" aria-label="Filtro por tesis de estrategia">
          {THESIS_TABS.map((tab) => (
            <button
              key={tab.id}
              type="button"
              aria-pressed={thesisFilter === tab.id}
              className={
                'rounded border px-2 py-0.5 text-[11px] font-medium ' +
                (thesisFilter === tab.id
                  ? 'border-sky-400 bg-sky-950/50 text-sky-200'
                  : 'border-[var(--border-subtle)] bg-[var(--bg-app)] text-[var(--text-secondary)] hover:border-sky-400/50')
              }
              onClick={() => {
                onChangeThesisFilter(tab.id);
              }}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </div>

      {ranked.length === 0 ? (
        <p className="rounded border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2 text-[12px] text-[var(--text-secondary)]">
          {underlying === ''
            ? 'Seleccioná un subyacente para evaluar estructuras viables con filtros de liquidez OPRA y comisiones IBKR.'
            : 'Sin estructuras viables bajo los filtros estrictos (spread ≤25 %, arrastre IBKR ≤20 % y presupuesto Reg-T) para esta tesis.'}
        </p>
      ) : (
        <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
          {ranked.map((preset, idx) => {
            const isCredit = preset.targetExecPriceMicros < 0n;
            const limitAbsUsd = formatMicrosToDecimal(
              preset.targetExecPriceMicros < 0n ? -preset.targetExecPriceMicros : preset.targetExecPriceMicros,
            );
            const evRorText = Number.isFinite(preset.netReturnOnRiskPct)
              ? `${preset.netReturnOnRiskPct > 0 ? '+' : ''}${preset.netReturnOnRiskPct.toFixed(1)}%`
              : '—';
            const dte = preset.legs[0]?.dte;
            const exp = preset.legs[0]?.expiration ?? '—';
            return (
              <article
                key={`${preset.presetFamily}:${exp}:${String(idx)}`}
                className="grid gap-1.5 rounded border border-[var(--border-subtle)] bg-[var(--bg-app)] p-2.5 text-[11px] hover:border-sky-400/60"
              >
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <div className="font-semibold text-[12px] text-[var(--text-primary)]">
                      {presetFamilyLabel(preset.presetFamily)}
                    </div>
                    <div className="font-mono-num text-[10px] text-[var(--text-secondary)] tabular-nums">
                      {exp} ({dte !== undefined ? `${String(dte)}d` : '—'}) · {summarizePresetStrikes(preset)}
                    </div>
                  </div>
                  <span
                    className={
                      'rounded border px-1.5 py-0.5 font-mono-num text-[10px] font-bold tabular-nums ' +
                      (preset.rankingBasis === 'PHYSICAL_NET_EV_ON_RISK' && preset.netReturnOnRiskPct > 0
                        ? 'border-emerald-500/50 bg-emerald-950/40 text-emerald-300'
                        : 'border-[var(--border-subtle)] text-[var(--text-secondary)]')
                    }
                  >
                    EV/Riesgo {evRorText}
                  </span>
                </div>

                <dl className="grid grid-cols-3 gap-1.5 font-mono-num text-[10px] tabular-nums">
                  <div>
                    <dt className="text-[var(--text-secondary)]">{isCredit ? 'Crédito' : 'Débito'}</dt>
                    <dd className="font-semibold">${limitAbsUsd}</dd>
                  </div>
                  <div>
                    <dt className="text-[var(--text-secondary)]">Riesgo ({preset.optimalLots}L)</dt>
                    <dd className="font-semibold">${formatMicrosToDecimal(preset.maxRiskTotalMicros)}</dd>
                  </div>
                  <div>
                    <dt className="text-[var(--text-secondary)]">Fees RT</dt>
                    <dd className="font-semibold">
                      ${formatMicrosToDecimal(preset.roundTripFeesMicros)}
                      {Number.isFinite(preset.feeDragPct) ? ` (${preset.feeDragPct.toFixed(1)}%)` : ''}
                    </dd>
                  </div>
                </dl>

                <div className="flex flex-wrap items-center gap-1 text-[9px]">
                  {preset.rankingBasis === 'STRUCTURAL_LIQUIDITY_FALLBACK' && (
                    <span className="rounded border border-amber-500/40 px-1 py-0.5 text-amber-300">
                      Sin v2-2 · Ranking estructural
                    </span>
                  )}
                  {preset.outsidePhysicalConeP05P95 && (
                    <span className="rounded border border-sky-500/40 bg-sky-950/30 px-1 py-0.5 text-sky-300">
                      Fuera Cono v2-2
                    </span>
                  )}
                  {preset.respectsPutWall && (
                    <span className="rounded border border-emerald-500/40 px-1 py-0.5 text-emerald-300">
                      Bajo Put Wall
                    </span>
                  )}
                  {preset.respectsCallWall && (
                    <span className="rounded border border-emerald-500/40 px-1 py-0.5 text-emerald-300">
                      Sobre Call Wall
                    </span>
                  )}
                </div>

                <button
                  type="button"
                  className={action + ' mt-0.5 w-full border-sky-500/50 text-[11px]'}
                  onClick={() => {
                    onSelectPreset(preset);
                  }}
                >
                  Cargar {preset.optimalLots}L + Auto-Arm OCO
                </button>
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
