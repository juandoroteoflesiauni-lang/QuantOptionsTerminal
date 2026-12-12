import { formatMarketDateTime } from '../../presentation/marketTime';
import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  Scale,
  ShieldAlert,
  ShieldCheck,
} from 'lucide-react';
import type { PreTradeGuardrailSnapshotDto } from '../../data/liveTypes';
import {
  buildPreTradeGuardrailViewModel,
  type PreTradeGuardrailViewModel,
  type PreTradeUiTone,
  type PreTradeWtbSideView,
} from './preTradeGuardrailViewModel';

export interface PreTradeGuardrailPanelProps {
  readonly snapshot: PreTradeGuardrailSnapshotDto | null | undefined;
  readonly defaultExpanded?: boolean;
  readonly viewModelOverride?: PreTradeGuardrailViewModel;
}

function toneClass(tone: PreTradeUiTone): string {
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

function formatArsCell(label: string): string {
  return label === '—' ? '—' : `$ ${label}`;
}

interface WtbSideRowProps {
  readonly row: PreTradeWtbSideView;
  readonly testPrefix: string;
}

const WtbSideRow: React.FC<WtbSideRowProps> = ({ row, testPrefix }) => (
  <div
    data-qot-wtb-side={`${testPrefix}-${row.side}`}
    className="rounded-[6px] border border-[#1F1F2E] bg-[#11111A] px-2.5 py-2"
  >
    <div className="flex flex-wrap items-center justify-between gap-1.5">
      <div className="flex items-center gap-1.5 font-mono-num tabular-nums text-[10.5px]">
        <span
          className={`font-semibold ${
            row.side === 'BUY' ? 'text-[#2EDC7E]' : 'text-[#FF5468]'
          }`}
        >
          {row.sideLabel}
        </span>
        <span className="text-[#7E85A3]">({row.executedQtyLabel})</span>
      </div>
      <div className="flex flex-wrap items-center gap-1">
        <span
          className={`rounded-full border px-1.5 py-0.5 font-mono-num text-[9px] font-semibold ${toneClass(row.executionBadgeTone)}`}
        >
          {row.executionBadge}
        </span>
        {row.level1ConcentrationAlert && row.level1AlertBadge !== null && (
          <span
            data-qot-wtb-l1-alert="true"
            className="rounded-full border border-[#F5B544]/50 bg-[#F5B544]/15 px-1.5 py-0.5 font-mono-num text-[9px] font-semibold text-[#F5B544]"
          >
            {row.level1AlertBadge}
          </span>
        )}
      </div>
    </div>

    <div className="mt-1.5 grid grid-cols-2 gap-x-3 gap-y-1 font-mono-num tabular-nums text-[10px] sm:grid-cols-5">
      <div>
        <span className="block text-[9px] text-[#6B7280]">VWAP</span>
        <strong className="text-[#F3F4F6]">{formatArsCell(row.vwapPriceLabel)}</strong>
      </div>
      <div>
        <span className="block text-[9px] text-[#6B7280]">Slippage vis.</span>
        <span className="text-[#CBD0E4]">{row.visibleSlippageBpsLabel}</span>
      </div>
      <div>
        <span className="block text-[9px] text-[#6B7280]">Costo total</span>
        <strong className="text-[#E5E7EB]">{row.totalCostBpsLabel}</strong>
      </div>
      <div>
        <span className="block text-[9px] text-[#6B7280]">Cobertura</span>
        <span className="text-[#CBD0E4]">{row.coveragePctLabel}</span>
      </div>
      <div>
        <span className="block text-[9px] text-[#6B7280]">Conc. L1</span>
        <span
          className={
            row.level1ConcentrationAlert ? 'font-semibold text-[#F5B544]' : 'text-[#CBD0E4]'
          }
        >
          {row.level1ConcentrationPctLabel}
        </span>
      </div>
    </div>
  </div>
);

export const PreTradeGuardrailPanel: React.FC<PreTradeGuardrailPanelProps> = ({
  snapshot,
  defaultExpanded = true,
  viewModelOverride,
}) => {
  const [expanded, setExpanded] = useState<boolean>(defaultExpanded);

  const vm = useMemo(
    () => viewModelOverride ?? buildPreTradeGuardrailViewModel(snapshot),
    [viewModelOverride, snapshot],
  );

  if (!vm.available) {
    return (
      <section
        data-qot-panel="pretrade-guardrail"
        data-qot-pretrade-state="unavailable"
        className="rounded-[12px] border border-[#1C1C24] bg-[#111116] px-4 py-2.5 text-[#E5E7EB]"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Scale className="h-3.5 w-3.5 text-[#38BDF8]" />
            <h3 className="text-[12px] font-semibold uppercase tracking-[0.06em] text-[#E5E7EB]">
              Guardrail Pre-Trade BYMA
            </h3>
            <span
              data-qot-pretrade-governance="LEVEL_1_PRE_TRADE"
              className="rounded-full border border-[#2B2E3E] bg-[#14141F] px-2 py-0.5 font-mono-num text-[10px] text-[#9CA3AF]"
            >
              {vm.governanceBadge}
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
      data-qot-panel="pretrade-guardrail"
      data-qot-pretrade-state="available"
      data-qot-pretrade-status={vm.overallStatus ?? undefined}
      className="rounded-[12px] border border-[#1C1C24] bg-[#111116] px-4 py-3 text-[#E5E7EB]"
    >
      {/* Cabecera compacta */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <div className="flex items-center gap-1.5">
            <Scale className="h-3.5 w-3.5 text-[#38BDF8]" />
            <h3 className="text-[12px] font-semibold uppercase tracking-[0.06em] text-[#E5E7EB]">
              Guardrail Pre-Trade BYMA
            </h3>
          </div>

          <span
            className={`rounded-full border px-2 py-0.5 font-mono-num text-[10px] font-semibold ${toneClass(vm.overallTone)}`}
          >
            {vm.overallStatus ?? '—'}
          </span>

          <span className="rounded-full border border-[#2E3446] bg-[#14141F] px-2 py-0.5 font-mono-num text-[10px] font-medium text-[#CBD0E4]">
            {vm.marketProfile ?? '—'}
          </span>

          <span
            data-qot-pretrade-governance="LEVEL_1_PRE_TRADE"
            className="inline-flex items-center gap-1 rounded-full border border-[#2EDC7E]/30 bg-[#0D1F17] px-2 py-0.5 font-mono-num text-[10px] font-medium text-[#86EFAC]"
          >
            <ShieldCheck className="h-3 w-3" />
            {vm.governanceBadge}
          </span>

          <span className="rounded-full border border-[#252536] bg-[#0B0B12] px-2 py-0.5 font-mono-num tabular-nums text-[10px] text-[#CBD0E4]">
            WTB {vm.walkTheBook.status ?? '—'} · CCL LOO{' '}
            {formatArsCell(vm.cclLoo.weightedMedianCclMidLabel)} · BYMA{' '}
            {vm.bymaLiteGate.gateStatus ?? '—'}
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
          {/* Chips de motivos activos */}
          {vm.activeReasonChips.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              {vm.activeReasonChips.map((chip) => (
                <span
                  key={chip.code}
                  title={chip.code}
                  className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 font-mono-num text-[10px] ${toneClass(chip.tone)}`}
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

          <div className="grid grid-cols-1 gap-3 xl:grid-cols-3">
            {/* BLOQUE 1: Walk-the-Book L2 */}
            <div
              data-qot-pretrade-block="walk-the-book"
              className="rounded-[10px] border border-[#1B1B28] bg-[#0B0B12] p-3"
            >
              <div className="mb-2 flex flex-wrap items-center justify-between gap-1.5 text-[10px] font-mono-num tabular-nums">
                <span className="font-semibold uppercase tracking-[0.05em] text-[#8E95B3]">
                  1. Walk-the-Book L2
                </span>
                <div className="flex items-center gap-1.5">
                  <span className="text-[#7E85A3]">{vm.walkTheBook.sourceLabel}</span>
                  <span
                    className={`rounded-full border px-1.5 py-0.5 text-[9px] font-semibold ${toneClass(vm.walkTheBook.statusTone)}`}
                  >
                    {vm.walkTheBook.status ?? '—'}
                  </span>
                </div>
              </div>

              <div className="mb-2 flex items-center justify-between gap-2 font-mono-num tabular-nums text-[10px] text-[#7E85A3]">
                <span>Ticket ref.: {vm.walkTheBook.equityTicketLabel} (mult 1x)</span>
                <span>Fee: {vm.walkTheBook.equityFeeBpsLabel}</span>
              </div>

              <div className="space-y-1.5">
                <WtbSideRow row={vm.walkTheBook.buy} testPrefix="equity" />
                <WtbSideRow row={vm.walkTheBook.sell} testPrefix="equity" />
              </div>

              {vm.walkTheBook.hasOptionRow &&
                vm.walkTheBook.optionBuy !== null &&
                vm.walkTheBook.optionSell !== null && (
                  <div
                    data-qot-wtb-option={vm.walkTheBook.optionContractSymbol ?? 'option'}
                    className="mt-2.5 border-t border-[#1C1C2A] pt-2"
                  >
                    <div className="mb-1.5 flex flex-wrap items-center justify-between gap-1.5 font-mono-num tabular-nums text-[10px]">
                      <div className="flex items-center gap-1.5">
                        <span className="font-semibold text-[#C4B5FD]">
                          Opción {vm.walkTheBook.optionContractSymbol}
                        </span>
                        <span className="rounded border border-[#8B7CF6]/40 bg-[#8B7CF6]/15 px-1.5 py-0.5 text-[9px] font-semibold text-[#C4B5FD]">
                          {vm.walkTheBook.optionMultiplierBadge}
                        </span>
                      </div>
                      <span className="text-[#7E85A3]">
                        {vm.walkTheBook.optionTicketLabel} · Fee {vm.walkTheBook.optionFeeBpsLabel}
                      </span>
                    </div>
                    <div className="space-y-1.5">
                      <WtbSideRow row={vm.walkTheBook.optionBuy} testPrefix="option" />
                      <WtbSideRow row={vm.walkTheBook.optionSell} testPrefix="option" />
                    </div>
                  </div>
                )}
            </div>

            {/* BLOQUE 2: CCL Leave-One-Out */}
            <div
              data-qot-pretrade-block="ccl-loo"
              className="rounded-[10px] border border-[#1B1B28] bg-[#0B0B12] p-3"
            >
              <div className="mb-2 flex flex-wrap items-center justify-between gap-1.5 text-[10px] font-mono-num tabular-nums">
                <span className="font-semibold uppercase tracking-[0.05em] text-[#8E95B3]">
                  2. CCL Leave-One-Out
                </span>
                <div className="flex items-center gap-1.5">
                  <span className="text-[#7E85A3]">{vm.cclLoo.basketCountLabel}</span>
                  <span
                    className={`rounded-full border px-1.5 py-0.5 text-[9px] font-semibold ${toneClass(vm.cclLoo.statusTone)}`}
                  >
                    {vm.cclLoo.status ?? '—'}
                  </span>
                </div>
              </div>

              <div className="mb-2 flex flex-wrap items-center justify-between gap-1.5 font-mono-num text-[10px] text-[#7E85A3]">
                <span>{vm.cclLoo.targetExclusionLabel}</span>
                {vm.cclLoo.targetIsOutlier && vm.cclLoo.outlierBadgeLabel !== null && (
                  <span
                    data-qot-ccl-outlier="true"
                    className="rounded-full border border-[#F5B544]/50 bg-[#F5B544]/15 px-1.5 py-0.5 font-mono-num text-[9px] font-semibold text-[#F5B544]"
                  >
                    {vm.cclLoo.outlierBadgeLabel}
                  </span>
                )}
              </div>

              <div className="grid grid-cols-2 gap-2 font-mono-num tabular-nums text-[11px]">
                <div className="rounded-[6px] border border-[#1F1F2E] bg-[#11111A] px-2.5 py-2">
                  <span className="block text-[9px] text-[#6B7280]">Mediana Pond. LOO</span>
                  <strong className="text-[15px] text-[#F3F4F6]">
                    {formatArsCell(vm.cclLoo.weightedMedianCclMidLabel)}
                  </strong>
                </div>
                <div className="rounded-[6px] border border-[#1F1F2E] bg-[#11111A] px-2.5 py-2">
                  <span className="block text-[9px] text-[#6B7280]">Basis Activo (log)</span>
                  <strong
                    className={`text-[14px] ${
                      vm.cclLoo.targetIsOutlier ? 'text-[#F5B544]' : 'text-[#E5E7EB]'
                    }`}
                  >
                    {vm.cclLoo.targetLogBasisBpsLabel}
                  </strong>
                </div>
                <div className="rounded-[6px] border border-[#1F1F2E] bg-[#11111A] px-2.5 py-1.5">
                  <span className="block text-[9px] text-[#6B7280]">Ejec. Compra USD</span>
                  <span className="text-[#CBD0E4]">
                    {formatArsCell(vm.cclLoo.executableBuyUsdLabel)}
                  </span>
                </div>
                <div className="rounded-[6px] border border-[#1F1F2E] bg-[#11111A] px-2.5 py-1.5">
                  <span className="block text-[9px] text-[#6B7280]">Ejec. Venta USD</span>
                  <span className="text-[#CBD0E4]">
                    {formatArsCell(vm.cclLoo.executableSellUsdLabel)}
                  </span>
                </div>
              </div>

              <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-[6px] border border-[#1E1E2B] bg-[#0F0F18] px-2.5 py-1.5 font-mono-num tabular-nums text-[10px] text-[#9CA3AF]">
                <span>Banda ±1σ MAD: {vm.cclLoo.oneSigmaBandLabel}</span>
                <span>
                  σ={vm.cclLoo.robustSigmaArsLabel} · CCL activo{' '}
                  {formatArsCell(vm.cclLoo.targetImpliedCclLabel)}
                </span>
              </div>
            </div>

            {/* BLOQUE 3: Compuerta de Iliquidez BYMA */}
            <div
              data-qot-pretrade-block="byma-lite-gate"
              className="rounded-[10px] border border-[#1B1B28] bg-[#0B0B12] p-3"
            >
              <div className="mb-2 flex flex-wrap items-center justify-between gap-1.5 text-[10px] font-mono-num tabular-nums">
                <span className="font-semibold uppercase tracking-[0.05em] text-[#8E95B3]">
                  3. Compuerta Iliquidez BYMA
                </span>
                <div className="flex items-center gap-1.5">
                  <span className="text-[#7E85A3]">{vm.bymaLiteGate.windowSummaryLabel}</span>
                  <span
                    className={`rounded-full border px-1.5 py-0.5 text-[9px] font-semibold ${toneClass(vm.bymaLiteGate.statusTone)}`}
                  >
                    {vm.bymaLiteGate.gateStatus ?? '—'}
                  </span>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-2 font-mono-num tabular-nums text-[10.5px] sm:grid-cols-3">
                <div className="rounded-[6px] border border-[#1F1F2E] bg-[#11111A] px-2 py-1.5">
                  <span className="block text-[9px] text-[#6B7280]">Días operados</span>
                  <strong className="text-[#F3F4F6]">{vm.bymaLiteGate.tradedDaysPctLabel}</strong>
                </div>
                <div className="rounded-[6px] border border-[#1F1F2E] bg-[#11111A] px-2 py-1.5">
                  <span className="block text-[9px] text-[#6B7280]">FHT Spread</span>
                  <span className="text-[#CBD0E4]">{vm.bymaLiteGate.fhtBpsLabel}</span>
                </div>
                <div className="rounded-[6px] border border-[#1F1F2E] bg-[#11111A] px-2 py-1.5">
                  <span className="block text-[9px] text-[#6B7280]">Amihud USD/1M</span>
                  <span className="text-[#CBD0E4]">{vm.bymaLiteGate.amihudUsdPer1MLabel}</span>
                </div>
                <div className="rounded-[6px] border border-[#1F1F2E] bg-[#11111A] px-2 py-1.5">
                  <span className="block text-[9px] text-[#6B7280]">ADV20 USD</span>
                  <span className="text-[#CBD0E4]">{vm.bymaLiteGate.adv20UsdLabel}</span>
                </div>
                <div className="rounded-[6px] border border-[#1F1F2E] bg-[#11111A] px-2 py-1.5">
                  <span className="block text-[9px] text-[#6B7280]">σ Time-Scaled</span>
                  <span className="text-[#CBD0E4]">
                    {vm.bymaLiteGate.sigmaTimeScaledAnnualPctLabel}
                  </span>
                </div>
                <div className="rounded-[6px] border border-[#1F1F2E] bg-[#11111A] px-2 py-1.5">
                  <span className="block text-[9px] text-[#6B7280]">Yang-Zhang</span>
                  <span className="text-[#CBD0E4]">
                    {vm.bymaLiteGate.yangZhangAnnualPctLabel}
                  </span>
                  {vm.bymaLiteGate.yangZhangNote !== null && (
                    <span className="block text-[8.5px] text-[#F5B544]">
                      {vm.bymaLiteGate.yangZhangNote}
                    </span>
                  )}
                </div>
              </div>

              <div className="mt-2 rounded-[6px] border border-[#1E1E2B] bg-[#0F0F18] px-2.5 py-1.5 font-mono-num text-[9.5px] text-[#8E95B3]">
                {vm.bymaLiteGate.historicalVpNote}
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#181822] pt-2 font-mono-num tabular-nums text-[10px] text-[#6B7280]">
            <span>
              Feed L2: {vm.walkTheBook.feedState ?? '—'} · Sin ejecución automática habilitada
            </span>
            <span>Evaluación: {formatMarketDateTime(snapshot?.asOfUtcSec)}</span>
          </div>
        </div>
      )}
    </section>
  );
};
