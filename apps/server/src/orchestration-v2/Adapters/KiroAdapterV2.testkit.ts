import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderInstanceId } from "@cheche/contracts";
import { KiroSettings } from "@cheche/provider-kiro/settings";
import { resolveSelfInvocation } from "@cheche/shared/nodeRuntime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as TestProviderHost from "@cheche/provider-testing/TestProviderHost";
import * as IdAllocator from "@cheche/provider-core/server/IdAllocator";
import * as ProviderAdapterRegistry from "../ProviderAdapterRegistry.ts";
import type { ProviderReplayGate } from "@cheche/provider-testing/replayGate";
import type { OrchestratorV2ProviderReplayHarness } from "../testkit/ProviderReplayHarness.ts";
import {
  type AcpReplayTranscript,
  AcpReplayTranscriptDecodeError,
  decodeAcpReplayTranscript,
  makeAcpReplayCompletenessAssertion,
  makeAcpReplayRuntime,
} from "./AcpAdapterV2.testkit.ts";
import { KIRO_PROVIDER, makeKiroAdapterV2 } from "@cheche/provider-kiro/testing";

const KIRO_REPLAY_SETTINGS = Schema.decodeSync(KiroSettings)({ enabled: true });

const openedSession = Schema.is(
  Schema.Struct({
    kind: Schema.Literal("response"),
    method: Schema.Literals(["session/new", "session/fork"]),
    result: Schema.Struct({ sessionId: Schema.String }),
  }),
);
const closingSession = Schema.is(
  Schema.Struct({
    kind: Schema.Literal("request"),
    method: Schema.Literal("session/close"),
    params: Schema.Struct({ sessionId: Schema.String }),
  }),
);

// A fork opens another process while the original is still alive. The recorder places
// both closes at the end. Replay each close on the process that opened the session, and
// keep matching response IDs in the order of the recorded close requests.
function processTranscripts(transcript: AcpReplayTranscript): AcpReplayTranscript[] {
  type Entry = AcpReplayTranscript["entries"][number];
  const segments: Entry[][] = [];
  const owners = new Map<string, Entry[]>();
  const closing: Entry[][] = [];
  let current: Entry[] = [];
  const append = (entries: Entry[], entry: Entry) => {
    if (entries.at(-1)?.type === "runtime_exit") entries.splice(entries.length - 1, 0, entry);
    else entries.push(entry);
  };
  for (const entry of transcript.entries) {
    if (entry.type === "runtime_exit") {
      current.push(entry);
      segments.push(current);
      current = [];
    } else if (entry.type === "expect_outbound" && closingSession(entry.frame)) {
      const owner = owners.get(entry.frame.params.sessionId) ?? current;
      closing.push(owner);
      append(owner, entry);
    } else if (entry.type === "emit_inbound" && entry.label === "response:session/close") {
      append(closing.shift() ?? current, entry);
    } else {
      if (entry.type === "emit_inbound" && openedSession(entry.frame)) {
        owners.set(entry.frame.result.sessionId, current);
      }
      current.push(entry);
    }
  }
  if (current.length > 0) segments.push(current);
  return segments.map((entries) => ({ ...transcript, entries }));
}

function layerKiroProviderAdapterRegistryReplay(
  transcript: AcpReplayTranscript,
  options: { readonly replayGate?: ProviderReplayGate } = {},
) {
  const layerHost = TestProviderHost.layer().pipe(
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

  return ProviderAdapterRegistry.layerFromAdaptersEffect(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const replayDir = yield* fileSystem
        .makeTempDirectoryScoped({
          prefix: `che-orchestration-v2-kiro-replay-${transcript.scenario}-`,
        })
        .pipe(Effect.orDie);
      const scriptPath = yield* path
        .fromFileUrl(new URL("../../../scripts/acp-replay-agent.ts", import.meta.url))
        .pipe(Effect.orDie);
      const recordings = processTranscripts(transcript).map((recording, index) => {
        const statusPath = path.join(replayDir, `status-${index}.json`);
        return {
          makeRuntime: makeAcpReplayRuntime({
            transcript: recording,
            statusPath,
            scriptPath,
            childProcessSpawner,
            fileSystem,
            ...(options.replayGate === undefined ? {} : { replayGate: options.replayGate }),
          }),
          check: makeAcpReplayCompletenessAssertion(fileSystem, statusPath, recording),
        };
      });
      let next = 0;
      yield* Effect.addFinalizer(() =>
        Effect.forEach(recordings, ({ check }) => check, { discard: true }).pipe(Effect.orDie),
      );
      const adapter = yield* makeKiroAdapterV2({
        instanceId: ProviderInstanceId.make("kiro"),
        settings: KIRO_REPLAY_SETTINGS,
        environment: {},
        selfInvocation: yield* resolveSelfInvocation(),
        makeRuntime: (input) =>
          Effect.suspend(() => {
            const recording = recordings[next++];
            return recording === undefined
              ? Effect.die(new Error("Unexpected extra Kiro replay process"))
              : recording.makeRuntime(input);
          }),
      });
      return [adapter];
    }),
  ).pipe(
    Layer.provide(
      Layer.mergeAll(layerHost, NodeServices.layer, NodeCrypto.layer, IdAllocator.layer),
    ),
    // Held inbound lines must not outlive the scenario and wedge teardown.
    Layer.merge(
      Layer.effectDiscard(
        Effect.addFinalizer(() => Effect.sync(() => options.replayGate?.releaseAll())),
      ),
    ),
  );
}

export const KiroOrchestratorReplayHarness: OrchestratorV2ProviderReplayHarness<
  AcpReplayTranscript,
  AcpReplayTranscriptDecodeError
> = {
  driver: KIRO_PROVIDER,
  decodeTranscript: (transcript) => decodeAcpReplayTranscript(transcript, KIRO_PROVIDER),
  makeProviderAdapterRegistryLayer: layerKiroProviderAdapterRegistryReplay,
};
