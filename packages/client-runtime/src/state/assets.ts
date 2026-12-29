import {
  type AssetCreateUrlInput,
  type AssetCreateUrlResult,
  type AssetImageDimensions,
  AssetResource,
  EnvironmentId,
  type ProjectCloneSnapshot,
  WS_METHODS,
} from "@cheche/contracts";
import { mediaMimeTypeFromExtension } from "@cheche/shared/mediaPreview";
import { isWindowsAbsolutePath } from "@cheche/shared/path";
import {
  getProjectFaviconResourceKey,
  isProjectFaviconFallbackUrl,
} from "@cheche/shared/projectFavicon";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { request } from "../rpc/client.ts";
import type { ProjectFaviconCache, ProjectFaviconTarget } from "../projectFaviconCache.ts";
import { createEnvironmentQueryAtomFamily } from "./runtime.ts";

const ASSET_URL_REFRESH_INTERVAL_MS = 30 * 60_000;
const ASSET_URL_IDLE_TTL_MS = 60 * 60_000;
export const ASSET_URL_MAX_IN_FLIGHT = 6;

export class InvalidAssetCollectionKeyError extends Schema.TaggedError<InvalidAssetCollectionKeyError>()(
  "InvalidAssetCollectionKeyError",
  {
    key: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Invalid asset collection atom key: ${JSON.stringify(this.key)}.`;
  }
}

const decodeAssetCollectionKey = Schema.decodeUnknownSync(
  Schema.Tuple([EnvironmentId, Schema.Array(AssetResource)]),
);

function parseAssetCollectionKey(
  key: string,
): readonly [EnvironmentId, ReadonlyArray<AssetResource>] {
  try {
    return decodeAssetCollectionKey(JSON.parse(key));
  } catch (cause) {
    throw new InvalidAssetCollectionKeyError({ key, cause });
  }
}

export function resolveAssetUrl(httpBaseUrl: string, relativeUrl: string): string | null {
  try {
    return new URL(relativeUrl, httpBaseUrl).toString();
  } catch {
    return null;
  }
}

export const EMPTY_ASSET_URL_ATOM = Atom.make(AsyncResult.initial<never, never>(false)).pipe(
  Atom.withLabel("asset-url:empty"),
);

export type AssetUrlState =
  | { readonly _tag: "Loading" }
  | {
      readonly _tag: "Failure";
      readonly reason?: "missing-file-access";
    }
  | {
      readonly _tag: "Success";
      readonly url: string;
      readonly expiresAt: number;
      readonly sourcePath?: string;
      readonly imageDimensions?: AssetImageDimensions;
      readonly fileRevision?: string;
      readonly mcpAppDocumentProof?: string;
    };

export function blockedAssetUrlState(
  resource: AssetResource | null,
  fileAccess: {
    readonly canReadFiles: boolean;
    readonly isPending: boolean;
    readonly error: string | null;
  },
): AssetUrlState | null {
  if (
    resource === null ||
    fileAccess.canReadFiles ||
    (resource._tag !== "workspace-file" &&
      resource._tag !== "media-file" &&
      resource._tag !== "draft-workspace-file" &&
      !(resource._tag === "native-app-icon" && resource.app._tag === "app-path"))
  ) {
    return null;
  }
  if (fileAccess.isPending) return { _tag: "Loading" };
  return fileAccess.error === null
    ? { _tag: "Failure", reason: "missing-file-access" }
    : { _tag: "Failure" };
}

export function assetUrlStateFromResult(
  result: AsyncResult.AsyncResult<AssetCreateUrlResult, unknown>,
  httpBaseUrl: string | null,
): AssetUrlState {
  if (result._tag === "Failure") return { _tag: "Failure" };
  if (httpBaseUrl === null || result._tag !== "Success") return { _tag: "Loading" };
  const url = resolveAssetUrl(httpBaseUrl, result.value.relativeUrl);
  if (url === null) return { _tag: "Failure" };
  return {
    _tag: "Success",
    url,
    expiresAt: result.value.expiresAt,
    ...(result.value.sourcePath !== undefined ? { sourcePath: result.value.sourcePath } : {}),
    ...(result.value.imageDimensions !== undefined
      ? { imageDimensions: result.value.imageDimensions }
      : {}),
    ...(result.value.fileRevision !== undefined ? { fileRevision: result.value.fileRevision } : {}),
    ...(result.value.mcpAppDocumentProof !== undefined
      ? { mcpAppDocumentProof: result.value.mcpAppDocumentProof }
      : {}),
  };
}

type AssetUrlTarget = {
  readonly environmentId: EnvironmentId;
  readonly input: { readonly resource: AssetResource };
};

const decodeRevisionedAssetUrlKey = Schema.decodeUnknownSync(
  Schema.Tuple([EnvironmentId, AssetResource, Schema.NullOr(Schema.String)]),
);

const isSettled = (result: AsyncResult.AsyncResult<unknown, unknown>) =>
  !AsyncResult.isInitial(result) && !result.waiting;

const KEEP_URL_MIN_LIFE_MS = 5 * 60_000;
const REVISIONED_ASSET_CACHE_MAX_ENTRIES = 512;
const REVISIONED_ASSET_SWEEP_INTERVAL_MS = 60_000;

type AssetUrlResult = AsyncResult.AsyncResult<AssetCreateUrlResult, unknown>;

const isEnvironmentNotRegisteredFailure = (result: AssetUrlResult) => {
  if (result._tag !== "Failure") return false;
  const tag = (Cause.squash(result.cause) as { readonly _tag?: unknown } | null)?._tag;
  return tag === "EnvironmentNotRegisteredError";
};

interface RevisionedAssetUrlOptions {
  readonly now?: () => number;
  readonly maxEntries?: number;
}

interface RevisionedMintRecord {
  readonly revision: string | null;
  updatedAt: number;
}

/**
 * A re-mint signs a new URL even when the file is unchanged, and a new URL reloads the image.
 * Keep the shown URL while the server reports the same file revision and it has time left.
 */
function keepUnchangedFile(shown: AssetUrlResult, next: AssetUrlResult, now: number) {
  if (
    shown._tag !== "Success" ||
    next._tag !== "Success" ||
    next.value.fileRevision === undefined ||
    next.value.fileRevision !== shown.value.fileRevision ||
    shown.value.expiresAt - now <= KEEP_URL_MIN_LIFE_MS
  ) {
    return next;
  }
  const kept = AsyncResult.success(shown.value);
  return next.waiting ? AsyncResult.waiting(kept) : kept;
}

/**
 * The URL is minted per resource and shared across revisions, so reading a
 * different revision (even an earlier one after a revert) re-mints it. An
 * in-flight mint is shared only on first read; after an edit the server must
 * re-read the file, so the re-mint waits for that mint to settle.
 */
export function makeRevisionedAssetUrlFamily(
  createUrl: (
    target: AssetUrlTarget,
  ) => Atom.Atom<AsyncResult.AsyncResult<AssetCreateUrlResult, unknown>>,
  nowOrOptions: (() => number) | RevisionedAssetUrlOptions = Date.now,
) {
  const opts = typeof nowOrOptions === "function" ? { now: nowOrOptions } : nowOrOptions;
  const now = opts.now ?? Date.now;
  const maxEntries = opts.maxEntries ?? REVISIONED_ASSET_CACHE_MAX_ENTRIES;

  // Per-registry records survive unmounted nodes so remounts and rapid revision ticks
  // compare against the last minted revision, bounded by LRU + expiry + env pruning.
  const mintedUnder = new WeakMap<AtomRegistry.AtomRegistry, Map<string, RevisionedMintRecord>>();
  // Also per resource: a new revision builds a new node, which must keep the URL on screen.
  const shownUnder = new WeakMap<AtomRegistry.AtomRegistry, Map<string, AssetUrlResult>>();
  const lastSweepUnder = new WeakMap<AtomRegistry.AtomRegistry, number>();

  const pruneEnvironmentFromMap = <V>(
    map: Map<string, V> | undefined,
    environmentId: EnvironmentId,
  ) => {
    if (map === undefined || map.size === 0) return;
    const prefix = `[${JSON.stringify(environmentId)},`;
    for (const key of map.keys()) {
      if (key.startsWith(prefix)) map.delete(key);
    }
  };

  const pruneEnvironment = (registry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) => {
    pruneEnvironmentFromMap(mintedUnder.get(registry), environmentId);
    pruneEnvironmentFromMap(shownUnder.get(registry), environmentId);
  };

  const touchBounded = <V>(map: Map<string, V>, key: string, value: V) => {
    map.delete(key);
    map.set(key, value);
    while (map.size > maxEntries) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  };

  const maybeSweepExpired = (
    registry: AtomRegistry.AtomRegistry,
    minted: Map<string, RevisionedMintRecord>,
    shown: Map<string, AssetUrlResult>,
    at: number,
  ) => {
    const lastSweep = lastSweepUnder.get(registry);
    if (
      lastSweep !== undefined &&
      at - lastSweep < REVISIONED_ASSET_SWEEP_INTERVAL_MS &&
      minted.size < maxEntries &&
      shown.size < maxEntries
    ) {
      return;
    }
    lastSweepUnder.set(registry, at);
    for (const [entryKey, result] of shown) {
      if (result._tag === "Success" && result.value.expiresAt <= at) {
        shown.delete(entryKey);
        minted.delete(entryKey);
      }
    }
    for (const [entryKey, record] of minted) {
      if (at - record.updatedAt >= ASSET_URL_IDLE_TTL_MS) {
        minted.delete(entryKey);
        shown.delete(entryKey);
      }
    }
  };

  const family = Atom.family((key: string) => {
    const [environmentId, resource, revision] = decodeRevisionedAssetUrlKey(JSON.parse(key));
    const resourceKey = JSON.stringify([environmentId, resource]);
    const query = createUrl({ environmentId, input: { resource } });
    return Atom.transform(
      query,
      (get) => {
        let minted = mintedUnder.get(get.registry);
        if (minted === undefined) {
          minted = new Map();
          mintedUnder.set(get.registry, minted);
        }
        let shownByResource = shownUnder.get(get.registry);
        if (shownByResource === undefined) {
          shownByResource = new Map();
          shownUnder.set(get.registry, shownByResource);
        }
        const initialTime = now();
        maybeSweepExpired(get.registry, minted, shownByResource, initialTime);
        const existing = minted.get(resourceKey);
        if (existing !== undefined) touchBounded(minted, resourceKey, existing);
        const firstRead = existing === undefined;
        let pending = firstRead || existing.revision !== revision;
        const current = get.once(query);
        if (isEnvironmentNotRegisteredFailure(current)) {
          pending = false;
          pruneEnvironment(get.registry, environmentId);
        } else if (pending && (firstRead || isSettled(current))) {
          pending = false;
          touchBounded(minted, resourceKey, { revision, updatedAt: initialTime });
          if (isSettled(current)) get.refresh(query);
        }
        const show = (value: AssetUrlResult, at?: number) => {
          const timestamp = at ?? now();
          if (isEnvironmentNotRegisteredFailure(value)) {
            pruneEnvironment(get.registry, environmentId);
            return value;
          }
          maybeSweepExpired(get.registry, minted, shownByResource, timestamp);
          const previous = shownByResource.get(resourceKey);
          const shown =
            previous === undefined ? value : keepUnchangedFile(previous, value, timestamp);
          touchBounded(shownByResource, resourceKey, shown);
          return shown;
        };
        get.subscribe(query, (value) => {
          const at = now();
          get.setSelf(show(value, at));
          if (!isSettled(value) || isEnvironmentNotRegisteredFailure(value)) return;
          const record = minted.get(resourceKey);
          if (record !== undefined) {
            record.updatedAt = at;
            touchBounded(minted, resourceKey, record);
          }
          if (!pending) return;
          pending = false;
          touchBounded(minted, resourceKey, { revision, updatedAt: at });
          get.refresh(query);
        });
        return show(get.once(query), initialTime);
      },
      { initialValueTarget: query },
      // No idle TTL: each mount rebuilds the node, so a revision read again after
      // another one is compared against the record instead of a cached node.
    ).pipe(Atom.setIdleTTL(0));
  });
  return Object.assign(
    (target: AssetUrlTarget & { readonly revision: string | null }) =>
      family(JSON.stringify([target.environmentId, target.input.resource, target.revision])),
    { pruneEnvironment },
  );
}

export function createAssetEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, E>,
  localMediaEnvironment?: Atom.Atom<{
    readonly environmentId: EnvironmentId;
    readonly httpBaseUrl: string;
  } | null>,
) {
  // A thread with hundreds of images asks for hundreds of URLs at once. Over a slow remote
  // they would all wait on one socket and read as stalled, so each environment gets a few
  // at a time. A query that is interrupted, such as by a new session, gives its slot back.
  const mintLimits = new Map<EnvironmentId, Semaphore.Semaphore>();
  const mint = (environmentId: EnvironmentId, input: AssetCreateUrlInput) => {
    let limit = mintLimits.get(environmentId);
    if (limit === undefined) {
      limit = Semaphore.makeUnsafe(ASSET_URL_MAX_IN_FLIGHT);
      mintLimits.set(environmentId, limit);
    }
    return request(WS_METHODS.assetsCreateUrl, input).pipe(limit.withPermit);
  };
  const execute = Effect.fn("assets.createUrl")(function* (input: AssetCreateUrlInput) {
    const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
    const result = yield* mint(supervisor.target.environmentId, input).pipe(Effect.result);
    if (Result.isSuccess(result)) return result.success;
    const error = result.failure;
    const resource = input.resource;
    const local = localMediaEnvironment
      ? (yield* AtomRegistry.AtomRegistry).get(localMediaEnvironment)
      : null;
    if (
      !local ||
      local.environmentId === supervisor.target.environmentId ||
      !(
        error._tag === "AssetWorkspaceAssetNotFoundError" ||
        error._tag === "AssetWorkspaceAssetInspectionError" ||
        error._tag === "AssetWorkspaceContextNotFoundError"
      ) ||
      resource._tag !== "media-file" ||
      resource.hostOnly ||
      !(resource.path.startsWith("/") || isWindowsAbsolutePath(resource.path)) ||
      mediaMimeTypeFromExtension(resource.path.slice(resource.path.lastIndexOf("."))) === null
    )
      return yield* error;
    const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
    // Map the full cause so retry defects and interruption survive.
    const asset = yield* registry
      .run(local.environmentId, mint(local.environmentId, input))
      .pipe(Effect.catchCause((cause) => Effect.failCause(Cause.map(cause, () => error))));
    return { ...asset, relativeUrl: new URL(asset.relativeUrl, local.httpBaseUrl).href };
  });
  const createUrl = createEnvironmentQueryAtomFamily(runtime, {
    label: "environment-data:assets:create-url",
    execute,
    // Each mint signs a new URL, so a remounted reader reuses its URL until renewal is due.
    staleTimeMs: ASSET_URL_REFRESH_INTERVAL_MS,
    idleTtlMs: ASSET_URL_IDLE_TTL_MS,
    refreshIntervalMs: ASSET_URL_REFRESH_INTERVAL_MS,
    refreshTrigger: ({ input }) =>
      input.resource._tag === "media-file" ? localMediaEnvironment : undefined,
  });
  const createUrlsFamily = Atom.family((key: string) => {
    const [environmentId, resources] = parseAssetCollectionKey(key);
    return Atom.make((get) =>
      resources.map((resource) =>
        get(
          createUrl({
            environmentId,
            input: { resource },
          }),
        ),
      ),
    ).pipe(
      Atom.setIdleTTL(ASSET_URL_IDLE_TTL_MS),
      Atom.withLabel(`environment-data:assets:create-urls:${key}`),
    );
  });

  return {
    createUrl,
    createUrls: (target: {
      readonly environmentId: EnvironmentId;
      readonly resources: ReadonlyArray<AssetResource>;
    }) => createUrlsFamily(JSON.stringify([target.environmentId, target.resources])),
  };
}

/**
 * The resource a project's icon URL is minted for. Refreshing the `createUrl` query for it makes
 * the server resolve the icon again instead of serving a cached answer.
 */
export function projectFaviconResource(cwd: string, path: string | null | undefined) {
  return { _tag: "project-favicon" as const, cwd, ...(path ? { path } : {}) };
}

export function createProjectFaviconUrlAtomFamily(input: {
  readonly imageCache?: ProjectFaviconCache;
  readonly createUrl: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: { readonly resource: AssetResource };
  }) => Atom.Atom<AsyncResult.AsyncResult<AssetCreateUrlResult, unknown>>;
  readonly preparedConnection: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<Option.Option<{ readonly httpBaseUrl: string }>>;
  readonly projectClones?: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<ReadonlyArray<ProjectCloneSnapshot>>;
}) {
  const decodeKey = Schema.decodeUnknownSync(
    Schema.Tuple([EnvironmentId, Schema.String, Schema.NullOr(Schema.String)]),
  );
  const projectClones = input.projectClones;
  const family = Atom.family((key: string) => {
    const [environmentId, cwd, path] = decodeKey(JSON.parse(key));
    const query = input.createUrl({
      environmentId,
      input: { resource: projectFaviconResource(cwd, path) },
    });
    // A cloned project exists before its files do, and the server reports its
    // icon missing until the clone lands. Ask again whenever the clone's phase
    // changes: the first list a client sees may already say done.
    const request = projectClones
      ? query.pipe(
          Atom.makeRefreshOnSignal(
            Atom.make(
              (get) =>
                get(projectClones(environmentId)).find((clone) => clone.destinationPath === cwd)
                  ?.phase ?? null,
            ),
          ),
        )
      : query;
    const resolvedUrl = Atom.make((get): string | null => {
      const result = get(request);
      const connection = get(input.preparedConnection(environmentId));
      const state = assetUrlStateFromResult(
        result,
        Option.isSome(connection) ? connection.value.httpBaseUrl : null,
      );
      return state._tag === "Success" ? state.url : Option.getOrNull(get.self<string | null>());
    }).pipe(Atom.setIdleTTL(ASSET_URL_IDLE_TTL_MS));
    const cache = input.imageCache;
    if (!cache) return resolvedUrl;

    const target = { environmentId, cwd, faviconPath: path };
    const image = Atom.make((get) => {
      get(request);
      const url = get(resolvedUrl);
      return Effect.promise((signal) => cache.resolve(target, url, signal));
    }).pipe(Atom.setIdleTTL(ASSET_URL_IDLE_TTL_MS));

    return Atom.make((get): string | null => {
      const result = get(image);
      if (isProjectFaviconFallbackUrl(get(resolvedUrl))) return null;
      return AsyncResult.getOrElse(result, () => cache.peek(target));
    }).pipe(Atom.setIdleTTL(ASSET_URL_IDLE_TTL_MS));
  });
  return (target: ProjectFaviconTarget) =>
    family(getProjectFaviconResourceKey(target.environmentId, target.cwd, target.faviconPath));
}
