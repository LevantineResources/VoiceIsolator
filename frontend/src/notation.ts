import type { Note } from "./editor";

export type Settings = {
  title: string;
  credit: string;
  bpm: number;
  meter: string;
  grid: number;
  offset: number;
  flats: boolean;
};
export type Chords = Record<number, string>;

// All positions are sixteenth-note ticks, including when rounding to eighths.
export function timing(s: Settings, duration: number) {
  const [numerator, denominator] = s.meter.split("/").map(Number);
  const beat = 16 / denominator;
  const bar = beat * numerator;
  const seconds = 15 / s.bpm;
  const ticks = Math.max(1, Math.round((duration - s.offset) / seconds));
  return { beat, bar, seconds, ticks, bars: Math.ceil(ticks / bar) };
}

function pitch(midi: number, flats: boolean, accidentals: Map<string, string>) {
  const scale = flats
    ? "C _D D _E E F _G G _A A _B B"
    : "C ^C D ^D E F ^F G ^G A ^A B";
  const name = scale.split(" ")[midi % 12];
  const accidental = name.slice(0, -1);
  const octave = Math.floor(midi / 12) - 5;
  const letter = name.slice(-1);
  const symbol =
    octave > 0
      ? letter.toLowerCase() + "'".repeat(octave - 1)
      : letter + ",".repeat(-octave);
  const previous = accidentals.get(symbol) ?? "";
  accidentals.set(symbol, accidental);
  return (previous === accidental ? "" : accidental || "=") + symbol;
}

function header(value: string) {
  return value.replace(/[\r\n%\\<>]/g, " ").trim();
}

export function score(
  notes: Note[],
  duration: number,
  s: Settings,
  chords: Chords,
) {
  const { bar, beat, seconds, bars, ticks } = timing(s, duration);
  const cells = Array<Note | undefined>(bars * bar);
  const snap = (time: number) =>
    Math.round((time - s.offset) / seconds / s.grid) * s.grid;
  let skipped = 0,
    priorEnd = 0;
  for (const note of notes) {
    if (note.end_seconds <= s.offset) continue;
    const start = Math.max(0, snap(note.start_seconds), priorEnd);
    const stop = Math.min(
      cells.length,
      Math.max(start + s.grid, snap(note.end_seconds)),
    );
    if (
      start >= ticks ||
      (snap(note.start_seconds) < priorEnd &&
        priorEnd > 0 &&
        snap(note.end_seconds) <= priorEnd)
    ) {
      skipped++;
      continue;
    }
    cells.fill(note, start, stop);
    priorEnd = stop;
  }
  let abc = "X:1\nT:" + (header(s.title) || "Untitled") + "\n";
  if (header(s.credit)) abc += "C:" + header(s.credit) + "\n";
  abc += "M:" + s.meter + "\nL:1/16\nQ:1/4=" + s.bpm + "\nK:C\n";
  const locations = new Map<number, number>();
  const accidental = new Map<string, string>();
  const group = s.meter === "6/8" ? 6 : beat;
  const lineBars = s.grid === 1 ? 2 : 4;
  for (let i = 0; i < cells.length;) {
    if (i % bar === 0) accidental.clear();
    const note = cells[i];
    const limit = i + bar - (i % bar);
    let end = i + 1;
    while (end < limit && cells[end] === note && !chords[end]) end++;
    // Prefer conventional and dotted durations. Break syncopations at beats.
    const available =
      i % group ? Math.min(end - i, group - (i % group)) : end - i;
    const size = [16, 12, 8, 6, 4, 3, 2, 1].find((n) => n <= available)!;
    const start = abc.endsWith(" ") ? abc.length - 1 : abc.length;
    if (chords[i]) abc += '"' + chords[i] + '"';
    abc += note ? pitch(note.midi, s.flats, accidental) : "z";
    if (size > 1) abc += size;
    // ABC parsers can include leading whitespace or skip a chord prefix.
    for (let j = start; j < abc.length; j++) locations.set(j, i);
    i += size;
    if (note && cells[i] === note) abc += "-";
    if (i === cells.length) abc += "|]";
    else if (i % bar === 0) abc += i % (lineBars * bar) === 0 ? "|\n" : "| ";
    else if (i % group === 0) abc += " ";
  }
  return { abc, locations, skipped };
}
