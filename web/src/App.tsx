import { CompanyLogoFilters } from './components/common/CompanyLogo';
import React, { useCallback, useState, useEffect, useMemo, useRef } from 'react';
import {
  Home,
  X,
  Landmark,
  Globe,
  Activity,
  Layers,
  TrendingUp,
  BarChart2,
  GitCompare,
  ChevronDown,
  ChevronRight,
  CheckCircle2,
  CandlestickChart,
  Scale,
  Zap,
} from 'lucide-react';
import {
  AR_STOCKS,
  AR_GENERAL_PANEL_STOCKS,
  INITIAL_ALERTS,
  AlertItem,
  fmtNum,
} from './data/marketData';
import { LIBRARY_KEY, readLibrary, updateLibrary } from './presentation/instrumentLibrary';
import type { RemoteInstrument } from './presentation/instrumentCatalog';
import { startLiveRuntimePolling } from './data/liveRuntimeBridge';
import { useMarketViewScope } from './api/useMarketLiveStream';
import { parseOptionsUnderlyingKey } from './data/optionsUnderlying';
import { resolveStockDetailRoute } from './components/stock-detail/stockDetailRouting';
import { HomeDashboard } from './components/HomeDashboard';
import type { PlanningBook } from './components/options/planningDraft';
import type { OptionsSubView } from './components/OptionsModule';
import type { MonitorSubPanel } from './components/MarketModules';
import { MarketTickerBar } from './components/MarketTickerBar';
import { useFeedsHealthConnection } from './data/feedsHealthStore';
import type { OrderTicketPreset } from './components/Overlays';
import {
  createPrefetchHandlers,
  createRegisteredLazyModule,
  prefetchModule,
  schedulePostStartupIdleWarmup,
  type RoutedModuleId,
} from './perf/moduleRegistry';
import { ModuleLoadErrorBoundary } from './components/common/ModuleLoadErrorBoundary';
import {
  ModuleViewFallback,
  type FallbackLayoutVariant,
} from './components/common/ModuleViewFallback';

let marketModulesPromise: Promise<typeof import('./components/MarketModules')> | null = null;
function loadMarketModules(): Promise<typeof import('./components/MarketModules')> {
  if (marketModulesPromise === null) {
    marketModulesPromise = import('./components/MarketModules')
      .then((mod) => {
        queueMicrotask(() => {
          void LazyMonitoringModule.preload();
          void LazyMacroModule.preload();
          void LazyUSMarketModule.preload();
          void LazyBondsCurveModule.preload();
          void LazyFuturesModule.preload();
          void LazyRatiosModule.preload();
          void LazyAlertsModule.preload();
        });
        return mod;
      })
      .catch((err: unknown) => {
        marketModulesPromise = null;
        throw err;
      });
  }
  return marketModulesPromise;
}

let overlaysPromise: Promise<typeof import('./components/Overlays')> | null = null;
function loadOverlays(): Promise<typeof import('./components/Overlays')> {
  if (overlaysPromise === null) {
    overlaysPromise = import('./components/Overlays')
      .then((mod) => {
        queueMicrotask(() => {
          void LazyOrderTicketDrawer.preload();
          void LazyShortcutsModal.preload();
        });
        return mod;
      })
      .catch((err: unknown) => {
        overlaysPromise = null;
        throw err;
      });
  }
  return overlaysPromise;
}

const LazyStockDetailView = createRegisteredLazyModule('acciones', () =>
  import('./components/StockDetailView').then((m) => ({ default: m.StockDetailView })),
);
const LazyOptionsModule = createRegisteredLazyModule('opciones', () =>
  import('./components/OptionsModule').then((m) => ({ default: m.OptionsModule })),
);
const LazyGgalSpecialistModule = createRegisteredLazyModule('ggal-specialist', () =>
  import('./components/ggal/GgalSpecialistModule').then((m) => ({ default: m.GgalSpecialistModule })),
);

const LazyMonitoringModule = createRegisteredLazyModule('monitoreo', () =>
  loadMarketModules().then((m) => ({ default: m.MonitoringModule })),
);
const LazyMacroModule = createRegisteredLazyModule('macro', () =>
  loadMarketModules().then((m) => ({ default: m.MacroModule })),
);
const LazyUSMarketModule = createRegisteredLazyModule('eeuu', () =>
  loadMarketModules().then((m) => ({ default: m.USMarketModule })),
);
const LazyBondsCurveModule = createRegisteredLazyModule('bonos', () =>
  loadMarketModules().then((m) => ({ default: m.BondsCurveModule })),
);
const LazyFuturesModule = createRegisteredLazyModule('futuros', () =>
  loadMarketModules().then((m) => ({ default: m.FuturesModule })),
);
const LazyRatiosModule = createRegisteredLazyModule('relaciones', () =>
  loadMarketModules().then((m) => ({ default: m.RatiosModule })),
);
const LazyAlertsModule = createRegisteredLazyModule('alertas', () =>
  loadMarketModules().then((m) => ({ default: m.AlertsModule })),
);

const LazyAlpacaExecutionModule = createRegisteredLazyModule('ejecucion', () =>
  import('./components/execution/AlpacaExecutionModule').then(m => ({ default: m.AlpacaExecutionModule })),
);
const LazyAlpacaWindow = createRegisteredLazyModule('overlay:alpaca-exec', () =>
  import('./components/execution/AlpacaFloatingExecWindow').then(m => ({ default: m.AlpacaGlobalChrome })),
);
const LazyOrderTicketDrawer = createRegisteredLazyModule('overlay:order-ticket', () =>
  loadOverlays().then((m) => ({ default: m.OrderTicketDrawer })),
);
const LazyCommandPaletteModal = createRegisteredLazyModule('overlay:command-palette', () =>
  import('./components/InstrumentSearch'),
);
const LazyShortcutsModal = createRegisteredLazyModule('overlay:shortcuts', () =>
  loadOverlays().then((m) => ({ default: m.ShortcutsModal })),
);

type DeferredPageId = Exclude<PageId, 'inicio'>;

const SIDEBAR_PREFETCH: Record<DeferredPageId, ReturnType<typeof createPrefetchHandlers>> = {
  macro: createPrefetchHandlers('macro'),
  eeuu: createPrefetchHandlers('eeuu'),
  monitoreo: createPrefetchHandlers('monitoreo'),
  acciones: createPrefetchHandlers('acciones'),
  opciones: createPrefetchHandlers('opciones'),
  futuros: createPrefetchHandlers('futuros'),
  bonos: createPrefetchHandlers('bonos'),
  relaciones: createPrefetchHandlers('relaciones'),
  'ggal-specialist': createPrefetchHandlers('ggal-specialist'),
  ejecucion: createPrefetchHandlers('ejecucion'),
  alertas: createPrefetchHandlers('alertas'),
};

function createOptionsSubViewPrefetchHandlers(subId: OptionsSubView) {
  const base = createPrefetchHandlers('opciones');
  const subModule: RoutedModuleId | null =
    subId === 'planificacion'
      ? 'opciones:mapa'
      : subId === 'cadena'
        ? 'opciones:cadena'
        : subId === 'volatilidad'
          ? 'opciones:volatilidad'
          : null;
  if (subModule === null) return base;
  let hoverSubTimer: ReturnType<typeof setTimeout> | null = null;
  const triggerBoth = (): void => {
    void prefetchModule('opciones', 'intent').then((loaded) => {
      if (loaded) void prefetchModule(subModule, 'intent');
    });
  };
  return {
    onPointerEnter: () => {
      base.onPointerEnter();
      if (hoverSubTimer !== null) clearTimeout(hoverSubTimer);
      hoverSubTimer = setTimeout(() => {
        hoverSubTimer = null;
        triggerBoth();
      }, 60);
    },
    onPointerLeave: () => {
      base.onPointerLeave();
      if (hoverSubTimer !== null) {
        clearTimeout(hoverSubTimer);
        hoverSubTimer = null;
      }
    },
    onFocus: () => {
      base.onFocus();
      triggerBoth();
    },
  };
}

const OPTIONS_SIDEBAR_SUB_PREFETCH: Record<OptionsSubView, ReturnType<typeof createPrefetchHandlers>> = {
  planificacion: createOptionsSubViewPrefetchHandlers('planificacion'),
  spreads: createOptionsSubViewPrefetchHandlers('spreads'),
  flujo: createOptionsSubViewPrefetchHandlers('flujo'),
  cadena: createOptionsSubViewPrefetchHandlers('cadena'),
  volatilidad: createOptionsSubViewPrefetchHandlers('volatilidad'),
};

function fallbackVariantForPage(page: DeferredPageId): FallbackLayoutVariant {
  if (page === 'acciones') return 'chart-deck';
  if (page === 'ggal-specialist') return 'dual-chart';
  if (page === 'opciones') return 'options-suite';
  return 'table-grid';
}

type PageId =
  | 'inicio'
  | 'macro'
  | 'eeuu'
  | 'monitoreo'
  | 'acciones'
  | 'opciones'
  | 'futuros'
  | 'bonos'
  | 'relaciones'
  | 'ggal-specialist'
  | 'ejecucion'
  | 'alertas';

const EMPTY_TICK_FLASHES: Readonly<Record<string, 'up' | 'down' | null>> = Object.freeze({});

const LazyAlpacaTriggerToast = React.lazy(() => import('./components/execution/SemiAutoTriggerToast'));

const AlpacaGlobalMount = React.memo(function AlpacaGlobalMount({ openStation, stationVisible }: {
  readonly openStation: () => void;
  readonly stationVisible: boolean;
}) {
  const [mounted, setMounted] = useState(false);
  const [openRequest, setOpenRequest] = useState(0);
  useEffect(() => {
    const open = () => { setMounted(true); setOpenRequest(count => count + 1); };
    const timer = setTimeout(() => { setMounted(true); }, 750);
    window.addEventListener('qot:alpaca-open-ticket', open);
    return () => { clearTimeout(timer); window.removeEventListener('qot:alpaca-open-ticket', open); };
  }, []);
  if (!mounted && !stationVisible) return null;
  return <React.Suspense fallback={null}>
    <LazyAlpacaWindow.Component openStation={openStation} stationVisible={stationVisible} openRequest={openRequest} />
    <LazyAlpacaTriggerToast />
  </React.Suspense>;
});

export default function App() {
  // Estado principal de navegación
  const [activePage, setActivePage] = useState<PageId>('acciones');
  const [chartNavOpen, setChartNavOpen] = useState(false);
  const chartNavRef = useRef<HTMLDialogElement>(null);
  const isChartFirstStockDetail = activePage === 'acciones';
  const [monitorPanel, setMonitorPanel] = useState<MonitorSubPanel>('acciones');
  const [optionsSubView, setOptionsSubView] = useState<OptionsSubView>('planificacion');
  const compactOptions = activePage === 'opciones' &&
    (optionsSubView === 'spreads' || optionsSubView === 'flujo' || optionsSubView === 'cadena' || optionsSubView === 'volatilidad');
  const planningSession = useRef<PlanningBook>({});
  const [selectedTicker, setSelectedTicker] = useState<string>('AR:GGAL');
  const [selectedOptionsUnderlying, setSelectedOptionsUnderlying] = useState<string>('GGAL');

  // Estado de Shell y Diseño
  const [moduleRailCollapsed, setSidebarCollapsed] = useState(true);
  const sidebarCollapsed = !isChartFirstStockDetail && moduleRailCollapsed;
  const [monitorGroupOpen, setMonitorGroupOpen] = useState(true);
  const [optionsGroupOpen, setOptionsGroupOpen] = useState(true);
  const [theme, setTheme] = useState<'dark' | 'light'>('dark');
  const [roomy, setRoomy] = useState(() => typeof window !== 'undefined' && window.matchMedia('(min-height: 960px)').matches);
  useEffect(() => {
    const media = window.matchMedia('(min-height: 960px)');
    const sync = () => setRoomy(media.matches);
    media.addEventListener('change', sync);
    return () => media.removeEventListener('change', sync);
  }, []);
  const density = roomy ? 'normal' : 'densa';

  // Modales y Drawers
  const [commandOpen, setCommandOpen] = useState(false);
  const [chartClose, setChartClose] = useState<{ key: string; value: number } | null>(null);
  const [library, setLibrary] = useState(readLibrary);
  const [storageUnavailable, setStorageUnavailable] = useState(false);
  const previousLibrary = useRef(library);
  useEffect(() => {
    if (previousLibrary.current === library) return;
    previousLibrary.current = library;
    try {
      localStorage.setItem(LIBRARY_KEY, JSON.stringify(library));
      setStorageUnavailable(false);
    } catch {
      setStorageUnavailable(true);
    }
  }, [library]);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [shortcutsEverOpened, setShortcutsEverOpened] = useState(false);
  const [orderDrawerOpen, setOrderDrawerOpen] = useState(false);
  const [orderDrawerEverOpened, setOrderDrawerEverOpened] = useState(false);
  const [orderPreset, setOrderPreset] = useState<OrderTicketPreset | null>(null);

  useEffect(() => {
    if (shortcutsOpen) setShortcutsEverOpened(true);
  }, [shortcutsOpen]);
  useEffect(() => {
    if (orderDrawerOpen) setOrderDrawerEverOpened(true);
  }, [orderDrawerOpen]);
  useEffect(() => schedulePostStartupIdleWarmup(), []);

  // Estado de conectividad/warmup ligero (sin precios calientes en el árbol raíz)
  useFeedsHealthConnection();

  const viewScope = useMemo((): {
    readonly view: string;
    readonly focusSymbol: string | null;
    readonly focusMarket: 'AR' | 'US' | null;
  } => {
    if (activePage === 'acciones') {
      const cleanRaw = selectedTicker.trim().toUpperCase() || 'GGAL';
      const route = resolveStockDetailRoute({
        rawTicker: cleanRaw,
        isArLocalSymbol:
          AR_STOCKS.some((stock) => stock.ticker === cleanRaw) ||
          AR_GENERAL_PANEL_STOCKS.some((stock) => stock.ticker === cleanRaw),
      });
      return {
        view: 'stock_detail',
        focusSymbol: route?.providerSymbol ?? cleanRaw,
        focusMarket: route?.market ?? 'AR',
      };
    }
    if (activePage === 'opciones') {
      const sel = parseOptionsUnderlyingKey(selectedOptionsUnderlying);
      return {
        view: 'options',
        focusSymbol: sel.symbol,
        focusMarket: sel.market,
      };
    }
    if (activePage === 'ggal-specialist') {
      return { view: 'ggal_specialist', focusSymbol: 'GGAL', focusMarket: 'AR' };
    }
    if (activePage === 'monitoreo') {
      return { view: 'monitoring', focusSymbol: null, focusMarket: 'AR' };
    }
    if (activePage === 'eeuu') {
      return { view: 'us_market', focusSymbol: null, focusMarket: 'US' };
    }
    if (activePage === 'inicio') {
      return { view: 'home', focusSymbol: null, focusMarket: null };
    }
    return { view: activePage, focusSymbol: null, focusMarket: null };
  }, [activePage, selectedOptionsUnderlying, selectedTicker]);

  useMarketViewScope(viewScope.view, viewScope.focusSymbol, viewScope.focusMarket);

  const [alerts, setAlerts] = useState<AlertItem[]>(INITIAL_ALERTS);
  const [toastMessage, setToastMessage] = useState<string | null>(null);

  // Sincronizar atributo data-theme
  useEffect(() => {
    if (theme === 'light') {
      document.documentElement.setAttribute('data-theme', 'light');
    } else {
      document.documentElement.removeAttribute('data-theme');
    }
  }, [theme]);

  useEffect(() => {
    return startLiveRuntimePolling(true);
  }, []);

  // Atajos de teclado globales (Ctrl+K, N, [, ?)
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName;
      const isInput = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setChartNavOpen(false);
        setCommandOpen((v) => !v);
        return;
      }
      if (isInput || commandOpen || (e.target as HTMLElement)?.isContentEditable) return;

      if (e.key === '/') {
        e.preventDefault();
        setChartNavOpen(false);
        setCommandOpen(true);
      } else if (e.key.toLowerCase() === 'n') {
        e.preventDefault();
        setChartNavOpen(false);
        setOrderDrawerOpen(true);
      } else if (e.key === '[') {
        e.preventDefault();
        if (isChartFirstStockDetail) setChartNavOpen(v => !v);
        else setSidebarCollapsed(v => !v);
      } else if (e.key === '?') {
        e.preventDefault();
        setChartNavOpen(false);
        setShortcutsOpen((v) => !v);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [commandOpen, isChartFirstStockDetail]);

  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (toastTimer.current !== null) clearTimeout(toastTimer.current);
  }, []);

  const showToast = useCallback((msg: string) => {
    setToastMessage(msg);
    if (toastTimer.current !== null) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => {
      toastTimer.current = null;
      setToastMessage(null);
    }, 4_200);
  }, []);

  const handleOpenOrderTicket = useCallback((preset: OrderTicketPreset) => {
    setOrderPreset(preset);
    setOrderDrawerOpen(true);
  }, []);

  const handleSelectStockDetail = useCallback((ticker: string, info?: RemoteInstrument) => {
    setLibrary(prev => updateLibrary(prev, 'visit', ticker, info));
    setSelectedTicker(ticker);
    setActivePage('acciones');
  }, []);

  const selectUnderlying = useCallback((key: string, info?: RemoteInstrument) => {
    const { canonicalKey } = parseOptionsUnderlyingKey(key);
    setLibrary(prev => updateLibrary(prev, 'visit', canonicalKey, info));
    setSelectedOptionsUnderlying(key);
  }, []);

  const handleToggleSidebar = useCallback(() => setSidebarCollapsed((v) => !v), []);
  const handleOpenCommandPalette = useCallback(() => { setChartNavOpen(false); setCommandOpen(true); }, []);
  const handleOpenAlerts = useCallback(() => setActivePage('alertas'), []);
  const handleOpenShortcuts = useCallback(() => setShortcutsOpen(true), []);
  const handleToggleTheme = useCallback(() => setTheme((t) => t === 'dark' ? 'light' : 'dark'), []);
  const openExecutionStation = useCallback(() => { setActivePage('ejecucion'); }, []);
  const handleNavigate = useCallback((page: string) => {
    if (page === 'inicio' || Object.prototype.hasOwnProperty.call(SIDEBAR_PREFETCH, page)) {
      setActivePage(page as PageId);
    }
  }, []);
  const handleGoToOptions = useCallback((ticker: string, subView?: OptionsSubView) => {
    setSelectedOptionsUnderlying(ticker);
    if (subView) setOptionsSubView(subView);
    setActivePage('opciones');
  }, []);
  const handleBackToMonitor = useCallback(() => {
    setMonitorPanel('acciones');
    setActivePage('monitoreo');
  }, []);

  const routePathLabel: Record<PageId, string> = {
    inicio: '/inicio',
    macro: '/macro/argentina',
    eeuu: '/eeuu/wall-street',
    monitoreo: `/monitoreo/${monitorPanel}`,
    acciones: `/acciones/${selectedTicker}`,
    opciones: `/opciones/${selectedOptionsUnderlying}/${optionsSubView}`,
    futuros: '/futuros',
    bonos: '/bonos/curva-soberana',
    relaciones: '/relaciones',
    'ggal-specialist': '/ar/ggal-specialist',
    ejecucion: '/ejecucion',
    alertas: '/alertas',
  };

  const pageTitleMap: Record<PageId, string> = {
    inicio: 'Inicio · Panorama de mercado',
    macro: 'Macro Argentina y Condiciones Globales',
    eeuu: 'Mercado EE.UU. · S&P 500, VIX y Paridad CEDEARs',
    monitoreo: `Monitoreo · ${
      monitorPanel === 'acciones'
        ? 'Acciones Líderes'
        : monitorPanel === 'bonos'
        ? 'Bonos y Letras'
        : monitorPanel === 'cedears'
        ? 'CEDEARs y ADRs'
        : 'Cauciones por Plazo'
    }`,
    acciones: `Ficha Técnica · ${selectedTicker} (Contado, ADR, 5 Puntas y VWAP)`,
    opciones: `Opciones · ${selectedOptionsUnderlying} (${optionsSubView.toUpperCase()})`,
    futuros: 'Futuros Rofex DLR y Sintéticos USD',
    bonos: 'Bonos Soberanos · Curva TIR vs. Duration',
    relaciones: 'Relaciones y Arbitraje Estadístico (Z-Score)',
    'ggal-specialist': 'GGAL Specialist · Dual BYMA / ADR / OPRA / IAMC',
    ejecucion: 'Ejecución',
    alertas: 'Centro de Alertas Cuantitativas',
  };

  useEffect(() => {
    if (!isChartFirstStockDetail) {
      setChartNavOpen(false);
      return;
    }
    const dialog = chartNavRef.current;
    if (!chartNavOpen || !dialog) return;
    dialog.showModal();
    return () => dialog.close();
  }, [chartNavOpen, isChartFirstStockDetail]);

  const navigation = (
        <aside
          data-collapsed={sidebarCollapsed}
          className={`qot-main-nav ${
            sidebarCollapsed ? 'w-[64px]' : 'w-[232px]'
          } shrink-0 bg-[var(--bg-sidebar)] border-r border-[var(--border-subtle)] flex flex-col justify-between ${
            isChartFirstStockDetail ? 'p-1.5 overflow-y-auto' : 'p-2.5'
          } transition-all duration-200 select-none`}
        >
          <div className="space-y-1">
            {/* Árbol de Navegación (14 módulos) */}
            <nav aria-label="Módulos de la terminal" className="space-y-0.5 text-[12px]">
              {/* Inicio */}
              <button
                type="button"
                onClick={() => setActivePage('inicio')}
                aria-label="Inicio"
                aria-current={activePage === 'inicio' ? 'page' : undefined}
                className={`w-full flex items-center gap-2.5 px-2.5 py-2 rounded-[8px] font-semibold transition-colors cursor-pointer ${
                  activePage === 'inicio'
                    ? 'bg-[var(--accent-subtle)] text-[var(--text-primary)] border border-[var(--accent-primary)]/50'
                    : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--surface-2)]'
                }`}
              >
                <Home className="w-4 h-4 shrink-0 text-[var(--accent-primary)]" />
                {!sidebarCollapsed && <span>Inicio</span>}
              </button>

              {/* Macro */}
              <button
                type="button"
                onClick={() => setActivePage('macro')}
                aria-label="Macro (AR · Mundo)"
                aria-current={activePage === 'macro' ? 'page' : undefined}
                {...SIDEBAR_PREFETCH.macro}
                className={`w-full flex items-center gap-2.5 px-2.5 py-2 rounded-[8px] font-semibold transition-colors cursor-pointer ${
                  activePage === 'macro'
                    ? 'bg-[var(--accent-subtle)] text-[var(--text-primary)] border border-[var(--accent-primary)]/50'
                    : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--surface-2)]'
                }`}
              >
                <Landmark className="w-4 h-4 shrink-0 text-[#4BA3FF]" />
                {!sidebarCollapsed && <span>Macro (AR · Mundo)</span>}
              </button>

              {/* Mercado EE.UU. */}
              <button
                type="button"
                onClick={() => setActivePage('eeuu')}
                aria-label="Mercado EE.UU."
                aria-current={activePage === 'eeuu' ? 'page' : undefined}
                {...SIDEBAR_PREFETCH.eeuu}
                className={`w-full flex items-center gap-2.5 px-2.5 py-2 rounded-[8px] font-semibold transition-colors cursor-pointer ${
                  activePage === 'eeuu'
                    ? 'bg-[var(--accent-subtle)] text-[var(--text-primary)] border border-[var(--accent-primary)]/50'
                    : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--surface-2)]'
                }`}
              >
                <Globe className="w-4 h-4 shrink-0 text-[#2EDC7E]" />
                {!sidebarCollapsed && <span>Mercado EE.UU.</span>}
              </button>

              {/* Grupo Plegable: Monitoreo ▾ */}
              <div>
                <button
                  type="button"
                  onClick={() => {
                    setActivePage('monitoreo');
                    if (!sidebarCollapsed) setMonitorGroupOpen((v) => !v);
                  }}
                  aria-label="Monitor de mercados"
                  aria-current={activePage === 'monitoreo' ? 'page' : undefined}
                  {...SIDEBAR_PREFETCH.monitoreo}
                  className={`w-full flex items-center justify-between px-2.5 py-2 rounded-[8px] font-semibold transition-colors cursor-pointer ${
                    activePage === 'monitoreo'
                      ? 'bg-[var(--accent-subtle)] text-[var(--text-primary)] border border-[var(--accent-primary)]/50'
                      : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--surface-2)]'
                  }`}
                >
                  <span className="flex items-center gap-2.5">
                    <Activity className="w-4 h-4 shrink-0 text-[#F5B544]" />
                    {!sidebarCollapsed && <span>Monitoreo</span>}
                  </span>
                  {!sidebarCollapsed &&
                    (monitorGroupOpen ? (
                      <ChevronDown className="w-3.5 h-3.5" />
                    ) : (
                      <ChevronRight className="w-3.5 h-3.5" />
                    ))}
                </button>
                {!sidebarCollapsed && monitorGroupOpen && (
                  <div className="pl-7 pr-1 py-1 space-y-0.5">
                    {(
                      [
                        { id: 'acciones', label: 'Acciones' },
                        { id: 'bonos', label: 'Bonos y letras' },
                        { id: 'cedears', label: 'CEDEARs' },
                        { id: 'cauciones', label: 'Cauciones' },
                      ] as const
                    ).map((sub) => (
                      <button
                        key={sub.id}
                        type="button"
                        onClick={() => {
                          setMonitorPanel(sub.id);
                          setActivePage('monitoreo');
                        }}
                        {...SIDEBAR_PREFETCH.monitoreo}
                        className={`w-full text-left px-2.5 py-1 rounded-[6px] text-[11px] font-medium cursor-pointer ${
                          activePage === 'monitoreo' && monitorPanel === sub.id
                            ? 'text-[var(--accent-primary)] font-bold bg-[var(--surface-2)]'
                            : 'text-[var(--text-tertiary)] hover:text-[var(--text-primary)]'
                        }`}
                      >
                        {sub.label}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {/* Detalle de Acción */}
              <button
                type="button"
                onClick={() => { setChartNavOpen(false); setActivePage('acciones'); }}
                aria-label="Detalle de acción"
                aria-current={activePage === 'acciones' ? 'page' : undefined}
                {...SIDEBAR_PREFETCH.acciones}
                className={`w-full flex items-center justify-between px-2.5 py-2 rounded-[8px] font-semibold transition-colors cursor-pointer ${
                  activePage === 'acciones'
                    ? 'bg-[var(--accent-subtle)] text-[var(--text-primary)] border border-[var(--accent-primary)]/50'
                    : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--surface-2)]'
                }`}
              >
                <span className="flex items-center gap-2.5">
                  <CandlestickChart className="w-4 h-4 shrink-0 text-[#34D3C7]" />
                  {!sidebarCollapsed && <span>Detalle de acción</span>}
                </span>
                {!sidebarCollapsed && (
                  <span className="text-[10px] font-mono-num px-1.5 py-0.2 rounded bg-[var(--surface-3)] text-[var(--text-secondary)]">
                    {selectedTicker}
                  </span>
                )}
              </button>

              {/* Grupo Plegable: Opciones ▾ (6 vistas) */}
              <div>
                <button
                  type="button"
                  onClick={() => {
                    setActivePage('opciones');
                    if (!sidebarCollapsed) setOptionsGroupOpen((v) => !v);
                  }}
                  aria-label="Opciones"
                  aria-current={activePage === 'opciones' ? 'page' : undefined}
                  {...SIDEBAR_PREFETCH.opciones}
                  className={`w-full flex items-center justify-between px-2.5 py-2 rounded-[8px] font-semibold transition-colors cursor-pointer ${
                    activePage === 'opciones'
                      ? 'bg-[var(--accent-subtle)] text-[var(--text-primary)] border border-[var(--accent-primary)]/50'
                      : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--surface-2)]'
                  }`}
                >
                  <span className="flex items-center gap-2.5">
                    <Layers className="w-4 h-4 shrink-0 text-[#4BA3FF]" />
                    {!sidebarCollapsed && <span>Opciones</span>}
                  </span>
                  {!sidebarCollapsed &&
                    (optionsGroupOpen ? (
                      <ChevronDown className="w-3.5 h-3.5" />
                    ) : (
                      <ChevronRight className="w-3.5 h-3.5" />
                    ))}
                </button>
                {!sidebarCollapsed && optionsGroupOpen && (
                  <div className="pl-7 pr-1 py-1 space-y-0.5">
                    {(
                      [
                        { id: 'planificacion', label: 'Planificación' },
                        { id: 'spreads', label: 'Spreads' },
                        { id: 'flujo', label: 'Flujo' },
                        { id: 'cadena', label: 'Cadena completa' },
                        { id: 'volatilidad', label: 'Volatilidad' },
                      ] as const
                    ).map((sub) => (
                      <button
                        key={sub.id}
                        type="button"
                        onClick={() => {
                          setOptionsSubView(sub.id);
                          setActivePage('opciones');
                        }}
                        {...OPTIONS_SIDEBAR_SUB_PREFETCH[sub.id]}
                        className={`w-full text-left px-2.5 py-1 rounded-[6px] text-[11px] font-medium cursor-pointer ${
                          activePage === 'opciones' && optionsSubView === sub.id
                            ? 'text-[#4BA3FF] font-bold bg-[var(--surface-2)]'
                            : 'text-[var(--text-tertiary)] hover:text-[var(--text-primary)]'
                        }`}
                      >
                        {sub.label}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {/* Futuros */}
              <button
                type="button"
                onClick={() => setActivePage('futuros')}
                aria-label="Futuros"
                aria-current={activePage === 'futuros' ? 'page' : undefined}
                {...SIDEBAR_PREFETCH.futuros}
                className={`w-full flex items-center gap-2.5 px-2.5 py-2 rounded-[8px] font-semibold transition-colors cursor-pointer ${
                  activePage === 'futuros'
                    ? 'bg-[var(--accent-subtle)] text-[var(--text-primary)] border border-[var(--accent-primary)]/50'
                    : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--surface-2)]'
                }`}
              >
                <TrendingUp className="w-4 h-4 shrink-0 text-[#E5558F]" />
                {!sidebarCollapsed && <span>Futuros</span>}
              </button>

              {/* Bonos */}
              <button
                type="button"
                onClick={() => setActivePage('bonos')}
                aria-label="Curva de bonos"
                aria-current={activePage === 'bonos' ? 'page' : undefined}
                {...SIDEBAR_PREFETCH.bonos}
                className={`w-full flex items-center gap-2.5 px-2.5 py-2 rounded-[8px] font-semibold transition-colors cursor-pointer ${
                  activePage === 'bonos'
                    ? 'bg-[var(--accent-subtle)] text-[var(--text-primary)] border border-[var(--accent-primary)]/50'
                    : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--surface-2)]'
                }`}
              >
                <BarChart2 className="w-4 h-4 shrink-0 text-[#2EDC7E]" />
                {!sidebarCollapsed && <span>Bonos (renta fija)</span>}
              </button>

              {/* Relaciones */}
              <button
                type="button"
                onClick={() => setActivePage('relaciones')}
                aria-label="Relaciones"
                aria-current={activePage === 'relaciones' ? 'page' : undefined}
                {...SIDEBAR_PREFETCH.relaciones}
                className={`w-full flex items-center gap-2.5 px-2.5 py-2 rounded-[8px] font-semibold transition-colors cursor-pointer ${
                  activePage === 'relaciones'
                    ? 'bg-[var(--accent-subtle)] text-[var(--text-primary)] border border-[var(--accent-primary)]/50'
                    : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--surface-2)]'
                }`}
              >
                <GitCompare className="w-4 h-4 shrink-0 text-[#FF8A4C]" />
                {!sidebarCollapsed && <span>Relaciones</span>}
              </button>

              {/* GGAL Specialist */}
              <button
                type="button"
                onClick={() => setActivePage('ggal-specialist')}
                aria-label="GGAL Specialist"
                aria-current={activePage === 'ggal-specialist' ? 'page' : undefined}
                {...SIDEBAR_PREFETCH['ggal-specialist']}
                className={`w-full flex items-center justify-between px-2.5 py-2 rounded-[8px] font-semibold transition-colors cursor-pointer ${
                  activePage === 'ggal-specialist'
                    ? 'bg-[var(--accent-subtle)] text-[var(--text-primary)] border border-[var(--accent-primary)]/50'
                    : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--surface-2)]'
                }`}
              >
                <span className="flex items-center gap-2.5">
                  <Scale className="w-4 h-4 shrink-0 text-[#8B7CF6]" />
                  {!sidebarCollapsed && <span>GGAL Specialist</span>}
                </span>
                {!sidebarCollapsed && (
                  <span className="text-[9.5px] font-mono-num px-1.5 py-0.2 rounded bg-[#211B3A] text-[#C4B5FD]">
                    AR·US
                  </span>
                )}
              </button>
              <button type="button" onClick={openExecutionStation} {...SIDEBAR_PREFETCH.ejecucion}
                aria-label="Ejecución" aria-current={activePage === 'ejecucion' ? 'page' : undefined}
                className={'flex w-full items-center gap-2.5 rounded-[8px] px-2.5 py-2 font-semibold cursor-pointer ' +
                  (activePage === 'ejecucion' ? 'bg-[var(--accent-subtle)] text-[var(--text-primary)]' :
                    'text-[var(--text-secondary)] hover:bg-[var(--surface-2)] hover:text-[var(--text-primary)]')}>
                <Zap className="h-4 w-4 shrink-0 text-sky-400" />
                {!sidebarCollapsed && <span>Ejecución</span>}
              </button>
            </nav>
          </div>
        </aside>
  );

  return (
    <div
      className={`${
        isChartFirstStockDetail ? 'qot-terminal qot-app-chart' : 'min-h-screen'
      } flex flex-col bg-[var(--bg-app)] text-[var(--text-primary)]`}
      data-immersive={isChartFirstStockDetail}
      data-compact-options={compactOptions || undefined}
      data-planning={activePage === 'opciones' && optionsSubView === 'planificacion' || undefined}
    >
      <CompanyLogoFilters />
      <a href="#qot-main" className="qot-skip-link">Ir al contenido principal</a>
      {/* BARRA SUPERIOR DE MERCADO CON MARQUEE INFINITO (`MarketTickerBar`) */}
      <MarketTickerBar
        chartActive={isChartFirstStockDetail}
        sidebarCollapsed={sidebarCollapsed}
        onToggleSidebar={handleToggleSidebar}
        onSelectTicker={handleSelectStockDetail}
        onOpenCommandPalette={handleOpenCommandPalette}
        onOpenAlerts={handleOpenAlerts}
        hasUnreadAlerts={alerts.some((a) => a.status === 'Disparada')}
        theme={theme}
        onToggleTheme={handleToggleTheme}
        onOpenShortcuts={handleOpenShortcuts}
      />


      {/* CUERPO PRINCIPAL: NAVEGACIÓN (flotante en Detalle de acción) + CONTENIDO */}
      <div className={`flex-1 flex min-h-0 ${isChartFirstStockDetail ? 'overflow-hidden' : ''}`}>
        {isChartFirstStockDetail ? (
          <dialog ref={chartNavRef} id="qot-navigation" className="qot-chart-navigation" aria-label="Navegación"
            onCancel={() => setChartNavOpen(false)}
            onClick={event => { if (event.target === event.currentTarget) setChartNavOpen(false); }}>
            <div className="qot-nav-heading">
              <span>Terminal</span>
              <button type="button" className="qot-control" aria-label="Cerrar navegación"
                onClick={() => setChartNavOpen(false)}><X size={16} /></button>
            </div>
            {navigation}
          </dialog>
        ) : navigation}

        {/* CONTENIDO CENTRAL (Chart-First 100% viewport en Detalle de Acción; max-width 1680 px en el resto) */}
        <main
          id="qot-main"
          tabIndex={-1}
          className={
            isChartFirstStockDetail
              ? 'flex-1 min-w-0 min-h-0 p-0 overflow-hidden flex flex-col'
              : 'flex-1 min-w-0 p-4 md:p-6 overflow-y-auto'
          }
        >
          <div
            className={
              isChartFirstStockDetail
                ? 'h-full min-h-0 w-full flex flex-col overflow-hidden'
                : 'max-w-[1680px] mx-auto space-y-4'
            }
          >
            {/* Cabecera contextual de ruta (oculta en modo Chart-First) */}
            {!isChartFirstStockDetail && (
              <div className={compactOptions
                ? 'sr-only' : 'flex flex-wrap items-center justify-between gap-2 pb-1'}>
                <div>
                  <div className="flex items-center gap-2 text-[11px] font-mono-num text-[var(--text-tertiary)]">
                    <span>Quant Core</span>
                    <span>/</span>
                    <span className="text-[var(--accent-primary)]">{routePathLabel[activePage]}</span>
                  </div>
                  <h1 className="text-[20px] md:text-[24px] font-extrabold tracking-tight text-[var(--text-primary)]">
                    {pageTitleMap[activePage]}
                  </h1>
                </div>
              </div>
            )}

            {/* Renderizado del módulo activo */}
            {activePage === 'inicio' ? (
              <HomeDashboard
                tickFlashes={EMPTY_TICK_FLASHES}
                onSelectStock={handleSelectStockDetail}
                onNavigate={handleNavigate}
              />
            ) : (
              <ModuleLoadErrorBoundary
                moduleId={activePage}
                resetKey={activePage}
                variant={fallbackVariantForPage(activePage)}
              >
                <React.Suspense
                  fallback={
                    <ModuleViewFallback
                      moduleId={activePage}
                      variant={fallbackVariantForPage(activePage)}
                    />
                  }
                >
                  <div
                    data-qot-module-ready={activePage}
                    className={isChartFirstStockDetail ? 'h-full min-h-0 flex flex-col overflow-hidden' : undefined}
                  >
                    {activePage === 'monitoreo' && (
                      <LazyMonitoringModule.Component
                        subPanel={monitorPanel}
                        onSelectSubPanel={setMonitorPanel}
                        density={density}
                        tickFlashes={EMPTY_TICK_FLASHES}
                        onSelectStock={handleSelectStockDetail}
                      />
                    )}

                    {activePage === 'acciones' && (
                      <LazyStockDetailView.Component
                        onShowNavigation={() => setChartNavOpen(true)}
                        navigationOpen={chartNavOpen}
                        onToggleTheme={handleToggleTheme}
                        ticker={selectedTicker}
                        onSelectTicker={handleSelectStockDetail}
                        selectorOpen={commandOpen}
                        onSearchClosePrice={setChartClose}
                        onOpenSearch={handleOpenCommandPalette}
                        instrument={library.metadata.find(item => item.market + ':' + item.symbol === selectedTicker)}
                        onGoToOptions={handleGoToOptions}
                        onBackToMonitor={handleBackToMonitor}
                        onOpenOrderTicket={handleOpenOrderTicket}
                      />
                    )}

                    {activePage === 'opciones' && (
                      <LazyOptionsModule.Component
                        planningSession={planningSession}
                        activeSubView={optionsSubView}
                        onSelectSubView={setOptionsSubView}
                        selectedUnderlying={selectedOptionsUnderlying}
                        onSelectUnderlying={selectUnderlying}
                        onOpenSearch={handleOpenCommandPalette}
                        favoriteKeys={library.favorites}
                        density={density}
                        onSelectStock={handleSelectStockDetail}
                        onOpenOrderTicket={handleOpenOrderTicket}
                      />
                    )}

                    {activePage === 'macro' && <LazyMacroModule.Component />}
                    {activePage === 'eeuu' && (
                      <LazyUSMarketModule.Component
                        onSelectStock={handleSelectStockDetail}
                        onOpenOptions={(symbol) => handleGoToOptions(`US:${symbol}`, 'spreads')}
                      />
                    )}
                    {activePage === 'bonos' && <LazyBondsCurveModule.Component />}
                    {activePage === 'futuros' && <LazyFuturesModule.Component />}
                    {activePage === 'relaciones' && <LazyRatiosModule.Component onSelectStock={handleSelectStockDetail} />}
                    {activePage === 'ggal-specialist' && (
                      <LazyGgalSpecialistModule.Component onOpenOrderTicket={handleOpenOrderTicket} />
                    )}
                    {activePage === 'ejecucion' && <LazyAlpacaExecutionModule.Component />}
                    {activePage === 'alertas' && (
                      <LazyAlertsModule.Component
                        onSelectStock={handleSelectStockDetail}
                        alerts={alerts}
                        onAddAlert={(newAlert) => {
                          setAlerts((prev) => [newAlert, ...prev]);
                          showToast(`Alerta creada para ${newAlert.ticker} (${newAlert.target})`);
                        }}
                      />
                    )}
                  </div>
                </React.Suspense>
              </ModuleLoadErrorBoundary>
            )}
          </div>
        </main>
      </div>

      <AlpacaGlobalMount openStation={openExecutionStation} stationVisible={activePage === 'ejecucion'} />

      {/* DRAWER DE TICKET DE ORDEN (380 px) */}
      {(orderDrawerEverOpened || orderDrawerOpen) && (
        <React.Suspense fallback={null}>
          <LazyOrderTicketDrawer.Component
            open={orderDrawerOpen}
            preset={orderPreset}
            onClose={() => setOrderDrawerOpen(false)}
            onSubmitOrder={(ord) => {
              showToast(
                `Orden simulada enviada: ${ord.side.toUpperCase()} ${ord.qty} ${ord.ticker} @ $ ${fmtNum(
                  ord.price,
                  2
                )} (${ord.settlement})`
              );
            }}
          />
        </React.Suspense>
      )}

      {/* PALETA DE COMANDOS (CTRL K) */}
      {commandOpen && (
        <React.Suspense fallback={null}>
          <LazyCommandPaletteModal.Component
            library={library}
            chartClose={activePage === 'acciones' ? chartClose : null}
            storageUnavailable={storageUnavailable}
            onStar={(key, item) => setLibrary(prev => updateLibrary(prev, 'star', key, item))}
            selectedKey={activePage === 'opciones' ? parseOptionsUnderlyingKey(selectedOptionsUnderlying).canonicalKey : selectedTicker}
            onUnderlying={activePage === 'opciones' ? selectUnderlying : undefined}
            onClose={() => setCommandOpen(false)}
            onSelectStock={handleSelectStockDetail}
            onNavigate={handleNavigate}
            onOpenNewOrder={() => setOrderDrawerOpen(true)}
            onToggleTheme={handleToggleTheme}
          />
        </React.Suspense>
      )}

      {/* MODAL DE ATAJOS (?) */}
      {(shortcutsEverOpened || shortcutsOpen) && (
        <React.Suspense fallback={null}>
          <LazyShortcutsModal.Component open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} />
        </React.Suspense>
      )}

      {/* TOAST DE CONFIRMACIÓN */}
      {toastMessage && (
        <div
          className="fixed bottom-5 right-5 z-50 flex items-center gap-2.5 px-4 py-3 rounded-[12px] bg-[#0E2F20] border border-[#2EDC7E] text-white text-[13px] font-semibold"
          style={{ boxShadow: 'var(--elev-3)' }}
        >
          <CheckCircle2 className="w-4 h-4 text-[#2EDC7E] shrink-0" />
          <span>{toastMessage}</span>
        </div>
      )}
    </div>
  );
}
