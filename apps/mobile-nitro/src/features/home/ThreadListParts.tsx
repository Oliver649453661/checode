import { useRef } from "react";
import type { SnoozePresetSetting } from "@cheche/contracts/settings";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentThreadShells } from "../../state/threads.ts";
import { ContextMenu, type MenuEntry } from "../../ui/ContextMenu.tsx";
import { alert } from "../../ui/uikit.ts";
import * as Actions from "./threadListActions.ts";
import { ThreadGroupIcon } from "./ThreadGroupEditSheet.tsx";
import { rowSnoozeMenu } from "./ThreadListRow.tsx";
import type { HomeProjectScope } from "@cheche/client-runtime/state/home-project-scopes";
import { groupIconFallbacks } from "@cheche/client-runtime/state/project-grouping";
import {
  THREAD_LIST_SETTLED_PAGE_COUNT,
  resolveThreadGroupHeadingAction,
  threadListMinute,
  resolveThreadListV2SnoozeMenuSelection,
  type ThreadGroupHeadingAction,
  type ThreadListGroupHeading,
  type ProjectFolderDot,
} from "@cheche/client-runtime/state/thread-list";
import { msg, plural, part } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";

import { m, useMessages } from "../../i18n/messages.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ProjectFavicon } from "../../ui/ProjectFavicon.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";
import { useTheme, type Theme } from "../../ui/theme.ts";

const SHELF_LABELS = {
  working: msg({ context: "thread list section" })`Working`,
  snoozed: msg({ context: "thread list section" })`Snoozed`,
  settled: msg({ context: "thread list section" })`Settled`,
} as const;

// apps/mobile's sidebar pane: an 8 pt list gutter plus 0.75 rem (10.5 pt) of row padding.
const SIDEBAR_EDGE_INSET = 18.5;

/** apps/mobile's ThreadListV2ShelfHeader: a label, the shelf's count, and a disclosure chevron. */
export function ShelfHeader(props: {
  readonly kind: keyof typeof SHELF_LABELS;
  readonly count: number;
  readonly expanded: boolean;
  readonly onToggle: () => void;
  /** On the split view's drawer surface, where apps/mobile uses the drawer's own roles. */
  readonly sidebarPane?: boolean;
}) {
  const theme = useTheme();
  const m = useMessages();
  const color = props.sidebarPane === true ? theme.drawerForegroundMuted : theme.muted;
  return (
    <Pressable
      onPress={props.onToggle}
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        minHeight: 32,
        paddingLeft: props.sidebarPane === true ? SIDEBAR_EDGE_INSET : 20,
        paddingRight: props.sidebarPane === true ? SIDEBAR_EDGE_INSET : 20,
      }}
    >
      <Text
        fontSize={13}
        fontWeight="medium"
        color={color}
        numberOfLines={1}
        iosRenderer="core-text"
        layout={{ flex: 1 }}
      >
        {m(SHELF_LABELS[props.kind])}
      </Text>
      <Text fontSize={13} color={color}>
        {String(props.count)}
      </Text>
      <Icon name={props.expanded ? "chevron.down" : "chevron.right"} size={12} color={color} />
    </Pressable>
  );
}

const FOLDER_DOT_COLOR: Record<ProjectFolderDot, (theme: Theme) => string> = {
  attention: (theme) => theme.warningForeground,
  failed: (theme) => theme.danger,
  unread: (theme) => theme.done,
  working: (theme) => theme.working,
};

export function ProjectFolderHeader(props: {
  readonly scope: HomeProjectScope;
  readonly collapsed: boolean;
  readonly hiddenCount: number;
  readonly dot: ProjectFolderDot | null;
  readonly onToggle: () => void;
  readonly onNewThread?: (() => void) | undefined;
  readonly sidebarPane?: boolean;
}) {
  const theme = useTheme();
  const project = props.scope.representative;
  const sidebarPane = props.sidebarPane === true;
  const titleColor = sidebarPane ? theme.drawerForeground : theme.foreground;
  const mutedColor = sidebarPane ? theme.drawerForegroundMuted : theme.muted;
  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        marginTop: 8,
        paddingLeft: sidebarPane ? SIDEBAR_EDGE_INSET : 20,
        paddingRight: sidebarPane ? 10 : 12,
      }}
    >
      <Pressable
        onPress={props.onToggle}
        layout={{
          flex: 1,
          minHeight: 40,
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          paddingRight: 8,
        }}
      >
        <ProjectFavicon
          environmentId={project.environmentId}
          projectTitle={project.title}
          workspaceRoot={project.workspaceRoot}
          faviconPath={project.faviconPath}
          projectIcon={project.projectIcon}
          size={20}
          fallbackProjects={groupIconFallbacks(props.scope.projects, project)}
        />
        <Text
          fontSize={16}
          fontWeight="medium"
          color={titleColor}
          numberOfLines={1}
          iosRenderer="label"
          layout={{ flex: 1 }}
        >
          {props.scope.title}
        </Text>
        {props.dot !== null ? (
          <View
            layout={{ width: 6, height: 6 }}
            style={{ background: FOLDER_DOT_COLOR[props.dot](theme), cornerRadius: 3 }}
          />
        ) : null}
        {props.collapsed && props.hiddenCount > 0 ? (
          <Text fontSize={12} color={mutedColor}>
            {String(props.hiddenCount)}
          </Text>
        ) : null}
      </Pressable>
      {props.onNewThread === undefined ? null : (
        <Pressable
          onPress={props.onNewThread}
          layout={{ width: 32, height: 40, alignItems: "center", justifyContent: "center" }}
        >
          <Icon name="plus" size={14} color={mutedColor} />
        </Pressable>
      )}
      <Pressable
        onPress={props.onToggle}
        layout={{ width: 28, height: 40, alignItems: "center", justifyContent: "center" }}
      >
        <Icon
          name={props.collapsed ? "chevron.right" : "chevron.down"}
          size={12}
          color={mutedColor}
        />
      </Pressable>
    </View>
  );
}

export function ProjectFolderMoreRow(props: {
  readonly hiddenCount: number;
  readonly onPress: () => void;
  readonly sidebarPane?: boolean;
}) {
  const theme = useTheme();
  const m = useMessages();
  const sidebarPane = props.sidebarPane === true;
  const color = sidebarPane ? theme.drawerForegroundMuted : theme.muted;
  const count = props.hiddenCount;
  return (
    <Pressable
      onPress={props.onPress}
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        minHeight: 36,
        paddingLeft: sidebarPane ? SIDEBAR_EDGE_INSET + 28 : 48,
        paddingRight: sidebarPane ? SIDEBAR_EDGE_INSET : 20,
      }}
    >
      <Icon name={count === 0 ? "chevron.up" : "chevron.down"} size={13} color={color} />
      <Text fontSize={14} color={color} layout={{ flex: 1 }}>
        {count > 0
          ? m(
              msg`${plural({ count }, { one: part`Show ${{ count }} more`, other: part`Show ${{ count }} more` })}`,
            )
          : m(msg("Show less"))}
      </Text>
    </Pressable>
  );
}

/** apps/mobile's ThreadListV2ShowMoreRow under the Settled shelf: the next page of settled rows. */
export function ShowMoreRow(props: {
  readonly hiddenCount: number;
  readonly onPress: () => void;
  readonly sidebarPane?: boolean;
}) {
  const theme = useTheme();
  const m = useMessages();
  const color = props.sidebarPane === true ? theme.drawerForegroundMuted : theme.muted;
  const count = Math.min(props.hiddenCount, THREAD_LIST_SETTLED_PAGE_COUNT);
  return (
    <Pressable
      onPress={props.onPress}
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        minHeight: 36,
        paddingLeft: props.sidebarPane === true ? SIDEBAR_EDGE_INSET : 20,
        paddingRight: props.sidebarPane === true ? SIDEBAR_EDGE_INSET : 20,
      }}
    >
      <Icon name="chevron.down" size={14} color={color} />
      <Text fontSize={14} color={color} layout={{ flex: 1 }}>
        {m(
          msg`${plural({ count }, { one: part`Show ${{ count }} more`, other: part`Show ${{ count }} more` })}`,
        )}
      </Text>
    </Pressable>
  );
}

/** apps/mobile's EmptyState card, under the filters when the list has nothing to show. */
export function ListEmptyCard(props: { readonly title: string; readonly detail: string }) {
  const theme = useTheme();
  return (
    <View layout={{ paddingLeft: 16, paddingRight: 16, paddingTop: 8 }}>
      <View
        layout={{ padding: 20 }}
        style={{ background: theme.card, borderColor: theme.border, cornerRadius: 22 }}
      >
        <Text fontSize={18} fontWeight="bold" color={theme.foreground}>
          {props.title}
        </Text>
        <Text
          fontSize={14}
          lineHeight={22}
          color={theme.muted}
          numberOfLines={0}
          layout={{ marginTop: 8 }}
        >
          {props.detail}
        </Text>
      </View>
    </View>
  );
}

/** apps/mobile's plain EmptyState, centered, for a workspace with no threads to list. */
export function HomeEmptyState(props: {
  readonly title: string;
  readonly detail: string;
  /** Shows a spinner below, while environments or the first snapshot load. */
  readonly loading?: boolean;
  readonly action?: { readonly label: string; readonly onPress: () => void };
  readonly sidebarPane?: boolean;
}) {
  const theme = useTheme();
  const insets = useSafeArea("top", "bottom", "left", "right");
  return (
    <View
      layout={{
        flex: 1,
        alignItems: "center",
        justifyContent: "center",
        paddingTop: insets.top,
        paddingBottom: insets.bottom,
        paddingLeft: insets.left + 32,
        paddingRight: insets.right + 32,
      }}
      style={{ background: props.sidebarPane === true ? theme.drawer : theme.screen }}
    >
      <View layout={{ alignSelf: "stretch", maxWidth: 430, alignItems: "center", padding: 32 }}>
        <Text
          fontSize={21}
          lineHeight={28}
          fontWeight="bold"
          color={theme.foreground}
          textAlign="center"
          numberOfLines={0}
        >
          {props.title}
        </Text>
        <Text
          fontSize={16}
          lineHeight={23}
          color={theme.muted}
          textAlign="center"
          numberOfLines={0}
          layout={{ marginTop: 8 }}
        >
          {props.detail}
        </Text>
        {props.loading === true ? (
          <ActivityIndicator layout={{ marginTop: 16, width: 24, height: 24 }} />
        ) : null}
        {props.action === undefined ? null : (
          <Pressable
            onPress={props.action.onPress}
            layout={{
              marginTop: 20,
              height: 44,
              paddingLeft: 20,
              paddingRight: 20,
              justifyContent: "center",
            }}
            style={{ background: theme.primary, cornerRadius: 22 }}
          >
            <Text fontSize={16} fontWeight="semibold" color={theme.primaryForeground}>
              {props.action.label}
            </Text>
          </Pressable>
        )}
      </View>
    </View>
  );
}

async function runThreadGroupHeadingAction(
  heading: ThreadListGroupHeading,
  choice: Exclude<ThreadGroupHeadingAction, "snooze"> | { readonly snoozedUntil: string },
) {
  const plan = resolveThreadGroupHeadingAction({
    heading,
    action: typeof choice === "string" ? choice : "snooze",
    threads: appAtomRegistry.get(environmentThreadShells.threadShellsAtom),
    now: new Date().toISOString(),
  });
  switch (plan.kind) {
    case "pin":
      return void (await Actions.pinThreads(plan.threads));
    case "unpin":
      return void (await Actions.unpinThreads(plan.threads));
    case "settle":
      return void (await Actions.settleThreads(plan.threads));
    case "unsettle":
      return void (await Actions.unsettleThreads(plan.threads));
    case "unsnooze":
      return void (await Actions.unsnoozeThreads(plan.threads));
    case "snooze":
      if (typeof choice !== "string")
        await Actions.snoozeThreads(plan.threads, choice.snoozedUntil);
      return;
    case "cannot-snooze":
      alert(m(msg("Could not snooze group")), m(plan.reason));
  }
}

export interface GroupHeaderProps {
  readonly heading: ThreadListGroupHeading;
  readonly wake: string | undefined;
  readonly presets: ReadonlyArray<SnoozePresetSetting> | undefined;
  readonly canPin: boolean;
  readonly canSettle: boolean;
  readonly canSnooze: boolean;
  readonly sidebarPane?: boolean;
  readonly onToggle: () => void;
}

export function ThreadGroupHeader(props: GroupHeaderProps) {
  const theme = useTheme();
  const resolve = useMessages();
  const { heading } = props;
  const sidebarPane = props.sidebarPane === true;
  const titleColor = sidebarPane ? theme.drawerForeground : theme.foreground;
  const secondaryColor = sidebarPane ? theme.drawerForegroundMuted : theme.secondary;
  const shown = useRef<{
    readonly key: string;
    readonly menu: ReturnType<typeof rowSnoozeMenu>;
  } | null>(null);
  const items = () => {
    const entries: MenuEntry[] = [];
    if (props.canPin)
      entries.push({
        id: "pin",
        title: heading.section === "pinned" ? resolve(msg("Unpin")) : resolve(msg("Pin")),
      });
    if (props.canSettle)
      entries.push({
        id: "settle",
        title: heading.section === "settled" ? resolve(msg("Reopen")) : resolve(msg("Settle")),
      });
    if (props.canSnooze) {
      if (heading.section === "snoozed") entries.push({ id: "wake", title: resolve(msg("Wake")) });
      else {
        const menu = rowSnoozeMenu(
          threadListMinute(new Date().toISOString()),
          props.presets,
          resolve,
        );
        shown.current = { key: heading.key, menu };
        entries.push({
          id: "snooze",
          title: resolve(msg("Snooze until")),
          children: menu.entries,
        });
      }
    }
    return entries;
  };
  const select = async (id: string) => {
    if (
      (id === "pin" && props.canPin) ||
      (id === "settle" && props.canSettle) ||
      (id === "wake" && props.canSnooze)
    )
      return runThreadGroupHeadingAction(heading, id);
    if (!props.canSnooze) return;
    if (id === "snooze:custom") {
      const snoozedUntil = await Actions.chooseCustomSnooze();
      if (snoozedUntil) await runThreadGroupHeadingAction(heading, { snoozedUntil });
      return;
    }
    const choice = resolveThreadListV2SnoozeMenuSelection({
      event: id,
      displayedPresets: shown.current?.key === heading.key ? shown.current.menu.presets : [],
      now: new Date(),
      presets: props.presets,
      resolve,
    });
    if (choice._tag === "selected")
      await runThreadGroupHeadingAction(heading, { snoozedUntil: choice.preset.snoozedUntil });
    if (choice._tag === "expired")
      alert(
        resolve(msg("Could not snooze group")),
        resolve(msg("That snooze time has passed. Choose another time.")),
      );
  };
  return (
    <ContextMenu items={items} onSelect={(id) => void select(id)}>
      <Pressable
        onPress={props.onToggle}
        layout={{
          minHeight: 44,
          paddingHorizontal: 18,
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
        }}
      >
        <Icon
          name={heading.collapsed ? "chevron.right" : "chevron.down"}
          size={13}
          color={secondaryColor}
        />
        <ThreadGroupIcon id={heading.group.id} />
        <Text
          fontSize={15}
          fontWeight="medium"
          color={titleColor}
          numberOfLines={1}
          layout={{ flex: 1 }}
        >
          {heading.group.name}
        </Text>
        {props.wake ? (
          <Text fontSize={13} color={secondaryColor}>
            {props.wake}
          </Text>
        ) : null}
        <Text
          fontSize={14}
          color={secondaryColor}
        >{`${heading.count}${heading.partial ? "+" : ""}`}</Text>
      </Pressable>
    </ContextMenu>
  );
}
