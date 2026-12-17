import { lazy, Suspense, useMemo, useState } from 'react';
import type { LegIntentInput } from '../../../../src/core/execution/index';
import type { ExecChainRow } from '../../api/alpacaExecClient';
import type { OptionChainRow, OptionExpiryGroup } from '../../data/marketData';
import type { ArOptionsResponse } from '../../data/liveTypes';
import type { ChainBand, ChainMode } from '../options/chainReading';
import { action, panel } from './AlpacaMlegTicketBuilder';
import { canonicalOptionSymbol, comboDte } from './alpacaExecViewModel';
import {
  countDraftLegsByExpiry,
  detectDraftProtectionState,
  suggestProtectiveWingForDraft,
  type StructuralContextReading,
} from './execWorkstationViewModel';

const LazyCoupledChainBridge = lazy(() =>
  import('./ExecCoupledChainBridge').then((m) => ({ default: m.ExecCoupledChainBridge })),
);

export interface ExecExpiryChipMeta {
  readonly expirationDate: string;
  readonly daysToExpiry: number | null;
  readonly atmIvPct?: number | null;
  readonly forwardIvInverted?: boolean;
}

export interface InteractiveExecChainProps {
  readonly underlying: string;
  readonly activeExpiration: string;
  readonly expirations: readonly ExecExpiryChipMeta[];
  readonly rows: readonly ExecChainRow[];
  readonly liveOptions?: ArOptionsResponse;
  readonly draftLegs: readonly LegIntentInput[];
  readonly spot: number | null;
  readonly rateDec?: number;
  readonly structuralContext: StructuralContextReading | null;
  readonly loadingExpiry?: boolean;
  readonly onSelectExpiration: (expiration: string) => void;
  readonly onToggleLeg: (symbol: string, side: 'buy' | 'sell') => void;
  readonly onAdjustRatio: (symbol: string, delta: -1 | 1) => void;
  readonly onNudgeStrike: (symbol: string, direction: -1 | 1) => void;
  readonly onAddProtectiveWing: (wing: LegIntentInput) => void;
}

const CHAIN_MODES: readonly { readonly id: ChainMode; readonly label: string }[] = [
  { id: 'completa', label: 'Completa' },
  { id: 'griegas', label: 'Griegas' },
  { id: 'liquidez', label: 'Liquidez' },
];
const CHAIN_BANDS: readonly { readonly id: ChainBand; readonly label: string }[] = [
  { id: 1, label: '±1σ' },
  { id: 1.5, label: '±1.5σ' },
  { id: 2, label: '±2σ' },
  { id: null, label: 'Todas' },
];

function fmtPx(n: number | null | undefined): string {
  return n != null && Number.isFinite(n) && n >= 0 ? n.toFixed(2) : '—';
}

function fmtIv(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n) || n <= 0) return '—';
  const pct = n > 3 ? n : n * 100;
  return `${pct.toFixed(1)}%`;
}

function buildOptionExpiryGroupFromRows(
  expiration: string,
  dte: number,
  rows: readonly ExecChainRow[],
): OptionExpiryGroup {
  const byStrike = new Map<number, { call?: ExecChainRow; put?: ExecChainRow }>();
  for (const r of rows) {
    if (r.expirationDate !== expiration) continue;
    const prev = byStrike.get(r.strike) ?? {};
    if (r.contractType === 'call') prev.call = r;
    else prev.put = r;
    byStrike.set(r.strike, prev);
  }
  const chainRows: OptionChainRow[] = [...byStrike.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([strike, pair]) => {
      const c = pair.call;
      const p = pair.put;
      const toPctIv = (v: number | null | undefined): number =>
        v != null && Number.isFinite(v) && v > 0 ? (v > 3 ? v : v * 100) : Number.NaN;
      return {
        strike,
        callTicker: c?.ticker ?? '',
        callBid: c?.bid ?? Number.NaN,
        callAsk: c?.ask ?? Number.NaN,
        callLast: c?.last ?? c?.mid ?? Number.NaN,
        callVolume: c?.volume ?? Number.NaN,
        callVolumeLots: c?.volume ?? Number.NaN,
        callOpenInterest: c?.openInterest ?? Number.NaN,
        callIV: toPctIv(c?.iv ?? c?.impliedVolatility),
        callDelta: c?.delta ?? Number.NaN,
        callGamma: c?.gamma ?? Number.NaN,
        callTheta: c?.theta ?? Number.NaN,
        callVega: c?.vega ?? Number.NaN,
        putTicker: p?.ticker ?? '',
        putBid: p?.bid ?? Number.NaN,
        putAsk: p?.ask ?? Number.NaN,
        putLast: p?.last ?? p?.mid ?? Number.NaN,
        putVolume: p?.volume ?? Number.NaN,
        putVolumeLots: p?.volume ?? Number.NaN,
        putOpenInterest: p?.openInterest ?? Number.NaN,
        putIV: toPctIv(p?.iv ?? p?.impliedVolatility),
        putDelta: p?.delta ?? Number.NaN,
        putGamma: p?.gamma ?? Number.NaN,
        putTheta: p?.theta ?? Number.NaN,
        putVega: p?.vega ?? Number.NaN,
      };
    });

  return {
    id: expiration,
    label: expiration,
    expiryDate: expiration,
    daysToExpiry: Math.max(0, dte),
    loaded: chainRows.length > 0,
    rows: chainRows,
  };
}

export function InteractiveExecChain({
  underlying,
  activeExpiration,
  expirations,
  rows,
  liveOptions,
  draftLegs,
  spot,
  rateDec = 0.045,
  structuralContext,
  loadingExpiry = false,
  onSelectExpiration,
  onToggleLeg,
  onAdjustRatio,
  onNudgeStrike,
  onAddProtectiveWing,
}: InteractiveExecChainProps) {
  const [colMode, setColMode] = useState<ChainMode>('completa');
  const [band, setBand] = useState<ChainBand>(1.5);
  const nowMs = Date.now();

  const legCountsByExpiry = useMemo(() => countDraftLegsByExpiry(draftLegs), [draftLegs]);
  const protection = useMemo(() => detectDraftProtectionState(draftLegs), [draftLegs]);
  const protectiveWing = useMemo(
    () =>
      protection.status === 'UNCOVERED_SHORT_BUILDING'
        ? suggestProtectiveWingForDraft(draftLegs, rows, spot)
        : null,
    [protection.status, draftLegs, rows, spot],
  );

  const selectedLegsMap = useMemo(() => {
    const map: Record<string, { readonly side: 'buy' | 'sell'; readonly ratioQty: number }> = {};
    for (const leg of draftLegs) {
      const sym = canonicalOptionSymbol(leg.symbol);
      if (sym !== null) {
        map[sym] = { side: leg.side, ratioQty: leg.ratioQty };
      }
    }
    return map;
  }, [draftLegs]);

  const activeRows = useMemo(
    () => rows.filter((r) => activeExpiration === '' || r.expirationDate === activeExpiration),
    [rows, activeExpiration],
  );

  const strikePairs = useMemo(() => {
    const byStrike = new Map<number, { call?: ExecChainRow; put?: ExecChainRow }>();
    for (const r of activeRows) {
      const prev = byStrike.get(r.strike) ?? {};
      if (r.contractType === 'call') prev.call = r;
      else prev.put = r;
      byStrike.set(r.strike, prev);
    }
    return [...byStrike.entries()].sort((a, b) => a[0] - b[0]);
  }, [activeRows]);

  const expiryGroup = useMemo(() => {
    if (activeExpiration === '' || activeRows.length === 0) return null;
    const dte = comboDte(activeExpiration, nowMs) ?? 0;
    return buildOptionExpiryGroupFromRows(activeExpiration, dte, activeRows);
  }, [activeExpiration, activeRows, nowMs]);

  const canUseVirtualizedTable =
    typeof window !== 'undefined' &&
    expiryGroup !== null &&
    expiryGroup.rows.length > 0 &&
    spot !== null &&
    Number.isFinite(spot) &&
    spot > 0;

  return (
    <section className={panel + ' grid gap-2.5 p-3'} aria-label="Cadena Completa Interactiva de Opciones">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h3 className="text-[13px] font-semibold">
            Cadena Interactiva · {underlying || '—'}
          </h3>
          <span className="text-[11px] text-[var(--text-secondary)]">
            Clic en Bid = Venta · Ask = Compra (1..4 patas)
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <div className="flex gap-0.5" role="group" aria-label="Modo de columnas de cadena">
            {CHAIN_MODES.map((m) => (
              <button
                key={m.id}
                type="button"
                aria-pressed={colMode === m.id}
                className={
                  'rounded border px-1.5 py-0.5 text-[10px] ' +
                  (colMode === m.id
                    ? 'border-sky-400 bg-sky-950/50 text-sky-200'
                    : 'border-[var(--border-subtle)] text-[var(--text-secondary)]')
                }
                onClick={() => {
                  setColMode(m.id);
                }}
              >
                {m.label}
              </button>
            ))}
          </div>
          <div className="flex gap-0.5" role="group" aria-label="Banda de strikes por sigma">
            {CHAIN_BANDS.map((b) => (
              <button
                key={b.label}
                type="button"
                aria-pressed={band === b.id}
                className={
                  'rounded border px-1.5 py-0.5 font-mono-num text-[10px] tabular-nums ' +
                  (band === b.id
                    ? 'border-sky-400 bg-sky-950/50 text-sky-200'
                    : 'border-[var(--border-subtle)] text-[var(--text-secondary)]')
                }
                onClick={() => {
                  setBand(b.id);
                }}
              >
                {b.label}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Multi-Expiry Horizontal Strip */}
      <div
        className="flex gap-1.5 overflow-x-auto pb-1"
        role="tablist"
        aria-label="Tira Multi-Vencimiento"
      >
        {expirations.length === 0 ? (
          <span className="text-[11px] text-[var(--text-secondary)]">
            {underlying === '' ? 'Elegí un subyacente para cargar vencimientos.' : 'Sin vencimientos OPRA hidratados.'}
          </span>
        ) : (
          expirations.map((exp) => {
            const selected = exp.expirationDate === activeExpiration;
            const dteLabel = exp.daysToExpiry === 0 ? '0DTE' : exp.daysToExpiry !== null ? `${String(exp.daysToExpiry)}d` : '—';
            const legCount = legCountsByExpiry[exp.expirationDate] ?? 0;
            return (
              <button
                key={exp.expirationDate}
                type="button"
                role="tab"
                aria-selected={selected}
                className={
                  'flex shrink-0 flex-col items-start rounded border px-2.5 py-1 text-left font-mono-num text-[11px] tabular-nums transition-colors ' +
                  (selected
                    ? 'border-sky-400 bg-sky-950/50 text-sky-100'
                    : 'border-[var(--border-subtle)] bg-[var(--bg-app)] text-[var(--text-secondary)] hover:border-sky-400/50')
                }
                onClick={() => {
                  onSelectExpiration(exp.expirationDate);
                }}
              >
                <div className="flex items-center gap-1.5">
                  <strong className="text-[11px]">{dteLabel}</strong>
                  <span className="text-[10px] opacity-80">{exp.expirationDate.slice(5)}</span>
                  {exp.forwardIvInverted === true && (
                    <span className="rounded bg-amber-500/20 px-1 text-[9px] font-bold text-amber-300" title="Inversión de Forward IV (evento)">
                      INV
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-1.5 text-[10px]">
                  <span>IV {fmtIv(exp.atmIvPct)}</span>
                  {legCount > 0 && (
                    <span className="font-semibold text-emerald-300">• {legCount} {legCount === 1 ? 'pata' : 'patas'}</span>
                  )}
                </div>
              </button>
            );
          })
        )}
      </div>

      {/* Non-intrusive Defined-Risk Assistant */}
      {protection.status === 'UNCOVERED_SHORT_BUILDING' && (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-2 rounded border border-amber-500/50 bg-amber-950/30 px-2.5 py-1.5 text-[11px] text-amber-200"
        >
          <span>
            <strong>EN ARMADO · Pata corta sin cobertura:</strong> agregá un ala protectora comprada para habilitar riesgo definido.
          </span>
          {protectiveWing !== null && (
            <button
              type="button"
              className={action + ' border-amber-400/60 text-amber-100'}
              onClick={() => {
                onAddProtectiveWing(protectiveWing.wing);
              }}
            >
              + Sugerir ala protectora óptima (K {protectiveWing.strike}, ancho ${protectiveWing.widthUsd})
            </button>
          )}
        </div>
      )}

      {/* Coupled Option Chain Table (lazy-loaded VirtualizedOptionChainTable on client, SSR table fallback) */}
      {loadingExpiry ? (
        <p role="status" className="py-4 text-center text-[12px] text-[var(--text-secondary)]">
          Hidratando cadena OPRA del vencimiento {activeExpiration}…
        </p>
      ) : canUseVirtualizedTable ? (
        <Suspense
          fallback={
            <p role="status" className="py-4 text-center text-[12px] text-[var(--text-secondary)]">
              Cargando tabla virtualizada OPRA…
            </p>
          }
        >
          <LazyCoupledChainBridge
            instrument={underlying}
            expiryGroup={expiryGroup}
            liveOptions={liveOptions}
            spot={spot}
            rateDec={rateDec}
            colMode={colMode}
            band={band}
            execSelectedLegs={selectedLegsMap}
            onToggleLeg={onToggleLeg}
            onAdjustRatio={onAdjustRatio}
            onNudgeStrike={onNudgeStrike}
          />
        </Suspense>
      ) : strikePairs.length === 0 ? (
        <p className="rounded border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-4 text-center text-[12px] text-[var(--text-secondary)]">
          {activeExpiration === ''
            ? 'Seleccioná un vencimiento en la tira superior para ver Calls y Puts.'
            : 'Sin contratos disponibles para el vencimiento seleccionado.'}
        </p>
      ) : (
        <div className="max-h-96 overflow-auto rounded border border-[var(--border-subtle)] bg-[var(--bg-app)]">
          <table className="w-full text-center font-mono-num text-[11px] tabular-nums" aria-label={'Cadena acoplada ' + activeExpiration}>
            <thead className="sticky top-0 bg-[var(--bg-sidebar)] text-[10px] text-[var(--text-secondary)]">
              <tr>
                <th className="px-1.5 py-1">Δ C</th>
                <th className="px-1.5 py-1">IV C</th>
                <th className="px-1.5 py-1">Bid (Vender)</th>
                <th className="px-1.5 py-1">Ask (Comprar)</th>
                <th className="px-2 py-1 font-bold text-[var(--text-primary)]">Strike</th>
                <th className="px-1.5 py-1">Bid (Vender)</th>
                <th className="px-1.5 py-1">Ask (Comprar)</th>
                <th className="px-1.5 py-1">IV P</th>
                <th className="px-1.5 py-1">Δ P</th>
              </tr>
            </thead>
            <tbody>
              {strikePairs.map(([strike, pair]) => {
                const callSym = pair.call !== undefined ? canonicalOptionSymbol(pair.call.ticker) : null;
                const putSym = pair.put !== undefined ? canonicalOptionSymbol(pair.put.ticker) : null;
                const callSel = callSym !== null ? selectedLegsMap[callSym] : undefined;
                const putSel = putSym !== null ? selectedLegsMap[putSym] : undefined;
                const isPutWall = structuralContext?.putWall != null && Math.abs(structuralContext.putWall - strike) < 0.01;
                const isCallWall = structuralContext?.callWall != null && Math.abs(structuralContext.callWall - strike) < 0.01;
                const isZeroGamma = structuralContext?.zeroGamma != null && Math.abs(structuralContext.zeroGamma - strike) < 0.5;
                return (
                  <tr key={strike} className="border-t border-[var(--border-subtle)] hover:bg-sky-950/20">
                    <td className="px-1.5 py-1 text-[var(--text-secondary)]">
                      {pair.call?.delta != null && Number.isFinite(pair.call.delta) ? pair.call.delta.toFixed(2) : '—'}
                    </td>
                    <td className="px-1.5 py-1 text-[var(--text-secondary)]">
                      {fmtIv(pair.call?.iv ?? pair.call?.impliedVolatility)}
                    </td>
                    <td className={'px-1 py-1 ' + (callSel?.side === 'sell' ? 'bg-rose-950/45' : '')}>
                      <button
                        type="button"
                        disabled={callSym === null || !(pair.call?.bid != null && pair.call.bid > 0)}
                        className="rounded px-1.5 py-0.5 text-rose-300 hover:bg-rose-950/60 disabled:opacity-35"
                        aria-label={'Vender Call ' + String(strike)}
                        onClick={() => {
                          if (callSym !== null) onToggleLeg(callSym, 'sell');
                        }}
                      >
                        {fmtPx(pair.call?.bid)}
                      </button>
                    </td>
                    <td className={'px-1 py-1 ' + (callSel?.side === 'buy' ? 'bg-emerald-950/45' : '')}>
                      <button
                        type="button"
                        disabled={callSym === null || !(pair.call?.ask != null && pair.call.ask > 0)}
                        className="rounded px-1.5 py-0.5 text-emerald-300 hover:bg-emerald-950/60 disabled:opacity-35"
                        aria-label={'Comprar Call ' + String(strike)}
                        onClick={() => {
                          if (callSym !== null) onToggleLeg(callSym, 'buy');
                        }}
                      >
                        {fmtPx(pair.call?.ask)}
                      </button>
                    </td>
                    <td className="bg-[var(--bg-sidebar)]/60 px-2 py-1 font-bold text-[var(--text-primary)]">
                      <div className="flex flex-wrap items-center justify-center gap-1">
                        <span>{strike}</span>
                        {isPutWall && <span className="rounded bg-emerald-500/20 px-1 text-[8px] text-emerald-300">PW</span>}
                        {isCallWall && <span className="rounded bg-rose-500/20 px-1 text-[8px] text-rose-300">CW</span>}
                        {isZeroGamma && <span className="rounded bg-amber-500/20 px-1 text-[8px] text-amber-300">Zγ</span>}
                      </div>
                    </td>
                    <td className={'px-1 py-1 ' + (putSel?.side === 'sell' ? 'bg-rose-950/45' : '')}>
                      <button
                        type="button"
                        disabled={putSym === null || !(pair.put?.bid != null && pair.put.bid > 0)}
                        className="rounded px-1.5 py-0.5 text-rose-300 hover:bg-rose-950/60 disabled:opacity-35"
                        aria-label={'Vender Put ' + String(strike)}
                        onClick={() => {
                          if (putSym !== null) onToggleLeg(putSym, 'sell');
                        }}
                      >
                        {fmtPx(pair.put?.bid)}
                      </button>
                    </td>
                    <td className={'px-1 py-1 ' + (putSel?.side === 'buy' ? 'bg-emerald-950/45' : '')}>
                      <button
                        type="button"
                        disabled={putSym === null || !(pair.put?.ask != null && pair.put.ask > 0)}
                        className="rounded px-1.5 py-0.5 text-emerald-300 hover:bg-emerald-950/60 disabled:opacity-35"
                        aria-label={'Comprar Put ' + String(strike)}
                        onClick={() => {
                          if (putSym !== null) onToggleLeg(putSym, 'buy');
                        }}
                      >
                        {fmtPx(pair.put?.ask)}
                      </button>
                    </td>
                    <td className="px-1.5 py-1 text-[var(--text-secondary)]">
                      {fmtIv(pair.put?.iv ?? pair.put?.impliedVolatility)}
                    </td>
                    <td className="px-1.5 py-1 text-[var(--text-secondary)]">
                      {pair.put?.delta != null && Number.isFinite(pair.put.delta) ? pair.put.delta.toFixed(2) : '—'}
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
