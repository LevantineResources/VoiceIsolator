import asyncio
import logging
import os
import time
import uuid
from collections import Counter
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from pathlib import Path
from typing import Literal

from fastapi import FastAPI, HTTPException, Response, UploadFile
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field

from . import device, real
from .availability import check
from .pipeline import FRAME, Note, decode, midi_bytes, segment, track
from .storage import TTL, Workspace, reap

LIMIT = int(os.getenv("MAX_UPLOAD_MB") or 32) * 1024**2
TIMEOUT = int(os.getenv("JOB_TIMEOUT_SECONDS", "1800"))
if min(TTL, TIMEOUT, LIMIT) <= 0:
    raise ValueError("Job limits must be positive")
counts = Counter()
logger = logging.getLogger("uvicorn.error")


@dataclass
class Job:
    created: float = field(default_factory=time.monotonic)
    state: str = "queued"
    message: str = "Waiting for analysis"
    duration: float = 0
    revision: int = 0
    notes: list[Note] = field(default_factory=list)
    frames: list = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)
    directory: Workspace | None = None
    analysis: dict = field(
        default_factory=lambda: {
            "separation_model": "passthrough",
            "pitch_model": "dominant-tone",
        }
    )
    task: asyncio.Task | None = None
    edit_count: int = 0
    exported: bool = False
    elapsed: float = 0


jobs: dict[str, Job] = {}


async def discard(j):
    if j.task and not j.task.done():
        j.task.cancel()
        await asyncio.gather(j.task, return_exceptions=True)
        if j.state == "queued":
            counts["cancelled"] += 1
    if j.directory:
        j.directory.cleanup()
        j.directory = None


async def cleanup():
    for key, j in list(jobs.items()):
        if time.monotonic() - j.created >= TTL and jobs.pop(key, None):
            counts["expired"] += 1
            await discard(j)


async def sweep():
    while True:
        await asyncio.sleep(min(60, TTL))
        await cleanup()
        await asyncio.to_thread(reap)


@asynccontextmanager
async def lifespan(app):
    await asyncio.to_thread(reap)
    timer = asyncio.create_task(sweep())
    try:
        yield
    finally:
        timer.cancel()
        await asyncio.gather(timer, return_exceptions=True)
        await asyncio.gather(*(discard(j) for j in jobs.values()))
        jobs.clear()


app = FastAPI(title="VoiceIsolator", lifespan=lifespan)


@app.get("/api/health")
async def health():
    problem = await asyncio.to_thread(check)
    return {
        "device": device.resolve() if not problem else None,
        "device_preference": device.preference(),
        "models_ready": problem is None,
        "message": problem or "Model files verified.",
    }


@app.get("/api/metrics")
async def metrics():
    exported = counts["first_exports"]
    audio = counts["exported_audio_ms"]
    finished = counts["ready"] + counts["failed"]
    return {
        "edits_per_30_seconds": round(counts["edits_to_export"] * 30000 / audio, 3)
        if audio
        else None,
        "mean_seconds_to_first_midi": round(
            counts["time_to_export_ms"] / 1000 / exported, 3
        )
        if exported
        else None,
        "failed_percent": round(100 * counts["failed"] / finished, 2)
        if finished
        else None,
        "timeout_percent": round(100 * counts["timeouts"] / finished, 2)
        if finished
        else None,
        "jobs": dict(counts),
        "active": sum(not j.task.done() for j in jobs.values() if j.task),
        "retained": len(jobs),
    }


async def demo(j, data):
    samples, rate = await asyncio.to_thread(decode, data)
    j.duration = len(samples) / rate
    j.state, j.message = "tracking_pitch", "Finding dominant tones"
    size = round(rate * FRAME)
    # Return control between small batches so cancellation bounds CPU work.
    for start in range(0, len(samples), size * 50):
        batch = samples[start : start + size * 50]
        j.frames.extend(await asyncio.to_thread(list, track(batch, rate)))
    j.notes = segment(j.frames, size / rate)


async def process(j, data, fmt=None):
    try:
        async with asyncio.timeout(TIMEOUT):
            j.state, j.message = "normalizing", "Checking audio"
            if fmt:
                await real.run(j, data, fmt)
            else:
                await demo(j, data)
            if not j.notes:
                j.warnings.append("No stable tones detected.")
            elif any(n.confidence < 0.75 for n in j.notes):
                j.warnings.append("Check notes marked with low confidence.")
            j.state, j.message = "ready", "Draft ready"
    except asyncio.CancelledError:
        j.state, j.message = "cancelled", "Analysis cancelled."
        raise
    except TimeoutError:
        counts["timeouts"] += 1
        j.state, j.message = (
            "failed",
            "Analysis timed out. Try a shorter clip or increase JOB_TIMEOUT_SECONDS.",
        )
    except ValueError as exc:
        j.state, j.message = "failed", str(exc)
    except OSError:
        j.state, j.message = (
            "failed",
            "Cannot access job files. Check temporary storage permissions and free space.",
        )
    except Exception as exc:  # noqa: BLE001 - isolate job failures without logging inputs
        logger.error("analysis stage=%s error_type=%s", j.state, type(exc).__name__)
        j.state, j.message = (
            "failed",
            "Analysis failed. Run make check-models and retry with a short WAV.",
        )
    finally:
        if j.state != "ready" and j.directory:
            j.directory.cleanup()
            j.directory = None
        j.elapsed = round(time.monotonic() - j.created, 3)
        counts[j.state] += 1
        counts["runtime_ms"] += round(1000 * j.elapsed)
        logger.info(
            "analysis mode=%s state=%s seconds=%.3f",
            "real" if fmt else "demo",
            j.state,
            j.elapsed,
        )


def get(key, ready=True):
    if key not in jobs or time.monotonic() - jobs[key].created >= TTL:
        raise HTTPException(404, "Job expired or missing. Upload again.")
    j = jobs[key]
    if ready and j.state != "ready":
        raise HTTPException(409, j.message)
    return j


def status(key, j):
    return {
        "id": key,
        "state": j.state,
        "message": j.message,
        "warnings": j.warnings,
        "revision": j.revision,
        "runtime_seconds": j.elapsed,
    }


@app.post("/api/jobs", status_code=202)
async def create(file: UploadFile, mode: Literal["real", "demo"] = "real"):
    suffix = Path(file.filename or "").suffix.lower()
    if (
        suffix not in real.FORMATS
        or (mode == "demo" and suffix != ".wav")
        or not (file.content_type or "").startswith(
            ("audio/", "application/octet-stream", "video/mp4")
        )
    ):
        raise HTTPException(
            415, "Choose WAV, MP3, M4A or FLAC. Demo mode requires WAV."
        )
    if file.size and file.size > LIMIT:
        raise HTTPException(413, f"Choose audio under {LIMIT // 1024**2} MiB.")
    data = await file.read(LIMIT + 1)
    if len(data) > LIMIT:
        raise HTTPException(413, f"Limit: {LIMIT // 1024**2} MiB.")
    await cleanup()
    if (
        len(jobs) >= 100
        or sum(j.state not in ("ready", "failed") for j in jobs.values()) >= 2
    ):
        raise HTTPException(429, "Busy. Try again later.")
    key = uuid.uuid4().hex
    counts["submitted"] += 1
    jobs[key] = j = Job()
    j.task = asyncio.create_task(
        process(j, data, real.FORMATS[suffix] if mode == "real" else None)
    )
    return status(key, j)


@app.get("/api/jobs/{key}")
async def poll(key: str):
    return status(key, get(key, False))


@app.get("/api/jobs/{key}/result")
async def result(key: str):
    j = get(key)
    return {
        "version": 1,
        "source_duration_seconds": j.duration,
        "revision": j.revision,
        "analysis": {
            "target": "lead_vocal",
            **j.analysis,
            "warnings": j.warnings,
        },
        "notes": j.notes,
    }


class Edits(BaseModel):
    edit_count: int = Field(default=0, ge=0, le=10000000)
    revision: int
    notes: list[Note] = Field(max_length=10000)


@app.put("/api/jobs/{key}/edits")
async def save(key: str, body: Edits):
    j = get(key)
    if body.revision != j.revision:
        raise HTTPException(409, "Revision out of date.")
    last = 0
    ids = set()
    for n in body.notes:
        if (
            n.id in ids
            or n.start_seconds < last
            or n.end_seconds > j.duration + 1e-9
            or n.end_seconds - n.start_seconds < 0.002
        ):
            raise HTTPException(
                422,
                "Use unique notes in order, inside the clip without overlap (minimum 2 ms).",
            )
        ids.add(n.id)
        last = n.end_seconds
    j.edit_count = body.edit_count
    j.notes = body.notes
    j.revision += 1
    return status(key, j)


@app.post("/api/jobs/{key}/export/midi")
async def export(key: str):
    j = get(key)
    payload = midi_bytes(j.notes)
    if not j.exported:
        counts["first_exports"] += 1
        counts["edits_to_export"] += j.edit_count
        counts["exported_audio_ms"] += round(j.duration * 1000)
        counts["time_to_export_ms"] += round((time.monotonic() - j.created) * 1000)
        j.exported = True
    return Response(
        payload,
        media_type="audio/midi",
        headers={"Content-Disposition": "attachment; filename=melody.mid"},
    )


@app.delete("/api/jobs/{key}", status_code=204)
async def delete(key: str):
    j = jobs.pop(key, None)
    if j is not None:
        await discard(j)
        counts["deleted"] += 1


@app.get("/api/jobs/{key}/audio/{artifact}")
async def audio(key: str, artifact: str):
    j = get(key)
    if artifact not in real.ARTIFACTS or not j.directory:
        raise HTTPException(404, "Unknown audio artifact")
    path = Path(j.directory.name) / artifact
    if not path.is_file():
        raise HTTPException(410, "Audio no longer available. Reopen the recording.")
    return FileResponse(
        path,
        media_type="audio/wav",
        headers={"Cache-Control": "no-store"},
    )
