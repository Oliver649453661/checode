import {
  type ConnectionCatalogDocument,
  catalogConnectionStores,
  registerConnectionInCatalog,
  forgetRemovedConnectionsInCatalog,
  removeConnectionFromCatalog,
  setConnectionEnabledInCatalog,
  setConnectionPinnedInCatalog,
  setRoutesInCatalog,
  Persistence,
  ThreadTriageOutboxStore,
} from "@cheche/client-runtime/platform";
import {
  type ConnectionTransientError,
  PullRequestRoutingPermissions,
  makePullRequestRoutingPermissions,
} from "@cheche/client-runtime/connection";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { mobileThreadTriageOutboxStore } from "../state/thread-triage-outbox-storage";
import * as CatalogStore from "./catalog-store";

type Operation = Persistence.ConnectionPersistenceError["operation"];
const targetError = (operation: Operation) => (error: ConnectionTransientError) =>
  new Persistence.ConnectionPersistenceError({ operation, message: error.message });

export const layer = Layer.effectContext(
  Effect.gen(function* () {
    const catalog = yield* CatalogStore.make();
    const githubRoutingPermissions = yield* makePullRequestRoutingPermissions({
      read: catalog.read.pipe(Effect.map((document) => document.githubRoutingPermissions ?? [])),
      write: (githubRoutingPermissions) =>
        catalog.update((document) => ({ ...document, githubRoutingPermissions })),
    });

    const list = <A>(op: Operation, read: (doc: ConnectionCatalogDocument) => A) =>
      catalog.read.pipe(Effect.map(read), Effect.mapError(targetError(op)));
    const targetStore = Persistence.ConnectionTargetStore.of({
      list: list("list-targets", (doc) => doc.targets),
      listDisabled: list("list-disabled-targets", (doc) => doc.disabledEnvironmentIds),
      listRemoved: list("list-targets", (doc) => doc.removedEnvironmentIds ?? []),
      listPinned: list("list-pinned-targets", (doc) => doc.pinnedEnvironmentIds),
    });
    const edit =
      <A extends unknown[]>(
        operation: Operation,
        change: (doc: ConnectionCatalogDocument, ...args: A) => ConnectionCatalogDocument,
      ) =>
      (...args: A) =>
        catalog.update((doc) => change(doc, ...args)).pipe(Effect.mapError(targetError(operation)));
    const registrationStore = Persistence.ConnectionRegistrationStore.of({
      register: Effect.fn("Persistence.ConnectionRegistrationStore.register")(
        edit("register-connection", registerConnectionInCatalog),
      ),
      setRoutes: Effect.fn("Persistence.ConnectionRegistrationStore.setRoutes")(
        edit("set-connection-routes", setRoutesInCatalog),
      ),
      remove: Effect.fn("Persistence.ConnectionRegistrationStore.remove")(
        edit("remove-connection", removeConnectionFromCatalog),
      ),
      setEnabled: Effect.fn("Persistence.ConnectionRegistrationStore.setEnabled")(
        edit("set-connection-enabled", setConnectionEnabledInCatalog),
      ),
      forgetRemoved: edit("remove-connection", forgetRemovedConnectionsInCatalog)(),
      setPinned: Effect.fn("Persistence.ConnectionRegistrationStore.setPinned")(
        edit("set-connection-pinned", setConnectionPinnedInCatalog),
      ),
    });
    return catalogConnectionStores(catalog).pipe(
      Context.add(Persistence.ConnectionTargetStore, targetStore),
      Context.add(PullRequestRoutingPermissions, githubRoutingPermissions),
      Context.add(Persistence.ConnectionRegistrationStore, registrationStore),
      Context.add(ThreadTriageOutboxStore, mobileThreadTriageOutboxStore),
    );
  }),
);
