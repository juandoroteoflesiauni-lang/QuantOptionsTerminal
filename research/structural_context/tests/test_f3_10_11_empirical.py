"""Real PIT integration tests. Fault injection is limited to copies in memory."""
from dataclasses import replace
import hashlib
import json
from pathlib import Path

import numpy as np
import pytest

from structural_context import run_f3_10_11_empirical as emp
from structural_context.pit_inventory import load_pit_inventory
from structural_context.run_f3_9_foundation import assert_no_secrets, strict_loads
from validation_harness import causal_replay_and_truncation_test


@pytest.fixture(scope="module")
def real():
    root, catalog = emp.resolve_sources()
    return load_pit_inventory(root), emp.read_orats(catalog)


def test_f3_10_11_holdout_barrier_zero_rows_and_governance_flags(real):
    inventory, orats = real
    report = strict_loads(emp.REPORT_JSON.read_text(encoding="utf-8"))
    manifest = strict_loads(emp.MANIFEST.read_text(encoding="utf-8"))
    emp.verify_artifacts(manifest, report)
    for key, value in emp.GOVERNANCE.items():
        assert report[key] == manifest[key] == value
    for s in inventory.series.values():
        assert all("2021-01-15" <= d <= "2026-05-27" for d in s.trade_dates)
        assert not any("2026-05-28" <= d <= "2026-11-24" for d in s.trade_dates)
    assert sum(len(s.bars) for s in inventory.series.values()) == 67874
    assert inventory.audit["symbols"]["META"]["quality_quarantined"] == 148
    assert min(inventory.series["META"].trade_dates) == "2022-06-09"
    floats = report["inventory"]["float_snapshots"]
    assert floats["rows_on_disk"] == 83 and floats["pit_eligible"] is False
    assert floats["rows_admitted_as_features"] == 0
    assert report["universes"]["BYMA_LITE"]["status"] == "DATA_UNAVAILABLE"
    assert report["universes"]["BYMA_LITE"]["n_bars"] == 0
    assert len(report["universes"]["US_FULL"]["symbols"]) == 44
    assert len(report["universes"]["US_FULL_DELISTED"]["symbols"]) == 11
    assert len(report["universes"]["ADR_DUAL"]["symbols"]) == 12
    expected = {"SPY": (1077,1074,1069,1064), "QQQ": (1077,1074,1069,1064),
                "US_FULL": (40113,39981,39761,39541), "ADR_DUAL": (12697,12661,12601,12541)}
    for name, counts in expected.items():
        actual = tuple(report["universes"][name]["f3_10"]["horizons"][str(h)]["n_symbol_dates"] for h in emp.HORIZONS)
        assert actual == counts
    for source in ("ohlcv", "spy", "splits", "orats"):
        assert report["inventory"]["holdout_barrier"][source + "_holdout_rows_loaded"] == 0
    for ds in orats.values():
        for rows in ds.values():
            assert all(r["source_trade_date"] <= "2026-05-27" and r["effective_trade_date"] <= "2026-05-27" for r in rows)
    for symbols in report["folds"].values():
        for folds in symbols.values():
            for f in folds:
                assert f["max_label_end"] < f["test_start"]
                assert f["train_end"] < f["test_start"] <= f["test_end"] <= "2026-05-27"
                assert f["n_train"] >= 200 and f["embargo"] == 15
    # Snapshots are independently sealed, including immutable math dependencies.
    code, cat_sha = emp.source_hashes(emp.resolve_sources()[1])
    assert code == manifest["code_file_sha256"]
    assert cat_sha == manifest["catalog_sha256"]


def prefix(series, n):
    return replace(series, bars=series.bars[:n], trade_dates=series.trade_dates[:n], available_utc=series.available_utc[:n])


def flatten_replay(series, cores, summaries):
    r = emp.replay_symbol(series, cores, summaries=summaries)
    columns = [*r["features"].values()]
    codes = {"UNAVAILABLE": -1, **{label:i for i,label in enumerate(emp.REGIMES)}}
    names = {"UNAVAILABLE": -1, **{name:i for i,name in enumerate(emp.CANDIDATES)}}
    for h, d in r["horizons"].items():
        columns.extend([*d["predictions"].values(), d["selected"], d["cone"].bands,
                        d["cone"].cone_rank, d["cone"].price_upper,
                        np.asarray([names[name] for name in d["chosen"]])])
        for v in d["vrp"].values():
            columns.extend([v.aligned_iv30, v.iv_available_at, v.vrp_level, v.vrp_ratio, v.vrp_zscore,
                            v.p25, v.p75, np.asarray([codes[label] for label in v.regime])])
    return np.column_stack(columns)


def test_f3_10_11_causal_truncation_real_spy_qqq_exact_zero(real):
    inventory, orats = real
    for symbol in ("SPY", "QQQ"):
        s = prefix(inventory.series[symbol], 550)
        cores, summaries = orats["cores"][symbol], orats["summaries"][symbol]
        # Harness slices integer indices; real record sidecars remain synchronized.
        def compute(indices):
            series = replace(s, bars=tuple(s.bars[i] for i in indices),
                             trade_dates=tuple(s.trade_dates[i] for i in indices),
                             available_utc=tuple(s.available_utc[i] for i in indices))
            return flatten_replay(series, cores, summaries)
        audit = causal_replay_and_truncation_test(compute, np.arange(550), [330,470], tol=0.0)
        assert audit.passed and audit.max_abs_diff == 0.0 and audit.nan_mask_identical
        baseline = compute(np.arange(550))
        for cut in (330,470):
            bars = tuple(dict(b) for b in s.bars)
            for b in bars[cut:]:
                for k in ("open","high","low","close"):
                    b[k] *= 7.0
                b["volume"] *= 11.0
            altered = replace(s,bars=bars)
            cutoff = s.trade_dates[cut-1]
            quotes = [{**row,"iv":row["iv"] * 9.0 if row["iv"] is not None else None}
                      if row["source_trade_date"] > cutoff else dict(row) for row in cores]
            actual = flatten_replay(altered,quotes,summaries)[:cut]
            assert np.array_equal(np.isnan(actual),np.isnan(baseline[:cut]))
            finite = np.isfinite(actual) & np.isfinite(baseline[:cut])
            assert np.max(np.abs(actual[finite]-baseline[:cut][finite])) == 0.0


def test_f3_10_11_orats_delayed_updated_at_never_leaks_same_day(real):
    inventory, orats = real
    series = inventory.series["SPY"]
    rows = orats["cores"]["SPY"]
    original = dict(rows[300])
    # Move an actual quote's publication three sessions ahead. Its original
    # effective date stays unchanged: the timestamp gate must still defer it.
    source_index = series.trade_dates.index(original["source_trade_date"])
    late_index = source_index + 3
    delayed = {**original,"updated_at_raw":emp.datetime.fromtimestamp(series.available_utc[late_index]+1,emp.timezone.utc).isoformat()}
    t, iv = emp.iv_events([delayed])
    assert len(t)==1 and t[0] == series.available_utc[late_index]+1
    assert t[0] > series.available_utc[source_index]
    from structural_context.volatility_cones import compute_causal_vrp_regimes
    aligned = compute_causal_vrp_regimes(iv,np.full(len(series.bars),0.01),time=np.asarray(series.available_utc),
        iv_available_at=t,annualization_factor=252.0,min_history=63)
    assert np.all(np.isnan(aligned.aligned_iv30[:late_index+1]))
    assert aligned.aligned_iv30[late_index+1] == original["iv"]
    # Independent join oracle: both effective date and both publication stamps
    # must have become known. Also test null IV without older-quote fallback.
    t, iv = emp.iv_events(rows[:80])
    for i in range(85):
        candidates = [r for r in rows[:80] if r["effective_trade_date"] <= series.trade_dates[i]
                      and emp.datetime.fromisoformat(r["updated_at_raw"].replace("Z","+00:00")).timestamp() <= series.available_utc[i]
                      and r["source_quote_ts_utc_s"] <= series.available_utc[i]]
        positions = np.flatnonzero(t <= series.available_utc[i])
        assert bool(candidates)==bool(len(positions))
        if candidates:
            assert iv[positions[-1]] == candidates[-1]["iv"]
    bad = [{**rows[0],"iv":None}, {**rows[1],"iv":0.0}]
    _, values = emp.iv_events(bad)
    assert np.all(np.isnan(values))


def test_f3_10_11_deterministic_reproducibility_and_strict_json_on_disk(real):
    inventory, orats = real
    s = prefix(inventory.series["SPY"],360)
    first = flatten_replay(s,orats["cores"]["SPY"],orats["summaries"]["SPY"])
    second = flatten_replay(s,orats["cores"]["SPY"],orats["summaries"]["SPY"])
    assert np.array_equal(first,second,equal_nan=True)
    assert hashlib.sha256(first.tobytes()).digest()==hashlib.sha256(second.tobytes()).digest()
    manifest = strict_loads(emp.MANIFEST.read_text(encoding="utf-8"))
    report = strict_loads(emp.REPORT_JSON.read_text(encoding="utf-8"))
    emp.verify_artifacts(manifest,report)
    assert_no_secrets(report)
    assert_no_secrets(manifest)
    json.dumps(report,allow_nan=False)
    assert emp.REPORT_MD.read_text(encoding="utf-8")==emp.render_markdown(report)
    # Hash-domain reference implemented independently of production digest helper.
    canonical = {k:v for k,v in report.items() if k not in ("report_sha256","envelope_sha256")}
    expected = hashlib.sha256(json.dumps(canonical,sort_keys=True,separators=(",",":"),allow_nan=False).encode()).hexdigest()
    assert expected==report["report_sha256"]
    tampered = {**report,"used_sealed_holdout":True}
    with pytest.raises(ValueError):
        emp.verify_artifacts(manifest,tampered)
    assert manifest["parameters"]==emp.PARAMETERS
    assert not (emp.REPO / "research/avwap_oracle/data").is_junction()
    assert not (emp.REPO / "research/avwap_oracle/data").is_symlink()
