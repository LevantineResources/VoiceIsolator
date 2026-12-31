"""Opt-in deterministic reference corpus. Generates PCM in memory only."""

import io
import json
import time
import wave

import numpy as np

from .pipeline import analyze, decode, midi_bytes

RATE = 16000
TOLERANCE = 0.05


def encode(samples):
    out = io.BytesIO()
    with wave.open(out, "wb") as wav:
        wav.setparams((1, 2, RATE, 0, "NONE", ""))
        wav.writeframes((np.clip(samples, -1, 1) * 32767).astype("<i2").tobytes())
    return out.getvalue()


def corpus():
    t = np.arange(RATE) / RATE

    def tone(key):
        return 0.2 * np.sin(2 * np.pi * 440 * 2 ** ((key - 69) / 12) * t)

    a = tone(69)
    yield "silence", encode(np.zeros_like(a)), []
    yield "440Hz", encode(a), [(0, 69)]
    keys = [60, 62, 64, 65]
    yield (
        "scale",
        encode(np.concatenate([tone(k) for k in keys])),
        list(enumerate(keys)),
    )
    yield (
        "vibrato",
        encode(0.2 * np.sin(2 * np.pi * 440 * t + np.sin(2 * np.pi * 5 * t))),
        [(0, 69)],
    )
    yield "rest", encode(np.concatenate([a, np.zeros(3200), a])), [(0, 69), (1.2, 69)]
    noise = np.random.default_rng(42).standard_normal(len(t))
    for snr in (20, 10, 0):
        noisy = a + noise * np.std(a) / np.std(noise) * 10 ** (-snr / 20)
        yield f"noise_{snr}dB", encode(noisy), [(0, 69)]
    yield "malformed", b"invalid", None


def score(notes, reference):
    # One-to-one onset matching, independent of pitch.
    remaining = list(notes)
    matched = correct = 0
    for onset, key in reference:
        if not remaining:
            break
        n = min(remaining, key=lambda n: abs(n.start_seconds - onset))
        if abs(n.start_seconds - onset) > TOLERANCE:
            continue
        remaining.remove(n)
        matched += 1
        correct += int(abs((n.midi - key) * 100 + n.cents_offset) <= 50)
    return matched, correct


def evaluate():
    report = {}
    hits = correct = expected = found = failed = slow = 0
    for name, data, reference in corpus():
        start = time.monotonic()
        try:
            samples, rate = decode(data)
        except ValueError:
            if reference is not None:
                raise
            report[name] = {"rejected": True}
            continue
        if reference is None:
            raise AssertionError("Malformed recording accepted")
        expected += len(reference)
        try:
            _, notes = analyze(samples, rate)
            midi_bytes(notes)
        except (ValueError, RuntimeError, OSError):
            failed += 1
            report[name] = {"failed": True}
            continue
        elapsed = time.monotonic() - start
        slow += int(elapsed > len(samples) / rate)
        count, pitches = score(notes, reference)
        hits += count
        correct += pitches
        found += len(notes)
        report[name] = dict(
            notes=len(notes),
            matched=count,
            within_50_cents=pitches,
            seconds_to_draft_midi=round(elapsed, 4),
        )
    valid = len(report) - 1
    return dict(
        cases=report,
        onset_precision=hits / found if found else 0,
        onset_recall=hits / expected,
        pitch_accuracy=correct / hits if hits else None,
        failed_percent=failed / valid * 100,
        slower_than_realtime_percent=slow / valid * 100,
    )


if __name__ == "__main__":
    result = evaluate()
    print(json.dumps(result, indent=2))
    if result["failed_percent"]:
        raise SystemExit(1)
