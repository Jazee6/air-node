import { IpLimitPolicy, MIN_XRAY_VERSION } from "@airnode/protocol";
import * as v from "valibot";

export { IpLimitPolicy };
export const IP_LIMIT_MIN_SECONDS = 15;
export const IP_LIMIT_MAX_SECONDS = 600;
export const DEFAULT_IP_LIMIT_POLICY: IpLimitPolicy = {
  graceSeconds: 60,
  cooldownSeconds: 60,
};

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

const VERSION_PATTERN = /^v(\d+)\.(\d+)\.(\d+)$/;

/** 比较 vMAJOR.MINOR.PATCH；格式不符时返回 null */
export function compareVersions(a: string, b: string): number | null {
  const pa = VERSION_PATTERN.exec(a);
  const pb = VERSION_PATTERN.exec(b);
  if (!pa || !pb) return null;
  for (let i = 1; i <= 3; i++) {
    const d = Number(pa[i]) - Number(pb[i]);
    if (d !== 0) return Math.sign(d);
  }
  return 0;
}

/** 节点上的 Agent 是否可以升级到 latest（开发构建等无法比较的版本总是可以；不会降级） */
export function agentUpgradable(current: string | null, latest: string | null | undefined): latest is string {
  if (!latest) return false;
  if (!current) return true;
  const cmp = compareVersions(latest, current);
  return cmp === null || cmp > 0;
}

/** Xray 目标版本：vMAJOR.MINOR.PATCH，且不低于最低版本 */
export const XrayVersion = v.pipe(
  v.string(),
  v.trim(),
  v.regex(VERSION_PATTERN, "invalid_xray_version"),
  v.check((s) => (compareVersions(s, MIN_XRAY_VERSION) ?? -1) >= 0, "xray_version_too_old"),
);

/** 新实例的 Xray 目标版本（≥ MIN_XRAY_VERSION，CI 用同一版本做真实程序校验） */
export const DEFAULT_XRAY_VERSION = "v26.11.9";

export const InstanceSettings = v.object({
  timezone: v.pipe(v.string(), v.check(isValidTimeZone, "invalid_timezone")),
  defaultLocale: v.picklist(LOCALES),
  /** 所有节点的 Xray 目标版本：Agent 下载并校验后切换，失败时继续运行当前版本并在 ack 中报错 */
  xrayVersion: XrayVersion,
});
export type InstanceSettings = v.InferOutput<typeof InstanceSettings>;

export const DEFAULT_SETTINGS: InstanceSettings = {
  timezone: "Asia/Shanghai",
  defaultLocale: "zh",
  xrayVersion: DEFAULT_XRAY_VERSION,
};
