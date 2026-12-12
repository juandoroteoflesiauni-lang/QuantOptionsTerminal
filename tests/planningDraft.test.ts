import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
const modulePath = '../web/src/components/options/planningDraft';
type PricedLeg = { type: 'C' | 'P'; side: number; premium: number; delta: number; iv: number; thetaDay: number };
type BuilderLeg = { id: string; qty: number; iv: number; };
type Structure = { name: string; legs: BuilderLeg[] };
type PlanningDraft = Structure & { pending: Structure | null; manual: boolean; budget: number; goal: { price: number | null } };
const { draftKey, emptyDraft, proposalLegs, reviseStructure, parseCapital, hedgeSize } = await import(modulePath) as {
  draftKey: (key: string, expiry: string) => string;
  emptyDraft: (us: boolean) => PlanningDraft;
  proposalLegs: (legs: readonly PricedLeg[], units: number) => BuilderLeg[];
  reviseStructure: (draft: PlanningDraft, action: { type: string; structure?: Structure; legs?: BuilderLeg[] }) => PlanningDraft;
  parseCapital: (text: string, minimum: number) => number;
  hedgeSize: (delta: number, sensitivity: number) => number;
};

const fixture = JSON.parse(readFileSync('fixtures/planning_draft.json', 'utf8')) as {
  units: number;
  legs: PricedLeg[];
  editor: Omit<BuilderLeg, 'id'>[];
  scopes: [string, string, number][];
  paths: [string, number | null, boolean, boolean][];
  capital: [string, number, number | null][];
  hedge: [number | null, number | null, number | null][];
};

describe('Planificación · borradores por mercado, símbolo y vencimiento', () => {
  it('separates same ticker in two markets and different expirations', () => {
    const scopes = fixture.scopes.map(([symbol, expiry, budget]) => {
      const draft = emptyDraft(symbol.startsWith('US:'));
      expect(draft.budget).toBe(budget);
      expect(draft.legs).toHaveLength(0);
      expect(draft.goal.price).toBeNull();
      return draftKey(symbol, expiry);
    });
    expect(new Set(scopes).size).toBe(fixture.scopes.length);
  });

  it('preserves ratios, prices per share, expiration metadata and IV in percentage points', () => {
    const initial = Object.freeze(fixture.legs.map(leg => Object.freeze({ ...leg })));
    const next = proposalLegs(initial, fixture.units);
    expect(next).toHaveLength(fixture.editor.length);
    expect(new Set(next.map(leg => leg.id)).size).toBe(next.length);
    for (const [i, leg] of next.entries()) {
      const expected = fixture.editor[i];
      if (!expected) throw new Error('Missing expected calendar leg');
      expect(Math.abs(expected.iv - leg.iv)).toBeLessThanOrEqual(1e-9);
      expect(leg).toMatchObject({ ...expected, iv: leg.iv });
    }
  });

  it('retains noncalculable prices and true zero Greeks', () => {
    const near = fixture.legs[0];
    if (!near) throw new Error('Missing front expiry');
    const [leg] = proposalLegs([{ ...near, type: 'P', premium: NaN, iv: NaN, delta: 0, thetaDay: 0 }], 1);
    expect(leg).toMatchObject({ type: 'Put', premium: NaN, iv: NaN, delta: 0, theta: 0 });
  });

  it.each(fixture.capital)('validates whole currency %s at minimum %i', (text, min, expected) => {
    expect(parseCapital(text, min)).toBe(expected ?? Number.NaN);
  });

  it.each(fixture.hedge)('sizes delta %s with sensitivity %s', (delta, sensitivity, qty) => {
    expect(hedgeSize(delta ?? NaN, sensitivity ?? NaN)).toBe(qty ?? NaN);
  });

  it.each(fixture.paths)('%s', (steps, qty, manual, pending) => {
    const proposal = { name: 'Calendario', legs: proposalLegs(fixture.legs, fixture.units) };
    const front = proposal.legs[0];
    if (!front) throw new Error('Expected at least one translated leg');
    let draft = emptyDraft(false);
    for (const step of steps.split(' ')) {
      Object.freeze(draft);
      switch (step) {
        case 'offer': draft = reviseStructure(draft, { type: 'offer', structure: proposal }); break;
        case 'empty': draft = reviseStructure(draft, { type: 'offer', structure: { name: '', legs: [] } }); break;
        case 'edit': draft = reviseStructure(draft, { type: 'edit', legs: [{ ...front, qty: 9 }] }); break;
        case 'delete': draft = reviseStructure(draft, { type: 'edit', legs: [] }); break;
        case 'replace': case 'keep': draft = reviseStructure(draft, { type: step }); break;
        default: throw new Error(step);
      }
    }
    expect(draft.legs[0]?.qty ?? null).toBe(qty);
    expect(draft.manual).toBe(manual);
    expect(draft.pending).toEqual(pending ? proposal : null);
  });
});
