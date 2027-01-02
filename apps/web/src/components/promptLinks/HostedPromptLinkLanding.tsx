import { useLocation } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { lazy, type ReactNode, Suspense, useState } from "react";

import { promptLinkAppPath } from "@cheche/shared/promptLinks";

import { useLocalStorage } from "~/hooks/useLocalStorage";
import { isHostedStaticApp } from "~/hostedPairing";
import { useEnvironments } from "~/state/environments";

const LazyHostedPromptLinkLandingView = lazy(() =>
  import("./HostedPromptLinkLandingView").then((module) => ({
    default: module.HostedPromptLinkLandingView,
  })),
);

const OPENER_STORAGE_KEY = "checode:prompt-link-opener";
const Opener = Schema.NullOr(Schema.Literals(["app", "browser"]));

export function useHostedPromptLinkLanding(enabled: boolean): ReactNode | null {
  const href = useLocation({ select: (location) => location.href });
  const { environments, isReady } = useEnvironments();
  const [opener, setOpener] = useLocalStorage(OPENER_STORAGE_KEY, null, Opener);
  const [continuedHref, setContinuedHref] = useState<string | null>(null);
  const appPath =
    enabled && isHostedStaticApp()
      ? promptLinkAppPath(new URL(href, window.location.origin).href, window.location.origin)
      : null;
  if (appPath === null || continuedHref === href) return null;
  const canContinue = isReady && environments.length > 0;
  if (opener === "browser") {
    if (canContinue) return null;
    if (!isReady) return <></>;
  }
  return (
    <Suspense fallback={null}>
      <LazyHostedPromptLinkLandingView
        appPath={appPath}
        canContinue={canContinue}
        openInAppRemembered={opener === "app"}
        onChoose={(choice, remember) => {
          if (remember) setOpener(choice);
          if (choice === "browser") setContinuedHref(href);
        }}
      />
    </Suspense>
  );
}
