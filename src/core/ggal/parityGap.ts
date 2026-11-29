/**
 * Motor 1 — Paridad Dual-Listing (GGAL BYMA 24hs/CI vs. ADR NASDAQ), Benchmark Soberano
 * (AL30/GD30), Calibración Causal Ornstein-Uhlenbeck AR(1), Detector EST/EDT y Predictor
 * Teórico de Apertura Pre-11:00 ART con Repricing de Opciones (Secciones 2 y 5.1).
 *
 * Funciones 100 % puras: cero red, cero E/S, cero UI y cero mutación de argumentos.
 */

import { evaluateCclContemporaneity, type CclTemporalValuation } from '../temporalFeedIntegrity.js';
import {
  DEFAULT_SETTLEMENT_TERM,
  evaluatePitMarketCalendar,
  resolveBymaScheduleWindow,
  type BymaCalendarDayStatus,
  type BymaScheduleEra,
  type MarketClosedReason,
  type PitCalendarOptions,
  type SettlementTerm,
} from '../pitCalendar.js';
import type { UsCalendarDayStatus } from '../usHistorical.js';
import type { AdrQuoteQualityMode, NormalizedAdrMarketData } from './adrQuoteIntegrity.js';
import { normCdf } from '../options/math.js';
import {
  greeksAmericanFiniteDiffOrAnalytical,
  priceAmericanBjerksund2002,
} from '../options/american.js';
import {
  greeksBymaAmericanBs02,
  priceBymaAmericanBs02,
  type BymaOptionEvalParams,
} from './volTriangle.js';
import {
  BYMA_FEE_SCHEDULE,
  type BymaFeeSchedule,
  computeBymaFeeRate,
  computeSettlementCalendarDays,
  computeUsEquityFeeRate,
  DAYS_PER_YEAR,
  DEFAULT_US_FEE_SCHEDULE,
  type DstMode,
  formatIsoUtcFromSec,
  GGAL_ADR_RATIO,
  isPositiveFinite,
  isValidUtcSec,
  quoteMid,
  quoteRelativeSpread,
  type BidAskQuote,
  type UsFeeSchedule,
} from './types.js';

export {
  DEFAULT_SETTLEMENT_TERM,
  evaluatePitMarketCalendar,
  resolveBymaScheduleWindow,
  type BymaCalendarDayStatus,
  type BymaScheduleEra,
  type MarketClosedReason,
  type PitCalendarOptions,
  type SettlementTerm,
};

export type SessionRegime =
  | 'BYMA_ONLY'
  | 'OVERLAP'
  | 'NASDAQ_SOLO_17_18'
  | 'PREMARKET_REPRICE'
  | 'CLOSED';

export type ParityGapSignal =
  | 'LONG_BYMA_SHORT_ADR'
  | 'SHORT_BYMA_LONG_ADR'
  | 'NEUTRAL'
  | 'STALE_DATA_LOCK';

export type BondBenchmarkWeighting = 'INVERSE_SPREAD_SQ' | 'VOLUME';

export interface SovereignBondCclQuote {
  readonly ticker: string;
  readonly ars24h: BidAskQuote;
  readonly usdC24h: BidAskQuote;
  /** Base nominal (p. ej. 100 VN). Debe coincidir entre ARS y USD-C o se ajusta linealmente. */
  readonly arsNominalBase?: number;
  readonly usdCNominalBase?: number;
  readonly nominalVolumeArs?: number;
}

export interface CausalSpreadObservation {
  readonly time: number;
  readonly cclGgal24h: number;
  readonly cclSovereign: number;
}

export interface OuCalibrationResult {
  readonly status: 'OK' | 'NO_DATA';
  readonly observationsUsed: number;
  readonly excludedFutureCount: number;
  readonly phi: number;
  readonly intercept: number;
  readonly kappaPerDay: number;
  readonly muLog: number;
  readonly halfLifeDays: number;
  readonly residualSigma: number;
  readonly eqSigma: number;
}

export interface PreOpenMacroPredictorInput {
  readonly bymaPrevClose24hArs: number;
  readonly adrPrev1700ArtUsd: number;
  readonly adrPreMarketVolume?: number;
  readonly adrExDividendUsd?: number;
  readonly bymaExDividendArs?: number;
  readonly prevDaySpreadLog1700?: number;
  readonly overnightDays?: number;
  readonly spyOvernightLogReturn?: number;
  readonly qqqOvernightLogReturn?: number;
  readonly vixOvernightLogChange?: number;
  /** Coeficientes explícitos para ponderación pre-market w_PM y proyección macro. */
  readonly params?: {
    readonly alpha0?: number;
    readonly alpha1SpreadWeight?: number;
    readonly alpha2VolumeWeight?: number;
    readonly betaSpy?: number;
    readonly betaQqq?: number;
    readonly gammaSpyCcl?: number;
    readonly gammaVixCcl?: number;
    readonly ivSensitivityToAdrReturn?: number;
  };
}

export interface LocalOptionPreOpenInput {
  readonly tickerByma: string;
  readonly prevCloseArs: number;
  readonly delta: number;
  readonly gamma: number;
  /** Vega por +1.00 de volatilidad anualizada (`∂V/∂σ`). */
  readonly vega: number;
  /** Theta anualizada estándar (`∂V/∂t = -∂V/∂T`). */
  readonly theta: number;
  /** Cambio esperado explícito de IV decimal; si se omite, usa `ivSensitivity * r_ADR_adj`. */
  readonly deltaImpliedVol?: number;
  /** Parámetros de repricing americano individual por strike (GFGC* / GFGV*). */
  readonly strikeArs?: number;
  readonly contractType?: 'call' | 'put';
  readonly timeToExpiryYears?: number;
  readonly iv?: number;
  readonly rateCont?: number;
  readonly dividendYield?: number;
  readonly projectedSpotArs?: number;
  readonly evalParamsPrev?: BymaOptionEvalParams;
  readonly evalParamsProjected?: BymaOptionEvalParams;
}

export interface IndividualOptionRepricingInput {
  readonly tickerByma: string;
  readonly prevSpotArs: number;
  readonly projectedSpotArs: number;
  readonly strikeArs: number;
  readonly contractType: 'call' | 'put';
  readonly timeToExpiryYears: number;
  readonly iv: number;
  readonly rateCont: number;
  readonly prevCloseArs: number;
  readonly dividendYield?: number;
  readonly deltaImpliedVol?: number;
  readonly dtYears?: number;
  readonly evalParamsPrev?: BymaOptionEvalParams;
  readonly evalParamsProjected?: BymaOptionEvalParams;
}

export type IndividualOptionBsmRepricingInput = IndividualOptionRepricingInput;

export interface PreOpenOptionRepricingItem {
  readonly tickerByma: string;
  readonly prevCloseArs: number;
  readonly fairOpenArs: number;
  readonly deltaRepricePct: number;
  readonly bsmFairPrevArs?: number;
  readonly bsmFairProjectedArs?: number;
  readonly strikeArs?: number;
  readonly deltaAtClose?: number;
  readonly gammaAtClose?: number;
}

export interface ParityGapInput {
  readonly asOfUtcSec: number;
  readonly data912TimestampSec: number;
  readonly massiveTimestampSec: number;
  readonly marketMode?: 'LIVE' | 'EOD_CIERRE';
  readonly maxData912StalenessSec?: number;
  readonly maxMassiveStalenessSec?: number;
  readonly maxSyncSkewSec?: number;
  readonly arHolidays?: readonly string[];
  readonly usHolidays?: readonly string[];
  readonly settlementTerm?: SettlementTerm;
  /** Override opcional de días calendario a liquidación 24hs AR y T+1 US. */
  readonly deltaAr1Days?: number;
  readonly deltaUs1Days?: number;
  readonly byma24h: BidAskQuote;
  readonly bymaCi?: BidAskQuote;
  readonly adr: BidAskQuote;
  readonly adrMarketData?: NormalizedAdrMarketData;
  readonly sofrRateAnnual: number;
  readonly caucionArsRateTna: number;
  readonly sovereignBonds: readonly SovereignBondCclQuote[];
  readonly bondWeighting?: BondBenchmarkWeighting;
  readonly spreadHistory: readonly CausalSpreadObservation[];
  readonly ouStepDays?: number;
  readonly minOuObservations?: number;
  readonly exitBandHalfWidthLog?: number;
  readonly closeHorizonDays?: number;
  readonly slippageLogCost?: number;
  readonly bymaFeeSchedule?: BymaFeeSchedule;
  readonly usFeeSchedule?: UsFeeSchedule;
  readonly notionalArsForFees?: number;
  readonly zEntryThreshold?: number;
  readonly minNetEdgeBps?: number;
  readonly maxHalfLifeDays?: number;
  readonly bymaPrevClose24hArs?: number;
  readonly preOpen?: PreOpenMacroPredictorInput;
  readonly preOpenOptions?: readonly LocalOptionPreOpenInput[];
}

export type ParityExecutableStatus =
  | 'EXECUTABLE_BILATERAL_L1'
  | 'INDICATIVE_ONLY_NO_ADR_BBO'
  | 'INDICATIVE_ONLY_NO_BYMA_BBO'
  | 'INDICATIVE_ONLY_NO_BOND_BBO'
  | 'EOD_REFERENCE_ONLY'
  | 'STALE_LOCKED'
  | 'UNAVAILABLE';

export interface ParityEvaluationSummary {
  readonly indicativeBasis: 'L1_MID' | 'LAST_TRADE' | 'EOD_CLOSE' | 'NONE';
  readonly executableStatus: ParityExecutableStatus;
  readonly actionableSignalAllowed: boolean;
  readonly blockedReason: string | null;
}

export interface ParityGapOutput {
  readonly cclTemporal: CclTemporalValuation;
  readonly timestampUtc: string;
  readonly asOfUtcSec: number;
  readonly sessionRegime: SessionRegime;
  readonly dstMode: DstMode;
  readonly deltaAr1Days: number;
  readonly deltaUs1Days: number;
  readonly feedStalenessSec: {
    readonly massive: number;
    readonly data912: number;
  };
  readonly spot: {
    readonly byma24hArs: number;
    readonly bymaCiArs: number;
    readonly adrMidUsd: number;
    readonly adrBidUsd: number;
    readonly adrAskUsd: number;
    readonly adrLastUsd: number;
    readonly adrSpreadUsd: number;
    readonly adrIndicativeUsd: number;
    readonly adrQuoteMode: AdrQuoteQualityMode;
    readonly adrIndicativeBasis: 'L1_MID' | 'LAST_TRADE' | 'EOD_CLOSE' | 'NONE';
    readonly fairBymaOpenArs: number;
    readonly fairAdrUsd: number;
    readonly gapPctVsPrevClose: number;
  };
  readonly ccl: {
    readonly cclGgal24h: number;
    readonly cclGgalCiTo24h: number;
    readonly cclAl30_24h: number;
    readonly cclGd30_24h: number;
    readonly cclSovereignBenchmark: number;
    readonly spreadLogBps: number;
    readonly ouMeanBps: number;
    readonly ouHalfLifeDays: number;
    readonly ouEqSigmaBps: number;
    readonly zScore: number;
    readonly netEdgeAfterCostsBps: number;
    readonly closeProbability5d: number;
  };
  readonly ouCalibration: OuCalibrationResult;
  readonly parityEvaluation: ParityEvaluationSummary;
  readonly signal: ParityGapSignal;
  readonly preOpenOptionRepricing: readonly PreOpenOptionRepricingItem[];
}

const DEFAULT_MAX_STALENESS_SEC = 20;
const DEFAULT_OU_STEP_DAYS = 1;
const DEFAULT_MIN_OU_OBS = 10;
const DEFAULT_CLOSE_HORIZON_DAYS = 5;
const DEFAULT_Z_THRESHOLD = 2.0;
const DEFAULT_MIN_EDGE_BPS = 30;
const DEFAULT_MAX_HALF_LIFE_DAYS = 5;
const DEFAULT_NOTIONAL_FOR_FEES = 1_000_000;

export interface SessionRegimeClassification {
  readonly sessionRegime: SessionRegime;
  readonly bymaScheduleEra: BymaScheduleEra;
  readonly settlementTerm: SettlementTerm;
  readonly dstMode: DstMode;
  readonly arDateKey: string;
  readonly nyDateKey: string;
  readonly bymaOpen: boolean;
  readonly nyOpen: boolean;
  readonly hasEffectiveOverlap: boolean;
  readonly inBymaPreMarket: boolean;
  readonly isArTradingDay: boolean;
  readonly isUsTradingDay: boolean;
  readonly isUsEarlyCloseDay: boolean;
  readonly bymaOpenMinutesArt: number;
  readonly bymaCloseMinutesArt: number;
  readonly usOpenMinutesEt: number;
  readonly usEffectiveCloseMinutesEt: number | null;
  readonly bymaCalendarStatus: BymaCalendarDayStatus;
  readonly usCalendarStatus: UsCalendarDayStatus;
  readonly bymaClosedReason: MarketClosedReason;
  readonly usClosedReason: MarketClosedReason;
  readonly isVerifiedSession: boolean;
}

export function classifySessionRegime(
  asOfUtcSec: number,
  arHolidays: readonly string[] = [],
  usHolidays: readonly string[] = [],
  settlementTermOrOptions?:
    | SettlementTerm
    | {
        readonly settlementTerm?: SettlementTerm;
        readonly assumeValidSessionWhenUnverified?: boolean;
      },
): SessionRegimeClassification {
  const settlementTerm: SettlementTerm =
    typeof settlementTermOrOptions === 'string'
      ? settlementTermOrOptions
      : (settlementTermOrOptions?.settlementTerm ?? DEFAULT_SETTLEMENT_TERM);
  const assumeValidSessionWhenUnverified =
    settlementTermOrOptions !== undefined && typeof settlementTermOrOptions !== 'string'
      ? settlementTermOrOptions.assumeValidSessionWhenUnverified === true
      : false;

  return evaluatePitMarketCalendar(asOfUtcSec, {
    arHolidays,
    usHolidays,
    settlementTerm,
    assumeValidSessionWhenUnverified,
  });
}

/**
 * Calibra el proceso Ornstein-Uhlenbeck discreto X_{t+dt} = phi * X_t + c + eps_t
 * sobre observaciones estrictamente causales (time <= asOfUtcSec).
 */
export function calibrateCausalOuAr1(
  observations: readonly CausalSpreadObservation[],
  asOfUtcSec: number,
  stepDays = DEFAULT_OU_STEP_DAYS,
  minObservations = DEFAULT_MIN_OU_OBS,
): OuCalibrationResult {
  const invalid: OuCalibrationResult = {
    status: 'NO_DATA',
    observationsUsed: 0,
    excludedFutureCount: 0,
    phi: Number.NaN,
    intercept: Number.NaN,
    kappaPerDay: Number.NaN,
    muLog: Number.NaN,
    halfLifeDays: Number.NaN,
    residualSigma: Number.NaN,
    eqSigma: Number.NaN,
  };

  if (!isValidUtcSec(asOfUtcSec) || !isPositiveFinite(stepDays) || observations.length === 0) {
    return invalid;
  }

  let excludedFutureCount = 0;
  const causal: { readonly time: number; readonly x: number }[] = [];
  for (const row of observations) {
    if (!isValidUtcSec(row.time)) {
      continue;
    }
    if (row.time > asOfUtcSec) {
      excludedFutureCount += 1;
      continue;
    }
    if (isPositiveFinite(row.cclGgal24h) && isPositiveFinite(row.cclSovereign)) {
      causal.push({ time: row.time, x: Math.log(row.cclGgal24h) - Math.log(row.cclSovereign) });
    }
  }

  causal.sort((a, b) => a.time - b.time);
  const nObs = causal.length;
  const nPairs = nObs - 1;
  if (nObs < minObservations || nPairs < 3) {
    return { ...invalid, observationsUsed: nObs, excludedFutureCount };
  }

  let sumX = 0;
  let sumY = 0;
  for (let i = 0; i < nPairs; i += 1) {
    const cur = causal[i];
    const next = causal[i + 1];
    if (cur === undefined || next === undefined) {
      return { ...invalid, observationsUsed: nObs, excludedFutureCount };
    }
    sumX += cur.x;
    sumY += next.x;
  }
  const meanX = sumX / nPairs;
  const meanY = sumY / nPairs;

  let covXY = 0;
  let varX = 0;
  for (let i = 0; i < nPairs; i += 1) {
    const cur = causal[i];
    const next = causal[i + 1];
    if (cur === undefined || next === undefined) {
      return { ...invalid, observationsUsed: nObs, excludedFutureCount };
    }
    const dx = cur.x - meanX;
    const dy = next.x - meanY;
    covXY += dx * dy;
    varX += dx * dx;
  }

  if (!isPositiveFinite(varX)) {
    return { ...invalid, observationsUsed: nObs, excludedFutureCount };
  }

  const phi = covXY / varX;
  const intercept = meanY - phi * meanX;
  if (!Number.isFinite(phi) || !Number.isFinite(intercept) || phi <= 0 || phi >= 1) {
    return {
      ...invalid,
      observationsUsed: nObs,
      excludedFutureCount,
      phi,
      intercept,
    };
  }

  let rss = 0;
  for (let i = 0; i < nPairs; i += 1) {
    const cur = causal[i];
    const next = causal[i + 1];
    if (cur === undefined || next === undefined) {
      return { ...invalid, observationsUsed: nObs, excludedFutureCount };
    }
    const resid = next.x - (phi * cur.x + intercept);
    rss += resid * resid;
  }
  const df = nPairs > 2 ? nPairs - 2 : nPairs;
  const residualSigma = Math.sqrt(rss / df);
  const kappaPerDay = -Math.log(phi) / stepDays;
  const muLog = intercept / (1 - phi);
  const halfLifeDays = Math.log(2) / kappaPerDay;
  const eqDenom = Math.sqrt(1 - phi * phi);
  const eqSigma = eqDenom > 0 ? residualSigma / eqDenom : Number.NaN;

  if (!Number.isFinite(kappaPerDay) || !isPositiveFinite(halfLifeDays) || !isPositiveFinite(eqSigma)) {
    return {
      ...invalid,
      observationsUsed: nObs,
      excludedFutureCount,
      phi,
      intercept,
    };
  }

  return {
    status: 'OK',
    observationsUsed: nObs,
    excludedFutureCount,
    phi,
    intercept,
    kappaPerDay,
    muLog,
    halfLifeDays,
    residualSigma,
    eqSigma,
  };
}

/**
 * Repricing teórico americano individual por base BYMA `GFGC*` / `GFGV*` (BS2002 + griegas FD americanas)
 * al proyectar `prevSpotArs -> projectedSpotArs` con tasa continua local, DTE e IV propia de cada strike.
 */
export function computeIndividualOptionRepricingAmerican(
  input: IndividualOptionRepricingInput,
): PreOpenOptionRepricingItem {
  const hasEvalParams =
    input.evalParamsPrev !== undefined && input.evalParamsProjected !== undefined;
  if (
    !isPositiveFinite(input.prevSpotArs) ||
    !isPositiveFinite(input.projectedSpotArs) ||
    !isPositiveFinite(input.strikeArs) ||
    !isPositiveFinite(input.timeToExpiryYears) ||
    !isPositiveFinite(input.iv) ||
    (!hasEvalParams && !Number.isFinite(input.rateCont)) ||
    !isPositiveFinite(input.prevCloseArs)
  ) {
    return {
      tickerByma: input.tickerByma,
      prevCloseArs: input.prevCloseArs,
      fairOpenArs: Number.NaN,
      deltaRepricePct: Number.NaN,
    };
  }

  const q = input.dividendYield !== undefined && Number.isFinite(input.dividendYield)
    ? input.dividendYield
    : 0;
  const dSigma = input.deltaImpliedVol !== undefined && Number.isFinite(input.deltaImpliedVol)
    ? input.deltaImpliedVol
    : 0;
  const dtYears = input.dtYears !== undefined && Number.isFinite(input.dtYears) && input.dtYears >= 0
    ? input.dtYears
    : 0;
  const nextT = Math.max(1e-6, input.timeToExpiryYears - dtYears);
  const nextIv = Math.max(0.01, input.iv + dSigma);

  const am0 =
    input.evalParamsPrev !== undefined
      ? priceBymaAmericanBs02(input.evalParamsPrev, input.strikeArs, input.iv, input.contractType)
      : priceAmericanBjerksund2002({
          spot: input.prevSpotArs,
          strike: input.strikeArs,
          timeToExpiry: input.timeToExpiryYears,
          rate: input.rateCont,
          dividendYield: q,
          volatility: input.iv,
          contractType: input.contractType,
        });
  const am1 =
    input.evalParamsProjected !== undefined
      ? priceBymaAmericanBs02(
          input.evalParamsProjected,
          input.strikeArs,
          nextIv,
          input.contractType,
        )
      : priceAmericanBjerksund2002({
          spot: input.projectedSpotArs,
          strike: input.strikeArs,
          timeToExpiry: nextT,
          rate: input.rateCont,
          dividendYield: q,
          volatility: nextIv,
          contractType: input.contractType,
        });
  const g0 =
    input.evalParamsPrev !== undefined
      ? greeksBymaAmericanBs02(input.evalParamsPrev, input.strikeArs, input.iv, input.contractType)
      : greeksAmericanFiniteDiffOrAnalytical(
          {
            spot: input.prevSpotArs,
            strike: input.strikeArs,
            timeToExpiry: input.timeToExpiryYears,
            rate: input.rateCont,
            dividendYield: q,
            volatility: input.iv,
            contractType: input.contractType,
          },
          { adaptiveSpotStep: false, deepAsymptotic: false },
        );

  if (!Number.isFinite(am0) || !Number.isFinite(am1)) {
    return {
      tickerByma: input.tickerByma,
      prevCloseArs: input.prevCloseArs,
      fairOpenArs: Number.NaN,
      deltaRepricePct: Number.NaN,
    };
  }

  const fairOpenArs = Math.max(0, input.prevCloseArs + (am1 - am0));
  const deltaRepricePct = ((fairOpenArs - input.prevCloseArs) / input.prevCloseArs) * 100;

  return {
    tickerByma: input.tickerByma,
    prevCloseArs: input.prevCloseArs,
    fairOpenArs,
    deltaRepricePct,
    bsmFairPrevArs: am0,
    bsmFairProjectedArs: am1,
    strikeArs: input.strikeArs,
    deltaAtClose: g0.delta,
    gammaAtClose: g0.gamma,
  };
}

/**
 * Alias de compatibilidad de firma pública que delega al motor americano canónico BYMA (BS2002).
 */
export function computeIndividualOptionRepricingBsm(
  input: IndividualOptionBsmRepricingInput,
): PreOpenOptionRepricingItem {
  return computeIndividualOptionRepricingAmerican(input);
}

function repricePreOpenOptionList(params: {
  readonly prevSpotArs: number;
  readonly fairBymaOpenArs: number;
  readonly overnightDays: number;
  readonly rAdrOvnAdj: number;
  readonly ivSensitivity: number;
  readonly options: readonly LocalOptionPreOpenInput[];
}): readonly PreOpenOptionRepricingItem[] {
  const { prevSpotArs, fairBymaOpenArs, overnightDays, rAdrOvnAdj, ivSensitivity, options } = params;
  if (!isPositiveFinite(prevSpotArs) || !isPositiveFinite(fairBymaOpenArs) || options.length === 0) {
    return [];
  }
  const dS = fairBymaOpenArs - prevSpotArs;
  const dtYears = Math.max(0, overnightDays) / DAYS_PER_YEAR;
  const repricing: PreOpenOptionRepricingItem[] = [];

  for (const opt of options) {
    const strikeArs = opt.strikeArs;
    const contractType = opt.contractType;
    const timeToExpiryYears = opt.timeToExpiryYears;
    const iv = opt.iv;

    const hasStructuralOptionSpec =
      strikeArs !== undefined ||
      contractType !== undefined ||
      timeToExpiryYears !== undefined ||
      iv !== undefined;

    if (hasStructuralOptionSpec) {
      if (
        strikeArs === undefined ||
        contractType === undefined ||
        timeToExpiryYears === undefined ||
        iv === undefined ||
        !isPositiveFinite(strikeArs) ||
        !isPositiveFinite(timeToExpiryYears) ||
        !isPositiveFinite(iv) ||
        !isPositiveFinite(opt.prevCloseArs)
      ) {
        repricing.push({
          tickerByma: opt.tickerByma,
          prevCloseArs: opt.prevCloseArs,
          fairOpenArs: Number.NaN,
          deltaRepricePct: Number.NaN,
        });
        continue;
      }

      const targetSpot =
        opt.projectedSpotArs !== undefined && isPositiveFinite(opt.projectedSpotArs)
          ? opt.projectedSpotArs
          : fairBymaOpenArs;
      const dSigma = opt.deltaImpliedVol ?? ivSensitivity * rAdrOvnAdj;
      const rateCont =
        opt.rateCont !== undefined && Number.isFinite(opt.rateCont) ? opt.rateCont : Number.NaN;
      repricing.push(
        computeIndividualOptionRepricingAmerican({
          tickerByma: opt.tickerByma,
          prevSpotArs,
          projectedSpotArs: targetSpot,
          strikeArs,
          contractType,
          timeToExpiryYears,
          iv,
          rateCont,
          prevCloseArs: opt.prevCloseArs,
          ...(opt.dividendYield !== undefined ? { dividendYield: opt.dividendYield } : {}),
          ...(opt.evalParamsPrev !== undefined ? { evalParamsPrev: opt.evalParamsPrev } : {}),
          ...(opt.evalParamsProjected !== undefined
            ? { evalParamsProjected: opt.evalParamsProjected }
            : {}),
          deltaImpliedVol: dSigma,
          dtYears,
        }),
      );
      continue;
    }

    if (
      !isPositiveFinite(opt.prevCloseArs) ||
      !Number.isFinite(opt.delta) ||
      !Number.isFinite(opt.gamma) ||
      !Number.isFinite(opt.vega) ||
      !Number.isFinite(opt.theta)
    ) {
      repricing.push({
        tickerByma: opt.tickerByma,
        prevCloseArs: opt.prevCloseArs,
        fairOpenArs: Number.NaN,
        deltaRepricePct: Number.NaN,
      });
      continue;
    }
    const dSigma = opt.deltaImpliedVol ?? ivSensitivity * rAdrOvnAdj;
    const dV =
      opt.delta * dS +
      0.5 * opt.gamma * dS * dS +
      opt.vega * dSigma +
      opt.theta * dtYears;
    const fairOpenArs = opt.prevCloseArs + dV;
    const deltaRepricePct = (dV / opt.prevCloseArs) * 100;
    repricing.push({
      tickerByma: opt.tickerByma,
      prevCloseArs: opt.prevCloseArs,
      fairOpenArs,
      deltaRepricePct,
    });
  }

  return repricing;
}

/**
 * Calcula precio teórico de apertura pre-11:00 ART y repricing individual por base (`BSM` o `Taylor`).
 */
export function computeBymaFairOpenAndReprice(
  preOpen: PreOpenMacroPredictorInput,
  ou: OuCalibrationResult,
  adrMidUsd: number,
  adrBidUsd: number,
  adrAskUsd: number,
  options: readonly LocalOptionPreOpenInput[] = [],
): {
  readonly fairBymaOpenArs: number;
  readonly repricing: readonly PreOpenOptionRepricingItem[];
} {
  if (
    !isPositiveFinite(preOpen.bymaPrevClose24hArs) ||
    !isPositiveFinite(preOpen.adrPrev1700ArtUsd) ||
    !isPositiveFinite(adrMidUsd)
  ) {
    return { fairBymaOpenArs: Number.NaN, repricing: [] };
  }

  const adrExDiv = preOpen.adrExDividendUsd ?? 0;
  const bymaExDiv = preOpen.bymaExDividendArs ?? 0;
  if (!Number.isFinite(adrExDiv) || adrExDiv < 0 || !Number.isFinite(bymaExDiv) || bymaExDiv < 0) {
    return { fairBymaOpenArs: Number.NaN, repricing: [] };
  }

  const numeratorAdr = adrMidUsd + adrExDiv;
  if (!isPositiveFinite(numeratorAdr)) {
    return { fairBymaOpenArs: Number.NaN, repricing: [] };
  }
  const rAdrOvnAdj = Math.log(numeratorAdr / preOpen.adrPrev1700ArtUsd);

  const p = preOpen.params;
  const alpha0 = p?.alpha0 ?? 0;
  const alpha1 = p?.alpha1SpreadWeight ?? 40;
  const alpha2 = p?.alpha2VolumeWeight ?? 0.35;
  const betaSpy = p?.betaSpy ?? 1.25;
  const betaQqq = p?.betaQqq ?? 0.25;
  const gammaSpyCcl = p?.gammaSpyCcl ?? 0;
  const gammaVixCcl = p?.gammaVixCcl ?? 0;
  const ivSens = p?.ivSensitivityToAdrReturn ?? 0;

  const spreadRel =
    Number.isFinite(adrAskUsd) && Number.isFinite(adrBidUsd) && adrAskUsd >= adrBidUsd
      ? (adrAskUsd - adrBidUsd) / adrMidUsd
      : Number.NaN;
  const pmVol = preOpen.adrPreMarketVolume ?? 0;
  if (!Number.isFinite(spreadRel) || !Number.isFinite(pmVol) || pmVol < 0) {
    return { fairBymaOpenArs: Number.NaN, repricing: [] };
  }

  const logit = alpha0 + alpha1 * spreadRel - alpha2 * Math.log(1 + pmVol);
  const wPm = 1 / (1 + Math.exp(logit));

  const rSpy = preOpen.spyOvernightLogReturn ?? 0;
  const rQqq = preOpen.qqqOvernightLogReturn ?? 0;
  const dVix = preOpen.vixOvernightLogChange ?? 0;
  if (!Number.isFinite(rSpy) || !Number.isFinite(rQqq) || !Number.isFinite(dVix)) {
    return { fairBymaOpenArs: Number.NaN, repricing: [] };
  }

  const rAdrEff = wPm * rAdrOvnAdj + (1 - wPm) * (betaSpy * rSpy + betaQqq * rQqq);

  const ovnDays = preOpen.overnightDays ?? 1;
  if (!Number.isFinite(ovnDays) || ovnDays < 0) {
    return { fairBymaOpenArs: Number.NaN, repricing: [] };
  }

  let ouCclDrift = 0;
  if (
    preOpen.prevDaySpreadLog1700 !== undefined &&
    Number.isFinite(preOpen.prevDaySpreadLog1700) &&
    ou.status === 'OK'
  ) {
    ouCclDrift =
      -(1 - Math.exp(-ou.kappaPerDay * ovnDays)) * (preOpen.prevDaySpreadLog1700 - ou.muLog);
  }
  const dCclOvn = ouCclDrift + gammaSpyCcl * rSpy + gammaVixCcl * dVix;
  const fairBymaOpenArs = preOpen.bymaPrevClose24hArs * Math.exp(rAdrEff + dCclOvn) - bymaExDiv;

  if (!isPositiveFinite(fairBymaOpenArs)) {
    return { fairBymaOpenArs: Number.NaN, repricing: [] };
  }

  const repricing = repricePreOpenOptionList({
    prevSpotArs: preOpen.bymaPrevClose24hArs,
    fairBymaOpenArs,
    overnightDays: ovnDays,
    rAdrOvnAdj,
    ivSensitivity: ivSens,
    options,
  });

  return { fairBymaOpenArs, repricing };
}

/**
 * Evaluador principal del Motor 1: Paridad Dual-Listing, Benchmark Soberano, OU causal y Gap Predictor.
 */
export function evaluateParityGap(input: ParityGapInput): ParityGapOutput {
  if (!isValidUtcSec(input.asOfUtcSec)) {
    throw new Error(`asOfUtcSec must be valid integer UTC seconds (got ${String(input.asOfUtcSec)})`);
  }

  const session = classifySessionRegime(
    input.asOfUtcSec,
    input.arHolidays ?? [],
    input.usHolidays ?? [],
    input.settlementTerm,
  );
  const arHolidaySet = new Set(input.arHolidays ?? []);
  const usHolidaySet = new Set(input.usHolidays ?? []);

  const deltaAr1Days =
    input.deltaAr1Days ?? computeSettlementCalendarDays(session.arDateKey, 1, arHolidaySet);
  const deltaUs1Days =
    input.deltaUs1Days ?? computeSettlementCalendarDays(session.nyDateKey, 1, usHolidaySet);

  const massiveStaleness = isValidUtcSec(input.massiveTimestampSec)
    ? input.asOfUtcSec - input.massiveTimestampSec
    : Number.NaN;
  const data912Staleness = isValidUtcSec(input.data912TimestampSec)
    ? input.asOfUtcSec - input.data912TimestampSec
    : Number.NaN;
  const syncSkew =
    isValidUtcSec(input.massiveTimestampSec) && isValidUtcSec(input.data912TimestampSec)
      ? Math.abs(input.data912TimestampSec - input.massiveTimestampSec)
      : Number.NaN;

  const maxD912 = input.maxData912StalenessSec ?? DEFAULT_MAX_STALENESS_SEC;
  const maxMassive = input.maxMassiveStalenessSec ?? DEFAULT_MAX_STALENESS_SEC;
  const maxSkew = input.maxSyncSkewSec ?? DEFAULT_MAX_STALENESS_SEC;

  const isEodMode = input.marketMode === 'EOD_CIERRE';
  const staleLocked =
    !isEodMode &&
    (!Number.isFinite(data912Staleness) ||
      !Number.isFinite(massiveStaleness) ||
      !Number.isFinite(syncSkew) ||
      data912Staleness < 0 ||
      massiveStaleness < 0 ||
      data912Staleness > maxD912 ||
      massiveStaleness > maxMassive ||
      syncSkew > maxSkew);

  const byma24hMid = quoteMid(input.byma24h);
  const byma24hIndicative = isPositiveFinite(byma24hMid)
    ? byma24hMid
    : input.byma24h.last !== undefined && isPositiveFinite(input.byma24h.last)
      ? input.byma24h.last
      : Number.NaN;
  const bymaCiMid = input.bymaCi !== undefined ? quoteMid(input.bymaCi) : Number.NaN;
  const bymaCiIndicative = isPositiveFinite(bymaCiMid)
    ? bymaCiMid
    : input.bymaCi?.last !== undefined && isPositiveFinite(input.bymaCi.last)
      ? input.bymaCi.last
      : Number.NaN;

  const adrData = input.adrMarketData;
  const adrBilateralFromQuote =
    isPositiveFinite(input.adr.bid) &&
    isPositiveFinite(input.adr.ask) &&
    input.adr.ask >= input.adr.bid;
  const adrMid = adrData !== undefined ? adrData.l1Book.mid : adrBilateralFromQuote ? quoteMid(input.adr) : Number.NaN;
  const adrBidUsd =
    adrData !== undefined
      ? adrData.l1Book.bid
      : isPositiveFinite(input.adr.bid) && (adrBilateralFromQuote || isPositiveFinite(input.adr.bid))
        ? input.adr.bid
        : Number.NaN;
  const adrAskUsd =
    adrData !== undefined
      ? adrData.l1Book.ask
      : isPositiveFinite(input.adr.ask) && (adrBilateralFromQuote || isPositiveFinite(input.adr.ask))
        ? input.adr.ask
        : Number.NaN;
  const adrLastUsd =
    adrData !== undefined
      ? adrData.trade.lastPrice
      : input.adr.last !== undefined && isPositiveFinite(input.adr.last)
        ? input.adr.last
        : Number.NaN;
  const adrSpreadUsd =
    adrData !== undefined
      ? adrData.l1Book.spreadUsd
      : adrBilateralFromQuote
        ? input.adr.ask - input.adr.bid
        : Number.NaN;
  const adrQuoteMode: AdrQuoteQualityMode =
    adrData !== undefined
      ? adrData.quoteMode
      : isEodMode
        ? isPositiveFinite(adrMid) || isPositiveFinite(adrLastUsd)
          ? 'EOD_CLOSE_REF'
          : 'UNAVAILABLE'
        : adrBilateralFromQuote
          ? 'LIVE_BID_ASK'
          : isPositiveFinite(adrBidUsd) !== isPositiveFinite(adrAskUsd)
            ? 'ONE_SIDED_QUOTE'
            : isPositiveFinite(adrLastUsd)
              ? 'LAST_ONLY'
              : 'UNAVAILABLE';
  const adrIndicativeUsd =
    adrData !== undefined
      ? adrData.indicativePriceUsd
      : isPositiveFinite(adrMid)
        ? adrMid
        : isPositiveFinite(adrLastUsd)
          ? adrLastUsd
          : Number.NaN;
  const adrIndicativeBasis: 'L1_MID' | 'LAST_TRADE' | 'EOD_CLOSE' | 'NONE' =
    adrData !== undefined
      ? adrData.indicativePriceBasis
      : isPositiveFinite(adrMid) && !isEodMode
        ? 'L1_MID'
        : isEodMode && isPositiveFinite(adrIndicativeUsd)
          ? 'EOD_CLOSE'
          : isPositiveFinite(adrIndicativeUsd)
            ? 'LAST_TRADE'
            : 'NONE';

  const cclTemporal = evaluateCclContemporaneity({
    byma: { price: byma24hIndicative, timeSec: input.data912TimestampSec },
    adr: { price: adrIndicativeUsd, timeSec: input.massiveTimestampSec },
    evaluationNowSec: input.asOfUtcSec,
    marketRegime: session.sessionRegime,
    isEodMode,
    ...(input.arHolidays !== undefined ? { arHolidays: input.arHolidays } : {}),
    ...(input.usHolidays !== undefined ? { usHolidays: input.usHolidays } : {}),
    ...(input.settlementTerm !== undefined ? { settlementTerm: input.settlementTerm } : {}),
    ...(input.maxSyncSkewSec === undefined ? {} : { maxAllowedSkewSec: input.maxSyncSkewSec }),
    ...(input.maxData912StalenessSec === undefined && input.maxMassiveStalenessSec === undefined
      ? {} : { maxLegAgeSec: Math.min(input.maxData912StalenessSec ?? Infinity, input.maxMassiveStalenessSec ?? Infinity) }),
  });

  let cclGgal24h = Number.NaN;
  let cclGgalCiTo24h = Number.NaN;
  if (
    isPositiveFinite(byma24hIndicative) &&
    isPositiveFinite(adrIndicativeUsd) &&
    Number.isFinite(input.sofrRateAnnual) &&
    Number.isFinite(deltaAr1Days) &&
    Number.isFinite(deltaUs1Days)
  ) {
    const deltaDiff = deltaAr1Days - deltaUs1Days;
    const sofrAdj = Math.exp(input.sofrRateAnnual * (deltaDiff / DAYS_PER_YEAR));
    cclGgal24h = (GGAL_ADR_RATIO * byma24hIndicative) / (adrIndicativeUsd * sofrAdj);

    if (isPositiveFinite(bymaCiIndicative) && Number.isFinite(input.caucionArsRateTna)) {
      const ciCarryFactor = 1 + input.caucionArsRateTna * (deltaAr1Days / DAYS_PER_YEAR);
      if (ciCarryFactor > 0) {
        cclGgalCiTo24h = (GGAL_ADR_RATIO * bymaCiIndicative * ciCarryFactor) / (adrIndicativeUsd * sofrAdj);
      }
    }
  }

  let cclAl30_24h = Number.NaN;
  let cclGd30_24h = Number.NaN;
  const bondEntries: {
    readonly ccl: number;
    readonly totalSpreadRel: number;
    readonly arsSpreadRel: number;
    readonly usdCSpreadRel: number;
    readonly volume: number;
  }[] = [];

  for (const bond of input.sovereignBonds) {
    const arsMid = quoteMid(bond.ars24h);
    const usdCMid = quoteMid(bond.usdC24h);
    const arsSpread = quoteRelativeSpread(bond.ars24h);
    const usdCSpread = quoteRelativeSpread(bond.usdC24h);
    const arsBase = bond.arsNominalBase ?? 100;
    const usdCBase = bond.usdCNominalBase ?? 100;
    if (
      !isPositiveFinite(arsMid) ||
      !isPositiveFinite(usdCMid) ||
      !Number.isFinite(arsSpread) ||
      !Number.isFinite(usdCSpread) ||
      !isPositiveFinite(arsBase) ||
      !isPositiveFinite(usdCBase)
    ) {
      continue;
    }
    const cclBond = (arsMid / arsBase) / (usdCMid / usdCBase);
    const upper = bond.ticker.trim().toUpperCase();
    if (upper === 'AL30') {
      cclAl30_24h = cclBond;
    } else if (upper === 'GD30') {
      cclGd30_24h = cclBond;
    }
    bondEntries.push({
      ccl: cclBond,
      totalSpreadRel: arsSpread + usdCSpread,
      arsSpreadRel: arsSpread,
      usdCSpreadRel: usdCSpread,
      volume: bond.nominalVolumeArs ?? Number.NaN,
    });
  }

  let cclSovereignBenchmark = Number.NaN;
  let avgBondArsSpread = Number.NaN;
  let avgBondUsdCSpread = Number.NaN;

  if (bondEntries.length > 0) {
    const useVol =
      input.bondWeighting === 'VOLUME' &&
      bondEntries.every((b) => isPositiveFinite(b.volume));
    let weightSum = 0;
    let weightedCcl = 0;
    let weightedArsSpread = 0;
    let weightedUsdCSpread = 0;

    for (const entry of bondEntries) {
      let w: number;
      if (useVol) {
        w = entry.volume;
      } else {
        const s = entry.totalSpreadRel;
        w = s > 0 ? 1 / (s * s) : 1;
      }
      weightSum += w;
      weightedCcl += w * entry.ccl;
      weightedArsSpread += w * entry.arsSpreadRel;
      weightedUsdCSpread += w * entry.usdCSpreadRel;
    }

    if (isPositiveFinite(weightSum)) {
      cclSovereignBenchmark = weightedCcl / weightSum;
      avgBondArsSpread = weightedArsSpread / weightSum;
      avgBondUsdCSpread = weightedUsdCSpread / weightSum;
    }
  }

  const ouCalibration = calibrateCausalOuAr1(
    input.spreadHistory,
    input.asOfUtcSec,
    input.ouStepDays ?? DEFAULT_OU_STEP_DAYS,
    input.minOuObservations ?? DEFAULT_MIN_OU_OBS,
  );

  let spreadLog = Number.NaN;
  let spreadLogBps = Number.NaN;
  let ouMeanBps = Number.NaN;
  let ouEqSigmaBps = Number.NaN;
  let zScore = Number.NaN;
  let netEdgeAfterCostsBps = Number.NaN;
  let closeProbability5d = Number.NaN;

  if (isPositiveFinite(cclGgal24h) && isPositiveFinite(cclSovereignBenchmark)) {
    spreadLog = Math.log(cclGgal24h) - Math.log(cclSovereignBenchmark);
    spreadLogBps = spreadLog * 10_000;
  }

  const bymaSpreadRel = quoteRelativeSpread(input.byma24h);
  const adrSpreadRel =
    adrData !== undefined
      ? adrData.l1Book.spreadRel
      : adrBilateralFromQuote
        ? quoteRelativeSpread(input.adr)
        : Number.NaN;
  const feeSchedule = input.bymaFeeSchedule ?? BYMA_FEE_SCHEDULE;
  const usSchedule = input.usFeeSchedule ?? DEFAULT_US_FEE_SCHEDULE;
  const notionalArs = input.notionalArsForFees ?? DEFAULT_NOTIONAL_FOR_FEES;
  const cBymaEq = computeBymaFeeRate(notionalArs, 'EQUITY', feeSchedule);
  const cBymaBond = computeBymaFeeRate(notionalArs, 'SOVEREIGN_BOND', feeSchedule);
  const cUsEqSell = isPositiveFinite(adrMid)
    ? computeUsEquityFeeRate(input.asOfUtcSec, adrMid, 'SELL', usSchedule)
    : Number.NaN;
  const slip = input.slippageLogCost ?? 0;

  if (ouCalibration.status === 'OK' && Number.isFinite(spreadLog)) {
    ouMeanBps = ouCalibration.muLog * 10_000;
    ouEqSigmaBps = ouCalibration.eqSigma * 10_000;
    zScore = (spreadLog - ouCalibration.muLog) / ouCalibration.eqSigma;

    if (
      !isEodMode &&
      Number.isFinite(bymaSpreadRel) &&
      Number.isFinite(adrSpreadRel) &&
      Number.isFinite(avgBondArsSpread) &&
      Number.isFinite(avgBondUsdCSpread) &&
      Number.isFinite(cBymaEq) &&
      Number.isFinite(cBymaBond) &&
      Number.isFinite(cUsEqSell) &&
      Number.isFinite(slip)
    ) {
      // Costo total de 4 patas: GGAL 24hs, ADR, Bono ARS, Bono USD-C (Sección 2.1)
      const totalFrictionLog =
        0.5 * bymaSpreadRel +
        0.5 * adrSpreadRel +
        0.5 * avgBondArsSpread +
        0.5 * avgBondUsdCSpread +
        cBymaEq +
        2 * cBymaBond +
        cUsEqSell +
        slip;
      netEdgeAfterCostsBps = (Math.abs(spreadLog - ouCalibration.muLog) - totalFrictionLog) * 10_000;
    }

    const horizonDays = input.closeHorizonDays ?? DEFAULT_CLOSE_HORIZON_DAYS;
    const thetaExit = input.exitBandHalfWidthLog ?? 0.5 * ouCalibration.eqSigma;
    if (isPositiveFinite(horizonDays) && isPositiveFinite(thetaExit)) {
      const expDecay = Math.exp(-ouCalibration.kappaPerDay * horizonDays);
      const mH = ouCalibration.muLog + (spreadLog - ouCalibration.muLog) * expDecay;
      const vH =
        ouCalibration.eqSigma * Math.sqrt(Math.max(0, 1 - Math.exp(-2 * ouCalibration.kappaPerDay * horizonDays)));
      if (isPositiveFinite(vH)) {
        const upperZ = (ouCalibration.muLog + thetaExit - mH) / vH;
        const lowerZ = (ouCalibration.muLog - thetaExit - mH) / vH;
        closeProbability5d = normCdf(upperZ) - normCdf(lowerZ);
      }
    }
  }

  let fairAdrUsd = Number.NaN;
  if (
    isPositiveFinite(byma24hIndicative) &&
    isPositiveFinite(cclSovereignBenchmark) &&
    Number.isFinite(input.sofrRateAnnual) &&
    Number.isFinite(deltaAr1Days) &&
    Number.isFinite(deltaUs1Days)
  ) {
    const sofrAdj = Math.exp(input.sofrRateAnnual * ((deltaAr1Days - deltaUs1Days) / DAYS_PER_YEAR));
    fairAdrUsd = (GGAL_ADR_RATIO * byma24hIndicative) / (cclSovereignBenchmark * sofrAdj);
  }

  let fairBymaOpenArs = Number.NaN;
  let preOpenOptionRepricing: readonly PreOpenOptionRepricingItem[] = [];
  if (
    input.preOpen !== undefined &&
    isPositiveFinite(adrMid) &&
    isPositiveFinite(adrBidUsd) &&
    isPositiveFinite(adrAskUsd) &&
    adrAskUsd >= adrBidUsd
  ) {
    const openRes = computeBymaFairOpenAndReprice(
      input.preOpen,
      ouCalibration,
      adrMid,
      adrBidUsd,
      adrAskUsd,
      input.preOpenOptions ?? [],
    );
    fairBymaOpenArs = openRes.fairBymaOpenArs;
    preOpenOptionRepricing = openRes.repricing;
  } else {
    if (
      isPositiveFinite(adrIndicativeUsd) &&
      isPositiveFinite(cclSovereignBenchmark) &&
      Number.isFinite(input.sofrRateAnnual) &&
      Number.isFinite(deltaAr1Days) &&
      Number.isFinite(deltaUs1Days)
    ) {
      const sofrAdj = Math.exp(input.sofrRateAnnual * ((deltaAr1Days - deltaUs1Days) / DAYS_PER_YEAR));
      fairBymaOpenArs = (adrIndicativeUsd * sofrAdj * cclSovereignBenchmark) / GGAL_ADR_RATIO;
    } else if (
      input.preOpen !== undefined &&
      isPositiveFinite(adrIndicativeUsd) &&
      isPositiveFinite(input.preOpen.bymaPrevClose24hArs) &&
      isPositiveFinite(input.preOpen.adrPrev1700ArtUsd)
    ) {
      fairBymaOpenArs =
        input.preOpen.bymaPrevClose24hArs * (adrIndicativeUsd / input.preOpen.adrPrev1700ArtUsd);
    }

    if (
      input.preOpen !== undefined &&
      (input.preOpenOptions?.length ?? 0) > 0 &&
      isPositiveFinite(input.preOpen.bymaPrevClose24hArs) &&
      isPositiveFinite(fairBymaOpenArs)
    ) {
      const adrNum = adrIndicativeUsd + (input.preOpen.adrExDividendUsd ?? 0);
      const rAdrOvnAdj =
        isPositiveFinite(adrNum) && isPositiveFinite(input.preOpen.adrPrev1700ArtUsd)
          ? Math.log(adrNum / input.preOpen.adrPrev1700ArtUsd)
          : 0;
      preOpenOptionRepricing = repricePreOpenOptionList({
        prevSpotArs: input.preOpen.bymaPrevClose24hArs,
        fairBymaOpenArs,
        overnightDays: input.preOpen.overnightDays ?? 1,
        rAdrOvnAdj,
        ivSensitivity: input.preOpen.params?.ivSensitivityToAdrReturn ?? 0,
        options: input.preOpenOptions ?? [],
      });
    }
  }

  const refPrevClose = input.bymaPrevClose24hArs ?? input.preOpen?.bymaPrevClose24hArs;
  const gapPctVsPrevClose =
    refPrevClose !== undefined && isPositiveFinite(refPrevClose) && isPositiveFinite(fairBymaOpenArs)
      ? ((fairBymaOpenArs - refPrevClose) / refPrevClose) * 100
      : Number.NaN;

  const bymaBilateralL1 =
    isPositiveFinite(input.byma24h.bid) &&
    isPositiveFinite(input.byma24h.ask) &&
    input.byma24h.ask >= input.byma24h.bid &&
    Number.isFinite(bymaSpreadRel);
  const adrBilateralL1 =
    adrData !== undefined
      ? adrData.l1Book.isBilateralExecutable && Number.isFinite(adrSpreadRel)
      : adrBilateralFromQuote && Number.isFinite(adrSpreadRel);
  const bondsBilateralL1 =
    bondEntries.length > 0 && Number.isFinite(avgBondArsSpread) && Number.isFinite(avgBondUsdCSpread);

  let executableStatus: ParityExecutableStatus;
  let blockedReason: string | null;
  if (staleLocked) {
    executableStatus = 'STALE_LOCKED';
    blockedReason = 'STALE_OR_DESYNCHRONIZED_FEEDS';
  } else if (isEodMode) {
    executableStatus = 'EOD_REFERENCE_ONLY';
    blockedReason = 'MARKET_EOD_REFERENCE_ONLY';
  } else if (!adrBilateralL1) {
    executableStatus = isPositiveFinite(adrIndicativeUsd) ? 'INDICATIVE_ONLY_NO_ADR_BBO' : 'UNAVAILABLE';
    blockedReason = isPositiveFinite(adrIndicativeUsd) ? 'ADR_NO_BILATERAL_L1_BBO' : 'ADR_UNAVAILABLE';
  } else if (!bymaBilateralL1) {
    executableStatus = isPositiveFinite(byma24hIndicative) ? 'INDICATIVE_ONLY_NO_BYMA_BBO' : 'UNAVAILABLE';
    blockedReason = isPositiveFinite(byma24hIndicative) ? 'BYMA_NO_BILATERAL_L1_BBO' : 'BYMA_UNAVAILABLE';
  } else if (!bondsBilateralL1) {
    executableStatus = 'INDICATIVE_ONLY_NO_BOND_BBO';
    blockedReason = 'BONDS_NO_BILATERAL_L1_BBO';
  } else {
    executableStatus = 'EXECUTABLE_BILATERAL_L1';
    blockedReason = null;
  }

  const actionableSignalAllowed = executableStatus === 'EXECUTABLE_BILATERAL_L1';
  const parityEvaluation: ParityEvaluationSummary = {
    indicativeBasis: adrIndicativeBasis,
    executableStatus,
    actionableSignalAllowed,
    blockedReason,
  };

  const zThreshold = input.zEntryThreshold ?? DEFAULT_Z_THRESHOLD;
  const minEdgeBps = input.minNetEdgeBps ?? DEFAULT_MIN_EDGE_BPS;
  const maxHalfLife = input.maxHalfLifeDays ?? DEFAULT_MAX_HALF_LIFE_DAYS;

  let signal: ParityGapSignal;
  if (staleLocked) {
    signal = 'STALE_DATA_LOCK';
  } else if (
    actionableSignalAllowed &&
    ouCalibration.status === 'OK' &&
    Number.isFinite(zScore) &&
    Number.isFinite(netEdgeAfterCostsBps) &&
    Math.abs(zScore) >= zThreshold &&
    netEdgeAfterCostsBps > minEdgeBps &&
    ouCalibration.halfLifeDays <= maxHalfLife
  ) {
    signal = zScore > 0 ? 'SHORT_BYMA_LONG_ADR' : 'LONG_BYMA_SHORT_ADR';
  } else {
    signal = 'NEUTRAL';
  }

  return {
    timestampUtc: formatIsoUtcFromSec(input.asOfUtcSec),
    asOfUtcSec: input.asOfUtcSec,
    sessionRegime: session.sessionRegime,
    dstMode: session.dstMode,
    deltaAr1Days,
    deltaUs1Days,
    feedStalenessSec: {
      massive: massiveStaleness,
      data912: data912Staleness,
    },
    spot: {
      byma24hArs: byma24hIndicative,
      bymaCiArs: bymaCiIndicative,
      adrMidUsd: adrMid,
      adrBidUsd,
      adrAskUsd,
      adrLastUsd,
      adrSpreadUsd,
      adrIndicativeUsd,
      adrQuoteMode,
      adrIndicativeBasis,
      fairBymaOpenArs,
      fairAdrUsd,
      gapPctVsPrevClose,
    },
    ccl: {
      cclGgal24h,
      cclGgalCiTo24h,
      cclAl30_24h,
      cclGd30_24h,
      cclSovereignBenchmark,
      spreadLogBps,
      ouMeanBps,
      ouHalfLifeDays: ouCalibration.halfLifeDays,
      ouEqSigmaBps,
      zScore,
      netEdgeAfterCostsBps,
      closeProbability5d,
    },
    cclTemporal: { ...cclTemporal, value: cclTemporal.cclQuality === 'MISSING_LEG' ? Number.NaN : cclGgal24h },
    ouCalibration,
    parityEvaluation,
    signal,
    preOpenOptionRepricing,
  };
}
