import { MOBILE_RELEASES_URL } from "./site";

export type Platform = { os: "mac" | "win" | "linux" | "ios" | "android" };

export function detectPlatform(userAgent: string, maxTouchPoints: number): Platform | null {
  if (/Android/i.test(userAgent)) return { os: "android" };
  if (/iPhone|iPad|iPod/i.test(userAgent)) return { os: "ios" };
  if (/Win/i.test(userAgent)) return { os: "win" };
  if (/Mac/i.test(userAgent)) return { os: maxTouchPoints > 1 ? "ios" : "mac" };
  if (/Linux/i.test(userAgent)) return { os: "linux" };
  return null;
}

export function getMobileStoreUrl(platform: Platform): string | null {
  if (platform.os === "ios" || platform.os === "android") return MOBILE_RELEASES_URL;
  return null;
}
