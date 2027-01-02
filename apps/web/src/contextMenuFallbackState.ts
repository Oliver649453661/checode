let activeContextMenuDismiss: ((restoreFocus?: boolean) => void) | null = null;

export function setActiveContextMenuDismiss(
  dismiss: ((restoreFocus?: boolean) => void) | null,
): void {
  activeContextMenuDismiss = dismiss;
}

export function clearActiveContextMenuDismiss(dismiss: (restoreFocus?: boolean) => void): void {
  if (activeContextMenuDismiss === dismiss) {
    activeContextMenuDismiss = null;
  }
}

export function isContextMenuOpen(): boolean {
  return activeContextMenuDismiss !== null;
}

export function dismissContextMenu(restoreFocus = true): void {
  activeContextMenuDismiss?.(restoreFocus);
  activeContextMenuDismiss = null;
}
