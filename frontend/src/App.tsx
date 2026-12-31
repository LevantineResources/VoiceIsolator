import { useState, useEffect, useRef } from "react";
import { LeadSheet } from "./LeadSheet";
import { Transport, type TransportHandle } from "./Transport";
import { Wave } from "./Wave";
import {
  insert,
  split,
  merge,
  resetNote,
  adjust,
  change,
  type History,
  type Note,
} from "./editor";
import { demo } from "./demo";
import "./style.css";

const pitch = (m: number) =>
  "C C♯ D D♯ E F F♯ G G♯ A A♯ B".split(" ")[m % 12] + (Math.floor(m / 12) - 1);
const empty: History = { past: [], now: [], future: [] };
async function request(path: string, options?: RequestInit) {
  const res = await fetch("/api/jobs" + path, options);
  if (!res.ok) {
    const detail = (await res.json()).detail;
    throw Error(
      typeof detail === "string" ? detail : "Check your notes and try again.",
    );
  }
  return res;
}

export function App() {
  const [history, setHistory] = useState(empty),
    [selected, select] = useState(""),
    [file, setFile] = useState(""),
    [url, setUrl] = useState("");
  const [sheet, viewSheet] = useState(false);
  const transport = useRef<TransportHandle>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const original = useRef<Note[]>([]);
  const [zoom, setZoom] = useState(195);
  const [devices, setDevices] = useState("");
  const [real, setReal] = useState(false);
  const [pending, setPending] = useState("");
  const canceled = useRef<Promise<boolean> | null>(null);
  const edits = useRef(0);

  const [busy, setBusy] = useState(false),
    [message, status] = useState(""),
    [duration, lengthOf] = useState(4);
  const [preview, show] = useState<Note[] | null>(null),
    [top, setTop] = useState(69),
    [rows, setRows] = useState(13);
  const job = useRef(""),
    revision = useRef(0);
  const notes = preview ?? history.now,
    active = notes.find((n) => n.id === selected);
  const drag = useRef<{
    id: string;
    x: number;
    y: number;
    edge: string;
  } | null>(null);
  useEffect(() => {
    load(demo(), true);
  }, []);
  useEffect(
    () => () => {
      if (url.startsWith("blob:")) URL.revokeObjectURL(url);
    },
    [url],
  );
  // Keep the selected pitch visible below the sticky ruler when the range grows.
  useEffect(() => {
    const box = scroll.current;
    if (!box || !active || drag.current) return;
    const y = (top - active.midi) * 28;
    const height = box.clientHeight - 76;
    if (y < box.scrollTop || y + 28 > box.scrollTop + height)
      box.scrollTop = Math.max(0, y - (height - 28) / 2);
  }, [url, top, selected, active?.midi, preview]);

  async function load(input: File, isDemo = false) {
    if (busy) return;
    setBusy(true);
    canceled.current = null;
    status("Uploading audio…");
    let path = "";
    try {
      if (!isDemo) {
        status("Checking models…");
        const res = await fetch("/api/health");
        if (!res.ok)
          throw Error("Cannot check models. Confirm the local API is running.");
        const health = await res.json();
        if (!health.models_ready) throw Error(health.message);
        status("Uploading audio…");
      }
      const body = new FormData();
      body.append("file", input);
      let j = await (
        await request(isDemo ? "?mode=demo" : "?mode=real", {
          method: "POST",
          body,
        })
      ).json();
      path = "/" + j.id;
      setPending(path);
      while (j.state !== "ready") {
        if (j.state === "failed") throw Error(j.message);
        status(j.message);
        await new Promise((resolve) => setTimeout(resolve, isDemo ? 200 : 800));
        if (canceled.current) throw Error("Cancelled");
        j = await (await request(path)).json();
      }
      const data = await (await request(path + "/result")).json();
      if (canceled.current) throw Error("Cancelled");
      const list: Note[] = data.notes;
      if (job.current)
        fetch("/api/jobs" + job.current, { method: "DELETE" }).catch(() => {});
      job.current = path;
      revision.current = data.revision;
      setFile(input.name);
      original.current = list;
      edits.current = 0;
      setReal(!isDemo);
      const { demucs_device, pitch_device } = data.analysis;
      setDevices(
        demucs_device && pitch_device
          ? "Demucs " +
              demucs_device.toUpperCase() +
              " · torchcrepe " +
              pitch_device.toUpperCase()
          : "",
      );

      setUrl(
        isDemo ? URL.createObjectURL(input) : "/api/jobs" + path + "/audio/",
      );
      scroll.current?.scrollTo(0, 0);
      scroll.current?.style.setProperty("--cursor", "0%");
      lengthOf(data.source_duration_seconds);
      setHistory({ ...empty, now: list });
      select(list[0]?.id ?? "");
      const keys = list.length ? list.map((n) => n.midi) : [63];
      const high = Math.min(127, Math.max(...keys) + 3);
      setTop(high);
      setRows(Math.max(13, high - Math.min(...keys) + 4));
      status(data.analysis.warnings.join(" "));
    } catch (e) {
      if (canceled.current) {
        const stopped = await canceled.current;
        status(
          stopped
            ? "Analysis cancelled"
            : "Could not confirm cancellation. Check the local API and retry.",
        );
      } else {
        status(
          e instanceof TypeError
            ? "Cannot reach the local API. Check the server and try again."
            : String(e),
        );
        if (path) await request(path, { method: "DELETE" }).catch(() => {});
      }
    } finally {
      setPending("");
      setBusy(false);
    }
  }
  function edit(action: Note[] | "undo" | "redo") {
    if (busy || action === history.now) return;
    const updated = change(history, action);
    if (updated !== history) edits.current++;
    setHistory(updated);
    const pitches = updated.now.map((n) => n.midi);
    if (pitches.length) {
      const high = Math.max(top, ...pitches);
      setTop(high);
      setRows(high - Math.min(top - rows + 1, ...pitches) + 1);
    }
  }
  function add(t: number, midi: number) {
    const next = insert(notes, t, midi, duration);
    if (next === notes) {
      status("Choose a gap of at least 20 ms to add a note.");
      return;
    }
    edit(next);
    select(next.find((n) => !notes.includes(n))!.id);
    status("Note added");
  }
  async function download(json = false) {
    setBusy(true);
    status("Saving edits…");
    try {
      const saved = await request(job.current + "/edits", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          revision: revision.current,
          notes,
          edit_count: edits.current,
        }),
      });
      revision.current = (await saved.json()).revision;
      const res = json
        ? await request(job.current + "/result")
        : await request(job.current + "/export/midi", {
            method: "POST",
          });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(await res.blob());
      a.download = json ? "melody.json" : "melody.mid";
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
      status(json ? "JSON exported" : "MIDI exported");
    } catch (e) {
      status(String(e));
    } finally {
      setBusy(false);
    }
  }
  function move(dx: number, dy: number, edge = "move") {
    if (!active) return;
    const next = adjust(notes, selected, duration, dx, dy, edge);
    edit(next);
  }
  function remove() {
    if (active) edit(notes.filter((n) => n !== active));
  }
  useEffect(() => {
    function key(e: KeyboardEvent) {
      if (
        busy ||
        drag.current ||
        (e.target instanceof Element &&
          e.target.closest(
            "input:not([type=range]),textarea,select,audio,[contenteditable=true]",
          ))
      )
        return;
      if (e.code === "Space" || e.key === " ") {
        if (e.altKey || e.ctrlKey || e.metaKey) return;
        e.preventDefault();
        if (!e.repeat) transport.current?.toggle();
        return;
      }
      if (sheet || e.target instanceof HTMLInputElement) return;
      const k = e.key;
      if ((e.metaKey || e.ctrlKey) && k.toLowerCase() === "z")
        edit(e.shiftKey ? "redo" : "undo");
      else if (!active) return;
      else if (k === "Delete" || k === "Backspace") remove();
      else if (k === "ArrowUp" || k === "ArrowDown")
        move(0, (k === "ArrowUp" ? 1 : -1) * (e.shiftKey ? 12 : 1));
      else if (k === "ArrowLeft" || k === "ArrowRight")
        move(k === "ArrowLeft" ? -0.04 : 0.04, 0);
      else return;
      e.preventDefault();
    }
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  });
  return (
    <>
      <header>
        <strong>
          <i>∿</i> VoiceIsolator
        </strong>
        <span>●　Local session</span>
      </header>
      <main
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          e.preventDefault();
          if (e.dataTransfer.files[0]) load(e.dataTransfer.files[0]);
        }}
      >
        <section>
          <div>
            <small>MELODY EDITOR</small>
            <h1>{file || "Open audio"}</h1>
          </div>
          <nav>
            <button disabled={busy} onClick={() => load(demo(), true)}>
              Try demo
            </button>
            <button
              disabled={busy}
              onClick={() => document.getElementById("wav")?.click()}
            >
              ↑　Open audio
            </button>
            <input
              id="wav"
              hidden
              type="file"
              accept=".wav,.mp3,.flac,.m4a"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) load(f);
                e.target.value = "";
              }}
            />
            <button disabled={busy || !file} onClick={() => download(true)}>
              ↓ JSON
            </button>
            <button
              className="primary"
              disabled={!file || busy}
              onClick={() => download()}
            >
              ↓　Export MIDI
            </button>
          </nav>
        </section>
        <section aria-live="polite">
          <p role="status">{message}</p>
          {!busy && devices && <small>{devices}</small>}
          {pending && (
            <button
              onClick={() => {
                if (canceled.current) return;
                status("Stopping…");
                canceled.current = request(pending, { method: "DELETE" }).then(
                  () => true,
                  () => false,
                );
              }}
            >
              Cancel analysis
            </button>
          )}
        </section>
        <article>
          <Transport
            key={url}
            ref={transport}
            url={url}
            duration={duration}
            real={real}
            status={status}
            scroll={scroll}
            notes={notes}
            dragging={!!preview}
          />
          <section className="bar views">
            <nav>
              <button aria-pressed={!sheet} onClick={() => viewSheet(false)}>
                Piano roll
              </button>
              <button
                aria-pressed={sheet}
                disabled={!file}
                onClick={() => viewSheet(true)}
              >
                Lead sheet
              </button>
              <span>{notes.length} notes</span>
            </nav>
            <span>Space · Play / pause</span>
          </section>
          <LeadSheet
            key={url + "sheet"}
            file={file}
            notes={history.now}
            transport={transport}
            duration={duration}
            visible={sheet}
          />
          <div hidden={sheet} className="editor">
            <section className="bar">
              <nav>
                <button
                  title="Insert at playhead in a gap"
                  disabled={busy || !file}
                  onClick={() =>
                    add(transport.current?.time() ?? 0, active?.midi ?? 60)
                  }
                >
                  + Add
                </button>
                <button
                  title="Split at playhead or midpoint"
                  disabled={
                    busy ||
                    !active ||
                    active.end_seconds - active.start_seconds < 0.04
                  }
                  onClick={() =>
                    active &&
                    edit(split(notes, active, transport.current?.time() ?? 0))
                  }
                >
                  Split
                </button>
                <button
                  disabled={busy || !active || active === notes.at(-1)}
                  onClick={() => active && edit(merge(notes, active))}
                >
                  Merge next
                </button>
                <button
                  disabled={!history.past.length || busy}
                  onClick={() => edit("undo")}
                >
                  ↶ Undo
                </button>
                <button
                  disabled={!history.future.length || busy}
                  onClick={() => edit("redo")}
                >
                  ↷ Redo
                </button>
                <button disabled={!active || busy} onClick={remove}>
                  Delete
                </button>
              </nav>
            </section>
            <div className="scroll" ref={scroll}>
              <div style={{ minWidth: Math.max(660, duration * zoom) }}>
                <div
                  className="ruler"
                  onPointerDown={(e) => {
                    e.currentTarget.setPointerCapture(e.pointerId);
                    transport.current?.seek(
                      (duration *
                        (e.clientX -
                          e.currentTarget.getBoundingClientRect().left)) /
                        e.currentTarget.clientWidth,
                    );
                  }}
                  onPointerMove={(e) => {
                    if (e.currentTarget.hasPointerCapture(e.pointerId))
                      transport.current?.seek(
                        (duration *
                          (e.clientX -
                            e.currentTarget.getBoundingClientRect().left)) /
                          e.currentTarget.clientWidth,
                      );
                  }}
                >
                  <Wave
                    src={real ? url + "mix.wav" : url}
                    duration={duration}
                  />
                  <div className="region" />
                  <div className="head" />
                  {Array.from({ length: Math.ceil(duration) }, (_, i) => (
                    <span key={i} style={{ left: (i / duration) * 100 + "%" }}>
                      {Math.floor(i / 60)}:{String(i % 60).padStart(2, "0")}
                    </span>
                  ))}
                </div>
                <div
                  className="roll"
                  onDoubleClick={(e) => {
                    if (
                      busy ||
                      !file ||
                      (e.target as HTMLElement).closest("button,label")
                    )
                      return;
                    const rect = e.currentTarget.getBoundingClientRect();
                    add(
                      (duration * (e.clientX - rect.left)) / rect.width,
                      top - Math.floor((e.clientY - rect.top) / 28),
                    );
                  }}
                  style={{ backgroundSize: 25 / duration + "% 100%" }}
                  onPointerMove={(e) => {
                    const d = drag.current;
                    if (d)
                      show(
                        adjust(
                          history.now,
                          d.id,
                          duration,
                          ((e.clientX - d.x) * duration) /
                            e.currentTarget.clientWidth,
                          Math.round((d.y - e.clientY) / 28),
                          d.edge,
                        ),
                      );
                  }}
                  onPointerCancel={() => {
                    drag.current = null;
                    show(null);
                  }}
                  onPointerUp={() => {
                    drag.current = null;
                    if (preview) edit(preview);
                    show(null);
                  }}
                >
                  {Array.from({ length: rows }, (_, i) => (
                    <div
                      className={
                        "row " + (pitch(top - i).includes("♯") ? "black" : "")
                      }
                      key={i}
                    >
                      <label>{pitch(top - i)}</label>
                    </div>
                  ))}
                  {notes.map((n) => (
                    <button
                      key={n.id}
                      aria-pressed={selected === n.id}
                      className={"note " + (n.confidence < 0.75 ? "weak" : "")}
                      title={
                        pitch(n.midi) +
                        " · " +
                        (n.confidence * 100).toFixed(0) +
                        "% confidence"
                      }
                      disabled={busy}
                      style={{
                        left: (n.start_seconds / duration) * 100 + "%",
                        width:
                          ((n.end_seconds - n.start_seconds) / duration) * 100 +
                          "%",
                        top: (top - n.midi) * 28 + 1,
                      }}
                      onClick={() => select(n.id)}
                      onPointerDown={(e) => {
                        if (e.button !== 0) return;
                        select(n.id);
                        e.currentTarget.setPointerCapture(e.pointerId);
                        drag.current = {
                          id: n.id,
                          x: e.clientX,
                          y: e.clientY,
                          edge:
                            (e.target as HTMLElement).dataset.edge ?? "move",
                        };
                      }}
                    >
                      <em data-edge="left" />
                      {pitch(n.midi)} {n.confidence < 0.75 ? "!" : ""}
                      <em data-edge="right" />
                    </button>
                  ))}
                  <div className="region" />
                  <div className="head" />
                </div>
              </div>
            </div>
            <section className="bar">
              <nav>
                {active ? (
                  <>
                    <button disabled={busy} onClick={() => move(0, -1)}>
                      −
                    </button>
                    <b>{pitch(active.midi)}</b>
                    <button disabled={busy} onClick={() => move(0, 1)}>
                      +
                    </button>
                    <span>
                      {active.start_seconds.toFixed(2)}–
                      {active.end_seconds.toFixed(2)} s　·　
                      {Math.round(active.confidence * 100)}% confidence
                    </span>
                  </>
                ) : (
                  "Select a note"
                )}
              </nav>
              <nav>
                <button
                  disabled={!active || busy}
                  onClick={() => {
                    if (!active) return;
                    const next = resetNote(notes, active, original.current);
                    if (next === notes)
                      status(
                        "Another note occupies the original interval. Move it or reset all.",
                      );
                    else edit(next);
                  }}
                >
                  Reset selected
                </button>
                <button
                  disabled={!file || busy || notes === original.current}
                  onClick={() => {
                    edit(original.current);
                    select(original.current[0]?.id ?? "");
                  }}
                >
                  Reset all
                </button>
                <select
                  aria-label="Timeline zoom"
                  value={zoom}
                  onChange={(e) => {
                    setZoom(+e.target.value);
                    requestAnimationFrame(() =>
                      transport.current?.seek(transport.current.time()),
                    );
                  }}
                >
                  <option value={98}>50%</option>
                  <option value={195}>100%</option>
                  <option value={390}>200%</option>
                  <option value={780}>400%</option>
                </select>
              </nav>
            </section>
          </div>
        </article>

        <p hidden={sheet}>
          Double-click a gap to add · Drag notes or edges to adjust · ↑ ↓
          transpose · Shift for octaves · Ctrl/⌘ Z to undo.
        </p>
        {sheet && (
          <p>
            Set the tempo and meter first. Chords stay at their written
            positions. Export before opening another song or reloading.
          </p>
        )}
        <footer>
          {real
            ? "Hybrid Demucs · torchcrepe · Check the draft by ear"
            : "Synthetic demo · Open MP3, WAV, FLAC or M4A for vocal separation"}{" "}
          · Edits saved on export · MIDI (120 BPM)
        </footer>
      </main>
    </>
  );
}
