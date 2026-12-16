import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { VolatilityBarInput } from '../src/core/volatility/index.js';
import { MarketRuntime, type TerminalSnapshotResponse } from '../src/server/marketRuntime.js';

const reference = JSON.parse(
  readFileSync(new URL('../fixtures/dr1_volatility_context_reference.json', import.meta.url), 'utf8'),
) as {
  payload: {
    cases: Record<string, { input: { bars: VolatilityBarInput[] } }>;
  };
};
const bars = reference.payload.cases['case_1_us_full_valid_rich_iv']?.input.bars;
if (bars === undefined) throw new Error('Missing DR-1 oracle bars');

// It is already Dec 27 in UTC, but still Dec 26 in New York.
const asOfUtcSec = Date.UTC(2024, 11, 27, 1) / 1_000;

function createOfflineRuntime(): MarketRuntime {
  return new MarketRuntime({
    apiKey: 'offline-test',
    enableWs: false,
    oratsClient: null,
    fetchFn: () => { throw new Error('DR-1 freshness tests must not call a provider'); },
  });
}

describe('DR-1 ORATS IV30 freshness in the US snapshot', () => {
  it.each([
    { date: null, name: 'missing' },
    { date: '2024-11-31', name: 'invalid' },
    { date: '2024-12-27', name: 'tomorrow in ET, today in UTC' },
    { date: '2025-01-02', name: 'future' },
  ])('abstains with a $name trade date without dropping cones', ({ date }) => {
    const runtime = createOfflineRuntime();
    runtime['recordCachedOratsIv30d']('SPY', 0.28, '2024-12-26');
    const fresh = runtime['evaluateUsDr1VolatilityContext']('SPY', true, bars, asOfUtcSec);
    expect(fresh?.vrpDual.status).toBe('VALID');
    expect(fresh?.vrpDual.ivAgeSessions).toBe(0);
    expect(fresh?.cones.status).toBe('VALID');

    runtime['recordCachedOratsIv30d']('SPY', 0.28, date);
    const result = runtime['evaluateUsDr1VolatilityContext']('SPY', true, bars, asOfUtcSec);
    expect(result?.cones).toEqual(fresh?.cones);
    expect(result?.vrpDual).toMatchObject({
      status: 'ABSTAIN',
      impliedVolAnn: null,
      ivAgeSessions: null,
      vrpVolSpread: null,
      vrpVarianceSpread: null,
      vrpRatio: null,
    });
  });

  it('invalidates a previously valid cached snapshot without recomputing it again', () => {
    const runtime = createOfflineRuntime();
    runtime['recordDr1DailyBars']('SPY', bars);
    runtime['recordCachedOratsIv30d']('SPY', 0.28, '2024-12-26');
    const fresh = runtime['evaluateUsDr1VolatilityContext']('SPY', true, bars, asOfUtcSec);
    expect(fresh?.vrpDual.status).toBe('VALID');
    // With no live quotes, the overlay reads just these snapshot fields.
    const snapshot = { symbol: 'SPY', isIndex: true, asOfUtcSec,
      dr1VolatilityContext: fresh } as TerminalSnapshotResponse;
    runtime['recordCachedOratsIv30d']('SPY', 0.28, null);
    const updated = runtime['overlayLiveSnapshot'](snapshot);
    expect(updated.dr1VolatilityContext?.vrpDual.status).toBe('ABSTAIN');
    expect(updated.dr1VolatilityContext?.cones).toEqual(fresh?.cones);
    expect(runtime['overlayLiveSnapshot'](updated)).toBe(updated);
  });

  it('still applies the existing session-based staleness gate', () => {
    const runtime = createOfflineRuntime();
    runtime['recordCachedOratsIv30d']('SPY', 0.28, '2024-12-02');
    const result = runtime['evaluateUsDr1VolatilityContext']('SPY', true, bars, asOfUtcSec);
    expect(result?.vrpDual.status).toBe('ABSTAIN');
    expect(result?.vrpDual.reasonCodes).toContain('STALE_ORATS_IV30');
    expect(result?.cones.status).toBe('VALID');
  });
});
