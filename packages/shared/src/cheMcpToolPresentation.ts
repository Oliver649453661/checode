export type CheMcpToolLogo = "che-code";

export interface CheMcpToolPresentation {
  readonly displayName: string;
  readonly logo: CheMcpToolLogo;
}

export type CheMcpToolSummaryAction =
  | "capabilities"
  | "delegate"
  | "task-status"
  | "task-cancel"
  | "schedule-run"
  | "schedule-create"
  | "schedule-list"
  | "schedule-update"
  | "schedule-delete"
  | "thread-create"
  | "thread-list"
  | "thread-read"
  | "thread-send"
  | "thread-wait"
  | "thread-interrupt"
  | "workflow-stop"
  | "background-wait"
  | "thread-configuration"
  | "thread-configure"
  | "thread-fork"
  | "thread-merge"
  | "thread-search"
  | "thread-transfers"
  | "thread-organize"
  | "thread-update"
  | "queue-list"
  | "queue-read"
  | "queue-edit"
  | "queue-cancel"
  | "queue-reorder"
  | "queue-steer"
  | "question-list"
  | "question-read"
  | "question-respond"
  | "secret-request"
  | "worktree-handoff"
  | "worktree-list"
  | "worktree-status"
  | "project-list"
  | "project-read"
  | "project-create"
  | "project-update"
  | "project-delete"
  | "project-clone"
  | "environment-read"
  | "environment-links"
  | "environment-link"
  | "environment-unlink"
  | "environment-update"
  | "theme-read"
  | "theme-set"
  | "mcp-server-list"
  | "mcp-server-update"
  | "mcp-server-remove"
  | "attachment-prepare"
  | "attachment-discard"
  | "attachment-send"
  | "link-pr"
  | "unlink-pr"
  | "list-prs"
  | "watch-pr"
  | "unwatch-pr"
  | "write-pr-guides"
  | "read-pr-guide"
  | "list-issues"
  | "read-issue"
  | "create-issue"
  | "comment-issue"
  | "set-issue-state"
  | "link-issue"
  | "unlink-issue"
  | "list-thread-issues"
  | "read-pr"
  | "list-repo-prs"
  | "search-repo-prs"
  | "create-pr"
  | "update-pr"
  | "respond-pr"
  | "merge-pr"
  | "review-pr"
  | "ci-logs"
  | "ci-rerun"
  | "browser"
  | "device"
  | "html-preview"
  | "html-render"
  | "send-to-user";

export interface CheMcpToolDefinition {
  readonly displayName: string;
  readonly labels: readonly [action: string, running: string, completed: string, detail: string];
  readonly icon: "che-code" | "browser" | "device" | "pull-request";
  readonly summaryAction: CheMcpToolSummaryAction;
}

function tool(
  labels: CheMcpToolDefinition["labels"],
  summaryAction: CheMcpToolSummaryAction,
  icon: CheMcpToolDefinition["icon"] = "che-code",
  displayName = `${labels[0]} ${labels[3]}`,
): CheMcpToolDefinition {
  return { displayName, labels, icon, summaryAction };
}

// Codex registers "che-code-direct" for Che tools kept out of Code Mode.
const Che_MCP_SERVER_ALIASES = new Set([
  "che-code",
  "che_code",
  "checode",
  "che-code-direct",
  "che_code_direct",
]);

// `server: null` removes the server, so that call reads as a removal.
const MCP_SERVER_REMOVE = tool(
  ["Remove", "Removing", "Removed", "an MCP server"],
  "mcp-server-remove",
);

const PULL_REQUEST_SEARCH = tool(
  ["Search", "Searching", "Searched", "pull requests"],
  "search-repo-prs",
  "pull-request",
);

const Che_MCP_TOOLS: Readonly<Record<string, CheMcpToolDefinition>> = {
  link_pull_request: tool(
    ["Link", "Linking", "Linked", "a pull request"],
    "link-pr",
    "pull-request",
  ),
  link_pull_requests: tool(
    ["Link", "Linking", "Linked", "pull requests"],
    "link-pr",
    "pull-request",
  ),
  unlink_pull_request: tool(
    ["Unlink", "Unlinking", "Unlinked", "a pull request"],
    "unlink-pr",
    "pull-request",
  ),
  unlink_pull_requests: tool(
    ["Unlink", "Unlinking", "Unlinked", "pull requests by state"],
    "unlink-pr",
    "pull-request",
  ),
  list_thread_pull_requests: tool(
    ["Check", "Checking", "Checked", "linked pull requests"],
    "list-prs",
    "pull-request",
  ),
  watch_pull_request: tool(
    ["Watch", "Watching", "Watching", "a pull request"],
    "watch-pr",
    "pull-request",
  ),
  unwatch_pull_request: tool(
    ["Stop watching", "Unwatching", "Stopped watching", "a pull request"],
    "unwatch-pr",
    "pull-request",
  ),
  write_pull_request_guides: tool(
    ["Write", "Writing", "Started writing", "review guides"],
    "write-pr-guides",
    "pull-request",
  ),
  read_pull_request_guide: tool(
    ["Read", "Reading", "Read", "a review guide"],
    "read-pr-guide",
    "pull-request",
  ),
  list_issues: tool(["List", "Listing", "Listed", "issues"], "list-issues"),
  read_issue: tool(["Read", "Reading", "Read", "an issue"], "read-issue"),
  create_issue: tool(["File", "Filing", "Filed", "an issue"], "create-issue"),
  comment_on_issue: tool(
    ["Comment on", "Commenting on", "Commented on", "an issue"],
    "comment-issue",
  ),
  set_issue_state: tool(["Change", "Changing", "Changed", "an issue's state"], "set-issue-state"),
  link_issue: tool(["Link", "Linking", "Linked", "an issue"], "link-issue"),
  unlink_issue: tool(["Unlink", "Unlinking", "Unlinked", "an issue"], "unlink-issue"),
  list_thread_issues: tool(["Check", "Checking", "Checked", "linked issues"], "list-thread-issues"),
  pull_request_read: tool(["Read", "Reading", "Read", "a pull request"], "read-pr", "pull-request"),
  pull_request_list: tool(
    ["List", "Listing", "Listed", "pull requests"],
    "list-repo-prs",
    "pull-request",
  ),
  pull_request_create: tool(
    ["Open", "Opening", "Opened", "a pull request"],
    "create-pr",
    "pull-request",
  ),
  pull_request_update: tool(
    ["Update", "Updating", "Updated", "a pull request"],
    "update-pr",
    "pull-request",
  ),
  pull_request_respond: tool(
    ["Respond", "Responding", "Responded", "on a pull request"],
    "respond-pr",
    "pull-request",
  ),
  pull_request_review: tool(
    ["Review", "Reviewing", "Reviewed", "a pull request"],
    "review-pr",
    "pull-request",
  ),
  ci_logs: tool(["Read", "Reading", "Read", "CI logs"], "ci-logs", "pull-request"),
  ci_rerun: tool(["Re-run", "Re-running", "Re-ran", "CI"], "ci-rerun", "pull-request"),
  pull_request_merge: tool(
    ["Merge", "Merging", "Merged", "a pull request"],
    "merge-pr",
    "pull-request",
  ),
  orchestrator_capabilities: tool(
    ["Get", "Getting", "Got", "orchestration capabilities"],
    "capabilities",
  ),
  delegate_task: tool(["Delegate", "Delegating", "Delegated", "a child task"], "delegate"),
  task_status: tool(["Get", "Getting", "Got", "delegated task status"], "task-status"),
  task_cancel: tool(
    ["Cancel", "Canceling", "Requested cancellation of", "a delegated task"],
    "task-cancel",
  ),
  schedule_task: tool(["Schedule", "Scheduling", "Scheduled", "a task"], "schedule-create"),
  list_scheduled_tasks: tool(["List", "Listing", "Listed", "scheduled tasks"], "schedule-list"),
  update_scheduled_task: tool(
    ["Update", "Updating", "Updated", "a scheduled task"],
    "schedule-update",
  ),
  delete_scheduled_task: tool(
    ["Delete", "Deleting", "Requested deletion of", "a scheduled task"],
    "schedule-delete",
  ),
  request_secret: tool(["Ask for", "Asking for", "Asked for", "a secret"], "secret-request"),
  create_threads: tool(["Create", "Creating", "Created", "Che threads"], "thread-create"),
  che_thread_start: tool(["Start", "Starting", "Started", "a Che thread"], "thread-create"),
  che_thread_list: tool(["List", "Listing", "Listed", "Che threads"], "thread-list"),
  che_thread_read: tool(["Read", "Reading", "Read", "a Che thread"], "thread-read"),
  che_thread_send: tool(["Send", "Sending", "Sent", "to a Che thread"], "thread-send"),
  che_thread_wait: tool(["Wait", "Waiting", "Waited", "for a Che thread"], "thread-wait"),
  che_workflow_stop: tool(
    ["Stop", "Stopping", "Requested a stop for", "a workflow"],
    "workflow-stop",
  ),
  che_background_wait: tool(
    ["Update", "Updating", "Updated", "background waits"],
    "background-wait",
  ),
  che_thread_interrupt: tool(
    ["Interrupt", "Interrupting", "Requested an interrupt of", "a Che thread"],
    "thread-interrupt",
  ),
  che_worktree_handoff: tool(
    ["Hand off", "Handing off", "Handed off", "thread to a git worktree"],
    "worktree-handoff",
  ),
  che_worktree_status: tool(["Get", "Getting", "Got", "thread worktree status"], "worktree-status"),
  preview_status: tool(["Get", "Getting", "Got", "preview browser status"], "browser", "browser"),
  preview_open: tool(
    ["Open", "Opening", "Opened", "a page in the preview browser"],
    "browser",
    "browser",
  ),
  preview_navigate: tool(
    ["Navigate", "Navigating", "Navigated", "the preview browser"],
    "browser",
    "browser",
  ),
  preview_dialog: tool(
    ["Respond", "Responding", "Responded", "to a preview browser dialog"],
    "browser",
    "browser",
  ),
  preview_snapshot: tool(
    ["Take a snapshot of", "Taking a snapshot of", "Took a snapshot of", "the preview page"],
    "browser",
    "browser",
    "Snapshot the preview page",
  ),
  preview_act: tool(["Use", "Using", "Used", "the preview browser"], "browser", "browser"),
  preview_click: tool(
    ["Click", "Clicking", "Clicked", "in the preview browser"],
    "browser",
    "browser",
  ),
  preview_press: tool(
    ["Press", "Pressing", "Pressed", "a key in the preview browser"],
    "browser",
    "browser",
  ),
  preview_type: tool(["Type", "Typing", "Typed", "in the preview browser"], "browser", "browser"),
  preview_hover: tool(
    ["Hover", "Hovering", "Hovered", "in the preview browser"],
    "browser",
    "browser",
  ),
  preview_select: tool(
    ["Choose", "Choosing", "Chose", "an option in the preview browser"],
    "browser",
    "browser",
  ),
  preview_drag: tool(
    ["Drag", "Dragging", "Dragged", "in the preview browser"],
    "browser",
    "browser",
  ),
  preview_upload: tool(
    ["Upload", "Uploading", "Uploaded", "files to the preview browser"],
    "browser",
    "browser",
  ),
  preview_scroll: tool(
    ["Scroll", "Scrolling", "Scrolled", "the preview browser"],
    "browser",
    "browser",
  ),
  preview_resize: tool(
    ["Resize", "Resizing", "Resized", "the preview browser"],
    "browser",
    "browser",
  ),
  preview_evaluate: tool(
    ["Evaluate", "Evaluating", "Evaluated", "script in the preview browser"],
    "browser",
    "browser",
  ),
  preview_wait_for: tool(
    ["Wait", "Waiting", "Waited", "for the preview page"],
    "browser",
    "browser",
  ),
  preview_set_appearance: tool(
    ["Set", "Setting", "Set", "preview browser appearance"],
    "browser",
    "browser",
  ),
  preview_recording_start: tool(
    ["Start", "Starting", "Started", "recording the preview browser"],
    "browser",
    "browser",
  ),
  preview_recording_stop: tool(
    ["Stop", "Stopping", "Stopped", "recording the preview browser"],
    "browser",
    "browser",
  ),
  device_list: tool(["List", "Listing", "Listed", "simulators and emulators"], "device", "device"),
  device_open: tool(
    ["Open", "Opening", "Opened", "a device in the Device panel"],
    "device",
    "device",
  ),
  device_screenshot: tool(
    ["Take a screenshot of", "Taking a screenshot of", "Took a screenshot of", "the device"],
    "device",
    "device",
  ),
  device_close: tool(["Close", "Closing", "Closed", "a device"], "device", "device"),
  run_scheduled_task_now: tool(
    ["Run", "Running", "Requested a run of", "a scheduled task"],
    "schedule-run",
  ),
  che_queue: tool(["Manage", "Managing", "Managed", "queued messages"], "queue-edit"),
  che_pending_request: tool(
    ["Handle", "Handling", "Handled", "pending questions"],
    "question-respond",
  ),
  che_workflow: tool(["Use", "Using", "Used", "workflow runs"], "thread-send"),
  che_submit_output: tool(["Submit", "Submitting", "Submitted", "the result"], "thread-send"),
  che_queue_list: tool(["List", "Listing", "Listed", "queued messages"], "queue-list"),
  che_queue_read: tool(["Read", "Reading", "Read", "a queued message"], "queue-read"),
  che_queue_edit: tool(["Edit", "Editing", "Edited", "a queued message"], "queue-edit"),
  che_queue_cancel: tool(
    ["Cancel", "Canceling", "Requested cancellation of", "a queued run"],
    "queue-cancel",
  ),
  che_queue_reorder: tool(["Reorder", "Reordering", "Reordered", "a queued run"], "queue-reorder"),
  che_queue_promote_to_steer: tool(
    ["Steer with", "Steering with", "Requested steering with", "a queued message"],
    "queue-steer",
  ),
  che_pending_request_list: tool(
    ["List", "Listing", "Listed", "pending questions"],
    "question-list",
  ),
  che_pending_request_read: tool(["Read", "Reading", "Read", "pending questions"], "question-read"),
  che_pending_request_respond: tool(
    ["Answer", "Answering", "Answered", "pending questions"],
    "question-respond",
  ),
  che_thread_configuration: tool(
    ["Read", "Reading", "Read", "thread configuration"],
    "thread-configuration",
  ),
  che_thread_configure: tool(["Use", "Using", "Used", "thread model settings"], "thread-configure"),
  che_thread_transfer: tool(["Use", "Using", "Used", "thread transfers"], "thread-fork"),
  che_thread_fork: tool(["Fork", "Forking", "Requested a fork of", "this thread"], "thread-fork"),
  che_thread_merge_back: tool(
    ["Merge", "Merging", "Requested a merge of", "thread context"],
    "thread-merge",
  ),
  che_thread_search: tool(["Search", "Searching", "Searched", "thread content"], "thread-search"),
  che_thread_transfers: tool(["Read", "Reading", "Read", "thread transfers"], "thread-transfers"),
  che_thread_organize: tool(["Organize", "Organizing", "Organized", "a thread"], "thread-organize"),
  che_thread_update: tool(
    ["Update", "Updating", "Updated", "Che thread metadata"],
    "thread-update",
  ),
  che_worktree_list: tool(["List", "Listing", "Listed", "workspace branches"], "worktree-list"),
  che_preview_list: tool(["List", "Listing", "Listed", "preview tabs"], "browser", "browser"),
  che_preview_close: tool(["Close", "Closing", "Closed", "a preview tab"], "browser", "browser"),
  che_environment_read: tool(
    ["Read", "Reading", "Read", "environment preferences"],
    "environment-read",
  ),
  che_thread_handoff: tool(
    ["Ask", "Asking", "Asked", "to move this thread to another environment"],
    "thread-update",
  ),
  che_environment_links: tool(
    ["List", "Listing", "Listed", "linked environments"],
    "environment-links",
  ),
  che_environment_link: tool(
    ["Ask to link", "Asking to link", "Asked to link", "an environment"],
    "environment-link",
  ),
  che_environment_unlink: tool(
    ["Forget", "Forgetting", "Forgot", "a linked environment"],
    "environment-unlink",
  ),
  che_environment_preferences_update: tool(
    ["Update", "Updating", "Updated", "environment preferences"],
    "environment-update",
  ),
  che_theme_read: tool(["Read", "Reading", "Read", "themes"], "theme-read"),
  che_theme_set: tool(["Set", "Setting", "Set", "the theme"], "theme-set"),
  che_mcp_servers_read: tool(["List", "Listing", "Listed", "MCP servers"], "mcp-server-list"),
  che_mcp_server_update: tool(
    ["Set up", "Setting up", "Set up", "an MCP server"],
    "mcp-server-update",
  ),
  che_thread_launch: tool(["Launch", "Launching", "Launched", "a project thread"], "thread-create"),
  che_thread_import: tool(
    ["Import", "Importing", "Imported", "a thread from another environment"],
    "thread-create",
  ),
  che_project_list: tool(["List", "Listing", "Listed", "projects"], "project-list"),
  che_project_read: tool(["Read", "Reading", "Read", "a project"], "project-read"),
  che_project_create: tool(
    ["Register", "Registering", "Registered", "a project"],
    "project-create",
  ),
  che_project_update: tool(["Update", "Updating", "Updated", "a project"], "project-update"),
  che_project_delete: tool(["Delete", "Deleting", "Deleted", "a project"], "project-delete"),
  che_project_clone: tool(["Clone", "Cloning", "Cloned", "a repository"], "project-clone"),
  che_attachment_prepare_upload: tool(
    ["Prepare", "Preparing", "Prepared", "an attachment upload"],
    "attachment-prepare",
  ),
  che_attachment_discard: tool(
    ["Discard", "Discarding", "Discarded", "a pending attachment"],
    "attachment-discard",
  ),
  che_thread_send_attachments: tool(["Send", "Sending", "Sent", "attachments"], "attachment-send"),
  html_preview: tool(["Preview", "Previewing", "Previewed", "an HTML page"], "html-preview"),
  html_render: tool(["Render", "Rendering", "Rendered", "an HTML page"], "html-render"),
  send_to_user: tool(["Send", "Sending", "Sent", "a message"], "send-to-user"),
};

export const Che_MCP_TOOL_NAMES: ReadonlySet<string> = new Set(Object.keys(Che_MCP_TOOLS));

function normalizeCheMcpToolLabel(value: string): string {
  return value.replace(/\s+(?:complete|completed)\s*$/i, "").trim();
}

// Timelines resolve every work row's tool name on each update; names repeat across updates.
// ACP titles can carry whole commands, so long labels are parsed but not kept.
const toolNameCache = new Map<string, string | null>();
const TOOL_NAME_CACHE_LIMIT = 10_000;
const TOOL_NAME_CACHE_MAX_KEY_LENGTH = 256;

function resolveCheMcpToolName(value: string): string | null {
  if (value.length > TOOL_NAME_CACHE_MAX_KEY_LENGTH) return parseCheMcpToolName(value);
  const cached = toolNameCache.get(value);
  if (cached !== undefined) return cached;
  const name = parseCheMcpToolName(value);
  if (toolNameCache.size >= TOOL_NAME_CACHE_LIMIT) toolNameCache.clear();
  toolNameCache.set(value, name);
  return name;
}

// ACP tool prefixes vary; match loosely but require a known display-name entry.
function parseCheMcpToolName(value: string): string | null {
  const label = normalizeCheMcpToolLabel(value);
  const mcpMatch = /^mcp__(?<server>.+?)__(?<tool>.+)$/i.exec(label);
  if (mcpMatch?.groups) {
    const { server, tool } = mcpMatch.groups;
    return server !== undefined &&
      tool !== undefined &&
      Che_MCP_SERVER_ALIASES.has(server.toLowerCase())
      ? tool
      : null;
  }

  const namespaceMatch =
    /^(?<server>che[-_]code[-_]direct|che-code|che_code|checode)(?:[.:/]|\s*·\s*)(?<tool>.+)$/i.exec(
      label,
    );
  if (namespaceMatch?.groups) {
    return namespaceMatch.groups.tool ?? null;
  }

  const prefixed = /^(?:mcp[-_]{1,2})?che[-_ ]?code(?:__|[-_.:/ ])(?<tool>.+)$/i.exec(label);
  const candidate = prefixed?.groups?.tool ?? label;
  if (Object.hasOwn(Che_MCP_TOOLS, candidate)) return candidate;
  // OpenCode 2 thread prefixes can contain underscores; choose the longest known tool-name suffix.
  if (!/^che-code-/i.test(label)) return null;
  let longest: string | null = null;
  for (const tool of Object.keys(Che_MCP_TOOLS)) {
    if (label.endsWith(`_${tool}`) && tool.length > (longest?.length ?? 0)) longest = tool;
  }
  return longest;
}

export function resolveCheMcpToolId(toolName: string | null | undefined): string | null {
  const name = toolName == null ? null : resolveCheMcpToolName(toolName);
  return name !== null && Object.hasOwn(Che_MCP_TOOLS, name) ? name : null;
}

type SummaryInput = Readonly<Record<string, unknown>>;

const asSummaryInput = (input: unknown): SummaryInput | undefined =>
  typeof input === "object" && input !== null ? (input as SummaryInput) : undefined;

/** Action tools present each call as the single-purpose tool its action replaced. */
const ACTION_TOOLS: Readonly<Record<string, (action: string) => string | undefined>> = {
  preview_act: (action) => `preview_${action}`,
  che_queue: (action) => `che_queue_${action}`,
  che_pending_request: (action) => `che_pending_request_${action}`,
  che_thread_transfer: (action) =>
    ({
      fork: "che_thread_fork",
      merge_back: "che_thread_merge_back",
      status: "che_thread_transfers",
    })[action],
};

/** Pass the call's input so an action tool resolves to the labels and summary of its action. */
export function resolveCheMcpToolDefinition(
  toolName: string | null | undefined,
  input?: unknown,
): CheMcpToolDefinition | null {
  const name = toolName == null ? null : resolveCheMcpToolName(toolName);
  if (name === null || !Object.hasOwn(Che_MCP_TOOLS, name)) return null;
  const fields = asSummaryInput(input);
  if (name === "pull_request_list") {
    const query = fields?.query ?? asSummaryInput(fields?.args)?.query;
    if (typeof query === "string" && query.trim() !== "") return PULL_REQUEST_SEARCH;
  }
  if (name === "che_mcp_server_update" && fields?.server === null) return MCP_SERVER_REMOVE;
  const action = fields?.action;
  const actionTool = typeof action === "string" ? ACTION_TOOLS[name]?.(action) : undefined;
  return actionTool !== undefined && Object.hasOwn(Che_MCP_TOOLS, actionTool)
    ? Che_MCP_TOOLS[actionTool]!
    : Che_MCP_TOOLS[name]!;
}

/** Tools whose summary depends on which fields a call sets. */
const ACTION_SUMMARIES: Readonly<
  Record<string, (input: SummaryInput) => CheMcpToolSummaryAction | undefined>
> = {
  che_thread_configure: ({ modelSelection }) =>
    modelSelection === undefined ? "thread-configuration" : "thread-configure",
  schedule_task: ({ scheduledTaskId }) =>
    scheduledTaskId === undefined ? "schedule-create" : "schedule-update",
};

export function resolveCheMcpSummaryAction(
  toolName: string | null | undefined,
  input: unknown,
): CheMcpToolSummaryAction | null {
  const definition = resolveCheMcpToolDefinition(toolName, input);
  if (definition === null) return null;
  const summarize = ACTION_SUMMARIES[resolveCheMcpToolName(toolName!) ?? ""];
  const fields = asSummaryInput(input);
  return (fields && summarize?.(fields)) ?? definition.summaryAction;
}

export function resolveCheMcpToolPresentation(
  toolName: string | null | undefined,
  input?: unknown,
): CheMcpToolPresentation | null {
  const definition = resolveCheMcpToolDefinition(toolName, input);
  return definition === null ? null : { displayName: definition.displayName, logo: "che-code" };
}
