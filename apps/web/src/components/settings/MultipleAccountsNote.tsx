import type { EnvironmentId, ProviderDriverKind } from "@cheche/contracts";
import { T, Var } from "gt-react";
import { LayersIcon } from "lucide-react";

import { Alert, AlertDescription } from "../ui/alert";

const PROVIDER_NAMES = new Map<
  string,
  { readonly name: string; readonly dirKey: "codex" | "claude" }
>([
  ["codex", { name: "Codex", dirKey: "codex" }],
  ["claudeAgent", { name: "Claude", dirKey: "claude" }],
]);

/** Explains CheCode's automatic per-instance multi-account credential isolation. */
export function MultipleAccountsNote({
  driver,
  instanceId,
}: {
  readonly environmentId: EnvironmentId;
  readonly driver: ProviderDriverKind;
  readonly instanceId?: string;
}) {
  const meta = PROVIDER_NAMES.get(driver);
  if (!meta) return null;
  const accountSlot = instanceId || "account-2";
  const profileDir =
    meta.dirKey === "codex"
      ? `<stateDir>/providers/codex/${accountSlot}/shadow`
      : `<stateDir>/accounts/claude/${accountSlot}`;
  return (
    <Alert variant="info" role="note">
      <LayersIcon aria-hidden />
      <AlertDescription>
        <p>
          {meta.dirKey === "codex" ? (
            <T>
              Multi-account isolation enabled: this <Var>{meta.name}</Var> account uses a shadow
              profile directory (
              <code className="select-text">
                <Var>{profileDir}</Var>
              </code>
              ) so multiple accounts can stay signed in simultaneously and switch mid-thread.
            </T>
          ) : (
            <T>
              Multi-account isolation enabled: this <Var>{meta.name}</Var> account uses an
              independent config directory (
              <code className="select-text">
                <Var>{profileDir}</Var>
              </code>
              ) so multiple accounts can stay signed in simultaneously without sharing credentials.
            </T>
          )}
        </p>
      </AlertDescription>
    </Alert>
  );
}
