import type { OrchestrationV2PlanStep } from "@cheche/contracts";
import { observeVisibleAnimation } from "../../lib/visibleAnimation";
import { cn } from "~/lib/utils";

// Drawn on the same 18px grid as the timeline. State lives in the label and
// its status mark, so neither the tool glyph nor a second copy needs to pulse.
const workGlyphs = {
  brain: "M3 4h10M3 9h7m-7 5h8m2-7 2 2-2 2",
  bot: "M5.5 9h2.25c2 0 1.2-5 3.5-5H13M7.75 9c2 0 1.2 5 3.5 5H13M5.5 9a1.75 1.75 0 1 1-3.5 0 1.75 1.75 0 1 1 3.5 0ZM16 4a1.5 1.5 0 1 1-3 0 1.5 1.5 0 1 1 3 0Zm0 10a1.5 1.5 0 1 1-3 0 1.5 1.5 0 1 1 3 0Z",
  browser:
    "M4 2.8h10a2 2 0 0 1 2 2v8.4a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V4.8a2 2 0 0 1 2-2ZM2 6.5h14M5 4.65h.1",
  check: "m2.8 9.2 4.1 4.1 8.3-8.6",
  "list-todo": "m2 5 1.55 1.55 2.9-3.1M9 5h6.5M2.5 11h3v3h-3zM9 12.5h6.5",
  "circle-alert": "M16 9A7 7 0 1 1 2 9a7 7 0 1 1 14 0ZM9 5.5v4M9 12.5v.1",
  computer:
    "M3.75 2.75h10.5a2 2 0 0 1 2 2V10a2 2 0 0 1-2 2H3.75a2 2 0 0 1-2-2V4.75a2 2 0 0 1 2-2ZM9 12v3.25M6 15.25h6",
  code: "m5 5.5-3.5 3.5L5 12.5m8-7L16.5 9 13 12.5M10.5 3 7.5 15",
  device:
    "M6.6 1.75h4.8a2 2 0 0 1 2 2v10.5a2 2 0 0 1-2 2H6.6a2 2 0 0 1-2-2V3.75a2 2 0 0 1 2-2ZM8 13.5h2",
  eye: "M1.5 9s2.8-5.4 7.5-5.4S16.5 9 16.5 9 13.7 14.4 9 14.4 1.5 9 1.5 9Zm10 0a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0Z",
  globe:
    "M16 9A7 7 0 1 1 2 9a7 7 0 1 1 14 0ZM2 9h14M9 2C5.2 5.5 5.2 12.5 9 16c3.8-3.5 3.8-10.5 0-14Z",
  hammer: "m9 2 7 3.75-7 3.75-7-3.75ZM2 9.15l7 3.75 7-3.75M2 12.5l7 3.75 7-3.75",
  "message-circle":
    "M5 2.75h8a3 3 0 0 1 3 3v5a3 3 0 0 1-3 3H8L4 16v-2.4a3 3 0 0 1-2-2.85v-5a3 3 0 0 1 3-3ZM5.6 7h6.8M5.6 10h4.5",
  search: "M12.75 7.5a5.25 5.25 0 1 1-10.5 0 5.25 5.25 0 1 1 10.5 0ZM11.5 11.5l4.25 4.25",
  "square-pen":
    "M11.8 3.4 14.6 6.2M13.25 1.95a1.15 1.15 0 0 1 1.6 0l1.2 1.2a1.15 1.15 0 0 1 0 1.6l-9.9 9.9-3.8 1 1-3.8Z",
  terminal:
    "M4 3h10a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Zm1.2 3.8L7.6 9l-2.4 2.2M9.5 11.25h3.25",
  "pull-request":
    "M6 4a1.75 1.75 0 1 1-3.5 0A1.75 1.75 0 1 1 6 4Zm0 10a1.75 1.75 0 1 1-3.5 0A1.75 1.75 0 1 1 6 14ZM4.25 5.75v6.5M15.5 14a1.75 1.75 0 1 1-3.5 0 1.75 1.75 0 1 1 3.5 0Zm-1.75-1.75v-5a3 3 0 0 0-3-3H9M11 2 8.75 4.25 11 6.5",
  "che-code": "M12 4a6.25 6.25 0 1 0-3 11M13.25 9v6.5M10 12.25h6.5",
  wrench:
    "M11.7 2a4.45 4.45 0 0 0-5.2 5.6l-4.1 4.15a2.2 2.2 0 0 0 3.1 3.1l4.1-4.15a4.45 4.45 0 0 0 5.9-5.15l-2.6 2.5-2.8-.7-.7-2.8Z",
  x: "m4.5 4.5 9 9m0-9-9 9",
  zap: "M1.5 9h3.8L8 3l3 12 2.3-6h3.2",
} as const;

export type WorkEntryIconName = keyof typeof workGlyphs;

export function WorkActivityIcon({
  name,
  className,
}: {
  readonly name: WorkEntryIconName;
  readonly className?: string;
}) {
  return (
    <svg
      viewBox="0 0 18 18"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      data-work-activity-icon={name}
      aria-hidden="true"
    >
      <path d={workGlyphs[name]} />
    </svg>
  );
}

/**
 * Cohesive 16x16 circular task status icon family shared by the Tasks panel and inline todo lists.
 * Uses `currentColor` only; only an active `running` step spins its sweep arc.
 */
export function TaskStatusIcon({
  status,
  className,
  animated = false,
}: {
  readonly status: OrchestrationV2PlanStep["status"];
  readonly className?: string;
  readonly animated?: boolean;
}) {
  if (status === "completed") {
    return (
      <svg
        viewBox="0 0 16 16"
        fill="none"
        className={cn("shrink-0", className)}
        data-task-status-icon="completed"
        aria-hidden="true"
      >
        <circle
          cx={8}
          cy={8}
          r={6}
          fill="currentColor"
          fillOpacity={0.16}
          stroke="currentColor"
          strokeOpacity={0.55}
          strokeWidth={1.3}
        />
        <path
          d="M5.35 8.15L7.15 9.95L10.75 6.15"
          stroke="currentColor"
          strokeWidth={1.55}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }

  if (status === "pending") {
    return (
      <svg
        viewBox="0 0 16 16"
        fill="none"
        className={cn("shrink-0", className)}
        data-task-status-icon="pending"
        aria-hidden="true"
      >
        <circle
          cx={8}
          cy={8}
          r={5.85}
          stroke="currentColor"
          strokeWidth={1.35}
          strokeDasharray="2.4 2.2"
          strokeLinecap="round"
        />
      </svg>
    );
  }

  const animate = animated;
  return (
    <svg
      ref={animate ? observeVisibleAnimation : undefined}
      viewBox="0 0 16 16"
      fill="none"
      className={cn("shrink-0", className)}
      data-task-status-icon="running"
      data-icon-animated={animate ? "true" : undefined}
      aria-hidden="true"
    >
      <circle cx={8} cy={8} r={6} stroke="currentColor" strokeOpacity={0.22} strokeWidth={1.4} />
      <g className={animate ? "che-icon-anim-spin" : undefined}>
        <path
          d="M8 2A6 6 0 0 1 13.64 5.95"
          stroke="currentColor"
          strokeWidth={1.55}
          strokeLinecap="round"
        />
      </g>
      <circle cx={8} cy={8} r={1.75} fill="currentColor" />
    </svg>
  );
}
