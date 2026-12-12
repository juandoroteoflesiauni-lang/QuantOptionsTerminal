import { useEffect, useState } from 'react';
import { parseOccSymbol } from '../../../../src/core/execution/occ';
import { dismissRuleTrigger, ruleForTrigger, runRuleClose, useAlpacaExec } from '../../data/alpacaExecStore';
import type { RuleTrigger } from '../../data/alpacaExecStore';
import { action, panel } from './AlpacaMlegTicketBuilder';
import { formatExecValue, semiAutoPreviewAction, triggerBranchLabel } from './alpacaExecViewModel';

function TriggerCard({ trigger }: { readonly trigger: RuleTrigger }) {
  const [now, setNow] = useState(() => Date.now());
  const rules = useAlpacaExec(state => state.rules);
  const positions = useAlpacaExec(state => state.positions);
  const busy = useAlpacaExec(state => state.busy);
  const health = useAlpacaExec(state => state.health);
  const ws = useAlpacaExec(state => state.ws);
  const { event, preview } = trigger;
  const rule = ruleForTrigger(rules, event);
  const mode = rule?.mode ?? (preview === null ? null : 'SEMI_AUTO');
  const previewAction = semiAutoPreviewAction(preview, now, trigger.uncertain);
  const countdown = previewAction?.kind === 'submit' && trigger.sentOrderId === null;
  useEffect(() => {
    if (!countdown) return;
    const timer = setInterval(() => { setNow(Date.now()); }, 250);
    return () => { clearInterval(timer); };
  }, [countdown]);
  const combo = trigger.combo ?? positions?.combos.find(item => item.strategyId === event.strategyId);
  const firstLeg = preview?.resolvedLegs[0];
  const occ = firstLeg === undefined ? null : parseOccSymbol(firstLeg.symbol);
  const title = combo === undefined
    ? (occ === null ? event.strategyId : occ.underlying + ' · ' + occ.expiration)
    : combo.underlying + ' · ' + (combo.label ?? combo.strategyType);
  const label = triggerBranchLabel(event.branch, rule?.structural_timeframe);
  const liveUnavailable = event.env === 'LIVE' && (ws !== 'connected' || health?.isSynchronized !== true || !health.isLiveArmed);
  const disabled = busy !== null || trigger.blocked || health?.isKillSwitchActive === true || liveUnavailable;
  const failure = trigger.actionFailed || rule?.last_notice_code === 'RULE_ACTION_FAILED';

  return <article className={panel + ' pointer-events-auto grid gap-2 border-l-4 p-3 shadow-xl ' +
    (mode === 'SEMI_AUTO' ? 'border-l-amber-400' : 'border-l-sky-400')} aria-label={label + ' · ' + title}>
    <div className="flex items-start justify-between gap-2">
      <div className="min-w-0">
        <p role="status" className="font-semibold">{label} · {mode ?? 'Regla disparada'}</p>
        <p className="break-words text-[12px] text-[var(--text-secondary)]">{title} · {event.env}</p>
      </div>
      <button type="button" className={action} aria-label="Descartar aviso" disabled={busy === 'rule-close'}
        onClick={() => { dismissRuleTrigger(trigger.id); }}>×</button>
    </div>
    {mode === 'SEMI_AUTO' && preview !== null && <div className="grid gap-1 text-[12px]">
      <p className="font-mono-num">Cierre 100% · Qty {preview.qty} · Límite {formatExecValue(preview.signedAlpacaLimit)} USD</p>
      <ul className="flex flex-wrap gap-x-2 text-[11px] text-[var(--text-secondary)]" aria-label="Patas del cierre">
        {preview.resolvedLegs.map(leg => <li key={leg.symbol}>{leg.symbol} · {leg.positionIntent} × {leg.ratioQty}</li>)}
      </ul>
    </div>}
    {trigger.sentOrderId !== null ? <p className="text-[12px] text-emerald-400">Orden enviada · {trigger.sentOrderId}</p>
      : mode === 'SEMI_AUTO' && previewAction !== null ? <>
        {previewAction.kind === 'submit' && <p className="font-mono-num text-[12px] text-amber-300">
          Preview vence en {previewAction.seconds} s
        </p>}
        {previewAction.kind === 'renew' && <p className="text-[12px] text-amber-300">Preview vencido</p>}
        {trigger.uncertain && <p className="text-[12px] text-amber-300">
          Alpaca todavía no confirmó el envío. El reintento conserva la misma orden.
        </p>}
        <div className="flex flex-wrap gap-2">
          <button type="button" className={action + ' border-amber-400/60 text-amber-200'} disabled={disabled}
            onClick={() => { void runRuleClose(trigger.id, false); }}>{previewAction.label}</button>
          <button type="button" className={action} disabled={disabled || trigger.uncertain}
            onClick={() => { void runRuleClose(trigger.id, true); }}>Abrir en Ventana Flotante</button>
        </div>
      </> : <p className="text-[12px] text-[var(--text-secondary)]">
        {failure ? 'La acción de la regla falló.' : mode === 'SEMI_AUTO' ? 'Preview de cierre no disponible.'
          : mode === 'AUTO_EXEC' ? 'Regla disparada · cierre automático' : 'Regla disparada'}
      </p>}
    {trigger.error !== null && <p role="alert" className="text-[12px] text-red-400">{trigger.error}</p>}
  </article>;
}

export default function SemiAutoTriggerToast() {
  const triggers = useAlpacaExec(state => state.ruleTriggers);
  if (triggers.length === 0) return null;
  return <div className="pointer-events-none fixed right-2 top-20 z-[110] grid max-h-[calc(100dvh-6rem)] w-[min(27rem,calc(100vw-1rem))] content-start gap-2 overflow-y-auto"
    aria-label="Disparos de reglas de ejecución">
    {[...triggers].reverse().map(trigger => <TriggerCard key={trigger.id} trigger={trigger} />)}
  </div>;
}
