import { type ScopedThreadRef, type ThreadChangeEntry } from "@cheche/contracts";
import * as DateTime from "effect/DateTime";
import { part, plural, T, useGT } from "gt-react";
import { FileDiffIcon } from "lucide-react";
import { useState } from "react";
import { useDiffPanelStore } from "../../diffPanelStore";
import { useQuietThreadProjection } from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import { revisionedQuery } from "@cheche/client-runtime/state/revisionedQuery";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ChangeBreakdownGrid } from "../pullRequest/ChangeBreakdownGrid";
import { DiffStatLabel } from "./DiffStatLabel";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { THREAD_DETAILS_PANEL_ICON_CLASS } from "./threadDetailsPanelStyles";

function useThreadChanges(ref: ScopedThreadRef, offset?: number) {
  const detail = useQuietThreadProjection(ref)?.projection;
  // A read command or a streamed answer does not invalidate the thread's edit history.
  // Include settled edits, late checkpoints and rewinds, also while the diff view is closed.
  // Leave the revision undefined until the projection loads so hot thread switches keep the cached
  // entry instead of writing a placeholder revision and forcing back-to-back refetches.
  const revision =
    detail === undefined
      ? undefined
      : JSON.stringify([
          detail.turnItems.flatMap((item) =>
            item.type === "file_change" && item.status === "completed"
              ? [[item.id, DateTime.toEpochMillis(item.updatedAt)]]
              : [],
          ),
          detail.checkpoints.map((cp) => [cp.id, cp.status, DateTime.toEpochMillis(cp.capturedAt)]),
          detail.runs.filter((run) => run.status === "rolled_back").map((run) => run.id),
        ]);
  return useEnvironmentQuery(
    revisionedQuery(
      orchestrationEnvironment.threadChanges({
        environmentId: ref.environmentId,
        input: { threadId: ref.threadId, ...(offset === undefined ? {} : { offset }) },
      }),
      revision,
    ),
  );
}

export function ThreadChangesRow(props: { threadRef: ScopedThreadRef; onOpen: () => void }) {
  const gt = useGT();
  const { data, error } = useThreadChanges(props.threadRef);
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <ThreadDetailsControl size="sm" variant="ghost" part="row" onClick={props.onOpen} />
        }
      >
        <FileDiffIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />
        <span className="shrink-0">
          <T>Changes</T>
        </span>
        <span className="min-w-0 truncate font-normal text-muted-foreground">
          <T>This thread</T>
        </span>
        <span className="ms-auto flex shrink-0 items-baseline gap-1 text-muted-foreground">
          {data && (!data.incomplete || data.additions || data.deletions) ? (
            <>
              {data.incomplete && (
                <span aria-label={gt`Only recorded line counts are included.`} role="img">
                  ≥
                </span>
              )}
              <DiffStatLabel
                additions={data.additions}
                deletions={data.deletions}
                layout="inline"
              />
            </>
          ) : data?.fileCount ? (
            gt`${plural(
              { count: data.fileCount },
              {
                one: part`${{ count: data.fileCount }} file`,
                other: part`${{ count: data.fileCount }} files`,
              },
            )}`
          ) : data || error ? (
            gt`Unavailable`
          ) : (
            "…"
          )}
        </span>
      </TooltipTrigger>
      {data?.breakdown && (data.additions > 0 || data.deletions > 0) && (
        <TooltipPopup side="bottom">
          <ChangeBreakdownGrid
            breakdown={data.breakdown}
            total={{ additions: data.additions, deletions: data.deletions }}
          />
        </TooltipPopup>
      )}
    </Tooltip>
  );
}

/** The sidebar and this list use the same query. Full patches are fetched only when opened. */
export function ThreadChangesList({ threadRef }: { threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const [offset, setOffset] = useState(0);
  const { data, error, refresh } = useThreadChanges(threadRef, offset);
  if (data && offset > 0 && offset >= data.entryCount) setOffset(0);
  const open = (entry: ThreadChangeEntry) => {
    const selection = useDiffPanelStore.getState();
    if (entry.source.kind === "tool") {
      selection.selectToolCall(threadRef, {
        threadId: threadRef.threadId,
        itemId: entry.source.itemId,
        revision: entry.source.revision,
        filePath: entry.path,
      });
    } else {
      selection.selectTurn(threadRef, entry.runId, entry.source.filePath, entry.turn);
    }
  };
  return (
    <div className="min-h-0 flex-1 overflow-auto px-3 py-2 text-xs">
      {error && (
        <p role="alert">
          {error}{" "}
          <Button size="xs" variant="ghost" onClick={refresh}>
            <T>Retry</T>
          </Button>
        </p>
      )}
      {data ? (
        <>
          <div className="flex items-baseline justify-between gap-2 py-2">
            <span>
              {gt`${plural(
                { count: data.fileCount },
                {
                  one: part`${{ count: data.fileCount }} file`,
                  other: part`${{ count: data.fileCount }} files`,
                },
              )}`}
            </span>
            {(!data.incomplete || data.additions > 0 || data.deletions > 0) && (
              <DiffStatLabel
                additions={data.additions}
                deletions={data.deletions}
                layout="inline"
              />
            )}
          </div>
          {data.incomplete && (
            <p className="py-1 text-muted-foreground">
              <T>Some changes have incomplete records. Totals include the available line counts.</T>
            </p>
          )}
          {data.entryCount === 0 && (
            <p className="py-3 text-muted-foreground">
              <T>No file changes recorded in this thread.</T>
            </p>
          )}
          {data.entries.map((entry, index) => (
            <div key={JSON.stringify([entry.runId, entry.path, entry.source, index])}>
              {(index === 0 || data.entries[index - 1]?.runId !== entry.runId) && (
                <h3 className="pt-3 pb-1 font-medium text-muted-foreground">
                  {gt`Turn ${{ count: entry.turn }}`}
                </h3>
              )}
              <button
                type="button"
                onClick={() => open(entry)}
                className="flex w-full items-baseline gap-2 rounded px-2 py-1.5 text-start hover:bg-muted focus-visible:outline-ring"
              >
                <span className="min-w-0 flex-1 break-all font-mono">{entry.path}</span>
                {entry.additions !== null && entry.deletions !== null ? (
                  <DiffStatLabel
                    additions={entry.additions}
                    deletions={entry.deletions}
                    layout="inline"
                  />
                ) : (
                  <span className="text-muted-foreground">{gt`Line counts unavailable`}</span>
                )}
              </button>
            </div>
          ))}
          {(offset > 0 || offset + data.entries.length < data.entryCount) && (
            <div className="flex justify-between gap-2 pt-3">
              <Button
                size="xs"
                variant="ghost"
                disabled={offset === 0}
                onClick={() => setOffset(Math.max(0, offset - 100))}
              >
                <T>Previous</T>
              </Button>
              <Button
                size="xs"
                variant="ghost"
                disabled={offset + data.entries.length >= data.entryCount}
                onClick={() => setOffset(offset + data.entries.length)}
              >
                <T>Next</T>
              </Button>
            </div>
          )}
        </>
      ) : (
        !error && (
          <p className="text-muted-foreground">
            <T>Loading changes...</T>
          </p>
        )
      )}
    </div>
  );
}
