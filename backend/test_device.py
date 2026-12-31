import asyncio
from types import SimpleNamespace

import pytest

from . import device, real


@pytest.mark.parametrize(
    "mode,available,expected",
    [
        ("auto", True, "mps"),
        ("auto", False, "cpu"),
        ("cpu", True, "cpu"),
        ("mps", True, "mps"),
    ],
)
def test_selection(monkeypatch, mode, available, expected):
    monkeypatch.setenv("VOICE_DEVICE", mode)
    monkeypatch.setattr(device, "mps_available", lambda: available)
    assert device.resolve() == expected


def test_unavailable(monkeypatch):
    monkeypatch.setattr(device, "mps_available", lambda: False)
    monkeypatch.setenv("VOICE_DEVICE", "mps")
    with pytest.raises(ValueError, match="Metal unavailable"):
        device.resolve()
    monkeypatch.setenv("VOICE_DEVICE", "invalid")
    with pytest.raises(ValueError, match="VOICE_DEVICE"):
        device.resolve()


def test_retry_only_failed_stage(monkeypatch):
    calls = []

    def operation(target):
        calls.append(target)
        if target == "mps":
            raise RuntimeError("unsupported")
        return 17

    monkeypatch.setenv("VOICE_DEVICE", "auto")
    assert device.run_stage(operation, "mps") == (17, "cpu")
    assert calls == ["mps", "cpu"]
    assert device.run_stage(lambda d: 42, "mps") == (42, "mps")
    monkeypatch.setenv("VOICE_DEVICE", "mps")
    with pytest.raises(RuntimeError):
        device.run_stage(operation, "mps")


def test_native_worker_failure(monkeypatch):
    calls = []

    async def attempt(folder, j, env):
        calls.append(env)
        if "VOICE_DEVICE" not in env:
            raise real.WorkerFailure("worker stopped")
        return "completed"

    monkeypatch.setattr(real, "attempt", attempt)
    monkeypatch.setattr(device, "mps_available", lambda: True)
    monkeypatch.setenv("VOICE_DEVICE", "auto")
    assert asyncio.run(real.infer(None, SimpleNamespace())) == "completed"
    assert calls == [{}, {"VOICE_DEVICE": "cpu"}]
    monkeypatch.setenv("VOICE_DEVICE", "mps")
    with pytest.raises(real.WorkerFailure, match="Metal inference failed"):
        asyncio.run(real.infer(None, SimpleNamespace()))
