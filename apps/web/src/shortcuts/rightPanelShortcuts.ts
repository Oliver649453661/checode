import type { KeybindingCommand } from "@cheche/contracts";

import { isContextMenuOpen } from "../contextMenuFallbackState";

export function isRightPanelShortcutBlockedByContextMenu(command: KeybindingCommand | null) {
  return (command === "rightPanel.close" || command === "rightPanel.toggle") && isContextMenuOpen();
}
