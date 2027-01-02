import { useAtomValue } from "@effect/atom-react";
import type { McpServerFormMode } from "@cheche/client-runtime/mcp-server-form";
import {
  agentMcpServerList,
  ALL_AGENTS,
  classifyMcpServerGroup,
  formatAgentSourcesCompact,
  GATEWAY_OFF_MESSAGES,
  gatewayOffImpact,
  groupMcpServers,
  isAgentMcpServerInChe,
  configOf,
  MCP_SERVER_GROUP_LABELS,
  mcpServerNote,
  mcpServerNoteCopy,
  offersMcpSignIn,
  removeMcpServer,
  removeMcpServerCopy,
} from "@cheche/client-runtime/tools-settings";
import { errorDisplayMessage } from "@cheche/client-runtime/errors";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@cheche/client-runtime/state/runtime";
import {
  type AgentMcpServer,
  AuthSettingsWriteScope,
  isManagedSettingPath,
  mcpServerTransportSummary,
  type McpGatewayServer,
  type McpServerConfig,
  suggestMcpServerName,
} from "@cheche/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useNavigation } from "@react-navigation/native";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { Menu } from "../../components/ui/Menu";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { McpSignInSheet, type McpSignInTarget } from "../threads/McpSignInSheet";
import { SettingsScreen } from "./components/SettingsScreen";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { SettingsSection } from "./components/SettingsSection";
import { McpServerSheet } from "./McpServerSheet";
import { useSettingsEnvironmentFilter, type SettingsTarget } from "./settings-environment-filter";
import { pushSettingsPage } from "./settings-navigation";

export function SettingsToolsRouteScreen() {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const environmentMenu = useSettingsEnvironmentMenu();
  const { selectedTargets, selectedProjectKey } = useSettingsEnvironmentFilter();
  return (
    <SettingsScreen title={gt`Tools`} menus={[environmentMenu]}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {selectedTargets.length === 0 ? (
          <Text className="px-2 text-base text-foreground-muted">
            {gt`Use the filter above to select a connected environment.`}
          </Text>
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
      </ScrollView>
    </SettingsScreen>
  );
}

function EnvironmentTools(props: {
  readonly target: SettingsTarget;
  readonly labelled: boolean;
  readonly selectedProjectKey: string | null;
}) {
  const gt = useGT();
  const environmentId = props.target.environmentId;
  const settings = props.target.serverConfig.settings;
  const policy = props.target.serverConfig.managedPolicy;
  const projectScoped = props.selectedProjectKey !== null;
  const [form, setForm] = useState<{
    readonly id: number;
    readonly mode: McpServerFormMode;
  } | null>(null);
  const forms = useRef(0);
  const openForm = (mode: McpServerFormMode) => setForm({ id: ++forms.current, mode });
  const [signingIn, setSigningIn] = useState<McpSignInTarget | null>(null);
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
      ? gt`This connection lacks permission to change settings on the selected environment.`
      : undefined;
  const editDisabledReason =
    writeDisabledReason ??
    (canManage && projectScoped
      ? gt`These servers apply to the whole environment. Select All projects to change them.`
      : undefined);
  const managed = policy && gt`Managed by ${{ organization: policy.organization }}.`;
  const lockedReason = (name: string) =>
    isManagedSettingPath(policy, `mcpServers.${name}`) ? managed : undefined;
  const addLockedReason = policy?.lockedSettings.includes("mcpServers") ? managed : undefined;
  const titled = (title: string) =>
    props.labelled ? gt`${{ title }} · ${{ label: props.target.label }}` : title;

  return (
    <>
      <McpServerSection
        environmentId={environmentId}
        title={titled(gt`MCP servers`)}
        configs={settings.mcpServers}
        canManage={canManage}
        canEdit={canEdit}
        editDisabledReason={editDisabledReason}
        lockedReason={lockedReason}
        onSignIn={setSigningIn}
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
      />
      {canManage ? (
        <AgentMcpServerSection
          environmentId={environmentId}
          title={titled(gt`Found in your agents`)}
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
      {form === null ? null : (
        <McpServerSheet
          key={form.id}
          environmentId={environmentId}
          mode={form.mode}
          onAdded={(name, config) => {
            if (config.transport.type === "http") setSignInNext(name);
          }}
          onClose={() => setForm((current) => (current?.id === form.id ? null : current))}
        />
      )}
      {signingIn === null ? null : (
        <McpSignInSheet
          environmentId={environmentId}
          target={signingIn}
          onClose={() => setSigningIn(null)}
        />
      )}
    </>
  );
}

function useRemoveMcpServer(environmentId: SettingsTarget["environmentId"]) {
  const gt = useGT();
  const m = useMessages();
  const signOut = useAtomCommand(serverEnvironment.mcpGatewaySignOut);
  const save = useAtomCommand(serverEnvironment.updateSettings);
  const alertFailure = useFailureAlert();
  const [removing, setRemoving] = useState(false);
  const remove = (name: string, source: McpServerConfig) =>
    void Dialog.confirm({
      title: gt`Remove ${{ server: name }}?`,
      message: m(removeMcpServerCopy(source)),
      confirmText: gt`Remove`,
      destructive: true,
      onConfirm: () => {
        setRemoving(true);
        return removeMcpServer(name, source, {
          signOut: (input) => signOut({ environmentId, input }),
          save: (patch) => save({ environmentId, input: { patch } }),
        })
          .then(alertFailure)
          .finally(() => setRemoving(false));
      },
    });
  return { removing, remove };
}

function McpServerSection(props: {
  readonly environmentId: SettingsTarget["environmentId"];
  readonly title: string;
  readonly description?: string;
  readonly configs: Readonly<Record<string, McpServerConfig>>;
  readonly canManage: boolean;
  readonly canEdit: boolean;
  readonly editDisabledReason: string | undefined;
  readonly lockedReason: (name: string) => string | undefined;
  readonly onSignIn: (target: McpSignInTarget) => void;
  readonly onEdit?: (name: string, config: McpServerConfig) => void;
  readonly add?: {
    readonly disabled: boolean;
    readonly lockedReason: string | undefined;
    readonly onPress: () => void;
  };
  readonly signInNext?: string | null;
  readonly onSignInNextHandled?: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const { add, canManage, onSignIn, onSignInNextHandled } = props;
  const query = useEnvironmentQuery(
    serverEnvironment.mcpGatewayServers({
      environmentId: props.environmentId,
      input: {},
    }),
  );
  const added = query.data?.servers.find((server) => server.name === props.signInNext);
  const signInAdded = added !== undefined && canManage && offersMcpSignIn(added);
  const addedName = added?.name;
  // oxlint-disable-next-line checode/no-unreasoned-state-sync -- the sign-in a save asked for starts once the environment reports the new server's status
  useEffect(() => {
    if (addedName === undefined) return;
    onSignInNextHandled?.();
    if (signInAdded) onSignIn({ gateway: true, server: addedName });
  }, [addedName, signInAdded, onSignIn, onSignInNextHandled]);

  const impact =
    query.data === null ? null : gatewayOffImpact(query.data.enabled, query.data.servers);
  const notices = [
    props.description,
    impact === null ? undefined : m(GATEWAY_OFF_MESSAGES[impact]),
    props.editDisabledReason,
    add?.lockedReason,
  ].filter((notice) => notice !== undefined);
  const footer = notices.length > 0 ? { footer: notices.join("\n") } : {};
  const hasActions = add !== undefined || impact !== null;
  const actions = hasActions ? (
    <SettingsSection separated {...footer}>
      {add === undefined ? null : (
        <ListActionRow
          icon="plus"
          label={gt`Add server`}
          disabled={add.disabled}
          onPress={add.onPress}
        />
      )}
      {impact === null ? null : (
        <ListActionRow
          icon="flask"
          label={gt`Open Labs`}
          onPress={() => pushSettingsPage(navigation, "SettingsLabs")}
        />
      )}
    </SettingsSection>
  ) : null;
  const listFooter = hasActions ? {} : footer;

  if (query.data === null) {
    return (
      <View className="gap-6">
        <SettingsSection title={props.title} {...listFooter}>
          {query.error === null ? (
            <StatusRow>
              <AppActivityIndicator size="small" />
              <Text textRole="body" className="flex-1 text-foreground-muted">
                {gt`Checking your MCP servers…`}
              </Text>
            </StatusRow>
          ) : (
            <ToolRow
              title={gt`Couldn't check your MCP servers`}
              detail={query.error}
              trailing={<RowAction label={gt`Try again`} onPress={() => query.refresh()} />}
            />
          )}
        </SettingsSection>
        {actions}
      </View>
    );
  }
  if (query.data.servers.length === 0) {
    return (
      <View className="gap-6">
        <SettingsSection title={props.title} {...listFooter}>
          <ToolRow
            title={gt`No MCP servers`}
            detail={
              canManage
                ? gt`Add one here, or from the servers your agents use below.`
                : gt`No MCP servers configured on this environment.`
            }
          />
        </SettingsSection>
        {actions}
      </View>
    );
  }
  const { groups, showGroupHeaders } = groupMcpServers(query.data.servers);
  return (
    <View className="gap-6">
      {groups.map(({ group, servers }, index) => (
        <SettingsSection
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
              environmentId={props.environmentId}
              server={server}
              config={configOf(props.configs, server.name)}
              canManage={canManage}
              canEdit={props.canEdit && props.lockedReason(server.name) === undefined}
              lockedReason={props.lockedReason(server.name)}
              isRefreshing={query.isPending}
              onSignIn={() =>
                onSignIn({
                  gateway: true,
                  server: server.name,
                })
              }
              onEdit={props.onEdit}
              onRecheck={() => query.refresh()}
            />
          ))}
        </SettingsSection>
      ))}
      {actions}
    </View>
  );
}

async function runWithBusy(setBusy: (busy: boolean) => void, work: () => Promise<unknown>) {
  setBusy(true);
  try {
    await work();
  } finally {
    setBusy(false);
  }
}

function McpServerRow(props: {
  readonly environmentId: SettingsTarget["environmentId"];
  readonly server: McpGatewayServer;
  readonly config: McpServerConfig | undefined;
  readonly canManage: boolean;
  readonly canEdit: boolean;
  readonly lockedReason: string | undefined;
  readonly isRefreshing: boolean;
  readonly onSignIn: () => void;
  readonly onEdit: ((name: string, config: McpServerConfig) => void) | undefined;
  readonly onRecheck: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { server, config, onEdit } = props;
  const { removing, remove } = useRemoveMcpServer(props.environmentId);
  const signOut = useAtomCommand(serverEnvironment.mcpGatewaySignOut);
  const save = useAtomCommand(serverEnvironment.updateSettings);
  const [running, setRunning] = useState(false);
  const busy = running || removing;
  const note = mcpServerNote(server, config);
  const copy = note === null ? null : mcpServerNoteCopy(note, false);
  const alertFailure = useFailureAlert();
  const run = (action: () => Promise<AtomCommandResult<unknown, unknown>>) =>
    runWithBusy(setRunning, async () => {
      alertFailure(await action());
    });

  const actions: ToolAction[] = [];
  if (props.canManage) {
    if (server.signIn === "signed-in") {
      actions.push({
        id: "sign-out",
        label: gt`Sign out`,
        accessibilityLabel: gt`Sign out of ${{ server: server.name }}`,
        disabled: busy,
        onPress: () =>
          void run(() =>
            signOut({
              environmentId: props.environmentId,
              input: {
                server: server.name,
              },
            }),
          ),
      });
    } else if (classifyMcpServerGroup(server) === "needs-sign-in") {
      actions.push({
        id: "sign-in",
        label: gt`Sign in`,
        accessibilityLabel: gt`Sign in to ${{ server: server.name }}`,
        disabled: !offersMcpSignIn(server),
        onPress: props.onSignIn,
        primary: true,
      });
    } else if (note?.kind === "unreachable") {
      actions.push({
        id: "recheck",
        label: props.isRefreshing ? gt`Checking…` : gt`Check again`,
        accessibilityLabel: gt`Check ${{ server: server.name }} again`,
        disabled: props.isRefreshing,
        onPress: props.onRecheck,
        primary: true,
      });
    }
    if (onEdit && config !== undefined && config.enabled === false) {
      actions.push({
        id: "turn-on",
        label: gt({ context: "lets agents load an MCP server again" })`Turn on`,
        accessibilityLabel: gt`Turn ${{ server: server.name }} back on for agents in CheCode`,
        disabled: busy || !props.canEdit,
        onPress: () =>
          void run(() =>
            save({
              environmentId: props.environmentId,
              input: { patch: { mcpServers: { [server.name]: { ...config, enabled: true } } } },
            }),
          ),
        primary: true,
      });
    }
    if (config !== undefined) {
      actions.push({
        id: "remove",
        label: gt`Remove`,
        accessibilityLabel: gt`Remove ${{ server: server.name }} from CheCode`,
        destructive: true,
        disabled: busy || !props.canEdit,
        onPress: () => remove(server.name, config),
      });
    }
  }

  return (
    <ToolRow
      title={server.name}
      dimmed={server.unavailable === "turned-off"}
      detail={server.summary}
      mono
      note={copy === null ? undefined : `${m(copy.label)} · ${m(copy.detail)}`}
      locked={props.lockedReason}
      {...(onEdit && config !== undefined && props.canEdit && !busy
        ? {
            press: {
              label: gt`Edit ${{ server: server.name }}`,
              onPress: () => onEdit(server.name, config),
            },
          }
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
  readonly environmentId: SettingsTarget["environmentId"];
  readonly title: string;
  readonly settings: SettingsTarget["serverConfig"]["settings"];
  readonly canAdd: boolean;
  readonly lockedReason: string | undefined;
  readonly onImport: (server: AgentMcpServer) => void;
}) {
  const gt = useGT();
  const query = useEnvironmentQuery(
    serverEnvironment.agentMcpServers({ environmentId: props.environmentId, input: {} }),
  );
  const [agentFilter, setAgentFilter] = useState<string>(ALL_AGENTS);
  const { settings } = props;
  const footer = [
    gt`Servers from your agents' own configs. Adding one copies it to CheCode without changing their files.`,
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
      <SettingsSection separated title={props.title} footer={footer}>
        {query.error === null ? (
          <StatusRow>
            <AppActivityIndicator size="small" />
            <Text textRole="body" className="flex-1 text-foreground-muted">
              {gt`Reading your agents' configs…`}
            </Text>
          </StatusRow>
        ) : (
          <ToolRow
            title={gt`Couldn't read your agents' configs`}
            detail={query.error}
            trailing={<RowAction label={gt`Try again`} onPress={() => query.refresh()} />}
          />
        )}
      </SettingsSection>
    );
  }
  const shownLabel = agents.find((source) => source.driver === shown)?.agent ?? gt`All agents`;
  const filter =
    agents.length < 2 ? undefined : (
      <Menu
        actions={[
          { id: ALL_AGENTS, title: gt`All agents` },
          ...agents.map((source) => ({ id: source.driver as string, title: source.agent })),
        ].map((action) => ({ ...action, state: action.id === shown ? "on" : "off" }))}
        onPressAction={({ nativeEvent }) => setAgentFilter(nativeEvent.event)}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${gt`Show servers from`}, ${shownLabel}`}
          hitSlop={12}
          className="flex-row items-center gap-1 px-2 active:opacity-60"
        >
          <Text textRole="footnote" className="font-che-medium text-primary-text">
            {shownLabel}
          </Text>
          <SymbolView
            name="chevron.down"
            size={12}
            tintColorClassName="accent-primary-text"
            type="monochrome"
          />
        </Pressable>
      </Menu>
    );
  return (
    <SettingsSection separated title={props.title} footer={footer} trailing={filter}>
      {servers.length === 0 ? (
        <ToolRow
          title={gt`No MCP servers found`}
          detail={gt`None of Claude, Codex, Grok Build, Kiro, Antigravity or fx names one in its config.`}
        />
      ) : null}
      {servers.map((server) => {
        const added = isAgentMcpServerInChe(server, settings.mcpServers);
        const summary =
          server.transport === undefined
            ? server.unsupported === "sse"
              ? gt`SSE transport`
              : undefined
            : mcpServerTransportSummary(server.transport);
        return (
          <ToolRow
            key={`${server.name}\n${server.sources.map((source) => `${source.file}:${source.project ?? ""}`).join("\n")}`}
            title={server.name}
            dimmed={added || server.transport === undefined}
            detail={summary}
            mono={server.transport !== undefined}
            note={formatAgentSourcesCompact(server.sources)}
            status={
              added
                ? gt({ context: "agent MCP server already added to CheCode" })`Added`
                : server.transport === undefined
                  ? gt({ context: "agent MCP server uses unsupported transport" })`Unsupported`
                  : undefined
            }
            trailing={
              added || server.transport === undefined ? undefined : (
                <RowAction
                  label={gt({ context: "verb, adds an agent's MCP server to CheCode" })`Add`}
                  accessibilityLabel={gt`Add ${{ server: server.name }} to CheCode`}
                  disabled={!props.canAdd}
                  onPress={() => props.onImport(server)}
                />
              )
            }
          />
        );
      })}
    </SettingsSection>
  );
}

/** The commands here only log a failure, so the user hears about it this way. */
function useFailureAlert() {
  const gt = useGT();
  const m = useMessages();
  return (result: AtomCommandResult<unknown, unknown>) => {
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    Dialog.alert(
      gt`The settings could not be saved.`,
      errorDisplayMessage(squashAtomCommandFailure(result), m) ??
        gt`The environment request failed.`,
    );
  };
}

function StatusRow(props: { readonly children: ReactNode }) {
  return (
    <View
      accessibilityRole="progressbar"
      className="min-h-14 flex-row items-center gap-3 px-4 py-3"
    >
      {props.children}
    </View>
  );
}

function ToolRow(props: {
  readonly title: string;
  readonly detail?: string | undefined;
  readonly mono?: boolean;
  readonly note?: string | undefined;
  readonly status?: string | undefined;
  readonly locked?: string | undefined;
  readonly dimmed?: boolean;
  readonly trailing?: ReactNode;
  /** Opens the row; its text takes the tap, so the switch and the actions keep theirs. */
  readonly press?: { readonly label: string; readonly onPress: () => void };
}) {
  const className = "min-h-14 min-w-0 flex-1 gap-2 py-3 pl-4 pr-3";
  const text = (
    <>
      <Text
        textRole="body"
        numberOfLines={1}
        className={props.dimmed ? "text-foreground-muted" : "text-foreground"}
      >
        {props.title}
      </Text>
      {props.detail === undefined ? null : (
        <Text
          textRole="footnote"
          numberOfLines={2}
          className={`text-foreground-muted ${props.mono ? "font-mono" : ""}`}
        >
          {props.detail}
        </Text>
      )}
      {props.note === undefined ? null : (
        <Text textRole="footnote" className="text-foreground-muted">
          {props.note}
        </Text>
      )}
      {props.locked === undefined ? null : (
        <Text textRole="footnote" className="text-foreground-muted">
          {props.locked}
        </Text>
      )}
    </>
  );
  return (
    <View>
      <View className="flex-row items-start pr-1">
        {props.press ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={props.press.label}
            accessibilityHint={[props.detail, props.note].filter(Boolean).join(", ")}
            className={`${className} active:opacity-60`}
            onPress={props.press.onPress}
          >
            {text}
          </Pressable>
        ) : (
          <View className={className}>{text}</View>
        )}
        {props.status === undefined ? null : (
          <Text textRole="footnote" className="py-3 pr-3 text-foreground-muted">
            {props.status}
          </Text>
        )}
        {props.trailing}
      </View>
    </View>
  );
}

interface ToolAction {
  readonly id: string;
  readonly label: string;
  readonly accessibilityLabel?: string;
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
  const gt = useGT();
  const buttons =
    props.actions.length === 1 && !props.opensOnTap
      ? props.actions
      : props.actions.filter((action) => action.primary);
  const rest = props.actions.filter((action) => !buttons.includes(action));
  return (
    <View className="flex-row items-center">
      {buttons.map(({ id, destructive, primary: _primary, ...action }) => (
        <RowAction key={id} {...action} {...(destructive ? { tone: "danger" as const } : {})} />
      ))}
      {rest.length === 0 ? null : (
        <Menu
          actions={rest.map((action) => ({
            id: action.id,
            title: action.label,
            attributes: { destructive: action.destructive, disabled: action.disabled },
          }))}
          onPressAction={({ nativeEvent }) =>
            rest.find((action) => action.id === nativeEvent.event)?.onPress()
          }
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Actions for ${{ title: props.name }}`}
            className="size-11 items-center justify-center active:opacity-60"
          >
            <SymbolView
              name="ellipsis"
              size={18}
              tintColorClassName="accent-icon"
              type="monochrome"
            />
          </Pressable>
        </Menu>
      )}
    </View>
  );
}

function RowAction(props: {
  readonly label: string;
  readonly accessibilityLabel?: string;
  readonly tone?: "danger";
  readonly disabled?: boolean;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.accessibilityLabel ?? props.label}
      accessibilityState={{ disabled: props.disabled === true }}
      className="min-h-[44px] justify-center px-3 active:opacity-60 disabled:opacity-45"
      disabled={props.disabled === true}
      onPress={props.onPress}
    >
      <Text
        className={`text-sm font-che-medium ${props.tone === "danger" ? "text-danger-foreground" : "text-primary-text"}`}
      >
        {props.label}
      </Text>
    </Pressable>
  );
}
