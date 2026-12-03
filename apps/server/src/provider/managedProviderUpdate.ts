import type {
  ProviderDriverKind,
  ProviderInstallState,
  ServerProviderVersionAdvisory,
} from "@cheche/contracts";
import { compareSemverVersions, parseSemver } from "@cheche/shared/semver";

const MUSE_REVISION = /-R(\d+)(?:\.(\d+))?$/;

function normalizeVersionForCompare(driver: ProviderDriverKind, version: string): string {
  const trimmed = version.trim().replace(/^v/i, "");
  if (driver === "muse" && MUSE_REVISION.test(trimmed)) {
    return trimmed.replace(MUSE_REVISION, "-release.$1.$2").replace(/\.$/, ".0");
  }
  return trimmed;
}

/** True when `candidateVersion` is strictly newer than `installedVersion`. */
export function isNewerManagedVersion(
  driver: ProviderDriverKind,
  installedVersion: string | null | undefined,
  candidateVersion: string | null | undefined,
): boolean {
  if (!installedVersion || !candidateVersion) return false;
  const installed = normalizeVersionForCompare(driver, installedVersion);
  const candidate = normalizeVersionForCompare(driver, candidateVersion);
  if (!installed || !candidate || installed === candidate) return false;
  if (parseSemver(installed) === null || parseSemver(candidate) === null) {
    return false;
  }
  return compareSemverVersions(candidate, installed) > 0;
}

/** Projects an in-app managed runtime's install state into a standard provider version advisory. */
export function buildManagedVersionAdvisory(input: {
  readonly driver: ProviderDriverKind;
  readonly state: ProviderInstallState;
  readonly checkedAt: string;
}): ServerProviderVersionAdvisory | null {
  const { driver, state, checkedAt } = input;
  if (state.source !== "managed" || !state.installedVersion) {
    return null;
  }
  const currentVersion = state.installedVersion;
  const latestVersion = state.version;
  if (!latestVersion) {
    return {
      status: "unknown",
      currentVersion,
      latestVersion: null,
      updateCommand: null,
      canUpdate: false,
      checkedAt,
      message: null,
    };
  }
  const normalizedCurrent = normalizeVersionForCompare(driver, currentVersion);
  const normalizedLatest = normalizeVersionForCompare(driver, latestVersion);
  if (parseSemver(normalizedCurrent) === null || parseSemver(normalizedLatest) === null) {
    return {
      status: "unknown",
      currentVersion,
      latestVersion,
      updateCommand: null,
      canUpdate: false,
      checkedAt,
      message: null,
    };
  }
  if (isNewerManagedVersion(driver, currentVersion, latestVersion)) {
    return {
      status: "behind_latest",
      currentVersion,
      latestVersion,
      updateCommand: null,
      canUpdate: true,
      checkedAt,
      message: `Managed runtime update available: v${latestVersion}.`,
    };
  }
  return {
    status: "current",
    currentVersion,
    latestVersion,
    updateCommand: null,
    canUpdate: false,
    checkedAt,
    message: null,
  };
}
