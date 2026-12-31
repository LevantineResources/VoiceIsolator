export type Note = {
  id: string;
  midi: number;
  start_seconds: number;
  end_seconds: number;
  confidence: number;
  source: string;
};
export type History = { past: Note[][]; now: Note[]; future: Note[][] };
export function change(h: History, action: Note[] | "undo" | "redo"): History {
  const { past, now, future } = h;
  if (action === "undo")
    return past.length
      ? { past: past.slice(0, -1), now: past.at(-1)!, future: [now, ...future] }
      : h;
  if (action === "redo")
    return future.length
      ? { past: [...past, now], now: future[0], future: future.slice(1) }
      : h;
  return { past: [...past, now].slice(-100), now: action, future: [] };
}
export function adjust(
  notes: Note[],
  id: string,
  duration: number,
  dx: number,
  dy: number,
  edge = "move",
) {
  const i = notes.findIndex((n) => n.id === id);
  const n = notes[i];
  if (!n) return notes;
  const lo = notes[i - 1]?.end_seconds ?? 0,
    hi = notes[i + 1]?.start_seconds ?? duration;
  const clamp = (x: number, a: number, b: number) =>
    Math.max(a, Math.min(b, x));
  const a = n.start_seconds,
    b = n.end_seconds;
  const shift = clamp(dx, lo - a, hi - b);
  const start_seconds =
    edge === "left"
      ? clamp(a + dx, lo, b - 0.02)
      : edge === "right"
        ? a
        : Math.max(lo, a + shift);
  const end_seconds =
    edge === "right"
      ? clamp(b + dx, a + 0.02, hi)
      : edge === "left"
        ? b
        : Math.min(hi, b + shift);
  const midi = clamp(n.midi + (edge === "move" ? dy : 0), 0, 127);
  if (a === start_seconds && b === end_seconds && midi === n.midi) return notes;
  return notes.map((x) =>
    x === n ? { ...n, start_seconds, end_seconds, midi, source: "user" } : x,
  );
}

export function insert(
  notes: Note[],
  time: number,
  midi: number,
  duration: number,
) {
  const end = Math.min(
    duration,
    time + 0.3,
    notes.find((n) => n.start_seconds >= time)?.start_seconds ?? duration,
  );
  if (
    time < 0 ||
    end - time < 0.02 ||
    notes.some((n) => n.start_seconds <= time && n.end_seconds > time) ||
    midi < 0 ||
    midi > 127
  )
    return notes;
  const note = {
    id: crypto.randomUUID(),
    start_seconds: time,
    end_seconds: end,
    midi,
    confidence: 1,
    source: "user",
    muted: false,
    cents_offset: 0,
  };
  return [...notes, note].sort((a, b) => a.start_seconds - b.start_seconds);
}
export function split(notes: Note[], n: Note, time: number) {
  const a = n.start_seconds,
    b = n.end_seconds;
  if (b - a < 0.04) return notes;
  const cut = time >= a + 0.02 && time <= b - 0.02 ? time : (a + b) / 2;
  return notes.flatMap((x) =>
    x !== n
      ? [x]
      : [
          { ...n, source: "user", end_seconds: cut },
          { ...n, id: crypto.randomUUID(), source: "user", start_seconds: cut },
        ],
  );
}
export function merge(notes: Note[], n: Note) {
  const next = notes[notes.indexOf(n) + 1];
  if (!next) return notes;
  return notes
    .filter((x) => x !== next)
    .map((x) =>
      x === n
        ? {
            ...n,
            end_seconds: next.end_seconds,
            source: "user",
            confidence: Math.min(n.confidence, next.confidence),
          }
        : x,
    );
}
export function resetNote(notes: Note[], n: Note, original: Note[]) {
  const model = original.find((x) => x.id === n.id);
  const others = notes.filter((x) => x !== n);
  if (!model) return others;
  if (
    others.some(
      (x) =>
        x.start_seconds < model.end_seconds &&
        x.end_seconds > model.start_seconds,
    )
  )
    return notes;
  return [...others, model].sort((a, b) => a.start_seconds - b.start_seconds);
}
