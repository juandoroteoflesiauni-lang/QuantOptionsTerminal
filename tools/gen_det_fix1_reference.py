"""DET-FIX-1: prefijos independientes, stdlib, sin red ni datos de mercado."""
from datetime import datetime
from math import erf, fsum, log, sqrt
from pathlib import Path
from statistics import median, pstdev
import json


def utc(iso):
    return int(datetime.fromisoformat(iso + "+00:00").timestamp())


def candle(t, o, h, l, c, volume):
    return dict(time=t, open=o, high=h, low=l, close=c, volume=volume)


def phi(z):
    return (1 + erf(z / sqrt(2))) / 2


def atr(prefix):
    # Expansión de los pesos de Wilder sin usar el acumulador de producción.
    spans = [max(b["high"], a["close"]) - min(b["low"], a["close"])
             for a, b in zip(prefix, prefix[1:])]
    spans.insert(0, prefix[0]["high"] - prefix[0]["low"])
    weights = [(13/14)**(len(prefix) - max(14, i+1)) / 14 for i in range(len(prefix))]
    return fsum(x*w for x, w in zip(spans, weights))


def classify(prefix, level):
    current = prefix[-1]
    past = prefix[-21:-1]
    width = current["high"] - current["low"]
    position = 2 * (current["close"] - current["low"]) / width - 1
    change = current["close"] - current["open"]
    volatility = atr(prefix[:-1])
    z = (change / pstdev(b["close"] - b["open"] for b in past)
         if change else position * width / volatility)
    logs = [log(b["volume"]) for b in past]
    m = median(logs)
    rvol = (log(current["volume"]) - m) / (median(abs(v-m) for v in logs) * 1.4826)
    distance = abs(level - min(current["high"], max(current["low"], level))) / volatility
    compression = abs(change) / volatility
    factors = (rvol/2, 2-compression/0.35, abs(position)/0.6, 2-distance/0.25)
    score = 1
    for factor in factors:
        score *= sorted([0, factor, 1])[1]
    return dict(buyFraction=phi(z), sellFraction=phi(-z), barDeltaBvc=current["volume"]*erf(z/sqrt(2)),
                rvolZ=rvol, effortVsResultScore=score, absorption=min(factors) >= 1, priorAtr=volatility)


def generate():
    start = utc("2026-03-05T14:30")
    bars = [candle(start+300*i, 100, 101+i%3/4, 99, 100+(i%7-3)/4, 100+13*(i%11))
            for i in range(47)]
    bars += [candle(start+300*47, 100.8, 101, 99, 100.8, 5000),
             candle(start+300*48, 100, 101.5, 99.8, 100.9, 140),
             candle(start+300*49, 100.75, 101, 99, 100.95, 2200)]
    rows = [classify(bars[:i], 101) for i in range(21, len(bars)+1)]
    for i, row in enumerate(rows):
        row["cvdBvc"] = fsum(x["barDeltaBvc"] for x in rows[:i+1])
    volume = sum(b["volume"] for b in bars[-24:])
    alignment = (1 + fsum(x["barDeltaBvc"] for x in rows[-24:]) / volume) / 2
    absorption = fsum(x["effortVsResultScore"] for x in rows[-3:]) / 3
    close = utc("2026-03-06T21:00")
    opening = utc("2026-03-09T13:30")
    history = [candle(close-60*(20-i), 100, 101, 99, 100-(i%2)/4, 100+i) for i in range(20)]
    gap = [candle(opening, 100, 103.2, 99.8, 103, 350), candle(opening+60, 103, 104, 103, 103.5, 220)]
    flip = candle(opening+120, 100.7, 100.9, 99, 100, 280)
    sweep = candle(opening, 100, 101.5, 99, 100.2, 3000)
    scale = atr(history)
    assert sweep["high"] - 101 >= scale*.15 and 101 - sweep["close"] >= scale*.08
    assert classify(history+[sweep], 101)["rvolZ"] >= 1.5
    assert gap[1]["low"] - history[-1]["high"] >= .2 * atr(history+gap[:1])
    axis = [100, 107.9, 108, 111, 117, None, 93]
    accepted = []
    for i, y in enumerate(axis):
        if y is not None and all(abs(y-axis[j]) >= 16 for j in accepted):
            accepted.append(i)
    return dict(bars=bars, rows=rows, alignment=alignment, absorptionScore=absorption,
                cdf=[[x, phi(x)] for x in [-12, -6, -3, -1, -.2, 0, .2, 1, 3, 6, 12]],
                history=history, gap=gap, flip=flip, sweep=sweep, atr=scale,
                gapBounds=[history[-1]["high"], gap[1]["low"]],
                axis=axis, visible=[i in accepted for i in range(len(axis))])


if __name__ == "__main__":
    path = Path(__file__).resolve().parents[1] / "fixtures" / "det_fix1_reference.json"
    path.write_text(json.dumps(generate(), allow_nan=False, indent=2) + "\n", encoding="utf8", newline="\n")
