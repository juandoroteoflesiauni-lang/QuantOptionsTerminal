import { useState } from 'react';
import type { FormEvent } from 'react';
import { parseDecimalToMicros } from '../../../../src/core/execution/decimalMicros';
import { parseOccSymbol } from '../../../../src/core/execution/occ';
import type { ComboPositionViewDto } from '../../../../src/core/execution/index';
import { alpacaExecClient, type ExecPortfolioAnalytics } from '../../api/alpacaExecClient';
import {
  createTrancheSplitRules,
  execErrorMessage,
  preloadScaleInDraft,
  previewComboClose,
  previewComboCloseQty,
  refreshAlpacaExec,
  toggleMutedPosition,
  useAlpacaExec,
  verifyAlpacaEnvironment,
} from '../../data/alpacaExecStore';
import { action, control, panel, useAlpacaComboQuote } from './AlpacaMlegTicketBuilder';
import {
  comboDte,
  formatExecValue,
  shortStrikeDistance,
  supportsMultiVenueSingleLeg,
} from './alpacaExecViewModel';
import {
  buildTrancheSplitRulePair,
  computeLotActionTargets,
  estimatePartialReduceMetrics,
  evaluateScaleInRiskCheck,
  formatSignedUsd,
} from './execPortfolioViewModel';

function ComboMetadataEditor({ combo }: { readonly combo: ComboPositionViewDto }) {
  const [label, setLabel] = useState(combo.label ?? '');
  const [basis, setBasis] = useState(combo.entryNetPriceSigned ?? '');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const env = useAlpacaExec((s) => s.env);
  const save = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (saving || env === null) return;
    if (basis !== '' && parseDecimalToMicros(basis) === null) {
      setError('Ingresá un precio neto decimal válido.');
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await verifyAlpacaEnvironment(env);
      await alpacaExecClient.metadata(combo.strategyId, {
        label: label.trim() === '' ? null : label.trim(),
        ...(combo.source === 'HEURISTIC' ? { entryNetPriceSigned: basis === '' ? null : basis } : {}),
      });
      await refreshAlpacaExec();
    } catch (err) {
      setError(execErrorMessage(err));
    } finally {
      setSaving(false);
    }
  };
  return (
    <form className="flex flex-wrap items-end gap-2" key={env} onSubmit={(event) => { void save(event); }}>
      <label className="grid gap-1 text-[11px]">
        Nombre
        <input className={control} maxLength={128} value={label} onChange={(event) => { setLabel(event.target.value); }} />
      </label>
      {combo.source === 'HEURISTIC' && (
        <label className="grid gap-1 text-[11px]">
          Entrada neta firmada
          <input
            className={control + ' w-28 font-mono-num'}
            inputMode="decimal"
            value={basis}
            onChange={(event) => { setBasis(event.target.value); }}
          />
        </label>
      )}
      <button type="submit" className={action} disabled={saving}>
        {combo.source === 'HEURISTIC' ? 'Confirmar combo' : 'Guardar nombre'}
      </button>
      {error !== null && <span role="alert" className="text-[12px] text-red-400">{error}</span>}
    </form>
  );
}

function ComboExpandedDetails({
  combo,
  onSelectRoll,
}: {
  readonly combo: ComboPositionViewDto;
  readonly onSelectRoll: (combo: ComboPositionViewDto) => void;
}) {
  const venue = useAlpacaExec((s) => s.venue);
  const busy = useAlpacaExec((s) => s.busy);
  const kill = useAlpacaExec((s) => s.health?.isKillSwitchActive === true);
  const account = useAlpacaExec((s) => s.account);
  const quote = useAlpacaComboQuote(combo.legs, true, supportsMultiVenueSingleLeg(venue) ? 1 : 2);
  const targets = computeLotActionTargets(combo.openQty);
  const [customK, setCustomK] = useState<number>(Math.max(1, Math.min(combo.openQty, targets.qty50Pct ?? 1)));
  const safeK = Math.max(1, Math.min(combo.openQty, customK));
  const est = estimatePartialReduceMetrics(combo, safeK);
  const splitPair = buildTrancheSplitRulePair(combo);

  const availNum = account?.availableFundsUsd != null ? Number(account.availableFundsUsd) : null;
  const nlvNum = account?.netLiquidationUsd != null ? Number(account.netLiquidationUsd) : (account?.equity != null ? Number(account.equity) : null);
  const riskNum = account?.openDefinedRiskUsd != null ? Number(account.openDefinedRiskUsd) : null;
  const scaleCheck = evaluateScaleInRiskCheck({
    combo,
    qtyToAdd: 1,
    availableFundsUsd: availNum !== null && Number.isFinite(availNum) ? availNum : null,
    nlvUsd: nlvNum !== null && Number.isFinite(nlvNum) ? nlvNum : null,
    openDefinedRiskUsd: riskNum !== null && Number.isFinite(riskNum) ? riskNum : null,
  });

  const disabled = busy !== null || kill;

  return (
    <div className="grid gap-3 rounded border border-[var(--border-subtle)] bg-[var(--bg-app)] p-2.5">
      <div className="flex flex-wrap items-center gap-2 border-b border-[var(--border-subtle)] pb-2 text-[11px]">
        <span className="font-semibold text-[var(--text-primary)]">Gestión Dinámica de Lotes ({combo.openQty} abiertos):</span>
        <button
          type="button"
          className={action}
          disabled={disabled || scaleCheck.status === 'EXCEEDS_FUNDS'}
          title={scaleCheck.message}
          onClick={() => { preloadScaleInDraft(combo, 1); }}
        >
          +1 Lote (Scale-In)
        </button>
        <span
          className={
            'rounded border px-1.5 py-0.5 font-mono-num text-[10px] ' +
            (scaleCheck.status === 'FIT'
              ? 'border-emerald-500/40 bg-emerald-950/30 text-emerald-300'
              : scaleCheck.status === 'WARN_CONCENTRATION'
                ? 'border-amber-500/50 bg-amber-950/30 text-amber-300'
                : scaleCheck.status === 'EXCEEDS_FUNDS'
                  ? 'border-red-500/60 bg-red-950/40 text-red-300'
                  : 'border-[var(--border-subtle)] text-[var(--text-secondary)]')
          }
        >
          {scaleCheck.message}
        </span>

        {targets.canSplitTranches && splitPair.ok && splitPair.tp1Fields !== undefined && splitPair.runnerFields !== undefined && (
          <button
            type="button"
            className={action + ' border-sky-500/50 text-sky-300'}
            disabled={disabled || venue === 'ALPACA_PAPER'}
            title={
              venue === 'ALPACA_PAPER'
                ? 'TRAILING_TP parcial disponible en LOCAL_SIM e IBKR.'
                : `Arma TP1 (${String(splitPair.tp1Qty)}L) + Runner Trailing (${String(splitPair.runnerQty)}L)`
            }
            onClick={() => {
              if (splitPair.tp1Fields !== undefined && splitPair.runnerFields !== undefined) {
                void createTrancheSplitRules(splitPair.tp1Fields, splitPair.runnerFields);
              }
            }}
          >
            Dividir en 2 Tramos (TP1 {splitPair.tp1Qty}L + Runner {splitPair.runnerQty}L)
          </button>
        )}

        <button
          type="button"
          className={action + ' ml-auto border-violet-400/50 text-violet-200'}
          disabled={disabled}
          onClick={() => { onSelectRoll(combo); }}
        >
          Roll ↻ (Antes vs. Después)
        </button>
      </div>

      {combo.openQty >= 2 && (
        <div className="flex flex-wrap items-center gap-2 text-[11px]">
          <label className="flex items-center gap-1.5 font-mono-num tabular-nums">
            <span className="text-[var(--text-secondary)]">Cerrar exacto K de {combo.openQty}:</span>
            <input
              type="number"
              min={1}
              max={combo.openQty}
              step={1}
              aria-label={`Cantidad exacta K a cerrar para ${combo.underlying}`}
              className={control + ' w-16 font-mono-num tabular-nums'}
              value={safeK}
              onChange={(event) => {
                const parsed = Number.parseInt(event.target.value, 10);
                if (Number.isSafeInteger(parsed)) setCustomK(Math.max(1, Math.min(combo.openQty, parsed)));
              }}
            />
          </label>
          <button
            type="button"
            className={action}
            disabled={disabled}
            onClick={() => { void previewComboCloseQty(combo.strategyId, safeK, 'NATURAL'); }}
          >
            Previsualizar cierre {safeK} de {combo.openQty}
          </button>
          <span className="font-mono-num text-[var(--text-secondary)] tabular-nums">
            P&amp;L est. tramo: <strong className="text-[var(--text-primary)]">{formatSignedUsd(est.estimatedRealizedPnlNaturalUsd)}</strong>
            {' · '}Remanente: <strong>{est.remainingQty}</strong> lote{est.remainingQty === 1 ? '' : 's'}
          </span>
        </div>
      )}

      <table className="w-full text-left text-[12px]">
        <thead>
          <tr className="text-[var(--text-secondary)]">
            <th>OCC</th>
            <th>Intención de apertura</th>
            <th>Strike</th>
            <th>Bid</th>
            <th>Ask</th>
          </tr>
        </thead>
        <tbody>
          {combo.legs.map((leg, index) => {
            const occ = parseOccSymbol(leg.symbol);
            const pricing = quote?.quotes[index];
            return (
              <tr className="border-t border-[var(--border-subtle)] font-mono-num" key={leg.symbol}>
                <td>{leg.symbol}</td>
                <td>{leg.side === 'buy' ? 'buy_to_open' : 'sell_to_open'} × {leg.ratioQty}</td>
                <td>{formatExecValue(occ === null ? null : Number(occ.strikeMicros) / 1e6)}</td>
                <td>{formatExecValue(pricing?.bid)}</td>
                <td>{formatExecValue(pricing?.ask)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <ComboMetadataEditor key={combo.source + ':' + (combo.label ?? '')} combo={combo} />
    </div>
  );
}

export interface LiveStrategyPositionManagerProps {
  readonly combos: readonly ComboPositionViewDto[] | null;
  readonly envKey: string;
  readonly now: number;
  readonly spots: Readonly<Record<string, number | null>>;
  readonly analytics: ExecPortfolioAnalytics | null;
  readonly mutedIds: readonly string[];
  readonly onOpenRollModal: (combo: ComboPositionViewDto) => void;
  readonly onToggleMute?: (strategyId: string) => void;
}

export function LiveStrategyPositionManager({
  combos,
  envKey,
  now,
  spots,
  analytics,
  mutedIds,
  onOpenRollModal,
  onToggleMute,
}: LiveStrategyPositionManagerProps) {
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const busy = useAlpacaExec((s) => s.busy);
  const kill = useAlpacaExec((s) => s.health?.isKillSwitchActive === true);
  const mutedSet = new Set(mutedIds);
  const harvestById = new Map((analytics?.thetaHarvest ?? []).map((h) => [h.strategyId, h]));
  const disabled = busy !== null || kill;

  return (
    <section className={panel + ' grid gap-2 p-3'} aria-label="Posiciones agrupadas">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-semibold">Combos abiertos · Gestor Dinámico de Lotes y Roll</h2>
        {mutedIds.length > 0 && (
          <span className="rounded border border-amber-500/50 bg-amber-950/30 px-2 py-0.5 font-mono-num text-[11px] text-amber-200">
            Sandbox activo · {mutedIds.length} combo{mutedIds.length === 1 ? '' : 's'} muteado{mutedIds.length === 1 ? '' : 's'} en Stress Matrix
          </span>
        )}
      </div>

      {combos === null ? (
        <p>—</p>
      ) : combos.length === 0 ? (
        <p>Sin combos abiertos.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[980px] text-left">
            <thead className="text-[11px] text-[var(--text-secondary)]">
              <tr>
                <th className="w-10">Mute</th>
                <th>Combo</th>
                <th>Origen</th>
                <th>Qty</th>
                <th>DTE</th>
                <th>Dist. strike corto</th>
                <th>Cierre Mid / Natural</th>
                <th>P&amp;L Mid / Natural</th>
                <th>Crédito capturado</th>
                <th>Lotes · Tramos · Roll</th>
              </tr>
            </thead>
            <tbody>
              {combos.map((combo) => {
                const expanded = expandedId === combo.strategyId;
                const isMuted = mutedSet.has(combo.strategyId);
                const harvest = harvestById.get(combo.strategyId);
                const targets = computeLotActionTargets(combo.openQty);
                return (
                  <tr
                    key={envKey + '/' + combo.strategyId}
                    className={
                      'border-t border-[var(--border-subtle)] text-[12px] ' +
                      (isMuted ? 'opacity-60' : '')
                    }
                  >
                    <td className="py-2 pr-2">
                      <input
                        type="checkbox"
                        checked={isMuted}
                        aria-label={`Simular cierre (Mute) de ${combo.underlying} ${combo.label ?? combo.strategyType}`}
                        title="Simular cierre en Matriz de Estrés sin enviar orden real"
                        onChange={() => {
                          if (onToggleMute !== undefined) onToggleMute(combo.strategyId);
                          else void toggleMutedPosition(combo.strategyId);
                        }}
                      />
                    </td>
                    <th scope="row" className="py-2 pr-3 text-left">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          className="cursor-pointer font-semibold hover:underline"
                          aria-expanded={expanded}
                          onClick={() => {
                            setExpandedId((cur) => (cur === combo.strategyId ? null : combo.strategyId));
                          }}
                        >
                          {expanded ? '▾ ' : '▸ '}{combo.underlying} · {combo.label ?? combo.strategyType}
                        </button>
                        {harvest?.signal === 'HARVEST_NOW' && (
                          <span className="rounded border border-emerald-400/60 bg-emerald-950/50 px-1.5 py-0.5 font-mono-num text-[10px] font-bold text-emerald-300">
                            COSECHAR
                          </span>
                        )}
                        {harvest?.signal === 'WATCH_HARVEST' && (
                          <span className="rounded border border-amber-400/50 bg-amber-950/40 px-1.5 py-0.5 font-mono-num text-[10px] font-semibold text-amber-300">
                            VIGILAR
                          </span>
                        )}
                      </div>
                      {expanded && (
                        <div className="mt-2 font-normal">
                          <ComboExpandedDetails combo={combo} onSelectRoll={onOpenRollModal} />
                        </div>
                      )}
                    </th>
                    <td>
                      <span
                        className={
                          'rounded border px-1 text-[10px] ' +
                          (combo.source === 'HEURISTIC'
                            ? 'border-amber-500/40 text-amber-400'
                            : 'border-sky-400/40 text-sky-300')
                        }
                      >
                        {combo.source}
                      </span>
                    </td>
                    <td className="font-mono-num tabular-nums">{combo.openQty}</td>
                    <td className="font-mono-num tabular-nums">{formatExecValue(comboDte(combo.expiration, now))}</td>
                    <td className="font-mono-num tabular-nums">{formatExecValue(shortStrikeDistance(combo, spots[combo.underlying] ?? null), '%')}</td>
                    <td className="font-mono-num tabular-nums">
                      {formatExecValue(combo.currentMidCloseDebit)} / {formatExecValue(combo.currentNaturalCloseDebit)}
                    </td>
                    <td className="font-mono-num tabular-nums">
                      {formatExecValue(combo.unrealizedPnlMid)} / {formatExecValue(combo.unrealizedPnlNatural)}
                    </td>
                    <td className="font-mono-num tabular-nums">{formatExecValue(combo.creditCapturedPct, '%')}</td>
                    <td className="py-2">
                      <div className="flex flex-wrap items-center gap-1">
                        <button
                          type="button"
                          className={action}
                          disabled={disabled}
                          title="Precargar +1 lote adicional en el constructor"
                          onClick={() => { preloadScaleInDraft(combo, 1); }}
                        >
                          +1
                        </button>
                        {targets.canDecrementOne && (
                          <button
                            type="button"
                            className={action}
                            disabled={disabled}
                            title="Reducir exactamente 1 lote"
                            onClick={() => { void previewComboCloseQty(combo.strategyId, 1, 'NATURAL'); }}
                          >
                            -1
                          </button>
                        )}
                        {targets.qty25Pct !== null && (
                          <button
                            type="button"
                            className={action}
                            disabled={disabled}
                            onClick={() => { void previewComboCloseQty(combo.strategyId, targets.qty25Pct!, 'NATURAL'); }}
                          >
                            25 %
                          </button>
                        )}
                        <button
                          type="button"
                          className={action}
                          disabled={combo.openQty < 2 || disabled}
                          onClick={() => { void previewComboClose(combo.strategyId, 50); }}
                        >
                          Cerrar 50 %
                        </button>
                        <button
                          type="button"
                          className={action}
                          disabled={combo.openQty < 1 || disabled}
                          onClick={() => { void previewComboClose(combo.strategyId, 100); }}
                        >
                          Cerrar 100 %
                        </button>
                        <button
                          type="button"
                          className={action + ' border-violet-400/50 text-violet-200'}
                          disabled={disabled}
                          onClick={() => { onOpenRollModal(combo); }}
                        >
                          Roll ↻
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
