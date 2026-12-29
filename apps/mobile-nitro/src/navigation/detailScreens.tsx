import { msg } from "gt-i18n";
import { createStackNavigator } from "nitro-ui-navigation";

import { addProjectScreens } from "../features/projects/addProjectStack.tsx";
import type { MessageResolver } from "../i18n/messages.ts";
import type { DetailRoutes } from "../routes.ts";
import { sideSafe } from "../ui/sideSafe.tsx";
import { lazyScreen } from "./lazyScreen.tsx";

const BrowserPreviewScreen = lazyScreen(() =>
  import("../features/browser/BrowserPreviewScreen.tsx").then((m) => m.BrowserPreviewScreen),
);
const LocalPreviewScreen = lazyScreen(() =>
  import("../features/browser/LocalPreviewScreen.tsx").then((m) => m.LocalPreviewScreen),
);
const DevicePreviewScreen = lazyScreen(() =>
  import("../features/devices/DevicePreviewScreen.tsx").then((m) => m.DevicePreviewScreen),
);
const ThreadArrangementSheet = lazyScreen(() =>
  import("../features/home/ThreadArrangementSheet.tsx").then((m) => m.ThreadArrangementSheet),
);
const ThreadAttachmentScreen = lazyScreen(() =>
  import("../features/files/AttachmentScreen.tsx").then((m) => m.ThreadAttachmentScreen),
);
const ImagePreviewScreen = lazyScreen(() =>
  import("../features/files/FilePreviews.tsx").then((m) => m.ImagePreviewScreen),
);
const ThreadFileScreen = lazyScreen(() =>
  import("../features/files/FileScreen.tsx").then((m) => m.ThreadFileScreen),
);
const ThreadFilesScreen = lazyScreen(() =>
  import("../features/files/FilesScreen.tsx").then((m) => m.ThreadFilesScreen),
);
const IssueEditScreen = lazyScreen(() =>
  import("../features/issues/IssueEditScreen.tsx").then((m) => m.IssueEditScreen),
);
const IssueFilterSearchScreen = lazyScreen(() =>
  import("../features/issues/IssueFilterSearchScreen.tsx").then((m) => m.IssueFilterSearchScreen),
);
const IssueAssigneesScreen = lazyScreen(() =>
  import("../features/issues/IssuePickerScreens.tsx").then((m) => m.IssueAssigneesScreen),
);
const IssueLabelsScreen = lazyScreen(() =>
  import("../features/issues/IssuePickerScreens.tsx").then((m) => m.IssueLabelsScreen),
);
const IssueScreen = lazyScreen(() =>
  import("../features/issues/IssueScreen.tsx").then((m) => m.IssueScreen),
);
const NewChatBranchScreen = lazyScreen(() =>
  import("../features/newChat/NewChatBranchScreen.tsx").then((m) => m.NewChatBranchScreen),
);
const NewChatEnvironmentScreen = lazyScreen(() =>
  import("../features/newChat/NewChatEnvironmentScreen.tsx").then(
    (m) => m.NewChatEnvironmentScreen,
  ),
);
const NewChatProjectScreen = lazyScreen(() =>
  import("../features/newChat/NewChatProjectScreen.tsx").then((m) => m.NewChatProjectScreen),
);
const NewChatRepositoriesScreen = lazyScreen(() =>
  import("../features/newChat/NewChatRepositoriesScreen.tsx").then(
    (m) => m.NewChatRepositoriesScreen,
  ),
);
const NewChatScreen = lazyScreen(() =>
  import("../features/newChat/NewChatScreen.tsx").then((m) => m.NewChatScreen),
);
const ThreadWorkspaceFolderScreen = lazyScreen(() =>
  import("../features/projects/AddProjectScreens.tsx").then((m) => m.ThreadWorkspaceFolderScreen),
);
const PullRequestDiffScreen = lazyScreen(() =>
  import("../features/pull-requests/PullRequestDiffScreen.tsx").then(
    (m) => m.PullRequestDiffScreen,
  ),
);
const PullRequestDiscussionScreen = lazyScreen(() =>
  import("../features/pull-requests/PullRequestDiscussionScreen.tsx").then(
    (m) => m.PullRequestDiscussionScreen,
  ),
);
const PullRequestEditScreen = lazyScreen(() =>
  import("../features/pull-requests/PullRequestEditScreen.tsx").then(
    (m) => m.PullRequestEditScreen,
  ),
);
const PullRequestFilesScreen = lazyScreen(() =>
  import("../features/pull-requests/PullRequestFilesScreen.tsx").then(
    (m) => m.PullRequestFilesScreen,
  ),
);
const PullRequestFilterSearchScreen = lazyScreen(() =>
  import("../features/pull-requests/PullRequestFilterSearchScreen.tsx").then(
    (m) => m.PullRequestFilterSearchScreen,
  ),
);
const PullRequestGuideStopScreen = lazyScreen(() =>
  import("../features/pull-requests/guide/PullRequestGuideStopScreen.tsx").then(
    (m) => m.PullRequestGuideStopScreen,
  ),
);
const PullRequestInlineCommentScreen = lazyScreen(() =>
  import("../features/pull-requests/PullRequestInlineCommentScreen.tsx").then(
    (m) => m.PullRequestInlineCommentScreen,
  ),
);
const PullRequestLabelsScreen = lazyScreen(() =>
  import("../features/pull-requests/PullRequestLabelsScreen.tsx").then(
    (m) => m.PullRequestLabelsScreen,
  ),
);
const PullRequestReviewersScreen = lazyScreen(() =>
  import("../features/pull-requests/PullRequestReviewersScreen.tsx").then(
    (m) => m.PullRequestReviewersScreen,
  ),
);
const PullRequestReviewScreen = lazyScreen(() =>
  import("../features/pull-requests/PullRequestReviewScreen.tsx").then(
    (m) => m.PullRequestReviewScreen,
  ),
);
const PullRequestScreen = lazyScreen(() =>
  import("../features/pull-requests/PullRequestScreen.tsx").then((m) => m.PullRequestScreen),
);
const ReviewCommentScreen = lazyScreen(() =>
  import("../features/review/ReviewCommentScreen.tsx").then((m) => m.ReviewCommentScreen),
);
const ThreadReviewScreen = lazyScreen(() =>
  import("../features/review/ThreadReviewScreen.tsx").then((m) => m.ThreadReviewScreen),
);
const TerminalOutputScreen = lazyScreen(() =>
  import("../features/terminal/TerminalOutputScreen.tsx").then((m) => m.TerminalOutputScreen),
);
const ThreadTerminalScreen = lazyScreen(() =>
  import("../features/terminal/ThreadTerminalScreen.tsx").then((m) => m.ThreadTerminalScreen),
);
const GitBranchesScreen = lazyScreen(() =>
  import("../features/thread/git/GitBranchesScreen.tsx").then((m) => m.GitBranchesScreen),
);
const GitCommitScreen = lazyScreen(() =>
  import("../features/thread/git/GitCommitScreen.tsx").then((m) => m.GitCommitScreen),
);
const GitConfirmScreen = lazyScreen(() =>
  import("../features/thread/git/GitConfirmScreen.tsx").then((m) => m.GitConfirmScreen),
);
const GitOverviewScreen = lazyScreen(() =>
  import("../features/thread/git/GitOverviewScreen.tsx").then((m) => m.GitOverviewScreen),
);
const HtmlRenderScreen = lazyScreen(() =>
  import("../features/thread/HtmlRender.tsx").then((m) => m.HtmlRenderScreen),
);
const LinkedThreadScreen = lazyScreen(() =>
  import("../features/thread/LinkedThreadScreen.tsx").then((m) => m.LinkedThreadScreen),
);
const McpAppScreen = lazyScreen(() =>
  import("../features/thread/McpApp.tsx").then((m) => m.McpAppScreen),
);
const ThreadAgentsScreen = lazyScreen(() =>
  import("../features/thread/ThreadAgentsScreen.tsx").then((m) => m.ThreadAgentsScreen),
);
const ThreadBackgroundWorkScreen = lazyScreen(() =>
  import("../features/thread/ThreadBackgroundWorkScreen.tsx").then(
    (m) => m.ThreadBackgroundWorkScreen,
  ),
);
const NativeChildWorkSheet = lazyScreen(() =>
  import("../features/thread/NativeChildWorkSheet.tsx").then((m) => m.NativeChildWorkSheet),
);
const ThreadGuestShareScreen = lazyScreen(() =>
  import("../features/thread/ThreadGuestShareScreen.tsx").then((m) => m.ThreadGuestShareScreen),
);
const ThreadHandoffSheet = lazyScreen(() =>
  import("../features/thread/ThreadHandoffSheet.tsx").then((m) => m.ThreadHandoffSheet),
);
const ThreadPullRequestsScreen = lazyScreen(() =>
  import("../features/thread/ThreadPullRequestsScreen.tsx").then((m) => m.ThreadPullRequestsScreen),
);
const ThreadScreen = lazyScreen(() =>
  import("../features/thread/ThreadScreen.tsx").then((m) => m.ThreadScreen),
);
const ThreadWorkspaceSheet = lazyScreen(() =>
  import("../features/thread/ThreadWorkspaceSheet.tsx").then((m) => m.ThreadWorkspaceSheet),
);
const WorkflowsScreen = lazyScreen(() =>
  import("../features/workflows/WorkflowsScreen.tsx").then((m) => m.WorkflowsScreen),
);
const WorkflowRunScreen = lazyScreen(() =>
  import("../features/workflows/WorkflowRunScreen.tsx").then((m) => m.WorkflowRunScreen),
);
const WorkflowStepScreen = lazyScreen(() =>
  import("../features/workflows/WorkflowStepScreen.tsx").then((m) => m.WorkflowStepScreen),
);

const SideSafePullRequestDiff = sideSafe(PullRequestDiffScreen);
const SideSafeThreadReview = sideSafe(ThreadReviewScreen);
function StandaloneWorkflowsScreen() {
  return <WorkflowsScreen standalone />;
}
const DetailStack = createStackNavigator<DetailRoutes>();

/** Shared detail screens pushed onto any tab stack (Chats, PRs, Issues, and Settings overflow). */
export function detailScreens(m: MessageResolver) {
  return (
    <>
      <DetailStack.Screen
        name="NewChat"
        component={NewChatScreen}
        getId={() => "new-chat"}
        options={{ title: m(msg("New thread")) }}
      />
      <DetailStack.Screen
        name="NewChatBranch"
        component={NewChatBranchScreen}
        options={{ title: m(msg("Branch")) }}
      />
      <DetailStack.Screen
        name="NewChatRepositories"
        component={NewChatRepositoriesScreen}
        options={{ title: m(msg("Repositories")) }}
      />
      <DetailStack.Screen
        name="NewChatProject"
        component={NewChatProjectScreen}
        options={{ title: m(msg("Choose project")) }}
      />
      <DetailStack.Screen
        name="NewChatEnvironment"
        component={NewChatEnvironmentScreen}
        options={{ title: m(msg("Environment")) }}
      />
      {addProjectScreens(m)}
      <DetailStack.Screen
        name="Thread"
        component={ThreadScreen}
        getId={({ params }) => `${params.environmentId}:${params.threadId}`}
        options={({ route }) => ({ title: route.params.title })}
      />
      <DetailStack.Screen
        name="PullRequest"
        component={PullRequestScreen}
        getId={({ params }) =>
          `${params.environmentId}:${params.projectId}:${params.host ?? ""}:${params.repository}:${params.number}`
        }
        options={({ route }) => ({ title: route.params.title })}
      />
      <DetailStack.Screen
        name="PullRequestFiles"
        component={PullRequestFilesScreen}
        options={{ title: m(msg("Files changed")) }}
      />
      <DetailStack.Screen
        name="PullRequestDiff"
        component={SideSafePullRequestDiff}
        options={({ route }) => ({
          title: m(msg`#${{ number: route.params.number }} changes`),
        })}
      />
      <DetailStack.Screen
        name="PullRequestGuideStop"
        component={PullRequestGuideStopScreen}
        options={({ route }) => ({
          title: m(msg`Stop ${{ position: route.params.position + 1 }}`),
        })}
      />
      <DetailStack.Screen
        name="PullRequestInlineComment"
        component={PullRequestInlineCommentScreen}
        options={{ title: m(msg("Review comment")) }}
      />
      <DetailStack.Screen
        name="PullRequestReview"
        component={PullRequestReviewScreen}
        options={({ route }) => ({
          title: route.params.mode === "review" ? m(msg("Submit review")) : m(msg("Add comment")),
        })}
      />
      <DetailStack.Screen
        name="PullRequestDiscussion"
        component={PullRequestDiscussionScreen}
        options={{ title: m(msg("Discussion")) }}
      />
      <DetailStack.Screen
        name="PullRequestEdit"
        component={PullRequestEditScreen}
        options={({ route }) => ({
          title:
            route.params.field === "title"
              ? m(msg("Edit title"))
              : route.params.field === "body"
                ? m(msg("Edit description"))
                : m(msg("Edit comment")),
        })}
      />
      <DetailStack.Screen
        name="PullRequestLabels"
        component={PullRequestLabelsScreen}
        options={{
          title: m(msg({ context: "pull request labels sheet title" })`Labels`),
        }}
      />
      <DetailStack.Screen
        name="PullRequestReviewers"
        component={PullRequestReviewersScreen}
        options={{ title: m(msg("Request review")) }}
      />
      <DetailStack.Screen
        name="ThreadTerminal"
        component={ThreadTerminalScreen}
        options={{ title: m(msg("Terminal")) }}
      />
      <DetailStack.Screen
        name="ThreadTerminalOutput"
        component={TerminalOutputScreen}
        options={{ title: m(msg("Terminal output")) }}
      />
      <DetailStack.Screen
        name="ThreadReview"
        component={SideSafeThreadReview}
        options={{ title: m(msg({ context: "screen title, thread code review" })`Review`) }}
      />
      <DetailStack.Screen
        name="HtmlRender"
        component={HtmlRenderScreen}
        options={({ route }) => ({ title: route.params.title })}
      />
      <DetailStack.Screen
        name="McpApp"
        component={McpAppScreen}
        options={({ route }) => ({ title: route.params.title })}
      />
      <DetailStack.Screen
        name="ThreadBrowserPreview"
        component={BrowserPreviewScreen}
        options={{ title: m(msg({ context: "screen title" })`Browser`), headerShown: false }}
      />
      <DetailStack.Screen
        name="ThreadDevicePreview"
        component={DevicePreviewScreen}
        options={{ title: m(msg({ context: "screen title" })`Devices`), headerShown: false }}
      />
      <DetailStack.Screen
        name="ThreadLocalPreview"
        component={LocalPreviewScreen}
        options={{ title: m(msg({ context: "screen title" })`Browser`), headerShown: false }}
      />
      <DetailStack.Screen
        name="ThreadReviewComment"
        component={ReviewCommentScreen}
        options={{ title: m(msg("Add comment")) }}
      />
      <DetailStack.Screen
        name="ThreadFiles"
        component={ThreadFilesScreen}
        options={{ title: m(msg("Files")) }}
      />
      <DetailStack.Screen
        name="ThreadFile"
        component={ThreadFileScreen}
        options={({ route }) => ({
          title: route.params.path.split("/").at(-1) ?? m(msg({ context: "noun" })`File`),
        })}
      />
      <DetailStack.Screen
        name="ThreadAttachment"
        component={ThreadAttachmentScreen}
        options={({ route }) => ({ title: route.params.attachment.name })}
      />
      <DetailStack.Screen
        name="ImagePreview"
        component={ImagePreviewScreen}
        options={({ route }) => ({ title: route.params.title })}
      />
      <DetailStack.Screen
        name="GitOverview"
        component={GitOverviewScreen}
        options={{ title: m(msg({ context: "screen title" })`Git`) }}
      />
      <DetailStack.Screen
        name="GitCommit"
        component={GitCommitScreen}
        options={{ title: m(msg("Commit changes")) }}
      />
      <DetailStack.Screen
        name="GitBranches"
        component={GitBranchesScreen}
        options={{ title: m(msg("Branches & worktrees")) }}
      />
      <DetailStack.Screen
        name="GitConfirm"
        component={GitConfirmScreen}
        options={{ title: m(msg("Confirm action")) }}
      />
      <DetailStack.Screen
        name="ThreadAgents"
        component={ThreadAgentsScreen}
        options={{ title: m(msg("Agents")) }}
      />
      <DetailStack.Screen
        name="ThreadBackgroundWork"
        component={ThreadBackgroundWorkScreen}
        options={{ title: m(msg("Background work")) }}
      />
      <DetailStack.Screen
        name="Workflows"
        component={StandaloneWorkflowsScreen}
        options={{
          title: m(msg({ context: "navigation tab, durable workflow runs" })`Workflows`),
        }}
      />
      <DetailStack.Screen
        name="WorkflowRun"
        component={WorkflowRunScreen}
        getId={({ params }) => `${params.environmentId}:${params.runId}`}
        options={({ route }) => ({ title: route.params.title })}
      />
      <DetailStack.Screen
        name="WorkflowStep"
        component={WorkflowStepScreen}
        options={({ route }) => ({ title: route.params.title })}
      />
      <DetailStack.Screen
        name="ThreadPullRequests"
        component={ThreadPullRequestsScreen}
        options={{ title: m(msg("Linked pull requests")) }}
      />
      <DetailStack.Screen
        name="ThreadGuestShare"
        component={ThreadGuestShareScreen}
        options={{ title: m(msg("Share with guest")) }}
      />
      <DetailStack.Screen
        name="ThreadHandoff"
        component={ThreadHandoffSheet}
        options={{ title: m(msg("Continue on another machine")) }}
      />
      <DetailStack.Screen
        name="ThreadWorkspace"
        component={ThreadWorkspaceSheet}
        options={({ route }) => ({
          title:
            route.params.mode === "scratch"
              ? m(msg("Continue without project"))
              : m(msg("Move thread to project")),
        })}
      />
      <DetailStack.Screen
        name="ThreadWorkspaceFolder"
        component={ThreadWorkspaceFolderScreen}
        options={({ route }) => ({
          title:
            route.params.mode === "project-directory"
              ? m(msg("Change project folder"))
              : m(msg("Choose a workspace folder")),
        })}
      />
      <DetailStack.Screen
        name="NativeChildWork"
        component={NativeChildWorkSheet}
        options={{ title: m(msg("Subagent work")) }}
      />
      <DetailStack.Screen
        name="ThreadArrangement"
        component={ThreadArrangementSheet}
        options={{ title: m(msg("Arrange threads")) }}
      />
      <DetailStack.Screen
        name="LinkedThread"
        component={LinkedThreadScreen}
        options={({ route }) => ({
          title: route.params.title ?? m(msg`Thread on ${{ label: route.params.label }}`),
        })}
      />
      <DetailStack.Screen
        name="Issue"
        component={IssueScreen}
        getId={({ params }) =>
          `${params.environmentId}:${params.projectId}:${params.tracker}:${params.host ?? ""}:${params.scope}:${params.issueKey}`
        }
        options={({ route }) => ({ title: route.params.title })}
      />
      <DetailStack.Screen
        name="IssueEdit"
        component={IssueEditScreen}
        options={({ route }) => ({
          title: route.params.field === "title" ? m(msg("Edit title")) : m(msg("Edit description")),
        })}
      />
      <DetailStack.Screen
        name="IssueLabels"
        component={IssueLabelsScreen}
        options={{ title: m(msg("Labels")) }}
      />
      <DetailStack.Screen
        name="IssueAssignees"
        component={IssueAssigneesScreen}
        options={{ title: m(msg("Assignees")) }}
      />
      <DetailStack.Screen
        name="IssueFilterSearch"
        component={IssueFilterSearchScreen}
        options={({ route }) => ({
          title:
            route.params.kind === "labels"
              ? m(msg("Filter by label"))
              : m(msg("Filter by assignee")),
        })}
      />
      <DetailStack.Screen
        name="PullRequestFilterSearch"
        component={PullRequestFilterSearchScreen}
        options={({ route }) => ({
          title:
            route.params.kind === "labels" ? m(msg("Filter by label")) : m(msg("Filter by author")),
        })}
      />
    </>
  );
}
