import { groupIconFallbacks } from "@cheche/client-runtime/state/project-grouping";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import type {
  EnvironmentId,
  EnvironmentMachineKind,
  ResolvedKeybindingsConfig,
} from "@cheche/contracts";
import { T, useGT } from "gt-react";
import { CheckIcon, FolderIcon, FolderPlusIcon, SettingsIcon } from "lucide-react";
import {
  type Dispatch,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type RefObject,
} from "react";

import { useEnvironments } from "~/state/environments";
import { ProjectEnvironmentBadge } from "../ProjectEnvironmentBadge";
import { ProjectFavicon } from "../ProjectFavicon";
import { ProjectRowActions } from "../ProjectComboboxRow";
import { isProjectPinShortcut, ProjectPinButton } from "../ProjectPinButton";
import { shortcutLabelForCommand } from "../../keybindings";
import {
  ADD_PROJECT_SCOPE_ITEM_VALUE,
  filterSidebarProjectScopeItems,
  type SidebarProjectScopeMenuAction,
  type SidebarProjectScopeMenuState,
} from "../Sidebar.logic";
import { Button } from "../ui/button";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
  ComboboxSearchInput,
  ComboboxTrigger,
  useComboboxFilter,
} from "../ui/combobox";
import { TooltipScrollDismissArea } from "../ui/tooltip";
import { SidebarEnvironmentFilter } from "./SidebarEnvironmentFilter";
import { SidebarHeaderIconButton } from "./SidebarThreadHeader";

export interface SidebarProjectScopeItem {
  readonly value: string;
  readonly label: string;
}

export function SidebarProjectScopeMenu({
  projectScopeItems,
  projectScopeMenuState,
  dispatchProjectScopeMenu,
  selectedProjectScopeItem,
  projectScopeKeys,
  setProjectScopeKeys,
  toggleProjectScopeKey,
  openAddProjectCommandPalette,
  suppressNextScopeChangeRef,
  highlightedProjectScopeKeyRef,
  projectGroupByScopeKey,
  canPinProject,
  keybindings,
  toggleProjectGroupPin,
  handleProjectSettings,
  showProjectEnvironments,
  primaryEnvironmentId,
  environmentMachineById,
  showEnvironmentFilter,
  environmentLabel,
  selectedEnvironmentCount,
  excludedEnvironmentIds,
  changeEnvironmentFilter,
  filtered,
  projectLabel,
  triggerIcon,
}: {
  readonly projectScopeItems: ReadonlyArray<SidebarProjectScopeItem>;
  readonly projectScopeMenuState: SidebarProjectScopeMenuState;
  readonly dispatchProjectScopeMenu: Dispatch<SidebarProjectScopeMenuAction>;
  readonly selectedProjectScopeItem: SidebarProjectScopeItem | null;
  readonly projectScopeKeys: ReadonlyArray<string>;
  readonly setProjectScopeKeys: (keys: ReadonlyArray<string>) => void;
  readonly toggleProjectScopeKey: (key: string) => void;
  readonly openAddProjectCommandPalette: () => void;
  readonly suppressNextScopeChangeRef: RefObject<boolean>;
  readonly highlightedProjectScopeKeyRef: RefObject<string | null>;
  readonly projectGroupByScopeKey: ReadonlyMap<string, SidebarProjectSnapshot>;
  readonly canPinProject: (project: SidebarProjectSnapshot) => boolean;
  readonly keybindings: ResolvedKeybindingsConfig;
  readonly toggleProjectGroupPin: (project: SidebarProjectSnapshot) => void;
  readonly handleProjectSettings: (
    event: ReactMouseEvent<HTMLElement> | ReactKeyboardEvent<HTMLInputElement>,
    project: SidebarProjectSnapshot,
  ) => void | Promise<void>;
  readonly showProjectEnvironments: boolean;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly environmentMachineById: ReadonlyMap<EnvironmentId, EnvironmentMachineKind>;
  readonly showEnvironmentFilter: boolean;
  readonly environmentLabel: string;
  readonly selectedEnvironmentCount: number;
  readonly excludedEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly changeEnvironmentFilter: (excludedIds: ReadonlySet<EnvironmentId>) => void;
  readonly filtered: boolean;
  readonly projectLabel: string;
  readonly triggerIcon: ReactNode;
}) {
  const gt = useGT();
  const { environments } = useEnvironments();
  const projectScopeFilter = useComboboxFilter();
  const filteredProjectScopeItems = filterSidebarProjectScopeItems({
    items: projectScopeItems,
    query: projectScopeMenuState.query,
    matches: (item, query) =>
      projectScopeFilter.contains(item, query, (candidate) => candidate.label),
  });

  return (
    <Combobox
      items={projectScopeItems}
      filteredItems={filteredProjectScopeItems}
      autoHighlight
      itemToStringLabel={(item) => item.label}
      isItemEqualToValue={(a, b) => a.value === b.value}
      open={projectScopeMenuState.open}
      onOpenChange={(open, eventDetails) => {
        if (eventDetails.isCanceled) return;
        if (open) suppressNextScopeChangeRef.current = false;
        dispatchProjectScopeMenu({ type: "open-changed", open });
      }}
      onItemHighlighted={(item) => {
        highlightedProjectScopeKeyRef.current = item?.value ?? null;
      }}
      value={selectedProjectScopeItem}
      onValueChange={(item, eventDetails) => {
        if (suppressNextScopeChangeRef.current) {
          suppressNextScopeChangeRef.current = false;
          return;
        }
        if (!item) return;
        if (item.value === ADD_PROJECT_SCOPE_ITEM_VALUE) {
          dispatchProjectScopeMenu({ type: "open-changed", open: false });
          openAddProjectCommandPalette();
        } else if (item.value === "all") {
          setProjectScopeKeys([]);
        } else if (eventDetails.event instanceof MouseEvent && eventDetails.event.shiftKey) {
          // Canceling skips Base UI's commit, which would freeze the search query, and its close.
          eventDetails.cancel();
          toggleProjectScopeKey(item.value);
        } else {
          setProjectScopeKeys([item.value]);
        }
      }}
    >
      <ComboboxTrigger
        render={
          <SidebarHeaderIconButton
            label={
              filtered
                ? gt`${{ projects: projectLabel }} · ${{ environments: environmentLabel }}`
                : projectLabel
            }
          />
        }
      >
        {triggerIcon}
      </ComboboxTrigger>
      {/* Refocusing the trigger after a pointer close shows its focus ring and opens its tooltip. */}
      <ComboboxPopup
        maxHeight={showEnvironmentFilter ? "available" : "default"}
        align="start"
        collisionAvoidance={{ side: "flip", align: "shift" }}
        className="w-[min(18rem,var(--available-width))] overflow-hidden"
        finalFocus={(closeType) => closeType === "keyboard"}
        render={<TooltipScrollDismissArea holdPositionOnExit />}
      >
        <ComboboxSearchInput
          aria-label={gt`Search projects`}
          placeholder={gt`Search projects...`}
          value={projectScopeMenuState.query}
          onKeyDown={(event) => {
            if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229) {
              return;
            }
            const scopeKey = highlightedProjectScopeKeyRef.current;
            const project = scopeKey ? projectGroupByScopeKey.get(scopeKey) : null;
            // The thread pin shortcut pins the highlighted project here.
            if (project && canPinProject(project) && isProjectPinShortcut(event, keybindings)) {
              event.preventDefault();
              event.stopPropagation();
              toggleProjectGroupPin(project);
              return;
            }
            if (event.ctrlKey || event.altKey || event.metaKey) return;
            if (event.shiftKey && event.key === "Enter") {
              if (!project) return;
              event.preventDefault();
              toggleProjectScopeKey(project.projectKey);
              return;
            }
            if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) {
              return;
            }
            if (project) handleProjectSettings(event, project);
          }}
          onChange={(event) =>
            dispatchProjectScopeMenu({
              type: "query-changed",
              query: event.target.value,
            })
          }
        />
        <ComboboxEmpty>
          <T>No matching projects.</T>
        </ComboboxEmpty>
        <ComboboxList aria-multiselectable>
          {(item: SidebarProjectScopeItem) => {
            if (item.value === ADD_PROJECT_SCOPE_ITEM_VALUE) {
              return (
                <ComboboxItem key={item.value} hideIndicator value={item}>
                  <FolderPlusIcon className="size-4 shrink-0" />
                  <span className="min-w-0 truncate text-sm">{item.label}</span>
                  {/* Keeps "Add project" as tall as the project rows. */}
                  <span className="ml-auto size-7 shrink-0 sm:size-6" />
                </ComboboxItem>
              );
            }
            const project = projectGroupByScopeKey.get(item.value) ?? null;
            const isSelected = project
              ? projectScopeKeys.includes(item.value)
              : projectScopeKeys.length === 0;
            return (
              <ComboboxItem
                key={item.value}
                hideIndicator
                value={item}
                aria-selected={isSelected}
                // The icon badge marks selection; Base UI's single value would shade one row.
                data-selected={undefined}
                onContextMenu={(event) => {
                  if (project) handleProjectSettings(event, project);
                }}
              >
                <ProjectScopeRowIcon isSelected={isSelected}>
                  {project ? (
                    <ProjectFavicon
                      project={project}
                      fallbackProjects={groupIconFallbacks(project.memberProjects, project)}
                      className="size-4 shrink-0"
                    />
                  ) : (
                    <FolderIcon className="size-4 shrink-0" />
                  )}
                </ProjectScopeRowIcon>
                <span className="min-w-0 truncate text-sm">{item.label}</span>
                {project && showProjectEnvironments ? (
                  <ProjectEnvironmentBadge
                    group={project}
                    primaryEnvironmentId={primaryEnvironmentId}
                    machineByEnvironmentId={environmentMachineById}
                  />
                ) : null}
                {project ? (
                  <ProjectRowActions
                    pin={
                      canPinProject(project) ? (
                        <ProjectPinButton
                          name={project.displayName}
                          pinned={project.pinned}
                          shortcutLabel={shortcutLabelForCommand(keybindings, "thread.pin")}
                          onToggle={() => toggleProjectGroupPin(project)}
                        />
                      ) : null
                    }
                    settings={
                      <Button
                        size="icon-xs"
                        variant="ghost-muted"
                        tabIndex={-1}
                        aria-hidden="true"
                        title={gt`Project settings for ${{ project: project.displayName }}`}
                        onPointerDown={(event) => event.stopPropagation()}
                        onClick={(event) => {
                          void handleProjectSettings(event, project);
                        }}
                      >
                        <SettingsIcon className="size-3.5" />
                      </Button>
                    }
                  />
                ) : (
                  // Keeps "All projects" as tall as the project rows.
                  <span className="ml-auto size-7 shrink-0 sm:size-6" />
                )}
              </ComboboxItem>
            );
          }}
        </ComboboxList>
        {showEnvironmentFilter ? (
          <SidebarEnvironmentFilter
            label={environmentLabel}
            selectedCount={selectedEnvironmentCount}
            environments={environments}
            excludedEnvironmentIds={excludedEnvironmentIds}
            machineByEnvironmentId={environmentMachineById}
            primaryEnvironmentId={primaryEnvironmentId}
            onChange={changeEnvironmentFilter}
          />
        ) : null}
      </ComboboxPopup>
    </Combobox>
  );
}

function ProjectScopeRowIcon(props: { isSelected: boolean; children: ReactNode }) {
  return (
    <span className="relative flex shrink-0">
      {props.children}
      {props.isSelected ? (
        <span className="pointer-events-none absolute -right-1 -bottom-1 grid size-3 place-items-center rounded-full bg-primary ring-2 ring-popover">
          <CheckIcon className="size-2 text-primary-foreground" strokeWidth={4} aria-hidden />
        </span>
      ) : null}
    </span>
  );
}
