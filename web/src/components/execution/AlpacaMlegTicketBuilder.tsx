import { useEffect, useState } from 'react';
import type { LegIntentInput, StrategyType } from '../../../../src/core/execution/types';
import { parseOccSymbol } from '../../../../src/core/execution/occ';
import { parsePositiveDecimalToMicros } from '../../../../src/core/execution/decimalMicros';
import { alpacaExecClient } from '../../api/alpacaExecClient';
import type { ExecChainRow, ExecComboQuote, ExecUnderlying } from '../../api/alpacaExecClient';
import {
  clearExecPreview, execErrorMessage, previewExecDraft, setExecDraft, submitAlpacaPreview, useAlpacaExec,
} from '../../data/alpacaExecStore';
import { canonicalOptionSymbol, formatExecValue, previewSeconds, templateSlots } from './alpacaExecViewModel';

export const control = 'min-w-0 rounded border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2 py-1.5 text-[12px] text-[var(--text-primary)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-sky-400 disabled:opacity-45';
export const action = control + ' font-semibold hover:border-sky-400 disabled:hover:border-[var(--border-subtle)]';
export const critical = action + ' border-red-500/60 text-red-400 hover:border-red-400';
export const panel = 'rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-sidebar)]';
const templates: Readonly<Record<StrategyType, string>> = {
  BULL_PUT_CREDIT: 'Bull Put · crédito', BEAR_CALL_CREDIT: 'Bear Call · crédito',
  BULL_CALL_DEBIT: 'Bull Call · débito', BEAR_PUT_DEBIT: 'Bear Put · débito',
  IRON_CONDOR: 'Iron Condor', CUSTOM_DEFINED: 'Personalizado',
};

type LoadedQuote = { readonly key: string; readonly value: ExecComboQuote; readonly expires: number };

export function useAlpacaComboQuote(legs: readonly LegIntentInput[], enabled: boolean): ExecComboQuote | null {
  const key = JSON.stringify(legs);
  const [result, setResult] = useState<LoadedQuote | null>(null);
  useEffect(() => {
    if (!enabled) return;
    const payload = JSON.parse(key) as readonly LegIntentInput[];
    if (payload.length < 2 || payload.length > 4 || payload.some(leg => parseOccSymbol(leg.symbol) === null
        || !Number.isSafeInteger(leg.ratioQty) || leg.ratioQty < 1)
        || new Set(payload.map(leg => leg.symbol)).size !== payload.length) return;
    const ctrl = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let expiryTimer: ReturnType<typeof setTimeout> | undefined;
    const poll = async (): Promise<void> => {
      try {
        const value = await alpacaExecClient.quotes(payload, AbortSignal.any([ctrl.signal, AbortSignal.timeout(2_800)]));
        if (ctrl.signal.aborted) return;
        const expires = value.quotes.reduce((at, leg) => leg === null ? at
          : Math.min(at, (leg.quoteTimestampSec + 20) * 1000), Date.now() + 6_000);
        if (expires <= Date.now()) { setResult(null); return; }
        const next = { key, value, expires };
        setResult(next);
        clearTimeout(expiryTimer);
        expiryTimer = setTimeout(() => { setResult(current => current === next ? null : current); }, expires - Date.now());
      } catch {
        if (!ctrl.signal.aborted) setResult(null);
      } finally {
        if (!ctrl.signal.aborted) timer = setTimeout(() => { void poll(); }, 3_000);
      }
    };
    void poll();
    return () => { ctrl.abort(); clearTimeout(timer); clearTimeout(expiryTimer); };
  }, [enabled, key]);
  return enabled && result?.key === key && result.expires > Date.now() ? result.value : null;
}

export function ExecPreviewPanel() {
  const preview = useAlpacaExec(s => s.preview);
  const busy = useAlpacaExec(s => s.busy);
  const env = useAlpacaExec(s => s.env);
  const health = useAlpacaExec(s => s.health);
  const ws = useAlpacaExec(s => s.ws);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (preview?.expiresAtUtcMs == null) return;
    const tick = () => { setNow(Date.now()); };
    tick();
    const timer = setInterval(tick, 250);
    return () => { clearInterval(timer); };
  }, [preview?.expiresAtUtcMs]);
  if (preview === null) return null;
  const remaining = previewSeconds(preview.expiresAtUtcMs, now);
  const ready = preview.isValid && remaining !== null && remaining > 0 && env === preview.env && busy === null
    && !health?.isKillSwitchActive && (env !== 'LIVE' || ws === 'connected' && health?.isLiveArmed === true);
  return (
    <section className="grid gap-2 border-t border-[var(--border-subtle)] pt-3" aria-label="Vista previa Alpaca">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-semibold">Dry-Run Preview · {preview.env}</h3>
        <span className="font-mono-num tabular-nums text-[12px]">
          {remaining === null ? '—' : remaining === 0 ? 'Vencida' : String(remaining) + ' s'}
        </span>
      </div>
      <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-[12px] sm:grid-cols-3">
        <div><dt>Max Profit</dt><dd>{preview.unlimitedProfit ? 'Sin límite' : formatExecValue(preview.maxProfit)}</dd></div>
        <div><dt>Max Loss</dt><dd>{formatExecValue(preview.maxLoss)}</dd></div>
        <div><dt>Breakevens</dt><dd>{preview.breakevens.length ? preview.breakevens.map(x => formatExecValue(x)).join(' / ') : '—'}</dd></div>
        <div><dt>BP After</dt><dd>{formatExecValue(preview.buyingPowerAfter)}</dd></div>
        <div><dt>% Equity</dt><dd>{formatExecValue(preview.riskPctOfEquity, '%')}</dd></div>
        <div><dt>Límite Alpaca</dt><dd>{formatExecValue(preview.signedAlpacaLimit)}</dd></div>
      </dl>
      {preview.resolvedLegs.length > 0 && <p className="break-words text-[11px] text-[var(--text-secondary)]">
        {preview.resolvedLegs.map(leg => leg.symbol + ' ' + leg.positionIntent).join(' · ')}
      </p>}
      {preview.errors.map(error => <p role="alert" className="text-[12px] text-red-400" key={error}>{execErrorMessage(error)}</p>)}
      {preview.warnings.map(warning => <p className="text-[12px] text-amber-400" key={warning}>{execErrorMessage(warning)}</p>)}
      <div className="flex flex-wrap gap-2">
        <button type="button" className={preview.env === 'LIVE' ? critical : action} disabled={!ready}
          onClick={() => { void submitAlpacaPreview(); }}>Confirmar {preview.env} · {preview.qty}</button>
        <button type="button" className={action} disabled={busy === 'submit'} onClick={clearExecPreview}>Descartar vista previa</button>
      </div>
    </section>
  );
}

function useOptionRows(underlying: string, expiration: string) {
  const [snapshot, setSnapshot] = useState<{ key: string; value: ExecUnderlying } | null>(null);
  const [chain, setChain] = useState<{ key: string; rows: readonly ExecChainRow[] } | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const query = underlying + '/' + expiration;
  useEffect(() => {
    if (!/^[A-Z]{1,6}$/.test(underlying)) return;
    const ctrl = new AbortController();
    const timer = setTimeout(() => {
      void alpacaExecClient.underlying(underlying, ctrl.signal).then(value => {
        if (!ctrl.signal.aborted) setSnapshot({ key: underlying, value });
      }).catch(() => { if (!ctrl.signal.aborted) setFailed(underlying); });
    }, 250);
    return () => { clearTimeout(timer); ctrl.abort(); };
  }, [underlying]);
  useEffect(() => {
    if (!/^[A-Z]{1,6}$/.test(underlying) || !/^\d{4}-\d{2}-\d{2}$/.test(expiration)) return;
    const ctrl = new AbortController();
    void alpacaExecClient.chain(underlying, expiration, ctrl.signal).then(value => {
      if (!ctrl.signal.aborted) setChain({ key: query, rows: value.contracts });
    }).catch(() => { if (!ctrl.signal.aborted) setFailed(query); });
    return () => { ctrl.abort(); };
  }, [underlying, expiration, query]);
  const current = snapshot?.key === underlying ? snapshot.value : null;
  return {
    expirations: (current?.optionsChain?.availableExpirations ?? []).map(item => item.expirationDate),
    rows: chain?.key === query ? chain.rows : current?.volSurfaceSummary?.contracts ?? [],
    error: (failed === underlying && current === null) || (failed === query && chain?.key !== query),
  };
}

function blankLeg(side: 'buy' | 'sell' = 'buy'): LegIntentInput { return { symbol: '', side, ratioQty: 1 }; }

import { useLiveOptionsSlice } from '../../data/liveRuntimeBridge';
import { portfolioGreeks, portfolioLots, greekSummary } from './alpacaExecViewModel';
import { definedTimeSpread } from '../../../../src/core/execution/riskGate';

export function AlpacaMlegTicketBuilder({ showPreview = true }: { readonly showPreview?: boolean }) {
  const draft = useAlpacaExec(s => s.draftTicket);
  const env = useAlpacaExec(s => s.env);
  const health = useAlpacaExec(s => s.health);
  const busy = useAlpacaExec(s => s.busy);
  const positions = useAlpacaExec(s => s.positions?.env === s.env && s.rest === 'online' ? s.positions : null);
  const { options } = useLiveOptionsSlice(draft.underlying ? 'US:' + draft.underlying : null);
  const greeks = portfolioGreeks(draft.underlying, options, portfolioLots(positions, draft.underlying),
    draft.legs.map(leg => ({ symbol: leg.symbol, quantity: draft.qty * leg.ratioQty * (leg.side === 'buy' ? 1 : -1) })));
  const { expiration } = draft;
  const { expirations, rows, error } = useOptionRows(draft.underlying, expiration);
  const quote = useAlpacaComboQuote(draft.legs, env !== null);
  const price = quote?.pricing;
  const timed = draft.strategyType === 'CUSTOM_DEFINED' ? definedTimeSpread(draft.legs) : null;
  const valid = draft.legs.length >= 2 && draft.legs.length <= 4
    && draft.legs.every(leg => {
      const parsed = parseOccSymbol(leg.symbol);
      return parsed?.underlying === draft.underlying && (parsed.expiration === expiration || timed !== null)
        && Number.isSafeInteger(leg.ratioQty) && leg.ratioQty > 0;
    }) && new Set(draft.legs.map(leg => leg.symbol)).size === draft.legs.length
    && Number.isSafeInteger(draft.qty) && draft.qty > 0 && parsePositiveDecimalToMicros(draft.limitPriceAbs) !== null;
  const context = draft.contextSnapshot;
  const slots = templateSlots(draft.strategyType);
  const spread = price?.ok === true ? price.spreadPctOfMid : null;
  const wide = spread !== null && spread > 20
    || (price?.ok === true && parsePositiveDecimalToMicros(price.comboSpreadAbs) !== null
      && Number(price.comboSpreadAbs) > 0.15);
  const locked = busy !== null;
  const updateLimit = (limitPriceAbs: string, priceType = draft.priceType): void => {
    setExecDraft({ limitPriceAbs, priceType,
      walkerConfig: draft.walkerConfig === null || parsePositiveDecimalToMicros(limitPriceAbs) === null
        ? null : { ...draft.walkerConfig, hardPriceCapAbs: limitPriceAbs },
    });
  };

  return (
    <div className="grid gap-3">
      <fieldset className="grid gap-3 disabled:opacity-70" disabled={locked}>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          <label className="grid gap-1 text-[11px]">Subyacente
            <input className={control} value={draft.underlying} maxLength={6} autoComplete="off" onChange={event => {
              const underlying = event.target.value.toUpperCase().replace(/[^A-Z]/g, '');
              setExecDraft({ underlying, expiration: '', legs: [], strategyType: 'CUSTOM_DEFINED', contextSnapshot: null,
                limitPriceAbs: '', walkerConfig: null });
            }} />
          </label>
          <label className="grid gap-1 text-[11px]">Plantilla
            <select className={control} value={draft.strategyType} onChange={event => {
              const strategyType = event.target.value as StrategyType;
              setExecDraft({ strategyType, legs: templateSlots(strategyType).map(([, side]) => blankLeg(side)),
                priceType: strategyType.endsWith('_DEBIT') ? 'DEBIT' : 'CREDIT', limitPriceAbs: '', walkerConfig: null });
            }}>
              {Object.entries(templates).map(([value, name]) => <option value={value} key={value}>{name}</option>)}
            </select>
          </label>
          <label className="grid gap-1 text-[11px]">Vencimiento
            <select className={control} value={expiration} onChange={event => {
              setExecDraft({ expiration: event.target.value, legs: draft.legs.map(leg => ({ ...leg, symbol: '' })),
                limitPriceAbs: '', walkerConfig: null });
            }}>
              <option value="">Elegir</option>
              {[...new Set([...(expiration === '' ? [] : [expiration]), ...expirations])].sort().map(date =>
                <option value={date} key={date}>{date}</option>)}
            </select>
          </label>
          <label className="grid gap-1 text-[11px]">Combos
            <input className={control} type="number" min="1" value={draft.qty === 0 ? '' : draft.qty} onChange={event => {
              setExecDraft({ qty: Number(event.target.value) });
            }} />
          </label>
        </div>
        {context !== null && <p className="font-mono-num text-[11px] text-[var(--text-secondary)]">
          Spot {formatExecValue(context.spot)} · Put Wall {formatExecValue(context.putWall)} · Call Wall {formatExecValue(context.callWall)}
          {' · Zero-γ '}{formatExecValue(context.zeroGamma)} · SMA 200 {formatExecValue(context.sma200_1h)}
          {' · DR-1 '}{formatExecValue(context.dr1VrpSpreadPts, ' pp')}
          {' · v2-2 '}{context.v22VrpRegime ?? '—'} / {formatExecValue(context.v22Sigma2dPct, '%')}
        </p>}
        {draft.legs.length > 0 && <div className="grid gap-1 text-xs font-mono-num tabular-nums">
          <span>Portfolio {draft.underlying} · {greekSummary(greeks.current)}</span>
          <strong>Portfolio + candidata · {greekSummary(greeks.combined)}</strong>
        </div>}
        {timed && <p className="text-xs">{timed} · Riesgo al primer vencimiento por valor intrínseco. Beneficio y equilibrios indeterminados.</p>}
        {draft.legs.map((leg, index) => {
          const slot = slots[index];
          const available = rows.filter(row => row.expirationDate === expiration && (slot === undefined
            || row.contractType === (slot[0] === 'C' ? 'call' : 'put'))).flatMap(row => {
            const symbol = canonicalOptionSymbol(row.ticker);
            return symbol === null ? [] : [{ ...row, symbol }];
          });
          const change = (patch: Partial<LegIntentInput>): void => { setExecDraft({ legs: draft.legs.map((entry, i) =>
            i === index ? { ...entry, ...patch } : entry) }); };
          return (
            <div key={index} className="grid grid-cols-[minmax(4.5rem,auto)_minmax(0,1fr)_3.5rem_auto] items-center gap-2">
              <select className={control} aria-label={'Lado de pata ' + String(index + 1)} value={leg.side}
                disabled={slot !== undefined} onChange={event => { change({ side: event.target.value === 'sell' ? 'sell' : 'buy' }); }}>
                <option value="buy">Compra</option><option value="sell">Venta</option>
              </select>
              <select className={control} aria-label={'Contrato de pata ' + String(index + 1)} value={leg.symbol}
                onChange={event => { change({ symbol: event.target.value }); }}>
                <option value="">{slot?.[0] === 'C' ? 'Strike Call' : slot?.[0] === 'P' ? 'Strike Put' : 'Contrato OCC'}</option>
                {leg.symbol !== '' && !available.some(item => item.symbol === leg.symbol)
                  && <option value={leg.symbol}>{leg.symbol}</option>}
                {available.map(item => <option value={item.symbol} key={item.symbol}>
                  {item.contractType === 'call' ? 'C' : 'P'} {formatExecValue(item.strike)} · {item.symbol}
                </option>)}
              </select>
              <input type="number" min="1" className={control} aria-label={'Ratio de pata ' + String(index + 1)}
                value={leg.ratioQty === 0 ? '' : leg.ratioQty}
                onChange={event => { change({ ratioQty: Number(event.target.value) }); }} />
              {slot === undefined && <button type="button" className={action} aria-label={'Quitar pata ' + String(index + 1)}
                onClick={() => { setExecDraft({ legs: draft.legs.filter((_, i) => i !== index) }); }}>×</button>}
            </div>
          );
        })}
        {draft.strategyType === 'CUSTOM_DEFINED' && draft.legs.length < 4 && <button type="button"
          className={action + ' justify-self-start'} onClick={() => { setExecDraft({ legs: [...draft.legs, blankLeg()] }); }}>Añadir pata</button>}
        {error && <p role="status" className="text-[12px] text-amber-400">Cadena OPRA no disponible.</p>}
        <div className="grid grid-cols-3 gap-2 border-y border-[var(--border-subtle)] py-2 font-mono-num text-[12px]">
          <span>Bid {formatExecValue(price?.ok === true ? price.comboBidAbs : null)}</span>
          <span>Mid {formatExecValue(price?.ok === true ? price.comboMidAbs : null)}</span>
          <span>Ask {formatExecValue(price?.ok === true ? price.comboAskAbs : null)}</span>
          <span className={'col-span-3 ' + (wide ? 'text-amber-400' : 'text-[var(--text-secondary)]')}>
            NBBO OPRA · Spread {formatExecValue(spread, '%')}{wide ? ' · Amplio' : ''}
            {price?.ok === false ? ' · ' + execErrorMessage(price.reason) : ''}
          </span>
        </div>
        <div className="flex flex-wrap items-end gap-2">
          <label className="grid gap-1 text-[11px]">Flujo
            <select className={control} value={draft.priceType} onChange={event => {
              setExecDraft({ priceType: event.target.value === 'CREDIT' ? 'CREDIT' : 'DEBIT' });
            }}><option value="CREDIT">Crédito</option><option value="DEBIT">Débito</option></select>
          </label>
          <label className="grid gap-1 text-[11px]">Límite por acción
            <input className={control + ' w-24 font-mono-num'} value={draft.limitPriceAbs} inputMode="decimal"
              autoComplete="off" onChange={event => { updateLimit(event.target.value); }} />
          </label>
          <button type="button" className={action} disabled={price?.ok !== true || price.comboMidAbs === null
              || price.priceType === null || parsePositiveDecimalToMicros(price.comboMidAbs) === null}
            onClick={() => { if (price?.ok && price.comboMidAbs !== null && price.priceType !== null)
              updateLimit(price.comboMidAbs, price.priceType); }}>Usar Mid</button>
          <label className="flex items-center gap-1 py-1.5 text-[11px]" title="Configuración para el próximo módulo de ejecución">
            <input type="checkbox" checked={draft.walkerConfig?.enabled === true}
              onChange={event => { setExecDraft({ walkerConfig: event.target.checked ? {
                enabled: true, startAt: 'CUSTOM', stepSize: '0.01', intervalSeconds: 20, maxConcessionFromStart: '0.04',
                hardPriceCapAbs: draft.limitPriceAbs, cancelOnCap: false,
              } : null }); }} disabled={parsePositiveDecimalToMicros(draft.limitPriceAbs) === null} /> LimitWalker
          </label>
          <button type="button" className={action + ' border-sky-400/60'} disabled={!valid || env === null
            || price?.ok !== true || health?.isKillSwitchActive === true}
            onClick={() => { void previewExecDraft(); }}>Dry-Run Preview</button>
        </div>
      </fieldset>
      {showPreview && <ExecPreviewPanel />}
    </div>
  );
}
