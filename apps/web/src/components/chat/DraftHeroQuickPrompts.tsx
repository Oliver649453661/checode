import { msg, useMessages } from "gt-react";
import { BugIcon, CompassIcon, FileDiffIcon, WrenchIcon } from "lucide-react";

import {
  composerDraftHasUserContent,
  type DraftId,
  useComposerDraftStore,
} from "~/composerDraftStore";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

const QUICK_PROMPTS = [
  {
    id: "architecture",
    icon: CompassIcon,
    label: msg("Architecture walkthrough"),
    prompt: msg(
      "Walk me through the architecture, directory layout, and core data flow of this project.",
    ),
  },
  {
    id: "diagnose",
    icon: BugIcon,
    label: msg("Diagnose an issue"),
    prompt: msg(
      "Help me investigate a bug step by step: inspect relevant code paths first, explain root causes, and propose a safe fix.",
    ),
  },
  {
    id: "review",
    icon: FileDiffIcon,
    label: msg("Review recent changes"),
    prompt: msg(
      "Review my uncommitted git changes for correctness, edge cases, regressions, and code style.",
    ),
  },
  {
    id: "polish",
    icon: WrenchIcon,
    label: msg("Refactor & polish"),
    prompt: msg(
      "Identify the highest-leverage readability or UI polish improvements in the target module and outline a clean plan.",
    ),
  },
] as const;

export function DraftHeroQuickPrompts({
  draftId,
  enabled = true,
  onFocusComposer,
}: {
  readonly draftId: DraftId | null;
  readonly enabled?: boolean;
  readonly onFocusComposer: () => void;
}) {
  const m = useMessages();
  const hasUserContent = useComposerDraftStore((store) =>
    enabled && draftId ? composerDraftHasUserContent(store.getComposerDraft(draftId)) : true,
  );

  if (!enabled || !draftId || hasUserContent) {
    return null;
  }

  return (
    <div className="mx-auto grid w-full max-w-2xl grid-cols-2 gap-2 px-1 sm:grid-cols-4 [@media(max-height:38rem)]:hidden">
      {QUICK_PROMPTS.map((item) => {
        const Icon = item.icon;
        const label = m(item.label);
        const promptText = m(item.prompt);
        return (
          <Tooltip key={item.id}>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  onClick={() => {
                    useComposerDraftStore.getState().setPrompt(draftId, promptText);
                    if (typeof window !== "undefined") {
                      window.requestAnimationFrame(() => onFocusComposer());
                    } else {
                      onFocusComposer();
                    }
                  }}
                  className="pointer-events-auto group flex cursor-pointer items-center gap-2 rounded-xl border border-border/85 bg-card/85 px-3 py-2.5 text-left text-xs font-medium text-muted-foreground shadow-2xs transition-all duration-150 hover:-translate-y-px hover:border-primary/40 hover:bg-card hover:text-foreground hover:shadow-xs focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring active:translate-y-0 dark:border-border dark:bg-card/90 dark:hover:border-primary/45 dark:hover:bg-accent"
                >
                  <Icon className="size-3.5 shrink-0 text-primary/75 transition-colors group-hover:text-primary" />
                  <span className="min-w-0 truncate">{label}</span>
                </button>
              }
            />
            <TooltipPopup side="bottom">{label}</TooltipPopup>
          </Tooltip>
        );
      })}
    </div>
  );
}
