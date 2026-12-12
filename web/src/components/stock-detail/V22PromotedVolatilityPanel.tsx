import { formatMarketDateTime } from '../../presentation/marketTime';
import React from 'react';
import type { V22PromotedBundleDto } from '../../data/liveTypes';
import { buildV22PromotedViewModel, V22_VRP_TONE_COLOR } from './v22PromotedViewModel';

interface V22PromotedVolatilityPanelProps {
  readonly snapshot: V22PromotedBundleDto | null | undefined;
  readonly compact?: boolean;
  readonly horizonControl?: React.ReactNode;
}

const BADGE = 'rounded-full border border-[#2B2E3E] bg-[#14141F] px-2 py-0.5 font-mono-num text-[10px]';

export function V22PromotedVolatilityPanel({
  snapshot,
  compact = false,
  horizonControl,
}: V22PromotedVolatilityPanelProps): React.ReactElement {
  const vm = buildV22PromotedViewModel(snapshot);
  return (
    <section
      data-qot-panel="v22-promoted-volatility"
      data-qot-v22-status={vm.status}
      data-qot-v22-regime={vm.regime}
      data-qot-v22-governance={vm.governanceStage}
      className={'rounded-[10px] border border-[#222940] bg-[#151928] text-[#E5E7EB] ' + (compact ? 'p-2.5' : 'p-4')}
    >
      <details open>
        <summary className="cursor-pointer rounded-sm text-[12px] font-semibold focus-visible:outline focus-visible:outline-[#38BDF8]">
          Volatilidad Promovida v2-2
        </summary>
        {horizonControl && <div className="mt-2">{horizonControl}</div>}
        <div className="mt-2 flex flex-wrap gap-1">
          <span className={BADGE + ' text-[#9CA3AF]'}>{vm.governanceStage}</span>
          <span className={BADGE} style={{ color: V22_VRP_TONE_COLOR[vm.status === 'VALID' ? 'positive' : 'muted'] }}>{vm.status}</span>
          <span className={BADGE} style={{ color: V22_VRP_TONE_COLOR[vm.regimeTone] }}>VRP v2 · {vm.regime}</span>
        </div>
        {vm.stalenessFlag && (
          <p role="status" className="mt-2 text-[11px] text-[#F5B544]">Alerta de vigencia del modelo o de sus datos.</p>
        )}
        {vm.reasonLabel && <p className="mt-2 text-[11px] text-[#9CA3AF]">{vm.reasonLabel}</p>}
        <div className="mt-2 grid grid-cols-2 gap-2">
          {[vm.h2, vm.h5].map(h => (
            <div key={h.horizon} className="min-w-0 rounded-md border border-[#222940] bg-[#10131E] p-2">
              <h3 className="mb-1 text-[11px] font-semibold text-[#93C5FD]">H = {h.horizon}D</h3>
              <dl className="space-y-1 text-[11px]">
                {[
                  ['Vol. anualizada', h.annualizedVol],
                  ['Sigma H', h.horizonSigma],
                  ['Banda GAUSS 90 %', h.gaussBand],
                  ['BGK_ZERO EOD P(touch +1σ)', h.bgkTouch],
                ].map(([label, value]) => (
                  <div key={label}>
                    <dt className="text-[#94A3B8]">{label}</dt>
                    <dd className="break-words font-mono-num tabular-nums">{value}</dd>
                  </div>
                ))}
              </dl>
            </div>
          ))}
        </div>
        <details className="mt-2 border-t border-[#222940] pt-2">
          <summary className="cursor-pointer rounded-sm text-[11px] font-medium text-[#93C5FD] focus-visible:outline focus-visible:outline-[#38BDF8]">
            Cuantiles GAUSS y metadatos
          </summary>
          {[vm.h2, vm.h5].map(h => (
            <div key={h.horizon} className="mt-2">
              <table className="w-full text-[11px]">
                <caption className="pb-1 text-left font-medium text-[#93C5FD]">GAUSS {h.horizon}D</caption>
                <thead className="text-[#94A3B8]">
                  <tr>
                    <th scope="col" className="text-left">Cuantil</th>
                    <th scope="col" className="text-right">Retorno log</th>
                    <th scope="col" className="text-right">Precio</th>
                  </tr>
                </thead>
                <tbody className="font-mono-num tabular-nums">
                  {h.gaussQuantiles.map(q => (
                    <tr key={q.label} className="border-t border-[#222940]">
                      <th scope="row" className="py-0.5 text-left font-normal">{q.label}</th>
                      <td className="text-right">{q.logReturn}</td>
                      <td className="text-right">{q.price}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <dl className="mt-1 space-y-0.5 text-[10px]">
                {[
                  ['Modelo', h.modelVersion],
                  ['Política PIT', h.pitLagPolicy],
                  ['Calidad de muestra', h.sampleQualityBadge],
                  ['Evaluación', formatMarketDateTime(Number(h.asOfUtc))],
                ].map(([label, value]) => (
                  <div key={label} className="flex flex-wrap justify-between gap-x-2">
                    <dt className="text-[#94A3B8]">{label}</dt>
                    <dd className="min-w-0 break-all font-mono-num">{value}</dd>
                  </div>
                ))}
              </dl>
            </div>
          ))}
        </details>
      </details>
    </section>
  );
}

export default V22PromotedVolatilityPanel;
