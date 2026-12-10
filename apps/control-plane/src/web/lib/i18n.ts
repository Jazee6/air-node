import { LOCALES, type Locale } from "../../shared/settings.ts";
import { defineCustomClientStrategy, setLocale } from "../paraglide/runtime.js";

const USER_LOCALE_KEY = "airnode-locale";
const isLocale = (v: unknown): v is Locale => (LOCALES as readonly unknown[]).includes(v);

let instanceLocale: Locale | undefined;
let explicitChange = false;

/**
 * 语言选择顺序：用户手动选择 → 实例默认语言 → 浏览器语言 → en。
 *
 * 不使用 Paraglide 内置的 localStorage 策略：它会把首次解析出的语言写回存储，
 * 之后修改实例默认语言就再也不会生效。这里只在用户主动切换时才保存。
 */
defineCustomClientStrategy("custom-user", {
  getLocale: () => {
    try {
      const stored = localStorage.getItem(USER_LOCALE_KEY);
      return isLocale(stored) ? stored : undefined;
    } catch {
      return undefined;
    }
  },
  setLocale: (locale) => {
    if (!explicitChange) return;
    try {
      localStorage.setItem(USER_LOCALE_KEY, locale);
    } catch {
      // 存储不可用时只影响本次会话
    }
  },
});

defineCustomClientStrategy("custom-instance", {
  getLocale: () => instanceLocale,
  setLocale: () => {},
});

/** 用户主动切换语言：保存偏好并重新加载页面 */
export function chooseLocale(locale: Locale) {
  explicitChange = true;
  void setLocale(locale);
}

export async function loadInstanceLocale() {
  // 用户已手动选择过语言时（custom-user 优先于 custom-instance），无需在首屏阻塞等待实例默认语言
  try {
    const stored = localStorage.getItem(USER_LOCALE_KEY);
    if (isLocale(stored)) return;
  } catch {
    // 忽略存储异常，继续拉取实例默认语言
  }
  try {
    const res = await fetch("/api/public/settings");
    if (!res.ok) return;
    const { defaultLocale } = (await res.json()) as { defaultLocale: unknown };
    if (isLocale(defaultLocale)) instanceLocale = defaultLocale;
  } catch {
    // 读不到时退回浏览器语言
  }
}
