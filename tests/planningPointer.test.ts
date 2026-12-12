import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { projectPlanningPointer, planningPointerValues } from '../web/src/components/options/map/planningPointer.js';
import { createPointerStore } from '../web/src/components/options/map/mapShared.js';

type Projection = Parameters<typeof projectPlanningPointer>;
const reference = JSON.parse(readFileSync('fixtures/planning_pointer.json', 'utf8')) as {
  geometry: {
    name: string; frame: Projection[3]; matrix: Projection[2];
    clientX: number; clientY: number; x: number; y: number; anchorX: number; anchorY: number;
  }[];
  pricing: {
    market: 'AR' | 'US'; spot: number; price: number; days: number; elapsed: number; before: boolean;
    step: number; target: number; day: number;
  }[];
};

describe('Planning map coordinates', () => {
  it.each(reference.geometry)('projects one observation for the SVG and tooltip in $name', row => {
    const result = projectPlanningPointer(row.clientX, row.clientY, Object.freeze(row.matrix), Object.freeze(row.frame));
    if (!result) throw new Error('Valid geometry must project');
    for (const key of ['x', 'y', 'anchorX', 'anchorY'] as const) {
      expect(Math.abs(result[key] - row[key])).toBeLessThanOrEqual(1e-9);
    }
  });
  it.each(reference.pricing)('uses the same price grid for inspection and goal $market/$spot at $elapsed', row => {
    expect(planningPointerValues(row.price, row.elapsed, row.market, row.spot, row.days, row.before))
      .toEqual({ price: row.target, elapsed: row.day, step: row.step });
  });
  it('does not fabricate coordinates or prices for disconnected geometry and missing values', () => {
    const [row] = reference.geometry;
    if (!row) throw new Error('Missing desktop example');
    const { frame, matrix } = row;
    expect(projectPlanningPointer(5, 4, { ...matrix, a: 0 }, frame)).toBeNull();
    expect(projectPlanningPointer(5, 4, matrix, { ...frame, width: 0 })).toBeNull();
    expect(projectPlanningPointer(NaN, 4, matrix, frame)).toBeNull();
    expect(planningPointerValues(NaN, 5, 'AR', 45, 10, true)).toBeNull();
    expect(planningPointerValues(25, 5, 'US', NaN, 10, true)).toBeNull();
    expect(planningPointerValues(25, 5, 'US', 45, 0, false)).toBeNull();
  });
  it('publishes without a second animation frame and detaches observers', () => {
    const store = createPointerStore();
    const history: unknown[] = [];
    const unsubscribe = store.subscribe(() => { history.push(store.get()); });
    const row = reference.geometry[1];
    if (!row) throw new Error('Missing nested scroll example');
    const point = Object.freeze({ ...row, elapsed: 7, price: 7100 });
    store.set(point);
    store.set(point);
    store.set(null);
    unsubscribe();
    store.set(point);
    expect(history).toEqual([point, null]);
  });
});
