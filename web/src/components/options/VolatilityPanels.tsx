import { useMemo } from 'react';
import { formatDteLabel } from '../../../../src/core/options/zeroDteFixes';
import {
  type VolAnalyticsSuiteDto, type VolHistoryHorizon, type UnifiedQuantEnginesDto,
  fmtNullableNumber as num, fmtSignedNullable as signed, sliceHistorySeriesByHorizon,
} from './optionsDerived';
import { coneSamples, type readExpiryVolatility } from './volatilityReading';
import { VolatilityPlot } from './VolatilityPlot';

type Model = ReturnType<typeof readExpiryVolatility>;
const pct = (n: number | null | undefined) => num(n, 1, '%');
const horizons: VolHistoryHorizon[] = ['1M', '3M', '6M', '1A', 'TODO'];
const coneLines = [
  { name: '−2σ', color: 'put', dashed: true }, { name: '−1σ', color: 'call' },
  { name: '+1σ', color: 'call' }, { name: '+2σ', color: 'put', dashed: true },
] as const;
const densityLines = [{ name: 'Q', color: 'put' }, { name: 'Lognormal', color: 'call', dashed: true }] as const;
const historyLines = [{ name: 'RV 23', color: 'call' }] as const;
const dualLines = [
  { name: 'BYMA', color: 'call' }, { name: 'OPRA', color: 'put' }, { name: 'Teórica', color: 'mark', dashed: true },
] as const;

export function VolatilitySummary({ model, spot, currency, quant, context, rates, term }: {
  model: Model; spot: number; currency: string; quant: UnifiedQuantEnginesDto | null; context: string | null | undefined;
  rates: Pick<UnifiedQuantEnginesDto, 'buyWrite'> | null; term: VolAnalyticsSuiteDto['moneynessMatrixOtm'] | undefined;
}) {
  const { hist, expiry, result } = model;
  const q = hist?.quantiles;
  const cone = expiry?.expectedCone.status === 'OK' ? expiry.expectedCone : null;
  const dte = result.daysToExpiry;
  const bands = useMemo(() => coneSamples(spot, cone).map(({ x, values }) => ({
    x, values, label: x === 0 ? 'Hoy' : x === 1 ? 'Vencimiento' : dte > 0 ? '+' + num(x * dte,1,'d') : pct(x * 100),
  })), [spot, cone, dte]);
  const nodes = useMemo(() => (cone?.comparisonNodes ?? []).filter(n => Number.isFinite(n.strike) && n.strike > 0)
    .sort((a,b) => a.strike - b.strike).map(n => ({
      x: n.strike, label: num(n.strike, 2) + ' · Q por encima ' + pct(n.probAboveQ == null ? null : n.probAboveQ * 100),
      values: [n.densityQ, n.lognormalDensity],
    })), [cone]);
  const bw = rates?.buyWrite?.status === 'OK' ? rates.buyWrite : null;
  const annualize = dte >= 3 && bw?.rateStatus !== 'BLOCKED_SHORT_DTE' && bw?.rateStatus !== 'NO_DATA';
  const roll = quant?.calendarRoll?.status === 'OK' ? quant.calendarRoll : null;
  const empirical = quant?.pDistribution?.status === 'OK' ? quant.pDistribution : null;
  const risk = quant?.qDistribution?.status === 'OK' ? quant.qDistribution : null;
  const differences = quant?.pqDivergence?.status === 'OK' ? quant.pqDivergence.levels : [];
  const rank = result.ivPercentileActiveExpiry;
  return <>
    <div className="vol-card vol-regime">
      <div><h3>{result.status === 'OK' ? result.operativeRegime.label : 'Régimen sin clasificar'}</h3>
        <p>{result.operativeRegime.rationale}</p></div>
      <div className="vol-quantiles">
        <div className="vol-row"><b>RV histórica</b><span>Percentil de la IV · {pct(rank)}</span></div>
        <div className="vol-track">{Number.isFinite(rank) && <i style={{ left: rank + '%' }} />}</div>
        <div className="vol-row">
          <span>Mín {pct(q?.minPct)}</span><span>P20 {pct(q?.p20Pct)}</span><span>Med {pct(q?.medianPct)}</span>
          <span>P80 {pct(q?.p80Pct)}</span><span>Máx {pct(q?.maxPct)}</span>
        </div>
      </div>
    </div>
    <div className="vol-pair">
      <section className="vol-card vol-body">
        <div className="vol-row"><h3>Cono al vencimiento</h3><span>{currency} · {Number.isFinite(dte) ? formatDteLabel(dte) : '—'}</span></div>
        <div className="vol-row vol-key">
          <span className="vol-call">±1σ　{num(cone?.lower1Sigma)} – {num(cone?.upper1Sigma)}</span>
          <span className="vol-put">±2σ　{num(cone?.lower2Sigma)} – {num(cone?.upper2Sigma)}</span>
        </div>
        <VolatilityPlot name="cone" title="el cono" reference={spot} rows={bands} lines={coneLines}
          note={'Spot ' + num(spot) + ' · 1σ al vencimiento ' + pct(cone?.horizonMove1SigmaPct) + ' · Diario ' + num(cone?.dailyMovePct,2,'%')} />
      </section>
      <section className="vol-card vol-body">
        <div className="vol-row"><h3>Densidad al vencimiento</h3><span>Precio · {currency}</span></div>
        <div className="vol-row vol-key">
          <span className="vol-put">Q · Breeden–Litzenberger</span>
          <span className="vol-call">Lognormal</span>
        </div>
        <VolatilityPlot name="density" title="la densidad" spot={spot} rows={nodes} lines={densityLines}
          note={'Q sobre el spot ' + pct(cone?.probQAboveSpotPct) + ' · Q de caída mayor al 10% ' + pct(cone?.probQBelowMinus10Pct)} />
      </section>
    </div>
    {quant && context !== result.expiryCode && <p className="vol-notice">Referencia del motor · {context}. Las distribuciones y la renovación corresponden a esa fecha. La venta cubierta usa el vencimiento seleccionado.</p>}
    <div className="vol-trio">
      <section className="vol-card vol-body">
        <h3>Probabilidad histórica y neutral al riesgo</h3>
        <dl className="vol-list">
          <div><dt>Media / desvío Q · {currency}</dt><dd>{num(risk?.meanQ)} / {num(risk?.stdDevQ)}</dd></div>
          <div><dt>Sesiones extremas · &gt;3σ</dt><dd>{num(hist?.extremeSessions.length,0)} · {pct(empirical?.tailFrequencyPct)}</dd></div>
          {differences.map((lv,i) => <div key={i}><dt>{lv.label}</dt>
            <dd>P {pct(lv.probP == null ? null : lv.probP * 100)} · Q {pct(lv.probQ == null ? null : lv.probQ * 100)}</dd>
          </div>)}
        </dl>
      </section>
      <section className="vol-card vol-body">
        <h3>Venta cubierta · Buy-write</h3>
        <dl className="vol-list">
          <div><dt>Equilibrio · {currency}</dt><dd>{num(bw?.breakevenPrice)}</dd></div>
          <div><dt>TNA estática</dt><dd>{annualize ? pct(bw?.staticAnnualizedTna) : '—'}</dd></div>
          <div><dt>TNA con ejercicio</dt><dd>{annualize ? pct(bw?.assignedAnnualizedTna) : '—'}</dd></div>
          <div><dt>Tasa efectiva anual</dt><dd>{annualize && bw?.annualizedRate != null ? pct(bw.annualizedRate * 100) : '—'}</dd></div>
        </dl>
        {!bw && dte >= 3 && <p className="vol-note">Sin cotización de venta cubierta para esta fecha.</p>}
        {dte < 3 && <p className="vol-note">Anualización suspendida a menos de tres días del vencimiento.</p>}
      </section>
      <section className="vol-card vol-body">
        <h3>Renovación y confluencia</h3>
        <dl className="vol-list">
          <div><dt>Crédito de renovación · {currency}</dt><dd>{num(roll?.netRollCredit)}</dd></div>
          <div><dt>Rendimiento anual sobre spot</dt><dd>{pct(roll?.annualizedRollYieldOnSpot)}</dd></div>
          <div><dt>Curva del activo</dt><dd>{term?.status === 'OK' && term.termRegime !== 'NO_DATA' ? term.termRegime : '—'}</dd></div>
          <div><dt>Centroide · &lt;0,15 ATR</dt><dd>{num(quant?.confluenceClusters?.status === 'OK' ? quant.confluenceClusters.strongestClusterCentroid : null)}</dd></div>
        </dl>
      </section>
    </div>
  </>;
}

export function VolatilityHistory({ suite, model, horizon, onChangeHorizon, currency }: {
  suite: VolAnalyticsSuiteDto; model: Model; horizon: VolHistoryHorizon;
  onChangeHorizon: (h: VolHistoryHorizon) => void; currency: string;
}) {
  const { hist, result, quintile } = model;
  const rows = useMemo(() => sliceHistorySeriesByHorizon(hist?.historySeries ?? [], horizon)
    .map((pt,x) => ({ x, label: pt.date + ' · Cierre ' + currency + ' ' + num(pt.close), values: [pt.rvPct] })),
  [currency, hist, horizon]);
  return <>
    <section className="vol-card vol-body">
      <div className="vol-row"><h3>Volatilidad realizada · 23 ruedas</h3>
        <div className="vol-tabs" role="group" aria-label="Período histórico">
          {horizons.map(h => <button key={h} type="button" onClick={() => onChangeHorizon(h)} aria-pressed={horizon === h}>{h}</button>)}
        </div>
      </div>
      <div className="vol-row vol-key"><span className="vol-call">RV 23 · {pct(hist?.latestRv23Pct)}</span>
        <span className="vol-mark">IV del vencimiento · {pct(result.ivAtmActiveExpiryPct)}</span></div>
      <VolatilityPlot key={horizon} name="history" title="la serie histórica" rows={rows} reference={result.ivAtmActiveExpiryPct}
        lines={historyLines} suffix="%" note={rows.length + ' ruedas visibles de ' + num(hist?.barsUsed,0) + ' cargadas. Usá las flechas para recorrer los cierres.'} />
    </section>
    <section className="vol-card vol-body">
      <h3>Volatilidad por ventana</h3>
      <div className="vol-scroll" tabIndex={0}><table><thead><tr>
        <th>Ruedas</th><th>Actual</th><th>Mín.</th><th>P25</th><th>Mediana</th><th>P75</th><th>Máx.</th><th>Muestra</th>
      </tr></thead><tbody>{(['rv20','rv60','rv120'] as const).map(k => {
        const w = suite.rvWindows[k];
        return <tr key={k}><td>{k.slice(2)}</td><td className="vol-call">{pct(w.currentPct)}</td>
          {[w.minPct,w.p25Pct,w.medianPct,w.p75Pct,w.maxPct].map((value,i) => <td key={i}>{pct(value)}</td>)}
          <td>{num(w.observations,0)}</td></tr>;
      })}</tbody></table></div>
    </section>
    {!hist ? <div className="vol-blank">Sin historial suficiente para comparar quintiles, meses y sesiones extremas.</div> : <>
      <section className="vol-card vol-body">
        <div className="vol-row"><h3>Qué pasó en las 21 ruedas siguientes</h3><span>{hist.pairedObservations} observaciones · ≈ 30 días</span></div>
        <div className="vol-scroll" tabIndex={0}><table><thead><tr>
          <th>Quintil</th><th>Rango de RV</th><th>Ruedas</th><th>Δ RV</th><th>Retorno del activo</th><th>Frecuencia de baja de RV</th>
        </tr></thead><tbody>{hist.buckets.map(b => <tr key={b.id} data-current={quintile === b.id}>
          <td>{b.label}{quintile === b.id && <b className="vol-mark"> · IV actual</b>}</td>
          <td>{b.rangeLabel}</td><td>{b.occurrences}</td><td>{signed(b.avgVolChange30dPts,1,' pp')}</td>
          <td>{signed(b.avgUnderlyingReturn30dPct,2,'%')}</td><td>{pct(b.pctVolDecreased)}</td>
        </tr>)}</tbody></table></div>
      </section>
      <div className="vol-pair">
        <section className="vol-card vol-body">
          <h3>Estacionalidad mensual</h3>
          <div className="vol-scroll" tabIndex={0}><table><thead><tr>
            <th>Mes</th><th>Muestra</th><th>Retorno</th><th>Vol. anual</th><th>Meses positivos</th>
          </tr></thead><tbody>{hist.seasonalityMonths.map(m => <tr key={m.monthIndex}>
            <td>{m.monthLabel}</td><td>{m.monthsSampled}m · {m.tradingDays}d</td>
            <td className={m.avgMonthlyReturnPct == null ? '' : m.avgMonthlyReturnPct >= 0 ? 'vol-up' : 'vol-down'}>{signed(m.avgMonthlyReturnPct,2,'%')}</td>
            <td>{pct(m.annualizedVolPct)}</td><td>{pct(m.positiveMonthRatePct)}</td>
          </tr>)}</tbody></table></div>
        </section>
        <section className="vol-card vol-body"><h3>Sesiones extremas · &gt;3σ</h3>
          {!hist.extremeSessions.length ? <p className="vol-blank">Sin sesiones extremas en las {hist.barsUsed} ruedas observadas.</p> :
            <div className="vol-scroll" tabIndex={0}><table><thead><tr>
              <th>Fecha</th><th>Variación</th><th>Z-score</th><th>Dirección</th>
            </tr></thead><tbody>{hist.extremeSessions.map(s => <tr key={s.time}>
              <td>{s.date}</td><td className={s.direction === 'UP' ? 'vol-up' : 'vol-down'}>{signed(s.simpleReturnPct,2,'%')}</td>
              <td>{num(s.zScore,2,'σ')}</td><td>{s.direction === 'UP' ? 'Suba' : 'Baja'}</td>
            </tr>)}</tbody></table></div>}
        </section>
      </div>
    </>}
  </>;
}

export function VolatilityDual({ suite, onGoToTab2 }: { suite: VolAnalyticsSuiteDto; onGoToTab2: () => void }) {
  const d = suite.dualSurface;
  const nodes = useMemo(() => d?.status === 'OK' ? d.nodes.filter(n => Number.isFinite(n.offsetPct))
    .sort((a,b) => a.offsetPct - b.offsetPct) : [], [d]);
  const points = useMemo(() => nodes.map(n => ({
    x: n.offsetPct, label: n.offsetPct === 0 ? 'ATM' : signed(n.offsetPct,1,'%'),
    values: [n.bymaIvPct, n.opraAdrIvPct, n.theoreticalBymaIvPct],
  })), [nodes]);
  if (!suite.hasDualAdr || !d || !nodes.length) return <div className="vol-card vol-blank">
    <p>{!suite.hasDualAdr ? suite.underlying + ' no tiene comparación BYMA–ADR.' :
      'Faltan datos de la cadena OPRA o de la paridad CCL para comparar las curvas.'}</p>
    <button type="button" className="vol-action" onClick={onGoToTab2}>Ver sonrisa y matriz</button>
  </div>;
  return <>
    <p className="vol-notice">Comparación del activo · Vencimiento BYMA {d.bymaExpiryCode} frente a OPRA {d.opraExpiryDate}. Estas fechas las determina el proveedor.</p>
    <dl className="vol-card vol-kpis">
      <div><dt>{d.arUnderlying} · BYMA</dt><dd>{num(d.bymaSpotArs,2,'','ARS ')}</dd><small>ADR {d.adrTicker} · {num(d.adrSpotUsd,2,'','USD ')}</small></div>
      <div><dt>CCL implícito</dt><dd>{num(d.cclImplicit)}</dd><small>Vol. anual {pct(d.cclAnnualVolPct)}</small></div>
      <div><dt>Correlación ADR / CCL</dt><dd>{signed(d.corrAdrCcl,2)}</dd><small>Diaria · Ratio {num(d.adrRatio,0, ' a 1')}</small></div>
      <div><dt>IV ATM BYMA</dt><dd className="vol-call">{pct(d.bymaAtmIvPct)}</dd><small>{num(d.bymaDays,0,' días')}</small></div>
      <div><dt>IV ATM OPRA</dt><dd className="vol-put">{pct(d.opraAtmIvPct)}</dd><small>{num(d.opraDays,0,' días')}</small></div>
      <div><dt>IV teórica con CCL</dt><dd className="vol-mark">{pct(d.theoreticalAtmIvPct)}</dd><small>Brecha {signed(d.atmSpreadBymaVsTheoreticalPp,1,' pp')}</small></div>
    </dl>
    <section className="vol-card vol-body">
      <div className="vol-row"><h3>Sonrisa por distancia al spot</h3>
        <div className="vol-key vol-dual-key"><span className="vol-call">BYMA</span><span className="vol-put">OPRA · ADR</span><span className="vol-mark">Teórica con CCL</span></div>
      </div>
      <VolatilityPlot name="dual" title="la sonrisa dual" lines={dualLines} rows={points} suffix="%"
        note={'Diferencia ATM entre BYMA y OPRA ' + signed(d.atmSpreadBymaVsOpraPp,1,' pp')} />
      <div className="vol-scroll" tabIndex={0}><table><thead><tr>
        <th>Moneyness</th><th>IV BYMA</th><th>IV OPRA</th><th>IV teórica</th><th>BYMA − OPRA</th><th>BYMA − Teórica</th>
      </tr></thead><tbody>{nodes.map(n => <tr key={n.offsetPct} data-current={n.offsetPct === 0}>
        <td>{n.offsetPct === 0 ? 'ATM' : signed(n.offsetPct,1,'%')}</td><td>{pct(n.bymaIvPct)}</td><td>{pct(n.opraAdrIvPct)}</td>
        <td>{pct(n.theoreticalBymaIvPct)}</td><td>{signed(n.spreadBymaMinusOpraPp,1,' pp')}</td><td>{signed(n.spreadBymaMinusTheoreticalPp,1,' pp')}</td>
      </tr>)}</tbody></table></div>
    </section>
  </>;
}
