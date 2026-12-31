export function demo() {
  const rate = 22050,
    frames = rate * 4;
  const bytes = new ArrayBuffer(44 + 2 * frames),
    v = new DataView(bytes);
  function label(offset: number, s: string) {
    [...s].forEach((c, i) => v.setUint8(offset + i, c.charCodeAt(0)));
  }
  label(0, "RIFF");
  v.setUint32(4, bytes.byteLength - 8, true);
  label(8, "WAVEfmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, rate, true);
  v.setUint32(28, rate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  label(36, "data");
  v.setUint32(40, frames * 2, true);
  for (let i = 0; i < frames; i++) {
    const t = i / rate,
      f = 440 * 2 ** (([60, 62, 64, 67][Math.floor(t)] - 69) / 12);
    v.setInt16(
      44 + 2 * i,
      9000 *
        Math.sin(t * 2 * Math.PI * f) *
        Math.max(
          0,
          Math.min(1, ((t % 1) - 0.08) * 100, (0.88 - (t % 1)) * 100),
        ),
      true,
    );
  }
  return new File([bytes], "Four tones.wav", { type: "audio/wav" });
}
