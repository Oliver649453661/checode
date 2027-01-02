import { Debouncer } from "@tanstack/react-pacer";
import type { EnvironmentId } from "@cheche/contracts";
import { clampHtmlRenderFitHeight } from "@cheche/shared/htmlRender";
import * as Schema from "effect/Schema";

import { readLocalStorageValue, writeLocalStorageValue } from "~/hooks/useLocalStorage";

const STORAGE_KEY = "checode:html-render-heights:v1";
const MAX_MEASUREMENTS = 200;
const Measurements = Schema.Array(Schema.Tuple([Schema.String, Schema.Int]));

let cache: Map<string, number> | null = null;
const pending = new Map<string, number>();

function ensureCache(): Map<string, number> {
  if (cache !== null) return cache;
  const saved = readLocalStorageValue(STORAGE_KEY, [], Measurements);
  cache = new Map(saved.slice(-MAX_MEASUREMENTS));
  for (const [key, height] of pending) {
    cache.delete(key);
    cache.set(key, height);
  }
  while (cache.size > MAX_MEASUREMENTS) {
    cache.delete(cache.keys().next().value!);
  }
  return cache;
}

function flush() {
  if (pending.size === 0) return;
  let updated = false;
  try {
    writeLocalStorageValue(
      STORAGE_KEY,
      (saved) => {
        updated = true;
        return [...saved.filter(([key]) => !pending.has(key)), ...pending].slice(-MAX_MEASUREMENTS);
      },
      [],
      Measurements,
      { keepRejected: true },
    );
  } catch {
    return;
  }
  if (!updated) return;
  const persisted = new Map(readLocalStorageValue(STORAGE_KEY, [], Measurements));
  for (const [key, height] of pending) {
    if (persisted.get(key) !== height) return;
  }
  pending.clear();
}

const save = new Debouncer(flush, { wait: 500 });

export function renderHeightKey(environmentId: EnvironmentId, attachmentId: string, width: number) {
  return JSON.stringify([environmentId, attachmentId, Math.round(width)]);
}

export function rememberRenderHeight(key: string, height: number) {
  if (!Number.isFinite(height)) return;
  const clamped = clampHtmlRenderFitHeight(height);
  const entries = ensureCache();
  entries.delete(key);
  entries.set(key, clamped);
  if (entries.size > MAX_MEASUREMENTS) entries.delete(entries.keys().next().value!);
  pending.delete(key);
  pending.set(key, clamped);
  if (pending.size > MAX_MEASUREMENTS) pending.delete(pending.keys().next().value!);
  if (typeof window !== "undefined") {
    window.addEventListener("pagehide", flush, { once: true });
  }
  save.maybeExecute();
}

export function readRenderHeight(key: string): number | undefined {
  return pending.get(key) ?? ensureCache().get(key);
}
