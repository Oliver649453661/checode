/* oxlint-disable shadcn/no-raw-colors -- CheCode brand icon artwork uses locked Pastel Capsule & 2A V4 gradient coordinates */
import { useId } from "react";

import { cn } from "../lib/utils";

/**
 * In-app UI brand mark: Pastel Capsule Frosted Glass `C` squircle harmonizing with
 * `ComposerEffortCapsule` Soft Pastel Aurora across both Apple Frost & Space Titanium themes.
 * Outside-the-app OS/tray/favicon assets remain on the locked 2A V4 icon (`CheDesktopV4Icon`).
 */
export function CheCodeAppIcon(props: { readonly className?: string }) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "_");
  const baseFillId = `${uid}-base`;
  const bloomCoolId = `${uid}-cool`;
  const bloomWarmId = `${uid}-warm`;
  const bloomGoldId = `${uid}-gold`;
  const frostGlazeId = `${uid}-glaze`;
  const glyphFillId = `${uid}-glyph`;
  const squircleClipId = `${uid}-clip`;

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
          id={baseFillId}
          x1="10"
          y1="8"
          x2="92"
          y2="94"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" stopColor="#DCE3FE" />
          <stop offset="38%" stopColor="#E7DAFE" />
          <stop offset="74%" stopColor="#F6D5EA" />
          <stop offset="100%" stopColor="#FCD8DF" />
        </linearGradient>

        <radialGradient id={bloomCoolId} cx="26%" cy="24%" r="64%">
          <stop offset="0%" stopColor="#C7D6FF" stopOpacity="0.92" />
          <stop offset="100%" stopColor="#C7D6FF" stopOpacity="0" />
        </radialGradient>

        <radialGradient id={bloomWarmId} cx="76%" cy="74%" r="62%">
          <stop offset="0%" stopColor="#F9B8D4" stopOpacity="0.78" />
          <stop offset="100%" stopColor="#F9B8D4" stopOpacity="0" />
        </radialGradient>

        <radialGradient id={bloomGoldId} cx="84%" cy="24%" r="54%">
          <stop offset="0%" stopColor="#FDE6B6" stopOpacity="0.58" />
          <stop offset="100%" stopColor="#FDE6B6" stopOpacity="0" />
        </radialGradient>

        <linearGradient
          id={frostGlazeId}
          x1="50"
          y1="0"
          x2="50"
          y2="100"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.46" />
          <stop offset="48%" stopColor="#FFFFFF" stopOpacity="0.1" />
          <stop offset="100%" stopColor="#FFFFFF" stopOpacity="0.22" />
        </linearGradient>

        <linearGradient
          id={glyphFillId}
          x1="26"
          y1="26"
          x2="66"
          y2="74"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" stopColor="#FFFFFF" />
          <stop offset="100%" stopColor="#FDFBFF" />
        </linearGradient>

        <clipPath id={squircleClipId}>
          <rect x="0" y="0" width="100" height="100" rx="22.5" />
        </clipPath>
      </defs>

      <g clipPath={`url(#${squircleClipId})`}>
        <rect x="0" y="0" width="100" height="100" rx="22.5" fill={`url(#${baseFillId})`} />
        <rect x="0" y="0" width="100" height="100" fill={`url(#${bloomCoolId})`} />
        <rect x="0" y="0" width="100" height="100" fill={`url(#${bloomWarmId})`} />
        <rect x="0" y="0" width="100" height="100" fill={`url(#${bloomGoldId})`} />
        <rect x="0" y="0" width="100" height="100" fill={`url(#${frostGlazeId})`} />
      </g>

      {/* Subtle frosted depth halo beneath the white rounded C */}
      <path
        d="M58.5 30.5H42.5C33.66 30.5 26.5 37.66 26.5 46.5V55.5C26.5 64.34 33.66 71.5 42.5 71.5H58.5"
        stroke="#6D5B97"
        strokeOpacity="0.14"
        strokeWidth="13.8"
        strokeLinecap="round"
        fill="none"
      />

      {/* Crisp milky-white rounded C capsule stroke */}
      <path
        d="M58.5 29H42.5C33.66 29 26.5 36.16 26.5 45V55C26.5 63.84 33.66 71 42.5 71H58.5"
        stroke={`url(#${glyphFillId})`}
        strokeWidth="12.8"
        strokeLinecap="round"
        fill="none"
      />

      {/* Inner glass highlight & outer hairline squircle rim */}
      <rect
        x="1.5"
        y="1.5"
        width="97"
        height="97"
        rx="21"
        fill="none"
        stroke="#FFFFFF"
        strokeOpacity="0.58"
        strokeWidth="1"
      />
      <rect
        x="0.75"
        y="0.75"
        width="98.5"
        height="98.5"
        rx="21.75"
        fill="none"
        stroke="#6B6684"
        strokeOpacity="0.24"
        strokeWidth="1.25"
      />
    </svg>
  );
}

/** Locked 2A V4 Iridescent Aurora desktop/OS/favicon icon reference. */
/** @public */
export function CheDesktopV4Icon(props: { readonly className?: string }) {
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
