import { useState, useEffect } from "react";

export function envelope(samples: Float32Array, bins: number) {
  const peaks = [];
  for (let i = 0; i < bins; i++) {
    let max = 0;
    for (
      let j = Math.floor((i * samples.length) / bins);
      j < ((i + 1) * samples.length) / bins;
      j++
    )
      max = Math.max(max, Math.abs(samples[j]));
    peaks.push(max);
  }
  const scale = 22 / Math.max(0.01, ...peaks);
  return peaks
    .map(
      (v, i) =>
        "M" +
        i +
        " " +
        (24 - v * scale).toFixed(1) +
        "V" +
        (24 + v * scale).toFixed(1),
    )
    .join("");
}

export function Wave({ src, duration }: { src: string; duration: number }) {
  const [path, setPath] = useState("");
  const bins = Math.ceil(duration * 60);
  useEffect(() => {
    const abort = new AbortController();
    setPath("");
    if (src)
      fetch(src, { signal: abort.signal })
        .then((r) => r.arrayBuffer())
        .then((data) =>
          new OfflineAudioContext(1, 1, 8000).decodeAudioData(data),
        )
        .then((audio) => {
          if (!abort.signal.aborted)
            setPath(envelope(audio.getChannelData(0), bins));
        })
        .catch(() => {
          if (!abort.signal.aborted) setPath("error");
        });
    return () => abort.abort();
  }, [src, bins]);
  return path === "error" ? (
    <span>Waveform unavailable</span>
  ) : (
    <svg
      aria-label="Mix waveform"
      viewBox={"0 0 " + bins + " 48"}
      preserveAspectRatio="none"
    >
      <path d={path} stroke="#74d6b1" strokeWidth=".72" />
    </svg>
  );
}
