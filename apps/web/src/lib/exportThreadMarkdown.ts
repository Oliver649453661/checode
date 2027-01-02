import { runAtomCommand } from "@cheche/client-runtime/state/runtime";
import { AuthOrchestrationReadScope, type ScopedThreadRef } from "@cheche/contracts";
import { msg } from "gt-react";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { requestConfirmDialog } from "../confirmDialog";
import { m } from "../i18n/messages";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { orchestrationEnvironment } from "../state/orchestration";
import { readEnvironmentScope } from "../state/session";
import { environmentThreadStateAtom } from "../state/threads";

export async function exportThreadMarkdown(ref: ScopedThreadRef, title: string) {
  const { environmentId, threadId } = ref;
  const canRead = () => readEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const onError = (description: string) => {
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: m(msg("Could not export chat")),
        description,
      }),
    );
  };
  try {
    const { prepareThreadMarkdown, threadExportSnapshot } =
      await import("@cheche/client-runtime/threadMarkdownExport");
    const file = await prepareThreadMarkdown({
      threadId,
      title,
      resolve: m,
      canRead,
      readSnapshot: () =>
        threadExportSnapshot(
          appAtomRegistry.get(environmentThreadStateAtom(environmentId, threadId)),
        ),
      fetchTranscript: () =>
        runAtomCommand(
          appAtomRegistry,
          orchestrationEnvironment.threadTranscript,
          { environmentId, input: { threadId } },
          { reportFailure: false },
        ),
      confirmPartial: async (message) => (await requestConfirmDialog(message)) ?? false,
      onError,
    });
    if (!file || !canRead()) return;
    const url = URL.createObjectURL(
      new Blob([file.markdown], { type: "text/markdown;charset=utf-8" }),
    );
    const link = document.createElement("a");
    link.download = file.fileName;
    link.href = url;
    // Chromium may not consume the object URL until after this task.
    window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
    link.click();
  } catch {
    onError(m(msg("Could not save the Markdown file. Please try again.")));
  }
}
