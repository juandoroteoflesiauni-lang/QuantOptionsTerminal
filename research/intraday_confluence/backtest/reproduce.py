"""Regenerate the eligible IQCE structural research outputs from historical minute bars."""
from argparse import ArgumentParser
from pathlib import Path
import subprocess
import sys

SCRIPT = Path(__file__).resolve().parent
REPO = SCRIPT.parents[2]

def main():
    parser = ArgumentParser(description=__doc__)
    parser.add_argument("--data-root", required=True, type=Path)
    parser.add_argument("--replay-only", action="store_true")
    parser.add_argument("--reuse-replay", action="store_true")
    args = parser.parse_args()
    output = SCRIPT / "data/features/structural_events.jsonl"
    if not args.reuse_replay:
        subprocess.run([sys.executable, str(SCRIPT / "audit_minute_coverage.py"), "--data-root",
                        str(args.data_root.resolve()), "--out", str(SCRIPT / "reports")], check=True, cwd=REPO)
        output.parent.mkdir(parents=True, exist_ok=True)
        temporary = output.with_suffix(".tmp")
        command = [sys.executable, str(SCRIPT / "extract_minutes.py"), "--data-root", str(args.data_root.resolve())]
        try:
            with temporary.open("wb") as sink, subprocess.Popen(command, stdout=subprocess.PIPE, cwd=REPO) as source:
                subprocess.run(["node", "node_modules/vite-node/vite-node.mjs", "--script",
                                str(SCRIPT / "replay_structural.mts")], stdin=source.stdout,
                               stdout=sink, check=True, cwd=REPO)
                if source.wait():
                    raise RuntimeError("Minute extraction failed")
            if temporary.stat().st_size == 0:
                raise RuntimeError("Structural replay produced no events")
            temporary.replace(output)
        finally:
            temporary.unlink(missing_ok=True)
    print(f"Structural replay bytes: {output.stat().st_size}", flush=True)
    if not args.replay_only:
        subprocess.run([sys.executable, str(SCRIPT / "validate_structural.py"), str(output)], check=True, cwd=REPO)

        subprocess.run([sys.executable, str(SCRIPT / "export_structural_sessions.py")], check=True, cwd=REPO)

        subprocess.run([sys.executable, str(SCRIPT / "validate_cuts.py")], check=True, cwd=REPO)

if __name__ == "__main__":
    main()
