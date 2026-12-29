import type { ReactNode } from "react";
import { lazyScreen } from "../../../lib/lazyScreen";
import { type NavigationTab } from "./navigation-tab-order";
import { NativeStackScreenOptions } from "../../../native/StackHeader";

const UsageRouteScreen = lazyScreen<typeof import("../../usage/UsageRouteScreen").UsageRouteScreen>(
  () => require("../../usage/UsageRouteScreen").UsageRouteScreen,
);
const WorkflowsScreen = lazyScreen<
  typeof import("../../workflows/WorkflowsScreen").WorkflowsScreen
>(() => require("../../workflows/WorkflowsScreen").WorkflowsScreen);

export function WorkspaceExtraTab(props: {
  readonly tab: Extract<NavigationTab, "usage" | "workflows">;
  readonly headerTrailing?: ReactNode;
}) {
  return (
    <>
      <NativeStackScreenOptions options={{ headerSearchBarOptions: undefined }} />
      {props.tab === "workflows" ? (
        <WorkflowsScreen />
      ) : (
        <UsageRouteScreen workspace headerTrailing={props.headerTrailing} />
      )}
    </>
  );
}
