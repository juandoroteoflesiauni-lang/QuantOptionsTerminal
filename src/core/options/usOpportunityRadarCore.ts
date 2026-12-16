import type { V22PromotedBundleStatus } from '../volatility/context/v22PromotedBridge.js';
import { V22_PRODUCTION_SYMBOL_LEVELS } from '../volatility/context/v22PromotedSymbolLevels.js';
import type { V22VrpRegime } from '../volatility/v22PromotedEngine.js';

export const US_RADAR_UNIVERSE_SYMBOLS: readonly string[] = Object.freeze(
  Object.keys(V22_PRODUCTION_SYMBOL_LEVELS).sort(),
);

const ONE_DOLLAR_LIQUID_ETFS = new Set(['SPY', 'QQQ', 'IWM', 'DIA', 'XLF', 'XLK']);
const DEFAULT_ACCOUNT_BUDGET_USD = 10_000;
const DEFAULT_MAX_RISK_PCT = 0.15;
const MAX_MKT_WIDTH_VOL = 0.08;
const TIGHT_MKT_WIDTH_VOL = 0.03;
const CONTANGO_SENTINEL_ABS_MAX = 1e6;

export type UsRadarPlaybook =
  | 'SHORT_VRP_DEFINED'
  | 'LONG_CONVEXITY'
  | 'EVENT_VOL'
  | 'STRESS_INVERTED'
  | 'NEUTRAL_WAIT';

export type UsRadarAccountFit = 'FIT' | 'TIGHT' | 'TOO_WIDE_OR_ILLIQUID' | 'UNAVAILABLE';

export type UsRadarSpotSource =
  | 'MASSIVE_WS'
  | 'MASSIVE_REST'
  | 'MASSIVE_PANEL'
  | 'ORATS_CORES'
  | 'UNAVAILABLE';

export type UsRadarSortField = 'vrpNetPts' | 'ivRank1y' | 'mktWidthVol' | 'earningsJumpPts' | 'symbol';

export interface UsRadarInputRow {
  readonly symbol: string;
  readonly spot: number | null;
  readonly spotSource: UsRadarSpotSource;
  readonly todayEtDate: string | null;
  readonly oratsCore: {
    readonly iv30d: number;
    readonly exErnIv30d: number;
    readonly iv10d: number;
    readonly contango: number;
    readonly mktWidthVol: number;
    readonly daysToNextErn: number;
    readonly earnDate: string | null;
    readonly divDate: string | null;
    readonly divAmt: number;
    readonly nextDiv: number;
    readonly betaToSpy: number;
    readonly riskFree30: number;
    readonly yieldRate: number;
    readonly stockPrice: number;
  } | null;
  readonly oratsIvRank: {
    readonly iv: number;
    readonly ivRank1m: number;
    readonly ivPct1m: number;
    readonly ivRank1y: number;
    readonly ivPct1y: number;
  } | null;
  readonly v22: {
    readonly status: V22PromotedBundleStatus | null;
    readonly regimeLabel: V22VrpRegime | null;
    readonly h5AnnualizedVol: number | null;
    readonly h5StalenessFlag: boolean | null;
  } | null;
}

export interface UsRadarRowEvaluation {
  readonly symbol: string;
  readonly spot: number;
  readonly spotSource: UsRadarSpotSource;
  readonly vrpNetPts: number;
  readonly vrpRegimeV22: V22VrpRegime;
  readonly v22AnnualizedVol5d: number;
  readonly iv30d: number;
  readonly exErnIv30d: number;
  readonly iv10d: number;
  readonly ivRank1m: number;
  readonly ivRank1y: number;
  readonly ivPct1y: number;
  readonly termContango: number;
  readonly earningsJumpPts: number;
  readonly daysToEarnings: number;
  readonly earnDate: string | null;
  readonly divDate: string | null;
  readonly daysToExDiv: number;
  readonly divAmt: number;
  readonly betaToSpy: number;
  readonly mktWidthVol: number;
  readonly estMinSpreadWidthUsd: number;
  readonly estMinSpreadRiskUsd: number;
  readonly accountFit10k: UsRadarAccountFit;
  readonly playbook: UsRadarPlaybook;
}

function finiteOrNaN(value: number | null | undefined): number {
  return value !== null && value !== undefined && Number.isFinite(value) ? value : Number.NaN;
}

/**
 * Applies the frozen ORATS quarantine rule (`sanitizeSummaryField` style):
 * any non-finite contango or sentinel magnitude `> 1e6` maps strictly to `NaN`.
 */
export function sanitizeOratsTermContango(raw: number | null | undefined): number {
  if (raw === null || raw === undefined || !Number.isFinite(raw) || Math.abs(raw) > CONTANGO_SENTINEL_ABS_MAX) {
    return Number.NaN;
  }
  return raw;
}

export function computeCivilDaysBetween(fromIsoDate: string | null | undefined, toIsoDate: string | null | undefined): number {
  if (!fromIsoDate || !toIsoDate) return Number.NaN;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fromIsoDate) || !/^\d{4}-\d{2}-\d{2}$/.test(toIsoDate)) {
    return Number.NaN;
  }
  const fromMs = Date.parse(`${fromIsoDate}T00:00:00Z`);
  const toMs = Date.parse(`${toIsoDate}T00:00:00Z`);
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) return Number.NaN;
  return Math.round((toMs - fromMs) / 86_400_000);
}

export function computeAccountFit10k(
  symbol: string,
  spot: number,
  mktWidthVol: number,
  accountBudgetUsd = DEFAULT_ACCOUNT_BUDGET_USD,
  maxRiskPctOfAccount = DEFAULT_MAX_RISK_PCT,
): {
  readonly fit: UsRadarAccountFit;
  readonly estMinSpreadWidthUsd: number;
  readonly estMinSpreadRiskUsd: number;
} {
  if (!Number.isFinite(spot) || spot <= 0 || !Number.isFinite(mktWidthVol) || mktWidthVol < 0) {
    return {
      fit: 'UNAVAILABLE',
      estMinSpreadWidthUsd: Number.NaN,
      estMinSpreadRiskUsd: Number.NaN,
    };
  }
  const maxRiskBudgetUsd = accountBudgetUsd * maxRiskPctOfAccount;
  const sym = symbol.trim().toUpperCase();
  const estMinSpreadWidthUsd =
    ONE_DOLLAR_LIQUID_ETFS.has(sym) || spot <= 200
      ? 1
      : spot <= 600
        ? 5
        : spot <= 1200
          ? 10
          : 20;
  const estMinSpreadRiskUsd = estMinSpreadWidthUsd * 100;

  if (mktWidthVol > MAX_MKT_WIDTH_VOL || estMinSpreadRiskUsd > maxRiskBudgetUsd) {
    return {
      fit: 'TOO_WIDE_OR_ILLIQUID',
      estMinSpreadWidthUsd,
      estMinSpreadRiskUsd,
    };
  }
  if (mktWidthVol <= TIGHT_MKT_WIDTH_VOL && estMinSpreadRiskUsd <= 500) {
    return {
      fit: 'FIT',
      estMinSpreadWidthUsd,
      estMinSpreadRiskUsd,
    };
  }
  return {
    fit: 'TIGHT',
    estMinSpreadWidthUsd,
    estMinSpreadRiskUsd,
  };
}

export function classifyRadarPlaybook(params: {
  readonly vrpRegimeV22: V22VrpRegime;
  readonly termContango: number;
  readonly daysToEarnings: number;
  readonly mktWidthVol: number;
  readonly accountFit10k: UsRadarAccountFit;
}): UsRadarPlaybook {
  const { vrpRegimeV22, termContango, daysToEarnings, mktWidthVol, accountFit10k } = params;
  if (vrpRegimeV22 === 'STRESS_INVERTED' || (Number.isFinite(termContango) && termContango < -0.05)) {
    return 'STRESS_INVERTED';
  }
  if (Number.isFinite(daysToEarnings) && daysToEarnings >= 0 && daysToEarnings <= 7) {
    return 'EVENT_VOL';
  }
  const liquidityAndBudgetOk =
    Number.isFinite(mktWidthVol) &&
    mktWidthVol >= 0 &&
    mktWidthVol <= MAX_MKT_WIDTH_VOL &&
    (accountFit10k === 'FIT' || accountFit10k === 'TIGHT');
  if (!liquidityAndBudgetOk) {
    return 'NEUTRAL_WAIT';
  }
  if (vrpRegimeV22 === 'ELEVATED_VRP') {
    return 'SHORT_VRP_DEFINED';
  }
  if (vrpRegimeV22 === 'COMPRESSED_VRP') {
    return 'LONG_CONVEXITY';
  }
  return 'NEUTRAL_WAIT';
}

export function evaluateUsOpportunityRadarRow(
  input: UsRadarInputRow,
  options?: {
    readonly accountBudgetUsd?: number;
    readonly maxRiskPctOfAccount?: number;
  },
): UsRadarRowEvaluation {
  const symbol = input.symbol.trim().toUpperCase();
  const core = input.oratsCore;
  const ivRank = input.oratsIvRank;

  const spotFromInput = finiteOrNaN(input.spot);
  const coreStockPrice = finiteOrNaN(core?.stockPrice);
  const spot = Number.isFinite(spotFromInput) && spotFromInput > 0
    ? spotFromInput
    : Number.isFinite(coreStockPrice) && coreStockPrice > 0
      ? coreStockPrice
      : Number.NaN;
  const spotSource: UsRadarSpotSource =
    Number.isFinite(spotFromInput) && spotFromInput > 0
      ? input.spotSource
      : Number.isFinite(coreStockPrice) && coreStockPrice > 0
        ? 'ORATS_CORES'
        : 'UNAVAILABLE';

  const iv30d = finiteOrNaN(core?.iv30d);
  const exErnIv30d = finiteOrNaN(core?.exErnIv30d);
  const iv10d = finiteOrNaN(core?.iv10d);
  const mktWidthVol = finiteOrNaN(core?.mktWidthVol);
  const termContango = sanitizeOratsTermContango(core?.contango);
  const daysToEarnings = finiteOrNaN(core?.daysToNextErn);
  const betaToSpy = finiteOrNaN(core?.betaToSpy);
  const divAmt = finiteOrNaN(core?.divAmt);
  const earnDate = core?.earnDate ?? null;
  const divDate = core?.divDate ?? null;
  const daysToExDiv = computeCivilDaysBetween(input.todayEtDate, divDate);

  const ivRank1m = finiteOrNaN(ivRank?.ivRank1m);
  const ivRank1y = finiteOrNaN(ivRank?.ivRank1y);
  const ivPct1y = finiteOrNaN(ivRank?.ivPct1y);

  const rawV22 = input.v22;
  const v22Usable =
    rawV22 !== null &&
    (rawV22.status === 'VALID' || rawV22.status === 'DEGRADED') &&
    rawV22.h5StalenessFlag !== true;
  const v22AnnualizedVol5d =
    rawV22 !== null &&
    v22Usable &&
    rawV22.h5AnnualizedVol !== null &&
    Number.isFinite(rawV22.h5AnnualizedVol) &&
    rawV22.h5AnnualizedVol > 0
      ? rawV22.h5AnnualizedVol
      : Number.NaN;
  const vrpRegimeV22: V22VrpRegime =
    rawV22 !== null && v22Usable && rawV22.regimeLabel ? rawV22.regimeLabel : 'UNAVAILABLE';

  const vrpNetPts =
    Number.isFinite(exErnIv30d) && Number.isFinite(v22AnnualizedVol5d)
      ? (exErnIv30d - v22AnnualizedVol5d) * 100
      : Number.NaN;
  const earningsJumpPts =
    Number.isFinite(iv10d) && Number.isFinite(exErnIv30d)
      ? (iv10d - exErnIv30d) * 100
      : Number.NaN;

  const fitInfo = computeAccountFit10k(
    symbol,
    spot,
    mktWidthVol,
    options?.accountBudgetUsd ?? DEFAULT_ACCOUNT_BUDGET_USD,
    options?.maxRiskPctOfAccount ?? DEFAULT_MAX_RISK_PCT,
  );
  const playbook = classifyRadarPlaybook({
    vrpRegimeV22,
    termContango,
    daysToEarnings,
    mktWidthVol,
    accountFit10k: fitInfo.fit,
  });

  return {
    symbol,
    spot,
    spotSource,
    vrpNetPts,
    vrpRegimeV22,
    v22AnnualizedVol5d,
    iv30d,
    exErnIv30d,
    iv10d,
    ivRank1m,
    ivRank1y,
    ivPct1y,
    termContango,
    earningsJumpPts,
    daysToEarnings,
    earnDate,
    divDate,
    daysToExDiv,
    divAmt,
    betaToSpy,
    mktWidthVol,
    estMinSpreadWidthUsd: fitInfo.estMinSpreadWidthUsd,
    estMinSpreadRiskUsd: fitInfo.estMinSpreadRiskUsd,
    accountFit10k: fitInfo.fit,
    playbook,
  };
}

export function sortUsRadarRows(
  rows: readonly UsRadarRowEvaluation[],
  sortBy: UsRadarSortField,
  direction: 'asc' | 'desc' = 'desc',
): UsRadarRowEvaluation[] {
  const dir = direction === 'asc' ? 1 : -1;
  return [...rows].sort((a, b) => {
    if (sortBy === 'symbol') {
      return a.symbol.localeCompare(b.symbol) * dir;
    }
    const va = a[sortBy];
    const vb = b[sortBy];
    const fa = Number.isFinite(va);
    const fb = Number.isFinite(vb);
    if (fa && !fb) return -1;
    if (!fa && fb) return 1;
    if (fa && fb && va !== vb) {
      return (va - vb) * dir;
    }
    return a.symbol.localeCompare(b.symbol);
  });
}
