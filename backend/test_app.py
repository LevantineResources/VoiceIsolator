import io
import time
import wave

import mido
import numpy as np
import pytest
from fastapi.testclient import TestClient

from .app import TTL, app, jobs
from .pipeline import analyze


@pytest.fixture
def client():
    with TestClient(app) as c:
        yield c


def wav():
    rate = 16000
    t = np.arange(rate // 2) / rate
    samples = np.concatenate(
        [
            np.sin(2 * np.pi * 440 * 2 ** ((key - 69) / 12) * t)
            for key in [60, 62, 64, 65]
        ]
    )
    out = io.BytesIO()
    with wave.open(out, "wb") as w:
        w.setparams((1, 2, rate, 0, "NONE", ""))
        w.writeframes((samples * 12000).astype("<i2").tobytes())
    return out.getvalue()


def upload(client, data):
    response = client.post(
        "/api/jobs?mode=demo", files={"file": ("tones.wav", data, "audio/wav")}
    )
    assert response.status_code == 202
    path = "/api/jobs/" + response.json()["id"]
    for _ in range(200):
        result = client.get(path).json()
        if result["state"] in ("ready", "failed"):
            return path, result
        time.sleep(0.01)
    pytest.fail("worker did not finish")


def test_workflow(client):
    path, j = upload(client, wav())
    assert j["state"] == "ready"
    draft = client.get(path + "/result").json()
    assert draft["version"] == 1 and draft["source_duration_seconds"] == 2
    notes = draft["notes"]
    assert [n["midi"] for n in notes] == [60, 62, 64, 65]
    notes[0].update(midi=61, end_seconds=0.4, source="user")
    body = {"notes": notes, "revision": 0}
    assert client.put(path + "/edits", json=body).status_code == 200
    assert client.put(path + "/edits", json=body).status_code == 409
    assert client.get(path + "/result").json()["notes"] == notes
    midi = mido.MidiFile(file=io.BytesIO(client.post(path + "/export/midi").content))
    assert len(midi.tracks) == 1
    assert [n.note for n in midi if n.type == "note_on"] == [61, 62, 64, 65]
    assert next(n.time for n in midi if n.type == "note_off") == pytest.approx(0.4)
    assert client.delete(path).status_code == 204
    assert client.get(path).status_code == 404


@pytest.mark.parametrize(
    "invalid",
    [
        {"midi": 128},
        {"end_seconds": 1.2},
        {"start_seconds": -1},
        {"end_seconds": 0},
        {"id": "note_0002"},
    ],
)
def test_validation(client, invalid):
    path, _ = upload(client, wav())
    notes = client.get(path + "/result").json()["notes"]
    notes[0].update(invalid)
    assert (
        client.put(path + "/edits", json={"notes": notes, "revision": 0}).status_code
        == 422
    )


def test_bad_input_and_expiry(client):
    path, j = upload(client, b"broken")
    assert j["state"] == "failed"
    jobs[j["id"]].created -= TTL
    assert client.get(path).status_code == 404


def test_vibrato_and_rest():
    t = np.arange(16000) / 16000
    tone = np.sin(2 * np.pi * 440 * t + np.sin(2 * np.pi * 5 * t))
    _, notes = analyze(np.concatenate([tone, np.zeros(1920), tone]), 16000)
    assert [n.midi for n in notes] == [69, 69]
    assert notes[1].start_seconds - notes[0].end_seconds == pytest.approx(0.12)


def test_real_frames():
    from .real import transcribe

    hz = np.repeat([440, 493.88, 523.25, 587.33], 20)
    raw = np.column_stack((hz, np.full(80, 0.9), np.full(80, 0.25)))
    notes, fraction = transcribe(raw, 0.45)
    assert fraction == 1
    assert [n.midi for n in notes] == [69, 71, 72, 74]
    assert [n.start_seconds for n in notes] == pytest.approx([0, 0.4, 0.8, 1.2])
    assert transcribe(raw, 0.95) == ([], 0)
    raw[:, 2] = 0
    assert transcribe(raw, 0.45) == ([], 0)


def test_real_job_with_fake_models(client, monkeypatch):
    from . import real

    async def fake(folder, j):
        assert not (folder / "input").exists()
        (folder / "vocals.wav").write_bytes((folder / "mix.wav").read_bytes())
        (folder / "other.wav").write_bytes((folder / "mix.wav").read_bytes())
        np.save(folder / "pitch.npy", np.tile([440, 0.92, 0.1], (100, 1)))
        return {"vocal_rms": 0.1}

    monkeypatch.setattr(real.availability, "check", lambda: None)
    monkeypatch.setattr(real, "infer", fake)
    job = client.post(
        "/api/jobs", files={"file": ("tones.wav", wav(), "audio/wav")}
    ).json()
    path = "/api/jobs/" + job["id"]
    for _ in range(500):
        info = client.get(path).json()
        if info["state"] in ("ready", "failed"):
            break
        time.sleep(0.01)
    assert info["state"] == "ready", info
    folder = real.Path(jobs[job["id"]].directory.name)
    assert client.get(path + "/result").json()["notes"][0]["midi"] == 69
    clip = client.get(path + "/audio/vocals.wav", headers={"Range": "bytes=0-43"})
    assert clip.status_code == 206 and clip.content.startswith(b"RIFF")
    assert client.get(path + "/audio/pitch.npy").status_code == 404
    assert client.delete(path).status_code == 204
    assert not folder.exists()


def test_cancel_real_worker(client, monkeypatch):
    import asyncio
    from pathlib import Path

    from . import real

    async def wait(folder, j):
        await asyncio.sleep(60)

    monkeypatch.setattr(real.availability, "check", lambda: None)
    monkeypatch.setattr(real, "infer", wait)
    job = client.post(
        "/api/jobs", files={"file": ("tones.wav", wav(), "audio/wav")}
    ).json()
    path = "/api/jobs/" + job["id"]
    for _ in range(500):
        if client.get(path).json()["state"] == "separating":
            break
        time.sleep(0.01)
    else:
        pytest.fail("Did not reach separation")
    folder = Path(jobs[job["id"]].directory.name)
    assert client.delete(path).status_code == 204
    assert not folder.exists()
