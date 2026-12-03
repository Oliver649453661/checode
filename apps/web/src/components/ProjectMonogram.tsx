import type { ProjectIconColor } from "@cheche/contracts";
import { useId } from "react";
import { projectIconColorClassName } from "../projectIconColors";
import { cn } from "~/lib/utils";

const monogramSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const WIDE_SCRIPT_RE = /[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Hangul}]/u;
const WIDE_LATIN_RE = /[MWmw]/u;

function resolveMonogramTypography(text: string): {
  readonly fontSize: number;
  readonly letterSpacing: number | undefined;
} {
  const count = Array.from(monogramSegmenter.segment(text)).length;
  const wideScript = WIDE_SCRIPT_RE.test(text);
  if (count <= 1) {
    return { fontSize: wideScript ? 8.2 : 8.5, letterSpacing: undefined };
  }
  if (wideScript) {
    return { fontSize: 5.8, letterSpacing: -0.15 };
  }
  if (WIDE_LATIN_RE.test(text)) {
    return { fontSize: 6.35, letterSpacing: -0.25 };
  }
  return { fontSize: 6.8, letterSpacing: -0.2 };
}

export function ProjectMonogram({
  text,
  color,
  className,
}: {
  readonly text: string;
  readonly color: ProjectIconColor;
  readonly className?: string | undefined;
}) {
  const rawId = useId();
  const gradientId = `pmg-${rawId.replaceAll(/[^a-zA-Z0-9_-]/g, "")}`;
  const { fontSize, letterSpacing } = resolveMonogramTypography(text);

  // Wrap the tile to avoid menu/button SVG margin trimming.
  return (
    <span
      aria-hidden="true"
      data-slot="project-monogram"
      className={cn("inline-flex size-4 shrink-0 items-center justify-center", className)}
    >
      <svg
        viewBox="0 0 16 16"
        fill="none"
        className={cn(
          "size-full overflow-hidden rounded-[25%] font-sans select-none",
          projectIconColorClassName(color),
        )}
      >
        <defs>
          <linearGradient
            id={gradientId}
            x1={8}
            y1={0}
            x2={8}
            y2={16}
            gradientUnits="userSpaceOnUse"
          >
            <stop offset="0%" stopColor="currentColor" stopOpacity={0.22} />
            <stop offset="100%" stopColor="currentColor" stopOpacity={0.09} />
          </linearGradient>
        </defs>
        <rect
          x={0.75}
          y={0.75}
          width={14.5}
          height={14.5}
          rx={3.75}
          fill={`url(#${gradientId})`}
          stroke="currentColor"
          strokeOpacity={0.34}
          strokeWidth={1}
        />
        <path
          d="M4.25 1.35H11.75"
          stroke="currentColor"
          strokeOpacity={0.16}
          strokeWidth={0.6}
          strokeLinecap="round"
        />
        <text
          x={8}
          y={8.35}
          textAnchor="middle"
          dominantBaseline="central"
          fill="currentColor"
          className="font-sans"
          fontSize={fontSize}
          fontWeight={700}
          letterSpacing={letterSpacing}
        >
          {text}
        </text>
      </svg>
    </span>
  );
}
