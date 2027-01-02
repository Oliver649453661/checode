interface Pointer {
  readonly pointerId: number;
  readonly pointerType: string;
}

interface Move extends Pointer {
  readonly buttons: number;
  readonly currentTarget?: EventTarget | null;
}

// Pens that dispatched their own pointerdown are real contacts, never a mouse press's moves.
const pressedPens = new Set<number>();
const trackedDocuments = new WeakSet<Document>();

/** Records pen contacts in a document; a thread pop-out's must be tracked as well as this page's. */
export function trackPenPresses(doc: Document) {
  if (trackedDocuments.has(doc)) return;
  trackedDocuments.add(doc);
  const lift = (event: PointerEvent) => pressedPens.delete(event.pointerId);
  doc.addEventListener(
    "pointerdown",
    (event) => {
      if (event.pointerType === "pen") pressedPens.add(event.pointerId);
    },
    { capture: true },
  );
  doc.addEventListener("pointerup", lift, { capture: true });
  doc.addEventListener("pointercancel", lift, { capture: true });
}

if (typeof document !== "undefined") trackPenPresses(document);

// A pop-out's elements have a different Element constructor from the main document.
function isElement(target: EventTarget | null | undefined): target is Element {
  return target != null && "nodeType" in target && target.nodeType === 1;
}

// WSLg can report a mouse press and release with pen moves in between. Only a pen without
// its own press can stand in for the mouse, and it follows the original pointer capture.
export function isPressMove(press: Pointer, move: Move): boolean {
  if (move.pointerId === press.pointerId) return true;
  if (press.pointerType !== "mouse" || move.pointerType !== "pen" || (move.buttons & 1) === 0) {
    return false;
  }
  if (pressedPens.has(move.pointerId)) return false;
  const target = move.currentTarget;
  if (
    isElement(target) &&
    target.hasPointerCapture(press.pointerId) &&
    !target.hasPointerCapture(move.pointerId)
  ) {
    captureUntilRelease(target, press.pointerId, move.pointerId);
  }
  return true;
}

function captureUntilRelease(target: Element, pressId: number, moveId: number) {
  try {
    target.setPointerCapture(moveId);
  } catch {
    return;
  }
  const doc = target.ownerDocument;
  const release = (event: PointerEvent) => {
    if (event.pointerId !== pressId) return;
    doc.removeEventListener("pointerup", release, { capture: true });
    doc.removeEventListener("pointercancel", release, { capture: true });
    try {
      target.releasePointerCapture(moveId);
    } catch {}
  };
  doc.addEventListener("pointerup", release, { capture: true });
  doc.addEventListener("pointercancel", release, { capture: true });
}
