/**
 * Pure 2-level OPRA WebSocket `Q.` subscription planner with non-evictable reference-counted pinning.
 *
 * Level 1 (`Pinned`): non-evictable contracts reference-counted by `ownerKey` (`POS:<id>`, `ORD:<id>`,
 *   `RULE:<id>`, `WALK:<id>`), soft alert above `200`, hard cap block above `950`.
 * Level 2 (`UI_LRU`): strictly LRU eviction across unpinned contracts within `operationalBudget - pinnedCount`
 *   (default operational budget `960`, leaving `40` transient slots under Massive's `1_000` hard cap).
 */

export const OPRA_HARD_SUBSCRIPTION_CAP = 1_000;
export const OPRA_OPERATIONAL_SUBSCRIPTION_BUDGET = 960;
export const OPRA_TRANSIENT_MARGIN_SLOTS = OPRA_HARD_SUBSCRIPTION_CAP - OPRA_OPERATIONAL_SUBSCRIPTION_BUDGET;
export const OPRA_PINNED_SOFT_ALERT_THRESHOLD = 200;
export const OPRA_PINNED_HARD_CAP = 950;

export interface OptionSubscriptionPlannerState {
  /** Level 1: contract -> immutable set of active owner keys (`refCount >= 1`). */
  readonly pinnedOwnersByContract: ReadonlyMap<string, ReadonlySet<string>>;
  /** Level 2: unpinned contracts ordered LRU-first (`[0]` oldest, `[len - 1]` most recent). */
  readonly uiLruOrder: readonly string[];
}

export interface OptionPlannerBudgetOptions {
  readonly operationalBudget?: number;
  readonly hardCap?: number;
  readonly pinnedSoftAlertThreshold?: number;
  readonly pinnedHardCap?: number;
  readonly maxNewCandidates?: number;
}

export type PinBlockReason = 'INVALID_OWNER_KEY' | 'PINNED_HARD_CAP_EXCEEDED';

export interface OptionPinMutationResult {
  readonly state: OptionSubscriptionPlannerState;
  readonly accepted: boolean;
  readonly blocked: boolean;
  readonly blockReason: PinBlockReason | null;
  readonly softAlert: boolean;
  readonly pinnedCount: number;
  readonly uiLruCount: number;
  readonly totalSubscribedCount: number;
  readonly availableUiSlots: number;
  readonly toSubscribe: readonly string[];
  readonly toUnsubscribe: readonly string[];
}

export interface OptionUiPlanResult {
  readonly state: OptionSubscriptionPlannerState;
  readonly softAlert: boolean;
  readonly pinnedCount: number;
  readonly uiLruCount: number;
  readonly totalSubscribedCount: number;
  readonly availableUiSlots: number;
  readonly toSubscribe: readonly string[];
  readonly toUnsubscribe: readonly string[];
}

export interface PinnedOptionContractEntry {
  readonly contract: string;
  readonly ownerKeys: readonly string[];
  readonly refCount: number;
}

export interface PinnedOptionContractsSnapshot {
  readonly hardCap: number;
  readonly operationalBudget: number;
  readonly pinnedSoftAlertThreshold: number;
  readonly pinnedHardCap: number;
  readonly pinnedCount: number;
  readonly uiLruCount: number;
  readonly totalSubscribedCount: number;
  readonly availableUiSlots: number;
  readonly softAlert: boolean;
  readonly atHardCap: boolean;
  readonly contracts: readonly PinnedOptionContractEntry[];
  readonly owners: Readonly<Record<string, readonly string[]>>;
}

export function createOptionSubscriptionPlannerState(): OptionSubscriptionPlannerState {
  return {
    pinnedOwnersByContract: new Map(),
    uiLruOrder: [],
  };
}

function normalizeContractList(contracts: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of contracts) {
    const clean = raw.trim().toUpperCase();
    if (clean !== '' && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

function clonePinnedMap(
  source: ReadonlyMap<string, ReadonlySet<string>>,
): Map<string, Set<string>> {
  const next = new Map<string, Set<string>>();
  for (const [contract, owners] of source.entries()) {
    next.set(contract, new Set(owners));
  }
  return next;
}

function resolveBudget(options: OptionPlannerBudgetOptions): {
  readonly hardCap: number;
  readonly operationalBudget: number;
  readonly softThreshold: number;
  readonly pinnedHardCap: number;
} {
  const hardCap =
    options.hardCap !== undefined && Number.isInteger(options.hardCap) && options.hardCap >= 1
      ? options.hardCap
      : OPRA_HARD_SUBSCRIPTION_CAP;
  const rawBudget =
    options.operationalBudget !== undefined &&
    Number.isInteger(options.operationalBudget) &&
    options.operationalBudget >= 1
      ? options.operationalBudget
      : OPRA_OPERATIONAL_SUBSCRIPTION_BUDGET;
  const operationalBudget = Math.min(hardCap, rawBudget);
  const softThreshold =
    options.pinnedSoftAlertThreshold !== undefined &&
    Number.isInteger(options.pinnedSoftAlertThreshold) &&
    options.pinnedSoftAlertThreshold >= 0
      ? options.pinnedSoftAlertThreshold
      : OPRA_PINNED_SOFT_ALERT_THRESHOLD;
  const rawPinnedCap =
    options.pinnedHardCap !== undefined &&
    Number.isInteger(options.pinnedHardCap) &&
    options.pinnedHardCap >= 0
      ? options.pinnedHardCap
      : OPRA_PINNED_HARD_CAP;
  const pinnedHardCap = Math.min(operationalBudget, rawPinnedCap);
  return { hardCap, operationalBudget, softThreshold, pinnedHardCap };
}

function trimUiLruToCapacity(
  uiLruOrder: readonly string[],
  availableUiSlots: number,
  protectedSet?: ReadonlySet<string>,
): { readonly kept: string[]; readonly evicted: string[] } {
  const targetSlots = Math.max(0, availableUiSlots);
  const excess = uiLruOrder.length - targetSlots;
  if (excess <= 0) {
    return { kept: [...uiLruOrder], evicted: [] };
  }
  const evicted: string[] = [];
  const kept: string[] = [];
  for (const contract of uiLruOrder) {
    if (evicted.length < excess && (protectedSet === undefined || !protectedSet.has(contract))) {
      evicted.push(contract);
    } else {
      kept.push(contract);
    }
  }
  // If protected contracts prevented reaching targetSlots, trim remaining oldest items strictly from UI_LRU.
  if (kept.length > targetSlots) {
    const stillExcess = kept.length - targetSlots;
    const extraEvicted = kept.splice(0, stillExcess);
    evicted.push(...extraEvicted);
  }
  return { kept, evicted };
}

/**
 * Pins contracts for `ownerKey` (`POS:...`, `ORD:...`, `RULE:...`, `WALK:...`).
 * Ref-counted, non-evictable, enforces soft alert `> 200` and atomic hard block `> 950`.
 */
export function pinOptionContracts(
  state: OptionSubscriptionPlannerState,
  ownerKey: string,
  contracts: readonly string[],
  options: OptionPlannerBudgetOptions = {},
): OptionPinMutationResult {
  const { operationalBudget, softThreshold, pinnedHardCap } = resolveBudget(options);
  const cleanOwner = ownerKey.trim();
  const currentPinnedCount = state.pinnedOwnersByContract.size;
  const currentUiCount = state.uiLruOrder.length;

  if (cleanOwner === '') {
    return {
      state,
      accepted: false,
      blocked: true,
      blockReason: 'INVALID_OWNER_KEY',
      softAlert: currentPinnedCount > softThreshold,
      pinnedCount: currentPinnedCount,
      uiLruCount: currentUiCount,
      totalSubscribedCount: currentPinnedCount + currentUiCount,
      availableUiSlots: Math.max(0, operationalBudget - currentPinnedCount),
      toSubscribe: [],
      toUnsubscribe: [],
    };
  }

  const normalized = normalizeContractList(contracts);
  let projectedNewPins = 0;
  for (const contract of normalized) {
    if (!state.pinnedOwnersByContract.has(contract)) {
      projectedNewPins += 1;
    }
  }
  if (currentPinnedCount + projectedNewPins > pinnedHardCap) {
    return {
      state,
      accepted: false,
      blocked: true,
      blockReason: 'PINNED_HARD_CAP_EXCEEDED',
      softAlert: currentPinnedCount > softThreshold,
      pinnedCount: currentPinnedCount,
      uiLruCount: currentUiCount,
      totalSubscribedCount: currentPinnedCount + currentUiCount,
      availableUiSlots: Math.max(0, operationalBudget - currentPinnedCount),
      toSubscribe: [],
      toUnsubscribe: [],
    };
  }

  const nextPinned = clonePinnedMap(state.pinnedOwnersByContract);
  const uiSet = new Set(state.uiLruOrder);
  const newlyPromotedFromUi = new Set<string>();
  const toSubscribe: string[] = [];

  for (const contract of normalized) {
    const existingOwners = nextPinned.get(contract);
    if (existingOwners !== undefined) {
      existingOwners.add(cleanOwner);
      continue;
    }
    nextPinned.set(contract, new Set([cleanOwner]));
    if (uiSet.has(contract)) {
      newlyPromotedFromUi.add(contract);
    } else {
      toSubscribe.push(contract);
    }
  }

  const remainingUi = state.uiLruOrder.filter((c) => !newlyPromotedFromUi.has(c) && !nextPinned.has(c));
  const nextPinnedCount = nextPinned.size;
  const availableUiSlots = Math.max(0, operationalBudget - nextPinnedCount);
  const { kept, evicted } = trimUiLruToCapacity(remainingUi, availableUiSlots);

  const nextState: OptionSubscriptionPlannerState = {
    pinnedOwnersByContract: nextPinned,
    uiLruOrder: kept,
  };

  return {
    state: nextState,
    accepted: true,
    blocked: false,
    blockReason: null,
    softAlert: nextPinnedCount > softThreshold,
    pinnedCount: nextPinnedCount,
    uiLruCount: kept.length,
    totalSubscribedCount: nextPinnedCount + kept.length,
    availableUiSlots,
    toSubscribe,
    toUnsubscribe: evicted,
  };
}

/**
 * Releases `ownerKey`'s pin on specified `contracts`, or on all contracts held by `ownerKey`
 * when `contracts` is omitted. Only contracts whose ref-count drops to `0` leave Level 1 and
 * demote to the MRU tail of Level 2 (`UI_LRU`).
 */
export function unpinOptionContracts(
  state: OptionSubscriptionPlannerState,
  ownerKey: string,
  contracts?: readonly string[],
  options: OptionPlannerBudgetOptions = {},
): OptionPinMutationResult {
  const { operationalBudget, softThreshold } = resolveBudget(options);
  const cleanOwner = ownerKey.trim();
  const currentPinnedCount = state.pinnedOwnersByContract.size;
  const currentUiCount = state.uiLruOrder.length;

  if (cleanOwner === '') {
    return {
      state,
      accepted: false,
      blocked: true,
      blockReason: 'INVALID_OWNER_KEY',
      softAlert: currentPinnedCount > softThreshold,
      pinnedCount: currentPinnedCount,
      uiLruCount: currentUiCount,
      totalSubscribedCount: currentPinnedCount + currentUiCount,
      availableUiSlots: Math.max(0, operationalBudget - currentPinnedCount),
      toSubscribe: [],
      toUnsubscribe: [],
    };
  }

  const targetFilter = contracts !== undefined ? new Set(normalizeContractList(contracts)) : null;
  const nextPinned = clonePinnedMap(state.pinnedOwnersByContract);
  const demotedToUi: string[] = [];

  let ownerRemoved = false;
  for (const [contract, owners] of nextPinned.entries()) {
    if (targetFilter !== null && !targetFilter.has(contract)) {
      continue;
    }
    if (owners.delete(cleanOwner)) {
      ownerRemoved = true;
      if (owners.size === 0) {
        nextPinned.delete(contract);
        demotedToUi.push(contract);
      }
    }
  }

  if (!ownerRemoved) {
    return {
      state,
      accepted: true,
      blocked: false,
      blockReason: null,
      softAlert: currentPinnedCount > softThreshold,
      pinnedCount: currentPinnedCount,
      uiLruCount: currentUiCount,
      totalSubscribedCount: currentPinnedCount + currentUiCount,
      availableUiSlots: Math.max(0, operationalBudget - currentPinnedCount),
      toSubscribe: [],
      toUnsubscribe: [],
    };
  }

  if (demotedToUi.length === 0) {
    const nextState: OptionSubscriptionPlannerState = {
      pinnedOwnersByContract: nextPinned,
      uiLruOrder: state.uiLruOrder,
    };
    return {
      state: nextState,
      accepted: true,
      blocked: false,
      blockReason: null,
      softAlert: currentPinnedCount > softThreshold,
      pinnedCount: currentPinnedCount,
      uiLruCount: currentUiCount,
      totalSubscribedCount: currentPinnedCount + currentUiCount,
      availableUiSlots: Math.max(0, operationalBudget - currentPinnedCount),
      toSubscribe: [],
      toUnsubscribe: [],
    };
  }

  const uiSet = new Set(state.uiLruOrder);
  const mergedUi = [...state.uiLruOrder];
  for (const c of demotedToUi) {
    if (!uiSet.has(c)) {
      uiSet.add(c);
      mergedUi.push(c);
    }
  }

  const nextPinnedCount = nextPinned.size;
  const availableUiSlots = Math.max(0, operationalBudget - nextPinnedCount);
  const { kept, evicted } = trimUiLruToCapacity(mergedUi, availableUiSlots);

  const nextState: OptionSubscriptionPlannerState = {
    pinnedOwnersByContract: nextPinned,
    uiLruOrder: kept,
  };

  return {
    state: nextState,
    accepted: true,
    blocked: false,
    blockReason: null,
    softAlert: nextPinnedCount > softThreshold,
    pinnedCount: nextPinnedCount,
    uiLruCount: kept.length,
    totalSubscribedCount: nextPinnedCount + kept.length,
    availableUiSlots,
    toSubscribe: [],
    toUnsubscribe: evicted,
  };
}

/**
 * Plans Level 2 (`UI_LRU`) subscriptions for requested UI option contracts.
 * Refreshes requested unpinned contracts to MRU, evicts strictly unpinned contracts in LRU order,
 * and never emits `unsubscribe` for any contract with at least one active pinned owner.
 */
export function planUiOptionSubscriptions(
  state: OptionSubscriptionPlannerState,
  requestedContracts: readonly string[],
  options: OptionPlannerBudgetOptions = {},
): OptionUiPlanResult {
  const { operationalBudget, softThreshold } = resolveBudget(options);
  const normalized = normalizeContractList(requestedContracts);
  const pinnedCount = state.pinnedOwnersByContract.size;
  const availableUiSlots = Math.max(0, operationalBudget - pinnedCount);
  const softAlert = pinnedCount > softThreshold;

  const requestedSet = new Set(normalized);
  const uiSet = new Set(state.uiLruOrder);

  // Refresh already-subscribed UI contracts in request order at MRU tail.
  const keptOldUi: string[] = [];
  const refreshedUi: string[] = [];
  for (const c of state.uiLruOrder) {
    if (state.pinnedOwnersByContract.has(c)) {
      continue;
    }
    if (!requestedSet.has(c)) {
      keptOldUi.push(c);
    }
  }
  for (const c of normalized) {
    if (!state.pinnedOwnersByContract.has(c) && uiSet.has(c)) {
      refreshedUi.push(c);
    }
  }
  const reorderedUi = [...keptOldUi, ...refreshedUi];

  // Collect new unpinned candidates up to maxNewCandidates (when set).
  const maxNew =
    options.maxNewCandidates !== undefined &&
    Number.isInteger(options.maxNewCandidates) &&
    options.maxNewCandidates >= 0
      ? options.maxNewCandidates
      : Number.POSITIVE_INFINITY;

  let candidates: string[] = [];
  for (const c of normalized) {
    if (candidates.length >= maxNew) {
      break;
    }
    if (!state.pinnedOwnersByContract.has(c) && !uiSet.has(c)) {
      candidates.push(c);
    }
  }

  const neededSlots = reorderedUi.length + candidates.length - availableUiSlots;
  let survivingUi = reorderedUi;
  const evicted: string[] = [];
  if (neededSlots > 0) {
    const nextSurviving: string[] = [];
    for (const contract of reorderedUi) {
      if (evicted.length < neededSlots && !requestedSet.has(contract)) {
        evicted.push(contract);
      } else {
        nextSurviving.push(contract);
      }
    }
    if (nextSurviving.length > availableUiSlots) {
      const extra = nextSurviving.length - availableUiSlots;
      evicted.push(...nextSurviving.splice(0, extra));
    }
    survivingUi = nextSurviving;
    const remainingSlots = Math.max(0, availableUiSlots - survivingUi.length);
    if (candidates.length > remainingSlots) {
      candidates = candidates.slice(0, remainingSlots);
    }
  }

  const nextUi = [...survivingUi, ...candidates];
  const nextState: OptionSubscriptionPlannerState = {
    pinnedOwnersByContract: state.pinnedOwnersByContract,
    uiLruOrder: nextUi,
  };

  return {
    state: nextState,
    softAlert,
    pinnedCount,
    uiLruCount: nextUi.length,
    totalSubscribedCount: pinnedCount + nextUi.length,
    availableUiSlots,
    toSubscribe: candidates,
    toUnsubscribe: evicted,
  };
}

/**
 * Clears Level 2 (`UI_LRU`) subscriptions (e.g., on WS reset) while preserving active Level 1 pins.
 */
export function clearUiOptionSubscriptions(
  state: OptionSubscriptionPlannerState,
): OptionSubscriptionPlannerState {
  if (state.uiLruOrder.length === 0) {
    return state;
  }
  return {
    pinnedOwnersByContract: state.pinnedOwnersByContract,
    uiLruOrder: [],
  };
}

/**
 * Returns all currently active contracts (`Pinned` followed by `UI_LRU`), disjoint and unique.
 */
export function getActiveOptionSubscriptions(
  state: OptionSubscriptionPlannerState,
): readonly string[] {
  const pinned = Array.from(state.pinnedOwnersByContract.keys());
  return [...pinned, ...state.uiLruOrder];
}

/**
 * Produces a deterministic, immutable inspection snapshot of Level 1 pinned contracts and owners.
 */
export function getPinnedOptionContractsSnapshot(
  state: OptionSubscriptionPlannerState,
  options: OptionPlannerBudgetOptions = {},
): PinnedOptionContractsSnapshot {
  const { hardCap, operationalBudget, softThreshold, pinnedHardCap } = resolveBudget(options);
  const contracts: PinnedOptionContractEntry[] = [];
  const ownersMap = new Map<string, string[]>();

  const sortedContracts = Array.from(state.pinnedOwnersByContract.keys()).sort();
  for (const contract of sortedContracts) {
    const ownerSet = state.pinnedOwnersByContract.get(contract);
    if (ownerSet === undefined || ownerSet.size === 0) {
      continue;
    }
    const ownerKeys = Array.from(ownerSet).sort();
    contracts.push({
      contract,
      ownerKeys,
      refCount: ownerKeys.length,
    });
    for (const owner of ownerKeys) {
      const list = ownersMap.get(owner);
      if (list !== undefined) {
        list.push(contract);
      } else {
        ownersMap.set(owner, [contract]);
      }
    }
  }

  const owners: Record<string, readonly string[]> = {};
  for (const owner of Array.from(ownersMap.keys()).sort()) {
    const list = ownersMap.get(owner);
    if (list !== undefined) {
      owners[owner] = list;
    }
  }

  const pinnedCount = contracts.length;
  const uiLruCount = state.uiLruOrder.length;
  return {
    hardCap,
    operationalBudget,
    pinnedSoftAlertThreshold: softThreshold,
    pinnedHardCap,
    pinnedCount,
    uiLruCount,
    totalSubscribedCount: pinnedCount + uiLruCount,
    availableUiSlots: Math.max(0, operationalBudget - pinnedCount),
    softAlert: pinnedCount > softThreshold,
    atHardCap: pinnedCount >= pinnedHardCap,
    contracts,
    owners,
  };
}
