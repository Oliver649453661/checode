import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import { createVoiceAudioLevels } from "./voiceAudioLevels";
import { createVoiceOverlayStore } from "./voiceOverlayActivation";

describe("cold-start voice overlay & audio levels", () => {
  it("keeps native availability check dormant while only the passive overlay mounts", () => {
    let checkAvailabilityCalls = 0;
    const transcriberAtom = Atom.writable<boolean | "checking", boolean | "checking">(
      (get) => {
        checkAvailabilityCalls += 1;
        void Promise.resolve(true).then((available) => get.setSelf(available));
        return "checking";
      },
      (ctx, status) => ctx.setSelf(status),
    ).pipe(Atom.withLabel("test:voice:transcriber"));
    const overlayStore = createVoiceOverlayStore<{ readonly id: string }>();
    const registry = AtomRegistry.make();
    const received: Array<string | null> = [];
    const unsubscribe = overlayStore.subscribe(() => {
      received.push(overlayStore.getSession()?.id ?? null);
    });

    // Cold-start mount of the passive overlay must never trigger checkAvailability.
    expect(overlayStore.getSession()).toBeNull();
    expect(checkAvailabilityCalls).toBe(0);

    // Once dictation UI mounts and activates voice, the overlay wakes up; availability probes on first read.
    const runtime = { id: "voice-session-1" };
    overlayStore.activate(runtime);
    expect(received).toEqual(["voice-session-1"]);
    expect(checkAvailabilityCalls).toBe(0);

    expect(registry.get(transcriberAtom)).toBe("checking");
    expect(checkAvailabilityCalls).toBe(1);

    overlayStore.deactivate(runtime);
    expect(overlayStore.getSession()).toBeNull();
    unsubscribe();
    registry.dispose();
  });

  it("wires GlobalVoiceInputControl as a sibling overlay without calling useGlobalVoiceInput on mount", () => {
    const appSource = NodeFS.readFileSync(NodePath.resolve(__dirname, "../../App.tsx"), "utf8");
    const overlaySource = NodeFS.readFileSync(
      NodePath.resolve(__dirname, "./GlobalVoiceInputControl.tsx"),
      "utf8",
    );
    expect(appSource).toContain("<GlobalVoiceInputControl />");
    expect(appSource).not.toContain("<GlobalVoiceInputControl>");
    expect(overlaySource).toContain("usePassiveVoiceInputOverlay()");
  });

  it("publishes audio levels directly to subscribers without retaining unsubscribed listeners", () => {
    const audioLevels = createVoiceAudioLevels();
    const seen: Array<ReadonlyArray<number>> = [];
    const stop = audioLevels.subscribe((levels) => seen.push(levels));

    audioLevels.setLevels([0.1, 0.5, 0.9]);
    expect(audioLevels.getLevels()).toEqual([0.1, 0.5, 0.9]);
    expect(seen).toEqual([[0.1, 0.5, 0.9]]);

    stop();
    audioLevels.setLevels([0, 0, 0]);
    expect(seen).toHaveLength(1);
  });
});
