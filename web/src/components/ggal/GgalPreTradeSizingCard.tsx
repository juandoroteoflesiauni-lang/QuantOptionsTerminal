import { formatMarketDateTime } from '../../presentation/marketTime';
import React, { useMemo } from 'react';
import { Layers, ShieldAlert, ShieldCheck } from 'lucide-react';
import type { GgalPreTradeSizingOverlayDto } from '../../api/ggalSpecialistClient';
import {
  buildGgalPreTradeSizingViewModel,
  type GgalPreTradeSizingTone,
  type GgalPreTradeSizingViewModel,
} from './ggalPreTradeSizingViewModel';

export interface GgalPreTradeSizingCardProps {
  readonly overlay: GgalPreTradeSizingOverlayDto | null | undefined;
  readonly sourceContextLabel?: string;
  readonly viewModelOverride?: GgalPreTradeSizingViewModel;
}

function toneBadgeClass(tone: GgalPreTradeSizingTone): string {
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

function toneValueClass(tone: GgalPreTradeSizingTone): string {
  switch (tone) {
    case 'positive':
      return 'text-[#2EDC7E]';
    case 'warning':
      return 'text-[#F5B544]';
    case 'danger':
      return 'text-[#FF5468]';
    case 'neutral':
      return 'text-[#93C5FD]';
    case 'muted':
      return 'text-[#9CA3AF]';
  }
}

export const GgalPreTradeSizingCard: React.FC<GgalPreTradeSizingCardProps> = ({
  overlay,
  sourceContextLabel,
  viewModelOverride,
}) => {
  const vm = useMemo(
    () => viewModelOverride ?? buildGgalPreTradeSizingViewModel(overlay),
    [viewModelOverride, overlay],
  );

  if (!vm.available) {
    return (
      <section
        data-qot-panel="ggal-pretrade-sizing"
        data-qot-sizing-state="unavailable"
        data-qot-sizing-status={vm.sizingStatus}
        className="rounded-[12px] border border-[#1E1E2B] bg-[#11111A] px-4 py-3 text-[#E5E7EB]"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Layers className="h-3.5 w-3.5 text-[#8B7CF6]" />
            <h3 className="text-[12px] font-semibold uppercase tracking-[0.06em] text-[#E5E7EB]">
              Overlay Pre-Trade de Sizing &amp; Estrés de Margen
            </h3>
            <span
              data-qot-sizing-governance="LEVEL_1_PRE_TRADE"
              className="inline-flex items-center gap-1 rounded-full border border-[#2EDC7E]/30 bg-[#0D1F17] px-2 py-0.5 font-mono-num tabular-nums text-[10px] font-medium text-[#86EFAC]"
            >
              <ShieldCheck className="h-3 w-3" />
              {vm.governanceBadge}
            </span>
            <span
              className={`rounded-full border px-2 py-0.5 font-mono-num tabular-nums text-[10px] font-semibold ${toneBadgeClass(vm.statusTone)}`}
            >
              {vm.statusLabel}
            </span>
            <span className="font-mono-num tabular-nums text-[11px] text-[#7E85A3]">
              {vm.emptyMessage}
            </span>
          </div>
          <span className="font-mono-num tabular-nums text-[11px] text-[#6B7280]">
            {vm.lotsSummaryLabel}
          </span>
        </div>
        {vm.reasonChips.length > 0 && (
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            {vm.reasonChips.map((chip) => (
              <span
                key={chip.code}
                data-qot-sizing-reason={chip.code}
                className={`rounded-full border px-2 py-0.5 font-mono-num tabular-nums text-[9.5px] font-medium ${toneBadgeClass(chip.tone)}`}
              >
                {chip.code} · {chip.label}
              </span>
            ))}
          </div>
        )}
      </section>
    );
  }

  return (
    <section
      data-qot-panel="ggal-pretrade-sizing"
      data-qot-sizing-state="available"
      data-qot-sizing-status={vm.sizingStatus}
      className="rounded-[12px] border border-[#1E1E2B] bg-[#11111A] px-4 py-3 text-[#E5E7EB] space-y-2.5"
    >
      {/* Cabecera: Estado, Sello Nivel 1, Contrato y Resumen de Lotes */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <div className="flex items-center gap-1.5">
            {vm.blocked ? (
              <ShieldAlert className="h-3.5 w-3.5 text-[#FF5468]" />
            ) : (
              <Layers className="h-3.5 w-3.5 text-[#8B7CF6]" />
            )}
            <h3 className="text-[12px] font-semibold uppercase tracking-[0.06em] text-[#E5E7EB]">
              Overlay Pre-Trade de Sizing &amp; Estrés de Margen
            </h3>
          </div>

          <span
            className={`rounded-full border px-2 py-0.5 font-mono-num tabular-nums text-[10px] font-semibold ${toneBadgeClass(vm.statusTone)}`}
          >
            {vm.statusLabel}
          </span>

          <span
            data-qot-sizing-governance="LEVEL_1_PRE_TRADE"
            className="inline-flex items-center gap-1 rounded-full border border-[#2EDC7E]/30 bg-[#0D1F17] px-2 py-0.5 font-mono-num tabular-nums text-[10px] font-medium text-[#86EFAC]"
          >
            <ShieldCheck className="h-3 w-3" />
            {vm.governanceBadge}
          </span>

          {sourceContextLabel !== undefined && sourceContextLabel.length > 0 && (
            <span className="rounded-full border border-[#252536] bg-[#0B0B12] px-2 py-0.5 font-mono-num tabular-nums text-[10px] text-[#CBD0E4]">
              {sourceContextLabel}
            </span>
          )}

          <span className="rounded-full border border-[#252536] bg-[#14141F] px-2 py-0.5 font-mono-num tabular-nums text-[10px] text-[#D1D5DB]">
            <span className={vm.side === 'BUY' ? 'text-[#2EDC7E]' : 'text-[#FF5468]'}>
              {vm.sideLabel}
            </span>{' '}
            · {vm.contractSymbolLabel} · {vm.multiplierLabel}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2 font-mono-num tabular-nums text-[11px]">
          <span className="rounded-[6px] border border-[#252536] bg-[#161622] px-2.5 py-1 font-semibold text-[#FFFFFF]">
            Lotes: <span className={toneValueClass(vm.statusTone)}>{vm.lotsSummaryLabel}</span>
            <span className="ml-1.5 text-[10px] text-[#9CA3AF]">
              (recorte {vm.lotReductionPctLabel})
            </span>
          </span>
          <span className="text-[10px] text-[#7E85A3]">{formatMarketDateTime(overlay?.asOfUtcSec)}</span>
        </div>
      </div>

      {/* Fila 1: Desglose de Haircuts (Liquidez L2, CCL LOO, DR-7, Combinado y Tope L2) */}
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-5 font-mono-num tabular-nums text-[10.5px]">
        <div className="rounded-[8px] border border-[#1E1E2B] bg-[#14141F] px-2.5 py-1.5">
          <span className="block text-[9.5px] uppercase text-[#7E85A3]">Haircut Liquidez L2</span>
          <strong className={toneValueClass(vm.haircuts.liquidityTone)}>
            {vm.haircuts.liquidityFactorLabel}
          </strong>
          <span className="block text-[9.5px] text-[#6B7280]">
            Slip. vis.: {vm.marginAndFriction.visibleOptionSlippageBpsLabel}
          </span>
        </div>

        <div className="rounded-[8px] border border-[#1E1E2B] bg-[#14141F] px-2.5 py-1.5">
          <span className="block text-[9.5px] uppercase text-[#7E85A3]">Haircut CCL LOO</span>
          <strong className={toneValueClass(vm.haircuts.cclTone)}>
            {vm.haircuts.cclFactorLabel}
          </strong>
          <span className="block text-[9.5px] text-[#6B7280]">
            Banda ±3σ: {vm.marginAndFriction.cclDispersionBufferPctLabel}
          </span>
        </div>

        <div className="rounded-[8px] border border-[#1E1E2B] bg-[#14141F] px-2.5 py-1.5">
          <span className="block text-[9.5px] uppercase text-[#7E85A3]">Haircut DR-7</span>
          <strong className={toneValueClass(vm.haircuts.dr7Tone)}>
            {vm.haircuts.dr7FactorLabel}
          </strong>
          <span className="block truncate text-[9.5px] text-[#6B7280]" title={vm.dr7DiagnosticsLabel}>
            {vm.dr7DiagnosticsLabel}
          </span>
        </div>

        <div className="rounded-[8px] border border-[#1E1E2B] bg-[#14141F] px-2.5 py-1.5">
          <span className="block text-[9.5px] uppercase text-[#7E85A3]">Haircut Combinado</span>
          <strong className={toneValueClass(vm.haircuts.combinedTone)}>
            {vm.haircuts.combinedFactorLabel}
          </strong>
          <span className="block text-[9.5px] text-[#6B7280]">
            Lotes pre-tope: {vm.haircuts.rawHaircutLotsLabel}
          </span>
        </div>

        <div className="rounded-[8px] border border-[#1E1E2B] bg-[#14141F] px-2.5 py-1.5">
          <span className="block text-[9.5px] uppercase text-[#7E85A3]">Techo Profundidad L2</span>
          <strong className="text-[#F3F4F6]">{vm.haircuts.depthCappedLotsLabel}</strong>
          <span className="block text-[9.5px] text-[#6B7280]">
            Participación: {vm.haircuts.depthParticipationPctLabel}
          </span>
        </div>
      </div>

      {/* Fila 2: Margen Motor 6, Buffer Estrés CCL ±3σ MAD y Costo WTB Estimado en ARS */}
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-5 font-mono-num tabular-nums text-[10.5px]">
        <div className="rounded-[8px] border border-[#1E1E2B] bg-[#0E0E16] px-2.5 py-1.5">
          <span className="block text-[9.5px] uppercase text-[#7E85A3]">Margen Base</span>
          <strong className="text-[#E5E7EB]">{vm.marginAndFriction.baseMarginArsLabel}</strong>
          <span className="block text-[9.5px] text-[#6B7280]">
            Por lote: {vm.marginAndFriction.marginPerLotArsLabel}
          </span>
        </div>

        <div className="rounded-[8px] border border-[#1E1E2B] bg-[#0E0E16] px-2.5 py-1.5">
          <span className="block text-[9.5px] uppercase text-[#7E85A3]">Margen Ajustado</span>
          <strong className="text-[#FFFFFF]">{vm.marginAndFriction.adjustedMarginArsLabel}</strong>
          <span className="block text-[9.5px] text-[#6B7280]">
            Sobre {vm.adjustedLotsLabel}
          </span>
        </div>

        <div className="rounded-[8px] border border-[#1E1E2B] bg-[#0E0E16] px-2.5 py-1.5">
          <span className="block text-[9.5px] uppercase text-[#7E85A3]">
            Buffer Estrés CCL ±3σ MAD
          </span>
          <strong className="text-[#F5B544]">
            {vm.marginAndFriction.marginCclStressBufferArsLabel}
          </strong>
          <span className="block text-[9.5px] text-[#6B7280]">
            3σ/Mediana: {vm.marginAndFriction.cclDispersionBufferPctLabel}
          </span>
        </div>

        <div className="rounded-[8px] border border-[#1E1E2B] bg-[#0E0E16] px-2.5 py-1.5">
          <span className="block text-[9.5px] uppercase text-[#7E85A3]">
            Margen Estresado Total
          </span>
          <strong className="text-[#A78BFA]">
            {vm.marginAndFriction.totalStressedMarginArsLabel}
          </strong>
          <span className="block text-[9.5px] text-[#6B7280]">
            Ajustado + Buffer CCL
          </span>
        </div>

        <div className="rounded-[8px] border border-[#1E1E2B] bg-[#0E0E16] px-2.5 py-1.5">
          <span className="block text-[9.5px] uppercase text-[#7E85A3]">Costo WTB Estimado</span>
          <strong className="text-[#93C5FD]">
            {vm.marginAndFriction.estimatedExecutionCostArsLabel}
          </strong>
          <span className="block text-[9.5px] text-[#6B7280]">
            Costo: {vm.marginAndFriction.effectiveTotalCostBpsLabel} · Mid:{' '}
            {vm.marginAndFriction.optionMidArsLabel}
          </span>
        </div>
      </div>

      {/* Fila 3: Códigos de razón deterministas */}
      {vm.reasonChips.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
          <span className="font-mono-num tabular-nums text-[9.5px] uppercase text-[#6B7280]">
            ReasonCodes:
          </span>
          {vm.reasonChips.map((chip) => (
            <span
              key={chip.code}
              data-qot-sizing-reason={chip.code}
              className={`rounded-full border px-2 py-0.5 font-mono-num tabular-nums text-[9.5px] font-medium ${toneBadgeClass(chip.tone)}`}
            >
              {chip.code} · {chip.label}
            </span>
          ))}
        </div>
      )}
    </section>
  );
};
