import { isDraftThreadRoute } from "./features/threads/thread-route-state";
import { lazyScreen } from "./lib/lazyScreen";
import { createWorkspaceStackNavigator } from "./features/layout/createWorkspaceStackNavigator";
import {
  createPathConfigForStaticNavigation,
  getPathFromState,
  NavigationState,
  StackActions,
  useNavigation,
} from "@react-navigation/native";
import { createNativeStackScreen } from "@react-navigation/native-stack";
import { msg, T, useGT, useMessages, type Msg } from "gt-react-native";
import type { ReactNode } from "react";
import { Platform, Pressable, ScrollView, StyleSheet, useWindowDimensions } from "react-native";
import { useResolveClassNames } from "uniwind";

import { AppText as Text } from "./components/ui/AppText";
import { androidWorkspaceDestinationAnimation } from "./lib/android-workspace-navigation";
import { FILE_PATH_LINK_PARAM } from "./lib/appLinking";
import { getCompactBrandHeaderOptions } from "./features/layout/workspace/brand-header-options";
import { WorkspaceConnectionStatusProvider } from "./features/home/WorkspaceConnectionTitle";
import { WorkspaceRootScreen } from "./features/layout/workspace/WorkspaceRootScreen";
import {
  recordHomeFocus,
  recordHomeTransitionEnd,
  recordHomeTransitionStart,
} from "./features/home/home-route-visibility";
import { AndroidWorkspaceTabsProvider } from "./features/layout/workspace/AndroidWorkspaceTabsProvider";
import {
  RenderErrorBoundary,
  RenderFailureView,
  type RenderFailureProps,
} from "./components/RenderErrorBoundary";
import { AdaptiveWorkspaceLayout } from "./features/layout/AdaptiveWorkspaceLayout";
import {
  HardwareKeyboardCommandOverlay,
  HardwareKeyboardCommandProvider,
} from "./features/keyboard/HardwareKeyboardCommandProvider";
import {
  FullscreenThreadRouteScreen,
  ThreadRouteScreen,
} from "./features/threads/ThreadRouteScreen";
import { NewTaskFlowProvider } from "./features/threads/new-task-flow-provider";
import { newTaskFlowKey } from "./features/threads/new-task-flow-state";
import { SettingsEnvironmentFilterProvider } from "./features/settings/settings-environment-filter";

// Defer heavy secondary route modules until first navigation to slash cold-start eval cost.
const GitBranchesSheet = lazyScreen<
  typeof import("./features/threads/git/GitBranchesSheet").GitBranchesSheet
>(() => require("./features/threads/git/GitBranchesSheet").GitBranchesSheet);
const GitCommitSheet = lazyScreen<
  typeof import("./features/threads/git/GitCommitSheet").GitCommitSheet
>(() => require("./features/threads/git/GitCommitSheet").GitCommitSheet);
const GitConfirmSheet = lazyScreen<
  typeof import("./features/threads/git/GitConfirmSheet").GitConfirmSheet
>(() => require("./features/threads/git/GitConfirmSheet").GitConfirmSheet);
const GitOverviewSheet = lazyScreen<
  typeof import("./features/threads/git/GitOverviewSheet").GitOverviewSheet
>(() => require("./features/threads/git/GitOverviewSheet").GitOverviewSheet);
const ThreadPullRequestsSheet = lazyScreen<
  typeof import("./features/threads/ThreadPullRequestsSheet").ThreadPullRequestsSheet
>(() => require("./features/threads/ThreadPullRequestsSheet").ThreadPullRequestsSheet);
const ThreadGroupEditSheet = lazyScreen<
  typeof import("./features/threads/ThreadGroupEditSheet").ThreadGroupEditSheet
>(() => require("./features/threads/ThreadGroupEditSheet").ThreadGroupEditSheet);
const ThreadAgentsSheet = lazyScreen<
  typeof import("./features/threads/ThreadAgentsSheet").ThreadAgentsSheet
>(() => require("./features/threads/ThreadAgentsSheet").ThreadAgentsSheet);
const LinkedThreadSheet = lazyScreen<
  typeof import("./features/threads/LinkedThreadSheet").LinkedThreadSheet
>(() => require("./features/threads/LinkedThreadSheet").LinkedThreadSheet);
const ThreadGuestShareSheet = lazyScreen<
  typeof import("./features/threads/ThreadGuestShareSheet").ThreadGuestShareSheet
>(() => require("./features/threads/ThreadGuestShareSheet").ThreadGuestShareSheet);
const ThreadWorkspaceSheet = lazyScreen<
  typeof import("./features/threads/ThreadWorkspaceSheet").ThreadWorkspaceSheet
>(() => require("./features/threads/ThreadWorkspaceSheet").ThreadWorkspaceSheet);
const ThreadHandoffSheet = lazyScreen<
  typeof import("./features/threads/ThreadHandoffSheet").ThreadHandoffSheet
>(() => require("./features/threads/ThreadHandoffSheet").ThreadHandoffSheet);
const ThreadBackgroundWorkSheet = lazyScreen<
  typeof import("./features/threads/ThreadBackgroundWorkSheet").ThreadBackgroundWorkSheet
>(() => require("./features/threads/ThreadBackgroundWorkSheet").ThreadBackgroundWorkSheet);
const UsageAccountSheet = lazyScreen<
  typeof import("./features/threads/UsageAccountSheet").UsageAccountSheet
>(() => require("./features/threads/UsageAccountSheet").UsageAccountSheet);
const ThreadQueueSheet = lazyScreen<
  typeof import("./features/threads/ThreadQueueControl").ThreadQueueSheet
>(() => require("./features/threads/ThreadQueueControl").ThreadQueueSheet);
const AddProjectDestinationRoute = lazyScreen<
  typeof import("./features/projects/AddProjectDestinationRoute").AddProjectDestinationRoute
>(() => require("./features/projects/AddProjectDestinationRoute").AddProjectDestinationRoute);
const AddProjectLocalRoute = lazyScreen<
  typeof import("./features/projects/AddProjectLocalRoute").AddProjectLocalRoute
>(() => require("./features/projects/AddProjectLocalRoute").AddProjectLocalRoute);
const ThreadWorkspaceFolderRoute = lazyScreen<
  typeof import("./features/projects/AddProjectLocalRoute").ThreadWorkspaceFolderRoute
>(() => require("./features/projects/AddProjectLocalRoute").ThreadWorkspaceFolderRoute);
const AddProjectNewRoute = lazyScreen<
  typeof import("./features/projects/AddProjectNewRoute").AddProjectNewRoute
>(() => require("./features/projects/AddProjectNewRoute").AddProjectNewRoute);
const AddProjectRepositoryRoute = lazyScreen<
  typeof import("./features/projects/AddProjectRepositoryRoute").AddProjectRepositoryRoute
>(() => require("./features/projects/AddProjectRepositoryRoute").AddProjectRepositoryRoute);
const AddProjectSourceRoute = lazyScreen<
  typeof import("./features/projects/AddProjectSourceRoute").AddProjectSourceRoute
>(() => require("./features/projects/AddProjectSourceRoute").AddProjectSourceRoute);
const NewTaskBranchPickerRouteScreen = lazyScreen<
  typeof import("./features/threads/NewTaskContextPickerScreens").NewTaskBranchPickerRouteScreen
>(() => require("./features/threads/NewTaskContextPickerScreens").NewTaskBranchPickerRouteScreen);
const NewTaskEnvironmentPickerRouteScreen = lazyScreen<
  typeof import("./features/threads/NewTaskContextPickerScreens").NewTaskEnvironmentPickerRouteScreen
>(
  () =>
    require("./features/threads/NewTaskContextPickerScreens").NewTaskEnvironmentPickerRouteScreen,
);
const NewTaskRepositoriesPickerRouteScreen = lazyScreen<
  typeof import("./features/threads/NewTaskContextPickerScreens").NewTaskRepositoriesPickerRouteScreen
>(
  () =>
    require("./features/threads/NewTaskContextPickerScreens").NewTaskRepositoriesPickerRouteScreen,
);
const ExistingThreadSettingsRouteScreen = lazyScreen<
  typeof import("./features/threads/ThreadSettingsSheet").ExistingThreadSettingsRouteScreen
>(() => require("./features/threads/ThreadSettingsSheet").ExistingThreadSettingsRouteScreen);
const NewTaskThreadSettingsRouteScreen = lazyScreen<
  typeof import("./features/threads/ThreadSettingsSheet").NewTaskThreadSettingsRouteScreen
>(() => require("./features/threads/ThreadSettingsSheet").NewTaskThreadSettingsRouteScreen);
const NewTaskRouteScreen = lazyScreen<
  typeof import("./features/threads/NewTaskRouteScreen").NewTaskRouteScreen
>(() => require("./features/threads/NewTaskRouteScreen").NewTaskRouteScreen);
const SettingsNavigationRouteScreen = lazyScreen<
  typeof import("./features/settings/SettingsNavigationRouteScreen").SettingsNavigationRouteScreen
>(() => require("./features/settings/SettingsNavigationRouteScreen").SettingsNavigationRouteScreen);
const SettingsThreadRowsRouteScreen = lazyScreen<
  typeof import("./features/settings/SettingsThreadRowsRouteScreen").SettingsThreadRowsRouteScreen
>(() => require("./features/settings/SettingsThreadRowsRouteScreen").SettingsThreadRowsRouteScreen);
const SettingsAppearanceRouteScreen = lazyScreen<
  typeof import("./features/settings/SettingsAppearanceRouteScreen").SettingsAppearanceRouteScreen
>(() => require("./features/settings/SettingsAppearanceRouteScreen").SettingsAppearanceRouteScreen);
const SettingsProviderAccountsRouteScreen = lazyScreen<
  typeof import("./features/settings/SettingsProviderAccountsRouteScreen").SettingsProviderAccountsRouteScreen
>(
  () =>
    require("./features/settings/SettingsProviderAccountsRouteScreen")
      .SettingsProviderAccountsRouteScreen,
);
const SettingsEnvironmentDetailRouteScreen = lazyScreen<
  typeof import("./features/settings/SettingsEnvironmentDetailRouteScreen").SettingsEnvironmentDetailRouteScreen
>(
  () =>
    require("./features/settings/SettingsEnvironmentDetailRouteScreen")
      .SettingsEnvironmentDetailRouteScreen,
);
const SettingsIssueTrackerRouteScreen = lazyScreen<
  typeof import("./features/settings/SettingsSourceControlDetailRouteScreens").SettingsIssueTrackerRouteScreen
>(
  () =>
    require("./features/settings/SettingsSourceControlDetailRouteScreens")
      .SettingsIssueTrackerRouteScreen,
);
const SettingsSourceControlProviderRouteScreen = lazyScreen<
  typeof import("./features/settings/SettingsSourceControlDetailRouteScreens").SettingsSourceControlProviderRouteScreen
>(
  () =>
    require("./features/settings/SettingsSourceControlDetailRouteScreens")
      .SettingsSourceControlProviderRouteScreen,
);
const SettingsEnvironmentsRouteScreen = lazyScreen<
  typeof import("./features/settings/SettingsEnvironmentsRouteScreen").SettingsEnvironmentsRouteScreen
>(
  () =>
    require("./features/settings/SettingsEnvironmentsRouteScreen").SettingsEnvironmentsRouteScreen,
);
const SettingsFollowUpRouteScreen = lazyScreen<
  typeof import("./features/settings/SettingsFollowUpRouteScreen").SettingsFollowUpRouteScreen
>(() => require("./features/settings/SettingsFollowUpRouteScreen").SettingsFollowUpRouteScreen);
const SettingsLanguageRouteScreen = lazyScreen<
  typeof import("./features/settings/SettingsLanguageRouteScreen").SettingsLanguageRouteScreen
>(() => require("./features/settings/SettingsLanguageRouteScreen").SettingsLanguageRouteScreen);
const SettingsEnvironmentMaintenanceRouteScreen = lazyScreen<
  typeof import("./features/settings/SettingsServerControlsRouteScreen").SettingsEnvironmentMaintenanceRouteScreen
>(
  () =>
    require("./features/settings/SettingsServerControlsRouteScreen")
      .SettingsEnvironmentMaintenanceRouteScreen,
);
const SettingsThreadsRouteScreen = lazyScreen<
  typeof import("./features/settings/SettingsServerControlsRouteScreen").SettingsThreadsRouteScreen
>(
  () => require("./features/settings/SettingsServerControlsRouteScreen").SettingsThreadsRouteScreen,
);
const SettingsWorktreesRouteScreen = lazyScreen<
  typeof import("./features/settings/SettingsServerControlsRouteScreen").SettingsWorktreesRouteScreen
>(
  () =>
    require("./features/settings/SettingsServerControlsRouteScreen").SettingsWorktreesRouteScreen,
);
const SettingsEnvironmentSourceControlRouteScreen = lazyScreen<
  typeof import("./features/settings/SettingsServerControlsRouteScreen").SettingsEnvironmentSourceControlRouteScreen
>(
  () =>
    require("./features/settings/SettingsServerControlsRouteScreen")
      .SettingsEnvironmentSourceControlRouteScreen,
);
const SettingsKeyboardRouteScreen = lazyScreen<
  typeof import("./features/settings/SettingsKeyboardRouteScreen").SettingsKeyboardRouteScreen
>(() => require("./features/settings/SettingsKeyboardRouteScreen").SettingsKeyboardRouteScreen);
const SettingsProjectGroupingRouteScreen = lazyScreen<
  typeof import("./features/settings/SettingsProjectGroupingRouteScreen").SettingsProjectGroupingRouteScreen
>(
  () =>
    require("./features/settings/SettingsProjectGroupingRouteScreen")
      .SettingsProjectGroupingRouteScreen,
);
const SettingsProjectOverviewRouteScreen = lazyScreen<
  typeof import("./features/settings/SettingsProjectOverviewRouteScreen").SettingsProjectOverviewRouteScreen
>(
  () =>
    require("./features/settings/SettingsProjectOverviewRouteScreen")
      .SettingsProjectOverviewRouteScreen,
);
const SettingsAboutRouteScreen = lazyScreen<
  typeof import("./features/settings/SettingsAboutRouteScreen").SettingsAboutRouteScreen
>(() => require("./features/settings/SettingsAboutRouteScreen").SettingsAboutRouteScreen);
const SettingsRouteScreen = lazyScreen<
  typeof import("./features/settings/SettingsRouteScreen").SettingsRouteScreen
>(() => require("./features/settings/SettingsRouteScreen").SettingsRouteScreen);
const SettingsLabsRouteScreen = lazyScreen<
  typeof import("./features/settings/ThreadSettingsSections").SettingsLabsRouteScreen
>(() => require("./features/settings/ThreadSettingsSections").SettingsLabsRouteScreen);
const PullRequestRouteScreen = lazyScreen<
  typeof import("./features/pull-requests/PullRequestRouteScreen").PullRequestRouteScreen
>(() => require("./features/pull-requests/PullRequestRouteScreen").PullRequestRouteScreen);
const PullRequestFileRouteScreen = lazyScreen<
  typeof import("./features/pull-requests/PullRequestRouteScreen").PullRequestFileRouteScreen
>(() => require("./features/pull-requests/PullRequestRouteScreen").PullRequestFileRouteScreen);
const PullRequestGuideStopScreen = lazyScreen<
  typeof import("./features/pull-requests/guide/PullRequestGuideScreen").PullRequestGuideStopScreen
>(
  () => require("./features/pull-requests/guide/PullRequestGuideScreen").PullRequestGuideStopScreen,
);
const PullRequestInlineCommentScreen = lazyScreen<
  typeof import("./features/pull-requests/PullRequestInlineCommentScreen").PullRequestInlineCommentScreen
>(
  () =>
    require("./features/pull-requests/PullRequestInlineCommentScreen")
      .PullRequestInlineCommentScreen,
);
const PullRequestDiscussionScreen = lazyScreen<
  typeof import("./features/pull-requests/PullRequestDiscussionScreen").PullRequestDiscussionScreen
>(
  () => require("./features/pull-requests/PullRequestDiscussionScreen").PullRequestDiscussionScreen,
);
const PullRequestFilesSheet = lazyScreen<
  typeof import("./features/pull-requests/PullRequestFiles").PullRequestFilesSheet
>(() => require("./features/pull-requests/PullRequestFiles").PullRequestFilesSheet);
const PullRequestReviewSheet = lazyScreen<
  typeof import("./features/pull-requests/PullRequestReviewSheet").PullRequestReviewSheet
>(() => require("./features/pull-requests/PullRequestReviewSheet").PullRequestReviewSheet);
const PullRequestReviewersScreen = lazyScreen<
  typeof import("./features/pull-requests/PullRequestReviewersScreen").PullRequestReviewersScreen
>(() => require("./features/pull-requests/PullRequestReviewersScreen").PullRequestReviewersScreen);
const PullRequestLabelsScreen = lazyScreen<
  typeof import("./features/pull-requests/PullRequestLabelsScreen").PullRequestLabelsScreen
>(() => require("./features/pull-requests/PullRequestLabelsScreen").PullRequestLabelsScreen);
const PullRequestEditScreen = lazyScreen<
  typeof import("./features/pull-requests/PullRequestEditScreen").PullRequestEditScreen
>(() => require("./features/pull-requests/PullRequestEditScreen").PullRequestEditScreen);
const PullRequestFilterSearchScreen = lazyScreen<
  typeof import("./features/pull-requests/PullRequestFilterSearchScreen").PullRequestFilterSearchScreen
>(
  () =>
    require("./features/pull-requests/PullRequestFilterSearchScreen").PullRequestFilterSearchScreen,
);
const IssueAssigneesScreen = lazyScreen<
  typeof import("./features/issues/IssueAssigneesScreen").IssueAssigneesScreen
>(() => require("./features/issues/IssueAssigneesScreen").IssueAssigneesScreen);
const IssueEditScreen = lazyScreen<
  typeof import("./features/issues/IssueEditScreen").IssueEditScreen
>(() => require("./features/issues/IssueEditScreen").IssueEditScreen);
const IssueLabelsScreen = lazyScreen<
  typeof import("./features/issues/IssueLabelsScreen").IssueLabelsScreen
>(() => require("./features/issues/IssueLabelsScreen").IssueLabelsScreen);
const IssueFilterSearchScreen = lazyScreen<
  typeof import("./features/issues/IssueFilterSearchScreen").IssueFilterSearchScreen
>(() => require("./features/issues/IssueFilterSearchScreen").IssueFilterSearchScreen);
const IssueRouteScreen = lazyScreen<
  typeof import("./features/issues/IssueRouteScreen").IssueRouteScreen
>(() => require("./features/issues/IssueRouteScreen").IssueRouteScreen);
const ArchivedThreadsRouteScreen = lazyScreen<
  typeof import("./features/archive/ArchivedThreadsRouteScreen").ArchivedThreadsRouteScreen
>(() => require("./features/archive/ArchivedThreadsRouteScreen").ArchivedThreadsRouteScreen);
const ConnectOnboardingRouteScreen = lazyScreen<
  typeof import("./features/cloud/ConnectOnboardingRouteScreen").ConnectOnboardingRouteScreen
>(() => require("./features/cloud/ConnectOnboardingRouteScreen").ConnectOnboardingRouteScreen);
const AttachmentFileScreen = lazyScreen<
  typeof import("./features/files/AttachmentFileScreen").AttachmentFileScreen
>(() => require("./features/files/AttachmentFileScreen").AttachmentFileScreen);
const ThreadFilesTreeScreen = lazyScreen<
  typeof import("./features/files/ThreadFilesRouteScreen").ThreadFilesTreeScreen
>(() => require("./features/files/ThreadFilesRouteScreen").ThreadFilesTreeScreen);
const ThreadFileScreen = lazyScreen<
  typeof import("./features/files/ThreadFilesRouteScreen").ThreadFileScreen
>(() => require("./features/files/ThreadFilesRouteScreen").ThreadFileScreen);
const ReviewCommentComposerSheet = lazyScreen<
  typeof import("./features/review/ReviewCommentComposerSheet").ReviewCommentComposerSheet
>(() => require("./features/review/ReviewCommentComposerSheet").ReviewCommentComposerSheet);
const ReviewSheet = lazyScreen<typeof import("./features/review/ReviewSheet").ReviewSheet>(
  () => require("./features/review/ReviewSheet").ReviewSheet,
);
const ThreadTerminalRouteScreen = lazyScreen<
  typeof import("./features/terminal/ThreadTerminalRouteScreen").ThreadTerminalRouteScreen
>(() => require("./features/terminal/ThreadTerminalRouteScreen").ThreadTerminalRouteScreen);
const DevicePreviewRouteScreen = lazyScreen<
  typeof import("./features/devices/DevicePreviewRouteScreen").DevicePreviewRouteScreen
>(() => require("./features/devices/DevicePreviewRouteScreen").DevicePreviewRouteScreen);
const BrowserPreviewRouteScreen = lazyScreen<
  typeof import("./features/browser/BrowserPreviewRouteScreen").BrowserPreviewRouteScreen
>(() => require("./features/browser/BrowserPreviewRouteScreen").BrowserPreviewRouteScreen);
const LocalPreviewRouteScreen = lazyScreen<
  typeof import("./features/browser/LocalPreviewRouteScreen").LocalPreviewRouteScreen
>(() => require("./features/browser/LocalPreviewRouteScreen").LocalPreviewRouteScreen);
const McpAppFullscreenScreen = lazyScreen<
  typeof import("./features/threads/McpAppFullscreenScreen").McpAppFullscreenScreen
>(() => require("./features/threads/McpAppFullscreenScreen").McpAppFullscreenScreen);
const ConnectionsRouteScreen = lazyScreen<
  typeof import("./features/connection/ConnectionsRouteScreen").ConnectionsRouteScreen
>(() => require("./features/connection/ConnectionsRouteScreen").ConnectionsRouteScreen);
const ConnectionsNewRouteScreen = lazyScreen<
  typeof import("./features/connection/ConnectionsNewRouteScreen").ConnectionsNewRouteScreen
>(() => require("./features/connection/ConnectionsNewRouteScreen").ConnectionsNewRouteScreen);
const SettingsClientStorageRouteScreen = lazyScreen<
  typeof import("./features/settings/SettingsClientStorageRouteScreen").SettingsClientStorageRouteScreen
>(
  () =>
    require("./features/settings/SettingsClientStorageRouteScreen")
      .SettingsClientStorageRouteScreen,
);
const SettingsDiagnosticsRouteScreen = lazyScreen<
  typeof import("./features/diagnostics/SettingsDiagnosticsRouteScreen").SettingsDiagnosticsRouteScreen
>(
  () =>
    require("./features/diagnostics/SettingsDiagnosticsRouteScreen").SettingsDiagnosticsRouteScreen,
);
const SettingsAuthRouteScreen = lazyScreen<
  typeof import("./features/settings/SettingsAuthRouteScreen").SettingsAuthRouteScreen
>(() => require("./features/settings/SettingsAuthRouteScreen").SettingsAuthRouteScreen);
const SettingsNotificationsRouteScreen = lazyScreen<
  typeof import("./features/settings/SettingsNotificationsRouteScreen").SettingsNotificationsRouteScreen
>(
  () =>
    require("./features/settings/SettingsNotificationsRouteScreen")
      .SettingsNotificationsRouteScreen,
);
const SettingsToolsRouteScreen = lazyScreen<
  typeof import("./features/settings/SettingsToolsRouteScreen").SettingsToolsRouteScreen
>(() => require("./features/settings/SettingsToolsRouteScreen").SettingsToolsRouteScreen);
const SettingsScheduledTasksRouteScreen = lazyScreen<
  typeof import("./features/settings/SettingsScheduledTasksRouteScreen").SettingsScheduledTasksRouteScreen
>(
  () =>
    require("./features/settings/SettingsScheduledTasksRouteScreen")
      .SettingsScheduledTasksRouteScreen,
);
const SettingsScheduledTaskNewRouteScreen = lazyScreen<
  typeof import("./features/settings/SettingsScheduledTasksRouteScreen").SettingsScheduledTaskNewRouteScreen
>(
  () =>
    require("./features/settings/SettingsScheduledTasksRouteScreen")
      .SettingsScheduledTaskNewRouteScreen,
);
const SettingsScheduledTaskEditRouteScreen = lazyScreen<
  typeof import("./features/settings/SettingsScheduledTasksRouteScreen").SettingsScheduledTaskEditRouteScreen
>(
  () =>
    require("./features/settings/SettingsScheduledTasksRouteScreen")
      .SettingsScheduledTaskEditRouteScreen,
);
const ScheduledTaskModelPickerRouteScreen = lazyScreen<
  typeof import("./features/settings/ScheduledTaskPickerScreens").ScheduledTaskModelPickerRouteScreen
>(
  () =>
    require("./features/settings/ScheduledTaskPickerScreens").ScheduledTaskModelPickerRouteScreen,
);
const ScheduledTaskBranchPickerRouteScreen = lazyScreen<
  typeof import("./features/settings/ScheduledTaskPickerScreens").ScheduledTaskBranchPickerRouteScreen
>(
  () =>
    require("./features/settings/ScheduledTaskPickerScreens").ScheduledTaskBranchPickerRouteScreen,
);
const ScheduledTaskThreadPickerRouteScreen = lazyScreen<
  typeof import("./features/settings/ScheduledTaskPickerScreens").ScheduledTaskThreadPickerRouteScreen
>(
  () =>
    require("./features/settings/ScheduledTaskPickerScreens").ScheduledTaskThreadPickerRouteScreen,
);
const SettingsLegalRouteScreen = lazyScreen<
  typeof import("./features/settings/SettingsLegalRouteScreen").SettingsLegalRouteScreen
>(() => require("./features/settings/SettingsLegalRouteScreen").SettingsLegalRouteScreen);
const SettingsVoiceRouteScreen = lazyScreen<
  typeof import("./features/settings/SettingsVoiceRouteScreen").SettingsVoiceRouteScreen
>(() => require("./features/settings/SettingsVoiceRouteScreen").SettingsVoiceRouteScreen);
const SettingsVoiceModelsRouteScreen = lazyScreen<
  typeof import("./features/settings/SettingsVoiceModelsRouteScreen").SettingsVoiceModelsRouteScreen
>(
  () =>
    require("./features/settings/SettingsVoiceModelsRouteScreen").SettingsVoiceModelsRouteScreen,
);
const SettingsOpenSourceLicensesRouteScreen = lazyScreen<
  typeof import("./features/settings/SettingsOpenSourceLicensesRouteScreen").SettingsOpenSourceLicensesRouteScreen
>(
  () =>
    require("./features/settings/SettingsOpenSourceLicensesRouteScreen")
      .SettingsOpenSourceLicensesRouteScreen,
);
const SettingsOpenSourceLicenseRouteScreen = lazyScreen<
  typeof import("./features/settings/SettingsOpenSourceLicensesRouteScreen").SettingsOpenSourceLicenseRouteScreen
>(
  () =>
    require("./features/settings/SettingsOpenSourceLicensesRouteScreen")
      .SettingsOpenSourceLicenseRouteScreen,
);
const SettingsAccessRouteScreen = lazyScreen<
  typeof import("./features/settings/access/SettingsAccessRouteScreen").SettingsAccessRouteScreen
>(() => require("./features/settings/access/SettingsAccessRouteScreen").SettingsAccessRouteScreen);
const SettingsAccessPermissionsRouteScreen = lazyScreen<
  typeof import("./features/settings/access/SettingsAccessRouteScreen").SettingsAccessPermissionsRouteScreen
>(
  () =>
    require("./features/settings/access/SettingsAccessRouteScreen")
      .SettingsAccessPermissionsRouteScreen,
);
const SettingsAccessClientRouteScreen = lazyScreen<
  typeof import("./features/settings/access/SettingsAccessClientRouteScreen").SettingsAccessClientRouteScreen
>(
  () =>
    require("./features/settings/access/SettingsAccessClientRouteScreen")
      .SettingsAccessClientRouteScreen,
);
const SettingsPairingLinkRouteScreen = lazyScreen<
  typeof import("./features/settings/access/SettingsPairingLinkRouteScreen").SettingsPairingLinkRouteScreen
>(
  () =>
    require("./features/settings/access/SettingsPairingLinkRouteScreen")
      .SettingsPairingLinkRouteScreen,
);
const SettingsProviderEnvironmentsRouteScreen = lazyScreen<
  typeof import("./features/settings/SettingsProviderEnvironmentsRouteScreen").SettingsProviderEnvironmentsRouteScreen
>(
  () =>
    require("./features/settings/SettingsProviderEnvironmentsRouteScreen")
      .SettingsProviderEnvironmentsRouteScreen,
);
const SettingsProviderRouteScreen = lazyScreen<
  typeof import("./features/settings/SettingsProviderRouteScreen").SettingsProviderRouteScreen
>(() => require("./features/settings/SettingsProviderRouteScreen").SettingsProviderRouteScreen);
const SettingsProviderModelsRouteScreen = lazyScreen<
  typeof import("./features/settings/SettingsProviderModelsRouteScreen").SettingsProviderModelsRouteScreen
>(
  () =>
    require("./features/settings/SettingsProviderModelsRouteScreen")
      .SettingsProviderModelsRouteScreen,
);
const SettingsProviderSessionsRouteScreen = lazyScreen<
  typeof import("./features/settings/SettingsProviderSessionsRouteScreen").SettingsProviderSessionsRouteScreen
>(
  () =>
    require("./features/settings/SettingsProviderSessionsRouteScreen")
      .SettingsProviderSessionsRouteScreen,
);
const SettingsTextGeneratorRouteScreen = lazyScreen<
  typeof import("./features/settings/SettingsTextGeneratorRouteScreen").SettingsTextGeneratorRouteScreen
>(
  () =>
    require("./features/settings/SettingsTextGeneratorRouteScreen")
      .SettingsTextGeneratorRouteScreen,
);
const SettingsTextGeneratorModelsRouteScreen = lazyScreen<
  typeof import("./features/settings/SettingsTextGeneratorModelsRouteScreen").SettingsTextGeneratorModelsRouteScreen
>(
  () =>
    require("./features/settings/SettingsTextGeneratorModelsRouteScreen")
      .SettingsTextGeneratorModelsRouteScreen,
);
const SettingsUsageSourceRouteScreen = lazyScreen<
  typeof import("./features/settings/SettingsUsageSourceRouteScreen").SettingsUsageSourceRouteScreen
>(
  () =>
    require("./features/settings/SettingsUsageSourceRouteScreen").SettingsUsageSourceRouteScreen,
);
const UsageLimitAccountScreen = lazyScreen<
  typeof import("./features/usage/UsageLimitsPooled").UsageLimitAccountScreen
>(() => require("./features/usage/UsageLimitsPooled").UsageLimitAccountScreen);
const UsageRouteScreen = lazyScreen<
  typeof import("./features/usage/UsageRouteScreen").UsageRouteScreen
>(() => require("./features/usage/UsageRouteScreen").UsageRouteScreen);
const WorkflowRunRouteScreen = lazyScreen<
  typeof import("./features/workflows/WorkflowRunRouteScreen").WorkflowRunRouteScreen
>(() => require("./features/workflows/WorkflowRunRouteScreen").WorkflowRunRouteScreen);
const WorkflowStepSheet = lazyScreen<
  typeof import("./features/workflows/WorkflowStepSheet").WorkflowStepSheet
>(() => require("./features/workflows/WorkflowStepSheet").WorkflowStepSheet);
import { openSettings, settingsOpenIn } from "./features/settings/settings-navigation";
import { DEFAULT_SETTINGS_PAGE } from "./features/layout/workspace/workspace-tab-navigation";
import {
  isWorkspaceOverlayRoute,
  registerPresentedRoutes,
} from "./features/layout/workspace-overlay-routes";
import { ShowcaseReadyMarker } from "./features/showcase/ShowcaseCaptureCoordinator";
import { immersiveRoute, modalRoute, pageRoute, sheetRoute } from "./features/layout/route-options";
import { deriveLayout } from "./lib/layout";
import { useNativeLayoutMetrics } from "./native/native-layout-metrics";
import { isPresentedRoute } from "./native/workspace-stack-projection";
import { workspaceDetailRouter } from "./features/layout/workspace/workspace-detail-selection";

const settingsPage = () => pageRoute({ itemStyle: "standard" });

const { title: _compactBrandTitle, ...compactBrandHeaderOptions } = getCompactBrandHeaderOptions();

// Resolved in the rendered Navigator's screenOptions so each header title follows the UI language;
// route options stay plain objects because registerPresentedRoutes reads them at load.
const ROUTE_TITLES: Readonly<Record<string, string | Msg>> = {
  Settings: msg("Settings"),
  SettingsEnvironments: msg("Environments"),
  SettingsEnvironmentDetail: msg("Environment"),
  SettingsAccess: msg("Sharing & access"),
  SettingsAccessClient: msg("Client"),
  SettingsAccessPermissions: msg("Your permissions"),
  SettingsPairingLink: msg("New pairing link"),
  SettingsEnvironmentNewThreads: msg("Threads"),
  SettingsEnvironmentSourceControl: msg("Source control & issues"),
  SettingsSourceControlProvider: msg({
    context: "settings page of one source control provider",
  })`Provider`,
  SettingsIssueTracker: msg("Issue tracker"),
  SettingsEnvironmentAgentBehavior: msg("Threads"),
  SettingsWorktrees: msg("Worktrees"),
  SettingsLabs: msg("Labs"),
  SettingsProviderAccounts: msg("Providers"),
  SettingsProviderEnvironments: msg("Account"),
  SettingsUsageSource: msg("Usage source"),
  SettingsTextGenerator: msg("Text generator"),
  SettingsProviderModels: msg("Models"),
  SettingsProviderSessions: msg("Native sessions"),
  SettingsProvider: msg({ context: "settings page of one coding agent provider" })`Provider`,
  SettingsEnvironmentMaintenance: msg("Maintenance"),
  SettingsNotifications: msg("Notifications"),
  SettingsThreads: msg("Threads"),
  SettingsAbout: msg("About"),
  SettingsEnvironmentNew: msg("Add Environment"),
  SettingsArchive: msg({ context: "noun, settings page of archived threads" })`Archive`,
  SettingsNavigation: msg("Navigation tabs"),
  SettingsThreadRows: msg("Thread rows"),
  SettingsAppearance: msg("Appearance"),
  SettingsProjectGrouping: msg("General"),
  SettingsOrganization: msg("General"),
  SettingsLanguage: msg("Language"),
  SettingsProjectOverview: msg("Projects"),
  SettingsKeyboard: msg("Keyboard"),
  SettingsVoice: msg("Voice"),
  SettingsFollowUp: msg({ context: "noun, settings page title" })`Chat`,
  SettingsScheduledTasks: msg("Scheduled tasks"),
  SettingsTools: msg("Tools"),
  SettingsScheduledTaskNew: msg("New scheduled task"),
  SettingsScheduledTaskEdit: msg("Edit scheduled task"),
  SettingsScheduledTaskBranch: msg("Base branch"),
  SettingsScheduledTaskThread: msg("Destination"),
  SettingsClientStorage: msg("Client Storage"),
  SettingsDiagnostics: msg("Diagnostics"),
  SettingsUsageAccount: msg("Account"),
  SettingsOpenSourceLicenses: msg("Open source licenses"),
  SettingsOpenSourceLicense: msg("License notice"),
  SettingsUsage: msg("Usage"),
  ComponentCatalog: msg("UI components"),
  NewTaskProject: msg("Choose project"),
  NewTaskEnvironment: msg("Environment"),
  NewTaskBranch: msg("Branch"),
  NewTaskRepositories: msg("Repositories"),
  AddProject: msg("Add project"),
  ThreadFiles: msg("Files"),
  WorkflowRun: msg({ context: "noun, page title for one workflow run" })`Run`,
  SettingsLegal: msg("Legal"),
  ConnectOnboarding: msg`Set up ${{ product: "Cheche Connect" }}`,
  Connections: msg("Environments"),
  ConnectionsNew: msg("Add Environment"),
};

// Thread settings keep the Duo's vertical bar so cancel, search, filter and confirm sit in the
// rail. The picker stack spans the sheet so its header reaches the rail, and insets its content.
const THREAD_SETTINGS_ROUTE = sheetRoute({
  detent: "full",
  header: "none",
  android: "card",
  spansRail: true,
});

// Search sheets push on Android like the branch picker; a formSheet there leaves the list's
// header peeking above it once the keyboard opens.
const SEARCH_SHEET_ROUTE = sheetRoute({ detent: 0.75, android: "card", itemStyle: "editor" });

const SETTINGS_SCREENS = {
  Settings: createNativeStackScreen({
    screen: SettingsRouteScreen,
    linking: "settings",
    options: {
      ...pageRoute({ itemStyle: "standard", root: true }),
      ...(Platform.OS === "android" ? { animation: "none" as const } : {}),
    },
  }),
  SettingsEnvironments: createNativeStackScreen({
    screen: SettingsEnvironmentsRouteScreen,
    linking: "settings/environments",
    options: settingsPage(),
  }),
  SettingsEnvironmentDetail: createNativeStackScreen({
    screen: SettingsEnvironmentDetailRouteScreen,
    linking: "settings/environments/:environmentId",
    options: settingsPage(),
  }),
  SettingsAccess: createNativeStackScreen({
    screen: SettingsAccessRouteScreen,
    linking: "settings/access",
    options: settingsPage(),
  }),
  SettingsAccessClient: createNativeStackScreen({
    screen: SettingsAccessClientRouteScreen,
    options: settingsPage(),
  }),
  SettingsAccessPermissions: createNativeStackScreen({
    screen: SettingsAccessPermissionsRouteScreen,
    options: settingsPage(),
  }),
  SettingsPairingLink: createNativeStackScreen({
    screen: SettingsPairingLinkRouteScreen,
    options: settingsPage(),
  }),
  // Old links to New threads and Agent behavior open Threads, which absorbed them.
  SettingsEnvironmentNewThreads: createNativeStackScreen({
    screen: SettingsThreadsRouteScreen,
    linking: "settings/new-threads",
    options: settingsPage(),
  }),
  SettingsEnvironmentSourceControl: createNativeStackScreen({
    screen: SettingsEnvironmentSourceControlRouteScreen,
    linking: "settings/source-control",
    options: settingsPage(),
  }),
  SettingsSourceControlProvider: createNativeStackScreen({
    screen: SettingsSourceControlProviderRouteScreen,
    options: settingsPage(),
  }),
  SettingsIssueTracker: createNativeStackScreen({
    screen: SettingsIssueTrackerRouteScreen,
    options: settingsPage(),
  }),
  SettingsEnvironmentAgentBehavior: createNativeStackScreen({
    screen: SettingsThreadsRouteScreen,
    linking: "settings/agent-behavior",
    options: settingsPage(),
  }),
  SettingsWorktrees: createNativeStackScreen({
    screen: SettingsWorktreesRouteScreen,
    linking: "settings/worktrees",
    options: settingsPage(),
  }),
  SettingsLabs: createNativeStackScreen({
    screen: SettingsLabsRouteScreen,
    linking: "settings/labs",
    options: settingsPage(),
  }),
  SettingsProviderAccounts: createNativeStackScreen({
    screen: SettingsProviderAccountsRouteScreen,
    linking: "settings/provider-accounts",
    options: settingsPage(),
  }),
  SettingsProviderEnvironments: createNativeStackScreen({
    screen: SettingsProviderEnvironmentsRouteScreen,
    options: settingsPage(),
  }),
  SettingsTextGenerator: createNativeStackScreen({
    screen: SettingsTextGeneratorRouteScreen,
    options: settingsPage(),
  }),
  SettingsUsageSource: createNativeStackScreen({
    screen: SettingsUsageSourceRouteScreen,
    options: settingsPage(),
  }),
  SettingsProviderSessions: createNativeStackScreen({
    screen: SettingsProviderSessionsRouteScreen,
    options: settingsPage(),
  }),
  SettingsProvider: createNativeStackScreen({
    screen: SettingsProviderRouteScreen,
    options: settingsPage(),
  }),
  SettingsProviderModels: createNativeStackScreen({
    screen: SettingsProviderModelsRouteScreen,
    options: settingsPage(),
  }),
  SettingsEnvironmentMaintenance: createNativeStackScreen({
    screen: SettingsEnvironmentMaintenanceRouteScreen,
    linking: "settings/maintenance",
    options: settingsPage(),
  }),
  SettingsNotifications: createNativeStackScreen({
    screen: SettingsNotificationsRouteScreen,
    linking: "settings/notifications",
    options: settingsPage(),
  }),
  SettingsThreads: createNativeStackScreen({
    screen: SettingsThreadsRouteScreen,
    linking: "settings/thread-preferences",
    options: settingsPage(),
  }),
  SettingsAbout: createNativeStackScreen({
    screen: SettingsAboutRouteScreen,
    linking: "settings/about",
    options: settingsPage(),
  }),
  SettingsEnvironmentNew: createNativeStackScreen({
    screen: ConnectionsNewRouteScreen,
    linking: "settings/environment-new",
    options: settingsPage(),
  }),
  SettingsArchive: createNativeStackScreen({
    screen: ArchivedThreadsRouteScreen,
    linking: "settings/archive",
    options: settingsPage(),
  }),
  SettingsNavigation: createNativeStackScreen({
    screen: SettingsNavigationRouteScreen,
    linking: "settings/navigation-tabs",
    options: settingsPage(),
  }),
  SettingsThreadRows: createNativeStackScreen({
    screen: SettingsThreadRowsRouteScreen,
    linking: "settings/thread-rows",
    options: settingsPage(),
  }),
  SettingsAppearance: createNativeStackScreen({
    screen: SettingsAppearanceRouteScreen,
    linking: "settings/appearance",
    options: settingsPage(),
  }),
  SettingsProjectGrouping: createNativeStackScreen({
    screen: SettingsProjectGroupingRouteScreen,
    linking: "settings/project-grouping",
    options: settingsPage(),
  }),
  SettingsOrganization: createNativeStackScreen({
    screen: SettingsProjectGroupingRouteScreen,
    linking: "settings/organization",
    options: settingsPage(),
  }),
  SettingsLanguage: createNativeStackScreen({
    screen: SettingsLanguageRouteScreen,
    linking: "settings/language",
    options: settingsPage(),
  }),
  SettingsProjectOverview: createNativeStackScreen({
    screen: SettingsProjectOverviewRouteScreen,
    linking: "settings/project",
    options: settingsPage(),
  }),
  SettingsKeyboard: createNativeStackScreen({
    screen: SettingsKeyboardRouteScreen,
    linking: "settings/keyboard",
    options: settingsPage(),
  }),
  SettingsVoice: createNativeStackScreen({
    screen: SettingsVoiceRouteScreen,
    linking: { path: "settings/voice", alias: ["settings/microphone"] },
    options: settingsPage(),
  }),
  SettingsTextGeneratorModels: createNativeStackScreen({
    screen: SettingsTextGeneratorModelsRouteScreen,
    options: SEARCH_SHEET_ROUTE,
  }),
  SettingsVoiceModels: createNativeStackScreen({
    screen: SettingsVoiceModelsRouteScreen,
    options: SEARCH_SHEET_ROUTE,
  }),
  SettingsFollowUp: createNativeStackScreen({
    screen: SettingsFollowUpRouteScreen,
    linking: "settings/follow-ups",
    options: settingsPage(),
  }),
  SettingsTools: createNativeStackScreen({
    screen: SettingsToolsRouteScreen,
    linking: "settings/tools",
    options: settingsPage(),
  }),
  SettingsScheduledTasks: createNativeStackScreen({
    screen: SettingsScheduledTasksRouteScreen,
    linking: "settings/scheduled-tasks",
    options: {
      ...settingsPage(),
      headerTitleStyle: { fontSize: 16, fontWeight: "800" },
    },
  }),
  SettingsScheduledTaskNew: createNativeStackScreen({
    screen: SettingsScheduledTaskNewRouteScreen,
    linking: "settings/scheduled-tasks/new",
    options: settingsPage(),
  }),
  SettingsScheduledTaskEdit: createNativeStackScreen({
    screen: SettingsScheduledTaskEditRouteScreen,
    options: settingsPage(),
  }),
  SettingsScheduledTaskBranch: createNativeStackScreen({
    screen: ScheduledTaskBranchPickerRouteScreen,
    options: settingsPage(),
  }),
  SettingsScheduledTaskThread: createNativeStackScreen({
    screen: ScheduledTaskThreadPickerRouteScreen,
    options: settingsPage(),
  }),
  SettingsScheduledTaskModel: createNativeStackScreen({
    screen: ScheduledTaskModelPickerRouteScreen,
    options: THREAD_SETTINGS_ROUTE,
  }),
  SettingsClientStorage: createNativeStackScreen({
    screen: SettingsClientStorageRouteScreen,
    linking: "settings/client-storage",
    options: settingsPage(),
  }),
  SettingsDiagnostics: createNativeStackScreen({
    screen: SettingsDiagnosticsRouteScreen,
    linking: "settings/diagnostics",
    options: settingsPage(),
  }),
  // These params snapshot the tap time, local filters, and freshly aggregated pools.
  // A linking path would round-trip them as URL query strings and preserve stale values.
  SettingsUsageAccount: createNativeStackScreen({
    screen: UsageLimitAccountScreen,
    options: settingsPage(),
  }),
  SettingsOpenSourceLicenses: createNativeStackScreen({
    screen: SettingsOpenSourceLicensesRouteScreen,
    linking: "settings/open-source-licenses",
    options: settingsPage(),
  }),
  SettingsOpenSourceLicense: createNativeStackScreen({
    screen: SettingsOpenSourceLicenseRouteScreen,
    linking: "settings/open-source-licenses/:entryKey",
    options: settingsPage(),
  }),
  SettingsUsage: createNativeStackScreen({
    screen: UsageRouteScreen,
    linking: "settings/usage",
    options: settingsPage(),
  }),
  SettingsAuth: createNativeStackScreen({
    screen: SettingsAuthRouteScreen,
    linking: "settings/auth",
    options: { headerShown: false, presentation: "modal" },
  }),
  SettingsWaitlist: createNativeStackScreen({
    screen: SettingsAuthRouteScreen,
    linking: "settings/waitlist",
    options: { headerShown: false, presentation: "modal" },
  }),
};

// iOS 26 header morphing requires one UINavigationBar; nested stacks make the whole screen slide.
const THREAD_LINKING_PREFIX = "threads/:environmentId/:threadId";

export function workspaceLocationFromState(state: NavigationState) {
  const routes = state.routes.filter((route) => !isWorkspaceOverlayRoute(route.name));
  const effectiveState =
    routes.length > 0 && routes.length !== state.routes.length
      ? ({ ...state, routes, index: routes.length - 1 } as NavigationState)
      : state;
  const path = getPathFromState(effectiveState, navigationPathConfig);
  const route = effectiveState.routes[effectiveState.index];
  return {
    pathname: path.startsWith("/") ? path : `/${path}`,
    routeKey: route?.key,
    routeName: route?.name,
  };
}

export function rootPathnameFromState(state: NavigationState): string {
  const path = getPathFromState(state, navigationPathConfig);
  return path.startsWith("/") ? path : `/${path}`;
}

function RootStackLayout(props: {
  readonly children: React.ReactNode;
  readonly state: NavigationState;
}) {
  const pathname = rootPathnameFromState(props.state);
  const workspaceLocation = workspaceLocationFromState(props.state);
  const settingsOpen = settingsOpenIn(
    props.state.routes
      .slice(0, props.state.index + 1)
      .filter((route) => !isWorkspaceOverlayRoute(route.name)),
  );
  // The flow follows the draft route even while a pushed Thread covers it, so
  // its state lives exactly as long as the route.
  const draftRoute = props.state.routes.findLast(isDraftThreadRoute);
  const draftRouteOnTop =
    draftRoute !== undefined &&
    props.state.routes.findLast((route) => route.name === "Thread") === draftRoute;
  const draftParams = (
    draftRoute?.params as { draft?: { draftId?: string | string[] } } | undefined
  )?.draft;
  const routeDraftId = Array.isArray(draftParams?.draftId)
    ? draftParams.draftId[0]
    : draftParams?.draftId;

  return (
    <NewTaskFlowProvider
      active={draftRouteOnTop}
      flowKey={draftRoute === undefined ? undefined : newTaskFlowKey(draftRoute)}
      routeDraftId={routeDraftId}
    >
      <HardwareKeyboardCommandProvider pathname={pathname}>
        <ShowcaseReadyMarker />
        <SettingsEnvironmentFilterProvider open={settingsOpen}>
          <WorkspaceConnectionStatusProvider>
            <AndroidWorkspaceTabsProvider state={props.state}>
              <AdaptiveWorkspaceLayout
                pathname={workspaceLocation.pathname}
                workspaceRouteKey={workspaceLocation.routeKey}
                workspaceRouteName={workspaceLocation.routeName}
              >
                {props.children}
                <HardwareKeyboardCommandOverlay />
              </AdaptiveWorkspaceLayout>
            </AndroidWorkspaceTabsProvider>
          </WorkspaceConnectionStatusProvider>
        </SettingsEnvironmentFilterProvider>
      </HardwareKeyboardCommandProvider>
    </NewTaskFlowProvider>
  );
}

function NotFoundScreen() {
  const navigation = useNavigation();
  const screenBgStyle = StyleSheet.flatten(useResolveClassNames("bg-screen"));
  const primaryBgStyle = StyleSheet.flatten(useResolveClassNames("bg-primary"));
  const returnHomeButtonStyle = StyleSheet.flatten([
    {
      borderRadius: 999,
      paddingHorizontal: 20,
      paddingVertical: 14,
    },
    primaryBgStyle,
  ]);

  return (
    <ScrollView
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={{
        flexGrow: 1,
        alignItems: "center",
        justifyContent: "center",
        gap: 16,
        paddingHorizontal: 24,
        paddingVertical: 32,
      }}
      style={[{ flex: 1 }, screenBgStyle]}
    >
      <Text className="text-3xl font-che-bold text-foreground" selectable>
        <T>Route not found</T>
      </Text>
      <Pressable
        style={returnHomeButtonStyle}
        onPress={() => navigation.dispatch(StackActions.replace("Home"))}
      >
        <Text className="text-base font-che-bold text-primary-foreground">
          <T>Return home</T>
        </Text>
      </Pressable>
    </ScrollView>
  );
}

const RootStackConfig = createWorkspaceStackNavigator({
  initialRouteName: "Home",
  UNSTABLE_router: workspaceDetailRouter,
  // React Navigation calls layouts inline; compiled components would share the navigator's memo cache.
  layout: (props) => <RootStackLayout {...props} />,
  screenOptions: { headerShown: false },
  screens: {
    ...(__DEV__
      ? {
          ComponentCatalog: createNativeStackScreen({
            screen: lazyScreen<
              typeof import("./features/development/ComponentCatalogScreen").ComponentCatalogScreen
            >(
              () => require("./features/development/ComponentCatalogScreen").ComponentCatalogScreen,
            ),
            linking: "dev/components",
          }),
        }
      : {}),
    Home: createNativeStackScreen({
      screen: WorkspaceRootScreen,
      linking: "",
      listeners: ({ navigation }) => ({
        transitionStart: ({ data }) => recordHomeTransitionStart(data.closing),
        transitionEnd: ({ data }) => recordHomeTransitionEnd(data.closing, navigation.isFocused()),
        focus: recordHomeFocus,
      }),
      options: {
        ...pageRoute({ duoMinimize: "never", root: true }),
        contentStyle: { backgroundColor: "transparent" },
        ...compactBrandHeaderOptions,
      },
    }),
    PullRequest: createNativeStackScreen({
      screen: PullRequestRouteScreen,
      linking: {
        path: "pull-requests/:environmentId/:projectId/:repository/:number",
        parse: { number: Number },
      },
      options: pageRoute({ duoMinimize: "never" }),
    }),
    PullRequestGuideStop: createNativeStackScreen({
      screen: PullRequestGuideStopScreen,
      options: pageRoute(),
    }),
    PullRequestFile: createNativeStackScreen({
      screen: PullRequestFileRouteScreen,
      options: pageRoute(),
    }),
    PullRequestFiles: createNativeStackScreen({
      screen: PullRequestFilesSheet,
      options: sheetRoute({ detent: 0.6 }),
    }),
    PullRequestReviewers: createNativeStackScreen({
      screen: PullRequestReviewersScreen,
      options: sheetRoute({ detent: 0.75, itemStyle: "editor", duoMinimize: "never" }),
    }),
    PullRequestLabels: createNativeStackScreen({
      screen: PullRequestLabelsScreen,
      options: SEARCH_SHEET_ROUTE,
    }),
    PullRequestFilterSearch: createNativeStackScreen({
      screen: PullRequestFilterSearchScreen,
      options: SEARCH_SHEET_ROUTE,
    }),
    PullRequestDiscussion: createNativeStackScreen({
      screen: PullRequestDiscussionScreen,
      options: pageRoute(),
    }),
    PullRequestInlineComment: createNativeStackScreen({
      screen: PullRequestInlineCommentScreen,
      options: sheetRoute({ detent: 0.75, android: "fullScreen" }),
    }),
    PullRequestReview: createNativeStackScreen({
      screen: PullRequestReviewSheet,
      options: sheetRoute({ detent: 0.75, androidFit: true }),
    }),
    PullRequestEdit: createNativeStackScreen({
      screen: PullRequestEditScreen,
      options: sheetRoute({ detent: 0.75, androidFit: true }),
    }),
    Issue: createNativeStackScreen({
      screen: IssueRouteScreen,
      linking: "issues/:environmentId/:projectId/:tracker/:scope/:issueKey",
      options: pageRoute({ duoMinimize: "never" }),
    }),
    IssueEdit: createNativeStackScreen({
      screen: IssueEditScreen,
      options: sheetRoute({ detent: 0.75, androidFit: true }),
    }),
    IssueLabels: createNativeStackScreen({
      screen: IssueLabelsScreen,
      options: SEARCH_SHEET_ROUTE,
    }),
    IssueAssignees: createNativeStackScreen({
      screen: IssueAssigneesScreen,
      options: SEARCH_SHEET_ROUTE,
    }),
    IssueFilterSearch: createNativeStackScreen({
      screen: IssueFilterSearchScreen,
      options: SEARCH_SHEET_ROUTE,
    }),
    Thread: createNativeStackScreen({
      screen: ThreadRouteScreen,
      linking: { path: "threads/:environmentId?/:threadId?", alias: ["new/draft"] },
      options: pageRoute({ duoMinimize: "onScrollUp" }),
    }),
    NewTaskProject: createNativeStackScreen({
      screen: NewTaskRouteScreen,
      linking: { path: "new", alias: ["new/project"] },
      options: pageRoute(),
    }),
    NewTaskEnvironment: createNativeStackScreen({
      linking: "new/draft/environment",
      screen: NewTaskEnvironmentPickerRouteScreen,
      options: pageRoute(),
    }),
    NewTaskBranch: createNativeStackScreen({
      linking: "new/draft/branch",
      screen: NewTaskBranchPickerRouteScreen,
      options: pageRoute(),
    }),
    NewTaskRepositories: createNativeStackScreen({
      linking: "new/draft/repositories",
      screen: NewTaskRepositoriesPickerRouteScreen,
      options: pageRoute(),
    }),
    AddProject: createNativeStackScreen({
      linking: "new/add-project",
      screen: AddProjectSourceRoute,

      options: pageRoute(),
    }),
    AddProjectRepository: createNativeStackScreen({
      linking: "new/add-project/repository",
      screen: AddProjectRepositoryRoute,
      options: pageRoute(),
    }),
    AddProjectDestination: createNativeStackScreen({
      linking: "new/add-project/destination",
      screen: AddProjectDestinationRoute,
      options: pageRoute(),
    }),
    AddProjectLocal: createNativeStackScreen({
      linking: "new/add-project/local",
      screen: AddProjectLocalRoute,
      options: pageRoute(),
    }),
    AddProjectNew: createNativeStackScreen({
      linking: "new/add-project/new",
      screen: AddProjectNewRoute,
      options: pageRoute(),
    }),
    NewTaskFiles: createNativeStackScreen({
      linking: "new/draft/files",
      screen: ThreadFilesTreeScreen,
      options: pageRoute({ header: "solid" }),
    }),
    NewTaskFile: createNativeStackScreen({
      linking: `new/draft/files/${FILE_PATH_LINK_PARAM}`,
      screen: ThreadFileScreen,
      options: pageRoute({ header: "solid" }),
    }),
    NewTaskAttachment: createNativeStackScreen({
      screen: AttachmentFileScreen,
      linking: "new/draft/attachments/:attachmentId",
      options: pageRoute({ header: "solid" }),
    }),
    NewTaskThreadSettings: createNativeStackScreen({
      screen: NewTaskThreadSettingsRouteScreen,
      linking: "new/draft/settings",
      options: THREAD_SETTINGS_ROUTE,
    }),
    ThreadTerminal: createNativeStackScreen({
      screen: ThreadTerminalRouteScreen,
      linking: `${THREAD_LINKING_PREFIX}/terminal`,
      options: pageRoute({ header: "solid" }),
    }),
    ThreadInspectorFullscreen: createNativeStackScreen({
      screen: FullscreenThreadRouteScreen,
      options: modalRoute({ header: "glass", itemStyle: "editor", duoMinimize: "onScrollUp" }),
    }),
    ThreadDevicePreview: createNativeStackScreen({
      screen: DevicePreviewRouteScreen,
      linking: `${THREAD_LINKING_PREFIX}/devices`,
      options: immersiveRoute({ hideSystemBars: true }),
    }),
    ThreadBrowserPreview: createNativeStackScreen({
      screen: BrowserPreviewRouteScreen,
      linking: `${THREAD_LINKING_PREFIX}/browser`,
      options: immersiveRoute({ fullWidth: true }),
    }),
    ThreadLocalPreview: createNativeStackScreen({
      screen: LocalPreviewRouteScreen,
      linking: "environments/:environmentId/local-preview",
      options: immersiveRoute({ fullWidth: true }),
    }),
    ThreadReview: createNativeStackScreen({
      screen: ReviewSheet,
      linking: `${THREAD_LINKING_PREFIX}/review`,
      options: pageRoute(),
    }),
    ThreadReviewComment: createNativeStackScreen({
      screen: ReviewCommentComposerSheet,
      linking: `${THREAD_LINKING_PREFIX}/review-comment`,
      options: sheetRoute({ detent: 0.55, android: "fullScreen" }),
    }),
    ThreadFiles: createNativeStackScreen({
      screen: ThreadFilesTreeScreen,
      linking: `${THREAD_LINKING_PREFIX}/files`,
      options: pageRoute(),
    }),
    ThreadFile: createNativeStackScreen({
      screen: ThreadFileScreen,
      linking: `${THREAD_LINKING_PREFIX}/files/${FILE_PATH_LINK_PARAM}`,
      options: pageRoute(),
    }),
    ThreadMcpApp: createNativeStackScreen({
      screen: McpAppFullscreenScreen,
      linking: `${THREAD_LINKING_PREFIX}/apps/:itemId`,
      options: { ...modalRoute({ header: "solid" }), gestureEnabled: false },
    }),
    ThreadAttachment: createNativeStackScreen({
      screen: AttachmentFileScreen,
      linking: `${THREAD_LINKING_PREFIX}/attachments/:attachmentId`,
      options: pageRoute({ header: "solid" }),
    }),
    ThreadSettingsSheet: createNativeStackScreen({
      screen: ExistingThreadSettingsRouteScreen,
      options: THREAD_SETTINGS_ROUTE,
    }),
    ThreadUsageAccounts: createNativeStackScreen({
      screen: UsageAccountSheet,
      options: sheetRoute({ detent: 0.5, androidMaxDetent: 0.9 }),
    }),
    ThreadQueue: createNativeStackScreen({
      screen: ThreadQueueSheet,
      options: sheetRoute({ detent: 0.65, androidMaxDetent: 0.95 }),
    }),
    WorkflowRun: createNativeStackScreen({
      screen: WorkflowRunRouteScreen,
      linking: { path: "workflows/:environmentId/:runId" },
      options: pageRoute(),
    }),
    WorkflowStep: createNativeStackScreen({
      screen: WorkflowStepSheet,
      options: sheetRoute({ detent: 0.6, androidMaxDetent: 0.95 }),
    }),
    ThreadBackgroundWork: createNativeStackScreen({
      screen: ThreadBackgroundWorkSheet,
      options: sheetRoute({ detent: 0.5, androidMaxDetent: 0.9 }),
    }),
    ThreadGroupEdit: createNativeStackScreen({
      screen: ThreadGroupEditSheet,
      options: sheetRoute({ detent: 0.78, androidMaxDetent: 0.95 }),
    }),
    ThreadAgents: createNativeStackScreen({
      screen: ThreadAgentsSheet,
      options: sheetRoute({ detent: 0.5, androidMaxDetent: 0.9 }),
    }),
    LinkedThread: createNativeStackScreen({
      screen: LinkedThreadSheet,
      options: sheetRoute({ detent: 0.9, android: "fullScreen" }),
    }),
    // Maximized from the inspector, like ThreadInspectorFullscreen.
    LinkedThreadFullscreen: createNativeStackScreen({
      screen: LinkedThreadSheet,
      options: modalRoute({ header: "glass", itemStyle: "editor", duoMinimize: "onScrollUp" }),
    }),
    ThreadGuestShare: createNativeStackScreen({
      screen: ThreadGuestShareSheet,
      options: sheetRoute({ detent: 0.5 }),
    }),
    ThreadWorkspaceFolder: createNativeStackScreen({
      screen: ThreadWorkspaceFolderRoute,
      options: pageRoute(),
    }),
    ThreadWorkspace: createNativeStackScreen({
      screen: ThreadWorkspaceSheet,
      options: sheetRoute({ detent: 0.62, androidMaxDetent: 0.9 }),
    }),
    ThreadHandoff: createNativeStackScreen({
      screen: ThreadHandoffSheet,
      options: sheetRoute({ detent: 0.5, androidMaxDetent: 0.9 }),
    }),
    GitOverview: createNativeStackScreen({
      screen: GitOverviewSheet,
      linking: `${THREAD_LINKING_PREFIX}/git`,
      options: sheetRoute({ detent: 0.55 }),
    }),
    ThreadPullRequests: createNativeStackScreen({
      screen: ThreadPullRequestsSheet,
      linking: `${THREAD_LINKING_PREFIX}/pull-requests`,
      options: sheetRoute({ detent: 0.55 }),
    }),
    GitCommit: createNativeStackScreen({
      screen: GitCommitSheet,
      linking: `${THREAD_LINKING_PREFIX}/git/commit`,
      options: sheetRoute({ detent: 0.8, androidFit: true }),
    }),
    GitBranches: createNativeStackScreen({
      screen: GitBranchesSheet,
      linking: `${THREAD_LINKING_PREFIX}/git/branches`,
      options: sheetRoute({ detent: 0.55, androidFit: true }),
    }),
    GitConfirm: createNativeStackScreen({
      screen: GitConfirmSheet,
      linking: `${THREAD_LINKING_PREFIX}/git-confirm`,
      options: sheetRoute({ detent: 0.55, maxDetent: 0.7, androidFit: true }),
    }),
    ...SETTINGS_SCREENS,
    SettingsLegal: createNativeStackScreen({
      screen: SettingsLegalRouteScreen,
      linking: "settings/legal",
      options: modalRoute({ header: "solid" }),
    }),
    ConnectOnboarding: createNativeStackScreen({
      screen: ConnectOnboardingRouteScreen,
      linking: "connect-onboarding",
      options: sheetRoute({
        header: "solid",
        detent: 0.6,
        androidMaxDetent: 0.95,
      }),
    }),
    Connections: createNativeStackScreen({
      screen: ConnectionsRouteScreen,
      linking: "connections",
      options: sheetRoute({ detent: 0.55, maxDetent: 0.7, android: "card" }),
    }),
    ConnectionsNew: createNativeStackScreen({
      screen: ConnectionsNewRouteScreen,
      linking: { path: "connections/new", alias: ["pair"] },
      options: sheetRoute({ detent: 0.55, maxDetent: 0.7 }),
    }),
    NotFound: createNativeStackScreen({
      screen: NotFoundScreen,
      linking: "*",
    }),
  },
});

function GuardedScreenLayout(props: {
  readonly children: ReactNode;
  readonly route: { readonly name: string; readonly params?: object | undefined };
}) {
  return (
    <RenderErrorBoundary
      resetKeys={[props.route.params]}
      renderFallback={(fallback) => (
        <ScreenRenderFallback {...fallback} routeName={props.route.name} />
      )}
    >
      {props.children}
    </RenderErrorBoundary>
  );
}

function ScreenRenderFallback(props: RenderFailureProps & { readonly routeName: string }) {
  const navigation = useNavigation();
  const gt = useGT();
  const exit = navigation.canGoBack()
    ? { label: gt`Go back`, onPress: () => navigation.goBack() }
    : props.routeName === "Home"
      ? // Home itself failed, and the Settings list renders inside it; open a Settings page.
        {
          label: gt`Open settings`,
          onPress: () => openSettings(navigation, DEFAULT_SETTINGS_PAGE),
        }
      : {
          label: gt`Return home`,
          onPress: () => navigation.dispatch(StackActions.replace("Home")),
        };

  return <RenderFailureView {...props} exit={exit} />;
}

registerPresentedRoutes(
  Object.entries(RootStackConfig.config.screens ?? {}).flatMap(([name, screen]) => {
    const options = (screen as { readonly options?: unknown }).options;
    return options && typeof options === "object" && isPresentedRoute(options) ? [name] : [];
  }),
);

export const RootStack = RootStackConfig.with(function AdaptiveRootStack({ Navigator }) {
  const { width, height } = useWindowDimensions();
  const nativeMetrics = useNativeLayoutMetrics();
  const usesSplitView = deriveLayout({ width, height, nativeMetrics }).usesSplitView;
  const resolve = useMessages();

  /* oxlint-disable react/no-unstable-nested-components -- React Navigation invokes screenLayout as a render callback. */
  return (
    <Navigator
      screenLayout={(props) => <GuardedScreenLayout {...props} />}
      screenOptions={({ route, navigation, theme }) => {
        const title =
          route.name === "Home"
            ? getCompactBrandHeaderOptions(undefined, resolve).title
            : ROUTE_TITLES[route.name] === undefined
              ? undefined
              : resolve(ROUTE_TITLES[route.name]);
        return {
          ...(title === undefined ? {} : { title }),
          // In release builds react-native-screens decides the iOS status bar style, and its
          // "auto" style can follow the phone's appearance instead of the app's theme.
          ...(Platform.OS === "ios" ? { statusBarStyle: theme.dark ? "light" : "dark" } : {}),
          ...(Platform.OS === "android"
            ? {
                animation: androidWorkspaceDestinationAnimation(
                  route,
                  navigation.getState().routes,
                  usesSplitView,
                ),
              }
            : {}),
        };
      }}
    />
  );

  /* oxlint-enable react/no-unstable-nested-components */
});

type RootStackType = typeof RootStack;

const navigationPathConfig = {
  screens: createPathConfigForStaticNavigation(RootStack) ?? {},
};

declare module "@react-navigation/native" {
  interface RootNavigator extends RootStackType {}
}
