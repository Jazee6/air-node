import * as v from "valibot";

export const LOCALES = ["zh", "en"] as const;
export type Locale = (typeof LOCALES)[number];

export function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export const InstanceSettings = v.object({
  timezone: v.pipe(v.string(), v.check(isValidTimeZone, "invalid_timezone")),
  defaultLocale: v.picklist(LOCALES),
});
export type InstanceSettings = v.InferOutput<typeof InstanceSettings>;

export const DEFAULT_SETTINGS: InstanceSettings = {
  timezone: "Asia/Shanghai",
  defaultLocale: "zh",
};
