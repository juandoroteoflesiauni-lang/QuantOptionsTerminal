/** Entradas ordenadas por prioridad. Un nivel oculto no bloquea los siguientes. */
export function visibleAxisLabels(coordinates: readonly (number | null)[]): boolean[] {
  const kept: number[] = [];
  return coordinates.map(y => {
    if (y === null || !Number.isFinite(y) || kept.some(previous => Math.abs(previous - y) < 8)) return false;
    kept.push(y);
    return true;
  });
}
