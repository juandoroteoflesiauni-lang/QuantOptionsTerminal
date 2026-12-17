import type { Micros } from './brokerContract.js';
import type { PortfolioPositionGreeksInput } from './portfolioGreeks.js';
import {
  priceAmericanBjerksund2002,
  priceAmericanCrrDiscrete,
} from '../options/american.js';
import { evaluateOptionAtExpiry, priceBsm } from '../options/blackScholes.js';

export const DEFAULT_STRESS_SPY_SHOCKS_PCT = [-0.05, -0.03, -0.01, 0, 0.01, 0.03, 0.05] as const;
export const DEFAULT_STRESS_IV_SHOCKS_PTS = [-5, 0, 5, 10] as const;
const DEFAULT_STRESS_MIN_IV = 0.005;
const MICROS_PER_USD_NUMBER = 1_000_000;

export interface StressPositionInput extends PortfolioPositionGreeksInput {
  readonly isStandard?: boolean;
}

export interface StressAccountBaselineInput {
  readonly cashBalanceMicros: Micros;
  readonly maintenanceMarginReqMicros: Micros;
  readonly allowLeaps?: boolean;
}

export interface PortfolioStressMatrixInput {
  readonly positions: readonly StressPositionInput[];
  readonly account: StressAccountBaselineInput;
  readonly mutedPositionIds?: ReadonlySet<string>;
  readonly draftPosition?: StressPositionInput | null;
  readonly spySpotShocksPct?: readonly number[];
  readonly ivShocksPts?: readonly number[];
  readonly minIv?: number;
}

export interface PortfolioStressCell {
  readonly spyShockPct: number;
  readonly ivShockPts: number;
  /** `NaN` when any active non-SPY position lacks finite `betaToSpy` (on `spyShockPct !== 0`) or lacks valid IV. */
  readonly totalPnlUsd: number;
  readonly coveredPnlUsd: number;
  readonly excessLiquidityPostShockMicros: Micros;
  readonly intradayMarginDeficitMicros: Micros;
  readonly finra4210DeficitActive: boolean;
}

export interface PortfolioStressMatrixResult {
  readonly coverageStatus: 'COMPLETE' | 'PARTIAL' | 'EMPTY';
  readonly activePositionsCount: number;
  readonly coveredPositionsCount: number;
  readonly missingBetaSymbols: readonly string[];
  readonly missingIvSymbols: readonly string[];
  readonly worstTotalPnlUsd: number;
  readonly cells: readonly PortfolioStressCell[];
}

export interface SpyBetaDeltaHedgeInput {
  readonly spyBetaWeightedDelta: number;
  /** Net delta in SPY share-equivalents per 1 lot of the candidate SPY defined-risk spread. */
  readonly hedgeSpreadDeltaSharesPerLot: number;
  readonly maxHedgeLots?: number;
}

export interface SpyBetaDeltaHedgeResult {
  readonly ok: boolean;
  readonly hedgeLots: number;
  readonly residualBetaDelta: number;
}

export type ThetaHarvestSignal = 'HARVEST_NOW' | 'WATCH_HARVEST' | 'HOLD';

export type ThetaHarvestReason =
  | 'CAPTURED_70PCT_LOW_REMAINING_ASYMMETRY'
  | 'AHEAD_OF_DECAY_SCHEDULE'
  | 'REMAINING_GAIN_NEAR_EXIT_FRICTION'
  | 'APPROACHING_HARVEST_ZONE'
  | 'ACTIVE_CARRY';

export interface ThetaHarvestComboInput {
  readonly strategyId: string;
  readonly entryCreditPerUnitMicros: Micros;
  readonly currentCloseDebitPerUnitMicros: Micros;
  readonly widthPerUnitMicros: Micros;
  readonly openQty: number;
  readonly multiplier?: number;
  readonly entryDteDays: number;
  readonly remainingDteDays: number;
  readonly netThetaDailyUsd: number;
  readonly estimatedExitFeesMicros: Micros;
}

export interface ThetaHarvestComboEvaluation {
  readonly strategyId: string;
  readonly creditCapturedPct: number;
  readonly dteElapsedPct: number;
  readonly remainingNetGainMicros: Micros;
  readonly remainingRiskMicros: Micros;
  readonly remainingGainToRiskRatio: number;
  readonly dailyThetaPer1kRemainingRiskUsd: number;
  readonly signal: ThetaHarvestSignal;
  readonly reason: ThetaHarvestReason;
}

function evaluatePositionUnitPrice(
  pos: StressPositionInput,
  spotEval: number,
  ivShiftPts: number,
  minIv: number,
): number {
  if (!Number.isFinite(spotEval) || spotEval <= 0) {
    return Number.NaN;
  }
  if (pos.assetClass === 'US_EQUITY') {
    return spotEval;
  }
  const strike = pos.strike;
  const tau = pos.timeToExpiryYears;
  const optionType = pos.optionType;
  if (
    strike === undefined ||
    !Number.isFinite(strike) ||
    strike <= 0 ||
    tau === undefined ||
    !Number.isFinite(tau) ||
    tau < 0 ||
    (optionType !== 'call' && optionType !== 'put')
  ) {
    return Number.NaN;
  }
  if (tau <= 1e-12) {
    return evaluateOptionAtExpiry(spotEval, strike, optionType);
  }
  const baseIv = pos.iv;
  if (baseIv === undefined || !Number.isFinite(baseIv) || baseIv <= 0) {
    return Number.NaN;
  }
  const effectiveIv = Math.max(minIv, baseIv + ivShiftPts / 100);
  const rate = pos.rate ?? 0;
  const dividendYield = pos.dividendYield ?? 0;
  if (!Number.isFinite(rate) || !Number.isFinite(dividendYield)) {
    return Number.NaN;
  }

  const style = pos.exerciseStyle ?? 'AMERICAN';
  if (style === 'EUROPEAN') {
    return priceBsm({
      spot: spotEval,
      strike,
      timeToExpiry: tau,
      rate,
      dividendYield,
      volatility: effectiveIv,
      contractType: optionType,
    });
  }

  if (pos.discreteDividends !== undefined && pos.discreteDividends.length > 0) {
    return priceAmericanCrrDiscrete({
      spot: spotEval,
      strike,
      timeToExpiry: tau,
      rate,
      dividendYield,
      volatility: effectiveIv,
      contractType: optionType,
      discreteDividends: pos.discreteDividends,
      ...(pos.crrSteps !== undefined ? { steps: pos.crrSteps } : {}),
    });
  }

  return priceAmericanBjerksund2002({
    spot: spotEval,
    strike,
    timeToExpiry: tau,
    rate,
    dividendYield,
    volatility: effectiveIv,
    contractType: optionType,
  });
}

function resolveEffectiveBeta(pos: StressPositionInput): number | null {
  if (pos.underlying.trim().toUpperCase() === 'SPY') {
    return 1.0;
  }
  if (pos.betaToSpy !== undefined && pos.betaToSpy !== null && Number.isFinite(pos.betaToSpy)) {
    return pos.betaToSpy;
  }
  return null;
}

/**
 * Pure multi-asset portfolio stress matrix (`SPY Beta x IV Shock`) with FINRA 4210
 * post-shock Excess Liquidity & Intraday Margin Deficit projection, mute/draft sandbox toggles,
 * and strict epistemic honesty (never fabricating `betaToSpy = 1.0` for missing non-SPY betas).
 */
export function evaluatePortfolioStressMatrix(
  input: PortfolioStressMatrixInput,
): PortfolioStressMatrixResult {
  const muted = input.mutedPositionIds ?? new Set<string>();
  const active: StressPositionInput[] = input.positions.filter((p) => !muted.has(p.id));
  if (input.draftPosition !== undefined && input.draftPosition !== null) {
    active.push(input.draftPosition);
  }

  const spyShocks = input.spySpotShocksPct ?? DEFAULT_STRESS_SPY_SHOCKS_PCT;
  const ivShocks = input.ivShocksPts ?? DEFAULT_STRESS_IV_SHOCKS_PTS;
  const minIv = input.minIv ?? DEFAULT_STRESS_MIN_IV;
  const cashMicros = input.account.cashBalanceMicros;
  const maintReqMicros = input.account.maintenanceMarginReqMicros;
  const allowLeaps = input.account.allowLeaps === true;

  if (active.length === 0) {
    const emptyCells: PortfolioStressCell[] = [];
    const el = cashMicros - maintReqMicros;
    const imd = el < 0n ? -el : 0n;
    for (const sShock of spyShocks) {
      for (const vShock of ivShocks) {
        emptyCells.push({
          spyShockPct: sShock,
          ivShockPts: vShock,
          totalPnlUsd: 0,
          coveredPnlUsd: 0,
          excessLiquidityPostShockMicros: el,
          intradayMarginDeficitMicros: imd,
          finra4210DeficitActive: el < 0n,
        });
      }
    }
    return {
      coverageStatus: 'EMPTY',
      activePositionsCount: 0,
      coveredPositionsCount: 0,
      missingBetaSymbols: [],
      missingIvSymbols: [],
      worstTotalPnlUsd: 0,
      cells: emptyCells,
    };
  }

  const missingBetaSymbols: string[] = [];
  const missingIvSymbols: string[] = [];
  const basePrices = new Map<string, number>();
  let coveredPositionsCount = 0;

  for (const pos of active) {
    const beta = resolveEffectiveBeta(pos);
    if (beta === null && !missingBetaSymbols.includes(pos.symbol)) {
      missingBetaSymbols.push(pos.symbol);
    }
    const basePrice = evaluatePositionUnitPrice(pos, pos.spot, 0, minIv);
    if (Number.isNaN(basePrice) && !missingIvSymbols.includes(pos.symbol)) {
      missingIvSymbols.push(pos.symbol);
    }
    basePrices.set(pos.id, basePrice);
    if (beta !== null && !Number.isNaN(basePrice)) {
      coveredPositionsCount += 1;
    }
  }

  const hasMissingBeta = missingBetaSymbols.length > 0;
  const hasMissingIv = missingIvSymbols.length > 0;
  const coverageStatus: 'COMPLETE' | 'PARTIAL' =
    coveredPositionsCount === active.length ? 'COMPLETE' : 'PARTIAL';

  const cells: PortfolioStressCell[] = [];
  let worstTotalPnlUsd = Number.POSITIVE_INFINITY;
  let anyNanTotal = false;

  for (const sShock of spyShocks) {
    for (const vShock of ivShocks) {
      let coveredPnlUsd = 0;
      let zeroSpotShockAllPnlUsd = 0;
      let cellComplete = true;
      let stockMvMicros = 0n;
      let loanMicros = 0n;

      for (const pos of active) {
        const bp = basePrices.get(pos.id) ?? Number.NaN;
        if (Number.isNaN(bp)) {
          cellComplete = false;
          continue;
        }
        const beta = resolveEffectiveBeta(pos);
        if (beta === null && sShock !== 0) {
          cellComplete = false;
          continue;
        }
        const effBeta = beta ?? 1.0;
        const shockedSpot = pos.spot * Math.max(0.01, 1 + effBeta * sShock);
        const sp = evaluatePositionUnitPrice(pos, shockedSpot, vShock, minIv);
        if (Number.isNaN(sp)) {
          cellComplete = false;
          continue;
        }

        const pnlPos = (sp - bp) * pos.signedQty * pos.multiplier;
        zeroSpotShockAllPnlUsd += pnlPos;
        if (beta !== null) {
          coveredPnlUsd += pnlPos;
        }

        const mvMicros = BigInt(Math.round(sp * pos.signedQty * pos.multiplier * MICROS_PER_USD_NUMBER));
        if (pos.assetClass === 'US_EQUITY') {
          stockMvMicros += mvMicros;
        } else if (
          allowLeaps &&
          pos.signedQty > 0 &&
          pos.isStandard !== false &&
          (pos.timeToExpiryYears ?? 0) * 365 > 270 &&
          mvMicros > 0n
        ) {
          loanMicros += (mvMicros * 25n) / 100n;
        }
      }

      let totalPnlUsd: number;
      if (!cellComplete || hasMissingIv) {
        totalPnlUsd = Number.NaN;
      } else if (!hasMissingBeta) {
        totalPnlUsd = coveredPnlUsd;
      } else if (sShock === 0) {
        totalPnlUsd = zeroSpotShockAllPnlUsd;
      } else {
        totalPnlUsd = Number.NaN;
      }

      if (Number.isNaN(totalPnlUsd)) {
        anyNanTotal = true;
      } else if (totalPnlUsd < worstTotalPnlUsd) {
        worstTotalPnlUsd = totalPnlUsd;
      }

      const elvAfter = cashMicros + stockMvMicros + loanMicros;
      const elAfter = elvAfter - maintReqMicros;
      const imdAfter = elAfter < 0n ? -elAfter : 0n;

      cells.push({
        spyShockPct: sShock,
        ivShockPts: vShock,
        totalPnlUsd,
        coveredPnlUsd,
        excessLiquidityPostShockMicros: elAfter,
        intradayMarginDeficitMicros: imdAfter,
        finra4210DeficitActive: elAfter < 0n,
      });
    }
  }

  return {
    coverageStatus,
    activePositionsCount: active.length,
    coveredPositionsCount,
    missingBetaSymbols,
    missingIvSymbols,
    worstTotalPnlUsd: anyNanTotal ? Number.NaN : worstTotalPnlUsd,
    cells,
  };
}

function roundPositiveHalfEven(value: number): number {
  const floorVal = Math.floor(value);
  const frac = value - floorVal;
  if (Math.abs(frac - 0.5) <= 1e-12) {
    return floorVal % 2 === 0 ? floorVal : floorVal + 1;
  }
  return Math.round(value);
}

/**
 * Computes integer defined-risk SPY vertical lots required to neutralize portfolio `spyBetaWeightedDelta`.
 */
export function computeSpyBetaDeltaHedge(
  input: SpyBetaDeltaHedgeInput,
): SpyBetaDeltaHedgeResult {
  const betaDelta = input.spyBetaWeightedDelta;
  const perLotDelta = input.hedgeSpreadDeltaSharesPerLot;
  const maxLots = input.maxHedgeLots ?? 50;

  if (
    !Number.isFinite(betaDelta) ||
    !Number.isFinite(perLotDelta) ||
    perLotDelta === 0 ||
    !Number.isSafeInteger(maxLots) ||
    maxLots < 1
  ) {
    return { ok: false, hedgeLots: 0, residualBetaDelta: Number.NaN };
  }

  const rawLots = -betaDelta / perLotDelta;
  if (rawLots <= 0.5) {
    return { ok: true, hedgeLots: 0, residualBetaDelta: betaDelta };
  }
  const hedgeLots = Math.min(maxLots, roundPositiveHalfEven(rawLots));
  return {
    ok: true,
    hedgeLots,
    residualBetaDelta: betaDelta + hedgeLots * perLotDelta,
  };
}

/**
 * Evaluates open credit strategies for Theta-to-Remaining-Risk harvest readiness (`HARVEST_NOW`).
 */
export function evaluateThetaHarvestScanner(
  combos: readonly ThetaHarvestComboInput[],
): readonly ThetaHarvestComboEvaluation[] {
  return combos.map((combo) => {
    const mult = combo.multiplier ?? 100;
    const scale = BigInt(combo.openQty) * BigInt(mult);
    const maxGain = combo.entryCreditPerUnitMicros * scale;
    const maxLossInitial = (combo.widthPerUnitMicros - combo.entryCreditPerUnitMicros) * scale;
    const unrealized =
      (combo.entryCreditPerUnitMicros - combo.currentCloseDebitPerUnitMicros) * scale;
    const remGainGross = combo.currentCloseDebitPerUnitMicros * scale;
    const remGainNet = remGainGross - combo.estimatedExitFeesMicros;
    const remRisk = maxLossInitial + unrealized;

    const creditCapturedPct =
      maxGain > 0n ? (Number(unrealized) / Number(maxGain)) * 100 : Number.NaN;
    const dteElapsedPct =
      combo.entryDteDays > 0
        ? Math.max(
            0,
            Math.min(100, ((combo.entryDteDays - combo.remainingDteDays) / combo.entryDteDays) * 100),
          )
        : 100;
    const remainingGainToRiskRatio =
      remRisk > 0n ? Number(remGainNet) / Number(remRisk) : Number.NaN;
    const dailyThetaPer1kRemainingRiskUsd =
      remRisk > 0n && Number.isFinite(combo.netThetaDailyUsd)
        ? (combo.netThetaDailyUsd / (Number(remRisk) / MICROS_PER_USD_NUMBER)) * 1000
        : Number.NaN;

    let signal: ThetaHarvestSignal = 'HOLD';
    let reason: ThetaHarvestReason = 'ACTIVE_CARRY';

    if (creditCapturedPct >= 70 && remainingGainToRiskRatio < 0.15) {
      signal = 'HARVEST_NOW';
      reason = 'CAPTURED_70PCT_LOW_REMAINING_ASYMMETRY';
    } else if (
      creditCapturedPct >= 50 &&
      creditCapturedPct >= dteElapsedPct + 25 &&
      remainingGainToRiskRatio < 0.12
    ) {
      signal = 'HARVEST_NOW';
      reason = 'AHEAD_OF_DECAY_SCHEDULE';
    } else if (
      unrealized > combo.estimatedExitFeesMicros &&
      remGainGross <= (combo.estimatedExitFeesMicros * 5n) / 2n
    ) {
      signal = 'HARVEST_NOW';
      reason = 'REMAINING_GAIN_NEAR_EXIT_FRICTION';
    } else if (creditCapturedPct >= 50) {
      signal = 'WATCH_HARVEST';
      reason = 'APPROACHING_HARVEST_ZONE';
    }

    return {
      strategyId: combo.strategyId,
      creditCapturedPct,
      dteElapsedPct,
      remainingNetGainMicros: remGainNet,
      remainingRiskMicros: remRisk,
      remainingGainToRiskRatio,
      dailyThetaPer1kRemainingRiskUsd,
      signal,
      reason,
    };
  });
}
