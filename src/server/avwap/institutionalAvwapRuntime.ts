import {
  DEFAULT_AVWAP_CONTEXT_POLICY,
  DEFAULT_IASS_CONFIG,
  DEFAULT_MULTI_TIMEFRAME_AVWAP_CONFIG,
  applySpecialDividendO1,
  applySplitO1,
  commitClosedMinuteO1,
  computeCausalAtrAndRvol,
  computeCohortSurvivalSeries,
  computeConfluenceContext,
  computeHybridBands,
  computeIass,
  createLiveBarAccumulator,
  detectCausalClimaxAndGaps,
  detectCausalSwings,
  fromWelfordState,
  getAvwapFamilyPolicyRule,
  hasAdjustmentRevisionChanged,
  ingestLiveTickO1,
  projectAnchorLiveO1,
  resolveInstitutionalBarPrice,
  runLifecycleFsm,
  type AnchorSeriesInput,
  type AvwapAnchorFamily,
  type AvwapAlignedLevel,
  type AvwapDegradationFlag,
  type AvwapEmpiricalGateStatus,
  type AvwapEmpiricalRole,
  type AvwapGammaRegime,
  type AvwapLifecycleState,
  type AvwapMarketProfile,
  type AvwapPolarity,
  type AvwapPolicyTier,
  type AvwapTimeframe,
  type AvwapVolRegime,
  type Bar,
  type HybridBandSnapshot,
  type IassBreakdown,
  type InstitutionalAvwapAnchor,
  type InstitutionalAvwapBandSeries,
  type InstitutionalAvwapCurvePoint,
  type InstitutionalAvwapWelfordCheckpoint,
  type LiveAnchorProjection,
  type LiveBarAccumulator,
  type UsOptionsAvwapContextExportPayload,
  type WelfordState,
} from '../../core/avwap/index.js';
import { MAX_TIME_SECONDS, getUsEquitySessionPhase, sessionKey, type UsEquitySessionPhase } from '../../core/sessions.js';
import { sanitizeSummaryField } from '../../core/volatility/v22PromotedEngine.js';
import { getWelfordOutput, updateWelford } from '../../core/welford.js';
import type { TradierStreamTick } from '../tradierAdapter.js';
import type { UsHistoricalService } from '../usHistoricalService.js';
import {
  WHAM_SUPPORTED_ETFS,
  type InstitutionalCatalystProvider,
  type NormalizedOratsStrikeOiRow,
  type SymbolCatalystBundle,
} from './catalystProvider.js';

export interface LiveAvwapTradeTick {
  readonly symbol: string;
  readonly price: number;
  readonly size: number;
  readonly asOfUtcSec: number;
  readonly sessionPhase?: UsEquitySessionPhase;
  readonly source: 'TRADIER_WS' | 'MASSIVE_WS' | 'GENERIC_LIVE';
}

export interface SymbolMarketContextSnapshot {
  readonly asOfUtcSec: number;
  readonly spot: number;
  readonly atr14: number;
  readonly dollarVol20d: number;
  readonly netGex: number | null;
  readonly callWallStrike: number | null;
  readonly putWallStrike: number | null;
  readonly zeroGamma: number | null;
  readonly vpPoc: number | null;
  readonly vpVah: number | null;
  readonly vpVal: number | null;
  readonly vpHvns: readonly number[];
  readonly vpLvns: readonly number[];
  readonly cvdAbsorptionScore: number | null;
  readonly cvdDirectionalAlignment: number | null;
  readonly bucketRvolZ: number | null;
  readonly contango: number | null;
  readonly spyIv30dDec: number | null;
  readonly marketProfile?: AvwapMarketProfile;
  readonly bars1d?: readonly Bar[];
}

export type AvwapDecayReasonCode = 'COHORT_DECAY' | 'CHOP_SATURATION' | 'FLAT_SLOPE';

export interface CommittedInstitutionalAnchorState {
  readonly anchorId: string;
  readonly family: AvwapAnchorFamily;
  readonly policyTier: AvwapPolicyTier;
  readonly empiricalGateStatus: AvwapEmpiricalGateStatus;
  readonly polarity: 'LONG' | 'SHORT' | 'NEUTRAL';
  readonly anchorDate: string;
  readonly anchorTimeSec: number;
  readonly activatedTimeSec: number;
  readonly availableAtUtcSec: number;
  readonly lifecycleState: AvwapLifecycleState;
  readonly committedState: WelfordState;
  readonly iass: IassBreakdown;
  readonly elapsedTradingDays: number;
  readonly pinchPartnerId: string | null;
  readonly decayReasons: readonly AvwapDecayReasonCode[];
  readonly cohortSurvival: number | null;
  readonly floatIsNonPit: boolean;
  readonly orIvXern20dDec: number | null;
  readonly dailyCheckpoints: readonly InstitutionalAvwapWelfordCheckpoint[];
}

export interface InstitutionalAvwapAnchorSnapshotDto {
  readonly anchorId: string;
  readonly id: string;
  readonly family: AvwapAnchorFamily;
  readonly category: AvwapAnchorFamily;
  readonly polarity: 'LONG' | 'SHORT' | 'NEUTRAL';
  readonly label: string;
  readonly anchorDate: string;
  readonly anchorTimeSec: number;
  readonly anchorTsSec: number;
  readonly anchorTsMs: number;
  readonly avwap: number | null;
  readonly distanceAtr: number | null;
  readonly zScorePath: number | null;
  readonly lifecycleState: AvwapLifecycleState;
  readonly lifecycle: AvwapLifecycleState;
  readonly visibleOnChart: boolean;
  readonly pinchPartnerId: string | null;
  readonly decayReasons: readonly AvwapDecayReasonCode[];
  readonly cohortSurvival: number | null;
  readonly floatIsNonPit: boolean;
  readonly orIvXern20dDec: number | null;
  readonly elapsedTradingDays: number;
  readonly preWindowSeed: WelfordState | null;
  readonly dailyCheckpoints: readonly InstitutionalAvwapWelfordCheckpoint[];
  readonly series: readonly InstitutionalAvwapCurvePoint[];
  readonly bandSeries?: InstitutionalAvwapBandSeries;
  readonly iass: Readonly<{
    readonly scoreConservative: number;
    readonly scoreAvailable: number | null;
    readonly scoreRenormalized: number | null;
    readonly dataCoverage: number | null;
    readonly applicableCoverage: number | null;
    readonly systemCoverage: number | null;
    readonly manskiWorstCaseBounds: readonly [number, number];
    readonly pillarScores: IassBreakdown['pillarScores'];
    readonly tier: IassBreakdown['tier'];
  }>;
  readonly bands: Readonly<{
    readonly upper1: number | null;
    readonly lower1: number | null;
    readonly upper2: number | null;
    readonly lower2: number | null;
    readonly upper2_5: number | null;
    readonly lower2_5: number | null;
    readonly sigmaHybrid: number | null;
    readonly bandSource: HybridBandSnapshot['bandSource'];
  }>;
  readonly degradationFlags: readonly AvwapDegradationFlag[];
}

export interface InstitutionalAvwapSnapshotDto {
  readonly role: AvwapEmpiricalRole;
  readonly polarity: AvwapPolarity;
  readonly derivativesSupported: boolean;
  readonly wApplicableBounce: number | null;
  readonly wApplicableBreakout: number | null;
  readonly wObservedBounce: number | null;
  readonly wObservedBreakout: number | null;
  readonly bounceApplicableCoverage: number | null;
  readonly bounceSystemCoverage: number | null;
  readonly breakoutApplicableCoverage: number | null;
  readonly breakoutSystemCoverage: number | null;
  readonly bounceConfluenceScore: number | null;
  readonly breakoutConfluenceScore: number | null;
  readonly netGexNormalizedG: number | null;
  readonly g0DollarVolScale: number | null;
  readonly gammaRegime: AvwapGammaRegime;
  readonly volRegime: AvwapVolRegime;
  readonly meanReversionContextActive: boolean;
  readonly alignedLevels: readonly AvwapAlignedLevel[];
  readonly spatialKernels: Readonly<{
    readonly callWall: number | null;
    readonly putWall: number | null;
    readonly zeroGamma: number | null;
    readonly vpPoc: number | null;
    readonly vpVah: number | null;
    readonly vpVal: number | null;
    readonly vpHvnMax: number | null;
    readonly vpLvnMax: number | null;
  }>;
  readonly hazardFlags: readonly AvwapDegradationFlag[];
  readonly flags: readonly AvwapDegradationFlag[];
  readonly bounceMultiplier: number | null;
  readonly breakoutMultiplier: number | null;
  readonly timeframe: AvwapTimeframe;
  readonly anchors: readonly InstitutionalAvwapAnchorSnapshotDto[];
  readonly opexResetMarkerDates: readonly string[];
  readonly degradationFlags: readonly AvwapDegradationFlag[];
}

export interface SymbolAvwapDiagnostics {
  readonly symbol: string;
  readonly marketProfile: AvwapMarketProfile;
  readonly dirty: boolean;
  readonly lastAdjustmentRevision: string | null;
  readonly committedAnchors: readonly CommittedInstitutionalAnchorState[];
  readonly liveAccumulator: LiveBarAccumulator | null;
  readonly latestProjections: Readonly<Record<string, LiveAnchorProjection>>;
  readonly projectionEmitCount: number;
  readonly minuteRolloverCommits: number;
  readonly degradationFlags: readonly AvwapDegradationFlag[];
}

interface MutableSymbolAvwapRuntimeState {
  readonly symbol: string;
  marketProfile: AvwapMarketProfile;
  committedAnchors: CommittedInstitutionalAnchorState[];
  liveAcc: LiveBarAccumulator | null;
  lastAdjustmentRevision: string | null;
  dirty: boolean;
  lastProjectionEmitMs: number;
  projectionEmitCount: number;
  minuteRolloverCommits: number;
  latestProjections: Map<string, LiveAnchorProjection>;
  marketContext: SymbolMarketContextSnapshot | null;
  catalystBundle: SymbolCatalystBundle | null;
  refreshInFlight: Promise<void> | null;
  degradationFlags: AvwapDegradationFlag[];
  enableEthEarningsShadow: boolean;
}

export interface InstitutionalAvwapRuntimeDeps {
  readonly historicalService: Pick<UsHistoricalService, 'load' | 'adjustmentRevision'> | null;
  readonly catalystProvider: InstitutionalCatalystProvider | null;
  readonly loadDailyBarsFn?: ((symbol: string, nowUtcSec: number) => Promise<readonly Bar[]>) | null;
  readonly resolveMarketProfileFn?: ((symbol: string) => AvwapMarketProfile) | null;
  readonly nowMsFn?: () => number;
  readonly projectionThrottleMs?: number;
  readonly enableEthEarningsShadow?: boolean;
}

export interface OratsStrikesGexFallbackSummary {
  readonly netGex: number | null;
  readonly callWallStrike: number | null;
  readonly putWallStrike: number | null;
  readonly zeroGamma: number | null;
}

const GEX_CONTRACT_MULTIPLIER = 100;
const INV_SQRT_2PI = 1 / Math.sqrt(2 * Math.PI);

/**
 * Pure ORATS `/live/strikes` GEX/wall/zero-gamma summary strictly anchored on canonical Massive/Tradier spot.
 * Never uses ORATS `stockPrice`/`spotPrice`.
 */
export function computeOratsStrikesGexSummary(
  strikes: readonly NormalizedOratsStrikeOiRow[],
  realSpot: number,
): OratsStrikesGexFallbackSummary {
  if (strikes.length === 0 || !Number.isFinite(realSpot) || realSpot <= 0) {
    return {
      netGex: null,
      callWallStrike: null,
      putWallStrike: null,
      zeroGamma: null,
    };
  }

  let netGexRaw = 0;
  let validRows = 0;
  const callWallByStrike = new Map<number, number>();
  const putWallByStrike = new Map<number, number>();
  const repriceInputs: {
    readonly strike: number;
    readonly tYears: number;
    readonly ivDec: number;
    readonly oiDiff: number;
  }[] = [];

  for (const row of strikes) {
    if (
      !Number.isFinite(row.strike) ||
      row.strike <= 0 ||
      !Number.isFinite(row.gamma) ||
      row.gamma < 0
    ) {
      continue;
    }
    const cOi = Number.isFinite(row.callOpenInterest) && row.callOpenInterest > 0 ? row.callOpenInterest : 0;
    const pOi = Number.isFinite(row.putOpenInterest) && row.putOpenInterest > 0 ? row.putOpenInterest : 0;
    if (cOi === 0 && pOi === 0) {
      continue;
    }

    validRows += 1;
    const gCall = Math.abs(row.gamma) * cOi * GEX_CONTRACT_MULTIPLIER;
    const gPut = Math.abs(row.gamma) * pOi * GEX_CONTRACT_MULTIPLIER;
    netGexRaw += row.gamma * (cOi - pOi) * GEX_CONTRACT_MULTIPLIER;

    if (cOi > 0) {
      callWallByStrike.set(row.strike, (callWallByStrike.get(row.strike) ?? 0) + gCall);
    }
    if (pOi > 0) {
      putWallByStrike.set(row.strike, (putWallByStrike.get(row.strike) ?? 0) + gPut);
    }

    if (
      Number.isFinite(row.dte) &&
      row.dte > 0 &&
      Number.isFinite(row.smvVolDec) &&
      row.smvVolDec > 0 &&
      cOi !== pOi
    ) {
      const tYears = row.dte / 365;
      if (row.smvVolDec * Math.sqrt(tYears) > 1e-8) {
        repriceInputs.push({
          strike: row.strike,
          tYears,
          ivDec: row.smvVolDec,
          oiDiff: (cOi - pOi) * GEX_CONTRACT_MULTIPLIER,
        });
      }
    }
  }

  if (validRows === 0) {
    return {
      netGex: null,
      callWallStrike: null,
      putWallStrike: null,
      zeroGamma: null,
    };
  }

  let callWallStrike: number | null = null;
  let bestCallWall = 0;
  for (const [k, val] of callWallByStrike.entries()) {
    if (val > bestCallWall || (val === bestCallWall && callWallStrike !== null && k < callWallStrike)) {
      bestCallWall = val;
      callWallStrike = k;
    }
  }

  let putWallStrike: number | null = null;
  let bestPutWall = 0;
  for (const [k, val] of putWallByStrike.entries()) {
    if (val > bestPutWall || (val === bestPutWall && putWallStrike !== null && k > putWallStrike)) {
      bestPutWall = val;
      putWallStrike = k;
    }
  }

  const netGex = netGexRaw * (realSpot * realSpot) * 0.01;
  let zeroGamma: number | null = null;
  if (repriceInputs.length > 0) {
    const netGexAtSpot = (s: number): number => {
      let acc = 0;
      for (const item of repriceInputs) {
        const volSqrtT = item.ivDec * Math.sqrt(item.tYears);
        const drift = (0.04 + 0.5 * item.ivDec * item.ivDec) * item.tYears;
        const d1 = (Math.log(s / item.strike) + drift) / volSqrtT;
        const gammaBs = (INV_SQRT_2PI * Math.exp(-0.5 * d1 * d1)) / (s * volSqrtT);
        acc += gammaBs * item.oiDiff;
      }
      return acc;
    };

    const gridSteps = 60;
    const minS = 0.7 * realSpot;
    const maxS = 1.3 * realSpot;
    const step = (maxS - minS) / gridSteps;
    let prevS = minS;
    let prevVal = netGexAtSpot(prevS);
    let bestDist = Number.POSITIVE_INFINITY;

    for (let i = 1; i <= gridSteps; i += 1) {
      const curS = minS + i * step;
      const curVal = netGexAtSpot(curS);
      let candidate: number | null = null;
      if (prevVal === 0) {
        candidate = prevS;
      } else if ((prevVal < 0 && curVal > 0) || (prevVal > 0 && curVal < 0)) {
        const frac = Math.abs(prevVal) / (Math.abs(prevVal) + Math.abs(curVal));
        candidate = prevS + frac * (curS - prevS);
      } else if (curVal === 0) {
        candidate = curS;
      }
      if (candidate !== null && Number.isFinite(candidate)) {
        const dist = Math.abs(candidate - realSpot);
        if (dist < bestDist) {
          bestDist = dist;
          zeroGamma = candidate;
        }
      }
      prevS = curS;
      prevVal = curVal;
    }
  }

  return {
    netGex: Number.isFinite(netGex) ? netGex : null,
    callWallStrike,
    putWallStrike,
    zeroGamma,
  };
}

function isTopDownWithinBound(
  distanceAtr: number,
  timeframe: AvwapTimeframe,
): boolean {
  if (!Number.isFinite(distanceAtr)) {
    return false;
  }
  const maxAtr =
    timeframe === '1D' || timeframe === '1W'
      ? DEFAULT_MULTI_TIMEFRAME_AVWAP_CONFIG.topDownMaxDistanceAtr.daily
      : DEFAULT_MULTI_TIMEFRAME_AVWAP_CONFIG.topDownMaxDistanceAtr.intraday;
  return distanceAtr <= maxAtr;
}

const BYMA_OPTION_UNDERLYING_SET: ReadonlySet<string> = new Set([
  'GGAL',
  'YPFD',
  'PAMP',
  'BMA',
  'COME',
  'ALUA',
  'TXAR',
  'EDN',
  'TGSU2',
  'CRES',
]);

function finiteDtoNumber(val: number | null | undefined): number | null {
  return typeof val === 'number' && Number.isFinite(val) ? val : null;
}

function resolveDefaultMarketProfile(symbol: string): AvwapMarketProfile {
  const norm = symbol.trim().toUpperCase();
  if (norm.startsWith('BYMA:') || norm.startsWith('AR:')) {
    const idx = norm.indexOf(':');
    const underlying = norm.slice(idx + 1).trim();
    return BYMA_OPTION_UNDERLYING_SET.has(underlying) ? 'BYMA_DERIVATIVES' : 'BYMA_LITE';
  }
  return 'US_OPRA';
}

function isBlockedNegativeControl(family: AvwapAnchorFamily): boolean {
  return (
    DEFAULT_MULTI_TIMEFRAME_AVWAP_CONFIG.blockedNegativeControls as readonly string[]
  ).includes(family);
}

function aggregateSubdailyBarsToDaily(bars: readonly Bar[]): Bar[] {
  const byDay = new Map<string, Bar & { pvSum: number }>();
  for (const bar of bars) {
    if (!Number.isFinite(bar.time) || !Number.isFinite(bar.close) || bar.close <= 0) {
      continue;
    }
    const dayKey = sessionKey(bar.time, 'EQUITY');
    const px = bar.vw !== undefined && Number.isFinite(bar.vw) && bar.vw > 0
      ? bar.vw
      : (bar.high + bar.low + bar.close) / 3;
    const vol = Number.isFinite(bar.volume) && bar.volume > 0 ? bar.volume : 0;
    const prev = byDay.get(dayKey);
    if (prev === undefined) {
      byDay.set(dayKey, {
        time: bar.time,
        open: bar.open,
        high: bar.high,
        low: bar.low,
        close: bar.close,
        volume: vol,
        pvSum: px * vol,
      });
    } else {
      const nextVol = prev.volume + vol;
      const nextPv = prev.pvSum + px * vol;
      byDay.set(dayKey, {
        time: prev.time,
        open: prev.open,
        high: Math.max(prev.high, bar.high),
        low: Math.min(prev.low, bar.low),
        close: bar.close,
        volume: nextVol,
        pvSum: nextPv,
      });
    }
  }
  return [...byDay.values()]
    .map((entry) => ({
      time: entry.time,
      open: entry.open,
      high: entry.high,
      low: entry.low,
      close: entry.close,
      volume: entry.volume,
      ...(entry.volume > 0 ? { vw: entry.pvSum / entry.volume } : {}),
    }))
    .sort((a, b) => a.time - b.time);
}

/**
 * Dual O(1) Institutional AVWAP Runtime wired strictly to `TradierStreamTick` + `UsHistoricalService`.
 * Never touches Massive WebSockets and fails open if catalyst providers are offline/degraded.
 */
export class InstitutionalAvwapRuntime {
  private readonly historicalService: Pick<UsHistoricalService, 'load' | 'adjustmentRevision'> | null;
  private readonly catalystProvider: InstitutionalCatalystProvider | null;
  private readonly loadDailyBarsFn: ((symbol: string, nowUtcSec: number) => Promise<readonly Bar[]>) | null;
  private readonly resolveMarketProfileFn: ((symbol: string) => AvwapMarketProfile) | null;
  private readonly nowMsFn: () => number;
  private readonly projectionThrottleMs: number;
  private readonly enableEthEarningsShadow: boolean;
  private readonly states = new Map<string, MutableSymbolAvwapRuntimeState>();

  public constructor(deps: InstitutionalAvwapRuntimeDeps) {
    this.historicalService = deps.historicalService;
    this.catalystProvider = deps.catalystProvider;
    this.loadDailyBarsFn = deps.loadDailyBarsFn ?? null;
    this.resolveMarketProfileFn = deps.resolveMarketProfileFn ?? null;
    this.nowMsFn = deps.nowMsFn ?? ((): number => Date.now());
    this.projectionThrottleMs = deps.projectionThrottleMs ?? DEFAULT_MULTI_TIMEFRAME_AVWAP_CONFIG.liveMergeThrottleMs;
    this.enableEthEarningsShadow = deps.enableEthEarningsShadow ?? false;
  }

  private resolveSymbolProfile(symbol: string, explicitProfile?: AvwapMarketProfile): AvwapMarketProfile {
    if (explicitProfile !== undefined) {
      return explicitProfile;
    }
    if (this.resolveMarketProfileFn !== null) {
      return this.resolveMarketProfileFn(symbol);
    }
    return resolveDefaultMarketProfile(symbol);
  }

  private getOrCreateState(rawSymbol: string, explicitProfile?: AvwapMarketProfile): MutableSymbolAvwapRuntimeState {
    const symbol = rawSymbol.trim().toUpperCase();
    let st = this.states.get(symbol);
    if (st === undefined) {
      st = {
        symbol,
        marketProfile: this.resolveSymbolProfile(symbol, explicitProfile),
        committedAnchors: [],
        liveAcc: null,
        lastAdjustmentRevision: null,
        dirty: true,
        lastProjectionEmitMs: 0,
        projectionEmitCount: 0,
        minuteRolloverCommits: 0,
        latestProjections: new Map(),
        marketContext: null,
        catalystBundle: null,
        refreshInFlight: null,
        degradationFlags: [],
        enableEthEarningsShadow: this.enableEthEarningsShadow,
      };
      this.states.set(symbol, st);
    } else if (explicitProfile !== undefined) {
      st.marketProfile = explicitProfile;
    }
    return st;
  }

  private currentRevisionString(symbol: string): string | null {
    if (this.historicalService === null) {
      return null;
    }
    try {
      return String(this.historicalService.adjustmentRevision(symbol));
    } catch {
      return null;
    }
  }

  /**
   * Checks `UsHistoricalService.adjustmentRevision(symbol)`. On change, marks the symbol dirty
   * and clears stale provisional accumulators immediately.
   */
  public checkAdjustmentRevision(rawSymbol: string): boolean {
    const st = this.getOrCreateState(rawSymbol);
    const currentRev = this.currentRevisionString(st.symbol);
    if (hasAdjustmentRevisionChanged(st.lastAdjustmentRevision, currentRev)) {
      st.dirty = true;
      st.liveAcc = null;
      st.latestProjections.clear();
      return true;
    }
    return false;
  }

  private buildAnchorsFromBars(params: {
    readonly symbol: string;
    readonly marketProfile: AvwapMarketProfile;
    readonly bars1d: readonly Bar[];
    readonly bundle: SymbolCatalystBundle | null;
    readonly oratsCovered: boolean;
    readonly extraFamilies?: readonly AvwapAnchorFamily[];
  }): CommittedInstitutionalAnchorState[] {
    const { symbol, marketProfile, bars1d, bundle, oratsCovered } = params;
    const derivativesSupported = marketProfile !== 'BYMA_LITE';
    const validBars = bars1d
      .filter((b) => Number.isFinite(b.time) && Number.isFinite(b.close) && b.close > 0 && b.volume >= 0)
      .slice()
      .sort((a, b) => a.time - b.time);
    if (validBars.length === 0) {
      return [];
    }

    const lastBar = validBars[validBars.length - 1];
    if (lastBar === undefined) {
      return [];
    }
    const nBars = validBars.length;
    const currentEtDate = sessionKey(lastBar.time, 'EQUITY');
    const currentYear = currentEtDate.slice(0, 4);
    const curMonth = Number.parseInt(currentEtDate.slice(5, 7), 10);
    const currentQuarterKey = `${currentYear}Q${String(Math.floor((Math.max(1, curMonth) - 1) / 3) + 1)}`;

    // Filter verified non-quarantined corporate actions applicable chronologically
    const safeSplits = (bundle?.corporateActions.splits ?? []).filter((s) => s.safeToApply);
    const safeSpecialDivs = (bundle?.corporateActions.dividends ?? []).filter(
      (d) => d.safeToApply && d.isSpecialCandidate,
    );

    const splitFactorKByIdx = new Array<number>(nBars).fill(1.0);
    const sortedSplits = safeSplits.slice().sort((a, b) => a.effectiveDate.localeCompare(b.effectiveDate));
    let spPtr = 0;
    for (let i = 0; i < nBars; i += 1) {
      const b = validBars[i];
      if (b === undefined) continue;
      const td = sessionKey(b.time, 'EQUITY');
      if (i === 0) {
        while (spPtr < sortedSplits.length && td >= (sortedSplits[spPtr]?.effectiveDate ?? '')) {
          spPtr += 1;
        }
        continue;
      }
      let kVal = 1.0;
      while (spPtr < sortedSplits.length && td >= (sortedSplits[spPtr]?.effectiveDate ?? '')) {
        const sp = sortedSplits[spPtr];
        if (sp !== undefined && sp.splitFrom > 0 && sp.splitTo > 0) {
          kVal *= sp.splitFrom / sp.splitTo;
        }
        spPtr += 1;
      }
      splitFactorKByIdx[i] = kVal;
    }

    const earnReportDates = new Set<string>(
      (bundle?.earnings ?? []).map((e) => e.reportDate.slice(0, 10)),
    );
    const causalInd = computeCausalAtrAndRvol(validBars, {
      splitFactorKByIdx,
      excludedDates: earnReportDates,
    });

    // Causal fallback TR average strictly for early indices < 14 in short windows
    const atrForFsm = new Array<number>(nBars);
    let trSumEarly = 0;
    for (let i = 0; i < nBars; i += 1) {
      const a = causalInd.atr14[i] ?? Number.NaN;
      const b = validBars[i];
      const prevC = causalInd.prevCloseCausal[i] ?? Number.NaN;
      const tr =
        b !== undefined
          ? Number.isFinite(prevC)
            ? Math.max(b.high - b.low, Math.abs(b.high - prevC), Math.abs(b.low - prevC))
            : Math.max(0.01, b.high - b.low)
          : 1.0;
      trSumEarly += tr;
      atrForFsm[i] = Number.isFinite(a) && a > 0 ? a : Math.max(0.01, trSumEarly / (i + 1));
    }

    const dateToIdx = new Map<string, number>();
    for (let i = 0; i < nBars; i += 1) {
      const b = validBars[i];
      if (b !== undefined) {
        const td = sessionKey(b.time, 'EQUITY');
        if (!dateToIdx.has(td)) {
          dateToIdx.set(td, i);
        }
      }
    }

    const accumulateAdjustedTrajectory = (
      startIdx: number,
    ): {
      readonly committed: WelfordState;
      readonly checkpoints: readonly InstitutionalAvwapWelfordCheckpoint[];
    } => {
      let state = Object.freeze({ count: 0, cumWeight: 0, mean: 0, m2: 0 }) as WelfordState;
      const startDate = sessionKey(validBars[startIdx]?.time ?? 0, 'EQUITY');
      const appliedSplitDates = new Set<string>();
      const appliedDivDates = new Set<string>();
      const checkpoints: InstitutionalAvwapWelfordCheckpoint[] = [];

      for (let i = startIdx; i < nBars; i += 1) {
        const bar = validBars[i];
        if (bar === undefined) continue;
        const barDate = sessionKey(bar.time, 'EQUITY');
        if (barDate > startDate) {
          for (const sp of safeSplits) {
            if (
              sp.effectiveDate > startDate &&
              !appliedSplitDates.has(sp.effectiveDate) &&
              barDate >= sp.effectiveDate
            ) {
              appliedSplitDates.add(sp.effectiveDate);
              // Do not double-adjust Massive `adjusted=true` bars when no unadjusted split jump exists
              const prevBar = i > 0 ? validBars[i - 1] : undefined;
              const splitRatio = sp.splitFrom > 0 && sp.splitTo > 0 ? sp.splitFrom / sp.splitTo : 1;
              const hasRawSplitJump =
                sp.splitFrom !== sp.splitTo &&
                splitRatio > 0 &&
                prevBar !== undefined &&
                prevBar.close > 0 &&
                bar.open > 0 &&
                Math.abs(Math.log(bar.open / prevBar.close / splitRatio)) < Math.log(1.35);
              if (hasRawSplitJump) {
                state = applySplitO1(state, sp.splitFrom, sp.splitTo);
              }
            }
          }
          for (const dv of safeSpecialDivs) {
            if (
              dv.exDate > startDate &&
              !appliedDivDates.has(dv.exDate) &&
              barDate >= dv.exDate
            ) {
              appliedDivDates.add(dv.exDate);
              const prevBar = validBars[i - 1];
              const refClose = dv.prevClose ?? (prevBar !== undefined ? prevBar.close : Number.NaN);
              if (Number.isFinite(refClose) && refClose > 0 && dv.cashAmount < refClose) {
                state = applySpecialDividendO1(state, dv.cashAmount, refClose, 0.015).state;
              }
            }
          }
        }
        const px = resolveInstitutionalBarPrice(bar);
        if (Number.isFinite(px) && px > 0 && Number.isFinite(bar.volume) && bar.volume > 0) {
          state = updateWelford(state, px, bar.volume).state;
        }
        if (state.cumWeight > 0) {
          checkpoints.push({
            time: bar.time,
            count: state.count,
            cumWeight: state.cumWeight,
            mean: state.mean,
            m2: state.m2,
          });
        }
      }
      return { committed: Object.freeze(state), checkpoints };
    };

    interface DraftAnchorCandidate {
      readonly anchorId: string;
      readonly family: AvwapAnchorFamily;
      readonly policyTier: AvwapPolicyTier;
      readonly empiricalGateStatus: AvwapEmpiricalGateStatus;
      readonly polarity: 'LONG' | 'SHORT' | 'NEUTRAL';
      readonly anchorDate: string;
      readonly anchorIdx: number;
      readonly activatedIdx: number;
      readonly anchorTimeSec: number;
      readonly activatedTimeSec: number;
      readonly availableAtUtcSec: number;
      readonly minIassConservative: number | null;
      readonly iass: IassBreakdown;
      readonly committed: WelfordState;
      readonly checkpoints: readonly InstitutionalAvwapWelfordCheckpoint[];
      readonly avwapSeries: readonly number[];
    }

    const candidates: DraftAnchorCandidate[] = [];
    const seenIdxFamily = new Set<string>();
    const seenCausalIdx = new Set<number>();
    const nonPitFloatShares =
      bundle?.nonPitFloatShares !== undefined &&
      bundle.nonPitFloatShares !== null &&
      Number.isFinite(bundle.nonPitFloatShares) &&
      bundle.nonPitFloatShares > 0
        ? bundle.nonPitFloatShares
        : null;
    const rawOrIv = bundle?.cores?.orIvXern20dDec ?? null;
    const orIvXern20dDec =
      rawOrIv !== null && Number.isFinite(rawOrIv) && rawOrIv > 0 ? rawOrIv : null;

    const addCandidate = (spec: {
      readonly family: AvwapAnchorFamily;
      readonly anchorIdx: number;
      readonly activatedIdx?: number;
      readonly polarity: 'LONG' | 'SHORT' | 'NEUTRAL';
      readonly overrideImpliedMoveDec?: number | null;
      readonly overrideRealizedRet?: number | null;
      readonly overrideRvolZ?: number | null;
    }): void => {
      if (isBlockedNegativeControl(spec.family)) {
        return;
      }
      const rule = getAvwapFamilyPolicyRule(spec.family, DEFAULT_AVWAP_CONTEXT_POLICY);
      if (rule === undefined || !rule.enabledByDefault) {
        return;
      }
      const startBar = validBars[spec.anchorIdx];
      if (startBar === undefined) {
        return;
      }
      const key = `${String(spec.anchorIdx)}:${spec.family}`;
      if (seenIdxFamily.has(key)) {
        return;
      }
      const isOhlcvCausal =
        spec.family === 'BREAKAWAY_GAP' ||
        spec.family === 'VOLUME_CLIMAX' ||
        spec.family === 'SWING_CAUSAL';
      if (isOhlcvCausal && seenCausalIdx.has(spec.anchorIdx)) {
        return;
      }
      seenIdxFamily.add(key);
      if (isOhlcvCausal) {
        seenCausalIdx.add(spec.anchorIdx);
      }

      const actIdx = Math.min(nBars - 1, Math.max(spec.anchorIdx, spec.activatedIdx ?? spec.anchorIdx));
      const actBar = validBars[actIdx] ?? startBar;
      const prevBar = spec.anchorIdx > 0 ? validBars[spec.anchorIdx - 1] : undefined;
      const atrPrev = causalInd.atr14Prev[spec.anchorIdx] ?? Number.NaN;
      const atrAnchor =
        Number.isFinite(atrPrev) && atrPrev > 0
          ? atrPrev
          : atrForFsm[spec.anchorIdx] ?? Math.max(0.01, startBar.high - startBar.low);
      const gapAtr =
        prevBar !== undefined &&
        Number.isFinite(prevBar.close) &&
        prevBar.close > 0 &&
        Number.isFinite(atrAnchor) &&
        atrAnchor > 0
          ? Math.abs(startBar.open - prevBar.close) / atrAnchor
          : Number.NaN;
      const closeDispAtr =
        Number.isFinite(atrAnchor) && atrAnchor > 0
          ? Math.abs(startBar.close - startBar.open) / atrAnchor
          : Number.NaN;
      const rawRz = spec.overrideRvolZ ?? causalInd.rvolZ[spec.anchorIdx];
      const rvolZ = typeof rawRz === 'number' && Number.isFinite(rawRz) ? rawRz : Number.NaN;

      const iass = computeIass({
        family: spec.family,
        polarity: spec.polarity,
        featureAsof: actBar.time,
        marketProfile,
        derivativesSupported,
        oratsOpraCovered:
          derivativesSupported && (oratsCovered || (spec.overrideImpliedMoveDec ?? null) !== null),
        rvolZ: Number.isFinite(rvolZ) ? rvolZ : null,
        realizedReturn: spec.overrideRealizedRet ?? null,
        impliedMoveDec: spec.overrideImpliedMoveDec ?? null,
        gapAtr: Number.isFinite(gapAtr) ? gapAtr : null,
        closeDispAtr: Number.isFinite(closeDispAtr) ? closeDispAtr : null,
        atrValid: Number.isFinite(atrAnchor) && atrAnchor > 0,
      });

      const passesInitialFloor =
        rule.minIassConservative === null ||
        iass.scoreConservative >= DEFAULT_IASS_CONFIG.tier2Min;
      if (!passesInitialFloor) {
        return;
      }

      const traj = accumulateAdjustedTrajectory(spec.anchorIdx);
      if (traj.committed.cumWeight <= 0) {
        return;
      }

      const avwapSeries = new Array<number>(nBars).fill(Number.NaN);
      const cpByTime = new Map<number, number>();
      for (const cp of traj.checkpoints) {
        cpByTime.set(cp.time, cp.mean);
      }
      for (let i = spec.anchorIdx; i < nBars; i += 1) {
        const b = validBars[i];
        if (b !== undefined) {
          avwapSeries[i] = cpByTime.get(b.time) ?? Number.NaN;
        }
      }

      const anchorDate = sessionKey(startBar.time, 'EQUITY');
      candidates.push({
        anchorId: `${symbol}:${spec.family}:${anchorDate}:${String(spec.anchorIdx)}`,
        family: spec.family,
        policyTier: rule.tier,
        empiricalGateStatus: rule.empiricalGateStatus,
        polarity: spec.polarity,
        anchorDate,
        anchorIdx: spec.anchorIdx,
        activatedIdx: actIdx,
        anchorTimeSec: startBar.time,
        activatedTimeSec: actBar.time,
        availableAtUtcSec: actBar.time,
        minIassConservative: rule.minIassConservative,
        iass,
        committed: traj.committed,
        checkpoints: traj.checkpoints,
        avwapSeries,
      });
    };

    // 1. CALENDAR_YTD core context anchor
    const ytdIdx = validBars.findIndex((b) => sessionKey(b.time, 'EQUITY').startsWith(currentYear));
    if (ytdIdx >= 0) {
      const ytdBar = validBars[ytdIdx];
      const ytdPrev = ytdIdx > 0 ? validBars[ytdIdx - 1] : undefined;
      const ytdPol: 'LONG' | 'SHORT' | 'NEUTRAL' =
        ytdBar !== undefined && ytdPrev !== undefined
          ? ytdBar.open >= ytdPrev.close
            ? 'LONG'
            : 'SHORT'
          : 'NEUTRAL';
      addCandidate({ family: 'CALENDAR_YTD', anchorIdx: ytdIdx, polarity: ytdPol });
    }

    // 2. CALENDAR_QTD quarter-to-date anchor (skip duplicate if QTD === YTD in Q1)
    const qtdIdx = validBars.findIndex((b) => {
      const d = sessionKey(b.time, 'EQUITY');
      const yr = d.slice(0, 4);
      const mo = Number.parseInt(d.slice(5, 7), 10);
      const qk = `${yr}Q${String(Math.floor((Math.max(1, mo) - 1) / 3) + 1)}`;
      return qk === currentQuarterKey;
    });
    if (qtdIdx >= 0 && qtdIdx !== ytdIdx) {
      const qtdBar = validBars[qtdIdx];
      const qtdPrev = qtdIdx > 0 ? validBars[qtdIdx - 1] : undefined;
      const qtdPol: 'LONG' | 'SHORT' | 'NEUTRAL' =
        qtdBar !== undefined && qtdPrev !== undefined
          ? qtdBar.open >= qtdPrev.close
            ? 'LONG'
            : 'SHORT'
          : 'LONG';
      addCandidate({ family: 'CALENDAR_QTD', anchorIdx: qtdIdx, polarity: qtdPol });
    }

    // 3. Latest EARNINGS_BLOWOUT from reconciled catalyst bundle (isolated impliedEarningsMove)
    if (bundle !== null) {
      const blowouts = bundle.earnings
        .filter((e) => e.classification === 'EARNINGS_BLOWOUT')
        .sort((a, b) => {
          const da = a.reactDate ?? a.reportDate;
          const db = b.reactDate ?? b.reportDate;
          return da < db ? 1 : da > db ? -1 : 0;
        });
      const latestBlowout = blowouts[0];
      if (latestBlowout !== undefined) {
        const anchorDateKey = latestBlowout.reactDate ?? latestBlowout.reportDate;
        const idx = dateToIdx.get(anchorDateKey);
        if (idx !== undefined) {
          const ret = latestBlowout.realizedReturn ?? 0;
          addCandidate({
            family: 'EARNINGS_BLOWOUT',
            anchorIdx: idx,
            activatedIdx: Math.min(nBars - 1, idx + 1),
            polarity: ret >= 0 ? 'LONG' : 'SHORT',
            overrideImpliedMoveDec: latestBlowout.impliedEarningsMoveDec,
            overrideRealizedRet: latestBlowout.realizedReturn,
          });
        }
      }

      // 4. MACRO_SHOCK for WHAM-supported ETFs (SPY/QQQ/IWM) on macro calendar releases
      if (WHAM_SUPPORTED_ETFS.has(symbol) && bundle.globalCalendars !== null) {
        const rawSumIv = bundle.summary?.iv30dDec ?? null;
        let baseDailyImp =
          orIvXern20dDec !== null
            ? orIvXern20dDec / Math.sqrt(252)
            : rawSumIv !== null && Number.isFinite(rawSumIv) && rawSumIv > 0
              ? rawSumIv / Math.sqrt(252)
              : Number.NaN;
        for (const row of bundle.wham.rows) {
          const imp = row['impliedMovePct'];
          if (typeof imp === 'number' && Number.isFinite(imp) && imp > 0) {
            baseDailyImp = imp;
            break;
          }
        }
        if (Number.isFinite(baseDailyImp) && baseDailyImp > 0) {
          const macroDates = new Set<string>();
          for (const ev of bundle.globalCalendars.macroEvents) {
            const country = typeof ev['country'] === 'string' ? ev['country'].toUpperCase() : 'US';
            const impact = typeof ev['impact'] === 'string' ? ev['impact'].toUpperCase() : '';
            const label = typeof ev['event'] === 'string' ? ev['event'] : '';
            if (country !== 'US' && country !== 'UNITED STATES') continue;
            if (impact !== 'HIGH' && !/(FOMC|CPI|PPI|NONFARM|PAYROLL|PCE|GDP|FED\b)/i.test(label)) {
              continue;
            }
            const rawDate = typeof ev['date'] === 'string' ? ev['date'].slice(0, 10) : '';
            if (/^\d{4}-\d{2}-\d{2}$/.test(rawDate)) {
              macroDates.add(rawDate);
            }
          }
          const matchedMacro: { idx: number; ret: number }[] = [];
          for (const md of [...macroDates].sort()) {
            const mIdx = dateToIdx.get(md);
            if (mIdx === undefined || mIdx < 1 || mIdx >= nBars) continue;
            const prev = validBars[mIdx - 1];
            const cur = validBars[mIdx];
            if (prev === undefined || cur === undefined || !(prev.close > 0)) continue;
            const ret = (cur.close - prev.close) / prev.close;
            if (Math.abs(ret) / baseDailyImp >= 1.5) {
              matchedMacro.push({ idx: mIdx, ret });
            }
          }
          for (const m of matchedMacro.slice(-2)) {
            addCandidate({
              family: 'MACRO_SHOCK',
              anchorIdx: m.idx,
              activatedIdx: Math.min(nBars - 1, m.idx + 1),
              polarity: m.ret >= 0 ? 'LONG' : 'SHORT',
              overrideImpliedMoveDec: baseDailyImp,
              overrideRealizedRet: m.ret,
            });
          }
        }
      }
    }

    // 5. Causal VOLUME_CLIMAX and BREAKAWAY_GAP
    const climaxAndGaps = detectCausalClimaxAndGaps(validBars, causalInd);
    const recentGaps = climaxAndGaps.filter((e) => e.family === 'BREAKAWAY_GAP').slice(-3);
    const recentClimax = climaxAndGaps.filter((e) => e.family === 'VOLUME_CLIMAX').slice(-3);
    for (const ev of [...recentGaps, ...recentClimax]) {
      addCandidate({
        family: ev.family,
        anchorIdx: ev.index,
        activatedIdx: Math.min(nBars - 1, ev.index + 1),
        polarity: ev.polarity,
        overrideRvolZ: ev.rvolZ,
      });
    }

    // 6. Causal SWING_CAUSAL pivots (strictly rvol_z >= 1.5)
    const causalSwings = detectCausalSwings(validBars, causalInd, {
      mAtr: 2.0,
      lagMin: 2,
      splitFactorKByIdx,
    }).filter((s) => s.family === 'SWING_CAUSAL');
    for (const sw of causalSwings.slice(-4)) {
      addCandidate({
        family: 'SWING_CAUSAL',
        anchorIdx: sw.anchorIdx,
        activatedIdx: Math.min(nBars - 1, sw.confirmIdx + 1),
        polarity: sw.polarity,
        overrideRvolZ: sw.anchorRvolZ,
      });
    }

    // Explicitly evaluate extra families through policy (blocked controls pruned safely)
    for (const fam of params.extraFamilies ?? []) {
      addCandidate({ family: fam, anchorIdx: nBars - 1, polarity: 'NEUTRAL' });
    }

    // Fallback SESSION_VWAP ONLY when no multi-day structural/calendar anchors qualify yet
    if (candidates.length === 0) {
      addCandidate({ family: 'SESSION_VWAP', anchorIdx: nBars - 1, polarity: 'NEUTRAL' });
    }

    if (candidates.length === 0) {
      return [];
    }

    // Run deterministic Lifecycle FSM across candidates (with score effectively boosted only if partial Pillar D in live REST)
    let fsmResult: ReturnType<typeof runLifecycleFsm> | null = null;
    if (nBars >= 2) {
      const volumes = validBars.map((b) => b.volume);
      const fsmInputs: AnchorSeriesInput[] = candidates.map((c) => ({
        anchorId: c.anchorId,
        family: c.family,
        polarity: c.polarity,
        anchorIdx: c.anchorIdx,
        activatedIdx: c.activatedIdx,
        anchorTs: c.anchorTimeSec,
        availableAtUtcSec: c.availableAtUtcSec,
        scoreOriginal: c.iass.scoreConservative,
        avwapSeries: c.avwapSeries,
        ...(nonPitFloatShares !== null ? { freeFloatAtAnchor: nonPitFloatShares } : {}),
        floatIsPit: false,
        allowNonPitFloatSensitivity: false,
      }));

      fsmResult = runLifecycleFsm({
        timeframe: '1D',
        barTsUtcSec: validBars.map((b) => b.time),
        highs: validBars.map((b) => b.high),
        lows: validBars.map((b) => b.low),
        closes: validBars.map((b) => b.close),
        volumes,
        atr14: atrForFsm,
        anchors: fsmInputs,
      });
    }

    const out: CommittedInstitutionalAnchorState[] = [];
    for (const c of candidates) {
      const fsmSnap = fsmResult?.finalSnapshots[c.anchorId];
      const rawFsmState: AvwapLifecycleState =
        fsmSnap !== undefined
          ? fsmSnap.state
          : c.iass.scoreConservative >= 70
            ? 'ACTIVE_PRIMARY'
            : 'ACTIVE_SECONDARY';
      if (rawFsmState === 'ARCHIVED' && c.family !== 'CALENDAR_YTD') {
        continue;
      }
      const resolvedLifecycle: AvwapLifecycleState =
        rawFsmState === 'ARCHIVED'
          ? 'DECAYING'
          : rawFsmState === 'CANDIDATE'
            ? 'ACTIVE_SECONDARY'
            : rawFsmState;

      const effectiveScore = fsmSnap?.scoreWithConfluence ?? c.iass.scoreConservative;
      const passesPolicyScore =
        c.minIassConservative === null ||
        resolvedLifecycle === 'PINCH_PAIR' ||
        effectiveScore >= c.minIassConservative;
      if (!passesPolicyScore) {
        continue;
      }

      const cohortRes = computeCohortSurvivalSeries({
        volumes: validBars.map((b) => b.volume),
        anchorIdx: c.anchorIdx,
        freeFloat: nonPitFloatShares,
        family: c.family,
        timeframe: '1D',
        floatIsPit: false,
        allowNonPitSensitivity: false,
      });
      const lastCoh = cohortRes.sCohort[cohortRes.sCohort.length - 1];
      const cohortSurvival =
        lastCoh !== undefined && Number.isFinite(lastCoh) ? lastCoh : null;

      const decayReasons = (fsmSnap?.decayReasons ?? []).filter(
        (r): r is AvwapDecayReasonCode =>
          r === 'COHORT_DECAY' || r === 'CHOP_SATURATION' || r === 'FLAT_SLOPE',
      );

      out.push({
        anchorId: c.anchorId,
        family: c.family,
        policyTier: c.policyTier,
        empiricalGateStatus: c.empiricalGateStatus,
        polarity: c.polarity,
        anchorDate: c.anchorDate,
        anchorTimeSec: c.anchorTimeSec,
        activatedTimeSec: c.activatedTimeSec,
        availableAtUtcSec: c.availableAtUtcSec,
        lifecycleState: resolvedLifecycle,
        committedState: c.committed,
        iass: c.iass,
        elapsedTradingDays: Math.max(0, nBars - 1 - c.anchorIdx),
        pinchPartnerId: fsmSnap?.pinchPartnerId ?? null,
        decayReasons,
        cohortSurvival,
        floatIsNonPit: nonPitFloatShares !== null,
        orIvXern20dDec,
        dailyCheckpoints: c.checkpoints,
      });
    }

    const rankLifecycle = (state: AvwapLifecycleState): number => {
      switch (state) {
        case 'PINCH_PAIR':
          return 0;
        case 'ACTIVE_PRIMARY':
          return 1;
        case 'ACTIVE_SECONDARY':
          return 2;
        case 'DECAYING':
          return 3;
        case 'CANDIDATE':
          return 4;
        case 'ARCHIVED':
          return 5;
      }
    };
    const coreFamilyBoost = (f: AvwapAnchorFamily): number => {
      switch (f) {
        case 'CALENDAR_YTD':
          return 0;
        case 'EARNINGS_BLOWOUT':
          return 1;
        case 'MACRO_SHOCK':
          return 2;
        case 'BREAKAWAY_GAP':
          return 3;
        case 'VOLUME_CLIMAX':
          return 4;
        case 'CALENDAR_QTD':
          return 5;
        case 'SWING_CAUSAL':
          return 6;
        default:
          return 7;
      }
    };

    out.sort(
      (a, b) =>
        rankLifecycle(a.lifecycleState) - rankLifecycle(b.lifecycleState) ||
        b.iass.scoreConservative - a.iass.scoreConservative ||
        coreFamilyBoost(a.family) - coreFamilyBoost(b.family) ||
        a.anchorTimeSec - b.anchorTimeSec,
    );

    const seenNonPinchDates = new Set<string>();
    const dedupedOut: CommittedInstitutionalAnchorState[] = [];
    for (const item of out) {
      if (item.lifecycleState === 'PINCH_PAIR') {
        dedupedOut.push(item);
        continue;
      }
      const dateKey = item.anchorDate.trim().slice(0, 10);
      if (dateKey !== '' && seenNonPinchDates.has(dateKey)) {
        continue;
      }
      if (dateKey !== '') {
        seenNonPinchDates.add(dateKey);
      }
      dedupedOut.push(item);
    }
    return dedupedOut;
  }

  /**
   * Hydrates/rebuilds committed anchor states from canonical bars and catalyst metadata.
   */
  public async hydrateSymbol(
    rawSymbol: string,
    options?: {
      readonly bars1d?: readonly Bar[];
      readonly ethBars1m?: readonly Bar[];
      readonly extraFamilies?: readonly AvwapAnchorFamily[];
      readonly marketProfile?: AvwapMarketProfile;
      readonly forceRefresh?: boolean;
    },
  ): Promise<SymbolAvwapDiagnostics> {
    const st = this.getOrCreateState(rawSymbol, options?.marketProfile);
    let bars1d: readonly Bar[] = options?.bars1d ?? st.marketContext?.bars1d ?? [];
    const nowSec = Math.floor(this.nowMsFn() / 1_000);

    if (bars1d.length === 0 && this.loadDailyBarsFn !== null) {
      try {
        bars1d = await this.loadDailyBarsFn(st.symbol, nowSec);
      } catch {
        // Fall through to historicalService
      }
    }

    if (bars1d.length === 0 && this.historicalService !== null) {
      try {
        const res = await this.historicalService.load({
          symbol: st.symbol,
          timeframe: '1h',
          now: nowSec,
          rthOnly: true,
        });
        bars1d = aggregateSubdailyBarsToDaily(res.rows.map((r) => r.bar));
      } catch {
        // Fail-open when historical load fails
      }
    }

    const sortedBars1d = bars1d
      .filter((b) => Number.isFinite(b.time) && Number.isFinite(b.close) && b.close > 0)
      .slice()
      .sort((a, b) => a.time - b.time);

    const tradingDates: string[] = [];
    const closeByDate = new Map<string, number>();
    const realizedReturnByDate = new Map<string, number>();
    const prevCloseByDate = new Map<string, number>();
    for (let i = 0; i < sortedBars1d.length; i += 1) {
      const cur = sortedBars1d[i];
      if (cur === undefined) continue;
      const dKey = sessionKey(cur.time, 'EQUITY');
      if (!closeByDate.has(dKey)) {
        tradingDates.push(dKey);
      }
      closeByDate.set(dKey, cur.close);
      if (i > 0) {
        const prev = sortedBars1d[i - 1];
        if (prev !== undefined && prev.close > 0) {
          prevCloseByDate.set(dKey, prev.close);
          realizedReturnByDate.set(dKey, (cur.close - prev.close) / prev.close);
        }
      }
    }
    const latestTradingDate = tradingDates[tradingDates.length - 1];

    let bundle: SymbolCatalystBundle | null = st.catalystBundle;
    if (this.catalystProvider !== null && (bundle === null || options?.forceRefresh === true || st.dirty)) {
      try {
        const [fetchedBundle] = await Promise.all([
          this.catalystProvider.fetchSymbolCatalystBundle(st.symbol, {
            ...(options?.ethBars1m !== undefined ? { ethBars1m: options.ethBars1m } : {}),
            realizedReturnByDate,
            prevCloseByDate,
            closeByDate,
            tradingDates,
            ...(latestTradingDate !== undefined ? { latestTradingDate } : {}),
          }),
          this.catalystProvider.peekCachedSpyIv30dDec() === null
            ? this.catalystProvider.fetchSpyIv30dDec()
            : Promise.resolve(null),
        ]);
        bundle = fetchedBundle;
      } catch {
        // Fail-open: keep null/previous bundle
      }
    }

    st.catalystBundle = bundle;
    const derivativesSupported = st.marketProfile !== 'BYMA_LITE';
    const oratsCovered = derivativesSupported && (bundle?.oratsCovered ?? false);
    const flagSet = new Set<AvwapDegradationFlag>(
      bundle?.degradationFlags ??
        (derivativesSupported
          ? ['NO_ORATS_COVERAGE', 'NO_NOI_IMBALANCE_FEED']
          : ['NO_NOI_IMBALANCE_FEED']),
    );
    if (derivativesSupported && !oratsCovered) {
      flagSet.add('NO_ORATS_COVERAGE');
    }

    st.committedAnchors = this.buildAnchorsFromBars({
      symbol: st.symbol,
      marketProfile: st.marketProfile,
      bars1d,
      bundle,
      oratsCovered,
      ...(options?.extraFamilies !== undefined ? { extraFamilies: options.extraFamilies } : {}),
    });
    if (st.liveAcc !== null) {
      const nextProjections = new Map<string, LiveAnchorProjection>();
      for (const anchor of st.committedAnchors) {
        if (anchor.lifecycleState === 'ARCHIVED') continue;
        nextProjections.set(anchor.anchorId, projectAnchorLiveO1(anchor.committedState, st.liveAcc));
      }
      st.latestProjections = nextProjections;
    }
    st.degradationFlags = [...flagSet].sort();
    st.lastAdjustmentRevision = this.currentRevisionString(st.symbol);
    st.dirty = false;

    return this.getSymbolDiagnostics(st.symbol);
  }

  public getCachedSpyIv30dDec(): number | null {
    return this.catalystProvider?.peekCachedSpyIv30dDec() ?? null;
  }

  /** Una fila de summaries tiene prioridad incluso si contiene un centinela. */
  public getCachedSummaryContango(rawSymbol: string, contextValue: number | null = null): number | null {
    const summary = this.states.get(rawSymbol.trim().toUpperCase())?.catalystBundle?.summary;
    const raw = summary === undefined || summary === null ? contextValue : summary.contango;
    if (raw === null) return null;
    const value = sanitizeSummaryField(raw);
    return Number.isFinite(value) ? value : null;
  }

  public async refreshSpyIv30dDec(): Promise<number | null> {
    if (this.catalystProvider === null) {
      return null;
    }
    return this.catalystProvider.fetchSpyIv30dDec();
  }

  /**
   * Synchronously injects already-computed GEX, Volume Profile, CVD, ATR14, and closed daily bars
   * from `marketRuntime.ts` without blocking the HTTP response.
   */
  public updateMarketContext(
    rawSymbol: string,
    context: SymbolMarketContextSnapshot,
  ): void {
    const prevProfile = this.states.get(rawSymbol.trim().toUpperCase())?.marketProfile;
    const st = this.getOrCreateState(rawSymbol, context.marketProfile);
    const profileChanged = prevProfile !== undefined && prevProfile !== st.marketProfile;
    const prevBarsCount = st.marketContext?.bars1d?.length ?? 0;
    const prevLastTime = st.marketContext?.bars1d?.[prevBarsCount - 1]?.time ?? null;
    const nextBarsCount = context.bars1d?.length ?? 0;
    const nextLastTime = context.bars1d?.[nextBarsCount - 1]?.time ?? null;
    st.marketContext = context;
    this.checkAdjustmentRevision(st.symbol);

    const barsChanged =
      nextBarsCount > 0 &&
      (st.committedAnchors.length === 0 ||
        nextBarsCount !== prevBarsCount ||
        nextLastTime !== prevLastTime ||
        profileChanged ||
        st.dirty);
    if (barsChanged && context.bars1d !== undefined) {
      const derivativesSupported = st.marketProfile !== 'BYMA_LITE';
      const oratsCovered = derivativesSupported && (st.catalystBundle?.oratsCovered ?? false);
      st.committedAnchors = this.buildAnchorsFromBars({
        symbol: st.symbol,
        marketProfile: st.marketProfile,
        bars1d: context.bars1d,
        bundle: st.catalystBundle,
        oratsCovered,
      });
      if (st.liveAcc !== null) {
        const nextProjections = new Map<string, LiveAnchorProjection>();
        for (const anchor of st.committedAnchors) {
          if (anchor.lifecycleState === 'ARCHIVED') continue;
          nextProjections.set(anchor.anchorId, projectAnchorLiveO1(anchor.committedState, st.liveAcc));
        }
        st.latestProjections = nextProjections;
      }
      if (st.degradationFlags.length === 0) {
        st.degradationFlags = [...(st.catalystBundle?.degradationFlags ?? ['NO_NOI_IMBALANCE_FEED'])];
      }
      st.lastAdjustmentRevision = this.currentRevisionString(st.symbol);
      st.dirty = false;
    }
  }

  /**
   * Fire-and-forget background catalyst refresh so snapshot calls never stall on REST I/O.
   */
  public scheduleBackgroundRefresh(rawSymbol: string): void {
    const st = this.getOrCreateState(rawSymbol);
    if (this.catalystProvider === null) {
      return;
    }
    const staleBundle =
      st.catalystBundle === null ||
      this.nowMsFn() - st.catalystBundle.fetchedAtMs >= 90_000 ||
      st.dirty;
    if (!staleBundle || st.refreshInFlight !== null) {
      return;
    }

    const job = this.hydrateSymbol(st.symbol, {
      ...(st.marketContext?.bars1d !== undefined ? { bars1d: st.marketContext.bars1d } : {}),
      forceRefresh: true,
    })
      .then(() => undefined)
      .catch(() => undefined)
      .finally(() => {
        if (st.refreshInFlight === job) {
          st.refreshInFlight = null;
        }
      });

    st.refreshInFlight = job;
  }

  /**
   * Provider-agnostic O(1) live trade tick ingestion (`TRADIER_WS`, `MASSIVE_WS`, or `GENERIC_LIVE`)
   * without mutating committed anchor states.
   */
  public ingestLiveTradeTick(tick: LiveAvwapTradeTick): boolean {
    if (!Number.isFinite(tick.price) || tick.price <= 0 || !Number.isFinite(tick.size) || tick.size <= 0) {
      return false;
    }
    if (
      !Number.isSafeInteger(tick.asOfUtcSec) ||
      tick.asOfUtcSec <= 0 ||
      tick.asOfUtcSec > MAX_TIME_SECONDS
    ) {
      return false;
    }

    const symbol = tick.symbol.trim().toUpperCase();
    if (symbol === '') {
      return false;
    }
    const st = this.getOrCreateState(symbol);

    const phase = tick.sessionPhase ?? getUsEquitySessionPhase(tick.asOfUtcSec);
    const hasActiveEarnings = st.committedAnchors.some((a) => a.family === 'EARNINGS_BLOWOUT');
    const allowEthShadow =
      st.enableEthEarningsShadow &&
      hasActiveEarnings &&
      (phase === 'PRE_MARKET' || phase === 'AFTER_HOURS');
    if (phase !== 'RTH' && !allowEthShadow) {
      return false;
    }

    this.checkAdjustmentRevision(symbol);

    const minuteBucketUtcSec = Math.floor(tick.asOfUtcSec / 60) * 60;
    let rolledOver = false;

    if (st.liveAcc === null) {
      st.liveAcc = createLiveBarAccumulator(minuteBucketUtcSec, {
        symbol,
        ...(st.lastAdjustmentRevision !== null ? { adjSig: st.lastAdjustmentRevision } : {}),
        source: tick.source,
      });
    } else if (minuteBucketUtcSec > st.liveAcc.minuteBucketUtcSec) {
      const closedWelford = st.liveAcc.welford;
      if (closedWelford.cumWeight > 0) {
        st.committedAnchors = st.committedAnchors.map((anchor) => ({
          ...anchor,
          committedState: Object.freeze(commitClosedMinuteO1(anchor.committedState, closedWelford)),
        }));
        st.minuteRolloverCommits += 1;
      }
      st.liveAcc = createLiveBarAccumulator(minuteBucketUtcSec, {
        symbol,
        ...(st.lastAdjustmentRevision !== null ? { adjSig: st.lastAdjustmentRevision } : {}),
        source: tick.source,
      });
      rolledOver = true;
    } else if (minuteBucketUtcSec < st.liveAcc.minuteBucketUtcSec) {
      return false;
    }

    st.liveAcc = ingestLiveTickO1(st.liveAcc, tick.price, tick.size, tick.asOfUtcSec);

    const nowMs = this.nowMsFn();
    const throttleElapsed =
      st.lastProjectionEmitMs === 0 || nowMs - st.lastProjectionEmitMs >= this.projectionThrottleMs;

    if (rolledOver || throttleElapsed) {
      const nextProjections = new Map<string, LiveAnchorProjection>();
      for (const anchor of st.committedAnchors) {
        if (anchor.lifecycleState === 'ARCHIVED') {
          continue;
        }
        nextProjections.set(anchor.anchorId, projectAnchorLiveO1(anchor.committedState, st.liveAcc));
      }
      st.latestProjections = nextProjections;
      st.lastProjectionEmitMs = nowMs;
      st.projectionEmitCount += 1;
      return true;
    }

    return false;
  }

  /**
   * Backward-compatible wrapper consuming `TradierStreamTick` in O(1).
   */
  public ingestTradierTick(tick: TradierStreamTick): boolean {
    if (tick.event !== 'trade' && tick.event !== 'timesale') {
      return false;
    }
    return this.ingestLiveTradeTick({
      symbol: tick.symbol,
      price: tick.price,
      size: tick.size,
      asOfUtcSec: tick.asOfUtcSec,
      ...(tick.sessionPhase !== undefined ? { sessionPhase: tick.sessionPhase } : {}),
      source: 'TRADIER_WS',
    });
  }

  private resolveAnchorEffectiveBands(
    st: MutableSymbolAvwapRuntimeState,
    item: CommittedInstitutionalAnchorState,
    cleanOrIv: number | null,
  ): {
    readonly effectiveState: WelfordState;
    readonly vwap: number;
    readonly bands: HybridBandSnapshot;
  } | null {
    const proj = st.latestProjections.get(item.anchorId);
    const effectiveState = proj !== undefined ? proj.state : item.committedState;
    const out = getWelfordOutput(effectiveState);
    if (!Number.isFinite(out.vwap) || out.vwap <= 0) {
      return null;
    }
    const welfordSd = Number.isFinite(out.stdDev) && out.stdDev >= 0 ? out.stdDev : 0;
    const bands = computeHybridBands({
      avwapMu: out.vwap,
      welfordSd,
      orIvXern20dDec: cleanOrIv ?? item.orIvXern20dDec,
      elapsedTradingDays: item.elapsedTradingDays,
      tau0: 2.0,
    });
    return { effectiveState, vwap: out.vwap, bands };
  }

  private resolvePrimaryAnchorPrice(
    st: MutableSymbolAvwapRuntimeState,
    spot: number,
    atr14: number,
    timeframe: AvwapTimeframe,
  ): { readonly anchor: CommittedInstitutionalAnchorState | null; readonly avwapPrice: number } {
    const budget = DEFAULT_MULTI_TIMEFRAME_AVWAP_CONFIG.visualBudgetByTimeframe[timeframe];
    const eligible = st.committedAnchors
      .filter((anchor) => {
        if (anchor.lifecycleState === 'ARCHIVED' || isBlockedNegativeControl(anchor.family)) {
          return false;
        }
        const rule = getAvwapFamilyPolicyRule(anchor.family, DEFAULT_AVWAP_CONTEXT_POLICY);
        return rule !== undefined && rule.enabledByDefault;
      })
      .map((anchor) => {
        const proj = st.latestProjections.get(anchor.anchorId);
        const avwap =
          proj !== undefined && Number.isFinite(proj.avwap)
            ? proj.avwap
            : getWelfordOutput(anchor.committedState).vwap;
        const distAtr =
          Number.isFinite(avwap) && Number.isFinite(spot) && Number.isFinite(atr14) && atr14 > 0
            ? Math.abs(spot - avwap) / atr14
            : Number.POSITIVE_INFINITY;
        return { anchor, avwap, distAtr };
      })
      .filter((item) => Number.isFinite(item.avwap) && item.avwap > 0 && isTopDownWithinBound(item.distAtr, timeframe))
      .sort((a, b) => b.anchor.iass.scoreConservative - a.anchor.iass.scoreConservative);

    const budgeted = eligible.slice(0, budget);
    const chosen = budgeted[0] ?? eligible[0];
    if (chosen !== undefined) {
      return { anchor: chosen.anchor, avwapPrice: chosen.avwap };
    }
    return { anchor: null, avwapPrice: Number.isFinite(spot) && spot > 0 ? spot : Number.NaN };
  }

  private resolveEffectiveGexFields(
    st: MutableSymbolAvwapRuntimeState,
    ctx: SymbolMarketContextSnapshot,
  ): OratsStrikesGexFallbackSummary {
    if (st.marketProfile === 'BYMA_LITE') {
      return {
        netGex: null,
        callWallStrike: null,
        putWallStrike: null,
        zeroGamma: null,
      };
    }
    const needsFallback =
      ctx.netGex === null ||
      !Number.isFinite(ctx.netGex) ||
      ctx.callWallStrike === null ||
      ctx.putWallStrike === null ||
      ctx.zeroGamma === null;
    if (!needsFallback || st.catalystBundle === null || st.catalystBundle.strikes.length === 0) {
      return {
        netGex: ctx.netGex,
        callWallStrike: ctx.callWallStrike,
        putWallStrike: ctx.putWallStrike,
        zeroGamma: ctx.zeroGamma,
      };
    }
    const strikesGex = computeOratsStrikesGexSummary(st.catalystBundle.strikes, ctx.spot);
    return {
      netGex:
        ctx.netGex !== null && Number.isFinite(ctx.netGex)
          ? ctx.netGex
          : strikesGex.netGex,
      callWallStrike: ctx.callWallStrike ?? strikesGex.callWallStrike,
      putWallStrike: ctx.putWallStrike ?? strikesGex.putWallStrike,
      zeroGamma: ctx.zeroGamma ?? strikesGex.zeroGamma,
    };
  }

  /**
   * Returns synchronous confluence context + rich institutional anchors (`anchors[]`, series, hybrid bands)
   * ready for `UsSnapshotResponseDto` (never throws or awaits I/O).
   */
  public getSnapshotContext(
    rawSymbol: string,
    timeframe: AvwapTimeframe = '1D',
  ): InstitutionalAvwapSnapshotDto | null {
    const symbol = rawSymbol.trim().toUpperCase();
    const st = this.states.get(symbol);
    if (st === undefined || st.marketContext === null) {
      return null;
    }
    const ctx = st.marketContext;
    if (!Number.isFinite(ctx.spot) || ctx.spot <= 0 || !Number.isFinite(ctx.atr14) || ctx.atr14 <= 0) {
      return null;
    }

    const derivativesSupported = st.marketProfile !== 'BYMA_LITE';
    const rawCleanOrIv = derivativesSupported ? (st.catalystBundle?.cores?.orIvXern20dDec ?? null) : null;
    const cleanOrIv =
      rawCleanOrIv !== null && Number.isFinite(rawCleanOrIv) && rawCleanOrIv > 0
        ? rawCleanOrIv
        : null;

    // 1. Resolve primary eligible anchor, center, polarity, and its exact sigmaHybrid BEFORE confluence
    const { anchor, avwapPrice } = this.resolvePrimaryAnchorPrice(st, ctx.spot, ctx.atr14, timeframe);
    if (!Number.isFinite(avwapPrice) || avwapPrice <= 0) {
      return null;
    }

    const primaryResolved =
      anchor !== null ? this.resolveAnchorEffectiveBands(st, anchor, cleanOrIv) : null;
    const resolvedCenter = primaryResolved !== null ? primaryResolved.vwap : avwapPrice;
    const resolvedPolarity: AvwapPolarity = anchor?.polarity ?? 'NEUTRAL';
    const resolvedSigmaHybrid =
      primaryResolved !== null &&
      Number.isFinite(primaryResolved.bands.sigmaHybrid) &&
      primaryResolved.bands.sigmaHybrid > 0
        ? primaryResolved.bands.sigmaHybrid
        : undefined;

    const gexFields = this.resolveEffectiveGexFields(st, ctx);
    const effectiveSpyIv = ctx.spyIv30dDec ?? this.getCachedSpyIv30dDec();
    const effectiveContango = derivativesSupported
      ? this.getCachedSummaryContango(symbol, ctx.contango)
      : null;

    const confluence = computeConfluenceContext({
      avwapPrice: resolvedCenter,
      spotPrice: ctx.spot,
      atr14: ctx.atr14,
      polarity: resolvedPolarity,
      derivativesSupported,
      hasEligibleAnchor: anchor !== null,
      netGex: gexFields.netGex,
      dollarVol20d: ctx.dollarVol20d,
      callWall: gexFields.callWallStrike,
      putWall: gexFields.putWallStrike,
      zeroGamma: gexFields.zeroGamma,
      vpPoc: ctx.vpPoc,
      vpVah: ctx.vpVah,
      vpVal: ctx.vpVal,
      vpHvns: ctx.vpHvns,
      vpLvns: ctx.vpLvns,
      cvdAbsorptionScore: ctx.cvdAbsorptionScore,
      cvdDirectionalAlignment: ctx.cvdDirectionalAlignment,
      bucketRvolZ: ctx.bucketRvolZ,
      contango: effectiveContango,
      spyIv30dDec: effectiveSpyIv,
      ...(resolvedSigmaHybrid !== undefined ? { sigmaHybrid: resolvedSigmaHybrid } : {}),
      extraDegradationFlags: st.degradationFlags,
    });

    const budget = DEFAULT_MULTI_TIMEFRAME_AVWAP_CONFIG.visualBudgetByTimeframe[timeframe];

    const formatFamilyLabel = (family: AvwapAnchorFamily): string => {
      switch (family) {
        case 'CALENDAR_YTD':
          return 'Año (YTD)';
        case 'CALENDAR_QTD':
          return 'Trimestre (QTD)';
        case 'EARNINGS_BLOWOUT':
          return 'Earnings Blowout';
        case 'VOLUME_CLIMAX':
          return 'Clímax Volumen';
        case 'BREAKAWAY_GAP':
          return 'Breakaway Gap';
        case 'MACRO_SHOCK':
          return 'Shock Macro';
        case 'SWING_CAUSAL':
          return 'Swing Causal';
        case 'SESSION_VWAP':
          return 'Sesión RTH';
        default:
          return family;
      }
    };

    const rawDtos: InstitutionalAvwapAnchorSnapshotDto[] = [];
    for (const item of st.committedAnchors) {
      if (item.lifecycleState === 'ARCHIVED' || isBlockedNegativeControl(item.family)) {
        continue;
      }
      const rule = getAvwapFamilyPolicyRule(item.family, DEFAULT_AVWAP_CONTEXT_POLICY);
      if (rule === undefined || !rule.enabledByDefault) {
        continue;
      }

      const resolvedItem =
        anchor !== null && item.anchorId === anchor.anchorId && primaryResolved !== null
          ? primaryResolved
          : this.resolveAnchorEffectiveBands(st, item, cleanOrIv);
      if (resolvedItem === null) {
        continue;
      }

      const { vwap, bands } = resolvedItem;
      const distanceAtr = (ctx.spot - vwap) / ctx.atr14;
      const zScorePath =
        Number.isFinite(bands.sigmaHybrid) && bands.sigmaHybrid > 0
          ? (ctx.spot - vwap) / bands.sigmaHybrid
          : null;

      const series: InstitutionalAvwapCurvePoint[] = item.dailyCheckpoints.map((cp) => ({
        time: cp.time,
        value: cp.mean,
      }));
      const includePrimaryBands = rawDtos.length === 0;
      let bandSeries: InstitutionalAvwapBandSeries | undefined;
      if (includePrimaryBands && item.dailyCheckpoints.length > 0) {
        const u1: InstitutionalAvwapCurvePoint[] = [];
        const l1: InstitutionalAvwapCurvePoint[] = [];
        const u2: InstitutionalAvwapCurvePoint[] = [];
        const l2: InstitutionalAvwapCurvePoint[] = [];
        const u25: InstitutionalAvwapCurvePoint[] = [];
        const l25: InstitutionalAvwapCurvePoint[] = [];
        const orIvForItem = cleanOrIv ?? item.orIvXern20dDec;
        for (let cpIdx = 0; cpIdx < item.dailyCheckpoints.length; cpIdx += 1) {
          const cp = item.dailyCheckpoints[cpIdx];
          if (cp === undefined) continue;
          const cpVar = Math.max(0, cp.m2 / cp.cumWeight);
          const cpSd = Number.isFinite(cpVar) ? Math.sqrt(cpVar) : 0;
          const bPt = computeHybridBands({
            avwapMu: cp.mean,
            welfordSd: cpSd,
            orIvXern20dDec: orIvForItem,
            elapsedTradingDays: cpIdx,
            tau0: 2.0,
          });
          if (Number.isFinite(bPt.upper1)) u1.push({ time: cp.time, value: bPt.upper1 });
          if (Number.isFinite(bPt.lower1)) l1.push({ time: cp.time, value: bPt.lower1 });
          if (Number.isFinite(bPt.upper2)) u2.push({ time: cp.time, value: bPt.upper2 });
          if (Number.isFinite(bPt.lower2)) l2.push({ time: cp.time, value: bPt.lower2 });
          if (Number.isFinite(bPt.upper2_5)) u25.push({ time: cp.time, value: bPt.upper2_5 });
          if (Number.isFinite(bPt.lower2_5)) l25.push({ time: cp.time, value: bPt.lower2_5 });
        }
        bandSeries = { upper1: u1, lower1: l1, upper2: u2, lower2: l2, upper2_5: u25, lower2_5: l25 };
      }

      const visible =
        rawDtos.length < budget && isTopDownWithinBound(Math.abs(distanceAtr), timeframe);

      rawDtos.push({
        anchorId: item.anchorId,
        id: item.anchorId,
        family: item.family,
        category: item.family,
        polarity: item.polarity,
        label: formatFamilyLabel(item.family),
        anchorDate: item.anchorDate,
        anchorTimeSec: item.anchorTimeSec,
        anchorTsSec: item.anchorTimeSec,
        anchorTsMs: item.anchorTimeSec * 1_000,
        avwap: vwap,
        distanceAtr: finiteDtoNumber(distanceAtr),
        zScorePath,
        lifecycleState: item.lifecycleState,
        lifecycle: item.lifecycleState,
        visibleOnChart: visible,
        pinchPartnerId: item.pinchPartnerId,
        decayReasons: item.decayReasons,
        cohortSurvival: item.cohortSurvival,
        floatIsNonPit: item.floatIsNonPit,
        orIvXern20dDec: cleanOrIv ?? item.orIvXern20dDec,
        elapsedTradingDays: item.elapsedTradingDays,
        preWindowSeed: null,
        dailyCheckpoints: item.dailyCheckpoints,
        series,
        ...(bandSeries !== undefined ? { bandSeries } : {}),
        iass: {
          scoreConservative: item.iass.scoreConservative,
          scoreAvailable: finiteDtoNumber(item.iass.scoreAvailable),
          scoreRenormalized: item.iass.scoreRenormalized,
          dataCoverage: finiteDtoNumber(item.iass.dataCoverage),
          applicableCoverage: finiteDtoNumber(item.iass.applicableCoverage),
          systemCoverage: finiteDtoNumber(item.iass.systemCoverage),
          manskiWorstCaseBounds: item.iass.manskiWorstCaseBounds,
          pillarScores: item.iass.pillarScores,
          tier: item.iass.tier,
        },
        bands: {
          upper1: finiteDtoNumber(bands.upper1),
          lower1: finiteDtoNumber(bands.lower1),
          upper2: finiteDtoNumber(bands.upper2),
          lower2: finiteDtoNumber(bands.lower2),
          upper2_5: finiteDtoNumber(bands.upper2_5),
          lower2_5: finiteDtoNumber(bands.lower2_5),
          sigmaHybrid: finiteDtoNumber(bands.sigmaHybrid),
          bandSource: bands.bandSource,
        },
        degradationFlags: confluence.flags,
      });

      if (rawDtos.length >= 8) {
        break;
      }
    }

    return {
      role: confluence.role,
      polarity: confluence.polarity,
      derivativesSupported: confluence.derivativesSupported,
      wApplicableBounce: finiteDtoNumber(confluence.wApplicableBounce),
      wApplicableBreakout: finiteDtoNumber(confluence.wApplicableBreakout),
      wObservedBounce: finiteDtoNumber(confluence.wObservedBounce),
      wObservedBreakout: finiteDtoNumber(confluence.wObservedBreakout),
      bounceApplicableCoverage: finiteDtoNumber(confluence.bounceApplicableCoverage),
      bounceSystemCoverage: finiteDtoNumber(confluence.bounceSystemCoverage),
      breakoutApplicableCoverage: finiteDtoNumber(confluence.breakoutApplicableCoverage),
      breakoutSystemCoverage: finiteDtoNumber(confluence.breakoutSystemCoverage),
      bounceConfluenceScore: finiteDtoNumber(confluence.bounceConfluenceScore),
      breakoutConfluenceScore: finiteDtoNumber(confluence.breakoutConfluenceScore),
      netGexNormalizedG: finiteDtoNumber(confluence.netGexNormalizedG),
      g0DollarVolScale: finiteDtoNumber(confluence.g0DollarVolScale),
      gammaRegime: confluence.gammaRegime,
      volRegime: confluence.volRegime,
      meanReversionContextActive: confluence.meanReversionContextActive,
      alignedLevels: confluence.alignedLevels,
      spatialKernels: {
        callWall: finiteDtoNumber(confluence.spatialKernels.callWall),
        putWall: finiteDtoNumber(confluence.spatialKernels.putWall),
        zeroGamma: finiteDtoNumber(confluence.spatialKernels.zeroGamma),
        vpPoc: finiteDtoNumber(confluence.spatialKernels.vpPoc),
        vpVah: finiteDtoNumber(confluence.spatialKernels.vpVah),
        vpVal: finiteDtoNumber(confluence.spatialKernels.vpVal),
        vpHvnMax: finiteDtoNumber(confluence.spatialKernels.vpHvnMax),
        vpLvnMax: finiteDtoNumber(confluence.spatialKernels.vpLvnMax),
      },
      hazardFlags: confluence.hazardFlags,
      flags: confluence.flags,
      bounceMultiplier: finiteDtoNumber(confluence.bounceMultiplier),
      breakoutMultiplier: finiteDtoNumber(confluence.breakoutMultiplier),
      timeframe,
      anchors: rawDtos,
      opexResetMarkerDates: [],
      degradationFlags: [...st.degradationFlags].sort(),
    };
  }

  /**
   * Builds compact `UsOptionsAvwapContextExportPayload` strictly following `DEFAULT_AVWAP_CONTEXT_POLICY`.
   */
  public getOptionsExportPayload(
    rawSymbol: string,
    timeframe: AvwapTimeframe = '1D',
  ): UsOptionsAvwapContextExportPayload | null {
    const symbol = rawSymbol.trim().toUpperCase();
    const st = this.states.get(symbol);
    if (st === undefined || st.marketContext === null || st.committedAnchors.length === 0) {
      return null;
    }
    const ctx = st.marketContext;
    const derivativesSupported = st.marketProfile !== 'BYMA_LITE';
    const budget = DEFAULT_MULTI_TIMEFRAME_AVWAP_CONFIG.visualBudgetByTimeframe[timeframe];
    const orIvXern = derivativesSupported ? (st.catalystBundle?.cores?.orIvXern20dDec ?? null) : null;
    const cleanOrIv = orIvXern !== null && Number.isFinite(orIvXern) && orIvXern > 0 ? orIvXern : null;
    const effectiveSpyIv = ctx.spyIv30dDec ?? this.getCachedSpyIv30dDec();
    const effectiveContango = derivativesSupported
      ? this.getCachedSummaryContango(symbol, ctx.contango)
      : null;

    const sorted = st.committedAnchors
      .slice()
      .filter((a) => !isBlockedNegativeControl(a.family) && getAvwapFamilyPolicyRule(a.family)?.enabledByDefault === true)
      .sort((a, b) => b.iass.scoreConservative - a.iass.scoreConservative);

    const anchors: InstitutionalAvwapAnchor[] = [];
    const mergedFlags = new Set<AvwapDegradationFlag>(st.degradationFlags);
    const gexFields = this.resolveEffectiveGexFields(st, ctx);

    for (let idx = 0; idx < sorted.length; idx += 1) {
      const a = sorted[idx];
      if (a === undefined) continue;
      const resolvedItem = this.resolveAnchorEffectiveBands(st, a, cleanOrIv);
      if (resolvedItem === null) {
        continue;
      }
      const { effectiveState, vwap, bands } = resolvedItem;

      const distAtr =
        Number.isFinite(ctx.spot) && Number.isFinite(ctx.atr14) && ctx.atr14 > 0
          ? Math.abs(ctx.spot - vwap) / ctx.atr14
          : Number.NaN;
      const visible = idx < budget && (Number.isNaN(distAtr) || isTopDownWithinBound(distAtr, timeframe));

      const sigmaHybridArg =
        Number.isFinite(bands.sigmaHybrid) && bands.sigmaHybrid > 0 ? bands.sigmaHybrid : undefined;

      const confluence = computeConfluenceContext({
        avwapPrice: vwap,
        spotPrice: ctx.spot,
        atr14: ctx.atr14,
        polarity: a.polarity,
        derivativesSupported,
        hasEligibleAnchor: true,
        netGex: gexFields.netGex,
        dollarVol20d: ctx.dollarVol20d,
        callWall: gexFields.callWallStrike,
        putWall: gexFields.putWallStrike,
        zeroGamma: gexFields.zeroGamma,
        vpPoc: ctx.vpPoc,
        vpVah: ctx.vpVah,
        vpVal: ctx.vpVal,
        vpHvns: ctx.vpHvns,
        vpLvns: ctx.vpLvns,
        cvdAbsorptionScore: ctx.cvdAbsorptionScore,
        cvdDirectionalAlignment: ctx.cvdDirectionalAlignment,
        bucketRvolZ: ctx.bucketRvolZ,
        contango: effectiveContango,
        spyIv30dDec: effectiveSpyIv,
        ...(sigmaHybridArg !== undefined ? { sigmaHybrid: sigmaHybridArg } : {}),
        extraDegradationFlags: st.degradationFlags,
      });
      for (const fl of confluence.flags) {
        mergedFlags.add(fl);
      }

      anchors.push({
        anchorId: a.anchorId,
        symbol,
        role: 'INSTITUTIONAL_CONTEXT_ONLY',
        family: a.family,
        policyTier: a.policyTier,
        empiricalGateStatus: a.empiricalGateStatus,
        polarity: a.polarity,
        anchorTimeSec: a.anchorTimeSec,
        activatedTimeSec: a.activatedTimeSec,
        availableAtUtcSec: a.availableAtUtcSec,
        lifecycleState: a.lifecycleState,
        visibleOnChart: visible,
        pinchPartnerId: a.pinchPartnerId,
        moments: fromWelfordState(effectiveState, 'PEBAY_EXACT_1M'),
        bands,
        iass: a.iass,
        confluence,
        distanceToSpotAtr: distAtr,
        degradationFlags: confluence.flags,
      });
    }

    return {
      role: 'INSTITUTIONAL_CONTEXT_ONLY',
      policyVersion: DEFAULT_AVWAP_CONTEXT_POLICY.policyVersion,
      timeframe,
      activeAnchors: anchors,
      opexResetMarkerDates: [], // POST_OPEX reset marker disabled by default in policy
      degradationFlags: [...mergedFlags].sort(),
    };
  }

  public getSymbolDiagnostics(rawSymbol: string): SymbolAvwapDiagnostics {
    const st = this.getOrCreateState(rawSymbol);
    const projRecord: Record<string, LiveAnchorProjection> = {};
    for (const [k, v] of st.latestProjections.entries()) {
      projRecord[k] = v;
    }
    return {
      symbol: st.symbol,
      marketProfile: st.marketProfile,
      dirty: st.dirty,
      lastAdjustmentRevision: st.lastAdjustmentRevision,
      committedAnchors: st.committedAnchors,
      liveAccumulator: st.liveAcc,
      latestProjections: projRecord,
      projectionEmitCount: st.projectionEmitCount,
      minuteRolloverCommits: st.minuteRolloverCommits,
      degradationFlags: st.degradationFlags,
    };
  }
}
