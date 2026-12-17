import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { ChevronLeft, ChevronRight, Pin, PinOff } from 'lucide-react';
import type { CreditStructureKind, RankCreditStructuresResult, SpreadExecutionMode } from '../../../../src/core/terminal/structureOptimizer';
import { fmtNum } from '../../data/marketData';
import { compareSpreads, creditRow, debitRow, rankSpreads, toggleSpreadPin,
  type SpreadCellMetric, type SpreadRow, type SpreadSort } from './spreadComparison';
import { SpreadPayoff, curveColors } from './SpreadPayoff';
import './spreads.css';

import { protectionScore, protectionSummary, type ProtectionContext } from '../execution/alpacaExecViewModel';
import {
  evaluateSpreadRowNetEdge,
  type SpreadNetEdgeContext,
} from './netEdgeViewModel';
import type { NetEdgeEvaluationResult } from '../../../../src/core/options/netEdgeEvaluator';

interface Props {
  protection: ProtectionContext;
  netEdgeContext?: SpreadNetEdgeContext | null;
  onScenarioChange?: (row: SpreadRow | null) => void;
  mode: SpreadExecutionMode;
  currency: string;
  spot: number;
  multiplier: number;
  midAtClose: boolean;
  credits: RankCreditStructuresResult;
  debits: ReadonlyMap<string, SpreadCellMetric>;
  initialDebit: SpreadCellMetric | null;
  bestCall: SpreadCellMetric | null;
  bestPut: SpreadCellMetric | null;
  renderExecution: (row: SpreadRow) => ReactNode;
  onPlan: (row: SpreadRow) => void;
  onTrade: (row: SpreadRow) => void;
  renderScenarios: (row: SpreadRow) => ReactNode;
  debitFilters: ReactNode;
  renderMatrix: (select: (key: string) => void, active: SpreadRow | null, filters: ReactNode) => ReactNode;
}

const pageSize = 20;
const numeric = (value: number, suffix = '', digits = 2) =>
  Number.isFinite(value) ? fmtNum(value, digits) + suffix : '—';
const microsToUsdNum = (m: bigint | null | undefined): number =>
  m === null || m === undefined ? Number.NaN : Number(m) / 1_000_000;

export function SpreadWorkspace(props: Props) {
  const { mode, currency, spot, multiplier, midAtClose, credits, debits, initialDebit, bestCall, bestPut, netEdgeContext } = props;
  const credit = mode === 'CREDIT';
  const [kind, setKind] = useState<'ALL' | CreditStructureKind>('ALL');
  const [sort, setSort] = useState<SpreadSort | 'engine' | 'netEv'>(credit ? 'engine' : 'return');
  const [expanded, setExpanded] = useState(false);
  const [page, setPage] = useState(0);
  const [chosen, choose] = useState<string | null>(null);
  const [pins, setPins] = useState<string[]>([]);
  const [matrixOpen, setMatrixOpen] = useState(false);
  const [simOpen, setSimOpen] = useState(false);

  const rows = useMemo(() => credit
    ? credits.allCandidates.map(c => creditRow(c, multiplier))
    : Array.from(debits.values(), c => debitRow(c, multiplier)),
    [credit, credits, debits, multiplier]);
  const scores = useMemo(() => new Map(credits.allCandidates.map((c, i) => {
    const row = rows[i];
    const bonus = credit && row ? protectionScore(row.legs, props.protection).bonus : NaN;
    // compositeScore is in unit fractions. A missing bonus leaves engine order intact.
    return [c.id, Number.isFinite(bonus) ? c.compositeScore + bonus/100 : c.compositeScore];
  })), [credit, credits, rows, props.protection]);
  const netEdgeByRowId = useMemo(() => {
    const map = new Map<string, NetEdgeEvaluationResult>();
    if (!netEdgeContext) return map;
    for (const row of rows) {
      const evaluated = evaluateSpreadRowNetEdge(row, spot, multiplier, netEdgeContext);
      if (evaluated) map.set(row.id, evaluated);
    }
    return map;
  }, [rows, spot, multiplier, netEdgeContext]);
  const ranked = useMemo(() => {
    const subset = kind === 'ALL' ? rows : rows.filter(row => row.kind === kind);
    if (sort === 'netEv') {
      return [...subset].sort((a, b) => {
        const eva = microsToUsdNum(netEdgeByRowId.get(a.id)?.evNetPhysicalMicros);
        const evb = microsToUsdNum(netEdgeByRowId.get(b.id)?.evNetPhysicalMicros);
        const fa = Number.isFinite(eva);
        const fb = Number.isFinite(evb);
        if (fa && !fb) return -1;
        if (!fa && fb) return 1;
        return fa && fb ? evb - eva : 0;
      });
    }
    if (sort !== 'engine') return rankSpreads(subset, sort);
    return subset.filter(row => row.eligibleForAutoRanking).sort((a,b) => {
      const left = scores.get(a.id);
      const right = scores.get(b.id);
      return left !== undefined && right !== undefined && Number.isFinite(left) && Number.isFinite(right) ? right-left : 0;
    });
  }, [rows, sort, kind, scores, netEdgeByRowId]);
  const pages = Math.max(1, Math.ceil(ranked.length / pageSize));
  const current = Math.min(page, pages - 1);
  const best = credit ? ranked[0]?.id
    : initialDebit ? debitRow(initialDebit, multiplier).id : null;
  const selected = rows.find(row => row.id === (chosen ?? best) && (kind === 'ALL' || row.kind === kind));
  const active = selected ?? ranked[0] ?? null;
  const { onScenarioChange } = props;
  useEffect(() => {
    onScenarioChange?.(simOpen ? active : null);
    return () => onScenarioChange?.(null);
  }, [active, simOpen, onScenarioChange]);
  const cell = active && !credit ? debits.get(active.id) : null;
  const lookup = useMemo(() => new Map(credits.allCandidates.map(c => [c.id, c])), [credits]);
  const candidate = active && credit ? lookup.get(active.id) : null;
  const activeNetEdge = active ? (netEdgeByRowId.get(active.id) ?? null) : null;
  const source = candidate?.popSource === 'BL_DENSITY' ? 'Densidad BL'
    : candidate?.popSource === 'LOGNORMAL' ? 'Lognormal' : 'Sin distribución';
  const fixed = pins.filter(id => rows.some(row => row.id === id));
  const compared = compareSpreads(active, rows, fixed);
  const prefix = currency === 'USD' ? 'US$' : '$';
  const cash = (value: number) => Number.isFinite(value) ? prefix + ' ' + fmtNum(value) : '—';
  const pricing = credit || !midAtClose ? 'Cruce de puntas'
    : cell?.usesEodRef ? 'Cierre con último o punta única' : 'Precios medios de cierre';
  const families = [
    ['ALL', 'Todos', credits.allCandidates.length],
    ['BULL_PUT_SPREAD', 'Bull Put', credits.bullPutSpreads.length],
    ['BEAR_CALL_SPREAD', 'Bear Call', credits.bearCallSpreads.length],
    ['IRON_CONDOR', 'Iron Condor', credits.ironCondors.length],
  ] as const;
  const highlights = credit
    ? [credits.bestBullPut, credits.bestBearCall, credits.bestIronCondor].flatMap(c => c ? [creditRow(c, multiplier)] : [])
    : [bestCall, bestPut].flatMap(c => c ? [debitRow(c, multiplier)] : []);

  return <>
    <dl className="sp-summary sp-panel" data-testid="spread-summary" aria-live="polite">
      <div><dt>{credit ? 'Crédito' : 'Costo'} por lote</dt>
        <dd>{active ? cash(active.premium * multiplier) : '—'}<small>{active ? cash(active.premium) : '—'} por acción</small></dd></div>
      <div><dt>Riesgo máximo</dt>
        <dd className="sp-loss">{active ? cash(active.risk) : '—'}<small>{currency} por lote</small></dd></div>
      <div><dt>Beneficio máximo</dt>
        <dd className="sp-gain">{active ? cash(active.gain) : '—'}<small>{active ? numeric(active.rewardRisk, '×') : '—'} sobre riesgo</small></dd></div>
      <div><dt>{credit && active && active.breakevens.length > 1 ? 'Equilibrios' : 'Equilibrio'}</dt>
        <dd>{active?.breakevens.length ? active.breakevens.map(v => fmtNum(v)).join(' · ') : '—'}
          <small>{cell ? numeric(cell.beDistPct, '%') + ' del spot' : 'Precio del activo · ' + currency}</small></dd></div>
      <div><dt>{credit ? 'Prob. de ganancia' : cell?.side === 'PUT' ? 'Prob. bajo equilibrio' : 'Prob. sobre equilibrio'}</dt>
        <dd>{active ? numeric(active.probPct, '%', 1) : '—'}
          <small>{credit ? source : cell && Number.isFinite(cell.probBePct) ? 'Lognormal · IV ATM' : 'Requiere IV, tasa y plazo'}</small></dd></div>
      {netEdgeContext && <div><dt>EV Neto Físico (v2-2)</dt>
        <dd className={microsToUsdNum(activeNetEdge?.evNetPhysicalMicros) > 0 ? 'sp-gain' : microsToUsdNum(activeNetEdge?.evNetPhysicalMicros) < 0 ? 'sp-loss' : ''}>
          {activeNetEdge?.evNetPhysicalMicros != null ? cash(microsToUsdNum(activeNetEdge.evNetPhysicalMicros)) : '—'}
          <small>
            PoP_P {activeNetEdge?.popPhysicalP != null ? numeric(activeNetEdge.popPhysicalP * 100, '%', 1) : '—'}
            {' · Δ(P−Q) '}
            {activeNetEdge?.edgePopDiff != null ? numeric(activeNetEdge.edgePopDiff * 100, ' pp', 1) : '—'}
            {' · Fees I/V '}
            {activeNetEdge?.roundTripFeesMicros != null ? cash(microsToUsdNum(activeNetEdge.roundTripFeesMicros)) : '—'}
          </small>
        </dd></div>}
    </dl>
    <div className="sp-grid">
      <section className="sp-panel sp-payoff">
        <header className="sp-row">
          <div><h3>{active?.label ?? 'Resultado al vencimiento'}</h3><p>Al vencimiento · {currency} por lote de {fmtNum(multiplier, 0)} · {pricing}</p></div>
          {active && <button type="button" className="sp-primary" data-testid={credit ? 'planning-import-credit' : 'planning-import-debit'}
            onClick={() => props.onPlan(active)}>Abrir en Planificación</button>}
          {active && props.renderExecution(active)}
        </header>
        {active ? <>
          <p className="font-mono-num tabular-nums text-xs">{protectionSummary(protectionScore(active.legs, props.protection), credit)}</p>
          <SpreadPayoff rows={compared} spot={spot} />
          <div className="sp-compare" data-testid="spread-compare">
            {compared.map((row, i) => <div key={row.id} style={{ borderColor: curveColors[i] }}>
              <button type="button" onClick={() => { setKind('ALL'); choose(row.id); }}
                aria-pressed={row.id === active.id} title="Ver esta estructura">
                <strong>{row.label}</strong>
                {midAtClose && !credit && debits.get(row.id)?.usesEodRef && <span>Cierre con último o punta única</span>}
                <span>Riesgo {cash(row.risk)} · Beneficio {cash(row.gain)} · {numeric(row.probPct, '%', 1)}</span>
              </button>
              {fixed.includes(row.id) && <button type="button" aria-label={'Desfijar ' + row.label}
                onClick={() => setPins(toggleSpreadPin(fixed, row.id))}><PinOff size={14} /></button>}
            </div>)}
          </div>
          <footer className="sp-row">
            <div>
              <b data-liquidity={cell?.liquiditySemaphore ?? candidate?.liquiditySemaphore}>Bid/ask {numeric(active.bidAskPct, '%', 1)}</b>
              {cell && <span> · Ventaja {numeric(cell.edgePct, ' pp', 1)}</span>}
              {candidate && <span> · EV {cash(active.ev)} por lote</span>}
              {!active.eligibleForAutoRanking && <p>Selección manual fuera del ranking.</p>}
            </div>
            <button type="button" className="sp-action" disabled={!Number.isFinite(active.premium * multiplier)}
              onClick={() => props.onTrade(active)}>Operar</button>
          </footer>
        </> : <p className="sp-empty">{credit ? 'Sin estructuras líquidas para este filtro.' : 'Sin pares elegibles. Revisá las bases y las primas en la matriz.'}</p>}
      </section>
      <section className="sp-panel sp-ranking">
        <header className="sp-row">
          <h3>Ranking <span>{ranked.length}</span></h3>
          <button type="button" className="sp-columns" aria-pressed={expanded}
            onClick={() => setExpanded(!expanded)}>{expanded ? 'Menos columnas' : 'Más columnas'}</button>
          <label>Ordenar por <select aria-label="Ordenar por" data-testid="spread-sort" value={sort}
            onChange={e => { setSort(e.target.value as typeof sort); setPage(0); }}>
            {credit && <option value="engine">Puntaje del modelo</option>}
            {netEdgeContext && <option value="netEv">EV Neto v2-2</option>}
            <option value="liquidity">Liquidez</option>
            <option value="risk">Menor riesgo</option>
            <option value="return">Retorno / riesgo</option>
            <option value="probability">Probabilidad</option>
            <option value="ev" disabled={!credit}>Valor esperado{credit ? '' : ' · solo crédito'}</option>
          </select></label>
        </header>
        <div className="sp-filters" onClick={() => setPage(0)}>
          {credit ? families.map(([key, label, count]) => <button key={key} type="button"
            aria-pressed={kind === key} onClick={() => { setKind(key); choose(null); }}>{label} ({count})</button>) : props.debitFilters}
        </div>
        <div className="sp-table" key={current + sort + kind + expanded} tabIndex={0} role="region" aria-label="Estructuras por lote">
          <table>
            <thead><tr>
              <th aria-label="Comparar"><Pin size={13} /></th><th>Estructura</th>
              <th title="Diferencial bid/ask como porcentaje del precio medio">Bid/ask</th>
              <th title={'Pérdida máxima en ' + currency + ' por lote'}>Riesgo</th>
              <th title="Beneficio máximo dividido por el riesgo">Retorno</th>
              <th title={credit ? 'Probabilidad de ganancia' : 'Probabilidad de superar el equilibrio'}>Prob.</th>
              <th title={credit ? 'Valor esperado por lote' : 'Ventaja sobre el costo relativo al ancho'}>{credit ? 'EV' : 'Ventaja'}</th>
              {expanded && <>
                <th>{credit ? 'Crédito' : 'Débito'} / acción</th><th>Beneficio / lote</th>
                <th>Equilibrio</th><th>Riesgo / acción</th>
                {netEdgeContext && <><th>PoP_P</th><th>PoP_Q</th><th>Δ(P−Q)</th><th>Fees I/V</th><th>EV Neto</th><th>Lotes</th></>}
                {credit ? <><th>Créd. / ancho</th><th>EV / acción</th><th>|θ/ν|</th><th>Fuente POP</th></>
                  : <><th>Amplitud</th><th>Distancia</th><th>Precio de entrada</th></>}
              </>}
            </tr></thead>
            <tbody>
              {ranked.slice(current * pageSize, (current + 1) * pageSize).map(row => {
                const quote = credit ? lookup.get(row.id) : null;
                const debit = credit ? null : debits.get(row.id);
                const pinned = fixed.includes(row.id);
                const index = compared.findIndex(item => item.id === row.id);
                const metrics = [
                  ['liquidity', row.bidAskPct, '%', 1], ['risk', row.risk, '', 2], ['return', row.rewardRisk, '×', 2],
                  ['probability', row.probPct, '%', 1],
                  credit ? ['ev', row.ev, '', 2] as const : ['edge', debit?.edgePct ?? Number.NaN, ' pp', 1] as const,
                ] as const;
                return <tr key={row.id} data-testid="spread-row" data-id={row.id} data-active={active?.id === row.id}
                  onClick={() => choose(row.id)} style={{ borderColor: curveColors[index] ?? 'transparent' }}>
                  <td><button type="button" aria-pressed={pinned} aria-label={(pinned ? 'Quitar ' : 'Fijar ') + row.label}
                    disabled={!pinned && fixed.length >= 2}
                    onClick={e => { e.stopPropagation(); setPins(toggleSpreadPin(fixed, row.id)); }}>
                    <Pin size={14} fill={pinned ? 'currentColor' : 'none'} /></button></td>
                  <td><button type="button" aria-pressed={active?.id === row.id} aria-label={'Seleccionar ' + row.label}>
                    {row.label}</button></td>
                  {metrics.map(([key, value, suffix, digits]) => <td key={key} data-metric={key}
                    data-value={Number.isFinite(value) ? value : ''} data-order={key === sort}>
                    {numeric(value, suffix, digits)}
                  </td>)}
                  {expanded && <>
                    <td>{cash(row.premium)}</td><td>{cash(row.gain)}</td>
                    <td>{row.breakevens.map(v => fmtNum(v)).join(' · ')}</td><td>{cash(row.risk / multiplier)}</td>
                    {netEdgeContext && (() => {
                      const ne = netEdgeByRowId.get(row.id);
                      return <>
                        <td>{ne?.popPhysicalP != null ? numeric(ne.popPhysicalP * 100, '%', 1) : '—'}</td>
                        <td>{ne?.popRiskNeutralQ != null ? numeric(ne.popRiskNeutralQ * 100, '%', 1) : '—'}</td>
                        <td>{ne?.edgePopDiff != null ? numeric(ne.edgePopDiff * 100, ' pp', 1) : '—'}</td>
                        <td>{ne?.roundTripFeesMicros != null ? cash(microsToUsdNum(ne.roundTripFeesMicros)) : '—'}</td>
                        <td>{ne?.evNetPhysicalMicros != null ? cash(microsToUsdNum(ne.evNetPhysicalMicros)) : '—'}</td>
                        <td>{ne?.recommendedMinLotsForFeeEfficiency != null ? (ne.recommendedMinLotsForFeeEfficiency === 0 ? 'Exc. 15%' : ne.recommendedMinLotsForFeeEfficiency + ' lot') : '—'}</td>
                      </>;
                    })()}
                    {quote && <><td>{numeric(quote.creditPctOfWidth, '%')}</td><td>{cash(quote.expectedValuePerShare)}</td>
                      <td>{numeric(quote.absThetaToVegaRatio, '×')}</td>
                      <td>{quote.popSource === 'BL_DENSITY' ? 'BL' : quote.popSource === 'LOGNORMAL' ? 'Lognormal' : '—'}</td></>}
                    {debit && <><td>{cash(debit.widthArs)}</td><td>{numeric(debit.beDistPct, '%')}</td>
                      <td>{!midAtClose ? 'Cruce de puntas' : debit.usesEodRef ? 'Último o punta única' : 'Medio de cierre'}</td></>}
                  </>}
                </tr>;
              })}
            </tbody>
          </table>
          {!ranked.length && <p className="sp-empty">{credit ? 'Se requiere crédito ≥ 0,10, bid positivo y bid/ask ≤ 35% del medio.' : 'No hay pares para el filtro elegido.'}</p>}
        </div>
        <footer className="sp-row">
          <div><p>{fixed.length}/2 fijas · Elegí otra fila para comparar</p>
            {credit && <p>{credits.liquidContractsCount} contratos líquidos · {credits.skippedContractsCount} filtrados</p>}</div>
          {pages > 1 && <div className="sp-pages">
            <button type="button" aria-label="Página anterior" disabled={!current} onClick={() => setPage(current - 1)}><ChevronLeft size={15}/></button>
            {current + 1} / {pages}
            <button type="button" aria-label="Página siguiente" disabled={current + 1 === pages} onClick={() => setPage(current + 1)}><ChevronRight size={15}/></button>
          </div>}
        </footer>
      </section>
    </div>
    {active && <details className="sp-panel sp-detail">
      <summary>Patas, liquidez y valoración <span>{active.label}</span></summary>
      <dl className="sp-metrics">
        {active.legs.map(leg => <div key={leg.contractType + leg.strike}>
          <dt>{leg.quantity > 0 ? 'Compra' : 'Venta'} · {Math.abs(leg.quantity)} {leg.contractType} {fmtNum(leg.strike)}</dt>
          <dd>{cash(leg.price)}</dd>
        </div>)}
        <div><dt>Beneficio por acción</dt><dd>{cash(active.gain / multiplier)}</dd></div>
        <div><dt>Riesgo por acción</dt><dd>{cash(active.risk / multiplier)}</dd></div>
        {cell && <>
          <div><dt>Amplitud · {cell.widthBases} bases</dt><dd>{cash(cell.widthArs)}</dd></div>
          <div><dt>Ventaja implícita</dt><dd>{numeric(cell.edgePct, ' pp')}</dd></div>
        </>}
        {candidate && <>
          <div><dt>Crédito / ancho</dt><dd>{numeric(candidate.creditPctOfWidth, '%')}</dd></div>
          <div><dt>EV por acción</dt><dd>{cash(candidate.expectedValuePerShare)}</dd></div>
          <div><dt>Peor bid/ask de las patas</dt><dd>{numeric(candidate.maxLegBidAskPctOfMid, '%')}</dd></div>
          <div><dt>Delta neta</dt><dd>{numeric(candidate.netDelta, '', 4)}</dd></div>
          <div><dt>Gamma neta</dt><dd>{numeric(candidate.netGamma, '', 6)}</dd></div>
          <div><dt>Theta diaria</dt><dd>{numeric(candidate.netThetaDaily, '', 4)}</dd></div>
          <div><dt>Vega por 1%</dt><dd>{numeric(candidate.netVegaPer1Pct, '', 4)}</dd></div>
          <div><dt>|Theta / Vega|</dt><dd>{numeric(candidate.absThetaToVegaRatio, '×', 3)}</dd></div>
        </>}
      </dl>
      <p className="spread-note">Importes brutos sin comisiones. {credit
        ? 'La probabilidad y el valor esperado se estiman con la densidad disponible.'
        : 'La ventaja es la probabilidad de terminar con ganancia menos el débito como porcentaje del ancho. El modelo de débito no calcula valor esperado.'}</p>
      {activeNetEdge && (
        <div className="mt-2 flex flex-wrap items-center gap-2 rounded border border-[#232733] bg-[#0B0E14] px-2.5 py-2 text-[11px] font-mono-num">
          <span>
            v2-2 ({activeNetEdge.horizonMatch}): PoP_P {activeNetEdge.popPhysicalP != null ? numeric(activeNetEdge.popPhysicalP * 100, '%', 1) : '—'}
            {' · '}PoP_Q {activeNetEdge.popRiskNeutralQ != null ? numeric(activeNetEdge.popRiskNeutralQ * 100, '%', 1) : '—'}
            {' · '}Δ(P−Q) {activeNetEdge.edgePopDiff != null ? numeric(activeNetEdge.edgePopDiff * 100, ' pp', 1) : '—'}
          </span>
          <span>
            IBKR I/V: {activeNetEdge.roundTripFeesMicros != null ? cash(microsToUsdNum(activeNetEdge.roundTripFeesMicros)) : '—'}
            {' · '}Slippage COB: {activeNetEdge.expectedSlippageMicros != null ? cash(microsToUsdNum(activeNetEdge.expectedSlippageMicros)) : '—'}
            {' · '}EV Neto: <strong>{activeNetEdge.evNetPhysicalMicros != null ? cash(microsToUsdNum(activeNetEdge.evNetPhysicalMicros)) : '—'}</strong>
          </span>
          {activeNetEdge.feeEfficiencyWarning && (
            <span className="rounded border border-amber-500/50 bg-amber-950/35 px-1.5 py-0.5 text-amber-300 font-semibold">
              1 lote: {numeric(activeNetEdge.feeDragPctOfCredit, '%', 1)} fees s/crédito ·{' '}
              {activeNetEdge.recommendedMinLotsForFeeEfficiency === 2
                ? `2 lotes sugeridos (${numeric(activeNetEdge.feeDragPctOfCredit2Lots, '%', 1)})`
                : 'Presupuesto USD 10k limita a 1 lote'}
            </span>
          )}
        </div>
      )}
    </details>}
    {highlights.length > 0 && <details className="sp-panel sp-detail">
      <summary>Mejores por estrategia <span>{credit ? 'Puntaje del modelo' : 'Beneficio / riesgo'}</span></summary>
      <div className="sp-best">
        {highlights.map(row => {
          const c = credit ? lookup.get(row.id) : null;
          const d = debits.get(row.id);
          return <button key={row.id} type="button" onClick={() => { setKind('ALL'); choose(row.id); }}>
            <strong>{row.label} · {numeric(row.rewardRisk, '×')}</strong>
            <span>{credit ? 'Crédito' : 'Débito'} {cash(row.premium)} · Bid/ask {numeric(row.bidAskPct, '%')}</span>
            <span>Equilibrio {row.breakevens.map(n => fmtNum(n)).join(' · ')} · Prob. {numeric(row.probPct, '%', 1)}</span>
            {d && <span>Distancia {numeric(d.beDistPct, '%')} · Ventaja {numeric(d.edgePct, ' pp')}</span>}
            {c && <>
              <span>{numeric(c.creditPctOfWidth, '%')} del ancho · EV {cash(c.expectedValuePerShare)} por acción</span>
              <span>Riesgo {cash(c.maxLossPerShare)} por acción · |θ/ν| {numeric(c.absThetaToVegaRatio, '×')}</span>
              <span>POP {c.popSource === 'BL_DENSITY' ? 'BL' : c.popSource === 'LOGNORMAL' ? 'lognormal' : '—'} · θ diaria {numeric(c.netThetaDaily, '', 4)} · ν {numeric(c.netVegaPer1Pct, '', 4)}</span>
            </>}
          </button>;
        })}
      </div>
    </details>}
    {!credit && <details className="sp-panel sp-detail" data-testid="spread-matrix" onToggle={e => setMatrixOpen(e.currentTarget.open)}>
      <summary>Matriz de débito <span>Pares y escalera</span></summary>
      {matrixOpen && props.renderMatrix(choose, active, props.debitFilters)}
    </details>}
    <details className="sp-panel sp-detail" data-testid="spread-scenarios" onToggle={e => setSimOpen(e.currentTarget.open)}>
      <summary>Escenarios y griegas <span>Curvas y matriz de sensibilidad</span></summary>
      {simOpen && (active ? <>
        <p className="spread-note">La simulación usa la IV de cada pata y, si falta, la IV ATM disponible como estimación.</p>
        {props.renderScenarios(active)}
      </> : <p className="spread-note">Elegí una estructura para simular.</p>)}
    </details>
  </>;
}
