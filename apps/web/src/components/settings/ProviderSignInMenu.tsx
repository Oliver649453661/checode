import { msg, T, useGT } from "gt-react";
import { ChevronDownIcon, CopyIcon, KeyRoundIcon } from "lucide-react";

import { isWebUrl } from "../../browser/webUrl";
import { writeTextToClipboard } from "../../hooks/useCopyToClipboard";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { toastManager } from "../ui/toast";

export function ProviderSignInMenu({
  url,
  disabled,
  onCopied,
  onUseCode,
}: {
  url: string;
  disabled: boolean;
  onCopied?: (() => Promise<boolean>) | undefined;
  onUseCode?: (() => void) | undefined;
}) {
  const gt = useGT();
  if (!isWebUrl(url)) return null;
  const copy = async () => {
    // Clipboard activation lasts only for this click. Consent belongs to the same sign-in flow.
    const copied = await writeTextToClipboard(url, {
      target: "Provider sign-in link",
      unavailableMessage: msg("Clipboard API is unavailable while copying Provider sign-in link."),
      failureMessage: msg("Failed to copy Provider sign-in link to the clipboard."),
    }).catch(() => false);
    if (!copied) {
      toastManager.add({ type: "error", title: gt`Could not copy the sign-in link.` });
      return;
    }
    if (onCopied && !(await onCopied())) return;
    toastManager.add({ type: "success", title: gt`Sign-in link copied` });
  };
  return (
    <Menu>
      <MenuTrigger
        render={<Button size="icon-sm" variant="outline" disabled={disabled} />}
        aria-label={gt`Sign-in options`}
      >
        <ChevronDownIcon />
      </MenuTrigger>
      <MenuPopup align="end">
        <MenuItem onClick={() => void copy()}>
          <CopyIcon />
          <T>Copy sign-in link</T>
        </MenuItem>
        {onUseCode ? (
          <MenuItem onClick={onUseCode}>
            <KeyRoundIcon />
            <T>Restart sign-in with a code</T>
          </MenuItem>
        ) : null}
      </MenuPopup>
    </Menu>
  );
}
