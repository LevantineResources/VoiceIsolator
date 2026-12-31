import { it, expect } from "vitest";
import { change, adjust, type History } from "./editor";
const a = {
  id: "a",
  midi: 60,
  start_seconds: 0,
  end_seconds: 1,
  source: "model",
  confidence: 1,
};
const notes = [a, { ...a, id: "b", start_seconds: 1.5, end_seconds: 2 }];
it("moves and transposes without crossing neighbors", () => {
  expect(adjust(notes, "a", 2, 1, 12)[0]).toMatchObject({
    start_seconds: 0.5,
    end_seconds: 1.5,
    midi: 72,
  });
  expect(notes[0].midi).toBe(60);
});
it("resizes from either edge", () => {
  expect(adjust(notes, "a", 2, 0.25, 2, "left")[0].start_seconds).toBe(0.25);
  expect(adjust(notes, "a", 2, 1, 0, "right")[0].end_seconds).toBe(1.5);
});
it("restores deleted notes and clears redo on a new branch", () => {
  let h: History = { past: [], now: notes, future: [] };
  h = change(h, []);
  const restored = change(h, "undo");
  expect(restored.now).toEqual(notes);
  expect(change(restored, "redo").now).toEqual([]);
  expect(change(restored, [a]).future).toEqual([]);
});
import { insert, split, merge, resetNote } from "./editor";
import { envelope } from "./Wave";
it("preserves boundaries, unique IDs and neighboring edits", () => {
  const divided = split(notes, a, 0.42);
  expect(divided[1].start_seconds).toBe(0.42);
  expect(divided[1].id).not.toBe(a.id);
  expect(resetNote(divided, divided[0], notes)).toBe(divided);
  expect(merge(divided, divided[0])[0].end_seconds).toBe(1);
  expect(insert(notes, 0.5, 60, 2)).toBe(notes);
  expect(insert(notes, 1.4, 60, 2)[1].end_seconds).toBe(1.5);
});
it("retains 100 exact undo steps", () => {
  let h: History = { past: [], now: notes, future: [] };
  for (let i = 0; i < 100; i++) h = change(h, [{ ...a, midi: i }]);
  for (let i = 0; i < 100; i++) h = change(h, "undo");
  expect(h.now).toBe(notes);
});
it("aligns amplitude peaks with time bins", () => {
  expect(envelope(new Float32Array([0, 0, 1, -1]), 2)).toBe(
    "M0 24.0V24.0M1 2.0V46.0",
  );
});
