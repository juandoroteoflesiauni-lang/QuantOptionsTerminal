import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent, ReactNode } from 'react';
import type { BrokerVenue, ComboPositionViewDto } from '../../../../src/core/execution/index';
import {
  cancelAlpacaOrder, clearExecPreview, connectAlpacaExec, killAlpacaOrders, openAlpacaTicket, previewComboClose,
  previewComboCloseQty, refreshAlpacaExec, setFloatingMode,
  setFloatingPosition, useAlpacaExec,
} from '../../data/alpacaExecStore';
import { AlpacaMlegTicketBuilder, ExecPreviewPanel, action, control, critical, panel } from './AlpacaMlegTicketBuilder';
import { ActiveWalkersPanel } from './ActiveWalkersPanel';
import { SyntheticRulesPanel } from './SyntheticRulesPanel';
import {
  clampFloatingWindowPosition, formatExecValue, formatQueueStateLabel, projectPortfolioGreeksSummary,
  projectRegTMetrics,
} from './alpacaExecViewModel';

export function ExecFeedback() {
  const error = useAlpacaExec(s => s.error);
  const notice = useAlpacaExec(s => s.notice);
  return <>
    {error !== null && <p role="alert" className="text-[12px] text-red-400">{error}</p>}
    {notice !== null && <p role="status" className="text-[12px] text-emerald-400">{notice}</p>}
  </>;
}

export function ComboCloseControls({ combo }: { readonly combo: ComboPositionViewDto }) {
  const busy = useAlpacaExec(s => s.busy);
  const kill = useAlpacaExec(s => s.health?.isKillSwitchActive === true);
  const [customK, setCustomK] = useState(1);
  const safeK = Math.max(1, Math.min(combo.openQty, customK));
  const disabled = busy !== null || kill;
  return <span className="inline-flex flex-wrap items-center gap-1">
    {combo.openQty >= 2 && <button type="button" className={action} disabled={disabled}
      title="Reducir exactamente 1 lote"
      onClick={() => { void previewComboCloseQty(combo.strategyId, 1, 'NATURAL'); }}>-1</button>}
    {combo.openQty >= 3 && <>
      <input
        type="number"
        min={1}
        max={combo.openQty}
        step={1}
        aria-label={`Lotes K de ${String(combo.openQty)} a cerrar en Quick Desk`}
        className={control + ' w-12 px-1 py-0.5 font-mono-num text-[11px] tabular-nums'}
        value={safeK}
        onChange={event => {
          const parsed = Number.parseInt(event.target.value, 10);
          if (Number.isSafeInteger(parsed)) setCustomK(Math.max(1, Math.min(combo.openQty, parsed)));
        }}
      />
      <button type="button" className={action} disabled={disabled}
        onClick={() => { void previewComboCloseQty(combo.strategyId, safeK, 'NATURAL'); }}>
        Cerrar {safeK}/{combo.openQty}
      </button>
    </>}
    <button type="button" className={action} disabled={combo.openQty < 2 || disabled}
      onClick={() => { void previewComboClose(combo.strategyId, 50); }}>Cerrar 50 %</button>
    <button type="button" className={action} disabled={combo.openQty < 1 || disabled}
      onClick={() => { void previewComboClose(combo.strategyId, 100); }}>Cerrar 100 %</button>
  </span>;
}

export function AlpacaActiveOrders() {
  const orders = useAlpacaExec(s => s.orders);
  const walkers = useAlpacaExec(s => s.walkers);
  const cobByOrderId = useAlpacaExec(s => s.cobByOrderId);
  const busy = useAlpacaExec(s => s.busy);
  return <section className="grid gap-2" aria-label="Órdenes activas">
    <h3 className="font-semibold">Órdenes activas</h3>
    {orders === null ? <p>—</p> : orders.length === 0 ? <p className="text-[12px] text-[var(--text-secondary)]">Sin órdenes activas.</p>
      : orders.map(order => {
        const cob = cobByOrderId[order.orderId] ?? order.cobTelemetry ?? null;
        return <div key={order.orderId} className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] pt-2">
          <span className="min-w-0 break-all font-mono-num text-[12px] tabular-nums">
            {order.symbol ?? order.orderId} · {order.status ?? '—'}
            {order.timeInForce ? ' · ' + order.timeInForce : ''}
            {' · '}{formatExecValue(order.limit_price)}
            {order.revision != null ? ' · rev ' + String(order.revision) : ''}
            {walkers[order.orderId] ? ' · Paso ' + String(walkers[order.orderId]?.step) : ''}
            {cob !== null ? ' · ' + formatQueueStateLabel(cob.queueState)
              + (cob.pFill != null && Number.isFinite(cob.pFill) ? ' (' + (cob.pFill * 100).toFixed(1) + '%)' : '') : ''}
          </span>
          <button type="button" className={action} disabled={busy !== null}
            onClick={() => { void cancelAlpacaOrder(order.orderId); }}>Cancelar</button>
        </div>;
      })}
  </section>;
}

export function AlpacaEnvironmentBadge({
  env, venue = 'LOCAL_SIM',
}: {
  readonly env: 'PAPER' | 'LIVE' | null;
  readonly venue?: BrokerVenue | null;
}) {
  const activeVenue = venue ?? 'LOCAL_SIM';
  const isLive = activeVenue === 'IBKR_LIVE' || env === 'LIVE';
  const tone = isLive
    ? 'border-red-500/80 bg-red-950 text-red-200 motion-safe:animate-pulse'
    : activeVenue === 'LOCAL_SIM'
      ? 'border-violet-400/60 bg-violet-950/50 text-violet-200'
      : activeVenue === 'IBKR_PAPER'
        ? 'border-amber-400/50 bg-amber-950/40 text-amber-300'
        : 'border-emerald-500/40 text-emerald-400';
  return <span className={'rounded border px-1.5 py-0.5 font-mono-num text-[11px] font-bold ' + tone}>
    {activeVenue}{env !== null && activeVenue === 'ALPACA_PAPER' ? ' · ' + env : ''}
  </span>;
}

function MiniMetric({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  return <span className="whitespace-nowrap font-mono-num text-[11px] tabular-nums"><span className="text-[var(--text-secondary)]">
    {label}</span> {children}</span>;
}

export function AlpacaFloatingExecWindow({ openStation }: { readonly openStation: () => void }) {
  const mode = useAlpacaExec(s => s.windowMode);
  const position = useAlpacaExec(s => s.position);
  const env = useAlpacaExec(s => s.env);
  const venue = useAlpacaExec(s => s.venue);
  const account = useAlpacaExec(s => s.account);
  const positions = useAlpacaExec(s => s.positions);
  const greeks = useAlpacaExec(s => s.greeks);
  const portfolioAnalytics = useAlpacaExec(s => s.portfolioAnalytics ?? null);
  const riskAlerts = useAlpacaExec(s => s.riskAlerts);
  const walkers = useAlpacaExec(s => s.walkers);
  const busy = useAlpacaExec(s => s.busy);
  const preview = useAlpacaExec(s => s.preview);
  const ticketRequest = useAlpacaExec(s => s.ticketRequest);
  const [tab, setTab] = useState<'ticket' | 'positions' | 'rules'>('ticket');
  const [ruleCombo, setRuleCombo] = useState<string | null>(null);
  const element = useRef<HTMLElement | null>(null);
  const drag = useRef<{ id: number; offsetX: number; offsetY: number } | null>(null);
  const positionRef = useRef(position);
  positionRef.current = position;

  const fit = (x: number, y: number): void => {
    const rect = element.current?.getBoundingClientRect();
    if (rect === undefined) return;
    setFloatingPosition(clampFloatingWindowPosition({ x, y }, rect, {
      width: document.documentElement.clientWidth, height: window.innerHeight,
    }));
  };
  useLayoutEffect(() => {
    if (mode === 'CLOSED') return;
    const node = element.current;
    if (node === null) return;
    const resize = () => { fit(positionRef.current.x, positionRef.current.y); };
    resize();
    window.addEventListener('resize', resize);
    const observer = new ResizeObserver(resize);
    observer.observe(node);
    return () => { observer.disconnect(); window.removeEventListener('resize', resize); drag.current = null; };
  }, [mode]);

  useEffect(() => {
    if (ticketRequest > 0 || preview !== null) setTab('ticket');
  }, [preview, ticketRequest]);

  const start = (event: ReactPointerEvent<HTMLElement>): void => {
    if (event.button !== 0 || !event.isPrimary
        || (event.target instanceof Element && event.target.closest('button,input,select,a,textarea') !== null)) return;
    const rect = element.current?.getBoundingClientRect();
    if (rect === undefined) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { id: event.pointerId, offsetX: event.clientX - rect.left, offsetY: event.clientY - rect.top };
  };
  const move = (event: ReactPointerEvent<HTMLElement>): void => {
    const current = drag.current;
    if (current !== null && current.id === event.pointerId) fit(event.clientX - current.offsetX, event.clientY - current.offsetY);
  };
  const finish = (event: ReactPointerEvent<HTMLElement>): void => {
    if (drag.current?.id === event.pointerId) drag.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  };
  const grip = { onPointerDown: start, onPointerMove: move, onPointerUp: finish, onPointerCancel: finish,
    onLostPointerCapture: () => { drag.current = null; } };
  if (mode === 'CLOSED') return null;
  const style = { left: position.x, top: position.y };
  const kill = <button type="button" className={critical} disabled={env === null || busy === 'kill'}
    onClick={() => { void killAlpacaOrders(); }}>KILL</button>;

  const regT = projectRegTMetrics(account);
  const greeksView = projectPortfolioGreeksSummary(greeks);
  const harvestNowCount = portfolioAnalytics?.thetaHarvest.filter(h => h.signal === 'HARVEST_NOW').length ?? 0;
  const riskBudgetPct = portfolioAnalytics?.riskBudget.openDefinedRiskPctOfNlv ?? null;
  const alertCount = riskAlerts === null && account === null ? null : (riskAlerts?.length ?? 0) + (regT.hasImd ? 1 : 0);
  const walking = Object.values(walkers).filter(tick => tick.nextStepAtUtcMs !== null || tick.status === 'FALLBACK_CANCELING' || tick.status === 'WALKING');
  const latest = walking.reduce<(typeof walking)[number] | undefined>((last, tick) =>
    last === undefined || tick.occurredAtUtcMs >= last.occurredAtUtcMs ? tick : last, undefined);
  if (mode === 'MINIMIZED') {
    return <aside ref={element} style={style} className={panel + ' fixed z-[80] grid w-max max-w-[calc(100vw-8px)] gap-1 rounded-2xl p-2 shadow-xl'}
      aria-label="Quick Desk minimizado">
      <div className="flex touch-none cursor-grab flex-wrap items-center gap-x-2.5 gap-y-1 select-none" {...grip}>
        <AlpacaEnvironmentBadge env={env} venue={venue} />
        <MiniMetric label="NLV">{regT.nlv}</MiniMetric>
        <MiniMetric label="Avail">{regT.availableFunds}</MiniMetric>
        <MiniMetric label="Θ/día">{greeksView.thetaDay}</MiniMetric>
        <MiniMetric label="Alertas">
          {alertCount === null
            ? '—'
            : <span className={alertCount > 0 ? 'font-bold text-red-400' : ''}>{alertCount}</span>}
        </MiniMetric>
        {latest !== undefined && <MiniMetric label={'WALKER ' + String(walking.length)}>
          · paso {latest.step} · ${formatExecValue(latest.currentLimitPriceAbs)}
        </MiniMetric>}
        <button type="button" className={action} onClick={() => { setTab('ticket'); clearExecPreview(); openAlpacaTicket(); }}>+ Ticket</button>
        <button type="button" className={action} onClick={() => { setFloatingMode('EXPANDED'); }}>Expandir</button>
        {kill}
      </div>
      <ExecFeedback />
    </aside>;
  }
  return (
    <aside ref={element} style={style} aria-label="Quick Desk de Ejecución"
      className={panel + ' fixed z-[80] flex max-h-[calc(100dvh-8px)] w-[min(44rem,calc(100vw-8px))] flex-col shadow-2xl'}>
      <header className="flex touch-none cursor-grab flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-3 py-2 select-none"
        {...grip}>
        <div className="flex items-center gap-2"><h2 className="text-[13px] font-bold">Quick Desk</h2><AlpacaEnvironmentBadge env={env} venue={venue} /></div>
        <div className="flex flex-wrap items-center gap-1">
          <button type="button" className={action} aria-label="Minimizar" onClick={() => { setFloatingMode('MINIMIZED'); }}>—</button>
          <button type="button" className={action} onClick={openStation}>Estación Completa ↗</button>
          <button type="button" className={action} aria-label="Cerrar ventana" onClick={() => { setFloatingMode('CLOSED'); }}>×</button>
        </div>
      </header>
      <div className="flex flex-wrap items-center gap-2 px-3 py-2" role="group" aria-label="Vistas del Quick Desk">
        <button type="button" className={action} aria-pressed={tab === 'ticket'} onClick={() => { setTab('ticket'); }}>1. Armar & Enviar</button>
        <button type="button" className={action} aria-pressed={tab === 'positions'} onClick={() => { setTab('positions'); }}>2. Combos & Walkers</button>
        {tab === 'rules' && <button type="button" className={action} onClick={() => { setTab('positions'); }}>Volver a combos</button>}
        <span className="ml-auto flex flex-wrap items-center gap-2 font-mono-num text-[11px] tabular-nums">
          <span>NLV {regT.nlv}</span>
          <span>Avail {regT.availableFunds}</span>
          {riskBudgetPct !== null && Number.isFinite(riskBudgetPct) && (
            <span className={
              'rounded border px-1.5 py-0.5 text-[10px] font-semibold ' +
              (portfolioAnalytics?.riskBudget.status === 'RED'
                ? 'border-red-500/70 bg-red-950/50 text-red-200'
                : portfolioAnalytics?.riskBudget.status === 'AMBER'
                  ? 'border-amber-500/60 bg-amber-950/40 text-amber-200'
                  : 'border-emerald-500/40 text-emerald-300')
            }>
              Riesgo {riskBudgetPct.toFixed(1)} %
            </span>
          )}
          {harvestNowCount > 0 && (
            <span className="rounded border border-emerald-400/60 bg-emerald-950/50 px-1.5 py-0.5 text-[10px] font-bold text-emerald-300">
              COSECHAR ({harvestNowCount})
            </span>
          )}
          {kill}
        </span>
      </div>
      <div className="min-h-0 space-y-3 overflow-auto px-3 pb-3">
        <ExecFeedback />
        <ActiveWalkersPanel />
        {tab === 'ticket' && (preview !== null && preview.action !== 'OPEN' ? <ExecPreviewPanel /> : <AlpacaMlegTicketBuilder />)}
        {tab === 'rules' && ruleCombo !== null && <SyntheticRulesPanel strategyId={ruleCombo} />}
        {tab === 'positions' && <>
          <section className="grid gap-2" aria-label="Combos abiertos">
            <h3 className="font-semibold">Combos abiertos</h3>
            {positions === null ? <p>—</p> : positions.combos.length === 0 ? <p>Sin combos abiertos.</p>
              : positions.combos.map(combo => <div key={combo.strategyId} className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] pt-2">
                <span className="font-mono-num text-[12px]">{combo.underlying} · {combo.openQty} × {combo.label ?? combo.strategyType}
                  {' · '}{formatExecValue(combo.unrealizedPnlNatural)}</span>
                <div className="flex flex-wrap items-center gap-1">
                  <ComboCloseControls combo={combo} />
                  <button type="button" className={action} onClick={() => { setRuleCombo(combo.strategyId); setTab('rules'); }}>
                    Reglas
                  </button>
                </div>
              </div>)}
          </section>
          <AlpacaActiveOrders />
        </>}
      </div>
    </aside>
  );
}

export function AlpacaGlobalChrome({ openStation, stationVisible, openRequest }: {
  readonly openStation: () => void;
  readonly stationVisible: boolean;
  readonly openRequest: number;
}) {
  const env = useAlpacaExec(state => state.env);
  const venue = useAlpacaExec(state => state.venue);
  const mode = useAlpacaExec(state => state.windowMode);
  useEffect(connectAlpacaExec, []);
  useEffect(() => { if (openRequest > 0) openAlpacaTicket(); }, [openRequest]);
  useEffect(() => {
    if (mode === 'CLOSED' && !stationVisible) return;
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void refreshAlpacaExec();
    }, 10_000);
    return () => { clearInterval(timer); };
  }, [mode, stationVisible]);
  const isLiveBanner = venue === 'IBKR_LIVE' || env === 'LIVE';
  return <>
    {isLiveBanner && <div role="status" className="fixed inset-x-0 top-[50px] z-[90] pointer-events-none border-b border-red-300 bg-red-700 px-2 py-1 text-center text-[11px] font-extrabold text-white">
      MODO LIVE ACTIVO — ÓRDENES REALES EN {venue === 'IBKR_LIVE' ? 'IBKR' : 'ALPACA MARKETS'}
    </div>}
    {mode !== 'CLOSED' && <AlpacaFloatingExecWindow openStation={openStation} />}
  </>;
}
