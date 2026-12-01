import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type {
  Dr7ConfluenceSnapshotDto,
  EconomicFamilyId,
  FamilyResultEntryDto,
  MergedVisualZone,
} from '../src/core/confluence/types.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const webRequire = createRequire(new URL('../web/package.json', import.meta.url));
const reactRuntime = webRequire('react') as {
  createElement(type: unknown, props: Record<string, unknown> | null, ...children: unknown[]): unknown;
};
const reactDomServer = webRequire('react-dom/server') as {
  renderToStaticMarkup(element: unknown): string;
};

interface TestFamilyRowView {
  readonly family: EconomicFamilyId;
  readonly code: string;
  readonly shortLabel: string;
  readonly availability: string;
  readonly hardMaxStrength01: number | null;
  readonly hardMaxStrengthLabel: string;
  readonly directionLabel: string;
  readonly dominantFeatureId: string | null;
  readonly dominantFeatureLabel: string;
  readonly observedCount: number;
  readonly applicableCount: number;
  readonly coverageRatioLabel: string;
}

interface TestVisualZoneView {
  readonly zoneId: string;
  readonly tier: 'TACTICAL' | 'MACRO';
  readonly planes: readonly string[];
  readonly rangeLabel: string;
  readonly centerPriceLabel: string;
  readonly strength01Label: string;
  readonly memberFamilyCodes: readonly string[];
  readonly isStickyFromPrevFrame: boolean;
  readonly stickyLabel: 'STICKY' | null;
}

interface TestDr7ViewModel {
  readonly available: boolean;
  readonly emptyMessage: string | null;
  readonly status: string | null;
  readonly marketProfile: string | null;
  readonly marketProfileLabel: string;
  readonly scaleLabel: string;
  readonly manskiBoundsScale: 'UNIT_0_1';
  readonly prior: null;
  readonly meanAvailableStrength01: number | null;
  readonly meanAvailableStrengthLabel: string;
  readonly manskiBounds: {
    readonly low: number | null;
    readonly high: number | null;
    readonly width: number | null;
    readonly label: string;
    readonly widthLabel: string;
    readonly legend: string;
  };
  readonly manskiBoundsLabel: string;
  readonly applicableCoverageLabel: string;
  readonly systemCoverageLabel: string;
  readonly contradictionLabel: string;
  readonly bullishFamiliesCount: number;
  readonly bearishFamiliesCount: number;
  readonly governance: {
    readonly level1ControlsOnly: boolean;
    readonly experimentOnlyExcluded: boolean;
    readonly executionAuthorized: boolean;
    readonly badgeLabel: string;
  };
  readonly pitAndDag: {
    readonly pitValid: boolean;
    readonly dagValid: boolean;
    readonly timestampUnit: 'UTC_SECONDS';
    readonly isFailClosedBlocked: boolean;
    readonly gateStatusLabel: string;
    readonly reasonCodes: readonly string[];
    readonly pitViolationsCount: number;
  };
  readonly families: readonly TestFamilyRowView[];
  readonly redundancy: {
    readonly status: string | null;
    readonly sampleSizeT: number | null;
    readonly sampleSizeLabel: string;
    readonly nEffParticipationRatioLabel: string;
    readonly nEntropyEffectiveRankLabel: string;
    readonly maxOffDiagAbsCorrLabel: string;
    readonly ledWolfeShrinkageAlphaLabel: string;
    readonly statusNote: string;
  };
  readonly visualZones: {
    readonly status: string | null;
    readonly tacticalZones: readonly TestVisualZoneView[];
    readonly macroZones: readonly TestVisualZoneView[];
    readonly droppedCount: number;
    readonly abstainMessage: string | null;
  };
}

interface ViewModelModule {
  buildDr7ConfluenceViewModel(dto: Dr7ConfluenceSnapshotDto | null | undefined): TestDr7ViewModel;
}

interface PanelModule {
  Dr7ConfluencePanel: unknown;
}

const VIEW_MODEL_SPEC = '../web/src/components/stock-detail/dr7ConfluenceViewModel.ts';
const PANEL_SPEC = '../web/src/components/stock-detail/Dr7ConfluencePanel.tsx';

function makeFamilyEntry(
  family: EconomicFamilyId,
  overrides: Partial<FamilyResultEntryDto> = {},
): FamilyResultEntryDto {
  return {
    family,
    availability: 'OBSERVED',
    hardMaxStrength01: 0.72,
    dominantFeatureId: `${family.toLowerCase()}_sig`,
    direction: 1,
    observedCount: 2,
    applicableCount: 2,
    ...overrides,
  };
}

function makeAllEightFamilies(
  overrides: Partial<Record<EconomicFamilyId, Partial<FamilyResultEntryDto>>> = {},
): Readonly<Record<EconomicFamilyId, FamilyResultEntryDto>> {
  return {
    F1_PRICE_TREND: makeFamilyEntry('F1_PRICE_TREND', {
      hardMaxStrength01: 0.84,
      dominantFeatureId: 'ema_ribbon_alignment',
      direction: 1,
      ...overrides.F1_PRICE_TREND,
    }),
    F2_VOLUME_PARTICIPATION: makeFamilyEntry('F2_VOLUME_PARTICIPATION', {
      hardMaxStrength01: 0.68,
      dominantFeatureId: 'rvol_zscore',
      direction: 1,
      ...overrides.F2_VOLUME_PARTICIPATION,
    }),
    F3_STRUCTURE_COST_BASIS: makeFamilyEntry('F3_STRUCTURE_COST_BASIS', {
      hardMaxStrength01: 0.91,
      dominantFeatureId: 'primary_avwap_prox',
      direction: 1,
      observedCount: 3,
      applicableCount: 3,
      ...overrides.F3_STRUCTURE_COST_BASIS,
    }),
    F4A_REALIZED_VOLATILITY: makeFamilyEntry('F4A_REALIZED_VOLATILITY', {
      hardMaxStrength01: 0.62,
      dominantFeatureId: 'yang_zhang_rv',
      direction: 0,
      ...overrides.F4A_REALIZED_VOLATILITY,
    }),
    F4B_DERIVATIVES_POSITIONING: makeFamilyEntry('F4B_DERIVATIVES_POSITIONING', {
      hardMaxStrength01: 0.79,
      dominantFeatureId: 'net_gex_normalized',
      direction: 1,
      observedCount: 3,
      applicableCount: 3,
      ...overrides.F4B_DERIVATIVES_POSITIONING,
    }),
    F5_MACRO_CATALYSTS: makeFamilyEntry('F5_MACRO_CATALYSTS', {
      hardMaxStrength01: 0.54,
      dominantFeatureId: 'vix_size_multiplier',
      direction: -1,
      ...overrides.F5_MACRO_CATALYSTS,
    }),
    F6_CROSS_SECTIONAL_CONTEXT: makeFamilyEntry('F6_CROSS_SECTIONAL_CONTEXT', {
      hardMaxStrength01: 0.66,
      dominantFeatureId: 'rs_excess_return',
      direction: 1,
      observedCount: 1,
      applicableCount: 1,
      ...overrides.F6_CROSS_SECTIONAL_CONTEXT,
    }),
    F7_MICROSTRUCTURE_LIQUIDITY: makeFamilyEntry('F7_MICROSTRUCTURE_LIQUIDITY', {
      hardMaxStrength01: 0.88,
      dominantFeatureId: 'level1_bbo_spread_gate',
      direction: 0,
      observedCount: 2,
      applicableCount: 2,
      ...overrides.F7_MICROSTRUCTURE_LIQUIDITY,
    }),
  };
}

function makeZone(overrides: Partial<MergedVisualZone> = {}): MergedVisualZone {
  return {
    zoneId: 'zone-tactical-1',
    plane: 'TACTICAL_STRUCTURE',
    planes: ['TACTICAL_STRUCTURE', 'DERIVATIVES_WALL'],
    tier: 'TACTICAL',
    priceLow: 512.4,
    priceHigh: 514.1,
    centerPrice: 513.25,
    strength01: 0.86,
    effectiveScore: 0.94,
    distanceToSpotAtr: 0.34,
    memberZoneIds: ['avwap-primary', 'call-wall'],
    memberFamilies: ['F3_STRUCTURE_COST_BASIS', 'F4B_DERIVATIVES_POSITIONING'],
    isStickyFromPrevFrame: true,
    ...overrides,
  };
}

function makeValidUsSnapshot(): Dr7ConfluenceSnapshotDto {
  const tactical1 = makeZone({
    zoneId: 'tac-1',
    tier: 'TACTICAL',
    plane: 'TACTICAL_STRUCTURE',
    planes: ['TACTICAL_STRUCTURE', 'DERIVATIVES_WALL'],
    priceLow: 512.4,
    priceHigh: 514.1,
    centerPrice: 513.25,
    strength01: 0.86,
    isStickyFromPrevFrame: true,
  });
  const tactical2 = makeZone({
    zoneId: 'tac-2',
    tier: 'TACTICAL',
    plane: 'SESSION_EXTREME',
    planes: ['SESSION_EXTREME'],
    priceLow: 508.2,
    priceHigh: 509.0,
    centerPrice: 508.6,
    strength01: 0.64,
    distanceToSpotAtr: 0.88,
    memberFamilies: ['F3_STRUCTURE_COST_BASIS'],
    isStickyFromPrevFrame: false,
  });
  const macro1 = makeZone({
    zoneId: 'mac-1',
    tier: 'MACRO',
    plane: 'MACRO_ANCHOR',
    planes: ['MACRO_ANCHOR'],
    priceLow: 499.5,
    priceHigh: 502.1,
    centerPrice: 500.8,
    strength01: 0.78,
    distanceToSpotAtr: 1.65,
    memberFamilies: ['F3_STRUCTURE_COST_BASIS'],
    isStickyFromPrevFrame: false,
  });

  return {
    schemaVersion: 'dr7-confluence-snapshot-v1',
    registryId: 'qot.dr7.canonical',
    registryVersion: '1.0.0',
    timestampUnit: 'UTC_SECONDS',
    symbol: 'SPY',
    marketProfile: 'US_EQUITY_OPTIONS',
    timeframe: '1D',
    emitUtcSec: 1_764_345_600,
    status: 'VALID',
    prior: null,
    manskiBoundsScale: 'UNIT_0_1',
    governance: {
      level1ControlsOnly: true,
      experimentOnlyExcluded: true,
      executionAuthorized: false,
    },
    pitValid: true,
    pitReport: {
      valid: true,
      rowsChecked: 5,
      violations: [],
      violationCounts: {},
    },
    dagValid: true,
    dagFeatureCount: 19,
    dagTopologicalOrderLength: 19,
    feedState: 'HEALTHY',
    familyVector: {
      familyResults: makeAllEightFamilies(),
      applicableFamiliesCount: 8,
      observedFamiliesCount: 8,
      applicableCoverage: 1.0,
      systemCoverage: 1.0,
      meanAvailableStrength01: 0.74,
      prior: null,
      manskiBoundsScale: 'UNIT_0_1',
      manskiBounds01: [0.74, 0.74],
      manskiWorstCaseBounds: [0.74, 0.74],
      bullishFamiliesCount: 5,
      bearishFamiliesCount: 1,
      contradictionIndex: 0.17,
      status: 'VALID',
      reasonCodes: ['OK'],
    },
    redundancy: {
      sampleSizeT: 260,
      featureCountF: 8,
      status: 'VALID',
      nEffParticipationRatio: 5.42,
      nEntropyEffectiveRank: 6.18,
      maxOffDiagAbsCorr: 0.41,
      ledWolfeShrinkageAlpha: 0.12,
      highamProjected: false,
      eigenvalues: [2.1, 1.4, 1.1, 0.95, 0.85, 0.65, 0.55, 0.4],
      reasonCodes: ['OK'],
    },
    visualZones: {
      status: 'VALID',
      tacticalZones: [tactical1, tactical2],
      macroZones: [macro1],
      allSelectedZones: [tactical1, tactical2, macro1],
      mergedClusterCount: 3,
      droppedCount: 2,
      reasonCodes: ['OK'],
    },
    f7EffectiveCostBps: 4.2,
    reasonCodes: ['OK'],
  };
}

function makeBymaLiteSnapshot(): Dr7ConfluenceSnapshotDto {
  return {
    schemaVersion: 'dr7-confluence-snapshot-v1',
    registryId: 'qot.dr7.canonical',
    registryVersion: '1.0.0',
    timestampUnit: 'UTC_SECONDS',
    symbol: 'ALUA',
    marketProfile: 'BYMA_LITE',
    timeframe: '1D',
    emitUtcSec: 1_764_345_600,
    status: 'DEGRADED',
    prior: null,
    manskiBoundsScale: 'UNIT_0_1',
    governance: {
      level1ControlsOnly: true,
      experimentOnlyExcluded: true,
      executionAuthorized: false,
    },
    pitValid: true,
    pitReport: {
      valid: true,
      rowsChecked: 5,
      violations: [],
      violationCounts: {},
    },
    dagValid: true,
    dagFeatureCount: 19,
    dagTopologicalOrderLength: 19,
    feedState: 'HEALTHY',
    familyVector: {
      familyResults: makeAllEightFamilies({
        F4B_DERIVATIVES_POSITIONING: {
          availability: 'NOT_SUPPORTED',
          hardMaxStrength01: null,
          dominantFeatureId: null,
          direction: 0,
          observedCount: 0,
          applicableCount: 0,
        },
        F7_MICROSTRUCTURE_LIQUIDITY: {
          availability: 'OBSERVED',
          hardMaxStrength01: 0.45,
          dominantFeatureId: 'byma_lite_illiquidity_gate',
          direction: 0,
          observedCount: 1,
          applicableCount: 1,
        },
      }),
      applicableFamiliesCount: 7,
      observedFamiliesCount: 7,
      applicableCoverage: 1.0,
      systemCoverage: 0.875,
      meanAvailableStrength01: 0.67,
      prior: null,
      manskiBoundsScale: 'UNIT_0_1',
      manskiBounds01: [0.586, 0.711],
      manskiWorstCaseBounds: [0.586, 0.711],
      bullishFamiliesCount: 4,
      bearishFamiliesCount: 1,
      contradictionIndex: 0.2,
      status: 'VALID',
      reasonCodes: ['OK'],
    },
    redundancy: {
      sampleSizeT: 0,
      featureCountF: 8,
      status: 'INSUFFICIENT_SAMPLE',
      nEffParticipationRatio: null,
      nEntropyEffectiveRank: null,
      maxOffDiagAbsCorr: null,
      ledWolfeShrinkageAlpha: null,
      highamProjected: false,
      eigenvalues: [],
      reasonCodes: ['INSUFFICIENT_SAMPLE_LT_60'],
    },
    visualZones: {
      status: 'VALID',
      tacticalZones: [
        makeZone({
          zoneId: 'alua-tac-1',
          plane: 'TACTICAL_STRUCTURE',
          planes: ['TACTICAL_STRUCTURE'],
          priceLow: 910.5,
          priceHigh: 924.0,
          centerPrice: 917.25,
          strength01: 0.71,
          memberFamilies: ['F3_STRUCTURE_COST_BASIS'],
          isStickyFromPrevFrame: false,
        }),
      ],
      macroZones: [],
      allSelectedZones: [],
      mergedClusterCount: 1,
      droppedCount: 0,
      reasonCodes: ['OK'],
    },
    f7EffectiveCostBps: 38.5,
    reasonCodes: ['F7_BYMA_LITE_DEGRADED', 'REDUNDANCY_INSUFFICIENT_SAMPLE'],
  };
}

function makeGgalAbstainSnapshot(pitBlocked: boolean): Dr7ConfluenceSnapshotDto {
  return {
    schemaVersion: 'dr7-confluence-snapshot-v1',
    registryId: 'qot.dr7.canonical',
    registryVersion: '1.0.0',
    timestampUnit: 'UTC_SECONDS',
    symbol: 'GGAL',
    marketProfile: 'GGAL_DUAL',
    timeframe: '1D',
    emitUtcSec: 1_764_345_600,
    status: 'ABSTAIN',
    prior: null,
    manskiBoundsScale: 'UNIT_0_1',
    governance: {
      level1ControlsOnly: true,
      experimentOnlyExcluded: true,
      executionAuthorized: false,
    },
    pitValid: !pitBlocked,
    pitReport: pitBlocked
      ? {
          valid: false,
          rowsChecked: 5,
          violations: [
            {
              rowIndex: 4,
              code: 'FUTURE_LEAK_AVAIL_GT_EMIT',
              detail: 'availableAtUtcSec > emitUtcSec',
            },
          ],
          violationCounts: { FUTURE_LEAK_AVAIL_GT_EMIT: 1 },
        }
      : {
          valid: true,
          rowsChecked: 5,
          violations: [],
          violationCounts: {},
        },
    dagValid: true,
    dagFeatureCount: 19,
    dagTopologicalOrderLength: 19,
    feedState: 'STALE',
    familyVector: {
      familyResults: makeAllEightFamilies({
        F4B_DERIVATIVES_POSITIONING: {
          availability: 'MISSING',
          hardMaxStrength01: null,
          dominantFeatureId: null,
          direction: 0,
          observedCount: 0,
          applicableCount: 3,
        },
        F7_MICROSTRUCTURE_LIQUIDITY: {
          availability: 'STALE',
          hardMaxStrength01: null,
          dominantFeatureId: null,
          direction: 0,
          observedCount: 0,
          applicableCount: 2,
        },
      }),
      applicableFamiliesCount: 8,
      observedFamiliesCount: 0,
      applicableCoverage: 0,
      systemCoverage: 0,
      meanAvailableStrength01: null,
      prior: null,
      manskiBoundsScale: 'UNIT_0_1',
      manskiBounds01: [0, 1],
      manskiWorstCaseBounds: [0, 1],
      bullishFamiliesCount: 0,
      bearishFamiliesCount: 0,
      contradictionIndex: null,
      status: 'ABSTAIN',
      reasonCodes: ['NO_OBSERVED_FAMILIES'],
    },
    redundancy: {
      sampleSizeT: 0,
      featureCountF: 8,
      status: 'INSUFFICIENT_SAMPLE',
      nEffParticipationRatio: null,
      nEntropyEffectiveRank: null,
      maxOffDiagAbsCorr: null,
      ledWolfeShrinkageAlpha: null,
      highamProjected: false,
      eigenvalues: [],
      reasonCodes: ['INSUFFICIENT_SAMPLE_LT_60'],
    },
    visualZones: {
      status: 'ABSTAIN',
      tacticalZones: [],
      macroZones: [],
      allSelectedZones: [],
      mergedClusterCount: 0,
      droppedCount: 0,
      reasonCodes: ['NO_VALID_ZONES'],
    },
    f7EffectiveCostBps: null,
    reasonCodes: pitBlocked
      ? ['PIT_CAUSALITY_BLOCKED', 'VISUAL_ZONES_ABSTAIN', 'REDUNDANCY_INSUFFICIENT_SAMPLE']
      : ['F7_FEED_STALE', 'NO_OBSERVED_FAMILIES', 'VISUAL_ZONES_ABSTAIN', 'REDUNDANCY_INSUFFICIENT_SAMPLE'],
  };
}

function assertUiHygiene(html: string): void {
  expect(html).not.toContain('NaN');
  expect(html).not.toContain('Infinity');
  expect(html).not.toMatch(/backdrop-blur/);
  expect(html).not.toMatch(/animate-pulse/);
  expect(html).not.toMatch(/animate-ping/);
  expect(html).not.toContain('EXPERIMENT_ONLY');
  expect(html.toLowerCase()).not.toContain('intervalo de confianza');
}

describe('Pieza F2-6 · DR-7 Confluence ViewModel, Panel SSR & Perf-3 UI Hygiene', () => {
  it('1. ViewModel puro: caso VALID completo (US 8 familias, zonas tácticas + macro con sticky, N_eff VALID)', async () => {
    const vmMod = (await import(/* @vite-ignore */ VIEW_MODEL_SPEC)) as ViewModelModule;
    const dto = makeValidUsSnapshot();
    const beforeJson = JSON.stringify(dto);

    const vm = vmMod.buildDr7ConfluenceViewModel(dto);

    expect(JSON.stringify(dto)).toBe(beforeJson);
    expect(vm.available).toBe(true);
    expect(vm.emptyMessage).toBeNull();
    expect(vm.status).toBe('VALID');
    expect(vm.marketProfile).toBe('US_EQUITY_OPTIONS');
    expect(vm.marketProfileLabel).toBe('US_FULL');
    expect(vm.scaleLabel).toBe('Escala [0, 1]');
    expect(vm.manskiBoundsScale).toBe('UNIT_0_1');
    expect(vm.prior).toBeNull();
    expect(vm.meanAvailableStrengthLabel).toBe('0.74');
    expect(vm.manskiBoundsLabel).toBe('[0.74, 0.74]');
    expect(vm.manskiBounds.widthLabel).toBe('0.00');
    expect(vm.manskiBounds.legend).toBe('Cotas deterministas de sensibilidad (sin prior fijo)');
    expect(vm.applicableCoverageLabel).toBe('100%');
    expect(vm.systemCoverageLabel).toBe('100%');
    expect(vm.contradictionLabel).toBe('0.17');
    expect(vm.bullishFamiliesCount).toBe(5);
    expect(vm.bearishFamiliesCount).toBe(1);

    expect(vm.governance.level1ControlsOnly).toBe(true);
    expect(vm.governance.experimentOnlyExcluded).toBe(true);
    expect(vm.governance.executionAuthorized).toBe(false);
    expect(vm.pitAndDag.pitValid).toBe(true);
    expect(vm.pitAndDag.dagValid).toBe(true);
    expect(vm.pitAndDag.timestampUnit).toBe('UTC_SECONDS');
    expect(vm.pitAndDag.isFailClosedBlocked).toBe(false);

    // 8 familias en orden canónico con separación explícita F4A vs F4B
    expect(vm.families.map((f) => f.code)).toEqual(['F1', 'F2', 'F3', 'F4A', 'F4B', 'F5', 'F6', 'F7']);
    const f4a = vm.families.find((f) => f.code === 'F4A');
    const f4b = vm.families.find((f) => f.code === 'F4B');
    const f5 = vm.families.find((f) => f.code === 'F5');
    expect(f4a?.shortLabel).toContain('F4A');
    expect(f4a?.directionLabel).toBe('NEUTRAL');
    expect(f4b?.shortLabel).toContain('F4B');
    expect(f4b?.directionLabel).toBe('ALCISTA');
    expect(f4b?.hardMaxStrengthLabel).toBe('0.79');
    expect(f5?.directionLabel).toBe('BAJISTA');

    // Redundancia N_eff válida
    expect(vm.redundancy.status).toBe('VALID');
    expect(vm.redundancy.sampleSizeT).toBe(260);
    expect(vm.redundancy.nEffParticipationRatioLabel).toBe('5.42');
    expect(vm.redundancy.nEntropyEffectiveRankLabel).toBe('6.18');
    expect(vm.redundancy.maxOffDiagAbsCorrLabel).toBe('0.41');

    // Zonas visuales 4 planos + histéresis
    expect(vm.visualZones.status).toBe('VALID');
    expect(vm.visualZones.tacticalZones.length).toBe(2);
    expect(vm.visualZones.macroZones.length).toBe(1);
    expect(vm.visualZones.droppedCount).toBe(2);
    expect(vm.visualZones.tacticalZones[0]?.isStickyFromPrevFrame).toBe(true);
    expect(vm.visualZones.tacticalZones[0]?.stickyLabel).toBe('STICKY');
    expect(vm.visualZones.tacticalZones[0]?.planes).toEqual(['TACTICAL_STRUCTURE', 'DERIVATIVES_WALL']);
    expect(vm.visualZones.tacticalZones[0]?.memberFamilyCodes).toEqual(['F3', 'F4B']);
    expect(vm.visualZones.macroZones[0]?.planes).toEqual(['MACRO_ANCHOR']);
  });

  it('2. ViewModel puro: caso BYMA_LITE (F4B NOT_SUPPORTED, cobertura 100% / 87.5%, N_eff INSUFFICIENT_SAMPLE con —)', async () => {
    const vmMod = (await import(/* @vite-ignore */ VIEW_MODEL_SPEC)) as ViewModelModule;
    const vm = vmMod.buildDr7ConfluenceViewModel(makeBymaLiteSnapshot());

    expect(vm.available).toBe(true);
    expect(vm.status).toBe('DEGRADED');
    expect(vm.marketProfile).toBe('BYMA_LITE');
    expect(vm.marketProfileLabel).toBe('BYMA_LITE');
    expect(vm.applicableCoverageLabel).toBe('100%');
    expect(vm.systemCoverageLabel).toBe('87.5%');
    expect(vm.manskiBoundsLabel).toBe('[0.59, 0.71]');

    const f4a = vm.families.find((f) => f.code === 'F4A');
    const f4b = vm.families.find((f) => f.code === 'F4B');
    expect(f4a?.availability).toBe('OBSERVED');
    expect(f4a?.hardMaxStrengthLabel).toBe('0.62');
    expect(f4b?.availability).toBe('NOT_SUPPORTED');
    expect(f4b?.hardMaxStrengthLabel).toBe('—');
    expect(f4b?.directionLabel).toBe('—');
    expect(f4b?.dominantFeatureLabel).toBe('—');
    expect(f4b?.coverageRatioLabel).toBe('0/0');

    expect(vm.redundancy.status).toBe('INSUFFICIENT_SAMPLE');
    expect(vm.redundancy.sampleSizeLabel).toBe('0');
    expect(vm.redundancy.nEffParticipationRatioLabel).toBe('—');
    expect(vm.redundancy.nEntropyEffectiveRankLabel).toBe('—');
    expect(vm.redundancy.maxOffDiagAbsCorrLabel).toBe('—');
    expect(vm.redundancy.ledWolfeShrinkageAlphaLabel).toBe('—');
    expect(vm.redundancy.statusNote).toContain('T >= 60');
  });

  it('3. ViewModel puro: caso fail-closed ABSTAIN (violación PIT y STALE_DATA_LOCK GGAL, 0 zonas, reasonCodes visibles)', async () => {
    const vmMod = (await import(/* @vite-ignore */ VIEW_MODEL_SPEC)) as ViewModelModule;

    const pitVm = vmMod.buildDr7ConfluenceViewModel(makeGgalAbstainSnapshot(true));
    expect(pitVm.available).toBe(true);
    expect(pitVm.status).toBe('ABSTAIN');
    expect(pitVm.marketProfileLabel).toBe('GGAL_SPECIALIST');
    expect(pitVm.pitAndDag.pitValid).toBe(false);
    expect(pitVm.pitAndDag.isFailClosedBlocked).toBe(true);
    expect(pitVm.pitAndDag.pitViolationsCount).toBe(1);
    expect(pitVm.pitAndDag.reasonCodes).toContain('PIT_CAUSALITY_BLOCKED');
    expect(pitVm.meanAvailableStrengthLabel).toBe('—');
    expect(pitVm.contradictionLabel).toBe('—');
    expect(pitVm.visualZones.tacticalZones).toHaveLength(0);
    expect(pitVm.visualZones.macroZones).toHaveLength(0);
    expect(pitVm.visualZones.abstainMessage).not.toBeNull();

    const staleVm = vmMod.buildDr7ConfluenceViewModel(makeGgalAbstainSnapshot(false));
    expect(staleVm.status).toBe('ABSTAIN');
    expect(staleVm.pitAndDag.isFailClosedBlocked).toBe(true);
    expect(staleVm.pitAndDag.reasonCodes).toContain('F7_FEED_STALE');
    expect(staleVm.families.find((f) => f.code === 'F7')?.availability).toBe('STALE');
    expect(staleVm.families.find((f) => f.code === 'F7')?.hardMaxStrengthLabel).toBe('—');
    expect(staleVm.families.find((f) => f.code === 'F7')?.directionLabel).toBe('—');
    expect(staleVm.visualZones.tacticalZones).toHaveLength(0);
    expect(staleVm.visualZones.macroZones).toHaveLength(0);
  });

  it('4. ViewModel puro: caso null / undefined degrada limpiamente sin NaN ni excepciones', async () => {
    const vmMod = (await import(/* @vite-ignore */ VIEW_MODEL_SPEC)) as ViewModelModule;

    for (const input of [null, undefined] as const) {
      const vm = vmMod.buildDr7ConfluenceViewModel(input);
      expect(vm.available).toBe(false);
      expect(vm.emptyMessage).toBe('Sin snapshot DR-7 disponible');
      expect(vm.scaleLabel).toBe('Escala [0, 1]');
      expect(vm.prior).toBeNull();
      expect(vm.meanAvailableStrengthLabel).toBe('—');
      expect(vm.manskiBoundsLabel).toBe('—');
      expect(vm.applicableCoverageLabel).toBe('—');
      expect(vm.systemCoverageLabel).toBe('—');
      expect(vm.contradictionLabel).toBe('—');
      expect(vm.families).toHaveLength(0);
      expect(vm.visualZones.tacticalZones).toHaveLength(0);
      expect(vm.visualZones.macroZones).toHaveLength(0);
      expect(JSON.stringify(vm)).not.toContain('NaN');
    }
  });

  it('5. Render SSR + Higiene UI en los 4 escenarios (VALID, BYMA_LITE, ABSTAIN y null/undefined)', async () => {
    const panelMod = (await import(/* @vite-ignore */ PANEL_SPEC)) as PanelModule;

    // 5a. Escenario VALID US completo
    const validHtml = reactDomServer.renderToStaticMarkup(
      reactRuntime.createElement(panelMod.Dr7ConfluencePanel, {
        snapshot: makeValidUsSnapshot(),
        currencySymbol: 'USD',
      }),
    );
    assertUiHygiene(validHtml);
    expect(validHtml).toContain('data-qot-panel="dr7-confluence"');
    expect(validHtml).toContain('tabular-nums');
    expect(validHtml).toContain('font-mono-num');
    expect(validHtml).toContain('Escala [0, 1]');
    expect(validHtml).toContain('Cotas deterministas de sensibilidad (sin prior fijo)');
    expect(validHtml).toContain('prior: null');
    expect(validHtml).toContain('Nivel 1');
    expect(validHtml).toContain('F4A · Volatilidad Realizada');
    expect(validHtml).toContain('F4B · Derivados');
    expect(validHtml).toContain('STICKY');
    expect(validHtml).toContain('TACTICAL_STRUCTURE');
    expect(validHtml).toContain('DERIVATIVES_WALL');
    expect(validHtml).toContain('MACRO_ANCHOR');
    expect(validHtml).toContain('SESSION_EXTREME');
    expect(validHtml).toContain('5.42');
    expect(validHtml).toContain('6.18');
    expect(validHtml).toContain('Descartadas 2');

    // 5b. Escenario BYMA_LITE (F4B NOT_SUPPORTED + N_eff INSUFFICIENT_SAMPLE con '—')
    const bymaLiteHtml = reactDomServer.renderToStaticMarkup(
      reactRuntime.createElement(panelMod.Dr7ConfluencePanel, {
        snapshot: makeBymaLiteSnapshot(),
        currencySymbol: 'ARS',
      }),
    );
    assertUiHygiene(bymaLiteHtml);
    expect(bymaLiteHtml).toContain('BYMA_LITE');
    expect(bymaLiteHtml).toContain('NOT_SUPPORTED');
    expect(bymaLiteHtml).toContain('100%');
    expect(bymaLiteHtml).toContain('87.5%');
    expect(bymaLiteHtml).toContain('INSUFFICIENT_SAMPLE');
    expect(bymaLiteHtml).toContain('F4A · Volatilidad Realizada');
    expect(bymaLiteHtml).toContain('F4B · Derivados');
    expect(bymaLiteHtml).toContain('—');

    // 5c. Escenario ABSTAIN (PIT violado en GGAL)
    const abstainHtml = reactDomServer.renderToStaticMarkup(
      reactRuntime.createElement(panelMod.Dr7ConfluencePanel, {
        snapshot: makeGgalAbstainSnapshot(true),
        currencySymbol: 'ARS',
      }),
    );
    assertUiHygiene(abstainHtml);
    expect(abstainHtml).toContain('ABSTAIN');
    expect(abstainHtml).toContain('GGAL_SPECIALIST');
    expect(abstainHtml).toContain('PIT_CAUSALITY_BLOCKED');
    expect(abstainHtml).toContain('FUTURE_LEAK_AVAIL_GT_EMIT');
    expect(abstainHtml).toContain('data-qot-dr7-abstain-banner="true"');
    expect(abstainHtml).toContain('data-qot-dr7-zones-abstain="true"');
    expect(abstainHtml).toContain('—');

    // 5d. Escenario null / undefined (degradación limpia)
    const nullHtml = reactDomServer.renderToStaticMarkup(
      reactRuntime.createElement(panelMod.Dr7ConfluencePanel, {
        snapshot: null,
      }),
    );
    assertUiHygiene(nullHtml);
    expect(nullHtml).toContain('data-qot-dr7-state="unavailable"');
    expect(nullHtml).toContain('Sin snapshot DR-7 disponible');
    expect(nullHtml).toContain('Escala [0, 1]');
    expect(nullHtml).toContain('tabular-nums');
    expect(nullHtml).toContain('font-mono-num');
    expect(nullHtml).toContain('—');

    const undefinedHtml = reactDomServer.renderToStaticMarkup(
      reactRuntime.createElement(panelMod.Dr7ConfluencePanel, {
        snapshot: undefined,
      }),
    );
    assertUiHygiene(undefinedHtml);
    expect(undefinedHtml).toContain('Sin snapshot DR-7 disponible');

    // 5e. Modo colapsado mantiene KPIs clave en cabecera sin romper layout
    const collapsedHtml = reactDomServer.renderToStaticMarkup(
      reactRuntime.createElement(panelMod.Dr7ConfluencePanel, {
        snapshot: makeValidUsSnapshot(),
        defaultExpanded: false,
      }),
    );
    assertUiHygiene(collapsedHtml);
    expect(collapsedHtml).toContain('Expandir');
    expect(collapsedHtml).toContain('Fuerza 0.74');
    expect(collapsedHtml).toContain('Manski [0.74, 0.74]');
    expect(collapsedHtml).not.toContain('8 Familias Económicas Ortogonales');
  });

  it('6. Higiene estática de código y grafo de chunks diferidos sin ciclos (Perf-3)', () => {
    const vmSrc = readFileSync(
      path.resolve(REPO_ROOT, 'web/src/components/stock-detail/dr7ConfluenceViewModel.ts'),
      'utf8',
    );
    const panelSrc = readFileSync(
      path.resolve(REPO_ROOT, 'web/src/components/stock-detail/Dr7ConfluencePanel.tsx'),
      'utf8',
    );

    // Sin clases prohibidas, sin efectos de red/timers, sin imports runtime de src/core
    for (const src of [vmSrc, panelSrc]) {
      expect(src).not.toMatch(/backdrop-blur|animate-pulse|animate-ping/);
      expect(src).not.toMatch(/\bfetch\s*\(|new\s+WebSocket|setInterval\s*\(|setTimeout\s*\(/);
      expect(src).not.toMatch(/from\s+['"][^'"]*src\/core\//);
    }

    // Confirmar integración en StockDetailView y GgalSpecialistModule
    const stockDetailSrc = readFileSync(
      path.resolve(REPO_ROOT, 'web/src/components/StockDetailView.tsx'),
      'utf8',
    );
    const ggalSrc = readFileSync(
      path.resolve(REPO_ROOT, 'web/src/components/ggal/GgalSpecialistModule.tsx'),
      'utf8',
    );
    expect(stockDetailSrc).toContain('Dr7ConfluencePanel');
    expect(stockDetailSrc).toContain('stockDetail?.dr7Confluence');
    expect(stockDetailSrc).toContain('usSnap?.dr7Confluence');
    expect(ggalSrc).toContain('Dr7ConfluencePanel');
    expect(ggalSrc).toContain('overview?.dr7Confluence');

    // Confirmar chunk diferido dedicado mod-dr7-confluence fuera de clausura inicial de index.html
    const manifestPath = path.resolve(REPO_ROOT, 'web/dist/.vite/manifest.json');
    expect(existsSync(manifestPath)).toBe(true);
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<
      string,
      {
        readonly file: string;
        readonly name?: string;
        readonly imports?: readonly string[];
      }
    >;
    const dr7ChunkEntry = Object.entries(manifest).find(([, rec]) => rec.name === 'mod-dr7-confluence');
    expect(dr7ChunkEntry).toBeDefined();
    if (dr7ChunkEntry !== undefined) {
      const [dr7Key, dr7Rec] = dr7ChunkEntry;
      // mod-dr7-confluence nunca importa mod-stock-detail ni mod-ggal (DAG limpio)
      const dr7Imports = (dr7Rec.imports ?? []).join('\n');
      expect(dr7Imports).not.toContain('mod-stock-detail');
      expect(dr7Imports).not.toContain('mod-ggal');
      // index.html no importa mod-dr7-confluence en su clausura estática
      const visited = new Set<string>();
      const queue: string[] = ['index.html'];
      while (queue.length > 0) {
        const key = queue.shift();
        if (key === undefined || visited.has(key)) continue;
        visited.add(key);
        for (const imp of manifest[key]?.imports ?? []) {
          if (!visited.has(imp)) queue.push(imp);
        }
      }
      expect(visited.has(dr7Key)).toBe(false);
    }
  });
});
