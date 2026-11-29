/**
 * Tipos puros para microestructura de apertura, perfil de volumen overnight,
 * taxonomía de subasta e Initial Balance (`04:00 – 10:30 ET`, Pieza 9).
 *
 * Convenciones estrictas (AGENTS.md / SPEC.md):
 *  - Todos los timestamps (`time`, `asOfUtcSec`) están expresados en **segundos UTC enteros**.
 *  - Los valores numéricos no calculables se representan explícitamente con `Number.NaN`
 *    (prohibidos los respaldos numéricos silenciosos).
 */

import type { Bar } from '../types.js';

/** Barra estándar del proyecto con delta de flujo opcional si fue provisto en origen. */
export interface MicrostructureBar extends Bar {
  /** Delta neto de volumen (`buyVolume - sellVolume`) opcional; si falta se estima vía CLV. */
  readonly delta?: number;
}

export type BalanceType = 'IN_BALANCE' | 'OUT_OF_BALANCE' | 'INSUFFICIENT_DATA';

export type InventoryRiskType =
  | 'LONG_LIQUIDATION_RISK'
  | 'SHORT_COVERING_RISK'
  | 'NEUTRAL';

export type OpeningType =
  | 'PENDING_OPEN'
  | 'OPEN_DRIVE'
  | 'OPEN_TEST_DRIVE'
  | 'OPEN_REJECTION_REVERSE'
  | 'OPEN_AUCTION';

export type OpeningDirection = 'BULLISH' | 'BEARISH' | 'NEUTRAL';

export type InitialBalanceClassification =
  | 'PENDING_IB'
  | 'NARROW_IB_EXPANSION_ALERT'
  | 'NORMAL_IB'
  | 'WIDE_IB_CONSOLIDATION_BIAS'
  | 'INSUFFICIENT_DATA';

export interface OvernightVolumeBin {
  /** Precio discreto centro del bin (`k * tickSize`). */
  readonly price: number;
  readonly volume: number;
}

export interface OvernightVolumeProfileOptions {
  /** Tamaño discreto del bin de precio (`> 0`, ej. `0.01` o `0.05`). */
  readonly tickSize: number;
  /** Fracción objetivo de volumen para Value Area en `(0, 1]` (por defecto `0.70`). */
  readonly valueAreaPct?: number;
}

export interface OvernightVolumeProfileResult {
  readonly pmh: number;
  readonly pml: number;
  readonly onPoc: number;
  readonly onVah: number;
  readonly onVal: number;
  readonly preMarketVwap: number;
  readonly totalVolume: number;
  readonly valueAreaVolume: number;
  readonly valueAreaCoverage: number;
  readonly bins: readonly OvernightVolumeBin[];
}

export interface Macro0830SpikeOptions {
  /** Múltiplo mínimo de rango vs mediana previa a 08:30 ET (por defecto `3.0`). */
  readonly rangeMultiplier?: number;
  /** Múltiplo mínimo de volumen vs mediana previa a 08:30 ET (por defecto `5.0`). */
  readonly volumeMultiplier?: number;
}

export interface Macro0830SpikeResult {
  readonly detected: boolean;
  readonly high: number;
  readonly low: number;
  readonly medianPreMarketRange: number;
  readonly medianPreMarketVolume: number;
}

export interface OpeningAuctionOptions {
  /** Instante de evaluación sin look-ahead en segundos UTC enteros (`barClose <= asOfUtcSec`). */
  readonly asOfUtcSec: number;
  /** Duración de cada barra en segundos enteros que dividen `1800` (`60, 120, 180, 300, 600, 900, 1800`). */
  readonly barSeconds: number;
  /** Fecha de sesión ET explícita (`YYYY-MM-DD`); por defecto se toma la fecha ET de `asOfUtcSec`. */
  readonly sessionDate?: string;
  /** Cierre RTH de la sesión anterior (`C_{t-1}`). */
  readonly prevRthClose?: number;
  /** Máximo RTH de la sesión anterior (`H_{t-1}`). */
  readonly prevRthHigh?: number;
  /** Mínimo RTH de la sesión anterior (`L_{t-1}`). */
  readonly prevRthLow?: number;
  /** ATR diario de 14 periodos (`> 0`). */
  readonly atr14d?: number;
  /** Volumen histórico esperado de RTH para `[09:30 ET, asOfUtcSec]` (`> 0`). */
  readonly expectedWindowVolume?: number;
  /** Tamaño de bin para perfil overnight (por defecto `0.05`). */
  readonly tickSize?: number;
  /** Porcentaje de área de valor overnight en `(0, 1]` (por defecto `0.70`). */
  readonly valueAreaPct?: number;
  /** Múltiplo de rango para nodo macro `08:30 ET` (por defecto `3.0`). */
  readonly macroRangeMultiplier?: number;
  /** Múltiplo de volumen para nodo macro `08:30 ET` (por defecto `5.0`). */
  readonly macroVolumeMultiplier?: number;
  /** Umbral de inventario desequilibrado sobre `prevRthClose` (por defecto `0.85`). */
  readonly inventoryImbalanceThreshold?: number;
  /** Tolerancia de retroceso contra `open0930` en múltiplos de ATR para `OPEN_DRIVE` (por defecto `0.05`). */
  readonly openCrossToleranceAtr?: number;
  /** RVOL mínimo exigido para `OPEN_DRIVE` (por defecto `2.5`). */
  readonly openDriveMinRvol?: number;
  /** Proximidad máxima a frontera clave para `OPEN_TEST_DRIVE` en múltiplos de ATR (por defecto `0.25`). */
  readonly boundaryProximityAtr?: number;
  /** Ventana inicial desde `09:30 ET` en minutos para detectar sweep de `OPEN_TEST_DRIVE` (por defecto `15`). */
  readonly testDriveSweepWindowMinutes?: number;
  /** Tolerancia de toque a `pmh`/`pml` para `OPEN_REJECTION_REVERSE` en múltiplos de ATR (por defecto `0.08`). */
  readonly rejectionTouchAtr?: number;
  /** Cruces mínimos sobre `open0930` característicos de `OPEN_AUCTION` (por defecto `2`). */
  readonly openAuctionMinCrosses?: number;
}

export interface OpeningAuctionResult {
  readonly sessionDate: string;
  readonly asOfUtcSec: number;
  readonly preMarketBarCount: number;
  readonly rthBarCount: number;
  readonly excludedFutureBarCount: number;

  // Los 4 niveles pre-9:30 ET + referencias
  readonly pmh: number;
  readonly pml: number;
  readonly onPoc: number;
  readonly onVah: number;
  readonly onVal: number;
  readonly preMarketVwap: number;
  readonly overnightVolumeProfile: OvernightVolumeProfileResult;
  readonly referencePrice: number;
  readonly open0930: number;
  readonly currentClose: number;
  readonly sessionVwap: number;
  readonly trueGap: number;
  readonly trueGapAtr: number;

  // Nodo macro-noticias 08:30 ET
  readonly macro0830Detected: boolean;
  readonly macro0830High: number;
  readonly macro0830Low: number;
  readonly medianPreMarketRange: number;
  readonly medianPreMarketVolume: number;

  // Posicionamiento e inventario overnight
  readonly balanceType: BalanceType;
  readonly rthCumVolume: number;
  readonly openingRvol: number;
  readonly lowImmediateReversalProb: boolean;
  readonly pctVolumeAbovePrevClose: number;
  readonly pctVolumeBelowPrevClose: number;
  readonly cumulativeRthDelta: number;
  readonly inventoryRisk: InventoryRiskType;
  readonly statisticalTargets: readonly number[];

  // Taxonomía de apertura (09:30 - 10:30 ET)
  readonly openingType: OpeningType;
  readonly openingDirection: OpeningDirection;
  readonly openCrossCount: number;
  readonly vwapCrossCount: number;

  // Initial Balance (09:30 - 10:30 ET)
  readonly ibh: number;
  readonly ibl: number;
  readonly ibWidth: number;
  readonly ibWidthAtr: number;
  readonly ibClassification: InitialBalanceClassification;
}

// ============================================================================
// Pieza F2-1: Contratos de Salud de Feed (7 Estados), Gating y Microestructura
// ============================================================================

export type UniverseId =
  | 'US_FULL'
  | 'ADR_DUAL'
  | 'BYMA_LITE'
  | 'BYMA_OPTIONS'
  | 'GGAL_SPECIALIST';

export type ProviderId =
  | 'TRADIER_WS'
  | 'PRIMARY_XOMS_WS'
  | 'DATA912_REST'
  | 'IAMC_EOD';

export type FeedState =
  | 'CONNECTING'
  | 'WARMUP'
  | 'HEALTHY'
  | 'DEGRADED'
  | 'STALE'
  | 'DISCONNECTED'
  | 'RECOVERING';

export type MetricStatus =
  | 'VALID'
  | 'DEGRADED'
  | 'ABSTAIN'
  | 'INVALID'
  | 'DISABLED_UNSUPPORTED';

export type ReasonCode =
  | 'OK'
  | 'FEED_NOT_HEALTHY'
  | 'WARMUP_INCOMPLETE'
  | 'LOCKED_OR_CROSSED_BOOK'
  | 'STALE_TTL_EXCEEDED'
  | 'SEQUENCE_GAP_OR_OUT_OF_ORDER'
  | 'POLLING_OR_DELAYED_SOURCE'
  | 'INSUFFICIENT_DEPTH_COVERAGE'
  | 'HIGH_UNCLASSIFIED_VOLUME_SHARE'
  | 'UNVERIFIED_SIZE_UNITS'
  | 'US_OR_BYMA_NON_OVERLAP'
  | 'INSUFFICIENT_CCL_BASKET_COVERAGE'
  | 'ILLIQUID_LOT_GATE_BLOCKED'
  | 'NO_INTRADAY_HISTORY'
  | 'INSUFFICIENT_EFFECTIVE_SAMPLE'
  | 'MIXED_EXECUTION_MODES'
  | 'EX_ANTE_ZONE_CAUSALITY_VIOLATED'
  | 'CONTROL_NOT_BEATEN'
  | 'MDE_NOT_EXCEEDED';

export type SizeUnit =
  | 'SHARES'
  | 'ROUND_LOTS_100'
  | 'OPTION_CONTRACTS_100'
  | 'NOTIONAL_ARS'
  | 'UNVERIFIED';

export type SessionPhase =
  | 'PRE_OPEN_AUCTION'
  | 'CONTINUOUS'
  | 'CLOSE_AUCTION'
  | 'POST_CLOSE_FIXED'
  | 'CLOSED';

export type MicrostructureRegimeTag =
  | 'PRODUCTION'
  | 'CONTEXT_ONLY'
  | 'EXPERIMENT_ONLY';

export type MicrostructureGovernanceLevel =
  | 'LEVEL_1_PRE_TRADE_CONTROL'
  | 'LEVEL_3_EXPERIMENTAL';

export type ExperimentalMicrostructureMetricId =
  | 'us_l1_ofi_tradier'
  | 'us_l1_wmid'
  | 'us_l1_leeready_cvd'
  | 'byma_l2_multilevel_ofi_xoms'
  | 'byma_l2_wobi_dist';

export type PreTradeControlMetricId =
  | 'feed_health_state'
  | 'bbo_spread_state'
  | 'byma_l2_walk_the_book_cost';

export type MicrostructureMetricId =
  | ExperimentalMicrostructureMetricId
  | PreTradeControlMetricId;

export type InstrumentKind = 'EQUITY' | 'OPTION';

export type OrderSide = 'BUY' | 'SELL';

export type MarketDataEventType = 'QUOTE' | 'BOOK_SNAPSHOT' | 'TRADE' | 'HEARTBEAT';

export interface PriceLevel {
  readonly price: number;
  readonly size: number;
}

export interface L1Quote {
  readonly bidPrice: number;
  readonly bidSize: number;
  readonly askPrice: number;
  readonly askSize: number;
}

export interface PrevBookSnapshot {
  readonly l1: L1Quote;
  readonly bids: readonly PriceLevel[];
  readonly asks: readonly PriceLevel[];
  readonly eventTimeUtcMs: number;
  readonly receiveTimeUtcMs: number;
}

export interface CvdState {
  readonly vBuy: number;
  readonly vSell: number;
  readonly vUnclass: number;
  readonly totalVolume: number;
  readonly cvd: number;
  readonly unclassifiedShare: number;
  readonly prevTradePrice: number;
  readonly lastSign: -1 | 0 | 1;
}

export interface MarketDataEventEnvelope {
  readonly providerId: ProviderId;
  readonly universeId: UniverseId;
  readonly symbol: string;
  readonly eventType: MarketDataEventType;
  readonly eventTimeUtcMs: number;
  readonly receiveTimeUtcMs: number;
  readonly sessionPhase: SessionPhase;
  readonly providerSeq?: number;
  readonly isDelayedOrCached?: boolean;
  readonly sizeUnit?: SizeUnit;
  readonly bestBid?: number;
  readonly bestAsk?: number;
  readonly bestBidSize?: number;
  readonly bestAskSize?: number;
  readonly bids?: readonly PriceLevel[];
  readonly asks?: readonly PriceLevel[];
  readonly tradePrice?: number;
  readonly tradeSize?: number;
  readonly isCancelOrCorrection?: boolean;
  readonly tickSize?: number;
}

export interface MicrostructureMetricValidity {
  readonly metricId: MicrostructureMetricId;
  readonly status: MetricStatus;
  readonly reasonCodes: readonly ReasonCode[];
  readonly regimeTag: MicrostructureRegimeTag;
  readonly governanceLevel: MicrostructureGovernanceLevel;
  readonly executionAuthorized: boolean;
  readonly isPreTradeControl: boolean;
  readonly providerId: ProviderId;
  readonly feedState: FeedState;
  readonly sizeUnit: SizeUnit;
  readonly depthCoverage: number;
  readonly evaluatedAtUtcMs: number;
}

export interface FeedTransitionState {
  readonly key: string;
  readonly providerId: ProviderId;
  readonly universeId: UniverseId;
  readonly symbol: string;
  readonly instrumentKind: InstrumentKind;
  readonly defaultTickSize: number;
  readonly state: FeedState;
  readonly previousState: FeedState | null;
  readonly reasonCodes: readonly ReasonCode[];
  readonly accumulatorsReset: boolean;
  readonly lastTransitionUtcMs: number;
  readonly warmupStartedUtcMs: number;
  readonly validUpdateCount: number;
  readonly lastEventTimeUtcMs: number;
  readonly lastReceiveTimeUtcMs: number;
  readonly lastValidUpdateReceiveUtcMs: number;
  readonly lastObservedLagMs: number;
  readonly lastProviderSeq: number;
  readonly lockedOrCrossedSinceUtcMs: number;
  readonly depthCoverage: number;
  readonly sizeUnit: SizeUnit;
  readonly sessionPhase: SessionPhase;
  readonly isDelayedOrCached: boolean;
  readonly rejectedCrossProviderCount: number;
  readonly prevBook: PrevBookSnapshot | null;
  readonly lastOfiStep: number;
  readonly cumOfi: number;
  readonly lastMlofi: number;
  readonly cvdState: CvdState;
}

export interface BboSpreadStateResult {
  readonly bidPrice: number;
  readonly askPrice: number;
  readonly bidSize: number;
  readonly askSize: number;
  readonly midPrice: number;
  readonly spread: number;
  readonly spreadBps: number;
  readonly isLockedOrCrossed: boolean;
}

export interface WalkTheBookCostResult {
  readonly executedQty: number;
  readonly coverage: number;
  readonly executableFull: boolean;
  readonly vwapPrice: number;
  readonly arrivalMidPrice: number;
  readonly notionalValue: number;
  readonly visibleSlippageBps: number;
  readonly totalCostBps: number;
  readonly level1ConcentrationRatio: number;
  readonly isPartialLowerBound: boolean;
  readonly highLevel1ConcentrationAlert: boolean;
}

export interface ScalarMicrostructureMetricDto {
  readonly value: number | null;
  readonly status: MetricStatus;
  readonly reasonCodes: readonly ReasonCode[];
  readonly regimeTag: MicrostructureRegimeTag;
  readonly governanceLevel: MicrostructureGovernanceLevel;
  readonly executionAuthorized: boolean;
  readonly isPreTradeControl: boolean;
  readonly validity: MicrostructureMetricValidity;
}

export interface CvdMetricDto {
  readonly vBuy: number | null;
  readonly vSell: number | null;
  readonly vUnclass: number | null;
  readonly totalVolume: number | null;
  readonly cvd: number | null;
  readonly unclassifiedShare: number | null;
  readonly status: MetricStatus;
  readonly reasonCodes: readonly ReasonCode[];
  readonly regimeTag: MicrostructureRegimeTag;
  readonly governanceLevel: MicrostructureGovernanceLevel;
  readonly executionAuthorized: boolean;
  readonly isPreTradeControl: boolean;
  readonly validity: MicrostructureMetricValidity;
}

export interface WalkTheBookCostDto {
  readonly executedQty: number | null;
  readonly coverage: number | null;
  readonly executableFull: boolean;
  readonly vwapPrice: number | null;
  readonly arrivalMidPrice: number | null;
  readonly notionalValue: number | null;
  readonly visibleSlippageBps: number | null;
  readonly totalCostBps: number | null;
  readonly level1ConcentrationRatio: number | null;
  readonly isPartialLowerBound: boolean;
  readonly highLevel1ConcentrationAlert: boolean;
  readonly status: MetricStatus;
  readonly reasonCodes: readonly ReasonCode[];
  readonly regimeTag: MicrostructureRegimeTag;
  readonly governanceLevel: MicrostructureGovernanceLevel;
  readonly executionAuthorized: boolean;
  readonly isPreTradeControl: boolean;
  readonly validity: MicrostructureMetricValidity;
}

export interface BboSpreadStateDto {
  readonly bidPrice: number | null;
  readonly askPrice: number | null;
  readonly bidSize: number | null;
  readonly askSize: number | null;
  readonly midPrice: number | null;
  readonly spread: number | null;
  readonly spreadBps: number | null;
  readonly isLockedOrCrossed: boolean;
  readonly status: MetricStatus;
  readonly reasonCodes: readonly ReasonCode[];
  readonly regimeTag: MicrostructureRegimeTag;
  readonly governanceLevel: MicrostructureGovernanceLevel;
  readonly executionAuthorized: boolean;
  readonly isPreTradeControl: boolean;
  readonly validity: MicrostructureMetricValidity;
}

/**
 * Frontera única de serialización `NaN` / `±Infinity` -> `null`.
 * Preserva todos los valores finitos (incluyendo `0`, normalizando `-0` a `0`).
 */
export function toDtoNullable(x: number): number | null {
  if (!Number.isFinite(x)) {
    return null;
  }
  return Object.is(x, -0) ? 0 : x;
}

// ============================================================================
// Pieza F2-3: Event-Triggered Logger, Contrafactuales y Secuencias Anytime-Valid
// (Shadow Mode DR-8 — Gobernanza estricta EXPERIMENT_ONLY / executionAuthorized: false)
// ============================================================================

export type TriggerClass =
  | 'ZONE_TOUCH_CONFIRMED'
  | 'ZONE_TOUCH_UNCONFIRMED'
  | 'OUT_OF_ZONE_CONTROL'
  | 'REGIME_STRATIFIED_SAMPLE'
  | 'FEED_ANOMALY_EVENT';

export type ExecutionPolicy =
  | 'BASELINE_TOUCH'
  | 'TIME_MATCHED_CONTROL'
  | 'MICRO_CONFIRMED'
  | 'ABSTENTION';

export type ExecutionMode = 'PAPER_SIMULATED' | 'LIVE_BROKER_FILL';

export type MarkoutHorizon = '1m' | '5m' | '30m' | 'EOD' | '2d';

export type IntendedSide = 1 | -1 | 0;

export interface MicrostructureExperimentEvent {
  readonly eventId: string;
  readonly parentEpisodeId: string;
  readonly touchOrdinal: number;
  readonly universe: UniverseId;
  readonly symbol: string;
  readonly providerId: ProviderId;
  readonly triggerClass: TriggerClass;
  readonly intendedSide: IntendedSide;
  readonly zoneId: string | null;
  readonly zoneCreatedAtUtcMs: number | null;
  readonly triggerUtcMs: number;
  readonly preWindowSec: 120;
  readonly postWindowSec: 300;
  readonly feedStateAtTrigger: FeedState;
  readonly refMidPrice: number | null;
  readonly refSpreadBps: number | null;
  readonly unclassifiedVolumeShare: number | null;
  readonly metricsSnapshot: Readonly<Record<string, number | null>>;
  readonly validityFlags: readonly MicrostructureMetricValidity[];
  readonly regimeTag: 'EXPERIMENT_ONLY';
  readonly executionAuthorized: false;
}

export interface ExecutionMarkout {
  readonly eventId: string;
  readonly policy: ExecutionPolicy;
  readonly executionMode: ExecutionMode;
  readonly executed: boolean;
  readonly decisionUtcMs: number;
  readonly fillUtcMs: number | null;
  readonly waitTimeMs: number | null;
  readonly arrivalMidPrice: number | null;
  readonly fillPrice: number | null;
  readonly feeBps: number;
  readonly markoutInfoBps: Readonly<Record<MarkoutHorizon, number | null>>;
  readonly markoutExecBps: Readonly<Record<MarkoutHorizon, number | null>>;
  readonly implementationShortfallTotalBps: number | null;
  readonly regimeTag: 'EXPERIMENT_ONLY';
  readonly executionAuthorized: false;
}

export interface AnytimeValidEvaluation {
  readonly nEff: number;
  readonly meanDeltaIsBps: number;
  readonly sigmaBps: number;
  readonly alpha: number;
  readonly nTarget: number;
  readonly radiusBps: number;
  readonly ciLowerBps: number;
  readonly ciUpperBps: number;
  readonly mdeTargetBps: number;
  readonly statisticallySupported: boolean;
  readonly status: MetricStatus;
  readonly reasonCodes: readonly ReasonCode[];
  readonly regimeTag: 'EXPERIMENT_ONLY';
  readonly executionAuthorized: false;
}

export interface AnytimeValidEvaluationDto {
  readonly nEff: number;
  readonly meanDeltaIsBps: number | null;
  readonly sigmaBps: number | null;
  readonly alpha: number | null;
  readonly nTarget: number | null;
  readonly radiusBps: number | null;
  readonly ciLowerBps: number | null;
  readonly ciUpperBps: number | null;
  readonly mdeTargetBps: number | null;
  readonly statisticallySupported: boolean;
  readonly status: MetricStatus;
  readonly reasonCodes: readonly ReasonCode[];
  readonly regimeTag: 'EXPERIMENT_ONLY';
  readonly executionAuthorized: false;
}
