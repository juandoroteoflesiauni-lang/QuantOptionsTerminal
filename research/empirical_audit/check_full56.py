"""Comprobaciones offline sobre los artefactos de la corrida Full56 del 25/11/2026."""

import hashlib
import json
from collections import Counter
from pathlib import Path
import unittest


ORACLE = Path(__file__).resolve().parents[1] / "avwap_oracle"


class Full56Audit(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.results = json.loads((ORACLE / "reports/oracle_full56_results.json").read_text("utf-8"))

    def test_local_inputs(self):
        config_text = (ORACLE / "config/oracle_frozen_config.json").read_text("utf-8")
        self.assertEqual(hashlib.sha256(config_text.encode()).hexdigest(), self.results["frozen_config_hash"])
        local_hashes = {}
        for relative, expected in self.results["dataset_hashes"].items():
            with (ORACLE / "data" / relative).open("rb") as stream:
                digest = hashlib.file_digest(stream, "sha256").hexdigest()
            self.assertEqual(digest, expected, relative)
            local_hashes[relative] = digest
        manifest = json.dumps(local_hashes, sort_keys=True).encode()
        self.assertEqual(len(local_hashes), 731)
        self.assertEqual(hashlib.sha256(manifest).hexdigest()[:16], self.results["dataset_combo_hash"])
        self.assertEqual(self.results["dataset_combo_hash"], "52334d198fca4985")

    def test_universe(self):
        universe = json.loads((ORACLE / "config/pilot_universe.json").read_text("utf-8"))
        instruments = universe["instruments"]
        tickers = [row["ticker"] for row in instruments]
        self.assertEqual(len(set(tickers)), 56)
        self.assertEqual(self.results["tickers"], tickers)
        self.assertCountEqual(self.results["tickers_audited"], tickers)
        self.assertEqual(Counter(row["stratum"] for row in instruments), {
            "US_ETF": 6, "MEGA_CAP": 12, "MID_HIGH_BETA_CATALYST": 15, "US_ADR": 12, "DELISTED": 11,
        })

    def test_reported_probabilities(self):
        families = self.results["family_results"]
        self.assertEqual(len(families), 14)
        self.assertEqual(self.results["n_perm"], 2000)
        self.assertEqual(self.results["seed"], 42)
        self.assertEqual(self.results["workers"], 8)
        for p_key, q_key in (("p_raw", "q_bh_fdr"), ("p_raw_h3", "q_bh_fdr_h3")):
            ordered = sorted(families.values(), key=lambda row: row[p_key])
            # Definición BH por rangos. Cada mínimo se calcula directamente desde su rango.
            ranked = [len(ordered) * row[p_key] / rank for rank, row in enumerate(ordered, start=1)]
            for i, row in enumerate(ordered):
                with self.subTest(horizon=p_key, family=row["family"]):
                    numerator = 2001 * row[p_key]
                    self.assertGreaterEqual(round(numerator), 1)
                    self.assertLessEqual(round(numerator), 2001)
                    self.assertAlmostEqual(numerator, round(numerator), delta=1e-9)
                    self.assertAlmostEqual(row[q_key], min(1, min(ranked[i:])), delta=1e-9)


if __name__ == "__main__":
    unittest.main()
