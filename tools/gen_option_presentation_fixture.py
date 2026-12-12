"""Independent presentation oracle. Uses Decimal and documented producer units only."""

from datetime import datetime, timezone
from decimal import Decimal, ROUND_HALF_UP
import json
from pathlib import Path
import sys


def decimal_text(number, places):
    """Use Spanish grouping after rounding the decimal magnitude."""
    magnitude = abs(Decimal(str(number)))
    magnitude = magnitude.quantize(Decimal(1).scaleb(-places), rounding=ROUND_HALF_UP)
    return f"{magnitude:,.{places}f}".translate(str.maketrans(",.", ".,"))


stamp = int(datetime(2026, 5, 26, 14, 30, tzinfo=timezone.utc).timestamp())
expiry_stamp = int(datetime(2026, 5, 27, 20, tzinfo=timezone.utc).timestamp())
arb_iv, arb_rv = Decimal("0.246"), Decimal("0.211")
arb_spread = (arb_iv - arb_rv) * 100
active_spread = Decimal("24.6") - Decimal("21.1")
opening_debit = Decimal("4.25") * 100
credit = Decimal("7.5") * 100
loss = Decimal("8.5") * 100
snapshot_premium = Decimal("18500")
currency_equivalent = snapshot_premium / Decimal("1250")

cases = [
    ["ArOptionsResponse.vrpSpread", float(arb_iv - arb_rv), {}, "available", float(arb_spread), "+" + decimal_text(arb_spread, 1) + " pp", "positive", None],
    ["ActiveExpiryVrpResult.vrpActiveExpiryPts", float(-active_spread), {}, "available", float(-active_spread), "−" + decimal_text(active_spread, 1) + " pp", "negative", None],
    ["BuilderAnalytics.pop", 0.615, {}, "available", 61.5, decimal_text(Decimal("0.615") * 100, 1) + "%", "positive", None],
    ["BuilderAnalytics.netCash", float(-opening_debit), {"currency": "ARS"}, "available", float(-opening_debit), "Débito ARS " + decimal_text(opening_debit, 0), "negative", "ARS"],
    ["BuilderAnalytics.netCash", float(credit), {"currency": "USD"}, "available", float(credit), "Crédito USD " + decimal_text(credit, 0), "positive", "USD"],
    ["EvaluatedOptionStructureDto.netDebitOrCredit", float(-credit), {"currency": "USD"}, "available", float(-credit), "Crédito USD " + decimal_text(credit, 0), "negative", "USD"],
    ["BuilderAnalytics.maxLoss", float(loss), {"currency": "ARS"}, "available", float(loss), "−ARS " + decimal_text(loss, 0), "positive", "ARS"],
    ["BuilderAnalytics.maxGain", -25, {"currency": "USD"}, "available", -25, "−USD 25", "negative", "USD"],
    ["ActiveExpiryVrpResult.daysToExpiry", 0, {"expiryCode": "MAY", "expiryUtcSec": expiry_stamp}, "available", 0, "0,0 días", "zero", None],
    ["VolOiAnomalyDetectionDto.anomalies.length", None, {}, "missing", None, "—", None, None],
    ["VolOiAnomalyDetectionDto.anomalies.length", 0, {}, "available", 0, "0 contratos", "zero", None],
    ["BuilderAnalytics.pop", "nan", {}, "invalid", None, "—", None, None],
    ["BuilderAnalytics.pop", "infinity", {}, "invalid", None, "—", None, None],
    ["BuilderAnalytics.pop", "overflow", {}, "invalid", None, "—", None, None],
    ["BuilderAnalytics.pop", "negative-zero", {}, "available", 0, "0,0%", "zero", None],
    ["BuilderAnalytics.pop", "undefined", {}, "missing", None, "—", None, None],
    ["BuilderAnalytics.netCash", 310, {}, "invalid", None, "—", None, None],
    ["BuilderAnalytics.maxLoss", 0, {"currency": "ARS", "unavailable": True}, "missing", None, "—", None, "ARS"],
    ["FeedsHealthPulseProvider.latencyMs", -1, {"invalid": True}, "invalid", None, "—", None, None],
    ["FeedsHealthPulseProvider.latencyMs", 17, {"asOfUtcSec": stamp}, "available", 17, "17 ms", "positive", None],
    ["FeedsHealthPulseProvider.latencyMs", 19, {"asOfUtcSec": stamp * 1000}, "available", 19, "19 ms", "positive", None],
    ["UsVolSurfaceResponseDto.surface.iv20d", 5.25, {}, "available", 525, "525,00%", "positive", None],
    ["UsVolSurfaceResponseDto.surface.iv20d", 0.31, {"stale": True, "source": "ORATS_DELAYED_CORE", "asOfUtcSec": stamp, "reason": "timeout"}, "stale", None, "—", None, None],
    ["ArOptionsResponse.exposureSummary.netGex", -1250000, {}, "available", -1250000, "−ARS 1,25 M / 1% spot", "negative", "ARS"],
    ["UsSnapshotResponseDto.exposureSummary.netGex", 0, {}, "available", 0, "USD 0 / 1% spot", "zero", "USD"],
]
result = {
    "cases": cases,
    "utc": {"sec": stamp, "iso": "2026-05-26T14:30:00.000Z", "expirySec": expiry_stamp},
    "flows": {
        "ar": {"input": float(snapshot_premium), "equivalent": float(currency_equivalent), "display": "+ARS 18.500"},
        "us": {"input": -250, "display": "−USD 250"},
    },
    "active": {"iv": float(arb_iv * 100), "rv": float(arb_rv * 100), "spread": float(active_spread)},
    "byma": {"vrp": float(arb_iv - arb_rv), "rv20": float(arb_rv), "rv60": 0.297, "expected": [3.5, 21.1, 29.7]},
    "orats": {"rawIv": 0.31, "iv": 31, "rank": 17.49, "percentile": 12.75},
    "quotes": {"bid": 2.75, "ask": 3.25, "multiplier": 100, "openInterest": 0},
    "risk": {
        "debit": float(opening_debit), "commission": 12, "loss": float(loss),
        "pop": 0.615, "equilibrium": 105.125, "moveAbs": 5.5, "movePct": 5.25,
    },
}
target = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(__file__).resolve().parents[1] / "fixtures/option_presentation_reference.json"
target.write_text(json.dumps(result, ensure_ascii=False, indent=2, allow_nan=False) + "\n", encoding="utf-8", newline="\n")
