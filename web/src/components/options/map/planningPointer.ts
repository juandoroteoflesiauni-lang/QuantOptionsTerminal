type Matrix2D = Readonly<{ a: number; b: number; c: number; d: number; e: number; f: number }>;
type Frame = Readonly<{ left: number; top: number; width: number; height: number }>;

/** Both coordinate systems derive from one client-space observation in CSS pixels. */
export function projectPlanningPointer(
  clientX: number, clientY: number, matrix: Matrix2D, frame: Frame,
) {
  const { a, b, c, d, e, f } = matrix;
  const determinant = a * d - b * c;
  if (!Number.isFinite(determinant) || determinant === 0 || frame.width <= 0 || frame.height <= 0) return null;
  const dx = clientX - e;
  const dy = clientY - f;
  const x = (d * dx - c * dy) / determinant;
  const y = (a * dy - b * dx) / determinant;
  // The tooltip's containing block may include padding or letterboxing outside the viewBox.
  const anchorX = (clientX - frame.left) / frame.width;
  const anchorY = (clientY - frame.top) / frame.height;
  if (![x, y, anchorX, anchorY].every(Number.isFinite)) return null;
  return { x, y, anchorX, anchorY };
}

/** Quantize only the inspected price and date. The crosshair stays under the pointer. */
export function planningPointerValues(
  price: number, elapsed: number, market: 'AR' | 'US' | undefined, spot: number, days: number, beforeExpiry: boolean,
) {
  const step = spot < 50 ? 0.5 : market === 'US' || spot < 1000 ? 1 : 10;
  if (![price, elapsed, spot, days].every(Number.isFinite) || price <= 0 || spot <= 0 || days <= 0) return null;
  const snapped = Math.round(price / step) * step;
  if (snapped <= 0) return null;
  return {
    step,
    price: snapped,
    elapsed: beforeExpiry ? days < 1 ? Math.max(0, Math.min(days, elapsed)) : Math.max(1, Math.min(days, Math.round(elapsed))) : days,
  };
}
