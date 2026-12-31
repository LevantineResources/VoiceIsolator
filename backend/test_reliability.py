"""Lifecycle checks use real subprocesses without requiring installed ML models."""

import asyncio
import logging
import os
import sys
import time
from pathlib import Path
from types import SimpleNamespace

import numpy as np
import pytest
from fastapi.testclient import TestClient

from . import app, availability, real, storage
from .evaluate import corpus, score
from .pipeline import Note
from .test_app import upload, wav


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setattr(storage, "root", lambda: tmp_path)
    monkeypatch.setattr(app, "counts", app.Counter())
    with TestClient(app.app) as c:
        yield c


def submit(client):
    response = client.post(
        "/api/jobs", files={"file": ("private.wav", wav(), "audio/wav")}
    )
    assert response.status_code == 202
    return "/api/jobs/" + response.json()["id"]


def wait_for(client, url, states):
    for _ in range(500):
        info = client.get(url).json()
        if info["state"] in states:
            return info
        time.sleep(0.01)
    pytest.fail(f"Expected {states}, received {info}")


@pytest.fixture
def fake_cpu(monkeypatch):
    monkeypatch.setattr(availability, "check", lambda: None)
    workers = []

    async def infer(folder, j):
        async with real.child(
            sys.executable,
            "-c",
            "import os; assert os.environ['CUDA_VISIBLE_DEVICES']==''",
        ) as proc:
            workers.append(proc)
            assert await proc.wait() == 0
        for name in ("other", "vocals"):
            (folder / f"{name}.wav").write_bytes((folder / "mix.wav").read_bytes())
        np.save(folder / "pitch.npy", np.tile([440, 0.92, 0.1], (100, 1)))
        return {"vocal_rms": 0.1}

    monkeypatch.setattr(real, "infer", infer)
    return workers


def test_ten_jobs(client, fake_cpu, tmp_path):
    for _ in range(10):
        url = submit(client)
        assert wait_for(client, url, {"ready", "failed"})["state"] == "ready"
        assert client.delete(url).status_code == 204
        assert not app.jobs and not list(tmp_path.iterdir())
        assert fake_cpu[-1].returncode == 0
    assert len(fake_cpu) == 10
    assert client.get("/api/metrics").json()["jobs"]["ready"] == 10


def test_cancel_running_process(client, monkeypatch, tmp_path):
    workers = []

    async def slow(folder, j):
        async with real.child(
            sys.executable, "-c", "import time; time.sleep(60)"
        ) as proc:
            workers.append(proc)
            j.state = "tracking_pitch"
            await proc.wait()

    monkeypatch.setattr(availability, "check", lambda: None)
    monkeypatch.setattr(real, "infer", slow)
    url = submit(client)
    wait_for(client, url, {"tracking_pitch"})
    assert workers[0].returncode is None
    assert client.delete(url).status_code == 204
    assert workers[0].returncode is not None
    assert not list(tmp_path.iterdir())
    assert client.delete(url).status_code == 204
    assert client.get("/api/metrics").json()["jobs"]["cancelled"] == 1


def test_timeout(client, monkeypatch, tmp_path):
    async def hang(j, data, fmt):
        j.directory = storage.Workspace()
        await asyncio.sleep(10)

    monkeypatch.setattr(real, "run", hang)
    monkeypatch.setattr(app, "TIMEOUT", 0.05)
    assert "shorter" in wait_for(client, submit(client), {"failed"})["message"]
    assert not list(tmp_path.iterdir())
    assert client.get("/api/metrics").json()["timeout_percent"] == 100


def test_expiry(client, fake_cpu, tmp_path):
    url = submit(client)
    job = wait_for(client, url, {"ready"})
    app.jobs[job["id"]].created -= app.TTL
    assert client.get(url).status_code == 404
    client.portal.call(app.cleanup)
    assert not list(tmp_path.iterdir())


def test_crash_cleanup_skips_live_and_unrelated_files(tmp_path, monkeypatch):
    monkeypatch.setattr(storage, "root", lambda: tmp_path)
    w = storage.Workspace()
    stale = tmp_path / "job-stale"
    stale.mkdir()
    (stale / ".lease").touch()
    other = tmp_path / "job-unrelated"
    other.mkdir()
    for folder in (stale, Path(w.name)):
        os.utime(folder / ".lease", (0, 0))
    assert storage.reap() == 1
    assert Path(w.name).is_dir() and not stale.exists() and other.exists()
    w.cleanup()


def test_missing_weights(client, monkeypatch, tmp_path):
    monkeypatch.setattr(
        availability,
        "find_spec",
        lambda name: SimpleNamespace(origin=str(tmp_path / "fake.py")),
    )
    monkeypatch.setenv("TORCH_HOME", str(tmp_path))
    health = client.get("/api/health").json()
    assert not health["models_ready"] and "make models" in health["message"]
    assert "make models" in wait_for(client, submit(client), {"failed"})["message"]
    assert not list(tmp_path.iterdir())


def test_private_errors(client, monkeypatch, caplog, tmp_path):
    async def invalid(j, data, fmt):
        raise RuntimeError("private.wav raw recording")

    monkeypatch.setattr(real, "run", invalid)
    with caplog.at_level(logging.INFO):
        status = wait_for(client, submit(client), {"failed"})
    assert "check-models" in status["message"]
    assert "private.wav" not in caplog.text + str(status)
    assert "raw recording" not in caplog.text
    assert "private.wav" not in client.get("/api/metrics").text


def test_edit_metrics_once(client):
    url, _ = upload(client, wav())
    assert (
        client.put(
            url + "/edits", json={"notes": [], "revision": 0, "edit_count": 2}
        ).status_code
        == 200
    )
    for _ in range(2):
        assert client.post(url + "/export/midi").status_code == 200
    stats = client.get("/api/metrics").json()
    assert stats["jobs"]["first_exports"] == 1 and stats["edits_per_30_seconds"] == 30


def test_reference_matching():
    assert len(list(corpus())) == 9
    notes = [
        Note(
            id="a",
            start_seconds=0.02,
            end_seconds=0.2,
            midi=69,
            cents_offset=51.0,
            confidence=1.0,
        )
    ]
    assert score(notes, [(0, 69), (0.04, 69)]) == (1, 0)
    assert score(notes, [(0.09, 69)]) == (0, 0)


def test_configuration_errors(monkeypatch):
    monkeypatch.setenv("VOICE_THRESHOLD", "nan")
    assert "VOICE_THRESHOLD" in availability.check()
    monkeypatch.setenv("VOICE_THRESHOLD", "0.4")
    monkeypatch.setattr(availability.shutil, "which", lambda _: None)
    assert "FFmpeg" in availability.check()


def test_corrupt_media(client, fake_cpu, tmp_path):
    response = client.post(
        "/api/jobs", files={"file": ("bad.mp3", b"not an mp3", "audio/mpeg")}
    )
    url = "/api/jobs/" + response.json()["id"]
    assert "Cannot decode" in wait_for(client, url, {"failed"})["message"]
    assert not fake_cpu and not list(tmp_path.iterdir())


def test_busy_limit_and_recovery(client, monkeypatch):
    async def hang(j, data, fmt):
        await asyncio.sleep(60)

    monkeypatch.setattr(real, "run", hang)
    first = submit(client)
    second = submit(client)
    busy = client.post("/api/jobs", files={"file": ("clip.wav", wav(), "audio/wav")})
    assert busy.status_code == 429
    for url in [first, second]:
        assert client.delete(url).status_code == 204
    assert upload(client, wav())[1]["state"] == "ready"
