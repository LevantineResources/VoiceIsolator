import { useEffect, useRef, useState, useMemo, type RefObject } from "react";
import type { Note } from "./editor";
import type { TransportHandle } from "./Transport";
import { score, timing, type Chords, type Settings } from "./notation";
import { downloadPDF } from "./pdf";

type Props = {
  file: string;
  notes: Note[];
  duration: number;
  transport: RefObject<TransportHandle | null>;
  visible: boolean;
};
export function LeadSheet({
  file,
  notes,
  duration,
  transport,
  visible,
}: Props) {
  const [s, set] = useState<Settings>({
    title: file.replace(/\.[^.]+$/, ""),
    credit: "",
    meter: "4/4",
    bpm: 120,
    offset: 0,
    grid: 2,
    flats: false,
  });
  const [chords, update] = useState<Chords>({});
  const [tick, select] = useState(0);
  const [symbol, write] = useState("");
  const [ready, mark] = useState(false);
  const [saving, save] = useState(false);
  const [error, report] = useState("");
  const page = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const { beat, bar, seconds, bars } = timing(s, duration);
  const measure = Math.floor(tick / bar) + 1;
  const position = 1 + (tick % bar) / beat;
  const result = useMemo(
    () => (visible ? score(notes, duration, s, chords) : null),
    [visible, notes, duration, s, chords],
  );
  function choose(t: number, seek = true) {
    const bounded = Math.max(0, Math.min(t, bars * bar - 1));
    select(bounded);
    write(chords[bounded] ?? "");
    if (seek) transport.current?.seek(s.offset + bounded * seconds);
  }
  function settings(patch: Partial<Settings>) {
    const next = { ...s, ...patch };
    const grid = timing(next, duration);
    if (Object.keys(chords).some((t) => +t >= grid.bars * grid.bar)) {
      report(
        "Remove chords past the new end of the chart before shortening it.",
      );
      return;
    }
    report("");
    set(next);
    if (tick >= grid.bars * grid.bar) {
      select(0);
      write(chords[0] ?? "");
    }
  }
  useEffect(() => {
    if (!result) return;
    let disposed = false;
    mark(false);
    import("abcjs")
      .then(({ default: abcjs }) => {
        if (disposed || !page.current) return;
        abcjs.renderAbc(page.current, result.abc, {
          oneSvgPerLine: true,
          responsive: "resize",
          staffwidth: 910,
          add_classes: true,
          format: { stretchlast: 1, gchordfont: "Helvetica 16 bold" },
          clickListener: (element) => {
            const t = result.locations.get(element.startChar ?? -1);
            if (t !== undefined) {
              choose(t);
              field.current?.focus();
            }
          },
        });
        mark(true);
      })
      .catch(() => {
        if (!disposed)
          report("Unable to render this score. Try a coarser grid.");
      });
    return () => {
      disposed = true;
    };
  }, [result]);
  if (!result) return null;
  function remove() {
    const next = { ...chords };
    delete next[tick];
    update(next);
    write("");
    report("");
  }
  function exportAbc() {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(
      new Blob([result!.abc + "\n"], { type: "text/plain" }),
    );
    a.download = "lead-sheet.abc";
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }
  return (
    <div className="sheet">
      <section className="bar">
        <nav>
          <label>
            Title
            <input
              maxLength={70}
              value={s.title}
              onChange={(e) => settings({ title: e.target.value })}
            />
          </label>
          <label>
            Composer
            <input
              maxLength={60}
              placeholder="Optional"
              value={s.credit}
              onChange={(e) => settings({ credit: e.target.value })}
            />
          </label>
          <label>
            Quarter BPM
            <input
              type="number"
              min={30}
              max={300}
              key={s.bpm}
              defaultValue={s.bpm}
              onBlur={(e) => {
                const value = +e.currentTarget.value;
                e.currentTarget.value = String(s.bpm);
                settings({
                  bpm: Math.min(300, Math.max(30, Math.round(value) || 120)),
                });
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") e.currentTarget.blur();
              }}
            />
          </label>
          <label>
            Meter
            <select
              value={s.meter}
              onChange={(e) => settings({ meter: e.target.value })}
            >
              {["2/4", "3/4", "4/4", "6/8"].map((m) => (
                <option key={m}>{m}</option>
              ))}
            </select>
          </label>
          <label>
            Rhythm
            <select
              value={s.grid}
              onChange={(e) => settings({ grid: +e.target.value })}
            >
              <option value="2">Eighths</option>
              <option value="1">Sixteenths</option>
            </select>
          </label>
          <label>
            Spelling
            <select
              value={s.flats ? "b" : "#"}
              onChange={(e) => settings({ flats: e.target.value === "b" })}
            >
              <option value="#">Sharps</option>
              <option value="b">Flats</option>
            </select>
          </label>
        </nav>
        <nav>
          <button
            disabled={!ready || saving}
            onClick={async () => {
              save(true);
              try {
                await downloadPDF(page.current!, s.title);
              } catch {
                report("Could not create PDF. Use Print to save the score.");
              } finally {
                save(false);
              }
            }}
          >
            {saving ? "Preparing…" : "Download PDF"}
          </button>
          <button onClick={exportAbc}>ABC</button>
          <button disabled={!ready} onClick={() => window.print()}>
            Print
          </button>
        </nav>
      </section>
      <section className="bar">
        <nav>
          <button
            onClick={() =>
              settings({
                offset: Math.min(
                  duration - 0.01,
                  transport.current?.time() ?? 0,
                ),
              })
            }
          >
            Start chart here
          </button>
          <span>
            Start {s.offset.toFixed(2)} s · {bars} bars
          </span>
          <button disabled={!s.offset} onClick={() => settings({ offset: 0 })}>
            From beginning
          </button>
        </nav>
        <span>Click a note or rest to seek and place a chord.</span>
      </section>
      <form
        className="bar chords"
        onSubmit={(e) => {
          e.preventDefault();
          const value = symbol.trim();
          if (!value) {
            remove();
            return;
          }
          if (!/^[A-Za-z0-9 #♯♭Δø°+(),./-]+$/.test(value)) {
            report("Use a chord symbol such as Dm7, G7(b9) or C/E.");
            return;
          }
          report("");
          update({ ...chords, [tick]: value });
          write(value);
        }}
      >
        <button
          type="button"
          onClick={() => {
            choose(
              Math.round(
                ((transport.current?.time() ?? 0) - s.offset) /
                  seconds /
                  s.grid,
              ) * s.grid,
              false,
            );
            field.current?.focus();
          }}
        >
          At playhead
        </button>
        <label>
          Bar
          <input
            type="number"
            min="1"
            max={bars}
            value={measure}
            onChange={(e) => choose((+e.target.value - 1) * bar + (tick % bar))}
          />
        </label>
        <label>
          Beat
          <select
            value={tick % bar}
            onChange={(e) => choose((measure - 1) * bar + +e.target.value)}
          >
            {Array.from({ length: bar }, (_, i) => (
              <option value={i} key={i}>
                {1 + i / beat}
              </option>
            ))}
          </select>
        </label>
        <label>
          Chord
          <input
            ref={field}
            maxLength={16}
            placeholder="e.g. Dm7"
            value={symbol}
            onChange={(e) => write(e.target.value)}
          />
        </label>
        <button className="primary">
          {chords[tick] ? "Update chord" : "Add chord"}
        </button>
        <button type="button" disabled={!chords[tick]} onClick={remove}>
          Remove
        </button>
        <span>
          Bar {measure} · beat {position}
        </span>
      </form>
      {Object.keys(chords).length > 0 && (
        <div className="symbols">
          {Object.entries(chords).map(([t, c]) => (
            <button
              key={t}
              aria-pressed={tick === +t}
              onClick={() => choose(+t)}
            >
              {Math.floor(+t / bar) + 1}:{1 + (+t % bar) / beat}　{c}
            </button>
          ))}
        </div>
      )}
      {error && <p role="alert">{error}</p>}
      {result.skipped > 0 && (
        <p role="status">
          {result.skipped} short notes did not fit this rhythm grid. Try
          sixteenths or adjust the tempo.
        </p>
      )}
      <div className="paper" ref={page} />
    </div>
  );
}
