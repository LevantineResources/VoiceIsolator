import { it, expect } from "vitest";
import { score, timing } from "./notation";
const s = {
  title: "Test",
  credit: "",
  offset: 0,
  bpm: 120,
  grid: 2,
  meter: "4/4",
  flats: false,
};
const note = {
  id: "1",
  midi: 61,
  confidence: 1,
  source: "user",
  start_seconds: 0,
  end_seconds: 3,
};
it("ties sustained pitches at chord changes and bar lines", () => {
  const { abc, locations } = score([note], 4, s, { 8: "F7", 16: "Bb/D" });
  expect(abc).toContain('^C8- "F7"C8-| "Bb/D"^C8 z8|]');
  expect(locations.get(abc.indexOf(' "Bb'))).toBe(16);
});
it("places chords on rests and respects compound meter and chart offset", () => {
  const settings = { ...s, offset: 3, meter: "6/8" };
  expect(timing(settings, 6).bars).toBe(2);
  expect(score([note], 6, settings, { 6: "C" }).abc).toContain(
    'z6 "C"z6| z12|]',
  );
});
