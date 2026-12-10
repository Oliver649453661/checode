import { useGT } from "gt-react";
import { EnvironmentId } from "@cheche/contracts";
import { useEnvironments } from "../../state/environments";
import { useClientSettings, updateClientSettings } from "../../hooks/useSettings";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

export function WorktreeHostPreference() {
  const gt = useGT();
  const searchable = useSearchableSetting();
  const { environments } = useEnvironments();
  const value = useClientSettings((settings) => settings.defaultWorktreeEnvironmentId);
  return (
    <SettingsRow
      {...searchable("default-worktree-host")}
      devicePreference
      title={gt`Default worktree host`}
      description={gt`Preselect this machine when a new worktree has a matching repository on it.`}
      control={
        <select
          className="rounded-md border border-input bg-background px-2 py-1 text-sm"
          aria-label={gt`Default worktree host`}
          value={value ?? ""}
          onChange={(event) => {
            void updateClientSettings({
              defaultWorktreeEnvironmentId: event.target.value
                ? EnvironmentId.make(event.target.value)
                : null,
            });
          }}
        >
          <option value="">{gt`Use the current project`}</option>
          {value && !environments.some((env) => env.environmentId === value) ? (
            <option value={value}>{value}</option>
          ) : null}
          {environments.map((env) => (
            <option key={env.environmentId} value={env.environmentId}>
              {env.label}
            </option>
          ))}
        </select>
      }
    />
  );
}
