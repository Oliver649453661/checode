import type {
  EnvironmentId,
  WorktreeCleanupPreview,
  StorageCleanupReportEntry,
} from "@cheche/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@cheche/client-runtime/state/runtime";
import { useGT } from "gt-react";
import { useState } from "react";
import { formatBytes } from "../../lib/formatBytes";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";

export function WorktreeCleanupReview({
  environmentId,
  label,
  allowed,
}: {
  environmentId: EnvironmentId;
  label: string;
  allowed: boolean;
}) {
  const gt = useGT();
  const preview = useAtomCommand(serverEnvironment.previewWorktreeCleanup);
  const apply = useAtomCommand(serverEnvironment.applyWorktreeCleanup);
  const [plan, setPlan] = useState<WorktreeCleanupPreview | null>(null);
  const [selected, setSelected] = useState<readonly string[]>([]);
  const [result, setResult] = useState<readonly StorageCleanupReportEntry[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function inspect() {
    setBusy(true);
    setError("");
    try {
      const response = await preview({ environmentId, input: {} });
      if (response._tag === "Success") {
        setPlan(response.value);
        setSelected([]);
        setResult([]);
      } else if (!isAtomCommandInterrupted(response))
        setError(String(squashAtomCommandFailure(response)));
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    if (!plan || selected.length === 0) return;
    setBusy(true);
    setError("");
    try {
      const response = await apply({
        environmentId,
        input: { planId: plan.planId, candidateIds: selected },
      });
      if (response._tag === "Success") {
        setPlan(null);
        setSelected([]);
        setResult(response.value.entries);
        if (response.value.status !== "completed")
          setError(gt("This selection has expired. Preview the worktrees again."));
      } else if (!isAtomCommandInterrupted(response))
        setError(String(squashAtomCommandFailure(response)));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="space-y-2 py-2">
      <Button
        variant="outline"
        size="sm"
        disabled={!allowed || busy}
        onClick={() => void inspect()}
      >
        {gt("Preview worktree cleanup on {host}", { host: label })}
      </Button>
      {plan && (
        <div className="space-y-2">
          {plan.candidates.length === 0 && <p>{gt("No worktrees to review.")}</p>}
          {plan.candidates.map((row) => (
            <label className="flex items-start gap-2 text-sm" key={row.id}>
              <input
                type="checkbox"
                disabled={!allowed || !row.eligible || busy}
                checked={selected.includes(row.id)}
                onChange={(event) =>
                  setSelected(
                    event.target.checked
                      ? [...selected, row.id]
                      : selected.filter((id) => id !== row.id),
                  )
                }
              />
              <span className="min-w-0 break-all">
                <strong>{row.path || row.projectPath}</strong> {row.branch} ·{" "}
                {row.bytes === null ? gt("Size unknown") : formatBytes(row.bytes)}
                <br />
                {row.reason}
              </span>
            </label>
          ))}
          {plan.candidates.some((row) => row.eligible) && (
            <Button
              variant="outline"
              size="sm"
              disabled={!allowed || busy || !selected.length}
              onClick={() => void remove()}
            >
              {gt("Delete selected worktrees ({count})", { count: selected.length })}
            </Button>
          )}
        </div>
      )}
      {result.map((entry) => (
        <p
          key={[entry.threadId, entry.path, entry.outcome, entry.reason].join("\\0")}
          className="break-all text-sm"
        >
          {entry.path} ·{" "}
          {entry.outcome === "removed"
            ? gt("Removed")
            : entry.outcome === "failed"
              ? gt("Failed")
              : gt("Kept")}{" "}
          · {entry.reason}
        </p>
      ))}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
    </section>
  );
}
