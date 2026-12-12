import { formatMarketDateTime } from '../../presentation/marketTime';
import React, { useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  ShieldAlert,
  ShieldCheck,
} from 'lucide-react';
import type { Dr1VolatilityContextDto } from '../../data/liveTypes';
import {
  buildDr1VolatilityViewModel,
  type Dr1UiTone,
  type Dr1VolatilityContextViewModel,
} from './dr1VolatilityViewModel';

export interface Dr1VolatilityContextPanelProps {
  readonly snapshot: Dr1VolatilityContextDto | null | undefined;
  readonly defaultExpanded?: boolean;
  readonly viewModelOverride?: Dr1VolatilityContextViewModel;
  readonly compact?: boolean;
}

function toneBadgeClass(tone: Dr1UiTone): string {
  switch (tone) {
    case 'positive':
      return 'border-[#2EDC7E]/40 bg-[#2EDC7E]/15 text-[#2EDC7E]';
    case 'warning':
      return 'border-[#F5B544]/40 bg-[#F5B544]/15 text-[#F5B544]';
    case 'danger':
      return 'border-[#FF5468]/45 bg-[#FF5468]/15 text-[#FF5468]';
    case 'neutral':
      return 'border-[#38BDF8]/35 bg-[#38BDF8]/10 text-[#93C5FD]';
    case 'muted':
      return 'border-[#2B2E3E] bg-[#14141F] text-[#9CA3AF]';
  }
}

export function Dr1VolatilityContextPanel({
  snapshot,
  defaultExpanded = true,
  viewModelOverride,
  compact = false,
}: Dr1VolatilityContextPanelProps): React.ReactElement {
  const [expanded, setExpanded] = useState<boolean>(defaultExpanded);

  const vm = useMemo(
    () => viewModelOverride ?? buildDr1VolatilityViewModel(snapshot),
    [viewModelOverride, snapshot],
  );

  if (!vm.available) {
    return (
      <section
        data-qot-panel="dr1-volatility-context"
        data-qot-dr1-state="unavailable"
        className="rounded-[12px] border border-[#1C1C24] bg-[#111116] px-4 py-2.5 text-[#E5E7EB]"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Activity className="h-3.5 w-3.5 text-[#38BDF8]" />
            <h3 className="text-[12px] font-semibold uppercase tracking-[0.06em] text-[#E5E7EB]">
              {vm.headerSeal}
            </h3>
            <span
              data-qot-dr1-governance={vm.governanceLevel}
              className="rounded-full border border-[#2B2E3E] bg-[#14141F] px-2 py-0.5 font-mono-num text-[10px] text-[#9CA3AF]"
            >
              {vm.contextOnlyTag}
            </span>
            <span className="font-mono-num text-[11px] text-[#7E85A3]">{vm.emptyMessage}</span>
          </div>
          <span className="font-mono-num tabular-nums text-[11px] text-[#6B7280]">—</span>
        </div>
      </section>
    );
  }

  return (
    <section
      data-qot-panel="dr1-volatility-context"
      data-qot-dr1-state="available"
      data-qot-dr1-status={vm.overallStatus ?? undefined}
      data-qot-dr1-universe={vm.universe ?? undefined}
      className="rounded-[12px] border border-[#1C1C24] bg-[#111116] px-4 py-3 text-[#E5E7EB]"
    >
      {/* Cabecera compacta */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <div className="flex items-center gap-1.5">
            <Activity className="h-3.5 w-3.5 text-[#38BDF8]" />
            <h3 className="text-[12px] font-semibold uppercase tracking-[0.06em] text-[#E5E7EB]">
              {vm.headerSeal}
            </h3>
          </div>

          <span
            data-qot-dr1-overall-badge={vm.overallStatus ?? undefined}
            className={`rounded-full border px-2 py-0.5 font-mono-num text-[10px] font-semibold ${toneBadgeClass(vm.overallTone)}`}
          >
            {vm.overallStatus ?? '—'}
          </span>

          <span className="rounded-full border border-[#2E3446] bg-[#14141F] px-2 py-0.5 font-mono-num text-[10px] font-medium text-[#CBD0E4]">
            {vm.universe ?? '—'}
          </span>

          <span
            data-qot-dr1-governance={vm.governanceLevel}
            className="inline-flex items-center gap-1 rounded-full border border-[#2EDC7E]/30 bg-[#0D1F17] px-2 py-0.5 font-mono-num text-[10px] font-medium text-[#86EFAC]"
          >
            <ShieldCheck className="h-3 w-3" />
            {vm.contextOnlyTag}
          </span>

          <span className="rounded-full border border-[#252536] bg-[#0B0B12] px-2 py-0.5 font-mono-num tabular-nums text-[10px] text-[#CBD0E4]">
            IV30 {vm.vrpDual.impliedVolLabel} · RV21 {vm.vrpDual.rvRef21dLabel} · VRP{' '}
            {vm.vrpDual.vrpVolSpreadLabel}
          </span>
        </div>

        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          aria-expanded={expanded}
          className="inline-flex items-center gap-1 rounded-[6px] border border-[#252536] bg-[#14141F] px-2 py-1 font-mono-num text-[10px] text-[#9CA3AF] hover:border-[#3A3A54] hover:text-white cursor-pointer"
        >
          {expanded ? (
            <>
              <span>Colapsar</span>
              <ChevronUp className="h-3 w-3" />
            </>
          ) : (
            <>
              <span>Expandir</span>
              <ChevronDown className="h-3 w-3" />
            </>
          )}
        </button>
      </div>

      {expanded && (
        <div className="mt-3 flex flex-col gap-3">
          {/* Alerta explícita de Guarda OPA / Colapso IV */}
          {vm.ivCollapseBanner.visible && (
            <div
              data-qot-dr1-iv-collapse-banner="true"
              className="flex flex-wrap items-center justify-between gap-2 rounded-[8px] border border-[#FF5468]/45 bg-[#FF5468]/10 px-3 py-2 text-[11px] text-[#FCA5A5]"
            >
              <div className="flex flex-wrap items-center gap-1.5 font-mono-num tabular-nums">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-[#FF5468]" />
                <strong className="text-[#FECACA]">{vm.ivCollapseBanner.title}</strong>
                <span className="text-[10px] text-[#FCA5A5]">
                  · {vm.ivCollapseBanner.detailLabel}
                </span>
              </div>
              {vm.ivCollapseBanner.reasonCodes.length > 0 && (
                <div className="flex flex-wrap gap-1">
                  {vm.ivCollapseBanner.reasonCodes.map((code) => (
                    <span
                      key={code}
                      className="rounded border border-[#FF5468]/40 bg-[#1F0E12] px-1.5 py-0.5 font-mono-num text-[9.5px] font-semibold text-[#FECACA]"
                    >
                      {code}
                    </span>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Banner explícito de degradación honesta BYMA_LITE o ABSTAIN */}
          {vm.degradationBanner.visible && vm.degradationBanner.message !== null && (
            <div
              data-qot-dr1-degradation-banner={vm.degradationBanner.kind ?? undefined}
              className={`flex flex-wrap items-center gap-2 rounded-[8px] border px-3 py-2 font-mono-num text-[11px] ${toneBadgeClass(vm.degradationBanner.tone)}`}
            >
              <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
              <span>{vm.degradationBanner.message}</span>
            </div>
          )}

          {/* Chips de motivos activos */}
          {vm.activeReasonChips.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              {vm.activeReasonChips.map((chip) => (
                <span
                  key={chip.code}
                  title={chip.code}
                  className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 font-mono-num text-[10px] ${toneBadgeClass(chip.tone)}`}
                >
                  {chip.tone === 'danger' ? (
                    <AlertTriangle className="h-3 w-3" />
                  ) : (
                    <ShieldAlert className="h-3 w-3" />
                  )}
                  {chip.label}
                </span>
              ))}
            </div>
          )}

          <div className={compact ? 'grid grid-cols-1 gap-3' : 'grid grid-cols-1 gap-3 xl:grid-cols-[minmax(0,390px)_minmax(0,1fr)]'}>
            {/* BLOQUE 1: VRP Dual (ORATS IV30 vs. RV_only) */}
            <div
              data-qot-dr1-block="vrp-dual"
              data-qot-dr1-vrp-status={vm.vrpDual.status ?? undefined}
              className="rounded-[10px] border border-[#1B1B28] bg-[#0B0B12] p-3"
            >
              <div className="mb-2 flex flex-wrap items-center justify-between gap-1.5 text-[10px] font-mono-num tabular-nums">
                <span className="font-semibold uppercase tracking-[0.05em] text-[#8E95B3]">
                  1. VRP Dual (ORATS IV30 vs. RV_only)
                </span>
                <span
                  className={`rounded-full border px-1.5 py-0.5 text-[9px] font-semibold ${toneBadgeClass(vm.vrpDual.statusTone)}`}
                >
                  {vm.vrpDual.status ?? '—'}
                </span>
              </div>

              <div className="mb-2 flex flex-wrap items-center justify-between gap-2 font-mono-num tabular-nums text-[10px] text-[#7E85A3]">
                <span>Ref.: {vm.vrpDual.rvRefSourceLabel}</span>
                <span>Edad IV: {vm.vrpDual.ivAgeLabel}</span>
              </div>

              <div className={compact ? 'grid grid-cols-2 gap-2 font-mono-num tabular-nums text-[11px]' : 'grid grid-cols-2 gap-2 font-mono-num tabular-nums text-[11px] sm:grid-cols-3'}>
                <div className="rounded-[6px] border border-[#1F1F2E] bg-[#11111A] px-2.5 py-2">
                  <span className="block text-[9px] text-[#6B7280]">IV30 Mercado</span>
                  <strong className="text-[14px] text-[#F3F4F6]">
                    {vm.vrpDual.impliedVolLabel}
                  </strong>
                </div>

                <div className="rounded-[6px] border border-[#1F1F2E] bg-[#11111A] px-2.5 py-2">
                  <span className="block text-[9px] text-[#6B7280]">
                    RV_only HAR-RV 21d (Exp.)
                  </span>
                  <strong className="text-[14px] text-[#F3F4F6]">
                    {vm.vrpDual.rvRef21dLabel}
                  </strong>
                </div>

                <div className="rounded-[6px] border border-[#1F1F2E] bg-[#11111A] px-2.5 py-2">
                  <span className="block text-[9px] text-[#6B7280]">RV Swing 5d</span>
                  <strong className="text-[14px] text-[#CBD0E4]">
                    {vm.vrpDual.rvSwing5dLabel}
                  </strong>
                </div>

                <div className="rounded-[6px] border border-[#1F1F2E] bg-[#11111A] px-2.5 py-2">
                  <span className="block text-[9px] text-[#6B7280]">Spread VRP (pts vol)</span>
                  <strong className="text-[13px] text-[#E5E7EB]">
                    {vm.vrpDual.vrpVolSpreadLabel}
                  </strong>
                </div>

                <div className="rounded-[6px] border border-[#1F1F2E] bg-[#11111A] px-2.5 py-2">
                  <span className="block text-[9px] text-[#6B7280]">Ratio IV/RV</span>
                  <strong className="text-[13px] text-[#E5E7EB]">
                    {vm.vrpDual.vrpRatioLabel}
                  </strong>
                </div>

                <div className="rounded-[6px] border border-[#1F1F2E] bg-[#11111A] px-2.5 py-2">
                  <span className="block text-[9px] text-[#6B7280]">Régimen VRP</span>
                  <span
                    data-qot-dr1-vrp-regime={vm.vrpDual.spreadRegime}
                    title={vm.vrpDual.spreadRegime}
                    className={`mt-0.5 inline-block rounded-full border px-1.5 py-0.5 text-[10px] font-semibold ${toneBadgeClass(vm.vrpDual.regimeTone)}`}
                  >
                    {vm.vrpDual.regimeTag}
                  </span>
                </div>
              </div>

              <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-[6px] border border-[#1E1E2B] bg-[#0F0F18] px-2.5 py-1.5 font-mono-num tabular-nums text-[9.5px] text-[#8E95B3]">
                <span>RV Baseline 20d: {vm.vrpDual.rvBaseline20dLabel}</span>
                <span>Tenor IV: {vm.vrpDual.impliedTenorLabel}</span>
              </div>
            </div>

            {/* BLOQUE 2: Matriz de Conos Causales */}
            <div
              data-qot-dr1-block="causal-cones"
              data-qot-dr1-cones-status={vm.cones.status ?? undefined}
              className="rounded-[10px] border border-[#1B1B28] bg-[#0B0B12] p-3"
            >
              <div className="mb-2 flex flex-wrap items-center justify-between gap-1.5 text-[10px] font-mono-num tabular-nums">
                <span className="font-semibold uppercase tracking-[0.05em] text-[#8E95B3]">
                  2. Conos Causales (2d · 5d · 10d · 15d · 21d · 60d)
                </span>
                <div className="flex items-center gap-1.5">
                  <span className="text-[#7E85A3]">
                    {vm.cones.methodLabel} · {vm.cones.lookbackObsLabel}
                  </span>
                  <span
                    className={`rounded-full border px-1.5 py-0.5 text-[9px] font-semibold ${toneBadgeClass(vm.cones.statusTone)}`}
                  >
                    {vm.cones.status ?? '—'}
                  </span>
                </div>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-left font-mono-num tabular-nums text-[10.5px]">
                  <thead>
                    <tr className="border-b border-[#1E1E2C] text-[9.5px] uppercase tracking-[0.04em] text-[#6B7280]">
                      <th className="py-1.5 pr-2 font-medium">Horizonte</th>
                      <th className="px-2 py-1.5 text-right font-medium">RV Actual</th>
                      <th className="px-2 py-1.5 text-right font-medium">Rango [P10 – P90]</th>
                      <th className="px-2 py-1.5 text-right font-medium">Mediana P50</th>
                      <th className="px-2 py-1.5 text-right font-medium">Percentil</th>
                      <th className="py-1.5 pl-2 text-right font-medium">Régimen</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#171722]">
                    {vm.cones.rows.map((row) => (
                      <tr
                        key={row.horizonBars}
                        data-qot-dr1-cone-horizon={row.horizonBars}
                        data-qot-dr1-cone-regime={row.regime}
                        className="hover:bg-[#12121D]"
                      >
                        <td className="py-1.5 pr-2 font-semibold text-[#E5E7EB]">
                          {row.horizonLabel}
                        </td>
                        <td className="px-2 py-1.5 text-right font-semibold text-[#F3F4F6]">
                          {row.currentVolLabel}
                        </td>
                        <td className="px-2 py-1.5 text-right text-[#CBD0E4]">
                          {row.rangeP10P90Label}
                        </td>
                        <td className="px-2 py-1.5 text-right text-[#CBD0E4]">
                          {row.medianP50Label}
                        </td>
                        <td className="px-2 py-1.5 text-right text-[#CBD0E4]">
                          {row.percentileLabel}
                        </td>
                        <td className="py-1.5 pl-2 text-right">
                          <span
                            title={`${row.status} · ${row.calibrationNote}`}
                            className={`inline-block rounded-full border px-1.5 py-0.5 text-[9px] font-semibold ${toneBadgeClass(row.regimeTone)}`}
                          >
                            {row.regimeLabel}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <div className="mt-2 rounded-[6px] border border-[#1E1E2B] bg-[#0F0F18] px-2.5 py-1.5 font-mono-num text-[9.5px] text-[#8E95B3]">
                {vm.cones.footerNote}
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#181822] pt-2 font-mono-num tabular-nums text-[10px] text-[#6B7280]">
            <span>
              Sello: {vm.governanceLevel} · Sin ejecución automática habilitada
            </span>
            <span>Evaluación: {formatMarketDateTime(snapshot?.asOfUtcSec)}</span>
          </div>
        </div>
      )}
    </section>
  );
}

export default Dr1VolatilityContextPanel;
