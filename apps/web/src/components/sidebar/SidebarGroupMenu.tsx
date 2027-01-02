import type { EnvironmentThreadShell } from "@cheche/client-runtime/state/models";
import { canSnooze } from "@cheche/client-runtime/state/thread-settled";
import type { EnvironmentId, ScopedProjectRef } from "@cheche/contracts";
import type { TimestampFormat } from "@cheche/contracts/settings";
import { T, useGT, useMessages } from "gt-react";
import {
  AlarmClockOffIcon,
  CircleCheckIcon,
  ClockIcon,
  EllipsisIcon,
  PencilIcon,
  PinIcon,
  PinOffIcon,
  SquarePenIcon,
  Undo2Icon,
  UngroupIcon,
} from "lucide-react";

import { requestCustomSnooze } from "../customSnoozeDialogStore";
import type { SidebarSection, ThreadGroupDestination } from "../Sidebar.logic";
import { pickSnoozePreset, type SnoozePreset } from "../Sidebar.snooze";
import { Button } from "../ui/button";
import {
  Menu,
  MenuItem,
  MenuItemDetail,
  MenuPopup,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "../ui/menu";

export function SidebarGroupMenu(props: {
  readonly id: string;
  readonly groupName: string;
  readonly members: readonly EnvironmentThreadShell[];
  readonly section: SidebarSection;
  readonly environmentId: EnvironmentId;
  readonly destinations: readonly ThreadGroupDestination[];
  readonly pinnable: boolean;
  readonly settled: boolean;
  readonly snoozed: boolean;
  readonly canPin: boolean;
  readonly canSettle: boolean;
  readonly canEdit: boolean;
  readonly snoozeNow: string;
  readonly timestampFormat: TimestampFormat;
  readonly presets: readonly SnoozePreset[];
  readonly menuOpen: boolean;
  readonly menuPoint: { x: number; y: number } | null;
  readonly onMenuOpenChange: (open: boolean) => void;
  readonly onNewThread: (projectRef: ScopedProjectRef) => void;
  readonly onPin: (id: string) => void;
  readonly onSettle: () => void;
  readonly onWake: () => void;
  readonly onSnooze: (preset: Pick<SnoozePreset, "snoozedUntil">) => void;
  readonly onEdit: (kind: "rename" | "dissolve") => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const {
    id,
    groupName,
    members,
    section,
    environmentId,
    destinations,
    pinnable,
    settled,
    snoozed,
    presets,
    menuOpen,
    menuPoint,
  } = props;
  return (
    <Menu open={menuOpen} onOpenChange={props.onMenuOpenChange}>
      <MenuTrigger
        render={
          <Button
            data-sidebar-action-for={id}
            size="icon-xs"
            variant="ghost-muted"
            aria-label={gt`Group actions for ${{ name: groupName }}`}
          />
        }
      >
        <EllipsisIcon />
      </MenuTrigger>
      <MenuPopup
        align={menuPoint ? "start" : "end"}
        {...(menuPoint
          ? {
              sideOffset: 0,
              anchor: {
                getBoundingClientRect: () =>
                  DOMRect.fromRect({ x: menuPoint.x, y: menuPoint.y, width: 0, height: 0 }),
              },
            }
          : {})}
      >
        {destinations.length > 1 ? (
          <MenuSub>
            <MenuSubTrigger>
              <SquarePenIcon />
              <T>New thread in group</T>
            </MenuSubTrigger>
            <MenuSubPopup>
              {destinations.map(({ projectRef, projectLabel, environmentLabel }) => (
                <MenuItem
                  key={`${projectRef.environmentId}:${projectRef.projectId}`}
                  onClick={() => props.onNewThread(projectRef)}
                >
                  {projectLabel}
                  {environmentLabel ? <MenuItemDetail>{environmentLabel}</MenuItemDetail> : null}
                </MenuItem>
              ))}
            </MenuSubPopup>
          </MenuSub>
        ) : (
          <MenuItem
            disabled={destinations.length === 0}
            onClick={() => {
              const [destination] = destinations;
              if (destination) props.onNewThread(destination.projectRef);
            }}
          >
            <SquarePenIcon />
            <T>New thread in group</T>
          </MenuItem>
        )}
        <MenuSeparator />
        {pinnable ? (
          <MenuItem disabled={!props.canPin} onClick={() => props.onPin(id)}>
            {section === "pinned" ? <PinOffIcon /> : <PinIcon />}
            {section === "pinned" ? <T>Unpin group</T> : <T>Pin group</T>}
          </MenuItem>
        ) : null}
        <MenuItem disabled={!props.canSettle} onClick={props.onSettle}>
          {settled ? <Undo2Icon /> : <CircleCheckIcon />}
          {settled ? <T>Reopen group</T> : <T>Settle group</T>}
        </MenuItem>
        {snoozed ? (
          <MenuItem disabled={!props.canSettle} onClick={props.onWake}>
            <AlarmClockOffIcon />
            <T>Wake group</T>
          </MenuItem>
        ) : (
          <MenuSub>
            <MenuSubTrigger
              disabled={
                !props.canSettle || !members.every((t) => canSnooze(t, { now: props.snoozeNow }))
              }
            >
              <ClockIcon />
              <T>Snooze group</T>
            </MenuSubTrigger>
            <MenuSubPopup>
              {presets.map((preset) => (
                <MenuItem
                  key={preset.id}
                  onClick={() => {
                    const choice = pickSnoozePreset(
                      presets,
                      preset.id,
                      props.timestampFormat,
                      environmentId,
                      m,
                    );
                    if (choice) props.onSnooze(choice);
                  }}
                >
                  {preset.label}
                  <MenuItemDetail>{preset.whenLabel}</MenuItemDetail>
                </MenuItem>
              ))}
              {presets.length ? <MenuSeparator /> : null}
              <MenuItem
                onClick={async () => {
                  const choice = await requestCustomSnooze();
                  if (choice) props.onSnooze(choice);
                }}
              >
                <T>Custom…</T>
              </MenuItem>
            </MenuSubPopup>
          </MenuSub>
        )}
        <MenuSeparator />
        <MenuItem disabled={!props.canEdit} onClick={() => props.onEdit("rename")}>
          <PencilIcon />
          <T>Rename group</T>
        </MenuItem>
        <MenuItem disabled={!props.canEdit} onClick={() => props.onEdit("dissolve")}>
          <UngroupIcon />
          <T>Ungroup threads</T>
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}
