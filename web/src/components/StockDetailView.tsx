import { formatMarketTime, formatMarketDateTime, MARKET_TIME_ZONE } from '../presentation/marketTime';
import { sessionKey } from '../../../src/core/sessions';
import { visibleAxisLabels } from './stock-detail/axisLabels';
import { chartTimeOptions } from './stock-detail/chartTime';
import { Maximize, Minimize, Menu, SlidersHorizontal, SunMoon } from 'lucide-react';
import { useDetailVolatility } from '../data/useDetailVolatility';
import { selectDetailQuote } from '../presentation/detailQuote';
import { bvcReading } from '../presentation/stockDetailIndicators';
import { StockDetailIndicators } from './stock-detail/StockDetailIndicators';
import { averageColors, formatAveragePrice } from '../presentation/averagePrice';
import './stock-detail/immersiveChart.css';
import { connectChartTheme } from './stock-detail/terminalChartTheme';
import { resolveMaPresetForTimeframe, overrideMaPreset, serializeMovingAverages, type MaPreset } from '../../../src/core/movingAverages';
import { createMaChartRuntime, type MaChartRuntime } from './stock-detail/movingAverageRuntime';
import { PanoramicBandsPrimitive } from './stock-detail/PanoramicBandsPrimitive';
import {
  advanceIntradayTriggersLiveOnClosed1m,
  buildSweepReferenceLevelsFromSession,
  createIntradayTriggersLiveState,
  serializeIntradayTriggersResult,
  type IntradayTriggersLiveState,
} from '../../../src/core/microstructure/intradayTriggers';
import {
  advanceMultiHorizonVpLiveOnClosed1m,
  createMultiHorizonVpLiveState,
  serializeHorizonVolumeProfile,
  type MultiHorizonVpLiveSeed,
  type MultiHorizonVpLiveState,
} from '../../../src/core/microstructure/multiHorizonVolumeProfile';
import React, { Suspense, memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createCanonicalMonthLiveState, updateCanonicalMonthLive, projectCanonicalMonthLive, quoteCanonicalMonthLive,
  canonicalMonthLiveBucket,
  type CanonicalMonthLiveState } from '../../../src/core/avwapCanonicalMonth';
import type { AvwapTimeframe } from '../../../src/core/avwap/index';
import type { Bar } from '../../../src/core/types';
import { hydrateSessionKeyLevels, projectSessionKeyLevels, updateSessionKeyLevels, quoteSessionKeyLevels, filterAutoAvwapByProximity, institutionalRepresentation,
  type OpeningRangeMinutes, type AutoAvwapProximityMode, type ProximityMemory } from '../../../src/core/sessionKeyLevels';
import { calendarDteEt } from '../../../src/core/options/zeroDteFixes';
import type { LogicalRange } from 'lightweight-charts';
import {
  CandlestickSeries,
  CrosshairMode,
  LineSeries,
  LineStyle,
  LineType,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
  type ISeriesMarkersPluginApi,
  type LogicalRange as LogicalRangeAlias,
  type SeriesMarker,
  type Time,
  type UTCTimestamp,
  createChart,
  createSeriesMarkers,
} from 'lightweight-charts';
import { Activity, ArrowLeft, ChevronDown, Code2, Keyboard, Pin, Shield, Target, X, Zap } from 'lucide-react';
import {
  refreshOverview,
  requestOptionsChain as requestLiveOptionsChain,
  requestOptionsUniverse,
  requestStockDetail,
  requestTerminalBars,
  requestUsSnapshot,
  useLiveStockDetailRuntimeSlice,
} from '../data/liveRuntimeBridge';
import type {
  ArStockDetailResponse,
  AutoAnchorRole,
  AutoAnchorSource,
  AutoAvwapAnchorDto,
  HorizonVolumeProfileDto,
  OrderBook5LevelsDto,
  TerminalTimeframe,
  UsTerminalBarsResponseDto,
  VolumeProfileHorizon,
  VolumeProfilesByHorizonPayloadDto,
} from '../data/liveTypes';
import {
  AR_GENERAL_PANEL_STOCKS,
  AR_STOCKS,
  US_MARKET_DATA,
  fmtNum,
  fmtPct,
} from '../data/marketData';
import { ExecutionBottomDeck } from './stock-detail/ExecutionBottomDeck';
import { GexStrikeProfileChart } from './stock-detail/GexStrikeProfileChart';
import { SyncedLowerPaneChart } from './stock-detail/SyncedLowerPaneChart';
import { StockDetailPitDebugModal } from './stock-detail/StockDetailPitDebugModal';
import {
  applyChartFirstPreset,
  buildPitDebugPayload,
  closeChartFirstTransientOverlays,
  countActiveDropdownOverlays,
  createDefaultChartFirstState,
  resolveChartFirstShortcut,
  toggleChartFirstDockPinned,
  toggleChartFirstDockTab,
  type ChartFirstDockTab,
  type ChartFirstDropdownId,
  type ChartFirstWorkspaceState,
} from './stock-detail/stockDetailChartFirstLayout';
import {
  buildInstitutionalAvwapContextViewModel,
  projectVisualInstitutionalAvwapCurve,
  type InstitutionalAvwapChartPriceLine,
  type ProjectVisualAvwapPoint,
} from './stock-detail/avwapContextViewModel';
import {
  createQuantAvwapChartSlots,
  EMPTY_QUANT_AVWAP_CURVES,
  EMPTY_QUANT_CURVE_ENABLED,
  paintQuantAvwapLiveBar,
  QUANT_INSTITUTIONAL_CURVE_SLOTS,
  syncQuantAvwapChartSlots,
  type QuantAvwapChartSlots,
  type QuantAvwapCurveRenderItem,
  type QuantAvwapLinePoint,
} from './stock-detail/quantAvwapChartSeries';
import { InstitutionalAvwapContextPanel } from './stock-detail/InstitutionalAvwapContextPanel';
import { Dr7ConfluencePanel } from './stock-detail/Dr7ConfluencePanel';
import { PreTradeGuardrailPanel } from './stock-detail/PreTradeGuardrailPanel';
import {
  buildV22ChartOverlay,
  V22_OVERLAY_MODES,
  type V22ChartOverlay,
  type V22OverlayMode,
} from './stock-detail/v22PromotedViewModel';
import { setUsBarsMemoryEntry } from '../data/usBarsMemoryCache';
import { useLiveOptionsSlice } from '../data/liveRuntimeBridge';
import { openAlpacaTicket, useAlpacaExec, useOptionsDesk, updateOptionsDesk } from '../data/alpacaExecStore';
import type { ExecutionContextSnapshot } from '../../../src/core/execution/types';
import { contextDecimal, createBridgeLegs, formatExecValue, readGammaRegime } from './execution/alpacaExecViewModel';
import {
  buildExecutionOverlayFromState,
  computeV22StrikeSigmaDistance,
  sortExpiriesForV22Cone,
  suggestOcoDraftPreset,
  suggestStrikesOutsideV22Cone,
} from './options/netEdgeViewModel';
import type { ExecutionChartOverlay } from './stock-detail/PanoramicBandsPrimitive';
import { parseOccSymbol } from '../../../src/core/execution/occ';
import type { V22PromotedBundleDto } from '../../../src/core/volatility/context/v22PromotedBridge';
const V22PromotedVolatilityPanel = React.lazy(
  () => import('./stock-detail/V22PromotedVolatilityPanel'),
);
const Dr1VolatilityContextPanel = React.lazy(
  () => import('./stock-detail/Dr1VolatilityContextPanel'),
);
import { CompanyLogo } from './common/CompanyLogo';
import { LiveClockBadge } from './common/LiveClockBadge';
import { projectLiveEma } from '../../../src/core/ema';
import { projectLiveCandle, type LiveCalendarProjection, type LiveChartBar } from '../../../src/core/realtimePropagation';
import {
  createLiveFrameState,
  reconstructFormingWeeklyBar,
  reduceMinuteSnapshot,
  reduceQuoteTick,
  upsertDailyBar,
  type LiveFrameState,
  type LiveMinuteSnapshot,
} from '../../../src/core/liveBarReconciler';
import {
  formatHeaderSideQuote,
  normalizeStockDetailHeaderQuotes,
  normalizeStockDetailOrderBook,
} from '../../../src/core/stockDetailStability';
import {
  resolveAutoAvwapBarIndex,
  resolveAvwapClickAnchor,
  resolveChartFitKey,
  resolveChartViewportTransition,
  computeInitialVisibleLogicalRange,
  shouldApplyExternalLogicalRange,
  shouldEmitLogicalRangeSync,
} from '../../../src/core/stockDetailChartNavigation';
import {
  AR_MARKET_TIMEZONE,
  US_MARKET_TIMEZONE,
  resampleDailyToWeekly,
} from '../../../src/core/resampleWeekly';
import {
  type AvwapAnchorMode,
  type AvwapAnchorCoverage,
  type MinimalOhlcvBar,
  alignSessionVwapOverlayByTime,
  buildSessionVwapLinePoints,
  computeAnchoredVwapWithAnchor,
  computeEmaSeriesPure,
  computeExpectedMoveBounds,
  computeSessionVwapPure,
  computeSingleAnchorAvwapOverlayPure,
  canonicalMonthOverlayPure,
  computeWilderAtrPure,
  projectDailyAvwapToWeeklyPure,
  resolveAvwapAnchorIndex,
  resolveSingleAnchorAvwapPure,
} from './stock-detail/stockDetailMath';
import type {
  ChartKeyLevels,
  ExpectedMoveOverlayInfo,
  GexStrikeProfileItem,
  HighlightLevelId,
  LowerPaneMode,
  OverlayVisibilityState,
  StockChartSeriesBundle,
  StockContextBannerInfo,
  StockExecutionDeckData,
} from './stock-detail/stockDetailTypes';
import {
  formatExtendedSessionBadge,
  type LiveBarUpdateEvent,
  type MarketLiveOrderBook,
  setVisibleMarketSymbols,
  subscribeAtomicQuoteValue,
  subscribeLiveBarUpdate,
  useAtomicMarketQuote,
  useAtomicOrderBook,
  useLivePriceFlash,
  useMarketFocusSymbol,
} from '../api/useMarketLiveStream';

const EMPTY_MINIMAL_BARS: readonly MinimalOhlcvBar[] = [];
const EMPTY_INSTITUTIONAL_AVWAP_PRICE_LINES: readonly InstitutionalAvwapChartPriceLine[] = [];
const INSTITUTIONAL_AVWAP_PRICE_LINE_SLOTS = 9;
import type { RemoteInstrument } from '../presentation/instrumentCatalog';
import {
  dualAdrSymbol,
  resolveStockDetailRoute,
  type StockDetailExchange,
} from './stock-detail/stockDetailRouting';

const CHART_TIMEFRAMES: readonly { readonly id: TerminalTimeframe; readonly label: string }[] = [
  { id: '1m', label: '1m' },
  { id: '5m', label: '5m' },
  { id: '15m', label: '15m' },
  { id: '1h', label: '1H' },
  { id: '4h', label: '4H' },
  { id: '1D', label: '1D' },
  { id: '1W', label: '1W' },
];

type PanoramicAvwapAnchorMode =
  | 'QUANT_INSTITUTIONAL'
  | 'AUTO_INSTITUTIONAL'
  | 'SESSION_START'
  | 'MONTH_START'
  | 'YEAR_START'
  | 'RANGE_LOW'
  | 'RANGE_HIGH'
  | 'CLICKED_CANDLE';

const PANORAMIC_AVWAP_MODES: readonly {
  readonly id: PanoramicAvwapAnchorMode;
  readonly label: string;
}[] = [
  { id: 'QUANT_INSTITUTIONAL', label: 'Cuantitativo (Institucional)' },
  { id: 'AUTO_INSTITUTIONAL', label: 'Auto (Institucional)' },
  { id: 'SESSION_START', label: 'Inicio Sesión' },
  { id: 'MONTH_START', label: 'Inicio Mes' },
  { id: 'YEAR_START', label: 'Inicio Año' },
  { id: 'RANGE_LOW', label: 'Mínimo Rango' },
  { id: 'RANGE_HIGH', label: 'Máximo Rango' },
  { id: 'CLICKED_CANDLE', label: 'Clic en Vela' },
];

function mapUiTimeframeToAvwapTimeframe(tf: TerminalTimeframe): AvwapTimeframe {
  if (tf === '1h') return '1H';
  if (tf === '4h') return '4H';
  return tf;
}

const AR_BYMA_OPTIONS_ELIGIBLE = new Set(['GGAL']);

interface ArIndicatorOverlays {
  readonly ema9: readonly (number | null)[];
  readonly ema21: readonly (number | null)[];
  readonly ema50: readonly (number | null)[];
  readonly ema200: readonly (number | null)[];
  readonly sessionVwap: readonly (number | null)[];
  readonly sessionVwapSupported: boolean;
  readonly avwap: readonly (number | null)[];
  readonly avwapUpper1: readonly (number | null)[];
  readonly avwapLower1: readonly (number | null)[];
  readonly avwapUpper2: readonly (number | null)[];
  readonly avwapLower2: readonly (number | null)[];
  readonly avwapAnchorAvailable: boolean;
  readonly avwapAnchorMode: 'MONTH_START';
  readonly avwapAnchorUtcSec: number | null;
}

type ArStockDetailWithOverlays = ArStockDetailResponse & {
  readonly overlays?: ArIndicatorOverlays | null;
};

interface PanoramicChartBundle extends StockChartSeriesBundle {
  readonly avwapUpper1: readonly (number | null)[];
  readonly avwapLower1: readonly (number | null)[];
  readonly avwapUpper2: readonly (number | null)[];
  readonly avwapLower2: readonly (number | null)[];
  readonly avwapAnchorModeLabel: string;
  /** Pieza 50.4: timestamp UTC del ancla efectiva (misma vela donde nace la curva y el marcador). */
  readonly avwapEffectiveAnchorTimeSec: number | null;
  /** Pieza 50.7: fecha real del ancla para la etiqueta (en 1W YTD/MTD es la rueda diaria). */
  readonly avwapAnchorDateSec: number | null;
  /** Pieza 50.7: cobertura acreditada del período del ancla. */
  readonly avwapCoverage: AvwapAnchorCoverage;
  /** Pieza 50.5: líneas Auto-AVWAP (máx 1 por rol) proyectadas al timeframe activo. */
  readonly autoAvwapLines: readonly ComputedAutoAvwapLine[];
  /** Pieza 50.5: `true` cuando el modo activo es `AUTO_INSTITUTIONAL`. */
  readonly isAutoAvwapMode: boolean;
  /** Pieza 50.6: soporte efectivo del VWAP de sesión en el marco activo (US: backend; AR: intradiario local). */
  readonly sessionVwapAvailable: boolean;
  /** Pieza 50.8 B2: diarias de la semana activa para reconstruir 1W en vivo. */
  readonly dailyBarsForWeekly: readonly MinimalOhlcvBar[];
}

/** Pieza 50.5: ancla Auto-AVWAP proyectada sobre las barras del timeframe activo. */
interface ComputedAutoAvwapLine {
  readonly currentAvwap: number;
  readonly role: AutoAnchorRole;
  readonly anchorTimeSec: number;
  readonly effectiveAnchorTimeSec: number | null;
  readonly series: readonly (number | null)[];
  readonly score: number;
  readonly sources: readonly AutoAnchorSource[];
  readonly eventLabel: string | null;
  /** `true` si el ancla diaria cae dentro de la ventana cargada del timeframe activo. */
  readonly inRange: boolean;
}

/** Pieza 50.5: slots fijos de series AVWAP (ancla única + Auto-AVWAP por rol). */
type AvwapSlotKey =
  | 'single_main'
  | 'single_u1'
  | 'single_l1'
  | 'single_u2'
  | 'single_l2'
  | 'auto_SUPPORT'
  | 'auto_RESISTANCE'
  | 'auto_EVENT';

const AUTO_ANCHOR_ROLES: readonly AutoAnchorRole[] = ['SUPPORT', 'RESISTANCE', 'EVENT'];

const AUTO_ANCHOR_SLOT_BY_ROLE: Readonly<Record<AutoAnchorRole, AvwapSlotKey>> = {
  SUPPORT: 'auto_SUPPORT',
  RESISTANCE: 'auto_RESISTANCE',
  EVENT: 'auto_EVENT',
};

/** Pieza 50.5: color determinista por rol (punto 6px de pill + serie + marcador). */
const AUTO_ANCHOR_COLORS: Readonly<Record<AutoAnchorRole, string>> = {
  SUPPORT: '#2DD4BF',
  RESISTANCE: '#FB7185',
  EVENT: '#F59E0B',
};

function autoAnchorShortLabel(role: AutoAnchorRole): string {
  return role === 'SUPPORT' ? 'SUP' : role === 'RESISTANCE' ? 'RES' : 'EVT';
}

function normalizeFiniteOrNull(value: number | null | undefined): number | null {
  return value !== null && value !== undefined && Number.isFinite(value) ? value : null;
}

function dedupAndSortBars(rawBars: readonly MinimalOhlcvBar[]): readonly MinimalOhlcvBar[] {
  const byTime = new Map<number, MinimalOhlcvBar>();
  for (const bar of rawBars) {
    if (
      !Number.isFinite(bar.time) ||
      !Number.isFinite(bar.open) ||
      !Number.isFinite(bar.high) ||
      !Number.isFinite(bar.low) ||
      !Number.isFinite(bar.close)
    ) {
      continue;
    }
    byTime.set(bar.time, bar);
  }
  return [...byTime.values()].sort((a, b) => a.time - b.time);
}


/** Convierte barras locales a la forma `Bar` de `resampleDailyToWeekly` (vw inválido se omite). */
function toWeeklyResampleBars(bars: readonly MinimalOhlcvBar[]): {
  readonly time: number;
  readonly open: number;
  readonly high: number;
  readonly low: number;
  readonly close: number;
  readonly volume: number;
  readonly vw?: number;
}[] {
  return bars.map((bar) => ({
    time: bar.time,
    open: bar.open,
    high: bar.high,
    low: bar.low,
    close: bar.close,
    volume: bar.volume,
    ...(bar.vw !== undefined && bar.vw !== null && Number.isFinite(bar.vw) && bar.vw > 0
      ? { vw: bar.vw }
      : {}),
  }));
}

type VpDisplayLevels = Pick<ChartKeyLevels, 'volumeProfileWindowBars' | 'vpCoverageStatus' | 'vpMethodology'>;

export function resolveVpWindowTag(
  keyLevels: VpDisplayLevels,
  horizon: VolumeProfileHorizon,
  coverage = keyLevels.vpCoverageStatus,
): string {
  const bars = keyLevels.volumeProfileWindowBars;
  if (coverage === 'UNAVAILABLE' || !coverage) {
    return `${horizon} · n/d`;
  }
  const windowLabel = horizon === '252R' && bars != null && bars > 0
    ? `${bars >= 252 ? '1Y · ' : ''}${String(bars)}R`
    : horizon;
  return coverage === 'PARTIAL' ? `${windowLabel} · parcial` : windowLabel;
}

export function resolveVpWindowTooltip(keyLevels: VpDisplayLevels, horizon: VolumeProfileHorizon, rthOnly: boolean) {
  const methodology = keyLevels.vpMethodology === 'OHLCV_TRIANGULAR_VW_HYBRID'
    ? 'VP (OHLCV híbrido)'
    : keyLevels.vpMethodology === 'OHLCV_UNIFORM_BIN' ? 'VP (OHLCV uniforme)' : 'VP (n/d)';
  const tag = resolveVpWindowTag(keyLevels, horizon);
  const session = horizon === '252R' ? 'barras diarias 1D cerradas' : rthOnly ? 'RTH' : 'RTH+ETH';
  const bars = keyLevels.volumeProfileWindowBars;
  const count = horizon !== '252R' && bars != null && bars > 0 && keyLevels.vpCoverageStatus !== 'UNAVAILABLE'
    ? ` · ${String(bars)} ${bars === 1 ? 'rueda' : 'ruedas'}` : '';
  return { methodology, tag, tooltip: `${methodology} · ${tag} · ${session}${count}` };
}

const AVWAP_DATE_FORMATTERS = new Map<string, Intl.DateTimeFormat>();

/**
 * Pieza 50.4: etiqueta de fecha del ancla AVWAP (`DD/MM/YY` en 1D/1W, `DD/MM HH:mm` en
 * intradiario) con `Intl.DateTimeFormat` cacheado por zona/fmt. `null` si el timestamp
 * no es finito (la UI muestra el modo sin fecha, nunca una fecha inventada).
 */
function formatAvwapAnchorLabel(
  timeSec: number,
  timeZone: string,
  includeTime: boolean,
): string | null {
  if (!Number.isFinite(timeSec)) return null;
  const key = `${timeZone}|${includeTime ? 'ddmmhhmm' : 'ddmmyy'}`;
  let formatter = AVWAP_DATE_FORMATTERS.get(key);
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat(
      'en-GB',
      includeTime
        ? {
            timeZone,
            day: '2-digit',
            month: '2-digit',
            year: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            hourCycle: 'h23',
          }
        : { timeZone, day: '2-digit', month: '2-digit', year: '2-digit' },
    );
    AVWAP_DATE_FORMATTERS.set(key, formatter);
  }
  const parts: Record<string, string> = {};
  for (const part of formatter.formatToParts(new Date(timeSec * 1_000))) {
    parts[part.type] = part.value;
  }
  const day = parts['day'];
  const month = parts['month'];
  const year = parts['year'];
  if (day === undefined || month === undefined || year === undefined) return null;
  if (!includeTime) return `${day}/${month}/${year}`;
  const hour = parts['hour'];
  const minute = parts['minute'];
  if (hour === undefined || minute === undefined) return null;
  return `${day}/${month} ${hour}:${minute}`;
}

function mergeArLiveOrderBookDto(
  baseBook: OrderBook5LevelsDto | null,
  liveBook: MarketLiveOrderBook | null,
  symbol: string,
  spot: number | null,
  dayHigh: number | null,
  dayLow: number | null,
  prevClose: number | null,
): OrderBook5LevelsDto | null {
  if (liveBook === null || liveBook.symbol !== symbol || (liveBook.bids.length === 0 && liveBook.asks.length === 0)) {
    return baseBook;
  }
  const bids = liveBook.bids.map((lvl) => ({
    price: lvl.price,
    size: lvl.size,
    ...(lvl.orderCount !== null ? { orderCount: lvl.orderCount } : {}),
  }));
  const asks = liveBook.asks.map((lvl) => ({
    price: lvl.price,
    size: lvl.size,
    ...(lvl.orderCount !== null ? { orderCount: lvl.orderCount } : {}),
  }));
  const norm = normalizeStockDetailOrderBook(bids, asks, 5);
  return {
    symbol,
    marketSymbol: baseBook?.marketSymbol ?? `${symbol} · 24hs`,
    settlement: baseBook?.settlement ?? '24hs',
    marketState: baseBook?.marketState ?? 'LIVE',
    source: liveBook.source,
    asOfUtcSec: liveBook.asOfUtcSec ?? baseBook?.asOfUtcSec ?? 0,
    bids: norm.bids,
    asks: norm.asks,
    bestBid: norm.bestBid,
    bestAsk: norm.bestAsk,
    mid: Number.isFinite(norm.mid) ? norm.mid : null,
    spreadArs: Number.isFinite(norm.spreadAbs) ? norm.spreadAbs : null,
    spreadPct: Number.isFinite(norm.spreadPct) ? norm.spreadPct : null,
    bidDepthSize: norm.bids.reduce((acc, row) => acc + row.size, 0),
    askDepthSize: norm.asks.reduce((acc, row) => acc + row.size, 0),
    vwapBid5: baseBook?.vwapBid5 ?? null,
    vwapAsk5: baseBook?.vwapAsk5 ?? null,
    vwapBook5: baseBook?.vwapBook5 ?? null,
    obi5: Number.isFinite(norm.obi5) ? norm.obi5 : null,
    last: spot ?? baseBook?.last ?? null,
    open: baseBook?.open ?? null,
    high: dayHigh ?? baseBook?.high ?? null,
    low: dayLow ?? baseBook?.low ?? null,
    close: prevClose ?? baseBook?.close ?? null,
    settlementPrice: baseBook?.settlementPrice ?? null,
    nominalVolume: baseBook?.nominalVolume ?? null,
  };
}

// Book ticks update only these readings, independently of the canvas.
const LiveDetailIndicators = memo(function LiveDetailIndicators(
  props: React.ComponentProps<typeof StockDetailIndicators> & { readonly symbol: string },
) {
  const { symbol, book, ...readings } = props;
  const live = useAtomicOrderBook(props.market === 'AR' ? symbol : null, 250);
  const depth = props.market === 'AR'
    ? mergeArLiveOrderBookDto(book ?? null, live, symbol, null, null, null, null)
    : null;
  return <StockDetailIndicators {...readings} book={depth} />;
});

function rangePositionPct(
  spot: number | null,
  low: number | null,
  high: number | null,
): number | null {
  if (spot === null || low === null || high === null || !(high > low)) return null;
  return Math.max(0, Math.min(100, ((spot - low) / (high - low)) * 100));
}

export const StockDetailView: React.FC<{
  ticker: string;
  onSelectTicker: (t: string) => void;
  selectorOpen: boolean;
  onSearchClosePrice: (close: { key: string; value: number } | null) => void;
  onOpenSearch: () => void;
  instrument?: RemoteInstrument;
  onGoToOptions: (t: string) => void;
  onBackToMonitor: () => void;
  onShowNavigation: () => void;
  navigationOpen: boolean;
  onToggleTheme: () => void;
  onOpenOrderTicket: (preset: {
    ticker: string;
    side: 'Compra' | 'Venta';
    price: number;
    qty: number;
    instrumentLabel: string;
  }) => void;
}> = ({
  ticker,
  onSelectTicker,
  selectorOpen,
  onSearchClosePrice,
  onOpenSearch,
  instrument,
  onGoToOptions,
  onBackToMonitor,
  onShowNavigation,
  navigationOpen,
  onToggleTheme,
  onOpenOrderTicket,
}) => {
  const tickerRaw = ticker.trim().toUpperCase() || 'GGAL';
  const [sessionLevelsEnabled, setSessionLevelsEnabled] = useState(false);
  const [openingRange, setOpeningRange] = useState<OpeningRangeMinutes>(15);
  const [proximityMode, setProximityMode] = useState<AutoAvwapProximityMode>('PCT_1_5');

  const stockRoute = useMemo(() => {
    return resolveStockDetailRoute({
      rawTicker: tickerRaw,
      isArLocalSymbol:
        AR_STOCKS.some((stock) => stock.ticker === tickerRaw) ||
        AR_GENERAL_PANEL_STOCKS.some((stock) => stock.ticker === tickerRaw),
    });
  }, [tickerRaw]);
  const cleanTicker = stockRoute?.providerSymbol ?? tickerRaw;
  const isArMarket = stockRoute?.market === 'AR';
  const stockMode = stockRoute?.mode ?? 'BYMA_ARS';
  const stockExchange: StockDetailExchange = stockRoute?.exchange ?? 'US';
  const currentStockKey = stockRoute?.key ?? cleanTicker;

  const runtime = useLiveStockDetailRuntimeSlice(cleanTicker, isArMarket, selectorOpen);
  useMarketFocusSymbol(cleanTicker);
  useEffect(() => {
    const qualified = `${isArMarket ? 'AR' : 'US'}:${cleanTicker}`;
    setVisibleMarketSymbols([qualified], 'stock-detail');
    return () => {
      setVisibleMarketSymbols([], 'stock-detail');
    };
  }, [cleanTicker, isArMarket]);

  const [timeframe, setTimeframe] = useState<TerminalTimeframe>('1D');
  const [avwapMode, setAvwapMode] = useState<PanoramicAvwapAnchorMode>(() =>
    isArMarket ? 'MONTH_START' : 'QUANT_INSTITUTIONAL',
  );
  const prevIsArMarketRef = useRef<boolean>(isArMarket);
  const avwapModeRef = useRef(avwapMode);
  avwapModeRef.current = avwapMode;
  const [clickedAnchorTimeSec, setClickedAnchorTimeSec] = useState<number | null>(null);
  // Pieza 50.7 (Bloque B): el clic se conserva al cambiar de temporalidad dentro
  // del mismo instrumento y se limpia al cambiar de instrumento.
  const clickedAnchorStockKeyRef = useRef<string | null>(null);
  const [showAvwapBands, setShowAvwapBands] = useState(true);
  /** Pieza 50.5: visibilidad individual de cada rol Auto-AVWAP (sin `setData`). */
  const [autoAnchorEnabled, setAutoAnchorEnabled] = useState<Readonly<Record<AutoAnchorRole, boolean>>>({
    SUPPORT: true,
    RESISTANCE: true,
    EVENT: true,
  });
  const [lowerMode, setLowerMode] = useState<LowerPaneMode>('CVD');
  const [highlightedLevel, setHighlightedLevel] = useState<HighlightLevelId>(null);
  const [vpRthOnly, setVpRthOnly] = useState(true);
  const [vpHorizon, setVpHorizon] = useState<VolumeProfileHorizon>('252R');
  const [showVpNodes, setShowVpNodes] = useState<boolean>(false);
  const [v22HorizonMode, setV22HorizonMode] = useState<V22OverlayMode>('2D');
  const [intradayTriggersEnabled, setIntradayTriggersEnabled] = useState<boolean>(false);
  const [instAvwapFocusedAnchorId, setInstAvwapFocusedAnchorId] = useState<string | null>(null);
  const [instAvwapShowFocusedBands, setInstAvwapShowFocusedBands] = useState<boolean>(true);
  const [instAvwapWeeklyBandsOverride, setInstAvwapWeeklyBandsOverride] = useState<boolean>(false);
  const [instAvwapShowOpexMarker, setInstAvwapShowOpexMarker] = useState<boolean>(false);
  const [quantCurveEnabled, setQuantCurveEnabled] = useState<Readonly<Record<string, boolean>>>(
    EMPTY_QUANT_CURVE_ENABLED,
  );
  useEffect(() => {
    if (prevIsArMarketRef.current !== isArMarket) {
      prevIsArMarketRef.current = isArMarket;
      setAvwapMode(isArMarket ? 'MONTH_START' : 'QUANT_INSTITUTIONAL');
    }
  }, [isArMarket]);
  useEffect(() => {
    setInstAvwapFocusedAnchorId(null);
    setInstAvwapWeeklyBandsOverride(false);
    setQuantCurveEnabled(EMPTY_QUANT_CURVE_ENABLED);
  }, [currentStockKey]);
  const [overlays, setOverlays] = useState<OverlayVisibilityState>({
    emas: true,
    sessionVwap: true,
    avwap: true,
    volumeProfile: true,
    nakedPocs: false,
    optionWalls: true,
    executionPositions: true,
  });

  const [cached1hSma200, setCached1hSma200] = useState<{
    readonly key: string;
    readonly value: number | null;
  } | null>(null);

  const [usBarsByKey, setUsBarsByKey] = useState<Readonly<Record<string, UsTerminalBarsResponseDto>>>({});
  // Pieza 38: velas reales ARS de /api/bars?market=AR para tickers argentinos.
  const [arBarsByKey, setArBarsByKey] = useState<Readonly<Record<string, UsTerminalBarsResponseDto>>>({});
  const [arFallbackNotice, setArFallbackNotice] = useState<{
    readonly requested: TerminalTimeframe;
    readonly effective: '1D';
    readonly reason: string | null;
  } | null>(null);
  const loadingRequestIdRef = useRef(0);
  const [pendingSources, setLoading] = useState({ bars: false, snapshot: true, chain: false });
  const { bars: loading, snapshot: snapshotLoading, chain: chainLoading } = pendingSources;
  const [loadError, setLoadError] = useState<string | null>(null);
  const mainLogicalRef = useRef<((range: LogicalRangeAlias) => void) | null>(null);
  const lowerLogicalRef = useRef<((range: LogicalRangeAlias) => void) | null>(null);
  const getMainLogicalRangeRef = useRef<(() => LogicalRangeAlias | null) | null>(null);
  const mainCrosshairRef = useRef<((time: number | null) => void) | null>(null);
  const lowerCrosshairRef = useRef<((time: number | null) => void) | null>(null);
  const hasOverviewRef = useRef(runtime.hasOverview);
  hasOverviewRef.current = runtime.hasOverview;

  const liveQuote = useAtomicMarketQuote(isArMarket ? 'AR' : 'US', cleanTicker, 250);
  const liveHeaderFlash = useLivePriceFlash(liveQuote?.price ?? null);

  useEffect(() => {
    if (runtime.optionsUnderlyingsStatus === 'IDLE') {
      void requestOptionsUniverse();
    }
  }, [runtime.optionsUnderlyingsStatus]);

  useEffect(() => {
    const controller = new AbortController();
    const requestId = loadingRequestIdRef.current + 1;
    loadingRequestIdRef.current = requestId;
    setLoading({ bars: true, snapshot: true, chain: isArMarket });
    setLoadError(null);
    setHighlightedLevel(null);
    if (clickedAnchorStockKeyRef.current !== currentStockKey) {
      clickedAnchorStockKeyRef.current = currentStockKey;
      setClickedAnchorTimeSec(null);
    }
    setArFallbackNotice(null);
    if (!hasOverviewRef.current) void refreshOverview(false, controller.signal);

    // Pieza 50.4: `1W` se deriva 100 % en cliente desde las velas `1D`; jamás se llama
    // `/api/bars?timeframe=1W` ni `/api/ar/stock?timeframe=1W`. Si el 1D ya está en
    // memoria no se emite ningún fetch.
    const apiTimeframe: TerminalTimeframe = timeframe === '1W' ? '1D' : timeframe;
    const storageTimeframe: TerminalTimeframe = timeframe === '1W' ? '1D' : timeframe;
    const wantsDailySeries = timeframe === '1D' || timeframe === '1W';
    const oneDayAlreadyLoaded =
      timeframe === '1W' &&
      (isArMarket
        ? (arBarsByKey[`${currentStockKey}:1D`]?.bars.length ?? 0) > 0 ||
          (stockDetail?.historicalBars.length ?? 0) > 0
        : (usBarsByKey[`${currentStockKey}:1D`]?.bars.length ?? 0) > 0);
    if (oneDayAlreadyLoaded) {
      setLoading({ bars: false, snapshot: false, chain: false });
      return undefined;
    }

    const isCurrent = (): boolean => requestId === loadingRequestIdRef.current && !controller.signal.aborted;
    const requestOptionsChain = (symbol: string) =>
      requestLiveOptionsChain('AR:' + symbol, false, undefined, controller.signal);

    const load = async (): Promise<void> => {
      try {
        if (isArMarket) {
          // Pieza 41 + 43: BYMA usa /api/bars?market=AR con fallback no destructivo a 1D
          // para todos los timeframes intradiarios (`1m`, `5m`, `15m`, `1h`, `4h`).
          const detailPromise = requestStockDetail(cleanTicker, false, apiTimeframe, controller.signal);
          void detailPromise.catch(() => undefined).finally(() => { if (isCurrent()) setLoading(prev => ({ ...prev, snapshot: false })); });
          void requestOptionsChain(cleanTicker).catch(() => undefined).finally(() => { if (isCurrent()) setLoading(prev => ({ ...prev, chain: false })); });
          let arBarsRes = await requestTerminalBars(cleanTicker, apiTimeframe, {
            visibleBars: 1_250,
            market: 'AR',
            signal: controller.signal,
          }).catch(() => null);
          if (!isCurrent()) return;

          if ((arBarsRes === null || arBarsRes.bars.length === 0) && !wantsDailySeries) {
            arBarsRes = await requestTerminalBars(cleanTicker, '1D', {
              visibleBars: 1_250,
              market: 'AR',
              signal: controller.signal,
            }).catch(() => null);
            if (!isCurrent()) return;
            if (arBarsRes !== null && arBarsRes.bars.length > 0) {
              setArFallbackNotice({
                requested: timeframe,
                effective: '1D',
                reason: arBarsRes.fallbackReason ?? `NO_${timeframe.toUpperCase()}_BARS_AR`,
              });
            }
          } else if (
            arBarsRes !== null &&
            !wantsDailySeries &&
            arBarsRes.effectiveTimeframe === '1D'
          ) {
            setArFallbackNotice({
              requested: timeframe,
              effective: '1D',
              reason: arBarsRes.fallbackReason ?? null,
            });
          }

          if (arBarsRes !== null && arBarsRes.bars.length > 0) {
            const finalArBars = arBarsRes;
            setArBarsByKey((prev) => ({
              ...prev,
              [`${currentStockKey}:${storageTimeframe}`]: finalArBars,
              ...(finalArBars.effectiveTimeframe === '1D' || storageTimeframe === '1D'
                ? { [`${currentStockKey}:1D`]: finalArBars }
                : {}),
            }));
            setLoadError(null);
          } else {
            const detailRes = await detailPromise.catch(() => null);
            if (!isCurrent()) return;
            if (detailRes !== null && detailRes.historicalBars.length > 0) {
              if (!wantsDailySeries) {
                setArFallbackNotice({
                  requested: timeframe,
                  effective: '1D',
                  reason: `NO_${timeframe.toUpperCase()}_BARS_AR`,
                });
              }
              setLoadError(null);
            } else {
              setLoadError(`No se pudieron cargar velas para ${cleanTicker} (${timeframe}).`);
            }
          }
        } else {
          const barsPromise = requestTerminalBars(cleanTicker, apiTimeframe, {
            // Omit visibleBars: the backend owns adaptive defaults and ET sessions.
            adaptiveWindow: true,
            includeOverlays: false,
            signal: controller.signal,
          });
          void requestUsSnapshot(cleanTicker, { prefetch: false, signal: controller.signal })
            .catch(() => undefined).finally(() => { if (isCurrent()) setLoading(prev => ({ ...prev, snapshot: false })); });
          const barsRes = await barsPromise;
          if (!isCurrent()) return;
          if (barsRes) {
            setUsBarsByKey((prev) => ({
              ...prev,
              [`${currentStockKey}:${storageTimeframe}`]: barsRes,
            }));
          } else {
            setLoadError(`No se pudieron cargar velas para ${cleanTicker} (${timeframe}).`);
          }
        }
      } catch {
        if (isCurrent()) {
          setLoadError(`Sincronización interrumpida para ${cleanTicker} (${timeframe}).`);
        }
      } finally {
        if (isCurrent()) setLoading(prev => ({ ...prev, bars: false }));
      }
    };

    void load();
    return () => controller.abort();
  }, [cleanTicker, currentStockKey, timeframe, isArMarket]);

  // Pieza 50.5: al cambiar de ticker, todos los roles Auto-AVWAP vuelven a visibles.
  useEffect(() => {
    setAutoAnchorEnabled({ SUPPORT: true, RESISTANCE: true, EVENT: true });
  }, [currentStockKey]);

  const stockDetail = runtime.stockDetail as ArStockDetailWithOverlays | undefined;
  // Pieza 50.3: lectura aislada por mercado (`AR:<ticker>` vs `US:<ticker>`).
  const arOptions = runtime.arOptions;
  const usSnap = runtime.usSnap;
  const deskKey = (isArMarket ? 'AR:' : 'US:') + cleanTicker;
  const desk = useOptionsDesk(deskKey);
  const { options: deskOptions } = useLiveOptionsSlice(deskKey);
  const localExposure = (isArMarket ? arOptions : deskOptions)?.exposureSummaryByExpiry?.[desk.expiry];
  const scopedAr = desk.aggregate ? arOptions?.exposureSummary : localExposure;
  const scopedUs = desk.aggregate ? usSnap?.exposureSummary : localExposure;
  const projection = useMemo(() => !desk.project ? [] : [
    ...new Set(desk.strikes), ...new Set(desk.breakevens),
  ].filter(price => Number.isFinite(price) && price > 0).map(price => ({
    price, title: desk.breakevens.includes(price) ? 'BE' : 'Strike',
  })), [desk]);
  const usBarsResp = !isArMarket ? usBarsByKey[`${currentStockKey}:${timeframe}`] : undefined;
  // Pieza 50.4: `1W` se deriva de las velas `1D` ya cargadas (sin request propio).
  const usBars1dResp = !isArMarket ? usBarsByKey[`${currentStockKey}:1D`] : undefined;
  useEffect(() => {
    if (usBars1dResp?.symbol === cleanTicker && usBars1dResp.timeframe === '1D') {
      setUsBarsMemoryEntry(cleanTicker, '1D', usBars1dResp);
    }
  }, [cleanTicker, usBars1dResp]);
  // Pieza 38 / 43: velas reales ARS servidas por /api/bars?market=AR (fallback automático a 1D).
  const arBarsResp = isArMarket ? arBarsByKey[`${currentStockKey}:${timeframe}`] : undefined;
  const arBars1dResp = isArMarket ? arBarsByKey[`${currentStockKey}:1D`] : undefined;
  // Pieza 50.4: en `1W` el contexto US se alimenta del mismo dataset 1D que el resample.
  const usBarsContextResp = timeframe === '1W' ? usBars1dResp : usBarsResp;

  // Share only the visible market's last completed daily candle while the selector is open.
  const dailySource = isArMarket ? arBars1dResp : usBars1dResp;
  const searchClose = dailySource?.timeframe === '1D' ? dailySource.bars.at(-1)?.close : undefined;
  useEffect(() => {
    if (!selectorOpen || searchClose === undefined || !Number.isFinite(searchClose)) return;
    onSearchClosePrice({ key: currentStockKey, value: searchClose });
    return () => onSearchClosePrice(null);
  }, [currentStockKey, onSearchClosePrice, searchClose, selectorOpen]);

  const snapshotAsOf = isArMarket ? stockDetail?.asOfUtcSec : usSnap?.asOfUtcSec;
  const arQuote = stockDetail?.stock ?? runtime.overviewArStock ?? runtime.overviewCedear;
  const snapQuote = usSnap?.marketContext?.unifiedQuotes?.find(q => q.ticker.toUpperCase() === cleanTicker);
  const sessionBadge = isArMarket ? null : formatExtendedSessionBadge(liveQuote?.sessionPhase ?? snapQuote?.sessionPhase ?? null);
  const liveExtended = sessionBadge !== null && Number.isFinite(liveQuote?.extendedPrice);
  const snapExtended = sessionBadge !== null && Number.isFinite(snapQuote?.extendedPrice);
  const displayedBars = isArMarket ? (arBarsResp ?? arBars1dResp) : usBarsContextResp;
  const overviewOnly = isArMarket && !stockDetail?.stock && !!arQuote;
  const snapshotFeed = isArMarket ? (overviewOnly ? runtime.overview?.feedStatus : stockDetail?.feedStatus) : usSnap?.feedMode;
  const displayedQuote = selectDetailQuote({
    price: liveExtended ? liveQuote?.extendedPrice : liveQuote?.price,
    asOf: liveQuote?.asOfUtcSec, extended: liveExtended,
    change: liveExtended ? liveQuote?.extendedChangePct : liveQuote?.changePct,
  }, {
    price: isArMarket ? arQuote?.last : snapExtended ? snapQuote?.extendedPrice
      : snapQuote?.price ?? usSnap?.envelope?.snapshot?.metrics?.spot ?? usSnap?.envelope?.metrics?.spot?.value,
    asOf: overviewOnly ? runtime.overview?.asOfUtcSec : snapshotAsOf, extended: snapExtended,
    change: isArMarket ? arQuote?.deltaPct : snapExtended ? snapQuote?.extendedChangePct : snapQuote?.changePct,
  }, {
    price: displayedBars?.bars.at(-1)?.close ?? stockDetail?.historicalBars.at(-1)?.close,
    asOf: displayedBars?.bars.length ? displayedBars.asOfUtcSec : stockDetail?.asOfUtcSec,
  });
  const { price: spot, source: quoteSource, asOf: displayAsOf, change: quoteChange } = displayedQuote;
  const usExtendedBadge = displayedQuote.extended ? sessionBadge : null;

  const contextInfo: StockContextBannerInfo = useMemo(() => {
    const cclMed = normalizeFiniteOrNull(runtime.overviewCclMedian);
    if (isArMarket) {
      const ovStock = stockDetail?.stock ?? runtime.overviewArStock;
      const cedearStock = runtime.overviewCedear;
      const arMeta =
        AR_STOCKS.find((stock) => stock.ticker === cleanTicker) ??
        AR_GENERAL_PANEL_STOCKS.find((stock) => stock.ticker === cleanTicker);
      const adrTickerRaw = ovStock?.adrTicker?.replace(/ US$/i, '').trim().toUpperCase() ?? null;
      const adrUsd = normalizeFiniteOrNull(ovStock?.adrPrice);
      const adrRatio = normalizeFiniteOrNull(ovStock?.adrRatio);
      const hasAdr = adrTickerRaw !== null && adrRatio !== null && adrRatio > 0;
      const impliedCcl =
        hasAdr && spot !== null && adrUsd !== null && adrRatio !== null
          ? (spot * adrRatio) / adrUsd
          : normalizeFiniteOrNull(ovStock?.cclImplicit ?? cedearStock?.cclImplicit);
      const theoreticalArs =
        hasAdr && adrUsd !== null && cclMed !== null && adrRatio !== null
          ? (adrUsd * cclMed) / adrRatio
          : null;
      const arbitrageGapPct =
        spot !== null && theoreticalArs !== null && theoreticalArs > 0
          ? ((spot / theoreticalArs) - 1) * 100
          : null;
      return {
        market: 'AR',
        ticker: cleanTicker,
        name: ovStock?.name ?? cedearStock?.name ?? arMeta?.name ?? instrument?.name ?? cleanTicker,
        marketLabel: stockMode === 'ADR_USD' ? 'ADR · USD' : cedearStock !== null ? 'CEDEAR · BYMA' : 'BYMA 24hs',
        currencySymbol: 'ARS',
        spot,
        prevClose: normalizeFiniteOrNull(ovStock?.prevClose),
        changePct: quoteChange,
        dayLow: normalizeFiniteOrNull(ovStock?.low ?? cedearStock?.low),
        dayHigh: normalizeFiniteOrNull(ovStock?.high ?? cedearStock?.high),
        volumeCompact: normalizeFiniteOrNull(ovStock?.volumeM ?? cedearStock?.volumeM) !== null
          ? `$ ${fmtNum(ovStock?.volumeM ?? cedearStock?.volumeM, 1)} M`
          : '—',
        volRelative: normalizeFiniteOrNull(ovStock?.volMultiple ?? cedearStock?.volMultiple),
        feedStatus: stockDetail?.feedStatus ?? runtime.feedStatus ?? 'NO_DATA',
        intradayProvenanceNote: null,
        arHasAdr: hasAdr,
        adrUsTicker: adrTickerRaw,
        adrUsdPrice: adrUsd,
        adrRatio,
        impliedCcl,
        theoreticalArsPrice: theoreticalArs,
        arbitrageGapPct,
        arAssetType: stockDetail?.assetType ?? (cedearStock !== null ? 'CEDEAR' : 'STOCK'),
        bondTirPct: null,
        bondParityPct: null,
        marketCclMedian: cclMed,
        nbboBid: null,
        nbboAsk: null,
        nbboBidSize: null,
        nbboAskSize: null,
        nbboSpreadPct: null,
        cedearTicker: null,
        cedearRatio: null,
        cedearArsPrice: null,
        cedearCclMismatchPct: null,
      };
    }

    const usMeta = US_MARKET_DATA.find((stock) => stock.ticker === cleanTicker);
    const selectorMeta = runtime.optionsUnderlyings.find((meta) => meta.symbol === cleanTicker && meta.market === 'US');
    const matchedCedear = runtime.overviewCedear;
    const cedPrice = normalizeFiniteOrNull(matchedCedear?.last);
    const cedRatio = normalizeFiniteOrNull(matchedCedear?.adrRatio);
    const impliedCcl =
      cedPrice !== null && spot !== null && cedRatio !== null
        ? (cedPrice * cedRatio) / spot
        : normalizeFiniteOrNull(matchedCedear?.cclImplicit);
    const cclMismatchPct =
      impliedCcl !== null && cclMed !== null && cclMed > 0 ? ((impliedCcl / cclMed) - 1) * 100 : null;
    const volM = normalizeFiniteOrNull(snapQuote?.volumeM);
    const volumeCompact =
      volM !== null
        ? `US$ ${fmtNum(volM, 1)} M`
        : normalizeFiniteOrNull(snapQuote?.volume) !== null
          ? `${fmtNum((snapQuote?.volume ?? Number.NaN) / 1_000_000, 2)} M acc.`
          : '—';
    return {
      market: 'US',
      ticker: cleanTicker,
      name: selectorMeta?.name ?? usMeta?.name ?? instrument?.name ?? cleanTicker,
      marketLabel: `US · ${stockExchange}${stockRoute?.isAdr === true ? ' · ADR' : ''}`,
      currencySymbol: 'USD',
      spot,
      prevClose: normalizeFiniteOrNull(liveQuote?.previousClose ?? snapQuote?.previousClose),
      changePct: quoteChange,
      dayLow: normalizeFiniteOrNull(liveQuote?.dayLow ?? snapQuote?.dayLow),
      dayHigh: normalizeFiniteOrNull(liveQuote?.dayHigh ?? snapQuote?.dayHigh),
      volumeCompact,
      volRelative: normalizeFiniteOrNull(usMeta?.volMultiple),
      feedStatus: usSnap?.feedMode ?? (usBarsContextResp ? 'PARTIAL' : 'NO_DATA'),
      intradayProvenanceNote: null,
      arHasAdr: false,
      adrUsTicker: cleanTicker,
      adrUsdPrice: spot,
      adrRatio: null,
      impliedCcl,
      theoreticalArsPrice: null,
      arbitrageGapPct: null,
      arAssetType: 'US_STOCK',
      bondTirPct: null,
      bondParityPct: null,
      marketCclMedian: cclMed,
      nbboBid: normalizeFiniteOrNull(snapQuote?.bid),
      nbboAsk: normalizeFiniteOrNull(snapQuote?.ask),
      nbboBidSize: normalizeFiniteOrNull(snapQuote?.bidSize),
      nbboAskSize: normalizeFiniteOrNull(snapQuote?.askSize),
      nbboSpreadPct: normalizeFiniteOrNull(snapQuote?.spreadPct),
      cedearTicker: matchedCedear?.ticker ?? null,
      cedearRatio: cedRatio,
      cedearArsPrice: cedPrice,
      cedearCclMismatchPct: cclMismatchPct,
    };
  }, [cleanTicker, instrument, isArMarket, liveQuote, stockExchange, stockMode, stockRoute?.isAdr, runtime.feedStatus, runtime.optionsUnderlyings, runtime.overviewArStock, runtime.overviewCclMedian, runtime.overviewCedear, stockDetail, usBarsContextResp, usSnap, snapQuote, spot, quoteChange]);

  const isArIntradayFallbackActive =
    isArMarket &&
    timeframe !== '1D' &&
    timeframe !== '1W' &&
    (arBarsResp?.effectiveTimeframe === '1D' ||
      arFallbackNotice !== null ||
      ((arBarsResp?.bars.length ?? 0) === 0 &&
        ((arBars1dResp?.bars.length ?? 0) > 0 || (stockDetail?.historicalBars.length ?? 0) > 0)));
  const effectiveChartTimeframe: TerminalTimeframe = isArIntradayFallbackActive ? '1D' : timeframe;
  const institutionalAvwapVm = useMemo(
    () =>
      buildInstitutionalAvwapContextViewModel({
        context: !isArMarket ? (usSnap?.institutionalAvwapContext ?? null) : null,
        activeTimeframe: mapUiTimeframeToAvwapTimeframe(effectiveChartTimeframe),
        preferences: {
          focusedAnchorId: instAvwapFocusedAnchorId,
          showFocusedBands: instAvwapShowFocusedBands,
          showWeeklyBandsOverride: instAvwapWeeklyBandsOverride,
          showOpexResetMarker: instAvwapShowOpexMarker,
        },
      }),
    [
      isArMarket,
      usSnap?.institutionalAvwapContext,
      effectiveChartTimeframe,
      instAvwapFocusedAnchorId,
      instAvwapShowFocusedBands,
      instAvwapWeeklyBandsOverride,
      instAvwapShowOpexMarker,
    ],
  );
  const [maPresetsByTimeframe,setMaPresetsByTimeframe]=useState<Readonly<Record<string,MaPreset>>>({});
  const maPreset=useMemo(()=>maPresetsByTimeframe[effectiveChartTimeframe]??resolveMaPresetForTimeframe(effectiveChartTimeframe),[maPresetsByTimeframe,effectiveChartTimeframe]);
  const updateMaPreset=(patch:Partial<Pick<MaPreset,'fastType'|'visible'|'sessionVwap'|'mtfEma20'>>):void=>{
    setMaPresetsByTimeframe(previous=>({...previous,[effectiveChartTimeframe]:overrideMaPreset(previous[effectiveChartTimeframe]??resolveMaPresetForTimeframe(effectiveChartTimeframe),patch)}));
  };
  // Opt-in acquisition is isolated from the ordinary REST effect and never runs in a tick.
  useEffect(()=>{
    if(isArMarket||vpHorizon!=='252R'||timeframe!=='1m'||!maPreset.mtfEma20||usBarsResp===undefined||usBarsResp.ema20_5m?.acquisitionAttempted===true||
      usBarsResp.ema20_5m?.status==='CONFIRMED')return;
    const controller=new AbortController();
    void requestTerminalBars(cleanTicker,'1m',{adaptiveWindow:true,includeOverlays:false,includeMtfEma:true,signal:controller.signal}).then(response=>{
      if(response!==null&&!controller.signal.aborted)setUsBarsByKey(previous=>({...previous,[`${currentStockKey}:1m`]:response}));
    }).catch(()=>{/* The ordinary response remains explicit UNAVAILABLE. */});
    return()=>controller.abort();
  },[cleanTicker,currentStockKey,timeframe,isArMarket,maPreset.mtfEma20,usBarsResp,vpHorizon]);

  // Adquisición opt-in de horizontes VP 1D/5D/20D cuando no están cubiertos aún; jamás en ticks.
  useEffect(() => {
    if (isArMarket || (vpHorizon !== '1D' && vpHorizon !== '5D' && vpHorizon !== '20D')) return;
    if (usBarsResp === undefined) return;
    const payload = usBarsResp.volumeProfilesByHorizon;
    const needEma = timeframe === '1m' && maPreset.mtfEma20;
    const emaReady = !needEma || usBarsResp.ema20_5m?.acquisitionAttempted || usBarsResp.ema20_5m?.status === 'CONFIRMED';
    if (emaReady && payload?.acquisitionAttempted && payload.rthOnly === vpRthOnly &&
        payload.methodology === 'OHLCV_TRIANGULAR_VW_HYBRID') return;
    const apiTf: TerminalTimeframe = timeframe === '1W' ? '1D' : timeframe;
    const controller = new AbortController();
    void requestTerminalBars(cleanTicker, apiTf, {
      adaptiveWindow: true,
      includeOverlays: false,
      includeVpHorizons: true, vpRthOnly,
      includeMtfEma: needEma,
      signal: controller.signal,
    })
      .then((response) => {
        if (response !== null && !controller.signal.aborted) {
          setUsBarsByKey((prev) => ({ ...prev, [`${currentStockKey}:${apiTf}`]: response }));
        }
      })
      .catch(() => {
        /* Degradación honesta UNAVAILABLE cuando no hay cobertura intradiaria. */
      });
    return () => controller.abort();
  }, [cleanTicker, currentStockKey, isArMarket, timeframe, usBarsResp, vpHorizon, vpRthOnly, maPreset.mtfEma20]);

  useEffect(() => {
    if (isArMarket || effectiveChartTimeframe === '1h') return;
    const server1h = usSnap?.microstructure?.mtf?.sma200_1h;
    if (server1h !== undefined && server1h !== null && Number.isFinite(server1h)) return;
    if (cached1hSma200?.key === currentStockKey) return;
    const controller = new AbortController();
    void requestTerminalBars(cleanTicker, '1h', {
      market: 'US',
      visibleBars: 2,
      includeOverlays: false,
      signal: controller.signal,
    })
      .then((res) => {
        if (controller.signal.aborted) return;
        const val = res?.movingAverages?.values.sma200.at(-1);
        setCached1hSma200({
          key: currentStockKey,
          value: val !== undefined && val !== null && Number.isFinite(val) ? val : null,
        });
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setCached1hSma200({ key: currentStockKey, value: null });
        }
      });
    return () => controller.abort();
  }, [isArMarket, effectiveChartTimeframe, usSnap?.microstructure?.mtf?.sma200_1h, cached1hSma200?.key, currentStockKey, cleanTicker]);

  const arFallbackInfoText = isArIntradayFallbackActive
    ? `BYMA sin histórico ${timeframe.toUpperCase()} · mostrando 1D real`
    : null;

  const effectiveClickedAnchorTimeSec =
    avwapMode === 'CLICKED_CANDLE' ? clickedAnchorTimeSec : null;
  const arHistoricalBars = stockDetail?.historicalBars;

  const chartBundle: PanoramicChartBundle = useMemo(() => {
    let rawBars: readonly MinimalOhlcvBar[] = [];
    let intradayUnavailableReason: string | null = null;

    if (isArMarket) {
      // Pieza 38 / 43: 1D prioriza /api/bars?market=AR; cualquier timeframe
      // intradiario BYMA sin velas locales cae automáticamente a 1D real sin
      // dejar el canvas en negro ni disparar un error rojo destructivo.
      if (timeframe === '1W') {
        // Pieza 50.4: semanal derivado 100 % en cliente desde las velas 1D.
        rawBars =
          arBars1dResp !== undefined && arBars1dResp.bars.length > 0
            ? arBars1dResp.bars
            : (arHistoricalBars ?? []);
      } else if (timeframe === '1D') {
        rawBars =
          arBarsResp !== undefined && arBarsResp.bars.length > 0
            ? arBarsResp.bars
            : (arHistoricalBars ?? []);
      } else if (arBarsResp !== undefined && arBarsResp.bars.length > 0) {
        rawBars = arBarsResp.bars;
      } else if (arBars1dResp !== undefined && arBars1dResp.bars.length > 0) {
        rawBars = arBars1dResp.bars;
      } else if ((arHistoricalBars?.length ?? 0) > 0) {
        rawBars = arHistoricalBars ?? [];
      } else {
        intradayUnavailableReason = `Sin histórico disponible para ${cleanTicker} (${timeframe})`;
      }
    } else {
      rawBars = timeframe === '1W' ? (usBars1dResp?.bars ?? []) : (usBarsResp?.bars ?? []);
    }

    const dedupDaily = dedupAndSortBars(rawBars);
    // Pieza 50.4: en `1W` las velas diarias se resamplean a semanales nativas (lunes–viernes)
    // en la zona horaria del mercado; el resto de timeframes usa las barras tal cual.
    const maResponse=isArMarket?(timeframe==='1W'?arBars1dResp:arBarsResp):(timeframe==='1W'?usBars1dResp:usBarsResp);
    const weeklyMa=effectiveChartTimeframe==='1W'?maResponse?.weeklyMovingAverages:undefined;
    const bars: readonly MinimalOhlcvBar[] = weeklyMa!==undefined?weeklyMa.bars :
      effectiveChartTimeframe === '1W'
        ? resampleDailyToWeekly(
            toWeeklyResampleBars(dedupDaily),
            isArMarket ? AR_MARKET_TIMEZONE : US_MARKET_TIMEZONE,
          )
        : dedupDaily;
    const closes = bars.map((bar) => bar.close);
    const movingAverages=weeklyMa?.movingAverages??maResponse?.movingAverages;
    const maAligned=movingAverages!==undefined&&movingAverages.times.length===bars.length&&movingAverages.times.every((time,i)=>time===bars[i]?.time)?movingAverages:undefined;
    const maData=maAligned??serializeMovingAverages(toWeeklyResampleBars(bars));
    const isIntraday = effectiveChartTimeframe !== '1D' && effectiveChartTimeframe !== '1W';
    const ema9 = maAligned?.values.ema9 ?? computeEmaSeriesPure(closes, 9).map(normalizeFiniteOrNull);
    const ema21 = maAligned?.values.ema21 ?? computeEmaSeriesPure(closes, 21).map(normalizeFiniteOrNull);
    const ema50 = maAligned?.values.ema50 ?? computeEmaSeriesPure(closes, 50).map(normalizeFiniteOrNull);
    const ema200 = maAligned?.values.ema200 ?? computeEmaSeriesPure(closes, 200).map(normalizeFiniteOrNull);
    // Pieza 50.6: en US el VWAP de sesión proviene del backend (`overlays.sessionVwap`,
    // alineado por `time` desde las parejas originales); jamás se recalcula en local.
    // `sessionVwapSupported` desactiva el overlay en marcos no soportados (1h/4h/1D/1W)
    // y un overlay ausente o desalineado deja la serie vacía, sin respaldo local.
    const usSessionVwapAvailable =
      !isArMarket &&
      usBarsResp !== undefined &&
      usBarsResp.overlays.sessionVwapSupported === true &&
      effectiveChartTimeframe !== '1h' &&
      effectiveChartTimeframe !== '4h' &&
      !(effectiveChartTimeframe === '1D' || effectiveChartTimeframe === '1W');
    const sessionVwap: readonly (number | null)[] = isArMarket
      ? computeSessionVwapPure(bars, isIntraday, -10_800).map(normalizeFiniteOrNull)
      : usSessionVwapAvailable && usBarsResp !== undefined
        ? (alignSessionVwapOverlayByTime(rawBars, usBarsResp.overlays.sessionVwap, bars) ?? [])
        : [];
    const sessionVwapAvailable = isArMarket ? isIntraday : usSessionVwapAvailable;
    const lastClosedEma =
      bars.length >= 2
        ? {
            9: ema9[bars.length - 2] ?? null,
            21: ema21[bars.length - 2] ?? null,
            50: ema50[bars.length - 2] ?? null,
            200: ema200[bars.length - 2] ?? null,
          }
        : { 9: null, 21: null, 50: null, 200: null };

    const market: 'US' | 'AR' = isArMarket ? 'AR' : 'US';
    const isAutoAvwapMode = avwapMode === 'AUTO_INSTITUTIONAL';
    let bundleAvwapSeries: readonly (number | null)[] = [];
    let bundleAvwapUpper1: readonly (number | null)[] = [];
    let bundleAvwapLower1: readonly (number | null)[] = [];
    let bundleAvwapUpper2: readonly (number | null)[] = [];
    let bundleAvwapLower2: readonly (number | null)[] = [];
    let bundleAvwapAnchorAvailable = false;
    let bundleAvwapEffectiveAnchorTimeSec: number | null = null;
    let bundleAvwapAnchorDateSec: number | null = null;
    let bundleAvwapCoverage: AvwapAnchorCoverage = 'unavailable';
    const monthCanonical = avwapMode === 'MONTH_START' && effectiveChartTimeframe !== '1W'
      ? (isArMarket ? arBarsResp?.monthStartCanonicalAvwap : usBarsResp?.monthStartCanonicalAvwap) : undefined;

    if (
      effectiveChartTimeframe === '1W' &&
      (avwapMode === 'MONTH_START' || avwapMode === 'YEAR_START')
    ) {
      // Pieza 50.7 (Bloque B, decisión 1W): YTD/MTD se calculan sobre el 1D ya
      // cargado (sin REST nuevo), incluyendo solo ruedas del período (sin
      // volumen anterior al ancla) y se proyectan a la vela semanal como
      // coordenada gráfica (último cierre diario incluido, no la apertura).
      const dailySource = dedupAndSortBars(
        isArMarket ? (arBars1dResp?.bars ?? []) : (usBars1dResp?.bars ?? []),
      );
      const projected = projectDailyAvwapToWeeklyPure(bars, dailySource, avwapMode, market);
      bundleAvwapSeries = projected.vwap.map(normalizeFiniteOrNull);
      bundleAvwapUpper1 = projected.upper1.map(normalizeFiniteOrNull);
      bundleAvwapLower1 = projected.lower1.map(normalizeFiniteOrNull);
      bundleAvwapUpper2 = projected.upper2.map(normalizeFiniteOrNull);
      bundleAvwapLower2 = projected.lower2.map(normalizeFiniteOrNull);
      bundleAvwapCoverage = projected.coverage;
      bundleAvwapAnchorAvailable = projected.anchorWeeklyTimeSec !== null;
      bundleAvwapEffectiveAnchorTimeSec = projected.anchorWeeklyTimeSec;
      bundleAvwapAnchorDateSec = projected.anchorDailyTimeSec;
    } else if (monthCanonical !== undefined && monthCanonical.seed.coverageQuality !== 'UNAVAILABLE') {
      const canonical = canonicalMonthOverlayPure(monthCanonical,bars);
      bundleAvwapSeries = canonical.vwap.map(normalizeFiniteOrNull);
      bundleAvwapUpper1 = canonical.upper1.map(normalizeFiniteOrNull);
      bundleAvwapLower1 = canonical.lower1.map(normalizeFiniteOrNull);
      bundleAvwapUpper2 = canonical.upper2.map(normalizeFiniteOrNull);
      bundleAvwapLower2 = canonical.lower2.map(normalizeFiniteOrNull);
      bundleAvwapCoverage = canonical.coverage;
      bundleAvwapAnchorAvailable = canonical.anchorIndex >= 0;
      bundleAvwapEffectiveAnchorTimeSec = canonical.anchorTimeSec;
      bundleAvwapAnchorDateSec = monthCanonical.seed.anchorTimestamp;
    } else if (avwapMode !== 'AUTO_INSTITUTIONAL' && avwapMode !== 'QUANT_INSTITUTIONAL') {
      // Pieza 50.7 (Bloque A+B): ancla única con fechas civiles del mercado,
      // cobertura acreditada y centro/bandas desde `calculateAnchoredVwap`
      // (HLC3 Welford); el primer punto efectivo fija ancla, fecha y marcador.
      // Pieza 50.4 → 50.7: el snap `findNearestBarIndex(bars, clickedTimeSec)`
      // y la validación de rango viven ahora en `resolveSingleAnchorAvwapPure`
      // (cubiertos por fixture Python independiente).
      const resolution = resolveSingleAnchorAvwapPure(
        bars,
        avwapMode,
        market,
        effectiveClickedAnchorTimeSec,
      );
      const singleAvwap = computeSingleAnchorAvwapOverlayPure(bars, resolution.anchorIndex);
      const avwapAnchorAvailable = singleAvwap.anchorIndex >= 0;
      const avwapEffectiveAnchorTimeSec = singleAvwap.anchorTimeSec;
      bundleAvwapSeries = singleAvwap.vwap.map(normalizeFiniteOrNull);
      bundleAvwapUpper1 = singleAvwap.upper1.map(normalizeFiniteOrNull);
      bundleAvwapLower1 = singleAvwap.lower1.map(normalizeFiniteOrNull);
      bundleAvwapUpper2 = singleAvwap.upper2.map(normalizeFiniteOrNull);
      bundleAvwapLower2 = singleAvwap.lower2.map(normalizeFiniteOrNull);
      bundleAvwapCoverage = avwapAnchorAvailable ? resolution.coverage : 'unavailable';
      bundleAvwapAnchorAvailable = avwapAnchorAvailable;
      bundleAvwapEffectiveAnchorTimeSec = avwapEffectiveAnchorTimeSec;
      bundleAvwapAnchorDateSec = avwapEffectiveAnchorTimeSec;
    }
    if (avwapMode === 'MONTH_START' && monthCanonical?.seed.coverageQuality !== 'COMPLETE_CANONICAL_1M') {
      bundleAvwapCoverage = 'partial';
    }

    const modeLabel = PANORAMIC_AVWAP_MODES.find((mode) => mode.id === avwapMode)?.label ?? '—';

    // Pieza 50.5: anclas institucionales del backend (misma respuesta que alimenta
    // el gráfico; en 1W se toma el dataset 1D del resample). Solo se proyectan en
    // modo Auto; en modos de ancla única el cálculo existente queda intacto.
    const rawAutoAnchors: readonly AutoAvwapAnchorDto[] = isArMarket
      ? (arBarsResp?.autoAvwapAnchors ?? arBars1dResp?.autoAvwapAnchors ?? [])
      : (usBarsResp?.autoAvwapAnchors ?? usBars1dResp?.autoAvwapAnchors ?? []);
    const autoAvwapLines: ComputedAutoAvwapLine[] = [];
    if (isAutoAvwapMode) {
      for (const anchor of rawAutoAnchors) {
        const projectedIndex = resolveAutoAvwapBarIndex(bars, anchor.anchorTimeSec, effectiveChartTimeframe);
        const lineCalc = computeAnchoredVwapWithAnchor(bars, projectedIndex);
        autoAvwapLines.push({
          currentAvwap: anchor.currentAvwap,
          role: anchor.role,
          anchorTimeSec: anchor.anchorTimeSec,
          effectiveAnchorTimeSec: lineCalc.effectiveAnchorTime,
          series: lineCalc.series.map(normalizeFiniteOrNull),
          score: anchor.score,
          sources: anchor.sources,
          eventLabel: anchor.eventLabel,
          inRange: lineCalc.effectiveAnchorIndex >= 0,
        });
      }
    }

    return {
      movingAverages:maData,
      ...(effectiveChartTimeframe==='1m'&&maResponse?.ema20_5m!==undefined?{ema20_5m:maResponse.ema20_5m}:{}),
      bars,
      ema9,
      ema21,
      ema50,
      ema200,
      lastClosedEma,
      sessionVwap,
      sessionVwapAvailable,
      avwapMode: 'MONTH_START',
      avwapSeries: bundleAvwapSeries,
      avwapUpper1: bundleAvwapUpper1,
      avwapLower1: bundleAvwapLower1,
      avwapUpper2: bundleAvwapUpper2,
      avwapLower2: bundleAvwapLower2,
      avwapAnchorAvailable: bundleAvwapAnchorAvailable,
      avwapAnchorModeLabel: modeLabel,
      avwapEffectiveAnchorTimeSec: bundleAvwapEffectiveAnchorTimeSec,
      avwapAnchorDateSec: bundleAvwapAnchorDateSec,
      avwapCoverage: bundleAvwapCoverage,
      sessionKeyLevels: (isArMarket ? arBarsResp?.sessionKeyLevels : usBarsResp?.sessionKeyLevels) ?? null,
      monthStartCanonicalAvwap: monthCanonical ?? null,
      dailyBarsForWeekly:
        effectiveChartTimeframe === '1W' ? dedupDaily : [],
      autoAvwapLines,
      isAutoAvwapMode,
      benchmarkBars1d: EMPTY_MINIMAL_BARS,
      ivAtmPct: null,
      rv30Pct: null,
      vrpPct: null,
      barsAvailable: bars.length > 0 && intradayUnavailableReason === null,
      intradayUnavailableReason,
    };
  }, [arBars1dResp, arBarsResp, arHistoricalBars, avwapMode, cleanTicker, effectiveChartTimeframe, effectiveClickedAnchorTimeSec, isArMarket, timeframe, usBars1dResp, usBarsResp]);

  const lowerPaneVolAndBench = useMemo(() => {
    let benchmarkBars1d: readonly MinimalOhlcvBar[] = EMPTY_MINIMAL_BARS;
    let ivAtmPct: number | null = null;
    if (isArMarket) {
      benchmarkBars1d = dedupAndSortBars(stockDetail?.benchmarkBars1d ?? []);
      const frontExpiry = arOptions?.expiries.find((expiry) => expiry.ivAtm !== null && expiry.ivAtm > 0) ?? arOptions?.expiries[0];
      if (frontExpiry?.ivAtm != null && Number.isFinite(frontExpiry.ivAtm)) ivAtmPct = frontExpiry.ivAtm * 100;
    } else {
      benchmarkBars1d = dedupAndSortBars(usSnap?.benchmarkBars1d ?? []);
      const ivDecimal =
        usSnap?.volSurfaceSummary?.frontSlice?.ivAtm ??
        usSnap?.volSurfaceSummary?.iv30d ??
        usSnap?.envelope?.snapshot?.metrics?.iv30d ??
        null;
      if (ivDecimal !== null && Number.isFinite(ivDecimal) && ivDecimal > 0) ivAtmPct = ivDecimal * 100;
    }
    const rv30Decimal = isArMarket
      ? stockDetail?.realizedVol20d ?? null
      : usSnap?.envelope?.snapshot?.metrics?.realizedVolAnnualized ?? usSnap?.envelope?.metrics?.realizedVol20d?.value ?? null;
    const rv30Pct = rv30Decimal !== null && Number.isFinite(rv30Decimal) && rv30Decimal > 0 ? rv30Decimal * 100 : null;
    const vrpPct = ivAtmPct !== null && rv30Pct !== null ? ivAtmPct - rv30Pct : null;
    return { benchmarkBars1d, ivAtmPct, rv30Pct, vrpPct };
  }, [arOptions, isArMarket, stockDetail?.benchmarkBars1d, stockDetail?.realizedVol20d, usSnap]);

  const lowerPaneBundle: StockChartSeriesBundle = useMemo(
    () => ({
      ...chartBundle,
      ...lowerPaneVolAndBench,
    }),
    [chartBundle, lowerPaneVolAndBench],
  );

  const pickActiveVpProfile = (
    barsVp: VolumeProfilesByHorizonPayloadDto | undefined | null,
    snapVp: VolumeProfilesByHorizonPayloadDto | undefined | null,
    horizon: VolumeProfileHorizon,
  ): HorizonVolumeProfileDto | null => {
    const eligible = (p: typeof barsVp) => isArMarket || horizon === '252R' ||
      (p?.rthOnly === vpRthOnly && p.methodology === 'OHLCV_TRIANGULAR_VW_HYBRID');
    const a = eligible(barsVp) ? barsVp?.horizons[horizon] ?? null : null;
    const b = eligible(snapVp) ? snapVp?.horizons[horizon] ?? null : null;
    const rank = (p: HorizonVolumeProfileDto | null): number =>
      p === null ? 0 : p.coverageStatus === 'COMPLETE' ? 3 : p.coverageStatus === 'PARTIAL' ? 2 : 1;
    return rank(a) >= rank(b) ? a : b;
  };

  const keyLevels: ChartKeyLevels = useMemo(() => {
    const atrSeries = chartBundle.bars.length > 14 ? computeWilderAtrPure(chartBundle.bars, 14) : [];
    const fallbackAtr = normalizeFiniteOrNull(atrSeries.at(-1));
    if (isArMarket) {
      const engines = stockDetail?.institutionalEngines;
      const exposure = scopedAr;
      const activeVp = pickActiveVpProfile(
        arBarsResp?.volumeProfilesByHorizon,
        engines?.volumeProfilesByHorizon,
        vpHorizon,
      );
      const useLegacy252 =
        vpHorizon === '252R' && (activeVp === null || activeVp.coverageStatus === 'UNAVAILABLE');
      const vpOk = activeVp !== null && activeVp.coverageStatus !== 'UNAVAILABLE';
      return {
        poc: useLegacy252
          ? normalizeFiniteOrNull(engines?.volumeProfile?.poc)
          : vpOk
            ? normalizeFiniteOrNull(activeVp.poc)
            : null,
        vah: useLegacy252
          ? normalizeFiniteOrNull(engines?.volumeProfile?.vah)
          : vpOk
            ? normalizeFiniteOrNull(activeVp.vah)
            : null,
        val: useLegacy252
          ? normalizeFiniteOrNull(engines?.volumeProfile?.val)
          : vpOk
            ? normalizeFiniteOrNull(activeVp.val)
            : null,
        // Pieza 50.4: ventana efectiva del perfil (252 ruedas operativas).
        volumeProfileWindowBars: useLegacy252
          ? normalizeFiniteOrNull(
              engines?.volumeProfile?.windowBars ?? engines?.volumeProfile?.closedBarCount,
            )
          : vpOk
            ? normalizeFiniteOrNull(activeVp.sessionsCovered)
            : null,
        vpHorizon,
        vpCoverageStatus: useLegacy252
          ? (engines?.volumeProfile?.status === 'OK'
              ? ((engines.volumeProfile.windowBars ?? 0) >= 252 ? 'COMPLETE' : 'PARTIAL')
              : 'UNAVAILABLE')
          : (activeVp?.coverageStatus ?? 'UNAVAILABLE'),
        vpTickSize: vpOk ? normalizeFiniteOrNull(activeVp.tickSize) : null,
        vpMethodology: activeVp?.methodology ?? 'OHLCV_UNIFORM_BIN',
        hvnZones: vpOk ? activeVp.hvnZones : [],
        lvnZones: vpOk ? activeVp.lvnZones : [],
        callWall: normalizeFiniteOrNull(exposure?.callWallStrike),
        putWall: normalizeFiniteOrNull(exposure?.putWallStrike),
        // Pieza 50.9: solo un cruce único y finito se dibuja como línea.
        zeroGamma:
          exposure?.gammaFlipStatus === 'unique'
            ? normalizeFiniteOrNull(exposure?.gammaFlipSpot)
            : null,
        maxPain: arOptions?.underlying===cleanTicker&&arOptions.feedStatus!=='NO_DATA'
          ? normalizeFiniteOrNull(arOptions.expiries.find(e=>e.expiryCode===arOptions.primaryLiquidExpiryCode&&e.loaded!==false&&e.expiryUtcSec>=(arBarsResp?.asOfUtcSec??arOptions.asOfUtcSec))?.maxPainStrike) : null,
        atr14: normalizeFiniteOrNull(engines?.atr14) ?? fallbackAtr,
        nakedPocs: (engines?.nakedPocs?.activeNakedPocs ?? [])
          .filter((poc): poc is { readonly sessionDate: string; readonly sessionPoc: number } => poc.sessionPoc !== null)
          .map((poc) => ({ sessionDate: poc.sessionDate, price: poc.sessionPoc })),
        fvgs: engines?.fvgs?.activeFvgs ?? [],
        orderBlocks: engines?.orderBlocks?.freshOrderBlocks ?? [],
      };
    }
    const engines = usSnap?.terminalEngines;
    const exposure = scopedUs;
    const activeVp = pickActiveVpProfile(
      usBarsResp?.volumeProfilesByHorizon,
      engines?.volumeProfilesByHorizon,
      vpHorizon,
    );
    const useLegacy252 =
      vpHorizon === '252R' && (activeVp === null || activeVp.coverageStatus === 'UNAVAILABLE');
    const vpOk = activeVp !== null && activeVp.coverageStatus !== 'UNAVAILABLE';
    return {
      poc: useLegacy252
        ? normalizeFiniteOrNull(engines?.volumeProfile?.poc)
        : vpOk
          ? normalizeFiniteOrNull(activeVp.poc)
          : null,
      vah: useLegacy252
        ? normalizeFiniteOrNull(engines?.volumeProfile?.vah)
        : vpOk
          ? normalizeFiniteOrNull(activeVp.vah)
          : null,
      val: useLegacy252
        ? normalizeFiniteOrNull(engines?.volumeProfile?.val)
        : vpOk
          ? normalizeFiniteOrNull(activeVp.val)
          : null,
      // Pieza 50.4: ventana efectiva del perfil (252 ruedas operativas).
      volumeProfileWindowBars: useLegacy252
        ? normalizeFiniteOrNull(
            engines?.volumeProfile?.windowBars ?? engines?.volumeProfile?.closedBarCount,
          )
        : vpOk
          ? normalizeFiniteOrNull(activeVp.sessionsCovered)
          : null,
      vpHorizon,
      vpCoverageStatus: useLegacy252
        ? (engines?.volumeProfile?.status === 'OK'
            ? ((engines.volumeProfile.windowBars ?? 0) >= 252 ? 'COMPLETE' : 'PARTIAL')
            : 'UNAVAILABLE')
        : (activeVp?.coverageStatus ?? 'UNAVAILABLE'),
      vpTickSize: vpOk ? normalizeFiniteOrNull(activeVp.tickSize) : null,
      vpMethodology: activeVp?.methodology ?? 'OHLCV_UNIFORM_BIN',
      hvnZones: vpOk ? activeVp.hvnZones : [],
      lvnZones: vpOk ? activeVp.lvnZones : [],
      callWall: normalizeFiniteOrNull(exposure?.callWallStrike),
      putWall: normalizeFiniteOrNull(exposure?.putWallStrike),
      // Pieza 50.9: solo un cruce único y finito se dibuja como línea.
      zeroGamma:
        exposure?.gammaFlipStatus === 'unique'
          ? normalizeFiniteOrNull(exposure?.gammaFlipSpot)
          : null,
      maxPain: null, // US contract does not currently expose a selected-expiry Max Pain value.
      npocTolerance: engines?.nakedPocs?.touchTolerance,
      atr14: normalizeFiniteOrNull(engines?.atr14d) ?? fallbackAtr,
      nakedPocs: (engines?.nakedPocs?.activeNakedPocs ?? [])
        .filter((poc): poc is { readonly sessionDate: string; readonly sessionPoc: number } => poc.sessionPoc !== null)
        .map((poc) => ({ sessionDate: poc.sessionDate, price: poc.sessionPoc })),
      fvgs: engines?.fvgs?.activeFvgs ?? [],
      orderBlocks: engines?.orderBlocks?.freshOrderBlocks ?? [],
    };
  }, [scopedAr, scopedUs, arOptions, arBarsResp, cleanTicker, chartBundle.bars, isArMarket, stockDetail, usBarsResp, usSnap, vpHorizon, vpRthOnly]);

  // Pieza 50.9: trazabilidad del insumo de exposición. Hora de evaluación ≠ hora de
  // cotización ≠ precio live; un tick del subyacente no mueve niveles ni spot.
  const aggregateExposure = useMemo(() => {
    const exposure = isArMarket ? arOptions?.exposureSummary : usSnap?.exposureSummary;
    return exposure;
  }, [arOptions?.exposureSummary, isArMarket, usSnap?.exposureSummary]);

  // Si falta la traza del vencimiento elegido, no atribuirle la del agregado.
  const traceExposure = desk.aggregate ? aggregateExposure : localExposure;
  const exposureTraceInfo = useMemo(() => {
    const exposure = traceExposure;
    const trace = exposure?.trace;
    const coverage = trace?.coverage ?? 'unknown';
    const coverageLabel =
      coverage === 'complete'
        ? 'cobertura completa'
        : coverage === 'partial'
          ? 'cobertura parcial'
          : 'cobertura desconocida';
    const spot =
      trace !== undefined && trace.valuationSpot !== null && Number.isFinite(trace.valuationSpot)
        ? `${trace.valuationSpot.toFixed(2)}${
            trace.valuationSpotSource !== null ? ` · ${trace.valuationSpotSource}` : ''
          }`
        : '— (sin traza)';
    const quoteTimes = trace?.quoteTimes;
    const quoteLabel =
      trace === undefined
        ? '— (sin hora verificable)'
        : quoteTimes === null || quoteTimes === undefined
          ? 'origen sin hora de puntas acreditada'
          : quoteTimes.knownCount === 0
            ? `sin hora verificable (${String(quoteTimes.unknownCount)} sin hora)`
            : `${String(quoteTimes.knownCount)} con hora · ${String(quoteTimes.unknownCount)} sin hora · edad al evaluar ${String(Math.round(quoteTimes.newestAgeSec ?? 0))}–${String(Math.round(quoteTimes.oldestAgeSec ?? 0))}s`;
    const mode = trace?.quoteMode ?? null;
    const modeLabel =
      mode === 'EOD_CLOSE_REF' ? ' · modo EOD' : mode === 'LIVE_NBBO' ? ' · modo NBBO' : '';
    const engineDates = trace?.engineExpirationDates ?? [];
    const strikeRange = trace?.engineStrikeRange;
    const evaluationSec = trace?.evaluationSec ?? null;
    const evaluationLabel =
      evaluationSec !== null && Number.isFinite(evaluationSec)
        ? formatAvwapAnchorLabel(
            evaluationSec,
            MARKET_TIME_ZONE,
            true,
          )
        : null;
    const evaluationTime =
      evaluationSec !== null && Number.isFinite(evaluationSec)
        ? formatMarketDateTime(evaluationSec)
        : null;
    const scopeRangeText =
      strikeRange?.min !== null && strikeRange?.min !== undefined && strikeRange?.max !== null && strikeRange?.max !== undefined
        ? `${strikeRange.min.toFixed(2)}–${strikeRange.max.toFixed(2)}`
        : '—';
    const scopeLabel =
      trace === undefined || engineDates.length === 0
        ? '—'
        : `${String(engineDates.length)} venc. motor · strikes ${scopeRangeText}${
            evaluationLabel !== null ? ` · eval ${evaluationLabel}` : ''
          }${'payloadContractCount' in trace ? ` · payload ${String(trace.payloadContractCount)}` : ''}`;
    const scopeTitle =
      trace === undefined
        ? undefined
        : `Vencimientos evaluados: ${engineDates.join(', ') || '—'}${
            evaluationTime !== null ? ` · evaluación ${evaluationTime}` : ''
          }${'payloadExpirationDates' in trace ? ` · payload ${trace.payloadExpirationDates.join(', ') || '—'}` : ''}`;
    const status = exposure?.gammaFlipStatus ?? null;
    const candidates = exposure?.gammaFlipCandidates ?? [];
    const candidateText =
      candidates.length > 0 ? ` · candidatos ${candidates.map((value) => value.toFixed(2)).join(', ')}` : '';
    const zeroGammaLabel =
      status === 'unique'
        ? 'cruce único'
        : status === 'multiple_crossings'
          ? `cruces múltiples (${String(candidates.length)})${candidateText}; REST elige el más cercano`
          : status === 'no_crossing'
            ? 'sin cruce en el rango'
            : status === 'indeterminate'
              ? 'cruce indeterminado'
              : '—';
    const arExposure = isArMarket ? scopedAr : null;
    const gexStatus = arExposure?.gexStatus;
    const gexLabel =
      gexStatus === 'UNAVAILABLE_MISSING_OI' ? '— · sin OI verificable'
        : gexStatus === 'INVALID_DATA_OR_MODEL' ? '— · OI inválido o modelo no evaluable'
        : gexStatus === 'PARTIAL_COVERAGE'
          ? `${arExposure?.trace?.directOiInputs ?? 0}/${arExposure?.trace?.oiUniverseInputs ?? '—'} contratos · parcial`
          : gexStatus === 'ESTIMATED_PROXY_OPT_IN' ? 'Proxy opt-in'
          : gexStatus === 'VALID_IAMC_ANEXO_B' ? 'Nominales IAMC'
          : gexStatus === 'VALID_CONTRACT_OI' ? 'OI contractual observado' : '—';
    return [
      { label: 'GEX spot', text: `${spot} · ${coverageLabel}`, title: undefined },
      { label: 'Cotizaciones', text: `${quoteLabel}${modeLabel}`, title: scopeTitle },
      { label: 'Alcance', text: scopeLabel, title: scopeTitle },
      { label: 'Zero-γ', text: zeroGammaLabel, title: undefined },
      { label: 'Supuesto', text: 'calls +1 · puts −1 (modelo teórico)', title: undefined },
      ...(isArMarket ? [{ label: 'OI / GEX', text: gexLabel, title: undefined }] : []),
    ];
  }, [traceExposure, isArMarket, scopedAr]);

  // Pieza 50.4: etiqueta determinista de la ventana del Volume Profile (ancho reservado,
  // sin CLS). Si el backend no informa la ventana, explicita el contrato 1Y · 252R.
  const { methodology: vpMethodLabel, tag: vpWindowTag, tooltip: vpTooltip } =
    resolveVpWindowTooltip(keyLevels, vpHorizon, vpRthOnly);

  // Pieza 50.4: fecha visible del ancla AVWAP (`DD/MM/YY` en 1D/1W; `DD/MM HH:mm` intradiario).
  const avwapAnchorIncludeTime =
    effectiveChartTimeframe !== '1D' && effectiveChartTimeframe !== '1W';
  const avwapAnchorLabelSec =
    chartBundle.avwapAnchorDateSec ?? chartBundle.avwapEffectiveAnchorTimeSec;
  const avwapDateLabel =
    chartBundle.avwapAnchorAvailable && avwapAnchorLabelSec !== null
      ? formatAvwapAnchorLabel(
          avwapAnchorLabelSec,
          MARKET_TIME_ZONE,
          avwapAnchorIncludeTime,
        )
      : null;
  // Pieza 50.5: modo Auto-Institucional (bandas ±σ deshabilitadas; pills por rol).
  const isAutoAvwapMode = avwapMode === 'AUTO_INSTITUTIONAL';
  const isQuantAvwapMode = !isArMarket && avwapMode === 'QUANT_INSTITUTIONAL';

  const quantAvwapCurves = useMemo<readonly QuantAvwapCurveRenderItem[]>(() => {
    if (!isQuantAvwapMode || !chartBundle.barsAvailable || chartBundle.bars.length === 0) {
      return EMPTY_QUANT_AVWAP_CURVES;
    }
    const visibleAnchors = institutionalAvwapVm.visibleAnchors.slice(0, QUANT_INSTITUTIONAL_CURVE_SLOTS);
    if (visibleAnchors.length === 0) {
      return EMPTY_QUANT_AVWAP_CURVES;
    }
    const coreBars = toWeeklyResampleBars(chartBundle.bars);
    const avwapTf = mapUiTimeframeToAvwapTimeframe(effectiveChartTimeframe);
    const isIntradayTf = avwapTf !== '1D' && avwapTf !== '1W';
    const items: QuantAvwapCurveRenderItem[] = [];
    for (const anchor of visibleAnchors) {
      const proj = projectVisualInstitutionalAvwapCurve({
        bars: coreBars,
        timeframe: avwapTf,
        anchorTimeSec: anchor.anchorTimeSec,
        anchorDate: anchor.anchorDate,
        preWindowSeed: anchor.preWindowSeed,
        dailyCheckpoints: anchor.dailyCheckpoints,
        serverSeries: anchor.series,
        orIvXern20dDec: anchor.orIvXern20dDec,
        elapsedTradingDays: anchor.elapsedTradingDays,
        tau0: 2.0,
      });
      const lineData: QuantAvwapLinePoint[] = [];
      const u1: QuantAvwapLinePoint[] = [];
      const l1: QuantAvwapLinePoint[] = [];
      const u2: QuantAvwapLinePoint[] = [];
      const l2: QuantAvwapLinePoint[] = [];
      const u25: QuantAvwapLinePoint[] = [];
      const l25: QuantAvwapLinePoint[] = [];
      const validPoints: ProjectVisualAvwapPoint[] = [];
      for (const pt of proj.points) {
        if (pt === null || !Number.isFinite(pt.value) || pt.value <= 0) continue;
        const ts = pt.time as UTCTimestamp;
        lineData.push({ time: ts, value: pt.value });
        validPoints.push(pt);
        if (Number.isFinite(pt.bands.upper1)) u1.push({ time: ts, value: pt.bands.upper1 });
        if (Number.isFinite(pt.bands.lower1)) l1.push({ time: ts, value: pt.bands.lower1 });
        if (Number.isFinite(pt.bands.upper2)) u2.push({ time: ts, value: pt.bands.upper2 });
        if (Number.isFinite(pt.bands.lower2)) l2.push({ time: ts, value: pt.bands.lower2 });
        if (Number.isFinite(pt.bands.upper2_5)) u25.push({ time: ts, value: pt.bands.upper2_5 });
        if (Number.isFinite(pt.bands.lower2_5)) l25.push({ time: ts, value: pt.bands.lower2_5 });
      }
      if (lineData.length === 0) continue;
      const lastValid = validPoints[validPoints.length - 1] ?? null;
      const prevValid = validPoints.length >= 2 ? (validPoints[validPoints.length - 2] ?? null) : null;
      items.push({
        anchor,
        lineData,
        effectiveAnchorTimeSec: proj.effectiveAnchorTimeSec,
        inWindowStart: proj.startBarIndex >= 0 && !proj.usesPreWindowSeed,
        stateBeforeLastBar: prevValid !== null ? prevValid.state : null,
        stateAtLastBar: lastValid !== null ? lastValid.state : null,
        lastBarTimeSec: lastValid !== null ? lastValid.time : null,
        lastElapsedTradingDays:
          lastValid !== null ? lastValid.elapsedTradingDays : anchor.elapsedTradingDays ?? Math.max(0, lineData.length - 1),
        isIntraday: isIntradayTf,
        timeframe: avwapTf,
        orIvXern20dDec: anchor.orIvXern20dDec,
        bandsData: {
          upper1: u1,
          lower1: l1,
          upper2: u2,
          lower2: l2,
          upper2_5: u25,
          lower2_5: l25,
        },
      });
    }
    return items;
  }, [
    chartBundle.bars,
    chartBundle.barsAvailable,
    effectiveChartTimeframe,
    institutionalAvwapVm.visibleAnchors,
    isQuantAvwapMode,
  ]);

  const quantInstitutionalPriceLines = useMemo<readonly InstitutionalAvwapChartPriceLine[]>(() => {
    if (!isQuantAvwapMode) {
      return EMPTY_INSTITUTIONAL_AVWAP_PRICE_LINES;
    }
    return institutionalAvwapVm.chartPriceLines.filter((line) => line.kind === 'MACRO_AXIS_REF');
  }, [institutionalAvwapVm.chartPriceLines, isQuantAvwapMode]);

  const { gexProfileStrikes, expectedMoveInfo } = useMemo(() => {
    const spot = contextInfo.spot;
    if (isArMarket) {
      const exposure = scopedAr;
      const byStrike: readonly GexStrikeProfileItem[] = (exposure?.byStrike ?? []).map((strike) => ({
        strike: strike.strike,
        callOi: normalizeFiniteOrNull(strike.callOi),
        putOi: normalizeFiniteOrNull(strike.putOi),
        callGex: normalizeFiniteOrNull(strike.callGex),
        putGex: normalizeFiniteOrNull(strike.putGex),
        netGex: normalizeFiniteOrNull(strike.netGex),
      }));
      const days = exposure?.expectedMoveDays ?? stockDetail?.nextExpiry?.daysToExpiry ?? null;
      const ivDecimal = lowerPaneVolAndBench.ivAtmPct !== null ? lowerPaneVolAndBench.ivAtmPct / 100 : null;
      let moveInfo: ExpectedMoveOverlayInfo | null = null;
      if (spot !== null && spot > 0 && exposure?.expectedMoveAbs != null && exposure.expectedMoveAbs > 0) {
        moveInfo = {
          expiryCode: exposure.expectedMoveExpiryCode ?? stockDetail?.nextExpiry?.expiryCode ?? null,
          daysToExpiry: days,
          ivAtmDecimal: ivDecimal,
          oneSigmaAbs: exposure.expectedMoveAbs,
          oneSigmaPct: exposure.expectedMovePct !== null ? exposure.expectedMovePct * 100 : (exposure.expectedMoveAbs / spot) * 100,
          upper1Sigma: spot + exposure.expectedMoveAbs,
          lower1Sigma: Math.max(0, spot - exposure.expectedMoveAbs),
        };
      } else if (spot !== null && ivDecimal !== null && days !== null && days > 0) {
        const bounds = computeExpectedMoveBounds(spot, ivDecimal, days);
        if (Number.isFinite(bounds.oneSigmaAbs)) {
          moveInfo = {
            expiryCode: stockDetail?.nextExpiry?.expiryCode ?? null,
            daysToExpiry: days,
            ivAtmDecimal: ivDecimal,
            oneSigmaAbs: bounds.oneSigmaAbs,
            oneSigmaPct: bounds.oneSigmaPct,
            upper1Sigma: bounds.upper1Sigma,
            lower1Sigma: bounds.lower1Sigma,
          };
        }
      }
      return { gexProfileStrikes: byStrike, expectedMoveInfo: moveInfo };
    }

    const exposure = scopedUs;
    const byStrike: readonly GexStrikeProfileItem[] = (exposure?.byStrike ?? []).map((strike) => ({
      strike: strike.strike,
      callOi: normalizeFiniteOrNull(strike.callOi),
      putOi: normalizeFiniteOrNull(strike.putOi),
      callGex: normalizeFiniteOrNull(strike.callGex),
      putGex: normalizeFiniteOrNull(strike.putGex),
      netGex: normalizeFiniteOrNull(strike.netGex),
    }));
    const frontSlice = usSnap?.volSurfaceSummary?.frontSlice;
    const moveAbs = desk.aggregate ? usSnap?.exposureSummary?.expectedMove?.straddleMove ?? usSnap?.exposureSummary?.expectedMove?.formulaMove ?? null : null;
    const movePct = desk.aggregate ? usSnap?.exposureSummary?.expectedMove?.straddleMovePct ?? usSnap?.exposureSummary?.expectedMove?.formulaMovePct ?? null : null;
    const moveInfo: ExpectedMoveOverlayInfo | null =
      spot !== null && spot > 0 && moveAbs !== null && moveAbs > 0
        ? {
            expiryCode: frontSlice?.expirationDate ?? null,
            daysToExpiry: frontSlice?.timeToExpiryDays ?? null,
            ivAtmDecimal: frontSlice?.ivAtm ?? null,
            oneSigmaAbs: moveAbs,
            oneSigmaPct: movePct !== null ? movePct * 100 : (moveAbs / spot) * 100,
            upper1Sigma: spot + moveAbs,
            lower1Sigma: Math.max(0, spot - moveAbs),
          }
        : null;
    return { gexProfileStrikes: byStrike, expectedMoveInfo: moveInfo };
  }, [scopedAr, scopedUs, desk.aggregate, arOptions, contextInfo.spot, isArMarket, lowerPaneVolAndBench.ivAtmPct, stockDetail, usSnap]);

  const executionDeck: StockExecutionDeckData = useMemo(() => {
    if (isArMarket) {
      return {
        market: 'AR',
        ticker: cleanTicker,
        spot: contextInfo.spot,
        atr14: keyLevels.atr14,
        orderBook24h: stockDetail?.orderBook5Levels ?? null,
        orderBookCi: stockDetail?.orderBookCi ?? null,
        rofexFrontContract: stockDetail?.rofexFrontContract ?? null,
        confluenceClusters: stockDetail?.institutionalEngines?.confluenceClusters ?? null,
        relativeStrength: stockDetail?.institutionalEngines?.relativeStrength ?? null,
        mtfSummary: null,
        nextExpiry: stockDetail?.nextExpiry
          ? {
              expiryCode: stockDetail.nextExpiry.expiryCode,
              expirationDate: stockDetail.nextExpiry.expirationDate,
              daysToExpiry: stockDetail.nextExpiry.daysToExpiry,
            }
          : null,
        marketCclMedian: contextInfo.marketCclMedian,
        currencySymbol: 'ARS',
      };
    }

    const usNbboBook =
      contextInfo.nbboBid !== null || contextInfo.nbboAsk !== null
        ? {
            symbol: cleanTicker,
            marketSymbol: `${cleanTicker} · NBBO`,
            settlement: 'T+1 US',
            marketState: contextInfo.feedStatus,
            source: contextInfo.nbboBid !== null || contextInfo.nbboAsk !== null ? 'TRADIER_WS_NBBO' : 'NO_DATA',
            asOfUtcSec: usSnap?.asOfUtcSec ?? 0,
            bids: contextInfo.nbboBid !== null ? [{ price: contextInfo.nbboBid, size: contextInfo.nbboBidSize ?? 0 }] : [],
            asks: contextInfo.nbboAsk !== null ? [{ price: contextInfo.nbboAsk, size: contextInfo.nbboAskSize ?? 0 }] : [],
            bestBid: contextInfo.nbboBid,
            bestAsk: contextInfo.nbboAsk,
            mid: contextInfo.nbboBid !== null && contextInfo.nbboAsk !== null ? 0.5 * (contextInfo.nbboBid + contextInfo.nbboAsk) : null,
            spreadArs: contextInfo.nbboBid !== null && contextInfo.nbboAsk !== null ? contextInfo.nbboAsk - contextInfo.nbboBid : null,
            spreadPct: contextInfo.nbboSpreadPct,
            bidDepthSize: contextInfo.nbboBidSize,
            askDepthSize: contextInfo.nbboAskSize,
            vwapBid5: null,
            vwapAsk5: null,
            vwapBook5: null,
            obi5: contextInfo.nbboBidSize !== null && contextInfo.nbboAskSize !== null && contextInfo.nbboBidSize + contextInfo.nbboAskSize > 0
              ? (contextInfo.nbboBidSize - contextInfo.nbboAskSize) / (contextInfo.nbboBidSize + contextInfo.nbboAskSize)
              : null,
            last: contextInfo.spot,
            open: null,
            high: contextInfo.dayHigh,
            low: contextInfo.dayLow,
            close: contextInfo.prevClose,
            settlementPrice: null,
            nominalVolume: null,
          }
        : null;
    const frontSlice = usSnap?.volSurfaceSummary?.frontSlice;
    const engines = usSnap?.terminalEngines;
    const mtf = usSnap?.microstructure?.mtf;
    const resolved1hSma =
      mtf?.sma200_1h ??
      (effectiveChartTimeframe === '1h'
        ? (chartBundle.movingAverages?.values.sma200.at(-1) ?? null)
        : cached1hSma200?.key === currentStockKey
          ? cached1hSma200.value
          : null);
    return {
      market: 'US',
      ticker: cleanTicker,
      spot: contextInfo.spot,
      atr14: keyLevels.atr14,
      orderBook24h: usNbboBook,
      orderBookCi: null,
      rofexFrontContract: null,
      confluenceClusters: engines?.confluenceClusters ?? null,
      relativeStrength: engines?.relativeStrength ?? null,
      mtfSummary: mtf
        ? {
            regime: mtf.effectiveMacroRegime ?? '—',
            setupStatus: mtf.setupStatus ?? '—',
            close5m: mtf.close5m ?? null,
            ema21_15m: mtf.ema21_15m ?? null,
            sma50_4h: mtf.sma50_4h ?? null,
            sma200_1h: resolved1hSma,
            sma200_1d: mtf.sma200_1d ?? null,
          }
        : null,
      nextExpiry: frontSlice
        ? (() => {
            const dteEt = calendarDteEt(
              frontSlice.expirationDate,
              (usSnap?.asOfUtcSec ?? Math.floor(Date.now() / 1000)) * 1_000,
            );
            return {
              expiryCode: frontSlice.expirationDate,
              expirationDate: frontSlice.expirationDate,
              daysToExpiry: Number.isFinite(dteEt)
                ? dteEt
                : Math.max(0, Math.round(frontSlice.timeToExpiryDays)),
            };
          })()
        : null,
      marketCclMedian: contextInfo.marketCclMedian,
      currencySymbol: 'USD',
    };
  }, [cleanTicker, contextInfo, isArMarket, keyLevels.atr14, stockDetail, usSnap]);

  const handleToggleOverlay = useCallback((key: keyof OverlayVisibilityState) => {
    setOverlays((prev) => ({ ...prev, [key]: !prev[key] }));
  }, []);

  const handleToggleHighlight = useCallback((id: Exclude<HighlightLevelId, null>) => {
    setHighlightedLevel((prev) => (prev === id ? null : id));
  }, []);

  const handleAnchorCandleClick = useCallback((timeSec: number) => {
    setClickedAnchorTimeSec((prev) =>
      resolveAvwapClickAnchor(avwapModeRef.current, timeSec, prev),
    );
  }, []);

  const handleGetMainLogicalRange = useCallback(() => {
    return getMainLogicalRangeRef.current?.() ?? null;
  }, []);

  const handleMainRangeSync = useCallback((range: LogicalRangeAlias | null) => {
    if (range) lowerLogicalRef.current?.(range);
  }, []);
  const handleLowerRangeSync = useCallback((range: LogicalRangeAlias | null) => {
    if (range) mainLogicalRef.current?.(range);
  }, []);
  const handleMainCrosshairSync = useCallback((time: number | null) => {
    lowerCrosshairRef.current?.(time);
  }, []);
  const handleLowerCrosshairSync = useCallback((time: number | null) => {
    mainCrosshairRef.current?.(time);
  }, []);

  const localLeader = runtime.overview?.mervalStocks.some(s => s.ticker === cleanTicker)
    || AR_STOCKS.some(s => s.ticker === cleanTicker);
  const localGeneral = runtime.overview?.generalPanelStocks.some(s => s.ticker === cleanTicker)
    || AR_GENERAL_PANEL_STOCKS.some(s => s.ticker === cleanTicker);
  const currentBadge = isArMarket
    ? runtime.overviewCedear || instrument?.kind === 'CEDEAR' ? 'CEDEAR · BYMA'
      : localLeader ? 'LÍDER · BYMA' : localGeneral ? 'GENERAL · BYMA' : 'BYMA'
    : instrument?.exchange || (stockExchange === 'ADR' && !stockRoute?.isAdr ? 'US' : stockExchange);

  const rangePct = rangePositionPct(contextInfo.spot, contextInfo.dayLow, contextInfo.dayHigh);
  const optionKey = runtime.optionsUnderlyings.find(
    meta => meta.symbol === cleanTicker && meta.market === (isArMarket ? 'AR' : 'US'),
  )?.key;
  const volState = useDetailVolatility(isArMarket ? undefined : optionKey);
  const optionsEnabled = optionKey !== undefined;
  const openSelectedOptions = optionKey === undefined ? undefined : () => onGoToOptions(optionKey);
  const rawLocalSymbol = tickerRaw.replace(/^(?:AR|US):/, '');
  const dualAdr = dualAdrSymbol(rawLocalSymbol);
  const canToggleAdrMode = dualAdr !== null;
  const [chartFirst, setChartFirst] = useState<ChartFirstWorkspaceState>(() => ({
    ...createDefaultChartFirstState(), hudCollapsed: true,
  }));
  const [toolsOpen, setToolsOpen] = useState(false);
  const toolsToggleRef = useRef<HTMLButtonElement>(null);
  const toolbarRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    setToolsOpen(false);
    setChartFirst(prev => ({ ...prev, openDropdown: null, hudCollapsed: true }));
  }, [currentStockKey, navigationOpen, selectorOpen]);
  const [deckOpen, setDeckOpen] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [fullscreenError, setFullscreenError] = useState(false);
  const workspaceRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const syncFullscreen = () => setIsFullscreen(document.fullscreenElement === workspaceRef.current);
    document.addEventListener('fullscreenchange', syncFullscreen);
    return () => document.removeEventListener('fullscreenchange', syncFullscreen);
  }, []);
  const [deckSize, setDeckSize] = useState(1);
  const topbarDropdownsRef = useRef<HTMLDivElement | null>(null);
  const rightDockShellRef = useRef<HTMLDivElement | null>(null);
  const crosshairLegendRef = useRef<HTMLDivElement | null>(null);
  const maLegendRef = useRef<HTMLSpanElement | null>(null);
  const mtfLegendRef = useRef<HTMLSpanElement | null>(null);
  const [legendsCollapsed, setLegendsCollapsed] = useState(false);
  const hudPillsRef = useRef<HTMLDivElement | null>(null);

  const activeDr7Snapshot = isArMarket
    ? (stockDetail?.dr7Confluence ?? null)
    : (usSnap?.dr7Confluence ?? null);
  const bvc = bvcReading(usSnap?.terminalEngines?.bvc);
  const activeV22Snapshot = isArMarket
    ? (stockDetail?.v22PromotedVolatility ?? null)
    : (usSnap?.v22PromotedVolatility ?? null);
  const v22Overlay = useMemo(
    () => buildV22ChartOverlay(activeV22Snapshot, v22HorizonMode),
    [activeV22Snapshot, v22HorizonMode],
  );
  const execPositions = useAlpacaExec(s => s.positions);
  const execOrders = useAlpacaExec(s => s.orders);
  const execRules = useAlpacaExec(s => s.rules);
  const execRiskAlerts = useAlpacaExec(s => s.riskAlerts);
  const executionChartOverlay = useMemo(
    () =>
      isArMarket
        ? null
        : buildExecutionOverlayFromState({
            enabled: overlays.executionPositions !== false,
            ticker: cleanTicker,
            spot: contextInfo.spot,
            horizonSigma: v22Overlay?.horizonSigma ?? null,
            positions: execPositions,
            orders: execOrders,
            rules: execRules,
            riskAlerts: execRiskAlerts,
          }),
    [isArMarket, overlays.executionPositions, cleanTicker, contextInfo.spot, v22Overlay?.horizonSigma, execPositions, execOrders, execRules, execRiskAlerts],
  );
  const v22HorizonControl = (
    <div role="group" aria-label="Horizonte de proyección v2-2" className="flex flex-wrap items-center gap-1">
      <span className="mr-0.5 text-[11px] text-[#94A3B8]">Proyección v2-2</span>
      {V22_OVERLAY_MODES.map(mode => (
        <button
          key={mode}
          type="button"
          aria-pressed={v22HorizonMode === mode}
          onClick={() => setV22HorizonMode(mode)}
          className={`h-6 rounded border px-1.5 font-mono-num text-[10px] focus-visible:outline focus-visible:outline-[#38BDF8] ${
            v22HorizonMode === mode
              ? 'border-[#8B7CF6]/60 bg-[#8B7CF6]/20 text-white'
              : 'border-[#252536] bg-[#14141F] text-[#CBD0E4] hover:border-[#3A3A54]'
          }`}
        >
          {mode}
        </button>
      ))}
    </div>
  );
  const activeDr1Snapshot = isArMarket
    ? (stockDetail?.dr1VolatilityContext ?? null)
    : (usSnap?.dr1VolatilityContext ?? null);

  const dropdownCounts = useMemo(
    () =>
      countActiveDropdownOverlays({
        emasEnabled: overlays.emas,
        visibleMaFlags: maPreset.visible,
        mtfEma20Enabled: maPreset.mtfAvailable && !isArMarket && maPreset.mtfEma20,
        sessionVwapActive: maPreset.sessionVwap && chartBundle.sessionVwapAvailable,
        avwapEnabled: overlays.avwap,
        volumeProfileEnabled: overlays.volumeProfile,
        showVpNodes,
        sessionLevelsEnabled,
        optionWallsEnabled: overlays.optionWalls,
        intradayTriggersEnabled,
        intradayTriggersEligible:
          effectiveChartTimeframe === '1m' || effectiveChartTimeframe === '5m',
        highlightedLevelActive: highlightedLevel !== null,
        dr7Available: activeDr7Snapshot !== null,
        dr1Available: activeDr1Snapshot !== null,
        quantAvwapActive: isQuantAvwapMode && overlays.avwap,
      }),
    [
      activeDr1Snapshot,
      activeDr7Snapshot,
      chartBundle.sessionVwapAvailable,
      effectiveChartTimeframe,
      highlightedLevel,
      intradayTriggersEnabled,
      isArMarket,
      isQuantAvwapMode,
      maPreset.mtfAvailable,
      maPreset.mtfEma20,
      maPreset.sessionVwap,
      maPreset.visible,
      overlays.avwap,
      overlays.emas,
      overlays.optionWalls,
      overlays.volumeProfile,
      sessionLevelsEnabled,
      showVpNodes,
    ],
  );

  const pitDebugPayload = useMemo(
    () =>
      buildPitDebugPayload({
        ticker: cleanTicker,
        market: contextInfo.market,
        timeframe: effectiveChartTimeframe,
        spot: contextInfo.spot,
        changePct: contextInfo.changePct,
        nbboBid: contextInfo.nbboBid,
        nbboAsk: contextInfo.nbboAsk,
        nbboSpreadPct: contextInfo.nbboSpreadPct,
        asOfUtcSec: isArMarket ? (stockDetail?.asOfUtcSec ?? null) : (usSnap?.asOfUtcSec ?? null),
        keyLevels,
        exposureTraceInfo,
        dr7Confluence: activeDr7Snapshot,
        dr1VolatilityContext: activeDr1Snapshot,
      }),
    [
      activeDr1Snapshot,
      activeDr7Snapshot,
      cleanTicker,
      contextInfo.changePct,
      contextInfo.market,
      contextInfo.nbboAsk,
      contextInfo.nbboBid,
      contextInfo.nbboSpreadPct,
      contextInfo.spot,
      effectiveChartTimeframe,
      exposureTraceInfo,
      isArMarket,
      keyLevels,
      stockDetail?.asOfUtcSec,
      usSnap?.asOfUtcSec,
    ],
  );

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onChartFirstKeyDown = (event: KeyboardEvent): void => {
      if (selectorOpen || navigationOpen || event.defaultPrevented) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest('.qot-feeds-dialog')) return;
      const tag = target?.tagName;
      const isEditableTarget =
        tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable === true;
      const action = resolveChartFirstShortcut({
        key: event.key,
        shiftKey: event.shiftKey,
        ctrlKey: event.ctrlKey,
        metaKey: event.metaKey,
        altKey: event.altKey,
        isEditableTarget: isEditableTarget && !(
          event.key === 'Escape' && target?.closest('.qot-execution-deck, .qot-context, .qot-floating-indicators')
        ),
      });
      if (action === null) return;
      event.preventDefault();
      if (action.kind === 'ESCAPE') {
        if (toolsOpen && !chartFirst.openDropdown) {
          setToolsOpen(false);
          toolsToggleRef.current?.focus();
        }
        if (!chartFirst.hudCollapsed) setChartFirst(prev => ({ ...prev, hudCollapsed: true }));
        setChartFirst((prev) => ({
          ...closeChartFirstTransientOverlays(prev), dockOpen: false, subPaneOpen: false,
        }));
        setDeckOpen(false);
      } else if (action.kind === 'PRESET') {
        setChartFirst((prev) => applyChartFirstPreset(prev, action.preset));
        setDeckOpen(action.preset === 'exec');
      } else if (action.kind === 'TOGGLE_SUBPANE') {
        setDeckOpen(false);
        setChartFirst((prev) => ({ ...prev, subPaneOpen: !prev.subPaneOpen }));
      } else if (action.kind === 'TOGGLE_DOCK_TAB') {
        setChartFirst((prev) => toggleChartFirstDockTab(prev, action.tab));
      } else if (action.kind === 'TOGGLE_DEBUG_MODAL') {
        setChartFirst((prev) => ({ ...prev, debugModalOpen: !prev.debugModalOpen, openDropdown: null }));
      }
    };
    window.addEventListener('keydown', onChartFirstKeyDown);
    return () => window.removeEventListener('keydown', onChartFirstKeyDown);
  }, [selectorOpen, navigationOpen, toolsOpen, chartFirst.openDropdown, chartFirst.hudCollapsed]);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onPointerDown = (event: MouseEvent): void => {
      const target = event.target as Node | null;
      if (target === null) return;
      if (!toolbarRef.current?.contains(target) && !toolsToggleRef.current?.contains(target)) setToolsOpen(false);
      const insideDropdowns = topbarDropdownsRef.current?.contains(target) ?? false;
      const insideDock = rightDockShellRef.current?.contains(target) ?? false;
      const insideHudPills = hudPillsRef.current?.contains(target) ?? false;
      const insideSummary = target instanceof Element && target.closest('.qot-day-stats, [aria-controls="qot-day-stats"]');
      setChartFirst((prev) => {
        const closeDropdown = prev.openDropdown !== null && !insideDropdowns;
        const closeOverlayDock = prev.dockOpen && !prev.dockPinned && !insideDock && !insideHudPills;
        const closeSummary = !prev.hudCollapsed && !insideSummary;
        if (!closeDropdown && !closeOverlayDock && !closeSummary) return prev;
        return {
          ...prev,
          hudCollapsed: closeSummary || prev.hudCollapsed,
          openDropdown: closeDropdown ? null : prev.openDropdown,
          dockOpen: closeOverlayDock ? false : prev.dockOpen,
        };
      });
    };
    document.addEventListener('mousedown', onPointerDown);
    return () => document.removeEventListener('mousedown', onPointerDown);
  }, []);

  const toggleDropdown = useCallback((id: Exclude<ChartFirstDropdownId, null>) => {
    setChartFirst((prev) => ({
      ...prev,
      openDropdown: prev.openDropdown === id ? null : id,
    }));
  }, []);

  const openDockTab = useCallback((tab: ChartFirstDockTab) => {
    setToolsOpen(false);
    setChartFirst((prev) => toggleChartFirstDockTab(prev, tab));
  }, []);

  const showIndicatorPanel = useCallback((tab: ChartFirstDockTab) => {
    setChartFirst(prev => toggleChartFirstDockTab(prev, tab, prev.dockPinned));
  }, []);

  const keyLevelEntries = useMemo(
    () =>
      [
        { id: 'POC', label: 'POC', value: keyLevels.poc, color: '#F5B544' },
        { id: 'VAH', label: 'VAH', value: keyLevels.vah, color: '#38BDF8' },
        { id: 'VAL', label: 'VAL', value: keyLevels.val, color: '#38BDF8' },
        { id: 'CALL_WALL', label: 'Call Wall', value: keyLevels.callWall, color: '#2EDC7E' },
        { id: 'PUT_WALL', label: 'Put Wall', value: keyLevels.putWall, color: '#FF5C63' },
        { id: 'ZERO_GAMMA', label: 'Zero-Gamma', value: keyLevels.zeroGamma, color: '#8B7CF6' },
        { id: 'ATR14', label: 'ATR(14)', value: keyLevels.atr14, color: '#94A3B8' },
      ] as const,
    [keyLevels],
  );

  const dockTabTitleMap: Readonly<Record<ChartFirstDockTab, string>> = {
    ticket: 'Puntas y control previo',
    dr7: 'Sesgo de mercado',
    instit: 'Contexto institucional',
    dr1: 'Prima de volatilidad',
  };

  const snapshotTime = displayAsOf != null && displayAsOf > 0 && displayAsOf <= 4_102_444_800
    ? formatMarketTime(displayAsOf) : '—';
  const netGamma = isArMarket ? scopedAr?.netGex : scopedUs?.netGex;
  const guardrail = isArMarket ? stockDetail?.preTradeGuardrail : null;

  return (
    <div ref={workspaceRef} data-tools-open={toolsOpen} className="qot-workspace qot-terminal relative flex h-full min-h-0 w-full flex-col overflow-hidden">
      <section aria-label="Gráfico de precios" className="qot-chart-plot">
        <PanoramicPriceChart
          ticker={currentStockKey}
          market={contextInfo.market}
          providerSymbol={cleanTicker}
          crosshairLegendRef={crosshairLegendRef}
          maLegendRef={maLegendRef}
          mtfLegendRef={mtfLegendRef}
          bundle={chartBundle}
          maPreset={maPreset}
          timeframe={effectiveChartTimeframe}
          overlays={overlays}
          showAvwapBands={showAvwapBands}
          sessionLevelsEnabled={sessionLevelsEnabled}
          openingRange={openingRange}
          proximityMode={proximityMode}
          dailyAtr14={isArMarket ? stockDetail?.institutionalEngines?.atr14 : usSnap?.terminalEngines?.atr14d}
          dailyAtrAsOf={isArMarket ? stockDetail?.asOfUtcSec : usSnap?.asOfUtcSec}
          autoAnchorEnabled={autoAnchorEnabled}
          currencySymbol={contextInfo.currencySymbol}
          keyLevels={keyLevels}
          vpHorizon={vpHorizon}
          showVpNodes={showVpNodes}
          v22Overlay={v22Overlay}
          executionOverlay={executionChartOverlay}
          intradayTriggersEnabled={intradayTriggersEnabled}
          vpLiveSeed={!isArMarket && usBarsResp?.vpLiveSeed?.rthOnly === vpRthOnly &&
            usBarsResp.vpLiveSeed.allocationMode === 'TRIANGULAR_VW_HYBRID' ? usBarsResp.vpLiveSeed : null}
          highlightedLevel={highlightedLevel}
          isQuantAvwapMode={isQuantAvwapMode}
          quantAvwapCurves={quantAvwapCurves}
          quantFocusedAnchorId={institutionalAvwapVm.focusedBands.focusedAnchorId}
          quantBandsVisible={institutionalAvwapVm.focusedBands.visible}
          quantCurveEnabled={quantCurveEnabled}
          projection={projection}
          institutionalAvwapPriceLines={quantInstitutionalPriceLines}
          onAnchorCandleClick={handleAnchorCandleClick}
          onLogicalRangeSync={handleMainRangeSync}
          onCrosshairTimeSync={handleMainCrosshairSync}
          externalLogicalRangeRef={mainLogicalRef}
          externalCrosshairTimeRef={mainCrosshairRef}
          getLogicalRangeRef={getMainLogicalRangeRef}
        />
      </section>
      <header aria-label="Estado del instrumento" className="qot-summary">
        <div className="qot-instrument-row">
          <button type="button" className="qot-control qot-nav-button" onClick={onShowNavigation}
            aria-label="Mostrar navegación" title="Mostrar navegación ( [ )" aria-controls="qot-navigation"
            aria-haspopup="dialog" aria-expanded={navigationOpen}><Menu size={17} /></button>
          {/* Asset Badge + Precio en vivo */}
          <div className="qot-instrument-identity">
            <button
              type="button"
              onClick={onOpenSearch}
              aria-label="Cambiar símbolo" title={`${contextInfo.name} · Selector unificado (Ctrl+K o /)`}
              className="qot-control"
            >
              <CompanyLogo ticker={currentStockKey} name={contextInfo.name} size="sm" />
              <span className="qot-summary-symbol font-mono-num">
                {cleanTicker}
              </span>
              <span className="qot-status">
                {currentBadge}
              </span>
              <Keyboard className="h-3 w-3 text-[var(--qot-muted)] transition-colors group-hover:text-[var(--qot-accent)]" />
            </button>
            {canToggleAdrMode && (
              <button
                type="button"
                onClick={() =>
                  onSelectTicker(
                    stockMode === 'ADR_USD' ? `AR:${rawLocalSymbol}` : `US:${dualAdr}`,
                  )
                }
                title={stockMode === 'ADR_USD' ? 'Ver BYMA (ARS)' : 'Ver ADR (USD)'}
                className="rounded border border-[#8B7CF6]/45 bg-[#8B7CF6]/15 px-1.5 py-0.5 font-mono-num text-[9.5px] font-semibold text-[#C4B5FD] transition-colors hover:bg-[#8B7CF6]/25 cursor-pointer"
              >
                {stockMode === 'ADR_USD' ? 'BYMA' : 'ADR'}
              </button>
            )}
            <div className="flex items-baseline gap-1.5 font-mono-num tabular-nums">
              <span
                className="qot-summary-price rounded px-1"
                data-available={Number.isFinite(contextInfo.spot)}
                style={{
                  backgroundColor:
                    liveHeaderFlash === null
                      ? 'transparent'
                      : liveHeaderFlash === 'up'
                        ? 'rgba(34,197,94,0.18)'
                        : 'rgba(239,68,68,0.18)',
                }}
              >
                {Number.isFinite(contextInfo.spot) ? `${contextInfo.currencySymbol} ${fmtNum(contextInfo.spot, 2)}` : '—'}
              </span>
              <span
                className={`text-[11px] font-semibold ${
                  contextInfo.changePct === null ? 'qot-value-missing'
                    : contextInfo.changePct > 0 ? 'qot-price-up'
                      : contextInfo.changePct < 0 ? 'qot-price-down' : ''
                }`}
              >
                {contextInfo.changePct != null
                  ? `${contextInfo.changePct >= 0 ? '+' : ''}${fmtNum(contextInfo.changePct, 2)}%`
                  : '—'}
              </span>
              {usExtendedBadge !== null && (
                <span className="rounded border border-[#F5B544]/35 bg-[#F5B544]/15 px-1 font-mono-num text-[9px] font-bold text-[#F5B544]">
                  {usExtendedBadge}
                </span>
              )}
            </div>
          </div>


          <span className="qot-updated" title={quoteSource === 'bars' ? 'Hora de las barras disponibles' : 'Hora de la cotización · Nueva York'}>
            <span>{quoteSource === 'bars' ? 'Barras' : 'Actualizado'}</span> <strong data-numeric>{snapshotTime}</strong>
          </span>
          <button type="button" className="qot-control qot-day-trigger" aria-label="Resumen de sesión"
            aria-expanded={!chartFirst.hudCollapsed} aria-controls="qot-day-stats"
            title="Mínimo, máximo, volumen y puntas"
            onClick={() => setChartFirst(prev => ({ ...prev, hudCollapsed: !prev.hudCollapsed }))}>
            Sesión <ChevronDown size={13} />
          </button>
        </div>
        <div className="qot-chart-periods font-mono-num tabular-nums">
          <button
            type="button"
            onClick={onBackToMonitor}
            title="Volver al Monitor" aria-label="Volver al Monitor"
            className="qot-control"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            <span className="hidden xl:inline">Monitor</span>
          </button>

          {/* Selector de Temporalidades */}
          <div className="qot-timeframes" role="group" aria-label="Temporalidad">
            {CHART_TIMEFRAMES.map((tf) => (
              <button
                key={tf.id}
                type="button"
                onClick={() => setTimeframe(tf.id)}
                aria-pressed={effectiveChartTimeframe === tf.id}
                className="qot-control font-mono-num"
              >
                {tf.label}
              </button>
            ))}
          </div>
        </div>
        <div className="qot-chart-actions">
          <button type="button" className="qot-control" ref={toolsToggleRef}
            onClick={() => {
              setToolsOpen(open => !open);
              setChartFirst(prev => ({ ...prev, openDropdown: null, hudCollapsed: true }));
            }} aria-expanded={toolsOpen}
            aria-controls="qot-chart-tools" aria-label="Herramientas del gráfico" title="Capas y modos del gráfico">
            <SlidersHorizontal size={15} /><span>Herramientas</span><ChevronDown size={13} />
          </button>
          <button
            type="button"
            className="qot-control"
            aria-label={isFullscreen ? 'Salir de pantalla completa' : 'Pantalla completa'}
            title={isFullscreen ? 'Salir de pantalla completa' : 'Pantalla completa'}
            onClick={() => {
              const workspace = workspaceRef.current;
              if (!workspace) return;
              setFullscreenError(false);
              if (!workspace.requestFullscreen) { setFullscreenError(true); return; }
              const transition = document.fullscreenElement === workspace
                ? document.exitFullscreen() : workspace.requestFullscreen();
              void transition.catch(() => setFullscreenError(true));
            }}
          >
            {isFullscreen ? <Minimize aria-hidden="true" className="h-3.5 w-3.5" /> : <Maximize aria-hidden="true" className="h-3.5 w-3.5" />}
          </button>
          {fullscreenError && <span role="status" className="qot-status">Pantalla completa no disponible</span>}
        </div>
      </header>
      <div ref={hudPillsRef} className="qot-price-legends">
        <button type="button" className="qot-control qot-hud-toggle"
          aria-label={legendsCollapsed ? 'Mostrar lecturas del gráfico' : 'Plegar lecturas del gráfico'}
          aria-controls="qot-hud-readings" aria-expanded={!legendsCollapsed}
          onClick={() => setLegendsCollapsed(prev => !prev)}>
          <ChevronDown size={14} aria-hidden />
        </button>
        <div id="qot-hud-readings" className="qot-hud-scroll" hidden={legendsCollapsed}>
          <div ref={crosshairLegendRef} hidden className="qot-candle-legend empty:hidden" />
          <span ref={maLegendRef} hidden={!overlays.emas || !chartBundle.barsAvailable} className="qot-ma-legend" aria-label="Medias móviles">
            {averageColors.map(color => <span key={color} style={{ borderColor: color }} />)}
          </span>
          {maPreset.mtfEma20 && effectiveChartTimeframe === '1m' && (
            <span ref={mtfLegendRef} className="qot-mtf-legend" title={chartBundle.ema20_5m?.status}>
              EMA 20 · 5m provisional  {formatAveragePrice(chartBundle.ema20_5m?.provisional)}
            </span>
          )}
          <LiveDetailIndicators compact hideUnsupportedMarketReadings={!isArMarket} symbol={cleanTicker} instrumentKey={currentStockKey} market={isArMarket ? 'AR' : 'US'} loading={snapshotLoading}
            v22={activeV22Snapshot}
            quoteSource={quoteSource} quoteAsOf={displayAsOf} gammaLoading={isArMarket ? chainLoading : snapshotLoading}
            dr7={activeDr7Snapshot} dr1={activeDr1Snapshot} institutional={institutionalAvwapVm}
            guardrail={guardrail} netGamma={netGamma} gammaAsOf={isArMarket ? arOptions?.asOfUtcSec : snapshotAsOf}
            feed={quoteSource ? snapshotFeed : undefined} asOf={snapshotAsOf} book={isArMarket ? stockDetail?.orderBook5Levels : undefined}
            volState={isArMarket ? undefined : runtime.optionsUnderlyingsStatus === 'LOADING' || runtime.optionsUnderlyingsStatus === 'IDLE'
              ? 'loading' : runtime.optionsUnderlyingsStatus === 'NO_DATA' ? 'unavailable' : volState}
            onOpenPanel={showIndicatorPanel} />
        </div>
      </div>
      <div id="qot-chart-tools" ref={toolbarRef} hidden={!toolsOpen} role="group" aria-label="Controles del gráfico" className="qot-toolbar">
        <div className="qot-toolbar-group">
          {/* 4 Menús Desplegables de Overlays */}
          <div ref={topbarDropdownsRef} className="qot-toolbar-group" role="group" aria-label="Capas del gráfico">
            {/* Dropdown 1: Medias */}
            <div className="relative">
              <button
                type="button"
                aria-expanded={chartFirst.openDropdown === 'medias'}
                onClick={() => toggleDropdown('medias')}
                className="qot-control"
              >
                <span>Medias</span>
                <span className="font-mono-num text-[10px] text-[var(--qot-accent)]">{dropdownCounts.medias}</span>
                <ChevronDown className="h-3 w-3 text-[var(--qot-muted)]" />
              </button>
              {chartFirst.openDropdown === 'medias' && (
                <div className="absolute left-0 top-full z-50 mt-1.5 w-60 rounded-[10px] border border-[var(--qot-line)] bg-[var(--qot-panel)] p-2.5 shadow-2xl space-y-2">
                  <div className="flex items-center justify-between border-b border-[var(--qot-line)] pb-1.5">
                    <span className="text-[10px] font-semibold uppercase tracking-wider text-[var(--qot-muted)]">
                      Medias Móviles
                    </span>
                    <ToolbarChip
                      active={overlays.emas}
                      label="Medias"
                      onClick={() => handleToggleOverlay('emas')}
                    />
                  </div>
                  {maPreset.fastSelectable && (
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[11px] text-[var(--qot-muted)]">Rápidas 9/21</span>
                      <select
                        aria-label="Tipo de medias rápidas"
                        value={maPreset.fastType}
                        onChange={(e) => updateMaPreset({ fastType: e.target.value as 'EMA' | 'VWMA' })}
                        className="h-6 rounded border border-[#252536] bg-[#11111A] px-2 text-[11px] text-[#CBD0E4] tabular-nums outline-none"
                      >
                        <option value="EMA">EMA 9/21</option>
                        <option value="VWMA">VWMA 9/21</option>
                      </select>
                    </div>
                  )}
                  <div className="flex flex-wrap items-center gap-1">
                    {([9, 21, 50, 200] as const).map((period, i) => (
                      <ToolbarChip
                        key={period}
                        active={overlays.emas && maPreset.visible[i] === true}
                        label={`${i < 2 ? maPreset.fastType : maPreset.slowType} ${period}`}
                        className="h-6 tabular-nums"
                        onClick={() =>
                          updateMaPreset({
                            visible: maPreset.visible.map((value, j) =>
                              j === i ? !value : value,
                            ) as unknown as MaPreset['visible'],
                          })
                        }
                      />
                    ))}
                  </div>
                  {maPreset.mtfAvailable && !isArMarket && (
                    <div className="border-t border-[var(--qot-line)] pt-1.5">
                      <ToolbarChip
                        active={maPreset.mtfEma20}
                        label="5m EMA20"
                        className="h-6 tabular-nums"
                        onClick={() => updateMaPreset({ mtfEma20: !maPreset.mtfEma20 })}
                      />
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* Dropdown 2: VWAP / VP */}
            <div className="relative">
              <button
                type="button"
                aria-expanded={chartFirst.openDropdown === 'vwap'}
                onClick={() => toggleDropdown('vwap')}
                className="qot-control"
              >
                <span>VWAP / VP</span>
                <span className="font-mono-num text-[10px] text-[var(--qot-accent)]">{dropdownCounts.vwap}</span>
                <ChevronDown className="h-3 w-3 text-[var(--qot-muted)]" />
              </button>
              {chartFirst.openDropdown === 'vwap' && (
                <div className="absolute left-0 top-full z-50 mt-1.5 w-[340px] max-w-[90vw] rounded-[10px] border border-[var(--qot-line)] bg-[var(--qot-panel)] p-3 shadow-2xl space-y-2.5">
                  <div className="flex items-center justify-between border-b border-[var(--qot-line)] pb-1.5">
                    <span className="text-[10px] font-semibold uppercase tracking-wider text-[var(--qot-muted)]">
                      Volumen, AVWAP y Sesión
                    </span>
                    <span className="font-mono-num tabular-nums text-[10px] text-[#7C8398]">
                      {vpMethodLabel}
                    </span>
                  </div>

                  {/* VWAP + AVWAP mode */}
                  <div className="flex flex-wrap items-center gap-1.5">
                    <ToolbarChip
                      active={maPreset.sessionVwap && chartBundle.sessionVwapAvailable}
                      disabled={!chartBundle.sessionVwapAvailable}
                      label={
                        chartBundle.sessionVwapAvailable
                          ? 'VWAP'
                          : isArMarket
                            ? 'VWAP (solo intradiario)'
                            : 'VWAP (1m/5m/15m)'
                      }
                      onClick={() => updateMaPreset({ sessionVwap: !maPreset.sessionVwap })}
                    />
                    <select
                      aria-label="Anclaje AVWAP"
                      value={avwapMode}
                      onChange={(event) => {
                        setAvwapMode(event.target.value as PanoramicAvwapAnchorMode);
                        if (event.target.value !== 'CLICKED_CANDLE') setClickedAnchorTimeSec(null);
                      }}
                      className="h-6 rounded border border-[#252536] bg-[#11111A] px-2 font-mono-num text-[10px] text-[#CBD0E4] outline-none"
                    >
                      {PANORAMIC_AVWAP_MODES.filter((mode) => !isArMarket || mode.id !== 'QUANT_INSTITUTIONAL').map((mode) => (
                        <option key={mode.id} value={mode.id}>
                          {!isArMarket && mode.id === 'AUTO_INSTITUTIONAL'
                            ? 'Auto (Legacy SUP/RES/EVT)'
                            : mode.label}
                        </option>
                      ))}
                    </select>
                  </div>

                  {/* AVWAP toggle + bands + anchors */}
                  <div className="flex flex-wrap items-center gap-1.5">
                    <ToolbarChip
                      active={overlays.avwap}
                      label={
                        isQuantAvwapMode
                          ? `AVWAP · Inst (${institutionalAvwapVm.visibleAnchors.length}/${institutionalAvwapVm.effectiveMaxCurves})`
                          : `${avwapDateLabel !== null ? `AVWAP · ${avwapDateLabel}` : `AVWAP · ${chartBundle.avwapAnchorModeLabel}`}${chartBundle.avwapCoverage === 'partial' ? ' (AVWAP parcial)' : ''}`
                      }
                      title={
                        isQuantAvwapMode
                          ? `AVWAP Cuantitativo Institucional (${institutionalAvwapVm.timeframe} · ${institutionalAvwapVm.visibleAnchors.length}/${institutionalAvwapVm.effectiveMaxCurves} anclas activas)`
                          : `AVWAP (${chartBundle.avwapAnchorModeLabel})${avwapDateLabel !== null ? ` · Ancla: ${avwapDateLabel}` : ''}${chartBundle.avwapCoverage === 'partial' ? ' · AVWAP parcial' : ''}`
                      }
                      className="min-w-[132px] font-mono-num tabular-nums text-center"
                      onClick={() => handleToggleOverlay('avwap')}
                    />
                    {isQuantAvwapMode ? (
                      <ToolbarChip
                        active={overlays.avwap && institutionalAvwapVm.focusedBands.visible}
                        disabled={institutionalAvwapVm.visibleAnchors.length === 0}
                        label="AVWAP ±1σ/±2σ/±2.5σ"
                        title={
                          effectiveChartTimeframe === '1W'
                            ? 'Bandas híbridas ocultas por defecto en 1W · clic para mostrar/ocultar sobre ancla enfocada'
                            : 'Bandas híbridas ±1σ/±2σ/±2.5σ (~p95) alrededor del ancla enfocada'
                        }
                        onClick={() => {
                          if (effectiveChartTimeframe === '1W') {
                            setInstAvwapWeeklyBandsOverride((prev) => !prev);
                          } else {
                            setInstAvwapShowFocusedBands((prev) => !prev);
                          }
                        }}
                      />
                    ) : (
                      <ToolbarChip
                        active={!isAutoAvwapMode && showAvwapBands}
                        disabled={isAutoAvwapMode}
                        label="AVWAP ±1σ/±2σ"
                        title="Bandas ±1σ/±2σ disponibles solo en modos de ancla única"
                        onClick={() => setShowAvwapBands((visible) => !visible)}
                      />
                    )}
                  </div>

                  {isQuantAvwapMode && institutionalAvwapVm.visibleAnchors.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1">
                      {institutionalAvwapVm.visibleAnchors.map((anchor) => {
                        const curveOn = quantCurveEnabled[anchor.anchorId] !== false;
                        const isFocused = institutionalAvwapVm.focusedBands.focusedAnchorId === anchor.anchorId;
                        const dateShort = anchor.anchorDate ? anchor.anchorDate.slice(5).replace('-', '/') : '';
                        const decayNote = anchor.decayReasons.length > 0 ? ' · DECAYING' : '';
                        const tooltip = `${anchor.familyLabel} (${anchor.fsmBadgeLabel}${decayNote}) · Ancla ${anchor.anchorDate ?? '—'} · IASS ${anchor.iassConservativeFormatted} · Dist ${anchor.distanceAtrFormatted} · Clic para enfocar bandas ±σ`;
                        return (
                          <button
                            key={anchor.anchorId}
                            type="button"
                            title={tooltip}
                            onClick={() => {
                              if (!curveOn) {
                                setQuantCurveEnabled((prev) => ({ ...prev, [anchor.anchorId]: true }));
                              }
                              setInstAvwapFocusedAnchorId((prev) =>
                                prev === anchor.anchorId ? null : anchor.anchorId,
                              );
                            }}
                            onDoubleClick={() => {
                              setQuantCurveEnabled((prev) => ({
                                ...prev,
                                [anchor.anchorId]: !(prev[anchor.anchorId] !== false),
                              }));
                            }}
                            className={`inline-flex h-6 items-center gap-1.5 rounded-full border px-2 font-mono-num tabular-nums text-[10px] transition-colors cursor-pointer ${
                              isFocused
                                ? 'border-[#8B7CF6] bg-[#1A172B] text-[var(--qot-fg)]'
                                : curveOn
                                  ? 'border-[#2E3446] bg-[#14141F] text-[#CBD0E4]'
                                  : 'border-[#1D1D29] bg-[#111118] text-[#525870] opacity-60'
                            }`}
                          >
                            <span
                              className="h-1.5 w-1.5 rounded-full"
                              style={{ backgroundColor: curveOn ? anchor.style.color : '#3A3A4A' }}
                            />
                            <span>{dateShort ? `${anchor.shortTag} ${dateShort}` : anchor.shortTag}</span>
                          </button>
                        );
                      })}
                    </div>
                  )}

                  {!isQuantAvwapMode && isAutoAvwapMode && chartBundle.autoAvwapLines.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1">
                      {chartBundle.autoAvwapLines.map((line) => {
                        const enabled = autoAnchorEnabled[line.role];
                        const dateLabel = formatAvwapAnchorLabel(line.anchorTimeSec, MARKET_TIME_ZONE, false);
                        const roleLabel = autoAnchorShortLabel(line.role);
                        const detail = line.eventLabel !== null ? `${line.eventLabel} · ` : '';
                        const tooltip = line.inRange
                          ? `Auto-AVWAP ${line.role} · ${detail}${line.sources.join('/')} · score ${fmtNum(line.score, 0)}`
                          : `Auto-AVWAP ${line.role}: ancla diaria fuera del rango intradiario cargado`;
                        return (
                          <button
                            key={line.role}
                            type="button"
                            onClick={() =>
                              setAutoAnchorEnabled((prev) => ({ ...prev, [line.role]: !prev[line.role] }))
                            }
                            title={tooltip}
                            className={`inline-flex h-6 items-center gap-1.5 rounded-full border px-2 font-mono-num tabular-nums text-[10px] transition-colors cursor-pointer ${
                              enabled
                                ? 'border-[#2E3446] bg-[#14141F] text-[var(--qot-fg)]'
                                : 'border-[#1D1D29] bg-[#111118] text-[#525870]'
                            } ${line.inRange ? '' : 'opacity-60'}`}
                          >
                            <span
                              className="h-1.5 w-1.5 rounded-full"
                              style={{ backgroundColor: enabled ? AUTO_ANCHOR_COLORS[line.role] : '#3A3A4A' }}
                            />
                            {`${roleLabel} ${dateLabel ?? '—'}`}
                          </button>
                        );
                      })}
                    </div>
                  )}

                  {/* Volume Profile & Session */}
                  <div className="flex flex-wrap items-center gap-1.5 border-t border-[var(--qot-line)] pt-2">
                    <ToolbarChip
                      active={overlays.volumeProfile}
                      label={`POC/VAH/VAL · ${vpWindowTag}`}
                      title={vpTooltip}
                      className="font-mono-num tabular-nums"
                      onClick={() => handleToggleOverlay('volumeProfile')}
                    />
                    <select
                      aria-label="Horizonte VP"
                      value={vpHorizon}
                      onChange={(event) => setVpHorizon(event.target.value as VolumeProfileHorizon)}
                      title={vpTooltip}
                      className="h-6 rounded border border-[#252536] bg-[#11111A] px-1.5 font-mono-num tabular-nums text-[11px] text-[#CBD0E4] outline-none"
                    >
                      <option value="1D">1D</option>
                      <option value="5D">5D</option>
                      <option value="20D">20D</option>
                      <option value="252R">1Y · 252R</option>
                    </select>
                    <ToolbarChip
                      active={overlays.nakedPocs}
                      label="nPOC"
                      title="Referencia descriptiva: hasta 3 POC de sesión 5m RTH sin mitigar (sin señal operativa)"
                      onClick={() => handleToggleOverlay('nakedPocs')}
                    />
                    {!isArMarket && (
                      <select aria-label="Sesión de Volume Profile" disabled={vpHorizon === '252R'}
                        title={vpHorizon === '252R' ? '252R se calcula sobre barras diarias 1D. La selección de sesión está deshabilitada.' : 'Sesión intradiaria del Volume Profile'}
                        value={vpRthOnly ? 'RTH' : 'ETH'} onChange={e => setVpRthOnly(e.target.value === 'RTH')}
                        className="h-6 rounded border border-[var(--qot-line)] bg-[#11111A] px-1.5 text-[11px] text-[#CBD0E4] disabled:opacity-50">
                        <option value="RTH">RTH</option>
                        <option value="ETH">RTH+ETH</option>
                      </select>
                    )}
                    <ToolbarChip
                      active={overlays.volumeProfile && showVpNodes}
                      label="HVN/LVN"
                      title="Bandas HVN/LVN por prominencia"
                      className="h-6 font-mono-num tabular-nums"
                      onClick={() => setShowVpNodes((v) => !v)}
                    />
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5 border-t border-[var(--qot-line)] pt-2">
                    <ToolbarChip
                      active={sessionLevelsEnabled}
                      label="Sesión"
                      onClick={() => setSessionLevelsEnabled((v) => !v)}
                    />
                    <select
                      aria-label="Opening Range"
                      value={openingRange}
                      onChange={(e) => setOpeningRange(Number(e.target.value) as OpeningRangeMinutes)}
                      className="h-6 rounded border border-[#252536] bg-[#111118] px-1.5 text-[11px] text-[#CBD0E4] tabular-nums outline-none"
                    >
                      {[5, 15, 30].map((m) => (
                        <option key={m} value={m}>
                          OR {m}m
                        </option>
                      ))}
                    </select>
                    {isAutoAvwapMode && (effectiveChartTimeframe==='1m'||effectiveChartTimeframe==='5m'||effectiveChartTimeframe==='15m'||effectiveChartTimeframe==='1h') && (
                      <select
                        aria-label="Proximidad Auto-AVWAP"
                        value={proximityMode}
                        onChange={(e) => setProximityMode(e.target.value as AutoAvwapProximityMode)}
                        className="h-6 rounded border border-[#252536] bg-[#111118] px-1.5 text-[11px] text-[#CBD0E4] tabular-nums outline-none"
                      >
                        <option value="PCT_1_5">±1,5%</option>
                        <option value="ATR_1_5">±1,5 ATR diario</option>
                        <option value="SHOW_ALL">Mostrar todos</option>
                      </select>
                    )}
                  </div>
                </div>
              )}
            </div>

            {/* Dropdown 3: Opciones & Liq */}
            <div className="relative">
              <button
                type="button"
                aria-expanded={chartFirst.openDropdown === 'opts'}
                onClick={() => toggleDropdown('opts')}
                className="qot-control"
              >
                <span className="hidden sm:inline">Opciones &amp; Liq</span>
                <span className="sm:hidden">Opc</span>
                <span className="font-mono-num text-[10px] text-[var(--qot-accent)]">{dropdownCounts.opts}</span>
                <ChevronDown className="h-3 w-3 text-[var(--qot-muted)]" />
              </button>
              {chartFirst.openDropdown === 'opts' && (
                <div className="absolute left-0 top-full z-50 mt-1.5 w-72 rounded-[10px] border border-[var(--qot-line)] bg-[var(--qot-panel)] p-2.5 shadow-2xl space-y-2.5">
                  <div className="text-[10px] font-semibold uppercase tracking-wider text-[var(--qot-muted)] border-b border-[var(--qot-line)] pb-1.5">
                    Estructura de Opciones y Liquidez
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <ToolbarChip active={desk.project} label="Strikes y BE"
                      onClick={() => updateOptionsDesk(deskKey, { project: !desk.project })} />
                    <ToolbarChip active={!desk.aggregate} label={'Vencimiento Activo · ' + (desk.expiry || '—')}
                      onClick={() => updateOptionsDesk(deskKey, { aggregate: false })} />
                    <ToolbarChip active={desk.aggregate} label="Agregado Total"
                      onClick={() => updateOptionsDesk(deskKey, { aggregate: true })} />
                    <ToolbarChip
                      active={overlays.optionWalls}
                      label="Walls"
                      onClick={() => handleToggleOverlay('optionWalls')}
                    />
                    {!isArMarket && (
                      <ToolbarChip
                        active={overlays.executionPositions !== false}
                        label="Posiciones"
                        title="Proyectar en el canvas strikes cortos/largos, breakevens, triggers OCO y distancia σ v2-2"
                        onClick={() => handleToggleOverlay('executionPositions')}
                      />
                    )}
                    {(effectiveChartTimeframe === '1m' || effectiveChartTimeframe === '5m') && (
                      <ToolbarChip
                        active={intradayTriggersEnabled}
                        label="Sweeps/FVG"
                        title="Marcadores estructurales causales OHLCV sobre velas cerradas (Sweeps + FVG/IFVG · referencia descriptiva)"
                        className="h-6 font-mono-num tabular-nums"
                        onClick={() => setIntradayTriggersEnabled((v) => !v)}
                      />
                    )}
                  </div>
                  <div className="border-t border-[var(--qot-line)] pt-2">{v22HorizonControl}</div>
                  <div className="space-y-1 border-t border-[var(--qot-line)] pt-2">
                    <div className="text-[10px] text-[#787B86]">Resaltar nivel en gráfico</div>
                    <div className="flex flex-wrap gap-1">
                      {keyLevelEntries.map((level) => (
                        <button
                          key={level.id}
                          type="button"
                          onClick={() =>
                            setHighlightedLevel((prev) => (prev === level.id ? null : level.id))
                          }
                          title={
                            level.id === 'POC' || level.id === 'VAH' || level.id === 'VAL'
                              ? vpTooltip
                              : undefined
                          }
                          className={`rounded-full border px-2 py-0.5 font-mono-num tabular-nums text-[10px] transition-colors cursor-pointer ${
                            highlightedLevel === level.id
                              ? 'qot-selected border-[#8B7CF6] bg-[#8B7CF6]/20 text-[var(--qot-fg)]'
                              : 'border-[#232733] bg-[#0A0A0D] text-[var(--qot-muted)] hover:border-[#384468] hover:text-[var(--qot-fg)]'
                          }`}
                        >
                          {level.label}: {level.value !== null ? fmtNum(level.value, 2) : '—'}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>
              )}
            </div>

            {/* Dropdown 4: Quant Overlays */}
            <div className="relative">
              <button
                type="button"
                aria-expanded={chartFirst.openDropdown === 'quant'}
                onClick={() => toggleDropdown('quant')}
                className="qot-control"
              >
                <span className="hidden md:inline">Quant Overlays</span>
                <span className="md:hidden">Quant</span>
                <span className="font-mono-num text-[10px] text-[#C4B5FD]">{dropdownCounts.quant}</span>
                <ChevronDown className="h-3 w-3 text-[#C4B5FD]" />
              </button>
              {chartFirst.openDropdown === 'quant' && (
                <div className="absolute right-0 top-full z-50 mt-1.5 w-64 rounded-[10px] border border-[var(--qot-line)] bg-[var(--qot-panel)] p-2.5 shadow-2xl space-y-2 text-[11px]">
                  <div className="text-[10px] font-semibold uppercase tracking-wider text-[var(--qot-muted)] border-b border-[var(--qot-line)] pb-1.5">
                    Capas Cuantitativas PIT
                  </div>
                  <button
                    type="button"
                    onClick={() => openDockTab('dr7')}
                    className="flex w-full items-center justify-between rounded-[6px] px-2 py-1.5 text-left text-[var(--qot-fg)] hover:bg-[var(--qot-raised)] cursor-pointer"
                  >
                    <span>Sesgo de mercado · 8 familias</span>
                    <span className="font-mono-num text-[10px] text-[var(--qot-accent)]">S</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => openDockTab('instit')}
                    className="flex w-full items-center justify-between rounded-[6px] px-2 py-1.5 text-left text-[var(--qot-fg)] hover:bg-[var(--qot-raised)] cursor-pointer"
                  >
                    <span>AVWAP Institucional &amp; GEX</span>
                    <span className="font-mono-num text-[10px] text-[var(--qot-accent)]">I</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => openDockTab('dr1')}
                    className="flex w-full items-center justify-between rounded-[6px] px-2 py-1.5 text-left text-[var(--qot-fg)] hover:bg-[var(--qot-raised)] cursor-pointer"
                  >
                    <span>Prima de volatilidad y conos</span>
                    <span className="font-mono-num text-[10px] text-[var(--qot-accent)]">C</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => openDockTab('ticket')}
                    className="flex w-full items-center justify-between rounded-[6px] px-2 py-1.5 text-left text-[var(--qot-fg)] hover:bg-[var(--qot-raised)] cursor-pointer"
                  >
                    <span>Puntas y control previo</span>
                    <span className="font-mono-num text-[10px] text-[var(--qot-accent)]">T</span>
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Right: Presets + Live Clock + Opciones + Debug Modal */}
        <div className="qot-toolbar-group">
          <div className="qot-toolbar-group" role="group" aria-label="Modos del espacio de trabajo">
            {(
              [
                { id: 'focus', label: 'Enfoque', keyHint: 'F' },
                { id: 'exec', label: 'Ejecución', keyHint: 'T' },
                { id: 'analysis', label: 'Análisis', keyHint: 'A' },
              ] as const
            ).map((preset) => (
              <button
                key={preset.id}
                type="button"
                title={`Modo ${preset.label} (Atajo: ${preset.keyHint})`}
                onClick={() => {
                  setChartFirst((prev) => applyChartFirstPreset(prev, preset.id));
                  setDeckOpen(preset.id === 'exec');
                }}
                aria-pressed={chartFirst.activePreset === preset.id}
                className="qot-control"
              >
                {preset.label}{' '}
                <span className="font-mono-num text-[9px] text-[#64748B]">{preset.keyHint}</span>
              </button>
            ))}
          </div>
          <div className="hidden 2xl:block">
            <LiveClockBadge enabled={liveQuote !== null} extended={usExtendedBadge} />
          </div>
          <button type="button" className="qot-control" title="Alternar tema claro u oscuro"
            aria-label="Alternar tema claro u oscuro" onClick={onToggleTheme}><SunMoon size={16} /></button>
          <button
            type="button"
            title="Payload Técnico PIT JSON (Shift+D)"
            aria-label="Abrir payload técnico PIT"
            onClick={() =>
              setChartFirst((prev) => ({
                ...prev,
                debugModalOpen: !prev.debugModalOpen,
                openDropdown: null,
              }))
            }
            className={`inline-flex h-7 items-center justify-center rounded-[6px] border px-2 font-mono-num text-[11px] font-semibold transition-colors cursor-pointer ${
              chartFirst.debugModalOpen
                ? 'qot-selected border-[#8B7CF6] bg-[#8B7CF6]/20 text-[var(--qot-fg)]'
                : 'border-[var(--qot-line)] bg-[var(--qot-raised)] text-[var(--qot-muted)] hover:border-[#8B7CF6] hover:text-[#C4B5FD]'
            }`}
          >
            <Code2 className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>
      <div className="qot-chart-body">
          <div id="qot-day-stats" hidden={chartFirst.hudCollapsed} className="qot-day-stats qot-chart-hud qot-shell-panel">
                <span className="text-[var(--qot-muted)]">
                  Mín{' '}
                  <span className="text-[var(--qot-fg)]">
                    {contextInfo.dayLow !== null ? fmtNum(contextInfo.dayLow, 2) : '—'}
                  </span>{' '}
                  · Máx{' '}
                  <span className="text-[var(--qot-fg)]">
                    {contextInfo.dayHigh !== null ? fmtNum(contextInfo.dayHigh, 2) : '—'}
                  </span>
                  {rangePct !== null ? ` (${fmtNum(rangePct, 0)}%)` : ''}
                </span>
                <span className="hidden md:inline text-[var(--qot-muted)]">
                  Oper. <span className="text-[var(--qot-fg)]">{contextInfo.volumeCompact}</span>
                  {contextInfo.volRelative !== null
                    ? ` · Rel ${fmtNum(contextInfo.volRelative, 2)}x`
                    : ''}
                </span>
                {contextInfo.nbboBid !== null || contextInfo.nbboAsk !== null ? (
                  <span className="hidden lg:inline text-[var(--qot-muted)]">
                    BID{' '}
                    <span className="font-semibold text-[var(--qot-price-up)]">
                      {contextInfo.nbboBid !== null ? fmtNum(contextInfo.nbboBid, 2) : '—'}
                    </span>{' '}
                    ASK{' '}
                    <span className="font-semibold text-[var(--qot-price-down)]">
                      {contextInfo.nbboAsk !== null ? fmtNum(contextInfo.nbboAsk, 2) : '—'}
                    </span>
                    {contextInfo.nbboSpreadPct !== null
                      ? ` · Spr ${fmtPct(contextInfo.nbboSpreadPct, 3)}`
                      : ''}
                  </span>
                ) : null}
          </div>
          {(loading || arFallbackInfoText !== null || (!chartBundle.barsAvailable && loadError)) && (
            <div role="status" className="qot-data-message">{loading ? 'Sincronizando…' : arFallbackInfoText ?? loadError}</div>
          )}
        <div className="qot-chart-column">
          <div className="qot-chart-options">
          <button
            type="button"
            disabled={!optionsEnabled}
            onClick={openSelectedOptions}
            aria-label="Ir a Opciones"
            title={optionsEnabled ? 'Ir a Opciones' : 'Sin cobertura de opciones confirmada para este mercado'}
            className={`inline-flex h-7 items-center gap-1 rounded-[6px] px-2.5 text-[11px] font-bold transition-colors ${
              optionsEnabled
                ? 'qot-primary bg-[#8B7CF6] text-[var(--qot-fg)] hover:bg-[#7A6AE8] cursor-pointer'
                : 'cursor-not-allowed bg-[#16161D] text-[#525870]'
            }`}
          >
            <Zap className="h-3 w-3" />
            <span className="hidden sm:inline">Opciones</span>
          </button>
          </div>

          {/* SUB-PANE INFERIOR PLEGABLE Y SINCRONIZADO (30px cerrado / 172px abierto · atajo V) */}
          <div className="qot-floating-indicators" data-open={chartFirst.subPaneOpen}>
          <SyncedLowerPaneChart
            ticker={cleanTicker}
            market={contextInfo.market}
            timeframe={effectiveChartTimeframe}
            mode={lowerMode}
            onChangeMode={setLowerMode}
            bundle={lowerPaneBundle}
            onLogicalRangeSync={handleLowerRangeSync}
            onCrosshairTimeSync={handleLowerCrosshairSync}
            externalLogicalRangeRef={lowerLogicalRef}
            externalCrosshairTimeRef={lowerCrosshairRef}
            getMainVisibleLogicalRange={handleGetMainLogicalRange}
            compactShell
            collapsed={!chartFirst.subPaneOpen}
            onToggleCollapsed={() => {
              setDeckOpen(false);
              setChartFirst((prev) => ({ ...prev, subPaneOpen: !prev.subPaneOpen }));
            }}
          />
          </div>

          <section aria-label="Panel inferior de ejecución" className="qot-execution-deck"
            data-open={deckOpen} data-size={deckSize}>
            <div className="qot-deck-header">
              <button type="button" className="qot-control" aria-expanded={deckOpen}
                aria-controls="qot-execution-content" onClick={() => {
                  setChartFirst((prev) => ({ ...prev, subPaneOpen: false }));
                  setDeckOpen(!deckOpen);
                }}>
                <ChevronDown aria-hidden="true" className={deckOpen ? 'h-3.5 w-3.5' : 'h-3.5 w-3.5 -rotate-90'} />
                Ejecución y liquidez
              </button>
              {deckOpen && (
                <label className="qot-deck-size inline-flex items-center gap-2">
                  Altura del panel
                  <input type="range" min={0} max={2} step={1} value={deckSize}
                    aria-valuetext={['Compacto', 'Normal', 'Amplio'][deckSize]}
                    onChange={(event) => setDeckSize(event.currentTarget.valueAsNumber)}
                  />
                </label>
              )}
            </div>
            <div id="qot-execution-content" className="qot-deck-scroll" tabIndex={0} hidden={!deckOpen}>
            <StockDetailExecutionSection
              isArMarket={isArMarket}
              cleanTicker={cleanTicker}
              baseDeck={executionDeck}
              stockDetailOrderBook={stockDetail?.orderBook5Levels ?? null}
              spot={contextInfo.spot}
              dayHigh={contextInfo.dayHigh}
              dayLow={contextInfo.dayLow}
              prevClose={contextInfo.prevClose}
              keyLevels={keyLevels}
              onHighlightLevel={handleToggleHighlight}
              onOpenOrderTicket={onOpenOrderTicket}
              onGoToOptions={openSelectedOptions}
            />
            </div>
          </section>
        </div>

        <div ref={rightDockShellRef} className="qot-context-shell">
          {chartFirst.dockOpen && (
            <aside
              id="qot-right-dock"
              aria-label={dockTabTitleMap[chartFirst.dockTab]}
              className="qot-context"
              data-pinned={chartFirst.dockPinned}
            >
              <div className="qot-shell-panel flex min-h-10 shrink-0 items-center justify-between gap-1 border-b px-2">
                <div className="flex items-center gap-2">
                  <span className="text-[11.5px] font-semibold">
                    {dockTabTitleMap[chartFirst.dockTab]}
                  </span>
                </div>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    title="Mantener la placa abierta al interactuar con el gráfico" aria-label="Mantener placa abierta"
                    aria-pressed={chartFirst.dockPinned}
                    onClick={() => setChartFirst((prev) => toggleChartFirstDockPinned(prev))}
                    className={`rounded p-1.5 transition-colors cursor-pointer ${
                      chartFirst.dockPinned
                        ? 'bg-[#8B7CF6]/20 text-[#C4B5FD]'
                        : 'text-[var(--qot-muted)] hover:bg-[var(--qot-raised)] hover:text-[var(--qot-fg)]'
                    }`}
                  >
                    <Pin className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    title="Cerrar panel (Esc)"
                    aria-label="Cerrar panel lateral"
                    onClick={() => setChartFirst((prev) => ({ ...prev, dockOpen: false }))}
                    className="rounded p-1.5 text-[var(--qot-muted)] transition-colors hover:bg-[var(--qot-raised)] hover:text-[var(--qot-fg)] cursor-pointer"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>

              <div className="qot-context-scroll space-y-3 p-3 text-xs" tabIndex={0} role="region" aria-label="Contenido del panel lateral">
                {chartFirst.dockTab === 'ticket' && (
                  <>
                    <div className="grid grid-cols-2 gap-2">
                      <StockDetailHeaderBookCards
                        isArMarket={isArMarket}
                        cleanTicker={cleanTicker}
                        stockDetailOrderBook={stockDetail?.orderBook5Levels ?? null}
                        stockDetailBid={stockDetail?.stock?.bid ?? null}
                        stockDetailAsk={stockDetail?.stock?.ask ?? null}
                        nbboBid={contextInfo.nbboBid}
                        nbboAsk={contextInfo.nbboAsk}
                        nbboBidSize={contextInfo.nbboBidSize}
                        nbboAskSize={contextInfo.nbboAskSize}
                        nbboSpreadPct={contextInfo.nbboSpreadPct}
                        spot={contextInfo.spot}
                        dayHigh={contextInfo.dayHigh}
                        dayLow={contextInfo.dayLow}
                        prevClose={contextInfo.prevClose}
                      />
                      <ContextCard
                        label={isArMarket ? 'Equivalencia ADR' : 'Equivalencia CEDEAR'}
                        value={
                          isArMarket
                            ? contextInfo.arHasAdr
                              ? `${contextInfo.adrUsTicker ?? '—'} · ${contextInfo.adrRatio !== null ? `${fmtNum(contextInfo.adrRatio, 0)}:1` : '—'}`
                              : '—'
                            : contextInfo.cedearTicker !== null
                              ? `${contextInfo.cedearTicker} · ${contextInfo.cedearRatio !== null ? `${fmtNum(contextInfo.cedearRatio, 0)}:1` : '—'}`
                              : '—'
                        }
                        hint={
                          isArMarket
                            ? contextInfo.impliedCcl !== null ? `CCL ${fmtNum(contextInfo.impliedCcl, 2)}` : '—'
                            : contextInfo.cedearArsPrice !== null ? `ARS ${fmtNum(contextInfo.cedearArsPrice, 2)}` : '—'
                        }
                      />
                      <ContextCard
                        label="Desfase CCL"
                        value={
                          isArMarket
                            ? contextInfo.arbitrageGapPct !== null ? fmtPct(contextInfo.arbitrageGapPct, 2) : '—'
                            : contextInfo.cedearCclMismatchPct !== null ? fmtPct(contextInfo.cedearCclMismatchPct, 2) : '—'
                        }
                        hint={`CCL ${contextInfo.marketCclMedian !== null ? fmtNum(contextInfo.marketCclMedian, 2) : '—'}`}
                      />
                    </div>

                    {!isArMarket && <AlpacaStockTicketBridge
                      ticker={cleanTicker}
                      optionKey={optionKey}
                      spot={contextInfo.spot}
                      v22Snapshot={activeV22Snapshot}
                      contextSnapshot={() => {
                        const promoted = buildV22ChartOverlay(activeV22Snapshot, '2D');
                        const dr1 = activeDr1Snapshot?.vrpDual.vrpVolSpread;
                        return {
                          spot: contextDecimal(contextInfo.spot),
                          gammaRegime: readGammaRegime(usSnap?.envelope?.snapshot),
                          zeroGamma: contextDecimal(keyLevels.zeroGamma),
                          callWall: contextDecimal(keyLevels.callWall),
                          putWall: contextDecimal(keyLevels.putWall),
                          sma200_1h: contextDecimal(executionDeck.mtfSummary?.sma200_1h),
                          dr1VrpSpreadPts: contextDecimal(dr1 == null ? null : dr1 * 100),
                          v22VrpRegime: promoted == null || promoted.stalenessFlag ? null : promoted.regime,
                          v22Sigma2dPct: contextDecimal(promoted == null || promoted.stalenessFlag || promoted.horizonSigma === null
                            ? null : promoted.horizonSigma * 100),
                        };
                      }}
                    />}
                    {isArMarket &&
                      stockDetail?.preTradeGuardrail !== undefined &&
                      stockDetail.preTradeGuardrail !== null && (
                        <PreTradeGuardrailPanel
                          snapshot={stockDetail.preTradeGuardrail}
                          defaultExpanded
                        />
                      )}
                  </>
                )}

                {chartFirst.dockTab === 'dr7' && (
                  <Dr7ConfluencePanel
                    snapshot={activeDr7Snapshot}
                    currencySymbol={contextInfo.currencySymbol}
                    defaultExpanded
                    compact
                  />
                )}

                {chartFirst.dockTab === 'instit' && (
                  <>
                    {!isArMarket && (
                      <div data-tone={bvc.tone} className="px-3 py-2 text-[11px] text-[var(--qot-muted)]">
                        <div className="flex justify-between gap-2">
                          <span>{bvc.label} · OHLCV 5m</span>
                          <span className="font-mono-num tabular-nums">{bvc.value}</span>
                        </div>
                        <p>{bvc.detail}</p>
                      </div>
                    )}
                    {!isArMarket && (
                      <InstitutionalAvwapContextPanel
                        context={usSnap?.institutionalAvwapContext ?? null}
                        activeTimeframe={mapUiTimeframeToAvwapTimeframe(effectiveChartTimeframe)}
                        currencySymbol={contextInfo.currencySymbol}
                        focusedAnchorId={instAvwapFocusedAnchorId}
                        onSelectFocusAnchor={setInstAvwapFocusedAnchorId}
                        showFocusedBands={
                          effectiveChartTimeframe === '1W'
                            ? instAvwapWeeklyBandsOverride
                            : instAvwapShowFocusedBands
                        }
                        onToggleFocusedBands={(next) => {
                          if (effectiveChartTimeframe === '1W') {
                            setInstAvwapWeeklyBandsOverride(next);
                          } else {
                            setInstAvwapShowFocusedBands(next);
                          }
                        }}
                        showOpexResetMarker={instAvwapShowOpexMarker}
                        onToggleOpexResetMarker={setInstAvwapShowOpexMarker}
                        defaultExpanded={false}
                        viewModelOverride={institutionalAvwapVm}
                        compact
                      />
                    )}

                    {/* Radar de Niveles Clave (clic/hover sincronizado al gráfico) */}
                    <div className="overflow-hidden rounded-[10px] border border-[var(--qot-line)] bg-[var(--qot-raised)]">
                      <div className="flex items-center justify-between border-b border-[var(--qot-line)] px-2.5 py-2">
                        <span className="text-[10px] font-semibold uppercase tracking-wider text-[var(--qot-fg)]">
                          Niveles Clave (Clic → Resaltar)
                        </span>
                        <span className="font-mono-num text-[10px] text-[#787B86]">
                          ATR14 {keyLevels.atr14 !== null ? fmtNum(keyLevels.atr14, 2) : '—'}
                        </span>
                      </div>
                      <div className="divide-y divide-[#222940]/60 font-mono-num tabular-nums text-[11px]">
                        {keyLevelEntries.map((level) => {
                          const distAtr =
                            level.id !== 'ATR14' &&
                            level.value !== null &&
                            contextInfo.spot !== null &&
                            keyLevels.atr14 !== null &&
                            Number.isFinite(keyLevels.atr14) &&
                            keyLevels.atr14 > 0
                              ? (level.value - contextInfo.spot) / keyLevels.atr14
                              : null;
                          return (
                            <button
                              key={`dock-${level.id}`}
                              type="button"
                              onClick={() =>
                                setHighlightedLevel((prev) =>
                                  prev === level.id ? null : level.id,
                                )
                              }
                              className={`flex w-full items-center justify-between px-2.5 py-2 text-left transition-colors cursor-pointer ${
                                highlightedLevel === level.id
                                  ? 'bg-[#8B7CF6]/15 text-[var(--qot-fg)]'
                                  : 'hover:bg-[#090B12]/60 text-[var(--qot-fg)]'
                              }`}
                            >
                              <span className="flex items-center gap-2">
                                <span
                                  className="h-2 w-2 rounded-full"
                                  style={{ backgroundColor: level.color }}
                                />
                                <span>{level.label}</span>
                              </span>
                              <span className="flex items-center gap-3">
                                <span className="font-semibold text-[var(--qot-fg)]">
                                  {level.value !== null ? fmtNum(level.value, 2) : '—'}
                                </span>
                                <span className="w-16 text-right text-[10px] text-[var(--qot-muted)]">
                                  {distAtr !== null
                                    ? `${distAtr >= 0 ? '+' : ''}${fmtNum(distAtr, 2)} ATR`
                                    : '—'}
                                </span>
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    <div className="rounded-[10px] border border-[var(--qot-line)] bg-[var(--qot-raised)] p-1.5">
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-2 pt-1 font-mono-num tabular-nums text-[10px] text-[#7C8398]">
                        {exposureTraceInfo.map((item) => (
                          <span
                            key={`gex-${item.label}`}
                            title={item.title}
                            className={item.label === 'OI / GEX' ? 'inline-block w-60 truncate' : undefined}
                          >
                            <span className="text-[#565D75]">{item.label}:</span> {item.text}
                          </span>
                        ))}
                      </div>
                      <GexStrikeProfileChart
                        ticker={cleanTicker}
                        spot={contextInfo.spot}
                        currencySymbol={contextInfo.currencySymbol}
                        strikes={gexProfileStrikes}
                        expectedMove={expectedMoveInfo}
                        keyLevels={keyLevels}
                        mapper={null}
                        hideHeader
                      />
                    </div>
                  </>
                )}

                {chartFirst.dockTab === 'dr1' && (
                  <Suspense fallback={null}>
                    <V22PromotedVolatilityPanel snapshot={activeV22Snapshot} horizonControl={v22HorizonControl} compact />
                  </Suspense>
                )}

                {chartFirst.dockTab === 'dr1' && (
                  activeDr1Snapshot !== null ? (
                    <Suspense fallback={null}>
                      <Dr1VolatilityContextPanel
                        snapshot={activeDr1Snapshot}
                        defaultExpanded
                        compact
                      />
                    </Suspense>
                  ) : (
                    <div className="rounded-[10px] border border-[var(--qot-line)] bg-[var(--qot-raised)] p-4 text-center text-[11.5px] text-[var(--qot-muted)]">
                      Sin contexto de volatilidad disponible para {cleanTicker}.
                    </div>
                  )
                )}
              </div>
            </aside>
          )}

          {/* Accesos a los paneles de análisis. */}
          <div className="qot-context-tools" role="group" aria-label="Paneles de contexto">
            {(
              [
                { id: 'dr1', label: 'IV/RV', title: 'Volatilidad DR-1 (C)', Icon: Activity },
                { id: 'dr7', label: 'Sesgo', title: 'Sesgo de mercado (S)', Icon: Target },
                { id: 'instit', label: 'Niveles', title: 'Institucional y GEX (I)', Icon: Shield },
                { id: 'ticket', label: 'Puntas', title: 'Puntas y control previo (T)', Icon: Zap },
              ] as const
            ).map(({ id, label, title, Icon }) => {
              const active = chartFirst.dockOpen && chartFirst.dockTab === id;
              return (
                <button
                  key={id}
                  type="button"
                  title={title}
                  aria-label={title}
                  aria-controls={chartFirst.dockOpen ? 'qot-right-dock' : undefined}
                  aria-pressed={active}
                  onClick={() => openDockTab(id)}
                  className="qot-control min-h-9 flex-col"
                >
                  <Icon className="h-3.5 w-3.5" />
                  <span className="font-mono-num text-[8px] font-semibold">{label}</span>
                </button>
              );
            })}
          </div>
        </div>
      </div>

      <StockDetailPitDebugModal
        open={chartFirst.debugModalOpen}
        ticker={cleanTicker}
        payload={pitDebugPayload}
        onClose={() => setChartFirst((prev) => ({ ...prev, debugModalOpen: false }))}
      />
    </div>
  );
};

const ContextCard: React.FC<{
  readonly label: string;
  readonly value: string;
  readonly hint: string;
}> = ({ label, value, hint }) => (
  <div className="min-w-0 rounded border border-[var(--qot-line)] bg-[var(--qot-bg)] px-3 py-2">
    <div className="qot-detail-muted text-[11px]">{label}</div>
    <div className="mt-0.5 break-words font-mono-num text-[13px] font-bold">{value}</div>
    <div className="qot-detail-muted break-words font-mono-num text-[11px]">{hint}</div>
  </div>
);

const ToolbarChip: React.FC<{
  readonly active: boolean;
  readonly disabled?: boolean;
  readonly label: string;
  readonly title?: string;
  readonly className?: string;
  readonly onClick: () => void;
}> = ({ active, disabled = false, label, title, className = '', onClick }) => (
  <button
    type="button"
    disabled={disabled}
    onClick={onClick}
    title={title}
    className={`rounded-[6px] border px-2 py-1 text-[11px] font-medium transition-colors ${className} ${
      disabled
        ? 'cursor-not-allowed border-[#1D1D29] bg-[#111118] text-[#525870]'
        : active
          ? 'qot-selected border-[#8B7CF6]/60 bg-[#8B7CF6]/20 text-white cursor-pointer'
          : 'border-[#252536] bg-[#14141F] text-[#848BA8] hover:border-[#3A3A54] hover:text-white cursor-pointer'
    }`}
  >
    {label}
  </button>
);

function resolvePanoramicTimeframeSec(timeframe: TerminalTimeframe): number {
  if (timeframe === '1W') return 604_800;
  if (timeframe === '1D') return 86_400;
  if (timeframe === '4h') return 14_400;
  if (timeframe === '1h') return 3_600;
  if (timeframe === '15m') return 900;
  if (timeframe === '5m') return 300;
  return 60;
}

const PanoramicPriceChart: React.FC<{
  readonly ticker: string;
  readonly market: 'AR' | 'US';
  readonly providerSymbol: string;
  readonly crosshairLegendRef: React.RefObject<HTMLDivElement | null>;
  readonly maLegendRef: React.RefObject<HTMLSpanElement | null>;
  readonly mtfLegendRef: React.RefObject<HTMLSpanElement | null>;
  readonly bundle: PanoramicChartBundle;
  readonly maPreset: MaPreset;
  readonly timeframe: TerminalTimeframe;
  readonly overlays: OverlayVisibilityState;
  readonly showAvwapBands: boolean;
  readonly sessionLevelsEnabled: boolean;
  readonly openingRange: OpeningRangeMinutes;
  readonly proximityMode: AutoAvwapProximityMode;
  readonly dailyAtr14: number | null | undefined;
  readonly dailyAtrAsOf: number | undefined;
  readonly autoAnchorEnabled: Readonly<Record<AutoAnchorRole, boolean>>;
  readonly currencySymbol: 'ARS' | 'USD';
  readonly keyLevels: ChartKeyLevels;
  readonly vpHorizon: VolumeProfileHorizon;
  readonly showVpNodes: boolean;
  readonly v22Overlay: V22ChartOverlay | null;
  readonly executionOverlay?: ExecutionChartOverlay | null;
  readonly intradayTriggersEnabled: boolean;
  readonly vpLiveSeed: MultiHorizonVpLiveSeed | null;
  readonly highlightedLevel: HighlightLevelId;
  readonly isQuantAvwapMode?: boolean;
  readonly quantAvwapCurves?: readonly QuantAvwapCurveRenderItem[];
  readonly quantFocusedAnchorId?: string | null;
  readonly quantBandsVisible?: boolean;
  readonly quantCurveEnabled?: Readonly<Record<string, boolean>>;
  readonly projection?: readonly { price: number; title: string }[];
  readonly institutionalAvwapPriceLines?: readonly InstitutionalAvwapChartPriceLine[];
  readonly onAnchorCandleClick: (timeSec: number) => void;
  readonly onLogicalRangeSync: (range: LogicalRangeAlias | null) => void;
  readonly onCrosshairTimeSync: (timeSec: number | null) => void;
  readonly externalLogicalRangeRef: React.MutableRefObject<((range: LogicalRangeAlias) => void) | null>;
  readonly externalCrosshairTimeRef: React.MutableRefObject<((timeSec: number | null) => void) | null>;
  readonly getLogicalRangeRef: React.MutableRefObject<(() => LogicalRangeAlias | null) | null>;
}> = memo(({
  ticker,
  market,
  providerSymbol,
  crosshairLegendRef,
  maLegendRef,
  mtfLegendRef,
  bundle,
  maPreset,
  timeframe,
  overlays,
  showAvwapBands,
  autoAnchorEnabled,
  sessionLevelsEnabled, openingRange, proximityMode, dailyAtr14, dailyAtrAsOf,
  currencySymbol,
  keyLevels,
  vpHorizon,
  showVpNodes,
  v22Overlay,
  executionOverlay = null,
  intradayTriggersEnabled,
  vpLiveSeed,
  highlightedLevel,
  isQuantAvwapMode = false,
  quantAvwapCurves = EMPTY_QUANT_AVWAP_CURVES,
  quantFocusedAnchorId = null,
  quantBandsVisible = false,
  quantCurveEnabled = EMPTY_QUANT_CURVE_ENABLED,
  projection,
  institutionalAvwapPriceLines = EMPTY_INSTITUTIONAL_AVWAP_PRICE_LINES,
  onAnchorCandleClick,
  onLogicalRangeSync,
  onCrosshairTimeSync,
  externalLogicalRangeRef,
  externalCrosshairTimeRef,
  getLogicalRangeRef,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const candleRef = useRef<ISeriesApi<'Candlestick'> | null>(null);
  const bandsPrimitiveRef = useRef<PanoramicBandsPrimitive | null>(null);
  const vpLiveStateRef = useRef<MultiHorizonVpLiveState | null>(null);
  const vpLiveOverrideRef = useRef<HorizonVolumeProfileDto | null>(null);
  const vpApplyInPlaceRef = useRef<((override: HorizonVolumeProfileDto | null) => void) | null>(null);
  const intradayTriggersStateRef = useRef<IntradayTriggersLiveState | null>(null);
  const candleMarkersRef = useRef<ISeriesMarkersPluginApi<Time> | null>(null);
  const emaRefs = useRef<readonly ISeriesApi<'Line'>[]>([]);
  const lastMaConfigurationRef=useRef<{bundle:PanoramicChartBundle;fastType:MaPreset['fastType'];preset:MaPreset;master:boolean}|null>(null);
  const vwapRef = useRef<ISeriesApi<'Line'> | null>(null);
  /** Pieza 50.5: slots fijos de AVWAP (ancla única + Auto por rol), sin re-crear series. */
  const avwapRefs = useRef<Partial<Record<AvwapSlotKey, ISeriesApi<'Line'>>>>({});
  /** Slots fijos de curvas AVWAP Cuantitativo Institucional (máx 4 curvas + 6 bandas enfocadas). */
  const instCurveRefs = useRef<QuantAvwapChartSlots | null>(null);
  const priceLineSlotsRef = useRef<{
    readonly poc: IPriceLine;
    readonly vah: IPriceLine;
    readonly val: IPriceLine;
    readonly callWall: IPriceLine;
    readonly putWall: IPriceLine;
    readonly zeroGamma: IPriceLine;
    readonly maxPain: IPriceLine;
    readonly autoSupProj: IPriceLine;
    readonly autoResProj: IPriceLine;
    readonly autoEvtProj: IPriceLine;
    readonly pdh: IPriceLine;
    readonly pdl: IPriceLine;
    readonly pmh: IPriceLine;
    readonly pml: IPriceLine;
    readonly orh: IPriceLine;
    readonly orl: IPriceLine;

  } | null>(null);
  const lastPriceLineOptsRef = useRef<
    Partial<
      Record<
        'poc' | 'vah' | 'val' | 'callWall' | 'putWall' | 'zeroGamma' | 'maxPain' | 'autoSupProj' | 'autoResProj' | 'autoEvtProj' | 'pdh' | 'pdl' | 'pmh' | 'pml' | 'orh' | 'orl',
        { readonly enabled: boolean; readonly price: number; readonly highlighted: boolean; readonly title: string; readonly lineStyle: LineStyle | undefined }
      >
    >
  >({});
  const projectedLinesRef = useRef<readonly IPriceLine[]>([]);
  const refreshAxisRef = useRef<(() => void) | null>(null);
  const instAvwapPriceLinesRef = useRef<readonly IPriceLine[]>([]);
  const lastInstAvwapSigRef = useRef<string>('');
  const proximityMemoryRef = useRef<readonly ProximityMemory[]>([]);
  const proximityBadgeRef = useRef<HTMLSpanElement | null>(null);
  const updatePriceLineSlotRef = useRef<((key: keyof NonNullable<typeof priceLineSlotsRef.current>, enabled: boolean, price: number | null, title: string, provisional?: boolean) => void) | null>(null);
  const suppressingRangeEventRef = useRef(false);
  const pendingExternalRangeRef = useRef<LogicalRangeAlias | null>(null);
  const latestBarsRef = useRef(bundle.bars);
  const anchorClickCbRef = useRef(onAnchorCandleClick);
  const crosshairCbRef = useRef(onCrosshairTimeSync);
  const rangeCbRef = useRef(onLogicalRangeSync);
  const lastFitStateRef = useRef<{
    key: string | null;
    barCount: number;
    firstBarTime: number | null;
    lastBarTime: number | null;
  }>({ key: null, barCount: 0, firstBarTime: null, lastBarTime: null });
  const lastRenderedBarsRef = useRef<readonly MinimalOhlcvBar[]>([]);
  const initialViewportKeyRef = useRef<string | null>(null);
  const formingBarRef = useRef<{
    timeSec: number;
    open: number;
    high: number;
    low: number;
    close: number;
    volume: number;
  } | null>(null);
  const emaBaseBeforeFormingRef = useRef<{
    maRuntime?: MaChartRuntime;
    9: number | null;
    21: number | null;
    50: number | null;
    200: number | null;
  }>({ 9: null, 21: null, 50: null, 200: null });
  const emaEndOfFormingRef = useRef<{
    maRuntime?: MaChartRuntime;
    9: number | null;
    21: number | null;
    50: number | null;
    200: number | null;
  }>({ 9: null, 21: null, 50: null, 200: null });
  const pendingLiveEventsRef = useRef<
    readonly ({
      readonly kind: 'quote';
      readonly price: number;
      readonly timeSec: number;
      readonly volumeDelta: number | null;
    } | {
      readonly kind: 'minute';
      readonly snapshot: LiveMinuteSnapshot;
      readonly canonicalForming?: Bar;
      readonly canonicalClosed?: Bar | null;
      readonly canonicalAsOf?: number;
    })[]
  >([]);
  const liveFrameStateRef = useRef<LiveFrameState | null>(null);
  const canonicalMonthLiveRef = useRef<CanonicalMonthLiveState | null>(null);
  const canonicalCoverageRef = useRef<HTMLSpanElement | null>(null);
  /** Pieza 50.8 B2: diarias reconciliadas de la semana activa (1W). */
  const liveWeeklyDailyBarsRef = useRef<readonly LiveChartBar[]>([]);
  const tickRafIdRef = useRef<number | null>(null);
  const lastLiveQuoteVolumeRef = useRef<number | null>(null);

  latestBarsRef.current = bundle.bars;
  anchorClickCbRef.current = onAnchorCandleClick;
  crosshairCbRef.current = onCrosshairTimeSync;
  rangeCbRef.current = onLogicalRangeSync;

  useEffect(() => {
    const element = containerRef.current;
    if (!element) return;
    const chart = createChart(element, {
      layout: {
        fontSize: 11,
      },
        crosshair: {
        mode: CrosshairMode.Normal,
        vertLine: { color: '#535A7A', style: LineStyle.Dashed, width: 1, labelBackgroundColor: '#1E1E2E' },
        horzLine: { color: '#535A7A', style: LineStyle.Dashed, width: 1, labelBackgroundColor: '#1E1E2E' },
      },
      rightPriceScale: { borderColor: '#1C1C24', scaleMargins: { top: 0.07, bottom: 0.08 } },
      timeScale: {
        borderColor: '#1C1C24',
        timeVisible: true,
        secondsVisible: false,
        enableConflation: true,
        conflationThresholdFactor: 1.0,
        precomputeConflationOnInit: false,
      },
      autoSize: false,
      width: Math.max(1, Math.floor(element.clientWidth)),
      height: Math.max(1, Math.floor(element.clientHeight)),
    });
    const candles = chart.addSeries(CandlestickSeries, {
      upColor: '#2EDC7E',
      downColor: '#FF5468',
      borderUpColor: '#2EDC7E',
      borderDownColor: '#FF5468',
      wickUpColor: '#2EDC7E',
      wickDownColor: '#FF5468',
      priceFormat: { type: 'price', precision: 2, minMove: 0.01 },
    });
    const disconnectTheme = connectChartTheme(chart, element, candles);
    const emaSeries = [
      chart.addSeries(LineSeries, { autoscaleInfoProvider: () => null, color: '#38BDF8', lineWidth: 1, priceLineVisible: false, lastValueVisible: false }),
      chart.addSeries(LineSeries, { autoscaleInfoProvider: () => null, color: '#8B7CF6', lineWidth: 1, priceLineVisible: false, lastValueVisible: false }),
      chart.addSeries(LineSeries, { autoscaleInfoProvider: () => null, color: '#F5B544', lineWidth: 1, priceLineVisible: false, lastValueVisible: false }),
      chart.addSeries(LineSeries, { autoscaleInfoProvider: () => null, color: '#FF5468', lineWidth: 1, priceLineVisible: false, lastValueVisible: false }),
    ];
    const vwap = chart.addSeries(LineSeries, { autoscaleInfoProvider: () => null, color: '#FACC15', lineWidth: 2, priceLineVisible: false, lastValueVisible: false });
    // Pieza 50.5: 8 slots fijos — 5 de ancla única (estilos originales) + 3 Auto-AVWAP por rol.
    const avwapSeriesSlots: Record<AvwapSlotKey, ISeriesApi<'Line'>> = {
      single_main: chart.addSeries(LineSeries, { autoscaleInfoProvider: () => null, color: '#C084FC', lineWidth: 2, lineStyle: LineStyle.Dashed, priceLineVisible: false, lastValueVisible: false }),
      single_u1: chart.addSeries(LineSeries, { autoscaleInfoProvider: () => null, color: 'rgba(192,132,252,0.45)', lineWidth: 1, priceLineVisible: false, lastValueVisible: false }),
      single_l1: chart.addSeries(LineSeries, { autoscaleInfoProvider: () => null, color: 'rgba(192,132,252,0.45)', lineWidth: 1, priceLineVisible: false, lastValueVisible: false }),
      single_u2: chart.addSeries(LineSeries, { autoscaleInfoProvider: () => null, color: 'rgba(192,132,252,0.22)', lineWidth: 1, priceLineVisible: false, lastValueVisible: false }),
      single_l2: chart.addSeries(LineSeries, { autoscaleInfoProvider: () => null, color: 'rgba(192,132,252,0.22)', lineWidth: 1, priceLineVisible: false, lastValueVisible: false }),
      auto_SUPPORT: chart.addSeries(LineSeries, { autoscaleInfoProvider: () => null, color: '#2DD4BF', lineWidth: 2, lineStyle: LineStyle.Solid, priceLineVisible: false, lastValueVisible: false }),
      auto_RESISTANCE: chart.addSeries(LineSeries, { autoscaleInfoProvider: () => null, color: '#FB7185', lineWidth: 2, lineStyle: LineStyle.Solid, priceLineVisible: false, lastValueVisible: false }),
      auto_EVENT: chart.addSeries(LineSeries, { autoscaleInfoProvider: () => null, color: '#F59E0B', lineWidth: 2, lineStyle: LineStyle.Dashed, priceLineVisible: false, lastValueVisible: false }),
    };
    const quantCurveSlots = createQuantAvwapChartSlots(chart);

    const mtfEmaSeries=chart.addSeries(LineSeries,{autoscaleInfoProvider:()=>null,color:'#E879F9',lineWidth:2,lineType:LineType.WithSteps,visible:false,priceLineVisible:false,lastValueVisible:false});
    priceLineSlotsRef.current = {
      poc: candles.createPriceLine({
        price: 0,
        color: '#FACC15',
        lineWidth: 2,
        lineStyle: LineStyle.Solid,
        lineVisible: false,
        axisLabelVisible: false,
        title: 'POC',
      }),
      vah: candles.createPriceLine({
        price: 0,
        color: '#60A5FA',
        lineWidth: 2,
        lineStyle: LineStyle.SparseDotted,
        lineVisible: false,
        axisLabelVisible: false,
        title: 'VAH',
      }),
      val: candles.createPriceLine({
        price: 0,
        color: '#60A5FA',
        lineWidth: 2,
        lineStyle: LineStyle.SparseDotted,
        lineVisible: false,
        axisLabelVisible: false,
        title: 'VAL',
      }),
      callWall: candles.createPriceLine({
        price: 0,
        color: '#2EDC7E',
        lineWidth: 2,
        lineStyle: LineStyle.Dashed,
        lineVisible: false,
        axisLabelVisible: false,
        title: 'CALL WALL',
      }),
      putWall: candles.createPriceLine({
        price: 0,
        color: '#FF5468',
        lineWidth: 2,
        lineStyle: LineStyle.Dashed,
        lineVisible: false,
        axisLabelVisible: false,
        title: 'PUT WALL',
      }),
      zeroGamma: candles.createPriceLine({
        price: 0,
        color: '#A78BFA',
        lineWidth: 2,
        lineStyle: LineStyle.Dotted,
        lineVisible: false,
        axisLabelVisible: false,
        title: 'ZERO-GAMMA',
      }),
      maxPain: candles.createPriceLine({price:0,color:'#94A3B8',lineWidth:1,lineStyle:LineStyle.Dashed,lineVisible:false,axisLabelVisible:false,title:''}),
      autoSupProj: candles.createPriceLine({price:0,color:'#F59E0B',lineWidth:1,lineStyle:LineStyle.Dashed,lineVisible:false,axisLabelVisible:false,title:''}),
      autoResProj: candles.createPriceLine({price:0,color:'#F59E0B',lineWidth:1,lineStyle:LineStyle.Dashed,lineVisible:false,axisLabelVisible:false,title:''}),
      autoEvtProj: candles.createPriceLine({price:0,color:'#F59E0B',lineWidth:1,lineStyle:LineStyle.Dashed,lineVisible:false,axisLabelVisible:false,title:''}),
      pdh: candles.createPriceLine({price:0,color:'#94A3B8',lineWidth:1,lineStyle:LineStyle.Dashed,lineVisible:false,axisLabelVisible:false,title:''}),
      pdl: candles.createPriceLine({price:0,color:'#94A3B8',lineWidth:1,lineStyle:LineStyle.Dashed,lineVisible:false,axisLabelVisible:false,title:''}),
      pmh: candles.createPriceLine({price:0,color:'#94A3B8',lineWidth:1,lineStyle:LineStyle.Dashed,lineVisible:false,axisLabelVisible:false,title:''}),
      pml: candles.createPriceLine({price:0,color:'#94A3B8',lineWidth:1,lineStyle:LineStyle.Dashed,lineVisible:false,axisLabelVisible:false,title:''}),
      orh: candles.createPriceLine({price:0,color:'#94A3B8',lineWidth:1,lineStyle:LineStyle.Dashed,lineVisible:false,axisLabelVisible:false,title:''}),
      orl: candles.createPriceLine({price:0,color:'#94A3B8',lineWidth:1,lineStyle:LineStyle.Dashed,lineVisible:false,axisLabelVisible:false,title:''}),
    };
    const instSlots: IPriceLine[] = [];
    for (let i = 0; i < INSTITUTIONAL_AVWAP_PRICE_LINE_SLOTS; i += 1) {
      instSlots.push(
        candles.createPriceLine({
          price: 0,
          color: '#38BDF8',
          lineWidth: 1,
          lineStyle: LineStyle.Solid,
          lineVisible: false,
          axisLabelVisible: false,
          title: '',
        }),
      );
    }
    instAvwapPriceLinesRef.current = instSlots;
    lastInstAvwapSigRef.current = '';

    chartRef.current = chart;
    candleRef.current = candles;
    const bandsPrimitive = new PanoramicBandsPrimitive({
      enabled: false,
      tickSize: null,
      hvnZones: [],
      lvnZones: [],
    });
    candles.attachPrimitive(bandsPrimitive);
    bandsPrimitiveRef.current = bandsPrimitive;
    candleMarkersRef.current = createSeriesMarkers(candles, []);
    emaRefs.current = [...emaSeries,mtfEmaSeries];
    vwapRef.current = vwap;
    avwapRefs.current = avwapSeriesSlots;
    instCurveRefs.current = quantCurveSlots;

    const handleRangeChange = (range: LogicalRangeAlias | null): void => {
      if (
        !shouldEmitLogicalRangeSync(
          range,
          suppressingRangeEventRef.current,
          pendingExternalRangeRef.current,
        )
      ) {
        return;
      }
      rangeCbRef.current(range);
    };
    const handleCrosshairMove = (param: {
      readonly time?: Time;
      readonly seriesData: ReadonlyMap<unknown, unknown>;
    }): void => {
      const legendEl = crosshairLegendRef.current;
      if (legendEl) {
        const pt = param.seriesData.get(candles) as
          | { readonly open?: number; readonly high?: number; readonly low?: number; readonly close?: number }
          | undefined;
        if (
          param.time !== undefined &&
          pt !== undefined &&
          typeof pt.close === 'number' &&
          Number.isFinite(pt.close)
        ) {
          legendEl.textContent = `O ${fmtNum(pt.open ?? Number.NaN, 2)}  H ${fmtNum(pt.high ?? Number.NaN, 2)}  L ${fmtNum(pt.low ?? Number.NaN, 2)}  C ${fmtNum(pt.close, 2)}`;
          legendEl.hidden = false;
        } else {
          legendEl.textContent = '';
          legendEl.hidden = true;
        }
      }
      if (param.time !== undefined && typeof param.time === 'number') {
        crosshairCbRef.current(param.time);
      } else {
        crosshairCbRef.current(null);
      }
    };
    const handleChartClick = (param: { readonly time?: Time }): void => {
      if (param.time !== undefined && typeof param.time === 'number' && Number.isFinite(param.time)) {
        anchorClickCbRef.current(param.time);
      }
    };
    chart.timeScale().subscribeVisibleLogicalRangeChange(handleRangeChange);
    chart.subscribeCrosshairMove(handleCrosshairMove);
    chart.subscribeClick(handleChartClick);

    let resizeRafId: number | null = null;
    const resizeObserver = new ResizeObserver((entries) => {
      const entry = entries[0];
      const boxSize = entry?.contentBoxSize?.[0];
      const inlineSize = boxSize?.inlineSize ?? containerRef.current?.clientWidth ?? 0;
      const blockSize = boxSize?.blockSize ?? containerRef.current?.clientHeight ?? 0;
      const w = Math.floor(inlineSize);
      const h = Math.floor(blockSize);
      if (w <= 0 || h <= 0) return;
      if (resizeRafId !== null) window.cancelAnimationFrame(resizeRafId);
      resizeRafId = window.requestAnimationFrame(() => {
        resizeRafId = null;
        chart.resize(w, h);
      });
    });
    resizeObserver.observe(element);

    externalLogicalRangeRef.current = (range) => {
      const current = chart.timeScale().getVisibleLogicalRange();
      if (!shouldApplyExternalLogicalRange(current, range)) return;
      suppressingRangeEventRef.current = true;
      pendingExternalRangeRef.current = range;
      try {
        chart.timeScale().setVisibleLogicalRange(range);
      } finally {
        window.requestAnimationFrame(() => {
          suppressingRangeEventRef.current = false;
          pendingExternalRangeRef.current = null;
        });
      }
    };
    getLogicalRangeRef.current = () => chart.timeScale().getVisibleLogicalRange();
    externalCrosshairTimeRef.current = (timeSec) => {
      if (timeSec === null) {
        chart.clearCrosshairPosition();
        return;
      }
      const match = latestBarsRef.current.find((bar) => bar.time === timeSec);
      if (!match || chart.timeScale().timeToIndex(timeSec as UTCTimestamp, false) === null) return;
      try {
        chart.setCrosshairPosition(match.close, timeSec as UTCTimestamp, candles);
      } catch {
        // Ignorar si el rango de escala aún no está inicializado
      }
    };

    return () => {
      if (resizeRafId !== null) window.cancelAnimationFrame(resizeRafId);
      if (tickRafIdRef.current !== null) {
        window.cancelAnimationFrame(tickRafIdRef.current);
        tickRafIdRef.current = null;
      }
      resizeObserver.disconnect();
      chart.unsubscribeClick(handleChartClick);
      chart.unsubscribeCrosshairMove(handleCrosshairMove);
      chart.timeScale().unsubscribeVisibleLogicalRangeChange(handleRangeChange);
      candleMarkersRef.current?.detach();
      candleMarkersRef.current = null;
      disconnectTheme();
      chart.remove();
      chartRef.current = null;
      candleRef.current = null;
      bandsPrimitiveRef.current = null;
      vpApplyInPlaceRef.current = null;
      emaRefs.current = [];
      vwapRef.current = null;
      avwapRefs.current = {};
      instCurveRefs.current = null;
      priceLineSlotsRef.current = null;
      lastPriceLineOptsRef.current = {};
      externalLogicalRangeRef.current = null;
      externalCrosshairTimeRef.current = null;
      getLogicalRangeRef.current = null;
      lastFitStateRef.current = { key: null, barCount: 0, firstBarTime: null, lastBarTime: null };
      initialViewportKeyRef.current = null;
      lastRenderedBarsRef.current = [];
    };
  }, [externalCrosshairTimeRef, externalLogicalRangeRef, getLogicalRangeRef]);

  useEffect(() => {
    chartRef.current?.applyOptions(chartTimeOptions(timeframe));
  }, [timeframe]);

  // Al cambiar de símbolo, temporalidad o hidratar barras nuevas, reactiva el autoescalado Y.
  useEffect(() => {
    chartRef.current?.priceScale('right').applyOptions({ autoScale: true });
  }, [ticker, timeframe, bundle.barsAvailable]);

  useEffect(() => {
    bandsPrimitiveRef.current?.patchState({
      v22Overlay: bundle.barsAvailable ? v22Overlay : null,
      executionOverlay: bundle.barsAvailable ? executionOverlay : null,
    });
  }, [bundle.barsAvailable, v22Overlay, executionOverlay]);

  // Carga histórica: setData únicamente cuando cambian símbolo, moneda, timeframe o dataset histórico.
  useEffect(() => {
    const chart = chartRef.current;
    const candles = candleRef.current;
    if (!chart || !candles) return;

    const firstBarTime = bundle.bars[0]?.time ?? null;
    const lastBar = bundle.bars[bundle.bars.length - 1];
    const lastBarTime = lastBar?.time ?? null;
    const nextKey = resolveChartFitKey(ticker, timeframe, bundle.barsAvailable, firstBarTime);
    const transition = resolveChartViewportTransition({
      previousKey: lastFitStateRef.current.key,
      nextKey,
      previousBarCount: lastFitStateRef.current.barCount,
      nextBarCount: bundle.bars.length,
      previousFirstBarTime: lastFitStateRef.current.firstBarTime,
      nextFirstBarTime: firstBarTime,
      previousLastBarTime: lastFitStateRef.current.lastBarTime,
      nextLastBarTime: lastBarTime,
    });
    lastFitStateRef.current = {
      key: nextKey,
      barCount: bundle.bars.length,
      firstBarTime,
      lastBarTime,
    };

    if (transition.updateMode === 'CLEAR' || !bundle.barsAvailable || bundle.bars.length === 0) {
      initialViewportKeyRef.current = null;
      candles.setData([]);
      emaRefs.current.forEach((series) => series.setData([]));
      vwapRef.current?.setData([]);
      Object.values(avwapRefs.current).forEach((series) => series?.setData([]));
      lastRenderedBarsRef.current = [];
      formingBarRef.current = null;
      emaBaseBeforeFormingRef.current = { 9: null, 21: null, 50: null, 200: null };
      emaEndOfFormingRef.current = { 9: null, 21: null, 50: null, 200: null };
      return;
    }

    candles.setData(
      bundle.bars.map((bar) => ({
        time: bar.time as UTCTimestamp,
        open: bar.open,
        high: bar.high,
        low: bar.low,
        close: bar.close,
      })),
    );

    const toLineData = (values: readonly (number | null)[]) =>
      values === bundle.sessionVwap && values.length > 0
        ? buildSessionVwapLinePoints(bundle.bars, values, market).map((point) =>
            point.color !== undefined
              ? { time: point.time as UTCTimestamp, value: point.value, color: point.color }
              : { time: point.time as UTCTimestamp, value: point.value },
          )
        : bundle.bars
            .map((bar, index) => {
              const value = values[index];
              return value != null && Number.isFinite(value) ? { time: bar.time as UTCTimestamp, value } : null;
            })
            .filter((point): point is { time: UTCTimestamp; value: number } => point !== null);

    const maValues=bundle.movingAverages?.values;
    emaRefs.current[0]?.setData(toLineData(maValues!==undefined&&maPreset.fastType==='VWMA'?maValues.vwma9:bundle.ema9));
    emaRefs.current[1]?.setData(toLineData(maValues!==undefined&&maPreset.fastType==='VWMA'?maValues.vwma21:bundle.ema21));
    emaRefs.current[2]?.setData(toLineData(maValues!==undefined&&maPreset.slowType==='SMA'?maValues.sma50:bundle.ema50));
    emaRefs.current[3]?.setData(toLineData(maValues!==undefined&&maPreset.slowType==='SMA'?maValues.sma200:bundle.ema200));
    vwapRef.current?.setData(toLineData(bundle.sessionVwap));

    // Pieza 50.5: limpiar TODOS los slots AVWAP y poblar solo la familia activa
    // (ancla única o Auto por rol). La visibilidad por toggle se resuelve con
    // `applyOptions({ visible })`, sin volver a llamar a `setData()`.
    const avwapSlots = avwapRefs.current;
    Object.values(avwapSlots).forEach((series) => series?.setData([]));
    if (bundle.isAutoAvwapMode) {
      const lineByRole = new Map<AutoAnchorRole, ComputedAutoAvwapLine>();
      for (const line of bundle.autoAvwapLines) {
        if (line.inRange && !lineByRole.has(line.role)) lineByRole.set(line.role, line);
      }
      for (const role of AUTO_ANCHOR_ROLES) {
        const series = avwapSlots[AUTO_ANCHOR_SLOT_BY_ROLE[role]];
        const line = lineByRole.get(role);
        if (series !== undefined && line !== undefined) series.setData(toLineData(line.series));
      }
    } else {
      avwapSlots['single_main']?.setData(toLineData(bundle.avwapSeries));
      avwapSlots['single_u1']?.setData(toLineData(bundle.avwapUpper1));
      avwapSlots['single_l1']?.setData(toLineData(bundle.avwapLower1));
      avwapSlots['single_u2']?.setData(toLineData(bundle.avwapUpper2));
      avwapSlots['single_l2']?.setData(toLineData(bundle.avwapLower2));
    }

    lastRenderedBarsRef.current = bundle.bars;
    formingBarRef.current = lastBar
      ? {
          timeSec: lastBar.time,
          open: lastBar.open,
          high: lastBar.high,
          low: lastBar.low,
          close: lastBar.close,
          volume: lastBar.volume,
        }
      : null;
    emaBaseBeforeFormingRef.current = {
      9: bundle.lastClosedEma?.[9] ?? null,
      21: bundle.lastClosedEma?.[21] ?? null,
      50: bundle.lastClosedEma?.[50] ?? null,
      200: bundle.lastClosedEma?.[200] ?? null,
    };
    const lastIdx = bundle.bars.length - 1;
    emaEndOfFormingRef.current = {
      9: lastIdx >= 0 ? (bundle.ema9[lastIdx] ?? null) : null,
      21: lastIdx >= 0 ? (bundle.ema21[lastIdx] ?? null) : null,
      50: lastIdx >= 0 ? (bundle.ema50[lastIdx] ?? null) : null,
      200: lastIdx >= 0 ? (bundle.ema200[lastIdx] ?? null) : null,
    };

    if(bundle.movingAverages!==undefined) {
      const runtime=createMaChartRuntime(bundle.movingAverages,maPreset,bundle.ema20_5m,toWeeklyResampleBars(bundle.bars));
      runtime.bindLegend(mtfLegendRef.current);
      runtime.bindMaLegend(maLegendRef.current);
      emaBaseBeforeFormingRef.current.maRuntime=runtime;
      emaEndOfFormingRef.current.maRuntime=runtime;
      emaRefs.current[4]?.setData(bundle.bars.map((bar,i)=>{
        const value=bundle.ema20_5m?.values[i];return value!==undefined&&value!==null&&Number.isFinite(value)?{time:bar.time as UTCTimestamp,value}:{time:bar.time as UTCTimestamp};
      }));
      if(lastBar!==undefined)runtime.paintLegend(runtime.project({timeSec:lastBar.time,close:lastBar.close,volume:lastBar.volume}));
    }
    if (transition.shouldFitContent) {
      const viewportKey = `${ticker}|${timeframe}`;
      const initialRange = computeInitialVisibleLogicalRange(bundle.bars.length);
      if (initialRange !== null && initialViewportKeyRef.current !== viewportKey) {
        chart.timeScale().setVisibleLogicalRange(initialRange);
        initialViewportKeyRef.current = viewportKey;
      }
    }
  }, [bundle, ticker, timeframe]);

  // Curvas históricas vela-a-vela del motor Cuantitativo Institucional (sin tocar candles/viewport).
  useEffect(() => {
    const slots = instCurveRefs.current;
    if (slots === null) return;
    syncQuantAvwapChartSlots({
      slots,
      isQuantAvwapMode,
      barsAvailable: bundle.barsAvailable,
      overlayVisible: overlays.avwap,
      curves: quantAvwapCurves,
      focusedAnchorId: quantFocusedAnchorId,
      bandsVisible: quantBandsVisible,
      curveEnabled: quantCurveEnabled,
    });
  }, [
    bundle.barsAvailable,
    isQuantAvwapMode,
    overlays.avwap,
    quantAvwapCurves,
    quantBandsVisible,
    quantCurveEnabled,
    quantFocusedAnchorId,
  ]);

  // Visibilidad de overlays sin ejecutar setData().
  useEffect(() => {
    emaRefs.current.forEach((series) => series.applyOptions({ visible: overlays.emas }));
    vwapRef.current?.applyOptions({
      visible: overlays.sessionVwap && bundle.sessionVwapAvailable,
    });
    const slots = avwapRefs.current;
    const isAutoMode = bundle.isAutoAvwapMode;
    slots['single_main']?.applyOptions({ visible: overlays.avwap && !isAutoMode && !isQuantAvwapMode });
    slots['single_u1']?.applyOptions({ visible: overlays.avwap && !isAutoMode && !isQuantAvwapMode && showAvwapBands });
    slots['single_l1']?.applyOptions({ visible: overlays.avwap && !isAutoMode && !isQuantAvwapMode && showAvwapBands });
    slots['single_u2']?.applyOptions({ visible: overlays.avwap && !isAutoMode && !isQuantAvwapMode && showAvwapBands });
    slots['single_l2']?.applyOptions({ visible: overlays.avwap && !isAutoMode && !isQuantAvwapMode && showAvwapBands });
    slots['auto_SUPPORT']?.applyOptions({
      visible: overlays.avwap && isAutoMode && !isQuantAvwapMode && autoAnchorEnabled.SUPPORT,
    });
    slots['auto_RESISTANCE']?.applyOptions({
      visible: overlays.avwap && isAutoMode && !isQuantAvwapMode && autoAnchorEnabled.RESISTANCE,
    });
    slots['auto_EVENT']?.applyOptions({
      visible: overlays.avwap && isAutoMode && !isQuantAvwapMode && autoAnchorEnabled.EVENT,
    });
  }, [overlays.emas, overlays.sessionVwap, overlays.avwap, showAvwapBands, bundle.isAutoAvwapMode, bundle.sessionVwapAvailable, autoAnchorEnabled, isQuantAvwapMode]);

  // Pieza 50.4/50.5: marcadores `t0` vía plugin v5 (sin setData) — cuantitativo, ancla única o Auto por rol.
  useEffect(() => {
    const markersPlugin = candleMarkersRef.current;
    if (!markersPlugin) return;
    if (!overlays.avwap || !bundle.barsAvailable) {
      markersPlugin.setMarkers([]);
      return;
    }
    if (isQuantAvwapMode) {
      const markers: SeriesMarker<Time>[] = [];
      for (const curve of quantAvwapCurves) {
        if (
          !curve.inWindowStart ||
          curve.effectiveAnchorTimeSec === null ||
          !Number.isFinite(curve.effectiveAnchorTimeSec) ||
          quantCurveEnabled[curve.anchor.anchorId] === false
        ) {
          continue;
        }
        const isShort = curve.anchor.polarity === 'SHORT';
        markers.push({
          time: curve.effectiveAnchorTimeSec as UTCTimestamp,
          position: isShort ? 'aboveBar' : 'belowBar',
          shape: isShort ? 'arrowDown' : 'arrowUp',
          color: curve.anchor.style.color,
          text: curve.anchor.shortTag,
          size: 1,
        });
      }
      markers.sort((a, b) => (a.time as number) - (b.time as number));
      markersPlugin.setMarkers(markers);
      return;
    }
    if (bundle.isAutoAvwapMode) {
      const markers: SeriesMarker<Time>[] = [];
      for (const line of bundle.autoAvwapLines) {
        if (
          !line.inRange ||
          line.effectiveAnchorTimeSec === null ||
          !Number.isFinite(line.effectiveAnchorTimeSec) ||
          !autoAnchorEnabled[line.role]
        ) {
          continue;
        }
        markers.push({
          time: line.effectiveAnchorTimeSec as UTCTimestamp,
          position: line.role === 'RESISTANCE' ? 'aboveBar' : 'belowBar',
          shape: line.role === 'RESISTANCE' ? 'arrowDown' : 'arrowUp',
          color: AUTO_ANCHOR_COLORS[line.role],
          text: autoAnchorShortLabel(line.role),
          size: 1,
        });
      }
      // `createSeriesMarkers` exige orden estrictamente ascendente por `time`.
      markers.sort((a, b) => (a.time as number) - (b.time as number));
      markersPlugin.setMarkers(markers);
      return;
    }
    const anchorSec = bundle.avwapEffectiveAnchorTimeSec;
    if (anchorSec === null || !Number.isFinite(anchorSec)) {
      markersPlugin.setMarkers([]);
      return;
    }
    const marker: SeriesMarker<Time> = {
      time: anchorSec as UTCTimestamp,
      position: 'belowBar',
      shape: 'arrowUp',
      color: '#C084FC',
      text: 'AVWAP',
      size: 1,
    };
    markersPlugin.setMarkers([marker]);
  }, [
    bundle.autoAvwapLines,
    bundle.avwapEffectiveAnchorTimeSec,
    bundle.barsAvailable,
    bundle.isAutoAvwapMode,
    isQuantAvwapMode,
    overlays.avwap,
    autoAnchorEnabled,
    quantAvwapCurves,
    quantCurveEnabled,
  ]);

  useEffect(() => {
    const nakedPocs = overlays.nakedPocs && market === 'US' ? keyLevels.nakedPocs.slice(-3).flatMap(p => {
      const anchor = bundle.bars.find(b => sessionKey(b.time, 'EQUITY') >= p.sessionDate);
      return anchor ? [{ time: anchor.time, price: p.price }] : [];
    }) : [];
    bandsPrimitiveRef.current?.patchState({ nakedPocs });
  }, [overlays.nakedPocs, market, bundle.bars, keyLevels.nakedPocs]);

  // IPriceLine persistentes actualizadas in-place con applyOptions.
  useEffect(() => {
    const slots = priceLineSlotsRef.current;
    if (!slots) return;
    type SlotKey = keyof typeof slots;
    const container = containerRef.current;
    const scale = chartRef.current?.timeScale();
    let frame: number | null = null;
    const refreshLabels = () => {
      if (frame !== null) return;
      frame = requestAnimationFrame(() => {
        frame = null;
        const candles = candleRef.current;
        if (!candles) return;
        const order: SlotKey[] = ['callWall', 'putWall', 'zeroGamma', 'poc', 'vah', 'val',
          'pdh', 'pdl', 'orh', 'orl', 'pmh', 'pml', 'maxPain', 'autoSupProj', 'autoResProj', 'autoEvtProj'];
        const current = formingBarRef.current?.close ?? bundle.bars.at(-1)?.close;
        const spot = current !== undefined && Number.isFinite(current) ? candles.priceToCoordinate(current) : null;
        const projected = projectedLinesRef.current;
        const visible = visibleAxisLabels([spot, ...order.map(key => {
          const opt = lastPriceLineOptsRef.current[key];
          return opt?.enabled ? candles.priceToCoordinate(opt.price) : null;
        }), ...projected.map(line => candles.priceToCoordinate(line.options().price))]);
        projected.forEach((line, i) => {
          const shown = visible[1 + order.length + i] === true;
          if (line.options().axisLabelVisible !== shown) line.applyOptions({ axisLabelVisible: shown });
        });
        order.forEach((key, i) => {
          const shown = visible[i + 1] === true;
          if (slots[key].options().axisLabelVisible !== shown) slots[key].applyOptions({ axisLabelVisible: shown });
        });
      });
    };
    refreshAxisRef.current = refreshLabels;
    const resize = new ResizeObserver(refreshLabels);
    if (container) resize.observe(container);
    container?.addEventListener('wheel', refreshLabels);
    container?.addEventListener('pointermove', refreshLabels);
    const candleSeries = candleRef.current;
    candleSeries?.subscribeDataChanged(refreshLabels);
    scale?.subscribeVisibleLogicalRangeChange(refreshLabels);
    refreshLabels();
    const updateSlot = (
      slotKey: SlotKey,
      pl: IPriceLine,
      enabled: boolean,
      price: number | null,
      title: string,
      highlighted: boolean,
      lineStyle?: LineStyle,
    ): void => {
      const nextEnabled = enabled && price !== null && Number.isFinite(price) && price > 0;
      const nextPrice = nextEnabled && price !== null ? price : 0;
      const nextTitle = nextEnabled ? title : '';
      const nextHighlighted = nextEnabled && highlighted;
      const prevOpts = lastPriceLineOptsRef.current[slotKey];
      if (
        prevOpts !== undefined &&
        prevOpts.enabled === nextEnabled &&
        prevOpts.price === nextPrice &&
        prevOpts.highlighted === nextHighlighted &&
        prevOpts.title === nextTitle && prevOpts.lineStyle === lineStyle
      ) {
        return;
      }
      lastPriceLineOptsRef.current[slotKey] = {
        enabled: nextEnabled,
        price: nextPrice,
        highlighted: nextHighlighted,
        title: nextTitle, lineStyle,
      };
      if (!nextEnabled) {
        pl.applyOptions({ price: 0, lineVisible: false, axisLabelVisible: false, title: '' });
        return;
      }
      pl.applyOptions({
        price: nextPrice, ...(lineStyle===undefined?{}:{lineStyle}),
        lineWidth: nextHighlighted ? 3 : 2,
        lineVisible: true,
        axisLabelVisible: false,
        title: nextTitle,
      });
    };
    updatePriceLineSlotRef.current = (key, enabled, price, title, provisional = false) => {
      updateSlot(key, slots[key], enabled, price, title, false, provisional ? LineStyle.Dotted : LineStyle.Dashed);
      refreshLabels();
    };
    const prefix = currencySymbol === 'USD' ? 'US$' : '$';
    const hasBars = bundle.barsAvailable;
    const applyVpOverlay = (override: HorizonVolumeProfileDto | null): void => {
      const useOverride =
        override !== null &&
        override.horizon === vpHorizon &&
        (vpHorizon === '1D' || vpHorizon === '5D' || vpHorizon === '20D') &&
        override.coverageStatus !== 'UNAVAILABLE';
      const activePoc = useOverride ? override.poc : keyLevels.poc;
      const activeVah = useOverride ? override.vah : keyLevels.vah;
      const activeVal = useOverride ? override.val : keyLevels.val;
      const activeHvn = useOverride ? override.hvnZones : (keyLevels.hvnZones ?? []);
      const activeLvn = useOverride ? override.lvnZones : (keyLevels.lvnZones ?? []);
      const activeTick = useOverride ? override.tickSize : (keyLevels.vpTickSize ?? null);
      const vpTag = resolveVpWindowTag(keyLevels, vpHorizon, useOverride ? override.coverageStatus : keyLevels.vpCoverageStatus);
      updateSlot('poc', slots.poc, hasBars && overlays.volumeProfile, activePoc, `POC ${prefix}${fmtNum(activePoc, 2)} (${vpTag})`, highlightedLevel === 'POC');
      updateSlot('vah', slots.vah, hasBars && overlays.volumeProfile, activeVah, 'VAH', highlightedLevel === 'VAH');
      updateSlot('val', slots.val, hasBars && overlays.volumeProfile, activeVal, 'VAL', highlightedLevel === 'VAL');
      bandsPrimitiveRef.current?.patchState({
        enabled: hasBars && overlays.volumeProfile && showVpNodes,
        tickSize: activeTick,
        hvnZones: activeHvn,
        lvnZones: activeLvn,
      });
    };
    vpApplyInPlaceRef.current = override => {
      applyVpOverlay(override);
      refreshLabels();
    };
    applyVpOverlay(vpLiveOverrideRef.current);
    updateSlot('callWall', slots.callWall, hasBars && overlays.optionWalls, keyLevels.callWall, `CALL WALL ${prefix}${fmtNum(keyLevels.callWall, 2)}`, highlightedLevel === 'CALL_WALL');
    updateSlot('putWall', slots.putWall, hasBars && overlays.optionWalls, keyLevels.putWall, `PUT WALL ${prefix}${fmtNum(keyLevels.putWall, 2)}`, highlightedLevel === 'PUT_WALL');
    updateSlot('maxPain', slots.maxPain, hasBars && overlays.optionWalls, keyLevels.maxPain ?? null, `MAX PAIN ${prefix}${fmtNum(keyLevels.maxPain, 2)}`, false);
    updateSlot('zeroGamma', slots.zeroGamma, hasBars && overlays.optionWalls, keyLevels.zeroGamma, `ZERO-GAMMA ${prefix}${fmtNum(keyLevels.zeroGamma, 2)}`, highlightedLevel === 'ZERO_GAMMA');
    return () => {
      if (frame !== null) cancelAnimationFrame(frame);
      refreshAxisRef.current = null;
      updatePriceLineSlotRef.current = null;
      vpApplyInPlaceRef.current = null;
      resize.disconnect();
      container?.removeEventListener('wheel', refreshLabels);
      container?.removeEventListener('pointermove', refreshLabels);
      candleSeries?.unsubscribeDataChanged(refreshLabels);
      scale?.unsubscribeVisibleLogicalRangeChange(refreshLabels);
    };
  }, [bundle.barsAvailable, currencySymbol, highlightedLevel, keyLevels, overlays.optionWalls, overlays.volumeProfile, showVpNodes, vpHorizon]);

  useEffect(() => {
    const candles = candleRef.current;
    if (!candles || !bundle.barsAvailable || !projection?.length) return;
    const lines = projection.map(({ price, title }) => candles.createPriceLine({
      price, title, lineWidth: 1, color: title === 'BE' ? '#2DD4BF' : '#C084FC',
      lineStyle: LineStyle.Dashed, axisLabelVisible: false, lineVisible: true,
    }));
    projectedLinesRef.current = lines;
    refreshAxisRef.current?.();
    return () => {
      projectedLinesRef.current = [];
      if (candles === candleRef.current) for (const line of lines) candles.removePriceLine(line);
    };
  }, [bundle.barsAvailable, projection]);

  // Fase 2C: proyección liviana de referencias horizontales AVWAP institucionales (contexto y bandas en foco).
  useEffect(() => {
    const instSlots = instAvwapPriceLinesRef.current;
    if (instSlots.length === 0) return;
    const active = bundle.barsAvailable ? institutionalAvwapPriceLines : EMPTY_INSTITUTIONAL_AVWAP_PRICE_LINES;
    const nextSig = active
      .slice(0, INSTITUTIONAL_AVWAP_PRICE_LINE_SLOTS)
      .map((l) => `${l.id}:${l.price.toFixed(4)}:${l.title}:${l.color}:${String(l.lineWidth)}:${l.lineStyle}:${String(l.lineVisible)}:${String(l.axisLabelVisible)}`)
      .join('|');
    if (nextSig === lastInstAvwapSigRef.current) return;
    lastInstAvwapSigRef.current = nextSig;

    for (let i = 0; i < instSlots.length; i += 1) {
      const slot = instSlots[i];
      if (!slot) continue;
      const spec = active[i];
      if (spec === undefined || !Number.isFinite(spec.price) || spec.price <= 0) {
        slot.applyOptions({ price: 0, lineVisible: false, axisLabelVisible: false, title: '' });
        continue;
      }
      const mappedStyle =
        spec.lineStyle === 'DOTTED'
          ? LineStyle.Dotted
          : spec.lineStyle === 'DASHED'
            ? LineStyle.Dashed
            : LineStyle.Solid;
      slot.applyOptions({
        price: spec.price,
        color: spec.color,
        lineWidth: spec.lineWidth,
        lineStyle: mappedStyle,
        lineVisible: spec.lineVisible,
        axisLabelVisible: spec.axisLabelVisible,
        title: spec.title,
      });
    }
  }, [bundle.barsAvailable, institutionalAvwapPriceLines]);

  // S2-1/S2-2: actualización incremental O(B_bar) del VP multihorizonte solo al cierre de barra 1m/5m (cero en ticks intravela).
  useEffect(() => {
    vpLiveOverrideRef.current = null;
    vpApplyInPlaceRef.current?.(null);
    vpLiveStateRef.current = market === 'US' && vpLiveSeed !== null ? createMultiHorizonVpLiveState(vpLiveSeed) : null;
    if (market !== 'US' || vpLiveSeed === null) return undefined;
    const offBar = subscribeLiveBarUpdate(providerSymbol, (ev) => {
      const closed = ev.lastClosedBar;
      const currentState = vpLiveStateRef.current;
      if (closed == null || currentState === null) return;
      if (closed.time <= currentState.seed.watermark1mSec) return;
      const nextState = advanceMultiHorizonVpLiveOnClosed1m(
        currentState,
        closed,
        ev.time,
        ev.formingBar?.close,
      );
      if (nextState === currentState) return;
      vpLiveStateRef.current = nextState;
      const activeUpdated =
        vpHorizon === '1D'
          ? nextState.profile1d
          : vpHorizon === '5D'
            ? nextState.profile5d
            : vpHorizon === '20D'
              ? nextState.profile20d
              : null;
      if (activeUpdated !== null) {
        const dto = serializeHorizonVolumeProfile(activeUpdated) as HorizonVolumeProfileDto;
        vpLiveOverrideRef.current = dto;
        vpApplyInPlaceRef.current?.(dto);
      }
    });
    return () => {
      offBar();
    };
  }, [market, providerSymbol, vpHorizon, vpLiveSeed]);

  // S2-3: marcadores estructurales opcionales OHLCV (Sweeps + FVG/IFVG) en velas cerradas solo para 1m/5m (OFF por defecto; cero en ticks).
  useEffect(() => {
    const tfSupported = timeframe === '1m' || timeframe === '5m';
    if (!intradayTriggersEnabled || !tfSupported || !bundle.barsAvailable || bundle.bars.length === 0) {
      intradayTriggersStateRef.current = null;
      bandsPrimitiveRef.current?.patchState({
        triggersEnabled: false,
        triggerZones: [],
        sweepMarkers: [],
      });
      return undefined;
    }

    let session = bundle.sessionKeyLevels ? hydrateSessionKeyLevels(bundle.sessionKeyLevels) : null;
    const sessionLvls = session === null ? [] : projectSessionKeyLevels(session, openingRange);
    const wallsStartSec = bundle.bars[0]?.time ?? 0;
    const baseLevels = buildSweepReferenceLevelsFromSession({
      sessionLevels: sessionLvls,
      callWall: keyLevels.callWall,
      putWall: keyLevels.putWall,
      wallsActiveFromUtcSec: wallsStartSec,
    });
    const lastBarTime = bundle.bars[bundle.bars.length - 1]?.time ?? 0;
    const tfSec = resolvePanoramicTimeframeSec(timeframe);
    const asOfUtcSec =
      bundle.sessionKeyLevels?.evalTimeSec ??
      bundle.monthStartCanonicalAvwap?.confirmedThrough ??
      lastBarTime + tfSec;

    // Los niveles compuestos solo son conocidos al evaluar el perfil.
    let profileLevels = [
      { id: 'VAH' as const, side: 'HIGH' as const, price: keyLevels.vah, activeFromUtcSec: asOfUtcSec },
      { id: 'VAL' as const, side: 'LOW' as const, price: keyLevels.val, activeFromUtcSec: asOfUtcSec },
      ...keyLevels.nakedPocs.map((p, i) => ({
        id: `NPOC_${i}` as const, price: p.price,
        side: p.price > (bundle.bars.at(-1)?.close ?? Number.NaN) ? 'HIGH' as const : 'LOW' as const,
        activeFromUtcSec: asOfUtcSec,
      })),
    ];
    const refLevels = [...baseLevels, ...profileLevels];
    const initialState = createIntradayTriggersLiveState(bundle.bars, {
      rthOnly: market === 'US',
      timeframe,
      asOfUtcSec,
      referenceLevels: refLevels,
    });
    intradayTriggersStateRef.current = initialState;
    if (initialState !== null) {
      const dto = serializeIntradayTriggersResult(initialState.result);
      bandsPrimitiveRef.current?.patchState({
        triggersEnabled: true,
        triggerZones: dto.activeZones,
        sweepMarkers: dto.visibleSweeps,
      });
    } else {
      bandsPrimitiveRef.current?.patchState({
        triggersEnabled: false,
        triggerZones: [],
        sweepMarkers: [],
      });
      return undefined;
    }

    if (market !== 'US') return undefined;
    const offTriggersBar = subscribeLiveBarUpdate(providerSymbol, (ev) => {
      const closed = ev.lastClosedBar;
      if (closed == null) return;
      if (session !== null) {
        session = updateSessionKeyLevels(
          session,
          { bar: closed, endExclusive: closed.time + 60, observedAt: ev.time },
          true,
        );
      }
      const current = intradayTriggersStateRef.current;
      if (current === null || closed.time <= current.watermark1mSec) return;
      const updatedSessionLvls =
        session === null ? [] : projectSessionKeyLevels(session, openingRange);
      const nextRefLevels = buildSweepReferenceLevelsFromSession({
        sessionLevels: updatedSessionLvls,
        callWall: keyLevels.callWall,
        putWall: keyLevels.putWall,
        wallsActiveFromUtcSec: wallsStartSec,
      });
      const next = advanceIntradayTriggersLiveOnClosed1m(
        current,
        closed,
        ev.time,
        [...nextRefLevels, ...profileLevels],
        closed.close,
      );
      if (next === current) return;
      // El próximo cierre puede utilizar el perfil que se acaba de confirmar.
      if (next.closedBarCount > current.closedBarCount && next.prevBar !== null) {
        const confirmed = next.prevBar;
        const tolerance = keyLevels.npocTolerance;
        const profile = vpLiveOverrideRef.current;
        profileLevels = profileLevels.filter(level => !level.id.startsWith('NPOC_') ||
          level.price === null || tolerance == null || confirmed.low > level.price + tolerance ||
          confirmed.high < level.price - tolerance).map(level => {
          if (profile === null || (level.id !== 'VAH' && level.id !== 'VAL')) return level;
          return { ...level, price: level.id === 'VAH' ? profile.vah : profile.val,
            activeFromUtcSec: confirmed.time + tfSec };
        });
      }
      intradayTriggersStateRef.current = next;
      const dto = serializeIntradayTriggersResult(next.result);
      bandsPrimitiveRef.current?.patchState({
        triggersEnabled: true,
        triggerZones: dto.activeZones,
        sweepMarkers: dto.visibleSweeps,
      });
    });

    return () => {
      offTriggersBar();
    };
  }, [
    bundle.bars,
    bundle.barsAvailable,
    bundle.monthStartCanonicalAvwap,
    bundle.sessionKeyLevels,
    intradayTriggersEnabled,
    keyLevels.vah, keyLevels.val, keyLevels.nakedPocs, keyLevels.npocTolerance,
    keyLevels.callWall,
    keyLevels.putWall,
    market,
    openingRange,
    providerSymbol,
    timeframe,
  ]);

  // S1-5/6: fixed-size imperative overlay controller. Historical construction stays in /api/bars.
  useEffect(() => {
    let session = bundle.sessionKeyLevels ? hydrateSessionKeyLevels(bundle.sessionKeyLevels) : null;
    let price = bundle.bars.at(-1)?.close ?? Number.NaN;
    let evalTime = bundle.sessionKeyLevels?.evalTimeSec ?? bundle.monthStartCanonicalAvwap?.confirmedThrough ?? 0;
    let frame: number | null = null;
    const trajectoryVisibility = new Map<AutoAnchorRole,boolean>();
    let markerKey: string | null = null;
    const flushSessionOverlays = (): void => {
      frame = null;
      const apply = updatePriceLineSlotRef.current;
      if (apply === null) return;
      const sessionLevels = session === null ? [] : projectSessionKeyLevels(session,openingRange);
      for (const id of ['pdh','pdl','pmh','pml','orh','orl'] as const) {
        const level = sessionLevels.find(l=>l.id.toLowerCase()===id);
        apply(id, sessionLevelsEnabled && bundle.barsAvailable && level?.status !== 'UNAVAILABLE',
          level?.value ?? null, `${id.toUpperCase()}${level?.status==='PROVISIONAL'?' (prov)':''}`,level?.status==='PROVISIONAL');
      }
      const intraday = timeframe==='1m'||timeframe==='5m'||timeframe==='15m'||timeframe==='1h';
      const markers: SeriesMarker<Time>[] = [];
      // The ATR freshness check belongs to the trading calendar, independently of the display zone.
      const timezone = market === 'US' ? 'America/New_York' : 'America/Argentina/Buenos_Aires';
      const filtered = filterAutoAvwapByProximity({levels:bundle.autoAvwapLines,symbol:ticker,context:`${timeframe}:${String(session?.sessionDate)}:${String(bundle.monthStartCanonicalAvwap?.adjSig)}`,
        mode:proximityMode,referencePrice:price,atr14D:dailyAtrAsOf!==undefined&&dailyAtrAsOf<=evalTime&&formatAvwapAnchorLabel(dailyAtrAsOf,timezone,false)===formatAvwapAnchorLabel(evalTime,timezone,false)?dailyAtr14:null,
        evalTimeSec:evalTime,previous:proximityMemoryRef.current});
      proximityMemoryRef.current=filtered.memory;
      if (proximityBadgeRef.current!==null) proximityBadgeRef.current.hidden=!(intraday&&bundle.isAutoAvwapMode&&filtered.badge!==null);
      const projectionSlots = {SUPPORT:'autoSupProj',RESISTANCE:'autoResProj',EVENT:'autoEvtProj'} as const;
      for (const role of AUTO_ANCHOR_ROLES) {
        const level=filtered.levels.find(l=>l.role===role);
        const enabled=bundle.barsAvailable&&overlays.avwap&&bundle.isAutoAvwapMode&&autoAnchorEnabled[role]&&(!intraday||session?.needsRefresh!==true);
        const representation=level===undefined?'HIDDEN':institutionalRepresentation({timeframe,firstBarTime:bundle.bars[0]?.time,
          evalTimeSec:evalTime,anchorTimeSec:level.anchorTimeSec,currentAvwap:level.currentAvwap,visible:enabled&&level.visible,legacyInRange:enabled&&level.inRange});
        const visible=representation==='TRAJECTORY';
        if(trajectoryVisibility.get(role)!==visible) {
          avwapRefs.current[AUTO_ANCHOR_SLOT_BY_ROLE[role]]?.applyOptions({visible});trajectoryVisibility.set(role,visible);
        }
        if(intraday&&visible&&level!==undefined&&level.effectiveAnchorTimeSec!==null&&Number.isFinite(level.effectiveAnchorTimeSec)) {
          markers.push({time:level.effectiveAnchorTimeSec as UTCTimestamp,position:role==='RESISTANCE'?'aboveBar':'belowBar',
            shape:role==='RESISTANCE'?'arrowDown':'arrowUp',color:AUTO_ANCHOR_COLORS[role],text:autoAnchorShortLabel(role),size:1});
        }
        const date=level===undefined?null:formatAvwapAnchorLabel(level.anchorTimeSec, 'America/New_York', false);
        apply(projectionSlots[role],intraday&&representation==='PROJECTION',level?.currentAvwap??null,
          `${autoAnchorShortLabel(role)} ${currencySymbol==='USD'?'US$':'$'}${fmtNum(level?.currentAvwap,2)} · ${date??'—'}`);
      }
      if(intraday&&bundle.isAutoAvwapMode) {
        markers.sort((a,b)=>(a.time as number)-(b.time as number));
        const nextKey=markers.map(m=>`${String(m.time)}:${m.text??''}`).join('|');
        if(nextKey!==markerKey){candleMarkersRef.current?.setMarkers(markers);markerKey=nextKey;}
      }
    };
    const schedule = (): void => { if(frame===null) frame=window.requestAnimationFrame(flushSessionOverlays); };
    flushSessionOverlays();
    const minute = (ev: LiveBarUpdateEvent): void => {
      if(market!=='US'||ev.formingBar===null) return;
      if(ev.time>=evalTime) {evalTime=ev.time;price=ev.formingBar.close;}
      if(session!==null) {
        if(ev.lastClosedBar!==null&&ev.lastClosedBar!==undefined) session=updateSessionKeyLevels(session,{bar:ev.lastClosedBar,endExclusive:ev.lastClosedBar.time+60,observedAt:ev.time},true);
        session=updateSessionKeyLevels(session,{bar:ev.formingBar,endExclusive:ev.formingBar.time+60,observedAt:ev.time},false);
      }
      schedule();
    };
    const offMinute=subscribeLiveBarUpdate(providerSymbol,minute);
    const offQuote=subscribeAtomicQuoteValue(market,providerSymbol,quote=>{
      if(!Number.isFinite(quote.price)||quote.price<=0||quote.asOfUtcSec===null||quote.asOfUtcSec<evalTime) return;
      evalTime=quote.asOfUtcSec;price=quote.price;
      if(session!==null) session=quoteSessionKeyLevels(session,price,evalTime);
      schedule();
    });
    return () => {offMinute();offQuote();if(frame!==null)window.cancelAnimationFrame(frame);};
  }, [bundle, ticker, timeframe, market, providerSymbol, sessionLevelsEnabled, openingRange, proximityMode, dailyAtr14, dailyAtrAsOf, overlays.avwap, autoAnchorEnabled, currencySymbol]);

  // Controls touch only the two fast histories when their algorithm changes.
  useEffect(()=>{
    const runtime=emaBaseBeforeFormingRef.current.maRuntime;
    runtime?.configure(maPreset);
    runtime?.bindLegend(mtfLegendRef.current);
    runtime?.bindMaLegend(maLegendRef.current);
    const previous=lastMaConfigurationRef.current;
    if(previous?.bundle===bundle&&previous.fastType!==maPreset.fastType&&bundle.movingAverages!==undefined) {
      runtime?.fastHistory(maPreset.fastType).forEach((history,i)=>emaRefs.current[i]?.setData([...history]));
      const forming=formingBarRef.current;
      if(forming!==null&&runtime!==undefined) {
        const projected=runtime.project(forming,true);
        for(let i=0;i<2;i+=1) {const value=projected[i];emaRefs.current[i]?.update(value!==undefined&&Number.isFinite(value)?{time:forming.timeSec as UTCTimestamp,value}:{time:forming.timeSec as UTCTimestamp});}
        runtime.paintLegend(projected);
      }
    }
    const refreshed=previous?.bundle!==bundle;
    for(let i=0;i<4;i+=1)if(refreshed||previous?.master!==overlays.emas||previous.preset.visible[i]!==maPreset.visible[i])
      emaRefs.current[i]?.applyOptions({visible:overlays.emas&&maPreset.visible[i]===true});
    if(refreshed||previous?.master!==overlays.emas||previous.preset.mtfEma20!==maPreset.mtfEma20)
      emaRefs.current[4]?.applyOptions({visible:overlays.emas&&maPreset.mtfEma20&&timeframe==='1m'});
    if(refreshed||previous?.preset.sessionVwap!==maPreset.sessionVwap)
      vwapRef.current?.applyOptions({visible:maPreset.sessionVwap&&bundle.sessionVwapAvailable});
    lastMaConfigurationRef.current={bundle,fastType:maPreset.fastType,preset:maPreset,master:overlays.emas};
  },[bundle,maPreset,overlays.emas,overlays.sessionVwap,timeframe]);


  // Bus imperativo 60 FPS en rAF: TODOS los eventos aceptados se encolan y un
  // reductor determinista los procesa en orden; el rAF solo pinta.
  useEffect(() => {
    pendingLiveEventsRef.current = [];
    lastLiveQuoteVolumeRef.current = null;
    const canonicalDto = bundle.monthStartCanonicalAvwap;
    canonicalMonthLiveRef.current = market === 'US' && canonicalDto !== undefined && canonicalDto !== null &&
      canonicalDto.seed.sourceResolution === '1m' && canonicalDto.seed.coverageQuality !== 'UNAVAILABLE'
      ? createCanonicalMonthLiveState(canonicalDto) : null;
    if (canonicalCoverageRef.current !== null) canonicalCoverageRef.current.hidden = true;
    if (!bundle.barsAvailable) return;

    const lastBar = bundle.bars[bundle.bars.length - 1];
    // Pieza 50.8 B2: en 1W la unidad viva es la rueda diaria; la vela semanal se
    // reconstruye desde sus diarias. `? { market, timeframe }` de 50.8-A se
    // mantiene como identidad efectiva: en 1W el calendario vivo es la rueda 1D.
    const dailySource: readonly LiveChartBar[] = (
      timeframe === '1W' ? bundle.dailyBarsForWeekly : []
    ).map((bar) => ({
      timeSec: bar.time,
      open: bar.open,
      high: bar.high,
      low: bar.low,
      close: bar.close,
      volume: bar.volume,
    }));
    liveWeeklyDailyBarsRef.current = dailySource;
    const frameSeed: LiveChartBar | null =
      timeframe === '1W'
        ? (dailySource[dailySource.length - 1] ?? null)
        : lastBar !== undefined
          ? {
              timeSec: lastBar.time,
              open: lastBar.open,
              high: lastBar.high,
              low: lastBar.low,
              close: lastBar.close,
              volume: lastBar.volume,
            }
          : null;
    liveFrameStateRef.current = frameSeed !== null ? createLiveFrameState(frameSeed) : null;

    const tfSec = resolvePanoramicTimeframeSec(timeframe);
    // Identidad viva: 1W se alimenta de ruedas diarias (Bloque A calendario 1D).
    const calendar: LiveCalendarProjection | undefined =
      timeframe === '1D' || timeframe === '1W'
        ? { market, timeframe: timeframe === '1W' ? '1D' : timeframe }
        : undefined;

    const paintFormingBar = (nextBar: LiveChartBar, currentForming: LiveChartBar): void => {
      const candles = candleRef.current;
      if (candles === null) return;
      if (nextBar.timeSec > currentForming.timeSec) {
        emaBaseBeforeFormingRef.current.maRuntime?.confirm(currentForming);
        emaBaseBeforeFormingRef.current = { ...emaEndOfFormingRef.current };
      }
      formingBarRef.current = nextBar;
      candles.update({
        time: nextBar.timeSec as UTCTimestamp,
        open: nextBar.open,
        high: nextBar.high,
        low: nextBar.low,
        close: nextBar.close,
      });

      const base = emaBaseBeforeFormingRef.current;
      const periods = [9, 21, 50, 200] as const;
      const nextEnd = { ...emaEndOfFormingRef.current };
      if(base.maRuntime!==undefined) {
        const projected=base.maRuntime.project(nextBar);
        for(let i=0;i<4;i+=1) {
          const value=projected[i];const period=periods[i];
          if(period!==undefined)nextEnd[period]=value!==undefined&&Number.isFinite(value)?value:null;
          emaRefs.current[i]?.update(value!==undefined&&Number.isFinite(value)?{time:nextBar.timeSec as UTCTimestamp,value}:{time:nextBar.timeSec as UTCTimestamp});
        }
        base.maRuntime.paintLegend(projected);
        base.maRuntime.paintMtf(emaRefs.current[4],nextBar.timeSec,nextBar.close);
      } else for (let i = 0; i < periods.length; i += 1) {
        const p = periods[i]!;
        const prevClosed = base[p];
        if (prevClosed === null || !Number.isFinite(prevClosed)) continue;
        const proj = projectLiveEma(prevClosed, nextBar.close, p);
        if (Number.isFinite(proj)) {
          nextEnd[p] = proj;
          emaRefs.current[i]?.update({ time: nextBar.timeSec as UTCTimestamp, value: proj });
        }
      }
      emaEndOfFormingRef.current = nextEnd;
      const canonical = canonicalMonthLiveRef.current;
      if (canonical !== null) {
        const time = canonicalMonthLiveBucket(canonical, tfSec);
        if (time !== null) {
          const point = projectCanonicalMonthLive(canonical,time);
          const values = [['single_main',point.vwap],['single_u1',point.upper1],['single_l1',point.lower1],
            ['single_u2',point.upper2],['single_l2',point.lower2]] as const;
          for (const [slot,value] of values) avwapRefs.current[slot]?.update(Number.isFinite(value)
            ? {time:time as UTCTimestamp,value} : {time:time as UTCTimestamp});
        }
        if (canonicalCoverageRef.current !== null) canonicalCoverageRef.current.hidden = canonical.coverageQuality === 'COMPLETE_CANONICAL_1M';
      }
    };

    const flushLiveTick = (): void => {
      tickRafIdRef.current = null;
      const queue = pendingLiveEventsRef.current;
      pendingLiveEventsRef.current = [];
      const currentForming = formingBarRef.current;
      if (queue.length === 0 || currentForming === null || candleRef.current === null) return;
      let canonical = canonicalMonthLiveRef.current;
      if (canonical !== null) {
        for (const event of queue) {
          if (event.kind === 'minute' && event.canonicalForming !== undefined) {
            // REST owns the confirmed prefix. A WS overlap must not replace its
            // provider/adjustment methodology; only new minutes can be committed.
            if (event.canonicalClosed !== undefined && event.canonicalClosed !== null &&
              event.canonicalClosed.time >= canonical.confirmedThrough) canonical = updateCanonicalMonthLive(canonical,event.canonicalClosed,true);
            canonical = updateCanonicalMonthLive(canonical,event.canonicalForming,false,event.canonicalAsOf);
          } else if (event.kind === 'quote') canonical = quoteCanonicalMonthLive(canonical,event.price,event.timeSec);
        }
        canonicalMonthLiveRef.current = canonical;
      }

      if (timeframe === '1D' || timeframe === '1W') {
        // Ruta calendario (Bloque A + B1): snapshots autoritativos por minuto
        // (US) y ticks calificados (AR) pasan por el reductor en orden.
        const initial = liveFrameStateRef.current;
        if (initial === null || calendar === undefined) return;
        let state = initial;
        for (const event of queue) {
          state =
            event.kind === 'minute'
              ? reduceMinuteSnapshot(state, event.snapshot, calendar).state
              : reduceQuoteTick(state, { price: event.price, timeSec: event.timeSec }, calendar).state;
        }
        liveFrameStateRef.current = state;
        if (timeframe === '1W') {
          // Pieza 50.8 B2: reemplazar primero la diaria y reagrupar SOLO la
          // semana activa (sin sumar volumen semanal acumulado).
          const dailySeries = upsertDailyBar(liveWeeklyDailyBarsRef.current, state.bar);
          liveWeeklyDailyBarsRef.current = dailySeries;
          const weekly = reconstructFormingWeeklyBar(
            dailySeries,
            market === 'AR' ? AR_MARKET_TIMEZONE : US_MARKET_TIMEZONE,
          );
          if (weekly !== null && weekly.timeSec >= currentForming.timeSec) {
            paintFormingBar(weekly, currentForming);
          }
          return;
        }
        if (state.bar.timeSec >= currentForming.timeSec) {
          paintFormingBar(state.bar, currentForming);
        }
        return;
      }

      let nextBar = currentForming;
      let minuteApplied = false;
      for (const event of queue) {
        if (event.kind === 'minute') {
          emaBaseBeforeFormingRef.current.maRuntime?.observeMinute(event.canonicalForming,event.canonicalClosed,event.canonicalAsOf);
          if (timeframe === '1m' && event.snapshot.timeSec >= nextBar.timeSec) {
            if(event.snapshot.timeSec>nextBar.timeSec&&emaBaseBeforeFormingRef.current.maRuntime!==undefined) {
              const previous=nextBar;
              const actual=event.canonicalClosed;
              if(actual!==undefined&&actual!==null&&actual.time===previous.timeSec)nextBar={...previous,close:actual.close,volume:actual.volume};
              paintFormingBar(nextBar,formingBarRef.current??currentForming);
            }
            nextBar = {
              timeSec: event.snapshot.timeSec,
              open: event.snapshot.open,
              high: event.snapshot.high,
              low: event.snapshot.low,
              close: event.snapshot.close,
              volume: event.snapshot.volume,
            };
            if(emaBaseBeforeFormingRef.current.maRuntime!==undefined)paintFormingBar(nextBar,formingBarRef.current??currentForming);
            minuteApplied = true;
          }
          continue;
        }
        if (timeframe === '1m' && minuteApplied) continue;
        const projected = projectLiveCandle(
          nextBar,
          { price: event.price, timeSec: event.timeSec, volumeDelta: event.volumeDelta },
          tfSec,
        );
        if (projected === null) continue;
        nextBar = projected;
      }
      if (nextBar.timeSec < currentForming.timeSec) return;
      paintFormingBar(nextBar, formingBarRef.current ?? currentForming);
    };

    const scheduleFlush = (): void => {
      if (tickRafIdRef.current !== null) return;
      tickRafIdRef.current = window.requestAnimationFrame(flushLiveTick);
    };

    const unsubQuote = subscribeAtomicQuoteValue(market, providerSymbol, (quote) => {
      if (!Number.isFinite(quote.price) || quote.price <= 0) return;
      const prevVol = lastLiveQuoteVolumeRef.current;
      const volumeDelta =
        quote.volume !== null && prevVol !== null ? Math.max(0, quote.volume - prevVol) : null;
      if (quote.volume !== null) lastLiveQuoteVolumeRef.current = quote.volume;
      const timeSec =
        quote.asOfUtcSec !== null && Number.isInteger(quote.asOfUtcSec)
          ? quote.asOfUtcSec
          : Math.floor(Date.now() / 1_000);
      pendingLiveEventsRef.current = [
        ...pendingLiveEventsRef.current,
        { kind: 'quote', price: quote.price, timeSec, volumeDelta },
      ];
      scheduleFlush();
    });

    const unsubBar = subscribeLiveBarUpdate(providerSymbol, (ev) => {
      // Identidad BYMA calificada: AR nunca consume el canal US por símbolo.
      if (market !== 'US') return;
      const fb = ev.formingBar;
      if (fb === null || !Number.isFinite(fb.close) || fb.close <= 0) return;
      if(timeframe==='1m'&&ev.lastClosedBar!=null) {
        const repaired=emaBaseBeforeFormingRef.current.maRuntime?.repairClosedRevision(ev.lastClosedBar);
        if(repaired!==undefined&&repaired!==null)for(let i=0;i<4;i+=1){const value=repaired[i],time=ev.lastClosedBar.time as UTCTimestamp;
          emaRefs.current[i]?.update(value!==undefined&&Number.isFinite(value)?{time,value}:{time},true);
        }
      }

      pendingLiveEventsRef.current = [
        ...pendingLiveEventsRef.current,
        {
          kind: 'minute',
          canonicalForming: fb,
          canonicalClosed: ev.lastClosedBar,
          canonicalAsOf: ev.time,
          snapshot: {
            timeSec: fb.time,
            open: fb.open,
            high: fb.high,
            low: fb.low,
            close: fb.close,
            volume: fb.volume,
          },
        },
      ];
      scheduleFlush();
    });

    return () => {
      unsubQuote();
      unsubBar();
      if (tickRafIdRef.current !== null) {
        window.cancelAnimationFrame(tickRafIdRef.current);
        tickRafIdRef.current = null;
      }
    };
  }, [bundle.barsAvailable, bundle.monthStartCanonicalAvwap, market, providerSymbol, timeframe]);

  // Proyección O(1) incremental en tiempo real sobre las curvas Cuantitativo Institucionales.
  useEffect(() => {
    if (!isQuantAvwapMode || market !== 'US' || !bundle.barsAvailable || quantAvwapCurves.length === 0) {
      return undefined;
    }
    const seed = bundle.bars[bundle.bars.length - 1];
    if (seed === undefined) return undefined;
    let activeBar = {
      timeSec: seed.time,
      open: seed.open,
      high: seed.high,
      low: seed.low,
      close: seed.close,
      volume: seed.volume,
    };
    let rafId: number | null = null;
    const schedulePaint = (): void => {
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        paintQuantAvwapLiveBar({
          slots: instCurveRefs.current,
          enabled: true,
          overlayVisible: overlays.avwap,
          bandsVisible: quantBandsVisible,
          focusedAnchorId: quantFocusedAnchorId,
          curves: quantAvwapCurves,
          curveEnabledMap: quantCurveEnabled,
          bar: activeBar,
        });
      });
    };
    const offBar = subscribeLiveBarUpdate(providerSymbol, (ev) => {
      const fb = ev.formingBar;
      if (fb === null || !Number.isFinite(fb.close) || fb.close <= 0) return;
      activeBar = {
        timeSec: timeframe === '1D' || timeframe === '1W' ? activeBar.timeSec : fb.time,
        open: fb.open,
        high: Math.max(activeBar.high, fb.high),
        low: Math.min(activeBar.low, fb.low),
        close: fb.close,
        volume: Math.max(activeBar.volume, fb.volume),
      };
      schedulePaint();
    });
    const offQuote = subscribeAtomicQuoteValue('US', providerSymbol, (q) => {
      if (!Number.isFinite(q.price) || q.price <= 0) return;
      activeBar = {
        ...activeBar,
        high: Math.max(activeBar.high, q.price),
        low: Math.min(activeBar.low, q.price),
        close: q.price,
      };
      schedulePaint();
    });
    return () => {
      offBar();
      offQuote();
      if (rafId !== null) window.cancelAnimationFrame(rafId);
    };
  }, [
    bundle.bars,
    bundle.barsAvailable,
    isQuantAvwapMode,
    market,
    overlays.avwap,
    providerSymbol,
    quantAvwapCurves,
    quantBandsVisible,
    quantCurveEnabled,
    quantFocusedAnchorId,
    timeframe,
  ]);


  return (
    <div className="relative h-full min-h-0 w-full">
      <div ref={containerRef} className="h-full w-full" />
      <span ref={proximityBadgeRef} hidden className="absolute right-3 top-7 z-20 text-[11px] text-[#E5B567]">ATR n/d</span>
      <span ref={canonicalCoverageRef} hidden className="pointer-events-none absolute right-3 top-2 z-20 text-[11px] text-[#E5B567]">AVWAP parcial</span>
      {!bundle.barsAvailable && (
        <div role="status" className="qot-chart-empty absolute inset-0 z-10 grid place-items-center px-6 text-center">
          <p className="max-w-sm text-[13px] font-semibold">{bundle.intradayUnavailableReason ?? 'Sin velas disponibles.'}</p>
        </div>
      )}
    </div>
  );
});

const StockDetailHeaderBookCards: React.FC<{
  readonly isArMarket: boolean;
  readonly cleanTicker: string;
  readonly stockDetailOrderBook: OrderBook5LevelsDto | null;
  readonly stockDetailBid: number | null;
  readonly stockDetailAsk: number | null;
  readonly nbboBid: number | null;
  readonly nbboAsk: number | null;
  readonly nbboBidSize: number | null;
  readonly nbboAskSize: number | null;
  readonly nbboSpreadPct: number | null;
  readonly spot: number | null;
  readonly dayHigh: number | null;
  readonly dayLow: number | null;
  readonly prevClose: number | null;
}> = memo(({
  isArMarket,
  cleanTicker,
  stockDetailOrderBook,
  stockDetailBid,
  stockDetailAsk,
  nbboBid,
  nbboAsk,
  nbboBidSize,
  nbboAskSize,
  nbboSpreadPct,
  spot,
  dayHigh,
  dayLow,
  prevClose,
}) => {
  const liveOrderBook = useAtomicOrderBook(isArMarket ? cleanTicker : null, 100);
  const mergedArOrderBook = useMemo(() => {
    if (!isArMarket) return null;
    return mergeArLiveOrderBookDto(
      stockDetailOrderBook,
      liveOrderBook,
      cleanTicker,
      spot,
      dayHigh,
      dayLow,
      prevClose,
    );
  }, [cleanTicker, dayHigh, dayLow, isArMarket, liveOrderBook, prevClose, spot, stockDetailOrderBook]);

  const headerBook = useMemo(() => {
    if (!isArMarket || mergedArOrderBook === null) return null;
    return normalizeStockDetailOrderBook(mergedArOrderBook.bids, mergedArOrderBook.asks, 5);
  }, [isArMarket, mergedArOrderBook]);

  const headerQuotes = useMemo(() => {
    return normalizeStockDetailHeaderQuotes({
      quoteBid: isArMarket ? stockDetailBid : nbboBid,
      quoteBidSize: isArMarket ? null : nbboBidSize,
      quoteAsk: isArMarket ? stockDetailAsk : nbboAsk,
      quoteAskSize: isArMarket ? null : nbboAskSize,
      book: isArMarket ? headerBook : null,
    });
  }, [headerBook, isArMarket, nbboAsk, nbboAskSize, nbboBid, nbboBidSize, stockDetailAsk, stockDetailBid]);

  return (
    <>
      <ContextCard
        label={isArMarket ? 'L2 / L1 BYMA' : 'NBBO'}
        value={`BID ${formatHeaderSideQuote(
          headerQuotes.bid,
          headerQuotes.bidSize,
          (n) => fmtNum(n, 2),
          (n) => fmtNum(n, 0),
        )} · ASK ${formatHeaderSideQuote(
          headerQuotes.ask,
          headerQuotes.askSize,
          (n) => fmtNum(n, 2),
          (n) => fmtNum(n, 0),
        )}`}
        hint={
          isArMarket
            ? mergedArOrderBook?.source ?? stockDetailOrderBook?.source ?? '—'
            : headerQuotes.bidSize !== null || headerQuotes.askSize !== null
              ? `x${headerQuotes.bidSize !== null ? fmtNum(headerQuotes.bidSize, 0) : '—'} / x${headerQuotes.askSize !== null ? fmtNum(headerQuotes.askSize, 0) : '—'}`
              : 'NBBO'
        }
      />
      <ContextCard
        label="Spread"
        value={
          Number.isFinite(headerQuotes.spreadPct)
            ? `${fmtPct(headerQuotes.spreadPct, 3)}${
                Number.isFinite(headerQuotes.spreadAbs)
                  ? ` (${isArMarket ? '$' : 'US$'} ${fmtNum(headerQuotes.spreadAbs, 2)})`
                  : ''
              }`
            : nbboSpreadPct !== null
              ? fmtPct(nbboSpreadPct, 3)
              : '—'
        }
        hint={isArMarket ? stockDetailOrderBook?.settlement ?? '—' : 'NBBO'}
      />
    </>
  );
});

const StockDetailExecutionSection: React.FC<{
  readonly isArMarket: boolean;
  readonly cleanTicker: string;
  readonly baseDeck: StockExecutionDeckData;
  readonly stockDetailOrderBook: OrderBook5LevelsDto | null;
  readonly spot: number | null;
  readonly dayHigh: number | null;
  readonly dayLow: number | null;
  readonly prevClose: number | null;
  readonly keyLevels: ChartKeyLevels;
  readonly onHighlightLevel: (id: Exclude<HighlightLevelId, null>) => void;
  readonly onOpenOrderTicket: (preset: {
    ticker: string;
    side: 'Compra' | 'Venta';
    price: number;
    qty: number;
    instrumentLabel: string;
  }) => void;
  readonly onGoToOptions: (() => void) | undefined;
  readonly stacked?: boolean;
}> = memo(({
  isArMarket,
  cleanTicker,
  baseDeck,
  stockDetailOrderBook,
  spot,
  dayHigh,
  dayLow,
  prevClose,
  keyLevels,
  onHighlightLevel,
  onOpenOrderTicket,
  onGoToOptions,
  stacked = false,
}) => {
  const liveOrderBook = useAtomicOrderBook(isArMarket ? cleanTicker : null, 100);
  const deck = useMemo<StockExecutionDeckData>(() => {
    if (!isArMarket) return baseDeck;
    const mergedArOrderBook = mergeArLiveOrderBookDto(
      stockDetailOrderBook,
      liveOrderBook,
      cleanTicker,
      spot,
      dayHigh,
      dayLow,
      prevClose,
    );
    return {
      ...baseDeck,
      orderBook24h: mergedArOrderBook,
    };
  }, [baseDeck, cleanTicker, dayHigh, dayLow, isArMarket, liveOrderBook, prevClose, spot, stockDetailOrderBook]);

  return (
    <ExecutionBottomDeck
      deck={deck}
      keyLevels={keyLevels}
      onHighlightLevel={onHighlightLevel}
      onOpenOrderTicket={onOpenOrderTicket}
      onGoToOptions={onGoToOptions}
      stacked={stacked}
    />
  );
});

export function AlpacaStockTicketBridge({ ticker, optionKey, spot = null, v22Snapshot = null, contextSnapshot }: {
  readonly ticker: string;
  readonly optionKey?: string;
  readonly spot?: number | null;
  readonly v22Snapshot?: V22PromotedBundleDto | null;
  readonly contextSnapshot: () => ExecutionContextSnapshot;
}) {
  const positions = useAlpacaExec(s => s.positions);
  const riskAlerts = useAlpacaExec(s => s.riskAlerts);
  const { expiries } = useLiveOptionsSlice(optionKey ?? null);
  const combos = positions?.combos.filter(combo => combo.underlying === ticker);
  const activeAlerts = (riskAlerts ?? []).filter(a => a.underlying === ticker || (combos ?? []).some(c => c.strategyId === a.strategyId));
  const v22 = v22Snapshot;
  const h2Var = v22 && v22.h2.staleness_flag === false ? v22.h2.value : null;
  const h5Var = v22 && v22.h5.staleness_flag === false ? v22.h5.value : null;
  const sigmaRef = h5Var !== null && h5Var > 0 ? Math.sqrt(5 * h5Var) : h2Var !== null && h2Var > 0 ? Math.sqrt(2 * h2Var) : null;
  const coneSuggestion = useMemo(() => {
    const orderedExpiries = sortExpiriesForV22Cone(expiries, v22);
    for (const exp of orderedExpiries) {
      const suggestion = suggestStrikesOutsideV22Cone({ v22, expiry: exp, spot });
      if (suggestion !== null) return { suggestion, expiry: exp };
    }
    return null;
  }, [expiries, v22, spot]);

  return <section className="grid gap-2 rounded border border-[var(--border-subtle)] p-2.5 text-[12px]">
    <h3 className="font-semibold">Ejecución Opciones Multi-Leg (v2-2 + Sim/IBKR)</h3>
    {activeAlerts.length > 0 && (
      <div className="flex flex-wrap gap-1">
        {activeAlerts.map(alert => (
          <span
            key={alert.alertId}
            className={`rounded border px-1.5 py-0.5 text-[10px] font-mono-num font-semibold ${
              alert.severity === 'CRITICAL'
                ? 'border-rose-500/60 bg-rose-950/35 text-rose-300'
                : 'border-amber-500/60 bg-amber-950/35 text-amber-300'
            }`}
          >
            {alert.kind === 'PIN_RISK_CRITICAL' ? 'Pin Risk' : alert.kind.startsWith('EARLY_ASSIGNMENT') ? 'Ex-Div T-1' : alert.kind} · {alert.message}
          </span>
        ))}
      </div>
    )}
    {combos === undefined ? <span>Combos activos · —</span> : combos.length === 0 ? <span>Sin combos activos de {ticker}.</span>
      : combos.map(combo => {
          const shortDistances = combo.legs
            .filter(l => l.side === 'sell')
            .flatMap(l => {
              const p = parseOccSymbol(l.symbol);
              if (!p) return [];
              const d = computeV22StrikeSigmaDistance(Number(p.strikeMicros) / 1_000_000, spot, sigmaRef);
              return d === null ? [] : [d];
            });
          const minSigmaDist = shortDistances.length > 0 ? Math.min(...shortDistances) : null;
          return (
            <div key={combo.strategyId} className="font-mono-num flex flex-wrap items-center justify-between gap-2">
              <span>{combo.openQty} × {combo.label ?? combo.strategyType} · {formatExecValue(combo.unrealizedPnlNatural)}</span>
              <span className="text-[10.5px] text-[#C4B5FD]">
                Dist. cono: {minSigmaDist !== null ? `${minSigmaDist.toFixed(2)}σ v2-2` : '—'}
              </span>
            </div>
          );
        })}
    <div className="flex flex-wrap items-center gap-2">
      <button type="button" className="rounded border border-sky-400/50 px-2 py-1 font-semibold text-sky-300 disabled:opacity-45 cursor-pointer" onClick={() => {
        openAlpacaTicket({ underlying: ticker, contextSnapshot: contextSnapshot() });
      }}>Abrir Ticket Multi-Leg Flotante</button>
      <button
        type="button"
        disabled={coneSuggestion === null}
        title={
          coneSuggestion
            ? `Iron Condor fuera del cono [p05=${coneSuggestion.suggestion.p05Level.toFixed(2)}, p95=${coneSuggestion.suggestion.p95Level.toFixed(2)}]: P ${coneSuggestion.suggestion.longPutStrike}/${coneSuggestion.suggestion.shortPutStrike} · C ${coneSuggestion.suggestion.shortCallStrike}/${coneSuggestion.suggestion.longCallStrike}`
            : 'Requiere pronóstico v2-2 válido y cadena de opciones con puntas válidas'
        }
        className="rounded border border-[#8B7CF6]/55 bg-[#8B7CF6]/15 px-2 py-1 font-semibold text-[#C4B5FD] disabled:opacity-45 cursor-pointer"
        onClick={() => {
          if (!coneSuggestion) return;
          const { suggestion, expiry } = coneSuggestion;
          const bridge = createBridgeLegs(ticker, [
            { expiration: suggestion.expiration, strike: suggestion.longPutStrike, optionType: 'P', side: 'buy', qty: 1 },
            { expiration: suggestion.expiration, strike: suggestion.shortPutStrike, optionType: 'P', side: 'sell', qty: 1 },
            { expiration: suggestion.expiration, strike: suggestion.shortCallStrike, optionType: 'C', side: 'sell', qty: 1 },
            { expiration: suggestion.expiration, strike: suggestion.longCallStrike, optionType: 'C', side: 'buy', qty: 1 },
          ]);
          const rShortPut = expiry.rows.find(r => r.strike === suggestion.shortPutStrike);
          const rLongPut = expiry.rows.find(r => r.strike === suggestion.longPutStrike);
          const rShortCall = expiry.rows.find(r => r.strike === suggestion.shortCallStrike);
          const rLongCall = expiry.rows.find(r => r.strike === suggestion.longCallStrike);
          const estCredit =
            rShortPut && rLongPut && rShortCall && rLongCall
              ? Math.max(0, (rShortPut.putBid - rLongPut.putAsk) + (rShortCall.callBid - rLongCall.callAsk))
              : 0;
          const ocoPreset = suggestOcoDraftPreset('CREDIT', estCredit > 0 ? estCredit : null);
          openAlpacaTicket({
            underlying: ticker,
            strategyType: 'IRON_CONDOR',
            ...(bridge ?? { expiration: suggestion.expiration }),
            priceType: 'CREDIT',
            ...(estCredit > 0 ? { limitPriceAbs: estCredit.toFixed(2) } : {}),
            ...(ocoPreset ? { ocoPreset } : {}),
            contextSnapshot: contextSnapshot(),
          });
        }}
      >
        Sugerir Strikes fuera del Cono v2-2 [p05, p95]
      </button>
    </div>
  </section>;
}
