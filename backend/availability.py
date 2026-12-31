"""Offline checks. Importing this module never imports torch or downloads assets."""

import hashlib
import os
import shutil
from functools import lru_cache
from importlib.util import find_spec
from pathlib import Path

from .device import resolve

CHECKSUM = "a004b2790d73ffeaa535db458a1a79b539dfdbafbccc31f275d07e632ebd7816"
CREPE = {
    "tiny": "d4993eea36ed1a0ad9ac549c740dae5265b049ce72004f00c2f59e01c0be8432",
    "full": "133225604dedd2e4005f8bbd1bd0a2ec073ba8b7a6cd31ff6d5edbbfa3539986",
}


def checkpoint():
    home = Path(
        os.environ.get(
            "TORCH_HOME", Path(__file__).resolve().parents[1] / ".torch_cache"
        )
    )
    return home / "hub/torchaudio/models/hdemucs_high_trained.pt"


@lru_cache(maxsize=8)
def digest(path, mtime, size):
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def check():
    try:
        resolve()
    except ValueError as exc:
        return str(exc)
    model = os.getenv("CREPE_MODEL", "tiny")
    if model not in CREPE:
        return "Choose tiny or full for CREPE_MODEL and restart."
    try:
        if not 0 <= float(os.getenv("VOICE_THRESHOLD", "0.45")) <= 1:
            raise ValueError
    except ValueError:
        return "Set VOICE_THRESHOLD between 0 and 1 and restart."
    if not shutil.which("ffmpeg"):
        return "Install FFmpeg and restart."
    for name in ("torch", "torchaudio", "soundfile", "torchcrepe"):
        if find_spec(name) is None:
            return f"Missing {name}. Run make models before importing recordings."
    weights = Path(find_spec("torchcrepe").origin).parent / "assets" / f"{model}.pth"
    for label, path, expected in [
        ("Demucs", checkpoint(), CHECKSUM),
        ("torchcrepe", weights, CREPE[model]),
    ]:
        try:
            info = path.stat()
            if digest(path, info.st_mtime_ns, info.st_size) != expected:
                return f"{label} checksum mismatch. Replace the damaged weights with the official release and rerun make models."
        except OSError:
            return f"{label} weights unavailable. Run make models and check cache permissions."
    return None


if __name__ == "__main__":
    problem = check()
    if problem:
        raise SystemExit(problem)
    print(f"Model checksums verified. Selected device: {resolve().upper()}")
