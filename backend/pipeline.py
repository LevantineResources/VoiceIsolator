"""Deterministic single-tone baseline. No learned models."""

import io
import wave
from itertools import groupby
from typing import Literal

import mido
import numpy as np
from pydantic import BaseModel, ConfigDict, Field

FRAME = 0.04
MIN_FRAMES = 2


class Note(BaseModel):
    model_config = ConfigDict(allow_inf_nan=False, strict=True, extra="forbid")
    id: str = Field(min_length=1, max_length=64)
    start_seconds: float = Field(ge=0)
    end_seconds: float = Field(gt=0)
    midi: int = Field(ge=0, le=127)
    cents_offset: float = 0
    confidence: float = Field(ge=0, le=1)
    source: Literal["model", "user"] = "model"
    muted: bool = False


def decode(data):
    try:
        with wave.open(io.BytesIO(data)) as w:
            rate = w.getframerate()
            count = w.getnframes()
            channels = w.getnchannels()
            if not (
                8000 <= rate <= 96000
                and channels in (1, 2)
                and w.getsampwidth() == 2
                and 0 < count <= 600 * rate
            ):
                raise ValueError
            raw = w.readframes(count)
            if len(raw) != count * channels * 2:
                raise ValueError
            return np.frombuffer(raw, "<i2").reshape(-1, channels).mean(
                axis=1
            ) / 32768, rate
    except (wave.Error, EOFError, ValueError, RuntimeError):
        raise ValueError(
            "Use a valid 16-bit PCM WAV, mono or stereo, 8–96 kHz, up to 10 minutes."
        ) from None


def passthrough(samples, rate):
    return samples


def track(samples, rate):
    size = round(rate * FRAME)
    window = np.hanning(size)
    for start in range(0, len(samples) - size + 1, size):
        x = samples[start : start + size]
        spectrum = abs(np.fft.rfft(x * window, size * 8))
        peak = int(spectrum.argmax())
        hz = peak * rate / (size * 8)
        if hz < 55 or hz > 2000 or spectrum[peak] < size * 0.002:
            yield None, 0
            continue
        # Parabolic interpolation around the dominant frequency bin.
        a, b, c = spectrum[peak - 1 : peak + 2]
        hz += (a - c) / (2 * (a - 2 * b + c) or 1) * rate / (size * 8)
        purity = min(1.0, 12 * b * b / max(1e-10, np.sum(spectrum**2)))
        yield 69 + 12 * np.log2(hz / 440), float(purity)


def segment(frames, step, min_frames=MIN_FRAMES):
    notes = []
    for key, group in groupby(
        enumerate(frames),
        lambda item: None if item[1][0] is None else round(item[1][0]),
    ):
        run = list(group)
        if key is None or len(run) < min_frames:
            continue
        pitch, confidence = np.median([pair for _, pair in run], axis=0)
        notes.append(
            Note(
                id=f"note_{len(notes) + 1:04}",
                start_seconds=run[0][0] * step,
                end_seconds=(run[-1][0] + 1) * step,
                midi=key,
                cents_offset=round(float(pitch - key) * 100, 2),
                confidence=round(float(confidence), 3),
            )
        )
    return notes


def analyze(samples, rate, separator=passthrough, tracker=track):
    frames = list(tracker(separator(samples, rate), rate))
    return frames, segment(frames, round(rate * FRAME) / rate)


def midi_bytes(notes):
    song = mido.MidiFile(type=0, ticks_per_beat=480)
    track = song.add_track()
    track.append(mido.MetaMessage("set_tempo", tempo=500000))
    last = 0
    for n in notes:
        if n.muted:
            continue
        start, end = round(n.start_seconds * 960), round(n.end_seconds * 960)
        track.append(
            mido.Message("note_on", note=n.midi, velocity=90, time=start - last)
        )
        track.append(mido.Message("note_off", note=n.midi, time=end - start))
        last = end
    out = io.BytesIO()
    song.save(file=out)
    return out.getvalue()
