import {
  useEffect,
  useRef,
  useState,
  useImperativeHandle,
  type Ref,
  type RefObject,
} from "react";
import type { Note } from "./editor";

export type TransportHandle = {
  toggle: () => void;
  seek: (time: number) => void;
  time: () => number;
};
type Props = {
  ref: Ref<TransportHandle>;
  url: string;
  real: boolean;
  duration: number;
  notes: Note[];
  dragging: boolean;
  scroll: RefObject<HTMLDivElement | null>;
  status: (s: string) => void;
};
const clock = (s: number) =>
  Math.floor(s / 60) + ":" + (s % 60).toFixed(2).padStart(5, "0");

export function Transport({
  ref,
  url,
  real,
  duration,
  notes,
  dragging,
  scroll,
  status,
}: Props) {
  const mix = useRef<HTMLAudioElement>(null),
    vocals = useRef<HTMLAudioElement>(null),
    other = useRef<HTMLAudioElement>(null);
  const [playing, play] = useState(false),
    [speed, rate] = useState(1),
    [balance, blend] = useState(0),
    [melody, listen] = useState(false);
  const [loop, repeat] = useState(false),
    [start, markIn] = useState(0),
    [end, markOut] = useState(duration);
  const [time, display] = useState(0);
  const synth = useRef<{
    ctx: AudioContext;
    osc: OscillatorNode;
    gain: GainNode;
  } | null>(null);
  const tracks = () =>
    [mix.current, vocals.current, other.current].filter(
      (x): x is HTMLAudioElement => x !== null,
    );
  const now = () => mix.current?.currentTime ?? 0;
  function draw(t: number, follow = false) {
    const box = scroll.current;
    if (!box) return;
    box.style.setProperty("--cursor", (100 * t) / duration + "%");
    const x = 60 + ((box.scrollWidth - 60) * t) / duration;
    if (
      follow &&
      (x < box.scrollLeft + 60 || x > box.scrollLeft + box.clientWidth - 10)
    )
      box.scrollLeft = Math.max(0, x - box.clientWidth * 0.2);
  }
  function seek(value: number) {
    const t = Math.max(0, Math.min(value, duration));
    if (loop && (t < start || t >= end)) repeat(false);
    tracks().forEach((a) => {
      a.currentTime = t;
    });
    display(t);
    draw(t, true);
  }
  useImperativeHandle(ref, () => ({
    seek,
    time: now,
    toggle: playing ? pause : begin,
  }));
  function pause() {
    tracks().forEach((a) => a.pause());
    play(false);
    if (synth.current) {
      const { gain, ctx } = synth.current;
      gain.gain.cancelScheduledValues(ctx.currentTime);
      gain.gain.setTargetAtTime(0, ctx.currentTime, 0.004);
    }
  }
  function begin() {
    if (loop && (now() < start || now() >= end)) seek(start);
    else if (now() >= duration - 0.001) seek(0);
    const t = now();
    play(true);
    Promise.all(
      tracks().map((a) => {
        if (a !== mix.current && Math.abs(a.currentTime - t) > 0.01)
          a.currentTime = t;
        return a.play();
      }),
    ).catch((e) => {
      if (e.name !== "AbortError") {
        pause();
        status("Playback unavailable. Reopen this recording.");
      }
    });
  }
  function toggleTone() {
    if (!synth.current) {
      const ctx = new AudioContext(),
        osc = ctx.createOscillator(),
        gain = ctx.createGain();
      gain.gain.value = 0;
      osc.connect(gain).connect(ctx.destination);
      osc.start();
      synth.current = { ctx, osc, gain };
    }
    void synth.current.ctx.resume();
    listen(!melody);
  }
  useEffect(() => {
    const sources = tracks();
    return () => {
      sources.forEach((a) => a.pause());
      void synth.current?.ctx.close();
    };
  }, []);
  useEffect(() => {
    const box = scroll.current;
    if (!box) return;
    box.style.setProperty("--in", (start / duration) * 100 + "%");
    box.style.setProperty(
      "--length",
      loop ? ((end - start) / duration) * 100 + "%" : "0%",
    );
  }, [loop, start, end, duration, scroll]);
  useEffect(() => {
    const levels = [
      balance < 0 ? 0 : 1 - balance,
      Math.max(0, balance),
      balance < 0 ? 1 : 0,
    ];
    tracks().forEach((a, i) => {
      a.volume = levels[i] * (melody ? 0.38 : 1);
      a.preservesPitch = true;
      a.playbackRate = speed;
    });
  }, [speed, balance, melody]);
  useEffect(() => {
    if (!playing) return;
    let frame = 0,
      last = -100;
    function tick(ms: number) {
      const master = mix.current!;
      let t = now();
      if (loop && (t >= end || master.ended)) {
        seek(start);
        t = start;
        if (master.paused) begin();
      } else if (master.ended) {
        pause();
        display(t);
        draw(t);
        return;
      }
      if (ms - last >= 60) {
        display(t);
        last = ms;
        for (const a of tracks().slice(1)) {
          // Repeated seeks can compound decoder latency. Correct small offsets
          // gradually while keeping pitch preservation enabled on each track.
          if (!a.seeking && !master.seeking && !master.paused) {
            const drift = t - a.currentTime;
            if (Math.abs(drift) > 0.25) a.currentTime = t;
            const correction =
              Math.abs(drift) < 0.012
                ? 0
                : Math.max(-0.1, Math.min(0.1, drift * 2));
            const target = speed * (1 + correction);
            if (Math.abs(a.playbackRate - target) > 0.008)
              a.playbackRate = target;
          }
          if (a.paused && !master.paused && t < duration - 0.1)
            void a.play().catch(() => {});
        }
      }
      draw(t, !master.seeking && !dragging);
      const voice = synth.current;
      if (voice) {
        const n =
          melody &&
          notes.find((n) => t >= n.start_seconds && t < n.end_seconds);
        if (n) voice.osc.frequency.value = 440 * 2 ** ((n.midi - 69) / 12);
        voice.gain.gain.setTargetAtTime(
          n && !master.seeking ? 0.14 : 0,
          voice.ctx.currentTime,
          0.004,
        );
      }
      frame = requestAnimationFrame(tick);
    }
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [playing, loop, start, end, notes, melody, speed, dragging]);
  return (
    <div className="transport">
      <audio
        ref={mix}
        src={real ? url + "mix.wav" : url || undefined}
        preload="auto"
      />
      {real && (
        <>
          <audio ref={vocals} src={url + "vocals.wav"} preload="auto" />
          <audio ref={other} src={url + "other.wav"} preload="auto" />
        </>
      )}
      <section className="bar">
        <nav>
          <button
            className="primary"
            disabled={!url}
            onClick={playing ? pause : begin}
          >
            {playing ? "Ⅱ Pause" : "▶︎ Play"}
          </button>
          <button aria-label="Back 5 seconds" onClick={() => seek(now() - 5)}>
            −5s
          </button>
          <button
            aria-label="Forward 5 seconds"
            onClick={() => seek(now() + 5)}
          >
            +5s
          </button>
          <output aria-live="off">
            {clock(time)} / {clock(duration)}
          </output>
          <select
            aria-label="Playback speed"
            value={speed}
            onChange={(e) => rate(+e.target.value)}
          >
            {[0.5, 0.75, 1, 1.25].map((v) => (
              <option key={v} value={v}>
                {v}×
              </option>
            ))}
          </select>
        </nav>
        <nav>
          <button
            onClick={() => {
              if (now() < end - 0.05) markIn(now());
              else status("Loop start must precede the end.");
            }}
          >
            In {start.toFixed(2)}
          </button>
          <button
            onClick={() => {
              if (now() > start + 0.05) markOut(now());
              else status("Loop end must follow the start.");
            }}
          >
            Out {end.toFixed(2)}
          </button>
          <button
            aria-pressed={loop}
            onClick={() => {
              if (!loop) seek(start);
              repeat(!loop);
            }}
          >
            ↻ Loop
          </button>
          <button
            onClick={() => {
              markIn(0);
              markOut(duration);
              repeat(false);
            }}
          >
            Clear
          </button>
        </nav>
      </section>
      <input
        type="range"
        aria-label="Seek"
        min={0}
        max={duration}
        step=".001"
        value={time}
        onChange={(e) => seek(+e.target.value)}
      />
      <section className="bar sources">
        {real ? (
          <nav>
            <button aria-pressed={balance === 0} onClick={() => blend(0)}>
              Mix
            </button>
            <input
              type="range"
              min="0"
              max="1"
              step=".01"
              aria-label="Mix to vocal balance"
              value={Math.max(0, balance)}
              onChange={(e) => blend(+e.target.value)}
            />
            <button aria-pressed={balance === 1} onClick={() => blend(1)}>
              Vocals
            </button>
            <button aria-pressed={balance === -1} onClick={() => blend(-1)}>
              Backing
            </button>
          </nav>
        ) : (
          <span>Original WAV</span>
        )}
        <button aria-pressed={melody} onClick={toggleTone}>
          ♫ Hear edits
        </button>
      </section>
    </div>
  );
}
