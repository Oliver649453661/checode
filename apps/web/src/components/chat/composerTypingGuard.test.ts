import { describe, expect, it } from "vite-plus/test";
import { createComposerTypingGuardState, updateComposerTypingGuard } from "./composerTypingGuard";

function typing() {
  return updateComposerTypingGuard(
    updateComposerTypingGuard(createComposerTypingGuardState(), { type: "focus" }),
    { type: "type", now: 1000 },
  );
}

describe("composer typing guard", () => {
  it("releases on idle and never re-holds the request", () => {
    let state = updateComposerTypingGuard(typing(), {
      type: "requests",
      requestIds: ["question"],
      now: 1200,
    });
    state = updateComposerTypingGuard(state, { type: "idle" });
    expect([...state.held]).toEqual([]);
    const released = state.held;
    state = updateComposerTypingGuard(state, { type: "idle" });
    expect(state.held).toBe(released);
    state = updateComposerTypingGuard(state, { type: "focus" });
    state = updateComposerTypingGuard(state, { type: "type", now: 2000 });
    state = updateComposerTypingGuard(state, { type: "requests", requestIds: [], now: 2100 });
    state = updateComposerTypingGuard(state, {
      type: "requests",
      requestIds: ["question", "new-question"],
      now: 2200,
    });
    expect([...state.held]).toEqual(["new-question"]);
  });
});
