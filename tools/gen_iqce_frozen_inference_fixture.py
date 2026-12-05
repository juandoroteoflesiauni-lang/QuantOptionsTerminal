"""Independent NumPy/SciPy oracle for the TypeScript IQCE inference contract.

The parameters and vectors here are deterministic unit-test values, not a trained model.
"""
from pathlib import Path
import json
import numpy as np
from scipy.special import softmax

ROOT = Path(__file__).resolve().parents[1]
model = {
    "center": [0.0, 2.0, -1.0],
    "scale": [1.0, 0.5, 10.0],
    "coefficients": [[0.3, -0.4, 0.8], [-0.6, 0.5, 0.2], [0.7, 0.3, -0.5]],
    "intercept": [0.0, 0.06, -0.12],
    "isotonic": [
        {"x": [0.1, 0.25, 0.6], "y": [0.0, 0.2, 0.85]},
        {"x": [0.25], "y": [0.14]},
        {"x": [0, 0.17, 0.35, 0.66, 1.0], "y": [0, 0.12, 0.12, 0.7, 1.0]}
    ],
}
features = np.array([[0.0, 2.0, -1.0], [-1.3, 3.05, 0.5], [10, -4, -12], [0.1, 1.0, 100]])
scaled = np.clip((features - model["center"]) / np.asarray(model["scale"]), a_min=-6, a_max=6)
uncalibrated = softmax(scaled @ np.asarray(model["coefficients"]).T + model["intercept"], axis=1)
mapped = np.column_stack([np.interp(uncalibrated[:, i], curve["x"], curve["y"]) for i,curve in enumerate(model["isotonic"])])
weighted = np.maximum(mapped, 1e-12)
probabilities = weighted/weighted.sum(axis=1, keepdims=True)
fixture = dict(model=model, cases=[dict(features=x.tolist(), expected=p.tolist()) for x,p in zip(features,probabilities)])
(ROOT / "fixtures/iqce_frozen_inference_reference.json").write_text(
    json.dumps(fixture, indent=2, allow_nan=False)+"\n", encoding="utf-8", newline="\n"
)
