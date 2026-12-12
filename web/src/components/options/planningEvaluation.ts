import type { Evaluation, Market, OptionExerciseStyle } from './engine';
import {
  builderVolatility,
  createBuilderPayoff,
  projectBuilderPayoff,
  type BuilderLeg,
} from './optionsDerived';

/** The map needs a payoff, without assigning an artificial strategy family to a manual edit. */
export type PlanningEvaluation = Pick<Evaluation,
  | 'cash' | 'commission' | 'maxGain' | 'maxLoss' | 'zones' | 'breakevens'
  | 'pop' | 'popHist' | 'gainAtTarget' | 'daysLeft' | 'pnl' | 'pnlAt'
>;

/** Quantities include every selected lot or share. The chart must use one unit. */
export function evaluatePlanningLegs(
  mkt: Market,
  legs: readonly BuilderLeg[],
  target: number,
  elapsed: number,
  ivShift: number,
  ratePct: number,
  dividendYield: number,
  exerciseStyle: OptionExerciseStyle,
  atmIvDec = Number.NaN,
  historicalVolDec = Number.NaN,
): PlanningEvaluation | null {
  const { spot, days, expiryCode } = mkt;
  if (!legs.length || !Number.isFinite(spot) || spot <= 0 || !Number.isFinite(days) || days < 0 ||
      !Number.isFinite(elapsed) || elapsed < 0 || elapsed > days) return null;
  for (const leg of legs) {
    if (!Number.isFinite(leg.premium) || leg.premium < 0 || !Number.isInteger(leg.qty) || leg.qty <= 0) return null;
    if (leg.type === 'Subyacente') continue;
    if (!Number.isFinite(leg.strike) || leg.strike <= 0) return null;
    // Unlabelled options belong to this expiry. Calendars require an explicit later expiry.
    if (leg.expiryCode !== undefined && leg.expiryCode !== expiryCode) {
      if (!leg.expiryCode || leg.days === undefined || !Number.isFinite(leg.days) || leg.days <= days) return null;
    } else if (leg.days !== undefined && leg.days !== days) return null;
  }
  const rate = Number.isFinite(ratePct) && ratePct > -100 ? Math.log1p(ratePct / 100) : Number.NaN;
  const { netCash, totalCommission, pnlAtDaysLeft } = createBuilderPayoff(
    legs, days, ivShift, rate, dividendYield, exerciseStyle,
  );
  const pnlAt = (price: number, when: number) =>
    Number.isFinite(when) && when >= 0 && when <= days ? pnlAtDaysLeft(price, days - when) : Number.NaN;
  const pnl = (price: number) => pnlAt(price, elapsed);
  if (!Number.isFinite(pnl(spot))) return null;
  const volatility = builderVolatility(legs, ivShift, atmIvDec);
  return {
    cash: netCash,
    commission: totalCommission,
    ...projectBuilderPayoff(legs, pnl, spot, days, elapsed, rate, dividendYield, volatility, historicalVolDec),
    gainAtTarget: Number.isFinite(target) && target > 0 ? pnl(target) : Number.NaN,
    daysLeft: days - elapsed,
    pnl,
    pnlAt,
  };
}
