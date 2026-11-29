#!/usr/bin/env python3
"""
Pieza P1-4 — Oráculo independiente en Python 3 stdlib para:
  1) Calendarios causales BYMA / US (3 eras BYMA × EST/EDT × T1_24H/T0_CI × cierres anticipados / feriados / fronteras al segundo).
  2) Resolución Point-in-Time (PIT) de ratios ADR y CEDEAR (enteros, fraccionarios exactos con Fraction, intervalos [validFrom, validTo), zonas horarias y rechazo de tablas inválidas).
  3) Matriz de validación y cálculo exacto de ivOnlyShare.

Restricciones cumplidas:
  - Solo biblioteca estándar de Python (`datetime`, `zoneinfo`, `fractions`, `json`, `pathlib`).
  - Cero red, cero reloj actual, cero importación o ejecución de código TypeScript.
  - Serialización determinista UTF-8, LF, `allow_nan=False`, `sort_keys=True`, `indent=2`, `ensure_ascii=False`.
"""

from __future__ import annotations

from datetime import date, datetime, timezone
from fractions import Fraction
import json
from pathlib import Path
from zoneinfo import ZoneInfo

TZ_NY = ZoneInfo("America/New_York")
TZ_ART = ZoneInfo("America/Argentina/Buenos_Aires")

# Calendario oficial NYSE Group 2020-2028 (feriados completos y cierres anticipados 13:00 ET)
US_CLOSED_DATES = frozenset(
    [
        "2020-01-01", "2020-01-20", "2020-02-17", "2020-04-10", "2020-05-25", "2020-07-03", "2020-09-07", "2020-11-26", "2020-12-25",
        "2021-01-01", "2021-01-18", "2021-02-15", "2021-04-02", "2021-05-31", "2021-07-05", "2021-09-06", "2021-11-25", "2021-12-24",
        "2022-01-17", "2022-02-21", "2022-04-15", "2022-05-30", "2022-06-20", "2022-07-04", "2022-09-05", "2022-11-24", "2022-12-26",
        "2023-01-02", "2023-01-16", "2023-02-20", "2023-04-07", "2023-05-29", "2023-06-19", "2023-07-04", "2023-09-04", "2023-11-23", "2023-12-25",
        "2024-01-01", "2024-01-15", "2024-02-19", "2024-03-29", "2024-05-27", "2024-06-19", "2024-07-04", "2024-09-02", "2024-11-28", "2024-12-25",
        "2025-01-01", "2025-01-09", "2025-01-20", "2025-02-17", "2025-04-18", "2025-05-26", "2025-06-19", "2025-07-04", "2025-09-01", "2025-11-27", "2025-12-25",
        "2026-01-01", "2026-01-19", "2026-02-16", "2026-04-03", "2026-05-25", "2026-06-19", "2026-07-03", "2026-09-07", "2026-11-26", "2026-12-25",
        "2027-01-01", "2027-01-18", "2027-02-15", "2027-03-26", "2027-05-31", "2027-06-18", "2027-07-05", "2027-09-06", "2027-11-25", "2027-12-24",
        "2028-01-17", "2028-02-21", "2028-04-14", "2028-05-29", "2028-06-19", "2028-07-04", "2028-09-04", "2028-11-23", "2028-12-25",
    ]
)

US_EARLY_DATES = frozenset(
    [
        "2020-11-27", "2020-12-24",
        "2021-11-26",
        "2022-11-25",
        "2023-07-03", "2023-11-24",
        "2024-07-03", "2024-11-29", "2024-12-24",
        "2025-07-03", "2025-11-28", "2025-12-24",
        "2026-11-27", "2026-12-24",
        "2027-11-26",
        "2028-07-03", "2028-11-24",
    ]
)

# Feriados nacionales argentinos (Ley 27.399) e inhábiles bursátiles BYMA verificados 2024-2026
BYMA_VERIFIED_HOLIDAYS_2024_2026 = frozenset(
    [
        # 2024
        "2024-01-01", "2024-02-12", "2024-02-13", "2024-03-24", "2024-03-29",
        "2024-04-01", "2024-04-02", "2024-05-01", "2024-05-25", "2024-06-17",
        "2024-06-20", "2024-06-21", "2024-07-09", "2024-08-17", "2024-10-11",
        "2024-10-12", "2024-11-18", "2024-12-08", "2024-12-25", "2024-12-31",
        # 2025
        "2025-01-01", "2025-03-03", "2025-03-04", "2025-03-24", "2025-04-02",
        "2025-04-18", "2025-05-01", "2025-05-25", "2025-06-16", "2025-06-20",
        "2025-07-09", "2025-08-17", "2025-10-12", "2025-11-24", "2025-12-08",
        "2025-12-25", "2025-12-31",
        # 2026
        "2026-01-01", "2026-02-16", "2026-02-17", "2026-03-24", "2026-04-02",
        "2026-04-03", "2026-05-01", "2026-05-25", "2026-06-15", "2026-06-20",
        "2026-07-09", "2026-08-17", "2026-10-12", "2026-11-23", "2026-12-08",
        "2026-12-25", "2026-12-31",
    ]
)


def art_wall_to_utc_sec(date_str: str, time_str: str) -> int:
    y, m, d = (int(x) for x in date_str.split("-"))
    parts = [int(x) for x in time_str.split(":")]
    hh, mm = parts[0], parts[1]
    ss = parts[2] if len(parts) > 2 else 0
    dt_local = datetime(y, m, d, hh, mm, ss, tzinfo=TZ_ART)
    return int(dt_local.astimezone(timezone.utc).timestamp())


def ny_wall_to_utc_sec(date_str: str, time_str: str) -> int:
    y, m, d = (int(x) for x in date_str.split("-"))
    parts = [int(x) for x in time_str.split(":")]
    hh, mm = parts[0], parts[1]
    ss = parts[2] if len(parts) > 2 else 0
    dt_local = datetime(y, m, d, hh, mm, ss, tzinfo=TZ_NY)
    return int(dt_local.astimezone(timezone.utc).timestamp())


def utc_iso_to_sec(iso_str: str) -> int:
    dt = datetime.fromisoformat(iso_str.replace("Z", "+00:00"))
    return int(dt.astimezone(timezone.utc).timestamp())


def sec_to_iso_utc(utc_sec: int) -> str:
    return datetime.fromtimestamp(utc_sec, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def oracle_byma_era_and_window(ar_date: str, settlement_term: str) -> tuple[str, int, int]:
    if ar_date < "2025-07-28":
        return ("BYMA_PRE_JUL2025", 11 * 60, 17 * 60)
    if ar_date < "2026-11-02":
        return ("BYMA_JUL2025_OCT2026", 10 * 60 + 30, 17 * 60)
    close_min = 18 * 60 if settlement_term == "T1_24H" else 17 * 60
    return ("BYMA_NOV2026_PLUS", 10 * 60 + 30, close_min)


def oracle_us_calendar_day(ny_date: str, extra_us_holidays: set[str]) -> dict[str, object]:
    d = date.fromisoformat(ny_date)
    in_cov = 2020 <= d.year <= 2028
    if d.isoweekday() in (6, 7):
        return {
            "status": "WEEKEND",
            "isTradingDay": False,
            "isEarlyCloseDay": False,
            "closeMinEt": None,
            "verified": in_cov,
        }
    # Precedencia 1: Feriado completo prevalece siempre sobre EARLY
    if ny_date in extra_us_holidays or (in_cov and ny_date in US_CLOSED_DATES):
        return {
            "status": "FULL_HOLIDAY",
            "isTradingDay": False,
            "isEarlyCloseDay": False,
            "closeMinEt": None,
            "verified": in_cov,
        }
    if not in_cov:
        return {
            "status": "OUT_OF_COVERAGE",
            "isTradingDay": False,
            "isEarlyCloseDay": False,
            "closeMinEt": None,
            "verified": False,
        }
    if ny_date in US_EARLY_DATES:
        return {
            "status": "EARLY_CLOSE",
            "isTradingDay": True,
            "isEarlyCloseDay": True,
            "closeMinEt": 13 * 60,
            "verified": True,
        }
    return {
        "status": "REGULAR_SESSION",
        "isTradingDay": True,
        "isEarlyCloseDay": False,
        "closeMinEt": 16 * 60,
        "verified": True,
    }


def oracle_byma_calendar_day(
    ar_date: str,
    extra_ar_holidays: set[str],
    assume_unverified_open: bool,
) -> dict[str, object]:
    d = date.fromisoformat(ar_date)
    in_cov = "2024-01-01" <= ar_date <= "2026-12-31"
    if d.isoweekday() in (6, 7):
        return {"status": "WEEKEND", "isTradingDay": False, "verified": in_cov}
    if ar_date in extra_ar_holidays or (in_cov and ar_date in BYMA_VERIFIED_HOLIDAYS_2024_2026):
        return {"status": "FULL_HOLIDAY", "isTradingDay": False, "verified": in_cov}
    if in_cov:
        return {"status": "REGULAR_SESSION", "isTradingDay": True, "verified": True}
    if assume_unverified_open:
        return {"status": "CONDITIONED_UNVERIFIED_SESSION", "isTradingDay": True, "verified": False}
    return {"status": "OUT_OF_COVERAGE", "isTradingDay": False, "verified": False}


def evaluate_oracle_calendar(
    case_id: str,
    utc_sec: int,
    settlement_term: str | None = "T1_24H",
    ar_holidays: list[str] | None = None,
    us_holidays: list[str] | None = None,
    assume_unverified_open: bool = False,
    scenario_kind: str = "NORMATIVE_REAL",
    note: str = "",
) -> dict[str, object]:
    eff_term = "T1_24H" if settlement_term is None else settlement_term
    ar_hols = set(ar_holidays or [])
    us_hols = set(us_holidays or [])

    dt_utc = datetime.fromtimestamp(utc_sec, tz=timezone.utc)
    dt_art = dt_utc.astimezone(TZ_ART)
    dt_ny = dt_utc.astimezone(TZ_NY)

    ar_date = dt_art.strftime("%Y-%m-%d")
    ny_date = dt_ny.strftime("%Y-%m-%d")
    dst_mode = "EDT" if int(dt_ny.utcoffset().total_seconds()) == -4 * 3600 else "EST"

    era, byma_open_min, byma_close_min = oracle_byma_era_and_window(ar_date, eff_term)
    byma_day = oracle_byma_calendar_day(ar_date, ar_hols, assume_unverified_open)
    us_day = oracle_us_calendar_day(ny_date, us_hols)

    art_sec_of_day = dt_art.hour * 3600 + dt_art.minute * 60 + dt_art.second
    ny_sec_of_day = dt_ny.hour * 3600 + dt_ny.minute * 60 + dt_ny.second

    byma_open = bool(byma_day["isTradingDay"]) and (byma_open_min * 60 <= art_sec_of_day < byma_close_min * 60)
    us_close_min = us_day["closeMinEt"]
    ny_open = (
        bool(us_day["isTradingDay"])
        and isinstance(us_close_min, int)
        and (570 * 60 <= ny_sec_of_day < us_close_min * 60)
    )
    has_overlap = byma_open and ny_open
    in_byma_premarket = bool(byma_day["isTradingDay"]) and (6 * 3600 <= art_sec_of_day < byma_open_min * 60)

    if not byma_open:
        if byma_day["status"] == "WEEKEND":
            byma_closed_reason: str | None = "WEEKEND"
        elif byma_day["status"] == "FULL_HOLIDAY":
            byma_closed_reason = "FULL_HOLIDAY"
        elif byma_day["status"] == "OUT_OF_COVERAGE":
            byma_closed_reason = "OUT_OF_CALENDAR_COVERAGE"
        elif art_sec_of_day < byma_open_min * 60:
            byma_closed_reason = "PRE_OPEN"
        else:
            byma_closed_reason = "POST_REGULAR_CLOSE"
    else:
        byma_closed_reason = None

    if not ny_open:
        if us_day["status"] == "WEEKEND":
            us_closed_reason: str | None = "WEEKEND"
        elif us_day["status"] == "FULL_HOLIDAY":
            us_closed_reason = "FULL_HOLIDAY"
        elif us_day["status"] == "OUT_OF_COVERAGE":
            us_closed_reason = "OUT_OF_CALENDAR_COVERAGE"
        elif ny_sec_of_day < 570 * 60:
            us_closed_reason = "PRE_OPEN"
        elif bool(us_day["isEarlyCloseDay"]):
            us_closed_reason = "POST_EARLY_CLOSE"
        else:
            us_closed_reason = "POST_REGULAR_CLOSE"
    else:
        us_closed_reason = None

    if byma_open and ny_open:
        regime = "OVERLAP"
    elif byma_open and not ny_open:
        regime = "BYMA_ONLY"
    elif not byma_open and ny_open:
        regime = "NASDAQ_SOLO_17_18"
    elif in_byma_premarket:
        regime = "PREMARKET_REPRICE"
    else:
        regime = "CLOSED"

    return {
        "caseId": case_id,
        "scenarioKind": scenario_kind,
        "note": note,
        "input": {
            "asOfUtcSec": utc_sec,
            "isoUtc": sec_to_iso_utc(utc_sec),
            "localArt": dt_art.strftime("%Y-%m-%dT%H:%M:%S%z"),
            "localNy": dt_ny.strftime("%Y-%m-%dT%H:%M:%S%z"),
            "settlementTerm": settlement_term,
            "arHolidays": sorted(ar_hols),
            "usHolidays": sorted(us_hols),
            "assumeValidSessionWhenUnverified": assume_unverified_open,
        },
        "expected": {
            "sessionRegime": regime,
            "bymaScheduleEra": era,
            "settlementTerm": eff_term,
            "dstMode": dst_mode,
            "arDateKey": ar_date,
            "nyDateKey": ny_date,
            "bymaOpen": byma_open,
            "nyOpen": ny_open,
            "hasEffectiveOverlap": has_overlap,
            "inBymaPreMarket": in_byma_premarket,
            "isArTradingDay": bool(byma_day["isTradingDay"]),
            "isUsTradingDay": bool(us_day["isTradingDay"]),
            "isUsEarlyCloseDay": bool(us_day["isEarlyCloseDay"]),
            "bymaOpenMinutesArt": byma_open_min,
            "bymaCloseMinutesArt": byma_close_min,
            "usOpenMinutesEt": 570,
            "usEffectiveCloseMinutesEt": us_close_min,
            "bymaCalendarStatus": byma_day["status"],
            "usCalendarStatus": us_day["status"],
            "bymaClosedReason": byma_closed_reason,
            "usClosedReason": us_closed_reason,
            "isVerifiedSession": bool(byma_day["verified"]) and bool(us_day["verified"]),
        },
    }


def build_calendar_cases() -> list[dict[str, object]]:
    cases: list[dict[str, object]] = []

    # --- Matriz mínima obligatoria Sección 23 ---
    for term in ("T1_24H", "T0_CI"):
        cases.append(
            evaluate_oracle_calendar(
                f"S23_2025_07_24_1045_{term}",
                art_wall_to_utc_sec("2025-07-24", "10:45:00"),
                term,
                note="Era pre-jul2025 EDT 10:45 ART: NY abierto (09:45 EDT), BYMA en preapertura (<11:00 ART)",
            )
        )
        cases.append(
            evaluate_oracle_calendar(
                f"S23_2025_07_24_1115_{term}",
                art_wall_to_utc_sec("2025-07-24", "11:15:00"),
                term,
                note="Era pre-jul2025 EDT 11:15 ART: OVERLAP",
            )
        )
        cases.append(
            evaluate_oracle_calendar(
                f"S23_2025_07_24_1705_{term}",
                art_wall_to_utc_sec("2025-07-24", "17:05:00"),
                term,
                note="Era pre-jul2025 EDT 17:05 ART: ambos cerrados (NY cerró 16:00 EDT = 17:00 ART)",
            )
        )
        cases.append(
            evaluate_oracle_calendar(
                f"S23_2025_11_12_1045_{term}",
                art_wall_to_utc_sec("2025-11-12", "10:45:00"),
                term,
                note="Era jul2025-oct2026 EST 10:45 ART: BYMA abierto desde 10:30, NY aún cerrado (08:45 EST)",
            )
        )
        cases.append(
            evaluate_oracle_calendar(
                f"S23_2025_11_12_1200_{term}",
                art_wall_to_utc_sec("2025-11-12", "12:00:00"),
                term,
                note="Era jul2025-oct2026 EST 12:00 ART: OVERLAP",
            )
        )
        cases.append(
            evaluate_oracle_calendar(
                f"S23_2025_11_12_1730_{term}",
                art_wall_to_utc_sec("2025-11-12", "17:30:00"),
                term,
                note="Era jul2025-oct2026 EST 17:30 ART: BYMA cerró 17:00, NY sigue hasta 18:00 ART",
            )
        )

    cases.append(
        evaluate_oracle_calendar(
            "S23_2026_11_12_1730_T1_24H",
            art_wall_to_utc_sec("2026-11-12", "17:30:00"),
            "T1_24H",
            note="Comunicación BYMA 19031 EST 17:30 ART T1_24H: BYMA opera hasta 18:00 y NY hasta 18:00 ART -> OVERLAP",
        )
    )
    cases.append(
        evaluate_oracle_calendar(
            "S23_2026_11_12_1730_T0_CI",
            art_wall_to_utc_sec("2026-11-12", "17:30:00"),
            "T0_CI",
            note="Comunicación BYMA 19031 EST 17:30 ART T0_CI: CI cerró 17:00 ART, NY abierto -> NASDAQ_SOLO_17_18",
        )
    )

    # 2027-06-15 EDT en era BYMA_NOV2026_PLUS (escenario condicionado a sesión válida + escenario no condicionado)
    cases.append(
        evaluate_oracle_calendar(
            "S23_2027_06_15_1730_T1_24H_CONDITIONED",
            art_wall_to_utc_sec("2027-06-15", "17:30:00"),
            "T1_24H",
            assume_unverified_open=True,
            scenario_kind="CONDITIONED_FUTURE",
            note="2027-06-15 EDT 17:30 ART T1_24H condicionado a rueda hábil BYMA: NY cerró 17:00 ART, BYMA sigue hasta 18:00",
        )
    )
    cases.append(
        evaluate_oracle_calendar(
            "S23_2027_06_15_1730_T0_CI_CONDITIONED",
            art_wall_to_utc_sec("2027-06-15", "17:30:00"),
            "T0_CI",
            assume_unverified_open=True,
            scenario_kind="CONDITIONED_FUTURE",
            note="2027-06-15 EDT 17:30 ART T0_CI condicionado a rueda hábil BYMA: ambos cerrados a las 17:00 ART",
        )
    )
    cases.append(
        evaluate_oracle_calendar(
            "S23_2027_06_15_1200_UNVERIFIED_DEFAULT",
            art_wall_to_utc_sec("2027-06-15", "12:00:00"),
            "T1_24H",
            assume_unverified_open=False,
            scenario_kind="OUT_OF_COVERAGE",
            note="Fecha futura fuera del calendario BYMA certificado 2024-2026 sin flag condicionado: no certifica apertura BYMA",
        )
    )

    # 2026-11-27 Black Friday EARLY EST (13:00 ET = 15:00 ART)
    for term in ("T1_24H", "T0_CI"):
        cases.append(
            evaluate_oracle_calendar(
                f"S23_2026_11_27_1515_{term}",
                art_wall_to_utc_sec("2026-11-27", "15:15:00"),
                term,
                note="Black Friday 2026-11-27 15:15 ART: NY cerró anticipadamente a las 13:00 EST (15:00 ART), BYMA abierto",
            )
        )
    cases.append(
        evaluate_oracle_calendar(
            "S23_2026_11_27_1730_T1_24H",
            art_wall_to_utc_sec("2026-11-27", "17:30:00"),
            "T1_24H",
            note="Black Friday 2026-11-27 17:30 ART T1_24H: BYMA_ONLY hasta las 18:00 ART",
        )
    )
    cases.append(
        evaluate_oracle_calendar(
            "S23_2026_11_27_1730_T0_CI",
            art_wall_to_utc_sec("2026-11-27", "17:30:00"),
            "T0_CI",
            note="Black Friday 2026-11-27 17:30 ART T0_CI: ambos cerrados",
        )
    )

    # Caso normativo conflictivo 2026-07-03: feriado completo US Independence Day Observed (nunca EARLY)
    for term in ("T1_24H", "T0_CI"):
        cases.append(
            evaluate_oracle_calendar(
                f"S23_2026_07_03_1415_{term}",
                art_wall_to_utc_sec("2026-07-03", "14:15:00"),
                term,
                note="2026-07-03 (viernes previo al 4-jul sábado): feriado completo NYSE, isUsEarlyCloseDay=False, BYMA_ONLY",
            )
        )

    # Cierre anticipado EDT oficialmente verificado: jueves 2025-07-03 (13:00 EDT = 14:00 ART)
    cases.append(
        evaluate_oracle_calendar(
            "EDT_EARLY_2025_07_03_135959_ART",
            art_wall_to_utc_sec("2025-07-03", "13:59:59"),
            "T1_24H",
            scenario_kind="BOUNDARY",
            note="1 segundo antes del cierre anticipado EDT 2025-07-03 (12:59:59 EDT = 13:59:59 ART): OVERLAP",
        )
    )
    cases.append(
        evaluate_oracle_calendar(
            "EDT_EARLY_2025_07_03_140000_ART",
            art_wall_to_utc_sec("2025-07-03", "14:00:00"),
            "T1_24H",
            scenario_kind="BOUNDARY",
            note="Exactamente en el cierre anticipado EDT 2025-07-03 (13:00:00 EDT = 14:00:00 ART): NY cerrado -> BYMA_ONLY",
        )
    )
    cases.append(
        evaluate_oracle_calendar(
            "EDT_EARLY_2025_07_03_141500_ART",
            art_wall_to_utc_sec("2025-07-03", "14:15:00"),
            "T1_24H",
            note="Post cierre anticipado EDT 2025-07-03 14:15 ART: BYMA_ONLY",
        )
    )

    # Cierre anticipado EST verificado: jueves 2026-12-24 (13:00 EST = 15:00 ART)
    cases.append(
        evaluate_oracle_calendar(
            "EST_EARLY_2026_12_24_145959_ART",
            art_wall_to_utc_sec("2026-12-24", "14:59:59"),
            "T1_24H",
            scenario_kind="BOUNDARY",
            note="2026-12-24 14:59:59 ART (12:59:59 EST): último segundo de OVERLAP antes de cierre anticipado US",
        )
    )
    cases.append(
        evaluate_oracle_calendar(
            "EST_EARLY_2026_12_24_150000_ART",
            art_wall_to_utc_sec("2026-12-24", "15:00:00"),
            "T1_24H",
            scenario_kind="BOUNDARY",
            note="2026-12-24 15:00:00 ART (13:00:00 EST): cierre anticipado US exacto",
        )
    )

    # Cobertura completa matriz: BYMA_PRE_JUL2025 en EST (2025-01-15) y BYMA_JUL2025_OCT2026 en EDT (2026-07-15)
    for hhmm in ("10:45:00", "11:15:00", "12:00:00", "17:30:00"):
        cases.append(
            evaluate_oracle_calendar(
                f"MATRIX_PREJUL25_EST_2025_01_15_{hhmm.replace(':', '')}",
                art_wall_to_utc_sec("2025-01-15", hhmm),
                "T1_24H",
                note=f"Era BYMA_PRE_JUL2025 durante EST ({hhmm} ART)",
            )
        )
    for hhmm in ("09:30:00", "10:30:00", "16:59:59", "17:00:00"):
        cases.append(
            evaluate_oracle_calendar(
                f"MATRIX_JUL25OCT26_EDT_2026_07_15_{hhmm.replace(':', '')}",
                art_wall_to_utc_sec("2026-07-15", hhmm),
                "T1_24H",
                scenario_kind="BOUNDARY",
                note=f"Era BYMA_JUL2025_OCT2026 durante EDT ({hhmm} ART)",
            )
        )

    # Fronteras exactas -1s / 0s / +1s apertura y cierre BYMA y US
    boundary_specs = [
        ("BOUND_BYMA_OPEN_1030_M1S", art_wall_to_utc_sec("2026-11-12", "10:29:59"), "T1_24H", "1s antes apertura BYMA 10:30"),
        ("BOUND_BYMA_OPEN_1030_0S", art_wall_to_utc_sec("2026-11-12", "10:30:00"), "T1_24H", "Exacto apertura BYMA 10:30"),
        ("BOUND_BYMA_OPEN_1030_P1S", art_wall_to_utc_sec("2026-11-12", "10:30:01"), "T1_24H", "1s después apertura BYMA 10:30"),
        ("BOUND_US_OPEN_EST_M1S", ny_wall_to_utc_sec("2026-11-12", "09:29:59"), "T1_24H", "1s antes apertura US 09:30 EST"),
        ("BOUND_US_OPEN_EST_0S", ny_wall_to_utc_sec("2026-11-12", "09:30:00"), "T1_24H", "Exacto apertura US 09:30 EST"),
        ("BOUND_US_OPEN_EST_P1S", ny_wall_to_utc_sec("2026-11-12", "09:30:01"), "T1_24H", "1s después apertura US 09:30 EST"),
        ("BOUND_BYMA_T0_CLOSE_M1S", art_wall_to_utc_sec("2026-11-12", "16:59:59"), "T0_CI", "1s antes cierre T0_CI 17:00 ART"),
        ("BOUND_BYMA_T0_CLOSE_0S", art_wall_to_utc_sec("2026-11-12", "17:00:00"), "T0_CI", "Exacto cierre T0_CI 17:00 ART"),
        ("BOUND_BYMA_T0_CLOSE_P1S", art_wall_to_utc_sec("2026-11-12", "17:00:01"), "T0_CI", "1s después cierre T0_CI 17:00 ART"),
        ("BOUND_BYMA_T1_CLOSE_M1S", art_wall_to_utc_sec("2026-11-12", "17:59:59"), "T1_24H", "1s antes cierre T1_24H 18:00 ART"),
        ("BOUND_BYMA_T1_CLOSE_0S", art_wall_to_utc_sec("2026-11-12", "18:00:00"), "T1_24H", "Exacto cierre T1_24H 18:00 ART"),
        ("BOUND_BYMA_T1_CLOSE_P1S", art_wall_to_utc_sec("2026-11-12", "18:00:01"), "T1_24H", "1s después cierre T1_24H 18:00 ART"),
    ]
    for cid, ts, term, desc in boundary_specs:
        cases.append(evaluate_oracle_calendar(cid, ts, term, scenario_kind="BOUNDARY", note=desc))

    # Fines de semana, feriados completos, feriados asimétricos, transiciones DST y eras, UTC != ART, default settlementTerm, fuera de cobertura
    cases.extend(
        [
            evaluate_oracle_calendar(
                "WEEKEND_ERA_TRANSITION_SAT_2025_07_26",
                art_wall_to_utc_sec("2025-07-26", "12:00:00"),
                "T1_24H",
                scenario_kind="BOUNDARY",
                note="Sábado de transición entre BYMA_PRE_JUL2025 y BYMA_JUL2025_OCT2026",
            ),
            evaluate_oracle_calendar(
                "WEEKEND_ERA_TRANSITION_SUN_2026_11_01",
                art_wall_to_utc_sec("2026-11-01", "12:00:00"),
                "T1_24H",
                scenario_kind="BOUNDARY",
                note="Domingo previo a entrada en vigor de Comunicación BYMA 19031",
            ),
            evaluate_oracle_calendar(
                "FULL_HOLIDAY_BOTH_2026_01_01",
                art_wall_to_utc_sec("2026-01-01", "13:00:00"),
                "T1_24H",
                note="Año Nuevo 2026-01-01: feriado completo en ambos mercados",
            ),
            evaluate_oracle_calendar(
                "ASYM_HOLIDAY_AR_CLOSED_US_OPEN_2026_03_24",
                art_wall_to_utc_sec("2026-03-24", "13:00:00"),
                "T1_24H",
                note="24 de marzo de 2026: feriado nacional argentino (BYMA cerrado), NYSE abierto",
            ),
            evaluate_oracle_calendar(
                "ASYM_HOLIDAY_US_CLOSED_AR_OPEN_2026_01_19",
                art_wall_to_utc_sec("2026-01-19", "13:00:00"),
                "T1_24H",
                note="MLK Day 2026-01-19: NYSE cerrado, BYMA abierto",
            ),
            evaluate_oracle_calendar(
                "DST_SPRING_BEFORE_2026_03_06_1100_ART",
                art_wall_to_utc_sec("2026-03-06", "11:00:00"),
                "T1_24H",
                note="Viernes previo a cambio DST US (EST): 11:00 ART = 09:00 EST -> BYMA_ONLY",
            ),
            evaluate_oracle_calendar(
                "DST_SPRING_AFTER_2026_03_09_1100_ART",
                art_wall_to_utc_sec("2026-03-09", "11:00:00"),
                "T1_24H",
                note="Lunes posterior a cambio DST US (EDT): 11:00 ART = 10:00 EDT -> OVERLAP",
            ),
            evaluate_oracle_calendar(
                "ERA_SWITCH_2025_07_25_1045_ART",
                art_wall_to_utc_sec("2025-07-25", "10:45:00"),
                "T1_24H",
                scenario_kind="BOUNDARY",
                note="Última rueda BYMA_PRE_JUL2025 10:45 ART: BYMA aún cerrado",
            ),
            evaluate_oracle_calendar(
                "ERA_SWITCH_2025_07_28_1045_ART",
                art_wall_to_utc_sec("2025-07-28", "10:45:00"),
                "T1_24H",
                scenario_kind="BOUNDARY",
                note="Primera rueda BYMA_JUL2025_OCT2026 10:45 ART: BYMA abierto + NY EDT abierto -> OVERLAP",
            ),
            evaluate_oracle_calendar(
                "ERA_SWITCH_2026_10_30_1730_ART",
                art_wall_to_utc_sec("2026-10-30", "17:30:00"),
                "T1_24H",
                scenario_kind="BOUNDARY",
                note="Última rueda BYMA_JUL2025_OCT2026 (EDT): ambos cerrados a las 17:00 ART",
            ),
            evaluate_oracle_calendar(
                "ERA_SWITCH_2026_11_02_1730_ART_T1",
                art_wall_to_utc_sec("2026-11-02", "17:30:00"),
                "T1_24H",
                scenario_kind="BOUNDARY",
                note="Primera rueda BYMA_NOV2026_PLUS (EST, US cayó a EST 2026-11-01): T1_24H en OVERLAP a las 17:30 ART",
            ),
            evaluate_oracle_calendar(
                "UTC_DIFFERS_FROM_ART_DATE_2026_11_02_0130Z",
                utc_iso_to_sec("2026-11-02T01:30:00Z"),
                "T1_24H",
                scenario_kind="BOUNDARY",
                note="2026-11-02T01:30:00Z corresponde a 2026-11-01 22:30 ART -> era BYMA_JUL2025_OCT2026, no BYMA_NOV2026_PLUS",
            ),
            evaluate_oracle_calendar(
                "OUT_OF_COVERAGE_PAST_2019_06_12",
                art_wall_to_utc_sec("2019-06-12", "13:00:00"),
                "T1_24H",
                scenario_kind="OUT_OF_COVERAGE",
                note="Año 2019 fuera de cobertura histórica US (2020-2028) y BYMA (2024-2026)",
            ),
            evaluate_oracle_calendar(
                "OUT_OF_COVERAGE_FUTURE_2029_06_12",
                art_wall_to_utc_sec("2029-06-12", "13:00:00"),
                "T1_24H",
                scenario_kind="OUT_OF_COVERAGE",
                note="Año 2029 fuera de cobertura publicada NYSE 2020-2028 y BYMA",
            ),
            evaluate_oracle_calendar(
                "DEFAULT_SETTLEMENT_TERM_OMITTED_2026_11_12_1730",
                art_wall_to_utc_sec("2026-11-12", "17:30:00"),
                None,
                scenario_kind="BOUNDARY",
                note="Omisión de settlementTerm verifica default T1_24H (OVERLAP a las 17:30 ART)",
            ),
        ]
    )

    return cases


def build_ratio_cases() -> dict[str, object]:
    def ratio_case(
        case_id: str,
        symbol: str,
        as_of: str,
        status: str,
        ratio_frac: Fraction | None,
        valid_from: str | None,
        valid_to: str | None,
        effective_date_art: str | None,
        diagnostic_reason: str | None,
        scenario_kind: str = "NORMATIVE_REAL",
        ccl_check: tuple[Fraction, Fraction] | None = None,
    ) -> dict[str, object]:
        num_val = float(ratio_frac) if ratio_frac is not None else None
        ccl_expected = None
        if ccl_check is not None and ratio_frac is not None:
            local_px, us_px = ccl_check
            ccl_exact = (local_px * ratio_frac) / us_px
            ccl_expected = {
                "localArs": float(local_px),
                "usUsd": float(us_px),
                "expectedImpliedCcl": float(ccl_exact),
            }
        return {
            "caseId": case_id,
            "scenarioKind": scenario_kind,
            "input": {
                "symbol": symbol,
                "asOfDateUtcIso": as_of,
            },
            "expected": {
                "status": status,
                "dtoConversionRatio": num_val,
                "exactRational": (
                    {"numerator": ratio_frac.numerator, "denominator": ratio_frac.denominator}
                    if ratio_frac is not None
                    else None
                ),
                "validFrom": valid_from,
                "validTo": valid_to,
                "effectiveDateArt": effective_date_art,
                "diagnosticReason": diagnostic_reason,
                "cclDimensionalCheck": ccl_expected,
            },
        }

    canonical_cases = [
        ratio_case("RAT_GGAL_2026", "GGAL", "2026-11-18", "VERIFIED_PIT", Fraction(10, 1), "2000-07-25", None, "2026-11-18", None, ccl_check=(Fraction(6000, 1), Fraction(50, 1))),
        ratio_case("RAT_YPFD_2025", "YPFD", "2025-03-10", "VERIFIED_PIT", Fraction(1, 1), "1993-06-29", None, "2025-03-10", None, ccl_check=(Fraction(41200, 1), Fraction(34, 1))),
        ratio_case("RAT_PAMP_2025", "PAMP", "2025-03-10", "VERIFIED_PIT", Fraction(25, 1), "2009-10-09", None, "2025-03-10", None),
        ratio_case("RAT_BMA_2025", "BMA", "2025-03-10", "VERIFIED_PIT", Fraction(10, 1), "2006-03-24", None, "2025-03-10", None),
        ratio_case("RAT_AMZN_2025", "AMZN", "2025-03-10", "VERIFIED_PIT", Fraction(144, 1), "2022-06-06", None, "2025-03-10", None),
        ratio_case("RAT_MELI_PRE_JAN2024", "MELI", "2024-01-23", "VERIFIED_PIT", Fraction(60, 1), "2020-08-18", "2024-01-24", "2024-01-23", None),
        ratio_case("RAT_MELI_POST_JAN2024", "MELI", "2024-01-24", "VERIFIED_PIT", Fraction(120, 1), "2024-01-24", None, "2024-01-24", None),
        ratio_case("RAT_NVDA_BEFORE_SPLIT_UNRESOLVED", "NVDA", "2024-06-09", "UNRESOLVED_BEFORE_COVERAGE", None, None, None, "2024-06-09", "BEFORE_VERIFIED_COVERAGE"),
        ratio_case("RAT_NVDA_AT_VALID_FROM", "NVDA", "2024-06-10", "VERIFIED_PIT", Fraction(24, 1), "2024-06-10", None, "2024-06-10", None),
        ratio_case("RAT_SPY_BEFORE_LISTING", "SPY", "2022-01-17", "UNRESOLVED_BEFORE_COVERAGE", None, None, None, "2022-01-17", "BEFORE_VERIFIED_COVERAGE"),
        ratio_case("RAT_SPY_20_TO_1_ERA", "SPY", "2025-03-10", "VERIFIED_PIT", Fraction(20, 1), "2022-01-18", "2026-05-29", "2025-03-10", None, ccl_check=(Fraction(36146, 1), Fraction(595, 1))),
        ratio_case("RAT_SPY_LAST_DAY_20_TO_1", "SPY", "2026-05-28", "VERIFIED_PIT", Fraction(20, 1), "2022-01-18", "2026-05-29", "2026-05-28", None),
        ratio_case("RAT_SPY_AT_SPLIT_60_TO_1", "SPY", "2026-05-29", "VERIFIED_PIT", Fraction(60, 1), "2026-05-29", None, "2026-05-29", None, ccl_check=(Fraction(12050, 1), Fraction(600, 1))),
        ratio_case("RAT_ABEV_FRACTIONAL", "ABEV", "2025-06-02", "VERIFIED_PIT", Fraction(1, 3), "2024-01-24", None, "2025-06-02", None, ccl_check=(Fraction(9000, 1), Fraction(5, 2))),
        ratio_case("RAT_ARCO_FRACTIONAL", "ARCO", "2025-06-02", "VERIFIED_PIT", Fraction(1, 2), "2024-01-24", None, "2025-06-02", None, ccl_check=(Fraction(24000, 1), Fraction(10, 1))),
        ratio_case("RAT_AXIAY_FRACTIONAL", "AXIAY", "2025-06-02", "VERIFIED_PIT", Fraction(1, 4), "2024-01-24", None, "2025-06-02", None, ccl_check=(Fraction(32000, 1), Fraction(20, 3))),
        ratio_case("RAT_AAPL_BEFORE_COVERAGE", "AAPL", "2020-08-30", "UNRESOLVED_BEFORE_COVERAGE", None, None, None, "2020-08-30", "BEFORE_VERIFIED_COVERAGE"),
        ratio_case("RAT_AAPL_AT_FIRST_VALID_FROM", "AAPL", "2020-08-31", "VERIFIED_PIT", Fraction(10, 1), "2020-08-31", "2024-01-24", "2020-08-31", None),
        ratio_case("RAT_AAPL_DAY_BEFORE_CORP_ACTION", "AAPL", "2024-01-23", "VERIFIED_PIT", Fraction(10, 1), "2020-08-31", "2024-01-24", "2024-01-23", None),
        ratio_case("RAT_AAPL_EXACT_VALID_TO_AND_NEW_VALID_FROM", "AAPL", "2024-01-24", "VERIFIED_PIT", Fraction(20, 1), "2024-01-24", None, "2024-01-24", None),
        ratio_case("RAT_AAPL_UTC_NEXT_DAY_BUT_ART_PREV_DAY", "AAPL", "2024-01-24T01:30:00Z", "VERIFIED_PIT", Fraction(10, 1), "2020-08-31", "2024-01-24", "2024-01-23", None, scenario_kind="BOUNDARY"),
        ratio_case("RAT_AAPL_UTC_EXACT_ART_MIDNIGHT", "AAPL", "2024-01-24T03:00:00Z", "VERIFIED_PIT", Fraction(20, 1), "2024-01-24", None, "2024-01-24", None, scenario_kind="BOUNDARY"),
        ratio_case("RAT_UNKNOWN_SYMBOL", "TICKER_INEXISTENTE_XYZ", "2025-05-10", "UNKNOWN_SYMBOL", None, None, None, "2025-05-10", "UNKNOWN_SYMBOL"),
        ratio_case("RAT_INVALID_FEB29_NON_LEAP", "GGAL", "2025-02-29", "UNRESOLVED_BEFORE_COVERAGE", None, None, None, None, "INVALID_AS_OF_DATE", scenario_kind="BOUNDARY"),
        ratio_case("RAT_AMBIGUOUS_ISO_WITHOUT_TZ", "AAPL", "2024-01-24T12:00:00", "UNRESOLVED_BEFORE_COVERAGE", None, None, None, None, "AMBIGUOUS_TIMESTAMP_NO_TZ", scenario_kind="BOUNDARY"),
    ]

    synthetic_table_entries = [
        {
            "symbol": "SYNT_GAP",
            "instrumentType": "CEDEAR",
            "usSymbol": "SYNT_GAP",
            "conversionRatio": 5,
            "validFrom": "2022-01-01",
            "validTo": "2023-01-01",
            "sourceRef": "SYNTHETIC_TEST_FIXTURE",
            "corporateActionNote": "Tramo sintético 1 antes de hueco documental",
        },
        {
            "symbol": "SYNT_GAP",
            "instrumentType": "CEDEAR",
            "usSymbol": "SYNT_GAP",
            "conversionRatio": 10,
            "validFrom": "2024-01-01",
            "validTo": "2025-01-01",
            "sourceRef": "SYNTHETIC_TEST_FIXTURE",
            "corporateActionNote": "Tramo sintético 2 con fin cerrado",
        },
        {
            "symbol": "SYNT_PUB",
            "instrumentType": "CEDEAR",
            "usSymbol": "SYNT_PUB",
            "conversionRatio": 8,
            "validFrom": "2024-05-01",
            "validTo": None,
            "knownFromUtcIso": "2024-05-01T14:00:00Z",
            "sourceRef": "SYNTHETIC_TEST_FIXTURE",
            "corporateActionNote": "Tramo sintético con hora exacta de disponibilidad pública",
        },
    ]

    synthetic_queries = [
        ratio_case("SYNT_COVERAGE_GAP", "SYNT_GAP", "2023-06-15", "UNRESOLVED_BEFORE_COVERAGE", None, None, None, "2023-06-15", "COVERAGE_GAP", scenario_kind="SYNTHETIC_ISOLATED"),
        ratio_case("SYNT_EXACT_VALID_TO_CLOSED", "SYNT_GAP", "2025-01-01", "UNRESOLVED_BEFORE_COVERAGE", None, None, None, "2025-01-01", "AFTER_COVERAGE_ENDED", scenario_kind="SYNTHETIC_ISOLATED"),
        ratio_case("SYNT_KNOWN_FROM_BEFORE_PUBLICATION", "SYNT_PUB", "2024-05-01T13:59:59Z", "UNRESOLVED_BEFORE_COVERAGE", None, None, None, "2024-05-01", "KNOWN_FROM_NOT_YET_AVAILABLE", scenario_kind="SYNTHETIC_ISOLATED"),
        ratio_case("SYNT_KNOWN_FROM_AT_PUBLICATION", "SYNT_PUB", "2024-05-01T14:00:00Z", "VERIFIED_PIT", Fraction(8, 1), "2024-05-01", None, "2024-05-01", None, scenario_kind="SYNTHETIC_ISOLATED"),
    ]

    invalid_tables = [
        {
            "caseId": "INVALID_OVERLAPPING_INTERVALS",
            "scenarioKind": "VALIDATION_REJECT",
            "expectedIssueCode": "OVERLAPPING_INTERVAL",
            "entries": [
                {
                    "symbol": "OVLP",
                    "instrumentType": "CEDEAR",
                    "usSymbol": "OVLP",
                    "conversionRatio": 10,
                    "validFrom": "2022-01-01",
                    "validTo": "2024-02-01",
                    "sourceRef": "SYNTHETIC_INVALID",
                    "corporateActionNote": "Tramo A",
                },
                {
                    "symbol": "OVLP",
                    "instrumentType": "CEDEAR",
                    "usSymbol": "OVLP",
                    "conversionRatio": 20,
                    "validFrom": "2024-01-24",
                    "validTo": None,
                    "sourceRef": "SYNTHETIC_INVALID",
                    "corporateActionNote": "Tramo B solapado",
                },
            ],
        },
        {
            "caseId": "INVALID_INVERTED_INTERVAL",
            "scenarioKind": "VALIDATION_REJECT",
            "expectedIssueCode": "INVERTED_OR_EMPTY_INTERVAL",
            "entries": [
                {
                    "symbol": "INVT",
                    "instrumentType": "ADR",
                    "usSymbol": "INVT",
                    "conversionRatio": 5,
                    "validFrom": "2024-06-10",
                    "validTo": "2024-01-24",
                    "sourceRef": "SYNTHETIC_INVALID",
                    "corporateActionNote": "Intervalo invertido",
                }
            ],
        },
        {
            "caseId": "INVALID_MULTIPLE_OPEN_INTERVALS",
            "scenarioKind": "VALIDATION_REJECT",
            "expectedIssueCode": "MULTIPLE_OPEN_INTERVALS",
            "entries": [
                {
                    "symbol": "OPEN2",
                    "instrumentType": "CEDEAR",
                    "usSymbol": "OPEN2",
                    "conversionRatio": 10,
                    "validFrom": "2022-01-01",
                    "validTo": None,
                    "sourceRef": "SYNTHETIC_INVALID",
                    "corporateActionNote": "Abierto 1",
                },
                {
                    "symbol": "OPEN2",
                    "instrumentType": "CEDEAR",
                    "usSymbol": "OPEN2",
                    "conversionRatio": 20,
                    "validFrom": "2024-01-24",
                    "validTo": None,
                    "sourceRef": "SYNTHETIC_INVALID",
                    "corporateActionNote": "Abierto 2",
                },
            ],
        },
        {
            "caseId": "INVALID_NON_POSITIVE_RATIO",
            "scenarioKind": "VALIDATION_REJECT",
            "expectedIssueCode": "INVALID_RATIO",
            "entries": [
                {
                    "symbol": "ZERO",
                    "instrumentType": "ADR",
                    "usSymbol": "ZERO",
                    "conversionRatio": 0,
                    "validFrom": "2024-01-01",
                    "validTo": None,
                    "sourceRef": "SYNTHETIC_INVALID",
                    "corporateActionNote": "Ratio cero prohibido",
                }
            ],
        },
    ]

    return {
        "canonicalCases": canonical_cases,
        "syntheticTable": {
            "entries": synthetic_table_entries,
            "queries": synthetic_queries,
        },
        "invalidTableCases": invalid_tables,
    }


def build_iv_only_cases() -> dict[str, object]:
    base_ts = art_wall_to_utc_sec("2026-11-12", "12:00:15")
    valid_specs = [
        ("IV_0_OF_10", 10, 8, 0, Fraction(0, 10)),
        ("IV_1_OF_3", 3, 2, 1, Fraction(1, 3)),
        ("IV_5_OF_10", 10, 5, 5, Fraction(5, 10)),
        ("IV_10_OF_10", 10, 0, 10, Fraction(10, 10)),
        ("IV_0_OF_0_NULL", 0, 0, 0, None),
    ]
    valid_cases = []
    for cid, total, own, fb, frac in valid_specs:
        valid_cases.append(
            {
                "caseId": cid,
                "input": {
                    "asOfUtcSec": base_ts,
                    "symbol": "GGAL",
                    "market": "US",
                    "sessionRegime": "OVERLAP",
                    "bymaScheduleEra": "BYMA_NOV2026_PLUS",
                    "settlementTerm": "T1_24H",
                    "totalContracts": total,
                    "ownSolvedIvContracts": own,
                    "providerFallbackIvContracts": fb,
                },
                "expected": {
                    "ok": True,
                    "bucketTs": (base_ts // 60) * 60,
                    "ivOnlyShare": float(frac) if frac is not None else None,
                    "exactRational": (
                        {"numerator": frac.numerator, "denominator": frac.denominator}
                        if frac is not None
                        else None
                    ),
                },
            }
        )

    invalid_cases = [
        {
            "caseId": "IV_INVALID_NEGATIVE_TOTAL",
            "input": {"asOfUtcSec": base_ts, "totalContracts": -1, "ownSolvedIvContracts": 0, "providerFallbackIvContracts": 0},
            "expectedCode": "NEGATIVE_COUNTER",
        },
        {
            "caseId": "IV_INVALID_NEGATIVE_FALLBACK",
            "input": {"asOfUtcSec": base_ts, "totalContracts": 5, "ownSolvedIvContracts": 2, "providerFallbackIvContracts": -1},
            "expectedCode": "NEGATIVE_COUNTER",
        },
        {
            "caseId": "IV_INVALID_FLOAT_COUNTER",
            "input": {"asOfUtcSec": base_ts, "totalContracts": 10, "ownSolvedIvContracts": 3, "providerFallbackIvContracts": 1.5},
            "expectedCode": "NON_FINITE_OR_NON_INTEGER_COUNTER",
        },
        {
            "caseId": "IV_INVALID_FALLBACK_GT_TOTAL",
            "input": {"asOfUtcSec": base_ts, "totalContracts": 5, "ownSolvedIvContracts": 0, "providerFallbackIvContracts": 6},
            "expectedCode": "FALLBACK_EXCEEDS_TOTAL",
        },
        {
            "caseId": "IV_INVALID_OWN_GT_TOTAL",
            "input": {"asOfUtcSec": base_ts, "totalContracts": 5, "ownSolvedIvContracts": 6, "providerFallbackIvContracts": 0},
            "expectedCode": "OWN_SOLVED_EXCEEDS_TOTAL",
        },
        {
            "caseId": "IV_INVALID_SUM_GT_TOTAL",
            "input": {"asOfUtcSec": base_ts, "totalContracts": 5, "ownSolvedIvContracts": 3, "providerFallbackIvContracts": 3},
            "expectedCode": "MUTUALLY_EXCLUSIVE_SUM_EXCEEDS_TOTAL",
        },
        {
            "caseId": "IV_INVALID_NON_FINITE_NAN_DESCRIPTOR",
            "input": {"asOfUtcSec": base_ts, "totalContracts": "NaN", "ownSolvedIvContracts": 0, "providerFallbackIvContracts": 0},
            "expectedCode": "NON_FINITE_OR_NON_INTEGER_COUNTER",
        },
        {
            "caseId": "IV_INVALID_NON_FINITE_INF_DESCRIPTOR",
            "input": {"asOfUtcSec": base_ts, "totalContracts": "Infinity", "ownSolvedIvContracts": 0, "providerFallbackIvContracts": 0},
            "expectedCode": "NON_FINITE_OR_NON_INTEGER_COUNTER",
        },
    ]

    return {
        "validCases": valid_cases,
        "invalidCases": invalid_cases,
    }


def main() -> None:
    repo_root = Path(__file__).resolve().parent.parent
    out_path = repo_root / "fixtures" / "pit_calendar_ratios_reference.json"

    calendar_cases = build_calendar_cases()
    ratio_bundle = build_ratio_cases()
    iv_only_bundle = build_iv_only_cases()

    data = {
        "meta": {
            "schemaVersion": 1,
            "piece": "P1-4",
            "oracle": "Independent Python 3 stdlib (zoneinfo + fractions)",
            "timezones": {
                "ar": "America/Argentina/Buenos_Aires",
                "us": "America/New_York",
            },
            "normativeSources": [
                "BYMA Comunicación Nº 19031 (vigente desde 2026-11-02: T1 24hs 10:30-18:00 ART, CI T0 10:30-17:00 ART)",
                "BYMA cambio estructural de apertura 10:30-17:00 ART (vigente desde 2025-07-28 hasta 2026-10-30)",
                "BYMA Calendario Bursátil y Ley Nacional 27.399 de feriados (2024-2026)",
                "NYSE Group Official Holiday & Early Close Schedule (2020-2028; 2026-07-03 Independence Day Observed = FULL_HOLIDAY; 2025-07-03 EDT & 2026-11-27 / 2026-12-24 EST = EARLY_CLOSE 13:00 ET)",
                "Banco Comafi / CNV Programas de CEDEARs (AAPL 10:1 -> 20:1 el 2024-01-24; MELI 60:1 -> 120:1 el 2024-01-24; NVDA 24:1 post-split 2024-06-10; SPY 20:1 desde 2022-01-18 -> 60:1 desde 2026-05-29; ABEV 1:3, ARCO 1:2, AXIAY 1:4)",
                "SEC Forms F-1 / 20-F Deposit Agreements para programas ADR argentinos (GGAL 10:1, YPFD/YPF 1:1, PAMP/PAM 25:1, BMA 10:1)",
            ],
            "counts": {
                "calendarCases": len(calendar_cases),
                "canonicalRatioCases": len(ratio_bundle["canonicalCases"]),
                "syntheticRatioQueries": len(ratio_bundle["syntheticTable"]["queries"]),
                "invalidRatioTableCases": len(ratio_bundle["invalidTableCases"]),
                "ivOnlyValidCases": len(iv_only_bundle["validCases"]),
                "ivOnlyInvalidCases": len(iv_only_bundle["invalidCases"]),
            },
        },
        "calendarCases": calendar_cases,
        "ratioReference": ratio_bundle,
        "ivOnlyReference": iv_only_bundle,
    }

    payload = json.dumps(
        data,
        allow_nan=False,
        sort_keys=True,
        indent=2,
        ensure_ascii=False,
    ) + "\n"

    out_path.parent.mkdir(parents=True, exist_ok=True)
    with out_path.open("w", encoding="utf-8", newline="\n") as fh:
        fh.write(payload)


if __name__ == "__main__":
    main()
