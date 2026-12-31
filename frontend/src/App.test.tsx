// @vitest-environment jsdom
import { afterEach, it, expect, vi } from "vitest";
import { render, fireEvent, screen, cleanup } from "@testing-library/react";
import { App } from "./App";
vi.mock("./Wave", () => ({ Wave: () => null }));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
async function setup() {
  const notes = [
    {
      id: "one",
      midi: 60,
      start_seconds: 0.1,
      end_seconds: 1,
      source: "model",
      confidence: 0.5,
    },
    {
      id: "two",
      midi: 64,
      start_seconds: 2,
      end_seconds: 3,
      source: "model",
      confidence: 1,
    },
  ];
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({
      ok: true,
      json: async () => ({
        notes,
        state: "ready",
        id: "demo",
        analysis: { warnings: [] },
        source_duration_seconds: 4,
        revision: 0,
      }),
    })),
  );
  vi.stubGlobal("URL", {
    createObjectURL: () => "blob:demo",
    revokeObjectURL: vi.fn(),
  });
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  HTMLElement.prototype.scrollTo = vi.fn();
  render(<App />);
  await screen.findByText("Four tones.wav");
}
const click = (name: string) =>
  fireEvent.click(screen.getByRole("button", { name }));
const list = () => document.querySelectorAll(".note");
it("splits, merges, undoes, inserts and restores the original draft", async () => {
  await setup();
  click("Split");
  expect(list()).toHaveLength(3);
  click("Merge next");
  expect(list()).toHaveLength(2);
  click("↶ Undo");
  expect(list()).toHaveLength(3);
  click("↷ Redo");
  click("+ Add");
  expect(list()).toHaveLength(3);
  click("Delete");
  expect(list()).toHaveLength(2);
  click("Reset all");
  expect(screen.getByText(/50% confidence/)).toBeTruthy();
  expect(list()[0].textContent).toContain("C4");
});
it("resets selected pitch and leaves input shortcuts alone", async () => {
  await setup();
  fireEvent.keyDown(screen.getByLabelText("Seek"), { key: "Delete" });
  expect(list()).toHaveLength(2);
  fireEvent.keyDown(window.document.body, { key: "ArrowUp", shiftKey: true });
  expect(list()[0].textContent).toContain("C5");
  click("Reset selected");
  expect(list()[0].textContent).toContain("C4");
  expect(fetch).toHaveBeenCalledTimes(2);
});

function openRecording() {
  fireEvent.change(document.querySelector("#wav")!, {
    target: {
      files: [new File(["audio"], "fixture.wav", { type: "audio/wav" })],
    },
  });
}
it("keeps the existing draft when model preflight fails", async () => {
  await setup();
  const preflight = vi.fn(async () => ({
    ok: true,
    json: async () => ({ models_ready: false, message: "Run make models." }),
  }));
  vi.stubGlobal("fetch", preflight);
  openRecording();
  expect(await screen.findByText(/Run make models/)).toBeTruthy();
  expect(preflight).toHaveBeenCalledTimes(1);
  expect(list()).toHaveLength(2);
});
it("waits for worker deletion before confirming cancellation", async () => {
  await setup();
  let done!: (response: { ok: boolean }) => void;
  const stopped = new Promise((resolve) => {
    done = resolve;
  });
  const api = vi.fn(async (path: string, options?: RequestInit) => {
    if (options?.method === "DELETE") return stopped;
    return {
      ok: true,
      json: async () =>
        path === "/api/health"
          ? { models_ready: true }
          : { id: "123", state: "separating", message: "Separating" },
    };
  });
  vi.stubGlobal("fetch", api);
  openRecording();
  fireEvent.click(await screen.findByText("Cancel analysis"));
  expect(screen.getByText("Stopping…")).toBeTruthy();
  done({ ok: true });
  await screen.findByText("Analysis cancelled", {}, { timeout: 3000 });
  expect(
    api.mock.calls.filter(([, opts]) => opts?.method === "DELETE"),
  ).toHaveLength(1);
  expect(list()).toHaveLength(2);
});

it("toggles playback on Space and ignores repeats and typing", async () => {
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
  await setup();
  const space = { key: " ", code: "Space" };
  fireEvent.keyDown(document.body, space);
  fireEvent.keyDown(document.body, { ...space, repeat: true });
  const input = document.createElement("input");
  document.body.append(input);
  fireEvent.keyDown(input, space);
  input.remove();
  expect(screen.getByRole("button", { name: /Pause/ })).toBeTruthy();
  fireEvent.keyDown(document.body, space);
  expect(screen.getByRole("button", { name: /Play$/ })).toBeTruthy();
});
