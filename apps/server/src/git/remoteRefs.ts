import { trimAsciiWhitespace } from "@cheche/contracts";
import { sanitizeBranchFragment } from "@cheche/shared/git";

const PR_WORKTREE = /^checode[/-]pr-(\d+)[/-]/u;

export function pullRequestWorktreeBranchNames(number: number, head: string) {
  const suffix = sanitizeBranchFragment(head).trim() || "head";
  return {
    preferred: `checode/pr-${number}/${suffix}`,
    flat: `checode-pr-${number}-${suffix.replaceAll("/", "-")}`,
  };
}

/** Before checkout targets were recorded, only exact generated aliases identified the head. */
export function matchesPullRequestWorktreeHead(branch: string, head: string): boolean {
  const number = PR_WORKTREE.exec(branch)?.[1];
  if (number === undefined) return false;
  const { preferred, flat } = pullRequestWorktreeBranchNames(Number(number), head);
  return (
    branch === preferred ||
    branch === flat ||
    (branch.startsWith(flat + "-") && /^(?:[2-9]|[1-9]\d+)$/.test(branch.slice(flat.length + 1)))
  );
}

/** Both names generated for a fork pull request, including the flat collision fallback. */
export function isPullRequestWorktreeLocalBranchName(branch: string): boolean {
  return PR_WORKTREE.test(branch);
}

export const pullRequestPushKey = (branch: string) => `branch.${branch}.che-pr-push-target`;

/** A branch rename carries its Git config with it. Bind the target to the original local name. */
export const pullRequestPushTarget = (branch: string, remote: string, head: string) =>
  JSON.stringify([branch, remote, head]);

export function parseRemoteNamesInGitOrder(stdout: string): ReadonlyArray<string> {
  const remoteNames: Array<string> = [];
  for (const line of stdout.split("\n")) {
    const remoteName = trimAsciiWhitespace(line);
    if (remoteName.length > 0) {
      remoteNames.push(remoteName);
    }
  }
  return remoteNames;
}

export function parseRemoteNames(stdout: string): ReadonlyArray<string> {
  return parseRemoteNamesInGitOrder(stdout).toSorted((a, b) => b.length - a.length);
}

export function parseRemoteRefWithRemoteNames(
  ref: string,
  remoteNames: ReadonlyArray<string>,
): { remoteRef: string; remoteName: string; branchName: string } | null {
  const trimmedRef = trimAsciiWhitespace(ref);
  if (trimmedRef.length === 0) {
    return null;
  }

  for (const remoteName of remoteNames) {
    const remotePrefix = `${remoteName}/`;
    if (!trimmedRef.startsWith(remotePrefix)) {
      continue;
    }
    const branchName = trimmedRef.slice(remotePrefix.length);
    if (branchName.length === 0) {
      return null;
    }
    return {
      remoteRef: trimmedRef,
      remoteName,
      branchName,
    };
  }

  return null;
}

export function extractBranchNameFromRemoteRef(
  ref: string,
  options?: {
    remoteName?: string | null;
    remoteNames?: ReadonlyArray<string>;
  },
): string {
  const normalized = trimAsciiWhitespace(ref);
  if (normalized.length === 0) {
    return "";
  }

  if (normalized.startsWith("refs/remotes/")) {
    return extractBranchNameFromRemoteRef(normalized.slice("refs/remotes/".length), options);
  }

  const remoteNames = options?.remoteName ? [options.remoteName] : (options?.remoteNames ?? []);
  const parsedRemoteRef = parseRemoteRefWithRemoteNames(normalized, remoteNames);
  if (parsedRemoteRef) {
    return parsedRemoteRef.branchName;
  }

  const firstSlash = normalized.indexOf("/");
  if (firstSlash === -1) {
    return normalized;
  }
  return normalized.slice(firstSlash + 1);
}
