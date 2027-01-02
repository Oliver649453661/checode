import { describe, expect, it } from "vite-plus/test";

import {
  EnvironmentId,
  retainTerminalSnapshotHistory,
  terminalSequenceStateAfter,
  TerminalSessionSnapshot,
  ThreadId,
} from "@cheche/contracts";

import {
  applyTerminalAttachStreamEvent,
  applyTerminalMetadataStreamEvent,
  combineTerminalSessionState,
  EMPTY_TERMINAL_BUFFER_STATE,
  INITIAL_TERMINAL_OUTPUT_CURSOR,
  nextTerminalAttachSeedState,
  readTerminalOutputUpdate,
  terminalOutputText,
  type TerminalBufferState,
} from "./terminalSession.ts";

const TARGET = {
  environmentId: EnvironmentId.make("env-local"),
  threadId: ThreadId.make("thread-1"),
  terminalId: "term-1",
} as const;

const BASE_SNAPSHOT: TerminalSessionSnapshot = {
  threadId: TARGET.threadId,
  terminalId: TARGET.terminalId,
  cwd: "/repo",
  worktreePath: null,
  status: "running",
  pid: 123,
  history: "hello",
  exitCode: null,
  exitSignal: null,
  label: "Terminal 1",
  updatedAt: "2026-04-01T00:00:00.000Z",
};

const snapshot = (
  state: TerminalBufferState,
  overrides: Partial<TerminalSessionSnapshot> = {},
  maxBytes?: number,
) =>
  applyTerminalAttachStreamEvent(
    state,
    { type: "snapshot", snapshot: { ...BASE_SNAPSHOT, ...overrides } },
    maxBytes,
  );

const output = (
  state: TerminalBufferState,
  data: string,
  options: { readonly maxBytes?: number; readonly sequence?: number } = {},
) =>
  applyTerminalAttachStreamEvent(
    state,
    {
      type: "output",
      threadId: TARGET.threadId,
      terminalId: TARGET.terminalId,
      data,
      ...(options.sequence === undefined ? {} : { sequence: options.sequence }),
    },
    options.maxBytes,
  );

describe("terminal session reducers", () => {
  it.each([
    {
      title: "zero-byte attach budget",
      history: "\u001b]0;Build ",
      budget: 0,
      chunks: ["progress", "\u0007"],
      attach: true,
    },
    {
      title: "title cut during observe",
      history: "\u001b]0;Build ",
      budget: 2,
      chunks: ["progress", "\u0007"],
      attach: false,
    },
    {
      title: "split surrogate in a cut DCS",
      history: "\u001bP" + "中".repeat(2_000) + "\ud83d",
      budget: 4_096,
      chunks: ["\ude00"],
      attach: true,
    },
    {
      title: "CSI omitted after replayable history",
      history: "before\n",
      budget: 8_192,
      chunks: ["C"],
      attach: false,
      historySequenceState: terminalSequenceStateAfter(0, "\u001b[20"),
    },
    {
      title: "SGR replacing an omitted OSC",
      history: "before\n",
      budget: 8_192,
      chunks: ["progress", "\u001b[31m"],
      attach: false,
      historySequenceState: terminalSequenceStateAfter(0, "\u001b]0;title"),
      escapeReplay: "\u001b[31m",
    },
    {
      title: "split string terminator after an omitted OSC",
      history: "before\n",
      budget: 8_192,
      chunks: ["progress", "\u001b", "\\"],
      attach: false,
      historySequenceState: terminalSequenceStateAfter(0, "\u001b]0;title"),
    },
  ])(
    "skips a continuation after $title",
    ({ history, budget, chunks, attach, historySequenceState, escapeReplay }) => {
      const clientBudget = attach ? 8_192 : budget;
      let state = snapshot(
        EMPTY_TERMINAL_BUFFER_STATE,
        attach ? retainTerminalSnapshotHistory(history, budget) : { history, historySequenceState },
        clientBudget,
      );
      const initial = readTerminalOutputUpdate(state.output, INITIAL_TERMINAL_OUTPUT_CURSOR);
      const replayed = historySequenceState === undefined ? "" : history;
      expect(initial).toMatchObject({ type: "reset", data: replayed });
      let cursor = initial.cursor;
      for (const data of [...chunks, "ok"]) {
        state = output(state, data, { maxBytes: clientBudget });
        const update = readTerminalOutputUpdate(state.output, cursor);
        expect("data" in update ? update.data : "").toBe(
          data === "ok" || data === escapeReplay ? data : "",
        );
        cursor = update.cursor;
      }
      expect(terminalOutputText(state.output)).toBe(replayed + (escapeReplay ?? "") + "ok");
    },
  );

  it("prefers live attach status over stale metadata after the attach stream starts", () => {
    const summary = applyTerminalMetadataStreamEvent([], {
      type: "snapshot",
      terminals: [
        {
          threadId: BASE_SNAPSHOT.threadId,
          terminalId: BASE_SNAPSHOT.terminalId,
          cwd: BASE_SNAPSHOT.cwd,
          worktreePath: BASE_SNAPSHOT.worktreePath,
          status: "running",
          pid: BASE_SNAPSHOT.pid,
          exitCode: BASE_SNAPSHOT.exitCode,
          exitSignal: BASE_SNAPSHOT.exitSignal,
          updatedAt: BASE_SNAPSHOT.updatedAt,
          hasRunningSubprocess: false,
          label: BASE_SNAPSHOT.label,
        },
      ],
    })[0]!;
    const attached = applyTerminalAttachStreamEvent(EMPTY_TERMINAL_BUFFER_STATE, {
      type: "error",
      threadId: TARGET.threadId,
      terminalId: TARGET.terminalId,
      message: "Terminal disconnected.",
    });

    expect(combineTerminalSessionState(summary, attached)).toMatchObject({
      status: "error",
      error: "Terminal disconnected.",
      version: 1,
    });
  });

  it("follows the shared PTY grid from snapshots and activity without disturbing output", () => {
    const attached = snapshot(nextTerminalAttachSeedState(), { cols: 130, rows: 15 });
    const activity = {
      type: "activity",
      threadId: TARGET.threadId,
      terminalId: TARGET.terminalId,
      hasRunningSubprocess: false,
      label: "Terminal 1",
    } as const;
    const narrowed = applyTerminalAttachStreamEvent(attached, { ...activity, cols: 54, rows: 15 });
    const unchanged = applyTerminalAttachStreamEvent(
      applyTerminalAttachStreamEvent(narrowed, activity),
      { ...activity, cols: 54, rows: 15 },
    );

    expect(attached.grid).toEqual({ cols: 130, rows: 15 });
    expect(narrowed).toEqual({ ...attached, grid: { cols: 54, rows: 15 } });
    expect(unchanged).toBe(narrowed);
  });

  it("does not retain the tail of a control sequence whose introducer was trimmed", () => {
    for (const [history, maxBytes, replayable] of [
      ["prefix\u001b[31mOK", 6, /^(?:[a-z]*\u001b\[31mOK|O?K?)$/],
      ["prefix\u001b]0;HIDDEN\u0007OK", 10, /^(?:[a-z]*\u001b\]0;HIDDEN\u0007OK|O?K?)$/],
    ] as const) {
      expect(
        terminalOutputText(snapshot(EMPTY_TERMINAL_BUFFER_STATE, { history }, maxBytes).output),
      ).toBe("OK");

      let live = snapshot(EMPTY_TERMINAL_BUFFER_STATE, { history: "" }, maxBytes);
      const readers = [{ cursor: INITIAL_TERMINAL_OUTPUT_CURSOR, written: "" }];
      for (const data of history) {
        live = output(live, data, { maxBytes });
        readers.push({ cursor: INITIAL_TERMINAL_OUTPUT_CURSOR, written: "" });
        for (const reader of readers) {
          const update = readTerminalOutputUpdate(live.output, reader.cursor);
          if (update.type === "reset") reader.written = update.data;
          if (update.type === "append") reader.written += update.data;
          reader.cursor = update.cursor;
        }
      }
      expect(readers[0]!.written).toBe(history);
      for (const reader of readers) expect(reader.written).toMatch(replayable);
      expect(terminalOutputText(live.output)).toBe("OK");
    }
  });

  it("delivers all output when several events arrive before a renderer reads", () => {
    const initial = snapshot(EMPTY_TERMINAL_BUFFER_STATE);
    const cursor = readTerminalOutputUpdate(initial.output, INITIAL_TERMINAL_OUTPUT_CURSOR).cursor;
    const state = [" one", " two", " three"].reduce((acc, data) => output(acc, data), initial);
    const update = readTerminalOutputUpdate(state.output, cursor);
    expect(update).toMatchObject({ type: "append", data: " one two three" });
    expect(readTerminalOutputUpdate(state.output, update.cursor).type).toBe("none");
  });

  it("bounds historical chunk inspection when reading new tail output", () => {
    let state = snapshot(EMPTY_TERMINAL_BUFFER_STATE, { history: "" });
    for (let index = 0; index < 512; index += 1) state = output(state, "history\r\n");
    const cursor = readTerminalOutputUpdate(state.output, INITIAL_TERMINAL_OUTPUT_CURSOR).cursor;
    const next = output(state, "latest\r\n");
    let historicalChunkReads = 0;
    const chunks = next.output.chunks.map((chunk, index) =>
      index < state.output.chunks.length
        ? {
            ...chunk,
            get startOffset() {
              historicalChunkReads += 1;
              return chunk.startOffset;
            },
          }
        : chunk,
    );

    expect(readTerminalOutputUpdate({ ...next.output, chunks }, cursor)).toMatchObject({
      type: "append",
      data: "latest\r\n",
    });
    expect(historicalChunkReads).toBeLessThanOrEqual(2);
  });

  it("preserves the byte-limited tail and resets a cursor before a partially trimmed chunk", () => {
    const initial = snapshot(EMPTY_TERMINAL_BUFFER_STATE, { history: "" });
    const staleCursor = readTerminalOutputUpdate(
      initial.output,
      INITIAL_TERMINAL_OUTPUT_CURSOR,
    ).cursor;
    const first = output(initial, "hello");
    const caughtUpCursor = readTerminalOutputUpdate(first.output, staleCursor).cursor;
    const state = output(first, " world", { maxBytes: 8 });

    expect(readTerminalOutputUpdate(state.output, caughtUpCursor)).toMatchObject({
      type: "append",
      data: " world",
    });
    expect(readTerminalOutputUpdate(state.output, staleCursor)).toMatchObject({
      type: "reset",
      data: "lo world",
    });
    expect(state.output.retainedBytes).toBe(8);
  });

  it("resets for repeated snapshots and restart even when output text repeats, and erases on clear", () => {
    let state = snapshot(EMPTY_TERMINAL_BUFFER_STATE);
    let cursor = readTerminalOutputUpdate(state.output, INITIAL_TERMINAL_OUTPUT_CURSOR).cursor;
    const attachedGeneration = state.output.generation;
    state = snapshot(state);
    const repeated = readTerminalOutputUpdate(state.output, cursor);
    expect(repeated).toMatchObject({ type: "reset", data: "hello" });
    expect(state.version).toBe(2);
    expect(state.output.generation).not.toBe(attachedGeneration);
    cursor = repeated.cursor;

    state = applyTerminalAttachStreamEvent(state, {
      type: "cleared",
      threadId: TARGET.threadId,
      terminalId: TARGET.terminalId,
    });
    const erase = "\u001b[H\u001b[2J\u001b[3J";
    const cleared = readTerminalOutputUpdate(state.output, cursor);
    expect(cleared).toMatchObject({ type: "append", data: erase });
    expect(readTerminalOutputUpdate(state.output, INITIAL_TERMINAL_OUTPUT_CURSOR)).toMatchObject({
      type: "reset",
      data: `hello${erase}`,
    });
    expect(terminalOutputText(state.output)).toBe("");
    expect(terminalOutputText(output(state, "next").output)).toBe("next");

    state = applyTerminalAttachStreamEvent(state, {
      type: "restarted",
      threadId: TARGET.threadId,
      terminalId: TARGET.terminalId,
      snapshot: BASE_SNAPSHOT,
    });
    expect(readTerminalOutputUpdate(state.output, cleared.cursor)).toMatchObject({
      type: "reset",
      data: "hello",
    });
    expect(state.lifecycleVersion).toBe(2);
  });

  it("does not reuse a renderer cursor when a fresh attach has matching counters", () => {
    const first = snapshot(nextTerminalAttachSeedState());
    const cursor = readTerminalOutputUpdate(first.output, INITIAL_TERMINAL_OUTPUT_CURSOR).cursor;
    const next = snapshot(nextTerminalAttachSeedState(), { history: "other" });
    expect(next.output.resetVersion).toBe(first.output.resetVersion);
    expect(next.output.nextOffset).toBe(first.output.nextOffset);
    expect(readTerminalOutputUpdate(next.output, cursor)).toMatchObject({
      type: "reset",
      data: "other",
    });
    expect(next.lifecycleVersion).toBe(0);
  });

  it("appends every unread character across a compaction boundary", () => {
    let state = snapshot(EMPTY_TERMINAL_BUFFER_STATE, { history: "" });
    let cursor = readTerminalOutputUpdate(state.output, INITIAL_TERMINAL_OUTPUT_CURSOR).cursor;
    const writes = Array.from({ length: 1200 }, (_, index) => ["x", "é", "界", "🙂"][index % 4]!);
    for (const [index, data] of writes.entries()) {
      state = output(state, data);
      if (index === 99) cursor = readTerminalOutputUpdate(state.output, cursor).cursor;
    }
    expect(readTerminalOutputUpdate(state.output, cursor)).toMatchObject({
      type: "append",
      data: writes.slice(100).join(""),
    });
  });

  it("appends incremental snapshots without resetting output generation or lifecycleVersion", () => {
    let state = snapshot(nextTerminalAttachSeedState(), {
      sessionGeneration: "gen-1",
      sequence: 1,
    });
    const outputGeneration = state.output.generation;
    let cursor = readTerminalOutputUpdate(state.output, INITIAL_TERMINAL_OUTPUT_CURSOR).cursor;

    const caughtUp = snapshot(state, {
      history: "",
      incremental: true,
      sessionGeneration: "gen-1",
      sequence: 1,
    });
    expect(caughtUp.output).toBe(state.output);
    expect(readTerminalOutputUpdate(caughtUp.output, cursor).type).toBe("none");
    expect(caughtUp.attachGeneration).toBe(2);
    expect(caughtUp.lifecycleVersion).toBe(0);

    state = snapshot(caughtUp, {
      history: " world",
      incremental: true,
      sessionGeneration: "gen-1",
      sequence: 3,
    });
    const appended = readTerminalOutputUpdate(state.output, cursor);
    expect(appended).toMatchObject({ type: "append", data: " world" });
    expect(state.output.generation).toBe(outputGeneration);
    expect(state.attachGeneration).toBe(3);
    expect(state.lifecycleVersion).toBe(0);
    expect(state.lastSequence).toBe(3);
    cursor = appended.cursor;

    expect(output(state, " world", { sequence: 3 })).toBe(state);
    const staleIncremental = snapshot(state, {
      history: " world",
      incremental: true,
      sessionGeneration: "gen-1",
      sequence: 2,
    });
    expect(staleIncremental.output).toBe(state.output);
    expect(staleIncremental.lastSequence).toBe(3);
    expect(staleIncremental.attachGeneration).toBe(4);
    expect(terminalOutputText(staleIncremental.output)).toBe("hello world");

    const reset = snapshot(state, {
      history: "fresh",
      incremental: true,
      sessionGeneration: "gen-2",
      sequence: 1,
    });
    expect(readTerminalOutputUpdate(reset.output, cursor)).toMatchObject({
      type: "reset",
      data: "fresh",
    });
    expect(reset.output.generation).not.toBe(outputGeneration);
    expect(reset.lifecycleVersion).toBe(1);
    expect(reset.sessionGeneration).toBe("gen-2");
    expect(reset.lastSequence).toBe(1);

    const cleared = applyTerminalAttachStreamEvent(reset, {
      type: "cleared",
      threadId: TARGET.threadId,
      terminalId: TARGET.terminalId,
      sequence: 2,
    });
    expect(cleared.sessionGeneration).toBeNull();
    expect(cleared.lastSequence).toBeNull();
  });

  it("does not advance lastSequence on activity, exited, or error events", () => {
    const initial = snapshot(nextTerminalAttachSeedState(), {
      sessionGeneration: "gen-1",
      sequence: 2,
      cols: 80,
      rows: 24,
    });
    const sameGrid = applyTerminalAttachStreamEvent(initial, {
      type: "activity",
      threadId: TARGET.threadId,
      terminalId: TARGET.terminalId,
      hasRunningSubprocess: true,
      label: "node",
      sequence: 5,
    });
    expect(sameGrid).toBe(initial);
    expect(sameGrid.lastSequence).toBe(2);

    const resized = applyTerminalAttachStreamEvent(initial, {
      type: "activity",
      threadId: TARGET.threadId,
      terminalId: TARGET.terminalId,
      hasRunningSubprocess: true,
      label: "node",
      cols: 120,
      rows: 30,
      sequence: 6,
    });
    expect(resized.grid).toEqual({ cols: 120, rows: 30 });
    expect(resized.lastSequence).toBe(2);

    const afterOutput = output(resized, " world", { sequence: 4 });
    expect(afterOutput.lastSequence).toBe(4);
    expect(
      applyTerminalAttachStreamEvent(afterOutput, {
        type: "exited",
        threadId: TARGET.threadId,
        terminalId: TARGET.terminalId,
        exitCode: 0,
        exitSignal: null,
        sequence: 7,
      }).lastSequence,
    ).toBe(4);
    expect(
      applyTerminalAttachStreamEvent(afterOutput, {
        type: "error",
        threadId: TARGET.threadId,
        terminalId: TARGET.terminalId,
        message: "boom",
        sequence: 8,
      }).lastSequence,
    ).toBe(4);
  });
});
