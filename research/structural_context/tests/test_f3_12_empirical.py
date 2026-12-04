"""Real-catalog integration tests and independent arithmetic for F3-12."""
from __future__ import annotations

from dataclasses import replace
import hashlib
import json

import duckdb
import numpy as np
import pytest

from structural_context import run_f3_12_empirical as empirical
from structural_context.zone_event_study import extract_zone_touch_events


@pytest.fixture(scope="module")
def pit():
    return empirical.load_inputs()


def _prefix(data, last_day):
    length = data.series.trade_dates.index(last_day) + 1
    series = replace(data.series, trade_dates=data.series.trade_dates[:length], bars=data.series.bars[:length],
                     available_utc=data.series.available_utc[:length],
                     splits=tuple(s for s in data.series.splits if s["effective_date"] <= last_day))
    return replace(data, series=series, raw_close=data.raw_close[:length],
                   gex=tuple(r for r in data.gex if r["source_trade_date"] <= last_day),
                   wham=tuple(r for r in data.wham if r["source_trade_date"] <= last_day))


def test_f3_12_holdout_barrier_zero_rows_and_governance_flags(pit):
    audit = pit.audit
    assert empirical.GOVERNANCE == {
        "phase": "EXPLORATORY", "owner_engine": "DR-1", "governance_decision": "BLOCKED_EXPLORATORY",
        "implement_authorized": False, "used_sealed_holdout": False, "is_holdout_consumed": False,
    }
    assert audit["holdout_rows_loaded"] == 0
    assert set(audit["catalog_dates_beyond_cutoff_by_view"].values()) == {0}
    assert pit.calendar[0] == "2021-01-15"
    assert pit.calendar[-1] == "2026-05-27"
    assert audit["meta_entity_quarantined"] == 148
    assert pit.symbols["META"].series.trade_dates[0] == "2022-06-09"
    assert audit["float"] == {
        "pit_eligible": False, "rows_on_disk": 83, "is_point_in_time_false_rows": 83, "rows_admitted": 0,
    }
    assert audit["universes"]["BYMA_LITE"]["status"] == "DATA_UNAVAILABLE"
    assert audit["universes"]["BYMA_LITE"]["bars"] == 0
    assert not pit.universes["BYMA_LITE"]
    assert len(pit.universes["US_FULL"]) == 44
    assert len(audit["universes"]["US_FULL"]["delisted_symbols"]) == 11
    assert {"SIVB", "TWTR", "ATVI"}.issubset(audit["universes"]["US_FULL"]["delisted_symbols"])
    assert len(pit.universes["ADR_DUAL"]) == 12
    assert audit["universe_selection_mode"] == "RETROSPECTIVE_QUOTA"
    assert audit["gex_quality_excluded"] == 47
    for symbol in pit.symbols.values():
        assert all(day <= "2026-05-27" for day in symbol.series.trade_dates)
        for row in (*symbol.gex, *symbol.wham):
            assert row["is_quality_eligible"]
            for key in ("source_trade_date", "available_trade_date", "effective_trade_date"):
                assert row[key] is None or row[key] <= "2026-05-27"

    # Cross-check the raw table with separate SQL; excluded keys cannot enter inputs.
    with duckdb.connect(str(empirical.DEFAULT_CATALOG_PATH), read_only=True) as con:
        excluded = {(symbol, day.isoformat()) for symbol, day in con.execute("""
            SELECT symbol, trade_date FROM orats_gex_opex
            WHERE trade_date <= DATE '2026-05-27' AND NOT is_quality_eligible
        """).fetchall()}
        for name in ("v_pit_ohlcv", "v_pit_orats_gex_opex", "v_pit_orats_wham",
                     "v_pit_orats_cores", "v_pit_spy_qqq_panel"):
            assert con.execute(f"""
                SELECT count(*) FROM {name}
                WHERE trade_date BETWEEN DATE '2026-05-28' AND DATE '2026-11-24'
                   OR effective_trade_date BETWEEN DATE '2026-05-28' AND DATE '2026-11-24'
            """).fetchone() == (0,)
    assert len(excluded) == 47
    assert excluded.isdisjoint((row["symbol"], row["trade_date"])
                               for symbol in pit.symbols.values() for row in symbol.gex)


def _change_future(data, cutoff):
    fields = ("open", "high", "low", "close")
    changed = []
    native_close = []
    for day, bar, raw in zip(data.series.trade_dates, data.series.bars, data.raw_close, strict=True):
        if day <= cutoff:
            changed.append(bar)
            native_close.append(raw)
        else:
            changed.append({**bar, **{key: bar[key] * 2.0 for key in fields}, "volume": bar["volume"] * 10.0})
            native_close.append(raw * 2.0)
    gex = tuple({**row, **{key: row[key] * 2.0 for key in ("massive_spot", *empirical.WALL_COLUMNS)
                          if row[key] is not None}, "net_gex_raw_gamma_oi": -row["net_gex_raw_gamma_oi"]}
                if row["source_trade_date"] > cutoff else row for row in data.gex)
    wham = tuple({**row, "macroShare10d": 10.0 - row["macroShare10d"]}
                 if row["source_trade_date"] > cutoff and row["macroShare10d"] is not None
                 else row for row in data.wham)
    assert gex != data.gex and wham != data.wham
    return replace(data, series=replace(data.series, bars=tuple(changed)), raw_close=tuple(native_close),
                   gex=gex, wham=wham)


def _snapshot(data):
    result = empirical.build_candidates(data)
    combined = [price + wall for price, wall in zip(result.price, result.derivatives, strict=True)]
    zones = empirical._kde(combined, result.scale, empirical.PILLARS)
    # An independent interval sweep on sorted disjoint KDE intervals.
    coverage = []
    for bar, scale, row in zip(data.series.bars, result.scale, zones, strict=True):
        if not np.isfinite(scale):
            coverage.append(None)
            continue
        low, high = bar["close"] - 5 * scale, bar["close"] + 5 * scale
        independent = sum(max(0.0, min(high, zone.high) - max(low, zone.low)) for zone in row) / (high - low)
        production = empirical.compute_union_coverage(row, (low, high))
        assert production == pytest.approx(independent, abs=1e-9, rel=0)
        coverage.append(production)
    events = extract_zone_touch_events(data.series.bars, zones, result.scale)
    return result, zones, coverage, events


def test_f3_12_causal_truncation_real_spy_qqq_exact_zero(pit):
    t = "2023-06-30"
    end = "2023-09-29"
    for symbol in ("SPY", "QQQ"):
        full = _prefix(pit.symbols[symbol], end)
        prefix = _prefix(full, t)
        reference, reference_zones, reference_coverage, reference_events = _snapshot(prefix)
        cut = len(prefix.series.bars)
        assert reference.gamma and reference.wham and reference_events
        for sample in (full, _change_future(full, t)):
            actual, zones, coverage, events = _snapshot(sample)
            np.testing.assert_array_equal(actual.scale[:cut], reference.scale)
            assert actual.price[:cut] == reference.price
            # The last signal of a prefix cannot have a touch in that prefix.
            assert actual.derivatives[:cut - 1] == reference.derivatives[:cut - 1]
            assert reference.derivatives[cut - 1] == []
            assert zones[:cut - 1] == reference_zones[:cut - 1]
            assert actual.derivatives[cut - 1] == []
            assert zones[cut - 1] == reference_zones[cut - 1]
            assert coverage[:cut] == reference_coverage
            assert [event for event in events if event["touch_idx"] < cut] == reference_events
            assert {s: value for s, value in actual.gamma.items() if s + 1 < cut} == reference.gamma
            assert {s: value for s, value in actual.wham.items() if s + 1 < cut} == reference.wham


def test_f3_12_gex_sparse_dates_never_forward_filled_and_cutoff_safe(pit):
    data = pit.symbols["SPY"]
    scale = empirical.atr_wilder(*([bar[key] for bar in data.series.bars] for key in ("high", "low", "close")))
    candidates, labels, basis = empirical.gex_levels(data, scale, "2026-05-27")
    assert sum(basis.values()) == len(labels) == 129
    exact = {row["effective_trade_date"]: row for row in data.gex}
    for s, delivery in enumerate(data.series.trade_dates[1:]):
        row = exact.get(delivery)
        if row is None or not np.isfinite(scale[s]):
            assert not candidates[s]
        else:
            expected = {str(name): row[column] for name, column in zip(
                ("CALL_WALL", "PUT_WALL", "ZERO_GAMMA"), empirical.WALL_COLUMNS, strict=True)
                if row[column] is not None and row[column] > 0}
            assert {item.kind: item.price for item in candidates[s]} == expected
            assert all(item.metadata["effective_trade_date"] == delivery for item in candidates[s])
    assert not candidates[-1]

    # The real GEX sample ends before the cutoff. Exercise the catalog's EOD
    # null-delivery contract at the cutoff using a copy of a real observation.
    last_eod = {**data.gex[-1], "trade_date": "2026-05-27", "source_trade_date": "2026-05-27",
                "available_trade_date": "2026-05-27", "effective_trade_date": None,
                "availability_status": "NEXT_SESSION_BEYOND_PIT_CUTOFF"}
    safe_data = replace(data, gex=(*data.gex, last_eod))
    assert empirical.gex_levels(safe_data, scale, "2026-05-27") == (candidates, labels, basis)
    bad_eod = {**last_eod, "effective_trade_date": "2026-05-28", "availability_status": "AVAILABLE"}
    with pytest.raises(RuntimeError, match="DR1_PIT_ROW_BREACH"):
        empirical.gex_levels(replace(data, gex=(*data.gex, bad_eod)), scale, "2026-05-27")

    # Check exact raw and already-adjusted branches in a real split history.
    nvda = pit.symbols["NVDA"]
    nvda_scale = np.ones(len(nvda.raw_close))
    nvda_levels, _, nvda_basis = empirical.gex_levels(nvda, nvda_scale, "2026-05-27")
    assert nvda_basis["RAW_CONVERTED"] > 0
    records = list(nvda.gex)
    index = nvda.series.trade_dates.index("2025-05-15")
    record_index = next(j for j, row in enumerate(records)
                        if row["source_trade_date"] == nvda.series.trade_dates[index])
    row = records[record_index]
    native, normalized = nvda.raw_close[index], nvda.series.bars[index]["close"]
    assert normalized == native * 40.0  # 4:1 in 2021, 10:1 in 2024.
    assert next(w.price for w in nvda_levels[index] if w.kind == "CALL_WALL") == row["call_wall_strike"] * 40.0
    records[record_index] = {**row, "massive_spot": normalized,
                             **{key: row[key] * 40.0 for key in empirical.WALL_COLUMNS if row[key] is not None}}
    adjusted, _, adjusted_basis = empirical.gex_levels(replace(nvda, gex=tuple(records)), nvda_scale, "2026-05-27")
    assert adjusted == nvda_levels
    assert adjusted_basis["ALREADY_NORMALIZED"] == 1


def test_f3_12_deterministic_reproducibility_and_strict_json_on_disk(pit, tmp_path):
    count = 120
    end = pit.calendar[count - 1]
    subset = replace(pit, symbols={s: _prefix(pit.symbols[s], end) for s in ("SPY", "QQQ")},
                     calendar=pit.calendar[:count])
    manifest = empirical.build_manifest(subset)
    serial = empirical.compute_report(subset, workers=1)
    parallel = empirical.compute_report(subset, workers=2)
    assert empirical.strict_dumps(serial) == empirical.strict_dumps(parallel)
    manifest, report = empirical.seal_artifacts(manifest, serial)
    paths = (tmp_path / "manifest.json", tmp_path / "report.json", tmp_path / "report.md")
    empirical.write_artifacts(manifest, report, *paths)
    manifest_disk, report_disk = (
        empirical.strict_loads(path.read_text(encoding="utf-8")) for path in paths[:2]
    )
    empirical.verify_seals(manifest_disk, report_disk)

    # Independent hash calculator, strict parser and deterministic byte comparison.
    payload = {k: v for k, v in report_disk.items() if k not in {"envelope_sha256", "report_sha256"}}
    canonical = json.dumps(payload, sort_keys=True, allow_nan=False, separators=(",", ":")).encode()
    assert hashlib.sha256(canonical).hexdigest() == report_disk["report_sha256"]
    body, seal = paths[2].read_bytes().rsplit("- markdown_sha256 · ".encode(), 1)
    assert hashlib.sha256(body).hexdigest() == seal.decode().strip()
    before = [path.read_bytes() for path in paths]
    empirical.write_artifacts(*empirical.seal_artifacts(manifest, parallel), *paths)
    assert before == [path.read_bytes() for path in paths]
    empirical.assert_no_secrets(report_disk)
    assert report_disk["universes"]["SPY"]["studies"][empirical.B]["verdict"] == (
        "INCONCLUSIVE_UNDERPOWERED_SPARSE_OPEX"
    )
    assert report_disk["universes"]["QQQ"]["studies"][empirical.W]["verdict"] == "INCONCLUSIVE"
    with pytest.raises(ValueError, match="Forbidden JSON constant"):
        empirical.strict_loads('{"bad":NaN}')
    with pytest.raises(ValueError, match="INVALID_MANIFEST_OR_REPORT_SEAL"):
        empirical.verify_seals(manifest_disk, {**report_disk, "data_snapshot_version": "tampered"})

