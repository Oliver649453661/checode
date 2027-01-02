import { useSyncExternalStore } from "react";

const EMPTY_PROBE_COOLDOWN_MS = 60_000;
const emptyLocales: readonly string[] = [];
let locales = emptyLocales;
let probe: Promise<void> | undefined;
let probedEmpty = false;
let lastEmptyProbeAt = 0;
const listeners = new Set<() => void>();

export function readAppleSpeechLocales() {
  return locales;
}

export function supportsAppleSpeechLocale(available: readonly string[], locale: string) {
  const language = locale.toLowerCase().split("-")[0];
  return available.some((candidate) => candidate.toLowerCase().split("-")[0] === language);
}

export function resolveAppleSpeechLocale(
  available: readonly string[],
  preference: string,
  system: readonly string[],
) {
  if (supportsAppleSpeechLocale(available, preference)) return preference;
  return system.find((locale) => supportsAppleSpeechLocale(available, locale)) ?? system[0];
}

function probeLocales() {
  const appleSpeech = typeof window === "undefined" ? undefined : window.desktopBridge?.appleSpeech;
  if (!appleSpeech || locales.length > 0 || probe) return;
  if (probedEmpty && Date.now() - lastEmptyProbeAt < EMPTY_PROBE_COOLDOWN_MS) return;
  probe = appleSpeech
    .supportedLocales()
    .then((value) => {
      if (value.length === 0) {
        probedEmpty = true;
        lastEmptyProbeAt = Date.now();
        return;
      }
      probedEmpty = false;
      locales = value;
      listeners.forEach((notify) => notify());
    })
    .catch(() => {
      probedEmpty = true;
      lastEmptyProbeAt = Date.now();
    })
    .finally(() => {
      probe = undefined;
    });
}

function subscribe(listener: () => void) {
  if (typeof window === "undefined" || !window.desktopBridge?.appleSpeech) {
    return () => {};
  }
  if (listeners.size === 0) window.addEventListener("focus", probeLocales);
  listeners.add(listener);
  probeLocales();
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) window.removeEventListener("focus", probeLocales);
  };
}

/** Apple Speech runs only in the desktop app on macOS 26 or later. */
export function useAppleSpeechLocales() {
  return useSyncExternalStore(subscribe, readAppleSpeechLocales, () => emptyLocales);
}
