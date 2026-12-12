import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { parseOccSymbol } from '../../../../src/core/execution/occ';
import { parseDecimalToMicros } from '../../../../src/core/execution/decimalMicros';
import type { ComboPositionViewDto } from '../../../../src/core/execution/types';
import { alpacaExecClient } from '../../api/alpacaExecClient';
import {
  changeAlpacaMode, execErrorMessage, killAlpacaOrders, refreshAlpacaExec, useAlpacaExec, verifyAlpacaEnvironment,
} from '../../data/alpacaExecStore';
import {
  AlpacaMlegTicketBuilder, action, control, critical, panel, useAlpacaComboQuote,
} from './AlpacaMlegTicketBuilder';
import { AlpacaActiveOrders, AlpacaEnvironmentBadge, ComboCloseControls, ExecFeedback } from './AlpacaFloatingExecWindow';
import { ActiveWalkersPanel } from './ActiveWalkersPanel';
import { ExecutionJournalPanel } from './ExecutionJournalPanel';
import { SyntheticRulesPanel } from './SyntheticRulesPanel';
import { comboDte, formatExecValue, shortStrikeDistance } from './alpacaExecViewModel';

function LiveConfirmation({ onClose }: { readonly onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [verified, setVerified] = useState(false);
  const [phrase, setPhrase] = useState('');
  const busy = useAlpacaExec(s => s.busy);
  const env = useAlpacaExec(s => s.env);
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  useEffect(() => {
    if (env === 'LIVE') onClose();
  }, [env, onClose]);
  return <dialog ref={dialog} aria-labelledby="alpaca-live-title" onCancel={onClose}
    className={panel + ' m-auto max-w-[min(26rem,calc(100vw-24px))] p-4 text-[var(--text-primary)] backdrop:bg-black/60'}>
    <div className="grid gap-3">
      <h2 id="alpaca-live-title" className="font-bold text-red-400">Habilitar órdenes reales</h2>
      <label className="flex items-start gap-2 text-[13px]">
        <input type="checkbox" checked={verified} onChange={event => { setVerified(event.target.checked); }} />
        Confirmo que las órdenes se enviarán a mi cuenta real de Alpaca.
      </label>
      <label className="grid gap-1 text-[12px]">Escribí ENABLE_LIVE_TRADING
        <input className={control} autoComplete="off" spellCheck={false} value={phrase} disabled={!verified}
          onChange={event => { setPhrase(event.target.value); }} />
      </label>
      <ExecFeedback />
      <div className="flex justify-end gap-2">
        <button type="button" className={action} onClick={onClose}>Volver</button>
        <button type="button" className={critical} disabled={!verified || phrase !== 'ENABLE_LIVE_TRADING' || busy !== null}
          onClick={() => { void changeAlpacaMode('LIVE', phrase); }}>Habilitar LIVE</button>
      </div>
    </div>
  </dialog>;
}

function ComboMetadata({ combo }: { readonly combo: ComboPositionViewDto }) {
  const [label, setLabel] = useState(combo.label ?? '');
  const [basis, setBasis] = useState(combo.entryNetPriceSigned ?? '');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const env = useAlpacaExec(s => s.env);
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
      await alpacaExecClient.metadata(combo.strategyId, { label: label.trim() === '' ? null : label.trim(),
        ...(combo.source === 'HEURISTIC' ? { entryNetPriceSigned: basis === '' ? null : basis } : {}) });
      await refreshAlpacaExec();
    } catch (err) { setError(execErrorMessage(err)); }
    finally { setSaving(false); }
  };
  return <form className="flex flex-wrap items-end gap-2" key={env} onSubmit={event => { void save(event); }}>
    <label className="grid gap-1 text-[11px]">Nombre
      <input className={control} maxLength={128} value={label} onChange={event => { setLabel(event.target.value); }} />
    </label>
    {combo.source === 'HEURISTIC' && <label className="grid gap-1 text-[11px]">Entrada neta firmada
      <input className={control + ' w-28 font-mono-num'} inputMode="decimal" value={basis}
        onChange={event => { setBasis(event.target.value); }} />
    </label>}
    <button type="submit" className={action} disabled={saving}>{combo.source === 'HEURISTIC' ? 'Confirmar combo' : 'Guardar nombre'}</button>
    {error !== null && <span role="alert" className="text-[12px] text-red-400">{error}</span>}
  </form>;
}

function ComboDetails({ combo }: { readonly combo: ComboPositionViewDto }) {
  const quote = useAlpacaComboQuote(combo.legs, true);
  return <div className="grid gap-3 py-2">
    <table className="w-full text-left text-[12px]">
      <thead><tr className="text-[var(--text-secondary)]"><th>OCC</th><th>Intención de apertura</th><th>Strike</th><th>Bid</th><th>Ask</th></tr></thead>
      <tbody>{combo.legs.map((leg, index) => {
        const occ = parseOccSymbol(leg.symbol);
        const pricing = quote?.quotes[index];
        return <tr className="border-t border-[var(--border-subtle)] font-mono-num" key={leg.symbol}>
          <td>{leg.symbol}</td><td>{leg.side === 'buy' ? 'buy_to_open' : 'sell_to_open'} × {leg.ratioQty}</td>
          <td>{formatExecValue(occ === null ? null : Number(occ.strikeMicros) / 1e6)}</td>
          <td>{formatExecValue(pricing?.bid)}</td><td>{formatExecValue(pricing?.ask)}</td>
        </tr>;
      })}</tbody>
    </table>
    <ComboMetadata key={combo.source + ':' + (combo.label ?? '')} combo={combo} />
  </div>;
}

function ComboRows({ combo, expanded, toggle, now, spot }: {
  readonly combo: ComboPositionViewDto;
  readonly expanded: boolean;
  readonly toggle: () => void;
  readonly now: number;
  readonly spot: number | null;
}) {
  return <>
    <tr className="border-t border-[var(--border-subtle)] text-[12px]">
      <th scope="row" className="py-2 pr-3 text-left">
        <button type="button" className="cursor-pointer font-semibold hover:underline" aria-expanded={expanded} onClick={toggle}>
          {expanded ? '▾ ' : '▸ '}{combo.underlying} · {combo.label ?? combo.strategyType}
        </button>
      </th>
      <td><span className={'rounded border px-1 text-[10px] ' + (combo.source === 'HEURISTIC' ? 'border-amber-500/40 text-amber-400'
        : 'border-sky-400/40 text-sky-300')}>{combo.source}</span></td>
      <td className="font-mono-num">{combo.openQty}</td>
      <td className="font-mono-num">{formatExecValue(comboDte(combo.expiration, now))}</td>
      <td className="font-mono-num">{formatExecValue(shortStrikeDistance(combo, spot), '%')}</td>
      <td className="font-mono-num">{formatExecValue(combo.currentMidCloseDebit)} / {formatExecValue(combo.currentNaturalCloseDebit)}</td>
      <td className="font-mono-num">{formatExecValue(combo.unrealizedPnlMid)} / {formatExecValue(combo.unrealizedPnlNatural)}</td>
      <td className="font-mono-num">{formatExecValue(combo.creditCapturedPct, '%')}</td>
      <td className="py-2"><ComboCloseControls combo={combo} /></td>
    </tr>
    {expanded && <tr><td colSpan={9}><ComboDetails combo={combo} /></td></tr>}
  </>;
}

function useComboSpots(symbols: string): Readonly<Record<string, number | null>> {
  const [spots, setSpots] = useState<Readonly<Record<string, number | null>>>({});
  useEffect(() => {
    if (symbols === '') return;
    const ctrl = new AbortController();
    const refresh = async (): Promise<void> => {
      const entries = await Promise.all(symbols.split(',').map(async symbol => {
        try {
          const snapshot = await alpacaExecClient.underlying(symbol, ctrl.signal);
          return [symbol, snapshot.envelope?.snapshot?.metrics?.spot ?? snapshot.marketContext?.spot ?? null] as const;
        } catch { return [symbol, null] as const; }
      }));
      if (!ctrl.signal.aborted) setSpots(Object.fromEntries(entries));
    };
    void refresh();
    const timer = setInterval(() => { void refresh(); }, 15_000);
    return () => { ctrl.abort(); clearInterval(timer); };
  }, [symbols]);
  return spots;
}

export function AlpacaExecutionModule() {
  const env = useAlpacaExec(s => s.env);
  const account = useAlpacaExec(s => s.account);
  const positions = useAlpacaExec(s => s.positions);
  const rest = useAlpacaExec(s => s.rest);
  const ws = useAlpacaExec(s => s.ws);
  const health = useAlpacaExec(s => s.health);
  const busy = useAlpacaExec(s => s.busy);
  const floating = useAlpacaExec(s => s.windowMode);
  const [confirmLive, setConfirmLive] = useState(false);
  const [openCombo, setOpenCombo] = useState<string | null>(null);
  const spots = useComboSpots([...new Set(positions?.combos.map(combo => combo.underlying) ?? [])].sort().join(','));
  const now = Date.now();
  const metrics = [
    ['Equity', formatExecValue(account?.equity)], ['Cash', formatExecValue(account?.cash)],
    ['Buying Power', formatExecValue(account?.buyingPower)], ['Riesgo definido abierto', formatExecValue(account?.openDefinedRiskUsd)],
    ['Riesgo / Equity', formatExecValue(account?.openDefinedRiskPct, '%')],
  ] as const;
  return (
    <div className="grid gap-4" aria-label="Estación de Ejecución Alpaca">
      <section className={panel + ' grid gap-3 p-3'} aria-label="Cuenta y sesión">
        <div className="flex flex-wrap items-center gap-2">
          <AlpacaEnvironmentBadge env={env} />
          <button type="button" className={action} disabled={env === null || busy !== null || (env === 'PAPER' && !health?.isKillSwitchActive)}
            onClick={() => { void changeAlpacaMode('PAPER'); }}>PAPER</button>
          <button type="button" className={critical} disabled={env === null || busy !== null || health?.isLiveArmed === true}
            onClick={() => { setConfirmLive(true); }}>LIVE</button>
          <span className="font-mono-num text-[11px] text-[var(--text-secondary)]">
            REST {rest === 'online' ? 'conectado' : rest === 'offline' ? 'sin conexión' : '—'}
            {' · WS '}{ws === 'connected' ? health?.isSynchronized ? 'sincronizado' : 'conectado' : '—'}
          </span>
          <button type="button" className={critical + ' ml-auto'} disabled={env === null || busy === 'kill'}
            onClick={() => { void killAlpacaOrders(); }}>KILL SWITCH</button>
        </div>
        <dl className="grid grid-cols-2 gap-3 font-mono-num text-[12px] sm:grid-cols-5">
          {metrics.map(([label, value]) => <div key={label}><dt className="text-[var(--text-secondary)]">{label}</dt>
            <dd className="text-[15px] font-semibold tabular-nums">{value}</dd></div>)}
        </dl>
        {health?.isKillSwitchActive === true && <p role="status" className="text-[12px] text-red-400">Interruptor de emergencia activo.</p>}
        <ExecFeedback />
      </section>
      <section className={panel + ' grid gap-2 p-3'} aria-label="Posiciones agrupadas">
        <h2 className="font-semibold">Combos abiertos</h2>
        {positions === null ? <p>—</p> : positions.combos.length === 0 ? <p>Sin combos abiertos.</p> :
          <div className="overflow-x-auto">
            <table className="w-full min-w-[850px] text-left">
              <thead className="text-[11px] text-[var(--text-secondary)]"><tr>
                <th>Combo</th><th>Origen</th><th>Qty</th><th>DTE</th><th>Dist. strike corto</th>
                <th>Cierre Mid / Natural</th><th>P&L Mid / Natural</th><th>Crédito capturado</th><th>Cerrar</th>
              </tr></thead>
              <tbody>{positions.combos.map(combo => <ComboRows key={positions.env + '/' + combo.strategyId} combo={combo} now={now}
                spot={spots[combo.underlying] ?? null} expanded={openCombo === combo.strategyId}
                toggle={() => { setOpenCombo(current => current === combo.strategyId ? null : combo.strategyId); }} />)}</tbody>
            </table>
          </div>}
      </section>
      <SyntheticRulesPanel />
      <ExecutionJournalPanel changeEnv={requested => {
        if (requested === env) return;
        if (requested === 'LIVE') setConfirmLive(true);
        else void changeAlpacaMode('PAPER');
      }} />
      <div className="grid gap-3 lg:grid-cols-[2fr_1fr]">
        <section className={panel + ' min-w-0 space-y-3 p-3'} aria-label="Constructor de órdenes">
          <h2 className="font-semibold">Constructor Multi-Leg</h2>
          <AlpacaMlegTicketBuilder showPreview={floating !== 'EXPANDED'} />
        </section>
        <div className={panel + ' min-w-0 p-3'}><ActiveWalkersPanel /><AlpacaActiveOrders /></div>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <section className={panel + ' grid gap-2 p-3 text-[12px]'}>
          <h2 className="font-semibold">Colateral & Coberturas</h2>
          {positions === null ? <p>—</p> : positions.collateral.length === 0 ? <p>Sin colateral.</p>
            : positions.collateral.map(item => <p key={item.symbol} className="font-mono-num">
              {item.symbol} · {formatExecValue(item.signedQty)} · {formatExecValue(item.marketValue)}
            </p>)}
        </section>
        <section className={panel + ' grid gap-2 p-3 text-[12px]'}>
          <h2 className="font-semibold">Opciones sin Agrupar</h2>
          {positions === null ? <p>—</p> : positions.ungroupedOptions.length === 0 ? <p>Sin patas sueltas.</p>
            : positions.ungroupedOptions.map(item => <p key={item.symbol} className="font-mono-num text-amber-400">
              {item.symbol} · {formatExecValue(item.signedQty)} · Revisá cobertura
            </p>)}
        </section>
      </div>
      {confirmLive && <LiveConfirmation onClose={() => { setConfirmLive(false); }} />}
    </div>
  );
}
