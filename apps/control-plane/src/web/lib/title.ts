import { m } from "@/paraglide/messages.js";

/** 页面标题：“页面 · AirNode” */
export function pageTitle(page?: string): string {
  return page ? `${page} · ${m.app_name()}` : m.app_name();
}
