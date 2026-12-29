import { lazy, Suspense, useState } from "react";
import { useClientSettings } from "../../hooks/useSettings";
import { ThreadDetailsCard } from "./ThreadDetailsCard";
import {
  resolveThreadDetailsOrder,
  resolveThreadDetailsVisibility,
  THREAD_DETAILS_ITEMS,
} from "./threadDetailsItems";
import type { ThreadDetailsPanelProps } from "./ThreadDetailsPanelBody";

const LazyThreadDetailsPanelBody = lazy(() =>
  import("./ThreadDetailsPanelBody").then((module) => ({
    default: module.ThreadDetailsPanelBody,
  })),
);

/** Thin shell kept mounted for Base UI popover handle & exit animations; body & RPCs mount only when open. */
export function ThreadDetailsPanel(props: ThreadDetailsPanelProps) {
  const visible = useClientSettings(resolveThreadDetailsVisibility);
  const order = useClientSettings(resolveThreadDetailsOrder);
  const [menuPosition, setMenuPosition] = useState<{ x: number; y: number } | null>(null);

  return (
    <ThreadDetailsCard
      threadRef={{ environmentId: props.environmentId, threadId: props.threadId }}
      anchor={props.anchor}
      handle={props.handle}
      contentKey={`${order.join()}:${THREAD_DETAILS_ITEMS.filter((item) => visible[item.id])
        .map((item) => item.id)
        .join()}`}
      onContextMenu={(event) => {
        // Popups the card opens bubble here through React; they, fields, links, and selected text
        // keep their own menus.
        const target = event.target;
        const selection = event.currentTarget.ownerDocument.getSelection();
        if (
          !(target instanceof Element) ||
          !event.currentTarget.contains(target) ||
          target.closest("input, textarea, [contenteditable], a[href]") ||
          (selection &&
            !selection.isCollapsed &&
            (event.currentTarget.contains(selection.anchorNode) ||
              event.currentTarget.contains(selection.focusNode)))
        )
          return;
        event.preventDefault();
        setMenuPosition({ x: event.clientX, y: event.clientY });
      }}
    >
      {(density) => (
        <Suspense fallback={null}>
          <LazyThreadDetailsPanelBody
            {...props}
            density={density}
            menuPosition={menuPosition}
            onMenuPositionChange={setMenuPosition}
          />
        </Suspense>
      )}
    </ThreadDetailsCard>
  );
}
