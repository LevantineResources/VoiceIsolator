"""Optional inference worker. Only invoked by real-audio jobs or explicit setup."""

import json
import os
import sys
from pathlib import Path

import numpy as np
import soundfile as sf
import torch
import torchaudio
import torchcrepe

from .availability import CHECKSUM, checkpoint
from .device import resolve, run_stage

RATE = 44100
HOP = 320


class HybridDemucs(torchaudio.models.HDemucs):
    """TorchAudio 2.6 HDemucs with complex FFT operations kept on the CPU."""

    def _spec(self, x):
        return super()._spec(x.cpu())

    def _magnitude(self, z):
        return super()._magnitude(z).to(next(self.parameters()).device)

    def _mask(self, m):
        return super()._mask(m.cpu())

    def _ispec(self, z, length=None):
        return super()._ispec(z, length).to(next(self.parameters()).device)


def separator(device="cpu"):
    model = HybridDemucs(
        sources=["drums", "bass", "other", "vocals"], nfft=4096, depth=6
    )
    model.load_state_dict(
        torch.load(checkpoint(), map_location="cpu", weights_only=True)
    )
    return model.eval().to(device)


@torch.inference_mode()
def separate(mix, device):
    model = separator(device)
    # Keep one second of context on either side of each six-second block.
    ref = mix.mean(0)
    mean, std = ref.mean(), ref.std(unbiased=False).clamp_min(1e-6)
    normalized = (mix - mean) / std
    vocal = torch.empty_like(mix)
    blocks = range(0, mix.shape[1], 6 * RATE)
    for index, start in enumerate(blocks, 1):
        print(f"block {index} of {len(blocks)} · {device.upper()}", flush=True)
        end = min(start + 6 * RATE, mix.shape[1])
        left = max(0, start - RATE)
        chunk = normalized[:, left : end + RATE]
        if chunk.shape[1] < RATE:
            chunk = torch.nn.functional.pad(chunk, (0, RATE - chunk.shape[1]))
        pred = model(chunk[None].to(device))[0, model.sources.index("vocals")].cpu()
        if not torch.isfinite(pred).all():
            raise RuntimeError("Invalid separator output")
        vocal[:, start:end] = pred[:, start - left : end - left] * std + mean
    return vocal


@torch.inference_mode()
def track(vocal, size, device):
    # Reload even after a failed device transfer to avoid stale cached parameters.
    torchcrepe.load.model("cpu", size)
    mono = torchaudio.functional.resample(vocal.mean(0), RATE, 16000)
    hz, periodicity = torchcrepe.predict(
        mono[None],
        16000,
        HOP,
        55,
        1100,
        model=size,
        decoder=torchcrepe.decode.argmax,
        return_periodicity=True,
        batch_size=256,
        device=device,
    )
    # Suppress spurious high periodicity on digital silence.
    windows = torch.nn.functional.pad(mono, (512, 512)).unfold(0, 1024, HOP)
    rms = windows.square().mean(1).sqrt()
    count = vocal.shape[1] * 16000 // (RATE * HOP)
    frames = np.column_stack(
        (hz[0, :count].numpy(), periodicity[0, :count].numpy(), rms[:count].numpy())
    )

    if not np.isfinite(frames).all():
        raise RuntimeError("Invalid pitch output")
    return frames


def main(folder):
    mix, rate = sf.read(folder / "mix.wav", dtype="float32", always_2d=True)
    if rate != RATE or mix.shape[1] != 2:
        raise ValueError("Expected stereo 44.1 kHz")
    mix = torch.from_numpy(mix.T.copy())
    device = resolve()
    vocals, demucs = run_stage(lambda d: separate(mix, d), device)
    for name, audio in (("vocals", vocals), ("other", mix - vocals)):
        path = folder / f"{name}.wav"
        sf.write(path, audio.T.numpy(), RATE, subtype="PCM_16")
        if sf.info(path).frames != mix.shape[1]:
            raise ValueError("Stem duration mismatch")
    print("tracking_pitch", flush=True)
    frames, crepe = run_stage(
        lambda d: track(vocals, os.getenv("CREPE_MODEL", "tiny"), d), device
    )
    np.save(folder / "pitch.npy", frames)
    print(
        json.dumps(
            {
                "vocal_rms": vocals.square().mean().sqrt().item(),
                "demucs_device": demucs,
                "pitch_device": crepe,
            }
        ),
        flush=True,
    )


if __name__ == "__main__":
    torch.set_num_threads(min(2, os.cpu_count() or 1))
    np.random.seed(0)  # torchcrepe dithers pitch bins via scipy.stats.
    if len(sys.argv) == 1:
        path = checkpoint()
        path.parent.mkdir(parents=True, exist_ok=True)
        torchaudio.utils.download_asset(
            "models/hdemucs_high_trained.pt", path=path, hash=CHECKSUM
        )
        separator()
        torchcrepe.load.model("cpu", os.getenv("CREPE_MODEL", "tiny"))
    else:
        main(Path(sys.argv[1]))
