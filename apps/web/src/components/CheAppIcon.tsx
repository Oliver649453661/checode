/* oxlint-disable shadcn/no-raw-colors, shadcn/no-arbitrary-values -- CheCode locked 2A brand icon artwork requires exact original V4 coordinates and color stops */
import { useId } from "react";

import { cn } from "../lib/utils";

export function CheCodeAppIcon(props: { readonly className?: string }) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "_");
  const whiteTileId = `${uid}-wt`;
  const softSlateId = `${uid}-sl`;
  const fgInkFlowId = `${uid}-fg`;
  const bgSweepId = `${uid}-bs`;
  const cCyanId = `${uid}-rc`;
  const cMagId = `${uid}-rm`;
  const cAmbId = `${uid}-ra`;
  const tileClipId = `${uid}-tc`;
  const fgMarkClipId = `${uid}-mc`;

  return (
    <svg
      viewBox="0 0 100 100"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
      className={cn("shrink-0 select-none overflow-visible", props.className)}
    >
      <defs>
        <linearGradient
          id={whiteTileId}
          x1="0"
          y1="0"
          x2="0"
          y2="100"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" stopColor="#FFFFFF" />
          <stop offset="100%" stopColor="#F3F4F8" />
        </linearGradient>

        <linearGradient
          id={softSlateId}
          x1="20"
          y1="76"
          x2="82"
          y2="22"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" stopColor="#464A57" />
          <stop offset="100%" stopColor="#333642" />
        </linearGradient>

        <linearGradient
          id={fgInkFlowId}
          x1="18"
          y1="76"
          x2="84"
          y2="24"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" stopColor="#00B8F5" />
          <stop offset="34%" stopColor="#5E5CE6" />
          <stop offset="68%" stopColor="#FF2D55" />
          <stop offset="100%" stopColor="#FF9F0A" />
        </linearGradient>

        <linearGradient
          id={bgSweepId}
          x1="10"
          y1="84"
          x2="90"
          y2="16"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" stopColor="#00C7FC" stopOpacity="0.5" />
          <stop offset="38%" stopColor="#6E56CF" stopOpacity="0.42" />
          <stop offset="70%" stopColor="#FF2D55" stopOpacity="0.52" />
          <stop offset="100%" stopColor="#FF9F0A" stopOpacity="0.58" />
        </linearGradient>

        <radialGradient id={cCyanId} cx="50%" cy="50%" r="50%">
          <stop offset="0%" stopColor="#00C7FC" stopOpacity="0.92" />
          <stop offset="100%" stopColor="#00C7FC" stopOpacity="0" />
        </radialGradient>

        <radialGradient id={cMagId} cx="50%" cy="50%" r="50%">
          <stop offset="0%" stopColor="#FF2D55" stopOpacity="0.92" />
          <stop offset="100%" stopColor="#FF2D55" stopOpacity="0" />
        </radialGradient>

        <radialGradient id={cAmbId} cx="50%" cy="50%" r="50%">
          <stop offset="0%" stopColor="#FFB800" stopOpacity="0.94" />
          <stop offset="100%" stopColor="#FF9500" stopOpacity="0" />
        </radialGradient>

        <clipPath id={tileClipId}>
          <rect x="0" y="0" width="100" height="100" rx="22.5" />
        </clipPath>

        <clipPath id={fgMarkClipId}>
          <path d="M58.5 21.2H41.5C28.35 21.2 17.7 31.85 17.7 45V55C17.7 68.15 28.35 78.8 41.5 78.8H58.5A6.3 6.3 0 0 0 58.5 66.2H41.5C35.3 66.2 30.3 61.2 30.3 55V45C30.3 38.8 35.3 33.8 41.5 33.8H58.5A6.3 6.3 0 0 0 58.5 21.2Z" />
          <path d="M68.5 33.2C69.68 44.2 73.85 48.82 85.3 50C73.85 51.18 69.68 55.8 68.5 66.8C67.32 55.8 63.15 51.18 51.7 50C63.15 48.82 67.32 44.2 68.5 33.2Z" />
        </clipPath>
      </defs>

      <rect x="0" y="0" width="100" height="100" rx="22.5" fill={`url(#${whiteTileId})`} />

      <g clipPath={`url(#${tileClipId})`} opacity="0.84">
        <g transform="translate(50 50) scale(1.55) translate(-50 -50)">
          <path
            d="M12,78 C8,62 18,46 34,38 C46,32 54,16 74,14 C86,13 92,24 85,36 C78,48 88,58 76,68 C64,78 48,72 34,84 C20,92 15,88 12,78 Z"
            fill={`url(#${bgSweepId})`}
          />
          <ellipse
            cx="26"
            cy="68"
            rx="21"
            ry="14"
            transform="rotate(-32 26 68)"
            fill={`url(#${cCyanId})`}
          />
          <ellipse
            cx="68"
            cy="28"
            rx="23"
            ry="15"
            transform="rotate(-28 68 28)"
            fill={`url(#${cMagId})`}
          />
          <ellipse
            cx="58"
            cy="62"
            rx="19"
            ry="13"
            transform="rotate(18 58 62)"
            fill={`url(#${cAmbId})`}
          />
        </g>
      </g>

      <path
        d="M58.5 27.5H41.5C31.835 27.5 24 35.335 24 45V55C24 64.665 31.835 72.5 41.5 72.5H58.5"
        stroke="#FFFFFF"
        strokeWidth="16"
        strokeLinecap="round"
        fill="none"
        opacity="0.82"
      />
      <path
        d="M58.5 27.5H41.5C31.835 27.5 24 35.335 24 45V55C24 64.665 31.835 72.5 41.5 72.5H58.5"
        stroke={`url(#${softSlateId})`}
        strokeWidth="12.6"
        strokeLinecap="round"
        fill="none"
      />
      <path
        d="M68.5 33.2C69.68 44.2 73.85 48.82 85.3 50C73.85 51.18 69.68 55.8 68.5 66.8C67.32 55.8 63.15 51.18 51.7 50C63.15 48.82 67.32 44.2 68.5 33.2Z"
        fill={`url(#${softSlateId})`}
      />

      <g clipPath={`url(#${fgMarkClipId})`} opacity="0.82">
        <rect x="14" y="18" width="76" height="64" fill={`url(#${fgInkFlowId})`} opacity="0.9" />
        <circle cx="24" cy="64" r="20" fill={`url(#${cCyanId})`} />
        <circle cx="66" cy="38" r="22" fill={`url(#${cMagId})`} />
        <circle cx="74" cy="56" r="20" fill={`url(#${cAmbId})`} />
      </g>

      <rect
        x="0.75"
        y="0.75"
        width="98.5"
        height="98.5"
        rx="21.75"
        fill="none"
        stroke="currentColor"
        strokeOpacity="0.12"
        strokeWidth="1.5"
      />
    </svg>
  );
}

export { CheCodeAppIcon as CheAppIcon };
