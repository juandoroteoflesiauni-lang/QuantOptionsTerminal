import { useEffect, useMemo, useState } from 'react';
import type { LegIntentInput, OrderTimeInForce, StrategyType } from '../../../../src/core/execution/index';
import { parseOccSymbol } from '../../../../src/core/execution/occ';
import { parseDecimalToMicros, parsePositiveDecimalToMicros } from '../../../../src/core/execution/decimalMicros';
import { alpacaExecClient } from '../../api/alpacaExecClient';
import type { ExecChainRow, ExecComboQuote, ExecUnderlying } from '../../api/alpacaExecClient';
import {
  clearExecPreview, execErrorMessage, previewExecDraft, setExecDraft, submitAlpacaPreview, useAlpacaExec,
} from '../../data/alpacaExecStore';
import {
  canonicalOptionSymbol, comboDte, formatExecValue, formatLocalDateTimeInput, legQuoteQualityBadge, previewSeconds, projectFeeBreakdown,
  projectLotEfficiency, supportsMultiVenueSingleLeg, templateSlots,
} from './alpacaExecViewModel';
import { ExecPayoffDiagramSvg } from './ExecPayoffDiagramSvg';
import { RegimeTpSlDesigner } from './RegimeTpSlDesigner';
import {
  buildExecPayoffCurves,
  buildWhatIfLegsFromDraft,
  evaluateDraftRegimeTpSl,
  extractStructuralContextFromSnapshot,
  nudgeDraftLegStrike,
  type StructuralContextReading,
} from './execWorkstationViewModel';

export const control = 'min-w-0 rounded border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2 py-1.5 text-[12px] text-[var(--text-primary)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-sky-400 disabled:opacity-45';
export const action = control + ' font-semibold hover:border-sky-400 disabled:hover:border-[var(--border-subtle)]';
export const critical = action + ' border-red-500/60 text-red-400 hover:border-red-400';
export const panel = 'rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-sidebar)]';
const templates: Readonly<Record<StrategyType, string>> = {
  BULL_PUT_CREDIT: 'Bull Put · crédito', BEAR_CALL_CREDIT: 'Bear Call · crédito',
  BULL_CALL_DEBIT: 'Bull Call · débito', BEAR_PUT_DEBIT: 'Bear Put · débito',
  IRON_CONDOR: 'Iron Condor', CUSTOM_DEFINED: 'Personalizado',
};
const TIF_OPTIONS: readonly OrderTimeInForce[] = ['DAY', 'GTC', 'IOC', 'GTD'];

type LoadedQuote = { readonly key: string; readonly value: ExecComboQuote; readonly expires: number };

export function useAlpacaComboQuote(legs: readonly LegIntentInput[], enabled: boolean, minLegs = 2): ExecComboQuote | null {
  const key = JSON.stringify(legs);
  const [result, setResult] = useState<LoadedQuote | null>(null);
  useEffect(() => {
    if (!enabled) return;
    const payload = JSON.parse(key) as readonly LegIntentInput[];
    if (payload.length < minLegs || payload.length > 4 || payload.some(leg => parseOccSymbol(leg.symbol) === null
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
  }, [enabled, key, minLegs]);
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
  const fees = preview.feeBreakdown != null ? projectFeeBreakdown(preview.feeBreakdown, preview.roundTripFeeBreakdown) : null;
  const lotEff = projectLotEfficiency(preview.lotEfficiency);
  const whatIf = preview.whatIfMargin ?? null;
  return (
    <section className="grid gap-2 border-t border-[var(--border-subtle)] pt-3" aria-label="Vista previa de ejecución">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="font-semibold">Dry-Run Preview · {preview.venue ?? preview.env}</h3>
          {preview.stagedExitRulesCount != null && preview.stagedExitRulesCount > 0 && (
            <span className="rounded border border-emerald-500/50 bg-emerald-950/40 px-1.5 py-0.5 font-mono-num text-[10px] font-semibold text-emerald-300">
              Auto-Arm OCO · {preview.stagedExitRulesCount} {preview.stagedExitRulesCount === 1 ? 'regla' : 'reglas'}
            </span>
          )}
        </div>
        <span className="font-mono-num tabular-nums text-[12px]">
          {remaining === null ? '—' : remaining === 0 ? 'Vencida' : String(remaining) + ' s'}
        </span>
      </div>
      <dl className="grid grid-cols-2 gap-x-4 gap-y-1 font-mono-num text-[12px] tabular-nums sm:grid-cols-3">
        <div><dt className="text-[var(--text-secondary)]">Max Profit</dt><dd>{preview.unlimitedProfit ? 'Sin límite' : formatExecValue(preview.maxProfit)}</dd></div>
        <div><dt className="text-[var(--text-secondary)]">Max Loss</dt><dd>{formatExecValue(preview.maxLoss)}</dd></div>
        <div><dt className="text-[var(--text-secondary)]">Breakevens</dt><dd>{preview.breakevens.length ? preview.breakevens.map(x => formatExecValue(x)).join(' / ') : '—'}</dd></div>
        <div><dt className="text-[var(--text-secondary)]">{whatIf !== null ? 'Avail Funds After' : 'BP After'}</dt><dd>{formatExecValue(whatIf?.availableFundsAfterUsd ?? preview.buyingPowerAfter)}</dd></div>
        <div><dt className="text-[var(--text-secondary)]">{whatIf !== null ? 'Excess Liq After' : '% Equity'}</dt><dd>{whatIf !== null ? formatExecValue(whatIf.excessLiquidityAfterUsd) : formatExecValue(preview.riskPctOfEquity, '%')}</dd></div>
        <div><dt className="text-[var(--text-secondary)]">Límite / IMD After</dt><dd>{formatExecValue(preview.signedAlpacaLimit)}{whatIf !== null ? ' · IMD ' + formatExecValue(whatIf.intradayMarginDeficitAfterUsd) : ''}</dd></div>
      </dl>

      {fees !== null && <div className="grid gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-app)] p-2 text-[11px]"
        aria-label="Desglose IBKR Pro Tiered">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="font-semibold">Costos IBKR Pro Tiered (Base $1/pata)</span>
          <span className="font-mono-num font-semibold tabular-nums">
            Total ida ${fees.oneWayTotalUsd} · Est. ida y vuelta ${fees.roundTripTotalUsd}
          </span>
        </div>
        <div className="flex flex-wrap gap-x-3 gap-y-0.5 font-mono-num text-[var(--text-secondary)] tabular-nums">
          <span>Base ${fees.baseUsd}</span>
          <span>Exch ${fees.exchangeUsd}</span>
          <span>OCC ${fees.occUsd}</span>
          <span>ORF ${fees.orfUsd}</span>
          <span>CAT ${fees.catUsd}</span>
          <span>TAF ${fees.tafUsd}</span>
          <span>SEC31 ${fees.sec31Usd}</span>
          <span>Reg. total ${fees.regulatoryUsd}</span>
        </div>
        {lotEff !== null && <div className={'mt-1 flex flex-wrap items-center justify-between gap-2 rounded border px-2 py-1 font-mono-num tabular-nums '
          + (lotEff.warnAbove12Pct
            ? 'border-amber-500/60 bg-amber-950/30 text-amber-300'
            : 'border-[var(--border-subtle)] text-[var(--text-secondary)]')}>
          <span className="font-semibold">
            Eficiencia de Lote (1 vs. 2 lotes){lotEff.warnAbove12Pct ? ' · Comisiones > 12 % del crédito' : ''}
          </span>
          <span>
            1 lote RT: ${lotEff.lots1FeeUsd} ({lotEff.lots1PctText}) · 2 lotes RT: ${lotEff.lots2PerLotFeeUsd}/lote ({lotEff.lots2PctText})
          </span>
        </div>}
      </div>}

      {preview.resolvedLegs.length > 0 && <div className="flex flex-wrap gap-2 text-[11px] text-[var(--text-secondary)]">
        {preview.resolvedLegs.map(leg => {
          const badge = legQuoteQualityBadge(leg);
          return <span key={leg.symbol} className="inline-flex flex-wrap items-center gap-1 font-mono-num">
            <span>{leg.symbol} {leg.positionIntent}</span>
            {badge !== null && <span className={'rounded border px-1 py-0.5 text-[10px] font-semibold '
              + (badge.tone === 'warn' ? 'border-amber-500/60 text-amber-300' : 'border-red-500/60 text-red-400')}>
              {badge.label}
            </span>}
          </span>;
        })}
      </div>}
      {preview.errors.map(error => <p role="alert" className="text-[12px] text-red-400" key={error}>{execErrorMessage(error)}</p>)}
      {preview.warnings.map(warning => <p className="text-[12px] text-amber-400" key={warning}>{execErrorMessage(warning)}</p>)}
      <div className="flex flex-wrap gap-2">
        <button type="button" className={preview.env === 'LIVE' || preview.venue === 'IBKR_LIVE' ? critical : action} disabled={!ready}
          onClick={() => { void submitAlpacaPreview(); }}>Confirmar {preview.venue ?? preview.env} · {preview.qty}</button>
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
    snapshot: current,
    expirations: (current?.optionsChain?.availableExpirations ?? []).map(item => item.expirationDate),
    rows: chain?.key === query ? chain.rows : current?.volSurfaceSummary?.contracts ?? [],
    error: (failed === underlying && current === null) || (failed === query && chain?.key !== query),
  };
}

function blankLeg(side: 'buy' | 'sell' = 'buy'): LegIntentInput { return { symbol: '', side, ratioQty: 1 }; }

import { useLiveOptionsSlice } from '../../data/liveRuntimeBridge';
import { portfolioGreeks, portfolioLots, greekSummary } from './alpacaExecViewModel';
import { definedTimeSpread } from '../../../../src/core/execution/riskGate';

export function AlpacaMlegTicketBuilder({
  showPreview = true,
  chainRowsOverride,
  structuralContextOverride,
  daysToEarnings = null,
  showPayoffAndTpSl = true,
}: {
  readonly showPreview?: boolean;
  readonly chainRowsOverride?: readonly ExecChainRow[];
  readonly structuralContextOverride?: StructuralContextReading | null;
  readonly daysToEarnings?: number | null;
  readonly showPayoffAndTpSl?: boolean;
}) {
  const draft = useAlpacaExec(s => s.draftTicket);
  const env = useAlpacaExec(s => s.env);
  const venue = useAlpacaExec(s => s.venue);
  const health = useAlpacaExec(s => s.health);
  const busy = useAlpacaExec(s => s.busy);
  const positions = useAlpacaExec(s => s.positions?.env === s.env && s.rest === 'online' ? s.positions : null);
  const { options } = useLiveOptionsSlice(draft.underlying ? 'US:' + draft.underlying : null);
  const greeks = portfolioGreeks(draft.underlying, options, portfolioLots(positions, draft.underlying),
    draft.legs.map(leg => ({ symbol: leg.symbol, quantity: draft.qty * leg.ratioQty * (leg.side === 'buy' ? 1 : -1) })));
  const allowSingleLeg = supportsMultiVenueSingleLeg(venue);
  const minLegs = allowSingleLeg ? 1 : 2;
  const { expiration } = draft;
  const loaded = useOptionRows(draft.underlying, expiration);
  const expirations = loaded.expirations;
  const rows = chainRowsOverride !== undefined && chainRowsOverride.length > 0 ? chainRowsOverride : loaded.rows;
  const error = loaded.error;
  const quote = useAlpacaComboQuote(draft.legs, env !== null, minLegs);
  const price = quote?.pricing;
  const nowMs = Date.now();
  const activeDteDays = useMemo(() => {
    const exp = expiration !== '' ? expiration : parseOccSymbol(draft.legs[0]?.symbol ?? '')?.expiration ?? '';
    return exp === '' ? null : comboDte(exp, nowMs);
  }, [expiration, draft.legs, nowMs]);

  const structuralContext = useMemo(
    () =>
      structuralContextOverride ??
      extractStructuralContextFromSnapshot(loaded.snapshot, null, activeDteDays),
    [structuralContextOverride, loaded.snapshot, activeDteDays],
  );

  const effectiveSpot = useMemo(() => {
    if (structuralContext.spot !== null) return structuralContext.spot;
    const ctxSpot = draft.contextSnapshot?.spot != null ? Number(draft.contextSnapshot.spot) : Number.NaN;
    return Number.isFinite(ctxSpot) && ctxSpot > 0 ? ctxSpot : null;
  }, [structuralContext.spot, draft.contextSnapshot?.spot]);

  const t0Legs = useMemo(
    () =>
      buildWhatIfLegsFromDraft({
        legs: draft.legs,
        chainRows: rows,
        nowMs,
        fallbackIv: loaded.snapshot?.volSurfaceSummary?.atmIv ?? null,
      }),
    [draft.legs, rows, nowMs, loaded.snapshot?.volSurfaceSummary?.atmIv],
  );

  const estRoundTripFeesMicros = BigInt(Math.max(1, draft.legs.length)) * 2_100_000n;
  const estSpreadMicros =
    price?.ok === true ? (parseDecimalToMicros(price.comboSpreadAbs) ?? 40_000n) : 40_000n;

  const regimeTpSl = useMemo(
    () =>
      evaluateDraftRegimeTpSl({
        legs: draft.legs,
        priceType: draft.priceType,
        limitPriceAbs: draft.limitPriceAbs,
        qty: Math.max(1, draft.qty),
        dteDays: activeDteDays,
        roundTripFeesMicros: estRoundTripFeesMicros,
        comboSpreadMicros: estSpreadMicros,
        gammaRegime: structuralContext.gammaRegime,
        v22Regime: structuralContext.v22VrpRegime,
        daysToEarnings,
        t0Legs,
        spot: effectiveSpot,
      }),
    [
      draft.legs,
      draft.priceType,
      draft.limitPriceAbs,
      draft.qty,
      activeDteDays,
      estRoundTripFeesMicros,
      estSpreadMicros,
      structuralContext.gammaRegime,
      structuralContext.v22VrpRegime,
      daysToEarnings,
      t0Legs,
      effectiveSpot,
    ],
  );

  const payoffCurves = useMemo(() => {
    if (effectiveSpot === null || t0Legs === null || draft.qty < 1) return null;
    const openAbs = parseDecimalToMicros(draft.limitPriceAbs);
    const openNet = openAbs !== null && openAbs > 0n ? (draft.priceType === 'CREDIT' ? -openAbs : openAbs) : null;
    const firstStaged = draft.stagedExitRules?.[0] ?? null;
    const tpCloseRaw = firstStaged?.tpCloseNetDebit ?? firstStaged?.tpCloseDebitAbs ?? null;
    const slCloseRaw = firstStaged?.slCloseNetDebit ?? firstStaged?.slCloseDebitAbs ?? null;
    const tpCloseMicros = tpCloseRaw !== null ? parseDecimalToMicros(tpCloseRaw) : regimeTpSl?.ok === true ? regimeTpSl.tpCloseNetDebitMicros : null;
    const slCloseMicros = slCloseRaw !== null ? parseDecimalToMicros(slCloseRaw) : regimeTpSl?.ok === true ? regimeTpSl.slCloseNetDebitMicros : null;
    const scale = BigInt(draft.qty) * 100n;
    const tpGrossUsd =
      openNet !== null && tpCloseMicros !== null
        ? Number(-(openNet + tpCloseMicros) * scale) / 1_000_000
        : null;
    const slGrossUsd =
      openNet !== null && slCloseMicros !== null
        ? Number(-(openNet + slCloseMicros) * scale) / 1_000_000
        : null;
    return buildExecPayoffCurves({
      spot: effectiveSpot,
      legs: t0Legs,
      qty: draft.qty,
      tpGrossPnlUsd: tpGrossUsd,
      slGrossPnlUsd: slGrossUsd,
    });
  }, [effectiveSpot, t0Legs, draft.qty, draft.limitPriceAbs, draft.priceType, draft.stagedExitRules, regimeTpSl]);
  const timed = draft.strategyType === 'CUSTOM_DEFINED' && draft.legs.length >= 2 ? definedTimeSpread(draft.legs) : null;
  const limitMicros = parseDecimalToMicros(draft.limitPriceAbs);
  const limitValid = allowZeroAndSingleValid(allowSingleLeg, limitMicros);
  const gtdValid = draft.timeInForce !== 'GTD'
    || (typeof draft.expireAtUtcMs === 'number' && Number.isSafeInteger(draft.expireAtUtcMs) && draft.expireAtUtcMs > Date.now());
  const valid = draft.legs.length >= minLegs && draft.legs.length <= 4
    && draft.legs.every(leg => {
      const parsed = parseOccSymbol(leg.symbol);
      return parsed?.underlying === draft.underlying && (parsed.expiration === expiration || timed !== null)
        && Number.isSafeInteger(leg.ratioQty) && leg.ratioQty > 0;
    }) && new Set(draft.legs.map(leg => leg.symbol)).size === draft.legs.length
    && Number.isSafeInteger(draft.qty) && draft.qty > 0 && limitValid && gtdValid;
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
  const selectedTemplate = draft.ticketPreset === 'LONG_SINGLE' ? 'LONG_SINGLE_CUSTOM' : draft.strategyType;
  const midMicros = price?.ok === true && price.comboMidAbs !== null ? parseDecimalToMicros(price.comboMidAbs) : null;
  const canUseMid = price?.ok === true && price.comboMidAbs !== null && price.priceType !== null
    && (allowSingleLeg ? (midMicros !== null && midMicros >= 0n) : (midMicros !== null && midMicros > 0n));

  return (
    <div className="grid gap-3">
      <fieldset className="grid gap-3 disabled:opacity-70" disabled={locked}>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          <label className="grid gap-1 text-[11px]">Subyacente
            <input className={control} value={draft.underlying} maxLength={6} autoComplete="off" onChange={event => {
              const underlying = event.target.value.toUpperCase().replace(/[^A-Z]/g, '');
              setExecDraft({ underlying, expiration: '', legs: [], strategyType: 'CUSTOM_DEFINED', ticketPreset: null,
                contextSnapshot: null, limitPriceAbs: '', walkerConfig: null });
            }} />
          </label>
          <label className="grid gap-1 text-[11px]">Plantilla
            <select className={control} value={selectedTemplate} onChange={event => {
              const chosen = event.target.value;
              if (chosen === 'LONG_SINGLE_CUSTOM') {
                setExecDraft({
                  strategyType: 'CUSTOM_DEFINED',
                  ticketPreset: 'LONG_SINGLE',
                  legs: [blankLeg('buy')],
                  priceType: 'DEBIT',
                  limitPriceAbs: '',
                  walkerConfig: null,
                });
                return;
              }
              const strategyType = chosen as StrategyType;
              setExecDraft({ strategyType, ticketPreset: null, legs: templateSlots(strategyType).map(([, side]) => blankLeg(side)),
                priceType: strategyType.endsWith('_DEBIT') ? 'DEBIT' : 'CREDIT', limitPriceAbs: '', walkerConfig: null });
            }}>
              {allowSingleLeg && <option value="LONG_SINGLE_CUSTOM">Long 1-Leg (Call/Put)</option>}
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
        {allowSingleLeg && <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
          <label className="grid gap-1 text-[11px]">TIF
            <select className={control} aria-label="Time In Force" value={draft.timeInForce ?? 'DAY'}
              onChange={event => {
                const nextTif = event.target.value as OrderTimeInForce;
                setExecDraft({
                  timeInForce: nextTif,
                  ...(nextTif === 'GTD' ? {} : { expireAtUtcMs: null }),
                });
              }}>
              {TIF_OPTIONS.map(opt => <option key={opt} value={opt}>{opt}</option>)}
            </select>
          </label>
          {draft.timeInForce === 'GTD' && <label className="grid gap-1 text-[11px]">Expira GTD
            <input type="datetime-local" aria-label="Expira GTD" className={control + ' font-mono-num'}
              value={formatLocalDateTimeInput(draft.expireAtUtcMs)}
              onChange={event => {
                const parsed = Date.parse(event.target.value);
                setExecDraft({ expireAtUtcMs: Number.isFinite(parsed) ? parsed : null });
              }} />
          </label>}
          <label className="grid gap-1 text-[11px]">OCA Group (opcional)
            <input className={control} maxLength={64} placeholder="ej. oca-spy-1" value={draft.ocaGroupId ?? ''}
              onChange={event => { setExecDraft({ ocaGroupId: event.target.value }); }} />
          </label>
        </div>}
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
          const legQuote = quote?.quotes[index];
          const qBadge = legQuoteQualityBadge(legQuote);
          const change = (patch: Partial<LegIntentInput>): void => { setExecDraft({ legs: draft.legs.map((entry, i) =>
            i === index ? { ...entry, ...patch } : entry) }); };
          return (
            <div key={index} className="grid gap-1">
              <div className="grid grid-cols-[minmax(4.5rem,auto)_minmax(0,1fr)_auto_3.5rem_auto] items-center gap-1.5">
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
                <div className="flex items-center gap-0.5">
                  <button type="button" className={action + ' px-1.5 py-1 text-[10px]'}
                    aria-label={'Bajar strike pata ' + String(index + 1)}
                    disabled={nudgeDraftLegStrike(draft.legs, index, -1, rows) === null}
                    onClick={() => {
                      const nudged = nudgeDraftLegStrike(draft.legs, index, -1, rows);
                      if (nudged !== null) setExecDraft({ legs: nudged });
                    }}>◀</button>
                  <button type="button" className={action + ' px-1.5 py-1 text-[10px]'}
                    aria-label={'Subir strike pata ' + String(index + 1)}
                    disabled={nudgeDraftLegStrike(draft.legs, index, 1, rows) === null}
                    onClick={() => {
                      const nudged = nudgeDraftLegStrike(draft.legs, index, 1, rows);
                      if (nudged !== null) setExecDraft({ legs: nudged });
                    }}>▶</button>
                </div>
                <input type="number" min="1" className={control} aria-label={'Ratio de pata ' + String(index + 1)}
                  value={leg.ratioQty === 0 ? '' : leg.ratioQty}
                  onChange={event => { change({ ratioQty: Number(event.target.value) }); }} />
                {slot === undefined && <button type="button" className={action} aria-label={'Quitar pata ' + String(index + 1)}
                  onClick={() => { setExecDraft({ legs: draft.legs.filter((_, i) => i !== index) }); }}>×</button>}
              </div>
              {(legQuote != null || qBadge !== null) && <div className="flex flex-wrap items-center gap-2 pl-1 font-mono-num text-[11px] text-[var(--text-secondary)] tabular-nums">
                {legQuote != null && <span>Bid {formatExecValue(legQuote.bid)} ({legQuote.bidSize ?? '—'}) · Ask {formatExecValue(legQuote.ask)} ({legQuote.askSize ?? '—'})</span>}
                {qBadge !== null && <span className={'rounded border px-1.5 py-0.5 text-[10px] font-semibold '
                  + (qBadge.tone === 'warn' ? 'border-amber-500/60 bg-amber-950/30 text-amber-300' : 'border-red-500/60 bg-red-950/30 text-red-400')}>
                  {qBadge.label}
                </span>}
              </div>}
            </div>
          );
        })}
        {draft.strategyType === 'CUSTOM_DEFINED' && draft.legs.length < 4 && <button type="button"
          className={action + ' justify-self-start'} onClick={() => { setExecDraft({ ticketPreset: null, legs: [...draft.legs, blankLeg()] }); }}>Añadir pata</button>}
        {error && <p role="status" className="text-[12px] text-amber-400">Cadena OPRA no disponible.</p>}
        <div className="grid grid-cols-3 gap-2 border-y border-[var(--border-subtle)] py-2 font-mono-num text-[12px] tabular-nums">
          <span>Bid {formatExecValue(price?.ok === true ? price.comboBidAbs : null)}</span>
          <span>Mid {formatExecValue(price?.ok === true ? price.comboMidAbs : null)}</span>
          <span>Ask {formatExecValue(price?.ok === true ? price.comboAskAbs : null)}</span>
          <span className={'col-span-3 ' + (wide ? 'text-amber-400' : 'text-[var(--text-secondary)]')}>
            NBBO OPRA · Spread {formatExecValue(spread, '%')}{wide ? ' · Amplio' : ''}
            {price?.ok === false ? ' · ' + execErrorMessage(price.reason) : ''}
          </span>
        </div>
        {draft.ocoPreset != null && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded border border-emerald-500/40 bg-emerald-950/20 px-2.5 py-1.5 text-[11px]">
            <div className="flex flex-wrap items-center gap-2 font-mono-num">
              <strong className="text-emerald-300">Sugerencia OCO</strong>
              <label className="inline-flex items-center gap-1">TP
                <input
                  className={control + ' w-16 font-mono-num'}
                  value={draft.ocoPreset.tpLimitAbs}
                  onChange={e => setExecDraft({ ocoPreset: { ...draft.ocoPreset!, tpLimitAbs: e.target.value } })}
                />
              </label>
              <label className="inline-flex items-center gap-1">SL
                <input
                  className={control + ' w-16 font-mono-num'}
                  value={draft.ocoPreset.slTriggerAbs}
                  onChange={e => setExecDraft({ ocoPreset: { ...draft.ocoPreset!, slTriggerAbs: e.target.value } })}
                />
              </label>
              <span className="text-[10px] text-[var(--text-secondary)]">(50% créd. / 2× créd.)</span>
            </div>
            <button
              type="button"
              className={action}
              onClick={() => setExecDraft({ ocaGroupId: draft.ocaGroupId?.trim() || `oco-${draft.underlying.toLowerCase()}-${Date.now().toString(36)}` })}
            >
              Asignar Grupo OCO
            </button>
          </div>
        )}
        {showPayoffAndTpSl && draft.legs.some(l => l.symbol !== '') && (
          <div className="grid gap-2">
            <ExecPayoffDiagramSvg curves={payoffCurves} structuralContext={structuralContext} />
            <RegimeTpSlDesigner
              underlying={draft.underlying}
              venueSupportsAutoArm={allowSingleLeg}
              priceType={draft.priceType}
              openLimitAbs={draft.limitPriceAbs}
              qty={Math.max(1, draft.qty)}
              roundTripFeesMicros={estRoundTripFeesMicros}
              regimeResult={regimeTpSl}
              autoArmOco={draft.autoArmOco !== false}
              trancheSplitEnabled={draft.trancheSplitEnabled === true}
              ocaGroupId={draft.ocaGroupId ?? ''}
              stagedExitRules={draft.stagedExitRules ?? null}
              onChangeAutoArm={(enabled) => { setExecDraft({ autoArmOco: enabled }); }}
              onChangeTrancheSplit={(enabled) => { setExecDraft({ trancheSplitEnabled: enabled }); }}
              onChangeStagedRules={(rules) => { setExecDraft({ stagedExitRules: rules }); }}
            />
          </div>
        )}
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
          <button type="button" className={action} disabled={!canUseMid}
            onClick={() => { if (price?.ok && price.comboMidAbs !== null && price.priceType !== null)
              updateLimit(price.comboMidAbs, price.priceType); }}>Usar Mid</button>
          <label className="flex items-center gap-1 py-1.5 text-[11px]" title="Concesión automática progresiva con LimitWalker">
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

function allowZeroAndSingleValid(allowZero: boolean, micros: bigint | null): boolean {
  if (micros === null) return false;
  return allowZero ? micros >= 0n : micros > 0n;
}
