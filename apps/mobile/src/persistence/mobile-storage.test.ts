import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { beforeEach, vi } from "vite-plus/test";

const { values, getItemAsync, setItemAsync, uuidv4 } = vi.hoisted(() => {
  const values = new Map<string, string>();
  return {
    values,
    getItemAsync: vi.fn(async (key: string) => {
      const value = values.get(key) ?? null;
      await Promise.resolve();
      return value;
    }),
    setItemAsync: vi.fn(async (key: string, value: string) => {
      values.set(key, value);
    }),
    uuidv4: vi.fn(),
  };
});

vi.mock("expo-secure-store", () => ({ getItemAsync, setItemAsync }));
vi.mock("expo-crypto", () => ({ randomUUID: uuidv4 }));

import "../lib/uuid";

import * as MobileSecureStorage from "./mobile-secure-storage";
import * as MobileStorage from "./mobile-storage";

const deviceIdKey = "checode.agent-awareness.device-id";
const makeStorage = MobileStorage.make().pipe(Effect.provide(MobileSecureStorage.layer));

beforeEach(() => {
  values.clear();
  vi.clearAllMocks();
  let generated = 0;
  uuidv4.mockImplementation(() => `generated-device-${++generated}`);
});

describe("mobile device identity", () => {
  it.effect("consumes launch reads once and ignores failed or superseded results", () =>
    Effect.gen(function* () {
      const {
        ANALYTICS_DEVICE_ID_KEY: id,
        CONNECTION_CATALOG_KEY: catalog,
        DPOP_PROOF_KEY_STORAGE_KEY: proof,
      } = MobileSecureStorage;
      values.set(id, "original");
      values.set(proof, "proof");
      getItemAsync.mockRejectedValueOnce(new Error("locked"));
      MobileSecureStorage.startLaunchReads();
      expect(setItemAsync).not.toHaveBeenCalled();
      const store = yield* MobileSecureStorage.MobileSecureStorage;
      values.set(catalog, "recovered");
      expect(yield* store.getItem(catalog)).toBe("recovered");
      expect(yield* store.getItem(proof)).toBe("proof");
      expect(getItemAsync).toHaveBeenCalledTimes(4);
      yield* store.setItem(id, "changed");
      expect(yield* store.getItem(id)).toBe("changed");
      values.set(proof, "next");
      expect(yield* store.getItem(proof)).toBe("next");
    }).pipe(Effect.provide(MobileSecureStorage.layer)),
  );

  it.effect("concurrent first-use callers share one persisted device identity", () =>
    Effect.gen(function* () {
      const storage = yield* makeStorage;
      const deviceIds = yield* Effect.all(
        [storage.loadOrCreateAgentAwarenessDeviceId, storage.loadOrCreateAgentAwarenessDeviceId],
        { concurrency: "unbounded" },
      );

      expect(deviceIds).toEqual(["generated-device-1", "generated-device-1"]);
      expect(yield* storage.loadAgentAwarenessDeviceId).toBe(deviceIds[0]);
      expect(values.get(deviceIdKey)).toBe(deviceIds[0]);
      expect(uuidv4).toHaveBeenCalledTimes(1);
      expect(setItemAsync).toHaveBeenCalledTimes(1);
    }),
  );

  // regression: #18837 serialize initial device identity creation
  it.effect("reuses an existing device identity without generating or writing", () =>
    Effect.gen(function* () {
      values.set(deviceIdKey, "existing-device");
      values.set("checode.analytics.device-id", "analytics");
      const storage = yield* makeStorage;

      expect(yield* storage.loadOrCreateAgentAwarenessDeviceId).toBe("existing-device");
      const load = storage.loadOrCreateAnalyticsDeviceId;
      getItemAsync.mockRejectedValueOnce(new Error("temporarily unavailable"));
      expect(yield* Effect.isFailure(load)).toBe(true);
      const ids = yield* Effect.all([load, load], { concurrency: "unbounded" });
      expect(ids).toEqual(["analytics", "analytics"]);
      expect(getItemAsync).toHaveBeenCalledTimes(3);
      expect(uuidv4).not.toHaveBeenCalled();
      expect(setItemAsync).not.toHaveBeenCalled();
    }),
  );
});
