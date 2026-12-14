"""Offline disclosure and geometry examples. No market data."""
from decimal import Decimal
from itertools import combinations
import json
from math import isfinite
from pathlib import Path


def visibility(values, spacing):
    """Choose the lexicographically largest feasible set via conflict elimination."""
    coords = {i: float(x) for i, x in enumerate(values) if x is not None and isfinite(float(x))}
    conflicts = {i: set() for i in coords}
    for i, j in combinations(coords, 2):
        if abs(coords[i] - coords[j]) < spacing:
            conflicts[i].add(j)
            conflicts[j].add(i)
    remaining = set(coords)
    accepted = set()
    while remaining:
        winner = min(remaining)
        accepted.add(winner)
        remaining.difference_update(conflicts[winner] | {winner})
    return [i in accepted for i in range(len(values))]


priority = "spot callWall putWall zeroGamma poc vah val pdh pdl orh orl pmh pml maxPain autoSupProj autoResProj autoEvtProj Strike BE".split()
cases = [
    ([100, 107.9, 108, 111, 117, None, 93], 16),
    ([None, "NaN", "Infinity", "-Infinity", 0, 0, 15.999999, -16, 16, 31, 32], 16),
    ([10, 18, 26, 42, 22, -6], 8),
    ([0, 12, 24, 36, 48], 16),
    ([], 16),
]
for index in range(1, len(priority)):
    coords = [None] * len(priority)
    coords[index - 1:index + 1] = [45, 45]
    cases.append((coords, 16))

# Hand-derived clipping cases on a 420 x 200 canvas, last visible UTC second 180.
paths = [
    [100, None, 25, [0, 25]], [180, None, 25, [0, 25]], [181, None, 25, None],
    [110, -7, 30, [0, 30]], [150, 12, 0, [12, 0]], [150, 420, 10, None],
    [150, 11, 201, None], [150, 11, -1, None], [150, 11, None, None],
    [150, "NaN", 25, None], [100, 15, "NaN", None],
]
sigma = (Decimal('0.0002') * 2).sqrt()
data = dict(priority=priority, paths=paths,
            axis=[dict(values=v, spacing=d, visible=visibility(v, d)) for v, d in cases],
            header=f"Sigma 2D {sigma:.2%} · BGK +1σ {Decimal('0.315'):.2%}",
            bvc=[["0.25", "0.71", "25.0% / 0.71"], ["0.75", "0", "75.0% / 0.00"],
                 ["NaN", "NaN", "— / —"]])
out = Path(__file__).resolve().parents[1] / 'fixtures/det_fix2b_reference.json'
out.write_text(json.dumps(data, indent=2, ensure_ascii=False, allow_nan=False) + '\n',
               encoding='utf-8', newline='\n')
