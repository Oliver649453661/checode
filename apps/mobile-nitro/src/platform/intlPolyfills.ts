// Hermes has no Intl.Locale, Intl.DisplayNames or Intl.PluralRules; without them gt-i18n can't
// pick plural branches and shared work-log summaries render as raw ICU ("{count, plural, ...}").
// Use forced installers for APIs absent in Nitro's Hermes build. The conditional installers
// run locale matching against the full supported-locale list before installing the same APIs.
import "@formatjs/intl-getcanonicallocales/polyfill";
import "@formatjs/intl-locale/polyfill";
import "@formatjs/intl-displaynames/polyfill-force";
import "@formatjs/intl-displaynames/locale-data/en";
import "@formatjs/intl-pluralrules/polyfill-force";
import "@formatjs/intl-pluralrules/locale-data/en";
import "@formatjs/intl-pluralrules/locale-data/zh";
import { Platform } from "nitro-ui-core";

import { markStartupPhase } from "./startupTrace.ts";

// The plural polyfill runs decimal arithmetic on every select; memoize by resolved options + value.
const selectPlural = Intl.PluralRules.prototype.select;
const rulesKeys = new WeakMap<Intl.PluralRules, string>();
const categoriesByRules = new Map<string, Map<number, Intl.LDMLPluralRule>>();
Intl.PluralRules.prototype.select = function (this: Intl.PluralRules, value: number) {
  if (typeof value !== "number") return selectPlural.call(this, value);
  let key = rulesKeys.get(this);
  if (key === undefined) {
    key = JSON.stringify(this.resolvedOptions());
    rulesKeys.set(this, key);
  }
  let categories = categoriesByRules.get(key);
  if (!categories || categories.size > 1000) {
    categories = new Map();
    categoriesByRules.set(key, categories);
  }
  const cached = categories.get(value);
  if (cached !== undefined) return cached;
  const category = selectPlural.call(this, value);
  categories.set(value, category);
  return category;
};

// Hermes on Android builds a fresh JNI collator/formatter per call; cache shared instances.
if (Platform.OS === "android") {
  const collator = new Intl.Collator();
  const localeCompare = String.prototype.localeCompare;
  // oxlint-disable-next-line no-extend-native -- Hermes Android builds a new JNI collator per call; share one default collator
  String.prototype.localeCompare = function (
    this: string,
    that: string,
    locales?: Intl.LocalesArgument,
    options?: Intl.CollatorOptions,
  ) {
    return locales === undefined && options === undefined
      ? collator.compare(this, that)
      : localeCompare.call(this, that, locales, options);
  };

  const dateFields = ["weekday", "year", "month", "day"] as const;
  const timeFields = ["dayPeriod", "hour", "minute", "second", "fractionalSecondDigits"] as const;
  const formatters = new Map<string, Intl.DateTimeFormat>();
  const cachedDateMethod = (
    native: (locales?: Intl.LocalesArgument, options?: Intl.DateTimeFormatOptions) => string,
    required: "any" | "date" | "time",
    defaults: "all" | "date" | "time",
  ) =>
    function (this: Date, locales?: Intl.LocalesArgument, options?: Intl.DateTimeFormatOptions) {
      if (
        (options != null && Object.getPrototypeOf(options) !== Object.prototype) ||
        (required === "date" && options?.timeStyle !== undefined) ||
        (required === "time" && options?.dateStyle !== undefined) ||
        (options?.timeZone === undefined &&
          (options?.timeZoneName !== undefined ||
            options?.timeStyle === "full" ||
            options?.timeStyle === "long")) ||
        Number.isNaN(this.getTime())
      )
        return native.call(this, locales, options);
      const local = options?.timeZone === undefined;
      const key = JSON.stringify([
        required,
        defaults,
        typeof locales === "object" ? [locales].flat().map(String) : locales,
        options,
      ]);
      let formatter = formatters.get(key);
      if (!formatter) {
        const has = (fields: ReadonlyArray<keyof Intl.DateTimeFormatOptions>) =>
          fields.some((field) => options?.[field] !== undefined);
        const needsDefaults =
          options?.dateStyle === undefined &&
          options?.timeStyle === undefined &&
          !(required !== "time" && has(dateFields)) &&
          !(required !== "date" && has(timeFields));
        formatter = new Intl.DateTimeFormat(locales, {
          ...options,
          ...(local ? { timeZone: "UTC" } : {}),
          ...(needsDefaults && defaults !== "time"
            ? { year: "numeric", month: "numeric", day: "numeric" }
            : {}),
          ...(needsDefaults && defaults !== "date"
            ? { hour: "numeric", minute: "numeric", second: "numeric" }
            : {}),
        });
        formatters.set(key, formatter);
      }
      return formatter.format(
        local ? new Date(this.getTime() - this.getTimezoneOffset() * 60_000) : this,
      );
    };
  // oxlint-disable-next-line no-extend-native -- Hermes Android builds a new JNI formatter per call; share cached formatters
  Date.prototype.toLocaleString = cachedDateMethod(Date.prototype.toLocaleString, "any", "all");
  // oxlint-disable-next-line no-extend-native -- Hermes Android builds a new JNI formatter per call; share cached formatters
  Date.prototype.toLocaleDateString = cachedDateMethod(
    Date.prototype.toLocaleDateString,
    "date",
    "date",
  );
  // oxlint-disable-next-line no-extend-native -- Hermes Android builds a new JNI formatter per call; share cached formatters
  Date.prototype.toLocaleTimeString = cachedDateMethod(
    Date.prototype.toLocaleTimeString,
    "time",
    "time",
  );
}

markStartupPhase("Intl polyfills installed");
