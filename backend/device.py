"""Device policy shared by the API, model worker and diagnostics."""

import os
import sys
from functools import lru_cache


def preference():
    return os.getenv("VOICE_DEVICE", "auto").strip().lower()


@lru_cache(maxsize=1)
def mps_available():
    if sys.platform != "darwin":
        return False
    try:
        import torch

        return torch.backends.mps.is_available()
    except (ImportError, OSError, RuntimeError):
        return False


def resolve():
    mode = preference()
    if mode not in ("auto", "cpu", "mps"):
        raise ValueError("Set VOICE_DEVICE to auto, cpu or mps and restart.")
    if mode == "cpu":
        return "cpu"
    if mps_available():
        return "mps"
    if mode == "mps":
        raise ValueError(
            "Metal unavailable. Check native arm64 Python and PyTorch, or set VOICE_DEVICE=auto."
        )
    return "cpu"


def run_stage(operation, device):
    """Allow independent CPU retries without losing the other stage's acceleration."""
    try:
        return operation(device), device
    except (RuntimeError, NotImplementedError, TypeError, MemoryError):
        if device != "mps" or preference() != "auto":
            raise
    # Outside the exception handler so the failed attempt's traceback is freed.
    return operation("cpu"), "cpu"
