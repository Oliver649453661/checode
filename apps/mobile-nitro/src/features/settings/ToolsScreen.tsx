import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@cheche/client-runtime/state/runtime";
import { errorDisplayMessage } from "@cheche/client-runtime/errors";
import type { McpServerFormMode } from "@cheche/client-runtime/mcp-server-form";
import {
  agentMcpServerList,
  ALL_AGENTS,
  classifyMcpServerGroup,
  configOf,
  formatAgentSourcesCompact,
  GATEWAY_OFF_MESSAGES,
  gatewayOffImpact,
  groupMcpServers,
  isAgentMcpServerInChe,
  MCP_SERVER_GROUP_LABELS,
  mcpServerNote,
  mcpServerNoteCopy,
  offersMcpSignIn,
  removeMcpServer,
  removeMcpServerCopy,
  type McpServerCommands,
} from "@cheche/client-runtime/tools-settings";
import {
  type AgentMcpServer,
  AuthSettingsWriteScope,
  type EnvironmentId,
  isManagedSettingPath,
  type McpGatewayServer,
  type McpServerConfig,
  mcpServerTransportSummary,
  type ServerSettingsPatch,
  suggestMcpServerName,
} from "@cheche/contracts";
import { AsyncResult, type Atom } from "effect/reactivity";
import { msg } from "gt-i18n";
import { useNavigation } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { type ReactNode, useEffect, useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { formatQueryError } from "../../state/forge.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { FilterMenuChip } from "../../ui/MenuChips.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert, confirmAlert } from "../../ui/uikit.ts";
import { openMcpSignInSheet } from "../thread/McpSignInSheet.tsx";
import { ActionRow, Note, SETTINGS_SECTION_GAP, SettingsPage } from "./controls.tsx";
import { EllipsisMenu } from "./EllipsisMenu.tsx";
import {
  type SettingsTarget,
  useSettingsEnvironmentMenu,
  useSettingsScopeFilter,
} from "./EnvironmentPicker.tsx";
import { startMcpServerEditor } from "./mcpServerEditor.ts";

export const TOOLS_TITLE = msg("Tools");

function useQuery<A, E>(atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>) {
  const result = useAtomValue(atom);
  const refresh = useAtomRefresh(atom);
  return {
    data: AsyncResult.getOrElse(result, () => null),
    error: result._tag === "Failure" ? formatQueryError(result.cause) : null,
    isPending: result.waiting,
    refresh,
  };
}

/** The commands here only log a failure, so the user hears about it this way. */
const alertFailure = (result: AtomCommandResult<unknown, unknown>) => {
  if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
  alert(
    mNow(msg("The settings could not be saved.")),
    errorDisplayMessage(squashAtomCommandFailure(result), mNow) ??
      mNow(msg("The environment request failed.")),
  );
};

const quiet = { reportFailure: false, reportDefect: false } as const;

export function ToolsScreen() {
  const m = useMessages();
  const environmentMenu = useSettingsEnvironmentMenu();
  const { selectedTargets, selectedProjectKey } = useSettingsScopeFilter();
  return (
    <View layout={{ flex: 1 }}>
      <NavigationBar
        itemStyle="standard"
        title={{ text: m(TOOLS_TITLE) }}
        {...(environmentMenu.filters === null ? {} : { filters: environmentMenu.filters })}
      />
      <SettingsPage>
        {selectedTargets.length === 0 ? (
          <Note>{m(msg("Use the filter above to select a connected environment."))}</Note>
        ) : (
          selectedTargets.map((target) => (
            <EnvironmentTools
              key={target.environmentId}
              target={target}
              labelled={selectedTargets.length > 1}
              selectedProjectKey={selectedProjectKey}
            />
          ))
        )}
      </SettingsPage>
    </View>
  );
}

function EnvironmentTools(props: {
  readonly target: SettingsTarget;
  readonly labelled: boolean;
  readonly selectedProjectKey: string | null;
}) {
  const m = useMessages();
  const environmentId = props.target.environmentId;
  const settings = props.target.serverConfig.settings;
  const policy = props.target.serverConfig.managedPolicy;
  const projectScoped = props.selectedProjectKey !== null;
  // A server just added at an address signs in as soon as its row shows it offers one.
  const [signInNext, setSignInNext] = useState<string | null>(null);
  // Changing servers and reading other agents' configs both need the providers permission.
  const canManage = useAtomValue(
    serverEnvironment.mcpGatewaySignInStart.permissionAtom(environmentId),
  );
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  // The environment's servers are environment-wide, like the other settings a project can't change.
  const canChange = canManage && canWriteSettings;
  const canEdit = canChange && !projectScoped;
  const writeDisabledReason =
    canManage && !canWriteSettings
      ? m(msg("This connection lacks permission to change settings on the selected environment."))
      : undefined;
  const editDisabledReason =
    writeDisabledReason ??
    (canManage && projectScoped
      ? m(msg("These servers apply to the whole environment. Select All projects to change them."))
      : undefined);
  const managed =
    policy === undefined ? undefined : m(msg`Managed by ${{ organization: policy.organization }}.`);
  const lockedReason = (name: string) =>
    isManagedSettingPath(policy, `mcpServers.${name}`) ? managed : undefined;
  const addLockedReason = policy?.lockedSettings.includes("mcpServers") ? managed : undefined;
  const titled = (title: string) =>
    props.labelled ? m(msg`${{ title }} · ${{ label: props.target.label }}`) : title;
  const run = async (command: Promise<AtomCommandResult<unknown, unknown>>) => {
    const result = await command;
    alertFailure(result);
    return result;
  };

  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const openForm = (mode: McpServerFormMode) => {
    startMcpServerEditor({
      environmentId,
      mode,
      onAdded: (name, config) => {
        if (config.transport.type === "http") setSignInNext(name);
      },
    });
    navigation.navigate("McpServer");
  };
  // SettingsPage spaces only its own blocks, and this component is one block.
  return (
    <View layout={{ gap: SETTINGS_SECTION_GAP }}>
      <McpServerSections
        environmentId={environmentId}
        title={titled(m(msg("MCP servers")))}
        configs={settings.mcpServers}
        canManage={canManage}
        canEdit={canEdit}
        editDisabledReason={editDisabledReason}
        lockedReason={lockedReason}
        onEdit={(name, config) => openForm({ kind: "edit", name, config })}
        signInNext={signInNext}
        onSignInNextHandled={() => setSignInNext(null)}
        {...(canManage
          ? {
              add: {
                disabled: !canEdit || addLockedReason !== undefined,
                lockedReason: addLockedReason,
                onPress: () => openForm({ kind: "add" }),
              },
            }
          : {})}
        run={run}
      />
      {canManage ? (
        <AgentMcpServerSection
          environmentId={environmentId}
          title={titled(m(msg("Found in your agents")))}
          settings={settings}
          canAdd={canEdit && addLockedReason === undefined}
          lockedReason={addLockedReason}
          onImport={(server) =>
            openForm({
              kind: "import",
              server,
              name: suggestMcpServerName(server.name, new Set(Object.keys(settings.mcpServers))),
            })
          }
        />
      ) : null}
    </View>
  );
}

type Run = (
  command: Promise<AtomCommandResult<unknown, unknown>>,
) => Promise<AtomCommandResult<unknown, unknown>>;

const signOutCommand = (
  environmentId: EnvironmentId,
  input: Parameters<McpServerCommands["signOut"]>[0],
) =>
  runAtomCommand(
    appAtomRegistry,
    serverEnvironment.mcpGatewaySignOut,
    { environmentId, input },
    quiet,
  );

const saveCommand = (environmentId: EnvironmentId, patch: ServerSettingsPatch) =>
  runAtomCommand(
    appAtomRegistry,
    serverEnvironment.updateSettings,
    { environmentId, input: { patch } },
    quiet,
  );

async function runWithBusy(setBusy: (busy: boolean) => void, work: () => Promise<unknown>) {
  setBusy(true);
  try {
    await work();
  } finally {
    setBusy(false);
  }
}

function useRemoveMcpServer(environmentId: EnvironmentId, run: Run) {
  const m = useMessages();
  const [removing, setRemoving] = useState(false);
  const remove = async (name: string, source: Parameters<typeof removeMcpServer>[1]) => {
    const confirmed = await confirmAlert({
      title: m(msg`Remove ${{ server: name }}?`),
      message: m(removeMcpServerCopy(source)),
      confirmTitle: m(msg("Remove")),
      destructive: true,
    });
    if (!confirmed) return;
    await runWithBusy(setRemoving, () =>
      run(
        removeMcpServer(name, source, {
          signOut: (input) => signOutCommand(environmentId, input),
          save: (patch) => saveCommand(environmentId, patch),
        }),
      ),
    );
  };
  return { removing, remove };
}

function McpServerSections(props: {
  readonly environmentId: EnvironmentId;
  readonly title: string;
  readonly configs: Readonly<Record<string, McpServerConfig>>;
  readonly canManage: boolean;
  readonly canEdit: boolean;
  readonly editDisabledReason: string | undefined;
  readonly lockedReason: (name: string) => string | undefined;
  readonly onEdit?: (name: string, config: McpServerConfig) => void;
  readonly add?: {
    readonly disabled: boolean;
    readonly lockedReason: string | undefined;
    readonly onPress: () => void;
  };
  readonly signInNext?: string | null;
  readonly onSignInNextHandled?: () => void;
  readonly run: Run;
}) {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const { environmentId, add, canManage, onSignInNextHandled } = props;
  const query = useQuery(
    serverEnvironment.mcpGatewayServers({
      environmentId,
      input: {},
    }),
  );
  const added = query.data?.servers.find((server) => server.name === props.signInNext);
  const signInAdded = added !== undefined && canManage && offersMcpSignIn(added);
  const addedName = added?.name;
  useEffect(() => {
    if (addedName === undefined) return;
    onSignInNextHandled?.();
    if (signInAdded) {
      openMcpSignInSheet({ environmentId, target: { gateway: true, server: addedName } });
    }
  }, [addedName, signInAdded, environmentId, onSignInNextHandled]);

  const impact =
    query.data === null ? null : gatewayOffImpact(query.data.enabled, query.data.servers);
  const notices = [
    impact === null ? undefined : m(GATEWAY_OFF_MESSAGES[impact]),
    props.editDisabledReason,
    add?.lockedReason,
  ].filter((notice) => notice !== undefined);
  const footer = notices.length > 0 ? { footer: notices.join("\n") } : {};
  const hasActions = add !== undefined || impact !== null;
  const listFooter = hasActions ? {} : footer;
  const actions = hasActions ? (
    <GroupedSection separated {...footer}>
      {add === undefined ? null : (
        <ActionRow
          icon="plus"
          title={m(msg("Add server"))}
          disabled={add.disabled}
          onPress={add.onPress}
        />
      )}
      {impact === null ? null : (
        <ActionRow
          icon="flask"
          title={m(msg("Open Labs"))}
          onPress={() => navigation.navigate("Labs")}
        />
      )}
    </GroupedSection>
  ) : null;

  if (query.data === null) {
    return (
      <View layout={{ gap: SETTINGS_SECTION_GAP }}>
        <GroupedSection title={props.title} {...listFooter}>
          {query.error === null ? (
            <ToolRow title={m(msg("Checking your MCP servers…"))} dimmed />
          ) : (
            <ToolRow
              title={m(msg("Couldn't check your MCP servers"))}
              detail={query.error}
              trailing={<RowAction label={m(msg("Try again"))} onPress={query.refresh} />}
            />
          )}
        </GroupedSection>
        {actions}
      </View>
    );
  }
  if (query.data.servers.length === 0) {
    return (
      <View layout={{ gap: SETTINGS_SECTION_GAP }}>
        <GroupedSection title={props.title} {...listFooter}>
          <ToolRow
            title={m(msg("No MCP servers"))}
            detail={
              canManage
                ? m(msg("Add one here, or from the servers your agents use below."))
                : m(msg("No MCP servers configured on this environment."))
            }
          />
        </GroupedSection>
        {actions}
      </View>
    );
  }
  const { groups, showGroupHeaders } = groupMcpServers(query.data.servers);
  // SettingsPage spaces only its own blocks, and this component is one block.
  return (
    <View layout={{ gap: SETTINGS_SECTION_GAP }}>
      {groups.map(({ group, servers }, index) => (
        <GroupedSection
          key={group}
          separated
          title={
            showGroupHeaders
              ? index === 0
                ? `${props.title} · ${m(MCP_SERVER_GROUP_LABELS[group])}`
                : m(MCP_SERVER_GROUP_LABELS[group])
              : props.title
          }
          {...(index === groups.length - 1 ? listFooter : {})}
        >
          {servers.map((server) => (
            <McpServerRow
              key={server.name}
              environmentId={environmentId}
              server={server}
              config={configOf(props.configs, server.name)}
              canManage={canManage}
              canEdit={props.canEdit && props.lockedReason(server.name) === undefined}
              lockedReason={props.lockedReason(server.name)}
              isRefreshing={query.isPending}
              onEdit={props.onEdit}
              onRecheck={query.refresh}
              run={props.run}
            />
          ))}
        </GroupedSection>
      ))}
      {actions}
    </View>
  );
}

function McpServerRow(props: {
  readonly environmentId: EnvironmentId;
  readonly server: McpGatewayServer;
  readonly config: McpServerConfig | undefined;
  readonly canManage: boolean;
  readonly canEdit: boolean;
  readonly lockedReason: string | undefined;
  readonly isRefreshing: boolean;
  readonly onEdit: ((name: string, config: McpServerConfig) => void) | undefined;
  readonly onRecheck: () => void;
  readonly run: Run;
}) {
  const m = useMessages();
  const { server, config, environmentId, onEdit } = props;
  const { removing, remove } = useRemoveMcpServer(environmentId, props.run);
  const [running, setRunning] = useState(false);
  const busy = running || removing;
  const target = {
    server: server.name,
  };
  const note = mcpServerNote(server, config);
  const copy = note === null ? null : mcpServerNoteCopy(note, false);
  const busyWhile = (action: () => Promise<unknown>) => runWithBusy(setRunning, action);

  const actions: ToolAction[] = [];
  if (props.canManage) {
    if (server.signIn === "signed-in") {
      actions.push({
        id: "sign-out",
        label: m(msg("Sign out")),
        disabled: busy,
        onPress: () => void busyWhile(() => props.run(signOutCommand(environmentId, target))),
      });
    } else if (classifyMcpServerGroup(server) === "needs-sign-in") {
      actions.push({
        id: "sign-in",
        label: m(msg("Sign in")),
        disabled: !offersMcpSignIn(server),
        onPress: () => openMcpSignInSheet({ environmentId, target: { gateway: true, ...target } }),
        primary: true,
      });
    } else if (note?.kind === "unreachable") {
      actions.push({
        id: "recheck",
        label: props.isRefreshing ? m(msg("Checking…")) : m(msg("Check again")),
        disabled: props.isRefreshing,
        onPress: props.onRecheck,
        primary: true,
      });
    }
    if (onEdit && config !== undefined && config.enabled === false) {
      actions.push({
        id: "turn-on",
        label: m(msg({ context: "lets agents load an MCP server again" })`Turn on`),
        disabled: busy || !props.canEdit,
        onPress: () =>
          void busyWhile(() =>
            props.run(
              saveCommand(environmentId, {
                mcpServers: { [server.name]: { ...config, enabled: true } },
              }),
            ),
          ),
        primary: true,
      });
    }
    if (config !== undefined) {
      actions.push({
        id: "remove",
        label: m(msg("Remove")),
        destructive: true,
        disabled: busy || !props.canEdit,
        onPress: () =>
          void remove(server.name, {
            transport: config.transport,
          }),
      });
    }
  }

  return (
    <ToolRow
      title={server.name}
      dimmed={server.unavailable === "turned-off"}
      detail={server.summary}
      notes={[
        copy === null ? undefined : `${m(copy.label)} · ${m(copy.detail)}`,
        props.lockedReason,
      ]}
      {...(onEdit && config !== undefined && props.canEdit && !busy
        ? { onPress: () => onEdit(server.name, config) }
        : {})}
      trailing={
        actions.length > 0 ? (
          <RowActions name={server.name} actions={actions} opensOnTap={onEdit !== undefined} />
        ) : undefined
      }
    />
  );
}

function AgentMcpServerSection(props: {
  readonly environmentId: EnvironmentId;
  readonly title: string;
  readonly settings: SettingsTarget["serverConfig"]["settings"];
  readonly canAdd: boolean;
  readonly lockedReason: string | undefined;
  readonly onImport: (server: AgentMcpServer) => void;
}) {
  const m = useMessages();
  const query = useQuery(
    serverEnvironment.agentMcpServers({ environmentId: props.environmentId, input: {} }),
  );
  const { settings } = props;
  const [agentFilter, setAgentFilter] = useState<string>(ALL_AGENTS);
  const footer = [
    m(
      msg(
        "Servers from your agents' own configs. Adding one copies it to CheCode without changing their files.",
      ),
    ),
    props.lockedReason,
  ]
    .filter((line) => line !== undefined)
    .join("\n");

  const { agents, shown, servers } = agentMcpServerList(
    query.data?.servers ?? null,
    settings,
    agentFilter,
  );
  if (query.data === null) {
    return (
      <GroupedSection separated title={props.title} footer={footer}>
        {query.error === null ? (
          <ToolRow title={m(msg("Reading your agents' configs…"))} dimmed />
        ) : (
          <ToolRow
            title={m(msg("Couldn't read your agents' configs"))}
            detail={query.error}
            trailing={[
              <RowAction key="retry" label={m(msg("Try again"))} onPress={query.refresh} />,
            ]}
          />
        )}
      </GroupedSection>
    );
  }
  if (servers.length === 0) {
    return (
      <GroupedSection separated title={props.title} footer={footer}>
        <ToolRow
          title={m(msg("No MCP servers found"))}
          detail={m(
            msg(
              "None of Claude, Codex, Grok Build, Kiro, Antigravity or fx names one in its config.",
            ),
          )}
        />
      </GroupedSection>
    );
  }
  const list = (
    <GroupedSection separated title={props.title} footer={footer}>
      {servers.map((server) => {
        const added = isAgentMcpServerInChe(server, settings.mcpServers);
        return (
          <ToolRow
            key={`${server.name}\n${server.sources.map((source) => `${source.file}:${source.project ?? ""}`).join("\n")}`}
            title={server.name}
            dimmed={added || server.transport === undefined}
            detail={
              server.transport === undefined
                ? server.unsupported === "sse"
                  ? m(msg("SSE transport"))
                  : undefined
                : mcpServerTransportSummary(server.transport)
            }
            notes={[formatAgentSourcesCompact(server.sources)]}
            status={
              added
                ? m(msg({ context: "agent MCP server already added to CheCode" })`Added`)
                : server.transport === undefined
                  ? m(
                      msg({
                        context: "agent MCP server uses unsupported transport",
                      })`Unsupported`,
                    )
                  : undefined
            }
            trailing={
              added || server.transport === undefined
                ? []
                : [
                    <RowAction
                      key="add"
                      label={m(
                        msg({
                          context: "verb, adds an agent's MCP server to CheCode",
                        })`Add`,
                      )}
                      disabled={!props.canAdd}
                      onPress={() => props.onImport(server)}
                    />,
                  ]
            }
          />
        );
      })}
    </GroupedSection>
  );
  if (agents.length < 2) return list;
  const group = m(msg("Show servers from"));
  return (
    <View layout={{ gap: 12 }}>
      <View layout={{ flexDirection: "row" }}>
        <FilterMenuChip
          label={agents.find((source) => source.driver === shown)?.agent ?? m(msg("All agents"))}
          accessibilityTitle={group}
          active={shown !== ALL_AGENTS}
          items={[
            { id: ALL_AGENTS, title: m(msg("All agents")) },
            ...agents.map((source) => ({ id: source.driver as string, title: source.agent })),
          ].map((item) => ({ ...item, group, on: item.id === shown }))}
          onSelect={setAgentFilter}
        />
      </View>
      {list}
    </View>
  );
}

function ToolRow(props: {
  readonly title: string;
  readonly detail?: string | undefined;
  readonly notes?: ReadonlyArray<string | undefined>;
  readonly status?: string | undefined;
  readonly dimmed?: boolean;
  readonly trailing?: ReactNode;
  /** Opens the row; its text takes the tap, so the switch and the actions keep theirs. */
  readonly onPress?: () => void;
}) {
  const theme = useTheme();
  const notes = (props.notes ?? []).filter((note): note is string => note !== undefined);
  const layout = {
    flex: 1,
    gap: 4,
    paddingLeft: 18,
    paddingRight: 12,
    paddingTop: 12,
    paddingBottom: 12,
  } as const;
  const text = (
    <>
      <Text
        fontSize={17}
        color={props.dimmed === true ? theme.muted : theme.foreground}
        numberOfLines={1}
      >
        {props.title}
      </Text>
      {props.detail === undefined ? null : (
        <Text fontSize={14} color={theme.muted} numberOfLines={2}>
          {props.detail}
        </Text>
      )}
      {notes.length === 0 ? null : (
        <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
          {notes.join("\n")}
        </Text>
      )}
    </>
  );
  return (
    <View>
      <View layout={{ flexDirection: "row", alignItems: "flex-start", paddingRight: 6 }}>
        {props.onPress === undefined ? (
          <View layout={layout}>{text}</View>
        ) : (
          <Pressable onPress={props.onPress} layout={layout}>
            {text}
          </Pressable>
        )}
        {props.status === undefined ? null : (
          <View layout={{ paddingTop: 12, paddingRight: 12 }}>
            <Text fontSize={14} color={theme.muted}>
              {props.status}
            </Text>
          </View>
        )}
        {props.trailing}
      </View>
    </View>
  );
}

interface ToolAction {
  readonly id: string;
  readonly label: string;
  readonly destructive?: boolean;
  readonly disabled?: boolean;
  /** Shown as a button; the others wait in the row's menu. */
  readonly primary?: boolean;
  readonly onPress: () => void;
}

/** One button for what the row needs now, and a menu with the rest. A lone action needs no menu. */
function RowActions(props: {
  readonly name: string;
  readonly actions: readonly ToolAction[];
  /** The tap does the row's main thing, so even a lone Remove waits in the menu. */
  readonly opensOnTap?: boolean;
}) {
  const m = useMessages();
  const buttons =
    props.actions.length === 1 && props.opensOnTap !== true
      ? props.actions
      : props.actions.filter((action) => action.primary);
  const rest = props.actions.filter((action) => !buttons.includes(action));
  return (
    <View layout={{ flexDirection: "row", alignItems: "center" }}>
      {buttons.map(({ id, destructive, primary: _primary, ...action }) => (
        <RowAction key={id} {...action} {...(destructive ? { tone: "danger" as const } : {})} />
      ))}
      {rest.length === 0 ? null : (
        <EllipsisMenu
          accessibilityTitle={m(msg`Actions for ${{ title: props.name }}`)}
          items={rest.map((action) => ({
            id: action.id,
            title: action.label,
            destructive: action.destructive === true,
            disabled: action.disabled === true,
          }))}
          onSelect={(id) => rest.find((action) => action.id === id)?.onPress()}
        />
      )}
    </View>
  );
}

function RowAction(props: {
  readonly label: string;
  readonly tone?: "danger";
  readonly disabled?: boolean;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  const disabled = props.disabled === true;
  const label = (
    <Text
      fontSize={15}
      fontWeight="medium"
      color={disabled ? theme.tertiary : props.tone === "danger" ? theme.danger : theme.primaryText}
    >
      {props.label}
    </Text>
  );
  const layout = {
    minHeight: 44,
    justifyContent: "center",
    paddingLeft: 12,
    paddingRight: 12,
  } as const;
  return disabled ? (
    <View layout={layout}>{label}</View>
  ) : (
    <Pressable onPress={props.onPress} layout={layout}>
      {label}
    </Pressable>
  );
}
