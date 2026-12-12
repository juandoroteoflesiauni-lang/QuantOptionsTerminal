import { useEffect, useState } from 'react';
import { cancelAlpacaOrder, useAlpacaExec } from '../../data/alpacaExecStore';
import { action } from './AlpacaMlegTicketBuilder';
import { walkerView } from './alpacaExecViewModel';

export function ActiveWalkersPanel() {
  const walkers = useAlpacaExec(s => s.walkers);
  const busy = useAlpacaExec(s => s.busy);
  const ws = useAlpacaExec(s => s.ws);
  const [now, setNow] = useState(Date.now);
  const active = Object.values(walkers);
  const ticking = active.some(tick => tick.nextStepAtUtcMs !== null);
  useEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    const timer = setInterval(() => { setNow(Date.now()); }, 500);
    return () => { clearInterval(timer); };
  }, [ticking]);
  if (active.length === 0) return null;
  return <section className="grid gap-2 text-[12px]" aria-label="Walkers activos">
    <h3 className="font-semibold">Walkers activos</h3>
    {active.map(tick => {
      const view = walkerView(tick, now);
      return <article key={tick.orderId} className="grid gap-2 rounded border border-[var(--border-subtle)] p-2">
        <div className="flex flex-wrap justify-between gap-1">
          <span className="font-mono-num">{tick.orderId} · paso {tick.step}</span>
          <span className="rounded border border-sky-500/50 px-1 font-semibold">{view.status}</span>
        </div>
        <div className="grid grid-cols-3 gap-1 text-center font-mono-num">
          <span>Start (Mid)<br />{view.start}</span><span>Límite Actual<br />{view.current}</span><span>Hard Cap<br />{view.cap}</span>
        </div>
        {view.progress === null ? <span>—</span> : <progress className="w-full accent-sky-400" max={100}
          value={view.progress} aria-label="Progreso hacia el hard cap" />}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span>Fills {view.fills} · Próximo paso {ws === 'connected' ? view.countdown : '—'}</span>
          <button type="button" className={action} disabled={busy !== null}
            onClick={() => { void cancelAlpacaOrder(tick.orderId); }}>Cancelar Orden &amp; Detener Walker</button>
        </div>
        {tick.deferredReason !== null && <span className="text-[var(--text-secondary)]">{tick.deferredReason}</span>}
      </article>;
    })}
  </section>;
}
