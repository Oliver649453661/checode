import * as HostProcess from "@cheche/shared/HostProcess";
import { isAbsolutePath } from "@cheche/shared/path";
import * as Effect from "effect/Effect";

/** The CLI uses the Windows profile even when Git Bash has exported a different HOME. */
export const openCodeHome = Effect.fnUntraced(function* (env: NodeJS.ProcessEnv) {
  const windows = yield* HostProcess.isWindows;
  const home = windows
    ? env.USERPROFILE?.trim() || env.HOME?.trim()
    : env.HOME?.trim() || env.USERPROFILE?.trim();
  return home && isAbsolutePath(home) ? home : yield* HostProcess.HomeDirectory;
});
