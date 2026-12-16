import React, { useState } from 'react';
import { formatDteLabel } from '../../../../src/core/options/zeroDteFixes';
import type { ArOptionExpiryDto } from '../../data/liveTypes';
import type { OptionExpiryGroup } from '../../data/marketData';
import {
  type VolAnalyticsExpirySuiteDto,
  type UnifiedQuantEnginesDto,
  fmtNullableNumber,
  fmtSignedNullable,
} from './optionsDerived';
import { brokenWingStrike } from '../execution/alpacaExecViewModel';
import { evaluateQuotedTab5NetEdge, todayEtCalendarDate } from './netEdgeViewModel';
import type { V22PromotedBundleDto } from '../../../../src/core/volatility/context/v22PromotedBridge';
import { quotedStructure, ratioLegs, structureLegs } from './volatilityReading';
import './volatilityTrades.css';

interface ExpiryProps {
  readonly expirySuite: VolAnalyticsExpirySuiteDto | null;
  readonly currencyPrefix: string;
}

const borrowLabels: Readonly<Record<string, string>> = {
  HARD_TO_BORROW_SQUEEZE_ALERT: 'Préstamo difícil · alerta',
  MODERATE_SHORT_DEMAND: 'Demanda moderada',
  EASY_TO_BORROW: 'Préstamo disponible',
  NO_DATA: '—',
};

export const Tab4ParidadTasas: React.FC<ExpiryProps & {
  readonly unifiedQuant: Pick<UnifiedQuantEnginesDto, 'conversionReversal' | 'syntheticRates'> | null;
}> = ({ expirySuite, unifiedQuant, currencyPrefix }) => {
  const [book, setBook] = useState(false);
  const parity = expirySuite?.parity;
  if (!expirySuite || !parity || parity.status !== 'OK' || parity.strikes.length === 0) {
    return <p role="status" className="vt-card vt-empty">Faltan pares de calls y puts para calcular la paridad por base de este vencimiento.</p>;
  }
  const rates = unifiedQuant?.syntheticRates;
  const syntheticStatus = (rates as { readonly impliedRateStatus?: string } | null | undefined)?.impliedRateStatus;
  const conversion = unifiedQuant?.conversionReversal;
  const short = expirySuite.daysToExpiry < 3 || parity.daysToExpiry < 3 ||
    parity.impliedRateStatus === 'BLOCKED_SHORT_DTE' || syntheticStatus === 'BLOCKED_SHORT_DTE';
  const blocked = short || parity.impliedRateStatus === 'NO_DATA' ||
    !Number.isFinite(parity.daysToExpiry) || parity.daysToExpiry !== expirySuite.daysToExpiry;
  const convBlocked = blocked || conversion?.rateStatus === 'BLOCKED_SHORT_DTE';
  const regime = !convBlocked && rates?.status === 'OK' && syntheticStatus !== 'NO_DATA' ? rates.borrowRegime : null;
  const netEdge = !convBlocked && conversion?.status === 'OK' && conversion.rateStatus !== 'NO_DATA'
    ? conversion.netEdgeVsRiskFreeBps : null;
  return <div className="vt-root" data-testid="vol-parity">
    <dl className="vt-card vt-rates">
      <div>
        <dt>TEA de referencia</dt>
        <dd>{fmtNullableNumber(parity.benchmarkTeaPct, 2, '%')}</dd>
        <small>{parity.benchmarkLabel} · {formatDteLabel(expirySuite.daysToExpiry)}</small>
      </div>
      <div>
        <dt>TEA media de las puntas</dt>
        <dd>{blocked ? '—' : fmtNullableNumber(parity.medianMidTeaPct, 2, '%')}</dd>
        <small>Mediana por base</small>
      </div>
      <div>
        <dt>Mejor TEA tomadora</dt>
        <dd className="vt-call">{blocked ? '—' : fmtNullableNumber(parity.bestTomadoraTeaPct, 2, '%')}</dd>
        <small>Base {blocked ? '—' : fmtNullableNumber(parity.bestTomadoraStrike, 2, '', currencyPrefix)}</small>
      </div>
      <div>
        <dt>Mejor TEA colocadora</dt>
        <dd className="vt-put">{blocked ? '—' : fmtNullableNumber(parity.bestColocadoraTeaPct, 2, '%')}</dd>
        <small>Base {blocked ? '—' : fmtNullableNumber(parity.bestColocadoraStrike, 2, '', currencyPrefix)}</small>
      </div>
      <div>
        <dt>Préstamo · Conv/Rev</dt>
        <dd className="vt-borrow" title={regime ?? undefined}>{regime ? borrowLabels[regime] ?? regime : '—'}</dd>
        <small>{convBlocked ? 'Sin anualización' : 'Diferencia neta ' + fmtSignedNullable(netEdge, 0, ' pb')}</small>
      </div>
    </dl>
    {convBlocked && <p className="vt-warning" role="status" data-testid="vol-rate-explanation">
      {short ? 'A menos de 3 días del vencimiento se bloquea la anualización de las tasas sintéticas.'
        : blocked ? 'Sin tasa implícita para este plazo. Se conservan las volatilidades, las puntas y el forward disponibles.'
        : 'Conversión y reversión sin anualizar por plazo corto.'}
    </p>}
    <section className="vt-card">
      <header className="vt-head">
        <h3>Paridad call − put por base</h3>
        <div role="group" aria-label="Datos de paridad" className="vt-switch">
          <button type="button" data-testid="vol-parity-rates" onClick={() => setBook(false)} aria-pressed={!book}>Tasas</button>
          <button type="button" data-testid="vol-parity-book" onClick={() => setBook(true)} aria-pressed={book}>Puntas</button>
        </div>
      </header>
      <div className="vt-scroll" tabIndex={0} role="region" aria-label="Detalle por base">
        <table>
          <thead><tr>
            <th scope="col">Base</th>
            <th scope="col" className="vt-call">IV call</th>
            <th scope="col" className="vt-put">IV put</th>
            <th scope="col">C − P <small>pp</small></th>
            <th scope="col">Forward <small>sintético</small></th>
            {book ? <>
              <th scope="col" className="vt-call">Call · bid</th><th scope="col">Medio</th><th scope="col" className="vt-call">Ask</th>
              <th scope="col" className="vt-put">Put · bid</th><th scope="col">Medio</th><th scope="col" className="vt-put">Ask</th>
            </> : <>
              <th scope="col">TEA <small>media</small></th>
              <th scope="col">TEA tomadora<small>Ventaja · pb</small></th>
              <th scope="col">TEA colocadora<small>Ventaja · pb</small></th>
            </>}
          </tr></thead>
          <tbody>{parity.strikes.map(row => (
            <tr key={row.strike} data-strike={row.strike}>
              <th scope="row">{fmtNullableNumber(row.strike, 2, '', currencyPrefix)}</th>
              <td className="vt-call">{fmtNullableNumber(row.callIvPct, 1, '%')}</td>
              <td className="vt-put">{fmtNullableNumber(row.putIvPct, 1, '%')}</td>
              <td>{fmtSignedNullable(row.ivSpreadPp, 1)}</td>
              <td>{fmtNullableNumber(row.syntheticForwardMid, 2, '', currencyPrefix)}</td>
              {book ? <>
                <td className="vt-call">{fmtNullableNumber(row.callBid)}</td>
                <td>{fmtNullableNumber(row.callMid)}</td>
                <td className="vt-call">{fmtNullableNumber(row.callAsk)}</td>
                <td className="vt-put">{fmtNullableNumber(row.putBid)}</td>
                <td>{fmtNullableNumber(row.putMid)}</td>
                <td className="vt-put">{fmtNullableNumber(row.putAsk)}</td>
              </> : <>
                <td data-rate="mid">{blocked ? '—' : fmtNullableNumber(row.midImpliedTeaPct, 2, '%')}</td>
                <td data-rate="borrow" data-favorable={!blocked && row.canBorrowBelowBenchmark && Number.isFinite(row.edgeTomadoraBps)}>
                  {blocked ? '—' : fmtNullableNumber(row.teaTomadoraPct, 2, '%')}
                  {!blocked && <small>{fmtSignedNullable(row.edgeTomadoraBps, 0)}</small>}
                </td>
                <td data-rate="lend" data-favorable={!blocked && row.canLendAboveBenchmark && Number.isFinite(row.edgeColocadoraBps)}>
                  {blocked ? '—' : fmtNullableNumber(row.teaColocadoraPct, 2, '%')}
                  {!blocked && <small>{fmtSignedNullable(row.edgeColocadoraBps, 0)}</small>}
                </td>
              </>}
            </tr>
          ))}</tbody>
        </table>
      </div>
      <footer className="vt-notes">
        <span><b>Tomadora</b> +Call ask / −Put bid / −Spot bid</span>
        <span><b>Colocadora</b> −Call bid / +Put ask / +Spot ask</span>
        {!book && !blocked && <span>Ventaja en puntos básicos frente a la referencia.</span>}
      </footer>
    </section>
  </div>;
};

export const Tab5EstructurasCosto: React.FC<ExpiryProps & {
  readonly raw: ArOptionExpiryDto | undefined;
  readonly active: OptionExpiryGroup | null;
  readonly onSendToBuilder: (legs: ReturnType<typeof quotedStructure>, name: string) => void;
  readonly spot?: number;
  readonly multiplier?: number;
  readonly rateDec?: number;
  readonly divYieldDec?: number;
  readonly v22Bundle?: V22PromotedBundleDto | null;
}> = ({ expirySuite, currencyPrefix, raw, active, onSendToBuilder, spot, multiplier = 100, rateDec = 0, divYieldDec = 0, v22Bundle = null }) => {
  const rs = expirySuite?.ratiosAndStructures;
  if (!rs || !expirySuite || rs.status !== 'OK' || expirySuite.expiryCode !== active?.id) {
    return <p role="status" className="vt-card vt-empty">Sin contratos suficientes para comparar estructuras y ratios de este vencimiento.</p>;
  }
  const useSigma = [expirySuite.smileOtmOnly, expirySuite.smileAll].some(slice =>
    slice?.status === 'OK' && slice.atmIvPct !== null && Number.isFinite(slice.atmIvPct) && slice.atmIvPct > 0);
  return <div className="vt-root">
    <div className="vt-intro">
      <h3>Estructuras de riesgo definido</h3>
      <p>BS2002 compara el débito como porcentaje del beneficio máximo con la simulación histórica de Bjerksund y Stensland sobre volatilidad realizada.</p>
    </div>
    {rs.structures.length === 0 && <p className="vt-card vt-empty">Sin estructuras de riesgo definido para esta fecha.</p>}
    <div className="vt-structures">
      {rs.structures.map(item => {
        const legs = structureLegs(item);
        const quoted = quotedStructure(legs, raw, active);
        const percentile = item.bs2002HistoricalPercentile;
        const ranked = percentile !== null && Number.isFinite(percentile) && percentile >= 0 && percentile <= 100 &&
          item.bs2002HistoricalObs > 0;
        const netEval = spot !== undefined && Number.isFinite(spot) && spot > 0 && quoted.length > 0
          ? evaluateQuotedTab5NetEdge({
              structureId: item.id,
              quotedLegs: quoted,
              activeExpiry: active,
              spot,
              multiplier,
              v22Bundle,
              atmIvDec: active?.atmIV && active.atmIV > 0 ? active.atmIV / 100 : Number.NaN,
              rateDec,
              divYieldDec,
              tradeDate: todayEtCalendarDate(),
            })
          : null;
        return <article key={item.id} className="vt-card vt-structure" data-structure={item.id}>
          <header className="vt-head">
            <h4>{item.name}</h4>
            <span className="vt-origin">{item.priceSource}</span>
            <p>{item.legsLabel}</p>
          </header>
          <dl className="vt-costs">
            <div><dt>Débito</dt><dd>{fmtNullableNumber(item.netDebit, 2, '', currencyPrefix)}</dd></div>
            <div><dt>Beneficio máximo</dt><dd>{fmtNullableNumber(item.maxProfit, 2, '', currencyPrefix)}</dd></div>
            <div><dt>Riesgo máximo</dt><dd>{fmtNullableNumber(item.maxRisk, 2, '', currencyPrefix)}</dd></div>
            <div><dt>Beneficio / riesgo</dt><dd>{fmtNullableNumber(item.rewardRiskRatio, 2, '×')}</dd></div>
            <div><dt>Ancho</dt><dd>{fmtNullableNumber(item.width, 2, '', currencyPrefix)}</dd></div>
            <div><dt>Costo / ancho</dt><dd>{fmtNullableNumber(item.costPctOfWidth, 1, '%')}</dd></div>
            <div className="vt-wide">
              <dt>Equilibrio</dt>
              <dd>{fmtNullableNumber(item.breakevenLow, 2, '', currencyPrefix)}
                {Number.isFinite(item.breakevenHigh) && ' – ' + fmtNullableNumber(item.breakevenHigh, 2, '', currencyPrefix)}</dd>
            </div>
          </dl>
          <div className="vt-percentile">
            <div>Costo / beneficio máximo <b>{fmtNullableNumber(item.costPctOfMaxProfit, 1, '%')}</b></div>
            <div>BS2002 · {fmtNullableNumber(item.bs2002HistoricalObs, 0)} ruedas <b>{ranked ? fmtNullableNumber(percentile, 1, '', 'P') : '—'}</b></div>
            {ranked && <div className="vt-track" aria-hidden="true">
              <i data-testid="vol-percentile" style={{ width: percentile + '%' }} />
            </div>}
          <div className="vt-bounds">
              <span>Mín. {fmtNullableNumber(item.bs2002HistoricalMinPct, 1, '%')}</span>
              <span>Mediana {fmtNullableNumber(item.bs2002HistoricalMedianPct, 1, '%')}</span>
              <span>Máx. {fmtNullableNumber(item.bs2002HistoricalMaxPct, 1, '%')}</span>
            </div>
          </div>
          {netEval && (
            <div className="vt-net-edge mt-2 border-t border-white/10 pt-2 text-[11px] font-mono-num space-y-1">
              <div className="flex flex-wrap gap-x-3 gap-y-0.5">
                <span>PoP_P (v2-2): <b>{netEval.popPhysicalP != null ? fmtNullableNumber(netEval.popPhysicalP * 100, 1, '%') : '—'}</b></span>
                <span>PoP_Q: <b>{netEval.popRiskNeutralQ != null ? fmtNullableNumber(netEval.popRiskNeutralQ * 100, 1, '%') : '—'}</b></span>
                <span>Δ(P−Q): <b>{netEval.edgePopDiff != null ? fmtSignedNullable(netEval.edgePopDiff * 100, 1, ' pp') : '—'}</b></span>
              </div>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5">
                <span>Fees IBKR I/V: <b>{netEval.roundTripFeesMicros != null ? fmtNullableNumber(Number(netEval.roundTripFeesMicros) / 1e6, 2, '', currencyPrefix) : '—'}</b></span>
                <span>EV Neto: <b>{netEval.evNetPhysicalMicros != null ? fmtNullableNumber(Number(netEval.evNetPhysicalMicros) / 1e6, 2, '', currencyPrefix) : '—'}</b></span>
                {netEval.recommendedMinLotsForFeeEfficiency !== null && (
                  <span className={netEval.feeEfficiencyWarning ? 'text-amber-300 font-semibold' : ''}>
                    {netEval.recommendedMinLotsForFeeEfficiency === 0
                      ? 'Excede 15% cuenta'
                      : `${netEval.recommendedMinLotsForFeeEfficiency} ${netEval.recommendedMinLotsForFeeEfficiency === 1 ? 'lote' : 'lotes'}`}
                  </span>
                )}
              </div>
            </div>
          )}
          <footer>
            <button type="button" disabled={!quoted.length} onClick={() => onSendToBuilder(quoted, item.name)}>
              Llevar a Planificación
            </button>
            {!quoted.length && <p>{legs.length ? 'Falta una cotización válida de esta fecha.' : 'Bases insuficientes para armar las patas.'}</p>}
          </footer>
        </article>;
      })}
    </div>
    <div className="vt-intro">
      <h3>Ratios 1:N</h3>
      <p>Lotes vendidos necesarios para financiar una compra. El neto, el equilibrio extremo y el armado corresponden a 1×2.</p>
    </div>
    <div className="vt-ratios">
      {(['CALL','PUT'] as const).map(side => {
        const call = side === 'CALL';
        const rows = (call ? rs.callRatios : rs.putRatios)
          .map(row => ({ row, legs: ratioLegs(row) })).filter(({ row, legs }) => row.side === side && legs.length);
        return <section className="vt-card" key={side} data-ratio={side}>
          <header className="vt-head">
            <h4 className={call ? 'vt-call' : 'vt-put'}>{call ? 'Calls' : 'Puts'}</h4>
            <span>Financiación OTM {useSigma
              ? call ? '+0,5σ / +1σ / +1,5σ' : '−0,5σ / −1σ / −1,5σ'
              : call ? '+5% / +10% / +15%' : '−5% / −10% / −15%'}</span>
          </header>
          {!rows.length ? <p className="vt-empty">Sin pares con ambas primas por encima de {currencyPrefix}0,01.</p> :
            <div className="vt-scroll" tabIndex={0} role="region" aria-label={'Ratios ' + side}>
              <table>
                <thead><tr>
                  <th scope="col">Compra<small>Prima</small></th>
                  <th scope="col">Venta<small>Prima</small></th>
                  <th scope="col">Venta OTM<small>Lotes / 1</small></th>
                  <th scope="col">Neto 1×2<small>Equilibrio ext.</small></th>
                  <th scope="col">Planificación</th>
                </tr></thead>
                <tbody>{rows.map(({ row, legs }) => {
                  const quoted = quotedStructure(legs, raw, active);
                  const strikes = (call ? raw?.calls : raw?.puts)?.filter(c =>
                    Number.isFinite(c.ask) && c.ask !== null && c.ask > 0 && (c.bid === null || c.bid <= c.ask)).map(c => c.strike);
                  const outer = brokenWingStrike(call, row.longStrike, row.shortStrike, strikes ?? []);
                  const butterfly = Number.isFinite(outer)
                    ? quotedStructure([...legs, { type: call ? 'C' : 'P', side: 1, ratio: 1, K: outer }], raw, active) : [];
                  return <tr key={row.longStrike + '-' + row.shortStrike}>
                    <th scope="row">
                      {fmtNullableNumber(row.longStrike, 2, '', currencyPrefix)}
                      <small>{fmtNullableNumber(row.longPrice, 2, '', currencyPrefix)}</small>
                    </th>
                    <td>{fmtNullableNumber(row.shortStrike, 2, '', currencyPrefix)}
                      <small>{fmtNullableNumber(row.shortPrice, 2, '', currencyPrefix)}</small></td>
                    <td>{fmtSignedNullable(row.shortMoneynessPct, 1, '%')}
                      <small>{fmtNullableNumber(row.otmLotsPerBought, 2, '×')}</small></td>
                    <td>{fmtNullableNumber(row.netCash1x2, 2, '', currencyPrefix)}
                      <small>{fmtNullableNumber(row.outerBreakeven1x2, 2, '', currencyPrefix)}</small></td>
                    <td>
                      <button type="button" disabled={!quoted.length}
                        onClick={() => onSendToBuilder(quoted, 'Ratio ' + side + ' 1×2')}>Armar 1×2</button>
                      <button type="button" className="font-mono-num tabular-nums" disabled={butterfly.length !== 3}
                        onClick={() => onSendToBuilder(butterfly, 'Broken-Wing Butterfly ' + side + ' 1×2×1')}>
                        Broken-Wing 1×2×1 · {butterfly.length === 3 ? outer : '—'}
                      </button>
                      <small>{quoted.length ? row.priceSource : 'Sin cotización válida'}</small>
                    </td>
                  </tr>;
                })}</tbody>
              </table>
            </div>}
        </section>;
      })}
    </div>
  </div>;
};
