import { preloadChunk } from "../../lib/chunkReloadGuard";
import type { RightPanelSurface } from "../../rightPanelStore";

export const loadDiffPanel = () => import("../DiffPanel");
export const loadFilePreviewPanel = () => import("../files/FilePreviewPanel");

export const loadPullRequestDetailPanel = () =>
  import("../pullRequest/PullRequestDetailPanel").then((module) => ({
    default: module.PullRequestDetailPanel,
  }));

export const loadIssueDetailPanel = () =>
  import("../issue/IssueDetailPanel").then((module) => ({
    default: module.IssueDetailPanel,
  }));

export const loadThreadPullRequestsPanel = () =>
  import("../pullRequest/ThreadPullRequestsPanel").then((module) => ({
    default: module.ThreadPullRequestsPanel,
  }));

function preloadDiffWorkerPool(): void {
  void import("../DiffWorkerPoolProvider").then((module) => module.warmDiffWorkerPool());
}

export function preloadPullRequestDetailPanel(): void {
  preloadChunk(loadPullRequestDetailPanel);
}

export function preloadIssueDetailPanel(): void {
  preloadChunk(loadIssueDetailPanel);
}

export function preloadThreadPullRequestsPanel(): void {
  preloadChunk(loadThreadPullRequestsPanel);
}

export function preloadRightPanelSurface(kind: RightPanelSurface["kind"]): void {
  switch (kind) {
    case "diff":
      preloadChunk(loadDiffPanel);
      preloadDiffWorkerPool();
      return;
    case "file":
      preloadChunk(loadFilePreviewPanel);
      preloadDiffWorkerPool();
      return;
    case "pull-request":
      preloadPullRequestDetailPanel();
      return;
    case "issue":
      preloadIssueDetailPanel();
      return;
    case "pull-requests":
      preloadThreadPullRequestsPanel();
      return;
    default:
      return;
  }
}
