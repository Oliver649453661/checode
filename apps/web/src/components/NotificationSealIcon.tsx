/* oxlint-disable shadcn/no-raw-colors -- CheCode notification seals use locked Ice-Porcelain & EffortCapsule Aurora coordinates matching CheAppIcon */
import { useId } from "react";

import { cn } from "../lib/utils";
import type { NotificationBadgeTone } from "../threadNotifications";

const SEAL_SVG_PALETTES = {
  completion: {
    start: "#6B8AF2",
    mid: "#8370EC",
    end: "#9D66E4",
    sheen: "#C7D8FF",
    ringKeyline: "#5C509C",
  },
  attention: {
    start: "#F3A652",
    mid: "#E57D44",
    end: "#CF5D4E",
    sheen: "#FEF0C7",
    ringKeyline: "#965842",
  },
  failed: {
    start: "#E35F8A",
    mid: "#CB416E",
    end: "#B02E59",
    sheen: "#FFD1E2",
    ringKeyline: "#8E3858",
  },
} as const satisfies Record<
  NotificationBadgeTone,
  {
    readonly start: string;
    readonly mid: string;
    readonly end: string;
    readonly sheen: string;
    readonly ringKeyline: string;
  }
>;

export function ThreadNotificationSeal(props: {
  readonly tone: NotificationBadgeTone;
  readonly className?: string;
}) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "_");
  const porcelainId = `${uid}-porcelain`;
  const coreId = `${uid}-core`;
  const sheenId = `${uid}-sheen`;
  const palette = SEAL_SVG_PALETTES[props.tone];

  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
      className={cn("size-4.5 shrink-0 select-none overflow-visible", props.className)}
    >
      <defs>
        <linearGradient
          id={porcelainId}
          x1="4"
          y1="2"
          x2="20"
          y2="22"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" stopColor="#FFFFFF" />
          <stop offset="100%" stopColor="#F4F2FC" />
        </linearGradient>
        <linearGradient id={coreId} x1="5" y1="4" x2="19" y2="20" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor={palette.start} />
          <stop offset="54%" stopColor={palette.mid} />
          <stop offset="100%" stopColor={palette.end} />
        </linearGradient>
        <radialGradient id={sheenId} cx="34%" cy="28%" r="58%">
          <stop offset="0%" stopColor={palette.sheen} stopOpacity="0.44" />
          <stop offset="100%" stopColor={palette.sheen} stopOpacity="0" />
        </radialGradient>
      </defs>

      <circle cx="12" cy="12" r="10.75" fill={`url(#${porcelainId})`} />
      <circle
        cx="12"
        cy="12"
        r="10.75"
        stroke={palette.ringKeyline}
        strokeOpacity="0.2"
        strokeWidth="0.8"
      />
      <circle cx="12" cy="12" r="8.85" fill={`url(#${coreId})`} />
      <circle cx="12" cy="12" r="8.85" fill={`url(#${sheenId})`} />
      <circle cx="12" cy="12" r="8.45" stroke="#FFFFFF" strokeOpacity="0.32" strokeWidth="0.65" />

      {props.tone === "completion" ? (
        <path
          d="M 8.65 12.25 L 11.0 14.6 L 15.55 9.75"
          stroke="#FFFFFF"
          strokeWidth="2.05"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      ) : (
        <>
          <path d="M 12 8.45 V 12.65" stroke="#FFFFFF" strokeWidth="2.05" strokeLinecap="round" />
          <circle cx="12" cy="15.55" r="1.15" fill="#FFFFFF" />
        </>
      )}
    </svg>
  );
}
