import type { SVGProps } from "react";

export function CheWordmark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...props} viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
      <path
        d="M14 5.25H8.75C6.40279 5.25 4.5 7.15279 4.5 9.5V14.5C4.5 16.8472 6.40279 18.75 8.75 18.75H14"
        stroke="currentColor"
        strokeWidth="2.75"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M16.75 7.6C17.05 10.45 18.15 11.7 21.15 12C18.15 12.3 17.05 13.55 16.75 16.4C16.45 13.55 15.35 12.3 12.35 12C15.35 11.7 16.45 10.45 16.75 7.6Z"
        fill="currentColor"
      />
    </svg>
  );
}

export { CheWordmark as CheCodeWordmark };
