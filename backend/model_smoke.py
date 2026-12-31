"""Explicit local model integration check using generated audio only."""

import io
import time
import wave

from fastapi.testclient import TestClient

from .app import TIMEOUT, app
from .evaluate import corpus
from .real import ARTIFACTS


def test_installed_models():
    data = next(data for name, data, _ in corpus() if name == "440Hz")
    with TestClient(app) as client:
        health = client.get("/api/health").json()
        assert health["models_ready"], health["message"]
        submitted = client.post(
            "/api/jobs", files={"file": ("generated.wav", data, "audio/wav")}
        )
        assert submitted.status_code == 202
        path = "/api/jobs/" + submitted.json()["id"]
        try:
            deadline = time.monotonic() + TIMEOUT + 5
            while time.monotonic() < deadline:
                job = client.get(path).json()
                if job["state"] in ("failed", "ready"):
                    break
                time.sleep(0.2)
            assert job["state"] == "ready", job["message"]
            result = client.get(path + "/result").json()
            assert result["version"] == 1 and isinstance(result["notes"], list)
            assert 0 <= result["analysis"]["voiced_fraction"] <= 1
            for key in ("demucs_device", "pitch_device"):
                actual = result["analysis"][key]
                assert actual in ("mps", "cpu")
                if health["device_preference"] != "auto":
                    assert actual == health["device"]
                print(f"{key} = {actual.upper()}")
            for artifact in ARTIFACTS:
                response = client.get(path + "/audio/" + artifact)
                assert response.status_code == 200
                with wave.open(io.BytesIO(response.content)) as stream:
                    assert stream.getframerate() == 44100
                    assert abs(stream.getnframes() / 44100 - 1) < 0.1
        finally:
            assert client.delete(path).status_code == 204
        assert client.get(path).status_code == 404
