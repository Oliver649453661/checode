import { useAtomValue } from "@effect/atom-react";
import { environmentSymbol } from "@cheche/client-runtime/machine-symbols";
import type { EnvironmentId } from "@cheche/contracts";

import { environmentPresentations } from "./presentation";

/** The machine icon of an environment, for every menu that lists environments. */
export function useEnvironmentSymbol() {
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  return (environmentId: EnvironmentId) => environmentSymbol(presentations, environmentId);
}
