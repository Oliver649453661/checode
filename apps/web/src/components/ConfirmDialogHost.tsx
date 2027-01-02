import { msg, useMessages } from "gt-react";
import { lazy, Suspense, useSyncExternalStore } from "react";

import { confirmDialogsFor } from "../confirmDialog";
import { useOwnerWindow } from "../lib/ownerWindow";
import type { MessageResolver } from "../i18n/messages";

const LazyConfirmDialogPopup = lazy(() =>
  import("./ConfirmDialogPopup").then((module) => ({ default: module.ConfirmDialogPopup })),
);

type ConfirmationCopy = {
  readonly title: string;
  readonly description: string | null;
};

// LocalApi.confirm takes one string; translated questions may end in a full-width mark.
const QUESTION_MARK = /[?？]/;

function resolveConfirmDialogCopy(message: string, resolve: MessageResolver): ConfirmationCopy {
  const normalizedMessage = message.trim();
  const lines = normalizedMessage.split("\n");
  const questionLineIndex = lines.findIndex((line) => QUESTION_MARK.test(line.trim().slice(-1)));

  if (questionLineIndex >= 0) {
    const title = lines[questionLineIndex]!.trim();
    const description = lines
      .filter((_, index) => index !== questionLineIndex)
      .join("\n")
      .trim();
    return { title, description: description || null };
  }

  const questionMarkIndex = normalizedMessage.search(QUESTION_MARK);
  if (questionMarkIndex >= 0) {
    return {
      title: normalizedMessage.slice(0, questionMarkIndex + 1).trim(),
      description: normalizedMessage.slice(questionMarkIndex + 1).trim() || null,
    };
  }

  return {
    title: resolve(msg("Confirm action")),
    description: normalizedMessage || resolve(msg("This action requires your confirmation.")),
  };
}

export function ConfirmDialogHost() {
  const m = useMessages();
  const queue = confirmDialogsFor(useOwnerWindow());
  const state = useSyncExternalStore(queue.subscribe, queue.read, queue.read);

  if (state.status === "idle") return null;

  const copy = resolveConfirmDialogCopy(state.message, m);

  return (
    <Suspense fallback={null}>
      <LazyConfirmDialogPopup state={state} title={copy.title} description={copy.description} />
    </Suspense>
  );
}
