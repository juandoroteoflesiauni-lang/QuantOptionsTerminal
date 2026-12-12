interface IsotonicTable {
  readonly x: readonly number[];
  readonly y: readonly number[];
}

export interface FrozenMultinomial {
  readonly center: readonly number[];
  readonly scale: readonly number[];
  readonly coefficients: readonly (readonly number[])[];
  readonly intercept: readonly number[];
  readonly isotonic: readonly IsotonicTable[];
}

function interpolate(probability: number, table: IsotonicTable): number {
  const first = table.x[0];
  const last = table.x.at(-1);
  if (first === undefined || last === undefined) return Number.NaN;
  if (probability <= first) return table.y[0] ?? Number.NaN;
  if (probability >= last) return table.y.at(-1) ?? Number.NaN;

  for (let index = 1; index < table.x.length; index += 1) {
    const right = table.x[index];
    const left = table.x[index - 1];
    const yRight = table.y[index];
    const yLeft = table.y[index - 1];
    if (right === undefined || left === undefined || yRight === undefined || yLeft === undefined) {
      return Number.NaN;
    }
    if (probability <= right) return yLeft + (yRight - yLeft) * (probability - left) / (right - left);
  }
  return Number.NaN;
}

/** Probabilities in class order -1, 0, +1, normalized after classwise isotonic calibration. */
export function predictFrozenMultinomial(model: FrozenMultinomial, features: readonly number[]): readonly number[] {
  const unavailable = [Number.NaN, Number.NaN, Number.NaN];
  if (
    features.length === 0 || features.length !== model.center.length || features.length !== model.scale.length ||
    model.coefficients.length !== 3 || model.intercept.length !== 3 || model.isotonic.length !== 3 ||
    !features.every(Number.isFinite) || !model.center.every(Number.isFinite) ||
    !model.scale.every((value) => Number.isFinite(value) && value > 0) ||
    !model.intercept.every(Number.isFinite) ||
    !model.coefficients.every((row) => row.length === features.length && row.every(Number.isFinite)) ||
    !model.isotonic.every(({ x, y }) =>
      x.length > 0 && x.length === y.length &&
      x.every((value, i) => Number.isFinite(value) && value >= 0 && value <= 1 && (i === 0 || value > Number(x[i - 1]))) &&
      y.every((value, i) => Number.isFinite(value) && value >= 0 && value <= 1 && (i === 0 || value >= Number(y[i - 1])))
    )
  ) return unavailable;

  const scaled = features.map((value, i) => Math.max(-6, Math.min(6,
    (value - Number(model.center[i])) / Number(model.scale[i]),
  )));
  const logits = model.coefficients.map((row, i) =>
    row.reduce((acc, coefficient, j) => acc + coefficient * Number(scaled[j]), Number(model.intercept[i])),
  );
  const max = Math.max(...logits);
  const exponentials = logits.map((logit) => Math.exp(logit - max));
  const partition = exponentials.reduce((sum, current) => sum + current, 0);
  const adjusted = model.isotonic.map((table, i) => Math.max(1e-12, interpolate(Number(exponentials[i]) / partition, table)));
  const normalizer = adjusted.reduce((sum, current) => sum + current, 0);
  return normalizer > 0 && Number.isFinite(normalizer) ? adjusted.map((value) => value / normalizer) : unavailable;
}
