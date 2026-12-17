import { classifyForward, type EventContext } from '../../../../src/core/options/eventVol';
import { pricingDays } from './engine';
import { memo, useMemo, useState, useLayoutEffect, useRef } from 'react';
import { type OptionExpiryGroup } from '../../data/marketData';
import type { ArOptionsResponse, UsSnapshotResponseDto, UsVolSurfaceResponseDto } from '../../data/liveTypes';
import { buildActiveExpiryVolatilityViewModel, buildBymaVolatilityViewModel, buildOratsVolatilityViewModel } from '../../presentation/optionsViewModels';
import { presentMetric, type MetricView } from '../../presentation/metricViewModel';
import { formatMarketDateTime } from '../../presentation/marketTime';
import { computeActiveExpirySkewAndIvRegime } from '../../../../src/core/options/volMetrics';
import { computeForwardIvTermStructure } from '../../../../src/core/options/volSurface';
import { formatDteLabel } from '../../../../src/core/options/zeroDteFixes';
import {
  type VolAnalyticsSuiteDto, type VolHistoryHorizon,
  fmtNullableNumber as num, fmtSignedNullable as signed, resolveUnifiedQuantEngines,
} from './optionsDerived';
import { readExpiryVolatility, scopeVolatilityEngines, type quotedStructure } from './volatilityReading';
import { Tab2SonrisaMatriz, type SmileXAxisMode } from './VolatilitySmile';
import { Tab4ParidadTasas, Tab5EstructurasCosto } from './VolatilityTrades';
import { VolatilitySummary, VolatilityHistory, VolatilityDual } from './VolatilityPanels';
import './volatility.css';

export type VolatilitySubTabId =
  | 'resumen'
  | 'sonrisa'
  | 'historica'
  | 'paridad'
  | 'estructuras'
  | 'dual';


export interface VolatilitySuiteViewProps {
  readonly eventContext?: EventContext | undefined;
  readonly underlying: string;
  readonly stockName: string;
  readonly spot: number;
  readonly activeExpiry: OptionExpiryGroup | null;
  readonly expiries: readonly OptionExpiryGroup[];
  readonly onSelectExpiry: (expiryId: string) => void;
  readonly effectiveTlrPct: number;
  readonly liveOptions: ArOptionsResponse | undefined;
  readonly activeVolSuite: VolAnalyticsSuiteDto | null;
  readonly usSnapshot: UsSnapshotResponseDto | undefined;
  readonly usVolSurface?: UsVolSurfaceResponseDto | null;
  readonly market: 'US' | 'BYMA';
  readonly loading: boolean;
  readonly surfaceStatus: string;
  readonly onSendToBuilder: (legs: ReturnType<typeof quotedStructure>, name: string) => void;
  readonly rateDec?: number;
  readonly dividendYieldDec?: number;
}

const tabs: readonly [VolatilitySubTabId, string][] = [
  ['resumen','Resumen'], ['sonrisa','Sonrisa y matriz'], ['historica','Histórica'],
  ['paridad','Paridad y tasas'], ['estructuras','Estructuras'], ['dual','BYMA y ADR'],
];

function Metric({ label, metric, field, detail, tone }: {
  label: string; metric: MetricView; field?: string; detail?: string; tone?: string;
}) {
  return <div>
    <dt>{label}</dt>
    <dd className={tone} data-field={field} data-value={Number.isFinite(metric.value) ? metric.value : ''}
      title={metric.tooltip}>{metric.status === 'stale' ? 'STALE' : metric.text}</dd>
    <small>{detail ?? metric.evidence.source}{metric.status === 'stale' && ' · ' + (metric.evidence.tradeDate ?? formatMarketDateTime(metric.evidence.asOfUtcSec))}</small>
  </div>;
}

const symbolOf = (symbol: string) => symbol.toUpperCase().replace(/^(US:|AR:|I:)/, '');

function oratsSource(underlying: string, raw: UsVolSurfaceResponseDto | null | undefined, surfaceStatus: string) {
  const response = raw && symbolOf(raw.symbol) === symbolOf(underlying) &&
    (!raw.surface || symbolOf(raw.surface.ticker) === symbolOf(underlying)) ? raw : null;
  const usVolSurface = response && response.status !== 'NO_DATA'
    ? response : null;
  const rank = usVolSurface?.ivRank;
  const rankMismatch = rank && 'row' in rank && (!rank.row?.ticker || symbolOf(rank.row.ticker) !== symbolOf(underlying));
  const oratsView = buildOratsVolatilityViewModel(rankMismatch && usVolSurface ? { ...usVolSurface, ivRank: null } : usVolSurface);
  const health = response?.healthStatus === 'STALE_CACHE' || response?.stale ? 'STALE' :
    response?.status === 'PARTIAL' ? 'Parcial' : surfaceStatus === 'LOADING' ? 'Cargando…' :
      usVolSurface ? 'ORATS' : 'Sin ORATS';
  return { response, usVolSurface, rankMismatch, oratsView, health };
}

function OratsFields({ data }: { data: ReturnType<typeof oratsSource> }) {
  const { oratsView, response, rankMismatch, health } = data;
  return <>
    <dl className="vol-kpis">
      <Metric label="ORATS · IV Rank 1A" metric={oratsView.rank} />
      <Metric label="ORATS · percentil 1A" metric={oratsView.percentile} />
      <Metric label="IV 30d sin resultados" metric={oratsView.exEarningsIv30} />
      <Metric label="IV 20 días" metric={oratsView.iv20} />
      <Metric label="Superficie smvVol" metric={oratsView.nodes} />
    </dl>
    <p>ORATS · {health} · {response?.healthStatus ?? '—'} · {response?.dataProvenance ?? '—'} · {response?.providerTradeDate ?? '—'} · {formatMarketDateTime(response?.asOfUtcSec)}
      {response?.stale && response.cacheAgeMs != null && ' · Antigüedad ' + num(response.cacheAgeMs / 1000,0,' s')}
      {response?.reason && ' · ' + response.reason} {rankMismatch && 'Ranking descartado por diferencia de símbolo.'}
      {response?.surface?.reason && ' · ' + response.surface.reason}</p>
  </>;
}

export const VolatilitySuiteView = memo(function VolatilitySuiteView(props: VolatilitySuiteViewProps) {
  const { market, underlying, liveOptions, usSnapshot } = props;
  if (!liveOptions || liveOptions.feedStatus === 'NO_DATA' || (market === 'US' && usSnapshot?.feedMode === 'NO_DATA') ||
    symbolOf(liveOptions.underlying) !== symbolOf(underlying) || (liveOptions.market === 'US') !== (market === 'US')) {
    return <section data-testid="vol-workspace" className="vol-root">
      <h2>Volatilidad</h2>
      <div role="status" data-testid="vol-empty" className="vol-card vol-blank">
        {underlying} · {liveOptions ? 'Sin datos de opciones para este activo.' : 'Esperando la cadena de opciones…'}
      </div>
      {market === 'US' && <div data-testid="vol-independent-orats" className="vol-card vol-body vol-sources">
        <h3>ORATS · {underlying}</h3>
        <OratsFields data={oratsSource(underlying, props.usVolSurface, props.surfaceStatus)} />
      </div>}
    </section>;
  }
  return <Workspace key={market + underlying} {...props} liveOptions={liveOptions} />;
});

function Workspace({
  eventContext,
  underlying, stockName, market, spot, activeExpiry, expiries, onSelectExpiry, effectiveTlrPct,
  liveOptions, activeVolSuite, usSnapshot, usVolSurface: response, onSendToBuilder, loading, surfaceStatus,
}: VolatilitySuiteViewProps & { liveOptions: ArOptionsResponse }) {
  const [activeTab, setActiveTab] = useState<VolatilitySubTabId>('resumen');
  const [onlyOtm, setOnlyOtm] = useState<boolean>(true);
  const [smileXAxis, setSmileXAxis] = useState<SmileXAxisMode>('MONEYNESS');
  const [showPriorSmile, setShowPriorSmile] = useState<boolean>(false);
  const [horizon, setHorizon] = useState<VolHistoryHorizon>('1A');
  const suite = activeVolSuite?.status === 'OK' && activeVolSuite.market === market &&
    symbolOf(activeVolSuite.underlying) === symbolOf(underlying) ? activeVolSuite : null;
  const code = activeExpiry?.id;
  const us = market === 'US';
  const currencyPrefix = us ? 'US$ ' : '$ ';
  const currency = us ? 'USD' : 'ARS';
  const raw = liveOptions.expiries.find(e => e.expiryCode === code);
  const baseSpot = suite?.spot != null && Number.isFinite(suite.spot) && suite.spot > 0 ? suite.spot : spot;
  const front = us ? usSnapshot?.volSurfaceSummary?.frontSlice?.expirationDate ?? suite?.activeExpiryCode
    : liveOptions.primaryLiquidExpiryCode;
  const scoped = code ? liveOptions.exposureSummaryByExpiry?.[code] : null;
  const exposure = scoped ?? (code && code === front ? liveOptions.exposureSummary ?? usSnapshot?.exposureSummary : null);
  const model = useMemo(() => readExpiryVolatility({
    suite, active: activeExpiry, spot: baseSpot, onlyOtm, rv20: liveOptions.realizedVol20d,
    putWallStrike: exposure?.putWallStrike, netGex: exposure?.netGex,
  }), [activeExpiry, suite, baseSpot, onlyOtm, liveOptions.realizedVol20d, exposure]);
  const { expiry: expirySuite, valuationSpot: displaySpot, hist, result: activeVrp, smile } = model;
  const cone = expirySuite?.expectedCone.status === 'OK' ? expirySuite.expectedCone : null;
  const view = buildActiveExpiryVolatilityViewModel(activeVrp, {});
  const byma = !us ? buildBymaVolatilityViewModel(liveOptions) : null;
  const sources = oratsSource(underlying, us ? response : null, surfaceStatus);
  const { usVolSurface, rankMismatch, oratsView, health } = sources;

  // Pieza 50: régimen de skew 25Δ (RR/BF) e IVR/IVP 1Y del vencimiento activo.
  // `row.callIV` / `row.putIV` ya vienen en puntos porcentuales (28.5) -> decimal exacto /100.
  const skewRegime = useMemo(() => {
    const contracts: {
      readonly strike: number;
      readonly contractType: 'call' | 'put';
      readonly iv: number | null;
      readonly delta: number | null;
    }[] = [];
    for (const row of activeExpiry?.rows ?? []) {
      const callIvDec =
        Number.isFinite(row.callIV) && row.callIV > 0 ? row.callIV / 100 : null;
      const putIvDec =
        Number.isFinite(row.putIV) && row.putIV > 0 ? row.putIV / 100 : null;
      contracts.push({
        strike: row.strike,
        contractType: 'call',
        iv: callIvDec,
        delta: Number.isFinite(row.callDelta) ? row.callDelta : null,
      });
      contracts.push({
        strike: row.strike,
        contractType: 'put',
        iv: putIvDec,
        delta: Number.isFinite(row.putDelta) ? row.putDelta : null,
      });
    }

    // Proxy RV 1Y explícito (últimas 252 sesiones) cuando ORATS /ivrank no está disponible.
    const historicalIv1y = (hist?.historySeries ?? []).slice(-252).map((p) =>
      p.rvPct !== null && p.rvPct !== undefined && Number.isFinite(p.rvPct) && p.rvPct > 0
        ? p.rvPct / 100
        : null,
    );

    const continuousRate = liveOptions?.continuousRate ?? null;
    const rateTna = liveOptions?.rateTna ?? null;
    const rateDec =
      continuousRate !== null && Number.isFinite(continuousRate)
        ? continuousRate
        : rateTna !== null && Number.isFinite(rateTna)
          ? Math.log(1 + rateTna / 100)
          : Number.NaN;

    return computeActiveExpirySkewAndIvRegime({
      spot: displaySpot,
      timeToExpiryYears: pricingDays(activeExpiry?.daysToExpiry ?? NaN, liveOptions.asOfUtcSec,
        liveOptions.market ?? 'AR', raw?.expiryUtcSec) / 365,
      rate: rateDec,
      dividendYield: liveOptions?.dividendYield ?? Number.NaN,
      contracts,
      historicalIv1y,
    });
  }, [activeExpiry, displaySpot, hist, liveOptions]);

  const rankSource = usVolSurface?.ivRank;
  const useRankProxy = rankMismatch || rankSource == null || rankSource.status === 'UNAVAILABLE';
  const ivRankOneYear = useRankProxy
    ? presentMetric('ActiveExpirySkewAndIvRegimeResult.ivr', skewRegime.ivr, { source: 'Proxy RV 1Y' })
    : oratsView.rank;
  const ivPctOneYear = useRankProxy
    ? presentMetric('ActiveExpirySkewAndIvRegimeResult.ivp', skewRegime.ivp, { source: 'Proxy RV 1Y' })
    : oratsView.percentile;

  const nextTerm = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const rail = nextTerm.current;
    const button = rail?.querySelector<HTMLElement>('[aria-pressed=true]');
    if (rail && button) {
      const x = button.offsetLeft;
      if (x < rail.scrollLeft || x + button.offsetWidth > rail.scrollLeft + rail.clientWidth) {
        rail.scrollLeft = x - (rail.clientWidth - button.offsetWidth) / 2;
      }
    }
  }, [code, expiries.length]);
  const curve = onlyOtm ? suite?.moneynessMatrixOtm : suite?.moneynessMatrixAll;
  const terms = useMemo(() => {
    const ivByExpiry = new Map(curve?.status === 'OK' ? curve.rows.map(r => [r.expiryCode, r.atmIvPct]) : []);
    const points = expiries.map(e => {
      const iv = ivByExpiry.get(e.id);
      const value = iv != null && Number.isFinite(iv) && iv > 0 ? iv : e.atmIV;
      return { expiryCode: e.id, dte: e.daysToExpiry, timeToExpiry: pricingDays(e.daysToExpiry,
        liveOptions.asOfUtcSec, liveOptions.market ?? 'AR', liveOptions.expiries.find(x => x.expiryCode === e.id)?.expiryUtcSec) / 365, atmIv: value / 100 };
    });
    const fwd = computeForwardIvTermStructure(points.filter(p =>
      Number.isFinite(p.atmIv) && p.atmIv > 0 && Number.isFinite(p.dte) && p.timeToExpiry > 0)).map(s => classifyForward(s, eventContext));
    return points.map((p, i) => ({ ...p, exp: expiries[i], forward: fwd.find(f => f.farExpiryCode === p.expiryCode) }));
  }, [curve, expiries, eventContext, liveOptions]);

  const { reference: quant, context, rates } = scopeVolatilityEngines(
    us, code, front, resolveUnifiedQuantEngines(liveOptions.quantEngines ?? null, usSnapshot),
    code ? liveOptions.quantEnginesByExpiry?.[code] : undefined,
  );
  const rvLabel = activeVrp.rvReferenceLabel === 'RV23d' ? 'RV 23 ruedas' : 'RV 20 ruedas';
  const benchmark = suite?.benchmarkLabel ?? 'Tasa ref.';
  const benchmarkValue = num(suite ? suite.rateTeaPct : effectiveTlrPct, 2, '%');


  return <section className="vol-root" data-testid="vol-workspace">
    <header className="vol-bar">
      <h2>Volatilidad</h2>
      <nav className="vol-tabs" aria-label="Análisis de volatilidad">
        {tabs.map(([id,label]) => <button type="button" key={id} aria-pressed={id === activeTab}
          data-vol-tab={id} onClick={() => setActiveTab(id)}>{label}</button>)}
      </nav>
      <span className="vol-benchmark">{benchmark} <b>{benchmarkValue}</b></span>
    </header>
    <div className="vol-expiries" ref={nextTerm} role="group" aria-label="Vencimientos e IV a plazo">
      {!terms.length && <p>Sin vencimientos disponibles</p>}
      {terms.map(({ exp, atmIv, forward }) => exp && <button key={exp.id} type="button"
        data-vol-expiry={exp.id} aria-pressed={code === exp.id} disabled={loading && code === exp.id}
        onClick={() => onSelectExpiry(exp.id)}>
        <strong>{exp.expiryDate || exp.label}</strong> {formatDteLabel(exp.daysToExpiry)}
        <span>{loading && code === exp.id ? 'Cargando…' : exp.loaded === false ? 'Cargar' : 'IV ' + num(atmIv > 0 ? atmIv * 100 : null, 1, '%')}</span>
        {forward && <span title={'Desde ' + forward.nearExpiryCode}>
          {forward.calendarArbFlag ? 'Arbitraje de calendario' : (forward.event.status === 'EVENT_INVERSION' ? 'Inversión por evento · ' : '') + 'Fwd ' + num(forward.forwardIv == null ? null : forward.forwardIv * 100, 1, '%')}
        </span>}
      </button>)}
    </div>
    <div className="vol-card">
      <dl className="vol-kpis">
        <Metric field="atmIvPct" label="IV ATM" metric={view.ivAtm} tone="vol-call"
          detail={{ NONE: 'Sin cobertura', CHAIN: 'Cadena activa', OTM: 'Sonrisa · OTM', ALL: 'Sonrisa · todas' }[model.atmSource]} />
        <Metric field="rvPct" label={rvLabel} metric={view.rv} detail={'20r ' + num(hist?.latestRv20Pct ?? byma?.rv20.value,1,'%') + ' · 60r ' + num(hist?.latestRv60Pct ?? byma?.rv60.value,1,'%')} />
        <Metric field="vrpPp" label="Prima IV − RV" metric={view.spread} tone="vol-mark" detail={'IV ATM − ' + activeVrp.rvReferenceLabel} />
        <div><dt>Movimiento diario</dt><dd>{num(cone?.dailyMoveAbs,2,'','±' + currencyPrefix)}</dd><small>{num(cone?.dailyMovePct,2,'% del spot')}</small></div>
        <div><dt>Rango / percentil</dt><dd>{view.rank.text} / {view.percentile.text}</dd><small>vs. RV · {num(hist?.barsUsed,0,' ruedas')}</small></div>
        <div><dt>25Δ Skew (Put - Call)</dt><dd>{signed(skewRegime.rr25Pts,1,' pp')}</dd><small>IV put − IV call</small></div>
      </dl>
      <details data-testid="vol-sources" className="vol-sources">
        <summary>Curvatura, ranking anual y fuentes <span>{us ? health : 'BYMA'} · {formatMarketDateTime(liveOptions.asOfUtcSec)}</span></summary>
        <dl className="vol-kpis">
          <div><dt>IV 25Δ · put / call</dt><dd>{num(skewRegime.iv25PutPct,1,'%')} / {num(skewRegime.iv25CallPct,1,'%')}</dd><small>IV ATM {num(skewRegime.ivAtmPct,1,'%')}</small></div>
          <div><dt>Curvatura 25Δ</dt><dd>{signed(skewRegime.bf25Pts,1,' pp')}</dd><small>Media de alas − ATM</small></div>
          <div><dt>RR de la sonrisa</dt><dd>{signed(smile?.riskReversal25DeltaPp,1,' pp')}</dd><small>IV call − IV put</small></div>
          <Metric label="IV Rank · 1 año" metric={ivRankOneYear} />
          <Metric label="Percentil · 1 año" metric={ivPctOneYear} />
          {byma && <Metric label="Prima BYMA" metric={byma.spread} detail={'Vto. principal ' + (liveOptions.primaryLiquidExpiryCode ?? '—')} />}
        </dl>
        {us && <OratsFields data={sources} />}
        <p>{underlying} · {stockName} · {benchmark} {benchmarkValue} · Spot del análisis {num(displaySpot,2,'',currencyPrefix)} · {onlyOtm ? 'Solo OTM' : 'Todas las opciones'} · Bjerksund–Stensland 2002 y Breeden–Litzenberger.</p>
        <p>El rango y el percentil activos usan la distribución de volatilidad realizada. La referencia anual alternativa usa hasta 252 ruedas de RV. Los diferenciales se expresan en puntos porcentuales (pp).</p>
      </details>
    </div>
    {!expirySuite && <p className="vol-notice" role="status" data-testid="vol-missing-expiry">
      {loading ? 'Cargando vencimiento…' : 'Sin análisis completo para ' + (activeExpiry?.expiryDate || 'esta fecha') + '. Solo se muestran las métricas disponibles y las referencias del activo.'}
    </p>}
    <div className="vol-content" data-vol-panel={activeTab} key={activeTab === 'sonrisa' ? activeTab : activeTab + ':' + code}>
      {activeTab === 'resumen' && <VolatilitySummary model={model} quant={quant} context={context}
        rates={rates} currency={currency} spot={displaySpot} term={curve} />}
      {activeTab === 'sonrisa' && suite &&
        <Tab2SonrisaMatriz eventContext={eventContext} suite={suite} expirySuite={expirySuite} spot={displaySpot} currencyPrefix={currencyPrefix}
          onlyOtm={onlyOtm} onToggleOnlyOtm={setOnlyOtm} xAxisMode={smileXAxis} onChangeXAxisMode={setSmileXAxis}
          showPriorSmile={showPriorSmile} onTogglePriorSmile={setShowPriorSmile} onSelectExpiry={onSelectExpiry} />}
      {activeTab === 'historica' && suite &&
        <VolatilityHistory suite={suite} model={model} horizon={horizon} onChangeHorizon={setHorizon} currency={currency} />}
      {activeTab === 'paridad' && <Tab4ParidadTasas expirySuite={expirySuite}
        unifiedQuant={rates} currencyPrefix={currencyPrefix} />}
      {activeTab === 'estructuras' && <Tab5EstructurasCosto expirySuite={expirySuite} currencyPrefix={currencyPrefix}
        active={activeExpiry} raw={raw} onSendToBuilder={onSendToBuilder}
        spot={displaySpot}
        multiplier={liveOptions.lotSize ?? 100}
        rateDec={effectiveTlrPct / 100}
        divYieldDec={liveOptions.dividendYield ?? 0}
        v22Bundle={us ? (usSnapshot?.v22PromotedVolatility ?? null) : null} />}
      {activeTab === 'dual' && suite && <VolatilityDual suite={suite} onGoToTab2={() => setActiveTab('sonrisa')} />}
      {!suite && ['sonrisa','historica','dual'].includes(activeTab) && <div className="vol-card vol-blank">
        Faltan las series de volatilidad para {underlying}.
      </div>}
    </div>
  </section>;
}
