import {
  Che_PROJECT_FILE_NAME,
  type EnvironmentId,
  type ProjectReadFileResult,
  type CheProjectFile,
} from "@cheche/contracts";
import { parseCheProjectFile } from "@cheche/shared/cheProjectFile";
import { executeAtomQuery } from "@cheche/client-runtime/state/runtime";
import { AsyncResult } from "effect/reactivity";

import {
  getProjectFileQueryAtom,
  resolveProjectFileQueryData,
} from "~/components/files/projectFilesQueryState";
import { appAtomRegistry } from "~/rpc/atomRegistry";

function toCheProjectFile(
  environmentId: EnvironmentId,
  workspaceRoot: string,
  result: ProjectReadFileResult | null,
): CheProjectFile | null {
  const data = resolveProjectFileQueryData(
    environmentId,
    workspaceRoot,
    Che_PROJECT_FILE_NAME,
    result,
  );
  if (data === null || data.exists === false || data.truncated) return null;
  return parseCheProjectFile(data.contents);
}

export async function readCheProjectFile(
  environmentId: EnvironmentId,
  workspaceRoot: string,
  signal?: AbortSignal,
): Promise<CheProjectFile | null> {
  const result = await executeAtomQuery(
    appAtomRegistry,
    getProjectFileQueryAtom(environmentId, workspaceRoot, Che_PROJECT_FILE_NAME),
    { reportDefect: false, reportFailure: false, signal },
  );
  return toCheProjectFile(
    environmentId,
    workspaceRoot,
    result._tag === "Success" ? result.value : null,
  );
}

/** The project's che.json from an earlier read, or `undefined` when none has loaded yet. */
export function peekCheProjectFile(
  environmentId: EnvironmentId,
  workspaceRoot: string,
): CheProjectFile | null | undefined {
  const result = appAtomRegistry.get(
    getProjectFileQueryAtom(environmentId, workspaceRoot, Che_PROJECT_FILE_NAME),
  );
  return AsyncResult.isSuccess(result)
    ? toCheProjectFile(environmentId, workspaceRoot, result.value)
    : undefined;
}
