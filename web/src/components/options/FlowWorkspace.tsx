import { useMemo, useState, type ReactNode } from 'react';
import type { DealerGammaRegimeReport } from '../../../../src/core/options/exposure';
import type { ArOptionsResponse, FeedStatus, SerializedTerminalEnginesDto } from '../../data/liveTypes';
import { fmtNum, type OptionChainRow } from '../../data/marketData';
import { buildOptionsExposureViewModel, buildOptionsFlowViewModel } from '../../presentation/optionsViewModels';
import { buildFlowDistribution, type FlowStrike } from './flowDistribution';
import { FlowChart } from './FlowChart';
import './flow.css';

interface FlowProps {
  aggregate?: boolean;
  onScope?: (aggregate: boolean) => void;
  market: 'US' | 'AR';
  expiryCode: string | undefined;
  expiryLabel: string | undefined;
  options: ArOptionsResponse | undefined;
  rows: readonly OptionChainRow[];
  spot: number;
  gamma: DealerGammaRegimeReport;
  usEngines: SerializedTerminalEnginesDto | null | undefined;
  integrityWarning: ReactNode;
}

export const FLOW_FEED_LABELS: Record<FeedStatus, string> = {
  LIVE: 'Rueda en curso',
  EOD_CIERRE: 'Datos de cierre',
  DIFERIDO_20M: 'Diferido 20 min',
  PARTIAL: 'Cobertura parcial',
  NO_DATA: 'Sin datos de opciones',
};

const periods = ['Hoy', 'Anterior', 'Vencimiento'] as const;
const signed = (n: number | null | undefined, unit = '', decimals = 1) =>
  n != null && Number.isFinite(n) ? (n > 0 ? '+' : '') + fmtNum(n, decimals) + unit : '—';
const pct = (n: number | null | undefined) => Number.isFinite(n) ? fmtNum(n, 1) + '%' : '—';
const partial = (flag: boolean) => flag ? ' · parcial' : '';
const price = (n: number | null | undefined) => n != null && n > 0 ? fmtNum(n) : '—';
const validShare = (n: number) => Number.isFinite(n) && n >= 0 && n <= 100;

export function FlowWorkspace({ aggregate, onScope, market, expiryCode, expiryLabel, options, rows, spot, gamma,
  usEngines, integrityWarning }: FlowProps) {
  const [period, setPeriod] = useState<typeof periods[number]>('Hoy');
  const [strike, select] = useState<number | null>(null);
  const us = market === 'US';
  const currency = us ? 'USD' : 'ARS';
  const expiry = expiryLabel ?? expiryCode ?? 'Sin vencimiento';
  const feed = options?.feedStatus;
  const closing = feed === 'EOD_CIERRE';
  const available = !integrityWarning && feed !== 'NO_DATA' && !!options;
  const evidence = { source: us ? 'Opciones US' : 'Opciones BYMA', sourceStatus: feed, asOfUtcSec: options?.asOfUtcSec };

  // The root exposure is aggregated. The root AR flow is for the primary
  // expiry, while the US adapter copies a single snapshot into several terms.
  const expiryExposure = !aggregate && expiryCode ? options?.exposureSummaryByExpiry?.[expiryCode] : undefined;
  const exposure = available ? expiryExposure ?? (aggregate === false ? null : options?.exposureSummary) : null;
  const exposureScope = !exposure ? 'Sin exposición' : expiryExposure ? expiry : 'Global del activo';
  const status = exposure?.gexStatus;
  const unavailable = !exposure || status === 'UNAVAILABLE_MISSING_OI' || status === 'INVALID_DATA_OR_MODEL';
  const basis = status === 'VALID_IAMC_ANEXO_B' ? 'Nominales IAMC'
    : status === 'VALID_CONTRACT_OI' ? 'OI contractual observado'
    : status === 'UNAVAILABLE_MISSING_OI' ? 'Sin OI verificable'
    : status === 'INVALID_DATA_OR_MODEL' ? 'OI o modelo inválido'
    : status === 'ESTIMATED_PROXY_OPT_IN' ? 'Proxy autorizado'
    : status === 'PARTIAL_COVERAGE' || exposure?.isPartial ? 'Cobertura parcial'
    : Number.isFinite(exposure?.netGex) ? 'Modelo de dealers' : 'Sin datos de gamma';
  const gammaValid = !unavailable && gamma.hasSufficientOi && Number.isFinite(gamma.netGex);
  const callWall = gammaValid ? gamma.callWallStrike : NaN;
  const putWall = gammaValid ? gamma.putWallStrike : NaN;
  const flip = gammaValid ? gamma.zeroGammaSpot : NaN;
  const charmPin = !unavailable && Number.isFinite(exposure?.netCex) ? exposure?.charmPinStrike : null;
  const scope = { ...evidence, market, expiryCode: expiryExposure ? expiryCode : null, sourceStatus: status ?? feed };
  const views = buildOptionsExposureViewModel({
    netGex: unavailable ? null : exposure?.netGex, gammaFlipSpot: flip,
    netVex: unavailable ? null : exposure?.netVex, netCex: unavailable ? null : exposure?.netCex,
  }, scope, scope);
  const byExpiry = !us && expiryCode ? options?.quantEnginesByExpiry?.[expiryCode] : undefined;
  const primary = expiryCode && expiryCode === options?.primaryLiquidExpiryCode;
  const engine = !available ? null : us ? options?.quantEngines
    : byExpiry !== undefined ? byExpiry : primary ? options?.quantEngines : null;
  const flowCode = us ? null : expiryCode;
  const flowScope = us ? 'Snapshot global' : expiry;
  const order = engine?.orderFlowArs;
  const flow = engine ? buildOptionsFlowViewModel(engine, { ...evidence, market, expiryCode: flowCode }) : null;
  const aggression = available ? engine?.agresionTicks ?? order?.agresionTicks ??
    usEngines?.agresionTicks ?? usEngines?.orderFlow?.agresionTicks : null;
  const hasBias = Number.isFinite(aggression?.netBiasPct);
  const method = !hasBias ? 'Sin clasificación' : aggression?.method === 'LEE_READY_BBO'
    ? 'Último y BBO' : aggression?.method === 'TICK_VARIATION_EOD' ? 'Variación de cierre' : 'Método sin informar';
  const classification = hasBias ? method + ' · ' + flowScope : 'Sin clasificación';
  const showMeter = aggression && [aggression.askPct, aggression.neutralPct, aggression.bidPct].every(validShare);
  const pin = engine?.gexCharmPin?.gexCharmPinStrike;
  const anomalies = engine?.volOiAnomalies;
  const trace = exposure?.trace;
  const chainExposure = unavailable ? undefined : exposure?.byStrike;
  const lot = options?.lotSize;
  const data = useMemo(() => buildFlowDistribution(
    available ? rows : [], chainExposure ?? [], spot, flip, lot ?? Number.NaN,
  ), [available, rows, chainExposure, spot, flip, lot]);
  const strikes = useMemo(() => data.entries.filter((r): r is FlowStrike => r.kind === 'strike'), [data]);
  const globalExposure = !!exposure && !expiryExposure;
  const outsideCount = useMemo(() => {
    if (!globalExposure || !chainExposure?.length) return 0;
    const visible = new Set(strikes.map(row => row.strike));
    return chainExposure.filter(row => Number.isFinite(row.strike) && !visible.has(row.strike)).length;
  }, [globalExposure, chainExposure, strikes]);
  const selected = strikes.find(r => r.strike === strike) ?? strikes.find(r => r.isAtm) ?? strikes[0];
  const net = order?.byStrikeFlow?.find(r => r.strike === selected?.strike);
  const feedLabel = feed ? FLOW_FEED_LABELS[feed] : 'Esperando cadena';
  const vanna = !Number.isFinite(views.netVex.value) ? '—'
    : exposure?.vannaRegime === 'SUPPORTIVE_ON_IV_DROP' ? 'Soporte si cae la IV'
    : exposure?.vannaRegime === 'PRESSURE_ON_IV_DROP' ? 'Presión si cae la IV'
    : exposure?.vannaRegime === 'NEUTRAL' ? 'Neutral' : '—';

  return <div className="flow-root">
    <header className="flow-between flow-heading">
      <div><h2>Flujo</h2><span data-close={closing}>{feedLabel}</span></div>
      {onScope && <div role="group" aria-label="Alcance de exposición" className="flow-switch">
        <button type="button" aria-pressed={!aggregate} onClick={() => onScope(false)}>Vencimiento Activo</button>
        <button type="button" aria-pressed={aggregate} onClick={() => onScope(true)}>Agregado Total</button>
      </div>}
      <div role="group" aria-label="Período de actividad" className="flow-switch">
        {periods.map(p => <button type="button" key={p} aria-pressed={p === period}
          onClick={() => setPeriod(p)}>{p}</button>)}
      </div>
    </header>
    {period !== 'Hoy' ? (
      <section className="flow-card flow-empty" role="status" data-testid="flow-period-unavailable">
        <h3>{period === 'Anterior' ? 'Rueda anterior sin cobertura' : 'Acumulado por vencimiento sin cobertura'}</h3>
        <p>{period === 'Anterior'
          ? 'La cadena no incluye los lotes ni el interés abierto de la rueda anterior por base.'
          : 'El proveedor no incluye una serie de ruedas para acumular el volumen de esta fecha.'}</p>
        <button type="button" onClick={() => setPeriod('Hoy')}>Ver la rueda disponible</button>
      </section>
    ) : <>
      {integrityWarning}
      <dl data-testid="flow-summary" className="flow-card flow-summary">
        <div>
          <dt>Volumen negociado{partial(data.partial.volume)}</dt>
          <dd data-testid="flow-volume">{fmtNum(data.totalLots, 0)}</dd>
          <small>Lotes · {expiry}</small>
        </div>
        <div>
          <dt>Interés abierto{partial(data.partial.oi)}</dt>
          <dd data-testid="flow-oi">{fmtNum(data.totalOi, 0)}</dd>
          <small>Contratos · {expiry}</small>
        </div>
        <div>
          <dt>Volumen put / call</dt>
          <dd>{fmtNum(data.putCallRatio)}</dd>
          <small>Participación calls · {pct(data.callSharePct)}</small>
        </div>
        <div>
          <dt>Gamma neta · 1% spot</dt>
          <dd data-testid="flow-gex" data-sign={views.netGex.sign} title={views.netGex.tooltip}>
            {views.netGex.text.replace(' / 1% spot', '')}
          </dd>
          <small>{basis}{exposure && <> · <span style={{ whiteSpace: 'nowrap' }}>{exposureScope}</span></>}</small>
        </div>
        <div>
          <dt>Agresión estimada</dt>
          <dd data-testid="flow-aggression" data-sign={hasBias ? aggression?.direction : undefined}>
            {signed(aggression?.netBiasPct, ' pp')}
          </dd>
          <small data-testid="flow-source">{classification}</small>
        </div>
      </dl>
      {feed === 'NO_DATA' ? (
        <section role="status" className="flow-card flow-empty" data-testid="flow-no-data">
          <h3>Cadena de opciones sin datos</h3>
          <p>El proveedor no informó contratos para esta selección. Podés cambiar el activo desde los accesos rápidos.</p>
        </section>
      ) : <div className="flow-columns">
        <FlowChart distribution={data} currency={currency} expiryLabel={expiry} exposureScope={exposureScope}
          globalExposure={globalExposure} outsideCount={outsideCount}
          callWall={callWall} putWall={putWall} pin={us ? null : pin} charmPin={charmPin} selected={selected} onSelect={select} />
        <aside className="flow-sidebar">
          <section data-testid="flow-selected" aria-live="polite" className="flow-card">
            <header className="flow-between">
              <h3>Base {price(selected?.strike)}</h3>
              <small>{selected?.isAtm ? 'ATM · ' : ''}{currency}</small>
            </header>
            <table>
              <thead><tr><th>Actividad</th><th className="flow-call">Calls</th><th className="flow-put">Puts</th></tr></thead>
              <tbody>
                <tr><th>Lotes</th><td>{fmtNum(selected?.callVolume, 0)}</td><td>{fmtNum(selected?.putVolume, 0)}</td></tr>
                <tr><th>Interés abierto</th><td>{fmtNum(selected?.callOi, 0)}</td><td>{fmtNum(selected?.putOi, 0)}</td></tr>
                <tr><th>Prima estimada</th><td>{fmtNum(selected?.callPremium)}</td><td>{fmtNum(selected?.putPremium)}</td></tr>
                {net && <tr title={flowScope}><th>Agresión neta¹</th>
                  <td>{signed(net.netCallAggressiveContracts, '', 0)}</td><td>{signed(net.netPutAggressiveContracts, '', 0)}</td></tr>}
                <tr><th>Gamma (GEX)</th><td>{fmtNum(selected?.callGex)}</td><td>{fmtNum(selected?.putGex)}</td></tr>
              </tbody>
            </table>
            {net && <small>¹ Lotes estimados · {flowScope}</small>}
            <dl className="flow-trio">
              <div><dt>GEX</dt><dd>{fmtNum(selected?.gex)}</dd></div>
              <div><dt>VEX</dt><dd>{fmtNum(selected?.vex)}</dd></div>
              <div><dt>CEX</dt><dd>{fmtNum(selected?.cex)}</dd></div>
            </dl>
            <small>{exposure ? 'Exposición · ' + exposureScope : 'Sin exposición por base'}</small>
          </section>
          <section data-testid="flow-levels" className="flow-card">
            <header className="flow-between"><h3>Niveles de concentración</h3>
              <small>{gammaValid ? gamma.headline : 'Sin régimen'}</small></header>
            <dl className="flow-trio">
              <div><dt className="flow-call">Call Wall</dt><dd>{price(callWall)}</dd></div>
              <div><dt className="flow-put">Put Wall</dt><dd>{price(putWall)}</dd></div>
              <div><dt>Zero Gamma</dt><dd>{price(flip)}</dd></div>
            </dl>
            <small>{exposure && exposureScope + ' · '}{gammaValid ? gamma.behaviorLabel : basis}</small>
            <dl className="flow-pairs">
              <div><dt>Máx. volumen</dt><dd>{price(data.peakVolumeStrike)}</dd></div>
              <div><dt>Máx. interés abierto</dt><dd>{price(data.peakOiStrike)}</dd></div>
              <div><dt>Pin gamma y charm</dt><dd>{price(pin)}</dd>{Number.isFinite(pin) && <small>{flowScope}</small>}</div>
              <div><dt>Pin de charm</dt><dd>{price(charmPin)}</dd>{Number.isFinite(charmPin) && <small>{exposureScope}</small>}</div>
            </dl>
          </section>
          <section className="flow-card">
            <header className="flow-between"><h3>Agresión estimada</h3>
              <small>{hasBias ? aggression?.direction : '—'}</small></header>
            {showMeter && <div className="flow-meter" aria-hidden="true">
              <span className="flow-up" style={{ width: aggression.askPct + '%' }} />
              <span style={{ width: aggression.neutralPct + '%' }} />
              <span className="flow-down" style={{ width: aggression.bidPct + '%' }} />
            </div>}
            <div className="flow-between flow-legend">
              <span>Ask {pct(aggression?.askPct)}</span><span>Neutral {pct(aggression?.neutralPct)}</span>
              <span>Bid {pct(aggression?.bidPct)}</span>
            </div>
            <small>{classification}</small>
          </section>
        </aside>
      </div>}
      <details className="flow-card flow-diagnostics" data-testid="flow-diagnostics">
        <summary>Diagnóstico y método <span>Primas, delta, régimen y anomalías</span></summary>
        <div className="flow-info">
          <section>
            <h3>Actividad informada</h3>
            <small>{expiry} · {feedLabel}</small>
            <dl>
              <div><dt>Lotes call / put</dt><dd>{fmtNum(data.totalCallLots, 0)} / {fmtNum(data.totalPutLots, 0)}</dd></div>
              <div><dt>OI call / put</dt><dd>{fmtNum(data.totalCallOi, 0)} / {fmtNum(data.totalPutOi, 0)}</dd></div>
              <div><dt>Primas brutas · {currency}{partial(data.partial.premium)}</dt><dd>{fmtNum(data.totalPremium)}</dd></div>
              <div><dt>Delta en acciones{partial(data.partial.delta)}</dt><dd>{signed(data.netDeltaEqShares, '', 0)}</dd></div>
              <div><dt>Multiplicador</dt><dd>{fmtNum(lot, 0)}</dd></div>
            </dl>
            <p>{data.dominantDirection} · Se considera predominio cuando un lado supera al otro en más del 15%.</p>
            <p>Volumen y contratos abiertos provienen de la cadena. Las primas brutas se estiman con el último precio o marca,
              luego el punto medio o la única punta disponible. El delta pondera los lotes por el multiplicador y el delta de cada contrato.</p>
            <p>Un guion indica falta de cobertura. Los subtotales parciales incluyen solo valores informados.</p>
          </section>
          <section>
            <h3>Exposición de dealers</h3>
            <small>{exposure && exposureScope + ' · '}{basis}</small>
            <dl>
              <div><dt>Gamma neta</dt><dd title={views.netGex.tooltip}>{views.netGex.text}</dd></div>
              <div><dt>Zero Gamma</dt><dd title={views.gammaFlip.tooltip}>{views.gammaFlip.text}</dd></div>
              <div><dt>Distancia al cruce</dt><dd>{signed(gammaValid ? gamma.distanceToZeroGammaPct : NaN, '%', 2)}</dd></div>
              <div><dt>Vanna</dt><dd title={views.netVex.tooltip}>{views.netVex.text}</dd></div>
              <div><dt>Régimen Vanna</dt><dd>{vanna}</dd></div>
              <div><dt>Charm</dt><dd title={views.netCex.tooltip}>{views.netCex.text}</dd></div>
              {trace && <div><dt>OI directo / universo</dt><dd>{fmtNum(trace.directOiInputs, 0)} / {fmtNum(trace.oiUniverseInputs, 0)}</dd></div>}
            </dl>
            <p>Signo teórico del dealer. {gammaValid ? gamma.strategyGuidance : 'Sin cobertura suficiente para clasificar el régimen.'}</p>
            {Number.isFinite(flip) && <p>{gamma.spotVsZeroGamma === 'ABOVE_ZERO_GAMMA' ? 'Spot sobre el cruce'
              : gamma.spotVsZeroGamma === 'BELOW_ZERO_GAMMA' ? 'Spot bajo el cruce' : 'Spot en el cruce'}</p>}
            {exposure?.gammaFlipStatus === 'multiple_crossings' && <p>Hay varios cruces. Se omite la marca única.</p>}
            {exposure?.gammaFlipStatus === 'no_crossing' && <p>No hay cruce de signo en el rango evaluado.</p>}
            {!!exposure?.gammaFlipCandidates?.length && <p>Cruces calculados · {exposure.gammaFlipCandidates.map(price).join(' · ')}</p>}
          </section>
          <section>
            <h3>Prima direccional y agresión</h3>
            <small>{engine ? flowScope + ' · ' + method : 'Sin estimaciones para la selección'}</small>
            <dl>
              <div><dt>Prima neta · {currency}</dt><dd title={flow?.netPremium.tooltip}>{fmtNum(flow?.netPremium.value)}</dd></div>
              {!us && <div><dt>USD equiv. · CCL o MEP</dt><dd title={flow?.usdEquivalent?.tooltip}>{fmtNum(flow?.usdEquivalent?.value)}</dd></div>}
              <div><dt>Nocional · {currency}</dt><dd>{fmtNum(aggression?.totalNotional)}</dd></div>
              <div><dt>Contratos clasificados</dt><dd>{fmtNum(aggression?.classifiedContracts, 0)}</dd></div>
              <div><dt>Call / Put Wall ajustados</dt><dd>{price(engine?.flowAdjustedGex?.callWallStrike)} / {price(engine?.flowAdjustedGex?.putWallStrike)}</dd></div>
              <div><dt>Anomalías de volumen / OI</dt><dd title={flow?.anomalyCount.tooltip}>{flow?.anomalyCount.text ?? '—'}</dd></div>
            </dl>
            <p>La agresión es la diferencia entre los porcentajes de nocional al ask y al bid.
              La clasificación estima la dirección a partir de la última operación y las puntas, o de la variación de cierre.
              El proveedor no entrega la cinta de operaciones individuales en esta vista.</p>
            {anomalies && (anomalies.anomalies.length ? <ul>
              {anomalies.anomalies.map((item, i) => <li key={item.contractTicker + i}>
                {item.contractTicker} · {item.contractType.toUpperCase()} {price(item.strike)} · z MAD {fmtNum(item.madLogScore)}
              </li>)}
            </ul> : <p>{anomalies.evaluatedContracts > 0 ? 'Sin anomalías MAD' : 'Sin contratos evaluables'}</p>)}
          </section>
        </div>
      </details>
    </>}
  </div>;
}
