import { createPreviewEnvironmentAtoms } from "@cheche/client-runtime/state/preview";
import { isAtomCommandInterrupted } from "@cheche/client-runtime/state/runtime";
import { AuthPreviewOperateScope, type EnvironmentId } from "@cheche/contracts";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";

import { connectionAtomRuntime } from "../connection/runtime";
import { toastManager } from "../components/ui/toast";
import { useEnvironmentScope } from "./session";
import { useAtomCommand } from "./use-atom-command";
import { formatEnvironmentQueryError } from "./query";

export const previewEnvironment = createPreviewEnvironmentAtoms(connectionAtomRuntime);

/** The host chooses a profile for future tabs. It never changes the open tab or the device default. */
export function useHostDefaultProfile(environmentId: EnvironmentId) {
  const gt = useGT();
  const messages = useMessages();
  const canSetHostDefault = useEnvironmentScope(environmentId, AuthPreviewOperateScope);
  const [savingDefault, setSavingDefault] = useState(false);
  const setDefault = useAtomCommand(previewEnvironment.setDefaultProfile, { reportFailure: false });
  const selectHostDefault = async (profileId: string | null) => {
    if (!canSetHostDefault || savingDefault) return;
    setSavingDefault(true);
    const result = await setDefault({ environmentId, input: { profileId } });
    setSavingDefault(false);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title:
          profileId === null
            ? gt`New host tabs will use the client default`
            : gt`Host default profile saved for new tabs`,
      });
    } else if (!isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: gt`Could not save the host default profile`,
        description: formatEnvironmentQueryError(result.cause, messages),
      });
    }
  };
  return { canSetHostDefault, savingDefault, selectHostDefault };
}
