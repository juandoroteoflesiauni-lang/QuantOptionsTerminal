export interface Dr7HudInput {
  readonly status: string;
  readonly marketProfile?: string;
  readonly emitUtcSec?: number | null;
  readonly familyVector: {
    readonly observedFamiliesCount: number;
    readonly applicableFamiliesCount: number;
    readonly bullishFamiliesCount: number;
    readonly bearishFamiliesCount: number;
    readonly meanAvailableStrength01: number | null;
    readonly contradictionIndex?: number | null;
  };
}

export interface InstitutionalHudInput {
  readonly available: boolean;
  readonly gammaBadge: {
    readonly shortLabel: string;
  };
  readonly dominantConfluence: 'BOUNCE' | 'BREAKOUT' | 'BALANCED';
  readonly bounceScoreFormatted: string;
  readonly breakoutScoreFormatted: string;
  readonly shortGammaBounceHazard: boolean;
  readonly meanReversionContextActive: boolean;
}

export interface Dr1HudInput {
  readonly overallStatus: string;
  readonly universe: string;
  readonly asOfUtcSec?: number | null;
  readonly ivCollapseGuard: {
    readonly triggered: boolean;
  };
  readonly vrpDual: {
    readonly status: string;
    readonly vrpVolSpread: number | null;
    readonly spreadRegime: string;
  };
  readonly cones?: {
    readonly status: string;
    readonly method: string;
  };
}

export interface KeyLevelsDebugInput {
  readonly poc: number | null;
  readonly vah: number | null;
  readonly val: number | null;
  readonly callWall: number | null;
  readonly putWall: number | null;
  readonly zeroGamma: number | null;
  readonly atr14: number | null;
}

export type ChartFirstPreset = 'focus' | 'exec' | 'analysis';
export type ChartFirstDockTab = 'ticket' | 'dr7' | 'instit' | 'dr1';
export type ChartFirstDropdownId = 'medias' | 'vwap' | 'opts' | 'quant' | null;
export type HudPillTone = 'bull' | 'bear' | 'warn' | 'cyan' | 'muted';

export interface ChartFirstWorkspaceState {
  readonly activePreset: ChartFirstPreset;
  readonly dockOpen: boolean;
  readonly dockPinned: boolean;
  readonly dockTab: ChartFirstDockTab;
  readonly subPaneOpen: boolean;
  readonly hudCollapsed: boolean;
  readonly openDropdown: ChartFirstDropdownId;
  readonly debugModalOpen: boolean;
}

export interface HudPillSummary {
  readonly prefix: string;
  readonly primary: string;
  readonly secondary: string | null;
  readonly tone: HudPillTone;
}

export interface DropdownActiveCounts {
  readonly medias: number;
  readonly vwap: number;
  readonly opts: number;
  readonly quant: number;
}

export type ChartFirstShortcutAction =
  | { readonly kind: 'PRESET'; readonly preset: ChartFirstPreset }
  | { readonly kind: 'TOGGLE_SUBPANE' }
  | { readonly kind: 'TOGGLE_DOCK_TAB'; readonly tab: ChartFirstDockTab }
  | { readonly kind: 'TOGGLE_DEBUG_MODAL' }
  | { readonly kind: 'ESCAPE' }
  | null;

export function createDefaultChartFirstState(): ChartFirstWorkspaceState {
  return {
    activePreset: 'focus',
    dockOpen: false,
    dockPinned: false,
    dockTab: 'ticket',
    subPaneOpen: false,
    hudCollapsed: false,
    openDropdown: null,
    debugModalOpen: false,
  };
}

export function applyChartFirstPreset(
  state: ChartFirstWorkspaceState,
  preset: ChartFirstPreset,
): ChartFirstWorkspaceState {
  if (preset === 'focus') {
    return {
      ...state,
      activePreset: 'focus',
      dockOpen: false,
      subPaneOpen: false,
      openDropdown: null,
    };
  }
  if (preset === 'exec') {
    return {
      ...state,
      activePreset: 'exec',
      dockOpen: true,
      dockPinned: true,
      dockTab: 'ticket',
      subPaneOpen: false,
      openDropdown: null,
    };
  }
  return {
    ...state,
    activePreset: 'analysis',
    dockOpen: true,
    dockPinned: false,
    dockTab: 'dr7',
    subPaneOpen: true,
    openDropdown: null,
  };
}

export function toggleChartFirstDockTab(
  state: ChartFirstWorkspaceState,
  tab: ChartFirstDockTab,
  forcePin?: boolean,
): ChartFirstWorkspaceState {
  if (state.dockOpen && state.dockTab === tab && forcePin === undefined) {
    return {
      ...state,
      dockOpen: false,
      openDropdown: null,
    };
  }
  return {
    ...state,
    dockOpen: true,
    dockTab: tab,
    dockPinned: forcePin !== undefined ? forcePin : state.dockPinned,
    openDropdown: null,
  };
}

export function toggleChartFirstDockPinned(
  state: ChartFirstWorkspaceState,
): ChartFirstWorkspaceState {
  return {
    ...state,
    dockPinned: !state.dockPinned,
  };
}

export function closeChartFirstTransientOverlays(
  state: ChartFirstWorkspaceState,
): ChartFirstWorkspaceState {
  return {
    ...state,
    openDropdown: null,
    debugModalOpen: false,
    dockOpen: state.dockPinned ? state.dockOpen : false,
  };
}

export function resolveChartFirstShortcut(input: {
  readonly key: string;
  readonly shiftKey: boolean;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly altKey: boolean;
  readonly isEditableTarget: boolean;
}): ChartFirstShortcutAction {
  if (input.isEditableTarget) return null;
  if (input.ctrlKey || input.metaKey || input.altKey) return null;
  if (input.key === 'Escape') return { kind: 'ESCAPE' };
  const lower = input.key.toLowerCase();
  if (input.shiftKey && lower === 'd') return { kind: 'TOGGLE_DEBUG_MODAL' };
  if (input.shiftKey) return null;
  if (lower === 'f') return { kind: 'PRESET', preset: 'focus' };
  if (lower === 't') return { kind: 'PRESET', preset: 'exec' };
  if (lower === 'a') return { kind: 'PRESET', preset: 'analysis' };
  if (lower === 'v') return { kind: 'TOGGLE_SUBPANE' };
  if (lower === 's') return { kind: 'TOGGLE_DOCK_TAB', tab: 'dr7' };
  if (lower === 'i') return { kind: 'TOGGLE_DOCK_TAB', tab: 'instit' };
  if (lower === 'c') return { kind: 'TOGGLE_DOCK_TAB', tab: 'dr1' };
  return null;
}

export function countActiveDropdownOverlays(input: {
  readonly emasEnabled: boolean;
  readonly visibleMaFlags: readonly boolean[];
  readonly mtfEma20Enabled: boolean;
  readonly sessionVwapActive: boolean;
  readonly avwapEnabled: boolean;
  readonly volumeProfileEnabled: boolean;
  readonly showVpNodes: boolean;
  readonly sessionLevelsEnabled: boolean;
  readonly optionWallsEnabled: boolean;
  readonly intradayTriggersEnabled: boolean;
  readonly intradayTriggersEligible: boolean;
  readonly highlightedLevelActive: boolean;
  readonly dr7Available: boolean;
  readonly dr1Available: boolean;
  readonly quantAvwapActive: boolean;
}): DropdownActiveCounts {
  const mediasCount =
    (input.emasEnabled ? input.visibleMaFlags.filter(Boolean).length : 0) +
    (input.mtfEma20Enabled ? 1 : 0);
  const vwapCount =
    (input.sessionVwapActive ? 1 : 0) +
    (input.avwapEnabled ? 1 : 0) +
    (input.volumeProfileEnabled ? 1 : 0) +
    (input.volumeProfileEnabled && input.showVpNodes ? 1 : 0) +
    (input.sessionLevelsEnabled ? 1 : 0);
  const optsCount =
    (input.optionWallsEnabled ? 1 : 0) +
    (input.intradayTriggersEligible && input.intradayTriggersEnabled ? 1 : 0) +
    (input.highlightedLevelActive ? 1 : 0);
  const quantCount =
    (input.quantAvwapActive ? 1 : 0) +
    (input.dr7Available ? 1 : 0) +
    (input.dr1Available ? 1 : 0);
  return {
    medias: mediasCount,
    vwap: vwapCount,
    opts: optsCount,
    quant: quantCount,
  };
}

function formatFixedSigned(value: number | null | undefined, digits: number): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  const normalized = Object.is(value, -0) ? 0 : value;
  const sign = normalized > 0 ? '+' : '';
  return `${sign}${normalized.toFixed(digits)}`;
}

export function buildDr7HudPill(
  dto: Dr7HudInput | null | undefined,
): HudPillSummary {
  if (dto === null || dto === undefined) {
    return { prefix: 'DR-7', primary: '—', secondary: null, tone: 'muted' };
  }
  const vec = dto.familyVector;
  const observed = Number.isFinite(vec.observedFamiliesCount)
    ? Math.max(0, Math.trunc(vec.observedFamiliesCount))
    : 0;
  const applicable = Number.isFinite(vec.applicableFamiliesCount)
    ? Math.max(0, Math.trunc(vec.applicableFamiliesCount))
    : 0;
  const bull = Number.isFinite(vec.bullishFamiliesCount) ? Math.trunc(vec.bullishFamiliesCount) : 0;
  const bear = Number.isFinite(vec.bearishFamiliesCount) ? Math.trunc(vec.bearishFamiliesCount) : 0;
  const strength =
    vec.meanAvailableStrength01 !== null && Number.isFinite(vec.meanAvailableStrength01)
      ? vec.meanAvailableStrength01.toFixed(2)
      : '—';

  if (dto.status === 'ABSTAIN' || observed === 0) {
    return {
      prefix: 'DR-7',
      primary: 'ABSTAIN',
      secondary: applicable > 0 ? `(${observed}/${applicable})` : null,
      tone: 'muted',
    };
  }

  const direction = bull > bear ? 'Alcista' : bear > bull ? 'Bajista' : 'Neutro';
  const tone: HudPillTone =
    dto.status === 'DEGRADED'
      ? 'warn'
      : bull > bear
        ? 'bull'
        : bear > bull
          ? 'bear'
          : 'warn';

  return {
    prefix: 'DR-7',
    primary: `${direction} ${strength}`,
    secondary: applicable > 0 ? `(${observed}/${applicable})` : null,
    tone,
  };
}

export function buildInstitutionalHudPill(
  vm: InstitutionalHudInput,
  isArMarket: boolean,
): HudPillSummary {
  if (isArMarket) {
    return { prefix: 'Inst', primary: 'BYMA L2', secondary: 'GEX/Niveles', tone: 'cyan' };
  }
  if (!vm.available) {
    return { prefix: 'Inst', primary: '—', secondary: null, tone: 'muted' };
  }
  const gammaLabel = vm.gammaBadge.shortLabel.trim() !== '' ? vm.gammaBadge.shortLabel : '—';
  const scorePart =
    vm.dominantConfluence === 'BOUNCE'
      ? `Rev ${vm.bounceScoreFormatted}`
      : vm.dominantConfluence === 'BREAKOUT'
        ? `Brk ${vm.breakoutScoreFormatted}`
        : `Rev ${vm.bounceScoreFormatted}`;
  const tone: HudPillTone = vm.shortGammaBounceHazard
    ? 'bear'
    : vm.meanReversionContextActive
      ? 'bull'
      : 'cyan';
  return {
    prefix: 'Inst',
    primary: gammaLabel,
    secondary: scorePart,
    tone,
  };
}

export function buildDr1HudPill(
  dto: Dr1HudInput | null | undefined,
): HudPillSummary {
  if (dto === null || dto === undefined) {
    return { prefix: 'DR-1', primary: '—', secondary: null, tone: 'muted' };
  }
  if (dto.ivCollapseGuard.triggered) {
    return {
      prefix: 'DR-1',
      primary: 'Guarda OPA',
      secondary: 'VRP bloq.',
      tone: 'bear',
    };
  }
  if (dto.overallStatus === 'ABSTAIN') {
    return { prefix: 'DR-1', primary: 'ABSTAIN', secondary: null, tone: 'muted' };
  }
  const vrp = dto.vrpDual;
  if (vrp.status === 'NOT_SUPPORTED' || vrp.status === 'ABSTAIN' || vrp.status === 'BLOCKED_IV_COLLAPSE') {
    return {
      prefix: 'DR-1',
      primary: dto.universe === 'BYMA_LITE' ? 'Solo RV' : 'VRP —',
      secondary: null,
      tone: 'warn',
    };
  }
  const spreadPts =
    vrp.vrpVolSpread !== null && Number.isFinite(vrp.vrpVolSpread)
      ? formatFixedSigned(vrp.vrpVolSpread * 100, 1)
      : '—';
  const regimeMap: Readonly<Record<string, string>> = {
    RICH_IV: 'Rica',
    FAIR_IV: 'Normal',
    CHEAP_IV: 'Barata',
    UNKNOWN: '—',
  };
  const regimeLabel = regimeMap[vrp.spreadRegime] ?? '—';
  const tone: HudPillTone =
    vrp.spreadRegime === 'RICH_IV'
      ? 'warn'
      : vrp.spreadRegime === 'CHEAP_IV'
        ? 'bull'
        : 'cyan';
  return {
    prefix: 'DR-1',
    primary: `VRP ${spreadPts}`,
    secondary: regimeLabel,
    tone,
  };
}

export function buildPitDebugPayload(input: {
  readonly ticker: string;
  readonly market: 'AR' | 'US';
  readonly timeframe: string;
  readonly spot: number | null;
  readonly changePct: number | null;
  readonly nbboBid: number | null;
  readonly nbboAsk: number | null;
  readonly nbboSpreadPct: number | null;
  readonly asOfUtcSec: number | null;
  readonly keyLevels: KeyLevelsDebugInput;
  readonly exposureTraceInfo: readonly { readonly label: string; readonly text: string }[];
  readonly dr7Confluence: Dr7HudInput | null;
  readonly dr1VolatilityContext: Dr1HudInput | null;
}): Record<string, unknown> {
  return {
    ticker: input.ticker,
    market: input.market,
    timeframe: input.timeframe,
    as_of_utc_s: input.asOfUtcSec,
    spot: input.spot,
    change_pct: input.changePct,
    l1_nbbo: {
      bid: input.nbboBid,
      ask: input.nbboAsk,
      spread_pct: input.nbboSpreadPct,
    },
    key_levels: {
      poc: input.keyLevels.poc,
      vah: input.keyLevels.vah,
      val: input.keyLevels.val,
      call_wall: input.keyLevels.callWall,
      put_wall: input.keyLevels.putWall,
      zero_gamma: input.keyLevels.zeroGamma,
      atr14: input.keyLevels.atr14,
    },
    exposure_trace: input.exposureTraceInfo.map((item) => ({
      label: item.label,
      text: item.text,
    })),
    dr7_confluence: input.dr7Confluence
      ? {
          status: input.dr7Confluence.status,
          market_profile: input.dr7Confluence.marketProfile ?? null,
          emit_utc_s: input.dr7Confluence.emitUtcSec ?? null,
          observed_families: input.dr7Confluence.familyVector.observedFamiliesCount,
          applicable_families: input.dr7Confluence.familyVector.applicableFamiliesCount,
          mean_strength_01: input.dr7Confluence.familyVector.meanAvailableStrength01,
          contradiction_index: input.dr7Confluence.familyVector.contradictionIndex ?? null,
        }
      : null,
    dr1_volatility: input.dr1VolatilityContext
      ? {
          overall_status: input.dr1VolatilityContext.overallStatus,
          universe: input.dr1VolatilityContext.universe,
          as_of_utc_s: input.dr1VolatilityContext.asOfUtcSec ?? null,
          iv_collapse_triggered: input.dr1VolatilityContext.ivCollapseGuard.triggered,
          vrp_status: input.dr1VolatilityContext.vrpDual.status,
          vrp_vol_spread: input.dr1VolatilityContext.vrpDual.vrpVolSpread,
          vrp_spread_regime: input.dr1VolatilityContext.vrpDual.spreadRegime,
          cones_status: input.dr1VolatilityContext.cones?.status ?? null,
          cones_method: input.dr1VolatilityContext.cones?.method ?? null,
        }
      : null,
  };
}
