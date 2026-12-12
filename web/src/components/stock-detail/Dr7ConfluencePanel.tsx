import { formatMarketDateTime } from '../../presentation/marketTime';
import React, { useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  Layers,
  ShieldAlert,
  ShieldCheck,
} from 'lucide-react';
import type { Dr7ConfluenceSnapshotDto } from '../../data/liveTypes';
import {
  buildDr7ConfluenceViewModel,
  DR7_MAX_MACRO_ZONES,
  DR7_MAX_TACTICAL_ZONES,
  type Dr7ConfluenceViewModel,
  type Dr7UiTone,
  type Dr7VisualZoneView,
} from './dr7ConfluenceViewModel';

export interface Dr7ConfluencePanelProps {
  readonly snapshot: Dr7ConfluenceSnapshotDto | null | undefined;
  readonly currencySymbol?: 'USD' | 'ARS';
  readonly defaultExpanded?: boolean;
  readonly viewModelOverride?: Dr7ConfluenceViewModel;
  readonly compact?: boolean;
}

function toneBadgeClass(tone: Dr7UiTone): string {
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

function formatWithCurrencyPrefix(valueLabel: string, pxPrefix: string): string {
  return valueLabel === '—' ? '—' : `${pxPrefix}${valueLabel}`;
}

interface ZoneListBlockProps {
  readonly title: string;
  readonly count: number;
  readonly maxSlots: number;
  readonly zones: readonly Dr7VisualZoneView[];
  readonly pxPrefix: string;
  readonly emptyText: string;
}

const ZoneListBlock: React.FC<ZoneListBlockProps> = ({
  title,
  count,
  maxSlots,
  zones,
  pxPrefix,
  emptyText,
}) => (
  <div className="rounded-[8px] border border-[#1E1E2B] bg-[#0D0D16] p-2.5">
    <div className="mb-2 flex items-center justify-between gap-2 text-[10px] font-mono-num tabular-nums">
      <span className="font-semibold uppercase tracking-[0.05em] text-[#A2A8C2]">{title}</span>
      <span className="text-[#7E85A3]">
        {count}/{maxSlots}
      </span>
    </div>
    {zones.length > 0 ? (
      <div className="space-y-1.5">
        {zones.map((zone) => (
          <div
            key={zone.zoneId}
            data-qot-dr7-zone={zone.zoneId}
            data-qot-dr7-tier={zone.tier}
            className="rounded-[6px] border border-[#222234] bg-[#11111A] px-2.5 py-2"
          >
            <div className="flex flex-wrap items-center justify-between gap-1.5">
              <div className="flex flex-wrap items-center gap-1.5 font-mono-num tabular-nums text-[11px]">
                <span className="font-semibold text-[#F3F4F6]">
                  {formatWithCurrencyPrefix(zone.rangeLabel, pxPrefix)}
                </span>
                <span className="text-[10px] text-[#7E85A3]">
                  Centro {formatWithCurrencyPrefix(zone.centerPriceLabel, pxPrefix)}
                </span>
                {zone.isStickyFromPrevFrame && (
                  <span
                    data-qot-dr7-sticky="true"
                    title="Zona retenida por histéresis determinista desde el frame previo"
                    className="rounded-full border border-[#8B7CF6]/45 bg-[#8B7CF6]/15 px-1.5 py-0.5 font-mono-num text-[9px] font-semibold text-[#C4B5FD]"
                  >
                    {zone.stickyLabel}
                  </span>
                )}
              </div>
              <div className="flex items-center gap-2 font-mono-num tabular-nums text-[10px]">
                <span className="text-[#7E85A3]">{zone.distanceToSpotAtrLabel}</span>
                <span className="rounded border border-[#2A2E3F] bg-[#0B0B12] px-1.5 py-0.5 font-semibold text-[#E5E7EB]">
                  {zone.strength01Label}
                </span>
              </div>
            </div>

            <div className="mt-1.5 flex flex-wrap items-center justify-between gap-1.5">
              <div className="flex flex-wrap gap-1">
                {zone.planeBadges.map((pb) => (
                  <span
                    key={`${zone.zoneId}:${pb.plane}`}
                    className="rounded border border-[#252536] bg-[#14141F] px-1.5 py-0.5 font-mono-num text-[9px] text-[#A2A8C2]"
                  >
                    {pb.label}
                  </span>
                ))}
              </div>
              <div className="flex flex-wrap gap-1">
                {zone.memberFamilyCodes.map((famCode) => (
                  <span
                    key={`${zone.zoneId}:fam:${famCode}`}
                    className="rounded border border-[#2E3446] bg-[#0B0B12] px-1.5 py-0.5 font-mono-num text-[9px] font-semibold text-[#CBD0E4]"
                  >
                    {famCode}
                  </span>
                ))}
              </div>
            </div>
          </div>
        ))}
      </div>
    ) : (
      <div className="font-mono-num text-[10px] text-[#6B7280]">{emptyText}</div>
    )}
  </div>
);

export const Dr7ConfluencePanel: React.FC<Dr7ConfluencePanelProps> = ({
  snapshot,
  currencySymbol,
  defaultExpanded = true,
  viewModelOverride,
  compact = false,
}) => {
  const [expanded, setExpanded] = useState<boolean>(defaultExpanded);

  const vm = useMemo(
    () => viewModelOverride ?? buildDr7ConfluenceViewModel(snapshot),
    [viewModelOverride, snapshot],
  );

  if (!vm.available) {
    return (
      <section
        data-qot-panel="dr7-confluence"
        data-qot-dr7-state="unavailable"
        className="rounded-[12px] border border-[#1C1C24] bg-[#111116] px-4 py-2.5 text-[#E5E7EB]"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Layers className="h-3.5 w-3.5 text-[#8B7CF6]" />
            <h3 className="text-[12px] font-semibold uppercase tracking-[0.06em] text-[#E5E7EB]">
              Confluencia DR-7
            </h3>
            <span className="rounded-full border border-[#2B2E3E] bg-[#14141F] px-2 py-0.5 font-mono-num tabular-nums text-[10px] text-[#9CA3AF]">
              {vm.scaleLabel}
            </span>
            <span className="font-mono-num text-[11px] text-[#7E85A3]">
              {vm.emptyMessage}
            </span>
          </div>
          <span className="font-mono-num tabular-nums text-[11px] text-[#6B7280]">—</span>
        </div>
      </section>
    );
  }

  const effectiveCurrency: 'USD' | 'ARS' =
    currencySymbol ?? (vm.marketProfile === 'US_EQUITY_OPTIONS' ? 'USD' : 'ARS');
  const pxPrefix = effectiveCurrency === 'USD' ? 'US$ ' : '$ ';

  return (
    <section
      data-qot-panel="dr7-confluence"
      data-qot-dr7-state="available"
      data-qot-dr7-status={vm.status ?? undefined}
      data-qot-dr7-profile={vm.marketProfile ?? undefined}
      className="rounded-[12px] border border-[#1C1C24] bg-[#111116] px-4 py-3 text-[#E5E7EB]"
    >
      {/* Cabecera compacta y escaneable */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <div className="flex items-center gap-1.5">
            <Layers className="h-3.5 w-3.5 text-[#8B7CF6]" />
            <h3 className="text-[12px] font-semibold uppercase tracking-[0.06em] text-[#E5E7EB]">
              Confluencia DR-7
            </h3>
          </div>

          <span
            className={`rounded-full border px-2 py-0.5 font-mono-num text-[10px] font-semibold ${toneBadgeClass(vm.statusTone)}`}
          >
            {vm.status ?? '—'}
          </span>

          <span
            title={vm.marketProfile ?? undefined}
            className="rounded-full border border-[#2E3446] bg-[#14141F] px-2 py-0.5 font-mono-num text-[10px] font-medium text-[#CBD0E4]"
          >
            {vm.marketProfileLabel}
          </span>

          <span
            data-qot-dr7-governance="LEVEL_1"
            className="inline-flex items-center gap-1 rounded-full border border-[#2EDC7E]/30 bg-[#0D1F17] px-2 py-0.5 font-mono-num text-[10px] font-medium text-[#86EFAC]"
          >
            <ShieldCheck className="h-3 w-3" />
            {vm.governance.badgeLabel}
          </span>

          <span className="rounded-full border border-[#252536] bg-[#0B0B12] px-2 py-0.5 font-mono-num tabular-nums text-[10px] text-[#A2A8C2]">
            {vm.scaleLabel}
          </span>

          <span className="rounded-full border border-[#252536] bg-[#0B0B12] px-2 py-0.5 font-mono-num tabular-nums text-[10px] text-[#CBD0E4]">
            Fuerza {vm.meanAvailableStrengthLabel} · Manski {vm.manskiBoundsLabel}
          </span>

          <span className="rounded-full border border-[#252536] bg-[#0B0B12] px-2 py-0.5 font-mono-num tabular-nums text-[10px] text-[#9CA3AF]">
            Cov {vm.applicableCoverageLabel} / {vm.systemCoverageLabel}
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
          {/* Alerta Fail-Closed PIT/DAG o ABSTAIN */}
          {vm.pitAndDag.isFailClosedBlocked && (
            <div
              data-qot-dr7-abstain-banner="true"
              className="flex flex-wrap items-center justify-between gap-2 rounded-[8px] border border-[#FF5468]/45 bg-[#FF5468]/10 px-3 py-2 text-[11px] text-[#FCA5A5]"
            >
              <div className="flex flex-wrap items-center gap-1.5 font-mono-num">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-[#FF5468]" />
                <strong className="uppercase">{vm.pitAndDag.gateStatusLabel}</strong>
                {vm.pitAndDag.pitViolationsCount > 0 && (
                  <span className="tabular-nums text-[10px] text-[#FECACA]">
                    · {vm.pitAndDag.pitViolationsCount} violación
                    {vm.pitAndDag.pitViolationsCount === 1 ? '' : 'es'} PIT (
                    {vm.pitAndDag.pitViolationCodes.join(', ')})
                  </span>
                )}
              </div>
              <div className="flex flex-wrap gap-1">
                {vm.pitAndDag.activeReasonBadges.map((badge) => (
                  <span
                    key={badge.code}
                    className="rounded border border-[#FF5468]/40 bg-[#1F0E12] px-1.5 py-0.5 font-mono-num text-[10px] text-[#FECACA]"
                  >
                    {badge.code}
                  </span>
                ))}
              </div>
            </div>
          )}

          {/* Banda superior KPI (Escala explícita [0, 1]) */}
          <div className={compact ? 'grid grid-cols-2 gap-2' : 'grid grid-cols-1 gap-2.5 sm:grid-cols-2 xl:grid-cols-5'}>
            {/* KPI 1: Fuerza disponible [0, 1] */}
            <div className="rounded-[10px] border border-[#1B1B28] bg-[#0B0B12] p-2.5">
              <div className="flex items-center justify-between gap-1 text-[10px] font-mono-num uppercase tracking-[0.04em] text-[#8E95B3]">
                <span>Fuerza Disponible</span>
                <span>{vm.scaleLabel}</span>
              </div>
              <div className="mt-1 font-mono-num tabular-nums text-[18px] font-bold text-[#F3F4F6]">
                {vm.meanAvailableStrengthLabel}
              </div>
              <div className="mt-1 font-mono-num text-[10px] text-[#7E85A3]">
                {vm.priorNote}
              </div>
            </div>

            {/* KPI 2: Cotas de Manski deterministas de sensibilidad */}
            <div className="rounded-[10px] border border-[#1B1B28] bg-[#0B0B12] p-2.5">
              <div className="flex items-center justify-between gap-1 text-[10px] font-mono-num uppercase tracking-[0.04em] text-[#8E95B3]">
                <span>Cotas Manski [lo, hi]</span>
                <span className="tabular-nums text-[#7E85A3]">Ancho {vm.manskiWidthLabel}</span>
              </div>
              <div className="mt-1 font-mono-num tabular-nums text-[16px] font-bold text-[#E5E7EB]">
                {vm.manskiBoundsLabel}
              </div>
              <div className="mt-1 text-[10px] leading-snug text-[#9CA3AF]">
                {vm.manskiLegend}
              </div>
            </div>

            {/* KPI 3: Cobertura Aplicable vs Sistémica */}
            <div className="rounded-[10px] border border-[#1B1B28] bg-[#0B0B12] p-2.5">
              <div className="text-[10px] font-mono-num uppercase tracking-[0.04em] text-[#8E95B3]">
                Cobertura Aplicable / Sistémica
              </div>
              <div className="mt-1 flex items-baseline gap-2 font-mono-num tabular-nums">
                <span className="text-[17px] font-bold text-[#F3F4F6]">
                  {vm.applicableCoverageLabel}
                </span>
                <span className="text-[12px] text-[#8E95B3]">/ {vm.systemCoverageLabel}</span>
              </div>
              <div className="mt-1 font-mono-num tabular-nums text-[10px] text-[#7E85A3]">
                {vm.coverageDetailLabel}
              </div>
            </div>

            {/* KPI 4: Contradicción (Bull / Bear) + Costo F7 */}
            <div className="rounded-[10px] border border-[#1B1B28] bg-[#0B0B12] p-2.5">
              <div className="text-[10px] font-mono-num uppercase tracking-[0.04em] text-[#8E95B3]">
                Contradicción (Bull / Bear)
              </div>
              <div className="mt-1 flex items-baseline justify-between gap-2 font-mono-num tabular-nums">
                <span className="text-[17px] font-bold text-[#F3F4F6]">
                  {vm.contradictionLabel}
                </span>
                <span className="text-[11px]">
                  <span className="text-[#2EDC7E]">Bull {vm.bullishFamiliesCount}</span>
                  <span className="text-[#5F6682]"> / </span>
                  <span className="text-[#FF5468]">Bear {vm.bearishFamiliesCount}</span>
                </span>
              </div>
              <div className="mt-1 font-mono-num tabular-nums text-[10px] text-[#7E85A3]">
                Costo F7 Nivel 1: {vm.f7EffectiveCostLabel}
              </div>
            </div>

            {/* KPI 5: Diagnóstico auxiliar de Redundancia N_eff */}
            <div
              data-qot-dr7-redundancy={vm.redundancy.status ?? 'NONE'}
              className="rounded-[10px] border border-[#1B1B28] bg-[#0B0B12] p-2.5"
            >
              <div className="flex items-center justify-between gap-1 text-[10px] font-mono-num uppercase tracking-[0.04em] text-[#8E95B3]">
                <span className="inline-flex items-center gap-1">
                  <Activity className="h-3 w-3 text-[#8B7CF6]" />
                  Redundancia N_eff
                </span>
                <span
                  className={`rounded-full border px-1.5 py-0.5 text-[9px] font-semibold ${toneBadgeClass(vm.redundancy.statusTone)}`}
                >
                  {vm.redundancy.status ?? '—'}
                </span>
              </div>
              <div className="mt-1 grid grid-cols-3 gap-1 font-mono-num tabular-nums text-[11px] text-[#E5E7EB]">
                <div>
                  <span className="block text-[9px] text-[#6B7280]">N_eff</span>
                  <strong>{vm.redundancy.nEffParticipationRatioLabel}</strong>
                </div>
                <div>
                  <span className="block text-[9px] text-[#6B7280]">N_ent</span>
                  <strong>{vm.redundancy.nEntropyEffectiveRankLabel}</strong>
                </div>
                <div>
                  <span className="block text-[9px] text-[#6B7280]">max|ρ|</span>
                  <strong>{vm.redundancy.maxOffDiagAbsCorrLabel}</strong>
                </div>
              </div>
              <div className="mt-1 font-mono-num tabular-nums text-[9.5px] leading-snug text-[#7E85A3]">
                T={vm.redundancy.sampleSizeLabel} · {vm.redundancy.statusNote}
              </div>
            </div>
          </div>

          {/* Grilla compacta de las 8 Familias Económicas (HardMax intra-familia) */}
          <div className="rounded-[10px] border border-[#1B1B28] bg-[#0B0B12] p-3">
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-[10px] font-mono-num tabular-nums">
              <span className="uppercase tracking-[0.05em] text-[#8E95B3]">
                8 Familias Económicas Ortogonales (HardMax intra-familia · {vm.scaleLabel})
              </span>
              <span
                className={`rounded-full border px-2 py-0.5 text-[9.5px] font-semibold ${toneBadgeClass(vm.pitAndDag.gateTone)}`}
              >
                {vm.pitAndDag.gateStatusLabel} · DAG {vm.pitAndDag.dagTopologicalOrderLength}/
                {vm.pitAndDag.dagFeatureCount}
              </span>
            </div>

            <div className={compact ? 'grid grid-cols-2 gap-1.5' : 'grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4'}>
              {vm.families.map((row) => (
                <div
                  key={row.family}
                  data-qot-dr7-family={row.family}
                  data-qot-dr7-availability={row.availability}
                  className="flex flex-col justify-between gap-1.5 rounded-[8px] border border-[#1E1E2B] bg-[#11111A] px-2.5 py-2"
                >
                  <div className="flex items-start justify-between gap-1.5">
                    <span className="text-[11px] font-semibold leading-tight text-[#E5E7EB]">
                      {row.shortLabel}
                    </span>
                    <span
                      className={`shrink-0 rounded-full border px-1.5 py-0.5 font-mono-num text-[9px] font-semibold ${toneBadgeClass(row.availabilityTone)}`}
                    >
                      {row.availability}
                    </span>
                  </div>

                  <div className="flex items-baseline justify-between gap-2 font-mono-num tabular-nums">
                    <span className="text-[15px] font-bold text-[#F3F4F6]">
                      {row.hardMaxStrengthLabel}
                    </span>
                    <span
                      className={`rounded border px-1.5 py-0.5 text-[9.5px] font-semibold ${toneBadgeClass(row.directionTone)}`}
                    >
                      {row.directionLabel}
                    </span>
                  </div>

                  <div className="flex items-center justify-between gap-1.5 border-t border-[#1C1C2A] pt-1 font-mono-num tabular-nums text-[9.5px] text-[#7E85A3]">
                    <span className="truncate" title={row.dominantFeatureLabel}>
                      {row.dominantFeatureLabel}
                    </span>
                    <span className="shrink-0 text-[#9CA3AF]">{row.coverageRatioLabel}</span>
                  </div>
                </div>
              ))}
            </div>
          </div>

          {/* Zonas Visuales Fusionadas (4 Planos + Histéresis) */}
          <div className="rounded-[10px] border border-[#1B1B28] bg-[#0B0B12] p-3">
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-[10px] font-mono-num tabular-nums">
              <span className="uppercase tracking-[0.05em] text-[#8E95B3]">
                Zonas Visuales Fusionadas (4 Planos + Histéresis)
              </span>
              <span className="text-[#7E85A3]">
                Tácticas {vm.visualZones.tacticalZones.length}/{DR7_MAX_TACTICAL_ZONES} · Macro{' '}
                {vm.visualZones.macroZones.length}/{DR7_MAX_MACRO_ZONES} · Descartadas{' '}
                {vm.visualZones.droppedCount}
              </span>
            </div>

            {vm.visualZones.abstainMessage !== null ? (
              <div
                data-qot-dr7-zones-abstain="true"
                className="flex items-center gap-2 rounded-[8px] border border-[#FF5468]/35 bg-[#1B1014] px-3 py-2 font-mono-num text-[11px] text-[#FCA5A5]"
              >
                <ShieldAlert className="h-3.5 w-3.5 shrink-0 text-[#FF5468]" />
                <span>{vm.visualZones.abstainMessage}</span>
              </div>
            ) : (
              <div className={compact ? 'grid grid-cols-1 gap-2' : 'grid grid-cols-1 gap-2.5 lg:grid-cols-2'}>
                <ZoneListBlock
                  title="Zonas Tácticas"
                  count={vm.visualZones.tacticalZones.length}
                  maxSlots={DR7_MAX_TACTICAL_ZONES}
                  zones={vm.visualZones.tacticalZones}
                  pxPrefix={pxPrefix}
                  emptyText="Sin zonas tácticas activas en este frame."
                />
                <ZoneListBlock
                  title="Zonas Macro"
                  count={vm.visualZones.macroZones.length}
                  maxSlots={DR7_MAX_MACRO_ZONES}
                  zones={vm.visualZones.macroZones}
                  pxPrefix={pxPrefix}
                  emptyText="Sin zonas macro activas en este frame."
                />
              </div>
            )}
          </div>

          {/* Pie de transparencia y gobernanza */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#181822] pt-2 text-[10px] font-mono-num tabular-nums">
            <div className="flex flex-wrap items-center gap-1.5">
              {vm.pitAndDag.activeReasonBadges.length > 0 ? (
                vm.pitAndDag.activeReasonBadges.map((badge) => (
                  <span
                    key={badge.code}
                    title={badge.code}
                    className={`rounded-full border px-2 py-0.5 text-[9.5px] ${toneBadgeClass(badge.tone)}`}
                  >
                    {badge.label}
                  </span>
                ))
              ) : (
                <span className="text-[#5F6682]">
                  Compuerta PIT/DAG íntegra · {vm.governance.detailNote}
                </span>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2 text-[#6B7280]">
              <span>Feed: {vm.feedState ?? '—'}</span>
              <span>·</span>
              <span>{formatMarketDateTime(snapshot?.emitUtcSec)}</span>
              <span>·</span>
              <span>{vm.registryLabel}</span>
            </div>
          </div>
        </div>
      )}
    </section>
  );
};
