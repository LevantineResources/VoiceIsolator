"""Local real-audio adapter. No torch imports in the API process."""

import asyncio
import json
import os
import sys
import wave
from contextlib import asynccontextmanager
from pathlib import Path

import numpy as np
from scipy.ndimage import median_filter

from . import availability, device, storage
from .pipeline import segment

STEP = 0.02
FORMATS = {".wav": "wav", ".mp3": "mp3", ".m4a": "mov", ".flac": "flac"}
ARTIFACTS = {"mix.wav", "vocals.wav", "other.wav"}


@asynccontextmanager
async def child(*args, env=None):
    startup = asyncio.create_task(
        asyncio.create_subprocess_exec(
            *args,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
            env={**os.environ, "CUDA_VISIBLE_DEVICES": "", **(env or {})},
        )
    )
    proc = None
    try:
        proc = await asyncio.shield(startup)
        yield proc
    finally:
        if proc is None:
            proc = await startup
        if proc.returncode is None:
            try:
                proc.kill()
            except ProcessLookupError:
                pass
            await proc.wait()


async def normalize(folder, data, fmt):
    source = folder / "input"
    source.write_bytes(data)
    try:
        async with child(
            "ffmpeg",
            "-nostdin",
            "-v",
            "error",
            "-xerror",
            "-protocol_whitelist",
            "file",
            "-f",
            fmt,
            "-i",
            str(source),
            "-map",
            "0:a:0",
            "-t",
            "601",
            "-ar",
            "44100",
            "-ac",
            "2",
            "-c:a",
            "pcm_s16le",
            str(folder / "mix.wav"),
        ) as proc:
            if await asyncio.wait_for(proc.wait(), 60):
                raise ValueError(
                    "Cannot decode audio. Check the file format and integrity."
                )
    except FileNotFoundError as e:
        raise ValueError("Install FFmpeg before importing recordings.") from e
    finally:
        source.unlink(missing_ok=True)
    with wave.open(str(folder / "mix.wav")) as wav:
        duration = wav.getnframes() / wav.getframerate()
    if not 0.1 <= duration <= 600:
        raise ValueError("Choose audio between 0.1 seconds and 10 minutes.")
    return duration


class WorkerFailure(ValueError):
    pass


async def infer(folder, j):
    try:
        return await attempt(folder, j, {})
    except WorkerFailure as exc:
        if device.resolve() != "mps":
            raise
        if device.preference() == "mps":
            raise WorkerFailure(
                "Metal inference failed. Set VOICE_DEVICE=auto for CPU fallback and restart."
            ) from exc
    # Native Metal errors can terminate a process before stage retry is possible.
    j.state, j.message = "separating", "Metal worker stopped. Retrying on CPU…"
    return await attempt(folder, j, {"VOICE_DEVICE": "cpu"})


async def attempt(folder, j, env):
    async with child(
        sys.executable, "-m", "backend.models", str(folder), env=env
    ) as proc:
        line = await proc.stdout.readline()
        while line.startswith(b"block "):
            j.message = "Separating vocals · " + line.decode().strip()
            line = await proc.stdout.readline()
        if line != b"tracking_pitch\n":
            raise WorkerFailure(
                "Demucs failed. Run make models and check the model cache."
            )
        j.state, j.message = "tracking_pitch", "Tracking vocal pitch with torchcrepe…"
        line = await proc.stdout.readline()
        if await proc.wait() or not line:
            raise WorkerFailure(
                "torchcrepe failed. Verify installation with make models."
            )
        return json.loads(line)


def transcribe(raw, threshold):
    hz, periodicity, rms = raw.T
    voiced = (periodicity >= threshold) & (rms >= 0.001) & (hz > 0) & np.isfinite(hz)
    if not voiced.any():
        return [], 0.0
    # Only voiced frames may contribute pitch values to the median.
    times = np.arange(len(hz))
    midi = 69 + 12 * np.log2(hz[voiced] / 440)
    smooth = median_filter(
        np.interp(times, times[voiced], midi), size=5, mode="nearest"
    )
    frames = [
        (float(value) if ok else None, float(prob))
        for value, ok, prob in zip(smooth, voiced, periodicity, strict=True)
    ]
    return segment(frames, STEP, min_frames=4), float(voiced.mean())


async def run(j, data, fmt):
    problem = await asyncio.to_thread(availability.check)
    if problem:
        raise ValueError(problem)
    size = os.getenv("CREPE_MODEL", "tiny")
    threshold = float(os.getenv("VOICE_THRESHOLD", "0.45"))
    if size not in ("tiny", "full") or not 0 <= threshold <= 1:
        raise ValueError("Check CREPE_MODEL and VOICE_THRESHOLD.")
    j.directory = storage.Workspace()
    folder = Path(j.directory.name)
    j.duration = await normalize(folder, data, fmt)
    selected = device.resolve()
    j.state, j.message = (
        "separating",
        f"Separating vocals with Hybrid Demucs on {selected.upper()}…",
    )
    metrics = await infer(folder, j)
    if selected == "mps" and "cpu" in (
        metrics.get("demucs_device"),
        metrics.get("pitch_device"),
    ):
        j.warnings.append(
            "Metal could not complete every stage. CPU fallback was used."
        )
    for stem in ("vocals.wav", "other.wav"):
        with wave.open(str(folder / stem)) as wav:
            if abs(wav.getnframes() / wav.getframerate() - j.duration) > 0.1:
                raise ValueError("Incomplete audio stem. Check free space and retry.")

    j.state, j.message = "segmenting_notes", "Grouping voiced frames into notes…"
    raw = np.load(folder / "pitch.npy", allow_pickle=False)
    j.notes, fraction = await asyncio.to_thread(transcribe, raw, threshold)
    j.analysis = dict(
        separation_model="HDEMUCS_HIGH_MUSDB_PLUS",
        pitch_model=f"torchcrepe-{size}",
        hop_seconds=STEP,
        voice_threshold=threshold,
        voiced_fraction=fraction,
        **metrics,
    )
    if metrics["vocal_rms"] < 0.001 or fraction < 0.05:
        j.warnings.append(
            "Weak vocal signal. Review the isolated audio before using the notes."
        )
    if metrics["vocal_rms"] < 0.001:
        j.notes = []
