import { lazyScreen } from "../../../lib/lazyScreen";

export const PullRequestsScreen = lazyScreen<
  typeof import("../../pull-requests/PullRequestsScreen").PullRequestsScreen
>(() => require("../../pull-requests/PullRequestsScreen").PullRequestsScreen);
export const IssuesScreen = lazyScreen<typeof import("../../issues/IssuesScreen").IssuesScreen>(
  () => require("../../issues/IssuesScreen").IssuesScreen,
);
