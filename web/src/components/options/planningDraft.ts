import type { BuilderLeg } from './optionsDerived';
import type { MapGoal, PricedLeg } from './engine';

export type Structure = { name: string; legs: BuilderLeg[] };
export interface PlanningDraft extends Structure {
  manual: boolean;
  pending: Structure | null;
  goal: MapGoal;
  timing: 'vto' | 'antes';
  targetDate?: number;
  budget: number;
  customBudget: boolean;
  ivShift: number;
  ratePct?: number;
}
export type PlanningBook = Readonly<Record<string, PlanningDraft>>;

export function emptyDraft(isUS: boolean): PlanningDraft {
  return {
    goal: { mode: 'precio', price: null, range: null, move: null },
    timing: 'vto', budget: isUS ? 2500 : 250000, customBudget: false,
    legs: [], name: '', manual: false, pending: null, ivShift: 0,
  };
}

export function draftKey(canonicalUnderlying: string, expiryCode: string): string {
  return JSON.stringify([canonicalUnderlying, expiryCode]);
}

export function proposalLegs(legs: readonly PricedLeg[], units: number): BuilderLeg[] {
  return legs.map((leg, i) => ({
    id: 'proposal-' + i,
    side: leg.side > 0 ? 'Compra' : 'Venta',
    type: leg.type === 'C' ? 'Call' : 'Put',
    strike: leg.K,
    qty: leg.ratio * units,
    premium: leg.premium,
    iv: leg.iv * 100,
    delta: leg.delta,
    theta: leg.thetaDay,
    expiryCode: leg.expiryCode,
    expiryLabel: leg.expiryLabel,
    days: leg.days,
  }));
}

export type DraftAction =
  | { type: 'edit'; legs: BuilderLeg[] }
  | { type: 'offer'; structure: Structure }
  | { type: 'replace' | 'keep' };

export function reviseStructure(draft: PlanningDraft, action: DraftAction): PlanningDraft {
  switch (action.type) {
    case 'edit':
      return { ...draft, legs: action.legs, manual: action.legs.length > 0, name: 'Edición manual', pending: null };
    case 'offer':
      if (!action.structure.legs.length) return draft;
      return draft.manual
        ? { ...draft, pending: action.structure }
        : { ...draft, ...action.structure, manual: false, pending: null };
    case 'replace':
      return draft.pending ? { ...draft, ...draft.pending, manual: false, pending: null } : draft;
    case 'keep':
      return { ...draft, pending: null };
  }
}

/** Budgets are whole units of the selected currency. Never parse punctuation as a digit separator. */
export function parseCapital(text: string, minimum: number): number {
  const value = Number(text);
  return /^\d+$/.test(text) && Number.isSafeInteger(value) && value >= minimum ? value : Number.NaN;
}

/** A missing sensitivity cannot be substituted with an assumed contract delta. */
export function hedgeSize(delta: number, sensitivity: number): number {
  if (!Number.isFinite(delta) || !Number.isFinite(sensitivity) || sensitivity <= 0) return Number.NaN;
  const units = Math.round(Math.abs(delta) / sensitivity);
  return Number.isSafeInteger(units) && units > 0 ? units : Number.NaN;
}
