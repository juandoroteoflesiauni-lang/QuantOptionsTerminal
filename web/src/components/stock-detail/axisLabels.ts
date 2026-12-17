/** Entradas ordenadas por prioridad. Un nivel oculto no bloquea los siguientes. */
export function visibleAxisLabels(coordinates: readonly (number | null)[], minSpacingPx = 16): boolean[] {
  if (!(minSpacingPx > 0 && Number.isFinite(minSpacingPx))) {
    throw new RangeError('minSpacingPx debe ser finito y positivo');
  }
  const kept: number[] = [];
  return coordinates.map(y => {
    if (y === null || !Number.isFinite(y) || kept.some(previous => Math.abs(previous - y) < minSpacingPx)) return false;
    kept.push(y);
    return true;
  });
}
