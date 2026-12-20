"""Offline YAMNet class-space projection. PCM comes from a bounded local decoder."""
import csv
import json
import sys
from importlib.metadata import version

import numpy as np
from ai_edge_litert.interpreter import Interpreter


def main():
    if sys.argv[1] == "--version":
        print(json.dumps([version("ai-edge-litert"), np.__version__]))
        return
    model, class_map = sys.argv[1:]
    with open(class_map, encoding="utf8") as labels:
        rows = list(csv.DictReader(labels))
    if [int(row["index"]) for row in rows] != list(range(521)):
        raise ValueError("Unexpected YAMNet vocabulary")
    detector = Interpreter(model_path=model, num_threads=1)
    detector.allocate_tensors()
    wave = np.frombuffer(sys.stdin.buffer.read(30 * 16000 * 4), dtype="<f4")
    window, hop = 15600, 7680
    if len(wave) < window:
        raise ValueError("Insufficient music coverage")
    starts = list(range(0, len(wave) - window + 1, hop))
    if starts[-1] + window < len(wave):
        starts.append(len(wave) - window)
    predictions = []
    for start in starts:
        detector.set_tensor(detector.get_input_details()[0]["index"], wave[start:start + window])
        detector.invoke()
        predictions.append(detector.get_tensor(detector.get_output_details()[0]["index"])[0])
    # Keep speech and the published musical subtree only.
    indices = [0] + list(range(132, 277))
    activations = np.array(predictions)[:, indices]
    print(json.dumps({
        "classes": [rows[i]["display_name"] for i in indices],
        "embedding": activations.mean(axis=0).tolist(),
        "speechPeak": float(activations[:, 0].max()),
        "windows": len(starts),
    }, allow_nan=False))


if __name__ == "__main__":
    main()
