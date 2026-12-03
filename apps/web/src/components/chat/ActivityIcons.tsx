import type { OrchestrationV2PlanStep } from "@cheche/contracts";
import { observeVisibleAnimation } from "../../lib/visibleAnimation";
import { cn } from "~/lib/utils";

export type WorkEntryIconName =
  | "bot"
  | "brain"
  | "browser"
  | "check"
  | "list-todo"
  | "circle-alert"
  | "computer"
  | "code"
  | "device"
  | "eye"
  | "globe"
  | "hammer"
  | "message-circle"
  | "search"
  | "square-pen"
  | "terminal"
  | "pull-request"
  | "che-code"
  | "wrench"
  | "x"
  | "zap";

const WRENCH_PATH =
  "M10.4 2.2A3.6 3.6 0 0 0 6.9 6.7L2.6 11a1.5 1.5 0 0 0 2.1 2.1l4.3-4.3a3.6 3.6 0 0 0 4.5-3.5l-2.1 2.1-1.8-.5-.5-1.8 2.1-2.1Z";

const ZAP_PATH = "M8.8 1.75L3.4 8.75H8L7.2 14.25L12.6 7.25H8Z";

/**
 * Custom 16x16 hierarchical monochrome vector icons for timeline work entries.
 * Uses `currentColor` exclusively (subtle duotone fill + crisp 1.35–1.6px strokes);
 * historical rows stay completely static while active rows run compositor-only animations.
 */
export function WorkActivityIcon({
  name,
  className,
  animated = false,
  observeVisibility = true,
}: {
  readonly name: WorkEntryIconName;
  readonly className?: string;
  readonly animated?: boolean;
  /** False when an ancestor already calls `observeVisibleAnimation` and shares `--visible-animation-state`. */
  readonly observeVisibility?: boolean;
}) {
  const pulse = animated ? "che-icon-anim-pulse" : undefined;
  const blink = animated ? "che-icon-anim-blink" : undefined;
  const spark = animated ? "che-icon-anim-spark" : undefined;

  return (
    <svg
      ref={animated && observeVisibility ? observeVisibleAnimation : undefined}
      viewBox="0 0 16 16"
      fill="none"
      className={className}
      data-work-activity-icon={name}
      data-icon-animated={animated ? "true" : undefined}
      aria-hidden="true"
    >
      {renderWorkGlyph(name, pulse, blink, spark)}
    </svg>
  );
}

function renderWorkGlyph(
  name: WorkEntryIconName,
  pulse: string | undefined,
  blink: string | undefined,
  spark: string | undefined,
) {
  switch (name) {
    case "brain":
      return (
        <>
          <path
            className={spark}
            d="M7 2.25C7.35 5.35 9.15 7.15 12.25 7.5C9.15 7.85 7.35 9.65 7 12.75C6.65 9.65 4.85 7.85 1.75 7.5C4.85 7.15 6.65 5.35 7 2.25Z"
            fill="currentColor"
            fillOpacity={0.16}
            stroke="currentColor"
            strokeWidth={1.35}
            strokeLinejoin="round"
          />
          <path
            className={pulse}
            d="M12.5 1.75V4.75M11 3.25H14"
            stroke="currentColor"
            strokeWidth={1.35}
            strokeLinecap="round"
          />
        </>
      );

    case "terminal":
      return (
        <>
          <rect
            x={1.75}
            y={2.5}
            width={12.5}
            height={11}
            rx={2.5}
            fill="currentColor"
            fillOpacity={0.12}
            stroke="currentColor"
            strokeWidth={1.35}
          />
          <path
            d="M4.6 6L6.9 8L4.6 10"
            stroke="currentColor"
            strokeWidth={1.45}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path
            className={blink}
            d="M8.4 10H11.2"
            stroke="currentColor"
            strokeWidth={1.45}
            strokeLinecap="round"
          />
        </>
      );

    case "list-todo":
      return (
        <>
          <path
            d="M2.1 4.8L3.6 6.3L6.1 3.5"
            stroke="currentColor"
            strokeWidth={1.45}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path d="M8.5 5H13.8" stroke="currentColor" strokeWidth={1.45} strokeLinecap="round" />
          <circle
            className={pulse}
            cx={4}
            cy={11.2}
            r={1.65}
            fill="currentColor"
            fillOpacity={0.16}
            stroke="currentColor"
            strokeWidth={1.35}
          />
          <path
            className={pulse}
            d="M8.5 11.2H12.8"
            stroke="currentColor"
            strokeOpacity={0.7}
            strokeWidth={1.45}
            strokeLinecap="round"
          />
        </>
      );

    case "hammer":
      return (
        <>
          <path
            d="M8 2.1L14 5.3L8 8.5L2 5.3Z"
            fill="currentColor"
            fillOpacity={0.18}
            stroke="currentColor"
            strokeWidth={1.35}
            strokeLinejoin="round"
          />
          <path
            className={pulse}
            d="M2 8.4L8 11.6L14 8.4"
            stroke="currentColor"
            strokeWidth={1.35}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path
            d="M2 11.3L8 14.3L14 11.3"
            stroke="currentColor"
            strokeOpacity={0.65}
            strokeWidth={1.35}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </>
      );

    case "wrench":
      return (
        <>
          <path className={pulse} d={WRENCH_PATH} fill="currentColor" fillOpacity={0.18} />
          <path
            d={WRENCH_PATH}
            stroke="currentColor"
            strokeWidth={1.35}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </>
      );

    case "eye":
      return (
        <>
          <path
            d="M1.6 8C3.2 4.8 5.4 3.4 8 3.4C10.6 3.4 12.8 4.8 14.4 8C12.8 11.2 10.6 12.6 8 12.6C5.4 12.6 3.2 11.2 1.6 8Z"
            fill="currentColor"
            fillOpacity={0.12}
            stroke="currentColor"
            strokeWidth={1.35}
            strokeLinejoin="round"
          />
          <circle className={pulse} cx={8} cy={8} r={2} fill="currentColor" />
        </>
      );

    case "square-pen":
      return (
        <>
          <path
            d="M8.5 2.5H4.25A1.75 1.75 0 0 0 2.5 4.25V11.75A1.75 1.75 0 0 0 4.25 13.5H11.75A1.75 1.75 0 0 0 13.5 11.75V7.5"
            fill="currentColor"
            fillOpacity={0.1}
            stroke="currentColor"
            strokeWidth={1.35}
            strokeLinecap="round"
          />
          <path
            className={pulse}
            d="M11.6 2.1L13.9 4.4L8.4 9.9L6 10.3L6.4 7.9Z"
            fill="currentColor"
            fillOpacity={0.18}
            stroke="currentColor"
            strokeWidth={1.35}
            strokeLinejoin="round"
          />
        </>
      );

    case "search":
      return (
        <>
          <circle className={pulse} cx={7} cy={7} r={4.5} fill="currentColor" fillOpacity={0.18} />
          <circle cx={7} cy={7} r={4.5} stroke="currentColor" strokeWidth={1.4} />
          <path
            d="M10.4 10.4L13.8 13.8"
            stroke="currentColor"
            strokeWidth={1.6}
            strokeLinecap="round"
          />
        </>
      );

    case "globe":
      return (
        <>
          <circle
            cx={8}
            cy={8}
            r={6}
            fill="currentColor"
            fillOpacity={0.12}
            stroke="currentColor"
            strokeWidth={1.35}
          />
          <ellipse
            className={pulse}
            cx={8}
            cy={8}
            rx={2.6}
            ry={6}
            stroke="currentColor"
            strokeWidth={1.25}
          />
          <path d="M2.2 8H13.8" stroke="currentColor" strokeWidth={1.25} />
        </>
      );

    case "code":
      return (
        <>
          <path
            d="M5.1 5L2.1 8L5.1 11"
            stroke="currentColor"
            strokeWidth={1.45}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path
            d="M10.9 5L13.9 8L10.9 11"
            stroke="currentColor"
            strokeWidth={1.45}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path
            className={pulse}
            d="M9.1 3.6L6.9 12.4"
            stroke="currentColor"
            strokeOpacity={0.65}
            strokeWidth={1.35}
            strokeLinecap="round"
          />
        </>
      );

    case "bot":
      return (
        <>
          <path d="M8 3.8V1.8" stroke="currentColor" strokeWidth={1.35} strokeLinecap="round" />
          <rect
            x={2.25}
            y={3.8}
            width={11.5}
            height={9.2}
            rx={3}
            fill="currentColor"
            fillOpacity={0.14}
            stroke="currentColor"
            strokeWidth={1.35}
          />
          <line
            className={pulse}
            x1={5.8}
            y1={7.4}
            x2={5.8}
            y2={9.4}
            stroke="currentColor"
            strokeWidth={1.6}
            strokeLinecap="round"
          />
          <line
            className={pulse}
            x1={10.2}
            y1={7.4}
            x2={10.2}
            y2={9.4}
            stroke="currentColor"
            strokeWidth={1.6}
            strokeLinecap="round"
          />
        </>
      );

    case "browser":
      return (
        <>
          <rect
            x={1.75}
            y={2.5}
            width={12.5}
            height={11}
            rx={2.25}
            fill="currentColor"
            fillOpacity={0.1}
            stroke="currentColor"
            strokeWidth={1.35}
          />
          <path d="M2 6H14" stroke="currentColor" strokeWidth={1.25} />
          <circle cx={4.2} cy={4.25} r={0.7} fill="currentColor" />
          <circle cx={6.3} cy={4.25} r={0.7} fill="currentColor" fillOpacity={0.55} />
          <path className={pulse} d="M8.2 8.2L11.8 9.5L10.1 10.3L9.3 12Z" fill="currentColor" />
        </>
      );

    case "computer":
      return (
        <>
          <rect
            className={pulse}
            x={1.75}
            y={2.25}
            width={12.5}
            height={8.5}
            rx={1.8}
            fill="currentColor"
            fillOpacity={0.16}
          />
          <rect
            x={1.75}
            y={2.25}
            width={12.5}
            height={8.5}
            rx={1.8}
            stroke="currentColor"
            strokeWidth={1.35}
          />
          <path
            d="M8 10.8V13.5M5.2 13.5H10.8"
            stroke="currentColor"
            strokeWidth={1.4}
            strokeLinecap="round"
          />
        </>
      );

    case "device":
      return (
        <>
          <rect
            x={4.25}
            y={1.75}
            width={7.5}
            height={12.5}
            rx={2}
            fill="currentColor"
            fillOpacity={0.12}
            stroke="currentColor"
            strokeWidth={1.35}
          />
          <path
            className={pulse}
            d="M6.8 11.9H9.2"
            stroke="currentColor"
            strokeWidth={1.4}
            strokeLinecap="round"
          />
        </>
      );

    case "pull-request":
      return (
        <>
          <circle
            cx={4.25}
            cy={3.8}
            r={1.65}
            fill="currentColor"
            fillOpacity={0.18}
            stroke="currentColor"
            strokeWidth={1.35}
          />
          <circle
            cx={4.25}
            cy={12.2}
            r={1.65}
            fill="currentColor"
            fillOpacity={0.18}
            stroke="currentColor"
            strokeWidth={1.35}
          />
          <circle
            className={pulse}
            cx={11.75}
            cy={12.2}
            r={1.65}
            fill="currentColor"
            fillOpacity={0.18}
            stroke="currentColor"
            strokeWidth={1.35}
          />
          <path d="M4.25 5.5V10.5" stroke="currentColor" strokeWidth={1.35} />
          <path
            className={pulse}
            d="M8 3.8H9.75A2 2 0 0 1 11.75 5.8V10.5"
            stroke="currentColor"
            strokeWidth={1.35}
            strokeLinecap="round"
          />
        </>
      );

    case "message-circle":
      return (
        <>
          <path
            d="M8 2.25C4.55 2.25 1.75 4.65 1.75 7.6C1.75 9.1 2.48 10.45 3.65 11.42L2.9 13.75L5.75 12.62C6.46 12.83 7.21 12.95 8 12.95C11.45 12.95 14.25 10.55 14.25 7.6C14.25 4.65 11.45 2.25 8 2.25Z"
            fill="currentColor"
            fillOpacity={0.14}
            stroke="currentColor"
            strokeWidth={1.35}
            strokeLinejoin="round"
          />
          <circle className={pulse} cx={5.7} cy={7.6} r={0.85} fill="currentColor" />
          <circle className={pulse} cx={8} cy={7.6} r={0.85} fill="currentColor" />
          <circle className={pulse} cx={10.3} cy={7.6} r={0.85} fill="currentColor" />
        </>
      );

    case "circle-alert":
      return (
        <>
          <circle
            cx={8}
            cy={8}
            r={6}
            fill="currentColor"
            fillOpacity={0.14}
            stroke="currentColor"
            strokeWidth={1.35}
          />
          <path
            className={pulse}
            d="M8 4.8V8.5"
            stroke="currentColor"
            strokeWidth={1.55}
            strokeLinecap="round"
          />
          <circle cx={8} cy={11} r={0.85} fill="currentColor" />
        </>
      );

    case "check":
      return (
        <path
          d="M2.75 8.4L6.25 11.9L13.25 4.4"
          stroke="currentColor"
          strokeWidth={1.65}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      );

    case "x":
      return (
        <path
          d="M4.25 4.25L11.75 11.75M11.75 4.25L4.25 11.75"
          stroke="currentColor"
          strokeWidth={1.6}
          strokeLinecap="round"
        />
      );

    case "zap":
      return (
        <>
          <path className={pulse} d={ZAP_PATH} fill="currentColor" fillOpacity={0.22} />
          <path d={ZAP_PATH} stroke="currentColor" strokeWidth={1.35} strokeLinejoin="round" />
        </>
      );

    case "che-code":
      return (
        <>
          <path
            d="M9.2 3.4H5.8A2.8 2.8 0 0 0 3 6.2V9.8A2.8 2.8 0 0 0 5.8 12.6H9.2"
            stroke="currentColor"
            strokeWidth={1.65}
            strokeLinecap="round"
          />
          <path
            className={pulse}
            d="M11.3 5.1C11.5 7 12.2 7.8 14.2 8C12.2 8.2 11.5 9 11.3 10.9C11.1 9 10.4 8.2 8.4 8C10.4 7.8 11.1 7 11.3 5.1Z"
            fill="currentColor"
          />
        </>
      );
  }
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
