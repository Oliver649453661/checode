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
import { CircleAlertIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";
import { cn } from "~/lib/utils";
import { formatBytes } from "../../lib/formatBytes";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Alert, AlertDescription } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";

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

  function inspect() {
    setBusy(true);
    setError("");
    return preview({ environmentId, input: {} })
      .then((response) => {
        if (response._tag === "Success") {
          setPlan(response.value);
          setSelected([]);
          setResult([]);
        } else if (!isAtomCommandInterrupted(response)) {
          const failure = squashAtomCommandFailure(response);
          setError(failure instanceof Error ? failure.message : String(failure));
        }
      })
      .finally(() => {
        setBusy(false);
      });
  }

  function remove() {
    if (!plan || selected.length === 0) return;
    setBusy(true);
    setError("");
    return apply({
      environmentId,
      input: { planId: plan.planId, candidateIds: selected },
    })
      .then((response) => {
        if (response._tag === "Success") {
          setPlan(null);
          setSelected([]);
          setResult(response.value.entries);
          if (response.value.status !== "completed")
            setError(gt("This selection has expired. Preview the worktrees again."));
        } else if (!isAtomCommandInterrupted(response)) {
          const failure = squashAtomCommandFailure(response);
          setError(failure instanceof Error ? failure.message : String(failure));
        }
      })
      .finally(() => {
        setBusy(false);
      });
  }

  return (
    <section className="space-y-3 py-2">
      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="outline"
          size="sm"
          disabled={!allowed || busy}
          onClick={() => void inspect()}
        >
          {gt("Preview worktree cleanup on {host}", { host: label })}
        </Button>
      </div>
      {plan && (
        <div className="space-y-2.5">
          {plan.candidates.length === 0 && (
            <p className="text-sm text-muted-foreground">{gt("No worktrees to review.")}</p>
          )}
          {plan.candidates.map((row) => {
            const isSelected = selected.includes(row.id);
            const disabled = !allowed || !row.eligible || busy;
            return (
              <label
                key={row.id}
                className={cn(
                  "flex items-start gap-2.5 rounded-xl border border-border/70 bg-muted/20 p-3 text-sm transition-colors",
                  disabled ? "opacity-70" : "cursor-pointer hover:bg-muted/35",
                  isSelected && "border-primary/40 bg-primary/[0.04]",
                )}
              >
                <Checkbox
                  className="mt-0.5"
                  disabled={disabled}
                  checked={isSelected}
                  onCheckedChange={(checked) =>
                    setSelected(
                      checked ? [...selected, row.id] : selected.filter((id) => id !== row.id),
                    )
                  }
                />
                <span className="min-w-0 flex-1 space-y-1">
                  <span className="flex flex-wrap items-center gap-1.5">
                    <span className="break-all font-mono text-xs font-medium text-foreground">
                      {row.path || row.projectPath}
                    </span>
                    {row.branch ? (
                      <Badge variant="outline" size="sm">
                        <span className="font-mono">{row.branch}</span>
                      </Badge>
                    ) : null}
                    <Badge variant="secondary" size="sm">
                      {row.bytes === null ? gt("Size unknown") : formatBytes(row.bytes)}
                    </Badge>
                  </span>
                  {row.reason ? (
                    <span className="block text-xs leading-relaxed text-muted-foreground">
                      {row.reason}
                    </span>
                  ) : null}
                </span>
              </label>
            );
          })}
          {plan.candidates.some((row) => row.eligible) && (
            <div className="flex justify-end">
              <Button
                variant="destructive-outline"
                size="sm"
                disabled={!allowed || busy || !selected.length}
                onClick={() => void remove()}
              >
                <Trash2Icon aria-hidden />
                {gt("Delete selected worktrees ({count})", { count: selected.length })}
              </Button>
            </div>
          )}
        </div>
      )}
      {result.length > 0 && (
        <div className="space-y-1.5">
          {result.map((entry) => (
            <div
              key={[entry.threadId, entry.path, entry.outcome, entry.reason].join("\0")}
              className="flex flex-wrap items-center gap-2 rounded-lg border border-border/60 bg-muted/20 px-3 py-2 text-xs"
            >
              <Badge
                size="sm"
                variant={
                  entry.outcome === "removed"
                    ? "success"
                    : entry.outcome === "failed"
                      ? "error"
                      : "secondary"
                }
              >
                {entry.outcome === "removed"
                  ? gt("Removed")
                  : entry.outcome === "failed"
                    ? gt("Failed")
                    : gt("Kept")}
              </Badge>
              <span className="break-all font-mono text-foreground">{entry.path}</span>
              {entry.reason ? <span className="text-muted-foreground">{entry.reason}</span> : null}
            </div>
          ))}
        </div>
      )}
      {error && (
        <Alert variant="error">
          <CircleAlertIcon />
          <AlertDescription className="break-words">{error}</AlertDescription>
        </Alert>
      )}
    </section>
  );
}
