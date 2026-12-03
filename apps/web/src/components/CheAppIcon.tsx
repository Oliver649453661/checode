/* oxlint-disable shadcn/no-raw-colors -- CheCode brand artwork uses locked Ice-Porcelain & EffortCapsule ink-wash coordinates */
import { useId } from "react";

import { cn } from "../lib/utils";

const PURE_C_PATH =
  "M 67.5 21.5 A 7 7 0 0 1 67.5 35.5 H 52 A 14.5 14.5 0 0 0 37.5 50 A 14.5 14.5 0 0 0 52 64.5 H 67.5 A 7 7 0 0 1 67.5 78.5 H 52 A 28.5 28.5 0 0 1 23.5 50 A 28.5 28.5 0 0 1 52 21.5 Z";

function useInkWashIds() {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "_");
  return {
    tileBaseId: `${uid}-tile`,
    breathCoolId: `${uid}-bcool`,
    breathWarmId: `${uid}-bwarm`,
    squircleClipId: `${uid}-sq`,
    glyphClipId: `${uid}-gc`,
    inkMistFilterId: `${uid}-mist`,
    inkBaseId: `${uid}-ibase`,
    inkIndigoId: `${uid}-iind`,
    inkLavenderId: `${uid}-ilav`,
    inkRoseId: `${uid}-irose`,
    inkAmberId: `${uid}-iamb`,
  };
}

function EffortCapsuleInkWashDefs(props: { readonly ids: ReturnType<typeof useInkWashIds> }) {
  const { ids } = props;
  return (
    <>
      <clipPath id={ids.glyphClipId}>
        <path d={PURE_C_PATH} />
      </clipPath>
      <filter id={ids.inkMistFilterId} x="-25%" y="-25%" width="150%" height="150%">
        <feGaussianBlur stdDeviation="3.4" />
      </filter>
      <linearGradient
        id={ids.inkBaseId}
        x1="58"
        y1="78"
        x2="68"
        y2="22"
        gradientUnits="userSpaceOnUse"
      >
        <stop offset="0%" stopColor="#758FE6" />
        <stop offset="36%" stopColor="#A183EC" />
        <stop offset="72%" stopColor="#D474A2" />
        <stop offset="100%" stopColor="#EDA86B" />
      </linearGradient>
      <radialGradient id={ids.inkIndigoId} cx="50%" cy="50%" r="50%">
        <stop offset="0%" stopColor="#6A8BE8" stopOpacity="0.96" />
        <stop offset="55%" stopColor="#8AA0E9" stopOpacity="0.65" />
        <stop offset="100%" stopColor="#8AA0E9" stopOpacity="0" />
      </radialGradient>
      <radialGradient id={ids.inkLavenderId} cx="50%" cy="50%" r="50%">
        <stop offset="0%" stopColor="#9A78EB" stopOpacity="0.94" />
        <stop offset="58%" stopColor="#B294F0" stopOpacity="0.58" />
        <stop offset="100%" stopColor="#B294F0" stopOpacity="0" />
      </radialGradient>
      <radialGradient id={ids.inkRoseId} cx="50%" cy="50%" r="50%">
        <stop offset="0%" stopColor="#CF699A" stopOpacity="0.94" />
        <stop offset="58%" stopColor="#D88BAE" stopOpacity="0.58" />
        <stop offset="100%" stopColor="#D88BAE" stopOpacity="0" />
      </radialGradient>
      <radialGradient id={ids.inkAmberId} cx="50%" cy="50%" r="50%">
        <stop offset="0%" stopColor="#EC9F5C" stopOpacity="0.96" />
        <stop offset="58%" stopColor="#EEB780" stopOpacity="0.65" />
        <stop offset="100%" stopColor="#FDE68A" stopOpacity="0" />
      </radialGradient>
    </>
  );
}

function EffortCapsuleInkWashGlyph(props: { readonly ids: ReturnType<typeof useInkWashIds> }) {
  const { ids } = props;
  return (
    <g clipPath={`url(#${ids.glyphClipId})`}>
      <rect x="20" y="18" width="58" height="64" fill={`url(#${ids.inkBaseId})`} />
      <g filter={`url(#${ids.inkMistFilterId})`}>
        <ellipse
          cx="58"
          cy="73"
          rx="28"
          ry="18"
          transform="rotate(-12 58 73)"
          fill={`url(#${ids.inkIndigoId})`}
        />
        <ellipse
          cx="31"
          cy="56"
          rx="24"
          ry="26"
          transform="rotate(15 31 56)"
          fill={`url(#${ids.inkLavenderId})`}
        />
        <ellipse
          cx="43"
          cy="29"
          rx="27"
          ry="18"
          transform="rotate(-18 43 29)"
          fill={`url(#${ids.inkRoseId})`}
        />
        <ellipse
          cx="67"
          cy="28"
          rx="24"
          ry="17"
          transform="rotate(12 67 28)"
          fill={`url(#${ids.inkAmberId})`}
        />
      </g>
    </g>
  );
}

/**
 * Unified CheCode application tile: Ice-Porcelain squircle (`#FFFFFF` -> `#F5F4FC`) with
 * optically centered pure capsule `C` rendered in `ComposerEffortCapsule`'s four-stage
 * Soft Pastel Aurora ink-wash (`#8AA0E9` -> `#B294F0` -> `#D88BAE` -> `#EEB780`).
 */
export function CheAppIcon(props: { readonly className?: string; readonly elevated?: boolean }) {
  const ids = useInkWashIds();

  return (
    <svg
      viewBox="0 0 100 100"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
      className={cn(
        "shrink-0 select-none overflow-visible",
        props.elevated && "drop-shadow-brand-seal dark:drop-shadow-brand-seal-dark",
        props.className,
      )}
    >
      <defs>
        <clipPath id={ids.squircleClipId}>
          <rect x="0" y="0" width="100" height="100" rx="22.5" />
        </clipPath>
        <linearGradient
          id={ids.tileBaseId}
          x1="0"
          y1="0"
          x2="0"
          y2="100"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" stopColor="#FFFFFF" />
          <stop offset="100%" stopColor="#F5F4FC" />
        </linearGradient>
        <radialGradient id={ids.breathCoolId} cx="20%" cy="84%" r="58%">
          <stop offset="0%" stopColor="#BAE6FD" stopOpacity="0.28" />
          <stop offset="100%" stopColor="#BAE6FD" stopOpacity="0" />
        </radialGradient>
        <radialGradient id={ids.breathWarmId} cx="84%" cy="18%" r="58%">
          <stop offset="0%" stopColor="#FBCFE8" stopOpacity="0.24" />
          <stop offset="55%" stopColor="#FDE68A" stopOpacity="0.12" />
          <stop offset="100%" stopColor="#FDE68A" stopOpacity="0" />
        </radialGradient>
        <EffortCapsuleInkWashDefs ids={ids} />
      </defs>

      <g clipPath={`url(#${ids.squircleClipId})`}>
        <rect x="0" y="0" width="100" height="100" fill={`url(#${ids.tileBaseId})`} />
        <rect x="0" y="0" width="100" height="100" fill={`url(#${ids.breathCoolId})`} />
        <rect x="0" y="0" width="100" height="100" fill={`url(#${ids.breathWarmId})`} />
      </g>

      <path d={PURE_C_PATH} transform="translate(0 1.6)" fill="#3F3470" fillOpacity="0.09" />
      <EffortCapsuleInkWashGlyph ids={ids} />

      <rect
        x="1.5"
        y="1.5"
        width="97"
        height="97"
        rx="21"
        fill="none"
        stroke="#FFFFFF"
        strokeOpacity="0.9"
        strokeWidth="1.15"
      />
      <rect
        x="0.6"
        y="0.6"
        width="98.8"
        height="98.8"
        rx="21.9"
        fill="none"
        stroke="#4A3F7A"
        strokeOpacity="0.14"
        strokeWidth="1.2"
      />
    </svg>
  );
}

/**
 * Unboxed navigation brand glyph: tight-cropped EffortCapsule ink-wash `C` for sidebar
 * masthead and standalone headers so the mark scales generously without a tile frame.
 */
export function CheBrandMark(props: { readonly className?: string }) {
  const ids = useInkWashIds();

  return (
    <svg
      viewBox="21 19 56 62"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
      className={cn("shrink-0 select-none overflow-visible", props.className)}
    >
      <defs>
        <EffortCapsuleInkWashDefs ids={ids} />
      </defs>
      <EffortCapsuleInkWashGlyph ids={ids} />
    </svg>
  );
}
