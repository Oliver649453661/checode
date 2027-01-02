import {
  prepareThreadMarkdown,
  threadExportSnapshot,
} from "@cheche/client-runtime/threadMarkdownExport";
import { runAtomCommand } from "@cheche/client-runtime/state/runtime";
import { AuthOrchestrationReadScope, type ScopedThreadRef } from "@cheche/contracts";
import { msg } from "gt-i18n";
import { m } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { orchestrationEnvironment } from "../../state/orchestration.ts";
import { readEnvironmentScope } from "../../state/server.ts";
import { environmentThreads } from "../../state/threads.ts";
import { alert, confirm, shareFile } from "../../ui/uikit.ts";

export async function exportThreadMarkdown(
  ref: ScopedThreadRef,
  title: string,
  signal: AbortSignal,
) {
  const { environmentId, threadId } = ref;
  const canRead = () =>
    !signal.aborted && readEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const onError = (message: string) => {
    if (canRead()) alert(m(msg("Could not export chat")), message);
  };
  try {
    const file = await prepareThreadMarkdown({
      threadId,
      title,
      resolve: m,
      signal,
      canRead,
      readSnapshot: () =>
        threadExportSnapshot(
          appAtomRegistry.get(environmentThreads.stateAtom(environmentId, threadId)),
        ),
      fetchTranscript: () =>
        runAtomCommand(
          appAtomRegistry,
          orchestrationEnvironment.threadTranscript,
          { environmentId, input: { threadId } },
          { signal, reportFailure: false },
        ),
      confirmPartial: (message) =>
        confirm({
          title: m(msg("Export Markdown")),
          message,
          confirmText: m(msg("Export loaded messages")),
        }),
      onError,
    });
    if (file && canRead()) await shareFile(new TextEncoder().encode(file.markdown), file.fileName);
  } catch {
    onError(m(msg("Could not save the Markdown file. Please try again.")));
  }
}
