import { useEffect, useMemo, useRef, useState } from 'react';
import { parsePositiveDecimalToMicros } from '../../../../src/core/execution/decimalMicros';
import type { BrokerVenue, ComboPositionViewDto, ExchangeFeeProfile, MatchingPolicy } from '../../../../src/core/execution/index';
import type { StrategyThesisFilter } from '../../../../src/core/options/strategyViabilityRanker';
import { alpacaExecClient, type ExecChainRow, type ExecUnderlying } from '../../api/alpacaExecClient';
import {
  changeAlpacaMode, changeExecutionVenue, killAlpacaOrders, preloadRiskAlertClose,
  refreshPortfolioAnalytics, resetSimAccount, setExecDraft, updateSimConfig, useAlpacaExec,
} from '../../data/alpacaExecStore';
import { useLiveOptionsSlice } from '../../data/liveRuntimeBridge';
import {
  AlpacaMlegTicketBuilder, action, control, critical, panel,
} from './AlpacaMlegTicketBuilder';
import { AlpacaActiveOrders, AlpacaEnvironmentBadge, ExecFeedback } from './AlpacaFloatingExecWindow';
import { ActiveWalkersPanel } from './ActiveWalkersPanel';
import { ExecutionJournalPanel } from './ExecutionJournalPanel';
import { SyntheticRulesPanel } from './SyntheticRulesPanel';
import { ExecTickerSelector } from './ExecTickerSelector';
import { ViablePresetsStrip } from './ViablePresetsStrip';
import { InteractiveExecChain, type ExecExpiryChipMeta } from './InteractiveExecChain';
import { LiveStrategyPositionManager } from './LiveStrategyPositionManager';
import { StrategyRollModal } from './StrategyRollModal';
import { PortfolioRiskBudgetBar } from './PortfolioRiskBudgetBar';
import { PortfolioStressMatrixPanel } from './PortfolioStressMatrixPanel';
import { ThetaHarvestScannerPanel } from './ThetaHarvestScannerPanel';
import {
  canonicalOptionSymbol, comboDte, formatExecValue, projectPortfolioGreeksSummary, projectRegTMetrics, projectRiskAlertItems,
  supportsMultiVenueSingleLeg,
} from './alpacaExecViewModel';
import {
  adjustDraftLegRatio,
  applyViablePresetToDraft,
  buildViablePresetsForChain,
  extractStructuralContextFromSnapshot,
  inferStrategyTypeAndFlow,
  nudgeDraftLegStrike,
  toggleChainLegInDraft,
} from './execWorkstationViewModel';

function LiveConfirmation({ targetVenue, onClose }: {
  readonly targetVenue: 'ALPACA_LIVE' | 'IBKR_LIVE';
  readonly onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [verified, setVerified] = useState(false);
  const [phrase, setPhrase] = useState('');
  const busy = useAlpacaExec(s => s.busy);
  const env = useAlpacaExec(s => s.env);
  const venue = useAlpacaExec(s => s.venue);
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  useEffect(() => {
    if ((targetVenue === 'ALPACA_LIVE' && env === 'LIVE') || (targetVenue === 'IBKR_LIVE' && venue === 'IBKR_LIVE')) {
      onClose();
    }
  }, [env, onClose, targetVenue, venue]);
  return <dialog ref={dialog} aria-labelledby="exec-live-title" onCancel={onClose}
    className={panel + ' m-auto max-w-[min(26rem,calc(100vw-24px))] p-4 text-[var(--text-primary)] backdrop:bg-black/60'}>
    <div className="grid gap-3">
      <h2 id="exec-live-title" className="font-bold text-red-400">
        Habilitar órdenes reales ({targetVenue === 'IBKR_LIVE' ? 'IBKR_LIVE' : 'Alpaca LIVE'})
      </h2>
      <label className="flex items-start gap-2 text-[13px]">
        <input type="checkbox" checked={verified} onChange={event => { setVerified(event.target.checked); }} />
        Confirmo que las órdenes se enviarán a cuenta real ({targetVenue === 'IBKR_LIVE' ? 'Interactive Brokers' : 'Alpaca Markets'}).
      </label>
      <label className="grid gap-1 text-[12px]">Escribí ENABLE_LIVE_TRADING
        <input className={control} autoComplete="off" spellCheck={false} value={phrase} disabled={!verified}
          onChange={event => { setPhrase(event.target.value); }} />
      </label>
      <ExecFeedback />
      <div className="flex justify-end gap-2">
        <button type="button" className={action} onClick={onClose}>Volver</button>
        <button type="button" className={critical} disabled={!verified || phrase !== 'ENABLE_LIVE_TRADING' || busy !== null}
          onClick={() => {
            if (targetVenue === 'IBKR_LIVE') void changeExecutionVenue('IBKR_LIVE', phrase);
            else void changeAlpacaMode('LIVE', phrase);
          }}>Habilitar {targetVenue === 'IBKR_LIVE' ? 'IBKR LIVE' : 'LIVE'}</button>
      </div>
    </div>
  </dialog>;
}

function ResetSimModal({ defaultAmount, onClose }: { readonly defaultAmount: string; readonly onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [amount, setAmount] = useState(defaultAmount);
  const [localError, setLocalError] = useState<string | null>(null);
  const busy = useAlpacaExec(s => s.busy);
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  const submitReset = async (): Promise<void> => {
    const trimmed = amount.trim();
    if (parsePositiveDecimalToMicros(trimmed) === null) {
      setLocalError('Ingresá un monto inicial positivo válido (ej. 10000.00).');
      return;
    }
    setLocalError(null);
    await resetSimAccount(trimmed);
    onClose();
  };
  return <dialog ref={dialog} aria-labelledby="sim-reset-title" onCancel={onClose}
    className={panel + ' m-auto max-w-[min(25rem,calc(100vw-24px))] p-4 text-[var(--text-primary)] backdrop:bg-black/60'}>
    <div className="grid gap-3">
      <h2 id="sim-reset-title" className="font-bold">Resetear Cuenta LOCAL_SIM</h2>
      <p className="text-[12px] text-[var(--text-secondary)]">
        Cancela órdenes activas, cierra lotes locales, despinnea contratos y reinicia el efectivo disponible.
      </p>
      <label className="grid gap-1 text-[12px]">Capital inicial (USD)
        <input className={control + ' font-mono-num tabular-nums'} inputMode="decimal" value={amount}
          onChange={event => { setAmount(event.target.value); setLocalError(null); }} />
      </label>
      {localError !== null && <p role="alert" className="text-[12px] text-red-400">{localError}</p>}
      <div className="flex justify-end gap-2">
        <button type="button" className={action} onClick={onClose}>Cancelar</button>
        <button type="button" className={critical} disabled={busy !== null}
          onClick={() => { void submitReset(); }}>Confirmar Reset</button>
      </div>
    </div>
  </dialog>;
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

const VENUES: readonly BrokerVenue[] = ['LOCAL_SIM', 'IBKR_PAPER', 'IBKR_LIVE', 'ALPACA_PAPER'];

export function AlpacaExecutionModule() {
  const env = useAlpacaExec(s => s.env);
  const venue = useAlpacaExec(s => s.venue);
  const capabilities = useAlpacaExec(s => s.venueCapabilities);
  const simConfig = useAlpacaExec(s => s.simConfig);
  const account = useAlpacaExec(s => s.account);
  const positions = useAlpacaExec(s => s.positions);
  const greeks = useAlpacaExec(s => s.greeks);
  const portfolioAnalytics = useAlpacaExec(s => s.portfolioAnalytics ?? null);
  const mutedPositionIds = useAlpacaExec(s => s.mutedPositionIds ?? []);
  const riskAlerts = useAlpacaExec(s => s.riskAlerts);
  const oratsQuota = useAlpacaExec(s => s.oratsQuota);
  const rest = useAlpacaExec(s => s.rest);
  const ws = useAlpacaExec(s => s.ws);
  const health = useAlpacaExec(s => s.health);
  const busy = useAlpacaExec(s => s.busy);
  const floating = useAlpacaExec(s => s.windowMode);
  const draft = useAlpacaExec(s => s.draftTicket);
  const [confirmLive, setConfirmLive] = useState<'ALPACA_LIVE' | 'IBKR_LIVE' | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);
  const [rollCombo, setRollCombo] = useState<ComboPositionViewDto | null>(null);
  const [thesisFilter, setThesisFilter] = useState<StrategyThesisFilter>('OPTIMAL_TODAY');
  const [deskSnapshot, setDeskSnapshot] = useState<{ readonly symbol: string; readonly data: ExecUnderlying } | null>(null);
  const [chainByExpiry, setChainByExpiry] = useState<Readonly<Record<string, readonly ExecChainRow[]>>>({});
  const [loadingExpiry, setLoadingExpiry] = useState(false);
  const spots = useComboSpots([...new Set(positions?.combos.map(combo => combo.underlying) ?? [])].sort().join(','));
  const now = Date.now();

  const positionsCountKey = `${String(positions?.combos.length ?? 0)}:${String(positions?.collateral.length ?? 0)}:${venue}`;
  useEffect(() => {
    if (typeof window === 'undefined' || env === null) return;
    void refreshPortfolioAnalytics();
  }, [env, positionsCountKey]);

  const activeUnderlying = draft.underlying.trim().toUpperCase();
  const activeExpiration = draft.expiration;
  const { options: liveOptionsForDesk } = useLiveOptionsSlice(activeUnderlying !== '' ? `US:${activeUnderlying}` : null);

  // Hydrate selected underlying snapshot cleanly on ticker change
  useEffect(() => {
    if (typeof window === 'undefined' || !/^[A-Z]{1,6}$/.test(activeUnderlying)) return;
    const ctrl = new AbortController();
    void alpacaExecClient
      .underlying(activeUnderlying, ctrl.signal)
      .then((data) => {
        if (ctrl.signal.aborted) return;
        setDeskSnapshot({ symbol: activeUnderlying, data });
        const initialRows = data.volSurfaceSummary?.contracts ?? [];
        const grouped: Record<string, ExecChainRow[]> = {};
        for (const r of initialRows) {
          const list = grouped[r.expirationDate];
          if (list === undefined) grouped[r.expirationDate] = [r];
          else list.push(r);
        }
        setChainByExpiry(grouped);
        if (activeExpiration === '') {
          const firstExp = data.optionsChain?.availableExpirations[0]?.expirationDate ?? Object.keys(grouped).sort()[0] ?? '';
          if (firstExp !== '') {
            setExecDraft({ expiration: firstExp });
          }
        }
      })
      .catch(() => undefined);
    return () => {
      ctrl.abort();
    };
  }, [activeUnderlying, activeExpiration]);

  // On-demand /api/options/expiry load when switching expiry chips
  useEffect(() => {
    if (
      typeof window === 'undefined' ||
      !/^[A-Z]{1,6}$/.test(activeUnderlying) ||
      !/^\d{4}-\d{2}-\d{2}$/.test(activeExpiration) ||
      chainByExpiry[activeExpiration] !== undefined
    ) {
      return;
    }
    const ctrl = new AbortController();
    setLoadingExpiry(true);
    void alpacaExecClient
      .chain(activeUnderlying, activeExpiration, ctrl.signal)
      .then((res) => {
        if (ctrl.signal.aborted) return;
        setChainByExpiry((prev) => ({ ...prev, [activeExpiration]: res.contracts }));
      })
      .catch(() => undefined)
      .finally(() => {
        if (!ctrl.signal.aborted) setLoadingExpiry(false);
      });
    return () => {
      ctrl.abort();
    };
  }, [activeUnderlying, activeExpiration, chainByExpiry]);

  const currentSnap = deskSnapshot?.symbol === activeUnderlying ? deskSnapshot.data : null;
  const activeDteDays = activeExpiration !== '' ? comboDte(activeExpiration, now) : null;
  const structuralContext = useMemo(
    () => extractStructuralContextFromSnapshot(currentSnap, null, activeDteDays),
    [currentSnap, activeDteDays],
  );

  const expiryChips: readonly ExecExpiryChipMeta[] = useMemo(() => {
    const rawList = currentSnap?.optionsChain?.availableExpirations ?? [];
    const seen = new Set<string>();
    const out: ExecExpiryChipMeta[] = [];
    for (const item of rawList) {
      if (seen.has(item.expirationDate)) continue;
      seen.add(item.expirationDate);
      const dte = item.daysToExpiry ?? comboDte(item.expirationDate, now);
      out.push({
        expirationDate: item.expirationDate,
        daysToExpiry: dte,
        atmIvPct: currentSnap?.volSurfaceSummary?.atmIv ?? null,
      });
    }
    for (const exp of Object.keys(chainByExpiry).sort()) {
      if (seen.has(exp)) continue;
      seen.add(exp);
      out.push({
        expirationDate: exp,
        daysToExpiry: comboDte(exp, now),
        atmIvPct: currentSnap?.volSurfaceSummary?.atmIv ?? null,
      });
    }
    return out;
  }, [currentSnap, chainByExpiry, now]);

  const activeChainRows = useMemo(
    () =>
      activeExpiration !== '' && chainByExpiry[activeExpiration] !== undefined
        ? chainByExpiry[activeExpiration]
        : Object.values(chainByExpiry).flat(),
    [activeExpiration, chainByExpiry],
  );

  const nlvUsdNum = useMemo(() => {
    const raw = account?.netLiquidationUsd ?? account?.equity ?? '10000';
    const num = Number(raw);
    return Number.isFinite(num) && num > 0 ? num : 10_000;
  }, [account?.netLiquidationUsd, account?.equity]);

  const availUsdNum = useMemo(() => {
    const raw = account?.availableFundsUsd ?? account?.buyingPower;
    const num = raw != null ? Number(raw) : Number.NaN;
    return Number.isFinite(num) && num > 0 ? num : nlvUsdNum;
  }, [account?.availableFundsUsd, account?.buyingPower, nlvUsdNum]);

  const todayEtIso = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);

  const viablePresets = useMemo(
    () =>
      buildViablePresetsForChain({
        underlying: activeUnderlying,
        spot: structuralContext.spot,
        tradeDate: todayEtIso,
        rowsByExpiry: chainByExpiry,
        nowMs: now,
        snapshot: currentSnap,
        nlvUsd: nlvUsdNum,
        availableFundsUsd: availUsdNum,
        exchangeProfile: simConfig?.exchangeProfile ?? 'PRO_RATA_NEUTRAL',
        thesisFilter,
      }),
    [
      activeUnderlying,
      structuralContext.spot,
      todayEtIso,
      chainByExpiry,
      now,
      currentSnap,
      nlvUsdNum,
      availUsdNum,
      simConfig?.exchangeProfile,
      thesisFilter,
    ],
  );

  const regT = projectRegTMetrics(account);
  const greeksView = projectPortfolioGreeksSummary(greeks);
  const alertItems = projectRiskAlertItems(riskAlerts);
  const lowOratsQuota = oratsQuota?.monthlyQuotaRemaining != null && oratsQuota.monthlyQuotaLimit != null
    && oratsQuota.monthlyQuotaLimit > 0
    && (oratsQuota.monthlyQuotaRemaining / oratsQuota.monthlyQuotaLimit) < 0.1;

  const isLocalSim = venue === 'LOCAL_SIM';
  const simInitialCash = simConfig?.initialCashUsd ?? account?.simConfig?.initialCashUsd ?? '10000.00';

  const selectVenue = (target: BrokerVenue): void => {
    if (target === venue) return;
    if (target === 'IBKR_LIVE') {
      setConfirmLive('IBKR_LIVE');
      return;
    }
    void changeExecutionVenue(target);
  };

  return (
    <div className="grid gap-4" aria-label="Estación de Ejecución Multi-Venue">
      <section className={panel + ' grid gap-3 p-3'} aria-label="Cuenta, Venue y Reg-T">
        <div className="flex flex-wrap items-center gap-2">
          <AlpacaEnvironmentBadge env={env} venue={venue} />
          <div className="flex flex-wrap items-center gap-1" role="group" aria-label="Selector de Venue">
            {VENUES.map(v => {
              const disabledAlpaca = v === 'ALPACA_PAPER' && capabilities !== null && !capabilities.alpacaPaper;
              const isSelected = venue === v;
              const btnClass = v === 'IBKR_LIVE' ? critical : action;
              return <button key={v} type="button"
                className={btnClass + (isSelected ? ' border-sky-400 bg-sky-950/40 text-sky-200' : '')}
                aria-pressed={isSelected}
                disabled={busy !== null || disabledAlpaca}
                title={disabledAlpaca ? 'Configurá ALPACA_PAPER_KEY_ID / ALPACA_PAPER_SECRET_KEY en el servidor para habilitar ALPACA_PAPER.' : undefined}
                onClick={() => { selectVenue(v); }}>
                {v}
              </button>;
            })}
          </div>
          {venue === 'ALPACA_PAPER' && <>
            <button type="button" className={action} disabled={env === null || busy !== null || (env === 'PAPER' && !health?.isKillSwitchActive)}
              onClick={() => { void changeAlpacaMode('PAPER'); }}>PAPER</button>
            <button type="button" className={critical} disabled={env === null || busy !== null || health?.isLiveArmed === true}
              onClick={() => { setConfirmLive('ALPACA_LIVE'); }}>ALPACA LIVE</button>
          </>}
          <span className="font-mono-num text-[11px] text-[var(--text-secondary)]">
            REST {rest === 'online' ? 'conectado' : rest === 'offline' ? 'sin conexión' : '—'}
            {' · WS '}{ws === 'connected' ? health?.isSynchronized ? 'sincronizado' : 'conectado' : '—'}
          </span>
          <button type="button" className={critical + ' ml-auto'} disabled={env === null || busy === 'kill'}
            onClick={() => { void killAlpacaOrders(); }}>KILL SWITCH</button>
        </div>

        {isLocalSim && <div className="flex flex-wrap items-center gap-2 rounded border border-[var(--border-subtle)] bg-[var(--bg-app)] p-2 text-[12px]"
          aria-label="Controles rápidos LOCAL_SIM">
          <label className="flex items-center gap-1.5">
            <span className="text-[var(--text-secondary)]">Matching</span>
            <select className={control} aria-label="Política de matching LOCAL_SIM"
              value={simConfig?.matchingPolicy ?? 'CALIBRATED_COB'} disabled={busy !== null}
              onChange={event => {
                void updateSimConfig({ matchingPolicy: event.target.value as MatchingPolicy });
              }}>
              <option value="CALIBRATED_COB">CALIBRATED_COB</option>
              <option value="STRICT_NATURAL">STRICT_NATURAL</option>
            </select>
          </label>
          <label className="flex items-center gap-1.5">
            <span className="text-[var(--text-secondary)]">Perfil Exchange</span>
            <select className={control} aria-label="Perfil exchange IBKR"
              value={simConfig?.exchangeProfile ?? 'PRO_RATA_NEUTRAL'} disabled={busy !== null}
              onChange={event => {
                void updateSimConfig({ exchangeProfile: event.target.value as ExchangeFeeProfile });
              }}>
              <option value="PRO_RATA_NEUTRAL">PRO_RATA (0.00)</option>
              <option value="CONSERVATIVE_TAKER">TAKER (+0.25)</option>
              <option value="PASSIVE_MAKER">MAKER (-0.20)</option>
            </select>
          </label>
          <button type="button" className={action + ' ml-auto'} disabled={busy !== null}
            onClick={() => { setConfirmReset(true); }}>
            Resetear Sim (USD {formatExecValue(simInitialCash)})
          </button>
        </div>}

        <dl className="grid grid-cols-2 gap-3 font-mono-num text-[12px] sm:grid-cols-6" aria-label="Margen Reg-T y FINRA 4210">
          <div><dt className="text-[var(--text-secondary)]">NLV</dt><dd className="text-[15px] font-semibold tabular-nums">{regT.nlv}</dd></div>
          <div><dt className="text-[var(--text-secondary)]">ELV</dt><dd className="text-[15px] font-semibold tabular-nums">{regT.elv}</dd></div>
          <div>
            <dt className="text-[var(--text-secondary)]">Available Funds</dt>
            <dd className="text-[15px] font-semibold text-sky-300 tabular-nums">{regT.availableFunds}</dd>
          </div>
          <div><dt className="text-[var(--text-secondary)]">Excess Liquidity</dt><dd className="text-[15px] font-semibold tabular-nums">{regT.excessLiquidity}</dd></div>
          <div>
            <dt className="text-[var(--text-secondary)]">Init / Maint / Res.</dt>
            <dd className="text-[13px] font-semibold tabular-nums">{regT.initMarginReq} / {regT.maintMarginReq} · R {regT.openOrderReserve}</dd>
          </div>
          <div>
            <dt className="text-[var(--text-secondary)]">Riesgo Def. / IMD</dt>
            <dd className="text-[14px] font-semibold tabular-nums">
              {formatExecValue(account?.openDefinedRiskUsd)} ({formatExecValue(account?.openDefinedRiskPct, '%')})
              {regT.hasImd && <span role="alert" className="ml-1.5 rounded border border-red-500 bg-red-950 px-1.5 py-0.5 text-[11px] font-bold text-red-200">
                IMD ${regT.imdUsd}
              </span>}
            </dd>
          </div>
        </dl>

        <div className="grid gap-2 border-t border-[var(--border-subtle)] pt-2" aria-label="Griegas vivas del portafolio">
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[var(--text-secondary)]">
            <span className="font-semibold text-[var(--text-primary)]">Griegas Sub-Segundo del Portafolio</span>
            <span className="font-mono-num tabular-nums">
              Cobertura: {greeksView.coverageText}
              {greeksView.status === 'PARTIAL_OR_UNAVAILABLE' && <span className="ml-2 text-amber-400">· PARCIAL / FALTAN PARÁMETROS ORATS</span>}
            </span>
          </div>
          <dl className="grid grid-cols-2 gap-3 font-mono-num text-[12px] sm:grid-cols-5">
            <div><dt className="text-[var(--text-secondary)]">Net Δ</dt><dd className="text-[14px] font-semibold tabular-nums">{greeksView.netDelta}</dd></div>
            <div><dt className="text-[var(--text-secondary)]">SPY β-Δ</dt><dd className="text-[14px] font-semibold tabular-nums">{greeksView.spyBetaDelta}</dd></div>
            <div><dt className="text-[var(--text-secondary)]">Γ ($/1%)</dt><dd className="text-[14px] font-semibold tabular-nums">{greeksView.gamma1Pct}</dd></div>
            <div><dt className="text-[var(--text-secondary)]">Θ ($/día)</dt><dd className="text-[14px] font-semibold tabular-nums">{greeksView.thetaDay}</dd></div>
            <div><dt className="text-[var(--text-secondary)]">Vega ($/1% IV)</dt><dd className="text-[14px] font-semibold tabular-nums">{greeksView.vega1Pt}</dd></div>
          </dl>
        </div>

        <div className="grid gap-2 border-t border-[var(--border-subtle)] pt-2 text-[12px]" aria-label="Alertas operativas">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-semibold">Alertas Operativas · Pin Risk · Ex-Div T-1 · ORATS Quota</span>
            <span className={'font-mono-num text-[11px] tabular-nums ' + (lowOratsQuota ? 'font-bold text-amber-300' : 'text-[var(--text-secondary)]')}>
              ORATS Quota · Req {oratsQuota?.rateLimitRemaining ?? '—'}/{oratsQuota?.rateLimitLimit ?? '—'}
              {' · Mes '}{oratsQuota?.monthlyQuotaRemaining ?? '—'}/{oratsQuota?.monthlyQuotaLimit ?? '—'}
              {' · Tier '}{oratsQuota?.effectiveTier ?? '—'}
            </span>
          </div>
          {regT.hasImd && <div role="alert" className="rounded border border-red-500/80 bg-red-950/60 px-2.5 py-1.5 text-[12px] font-semibold text-red-200">
            INTRADAY MARGIN DEFICIT ACTIVO: Excess Liquidity negativo (${regT.imdUsd}). Reducí exposición o liquidá spreads cortos.
          </div>}
          {alertItems.length === 0
            ? <p className="text-[11px] text-[var(--text-secondary)]">Sin alertas activas de Pin Risk ni Ex-Div T-1.</p>
            : <ul className="grid gap-1.5">
                {alertItems.map(({ alert, tone, canPreloadClose, actionLabel }) => <li key={alert.alertId}
                  className={'flex flex-wrap items-center justify-between gap-2 rounded border px-2.5 py-1.5 '
                    + (tone === 'critical' ? 'border-red-500/70 bg-red-950/40 text-red-200'
                      : 'border-amber-500/60 bg-amber-950/30 text-amber-200')}>
                  <div className="min-w-0">
                    <span className="mr-2 font-mono-num text-[11px] font-bold">[{alert.kind}]</span>
                    <span className="font-semibold">{alert.underlying}</span>
                    {alert.symbol !== undefined && <span className="ml-1 font-mono-num text-[11px]">({alert.symbol})</span>}
                    <span className="ml-2 text-[12px]">{alert.message}</span>
                  </div>
                  {canPreloadClose && <button type="button" className={tone === 'critical' ? critical : action}
                    disabled={busy !== null} onClick={() => { void preloadRiskAlertClose(alert); }}>
                    {actionLabel}
                  </button>}
                </li>)}
              </ul>}
        </div>

        {health?.isKillSwitchActive === true && <p role="status" className="text-[12px] text-red-400">Interruptor de emergencia activo.</p>}
        <ExecFeedback />
      </section>

      {/* Zona Superior: Selector Profesional de Ticker + Cinta de Contexto Estructural */}
      <ExecTickerSelector
        selectedUnderlying={activeUnderlying}
        structuralContext={activeUnderlying !== '' ? structuralContext : null}
        onSelectUnderlying={(symbol) => {
          setChainByExpiry({});
          setExecDraft({
            underlying: symbol,
            expiration: '',
            legs: [],
            strategyType: 'CUSTOM_DEFINED',
            ticketPreset: null,
            limitPriceAbs: '',
            stagedExitRules: null,
            walkerConfig: null,
            contextSnapshot: null,
          });
        }}
      />

      {/* Zona Central Split-View: Izquierda (Presets Viables + Cadena Acoplada) | Derecha (Ticket + Payoff + Auto-Arm OCO) */}
      <div className="grid gap-3 xl:grid-cols-[1.25fr_1fr]">
        <div className="grid min-w-0 content-start gap-3">
          <ViablePresetsStrip
            underlying={activeUnderlying}
            ranked={viablePresets.ranked}
            totalEvaluated={viablePresets.totalEvaluated}
            thesisFilter={thesisFilter}
            onChangeThesisFilter={setThesisFilter}
            onSelectPreset={(preset) => {
              const patch = applyViablePresetToDraft(
                preset,
                activeUnderlying,
                structuralContext.snapshotDto,
              );
              setExecDraft(patch);
            }}
          />
          <InteractiveExecChain
            underlying={activeUnderlying}
            activeExpiration={activeExpiration}
            expirations={expiryChips}
            rows={activeChainRows}
            liveOptions={liveOptionsForDesk}
            draftLegs={draft.legs}
            spot={structuralContext.spot}
            structuralContext={activeUnderlying !== '' ? structuralContext : null}
            loadingExpiry={loadingExpiry}
            onSelectExpiration={(exp) => {
              setExecDraft({ expiration: exp });
            }}
            onToggleLeg={(symbol, side) => {
              const res = toggleChainLegInDraft(draft.legs, symbol, side);
              if (res.changed) {
                setExecDraft({
                  legs: res.legs,
                  strategyType: res.strategyType,
                  ticketPreset: res.ticketPreset,
                  priceType: res.priceType,
                  contextSnapshot: structuralContext.snapshotDto,
                });
              }
            }}
            onAdjustRatio={(symbol, delta) => {
              const nextLegs = adjustDraftLegRatio(draft.legs, symbol, delta);
              const inferred = inferStrategyTypeAndFlow(nextLegs);
              setExecDraft({ legs: nextLegs, ...inferred });
            }}
            onNudgeStrike={(symbol, direction) => {
              const compact = canonicalOptionSymbol(symbol);
              const idx = draft.legs.findIndex((l) => canonicalOptionSymbol(l.symbol) === compact);
              if (idx < 0) return;
              const nudged = nudgeDraftLegStrike(draft.legs, idx, direction, activeChainRows);
              if (nudged !== null) {
                const inferred = inferStrategyTypeAndFlow(nudged);
                setExecDraft({ legs: nudged, ...inferred });
              }
            }}
            onAddProtectiveWing={(wing) => {
              const nextLegs = [...draft.legs, wing];
              const inferred = inferStrategyTypeAndFlow(nextLegs);
              setExecDraft({ legs: nextLegs, ...inferred });
            }}
          />
        </div>

        <div className="grid min-w-0 content-start gap-3">
          <section className={panel + ' min-w-0 space-y-3 p-3'} aria-label="Constructor de órdenes">
            <h2 className="font-semibold">Constructor Multi-Leg ({supportsMultiVenueSingleLeg(venue) ? '1..4 patas' : '2..4 patas'})</h2>
            <AlpacaMlegTicketBuilder
              showPreview={floating !== 'EXPANDED'}
              chainRowsOverride={activeChainRows}
              structuralContextOverride={activeUnderlying !== '' ? structuralContext : null}
            />
          </section>
          <div className={panel + ' min-w-0 p-3'}><ActiveWalkersPanel /><AlpacaActiveOrders /></div>
        </div>
      </div>

      {/* Zona Inferior: Consola de Portafolio en Vivo + Gestor Dinámico de Lotes/Roll */}
      <PortfolioRiskBudgetBar analytics={portfolioAnalytics} />
      <LiveStrategyPositionManager
        combos={positions?.combos ?? null}
        envKey={positions?.env ?? (env ?? 'PAPER')}
        now={now}
        spots={spots}
        analytics={portfolioAnalytics}
        mutedIds={mutedPositionIds}
        onOpenRollModal={(combo) => { setRollCombo(combo); }}
      />
      <div className="grid gap-3 xl:grid-cols-2">
        <PortfolioStressMatrixPanel
          analytics={portfolioAnalytics}
          combos={positions?.combos ?? []}
          mutedIds={mutedPositionIds}
        />
        <ThetaHarvestScannerPanel
          analytics={portfolioAnalytics}
          combos={positions?.combos ?? []}
        />
      </div>
      <SyntheticRulesPanel />
      <ExecutionJournalPanel changeEnv={requested => {
        if (requested === env) return;
        if (requested === 'LIVE') setConfirmLive('ALPACA_LIVE');
        else void changeAlpacaMode('PAPER');
      }} />
      <div className="grid gap-3 sm:grid-cols-2">
        <section className={panel + ' grid gap-2 p-3 text-[12px]'}>
          <h2 className="font-semibold">Colateral &amp; Acciones Asignadas</h2>
          {positions === null ? <p>—</p> : positions.collateral.length === 0 ? <p>Sin lotes de acciones asignadas.</p>
            : positions.collateral.map(item => <p key={item.symbol} className="font-mono-num tabular-nums">
              {item.symbol} · {formatExecValue(item.signedQty)} acc · Prom {formatExecValue(item.averageEntryPrice)} · MV {formatExecValue(item.marketValue)}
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
      {rollCombo !== null && (
        <StrategyRollModal
          combo={rollCombo}
          spot={spots[rollCombo.underlying] ?? null}
          nowMs={now}
          onClose={() => { setRollCombo(null); }}
        />
      )}
      {confirmLive !== null && <LiveConfirmation targetVenue={confirmLive} onClose={() => { setConfirmLive(null); }} />}
      {confirmReset && <ResetSimModal defaultAmount={simInitialCash} onClose={() => { setConfirmReset(false); }} />}
    </div>
  );
}
