import { describe, expect, it } from 'vitest';
import type { ExecPreview } from '../web/src/api/alpacaExecClient.js';
import { creditPreset, ruleDraft, semiAutoPreviewAction, structuralChips, triggerBranchLabel, validateRuleDraft }
  from '../web/src/components/execution/alpacaExecViewModel.js';

const now = Date.parse('2026-12-11T15:00:00Z');
const valid = Object.freeze({ ...ruleDraft('combo-1'), tp: '0.92', sl: '2.70' });
const preview: ExecPreview = {
  action: 'CLOSE', env: 'PAPER', strategyId: 'combo-1', qty: 2, priceType: 'DEBIT', limitPriceAbs: '0.92',
  signedAlpacaLimit: '0.92', maxLoss: null, maxProfit: null, unlimitedProfit: false, breakevens: [],
  buyingPowerAfter: null, riskPctOfEquity: null, warnings: [], errors: [], isValid: true, resolvedLegs: [],
  previewToken: 'fixture-token', expiresAtUtcMs: now + 30_000,
};

// Premium multipliers and expiration boundaries are cross-checked against Decimal in Python.
describe('synthetic rule UI', () => {
  it('defaults to SEMI_AUTO and 1H and requires at least one configured condition', () => {
    const draft = ruleDraft('combo-1');
    expect(draft).toMatchObject({ mode: 'SEMI_AUTO', timeframe: '1h', debounce: '10', enabled: true });
    expect(validateRuleDraft(draft, now)).toMatchObject({ ok: false });
    expect(validateRuleDraft({ ...draft, tp: '0.92' }, now)).toMatchObject({ ok: true });
    expect(validateRuleDraft({ ...draft, sl: '2.70' }, now)).toMatchObject({ ok: true });
    expect(validateRuleDraft({ ...draft, structuralEnabled: true, level: '717.10' }, now)).toMatchObject({
      ok: true, fields: { structural: { timeframe: '1h', anchor: 'ZERO_GAMMA', direction: 'ABOVE', level: '717.10' } },
    });
  });

  it.each([['2.71', '2.70'], ['2.70', '2.70'], ['0.000002', '0.000001']])('requires TP %s < SL %s', (tp, sl) => {
    expect(validateRuleDraft({ ...valid, tp, sl }, now)).toEqual({ ok: false, error: 'El TP debe ser menor que el SL.' });
    expect(validateRuleDraft(valid, now)).toMatchObject({ ok: true, fields: { tpCloseDebitAbs: '0.92', slCloseDebitAbs: '2.70' } });
  });

  it('rejects invalid levels and noninteger debounce without substituting values', () => {
    expect(validateRuleDraft({ ...valid, structuralEnabled: true, level: 'NaN' }, now)).toMatchObject({ ok: false });
    expect(validateRuleDraft({ ...valid, debounce: '1.5' }, now)).toMatchObject({ ok: false });
    expect(validateRuleDraft({ ...valid, tp: '-0.10' }, now)).toMatchObject({ ok: false });
  });

  it('requires explicit consent and bounded LimitWalker settings for AUTO_EXEC', () => {
    const automatic = { ...valid, mode: 'AUTO_EXEC', maxConcession: '0.10', hardCap: '1.70' } as const;
    expect(validateRuleDraft(automatic, now)).toEqual({ ok: false, error: 'Confirmá explícitamente el envío automático.' });
    expect(validateRuleDraft({ ...automatic, hardCap: '', confirmAutoExec: true }, now)).toMatchObject({ ok: false });
    expect(validateRuleDraft({ ...automatic, walkerInterval: '4', confirmAutoExec: true }, now)).toMatchObject({ ok: false });
    expect(validateRuleDraft({ ...automatic, confirmAutoExec: true }, now)).toMatchObject({
      ok: true, fields: { mode: 'AUTO_EXEC', confirmAutoExec: true, autoExecConfirmedAtUtcMs: now,
        walkerConfig: { enabled: true, startAt: 'MID', hardPriceCapAbs: '1.70', maxConcessionFromStart: '0.10',
          stepSize: '0.01', intervalSeconds: 20 } },
    });
  });

  it('applies the 50% and 200% presets exactly and leaves non-credit combos unfilled', () => {
    expect(creditPreset('1.55', 50)).toBe('0.775');
    expect(creditPreset('1.55', 200)).toBe('3.10');
    expect(creditPreset('0.000003', 50)).toBe('0.000002');
    for (const credit of [null, undefined, 'NaN', '-1.55', '0.00']) {
      expect(creditPreset(credit, 50)).toBeNull();
      expect(creditPreset(credit, 200)).toBeNull();
    }
  });

  it('offers renewal at the exact deadline and preserves the token for ambiguous submission', () => {
    expect(semiAutoPreviewAction(preview, now)).toEqual({ kind: 'submit', label: 'Ejecutar Cierre Precargado', seconds: 30 });
    expect(semiAutoPreviewAction(preview, now + 29_999)).toMatchObject({ kind: 'submit', seconds: 1 });
    expect(semiAutoPreviewAction(preview, now + 30_000)).toEqual({
      kind: 'renew', label: 'Renovar Preview & Ejecutar', seconds: 0,
    });
    expect(semiAutoPreviewAction(preview, now + 30_001, true)).toMatchObject({ kind: 'retry' });
    expect(semiAutoPreviewAction({ ...preview, previewToken: null }, now)).toBeNull();
  });

  it('disables missing levels and formats valid levels and structural timeframe', () => {
    const chips = structuralChips({ ZERO_GAMMA: 717.10, CALL_WALL: null, PUT_WALL: NaN });
    expect(chips).toEqual([
      { anchor: 'ZERO_GAMMA', label: 'Zero-Gamma', value: '717.10', display: '717.10', disabled: false },
      { anchor: 'CALL_WALL', label: 'Call Wall', value: null, display: '—', disabled: true },
      { anchor: 'PUT_WALL', label: 'Put Wall', value: null, display: '—', disabled: true },
      { anchor: 'SMA_200', label: 'SMA 200', value: null, display: '—', disabled: true },
    ]);
    expect(triggerBranchLabel('STRUCTURAL', '1h')).toBe('ESTRUCTURAL 1H');
    expect(triggerBranchLabel('SL', null)).toBe('SL');
  });
});
