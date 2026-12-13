import { createContext, use } from "react";

/**
 * The window that shows this part of the app. A thread pop-out is drawn by this page into another
 * window, so there the globals `window` and `document` name the wrong one for sizes, selection,
 * focus and listeners.
 */
export const OwnerWindowContext = createContext<Window | null>(null);

export const useOwnerWindow = (): Window => use(OwnerWindowContext) ?? window;

/** The document an event happened in: a thread pop-out's, or this page's. */
export function eventDocument(event: Event): Document {
  const { target } = event;
  if (target === null) return document;
  if ("ownerDocument" in target) return (target as Node).ownerDocument ?? (target as Document);
  return "document" in target ? (target as Window).document : document;
}

/**
 * `instanceof Element` for an element of either window. Markup parsed from HTML in a thread
 * pop-out, such as a highlighted code block, is made by the pop-out's window.
 */
export function isElementOfAnyWindow(target: EventTarget | null): target is Element {
  if (target === null) return false;
  if (typeof Element !== "undefined" && target instanceof Element) return true;
  return "nodeType" in target && target.nodeType === 1;
}

/**
 * `instanceof Node` for a node of either window. A thread pop-out's document, body and parsed
 * nodes belong to the pop-out's realm rather than this page's `Node`.
 */
export function isNodeOfAnyWindow(value: unknown): value is Node {
  if (typeof value !== "object" || value === null) return false;
  if (typeof Node !== "undefined" && value instanceof Node) return true;
  return (
    "nodeType" in value &&
    typeof value.nodeType === "number" &&
    "ownerDocument" in value &&
    (value.ownerDocument === null || typeof value.ownerDocument === "object")
  );
}
