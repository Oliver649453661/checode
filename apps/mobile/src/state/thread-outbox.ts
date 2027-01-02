import { appAtomRegistry } from "./atom-registry";
import { createThreadOutboxManager } from "./thread-outbox-manager";
import type { QueuedThreadMessage } from "./thread-outbox-model";
import { expoThreadOutboxStorage, flushThreadOutboxWrites } from "./thread-outbox-storage";

export * from "./thread-outbox-model";

export const threadOutboxManager = createThreadOutboxManager({
  registry: appAtomRegistry,
  storage: expoThreadOutboxStorage,
});

/** Drain queued mutations too; optimistic publication precedes the durable file write. */
export async function flushThreadOutbox(): Promise<void> {
  await threadOutboxManager.serialize(async () => {});
  await flushThreadOutboxWrites();
}

export function enqueueThreadOutboxMessage(message: QueuedThreadMessage): Promise<void> {
  return threadOutboxManager.enqueue(message);
}

export const confirmThreadOutboxMessageQueued = threadOutboxManager.confirmQueued;

/** Returns false if removed or if expectedRevision differs from threadOutboxRevision; otherwise rewrites the message. */
export const updateThreadOutboxMessage = threadOutboxManager.update;

/** Changes the message as it is when its turn comes; false when it is gone or `change` returns null. */
export const modifyThreadOutboxMessage = threadOutboxManager.modify;

export const threadOutboxRevision = threadOutboxManager.revisionOf;

// Removal needs draft-state ownership to release files; keep that dependency outside this module.
