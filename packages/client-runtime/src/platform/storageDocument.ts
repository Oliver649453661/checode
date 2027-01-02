import { EnvironmentId } from "@cheche/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  type ConnectionRegistration,
  ConnectionCredential,
  ConnectionProfile,
} from "../connection/catalog.ts";
import { type ConnectionTarget, PersistedConnectionTarget } from "../connection/model.ts";
import * as TokenStore from "../authorization/tokenStore.ts";
import type { ConnectionTransientError } from "../connection/model.ts";
import * as CredentialStore from "../connection/credentialStore.ts";
import * as ProfileStore from "../connection/profileStore.ts";
import { StoredPullRequestRoutingPermission } from "../connection/pullRequestRoutingPermissions.ts";

export const StoredConnectionCredential = Schema.Struct({
  connectionId: Schema.String,
  credential: ConnectionCredential,
});
export type StoredConnectionCredential = typeof StoredConnectionCredential.Type;

export const ConnectionCatalogDocument = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  targets: Schema.Array(PersistedConnectionTarget),
  profiles: Schema.Array(ConnectionProfile),
  credentials: Schema.Array(StoredConnectionCredential),
  remoteDpopTokens: Schema.Array(TokenStore.RemoteDpopAccessToken),
  // Pull request routing grants. The field name predates the rename and stays, so older and
  // newer clients sharing this document keep reading and revoking the same grants.
  githubRoutingPermissions: Schema.optionalKey(Schema.Array(StoredPullRequestRoutingPermission)),
  disabledEnvironmentIds: Schema.Array(EnvironmentId).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed([])),
  ),
  // Environments removed on this device. Cheche Connect does not add these back by itself.
  removedEnvironmentIds: Schema.optionalKey(Schema.Array(EnvironmentId)),
  pinnedEnvironmentIds: Schema.Array(EnvironmentId).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed([])),
  ),
});
export type ConnectionCatalogDocument = typeof ConnectionCatalogDocument.Type;

export const EMPTY_CONNECTION_CATALOG_DOCUMENT: ConnectionCatalogDocument = Object.freeze({
  schemaVersion: 1,
  targets: [],
  profiles: [],
  credentials: [],
  remoteDpopTokens: [],
  disabledEnvironmentIds: [],
  pinnedEnvironmentIds: [],
});

export function replaceCatalogValue<A>(
  values: ReadonlyArray<A>,
  key: (value: A) => string,
  next: A,
): ReadonlyArray<A> {
  const nextKey = key(next);
  return [...values.filter((value) => key(value) !== nextKey), next];
}

export function removeCatalogValue<A>(
  values: ReadonlyArray<A>,
  key: (value: A) => string,
  removedKey: string,
): ReadonlyArray<A> {
  return values.filter((value) => key(value) !== removedKey);
}

const byConnection = (row: { connectionId: string }) => row.connectionId;
const byEnvironment = (row: { environmentId: EnvironmentId }) => row.environmentId;

/** Both mobile clients persist profiles, credentials and relay tokens in the same catalog. */
export function catalogConnectionStores({
  read,
  update,
}: {
  read: Effect.Effect<ConnectionCatalogDocument, ConnectionTransientError>;
  update: (
    edit: (doc: ConnectionCatalogDocument) => ConnectionCatalogDocument,
  ) => Effect.Effect<void, ConnectionTransientError>;
}) {
  const select = <A>(find: (doc: ConnectionCatalogDocument) => A | undefined) =>
    Effect.map(read, (doc) => Option.fromUndefinedOr(find(doc)));
  const profiles = ProfileStore.make({
    get: (id) => select((doc) => doc.profiles.find((p) => p.connectionId === id)),
    put: (profile) =>
      update((doc) => ({
        ...doc,
        profiles: replaceCatalogValue(doc.profiles, byConnection, profile),
      })),
    remove: (id) =>
      update((doc) => ({ ...doc, profiles: removeCatalogValue(doc.profiles, byConnection, id) })),
  });
  const credentials = CredentialStore.make({
    get: (id) => select((doc) => doc.credentials.find((c) => c.connectionId === id)?.credential),
    put: (connectionId, credential) =>
      update((doc) => ({
        ...doc,
        credentials: replaceCatalogValue(doc.credentials, byConnection, {
          connectionId,
          credential,
        }),
      })),
    remove: (id) =>
      update((doc) => ({
        ...doc,
        credentials: removeCatalogValue(doc.credentials, byConnection, id),
      })),
  });
  const tokens = TokenStore.make({
    get: (id) => select((doc) => doc.remoteDpopTokens.find((t) => t.environmentId === id)),
    put: (token) => update((doc) => putRemoteDpopTokenInCatalog(doc, token)),
    remove: (id) =>
      update((doc) => ({
        ...doc,
        remoteDpopTokens: doc.remoteDpopTokens.filter((t) => t.environmentId !== id),
      })),
  });
  return Context.make(ProfileStore.ConnectionProfileStore, profiles).pipe(
    Context.add(CredentialStore.ConnectionCredentialStore, credentials),
    Context.add(TokenStore.RemoteDpopAccessTokenStore, tokens),
  );
}

function connectionIdOf(target: ConnectionTarget): string | null {
  return target._tag === "BearerConnectionTarget" || target._tag === "SshConnectionTarget"
    ? target.connectionId
    : null;
}

function routeKey(target: ConnectionTarget): string {
  return connectionIdOf(target) ?? target._tag;
}

function removeRouteMetadata(
  document: ConnectionCatalogDocument,
  removed: ReadonlyArray<ConnectionTarget>,
): ConnectionCatalogDocument {
  const connectionIds = new Set(removed.flatMap((target) => connectionIdOf(target) ?? []));
  const relayRemoved = removed.some((target) => target._tag === "RelayConnectionTarget");
  const environmentIds = new Set(removed.map((target) => target.environmentId));
  return {
    ...document,
    profiles: document.profiles.filter((value) => !connectionIds.has(value.connectionId)),
    credentials: document.credentials.filter((value) => !connectionIds.has(value.connectionId)),
    remoteDpopTokens: relayRemoved
      ? document.remoteDpopTokens.filter((value) => !environmentIds.has(value.environmentId))
      : document.remoteDpopTokens,
  };
}

export function catalogRoutes(
  document: ConnectionCatalogDocument,
  environmentId: EnvironmentId,
): ReadonlyArray<PersistedConnectionTarget> {
  return document.targets.filter((target) => target.environmentId === environmentId);
}

/**
 * Records owned by a dropped route go with it; the environment keeps its
 * position in the catalog. An empty list leaves the environment's other records
 * in place; use `removeConnectionFromCatalog` to forget the environment.
 */
export function setRoutesInCatalog(
  document: ConnectionCatalogDocument,
  environmentId: EnvironmentId,
  routes: ReadonlyArray<PersistedConnectionTarget>,
): ConnectionCatalogDocument {
  const kept = new Set(routes.map(routeKey));
  const dropped = catalogRoutes(document, environmentId).filter(
    (target) => !kept.has(routeKey(target)),
  );
  const firstIndex = document.targets.findIndex((target) => target.environmentId === environmentId);
  const others = document.targets.filter((target) => target.environmentId !== environmentId);
  const insertAt = firstIndex === -1 ? others.length : firstIndex;
  return {
    ...removeRouteMetadata(document, dropped),
    targets: [...others.slice(0, insertAt), ...routes, ...others.slice(insertAt)],
  };
}

export function registerConnectionInCatalog(
  document: ConnectionCatalogDocument,
  registration: ConnectionRegistration,
  routes: ReadonlyArray<PersistedConnectionTarget> = [registration.target],
): ConnectionCatalogDocument {
  const environmentId = registration.target.environmentId;
  const routed = setRoutesInCatalog(document, environmentId, routes);
  const next =
    routed.removedEnvironmentIds?.includes(environmentId) === true
      ? {
          ...routed,
          removedEnvironmentIds: routed.removedEnvironmentIds.filter((id) => id !== environmentId),
        }
      : routed;

  if (registration._tag === "RelayConnectionRegistration") return next;
  const { target, profile, credential } = registration;
  return {
    ...next,
    profiles: replaceCatalogValue(next.profiles, byConnection, profile),
    credentials: replaceCatalogValue(next.credentials, byConnection, {
      connectionId: target.connectionId,
      credential,
    }),
  };
}

/** Records the removal, so Cheche Connect discovery does not add the environment back. */
export function removeConnectionFromCatalog(
  document: ConnectionCatalogDocument,
  environmentId: EnvironmentId,
  options?: { readonly preservePin?: boolean },
): ConnectionCatalogDocument {
  const next = setRoutesInCatalog(document, environmentId, []);
  return {
    ...next,
    removedEnvironmentIds: [
      ...(next.removedEnvironmentIds ?? []).filter((id) => id !== environmentId),
      environmentId,
    ],
    remoteDpopTokens: removeCatalogValue(next.remoteDpopTokens, byEnvironment, environmentId),
    disabledEnvironmentIds: next.disabledEnvironmentIds.filter((id) => id !== environmentId),
    pinnedEnvironmentIds: options?.preservePin
      ? next.pinnedEnvironmentIds
      : next.pinnedEnvironmentIds.filter((id) => id !== environmentId),
    ...(next.githubRoutingPermissions && {
      githubRoutingPermissions: removeCatalogValue(
        next.githubRoutingPermissions,
        byEnvironment,
        environmentId,
      ),
    }),
  };
}

export function setConnectionEnabledInCatalog(
  document: ConnectionCatalogDocument,
  environmentId: EnvironmentId,
  enabled: boolean,
): ConnectionCatalogDocument {
  const registered = document.targets.some((target) => target.environmentId === environmentId);
  const without = document.disabledEnvironmentIds.filter((id) => id !== environmentId);
  return {
    ...document,
    disabledEnvironmentIds: registered && !enabled ? [...without, environmentId] : without,
  };
}

export function forgetRemovedConnectionsInCatalog(
  document: ConnectionCatalogDocument,
): ConnectionCatalogDocument {
  if ((document.removedEnvironmentIds ?? []).length === 0) return document;
  return { ...document, removedEnvironmentIds: [] };
}

export function setConnectionPinnedInCatalog(
  document: ConnectionCatalogDocument,
  environmentId: EnvironmentId,
  pinned: boolean,
): ConnectionCatalogDocument {
  const ids = document.pinnedEnvironmentIds;
  if (ids.includes(environmentId) === pinned) return document;
  return {
    ...document,
    pinnedEnvironmentIds: pinned
      ? [...ids, environmentId]
      : ids.filter((id) => id !== environmentId),
  };
}

export function putRemoteDpopTokenInCatalog(
  document: ConnectionCatalogDocument,
  token: TokenStore.RemoteDpopAccessToken,
): ConnectionCatalogDocument {
  const registered = document.targets.some(
    (target) =>
      target._tag === "RelayConnectionTarget" && target.environmentId === token.environmentId,
  );
  if (!registered) {
    return document;
  }
  return {
    ...document,
    remoteDpopTokens: replaceCatalogValue(document.remoteDpopTokens, byEnvironment, token),
  };
}
