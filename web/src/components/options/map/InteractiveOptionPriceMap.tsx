import React, { useCallback, useDeferredValue, useMemo, useState } from 'react';
import { motion } from 'motion/react';
import { Minus, Plus, PanelRight } from 'lucide-react';
import { fmtNum } from '../../../data/marketData';
import {
  getLiveOptionsForUnderlying,
  useLiveBridgeSelector,
} from '../../../data/liveRuntimeBridge';
import {
  FX_EASE,
  Market,
  MapGoal,
  MapMode,
  PricedLeg,
  atmIv,
  evaluatePlanningCandidates,
  dateAt,
  fk,
  goalCenter,
  goalGain,
  goalReady,
  pickThree,
  probAbove,
  signedMoney,
  sizeForBudget,
} from '../engine';
import { reviseStructure, type PlanningDraft } from '../planningDraft';
import { evaluatePlanningLegs } from '../planningEvaluation';
import { type OptionExerciseStyle, money, pct } from '../engine';
import { createPointerStore, TooltipInfo } from './mapShared';
import { MapLayers, MapTiming, VolatilityMapChart, useMapGeometry } from './VolatilityMapChart';
import { MapReadout, MapTooltip } from './MapTooltip';
import { ROLES, StrategyCards } from './StrategyCards';
import { StrategyDetailPanel } from './StrategyDetailPanel';

const MODES: { id: MapMode; label: string; prompt: string }[] = [
  { id: 'precio', label: 'Un precio', prompt: 'Tocá a qué precio llega y para cuándo. Arrastrá el punto para afinarlo.' },
  { id: 'rango', label: 'Un rango', prompt: 'Tocá los dos bordes, o arrastrá de uno al otro.' },
  { id: 'mueve', label: 'Se mueve', prompt: 'Tocá cuánto se va a mover, para cualquier lado.' },
];

const Seg: React.FC<{ on: boolean; layoutId: string; onClick: () => void; children: React.ReactNode }> = ({
  on,
  layoutId,
  onClick,
  children,
}) => (
  <button
    type="button"
    onClick={onClick}
    className={`relative px-3.5 py-1.5 rounded-full text-[12.5px] font-bold cursor-pointer transition-colors ${
      on ? 'text-[#0B0E14]' : 'text-[#9CA3AF] hover:text-white'
    }`}
  >
    {on && (
      <motion.span layoutId={layoutId} className="absolute inset-0 rounded-full bg-[#EAECEF]" transition={{ duration: 0.38, ease: FX_EASE }} />
    )}
    <span className="relative">{children}</span>
  </button>
);

export const InteractiveOptionPriceMap: React.FC<{
  mkt: Market;
  draft: PlanningDraft;
  changeDraft: (change: (draft: PlanningDraft) => PlanningDraft) => void;
  horizon: number;
  canPlan: boolean;
  exerciseStyle: OptionExerciseStyle;
  dividendYield: number;
  ratePct: number;
  panelOpen: boolean;
  onPanelToggle: () => void;
  editor: React.ReactNode;
  onGoToBuilder: (legs: PricedLeg[], units: number, name: string) => void;
  onGoToSheet: () => void;
}> = ({ mkt, draft, changeDraft, horizon: targetDate, canPlan, exerciseStyle, dividendYield,
  ratePct, panelOpen, onPanelToggle, editor, onGoToBuilder, onGoToSheet }) => {
  const historicalVol = mkt.snapshot?.historicalVol ?? NaN;
  const { goal, timing, budget, customBudget: isCustom, legs, ivShift } = draft;
  const setGoal = useCallback((next: MapGoal) =>
    { setSelectedId(null); changeDraft(current => ({ ...current, goal: next, pending: null })); }, [changeDraft]);
  const setTargetDate = useCallback((day: number) =>
    changeDraft(current => ({ ...current, targetDate: day, pending: null })), [changeDraft]);
  const setTiming = (mode: MapTiming) => {
    setSelectedId(null);
    changeDraft(current => ({
    ...current, timing: mode, pending: null,
    targetDate: mode === 'antes' ? (mkt.days < 1 ? mkt.days / 2 : Math.max(1, Math.round(mkt.days / 2))) : mkt.days,
    }));
  };
  const [showPayoff, setShowPayoff] = useState(true);
  const [layers, setLayers] = useState<MapLayers>({ gain: true, loss: true, cone: true, hist: true });
  const [zoom, setZoom] = useState(1);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const optionsKey = (mkt.market === 'AR' ? 'AR:' : 'US:') + mkt.ticker;
  const closes = useLiveBridgeSelector(
    [`options:${optionsKey}`],
    (snapshot) => getLiveOptionsForUnderlying(snapshot, optionsKey)?.historicalCloses,
  );
  const store = useMemo(() => createPointerStore(), []);
  const history = useMemo(() => {
    // Pieza 50.3: lectura canónica `market:symbol` del subyacente del mapa.
    if (!closes || closes.length === 0) {
      return Number.isFinite(mkt.spot) && mkt.spot > 0 ? [mkt.spot] : [];
    }
    return closes.filter((p) => Number.isFinite(p) && p > 0);
  }, [closes, mkt.spot]);
  const geo = useMapGeometry(mkt, history, zoom);

  const mapMarketReady = canPlan &&
    Number.isFinite(mkt.spot) &&
    mkt.spot > 0 &&
    Number.isFinite(mkt.days) &&
    mkt.days > 0 &&
    Number.isFinite(atmIv(mkt.days, mkt.snapshot)) &&
    atmIv(mkt.days, mkt.snapshot) > 0 &&
    mkt.strikes.length >= 2;

  /* --------- Ranking de candidatas (diferido: no bloquea el arrastre) --------- */
  const dGoal = useDeferredValue(goal);
  const dBudget = useDeferredValue(budget);
  const elapsed = useDeferredValue(targetDate);
  const ready = mapMarketReady && goalReady(dGoal) && Number.isFinite(dBudget) && dBudget > 0;

  const evaluations = useMemo(
    () => (ready ? evaluatePlanningCandidates(mkt, dGoal, elapsed) : []),
    [mkt, dGoal, ready, elapsed]
  );
  const sized = useMemo(
    () => sizeForBudget(evaluations, dBudget, (ev) => goalGain(mkt, dGoal, ev.pnl)),
    [evaluations, dBudget, mkt, dGoal]
  );
  const three = useMemo(() => pickThree(sized), [sized]);

  const selected = sized.find(item => item.ev.strategy.id === selectedId) ?? null;
  const selectedLabel = ROLES.find(role => three[role.key] === selected)?.label ?? 'Propuesta';
  const updating = dGoal !== goal || dBudget !== budget || elapsed !== targetDate;
  const choose = (key: string) => {
    const position = ROLES.find(item => item.key === key);
    const next = position ? three[position.key] : sized.find(item => item.ev.strategy.id === key);
    if (!next || updating) return;
    setSelectedId(next.ev.strategy.id);
    onGoToBuilder(next.ev.legs, next.units, next.ev.strategy.name);
  };

  const chartEv = useMemo(() => canPlan ? evaluatePlanningLegs(mkt, legs,
    goalReady(dGoal) ? goalCenter(mkt, dGoal) : Number.NaN,
    elapsed, ivShift, ratePct, dividendYield, exerciseStyle, atmIv(mkt.days, mkt.snapshot), historicalVol) : null,
    [mkt, legs, dGoal, elapsed, ivShift, ratePct, dividendYield, exerciseStyle, canPlan]);
  const estimated = elapsed < mkt.days || legs.some(leg => leg.days !== undefined && leg.days > mkt.days);

  const inspect = useCallback(
    (price: number, elapsed: number): TooltipInfo => {
      const sig = atmIv(mkt.days, mkt.snapshot);
      const above = price >= mkt.spot;
      const pa = Number.isFinite(sig) && sig > 0 ? probAbove(mkt, price, elapsed, sig, mkt.rate - dividendYield) : Number.NaN;
      const ph =
        Number.isFinite(historicalVol) && historicalVol > 0 ? probAbove(mkt, price, elapsed, historicalVol, 0) : Number.NaN;
      const info: TooltipInfo = {
        price,
        date: dateAt(mkt, elapsed),
        movePct: Number.isFinite(mkt.spot) && mkt.spot > 0 ? (price / mkt.spot - 1) * 100 : Number.NaN,
        above,
        prob: Number.isFinite(pa) ? (above ? pa : 1 - pa) : Number.NaN,
        probHist: Number.isFinite(ph) ? (above ? ph : 1 - ph) : Number.NaN,
      };
      if (chartEv) {
        const pnl = chartEv.pnlAt(price, elapsed);
        const risk = chartEv.maxLoss;
        info.strat = { label: draft.name, pnl, pctOfRisk: risk != null && risk > 0 ? pnl / risk : null };
      }
      return info;
    },
    [mkt, chartEv, draft.name]
  );

  /* --------- Lectura en palabras de tu objetivo (cuando no hay hover) --------- */
  const fallback = useMemo(() => {
    if (!mapMarketReady) {
      return <span className="text-[#6B7280]">Esperando cotizaciones reales de opciones para {mkt.ticker}.</span>;
    }
    const sig = atmIv(mkt.days, mkt.snapshot);
    const pctT = (p: number) => (Number.isFinite(p) ? `${Math.round(p * 100)}%` : '—');
    if (goal.mode === 'precio' && goal.price != null) {
      const el = timing === 'antes' ? targetDate : mkt.days;
      const i = inspect(goal.price, el);
      return (
        <>
          {fk(goal.price)} el {i.date}, {i.movePct >= 0 ? '+' : '-'}
          {fmtNum(Math.abs(i.movePct), 1)}%: <strong className="text-white">{pctT(i.prob)}</strong> de terminar{' '}
          {i.above ? 'arriba' : 'abajo'} (la historia, {pctT(i.probHist)}).
          {i.strat && (
            <>
              {' '}
              «{i.strat.label}»:{' '}
              <strong className={i.strat.pnl >= 0 ? 'text-[var(--fx-gain-2)]' : 'text-[var(--fx-loss-2)]'}>
                {signedMoney(i.strat.pnl)}
              </strong>
              .
            </>
          )}
        </>
      );
    }
    if (goal.mode === 'rango' && goal.range && goal.range[1] > goal.range[0]) {
      const [lo, hi] = goal.range;
      const pin = probAbove(mkt, lo, mkt.days, sig, mkt.rate - dividendYield) - probAbove(mkt, hi, mkt.days, sig, mkt.rate - dividendYield);
      const hin =
        Number.isFinite(historicalVol) && historicalVol > 0
          ? probAbove(mkt, lo, mkt.days, historicalVol, 0) - probAbove(mkt, hi, mkt.days, historicalVol, 0)
          : Number.NaN;
      return (
        <>
          Entre {fk(lo)} y {fk(hi)} el {mkt.expiryLabel}: <strong className="text-white">{pctT(pin)}</strong> de quedar
          adentro (la historia, {pctT(hin)}).
        </>
      );
    }
    if (goal.mode === 'mueve' && goal.move != null) {
      const m = goal.move;
      const p =
        probAbove(mkt, mkt.spot + m, mkt.days, sig, mkt.rate - dividendYield) + 1 - probAbove(mkt, mkt.spot - m, mkt.days, sig, mkt.rate - dividendYield);
      const h =
        Number.isFinite(historicalVol) && historicalVol > 0
          ? probAbove(mkt, mkt.spot + m, mkt.days, historicalVol, 0) + 1 - probAbove(mkt, mkt.spot - m, mkt.days, historicalVol, 0)
          : Number.NaN;
      return (
        <>
          Que se mueva más de ±${fk(m)} (±{fmtNum((m / mkt.spot) * 100, 1)}%) al {mkt.expiryLabel}:{' '}
          <strong className="text-white">{pctT(p)}</strong> (la historia, {pctT(h)}).
        </>
      );
    }
    return <span className="text-[#6B7280]">Pasá el mouse por el cono para ver la chance de cada precio.</span>;
  }, [mapMarketReady, goal, timing, targetDate, mkt, inspect]);

  const mode = MODES.find((m) => m.id === goal.mode) ?? MODES[0];
  const clear = () => {
    setGoal({ mode: goal.mode, price: null, range: null, move: null });
    setSelectedId(null);
    setZoom(1);
    store.set(null);
  };
  const legend: { k: keyof MapLayers; label: string; swatch: React.ReactNode; needsPayoff: boolean }[] = [
    { k: 'gain', label: 'ganás', needsPayoff: true, swatch: <span className="w-3 h-3 rounded-[3px] bg-[#10B981]/40 border border-[#10B981]" /> },
    {
      k: 'loss',
      label: 'perdés',
      needsPayoff: true,
      swatch: (
        <span
          className="w-3 h-3 rounded-[3px] border border-[#EF4444]"
          style={{ background: 'repeating-linear-gradient(45deg, rgba(239,68,68,0.45) 0 2px, transparent 2px 4px)' }}
        />
      ),
    },
    { k: 'cone', label: 'chance según las primas', needsPayoff: false, swatch: <span className="w-3 h-3 rounded-[3px] bg-white/25" /> },
    { k: 'hist', label: 'según la historia', needsPayoff: false, swatch: <span className="w-3 h-3 rounded-[3px] border border-dashed border-white/70" /> },
  ];

  return (
    <div className="plan-grid" data-open={panelOpen}>
      <div className="plan-primary">
      <div className="plan-map">
        {/* Encabezado + controles */}
        <div className="plan-map-heading">
          <div className="plan-topline">
            <div><h2>{mkt.ticker} <span>· Mapa de resultados</span></h2>
            <motion.p
              key={goal.mode}
              initial={{ opacity: 0, y: 3 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.3, ease: FX_EASE }}
              className="text-[13px] text-[#9CA3AF]"
            >
              {mode?.prompt ?? ''}
            </motion.p></div>
            {goal.mode === 'precio' && mapMarketReady && (
              <label className="plan-price">Objetivo
                <input type="number" min="0" step="any" value={goal.price ?? ''}
                  placeholder={fk(mkt.spot)} onChange={event => {
                    const price = event.target.valueAsNumber;
                    setGoal({ ...goal, price: Number.isFinite(price) && price > 0 ? price : null });
                  }} />
              </label>
            )}
            <button type="button" data-testid="planning-toggle" aria-expanded={panelOpen}
              aria-controls="planning-panel" className="plan-toggle" onClick={onPanelToggle}>
              <PanelRight size={14} /> {panelOpen ? 'Ocultar panel' : 'Propuestas y patas'}
            </button>
          </div>
          <div className="plan-controls">
            <div className="flex flex-wrap items-center gap-1">
              {MODES.map((m) => (
                <Seg
                  key={m.id}
                  on={goal.mode === m.id}
                  layoutId="vm-mode"
                  onClick={() => {
                    setGoal({ ...goal, mode: m.id });
                    store.set(null);
                  }}
                >
                  {m.label}
                </Seg>
              ))}
              {mapMarketReady && (
                <motion.div
                  initial={{ opacity: 0, x: -6 }}
                  animate={{ opacity: 1, x: 0 }}
                  transition={{ duration: 0.35, ease: FX_EASE }}
                  className="flex items-center gap-1"
                >
                  <button
                    type="button"
                    onClick={() => setShowPayoff((v) => !v)}
                    className={`ml-1 px-3.5 py-1.5 rounded-full text-[12.5px] font-bold border cursor-pointer transition-colors ${
                      showPayoff
                        ? 'border-[var(--fx-line-strong)] bg-white/[0.08] text-white'
                        : 'border-transparent text-[#9CA3AF] hover:text-white'
                    }`}
                  >
                    Ganás o perdés
                  </button>
                  {goal.mode === 'precio' && mkt.days > 0 && (
                    <>
                      <span className="w-px h-5 bg-[var(--fx-line-strong)] mx-1.5" />
                      <Seg on={timing === 'vto'} layoutId="vm-timing" onClick={() => setTiming('vto')}>
                        Al vencimiento
                      </Seg>
                      <Seg
                        on={timing === 'antes'}
                        layoutId="vm-timing"
                        onClick={() => {
                          setTiming('antes');
                        }}
                      >
                        Antes
                      </Seg>
                    </>
                  )}
                </motion.div>
              )}
            </div>
            <div className="flex items-center gap-1 text-[#9CA3AF]">
              <button
                type="button"
                title="Alejar"
                onClick={() => setZoom((z) => Math.max(0.6, z / 1.25))}
                className="p-1.5 rounded-[8px] hover:text-white hover:bg-white/[0.06] cursor-pointer"
              >
                <Minus className="w-4 h-4" />
              </button>
              <button
                type="button"
                title="Acercar"
                onClick={() => setZoom((z) => Math.min(2.4, z * 1.25))}
                className="p-1.5 rounded-[8px] hover:text-white hover:bg-white/[0.06] cursor-pointer"
              >
                <Plus className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={clear}
                className="ml-1 px-2.5 py-1 rounded-[8px] text-[12.5px] font-bold hover:text-white hover:bg-white/[0.06] cursor-pointer"
              >
                Borrar
              </button>
            </div>
          </div>
        </div>

        {/* Lienzo + tooltip desacoplado */}
        {mapMarketReady ? (
        <div className="relative px-3">
          <VolatilityMapChart
            mkt={mkt}
            geo={geo}
            history={history}
            goal={goal}
            timing={timing}
            targetDate={targetDate}
            showPayoff={showPayoff}
            layers={layers}
            ev={chartEv}
            estimated={estimated}
            units={1}
            store={store}
            onGoal={setGoal}
            onTargetDate={setTargetDate}
          />
          <MapTooltip store={store} geo={geo} inspect={inspect} />
        </div>

        ) : (
          <div role="status" className="plan-empty">
            <strong>Mapa sin datos suficientes</strong>
            <span>{mkt.days === 0 && canPlan ? 'El contrato ya venció.' :
              'Se necesita precio, vencimiento vigente, una cadena válida y volatilidad implícita.'}</span>
            <button type="button" className="plan-import" onClick={onGoToSheet}>Ver cadena completa</button>
          </div>
        )}
        {/* Leyenda */}
        <div className="px-5 pt-2 pb-1 flex flex-wrap items-center justify-center gap-1.5 text-[12px]">
          {legend
            .filter((l) => mapMarketReady && (!l.needsPayoff || (showPayoff && !!chartEv)))
            .map((l) => (
              <button
                key={l.k}
                type="button"
                onClick={() => setLayers((s) => ({ ...s, [l.k]: !s[l.k] }))}
                className={`inline-flex items-center gap-2 px-2.5 py-1 rounded-full cursor-pointer transition-opacity ${
                  layers[l.k] ? 'text-[#D1D4DC]' : 'text-[#6B7280] opacity-60'
                }`}
              >
                {l.swatch}
                {l.label}
              </button>
            ))}
        </div>
        <p className="px-5 pb-5 pt-1 text-[13px] text-[#9CA3AF] font-mono-num" aria-live="polite">
          <MapReadout store={store} inspect={inspect} fallback={fallback} />
        </p>
      </div>

      <section data-testid="planning-summary" className="plan-summary" aria-label="Resultado del escenario">
        <header>
          <strong>{legs.length ? draft.name : 'Elegí una propuesta o agregá una pata'}</strong>
          <span>{estimated ? 'Estimación al ' + dateAt(mkt, elapsed) : 'Al vencimiento'} · {mkt.market === 'US' ? 'USD' : 'ARS'}</span>
        </header>
        <dl>
          <div><dt>Flujo inicial neto</dt><dd>{chartEv ? signedMoney(chartEv.cash - chartEv.commission) : '—'}</dd></div>
          <div><dt>Pérdida máx.</dt><dd className="plan-loss">{!chartEv ? '—' : chartEv.maxLoss === null ? estimated ? 'Sin cota' : 'Ilimitada' : money(chartEv.maxLoss)}</dd></div>
          <div><dt>Ganancia máx.</dt><dd className="plan-gain">{!chartEv ? '—' : chartEv.maxGain === null ? estimated ? 'Sin cota' : 'Ilimitada' : money(chartEv.maxGain)}</dd></div>
          <div><dt>Equilibrio</dt><dd>{chartEv?.breakevens.length ? chartEv.breakevens.map(fk).join(' · ') : '—'}</dd></div>
          <div><dt title="Estimación del editor con volatilidad de las patas. Para una posición solo en acciones se usa la VI ATM.">Prob. posición</dt><dd>{chartEv ? pct(chartEv.pop, 1) : '—'}</dd></div>
        </dl>
        {legs.length > 0 && !chartEv && <p>Faltan precios o parámetros para evaluar estas patas en el horizonte elegido.</p>}
      </section>
      </div>
      <aside hidden={!panelOpen} id="planning-panel" className="plan-sidebar" aria-label="Propuestas y editor de patas">
        {draft.pending && <div className="plan-replace" role="status">
          <strong>Conservamos tu edición manual</strong>
          <span>{draft.pending.name} · {draft.pending.legs.length} patas</span>
          <div>
            <button type="button" data-testid="planning-apply" onClick={() => changeDraft(d => reviseStructure(d, {type:'replace'}))}>Reemplazar patas</button>
            <button type="button" onClick={() => changeDraft(d => reviseStructure(d, {type:'keep'}))}>Conservar</button>
          </div>
        </div>}
        <StrategyCards
          mkt={mkt}
          mode={dGoal.mode}
          ready={ready}
          three={three}
          sized={sized}
          selectedId={draft.manual && !draft.pending ? null : selectedId}
          onSelect={choose}
          estimated={elapsed < mkt.days}
          budget={budget}
          isCustom={isCustom}
          onBudget={(value, custom) => {
            if (budget !== value) setSelectedId(null);
            changeDraft(d => ({ ...d, budget: value, customBudget: custom, pending: null }));
          }}
        />
        {editor}
        {ready && selected && (
          <details className="plan-proposal-detail">
            <summary>Detalle de la propuesta</summary>
            <StrategyDetailPanel
              mkt={mkt}
              goal={dGoal}
              sized={selected}
              label={selectedLabel}
              onGoToBuilder={(priced, units) => onGoToBuilder(priced, units, selected.ev.strategy.name)}
              onGoToSheet={onGoToSheet}
            />
          </details>
        )}
      </aside>
    </div>
  );
};
