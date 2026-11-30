import {
  Che_PROJECT_FILE_NAME,
  type EnvironmentId,
  type CheProjectFile,
  type CheProjectFileScript,
} from "@cheche/contracts";
import { parseCheProjectFile } from "@cheche/shared/cheProjectFile";

import { useProjectFileQuery } from "~/components/files/projectFilesQueryState";

const NO_SCRIPTS: ReadonlyArray<CheProjectFileScript> = [];

export interface CheProjectFileState {
  status: "loading" | "missing" | "invalid" | "valid";
  file: CheProjectFile | null;
  scripts: ReadonlyArray<CheProjectFileScript>;
  refresh: () => void;
}

export function useCheProjectFileState(
  environmentId: EnvironmentId,
  cwd: string | null,
): CheProjectFileState {
  const query = useProjectFileQuery(environmentId, cwd ?? "", Che_PROJECT_FILE_NAME, cwd !== null);
  const contents = query.data && !query.data.truncated ? query.data.contents : null;
  const isPending = query.isPending;
  const refresh = query.refresh;
  if (contents === null) {
    return {
      status: isPending ? "loading" : "missing",
      file: null,
      scripts: NO_SCRIPTS,
      refresh,
    } as const;
  }
  const file = parseCheProjectFile(contents);
  if (file === null) {
    return { status: "invalid", file: null, scripts: NO_SCRIPTS, refresh } as const;
  }
  return { status: "valid", file, scripts: file.scripts ?? NO_SCRIPTS, refresh } as const;
}
