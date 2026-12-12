import { formatMicrosToDecimal, parseDecimalToMicros, roundToTickMicros } from '../../core/execution/index.js';
import type { ExecWsEventDto, LimitWalkerConfigDto, PriceType } from '../../core/execution/index.js';
import { AlpacaHttpError } from './alpacaBrokerClient.js';

type Tick = Omit<Extract<ExecWsEventDto, { type: 'walker_tick' }>, 'type' | 'env' | 'orderId' | 'occurredAtUtcMs'>;

export interface WalkerClock {
  now(): number;
  schedule(callback: () => void, delayMs: number): () => void;
}

export interface WalkerPlan {
  readonly priceType: PriceType;
  readonly start: bigint;
  readonly hardCap: bigint;
  readonly maxConcession: bigint;
  readonly step: bigint;
  readonly intervalMs: number;
  readonly cancelOnCap: boolean;
}

type WalkerConfig = Omit<LimitWalkerConfigDto, 'stepSize' | 'intervalSeconds'>
  & Partial<Pick<LimitWalkerConfigDto, 'stepSize' | 'intervalSeconds'>>;

export function prepareWalker(config: WalkerConfig, priceType: PriceType, custom: string, midSigned: bigint,
  tick = 10_000n): WalkerPlan {
  const midAbs = midSigned < 0n ? -midSigned : midSigned;
  const start = config.startAt === 'MID'
    ? roundToTickMicros(midAbs, tick, 'NEAREST_HALF_EVEN') : parseDecimalToMicros(custom);
  const hardCap = parseDecimalToMicros(config.hardPriceCapAbs);
  const maxConcession = parseDecimalToMicros(config.maxConcessionFromStart);
  const step = config.stepSize === undefined ? tick : parseDecimalToMicros(config.stepSize);
  const interval = config.intervalSeconds ?? 20;
  if (start === null || start <= 0n || start % tick !== 0n || step === null || step <= 0n || step % tick !== 0n
      || hardCap === null || hardCap <= 0n || maxConcession === null || maxConcession < 0n
      || (priceType === 'DEBIT' ? start > hardCap : start < hardCap)
      || (config.startAt === 'MID' && (priceType === 'DEBIT' ? midSigned <= 0n : midSigned >= 0n))
      || !Number.isInteger(interval) || interval < 5 || interval > 120) throw new RangeError('INVALID_LIMIT_WALKER');
  return { priceType, start, hardCap, maxConcession, step, intervalMs: interval * 1000,
    cancelOnCap: config.cancelOnCap === true };
}

interface WalkerEffects {
  synchronized(): boolean;
  replace(id: string, limit: string, step: number): Promise<void>;
  cancel(id: string): Promise<void>;
  reconcile(id: string): Promise<void>;
  resubmit(id: string, qty: number, limit: string, step: number): Promise<void>;
  tick(fields: Tick): void;
  idle(): void;
}

type State = NonNullable<Tick['status']>;
const stable = new Set(['new', 'partially_filled']);
const ended = new Set<State>(['FILLED', 'MAX_CAP_REACHED', 'CANCELED', 'FAILED']);

export class LimitWalker {
  private state: State = 'INIT';
  private activeId: string;
  private brokerState = '';
  private brokerTime = -Infinity;
  private filled = 0;
  private current: bigint;
  private steps = 0;
  private stopped = false;
  private fallbackLimit: bigint | undefined;
  private cancelTimer: (() => void) | undefined;
  private nextAt: number | null = null;
  private task: Promise<void> | undefined;

  public constructor(id: string, private readonly qty: number, private readonly plan: WalkerPlan,
    private readonly clock: WalkerClock, private readonly effects: WalkerEffects) {
    this.activeId = id;
    this.current = plan.start;
  }

  public get busy(): Promise<void> | undefined { return this.task; }
  public isFinished(): boolean { return this.stopped || ended.has(this.state); }
  public get waitingForCancel(): boolean { return this.state === 'FALLBACK_CANCELING'; }
  public get currentBrokerId(): string { return this.activeId; }

  public start(): void {
    this.state = 'SUBMITTED';
    this.schedule();
    this.emit();
  }

  public stop(): void {
    this.stopped = true;
    this.clearTimer();
  }

  public adopt(id: string, limit: string, step: number): void {
    this.activeId = id;
    this.brokerState = '';
    this.brokerTime = -Infinity;
    const price = parseDecimalToMicros(limit);
    if (price === null) throw new RangeError('INVALID_WALKER_LIMIT');
    this.current = this.plan.priceType === 'CREDIT' ? -price : price;
    this.steps = step;
    this.fallbackLimit = undefined;
    if (!this.isFinished()) {
      this.state = 'WALKING';
      this.emit();
    }
  }

  public observe(id: string, status: string, timestamp: number, filled: number): void {
    const newFill = filled > this.filled;
    this.filled = Math.max(filled, this.filled);
    if (this.stopped) return;
    if (this.filled === this.qty) {
      if (this.state !== 'FILLED') this.finish('FILLED');
      return;
    }
    if (this.isFinished()) return;
    if (id !== this.activeId || timestamp < this.brokerTime) {
      if (newFill) this.emit();
      return;
    }
    this.brokerTime = timestamp;
    this.brokerState = status;
    if (this.waitingForCancel) {
      if (status === 'canceled') this.resume();
      else if (status === 'order_cancel_rejected') this.finish('FAILED', 'FALLBACK_CANCEL_REJECTED');
      else if (status === 'replaced' || status === 'expired' || status === 'rejected' || status === 'done_for_day' || status === 'filled') {
        this.finish('FAILED', 'FALLBACK_ORDER_CHANGED');
      } else if (newFill) this.emit();
      return;
    }
    if (status === 'canceled' || status === 'expired' || status === 'done_for_day') this.finish('CANCELED');
    else if (status === 'order_replace_rejected') this.finish('FAILED', 'REPLACE_REJECTED');
    else if (status === 'rejected' || status === 'filled') this.finish('FAILED', 'BROKER_ORDER_TERMINAL');
    else if (stable.has(status)) {
      this.state = filled > 0 ? 'PARTIALLY_FILLED' : 'WORKING';
      this.emit();
    }
  }

  public resume(): void {
    const next = this.fallbackLimit;
    if (this.isFinished() || this.task !== undefined || next === undefined
        || this.brokerState !== 'canceled' || !this.effects.synchronized()) return;
    this.clearTimer();
    this.run(async () => {
      if (this.isFinished() || !this.effects.synchronized()) return;
      const remaining = this.qty - this.filled;
      if (remaining <= 0) return;
      await this.effects.resubmit(this.activeId, remaining, this.signed(next), this.steps + 1);
    });
  }

  private signed(abs: bigint): string {
    return formatMicrosToDecimal(this.plan.priceType === 'DEBIT' ? abs : -abs);
  }

  private emit(deferredReason: string | null = null): void {
    this.effects.tick({ status: this.state, step: this.steps, priceType: this.plan.priceType,
      startPriceAbs: formatMicrosToDecimal(this.plan.start), hardPriceCapAbs: formatMicrosToDecimal(this.plan.hardCap),
      currentLimitPriceAbs: formatMicrosToDecimal(this.current), nextStepAtUtcMs: this.nextAt,
      filledQty: this.filled, totalQty: this.qty, deferredReason });
  }

  private finish(state: State, reason: string | null = null): void {
    this.state = state;
    this.clearTimer();
    this.emit(reason);
  }

  private clearTimer(): void {
    this.cancelTimer?.();
    this.cancelTimer = undefined;
    this.nextAt = null;
  }

  private schedule(): void {
    if (this.isFinished() || this.task !== undefined || this.cancelTimer !== undefined) return;
    if (!this.waitingForCancel) this.nextAt = this.clock.now() + this.plan.intervalMs;
    this.cancelTimer = this.clock.schedule(() => {
      this.clearTimer();
      this.run(async () => {
        if (!this.waitingForCancel) { await this.advance(); return; }
        if (this.effects.synchronized() && this.brokerState !== 'canceled') {
          try { await this.effects.reconcile(this.activeId); }
          catch { if (!this.isFinished()) this.emit('WAITING_FOR_CANCEL_RECONCILIATION'); }
        }
      });
    }, this.plan.intervalMs);
  }

  private run(effect: () => Promise<void>): void {
    if (this.isFinished() || this.task !== undefined) return;
    this.task = Promise.resolve().then(effect).catch(() => {
      if (!this.isFinished()) this.finish('FAILED', 'BROKER_OPERATION_FAILED');
    }).finally(() => {
      this.task = undefined;
      this.resume();
      this.schedule();
      if (this.nextAt !== null) this.emit(this.deferredReason());
      this.effects.idle();
    });
  }

  private deferredReason(): string | null {
    if (!this.effects.synchronized()) return 'BROKER_NOT_SYNCHRONIZED';
    return stable.has(this.brokerState) ? null : 'WAITING_FOR_STABLE_ORDER';
  }

  private async advance(): Promise<void> {
    if (this.isFinished() || this.deferredReason() !== null) return;
    const concession = this.plan.priceType === 'DEBIT' ? 1n : -1n;
    const next = this.current + concession * this.plan.step;
    if ((next - this.plan.start) * concession > this.plan.maxConcession || next <= 0n
        || (next - this.plan.hardCap) * concession > 0n) {
      this.finish('MAX_CAP_REACHED');
      if (this.plan.cancelOnCap && !this.stopped && this.effects.synchronized()) {
        try { await this.effects.cancel(this.activeId); }
        catch { this.emit('CAP_CANCEL_FAILED'); }
      }
      return;
    }
    const previousId = this.activeId;
    this.state = 'WALKING';
    this.emit();
    if (this.isFinished() || this.deferredReason() !== null) return;
    try {
      await this.effects.replace(previousId, this.signed(next), this.steps + 1);
    } catch (error) {
      if (!(error instanceof AlpacaHttpError) || ![403, 422].includes(error.statusCode)) throw error;
      if (this.isFinished()) return;
      if (this.activeId !== previousId || !stable.has(this.brokerState)) return;
      this.fallbackLimit = next;
      this.state = 'FALLBACK_CANCELING';
      this.emit('WAITING_FOR_CANCEL');
      if (this.isFinished()) return;
      try { await this.effects.cancel(previousId); }
      catch (cancelError) {
        if (!(cancelError instanceof AlpacaHttpError) || ![404, 422].includes(cancelError.statusCode)) throw cancelError;
      }
    }
  }
}
