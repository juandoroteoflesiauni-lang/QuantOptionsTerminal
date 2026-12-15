import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  advanceMonotonicSkewedClock,
  computeCompensatedQuoteAgeMs,
  estimateWsAnchorOffsetMs,
  evaluateCompensatedQuoteAge,
  sampleRestOffsetMs,
  type MonotonicSkewedClockState,
  type WsQuoteOffsetSample,
} from '../src/core/clockSkew.js';
import {
  applyOpraEvent,
  classifyOpraQuoteQuality,
  coalesceOptionQuoteUpdate,
  parseOpraWireRow,
  type LiveOptionQuoteSnapshot,
  type OpraContractLiveState,
} from '../src/core/opraOptionIntegrity.js';
import {
  OPRA_HARD_SUBSCRIPTION_CAP,
  OPRA_OPERATIONAL_SUBSCRIPTION_BUDGET,
  createOptionSubscriptionPlannerState,
  getPinnedOptionContractsSnapshot,
  pinOptionContracts,
  planUiOptionSubscriptions,
  unpinOptionContracts,
  type OptionSubscriptionPlannerState,
} from '../src/core/optionSubscriptionPlanner.js';
import { normalizeWsPayload, parseWsJsonPayload } from '../src/data/liveBarConsolidator.js';
import { MassiveWsClient } from '../src/data/wsClient.js';
import type {
  MassiveWsClientOptions,
  WsClientSnapshot,
  WsNormalizedEvent,
  WsQuoteEvent,
  WsSocketFactory,
  WsSocketLike,
  WsTradeEvent,
} from '../src/data/wsTypes.js';
import { MarketRuntime, type MassiveWsClientLike } from '../src/server/marketRuntime.js';

type JsonNumber = number | 'NaN';

interface RestAnchorVector {
  readonly id: string;
  readonly providerEventUtcMs: JsonNumber;
  readonly localReqStartWallMs: JsonNumber;
  readonly localRespEndWallMs: JsonNumber;
  readonly expectedOffsetMs: JsonNumber;
}

interface WsAnchorVector {
  readonly id: string;
  readonly samples: readonly (number | WsQuoteOffsetSample)[];
  readonly propagationFloorMs: number;
  readonly expectedOffsetMs: JsonNumber;
}

interface MonotonicClockStepVector {
  readonly id: string;
  readonly hrtimeNs: string;
  readonly rawWallMs: number;
  readonly candidateSamples: readonly JsonNumber[];
  readonly expected: {
    readonly nowUtcMs: number;
    readonly targetOffsetMs: JsonNumber;
    readonly appliedOffsetMs: number;
    readonly windowSize: number;
  };
}

interface QuoteAgeVector {
  readonly id: string;
  readonly nowUtcMs: JsonNumber;
  readonly eventUtcMs: JsonNumber;
  readonly expected: {
    readonly ageMs: JsonNumber;
    readonly status: 'VALID' | 'CLAMPED_JITTER' | 'FUTURE_TIMESTAMP_ANOMALY' | 'INVALID_TIMESTAMP';
  };
}

interface WsNormalizationVector {
  readonly id: string;
  readonly cluster: 'stocks' | 'options' | null;
  readonly raw: Record<string, unknown>;
  readonly expectedAccepted: boolean;
  readonly expectedDiscardCause: string | null;
}

interface OpraTransitionVector {
  readonly id: string;
  readonly event: Record<string, unknown>;
  readonly expectedReason: string | null;
  readonly expectedSnapshot: {
    readonly bid: number | null;
    readonly ask: number | null;
    readonly mid: number | null;
    readonly bidSize: number | null;
    readonly askSize: number | null;
    readonly quoteTimestampMs: number | null;
    readonly quoteSeq: number | null;
    readonly quoteQuality: string;
    readonly last: number | null;
    readonly tradeTimestampMs: number | null;
    readonly tradeVolume: number;
    readonly tradeCount: number;
  };
}

interface PlannerPinScenario {
  readonly id: string;
  readonly op: 'pin' | 'unpin';
  readonly ownerKey: string;
  readonly contracts: readonly string[] | null;
  readonly expected: {
    readonly accepted: boolean;
    readonly blocked: boolean;
    readonly blockReason: string | null;
    readonly softAlert: boolean;
    readonly pinnedCount: number;
    readonly uiLruCount: number;
    readonly totalSubscribedCount: number;
    readonly toSubscribe: readonly string[];
    readonly toUnsubscribe: readonly string[];
  };
}

interface PlannerUiScenario {
  readonly id: string;
  readonly op: 'ui';
  readonly requested: readonly string[];
  readonly expected: {
    readonly softAlert: boolean;
    readonly pinnedCount: number;
    readonly uiLruCount: number;
    readonly totalSubscribedCount: number;
    readonly availableUiSlots: number;
    readonly toSubscribeCount: number;
    readonly toUnsubscribeCount: number;
    readonly toSubscribe: readonly string[];
    readonly toUnsubscribe: readonly string[];
  };
}

interface ExecV2P0Fixture {
  readonly meta: {
    readonly piece: string;
    readonly tolerance: number;
  };
  readonly clockSkew: {
    readonly restAnchorVectors: readonly RestAnchorVector[];
    readonly wsAnchorVectors: readonly WsAnchorVector[];
    readonly monotonicClockSteps: readonly MonotonicClockStepVector[];
    readonly quoteAgeVectors: readonly QuoteAgeVector[];
  };
  readonly opraTransitions: {
    readonly wsNormalizationVectors: readonly WsNormalizationVector[];
    readonly opraStateTransitionVectors: readonly OpraTransitionVector[];
  };
  readonly subscriptionPlanner: readonly (PlannerPinScenario | PlannerUiScenario)[];
}

const fixturePath = join(process.cwd(), 'fixtures', 'exec_v2_p0_reference.json');
const fixture = JSON.parse(readFileSync(fixturePath, 'utf8')) as ExecV2P0Fixture;
const TOL = fixture.meta.tolerance;

function decodeNum(value: JsonNumber): number {
  return value === 'NaN' ? Number.NaN : value;
}

function expectNumOrNaN(actual: number, expected: JsonNumber, label: string): void {
  if (expected === 'NaN') {
    expect(Number.isNaN(actual), `${label}: expected NaN, got ${String(actual)}`).toBe(true);
    return;
  }
  expect(Number.isFinite(actual), `${label}: expected finite, got ${String(actual)}`).toBe(true);
  expect(Math.abs(actual - expected), `${label}: diff=${String(Math.abs(actual - expected))}`).toBeLessThanOrEqual(TOL);
}

function createMockSocketFactory(): {
  readonly factory: WsSocketFactory;
  readonly sockets: { triggerOpen: () => void; triggerMessage: (payload: unknown) => void }[];
} {
  const sockets: { triggerOpen: () => void; triggerMessage: (payload: unknown) => void }[] = [];
  const factory: WsSocketFactory = (): WsSocketLike => {
    const sock: WsSocketLike = {
      send: () => undefined,
      close: () => undefined,
      onOpen: null,
      onMessage: null,
      onClose: null,
      onError: null,
    };
    sockets.push({
      triggerOpen: () => sock.onOpen?.(),
      triggerMessage: (payload: unknown) => {
        sock.onMessage?.(typeof payload === 'string' ? payload : JSON.stringify(payload));
      },
    });
    return sock;
  };
  return { factory, sockets };
}

describe('EXEC-V2-P0 Block A — clockSkew Python reference parity (tol <= 1e-9)', () => {
  it('validates >= 25 clockSkew vectors across REST anchor, WS p95 anchor, monotonic slew, and quoteAgeMs', () => {
    const { restAnchorVectors, wsAnchorVectors, monotonicClockSteps, quoteAgeVectors } = fixture.clockSkew;
    const totalVectors =
      restAnchorVectors.length +
      wsAnchorVectors.length +
      monotonicClockSteps.length +
      quoteAgeVectors.length;
    expect(totalVectors).toBeGreaterThanOrEqual(25);

    for (const v of restAnchorVectors) {
      const actual = sampleRestOffsetMs(
        decodeNum(v.providerEventUtcMs),
        decodeNum(v.localReqStartWallMs),
        decodeNum(v.localRespEndWallMs),
      );
      expectNumOrNaN(actual, v.expectedOffsetMs, v.id);
    }

    for (const v of wsAnchorVectors) {
      const frozenSamples = Object.freeze([...v.samples]);
      const actual = estimateWsAnchorOffsetMs(frozenSamples, v.propagationFloorMs);
      expectNumOrNaN(actual, v.expectedOffsetMs, v.id);
      if (v.id === 'ws_windows_behind_521ms_heavy_tail') {
        expect(Math.abs(actual - 521)).toBeLessThanOrEqual(TOL);
      }
    }

    let state: MonotonicSkewedClockState | undefined;
    let prevNowUtcMs = -Infinity;
    for (const step of monotonicClockSteps) {
      const prevFrozen = state !== undefined ? Object.freeze({ ...state }) : undefined;
      const samples = Object.freeze(step.candidateSamples.map(decodeNum));
      const next = advanceMonotonicSkewedClock(
        prevFrozen,
        BigInt(step.hrtimeNs),
        step.rawWallMs,
        samples,
      );
      expect(next.nowUtcMs >= prevNowUtcMs, `${step.id}: monotonicity violation`).toBe(true);
      expect(Math.abs(next.nowUtcMs - step.expected.nowUtcMs), `${step.id}.nowUtcMs`).toBeLessThanOrEqual(TOL);
      expectNumOrNaN(next.targetOffsetMs, step.expected.targetOffsetMs, `${step.id}.targetOffsetMs`);
      expect(Math.abs(next.appliedOffsetMs - step.expected.appliedOffsetMs), `${step.id}.appliedOffsetMs`).toBeLessThanOrEqual(TOL);
      expect(next.offsetSamplesMs.length, `${step.id}.windowSize`).toBe(step.expected.windowSize);
      expect(next.offsetSamplesMs.length).toBeLessThanOrEqual(15);
      prevNowUtcMs = next.nowUtcMs;
      state = next;
    }

    for (const v of quoteAgeVectors) {
      const nowVal = decodeNum(v.nowUtcMs);
      const evVal = decodeNum(v.eventUtcMs);
      const evalRes = evaluateCompensatedQuoteAge(nowVal, evVal);
      expect(evalRes.status, `${v.id}.status`).toBe(v.expected.status);
      expectNumOrNaN(evalRes.ageMs, v.expected.ageMs, `${v.id}.ageMs`);
      expectNumOrNaN(computeCompensatedQuoteAgeMs(nowVal, evVal), v.expected.ageMs, `${v.id}.fn`);
    }
  });
});

describe('EXEC-V2-P0 Block B — OPRA ONE_SIDED_ZERO_BID, LOCKED_QUOTE, and CROSSED_BOOK', () => {
  it('validates >= 20 OPRA normalization and state transition vectors against Python reference', async () => {
    const { wsNormalizationVectors, opraStateTransitionVectors } = fixture.opraTransitions;
    expect(wsNormalizationVectors.length + opraStateTransitionVectors.length).toBeGreaterThanOrEqual(20);

    for (const v of wsNormalizationVectors) {
      const parsed = normalizeWsPayload(v.raw, 10, v.cluster ?? undefined);
      if (v.expectedAccepted) {
        expect(parsed.events.length, v.id).toBe(1);
        expect(parsed.discarded, v.id).toBe(0);
      } else {
        expect(parsed.events.length, v.id).toBe(0);
        expect(parsed.discarded, v.id).toBe(1);
        if (v.expectedDiscardCause !== null) {
          const count = (parsed.discardCounts as unknown as Readonly<Record<string, number>>)[v.expectedDiscardCause];
          expect(count, `${v.id}.cause=${v.expectedDiscardCause}`).toBe(1);
        }
      }
    }

    // Verify MassiveWsClient passes cluster='options' so non-prefixed option symbols on options cluster work too.
    const { factory, sockets } = createMockSocketFactory();
    const received: WsNormalizedEvent[] = [];
    const optClient = new MassiveWsClient({
      apiKey: 'KEY_OPRA_TEST',
      cluster: 'options',
      socketFactory: factory,
      onEvents: (evs) => received.push(...evs),
    });
    const pConnect = optClient.connect();
    const sock = sockets[0];
    if (sock === undefined) throw new Error('Expected mock socket');
    sock.triggerOpen();
    sock.triggerMessage([{ ev: 'status', status: 'connected', message: 'ok' }]);
    sock.triggerMessage([{ ev: 'status', status: 'auth_success', message: 'ok' }]);
    await pConnect;
    sock.triggerMessage([
      { ev: 'Q', sym: 'O:SPY261120C00600000', bp: 0, ap: 0.05, bs: 0, as: 25, t: 1_794_580_680_500, q: 1 },
    ]);
    optClient.drainInboundQueue();
    const qEvents = received.filter((e): e is WsQuoteEvent => e.ev === 'Q');
    expect(qEvents).toHaveLength(1);
    expect(qEvents[0]?.bidPrice).toBe(0);
    expect(qEvents[0]?.askPrice).toBe(0.05);
    optClient.close();

    // Verify stocks cluster rejects bp=0 while options cluster accepts bp=0
    expect(parseWsJsonPayload(JSON.stringify([{ ev: 'Q', sym: 'SPY', bp: 0, ap: 500.1, bs: 0, as: 5, t: 1_794_580_680_500 }]), 10, 'stocks').discarded).toBe(1);

    // Sequential state transitions in applyOpraEvent AND MarketRuntime AND coalesceOptionQuoteUpdate
    const runtime = new MarketRuntime({
      apiKey: '',
      enableWs: false,
      fetchFn: () => Promise.reject(new Error('offline')),
    });
    const inject = runtime as unknown as {
      handleOptionWsEvents(events: readonly (WsQuoteEvent | WsTradeEvent)[]): void;
    };

    let state: OpraContractLiveState | undefined;
    let coalesced: LiveOptionQuoteSnapshot | undefined;

    for (const v of opraStateTransitionVectors) {
      const normalized = normalizeWsPayload(v.event).events[0];
      const ev: WsQuoteEvent | WsTradeEvent =
        normalized !== undefined && (normalized.ev === 'Q' || normalized.ev === 'T')
          ? normalized
          : v.event['ev'] === 'Q'
            ? {
                ev: 'Q',
                sym: String(v.event['sym']),
                bidPrice: Number(v.event['bp']),
                askPrice: Number(v.event['ap']),
                bidSize: Number(v.event['bs']),
                askSize: Number(v.event['as']),
                eventTimeMs: Number(v.event['t']),
                timeSec: Math.floor(Number(v.event['t']) / 1_000),
                ...(typeof v.event['q'] === 'number' ? { sequence: v.event['q'] } : {}),
              }
            : {
                ev: 'T',
                sym: String(v.event['sym']),
                price: Number(v.event['p']),
                size: Number(v.event['s']),
                eventTimeMs: Number(v.event['t']),
                timeSec: Math.floor(Number(v.event['t']) / 1_000),
                ...(typeof v.event['q'] === 'number' ? { sequence: v.event['q'] } : {}),
                ...(typeof v.event['i'] === 'string' ? { tradeId: v.event['i'] } : {}),
              };

      const res = applyOpraEvent(state, 'SPY', ev);
      expect(res.reason, v.id).toBe(v.expectedReason);
      if (v.expectedReason !== null) {
        expect(res.state, v.id).toBe(state);
      }
      state = res.state;

      inject.handleOptionWsEvents([ev]);
      const rtSnap = runtime.getLiveOptionQuoteSnapshot('O:SPY261120C00600000');

      if (v.expectedReason === null && state !== undefined) {
        const wire = parseOpraWireRow(
          ev.ev === 'Q'
            ? {
                updatedChannels: ['Q'],
                underlying: 'SPY',
                bid: ev.bidPrice,
                ask: ev.askPrice,
                bidSize: ev.bidSize,
                askSize: ev.askSize,
                quoteTimestampMs: ev.eventTimeMs,
                ...(ev.sequence !== undefined ? { quoteSeq: ev.sequence } : {}),
              }
            : {
                updatedChannels: ['T'],
                underlying: 'SPY',
                last: ev.price,
                size: ev.size,
                tradeTimestampMs: ev.eventTimeMs,
                tradeVolume: state.snapshot.tradeVolume,
                tradeCount: state.snapshot.tradeCount,
                ...(ev.sequence !== undefined ? { tradeSeq: ev.sequence } : {}),
                ...(ev.tradeId !== undefined ? { tradeId: ev.tradeId } : {}),
              },
          'O:SPY261120C00600000',
        );
        coalesced = coalesceOptionQuoteUpdate(coalesced, wire);
      }

      for (const snap of [state?.snapshot, rtSnap, coalesced]) {
        if (snap === undefined) continue;
        expect(snap.quoteQuality, `${v.id}.quoteQuality`).toBe(v.expectedSnapshot.quoteQuality);
        if (v.expectedSnapshot.bid === null) {
          expect(snap.bid, `${v.id}.bid`).toBeNull();
        } else {
          expect(Math.abs((snap.bid ?? NaN) - v.expectedSnapshot.bid), `${v.id}.bid`).toBeLessThanOrEqual(TOL);
        }
        if (v.expectedSnapshot.ask === null) {
          expect(snap.ask, `${v.id}.ask`).toBeNull();
        } else {
          expect(Math.abs((snap.ask ?? NaN) - v.expectedSnapshot.ask), `${v.id}.ask`).toBeLessThanOrEqual(TOL);
        }
        if (v.expectedSnapshot.mid === null) {
          expect(snap.mid, `${v.id}.mid`).toBeNull();
        } else {
          expect(Math.abs((snap.mid ?? NaN) - v.expectedSnapshot.mid), `${v.id}.mid`).toBeLessThanOrEqual(TOL);
        }
        expect(snap.bidSize ?? null, `${v.id}.bidSize`).toBe(v.expectedSnapshot.bidSize);
        expect(snap.askSize ?? null, `${v.id}.askSize`).toBe(v.expectedSnapshot.askSize);
        expect(snap.quoteTimestampMs ?? null, `${v.id}.quoteTimestampMs`).toBe(v.expectedSnapshot.quoteTimestampMs);
        expect(snap.quoteSeq ?? null, `${v.id}.quoteSeq`).toBe(v.expectedSnapshot.quoteSeq);
        expect(snap.tradeTimestampMs ?? null, `${v.id}.tradeTimestampMs`).toBe(v.expectedSnapshot.tradeTimestampMs);
        expect(snap.tradeVolume ?? 0, `${v.id}.tradeVolume`).toBe(v.expectedSnapshot.tradeVolume);
        expect(snap.tradeCount ?? 0, `${v.id}.tradeCount`).toBe(v.expectedSnapshot.tradeCount);
      }
    }

    expect(classifyOpraQuoteQuality(0.15, 0.10, 5)).toBe('CROSSED_QUOTE');
    expect(classifyOpraQuoteQuality(0, 0.05, 0)).toBe('ONE_SIDED_ZERO_BID');
    expect(classifyOpraQuoteQuality(0.10, 0.10, 5)).toBe('LOCKED_QUOTE');
    expect(classifyOpraQuoteQuality(0.10, 0.12, 5)).toBe('VALID_TWO_SIDED');
    expect(classifyOpraQuoteQuality(null, 0.12, 0)).toBe('NO_QUOTE');
  });
});

describe('EXEC-V2-P0 Block C — 2-level OPRA subscription planner and MarketRuntime pinning', () => {
  it('validates >= 15 subscriptionPlanner scenarios against Python reference', () => {
    expect(fixture.subscriptionPlanner.length).toBeGreaterThanOrEqual(15);

    let state: OptionSubscriptionPlannerState = createOptionSubscriptionPlannerState();
    for (const sc of fixture.subscriptionPlanner) {
      if (sc.op === 'ui') {
        const res = planUiOptionSubscriptions(state, sc.requested);
        expect(res.softAlert, sc.id).toBe(sc.expected.softAlert);
        expect(res.pinnedCount, sc.id).toBe(sc.expected.pinnedCount);
        expect(res.uiLruCount, sc.id).toBe(sc.expected.uiLruCount);
        expect(res.totalSubscribedCount, sc.id).toBe(sc.expected.totalSubscribedCount);
        expect(res.availableUiSlots, sc.id).toBe(sc.expected.availableUiSlots);
        expect(res.toSubscribe.length, sc.id).toBe(sc.expected.toSubscribeCount);
        expect(res.toUnsubscribe.length, sc.id).toBe(sc.expected.toUnsubscribeCount);
        expect(res.toSubscribe, sc.id).toEqual(sc.expected.toSubscribe);
        expect(res.toUnsubscribe, sc.id).toEqual(sc.expected.toUnsubscribe);
        const snap = getPinnedOptionContractsSnapshot(res.state);
        const pinnedSet = new Set(snap.contracts.map((c) => c.contract));
        for (const unsub of res.toUnsubscribe) {
          expect(pinnedSet.has(unsub), `${sc.id}: evicted pinned ${unsub}`).toBe(false);
        }
        state = res.state;
      } else if (sc.op === 'pin') {
        const res = pinOptionContracts(state, sc.ownerKey, sc.contracts ?? []);
        expect(res.accepted, sc.id).toBe(sc.expected.accepted);
        expect(res.blocked, sc.id).toBe(sc.expected.blocked);
        expect(res.blockReason, sc.id).toBe(sc.expected.blockReason);
        expect(res.softAlert, sc.id).toBe(sc.expected.softAlert);
        expect(res.pinnedCount, sc.id).toBe(sc.expected.pinnedCount);
        expect(res.uiLruCount, sc.id).toBe(sc.expected.uiLruCount);
        expect(res.totalSubscribedCount, sc.id).toBe(sc.expected.totalSubscribedCount);
        expect(res.totalSubscribedCount).toBeLessThanOrEqual(OPRA_OPERATIONAL_SUBSCRIPTION_BUDGET);
        expect(res.totalSubscribedCount).toBeLessThanOrEqual(OPRA_HARD_SUBSCRIPTION_CAP);
        expect(res.toSubscribe, sc.id).toEqual(sc.expected.toSubscribe);
        expect(res.toUnsubscribe, sc.id).toEqual(sc.expected.toUnsubscribe);
        state = res.state;
      } else {
        const res = unpinOptionContracts(
          state,
          sc.ownerKey,
          sc.contracts ?? undefined,
        );
        expect(res.accepted, sc.id).toBe(sc.expected.accepted);
        expect(res.blocked, sc.id).toBe(sc.expected.blocked);
        expect(res.softAlert, sc.id).toBe(sc.expected.softAlert);
        expect(res.pinnedCount, sc.id).toBe(sc.expected.pinnedCount);
        expect(res.uiLruCount, sc.id).toBe(sc.expected.uiLruCount);
        expect(res.totalSubscribedCount, sc.id).toBe(sc.expected.totalSubscribedCount);
        expect(res.toSubscribe, sc.id).toEqual(sc.expected.toSubscribe);
        expect(res.toUnsubscribe, sc.id).toEqual(sc.expected.toUnsubscribe);
        if (sc.id === 'plan_23_shared_100pct_unpin_ord_no_demote') {
          const snap = getPinnedOptionContractsSnapshot(res.state);
          expect(snap.owners['ORD:shared-2']).toBeUndefined();
          expect(snap.contracts).toEqual([
            { contract: 'O:SPY261218C00550000', ownerKeys: ['POS:shared-1'], refCount: 1 },
            { contract: 'O:SPY261218P00550000', ownerKeys: ['POS:shared-1'], refCount: 1 },
          ]);
        }
        state = res.state;
      }
    }
  });

  it('handles 100% shared unpin ref-counting, full 840+160 UI_LRU batch, and subscribe failure isolation in MarketRuntime', async () => {
    // 1) Pure planner direct check for 100% shared unpin & full 840 UI_LRU + 160 new batch
    let st = createOptionSubscriptionPlannerState();
    const pair = ['O:SPY261218C00550000', 'O:SPY261218P00550000'];
    st = pinOptionContracts(st, 'POS:1', pair).state;
    st = pinOptionContracts(st, 'ORD:1', pair).state;
    const afterOrdUnpin = unpinOptionContracts(st, 'ORD:1');
    expect(afterOrdUnpin.pinnedCount).toBe(2);
    expect(afterOrdUnpin.toUnsubscribe).toEqual([]);
    const snapAfterOrd = getPinnedOptionContractsSnapshot(afterOrdUnpin.state);
    expect(snapAfterOrd.contracts).toEqual([
      { contract: 'O:SPY261218C00550000', ownerKeys: ['POS:1'], refCount: 1 },
      { contract: 'O:SPY261218P00550000', ownerKeys: ['POS:1'], refCount: 1 },
    ]);
    const afterPosUnpin = unpinOptionContracts(afterOrdUnpin.state, 'POS:1');
    expect(afterPosUnpin.pinnedCount).toBe(0);
    expect(afterPosUnpin.uiLruCount).toBe(2);

    let fullState = createOptionSubscriptionPlannerState();
    const pinned120 = Array.from({ length: 120 }, (_, i) => `O:SPY261218C${String(400_000 + i * 1_000).padStart(8, '0')}`);
    const ui840 = Array.from({ length: 840 }, (_, i) => `O:QQQ261218C${String(300_000 + i * 1_000).padStart(8, '0')}`);
    const extra160 = Array.from({ length: 160 }, (_, i) => `O:IWM261218C${String(150_000 + i * 1_000).padStart(8, '0')}`);
    fullState = pinOptionContracts(fullState, 'POS:120', pinned120).state;
    fullState = planUiOptionSubscriptions(fullState, ui840).state;
    const noChurnPlan = planUiOptionSubscriptions(fullState, [...ui840, ...extra160]);
    expect(noChurnPlan.toUnsubscribe).toEqual([]);
    expect(noChurnPlan.toSubscribe).toEqual([]);
    expect(noChurnPlan.totalSubscribedCount).toBe(960);

    // 2) MarketRuntime check: 100% shared unpin + subscribe error does not pollute subscribedOptionContracts
    let failNextSubscribe = false;
    const subscribedQ = new Set<string>();
    const unsubscribedQ: string[] = [];
    const runtime = new MarketRuntime({
      apiKey: 'exec-v2-p0-fix-key',
      secrets: ['exec-v2-p0-fix-key'],
      enableWs: true,
      fetchFn: () => Promise.reject(new Error('offline')),
      createWsClientFn: (opts: MassiveWsClientOptions): MassiveWsClientLike => {
        const init =
          opts.initialSubscriptions === undefined
            ? []
            : typeof opts.initialSubscriptions === 'string'
              ? [opts.initialSubscriptions]
              : [...opts.initialSubscriptions];
        for (const ch of init) {
          if (ch.startsWith('Q.')) subscribedQ.add(ch.slice(2));
        }
        return {
          connect: () => Promise.resolve(),
          subscribe: (channels) => {
            if (failNextSubscribe) {
              throw new Error('simulated subscribe failure');
            }
            const list = typeof channels === 'string' ? [channels] : [...channels];
            for (const ch of list) {
              if (ch.startsWith('Q.')) subscribedQ.add(ch.slice(2));
            }
          },
          unsubscribe: (channels) => {
            const list = typeof channels === 'string' ? [channels] : [...channels];
            for (const ch of list) {
              if (ch.startsWith('Q.')) {
                const ticker = ch.slice(2);
                subscribedQ.delete(ticker);
                unsubscribedQ.push(ticker);
              }
            }
          },
          close: () => undefined,
          getSnapshot: () => ({
            cluster: opts.cluster,
            url: 'wss://socket.massive.com/options',
            state: 'ready',
            subscriptions: init,
            activeQuoteSubscriptionCount: subscribedQ.size,
            queueDepth: 0,
            droppedQueueMessages: 0,
            reconnectAttempts: 0,
            totalMessagesReceived: 0,
            discardedPayloads: 0,
            lastError: null,
          }),
        };
      },
    });

    const ensureUi = runtime as unknown as {
      ensureOptionQuoteSubscriptions(contracts: readonly string[], opts?: { readonly prioritize?: boolean }): Promise<void>;
    };

    runtime.pinOptionContracts('POS:shared-rt', pair);
    runtime.pinOptionContracts('ORD:shared-rt', pair);
    runtime.unpinOptionContracts('ORD:shared-rt');
    const rtSnapAfterOrd = runtime.getPinnedOptionContractsSnapshot();
    expect(rtSnapAfterOrd.contracts).toEqual([
      { contract: 'O:SPY261218C00550000', ownerKeys: ['POS:shared-rt'], refCount: 1 },
      { contract: 'O:SPY261218P00550000', ownerKeys: ['POS:shared-rt'], refCount: 1 },
    ]);
    runtime.unpinOptionContracts('POS:shared-rt');
    expect(runtime.getPinnedOptionContractsSnapshot().pinnedCount).toBe(0);

    // Fill 25 batches * 40 = 1000 to verify [A, B] become evictable when pinnedCount === 0
    for (let b = 0; b < 25; b += 1) {
      const batch = Array.from({ length: 40 }, (_, k) => `O:DIA261218C${String(300_000 + (b * 40 + k) * 1_000).padStart(8, '0')}`);
      await ensureUi.ensureOptionQuoteSubscriptions(batch, { prioritize: true });
    }
    expect(unsubscribedQ).toContain('O:SPY261218C00550000');
    expect(unsubscribedQ).toContain('O:SPY261218P00550000');

    // Subscribe failure must NOT add contract to subscribedOptionContracts
    const countBeforeFail = runtime.getHealth().ws.subscribedOptionQuotes;
    expect(countBeforeFail).toBe(1000);
    failNextSubscribe = true;
    runtime.pinOptionContracts('WALK:fail-guard', ['O:TSLA261218C00300000']);
    expect(subscribedQ.has('O:TSLA261218C00300000')).toBe(false);
    expect(runtime.getHealth().ws.subscribedOptionQuotes).toBe(subscribedQ.size);
    expect(runtime.getHealth().ws.subscribedOptionQuotes).toBe(959);

    runtime.stopWs();
  });

  it('integrates pinOptionContracts / unpinOptionContracts / getPinnedOptionContractsSnapshot in MarketRuntime with optionsWsClient', async () => {
    const subscribedQ = new Set<string>();
    const unsubscribedChannels: string[] = [];

    const createWsClientFn = (options: MassiveWsClientOptions): MassiveWsClientLike => {
      const initial =
        options.initialSubscriptions === undefined
          ? []
          : typeof options.initialSubscriptions === 'string'
            ? [options.initialSubscriptions]
            : [...options.initialSubscriptions];
      for (const ch of initial) {
        if (ch.startsWith('Q.')) subscribedQ.add(ch.slice(2));
      }
      const snapshot: WsClientSnapshot = {
        cluster: options.cluster,
        url: 'wss://socket.massive.com/options',
        state: 'ready',
        subscriptions: initial,
        activeQuoteSubscriptionCount: subscribedQ.size,
        queueDepth: 0,
        droppedQueueMessages: 0,
        reconnectAttempts: 0,
        totalMessagesReceived: 0,
        discardedPayloads: 0,
        lastError: null,
      };
      return {
        connect: () => Promise.resolve(),
        subscribe: (channels) => {
          const list = typeof channels === 'string' ? [channels] : [...channels];
          for (const ch of list) {
            if (ch.startsWith('Q.')) subscribedQ.add(ch.slice(2));
          }
        },
        unsubscribe: (channels) => {
          const list = typeof channels === 'string' ? [channels] : [...channels];
          unsubscribedChannels.push(...list);
          for (const ch of list) {
            if (ch.startsWith('Q.')) subscribedQ.delete(ch.slice(2));
          }
        },
        close: () => undefined,
        getSnapshot: () => snapshot,
      };
    };

    const runtime = new MarketRuntime({
      apiKey: 'exec-v2-p0-key',
      secrets: ['exec-v2-p0-key'],
      enableWs: true,
      fetchFn: () => Promise.reject(new Error('offline')),
      createWsClientFn,
    });

    const ensureUi = runtime as unknown as {
      ensureOptionQuoteSubscriptions(contracts: readonly string[], opts?: { readonly prioritize?: boolean }): Promise<void>;
    };

    const posContracts = Array.from(
      { length: 60 },
      (_, i) => `SPY261218C${String(500_000 + i * 1_000).padStart(8, '0')}`, // compact OCC -> normalized to O:
    );
    const ordContracts = [
      ...posContracts.slice(0, 20).map((c) => `O:${c}`),
      ...Array.from({ length: 60 }, (_, i) => `O:SPY261218P${String(500_000 + i * 1_000).padStart(8, '0')}`),
    ];

    const r1 = runtime.pinOptionContracts('POS:condor-1', posContracts);
    const r2 = runtime.pinOptionContracts('ORD:order-2', ordContracts);
    expect(r1.accepted).toBe(true);
    expect(r2.accepted).toBe(true);
    expect(r2.pinnedCount).toBe(120);
    expect(r2.softAlert).toBe(false);

    // Flood 32 batches of 40 UI contracts (1,280 UI contracts) under prioritize=true
    for (let batch = 0; batch < 32; batch += 1) {
      const uiBatch = Array.from(
        { length: 40 },
        (_, j) => `O:QQQ261218C${String(300_000 + (batch * 40 + j) * 1_000).padStart(8, '0')}`,
      );
      await ensureUi.ensureOptionQuoteSubscriptions(uiBatch, { prioritize: true });
      expect(subscribedQ.size).toBeLessThanOrEqual(OPRA_OPERATIONAL_SUBSCRIPTION_BUDGET);
      expect(runtime.getHealth().ws.subscribedOptionQuotes).toBe(subscribedQ.size);
    }

    expect(subscribedQ.size).toBe(OPRA_OPERATIONAL_SUBSCRIPTION_BUDGET);
    const pinnedSnapshot = runtime.getPinnedOptionContractsSnapshot();
    expect(pinnedSnapshot.pinnedCount).toBe(120);
    expect(pinnedSnapshot.uiLruCount).toBe(840);
    expect(pinnedSnapshot.totalSubscribedCount).toBe(960);

    // Verify NONE of the 120 pinned contracts was ever unsubscribed
    const unsubscribedSet = new Set(unsubscribedChannels.filter((c) => c.startsWith('Q.')).map((c) => c.slice(2)));
    for (const entry of pinnedSnapshot.contracts) {
      expect(subscribedQ.has(entry.contract), `missing pinned ${entry.contract}`).toBe(true);
      expect(unsubscribedSet.has(entry.contract), `evicted pinned ${entry.contract}`).toBe(false);
    }

    // Partial unpin of ORD leaves the 20 shared contracts pinned via POS:condor-1
    const r3 = runtime.unpinOptionContracts('ORD:order-2', ordContracts.slice(0, 30));
    expect(r3.pinnedCount).toBe(110);
    for (const c of posContracts.slice(0, 20)) {
      const full = `O:${c}`;
      expect(runtime.getPinnedOptionContractsSnapshot().contracts.find((e) => e.contract === full)?.ownerKeys).toEqual([
        'POS:condor-1',
      ]);
    }

    // Total unpin of ORD and POS drops pinnedCount to 0 and makes them evictable on next UI load
    runtime.unpinOptionContracts('ORD:order-2');
    runtime.unpinOptionContracts('POS:condor-1');
    expect(runtime.getPinnedOptionContractsSnapshot().pinnedCount).toBe(0);

    // Soft alert (> 200) and hard block (> 950) on MarketRuntime
    const alertContracts = Array.from({ length: 205 }, (_, i) => `O:NVDA261218C${String(100_000 + i * 1_000).padStart(8, '0')}`);
    const rAlert = runtime.pinOptionContracts('RULE:gamma-alert', alertContracts);
    expect(rAlert.accepted).toBe(true);
    expect(rAlert.softAlert).toBe(true);
    expect(rAlert.pinnedCount).toBe(205);

    const fillTo950 = Array.from({ length: 745 }, (_, i) => `O:AAPL261218C${String(100_000 + i * 1_000).padStart(8, '0')}`);
    expect(runtime.pinOptionContracts('WALK:fill-950', fillTo950).pinnedCount).toBe(950);

    const rBlocked = runtime.pinOptionContracts('ORD:over-cap', ['O:TSLA261218C00250000']);
    expect(rBlocked.accepted).toBe(false);
    expect(rBlocked.blocked).toBe(true);
    expect(rBlocked.blockReason).toBe('PINNED_HARD_CAP_EXCEEDED');
    expect(runtime.getPinnedOptionContractsSnapshot().pinnedCount).toBe(950);

    runtime.stopWs();
  });
});
