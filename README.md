# VoiceIsolator

A local melody editor for recorded music. Hybrid Demucs estimates a vocal stem and torchcrepe tracks a single pitch at a time. Expect mistakes with harmonies, crowd noise, quiet singing and overlapping instruments. Check the draft by ear.

## Start

Tested on Linux x86-64 with Python 3.12, uv, Node.js 24, npm 11, GNU Make and FFmpeg. From the checkout root run

```sh
make setup
make models
make dev
```

Open http://127.0.0.1:5173. FastAPI docs are at http://127.0.0.1:8000/docs. Keep both servers local. Ctrl+C stops development.

- `make setup` installs the editor and lightweight API. Only FFmpeg is needed in addition for the default test suite. Skip `make models` for demo-only use.
- `make models` installs native PyTorch and TorchAudio on Apple Silicon or the CPU builds on Linux, plus torchcrepe. It downloads and verifies the SHA-256 of TorchAudio's pretrained HDEMUCS_HIGH_MUSDB_PLUS Hybrid Demucs checkpoint. torchcrepe includes both model sizes. Allow several GB of disk space for dependencies and caches. Set TORCH_HOME before setup and startup to reuse a cache outside the checkout. The default is .torch_cache.
- Copy .env.example to .env for optional settings. Restart after edits. CREPE_MODEL selects tiny (default, faster) or full. VOICE_THRESHOLD sets minimum periodicity from 0 to 1 (default 0.45). Increasing it rejects more uncertain frames. MAX_UPLOAD_MB defaults to 32 MiB.

## Apple Silicon

Use a native arm64 Terminal on a recent macOS release. Install prerequisites with `brew install uv node ffmpeg` and `uv python install 3.12`. Follow the setup above. If you already have the previous app, extract the update in a separate directory. You can reuse the old weights by exporting TORCH_HOME pointing to the previous .torch_cache before running the commands.

`VOICE_DEVICE=auto` selects Metal Performance Shaders (MPS) when PyTorch reports support. The two networks use the GPU while decoding, complex Fourier transforms, resampling and note editing stay on CPU. Each failed GPU stage can retry on CPU independently. A native worker crash triggers one fresh CPU attempt.

Run `make smoke` to print the actual devices used on a generated recording. Run `make smoke VOICE_DEVICE=mps` to require both networks on MPS without automatic stage retries. For CPU only, run `make dev VOICE_DEVICE=cpu`. You can persist the setting in .env. Restart after changing it.

The four-note demo always uses the lightweight CPU tracker. Open a recording to see each model's actual device above the editor and in exported JSON. The health endpoint reports the initially selected device. Hardware execution and speed depend on your Mac and PyTorch version. Development checks ran on Linux without Metal hardware.

## Try it

The browser starts with a generated four-tone WAV in lightweight demo mode. Expect C4, D4, E4 and G4. Open audio or drop a WAV, MP3, FLAC or M4A to use the real models. Choose 0.1 seconds to 10 minutes of audio under the configured size limit. CPU processing can take several minutes. Use Cancel analysis to stop the worker and discard the current upload.

### Listen and loop

- Press **Space** to play or pause in either view. Click outside text or number fields and dropdowns first.
- Click or drag the waveform to seek. The waveform always represents the mix. Use the seek slider or ±5s buttons for larger jumps. Playback follows the playhead at 0.5×, 0.75×, 1× or 1.25× with browser pitch preservation.
- Seek to the beginning of a passage and press **In**, then seek to its end and press **Out**. Enable **Loop** to repeat the shaded region. Seeking outside disables looping. **Clear** restores the whole range.
- For recordings, switch between **Mix**, **Vocals** and **Backing** or blend the mix and vocal with the slider. **Hear edits** overlays the current notes as a synthesized tone and lowers the recording level. Editing changes the preview immediately, leaving the recording intact.

### Correct and export

- Click a block to select. Drag the center to move or transpose, or either edge to resize. Notes cannot overlap. Use the zoom menu for short notes.
- Double-click a gap at the desired pitch, or use **Add** in a gap at the playhead. **Split** cuts at the playhead when both halves fit, otherwise at the midpoint. **Merge next** extends the first pitch through the next note, including any gap.
- Arrow keys move by 40 ms or one semitone. Shift with up/down changes octaves. Delete removes a note. Use Ctrl/Command Z and Shift Z for up to 100 undo and redo steps.
- **Reset selected** restores a model note if its original interval is free, or removes an added note. **Reset all** recovers the entire original draft. Both are undoable. Stripes and an exclamation mark flag low confidence. Confidence summarizes periodicity for recordings and tone purity for the demo.
- Both exports save the current revision without rerunning analysis. JSON includes analysis metadata and edited notes. MIDI contains one track at 120 BPM and 480 ticks per beat, preserving timing in seconds. Reloading or opening another clip discards local edits.

### Make a lead sheet

1. Choose **Lead sheet** to see the edited melody on a treble staff. Set the title, composer, quarter-note BPM and meter. To skip an intro, seek to the first downbeat and click **Start chart here**.
2. Choose eighths or sixteenths for rounding and sharps or flats for spelling. The chart assumes a steady tempo. Check the rhythm against the recording, especially for live performances. These settings leave playback and MIDI timing unchanged.
3. Click a note or rest, choose **At playhead**, or enter a bar and beat. Type a chord such as Dm7, G7(b9) or C/E and press Enter. Select an existing chord to update or remove it. Chords are entered by hand and stay at their written positions as the tempo changes.
4. Download a **PDF**, print, or save **ABC** notation for editing in an external ABC editor. Chords and chart settings stay available when switching views but are omitted from JSON and MIDI. Export before reloading or opening another recording.

## Implementation and privacy

POST /api/jobs accepts a multipart file. Real analysis is the default. Use ?mode=demo for deterministic 16-bit PCM WAV tests. Poll the job and fetch /result once ready. Under /api/jobs/{id}/audio/ the only allowed files are mix.wav, vocals.wav and other.wav (mix minus vocals). The server supports byte ranges for seeking.

FFmpeg normalizes to 44.1 kHz stereo. The model worker separates six-second blocks with up to a second of context per side. It downmixes the vocal estimate to 16 kHz and tracks 55–1100 Hz every 20 ms. The temporary pitch.npy stores Hz, periodicity and RMS per frame. Frame time is index times hop_seconds. Periodicity and an RMS floor of 0.001 gate voicing. A five-frame median smooths jitter and four stable frames are required for a note. Raw frames stay independent of edits. The demo uses a 40 ms FFT tracker and two-frame minimum.

### Reliability and cleanup

The local API accepts two active jobs and retains up to 100 jobs per process. Workers use up to two PyTorch CPU threads alongside optional Metal acceleration. There is no GPU requirement. A missing model leaves the synthetic demo available.

- Run `make check-models` or query `GET /api/health` to check FFmpeg, Python dependencies, settings and SHA-256 hashes of the selected checkpoints. Checks and analysis work offline. Run `make models` to install the weights, then `make smoke` to exercise both models on generated audio. For checksum failures, replace the affected cache with a clean official download or reinstall the pinned torchcrepe package.
- `JOB_TIMEOUT_SECONDS` defaults to 1800. Analysis exceeding this deadline fails with a retry suggestion. FFmpeg has its own 60-second deadline. Use shorter clips on slow CPUs.
- `JOB_TTL_SECONDS` defaults to 3600 from submission. Keep it longer than the analysis timeout so there is time to edit. After expiry the API rejects access and releases files on the next sweep, within 60 seconds. Export before expiry.
- Input copies are removed after decoding. Stems and pitch data stay under a private per-user directory in the system temporary area. Deleting a job stops its worker, waits for exit and removes its files. Repeated DELETE requests are safe. Normal shutdown discards all jobs.
- The API checks for abandoned workspaces on startup and during periodic sweeps. Run `make cleanup` with the same user, temporary directory and expiry settings to remove expired workspaces after a crash. Active workspaces hold an exclusive lock and are skipped. Closing a tab alone does not guarantee immediate deletion.
- Keep private recordings outside the checkout. The application logs analysis mode, outcome, runtime and diagnostic categories. No filenames, audio samples, lyrics, pitches or notes are included in the analysis logs or metrics. HTTP access logs can include random job IDs.

### Evaluation

Run `make evaluate` to generate a deterministic reference set in memory. It covers silence, A4, a four-note scale, vibrato, a rest, noise at 20/10/0 dB SNR and malformed input. The report measures one-to-one onset matches within 50 ms, precision, recall, pitch within 50 cents for matched onsets, draft MIDI creation time, failures and jobs slower than real time. Malformed input must be rejected and is excluded from rates. This measures the lightweight tracker on known pitches. Assess vocal separation separately.

`GET /api/metrics` returns aggregate counters for the current server process. Failed and timed-out percentages use completed analyses, excluding cancellations. First MIDI exports count once per job. Edits per 30 seconds use client-reported changes (including undo and redo) divided by exported clip duration. Time to first export includes analysis, correction and idle time. These proxies cannot tell whether a musician considers the result usable. Demo and real jobs share totals. No metrics are sent externally.

For a listening check, choose short recordings you have permission to use. Include a clear solo, a noisy passage and a passage with little singing. Compare vocals with the mix at normal and reduced speed. Check octave jumps, rests and confidence flags, then time corrections until the MIDI sounds usable. Compare edit counts for equal-length passages. Switch back to the demo when finished to release the previous job.

## Development

| Command | Checks |
|---|---|
| `make test` | pytest API and DSP tests, Vitest editor and component tests. Generated data, no weights or GPU |
| `make smoke` | Opt-in installed model and WAV artifact checks |
| `make evaluate` | Synthetic reference report |
| `make lint` | Ruff lint and format, TypeScript strict checking and Prettier |
| `make format` | Format Python and frontend sources |
| `make build` | Type check and bundle to frontend/dist |

To smoke-test installed models, open a private clear-vocal recording, confirm a nonempty draft, play all three sources and compare durations within 100 ms. Export MIDI and switch back to the demo to delete the job. Never commit the recording or derived stems.
