import { lazy, Suspense, useRef, useState, type ReactNode } from "react";

import { useCommandPaletteMount, useCommandPaletteStore } from "../commandPaletteStore";
import { ComposerHandleContext } from "../composerHandleContext";
import type { ChatComposerHandle } from "./chat/ChatComposer";
import { ThreadContextDragGhost } from "./chat/ThreadContextDragGhost";

const LazyCommandPaletteOverlay = lazy(() =>
  import("./CommandPalette").then((module) => ({ default: module.CommandPaletteOverlay })),
);

/**
 * Lightweight always-mounted root shell for the command palette. Keeps the 3.5k-line palette,
 * virtualized list, file/content search dialogs, and diff/tree icon highlighters out of the
 * initial boot bundle until the user opens the palette for the first time.
 */
export function CommandPaletteHost({ children }: { children: ReactNode }) {
  useCommandPaletteMount();
  const open = useCommandPaletteStore((state) => state.open);
  const [mountedOverlay, setMountedOverlay] = useState(open);
  if (open && !mountedOverlay) {
    setMountedOverlay(true);
  }
  const composerHandleRef = useRef<ChatComposerHandle | null>(null);

  return (
    <ComposerHandleContext value={composerHandleRef}>
      <ThreadContextDragGhost />
      <div className="contents" inert={open}>
        {children}
      </div>
      {mountedOverlay ? (
        <Suspense fallback={null}>
          <LazyCommandPaletteOverlay />
        </Suspense>
      ) : null}
    </ComposerHandleContext>
  );
}
