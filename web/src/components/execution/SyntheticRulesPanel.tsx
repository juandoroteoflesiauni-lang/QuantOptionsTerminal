import { useEffect, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import type { BrokerVenue, ComboPositionViewDto, EnvMode, RuleMode } from '../../../../src/core/execution/index';
import { alpacaExecClient } from '../../api/alpacaExecClient';
import type { ExecRule, ExecRuleFields, RuleKind, RuleStructure, RuleTimeframe, RuleTriggerMode } from '../../api/alpacaExecClient';
import { execErrorMessage, mutateSyntheticRule, refreshSyntheticRules, useAlpacaExec } from '../../data/alpacaExecStore';
import { requestTerminalBars } from '../../data/liveRuntimeBridge';
import { action, control, panel } from './AlpacaMlegTicketBuilder';
import { creditPreset, displayRuleTimeframe, formatExecValue, isExecRuleEnabled, ruleDraft, storedRuleWalker,
  suggestOco, type OcoSuggestion, structuralChips, supportsMultiVenueSingleLeg, triggerBranchLabel, validateRuleDraft } from './alpacaExecViewModel';
import type { RuleDraft } from './alpacaExecViewModel';

type Levels = Partial<Record<RuleStructure['anchor'], number | string | null>>;
const muted = 'text-[var(--text-secondary)]';
const fieldset = 'grid min-w-0 gap-2 rounded-lg border border-[var(--border-subtle)] p-2';

const MODES: readonly RuleMode[] = ['ALERT_ONLY', 'SEMI_AUTO', 'AUTO_EXEC'];
const RULE_NOTICES: Readonly<Record<string, string>> = {
  AUTO_DISABLED_NO_OPEN_POSITION: 'Pausada · posición cerrada',
  OPEN_POSITION_ATTRIBUTION_UNCERTAIN: 'Posición pendiente de conciliación',
  QUOTE_UNAVAILABLE: 'Sin cotización OPRA bilateral',
  CLOSED_BARS_UNAVAILABLE: 'Velas cerradas no disponibles',
  STRUCTURAL_LEVEL_UNAVAILABLE: 'Nivel estructural no disponible',
  RULE_ACTION_FAILED: 'Falló la acción del disparo',
};

function useStructuralLevels(underlying: string): Levels {
  const [snapshot, setSnapshot] = useState<{ symbol: string; levels: Levels } | null>(null);
  useEffect(() => {
    const ctrl = new AbortController();
    let busy = false;
    const refresh = async () => {
      if (busy) return;
      busy = true;
      const [exposure, bars] = await Promise.allSettled([
        alpacaExecClient.underlying(underlying, ctrl.signal),
        requestTerminalBars(underlying, '1h', { market: 'US', visibleBars: 2, signal: ctrl.signal }),
      ]);
      busy = false;
      if (ctrl.signal.aborted) return;
      const risk = exposure.status === 'fulfilled' ? exposure.value.exposureSummary : null;
      setSnapshot({ symbol: underlying, levels: {
        ZERO_GAMMA: risk?.gammaFlipStatus === 'unique' ? risk.gammaFlipSpot ?? null : null,
        CALL_WALL: risk?.callWallStrike ?? null, PUT_WALL: risk?.putWallStrike ?? null,
        SMA_200: bars.status === 'fulfilled' ? bars.value?.movingAverages?.values.sma200.at(-1) ?? null : null,
      } });
    };
    void refresh();
    const timer = setInterval(() => { void refresh(); }, 15_000);
    return () => { ctrl.abort(); clearInterval(timer); };
  }, [underlying]);
  return snapshot?.symbol === underlying ? snapshot.levels : {};
}

function DecimalField({ children, value, change }: {
  readonly children: ReactNode; readonly value: string; readonly change: (value: string) => void;
}) {
  return <label className="grid gap-1">{children}
    <input className={control} inputMode="decimal" value={value} onChange={event => { change(event.target.value); }} />
  </label>;
}

export function RuleEditor({ combo, venue = 'LOCAL_SIM', initial, activate, pending, save, cancel, suggestion }: {
  readonly suggestion?: OcoSuggestion;
  readonly combo: ComboPositionViewDto; readonly venue?: BrokerVenue; readonly initial?: ExecRule; readonly activate: boolean;
  readonly pending: boolean; readonly save: (fields: ExecRuleFields) => void; readonly cancel: () => void;
}) {
  const isV2Venue = supportsMultiVenueSingleLeg(venue);
  const [draft, setDraft] = useState(() => ({ ...ruleDraft(combo.strategyId, initial), ...(activate ? { enabled: true } : {}),
    ...(suggestion ? { ...suggestion, enabled: false, structuralEnabled: true } : {}) }));
  const [error, setError] = useState<string | null>(null);
  const levels = useStructuralLevels(combo.underlying);
  const chips = structuralChips(levels);
  const tp = creditPreset(combo.entryNetPriceSigned, 50);
  const sl = creditPreset(combo.entryNetPriceSigned, 200);
  const effectiveRuleKind: RuleKind = isV2Venue ? draft.ruleKind : 'BRACKET';
  const effectiveTimeframe: RuleTimeframe = isV2Venue || draft.timeframe !== '1m' ? draft.timeframe : '1h';
  const allowedTimeframes: readonly RuleTimeframe[] = isV2Venue ? ['1m', '5m', '15m', '1h'] : ['5m', '15m', '1h'];
  function set<K extends keyof RuleDraft>(field: K, value: RuleDraft[K]): void {
    setDraft(prev => ({ ...prev, [field]: value }));
    setError(null);
  }
  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (pending) return;
    const normalizedDraft: RuleDraft = isV2Venue
      ? draft
      : { ...draft, ruleKind: 'BRACKET', triggerMode: 'COMBO_MARK', ocaGroupId: '', timeframe: effectiveTimeframe };
    const result = validateRuleDraft(normalizedDraft, Date.now(), initial === undefined ? null : storedRuleWalker(initial));
    if (!result.ok) { setError(result.error); return; }
    save(result.fields);
  };
  return <form onSubmit={submit} className="grid gap-3 text-[12px]" aria-label={initial === undefined ? 'Crear regla' : 'Editar regla'}>
    <fieldset className={fieldset} disabled={pending}>
      <legend className="px-1 font-semibold">Motor de Regla{isV2Venue ? ' & Vínculo OCO' : ''}</legend>
      <div className="grid gap-2 sm:grid-cols-2">
        <label className="grid gap-1">Tipo de regla
          <select className={control} value={effectiveRuleKind} onChange={event => {
            const nextKind = event.target.value as RuleKind;
            setDraft(prev => ({
              ...prev,
              ruleKind: nextKind,
              triggerMode: nextKind === 'SPOT_TRIGGER' ? (prev.triggerMode === 'BAR_CLOSE' ? 'BAR_CLOSE' : 'TICK_SPOT') : 'COMBO_MARK',
              ...(nextKind === 'SPOT_TRIGGER' ? { structuralEnabled: true } : {}),
            }));
            setError(null);
          }}>
            <option value="BRACKET">Bracket TP / SL + Estructural</option>
            {isV2Venue && <option value="TRAILING_TP">Trailing TP (HWM Persistido)</option>}
            {isV2Venue && <option value="SPOT_TRIGGER">Spot Trigger (Tick / Vela)</option>}
          </select>
        </label>
        {isV2Venue && <label className="grid gap-1">Grupo OCO vinculado (TP + SL + Spot)
          <input className={control} maxLength={64} placeholder="ej. oca-strat-1" value={draft.ocaGroupId}
            onChange={event => { set('ocaGroupId', event.target.value); }} />
        </label>}
      </div>
    </fieldset>
    {effectiveRuleKind === 'TRAILING_TP' && <fieldset className={fieldset} disabled={pending}>
      <legend className="px-1 font-semibold">Trailing Take-Profit sobre HWM (XOR Offset USD vs. Bps)</legend>
      <div className="grid gap-2 sm:grid-cols-3">
        <DecimalField value={draft.trailingOffsetUsd} change={value => {
          setDraft(prev => ({ ...prev, trailingOffsetUsd: value, ...(value.trim() !== '' ? { trailingPctBps: '' } : {}) }));
          setError(null);
        }}>Trailing Offset (USD)</DecimalField>
        <label className="grid gap-1">Trailing % (bps, 1..9999)
          <input className={control + ' font-mono-num'} inputMode="numeric" value={draft.trailingPctBps}
            onChange={event => {
              const v = event.target.value;
              setDraft(prev => ({ ...prev, trailingPctBps: v, ...(v.trim() !== '' ? { trailingOffsetUsd: '' } : {}) }));
              setError(null);
            }} />
        </label>
        <DecimalField value={draft.activationProfitUsd} change={value => { set('activationProfitUsd', value); }}>
          Activación PnL (USD, opc.)
        </DecimalField>
      </div>
    </fieldset>}
    {effectiveRuleKind === 'BRACKET' && <fieldset className={fieldset} disabled={pending}>
      <legend className="px-1 font-semibold">OCO por Prima de Cierre (USD)</legend>
      <div className="grid gap-2 sm:grid-cols-2">
        <div className="grid content-start gap-1">
          <DecimalField value={draft.tp} change={value => { set('tp', value); }}>TP Débito de Cierre ≤</DecimalField>
          <button type="button" className={action + ' justify-self-start'} disabled={tp === null}
            onClick={() => { if (tp !== null) set('tp', tp); }}>50% del crédito</button>
        </div>
        <div className="grid content-start gap-1">
          <DecimalField value={draft.sl} change={value => { set('sl', value); }}>SL Débito de Cierre ≥</DecimalField>
          <button type="button" className={action + ' justify-self-start'} disabled={sl === null}
            onClick={() => { if (sl !== null) set('sl', sl); }}>200% del crédito</button>
        </div>
      </div>
      <label className="grid max-w-32 gap-1">Debounce (s)
        <input className={control} inputMode="numeric" value={draft.debounce}
          onChange={event => { set('debounce', event.target.value); }} />
      </label>
    </fieldset>}
    {effectiveRuleKind !== 'TRAILING_TP' && <fieldset className={fieldset} disabled={pending}>
      <legend className="px-1 font-semibold">Gatillo Estructural ({effectiveRuleKind === 'SPOT_TRIGGER' ? 'Tick Spot o Cierre de Vela RTH' : 'Cierre de Vela'})</legend>
      {effectiveRuleKind === 'SPOT_TRIGGER' ? <div className="grid gap-2 sm:grid-cols-3">
        <label className="grid gap-1">Modo de gatillo
          <select className={control} value={draft.triggerMode} onChange={event => {
            set('triggerMode', event.target.value as RuleTriggerMode);
          }}>
            <option value="TICK_SPOT">Tick Spot (MASSIVE_KEY_2)</option>
            <option value="BAR_CLOSE">Cierre de Vela RTH</option>
          </select>
        </label>
        {draft.triggerMode === 'TICK_SPOT' && <>
          <label className="grid gap-1">Debounce (ms)
            <input className={control + ' font-mono-num'} inputMode="numeric" value={draft.debounceMs}
              onChange={event => { set('debounceMs', event.target.value); }} />
          </label>
          <label className="grid gap-1">Histéresis (bps)
            <input className={control + ' font-mono-num'} inputMode="numeric" value={draft.hysteresisBps}
              onChange={event => { set('hysteresisBps', event.target.value); }} />
          </label>
        </>}
      </div> : <label className="flex items-center gap-2">
        <input type="checkbox" checked={draft.structuralEnabled}
          onChange={event => { set('structuralEnabled', event.target.checked); }} /> Evaluar cierre de vela
      </label>}
      <div className="flex flex-wrap gap-1" aria-label="Niveles de la terminal">
        {chips.map(chip => <button type="button" className={action + ' font-mono-num'} key={chip.anchor}
          disabled={chip.disabled} aria-pressed={(effectiveRuleKind === 'SPOT_TRIGGER' || draft.structuralEnabled) && draft.anchor === chip.anchor && draft.level === chip.value}
          onClick={() => {
            const level = chip.value;
            if (level === null) return;
            setDraft(prev => ({ ...prev, structuralEnabled: true, anchor: chip.anchor, level }));
            setError(null);
          }}>{chip.label} · {chip.display}</button>)}
      </div>
      {(effectiveRuleKind === 'SPOT_TRIGGER' || draft.structuralEnabled) && <div className="grid gap-2 sm:grid-cols-2">
        {(effectiveRuleKind !== 'SPOT_TRIGGER' || draft.triggerMode === 'BAR_CLOSE') && <label className="grid gap-1">Temporalidad
          <select className={control} value={effectiveTimeframe}
            onChange={event => { set('timeframe', event.target.value as RuleTimeframe); }}>
            {allowedTimeframes.map(tf => <option value={tf} key={tf}>{displayRuleTimeframe(tf)}</option>)}
          </select>
        </label>}
        <label className="grid gap-1">Dirección
          <select className={control} value={draft.direction}
            onChange={event => { set('direction', event.target.value as RuleStructure['direction']); }}>
            <option value="ABOVE">{draft.triggerMode === 'TICK_SPOT' ? 'Spot POR ENCIMA de' : 'Cierre POR ENCIMA de'}</option>
            <option value="BELOW">{draft.triggerMode === 'TICK_SPOT' ? 'Spot POR DEBAJO de' : 'Cierre POR DEBAJO de'}</option>
          </select>
        </label>
        <DecimalField value={draft.level} change={value => { set('level', value); }}>Nivel exacto</DecimalField>
        <label className="grid gap-1">Referencia
          <select className={control} value={draft.anchor}
            onChange={event => { set('anchor', event.target.value as RuleStructure['anchor']); }}>
            <option value="SHORT_STRIKE">Short Strike</option>
            {chips.map(chip => <option value={chip.anchor} key={chip.anchor}>{chip.label}</option>)}
          </select>
        </label>
      </div>}
    </fieldset>}
    <fieldset className={fieldset} disabled={pending}>
      <legend className="px-1 font-semibold">Modo de Disparo</legend>
      <label className="grid gap-1">Modo
        <select className={control} value={draft.mode} onChange={event => {
          setDraft(prev => ({ ...prev, mode: event.target.value as RuleMode, confirmAutoExec: false }));
          setError(null);
        }}>
          {MODES.map(mode => <option key={mode} value={mode}>{mode}</option>)}
        </select>
      </label>
      {draft.mode === 'AUTO_EXEC' && <>
        <div className="grid gap-2 sm:grid-cols-2">
          <DecimalField value={draft.maxConcession} change={value => { set('maxConcession', value); }}>Concesión máxima (USD)</DecimalField>
          <DecimalField value={draft.hardCap} change={value => { set('hardCap', value); }}>Tope de precio absoluto (USD)</DecimalField>
          <DecimalField value={draft.walkerStep} change={value => { set('walkerStep', value); }}>Paso (USD)</DecimalField>
          <label className="grid gap-1">Intervalo del walker (s)
            <input className={control} inputMode="numeric" value={draft.walkerInterval}
              onChange={event => { set('walkerInterval', event.target.value); }} />
          </label>
        </div>
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={draft.cancelOnCap} onChange={event => { set('cancelOnCap', event.target.checked); }} />
          Cancelar al alcanzar el tope
        </label>
        <label className="flex items-start gap-2 rounded border border-amber-400/50 p-2 text-amber-300">
          <input type="checkbox" checked={draft.confirmAutoExec} onChange={event => { set('confirmAutoExec', event.target.checked); }} />
          Confirmo envío automático de orden límite vía LimitWalker al cumplirse esta regla
        </label>
      </>}
    </fieldset>
    {error !== null && <p role="alert" className="text-red-400">{error}</p>}
    <div className="flex flex-wrap items-center gap-2">
      <button type="submit" className={action} disabled={pending || (draft.mode === 'AUTO_EXEC' && !draft.confirmAutoExec)}>
        {activate ? 'Guardar y activar' : 'Guardar regla'}
      </button>
      <button type="button" className={action} disabled={pending} onClick={cancel}>Cancelar edición</button>
      <label className="flex items-center gap-2">
        <input type="checkbox" disabled={pending} checked={draft.enabled} onChange={event => { set('enabled', event.target.checked); }} /> Activa
      </label>
    </div>
  </form>;
}

function RuleCard({ rule, combo, edit, toggle, remove, pending }: {
  readonly rule: ExecRule; readonly combo: ComboPositionViewDto | undefined; readonly edit: () => void;
  readonly toggle: () => void; readonly remove: () => void; readonly pending: boolean;
}) {
  const isEnabled = isExecRuleEnabled(rule);
  const status = rule.triggered_branch !== null ? 'Disparada · ' + triggerBranchLabel(rule.triggered_branch, rule.structural_timeframe)
    : rule.disabled_reason === 'AUTO_DISABLED_NO_OPEN_POSITION' ? RULE_NOTICES.AUTO_DISABLED_NO_OPEN_POSITION
      : isEnabled ? 'Activa' : 'Pausada';
  const notice = rule.last_notice_code === null ? undefined : (RULE_NOTICES[rule.last_notice_code] ?? rule.last_notice_code);
  const oca = rule.oca_group_id ?? rule.ocaGroupId ?? null;
  return <article className="grid gap-1 rounded-lg border border-[var(--border-subtle)] p-2 text-[12px]">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <span className="font-semibold">
        {combo === undefined ? rule.strategy_id : combo.underlying + ' · ' + (combo.label ?? combo.strategyType)}
        {rule.ruleKind !== undefined && <span className="ml-1.5 rounded border border-sky-400/40 px-1 py-0.5 text-[10px] font-mono-num">{rule.ruleKind}</span>}
        {rule.triggerMode !== undefined && <span className="ml-1 rounded border border-[var(--border-subtle)] px-1 py-0.5 text-[10px] font-mono-num">{rule.triggerMode}</span>}
        {oca !== null && oca !== '' && <span className="ml-1 rounded border border-violet-400/50 px-1 py-0.5 text-[10px] font-mono-num text-violet-300">OCO {oca}</span>}
      </span>
      <span className={muted}>{rule.mode} · {status}</span>
    </div>
    <div className={'flex flex-wrap gap-x-3 font-mono-num tabular-nums ' + muted}>
      {rule.tp_close_debit_abs !== null && <span>TP ≤ {formatExecValue(rule.tp_close_debit_abs)}</span>}
      {rule.sl_close_debit_abs !== null && <span>SL ≥ {formatExecValue(rule.sl_close_debit_abs)}</span>}
      {rule.ruleKind === 'TRAILING_TP' && <>
        <span>HWM {formatExecValue(rule.highWaterMarkUsd)}</span>
        {rule.trailingOffsetUsd != null && <span>Trail ${formatExecValue(rule.trailingOffsetUsd)}</span>}
        {rule.trailingPctBps != null && <span>Trail {rule.trailingPctBps} bps</span>}
        <span>{rule.trailingArmed === true ? 'Trailing ARMADO' : 'Esperando activación'}</span>
      </>}
      {rule.structural_anchor !== null && <span>
        {rule.triggerMode === 'TICK_SPOT' ? 'Tick Spot' : rule.structural_timeframe !== null ? 'Cierre ' + displayRuleTimeframe(rule.structural_timeframe) : 'Estructural'}
        {' '}{rule.structural_direction === 'ABOVE' ? '>' : '<'} {formatExecValue(rule.structural_level)}
      </span>}
    </div>
    {notice !== undefined && notice !== status && <p className="text-amber-300">{notice}</p>}
    <div className="flex flex-wrap gap-1">
      {rule.triggered_branch === null && <button type="button" className={action} onClick={edit}
        disabled={pending || combo === undefined}>Editar</button>}
      {rule.triggered_branch === null && <button type="button" className={action} onClick={toggle}
        disabled={pending || (!isEnabled && combo === undefined)}>{isEnabled ? 'Pausar' : 'Activar'}</button>}
      <button type="button" className={action} onClick={remove} disabled={pending}>Eliminar</button>
    </div>
  </article>;
}

function ScopedRules({ env, venue, scope }: { readonly env: EnvMode; readonly venue: BrokerVenue; readonly scope: string | undefined }) {
  const rules = useAlpacaExec(state => state.rules);
  const positions = useAlpacaExec(state => state.positions);
  const ticket = useAlpacaExec(state => state.draftTicket);
  const linked = useAlpacaExec(state => state.ocoStrategyId);
  const suggestions = suggestOco(ticket.legs, ticket.contextSnapshot);
  const [selected, setSelected] = useState('');
  const [editor, setEditor] = useState<{ rule?: ExecRule; suggestion?: OcoSuggestion; strategyId: string; activate: boolean } | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const combos = positions?.env === env ? positions.combos.filter(combo => combo.openQty > 0) : [];
  const selectedCombo = combos.find(combo => combo.strategyId === (scope ?? selected)) ?? (scope === undefined ? combos[0] : undefined);
  const editCombo = combos.find(combo => combo.strategyId === editor?.strategyId);
  const visible = rules?.filter(rule => scope === undefined || rule.strategy_id === scope) ?? [];
  useEffect(() => {
    let active = true;
    void refreshSyntheticRules(env).catch(error => { if (active) setError(execErrorMessage(error)); });
    return () => { active = false; };
  }, [env, venue]);

  const mutate = async (mutation: Parameters<typeof mutateSyntheticRule>[1], closeEditor = false): Promise<void> => {
    setPending(true);
    setError(null);
    try {
      await mutateSyntheticRule(env, mutation);
      if (closeEditor) setEditor(null);
    } catch (error) { setError(execErrorMessage(error)); }
    finally { setPending(false); }
  };

  return <div className="grid gap-3">
    {suggestions.length > 0 && (scope === undefined || scope === linked) && <div className="flex flex-wrap items-center gap-2 text-xs">
      <span>OCO sugerida · {ticket.underlying} · {combos.some(c => c.strategyId === linked) ? 'sin activar' : 'pendiente de apertura'}</span>
      {suggestions.map((item, i) => <button key={i} type="button" className={action + ' font-mono-num tabular-nums'}
        disabled={pending || !combos.some(c => c.strategyId === linked)} onClick={() => {
          if (linked) { setSelected(linked); setEditor({ strategyId: linked, activate: false, suggestion: item }); }
        }}>{item.label} {item.direction === 'ABOVE' ? '≥' : '≤'} {item.level}</button>)}
    </div>}
    <div className="flex flex-wrap items-end gap-2">
      {scope === undefined && <label className="grid min-w-48 gap-1 text-[12px]">Combo abierto
        <select className={control} value={selectedCombo?.strategyId ?? ''} disabled={pending || combos.length === 0}
          onChange={event => { setSelected(event.target.value); setEditor(null); }}>
          {combos.length === 0 && <option value="">—</option>}
          {combos.map(combo => <option value={combo.strategyId} key={combo.strategyId}>
            {combo.underlying} · {combo.label ?? combo.strategyType} · {combo.expiration} · Qty {combo.openQty}
          </option>)}
        </select>
      </label>}
      {scope !== undefined && selectedCombo !== undefined && <span className="font-semibold text-[12px]">
        {selectedCombo.underlying} · {selectedCombo.label ?? selectedCombo.strategyType}
      </span>}
      <button type="button" className={action} disabled={selectedCombo === undefined || pending}
        onClick={() => {
          if (selectedCombo !== undefined) setEditor({ strategyId: selectedCombo.strategyId, activate: false });
        }}>Crear regla</button>
      <button type="button" className={action + ' ml-auto'} disabled={pending} onClick={() => {
        setError(null);
        void refreshSyntheticRules(env).catch(error => { setError(execErrorMessage(error)); });
      }}>Actualizar</button>
    </div>
    {error !== null && <p role="alert" className="text-[12px] text-red-400">{error}</p>}
    {editor !== null && (editCombo === undefined ? <p role="status" className="text-[12px] text-amber-300">El combo ya no está abierto.</p>
      : <RuleEditor key={(editor.rule?.rule_id ?? 'new') + '/' + venue + '/' + editCombo.strategyId + '/' + String(editor.activate) + JSON.stringify(editor.suggestion)}
        {...(editor.suggestion ? { suggestion: editor.suggestion } : {})}
        combo={editCombo} venue={venue} {...(editor.rule === undefined ? {} : { initial: editor.rule })} activate={editor.activate} pending={pending}
        cancel={() => { setEditor(null); }} save={fields => {
          void mutate(editor.rule === undefined ? { kind: 'create', fields } : { kind: 'update', id: editor.rule.rule_id, fields }, true);
        }} />)}
    {rules === null ? <p className={muted}>—</p> : visible.length === 0
      ? <p className={'text-[12px] ' + muted}>Sin reglas sintéticas.</p>
      : visible.map(rule => <RuleCard key={rule.rule_id} rule={rule} pending={pending}
        combo={combos.find(combo => combo.strategyId === rule.strategy_id)}
        edit={() => { setEditor({ rule, strategyId: rule.strategy_id, activate: false }); }}
        toggle={() => {
          const isEnabled = isExecRuleEnabled(rule);
          if (rule.mode === 'AUTO_EXEC' && !isEnabled) setEditor({ rule, strategyId: rule.strategy_id, activate: true });
          else void mutate({ kind: 'update', id: rule.rule_id, fields: { enabled: !isEnabled } });
        }}
        remove={() => { void mutate({ kind: 'delete', id: rule.rule_id }, editor?.rule?.rule_id === rule.rule_id); }} />)}
  </div>;
}

export function SyntheticRulesPanel({ strategyId }: { readonly strategyId?: string }) {
  const env = useAlpacaExec(state => state.env);
  const venue = useAlpacaExec(state => state.venue);
  return <section className={panel + ' grid gap-3 p-3'} aria-label="Reglas sintéticas">
    <h2 className="font-semibold">Reglas sintéticas</h2>
    {env === null ? <p>—</p> : <ScopedRules key={venue + '/' + env + '/' + (strategyId ?? '')} env={env} venue={venue} scope={strategyId} />}
  </section>;
}
