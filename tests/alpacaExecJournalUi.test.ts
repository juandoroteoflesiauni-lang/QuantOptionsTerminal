import { describe, expect, it } from 'vitest';
import { journalView, walkerView } from '../web/src/components/execution/alpacaExecViewModel.js';

describe('execution journal and active walkers', () => {
  it.each([['CREDIT', '0.80', '0.90'], ['DEBIT', '1.20', '1.10']] as const)(
    'formats progress for %s', (priceType, cap, current) => {
      const tick = { type: 'walker_tick', env: 'PAPER', orderId: 'one', occurredAtUtcMs: 1000, step: 1,
        priceType, status: 'WALKING', startPriceAbs: '1.00', hardPriceCapAbs: cap,
        currentLimitPriceAbs: current, filledQty: 1, totalQty: 3, nextStepAtUtcMs: 6000, deferredReason: null } as const;
      expect(walkerView(tick, 2000)).toEqual({ progress: 50, status: 'WALKING', start: '1.00', current, cap,
        fills: '1 / 3', countdown: '4 s' });
      expect(walkerView({ ...tick, currentLimitPriceAbs: cap, nextStepAtUtcMs: null, status: 'MAX_CAP_REACHED' }, 6000))
        .toMatchObject({ progress: 100, status: 'MAX_CAP_REACHED', countdown: '—' });
    });
  it.each([['1.20', 'improvement'], ['-1.20', 'concession']])('preserves the signed slippage %s', (usd, tone) => {
    expect(journalView({ order_id: 'one', slippage_vs_mid_usd: usd })).toMatchObject({ usd, tone });
  });
  it('shows missing or non-finite values explicitly', () => {
    expect(journalView({ order_id: 'one', qty: NaN, slippage_vs_mid_bps: 'NaN', context_json: '{"spot":null}' }))
      .toMatchObject({ qty: '—', bps: '—', fill: '—', date: '—', tone: 'neutral' });
    expect(journalView({ order_id: 'one' }).context.every(([, value]) => value === '—')).toBe(true);
  });
});
