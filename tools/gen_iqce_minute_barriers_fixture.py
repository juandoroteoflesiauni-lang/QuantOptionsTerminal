"""Independent Decimal, timestamp-set reference for finalized-minute barriers."""
from decimal import Decimal
from pathlib import Path
import json

ROOT = Path(__file__).resolve().parents[1]
START = 1_735_913_400
CASES = {
    "upper_before_lower": (1, [(102, 100), (101, 98), (105, 97)]),
    "short_target": (-1, [(101, 98), (103, 97), (102, 98)]),
    "same_minute": (1, [(103, 97), (101, 99), (101, 99)]),
    "timeout_exact_close": (1, [(101, 99), (100, 100), (101, 99)]),
    "gap": (1, [(101, 99), None, (104, 97)]),
    "truncated": (-1, [(101, 99)]),
    "expires_after_session": (1, [(101, 99), (101, 99), (103, 97)]),
    "invalid_zero_sigma": (1, [(101, 99), (101, 99), (103, 97)]),
}

def reference(name, side, extrema):
    vol = Decimal(0 if name == "invalid_zero_sigma" else "0.02")
    start = START
    expiry = start + 180
    close = expiry if name != "expires_after_session" else expiry - 60
    entry = Decimal(100)
    barriers = (entry - entry * vol, entry + entry * vol)
    by_end = {start + 60 * (i + 1): pair for i, pair in enumerate(extrema) if pair is not None}
    output = dict(outcome=None, status="INCOMPLETE", resolutionTime=None, mfe=None,
                  mae=None, timeToMfe=None, timeToMae=None, timeToTarget=None,
                  lower=float(barriers[0]), upper=float(barriers[1]))
    if not vol:
        output["status"] = "INVALID"
    elif close >= expiry and set(by_end) == {start + 60, start + 120, expiry}:
        outcomes = {}
        price_moves = [(Decimal(0), start)]
        for timestamp, (high, low) in by_end.items():
            touches = {-1 for value in (low,) if value <= barriers[0]}
            if high >= barriers[1]:
                touches.add(1)
            if touches:
                outcomes[timestamp] = touches
            price_moves.extend(((side * (Decimal(high) - entry), timestamp),
                                (side * (Decimal(low) - entry), timestamp)))
        resolution = min(outcomes, default=expiry)
        touches = outcomes.get(resolution, {0})
        outcome = next(iter(touches)) if len(touches) == 1 else None
        mfe, mfe_at = max(price_moves, key=lambda point: (point[0], -point[1]))
        mae, mae_at = min(price_moves)
        output.update(outcome=outcome, resolutionTime=resolution,
                      status="DOUBLE_TOUCH" if outcome is None else "RESOLVED",
                      mfe=float(mfe), mae=float(mae), timeToMfe=mfe_at - start,
                      timeToMae=mae_at - start, timeToTarget=resolution-start if outcome == side else None)
    request = dict(decisionTime=start, entry=int(entry), volatility=float(vol),
                   horizonSeconds=180, sessionClose=close, upperMultiplier=1, lowerMultiplier=1, side=side)
    bars = [dict(time=timestamp - 60, open=100, high=pair[0], low=pair[1], close=100, volume=10)
            for timestamp, pair in by_end.items()]
    return dict(name=name, request=request, bars=bars, expected=output)

if __name__ == "__main__":
    target = ROOT / "fixtures/iqce_minute_barriers_reference.json"
    fixture = [reference(name, side, extrema) for name, (side, extrema) in CASES.items()]
    target.write_text(json.dumps(fixture, indent=2, allow_nan=False) + "\n", encoding="utf-8", newline="\n")
