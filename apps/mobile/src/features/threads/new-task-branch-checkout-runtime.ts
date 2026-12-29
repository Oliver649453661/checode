import { errorDisplayMessage } from "@cheche/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@cheche/client-runtime/state/runtime";
import { CommonActions } from "@react-navigation/native";
import { msg } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import { m } from "../../i18n/messages";
import { rootNavigationRef } from "../../lib/rootNavigation";
import { appAtomRegistry } from "../../state/atom-registry";
import { vcsEnvironment } from "../../state/vcs";
import { threadSelectionDeferral } from "../layout/deferred-navigation";
import { checkoutNewTaskBranch } from "./checkout-new-task-branch";
import { makeNewTaskBranchCheckouts } from "./new-task-branch-checkout";
import { liveNewTaskFlowKeys } from "./new-task-flow-state";

export const newTaskBranchCheckouts = makeNewTaskBranchCheckouts({
  run: (request) =>
    checkoutNewTaskBranch({
      branch: {
        name: request.branch,
        current: false,
        isDefault: false,
        worktreePath: request.worktreePath,
      },
      project:
        request.environmentId !== null && request.workspaceRoot !== null
          ? { environmentId: request.environmentId, workspaceRoot: request.workspaceRoot }
          : null,
      workspaceMode: "local",
      readRefs: (input) =>
        runAtomCommand(appAtomRegistry, vcsEnvironment.readRefs, input, {
          reportFailure: false,
        }),
      switchRef: (input) =>
        runAtomCommand(appAtomRegistry, vcsEnvironment.switchRef, input, {
          reportFailure: false,
        }),
    }),
  holdNavigation: threadSelectionDeferral.waitFor,
  onFailure: (request, result) => {
    if (!isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      Dialog.alert(
        m(msg("Could not switch branch")),
        errorDisplayMessage(error, m) ?? m(msg("The branch could not be checked out.")),
      );
    }
    rootNavigationRef.dispatch({
      ...CommonActions.goBack(),
      source: request.routeKey,
      target: rootNavigationRef.getRootState()?.key,
    });
  },
});

/** Abandons the branch checkouts of draft routes that left the stack. */
export function pruneNewTaskBranchCheckouts(state: Parameters<typeof liveNewTaskFlowKeys>[0]) {
  newTaskBranchCheckouts.prune(liveNewTaskFlowKeys(state));
}
