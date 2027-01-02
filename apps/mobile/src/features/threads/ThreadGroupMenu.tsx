import { scopedProjectKey } from "@cheche/client-runtime/environment";
import {
  threadGroupPinnable,
  type ThreadGroupDestination,
} from "@cheche/client-runtime/state/thread-groups";
import {
  resolveThreadGroupHeadingAction,
  threadGroupHeadingPermissions,
  type ThreadGroupHeadingAction,
  type ThreadListGroupHeading,
} from "@cheche/client-runtime/state/thread-list";
import type { SnoozePreset } from "@cheche/client-runtime/state/thread-settled";
import type { EnvironmentId, ScopedProjectRef, ThreadGroup } from "@cheche/contracts";
import type { MenuAction } from "@react-native-menu/menu";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { Menu } from "../../components/ui/Menu";
import { appAtomRegistry } from "../../state/atom-registry";
import type { ThreadRowPermissions } from "../../state/thread-row-permissions";
import { environmentThreadShells } from "../../state/threads";
import { CustomSnoozeSheet } from "./CustomSnoozeSheet";
import { ThreadGroupIcon } from "./ThreadGroupEditSheet";
import type {
  BulkThreadListHandlers,
  ThreadListSelectionEnvironments,
} from "./ThreadListSelectionBar";
import { resolveThreadListV2SnoozeMenuSelection } from "./threadListV2";

export function ThreadGroupMenu(props: {
  readonly heading: ThreadListGroupHeading;
  readonly label: string;
  readonly permissions: ReadonlyMap<EnvironmentId, ThreadRowPermissions>;
  readonly environments: ThreadListSelectionEnvironments;
  readonly presets: ReadonlyArray<SnoozePreset> | undefined;
  readonly actions: BulkThreadListHandlers;
  /** The projects and machines a new thread in the group can start in. */
  readonly newThreadDestinations: ReadonlyArray<ThreadGroupDestination>;
  readonly onNewThreadInGroup: (group: ThreadGroup, projectRef: ScopedProjectRef) => void;
}) {
  const { heading, actions, environments, permissions } = props;
  const gt = useGT();
  const m = useMessages();
  const [custom, setCustom] = useState(false);
  const { canPin, canSettle, canSnooze } = threadGroupHeadingPermissions({
    heading,
    canOperate: (id) => permissions.get(id)?.canOperateThread === true,
    canTriage: (id) => {
      const row = permissions.get(id);
      return row?.canOperateThread === true || row?.triageOnly === true;
    },
    pinningEnvironmentIds: environments.pinningEnvironmentIds,
    snoozeEnvironmentIds: environments.snoozeEnvironmentIds,
    settlementEnvironmentIds: environments.settlementEnvironmentIds,
  });
  const pinned = heading.section === "pinned";
  const settled = heading.section === "settled";
  const destinations = props.newThreadDestinations;
  const newThreadTitle = gt`New thread in group`;
  const menu: MenuAction[] = [
    destinations.length > 1
      ? {
          id: "new-thread",
          title: newThreadTitle,
          image: "square.and.pencil",
          subactions: destinations.map(({ projectRef, projectLabel, environmentLabel }) => ({
            id: `new-thread:${scopedProjectKey(projectRef)}`,
            title: projectLabel,
            ...(environmentLabel ? { subtitle: environmentLabel } : {}),
          })),
        }
      : {
          id: `new-thread:${destinations[0] ? scopedProjectKey(destinations[0].projectRef) : ""}`,
          title: newThreadTitle,
          image: "square.and.pencil",
          attributes: { disabled: destinations.length === 0 },
        },
  ];
  if (threadGroupPinnable(heading.section))
    menu.push({
      id: "pin",
      title: pinned ? gt`Unpin group` : gt`Pin group`,
      image: pinned ? "pin.slash" : "pin",
      attributes: { disabled: !canPin },
    });
  menu.push({
    id: "settle",
    title: settled ? gt`Reopen group` : gt`Settle group`,
    image: settled ? "arrow.uturn.backward" : "checkmark",
    attributes: { disabled: !canSettle },
  });
  menu.push(
    heading.section === "snoozed"
      ? { id: "wake", title: gt`Wake group`, image: "clock", attributes: { disabled: !canSnooze } }
      : {
          id: "snooze",
          title: gt`Snooze group`,
          image: "clock",
          attributes: { disabled: !canSnooze },
          subactions: [
            ...(props.presets ?? []).map((preset) => ({
              id: `snooze:${preset.id}`,
              title: preset.label,
              subtitle: preset.whenLabel,
              attributes: { disabled: !canSnooze },
            })),
            {
              id: "snooze:custom",
              title: gt({ context: "custom snooze time" })`Custom…`,
              attributes: { disabled: !canSnooze },
            },
          ],
        },
  );
  const run = (choice: Exclude<ThreadGroupHeadingAction, "snooze"> | { snoozedUntil: string }) => {
    const plan = resolveThreadGroupHeadingAction({
      heading,
      action: typeof choice === "string" ? choice : "snooze",
      threads: appAtomRegistry.get(environmentThreadShells.threadShellsAtom),
      now: new Date().toISOString(),
    });
    switch (plan.kind) {
      case "pin":
        return void actions.pinThreads(plan.threads);
      case "unpin":
        return void actions.unpinThreads(plan.threads);
      case "settle":
        return void actions.settleThreads(plan.threads);
      case "unsettle":
        return void actions.unsettleThreads(plan.threads);
      case "unsnooze":
        return void actions.unsnoozeThreads(plan.threads);
      case "snooze":
        if (typeof choice !== "string" && canSnooze)
          void actions.snoozeThreads(plan.threads, choice.snoozedUntil);
        return;
      case "cannot-snooze":
        Dialog.alert(gt`Could not snooze group`, m(plan.reason));
    }
  };
  const choose = (event: string) => {
    if (event.startsWith("new-thread:")) {
      // A queued selection can arrive after the destinations change: look the project up, not a row.
      const key = event.slice("new-thread:".length);
      const destination = destinations.find((entry) => scopedProjectKey(entry.projectRef) === key);
      if (destination) props.onNewThreadInGroup(heading.group, destination.projectRef);
      return;
    }
    if (event === "pin" && canPin) return run("pin");
    if (event === "settle" && canSettle) return run("settle");
    if (!canSnooze) return;
    if (event === "wake") return run("wake");
    if (event === "snooze:custom") return setCustom(true);
    const result = resolveThreadListV2SnoozeMenuSelection({
      event,
      displayedPresets: props.presets ?? [],
      presets: environments.snoozePresetsByEnvironmentId.get(heading.environmentIds[0]!),
      now: new Date(),
    });
    if (result._tag === "selected") run({ snoozedUntil: result.preset.snoozedUntil });
    if (result._tag === "expired")
      Dialog.alert(
        gt`Could not snooze group`,
        gt`That snooze time has passed. Choose another time.`,
      );
  };
  return (
    <>
      <Menu
        accessibilityRole="button"
        accessibilityLabel={props.label}
        actions={menu}
        onPressAction={({ nativeEvent }) => choose(nativeEvent.event)}
      >
        <View className="flex-row items-center gap-2 px-4 py-3">
          <ThreadGroupIcon id={heading.group.id} />
          <AppText
            className="min-w-0 flex-1 font-che-medium text-sm text-foreground"
            numberOfLines={1}
          >
            {props.label}
          </AppText>
          <SymbolView
            name="ellipsis"
            size={16}
            tintColorClassName="accent-icon"
            type="monochrome"
          />
        </View>
      </Menu>
      {custom ? (
        <CustomSnoozeSheet
          onClose={() => setCustom(false)}
          onSnooze={(snoozedUntil) => run({ snoozedUntil })}
        />
      ) : null}
    </>
  );
}
