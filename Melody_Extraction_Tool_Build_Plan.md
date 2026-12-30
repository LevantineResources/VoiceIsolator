# Melody Extraction Tool — Build Plan for a Coding Model

## 1. Product definition

Build a local-first web application that accepts a music file, proposes the song's principal melodic line, and gives the user an editor for correcting it. The primary use case is learning a song by ear: isolate the likely lead vocal, listen to difficult passages at reduced speed, and export an editable melody as MIDI.

The tool must not claim perfect transcription. Its job is to get a user close enough that correction is quick and pleasant.

### First-release scope

- Input: MP3, WAV, M4A, and FLAC, up to 10 minutes.
- Primary target: lead vocal melody in ordinary commercial recordings.
- Output: separated vocal/lead stem, proposed monophonic note sequence, piano-roll editor, MIDI export, and a CSV/JSON export.
- Playback: original mix and isolated stem, loop selection, A/B mix–stem control, 0.5×–1.25× speed.
- Processing: on the user's machine or server-side only after the user expressly uploads a file. Do not retain audio by default.

### Explicit non-goals for version 1

- Perfectly recognizing a melodic instrument when there is no vocal.
- Full-score transcription or chord recognition.
- Identifying a melody that switches among several instruments.
- Real-time microphone processing.
- Mobile-native application.
- Publishing or distributing copyrighted recordings.

## 2. User journey

1. The user drops in a song.
2. The app validates its duration and normalizes it to a working WAV format.
3. The app separates likely vocals from accompaniment.
4. It estimates pitch and voiced/unvoiced regions on the vocal stem.
5. It converts the pitch curve into a small set of musical notes, then provides an editable confidence-aware piano roll.
6. The user listens, loops a passage, fixes wrong notes or timing, and exports MIDI.

Success is **not** “the MIDI sounds exactly like the record.” Success is: “on a clear vocal song, the user can obtain a recognizable melody and correct a verse or chorus comfortably.”

## 3. Recommended architecture

Use a Python backend and a browser client. Keep all audio/ML work behind a job interface so the UI is independent of the model selection.

| Layer | Recommendation | Responsibility |
|---|---|---|
| Client | React + TypeScript + Vite | Upload, job status, waveform/piano-roll editing, playback, export |
| API | FastAPI | Validate files, create jobs, serve artifacts, expose edits/export |
| Job runner | Local background worker / process pool | CPU/GPU-bound separation and transcription |
| Audio conversion | FFmpeg | Decode inputs and create 44.1 kHz WAV working files |
| Source separation | Pretrained music separator (Demucs-compatible implementation) | Produce `vocals.wav` and `other.wav` |
| Pitch tracking | Pretrained monophonic vocal pitch model | Per-frame F0, voicing confidence, timestamps |
| Note segmentation | Project-owned deterministic Python module | Pitch smoothing, note boundaries, quantization, confidence |
| Storage | Temporary job directory; SQLite metadata | Files/artifacts expire automatically; no long-term raw-audio storage |

Do not embed model-specific assumptions in React components. The API should emit a stable `MelodyResult` schema regardless of separator or pitch model.

## 4. Data contracts

### Job states

`queued → normalizing → separating → tracking_pitch → segmenting_notes → ready`

Terminal states: `failed`, `cancelled`, `expired`.

Every running state must expose a human-readable progress message. Progress can be estimated; never falsely report an exact percent if it is not known.

### `MelodyResult` JSON

```json
{
  "version": 1,
  "source_duration_seconds": 213.42,
  "analysis": {
    "target": "lead_vocal",
    "separation_model": "configured-model-name",
    "pitch_model": "configured-model-name",
    "warnings": ["Low vocal confidence in 01:44–01:52"]
  },
  "notes": [
    {
      "id": "note_0001",
      "start_seconds": 12.31,
      "end_seconds": 12.71,
      "midi": 64,
      "cents_offset": -9,
      "confidence": 0.88,
      "source": "model",
      "muted": false
    }
  ]
}
```

Rules:

- `id` is stable across an edit session.
- Notes are ordered and may not overlap in V1.
- `midi` is integer 0–127.
- `confidence` is 0–1 and reflects both vocal/voicing confidence and pitch stability.
- Preserve the raw pitch track separately; do not overwrite it when the user edits notes.

## 5. Processing pipeline

### Stage A — ingest and normalize

1. Check content type, filename extension, duration, channels, and size before processing.
2. Decode using FFmpeg into PCM WAV at the separator's required sample rate.
3. Capture original duration and loudness metadata.
4. Reject unsupported/corrupt files with a useful error message.

**Acceptance checks**

- A 30-second WAV and an MP3 generate valid normalized WAV files of nearly identical duration (within 50 ms).
- Corrupt bytes and an over-limit file fail without crashing a worker.
- User-visible errors say what can be fixed (for example, “file is longer than 10 minutes”).

### Stage B — source separation

1. Run the configured pretrained separator on the normalized audio.
2. Keep at least `vocals.wav` and `other.wav`; store optional stems only if the chosen model produces them at little extra cost.
3. Verify the vocal stem has a valid header and approximately the expected duration.
4. Calculate lightweight diagnostics: vocal RMS, fraction of voiced pitch frames later, and separator warnings.

**Acceptance checks**

- On a fixture with a clearly sung lead, `vocals.wav` is playable and lasts within 100 ms of the source.
- The app keeps functioning if separation returns a weak/near-silent vocal stem; it shows a warning instead of producing confident nonsense.
- A job cancellation is observed between stages and removes temporary process resources.

### Stage C — pitch tracking

1. Run a monophonic pitch tracker on `vocals.wav` at a fixed hop size.
2. Save time, frequency (Hz), voicing probability, and pitch confidence for every frame.
3. Mark frames unvoiced if confidence is below a configurable threshold. Make this threshold a backend setting, not a magic number scattered through code.
4. Convert only voiced frame pitches to cents or MIDI-float values for analysis; retain Hz for traceability.

**Acceptance checks**

- A generated 440 Hz sine fixture produces a median pitch within ±25 cents for at least 90% of voiced frames.
- An all-silence fixture produces no notes.
- A synthetic scale yields increasing pitch estimates and timestamps that align with audio within one analysis hop.

### Stage D — turn the pitch curve into notes

Implement this as a deterministic, tested module—not as opaque frontend behavior.

Suggested initial algorithm:

1. Discard unvoiced frames and split regions at sufficiently long gaps.
2. Median-filter the pitch curve to reduce octave blips.
3. Detect boundaries when pitch changes persist beyond a configurable cents threshold for a minimum duration, or when a voiced gap occurs.
4. For each region, use the median pitch, convert to nearest MIDI note, and record cents offset.
5. Merge neighboring regions with the same MIDI pitch when their gap is short and the intervening confidence is low.
6. Remove or merge extremely short segments using a configurable minimum duration. Preserve all decisions in diagnostic logs.
7. Do **not** force every note onto a song key in V1. Optional key-aware snapping can be an experimental toggle later.

Key implementation details:

- Treat vibrato as one sustained note, not a rapid sequence of notes.
- Retain slurs as adjacent notes only where a stable pitch change exists.
- Keep note timing in seconds. Quantization to beats requires reliable tempo/beat analysis and is out of scope initially.
- Put thresholds in one documented configuration object, with default values justified by tests.

**Acceptance checks**

- A synthetic 4-note scale becomes four notes with MIDI values matching the scale.
- A 1-second sustained tone with vibrato becomes one note, not many fragments.
- Short rests create separate notes when the gap exceeds the configured threshold.
- No returned note has `end_seconds <= start_seconds`, out-of-range MIDI, or overlaps another returned note.

### Stage E — quality/warning layer

Before sending the result, calculate:

- percent of frames confidently voiced;
- median pitch confidence;
- fraction of notes with unstable pitch;
- stretches with no detected melody;
- possible octave jumps.

Translate diagnostics into modest wording. Example: “The vocal is difficult to separate around 1:44. Check this section manually.” Do not label an output “accurate” based only on internal confidence.

## 6. UI requirements

### Main analysis screen

- Audio transport: play/pause, seek, 5-second jump, loop start/end.
- Playback source: mix, isolated vocal, and adjustable mix/vocal balance.
- Speed: 0.5×, 0.75×, 1×, 1.25× without changing pitch if browser support allows.
- Piano roll with a time axis aligned to transport position.
- Waveform (or a lower-cost amplitude envelope) aligned with notes.
- Playhead must stay synchronized while dragging or after speed changes.

### Essential edits

- Click a note to select it.
- Drag a note left/right to move it; drag its edges to resize it.
- Drag vertically or use keyboard arrows to change pitch by semitone; modifier key changes octave.
- Add, split, merge, and delete notes.
- Undo/redo at least 50 operations.
- A visible confidence treatment, but never a color-only distinction.
- “Reset selected note” and “Reset all model notes” actions.

### Export

- MIDI Type 1 or a simple valid MIDI file with a single melody track.
- Preserve note start/end timing in seconds using a documented default BPM only for the MIDI tick conversion. State the BPM in export metadata/UI.
- JSON export using `MelodyResult` plus user edits.
- Optional CSV: start, end, MIDI number, note name, cents offset, confidence, source.

**UI acceptance checks**

- Editing a note updates playback/export without rerunning ML.
- Undo restores the exact preceding note state.
- Exported MIDI imports into a standard DAW and has the expected number, pitches, and approximate durations of notes.
- Keyboard controls do not fire while a text input is focused.
- The interface remains usable at 1280 px width and announces progress/errors accessibly.

## 7. API outline

Implement an OpenAPI-documented REST API; naming may vary, behavior may not.

| Method | Route | Purpose |
|---|---|---|
| `POST` | `/api/jobs` | Multipart upload; returns job ID and initial state |
| `GET` | `/api/jobs/{id}` | State, progress, warnings, failure details |
| `GET` | `/api/jobs/{id}/result` | `MelodyResult` once ready |
| `GET` | `/api/jobs/{id}/audio/{artifact}` | Original preview or vocal stem with safe allowlist |
| `PUT` | `/api/jobs/{id}/edits` | Store validated edited note list/client revision |
| `POST` | `/api/jobs/{id}/export/midi` | Return MIDI based on current edits |
| `DELETE` | `/api/jobs/{id}` | Cancel/delete job and artifacts |

Security/robustness requirements:

- Generate server-side job IDs. Never derive paths from user filenames.
- Use an artifact allowlist; block directory traversal.
- Enforce file size/duration/concurrency limits before expensive work.
- Treat uploaded metadata as untrusted.
- Store artifacts outside the static application source directory.
- Delete temporary files after a documented expiration period; implement a cleanup command and test it.

## 8. Development phases and gates

### Phase 0 — repository foundation

Create a monorepo or clearly separated `backend/` and `frontend/` directories. Include pinned dependencies, `.env.example`, README setup instructions, formatting/linting, unit-test commands, and a single development command.

**Gate:** a clean checkout can run the API, client, unit tests, and lint commands following the README.

### Phase 1 — vertical slice with synthetic audio

Implement upload, jobs, a fake/deterministic pitch pipeline, result JSON, and a minimal piano roll. Use generated tones—not copyrighted songs—for automated fixtures.

**Gate:** upload a generated four-note WAV, see four editable notes, export MIDI, and pass automated tests.

### Phase 2 — real audio separation and pitch tracking

Replace the fake worker with configurable pretrained models. Preserve an injectable fake backend for fast tests.

**Gate:** a manually supplied clear-vocal test track yields a playable vocal artifact and non-empty note output; automated tests must not download models or require a GPU.

### Phase 3 — editor and playback quality

Build precise editing, loop playback, speed control, undo/redo, confidence labels, and exports. Fix synchronization before adding new analysis features.

**Gate:** complete the UI acceptance checks in section 6 manually in Chrome and Firefox, plus component tests for edit operations.

### Phase 4 — reliability and evaluation

Add cleanup, cancellation, error handling, CPU-only mode, model availability checks, logs/metrics without audio content, and a small opt-in evaluation corpus.

**Gate:** ten sequential jobs do not leak worker processes or disk artifacts; cancelled jobs terminate cleanly; expected failures are actionable.

### Phase 5 — optional musical improvements

Only after the editor is genuinely useful, explore optional key estimation, instrumental melody mode, beat-aware quantization, or alternate pitch/separation models. Each must be behind a feature flag and tested against the same evaluation set.

## 9. Testing strategy

### Automated fixtures

Create generated fixtures in code or retain tiny openly licensed test assets:

- silence;
- 440 Hz tone;
- four-note scale;
- sustained vibrato note;
- tone–rest–tone;
- noisy tone at several SNRs;
- malformed audio input.

Never include commercial audio in the repository.

### Test layers

- **Unit:** frequency/MIDI conversion, segmentation, validation, MIDI serialization, cleanup logic.
- **Integration:** upload → fake worker → result → edit → MIDI export.
- **Model smoke (optional/marked):** run only when models are installed locally; verify audio artifacts and schema, not exact note transcription.
- **UI:** note edit reducer, undo/redo, transport state, error states.
- **Manual listening:** a short documented checklist using user-provided or properly licensed recordings.

### Evaluation metrics

Do not optimize only on a single song. Track the following on a small licensed/created reference set:

- note onset tolerance precision/recall;
- pitch accuracy within 50 cents on matched notes;
- average user edits per 30 seconds of melody;
- time to produce a usable MIDI line;
- percent of jobs that fail or exceed target runtime.

The most product-relevant early metric is likely **edits per 30 seconds**, because this is an assistive transcription tool.

## 10. Definition of done for V1

V1 is done when a user can upload a clear vocal song, receive a warning-aware draft melody, correct it in the browser while hearing the isolated vocal, and export valid MIDI—without needing to understand the ML pipeline or manually manage files.

It is not done merely because a model produces notes on one favorable demo.

## 11. Instructions to give the coding model

Use the following as the implementation prompt, in addition to this document:

> Build this project in small, reviewable phases. Start by inspecting the repository and reporting the proposed file structure. Implement Phase 0 and Phase 1 first; do not integrate heavyweight ML models until the synthetic-audio vertical slice passes. Use TypeScript for the client and Python for the API/worker. Keep source separation and pitch tracking behind interfaces with a deterministic fake implementation for tests. Add tests as each feature is added and run lint/typecheck/test commands before each handoff. Do not use copyrighted audio fixtures or silently retain uploaded audio. Never present output as perfectly accurate; surface low-confidence regions. When a library or model API is uncertain, consult its official documentation before implementing it. At each phase, report: files changed, commands run, test results, known limitations, and whether the phase gate has passed.

## 12. First coding-model task (copy/paste)

> Implement Phase 0 and Phase 1 of `Melody_Extraction_Tool_Build_Plan.md`. Before changing files, inspect the repository and summarize the plan. Build a local React/TypeScript frontend and FastAPI backend with a deterministic synthetic-audio pipeline. The backend must accept a WAV upload, create a job, identify a generated monophonic four-note sequence through a testable pitch/segmentation interface, return the documented `MelodyResult` schema, accept validated note edits, and export a valid one-track MIDI file. Provide a minimal piano-roll editor with select, move, resize, pitch-change, delete, undo, and redo. Add generated test fixtures only; no copyrighted music and no heavyweight downloaded models. Include an end-to-end integration test covering upload → result → edit → MIDI export. Run and report all checks. Stop after the Phase 1 gate passes and list the exact next decision needed before Phase 2.
