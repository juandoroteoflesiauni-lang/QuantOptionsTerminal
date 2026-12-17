import { useEffect, useMemo, useRef, useState } from 'react';
import type { AtomicRollPacketSpec, ComboPositionViewDto, ExchangeFeeProfile } from '../../../../src/core/execution/index';
import { alpacaExecClient, type ExecChainRow, type ExecComboQuote } from '../../api/alpacaExecClient';
import {
  previewAtomicRollPacket,
  previewComboClose,
  useAlpacaExec,
} from '../../data/alpacaExecStore';
import { action, critical, panel } from './AlpacaMlegTicketBuilder';
import {
  buildRollCandidatesForCombo,
  formatSignedUsd,
  type RollComparisonRow,
  type RollFilterTab,
} from './execPortfolioViewModel';

export interface StrategyRollModalProps {
  readonly combo: ComboPositionViewDto;
  readonly spot: number | null;
  readonly nowMs?: number;
  readonly atomicRollSupportedOverride?: boolean;
  readonly candidatesOverride?: readonly RollComparisonRow[];
  readonly ssrInline?: boolean;
  readonly onClose: () => void;
  readonly onPreviewAtomicRoll?: (packet: AtomicRollPacketSpec, combo: ComboPositionViewDto) => void;
  readonly onFallbackSequentialClose?: (strategyId: string) => void;
}

const ROLL_TABS: readonly { readonly id: RollFilterTab; readonly label: string }[] = [
  { id: 'ALL', label: 'Todas' },
  { id: 'ROLL_OUT', label: 'Roll Out (+7d / +14d / Próx. Vto)' },
  { id: 'ROLL_UNTESTED_SIDE', label: 'Roll Untested Side (IC)' },
  { id: 'ROLL_STRIKE_DEFEND', label: 'Roll Strike Defender ↑/↓' },
];

export function StrategyRollModal({
  combo,
  spot,
  nowMs,
  atomicRollSupportedOverride,
  candidatesOverride,
  ssrInline = false,
  onClose,
  onPreviewAtomicRoll,
  onFallbackSequentialClose,
}: StrategyRollModalProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const venue = useAlpacaExec((s) => s.venue);
  const storeAtomicRoll = useAlpacaExec((s) => s.atomicRollSupported);
  const account = useAlpacaExec((s) => s.account);
  const simConfig = useAlpacaExec((s) => s.simConfig);
  const busy = useAlpacaExec((s) => s.busy);
  const kill = useAlpacaExec((s) => s.health?.isKillSwitchActive === true);

  const [filterTab, setFilterTab] = useState<RollFilterTab>('ALL');
  const [loading, setLoading] = useState(false);
  const [chainByExpiry, setChainByExpiry] = useState<Readonly<Record<string, readonly ExecChainRow[]>>>({});
  const [comboQuote, setComboQuote] = useState<ExecComboQuote | null>(null);
  const [resolvedSpot, setResolvedSpot] = useState<number | null>(spot);

  const effectiveAtomicRoll =
    atomicRollSupportedOverride !== undefined
      ? atomicRollSupportedOverride
      : storeAtomicRoll !== undefined
        ? storeAtomicRoll
        : venue !== 'ALPACA_PAPER';

  useEffect(() => {
    if (ssrInline || typeof window === 'undefined') return;
    dialogRef.current?.showModal();
  }, [ssrInline]);

  useEffect(() => {
    if (candidatesOverride !== undefined || typeof window === 'undefined') return;
    const ctrl = new AbortController();
    setLoading(true);
    void (async () => {
      try {
        const [snap, quote] = await Promise.all([
          alpacaExecClient.underlying(combo.underlying, ctrl.signal).catch(() => null),
          alpacaExecClient.quotes(combo.legs, ctrl.signal).catch(() => null),
        ]);
        if (ctrl.signal.aborted) return;
        setComboQuote(quote);
        const snapSpot = snap?.envelope?.snapshot?.metrics?.spot ?? snap?.marketContext?.spot ?? spot;
        setResolvedSpot(snapSpot ?? null);

        const expList = (snap?.optionsChain?.availableExpirations ?? [])
          .map((e) => e.expirationDate)
          .filter((d) => d >= combo.expiration);
        const toFetch = Array.from(new Set([combo.expiration, ...expList.slice(0, 4)])).slice(0, 4);

        const initialMap: Record<string, readonly ExecChainRow[]> = {};
        for (const row of snap?.volSurfaceSummary?.contracts ?? []) {
          const list = (initialMap[row.expirationDate] ?? []) as ExecChainRow[];
          list.push(row);
          initialMap[row.expirationDate] = list;
        }

        const missing = toFetch.filter((e) => initialMap[e] === undefined);
        const fetched = await Promise.all(
          missing.map(async (exp) => {
            try {
              const res = await alpacaExecClient.chain(combo.underlying, exp, ctrl.signal);
              return [exp, res.contracts] as const;
            } catch {
              return [exp, [] as readonly ExecChainRow[]] as const;
            }
          }),
        );
        if (ctrl.signal.aborted) return;
        for (const [exp, rows] of fetched) {
          if (rows.length > 0) initialMap[exp] = rows;
        }
        setChainByExpiry(initialMap);
      } finally {
        if (!ctrl.signal.aborted) setLoading(false);
      }
    })();
    return () => {
      ctrl.abort();
    };
  }, [candidatesOverride, combo.expiration, combo.legs, combo.underlying, spot]);

  const effectiveNow = nowMs ?? Date.now();
  const tradeDate = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(effectiveNow);

  const allCandidates = useMemo<readonly RollComparisonRow[]>(() => {
    if (candidatesOverride !== undefined) return candidatesOverride;
    const bp = account?.availableFundsUsd ?? account?.buyingPower;
    const eq = account?.netLiquidationUsd ?? account?.equity;
    const profile: ExchangeFeeProfile = simConfig?.exchangeProfile ?? 'PRO_RATA_NEUTRAL';
    return buildRollCandidatesForCombo({
      combo,
      currentComboQuote: comboQuote,
      chainByExpiry,
      spot: resolvedSpot,
      nowMs: effectiveNow,
      tradeDate,
      buyingPowerUsd: bp != null ? Number(bp) : null,
      equityUsd: eq != null ? Number(eq) : null,
      exchangeProfile: profile,
    });
  }, [
    candidatesOverride,
    account?.availableFundsUsd,
    account?.buyingPower,
    account?.netLiquidationUsd,
    account?.equity,
    simConfig?.exchangeProfile,
    combo,
    comboQuote,
    chainByExpiry,
    resolvedSpot,
    effectiveNow,
    tradeDate,
  ]);

  const visibleCandidates = useMemo(
    () => (filterTab === 'ALL' ? allCandidates : allCandidates.filter((c) => c.rollKind === filterTab)),
    [allCandidates, filterTab],
  );

  const disabled = busy !== null || kill;

  const triggerPacket = (packet: AtomicRollPacketSpec): void => {
    if (onPreviewAtomicRoll !== undefined) {
      onPreviewAtomicRoll(packet, combo);
    } else {
      void previewAtomicRollPacket(packet, combo.underlying, combo.strategyType, 'DAY');
      onClose();
    }
  };

  const triggerSequentialClose = (): void => {
    if (onFallbackSequentialClose !== undefined) {
      onFallbackSequentialClose(combo.strategyId);
    } else {
      void previewComboClose(combo.strategyId, 100);
      onClose();
    }
  };

  const body = (
    <div className="grid gap-3">
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-2">
        <div>
          <h2 id="exec-roll-modal-title" className="text-[14px] font-bold">
            Asistente de Roll Atómico · {combo.underlying} ({combo.label ?? combo.strategyType})
          </h2>
          <p className="font-mono-num text-[11px] text-[var(--text-secondary)] tabular-nums">
            Posición actual: {combo.openQty} lote{combo.openQty === 1 ? '' : 's'} · Vto {combo.expiration} · Venue {venue}
          </p>
        </div>
        <button type="button" className={action} onClick={onClose}>
          Cerrar ×
        </button>
      </header>

      {!effectiveAtomicRoll && (
        <div
          role="alert"
          className="rounded border border-amber-500/60 bg-amber-950/40 px-3 py-2 text-[12px] text-amber-200"
        >
          <strong>Roll atómico no soportado en {venue}:</strong> Alpaca rechaza paquetes mixtos <code>ROLL</code> (<code>409 ATOMIC_ROLL_UNSUPPORTED_ON_VENUE</code>). Usá el fallback secuencial asistido (Cerrar 100 % → Abrir nuevo vencimiento) o cambiá a <code>LOCAL_SIM</code> / <code>IBKR</code>.
        </div>
      )}

      <div className="flex flex-wrap gap-1" role="group" aria-label="Tipo de Roll">
        {ROLL_TABS.map((t) => {
          const active = filterTab === t.id;
          return (
            <button
              key={t.id}
              type="button"
              aria-pressed={active}
              className={
                'rounded border px-2 py-1 text-[11px] font-medium ' +
                (active
                  ? 'border-violet-400 bg-violet-950/50 text-violet-200'
                  : 'border-[var(--border-subtle)] bg-[var(--bg-app)] text-[var(--text-secondary)]')
              }
              onClick={() => { setFilterTab(t.id); }}
            >
              {t.label}
            </button>
          );
        })}
      </div>

      {loading ? (
        <p className="text-[12px] text-[var(--text-secondary)]">
          Evaluando candidatos de Roll en cadena multi-vencimiento OPRA…
        </p>
      ) : visibleCandidates.length === 0 ? (
        <p className="rounded border border-[var(--border-subtle)] bg-[var(--bg-app)] p-3 text-[12px] text-[var(--text-secondary)]">
          Sin candidatos de Roll líquidos con riesgo definido válido para esta pestaña en los vencimientos hidratados.
        </p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[780px] text-left text-[12px]" aria-label="Comparativa Antes vs. Después del Roll">
            <thead className="text-[11px] text-[var(--text-secondary)]">
              <tr>
                <th>Plan de Roll</th>
                <th>Antes (Actual)</th>
                <th>Después (Objetivo)</th>
                <th>Flujo Neto</th>
                <th>Fees IBKR</th>
                <th>Neto Post-Fees</th>
                <th>Riesgo Post-Roll</th>
                <th>Ejecución</th>
              </tr>
            </thead>
            <tbody>
              {visibleCandidates.map((row) => (
                <tr key={row.id} className="border-t border-[var(--border-subtle)] align-top">
                  <td className="py-2 pr-2">
                    <div className="font-semibold">{row.label}</div>
                    <span
                      className={
                        'mt-0.5 inline-block rounded border px-1.5 py-0.5 font-mono-num text-[10px] ' +
                        (row.executionMode === 'ATOMIC_SINGLE_BAG'
                          ? 'border-emerald-500/50 bg-emerald-950/30 text-emerald-300'
                          : 'border-sky-500/50 bg-sky-950/30 text-sky-300')
                      }
                    >
                      {row.executionMode === 'ATOMIC_SINGLE_BAG'
                        ? `BAG Atómico · ${String(row.transitionLegCount)} patas`
                        : 'IC Por Ala Atómico · 2×4 patas'}
                    </span>
                  </td>
                  <td className="py-2 pr-2 font-mono-num text-[11px] tabular-nums">
                    <div>{row.currentLegsSummary}</div>
                    <div className="text-[var(--text-secondary)]">
                      {row.currentExpiration} ({row.currentDte ?? '—'}d)
                    </div>
                  </td>
                  <td className="py-2 pr-2 font-mono-num text-[11px] tabular-nums">
                    <div className="text-sky-200">{row.targetLegsSummary}</div>
                    <div className="text-[var(--text-secondary)]">
                      {row.targetExpiration} ({row.targetDte ?? '—'}d)
                    </div>
                  </td>
                  <td className="py-2 pr-2 font-mono-num tabular-nums">
                    <div className={row.priceType === 'CREDIT' ? 'font-semibold text-emerald-400' : 'font-semibold text-amber-300'}>
                      {row.priceType === 'CREDIT' ? 'CRÉDITO' : 'DÉBITO'} ${Math.abs(row.netRollPerUnitUsd).toFixed(2)}/u
                    </div>
                    <div className="text-[11px] text-[var(--text-secondary)]">
                      {formatSignedUsd(row.netRollCashFlowUsd)}
                    </div>
                  </td>
                  <td className="py-2 pr-2 font-mono-num tabular-nums">${row.rollFeesUsd.toFixed(2)}</td>
                  <td
                    className={
                      'py-2 pr-2 font-mono-num font-semibold tabular-nums ' +
                      (row.netRollAfterFeesUsd >= 0 ? 'text-emerald-400' : 'text-amber-300')
                    }
                  >
                    {formatSignedUsd(row.netRollAfterFeesUsd)}
                  </td>
                  <td className="py-2 pr-2 font-mono-num tabular-nums">
                    {row.postRollMaxLossUsd !== null ? `$${row.postRollMaxLossUsd.toFixed(2)}` : 'Por ala (2×4)'}
                  </td>
                  <td className="py-2">
                    <div className="grid gap-1">
                      {row.executionMode === 'ATOMIC_SINGLE_BAG' ? (
                        <button
                          type="button"
                          className={action + ' border-emerald-500/60 text-emerald-300'}
                          disabled={disabled || !effectiveAtomicRoll}
                          onClick={() => {
                            const pkt = row.packets[0];
                            if (pkt !== undefined) triggerPacket(pkt);
                          }}
                        >
                          Previsualizar Roll Atómico (BAG)
                        </button>
                      ) : (
                        <>
                          <button
                            type="button"
                            className={action + ' border-sky-500/60 text-sky-300'}
                            disabled={disabled || !effectiveAtomicRoll}
                            onClick={() => {
                              const pkt = row.packets[0];
                              if (pkt !== undefined) triggerPacket(pkt);
                            }}
                          >
                            Roll Ala Put Atómico (1/2)
                          </button>
                          <button
                            type="button"
                            className={action + ' border-sky-500/60 text-sky-300'}
                            disabled={disabled || !effectiveAtomicRoll}
                            onClick={() => {
                              const pkt = row.packets[1];
                              if (pkt !== undefined) triggerPacket(pkt);
                            }}
                          >
                            Roll Ala Call Atómico (2/2)
                          </button>
                        </>
                      )}
                      {(!effectiveAtomicRoll || row.executionMode === 'ATOMIC_WING_PAIR') && (
                        <button
                          type="button"
                          className={critical}
                          disabled={disabled}
                          onClick={triggerSequentialClose}
                        >
                          Fallback Secuencial (Cerrar 100 %)
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );

  if (ssrInline) {
    return (
      <section
        aria-labelledby="exec-roll-modal-title"
        className={panel + ' max-w-[min(64rem,calc(100vw-24px))] p-4 text-[var(--text-primary)]'}
      >
        {body}
      </section>
    );
  }

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby="exec-roll-modal-title"
      onCancel={onClose}
      className={panel + ' m-auto w-[min(64rem,calc(100vw-24px))] max-w-none p-4 text-[var(--text-primary)] backdrop:bg-black/65'}
    >
      {body}
    </dialog>
  );
}
