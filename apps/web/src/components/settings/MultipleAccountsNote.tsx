import type { EnvironmentId, ProviderDriverKind } from "@cheche/contracts";
import { T, Var } from "gt-react";
import { LayersIcon } from "lucide-react";

import { Alert, AlertDescription } from "../ui/alert";

const PROVIDER_NAMES = new Map<string, { readonly name: string; readonly dirKey: string }>([
  ["codex", { name: "Codex", dirKey: "codex" }],
  ["claudeAgent", { name: "Claude", dirKey: "claude" }],
  ["kiro", { name: "Kiro", dirKey: "kiro" }],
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
  const isWindowsClient = typeof navigator !== "undefined" && /Windows/i.test(navigator.userAgent);
  const profileDir = isWindowsClient
    ? `<DataDrive>:\\Checode\\accounts\\${meta.dirKey}\\${accountSlot}`
    : `~/.che/accounts/${meta.dirKey}/${accountSlot}`;
  return (
    <Alert variant="info" role="note">
      <LayersIcon aria-hidden />
      <AlertDescription>
        <p>
          <T>
            Multi-account isolation enabled: this <Var>{meta.name}</Var> account uses an independent
            profile directory (
            <code className="select-text">
              <Var>{profileDir}</Var>
            </code>
            ) so multiple accounts can stay signed in simultaneously and switch mid-thread.
          </T>
        </p>
      </AlertDescription>
    </Alert>
  );
}
