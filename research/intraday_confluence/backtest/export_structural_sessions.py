"""Export only decision-time zone snapshots, grouped by UTC-normalized NYSE session."""
from itertools import groupby
from pathlib import Path
import json

HERE = Path(__file__).resolve().parent
DATA = HERE / "data/predictions"

def rows():
    with (DATA / "structural_zones.jsonl").open(encoding="utf-8") as stream:
        for line in stream:
            item = json.loads(line)
            day = item["decision_id"].split(":")[1]
            if day > "2026-05-27" or item["decision_time"] > 1779912000:
                raise RuntimeError("HoldoutBarrierBreachError")
            yield day, item

def main():
    output = DATA / "sessions"
    output.mkdir(parents=True, exist_ok=True)
    session_count = 0
    for day, group in groupby(rows(), key=lambda row: row[0]):
        zones = sorted((item for _, item in group),
                       key=lambda item: (item["decision_time"], item["symbol"], item["decision_id"]))
        payload = dict(schema_version=1, trade_date=day, zone_versions=zones,
                       execution_status="UNAVAILABLE_L1", operations=None)
        (output / f"{day}.json").write_text(json.dumps(payload, separators=(",", ":"), allow_nan=False)+"\n",
                                            encoding="utf-8")
        session_count += 1
    print(f"Exported structural replay sessions: {session_count}")

if __name__ == "__main__":
    main()
