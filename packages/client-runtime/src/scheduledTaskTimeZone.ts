import * as DateTime from "effect/DateTime";

const MAX_CACHED_TIME_ZONE_FORMATS = 32;
const timeZoneFormats = new Map<string, Intl.DateTimeFormat>();

function getTimeZoneFormat(
  timeZone: string,
  timeZoneName: "short" | "shortGeneric",
): Intl.DateTimeFormat {
  const key = `${timeZone}\0${timeZoneName}`;
  let formatter = timeZoneFormats.get(key);
  if (formatter !== undefined) return formatter;
  formatter = new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName });
  if (timeZoneFormats.size >= MAX_CACHED_TIME_ZONE_FORMATS) {
    const oldest = timeZoneFormats.keys().next().value;
    if (oldest !== undefined) timeZoneFormats.delete(oldest);
  }
  timeZoneFormats.set(key, formatter);
  return formatter;
}

/**
 * Short label for the server zone a fixed-time schedule runs in. With a run time it names
 * that instant's offset (PST/PDT); without one it uses the generic name (PT).
 */
export function scheduleTimeZoneLabel(
  timeZone: string | undefined,
  runAt?: string | null,
): string | undefined {
  if (timeZone === undefined) return undefined;
  if (timeZone === "Etc/UTC" || timeZone === "UTC" || timeZone === "GMT") return "UTC";
  try {
    return getTimeZoneFormat(timeZone, runAt ? "short" : "shortGeneric")
      .formatToParts(runAt ? DateTime.toEpochMillis(DateTime.makeUnsafe(runAt)) : undefined)
      .find((part) => part.type === "timeZoneName")?.value;
  } catch {
    return undefined;
  }
}
