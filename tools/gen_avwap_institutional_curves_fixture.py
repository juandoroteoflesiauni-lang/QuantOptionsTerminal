"""Independent Python reference generator for Prompt #16 causal AVWAP detectors & curve projection."""

from __future__ import annotations

import json
import math
import statistics
from datetime import datetime, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

ET_TZ = ZoneInfo("America/New_York")


def bar_price(bar: dict) -> float:
    vw = bar.get("vw")
    if isinstance(vw, (int, float)) and math.isfinite(vw) and vw > 0.0:
        return float(vw)
    return (float(bar["high"]) + float(bar["low"]) + float(bar["close"])) / 3.0


def et_date(ts_sec: int) -> str:
    return datetime.fromtimestamp(ts_sec, tz=timezone.utc).astimezone(ET_TZ).date().isoformat()


def compute_atr_and_rvol(bars: list[dict], period: int = 14, rvol_window: int = 20) -> dict:
    tr_hist: list[float] = []
    atr14: list[float | None] = []
    atr14_prev: list[float | None] = []
    prev_close: list[float | None] = []
    rvol_z: list[float | None] = []
    prior_vols: list[float] = []

    prev_c = math.nan
    prev_atr = math.nan
    for idx, b in enumerate(bars):
        h = float(b["high"])
        l = float(b["low"])
        c = float(b["close"])
        v = float(b["volume"])
        if idx == 0:
            tr = h - l
            prev_close.append(None)
            atr14_prev.append(None)
        else:
            prev_close.append(prev_c)
            atr14_prev.append(prev_atr if math.isfinite(prev_atr) else None)
            tr = max(h - l, abs(h - prev_c), abs(l - prev_c))

        tr_hist.append(tr)
        if len(tr_hist) < period:
            cur_atr = math.nan
        elif len(tr_hist) == period:
            cur_atr = sum(tr_hist) / period
        else:
            cur_atr = (prev_atr * (period - 1) + tr) / period
        atr14.append(cur_atr if math.isfinite(cur_atr) else None)

        if len(prior_vols) < rvol_window or v <= 0.0:
            rvol_z.append(None)
        else:
            logs = [math.log(max(x, 1.0)) for x in prior_vols[-rvol_window:]]
            med = statistics.median(logs)
            mad = statistics.median([abs(x - med) for x in logs])
            denom = 1.4826 * mad + 1e-6
            rvol_z.append((math.log(max(v, 1.0)) - med) / denom)
        if v > 0.0:
            prior_vols.append(v)

        prev_c = c
        prev_atr = cur_atr

    return {
        "atr14": atr14,
        "atr14Prev": atr14_prev,
        "prevClose": prev_close,
        "rvolZ": rvol_z,
    }


def detect_events(bars: list[dict], ind: dict) -> dict:
    climax_gaps: list[dict] = []
    prev_date: str | None = None
    for idx, b in enumerate(bars):
        td = et_date(int(b["time"]))
        rz = ind["rvolZ"][idx]
        ap = ind["atr14Prev"][idx]
        pc = ind["prevClose"][idx]
        is_transition = prev_date is not None and td != prev_date
        prev_date = td
        if rz is None or ap is None or ap <= 0.0:
            continue
        if rz < 3.0:
            continue
        o = float(b["open"])
        h = float(b["high"])
        l = float(b["low"])
        c = float(b["close"])
        rng = h - l
        if rng <= 0.0:
            continue
        pos = (c - l) / rng
        bull_ext = pos >= 0.75
        bear_ext = pos <= 0.25
        if is_transition and pc is not None and abs(o - pc) >= 1.8 * ap:
            gap = o - pc
            if gap > 0.0 and bull_ext:
                climax_gaps.append({"family": "BREAKAWAY_GAP", "index": idx, "polarity": "LONG", "rvolZ": rz})
            elif gap < 0.0 and bear_ext:
                climax_gaps.append({"family": "BREAKAWAY_GAP", "index": idx, "polarity": "SHORT", "rvolZ": rz})
        if rng >= 1.8 * ap and (bull_ext or bear_ext):
            climax_gaps.append(
                {
                    "family": "VOLUME_CLIMAX",
                    "index": idx,
                    "polarity": "LONG" if bull_ext else "SHORT",
                    "rvolZ": rz,
                }
            )

    # Causal swing detector (mAtr=2.0, lagMin=2)
    mult = 2.0
    lag_min = 2
    mode = "UNINIT"
    cand_high = None
    cand_low = None
    swings: list[dict] = []
    for idx, b in enumerate(bars):
        ap = ind["atr14Prev"][idx]
        if ap is None or ap <= 0.0:
            continue
        h = float(b["high"])
        l = float(b["low"])
        rz = ind["rvolZ"][idx]
        if mode == "UNINIT":
            mode = "INIT"
            cand_high = {"idx": idx, "price": h, "atr": ap, "rz": rz}
            cand_low = {"idx": idx, "price": l, "atr": ap, "rz": rz}
            continue
        if mode == "INIT":
            if h > cand_high["price"]:
                cand_high = {"idx": idx, "price": h, "atr": ap, "rz": rz}
            if l < cand_low["price"]:
                cand_low = {"idx": idx, "price": l, "atr": ap, "rz": rz}
            if (idx - cand_high["idx"] >= lag_min) and (cand_high["price"] - l >= mult * cand_high["atr"]):
                rz_a = cand_high["rz"]
                fam = "SWING_CAUSAL" if (rz_a is not None and rz_a >= 1.5) else ("SWING_NO_RVOL" if rz_a is not None else "SWING_RVOL_UNAVAILABLE")
                swings.append({"family": fam, "anchorIdx": cand_high["idx"], "confirmIdx": idx, "polarity": "SHORT", "rvolZ": rz_a})
                mode = "SEEK_LOW"
                cand_high = None
                cand_low = {"idx": idx, "price": l, "atr": ap, "rz": rz}
            elif (idx - cand_low["idx"] >= lag_min) and (h - cand_low["price"] >= mult * cand_low["atr"]):
                rz_a = cand_low["rz"]
                fam = "SWING_CAUSAL" if (rz_a is not None and rz_a >= 1.5) else ("SWING_NO_RVOL" if rz_a is not None else "SWING_RVOL_UNAVAILABLE")
                swings.append({"family": fam, "anchorIdx": cand_low["idx"], "confirmIdx": idx, "polarity": "LONG", "rvolZ": rz_a})
                mode = "SEEK_HIGH"
                cand_low = None
                cand_high = {"idx": idx, "price": h, "atr": ap, "rz": rz}
        elif mode == "SEEK_HIGH":
            if h >= cand_high["price"]:
                cand_high = {"idx": idx, "price": h, "atr": ap, "rz": rz}
            if (idx - cand_high["idx"] >= lag_min) and (cand_high["price"] - l >= mult * cand_high["atr"]):
                rz_a = cand_high["rz"]
                fam = "SWING_CAUSAL" if (rz_a is not None and rz_a >= 1.5) else ("SWING_NO_RVOL" if rz_a is not None else "SWING_RVOL_UNAVAILABLE")
                swings.append({"family": fam, "anchorIdx": cand_high["idx"], "confirmIdx": idx, "polarity": "SHORT", "rvolZ": rz_a})
                mode = "SEEK_LOW"
                cand_high = None
                cand_low = {"idx": idx, "price": l, "atr": ap, "rz": rz}
        elif mode == "SEEK_LOW":
            if l <= cand_low["price"]:
                cand_low = {"idx": idx, "price": l, "atr": ap, "rz": rz}
            if (idx - cand_low["idx"] >= lag_min) and (h - cand_low["price"] >= mult * cand_low["atr"]):
                rz_a = cand_low["rz"]
                fam = "SWING_CAUSAL" if (rz_a is not None and rz_a >= 1.5) else ("SWING_NO_RVOL" if rz_a is not None else "SWING_RVOL_UNAVAILABLE")
                swings.append({"family": fam, "anchorIdx": cand_low["idx"], "confirmIdx": idx, "polarity": "LONG", "rvolZ": rz_a})
                mode = "SEEK_HIGH"
                cand_low = None
                cand_high = {"idx": idx, "price": h, "atr": ap, "rz": rz}
    return {"climaxGaps": climax_gaps, "swings": swings}


def roll_welford_curve(
    bars: list[dict],
    start_idx: int,
    seed: dict | None,
    or_iv: float | None = None,
    elapsed_base: int = 0,
    tau0: float = 2.0,
) -> list[dict | None]:
    count = int(seed["count"]) if seed else 0
    cum_w = float(seed["cumWeight"]) if seed else 0.0
    mean = float(seed["mean"]) if seed else 0.0
    m2 = float(seed["m2"]) if seed else 0.0

    out: list[dict | None] = []
    for idx, b in enumerate(bars):
        if idx < start_idx:
            out.append(None)
            continue
        p = bar_price(b)
        v = float(b["volume"])
        if v > 0.0 and math.isfinite(p):
            if cum_w <= 0.0:
                count = 1
                cum_w = v
                mean = p
                m2 = 0.0
            else:
                next_w = cum_w + v
                delta = p - mean
                r = (delta * v) / next_w
                mean = mean + r
                m2 = m2 + cum_w * delta * r
                cum_w = next_w
                count += 1
        if cum_w <= 0.0:
            out.append(None)
            continue
        sd = math.sqrt(max(0.0, m2 / cum_w))
        elapsed = elapsed_base + (idx - start_idx)
        alpha = math.exp(-float(elapsed) / tau0)
        if or_iv is not None and math.isfinite(or_iv) and or_iv > 0.0 and elapsed > 0:
            em1 = mean * (or_iv / math.sqrt(252.0))
            sigma_orats = em1 * math.sqrt(float(elapsed) / 6.0)
            sigma_h = math.sqrt(alpha * sigma_orats * sigma_orats + (1.0 - alpha) * sd * sd)
        else:
            sigma_h = sd
        out.append(
            {
                "time": int(b["time"]),
                "value": mean,
                "stdDev": sd,
                "sigmaHybrid": sigma_h,
                "upper1": mean + sigma_h,
                "lower1": mean - sigma_h,
                "upper2": mean + 2.0 * sigma_h,
                "lower2": mean - 2.0 * sigma_h,
                "upper2_5": mean + 2.5 * sigma_h,
                "lower2_5": mean - 2.5 * sigma_h,
                "state": {"count": count, "cumWeight": cum_w, "mean": mean, "m2": m2},
            }
        )
    return out


def main() -> None:
    start_ts = int(datetime(2026, 8, 3, 13, 30, tzinfo=timezone.utc).timestamp())
    bars: list[dict] = []
    # Build 40 synthetic deterministic daily bars starting 2026-08-03 (avoid weekends cleanly with Mon-Fri schedule)
    cur_dt = datetime(2026, 8, 3, 13, 30, tzinfo=timezone.utc)
    day_offsets = []
    while len(day_offsets) < 40:
        if cur_dt.weekday() < 5:
            day_offsets.append(int(cur_dt.timestamp()))
        cur_dt = datetime.fromtimestamp(int(cur_dt.timestamp()) + 86_400, tz=timezone.utc)

    for i, ts in enumerate(day_offsets):
        base = 500.0 + i * 0.4
        o = base
        h = base + 2.5
        l = base - 2.2
        c = base + 0.5
        v = 10_000_000.0 + (i % 5) * 300_000.0
        # Inject causal VOLUME_CLIMAX + swing reversal around idx 24, BREAKAWAY_GAP at idx 26
        if i == 24:
            o = base - 1.0
            l = base - 8.5
            h = base - 0.5
            c = base - 8.0
            v = 45_000_000.0
        elif i == 25:
            o = base - 7.5
            l = base - 8.2
            h = base + 1.0
            c = base + 0.6
            v = 16_000_000.0
        elif i == 26:
            o = base + 9.0
            l = base + 8.5
            h = base + 18.0
            c = base + 17.5
            v = 55_000_000.0
        elif i == 27:
            o = base + 17.0
            l = base + 5.0
            h = base + 17.2
            c = base + 6.0
            v = 15_000_000.0

        bars.append(
            {
                "time": ts,
                "open": o,
                "high": h,
                "low": l,
                "close": c,
                "volume": v,
                "vw": (h + l + c) / 3.0,
            }
        )

    ind = compute_atr_and_rvol(bars)
    events = detect_events(bars, ind)

    # Test curve projection:
    # 1) Full curve starting at idx 10 across all 40 bars
    full_from_10 = roll_welford_curve(bars, 10, None, or_iv=0.22, elapsed_base=0)
    # 2) Pre-window seed taken at idx 29 -> projecting only truncated slice bars[30:]!
    seed_at_29 = full_from_10[29]["state"]
    truncated_curve = roll_welford_curve(bars[30:], 0, seed_at_29, or_iv=0.22, elapsed_base=20)

    payload = {
        "bars": bars,
        "indicators": ind,
        "events": events,
        "fullFrom10": full_from_10,
        "seedAt29": seed_at_29,
        "truncatedFrom30": truncated_curve,
    }
    out_path = Path(__file__).resolve().parent.parent / "fixtures" / "avwap_institutional_curves_reference.json"
    out_path.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
    print(f"Wrote {out_path} ({len(bars)} bars, climaxGaps={len(events['climaxGaps'])}, swings={len(events['swings'])})")


if __name__ == "__main__":
    main()
