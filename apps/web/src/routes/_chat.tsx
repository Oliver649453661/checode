import { Outlet, createFileRoute, redirect } from "@tanstack/react-router";
import { Suspense } from "react";

import { GlobalVoiceInputIndicator } from "../components/chat/GlobalVoiceInputIndicator";
import { isAppModalPage } from "../components/sidebar/mainAppLocation";
import { SidebarInset } from "../components/ui/sidebar";
import { resolveThreadRouteTarget } from "../threadRoutes";
import { retainThreadFindForRoute } from "../components/chat/threadFindStore";
import { ThreadLinkPrompt } from "../components/promptLinks/ThreadLinkPrompt";
import { useShownThreadRouteTarget } from "../hooks/useShownThreadRouteTarget";
import { preloadChunk, trackRequiredChunkLoad } from "../lib/chunkReloadGuard";
import { lazyPanel } from "../lib/lazyPanel";

const loadThreadRouteView = () =>
  import("../components/ThreadRouteView").then((module) => ({
    default: module.ThreadRouteView,
  }));
const threadPlaceholder = <SidebarInset className="h-dvh" />;
const LazyThreadRouteView = lazyPanel(loadThreadRouteView, threadPlaceholder);

function ChatRouteLayout() {
  // Render both routes here so draft promotion keeps the same ChatView mounted.
  const { shownTarget, modalOpen } = useShownThreadRouteTarget();
  return (
    <>
      {shownTarget?.kind === "server" && !modalOpen ? (
        <ThreadLinkPrompt threadRef={shownTarget.threadRef} />
      ) : null}
      {shownTarget ? (
        <Suspense fallback={threadPlaceholder}>
          <LazyThreadRouteView target={shownTarget} background={modalOpen} />
        </Suspense>
      ) : modalOpen ? (
        threadPlaceholder
      ) : (
        <Outlet />
      )}
      {modalOpen ? <Outlet /> : null}
      <GlobalVoiceInputIndicator hidden={modalOpen} />
    </>
  );
}

export const Route = createFileRoute("/_chat")({
  beforeLoad: async ({ context, location, params, preload }) => {
    if (
      context.authGateState.status !== "authenticated" &&
      context.authGateState.status !== "hosted-static"
    ) {
      throw redirect({ to: "/pair", replace: true });
    }
    if (resolveThreadRouteTarget(params) !== null) {
      // Warm the module without mounting the editor in the sidebar's first render.
      if (preload) preloadChunk(loadThreadRouteView);
      else void trackRequiredChunkLoad(loadThreadRouteView).catch(() => undefined);
    }
    return { appModalPage: isAppModalPage(location.pathname) };
  },
  component: ChatRouteLayout,
  // Every match carries the whole location's params, so this layout sees the thread route's too.
  onEnter: ({ context, params }) => retainThreadFindForRouteMatch(context.appModalPage, params),
  onStay: ({ context, params }) => retainThreadFindForRouteMatch(context.appModalPage, params),
  onLeave: () => retainThreadFindForRoute({ modalPage: false, threadRef: null }),
});

function retainThreadFindForRouteMatch(
  modalPage: boolean,
  params: Partial<Record<"environmentId" | "threadId", string>>,
) {
  const target = resolveThreadRouteTarget(params);
  retainThreadFindForRoute({
    modalPage,
    threadRef: target?.kind === "server" ? target.threadRef : null,
  });
}
