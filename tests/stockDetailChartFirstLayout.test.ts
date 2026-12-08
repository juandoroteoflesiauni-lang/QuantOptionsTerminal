import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  applyChartFirstPreset,
  buildDr1HudPill,
  buildDr7HudPill,
  buildInstitutionalHudPill,
  buildPitDebugPayload,
  closeChartFirstTransientOverlays,
  countActiveDropdownOverlays,
  createDefaultChartFirstState,
  resolveChartFirstShortcut,
  toggleChartFirstDockPinned,
  toggleChartFirstDockTab,
  type Dr1HudInput,
  type Dr7HudInput,
  type InstitutionalHudInput,
} from '../web/src/components/stock-detail/stockDetailChartFirstLayout.js';

describe('StockDetailView Chart-First layout state & HUD contracts', () => {
  it('starts in focus mode with chart at 100% viewport and transitions presets cleanly', () => {
    const initial = createDefaultChartFirstState();
    expect(initial).toEqual({
      activePreset: 'focus',
      dockOpen: false,
      dockPinned: false,
      dockTab: 'ticket',
      subPaneOpen: false,
      hudCollapsed: false,
      openDropdown: null,
      debugModalOpen: false,
    });

    const exec = applyChartFirstPreset(initial, 'exec');
    expect(exec.activePreset).toBe('exec');
    expect(exec.dockOpen).toBe(true);
    expect(exec.dockPinned).toBe(true);
    expect(exec.dockTab).toBe('ticket');
    expect(exec.subPaneOpen).toBe(false);

    const analysis = applyChartFirstPreset(exec, 'analysis');
    expect(analysis.activePreset).toBe('analysis');
    expect(analysis.dockOpen).toBe(true);
    expect(analysis.dockPinned).toBe(false);
    expect(analysis.dockTab).toBe('dr7');
    expect(analysis.subPaneOpen).toBe(true);

    const backToFocus = applyChartFirstPreset(analysis, 'focus');
    expect(backToFocus.dockOpen).toBe(false);
    expect(backToFocus.subPaneOpen).toBe(false);
  });

  it('toggles dock tabs, pinning and Escape transient dismissal correctly', () => {
    let state = createDefaultChartFirstState();
    state = toggleChartFirstDockTab(state, 'dr1');
    expect(state.dockOpen).toBe(true);
    expect(state.dockTab).toBe('dr1');
    expect(state.dockPinned).toBe(false);

    // Clicking the same active tab closes it
    state = toggleChartFirstDockTab(state, 'dr1');
    expect(state.dockOpen).toBe(false);

    // Pinned dock survives Escape while modal & dropdowns close
    state = toggleChartFirstDockTab(state, 'instit', true);
    state = { ...state, openDropdown: 'vwap', debugModalOpen: true };
    const afterEsc = closeChartFirstTransientOverlays(state);
    expect(afterEsc.openDropdown).toBeNull();
    expect(afterEsc.debugModalOpen).toBe(false);
    expect(afterEsc.dockOpen).toBe(true);

    // Unpinned overlay dock closes on Escape
    const unpinned = toggleChartFirstDockPinned(afterEsc);
    expect(unpinned.dockPinned).toBe(false);
    expect(closeChartFirstTransientOverlays(unpinned).dockOpen).toBe(false);
  });

  it('resolves keyboard shortcuts without colliding with editable fields or modifier keys', () => {
    const base = { shiftKey: false, ctrlKey: false, metaKey: false, altKey: false, isEditableTarget: false };
    expect(resolveChartFirstShortcut({ ...base, key: 'f' })).toEqual({ kind: 'PRESET', preset: 'focus' });
    expect(resolveChartFirstShortcut({ ...base, key: 'T' })).toEqual({ kind: 'PRESET', preset: 'exec' });
    expect(resolveChartFirstShortcut({ ...base, key: 'a' })).toEqual({ kind: 'PRESET', preset: 'analysis' });
    expect(resolveChartFirstShortcut({ ...base, key: 'v' })).toEqual({ kind: 'TOGGLE_SUBPANE' });
    expect(resolveChartFirstShortcut({ ...base, key: 's' })).toEqual({ kind: 'TOGGLE_DOCK_TAB', tab: 'dr7' });
    expect(resolveChartFirstShortcut({ ...base, key: 'i' })).toEqual({ kind: 'TOGGLE_DOCK_TAB', tab: 'instit' });
    expect(resolveChartFirstShortcut({ ...base, key: 'c' })).toEqual({ kind: 'TOGGLE_DOCK_TAB', tab: 'dr1' });
    expect(resolveChartFirstShortcut({ ...base, key: 'D', shiftKey: true })).toEqual({ kind: 'TOGGLE_DEBUG_MODAL' });
    expect(resolveChartFirstShortcut({ ...base, key: 'Escape' })).toEqual({ kind: 'ESCAPE' });

    // Never intercept editable inputs, Ctrl+K, / or plain d
    expect(resolveChartFirstShortcut({ ...base, key: 'f', isEditableTarget: true })).toBeNull();
    expect(resolveChartFirstShortcut({ ...base, key: 'k', ctrlKey: true })).toBeNull();
    expect(resolveChartFirstShortcut({ ...base, key: '/' })).toBeNull();
    expect(resolveChartFirstShortcut({ ...base, key: 'd' })).toBeNull();
  });

  it('keeps HUD pills strictly honest on null/NaN and surfaces real DR-7/DR-1/AVWAP summaries', () => {
    expect(buildDr7HudPill(null)).toEqual({ prefix: 'DR-7', primary: '—', secondary: null, tone: 'muted' });
    expect(buildDr1HudPill(null)).toEqual({ prefix: 'DR-1', primary: '—', secondary: null, tone: 'muted' });

    const unavailableAvwap: InstitutionalHudInput = {
      available: false,
      gammaBadge: { shortLabel: '' },
      dominantConfluence: 'BALANCED',
      bounceScoreFormatted: '—',
      breakoutScoreFormatted: '—',
      shortGammaBounceHazard: false,
      meanReversionContextActive: false,
    };
    expect(buildInstitutionalHudPill(unavailableAvwap, false).primary).toBe('—');
    expect(buildInstitutionalHudPill(unavailableAvwap, true).primary).toBe('BYMA L2');

    const positiveAvwap: InstitutionalHudInput = {
      available: true,
      gammaBadge: { shortLabel: 'Pos Gamma' },
      dominantConfluence: 'BOUNCE',
      bounceScoreFormatted: '60%',
      breakoutScoreFormatted: '40%',
      shortGammaBounceHazard: false,
      meanReversionContextActive: true,
    };
    expect(buildInstitutionalHudPill(positiveAvwap, false)).toEqual({
      prefix: 'Inst',
      primary: 'Pos Gamma',
      secondary: 'Rev 60%',
      tone: 'bull',
    });

    const dr7Dto: Dr7HudInput = {
      status: 'READY',
      familyVector: {
        observedFamiliesCount: 7,
        applicableFamiliesCount: 8,
        bullishFamiliesCount: 5,
        bearishFamiliesCount: 1,
        meanAvailableStrength01: 0.64,
      },
    };
    expect(buildDr7HudPill(dr7Dto)).toEqual({
      prefix: 'DR-7',
      primary: 'Alcista 0.64',
      secondary: '(7/8)',
      tone: 'bull',
    });

    const dr1Guarded: Dr1HudInput = {
      overallStatus: 'DEGRADED',
      universe: 'US_FULL',
      ivCollapseGuard: { triggered: true },
      vrpDual: { status: 'BLOCKED_IV_COLLAPSE', vrpVolSpread: Number.NaN, spreadRegime: 'UNKNOWN' },
    };
    expect(buildDr1HudPill(dr1Guarded)).toEqual({
      prefix: 'DR-1',
      primary: 'Guarda OPA',
      secondary: 'VRP bloq.',
      tone: 'bear',
    });

    const dr1Normal: Dr1HudInput = {
      overallStatus: 'OK',
      universe: 'US_FULL',
      ivCollapseGuard: { triggered: false },
      vrpDual: { status: 'OK', vrpVolSpread: 0.04, spreadRegime: 'FAIR_IV' },
    };
    expect(buildDr1HudPill(dr1Normal)).toEqual({
      prefix: 'DR-1',
      primary: 'VRP +4.0',
      secondary: 'Normal',
      tone: 'cyan',
    });
  });

  it('computes accurate active counts and PIT debug JSON payload without synthetic defaults', () => {
    expect(
      countActiveDropdownOverlays({
        emasEnabled: true,
        visibleMaFlags: [false, false, true, true],
        mtfEma20Enabled: false,
        sessionVwapActive: true,
        avwapEnabled: true,
        volumeProfileEnabled: true,
        showVpNodes: true,
        sessionLevelsEnabled: false,
        optionWallsEnabled: true,
        intradayTriggersEnabled: true,
        intradayTriggersEligible: true,
        highlightedLevelActive: false,
        dr7Available: true,
        dr1Available: true,
        quantAvwapActive: true,
      }),
    ).toEqual({ medias: 2, vwap: 4, opts: 2, quant: 3 });

    const payload = buildPitDebugPayload({
      ticker: 'SPY',
      market: 'US',
      timeframe: '5m',
      spot: 720.72,
      changePct: 0.92,
      nbboBid: 720.7,
      nbboAsk: 720.74,
      nbboSpreadPct: 0.006,
      asOfUtcSec: 1779912000,
      keyLevels: {
        poc: 723,
        vah: 724.5,
        val: 722.5,
        callWall: 725,
        putWall: 720,
        zeroGamma: 722.21,
        atr14: 10.15,
      },
      exposureTraceInfo: [{ label: 'OI / GEX', text: 'OPRA' }],
      dr7Confluence: null,
      dr1VolatilityContext: null,
    });
    expect(payload['ticker']).toBe('SPY');
    expect(payload['as_of_utc_s']).toBe(1779912000);
    expect(payload['dr7_confluence']).toBeNull();
    expect(payload['dr1_volatility']).toBeNull();
  });

  it('enforces UI performance hygiene (no backdrop-blur, animate-pulse/ping or localStorage) in Chart-First chrome', () => {
    const viewSrc = readFileSync(new URL('../web/src/components/StockDetailView.tsx', import.meta.url), 'utf8');
    const modalSrc = readFileSync(
      new URL('../web/src/components/stock-detail/StockDetailPitDebugModal.tsx', import.meta.url),
      'utf8',
    );
    const layoutSrc = readFileSync(
      new URL('../web/src/components/stock-detail/stockDetailChartFirstLayout.ts', import.meta.url),
      'utf8',
    );
    for (const src of [viewSrc, modalSrc, layoutSrc]) {
      expect(src).not.toMatch(/backdrop-blur-|animate-pulse|animate-ping|localStorage|sessionStorage/);
    }
    expect(viewSrc).toContain('StockDetailPitDebugModal');
    expect(viewSrc).toContain('id="qot-right-dock"');
    expect(viewSrc).toContain('compactShell');
  });
});
