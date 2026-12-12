import React, { useCallback, useEffect, useState, useSyncExternalStore, memo } from 'react';
import {
  PanelLeftClose,
  PanelLeftOpen,
  Search,
  Bell,
  Sun,
  Moon,
  HelpCircle,
} from 'lucide-react';
import { subscribeLiveTickerUpdates, type LiveTickerUpdate } from '../data/liveRuntimeBridge';
import {
  formatExtendedSessionBadge,
  getAtomicMarketQuote,
  getMarketStreamFxSnapshot,
  setVisibleMarketSymbols,
  subscribeAtomicQuoteValue,
  subscribeMarketLiveFx,
  tickFlashClass,
  useMarketStreamConnection,
  type LiveUsSessionPhase,
  type MarketLiveQuote,
} from '../api/useMarketLiveStream';
import { formatMarketTime, nysePhaseAt } from '../presentation/marketTime';
import { CompanyLogo } from './common/CompanyLogo';
import { useFeedsBadgeSummary } from '../data/feedsHealthStore';
import {
  createPrefetchHandlers,
  createRegisteredLazyModule,
} from '../perf/moduleRegistry';

const LazyFeedsHealthDrawer = createRegisteredLazyModule('overlay:feeds-health', () =>
  import('./FeedsHealthDrawer').then((m) => ({ default: m.FeedsHealthDrawer })),
);
const FEEDS_PREFETCH_HANDLERS = createPrefetchHandlers('overlay:feeds-health');
const CMD_PREFETCH_HANDLERS = createPrefetchHandlers('overlay:command-palette');
const SHORTCUTS_PREFETCH_HANDLERS = createPrefetchHandlers('overlay:shortcuts');

/* ============================================================================
   1. INTERFACES Y TIPOS ESTRICTOS
   ============================================================================ */
export type TickerCategory =
  | 'MACRO_ETF'
  | 'VOLATILITY_YIELD'
  | 'TOP_GAINER'
  | 'TOP_LOSER'
  | 'RISK_ON_FX';

export interface TickerItem {
  id: string;
  symbol: string;
  market: 'AR' | 'US' | null;
  providerSymbol?: string;
  displayName: string;
  category: TickerCategory;
  categoryTag?: string;
  price: number;
  changePct: number;
  decimals: number;
  prefix?: string;
  suffix?: string;
  lastTickDir?: 'up' | 'down' | null;
  lastTickTs?: number;
  sessionPhase?: LiveUsSessionPhase | null;
}

export interface MarketTickerBarProps {
  sidebarCollapsed?: boolean;
  onToggleSidebar?: () => void;
  onSelectTicker?: (symbol: string) => void;
  onOpenCommandPalette?: () => void;
  onOpenAlerts?: () => void;
  hasUnreadAlerts?: boolean;
  theme?: 'dark' | 'light';
  onToggleTheme?: () => void;
  onOpenShortcuts?: () => void;
  marqueeDurationSeconds?: number;
  liveFeedEnabled?: boolean;
  chartActive?: boolean;
}

/* ============================================================================
   2. CATÁLOGO BASE DEL MARQUEE (VALORES INICIALES EN NaN HASTA CARGAR FEED REAL)
   ============================================================================ */
const INITIAL_TICKER_ITEMS: TickerItem[] = [
  { id: 'SPY', market: 'US', symbol: 'SPY', displayName: 'S&P 500 ETF', category: 'MACRO_ETF', price: Number.NaN, changePct: Number.NaN, decimals: 2, prefix: '$' },
  { id: 'QQQ', market: 'US', symbol: 'QQQ', displayName: 'Nasdaq 100', category: 'MACRO_ETF', price: Number.NaN, changePct: Number.NaN, decimals: 2, prefix: '$' },
  { id: 'IWM', market: 'US', symbol: 'IWM', displayName: 'Russell 2000', category: 'MACRO_ETF', price: Number.NaN, changePct: Number.NaN, decimals: 2, prefix: '$' },
  { id: 'DIA', market: 'US', symbol: 'DIA', displayName: 'Dow Jones ETF', category: 'MACRO_ETF', price: Number.NaN, changePct: Number.NaN, decimals: 2, prefix: '$' },
  { id: 'VIX', market: 'US', providerSymbol: 'I:VIX', symbol: 'VIX', displayName: 'Volatilidad 30d', category: 'VOLATILITY_YIELD', price: Number.NaN, changePct: Number.NaN, decimals: 2 },
  { id: 'SUPV', market: 'AR', symbol: 'SUPV', displayName: 'Banco Supervielle', category: 'TOP_GAINER', price: Number.NaN, changePct: Number.NaN, decimals: 2, prefix: '$' },
  { id: 'GGAL', market: 'AR', symbol: 'GGAL', displayName: 'Grupo Galicia', category: 'TOP_GAINER', price: Number.NaN, changePct: Number.NaN, decimals: 2, prefix: '$' },
  { id: 'YPFD', market: 'AR', symbol: 'YPFD', displayName: 'YPF S.A.', category: 'TOP_GAINER', price: Number.NaN, changePct: Number.NaN, decimals: 2, prefix: '$' },
  { id: 'PAMP', market: 'AR', symbol: 'PAMP', displayName: 'Pampa Energía', category: 'TOP_GAINER', price: Number.NaN, changePct: Number.NaN, decimals: 2, prefix: '$' },
  { id: 'BMA', market: 'AR', symbol: 'BMA', displayName: 'Banco Macro', category: 'TOP_GAINER', price: Number.NaN, changePct: Number.NaN, decimals: 2, prefix: '$' },
  { id: 'NVDA', market: 'US', symbol: 'NVDA', displayName: 'NVIDIA Corp.', category: 'MACRO_ETF', price: Number.NaN, changePct: Number.NaN, decimals: 2, prefix: '$' },
  { id: 'AAPL', market: 'US', symbol: 'AAPL', displayName: 'Apple Inc.', category: 'MACRO_ETF', price: Number.NaN, changePct: Number.NaN, decimals: 2, prefix: '$' },
  { id: 'TXAR', market: 'AR', symbol: 'TXAR', displayName: 'Ternium Argentina', category: 'TOP_LOSER', price: Number.NaN, changePct: Number.NaN, decimals: 2, prefix: '$' },
  { id: 'MEP', market: null, symbol: 'Dólar MEP', displayName: 'AL30 Implicito', category: 'RISK_ON_FX', price: Number.NaN, changePct: Number.NaN, decimals: 2, prefix: '$ ' },
  { id: 'CCL', market: null, symbol: 'Dólar CCL', displayName: 'Mediana ADRs/Bonos', category: 'RISK_ON_FX', price: Number.NaN, changePct: Number.NaN, decimals: 2, prefix: '$ ' },
  { id: 'EMBI', market: null, symbol: 'Riesgo País', displayName: 'EMBI+ AR', category: 'RISK_ON_FX', price: Number.NaN, changePct: Number.NaN, decimals: 0, suffix: ' pb' },
];

const TICKER_QUOTE_KEYS = INITIAL_TICKER_ITEMS.flatMap((item) =>
  item.market === null ? [] : [item.market + ':' + (item.providerSymbol ?? item.symbol)],
);
const TICKER_ORDER_IDS: readonly string[] = INITIAL_TICKER_ITEMS.map((item) => item.id);

/* ============================================================================
   3. STORE DE SUSCRIPCIÓN ATÓMICA POR SÍMBOLO
   Garantiza que las actualizaciones de precio en tiempo real solo re-rendericen
   el chip afectado sin re-renderizar jamás el contenedor de la animación CSS.
   ============================================================================ */
type Listener = () => void;

class TickerFeedStore {
  private itemsMap = new Map<string, TickerItem>();
  private listenersMap = new Map<string, Set<Listener>>();
  private streamAuthorityAtMs = new Map<string, number>();

  constructor(initialItems: TickerItem[]) {
    initialItems.forEach((item) => {
      this.itemsMap.set(item.id, item);
    });
  }

  public getItem = (id: string): TickerItem | undefined => {
    return this.itemsMap.get(id);
  };

  public subscribe = (id: string, listener: Listener): (() => void) => {
    let set = this.listenersMap.get(id);
    if (!set) {
      set = new Set();
      this.listenersMap.set(id, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
    };
  };

  public applyRealUpdates = (updates: readonly LiveTickerUpdate[], fromStream = false): void => {
    const now = Date.now();
    for (const u of updates) {
      if (fromStream) this.streamAuthorityAtMs.set(u.id, now);
      const streamAt = this.streamAuthorityAtMs.get(u.id);
      if (!fromStream && streamAt !== undefined && now - streamAt < 5_000) continue;
      const current = this.itemsMap.get(u.id);
      if (!current || !Number.isFinite(u.price)) continue;
      const changed =
        !Number.isFinite(current.price) ||
        Math.abs(u.price - current.price) > 1e-6 ||
        (Number.isFinite(u.changePct) && (!Number.isFinite(current.changePct) || Math.abs(u.changePct - current.changePct) > 1e-6)) ||
        (u.sessionPhase !== undefined && u.sessionPhase !== current.sessionPhase);
      if (!changed) continue;

      const updated: TickerItem = {
        ...current,
        price: u.price,
        changePct: Number.isFinite(u.changePct) ? u.changePct : current.changePct,
        lastTickDir: u.dir ?? (Number.isFinite(current.price) ? (u.price > current.price ? 'up' : u.price < current.price ? 'down' : null) : null),
        lastTickTs:
          (u.dir ?? (Number.isFinite(current.price) ? (u.price > current.price ? 'up' : u.price < current.price ? 'down' : null) : null)) !== null
            ? now
            : current.lastTickTs,
        sessionPhase: u.sessionPhase !== undefined ? u.sessionPhase : current.sessionPhase ?? null,
      };
      this.itemsMap.set(u.id, updated);
      const listeners = this.listenersMap.get(u.id);
      listeners?.forEach((fn) => fn());
    }
  };
}

const globalTickerStore = new TickerFeedStore(INITIAL_TICKER_ITEMS);

/* ============================================================================
   4. FORMATEADORES NUMÉRICOS (TABULAR-NUMS)
   ============================================================================ */
function formatPriceEsAr(value: number, decimals: number): string {
  if (!Number.isFinite(value)) return '—';
  const fixed = Math.abs(value).toFixed(decimals);
  const parts = fixed.split('.');
  const intPart = parts[0] ?? '0';
  const decPart = parts[1] ?? '';
  const withDots = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return decimals > 0 ? `${withDots},${decPart}` : withDots;
}

function formatChangePct(val: number): string {
  if (!Number.isFinite(val)) return '—';
  const sign = val > 0 ? '+' : val < 0 ? '-' : '';
  const absFixed = Math.abs(val).toFixed(2).replace('.', ',');
  return `${sign}${absFixed} %`;
}

/* ============================================================================
   5. COMPONENTE DE CHIP INDIVIDUAL MEMOIZADO (`React.memo`)
   ============================================================================ */
interface TickerChipProps {
  tickerId: string;
  onSelectTicker?: (symbol: string) => void;
}

const MemoizedTickerChip: React.FC<TickerChipProps> = memo(({ tickerId, onSelectTicker }) => {
  const item = useSyncExternalStore(
    (cb) => globalTickerStore.subscribe(tickerId, cb),
    () => globalTickerStore.getItem(tickerId)
  );

  const [flash, setFlash] = useState<{ readonly dir: 'up' | 'down'; readonly id: number } | null>(null);

  useEffect(() => {
    if (!item?.lastTickDir || !item?.lastTickTs) {
      setFlash(null);
      return;
    }
    setFlash({ dir: item.lastTickDir, id: item.lastTickTs });
    const timer = setTimeout(() => {
      setFlash(null);
    }, 650);
    return () => clearTimeout(timer);
  }, [item?.lastTickTs, item?.lastTickDir]);

  if (!item) return null;

  const isPositive = Number.isFinite(item.changePct) && item.changePct > 0;
  const isNegative = Number.isFinite(item.changePct) && item.changePct < 0;
  const extendedBadge = formatExtendedSessionBadge(item.sessionPhase);
  const hasExtendedSession = item.market === 'US';
  const selectionKey = item.market === null ? null : item.market + ':' + (item.providerSymbol ?? item.symbol);

  return (
    <button
      type="button"
      data-symbol-key={selectionKey ?? undefined}
      disabled={selectionKey === null}
      onClick={selectionKey === null ? undefined : () => onSelectTicker?.(selectionKey)}
      title={selectionKey === null ? item.displayName : `${item.symbol} (${item.displayName}) — Abrir gráfico`}
      className="group inline-flex items-center gap-2 px-2.5 h-[30px] rounded-[8px] bg-[#131722] hover:bg-[#1A1F2C] border border-[#2A2E3D] hover:border-[#3D4358] shrink-0 cursor-pointer disabled:cursor-default select-none"
    >
      <CompanyLogo ticker={selectionKey ?? item.id} name={item.displayName} size="sm" />

      <span className="text-[11.5px] font-semibold text-[#8A8F9E] group-hover:text-[#D1D4DC] transition-colors whitespace-nowrap">
        {item.symbol}
      </span>
      {hasExtendedSession && (
        <span
          aria-hidden={extendedBadge === null}
          className={`inline-block w-[27px] rounded px-1 py-0.2 text-center font-mono-num text-[9px] font-bold tracking-wider bg-[#F5B544]/15 text-[#F5B544] border border-[#F5B544]/35 ${extendedBadge === null ? 'invisible' : ''}`}
        >
          {extendedBadge}
        </span>
      )}

      <span
        className={`inline-block w-[10ch] font-mono-num text-[12px] font-bold whitespace-nowrap ${
          flash === null ? 'border-b-2 border-transparent text-[#ECEDF2]' : tickFlashClass(flash.dir)
        }`}
      >
        {Number.isFinite(item.price)
          ? `${item.prefix ?? ''}${formatPriceEsAr(item.price, item.decimals)}${item.suffix ?? ''}`
          : '—'}
      </span>

      <span
        className={`inline-block w-[8ch] font-mono-num text-[11.5px] font-semibold whitespace-nowrap ${
          isPositive
            ? 'text-[#22C55E]'
            : isNegative
            ? 'text-[#F23645]'
            : 'text-[#787B86]'
        }`}
      >
        <span>{formatChangePct(item.changePct)}</span>
      </span>
    </button>
  );
});

MemoizedTickerChip.displayName = 'MemoizedTickerChip';

/* ============================================================================
   6. PISTA INFINITA MEMOIZADA (NUNCA SE RE-RENDERIZA CON LOS TICKS)
   ============================================================================ */
const SeamlessMarqueeTrack: React.FC<{
  durationSeconds: number;
  onSelectTicker?: (symbol: string) => void;
}> = memo(({ durationSeconds, onSelectTicker }) => {
  return (
    <div className="qc-marquee-viewport flex-1 min-w-0 py-1">
      <div
        className="qc-marquee-track ticker-track"
        style={{ '--marquee-duration': `${durationSeconds}s` } as React.CSSProperties}
      >
        {/* Mitad A (Original) */}
        <div className="flex items-center gap-2 pr-2 shrink-0">
          {TICKER_ORDER_IDS.map((id) => (
            <MemoizedTickerChip
              key={`seq-a-${id}`}
              tickerId={id}
              onSelectTicker={onSelectTicker}
            />
          ))}
        </div>

        {/* Mitad B (Clon exacto para loop continuo al -50%) */}
        <div className="flex items-center gap-2 pr-2 shrink-0" aria-hidden="true">
          {TICKER_ORDER_IDS.map((id) => (
            <MemoizedTickerChip
              key={`seq-b-${id}`}
              tickerId={id}
              onSelectTicker={onSelectTicker}
            />
          ))}
        </div>
      </div>
    </div>
  );
});

SeamlessMarqueeTrack.displayName = 'SeamlessMarqueeTrack';

function quoteToTickerUpdate(
  id: string,
  market: 'AR' | 'US',
  quote: MarketLiveQuote,
): LiveTickerUpdate {
  const extBadge = formatExtendedSessionBadge(quote.sessionPhase);
  const displayPrice =
    extBadge !== null && quote.extendedPrice !== undefined && quote.extendedPrice !== null
      ? quote.extendedPrice
      : quote.price;
  const displayChangePct =
    extBadge !== null && quote.extendedChangePct !== undefined && quote.extendedChangePct !== null
      ? quote.extendedChangePct
      : quote.changePct ?? Number.NaN;
  return {
    id,
    symbol: id,
    price: displayPrice,
    changePct: displayChangePct,
    dir: quote.direction,
    sessionPhase: market === 'US' ? (quote.sessionPhase ?? null) : null,
  };
}

const NYSE_PHASES = {
  PRE_MARKET: { label: 'Premarket', color: 'var(--qot-alert)' },
  RTH: { label: 'Abierto', color: 'var(--qot-price-up)' },
  AFTER_HOURS: { label: 'After hours', color: 'var(--qot-gamma-pos)' },
  CLOSED: { label: 'Cerrado', color: 'var(--qot-muted)' },
  UNKNOWN: { label: 'Calendario sin cobertura', color: 'var(--qot-missing)' },
} as const;

const NyseClock = memo(function NyseClock({
  open, onOpen,
}: { readonly open: boolean; readonly onOpen: () => void }) {
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1_000));
  const { pulseFresh } = useFeedsBadgeSummary();
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const sync = () => {
      clearTimeout(timer);
      if (document.hidden) return;
      const ms = Date.now();
      setNow(Math.floor(ms / 1_000));
      timer = setTimeout(sync, 60_000 - ms % 60_000);
    };
    sync();
    document.addEventListener('visibilitychange', sync);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', sync);
    };
  }, []);
  const phase = nysePhaseAt(now);
  const { color, label } = NYSE_PHASES[phase];
  const time = formatMarketTime(now).slice(0, 5);
  const summary = `NYSE · ${time} ET · ${label}`;
  return (
    <button
      type="button"
      onClick={onOpen}
      {...FEEDS_PREFETCH_HANDLERS}
      aria-expanded={open}
      aria-haspopup="dialog"
      aria-label="Salud de feeds"
      aria-description={summary + (pulseFresh ? '' : ' · Telemetría sin confirmar')}
      title={summary + ' · Ver salud de feeds'}
      data-session-tone={phase}
      style={{ color, backgroundColor: 'color-mix(in srgb, currentColor 7%, var(--qot-bg))' }}
      className="inline-flex h-[26px] items-center gap-1.5 rounded-full border px-2.5 font-mono-num text-[11px] font-semibold tabular-nums whitespace-nowrap transition-colors cursor-pointer"
    >
      <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-current" />
      NYSE · {time} ET
    </button>
  );
});

// Keep the shared stream connected while removing the global UI and its ticker subscriptions.
export const MarketTickerBar = memo(function MarketTickerBar(props: MarketTickerBarProps) {
  useMarketStreamConnection(props.liveFeedEnabled ?? true);
  return props.chartActive ? null : <MarketHeader {...props} />;
});

const MarketHeader = memo(function MarketHeader({
  sidebarCollapsed = false,
  onToggleSidebar,
  onSelectTicker,
  onOpenCommandPalette,
  onOpenAlerts,
  hasUnreadAlerts = true,
  theme = 'dark',
  onToggleTheme,
  onOpenShortcuts,
  marqueeDurationSeconds = 48,
  liveFeedEnabled = true,
}: MarketTickerBarProps) {
  const [feedsDrawerOpen, setFeedsDrawerOpen] = useState(false);
  const [feedsDrawerEverOpened, setFeedsDrawerEverOpened] = useState(false);
  const openFeedsDrawer = useCallback(() => {
    setFeedsDrawerEverOpened(true);
    setFeedsDrawerOpen(true);
  }, []);
  const closeFeedsDrawer = useCallback(() => setFeedsDrawerOpen(false), []);

  useEffect(() => {
    if (!liveFeedEnabled) return;
    setVisibleMarketSymbols(TICKER_QUOTE_KEYS, 'ticker-bar');
    return () => setVisibleMarketSymbols([], 'ticker-bar');
  }, [liveFeedEnabled]);

  useEffect(() => {
    if (!liveFeedEnabled) return;
    const unsubs: (() => void)[] = [];
    const initialUpdates: LiveTickerUpdate[] = [];
    const bindSymbol = (id: string, market: 'AR' | 'US', symbol: string): void => {
      const existing = getAtomicMarketQuote(market, symbol);
      if (existing !== null) {
        initialUpdates.push(quoteToTickerUpdate(id, market, existing));
      }
      unsubs.push(
        subscribeAtomicQuoteValue(market, symbol, (quote) => {
          globalTickerStore.applyRealUpdates([quoteToTickerUpdate(id, market, quote)], true);
        }),
      );
    };

    for (const item of INITIAL_TICKER_ITEMS) {
      if (item.market !== null) bindSymbol(item.id, item.market, item.providerSymbol ?? item.symbol);
    }

    const publishFxFromMeta = (): void => {
      const meta = getMarketStreamFxSnapshot();
      if (!meta.isFresh) return;
      const fxUpdates: LiveTickerUpdate[] = [];
      if (meta.cclMedian !== null) {
        fxUpdates.push({ id: 'CCL', symbol: 'Dólar CCL', price: meta.cclMedian, changePct: Number.NaN, dir: null });
      }
      if (meta.mepMedian !== null) {
        fxUpdates.push({ id: 'MEP', symbol: 'Dólar MEP', price: meta.mepMedian, changePct: Number.NaN, dir: null });
      }
      if (fxUpdates.length > 0) {
        globalTickerStore.applyRealUpdates(fxUpdates, true);
      }
    };
    publishFxFromMeta();
    unsubs.push(subscribeMarketLiveFx(publishFxFromMeta));
    if (initialUpdates.length > 0) {
      globalTickerStore.applyRealUpdates(initialUpdates, true);
    }

    return () => {
      for (const unsub of unsubs) unsub();
    };
  }, [liveFeedEnabled]);

  // Suscripción a actualizaciones reales emitidas por liveRuntimeBridge (Data912 / BYMA / Massive WS)
  useEffect(() => {
    if (!liveFeedEnabled) return;
    return subscribeLiveTickerUpdates((updates) => {
      globalTickerStore.applyRealUpdates(updates);
    });
  }, [liveFeedEnabled]);

  return (
    <>
      <header className="qot-market-header sticky top-0 z-40 h-[50px] w-full bg-[#0B0E14] border-b border-[#1E222D] px-1 sm:px-3 flex items-center justify-between gap-1 sm:gap-3 select-none">
      {/* =====================================================================
          A) EXTREMO IZQUIERDO FIJO: Colapsar Sidebar + Badge Estado de Mercado
          ===================================================================== */}
      <div className="flex items-center gap-2 shrink-0">
        {onToggleSidebar && (
          <button
            type="button"
            onClick={onToggleSidebar}
            title="Colapsar / Expandir barra lateral ([)"
            aria-label={sidebarCollapsed ? "Expandir navegación" : "Colapsar navegación"}
            aria-expanded={!sidebarCollapsed}
            className="w-8 h-8 rounded-[8px] inline-flex items-center justify-center text-[#787B86] hover:text-[#D1D4DC] hover:bg-[#131722] border border-transparent hover:border-[#2A2E3D] transition-colors cursor-pointer"
          >
            {sidebarCollapsed ? (
              <PanelLeftOpen className="w-4 h-4" />
            ) : (
              <PanelLeftClose className="w-4 h-4" />
            )}
          </button>
        )}

        <NyseClock open={feedsDrawerOpen} onOpen={openFeedsDrawer} />

        {/* Separador vertical sutil */}
        <div className="h-5 w-[1px] bg-[#1E222D] ml-0.5 hidden sm:block" />
      </div>

      {/* =====================================================================
          B) CONTENEDOR CENTRAL: INFINITE MARQUEE TICKER (Pausa en :hover)
          ===================================================================== */}
      <SeamlessMarqueeTrack
        durationSeconds={marqueeDurationSeconds}
        onSelectTicker={onSelectTicker}
      />

      {/* =====================================================================
          C) EXTREMO DERECHO FIJO: Buscador Ctrl+K + Utilidades + Avatar QM
          ===================================================================== */}
      <div className="flex items-center gap-1.5 shrink-0">
        <div className="h-5 w-[1px] bg-[#1E222D] mr-0.5 hidden sm:block" />

        {/* Botón de búsqueda rápida con indicador de atajo Ctrl K */}
        <button
          type="button"
          onClick={onOpenCommandPalette}
          {...CMD_PREFETCH_HANDLERS}
          aria-label="Buscar o ir a un módulo"
          className="inline-flex items-center gap-2.5 px-2.5 h-[30px] rounded-[8px] bg-[#131722] hover:bg-[#1A1F2C] border border-[#2A2E3D] hover:border-[#3D4358] text-[12px] text-[#787B86] hover:text-[#D1D4DC] transition-colors cursor-pointer"
        >
          <Search className="w-3.5 h-3.5 text-[#8B7CF6]" />
          <span className="hidden md:inline font-medium text-[#9CA3AF]">
            Buscar o ir...
          </span>
          <kbd className="hidden sm:inline px-1.5 py-0.5 rounded-[5px] text-[10px] font-mono-num font-semibold bg-[#1A1F2C] text-[#D1D4DC] border border-[#2A2E3D]">
            Ctrl K
          </kbd>
        </button>

        {/* Campana de Notificaciones con badge de alerta */}
        <button
          type="button"
          onClick={onOpenAlerts}
          title="Centro de Alertas Cuantitativas"
          aria-label="Centro de alertas"
          className="relative w-8 h-[30px] rounded-[8px] inline-flex items-center justify-center text-[#8A8F9E] hover:text-[#D1D4DC] hover:bg-[#131722] border border-transparent hover:border-[#2A2E3D] transition-colors cursor-pointer"
        >
          <Bell className="w-4 h-4" />
          {hasUnreadAlerts && (
            <span className="absolute top-1.5 right-1.5 w-2 h-2 rounded-full bg-[#F5B544] ring-2 ring-[#0B0E14]" />
          )}
        </button>

        {/* Selector de Tema (Sol / Luna) */}
        <button
          type="button"
          onClick={onToggleTheme}
          title="Alternar tema Dark / Light"
          aria-label="Alternar tema claro u oscuro"
          className="w-8 h-[30px] rounded-[8px] inline-flex items-center justify-center text-[#8A8F9E] hover:text-[#D1D4DC] hover:bg-[#131722] border border-transparent hover:border-[#2A2E3D] transition-colors cursor-pointer"
        >
          {theme === 'dark' ? (
            <Sun className="w-4 h-4" />
          ) : (
            <Moon className="w-4 h-4" />
          )}
        </button>

        {/* Soporte / Ayuda (?) */}
        <button
          type="button"
          onClick={onOpenShortcuts}
          {...SHORTCUTS_PREFETCH_HANDLERS}
          title="Atajos de teclado y ayuda (?)"
          aria-label="Atajos de teclado y ayuda"
          className="w-8 h-[30px] rounded-[8px] inline-flex items-center justify-center text-[#8A8F9E] hover:text-[#D1D4DC] hover:bg-[#131722] border border-transparent hover:border-[#2A2E3D] transition-colors cursor-pointer"
        >
          <HelpCircle className="w-4 h-4" />
        </button>

        {/* Avatar de usuario (círculo con iniciales QM) */}
        <button
          type="button"
          title="Perfil Institucional: Quant Macro Desk (QM)"
          className="qot-avatar w-[30px] h-[30px] rounded-full bg-[#241F48] border border-[#8B7CF6] hidden sm:inline-flex items-center justify-center text-[11px] font-bold text-[#F3F3F9] hover:brightness-110 transition-all cursor-pointer shrink-0"
        >
          QM
        </button>
      </div>
    </header>
    {(feedsDrawerEverOpened || feedsDrawerOpen) && (
      <React.Suspense fallback={null}>
        <LazyFeedsHealthDrawer.Component open={feedsDrawerOpen} onClose={closeFeedsDrawer} />
      </React.Suspense>
    )}
    </>
  );
});

export default MarketTickerBar;
