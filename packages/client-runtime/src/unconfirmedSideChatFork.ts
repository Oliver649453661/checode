import { CommandId, type ScopedThreadRef, ThreadId } from "@cheche/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const UnconfirmedSideChatFork = Schema.fromJsonString(
  Schema.Struct({ targetThreadId: ThreadId, commandId: CommandId }),
);
export type UnconfirmedSideChatFork = typeof UnconfirmedSideChatFork.Type;
const decode = Schema.decodeOption(UnconfirmedSideChatFork);
const encode = Schema.encodeSync(UnconfirmedSideChatFork);

// Doubling from one second, so a storage outage of about 17 minutes is ridden out.
const MAX_DELAYED_REMOVAL_RETRIES = 10;

/** Key-value storage that outlives a reload or restart; any call may throw. */
export interface UnconfirmedSideChatForkStorage {
  readonly getItem: (key: string) => string | null;
  readonly setItem: (key: string, value: string) => void;
  readonly removeItem: (key: string) => void | Promise<void>;
}

/** A side chat that has a run or a message already belongs to someone; it is not resent. */
export const sideChatHasStarted = (shell: {
  readonly latestRun: unknown;
  readonly latestUserMessageAt: unknown;
}) => shell.latestRun !== null || shell.latestUserMessageAt !== null;

/**
 * Per parent thread, the fork a side chat start sent without learning whether it landed. The next
 * start resends the same command, so a fork the server made is reused instead of doubled.
 * Storage carries it across a reload; what this run wrote wins, so storage that fails partway
 * cannot bring back an older record.
 */
export function makeUnconfirmedSideChatForks(storage: () => UnconfirmedSideChatForkStorage) {
  const written = new Map<string, UnconfirmedSideChatFork | null>();
  const removing = new Map<string, Promise<void>>();
  const keyOf = (parent: ScopedThreadRef) =>
    `checode.side-chat-unconfirmed-fork.${parent.environmentId}.${parent.threadId}`;

  const persist = (key: string, removalRetries = 0): void => {
    const fork = written.get(key) ?? null;
    // A cleared fork left in storage would come back after a restart.
    const retryRemoval = () => {
      if (removalRetries === 0) return persist(key, 1);
      if (removalRetries > MAX_DELAYED_REMOVAL_RETRIES) return;
      // @effect-diagnostics-next-line globalTimers:off - Clients call this outside an Effect runtime.
      setTimeout(
        () => {
          if (written.get(key) === null && !removing.has(key)) persist(key, removalRetries + 1);
        },
        1_000 * 2 ** (removalRetries - 1),
      );
    };
    try {
      if (fork !== null) return storage().setItem(key, encode(fork));
      const removal = storage().removeItem(key);
      if (removal === undefined) {
        written.delete(key);
        return;
      }
      // Expo deletes asynchronously. Mask the old value until deletion succeeds, and hold back a
      // newer fork until it settles: the deletion can erase that fork or make storing it throw.
      const settle = (removed: boolean) => {
        removing.delete(key);
        if (written.get(key) !== null) persist(key);
        else if (removed) written.delete(key);
        else retryRemoval();
      };
      removing.set(
        key,
        removal.then(
          () => settle(true),
          () => settle(false),
        ),
      );
    } catch {
      if (fork === null) retryRemoval();
    }
  };

  /** Await before sending `fork`: a pending removal of the same key delays storing it. */
  const write = (
    parent: ScopedThreadRef,
    fork: UnconfirmedSideChatFork | null,
  ): void | Promise<void> => {
    const key = keyOf(parent);
    written.set(key, fork);
    return removing.get(key) ?? persist(key);
  };

  const read = (parent: ScopedThreadRef): UnconfirmedSideChatFork | null => {
    const key = keyOf(parent);
    if (written.has(key)) return written.get(key) ?? null;
    try {
      const stored = storage().getItem(key);
      return stored ? Option.getOrNull(decode(stored)) : null;
    } catch {
      return null;
    }
  };

  /** The stored fork, unless its side chat is known here to have started; that one is dropped. */
  const readReusable = (
    parent: ScopedThreadRef,
    readShell: (targetThreadId: ThreadId) => Parameters<typeof sideChatHasStarted>[0] | null,
  ) => {
    const stored = read(parent);
    if (stored === null) return null;
    const shell = readShell(stored.targetThreadId);
    if (shell === null || !sideChatHasStarted(shell)) return stored;
    write(parent, null);
    return null;
  };

  return { write, readReusable };
}
