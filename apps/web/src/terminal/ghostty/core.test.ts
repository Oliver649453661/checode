import { afterEach, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import {
  applyTerminalAttachStreamEvent,
  DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
  INITIAL_TERMINAL_OUTPUT_CURSOR,
  nextTerminalAttachSeedState,
  readTerminalOutputUpdate,
  terminalOutputText,
  type TerminalBufferState,
} from "@cheche/client-runtime/state/terminal";

import { writeTerminalOutputUpdate } from "../../components/ThreadTerminalDrawer";
import { GHOSTTY_CELL_WIDE, GhosttyTerminalCore } from "./core";
import { GhosttyRuntime } from "./runtime";
import { terminalNavigationShortcutData } from "../../keybindings";
import ghosttyWasmUrl from "./vendor/ghostty-vt.wasm?url";
import ghosttyWasmDataUrl from "./vendor/ghostty-vt.wasm?inline";
import ghosttyWritePtyWasmUrl from "./vendor/ghostty-write-pty.wasm?url&no-inline";
import ghosttyWritePtyWasmDataUrl from "./vendor/ghostty-write-pty.wasm?inline";

const wasmDataByUrl = new Map([
  [ghosttyWasmUrl, ghosttyWasmDataUrl],
  [ghosttyWritePtyWasmUrl, ghosttyWritePtyWasmDataUrl],
]);

beforeAll(async () => {
  const realFetch = globalThis.fetch;
  using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    const dataUrl = typeof input === "string" ? wasmDataByUrl.get(input) : undefined;
    return realFetch(dataUrl ?? input, init);
  });
  await GhosttyRuntime.load();
});

const defaultTheme = {
  foreground: { r: 255, g: 255, b: 255 },
  background: { r: 0, g: 0, b: 0 },
  cursor: { r: 255, g: 255, b: 255 },
};

const cores = new Set<GhosttyTerminalCore>();

async function createCore(
  options: {
    cols?: number;
    rows?: number;
    cellWidth?: number;
    cellHeight?: number;
    onData?: (data: string) => void;
  } = {},
) {
  const core = await GhosttyTerminalCore.create(
    options.cols ?? 12,
    options.rows ?? 3,
    options.cellWidth ?? 8,
    options.cellHeight ?? 16,
    defaultTheme,
    options.onData ?? (() => {}),
  );
  cores.add(core);
  return core;
}

afterEach(() => {
  for (const core of cores) core.dispose();
  cores.clear();
  vi.restoreAllMocks();
});

describe("GhosttyTerminalCore snapshots", () => {
  function createSession(history: string) {
    return applyTerminalAttachStreamEvent(nextTerminalAttachSeedState(), {
      type: "snapshot",
      snapshot: {
        threadId: "terminal-stream-test",
        terminalId: "term-1",
        cwd: "/repo",
        worktreePath: null,
        status: "running",
        pid: 123,
        history,
        exitCode: null,
        exitSignal: null,
        label: "Terminal",
        updatedAt: "2026-09-04T00:00:00.000Z",
      },
    });
  }

  function append(state: TerminalBufferState, data: string) {
    return applyTerminalAttachStreamEvent(state, {
      type: "output",
      threadId: "terminal-stream-test",
      terminalId: "term-1",
      data,
    });
  }

  it("sends Ctrl+ArrowLeft as a modified arrow instead of Alt+B/F", async () => {
    const core = await createCore();
    const event = {
      code: "ArrowLeft",
      key: "ArrowLeft",
      repeat: false,
      shiftKey: false,
      ctrlKey: true,
      altKey: false,
      metaKey: false,
      isComposing: false,
      getModifierState: () => false,
    } as unknown as KeyboardEvent;

    expect(terminalNavigationShortcutData(event, "Win32") ?? core.encodeKey(event)).toBe(
      "\x1b[1;5D",
    );
  });

  it("formats wrapped Unicode selections without a sizing pass", async () => {
    const core = await createCore();
    core.write("abcdefghijkl日本\r\nlast");
    core.selectAll();
    const runtime = core["runtime"];
    using call = vi.spyOn(runtime, "call");
    expect(core.selectionText()).toBe("abcdefghijkl日本\nlast");
    expect(core.selectionText({ unwrap: false })).toBe("abcdefghijkl\n日本\nlast");
    expect(
      call.mock.calls.filter(([name]) => name.startsWith("ghostty_formatter_format")),
    ).toHaveLength(2);
    core.clearSelection();
    expect(core.selectionText()).toBe("");
  });

  it("formats scrollback across buffer growth and release", async () => {
    const core = await createCore();
    const log = "日本 👋\r\n".repeat(1_200) + "end";
    core.write(log);
    const runtime = core["runtime"];
    core.selectAll();
    expect(core.selectionText()).toBe(log.replaceAll("\r\n", "\n"));
    runtime.memory.grow(1);
    expect(core.selectionText()).toBe(log.replaceAll("\r\n", "\n"));
    core.clearSelection();
    core.setSelection({ x: 0, y: 2 }, { x: 2, y: 2 });
    expect(core.selectionText()).toBe("end");
  });

  it("preserves styles, wide cells, and selection after WebAssembly memory grows", async () => {
    const core = await createCore();
    const runtime = core["runtime"];
    const grapheme = `e${"\u0301".repeat(64)}`;
    core.write(`\x1b[1;3;4;8;9;53;38;2;123;45;67;48;2;9;8;7m${grapheme}\x1b[0m界🙂`);
    const cells = core.snapshot().rowData[0]!.cells;
    expect(cells[0]).toEqual({
      text: grapheme,
      wide: 0,
      foreground: { r: 123, g: 45, b: 67 },
      background: { r: 9, g: 8, b: 7 },
      bold: true,
      italic: true,
      invisible: true,
      strikethrough: true,
      overline: true,
      underline: true,
      selected: false,
    });
    expect(cells.slice(1, 5).map(({ text, wide }) => ({ text, wide }))).toEqual([
      { text: "界", wide: 0 },
      { text: "", wide: GHOSTTY_CELL_WIDE.spacerTail },
      { text: "🙂", wide: 0 },
      { text: "", wide: GHOSTTY_CELL_WIDE.spacerTail },
    ]);

    runtime.memory.grow(1);
    core.setSelection({ x: 0, y: 0 }, { x: 2, y: 0 });
    expect(core.snapshot().rowData[0]!.cells[0]).toEqual({ ...cells[0], selected: true });
    core.clearSelection();
    expect(core.snapshot().rowData[0]!.cells[0]).toEqual(cells[0]);

    core.resetAndWrite("\x1b[2;7;38;2;40;100;200;48;2;12;34;56mC\x1b[0m");
    expect(core.snapshot().rowData[0]!.cells[0]).toMatchObject({
      text: "C",
      foreground: { r: 22, g: 59, b: 112 },
      background: { r: 40, g: 100, b: 200 },
      bold: false,
      underline: false,
      selected: false,
    });
  });

  it("preserves Unicode and split ANSI parser state across batched renderer reads", async () => {
    const [core, reference] = await Promise.all([createCore(), createCore()]);
    let state = createSession("");
    const first = readTerminalOutputUpdate(state.output, INITIAL_TERMINAL_OUTPUT_CURSOR);
    writeTerminalOutputUpdate(core, first);
    let cursor = first.cursor;
    const reset = vi.spyOn(core, "resetAndWrite");
    const inputs = [
      `${"a".repeat(16_383)}🙂`,
      "\x1b[3",
      "1m",
      "e",
      "\u0301界🙂",
      "\x1b[0",
      "m\r\n",
      "\x1b]8;;https://checode.dev\x1b",
      "\\link",
      "\x1b]8;;\x1b",
      "\\\x1b[?1049h",
      "alternate",
      "\x1b[?1049l",
      "\r\nend",
    ];
    let received = "";
    for (const [index, data] of inputs.entries()) {
      state = append(state, data);
      if (index % 3 !== 0 && index !== inputs.length - 1) continue;
      const update = readTerminalOutputUpdate(state.output, cursor);
      if (update.type !== "append") throw new Error(`Expected append, received ${update.type}`);
      received += update.data;
      writeTerminalOutputUpdate(core, update);
      cursor = update.cursor;
    }

    reference.write(inputs.join(""));
    expect(received).toBe(inputs.join(""));
    expect(reset).not.toHaveBeenCalled();
    expect(core.snapshot()).toEqual(reference.snapshot());
  });

  it("recovers a lagging renderer once from bounded output and resumes appending", async () => {
    const [core, reference] = await Promise.all([createCore(), createCore()]);
    let state = createSession("\x1b[31mold");
    const initial = readTerminalOutputUpdate(state.output, INITIAL_TERMINAL_OUTPUT_CURSOR);
    writeTerminalOutputUpdate(core, initial);
    const reset = vi.spyOn(core, "resetAndWrite");
    const data = "line\r\n".repeat(8192);
    for (let index = 0; index < 16; index += 1) state = append(state, data);

    const recovery = readTerminalOutputUpdate(state.output, initial.cursor);
    if (recovery.type !== "reset") throw new Error(`Expected reset, received ${recovery.type}`);
    expect(new TextEncoder().encode(recovery.data).byteLength).toBe(
      DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
    );
    writeTerminalOutputUpdate(core, recovery);
    reference.resetAndWrite(recovery.data);
    expect(core.snapshot()).toEqual(reference.snapshot());

    state = append(state, "\r\nlatest");
    const next = readTerminalOutputUpdate(state.output, recovery.cursor);
    expect(next.type).toBe("append");
    writeTerminalOutputUpdate(core, next);
    reference.write("\r\nlatest");
    expect(reset).toHaveBeenCalledTimes(1);
    expect(core.snapshot()).toEqual(reference.snapshot());
  });

  it("replays the latest retained output when WASM arrives after several events", async () => {
    const pendingCore = createCore();
    let state = createSession("before");
    state = append(state, "\r\nduring ");
    state = append(state, "🙂 load");
    const core = await pendingCore;
    const first = readTerminalOutputUpdate(state.output, INITIAL_TERMINAL_OUTPUT_CURSOR);
    writeTerminalOutputUpdate(core, first);
    const reference = await createCore();
    reference.resetAndWrite(terminalOutputText(state.output));
    const reset = vi.spyOn(core, "resetAndWrite");

    state = append(state, "\r\nafter");
    const next = readTerminalOutputUpdate(state.output, first.cursor);
    expect(next).toMatchObject({ type: "append", data: "\r\nafter" });
    writeTerminalOutputUpdate(core, next);
    reference.write("\r\nafter");
    expect(reset).not.toHaveBeenCalled();
    expect(core.snapshot()).toEqual(reference.snapshot());
  });

  it("drops stale text in real Ghostty for a repeated snapshot, clear, restart, and a fresh attach", async () => {
    const [core, reference] = await Promise.all([createCore(), createCore()]);
    let state = createSession("hello");
    const initial = readTerminalOutputUpdate(state.output, INITIAL_TERMINAL_OUTPUT_CURSOR);
    writeTerminalOutputUpdate(core, initial);
    let cursor = initial.cursor;

    const snapshot = {
      threadId: "terminal-stream-test",
      terminalId: "term-1",
      cwd: "/repo",
      worktreePath: null,
      status: "running" as const,
      pid: 456,
      history: "hello",
      exitCode: null,
      exitSignal: null,
      label: "Terminal",
      updatedAt: "2026-09-04T00:00:01.000Z",
    };
    const events = [
      { type: "snapshot", snapshot },
      { type: "cleared", threadId: snapshot.threadId, terminalId: snapshot.terminalId },
      { type: "restarted", threadId: snapshot.threadId, terminalId: snapshot.terminalId, snapshot },
    ] as const;
    for (const event of events) {
      core.write("\r\nstale local text");
      state = applyTerminalAttachStreamEvent(state, event);
      const update = readTerminalOutputUpdate(state.output, cursor);
      expect(update.type).toBe(event.type === "cleared" ? "append" : "reset");
      writeTerminalOutputUpdate(core, update);
      cursor = update.cursor;
      reference.resetAndWrite(event.type === "cleared" ? "" : "hello");
      expect(core.snapshot()).toEqual(reference.snapshot());
    }

    core.write("\r\nstale local text");
    state = createSession("hello");
    const reattached = readTerminalOutputUpdate(state.output, cursor);
    expect(reattached.type).toBe("reset");
    writeTerminalOutputUpdate(core, reattached);
    reference.resetAndWrite("hello");
    expect(core.snapshot()).toEqual(reference.snapshot());
  });
});

describe("GhosttyTerminalCore mouse encoding", () => {
  it("reports the cell drawn under the pointer on a fractional grid", async () => {
    // The default 13px font measures a fractional 7.82666015625px cell; rows are 18px.
    const cellWidth = 7.82666015625;
    const cellHeight = 18;
    const core = await createCore({ cols: 54, rows: 15, cellWidth, cellHeight });
    let cols = 54;
    const report = (
      x: number,
      y: number,
      paddingTop: number,
      screenWidth = 437,
      action: "press" | "release" = "press",
    ) =>
      core.encodeMouse({
        action,
        button: 1,
        mods: 0,
        x,
        y,
        screenWidth,
        screenHeight: 279,
        cellWidth,
        cellHeight,
        cols,
        rows: 15,
        paddingLeft: 4,
        paddingRight: 4,
        paddingTop,
        paddingBottom: 279 - paddingTop - 15 * cellHeight,
        anyButtonPressed: true,
      });
    const mouse = (...args: Parameters<typeof report>) => report(...args).data;
    core.write("\x1b[?1002h\x1b[?1006h");
    expect(mouse(218.5, 140, 4)).toBe("\x1b[<0;28;8M");
    expect(mouse(4 + 53.5 * cellWidth, 140, 4)).toBe("\x1b[<0;54;8M");
    expect(mouse(10, 4.5 + cellHeight + 0.2, 4.5)).toBe("\x1b[<0;1;2M");
    cols = 37;
    core.resize(cols, 15, cellWidth, cellHeight);
    expect(mouse(304, 140, 4, 305)).toBe("\x1b[<0;37;8M");
    expect(mouse(500, 140, 4, 305, "release")).toBe("\x1b[<0;37;8m");
    core.write("\x1b[?1016h");
    expect(mouse(218.5, 22, 4.5)).toBe("\x1b[<0;215;17M");
    cols = 160;
    core.resize(cols, 15, cellWidth, cellHeight);
    core.write("\x1b[?1002;1006;1016l\x1b[?1000h");
    expect(report(4 + 99.5 * cellWidth, 140, 4, 1261)).toEqual({
      data: "\x1b[M \x84(",
      binary: true,
    });
  });
});
