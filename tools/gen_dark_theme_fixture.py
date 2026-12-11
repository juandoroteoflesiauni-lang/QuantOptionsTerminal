"""Independent sRGB samples from the design reference, never read from the app."""

import json
from pathlib import Path
import sys

# Opaque areas of the capture, sampled away from text and antialiased edges.
surfaces = {
    "base": (10, 10, 10),
    "panel": (23, 23, 23),
    "navSelection": (38, 38, 38),
    "selected": (250, 250, 250),
    "selectedInk": (16, 16, 16),
}
fixture = {
    "css": {key: "rgb(%d, %d, %d)" % channels for key, channels in surfaces.items()},
    "plot": {"background": surfaces["base"], "up": [52, 199, 88], "down": [255, 77, 65]},
    "revealMs": 160,
}
payload = (json.dumps(fixture, indent=2) + "\n").encode("utf-8")
if sys.argv[1:] == ["--stdout"]:
    sys.stdout.buffer.write(payload)
else:
    target = Path(__file__).resolve().parents[1] / "fixtures/dark_theme_reference.json"
    target.write_bytes(payload)
