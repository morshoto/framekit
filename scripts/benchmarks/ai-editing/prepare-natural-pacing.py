#!/usr/bin/env python3
"""Verify and extract the pinned natural recordings locally. No downloads."""
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory

here = Path(__file__).parent
sources = json.loads((here / "natural-pacing.json").read_text(encoding="utf-8"))["sources"]
english, japanese, meeting, destination = map(Path, sys.argv[1:])
destination.mkdir()


def verify(path, expected):
    with path.open("rb") as stream:
        if hashlib.file_digest(stream, "sha256").hexdigest() != expected:
            raise ValueError(f"Unexpected source digest for {path.name}")


verify(meeting, sources["ami"]["sha256"])
shutil.copyfile(meeting, destination / "EN2002a.wav")
for language, path in [("en", english), ("ja", japanese)]:
    config = sources[language]
    verify(path, config["sha256"])
    with TemporaryDirectory(dir=destination) as work:
        spec = Path(work) / "sample-ids.json"
        spec.write_text(json.dumps(config), encoding="utf-8")
        recordings = Path(work) / "recordings"
        extracted = json.loads(subprocess.check_output([
            sys.executable, str(here / "extract-human-targets.py"), str(path), str(spec), str(recordings),
        ]))
        for index, row in enumerate(extracted["samples"]):
            sample = row["id"]
            if sample != config["sampleIds"][index] or not sample.replace("_", "").isalnum():
                raise ValueError("Unexpected sample ID")
            wav = recordings / f"sample-{index:02}.wav"
            verify(wav, sources["wavSha256"][sample])
            wav.rename(destination / (sample + ".wav"))
        print(language, len(extracted["samples"]), "verified, pyarrow", extracted["pyarrowVersion"])
