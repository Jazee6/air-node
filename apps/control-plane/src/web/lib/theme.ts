import { useSyncExternalStore } from "react";

export type Theme = "light" | "dark" | "system";

const STORAGE_KEY = "airnode-theme";
const listeners = new Set<() => void>();

let current: Theme = readStored();
let mediaListenerBound = false;

function readStored(): Theme {
  try {
    const v = localStorage.getItem(STORAGE_KEY);
    if (v === "light" || v === "dark" || v === "system") return v;
  } catch {
    // 隐私模式或禁用存储
  }
  return "system";
}

function apply(theme: Theme) {
  const dark = theme === "dark" || (theme === "system" && window.matchMedia("(prefers-color-scheme: dark)").matches);
  document.documentElement.classList.toggle("dark", dark);
}

function ensureBound() {
  if (mediaListenerBound || typeof window === "undefined") return;
  mediaListenerBound = true;
  const mq = window.matchMedia("(prefers-color-scheme: dark)");
  mq.addEventListener("change", () => {
    if (current === "system") apply("system");
  });
}

export function initTheme() {
  ensureBound();
  apply(current);
}

export function setTheme(next: Theme) {
  current = next;
  try {
    localStorage.setItem(STORAGE_KEY, next);
  } catch {
    // 忽略写入失败
  }
  ensureBound();
  apply(next);
  for (const fn of listeners) fn();
}

export function useTheme(): Theme {
  return useSyncExternalStore(
    (cb) => {
      ensureBound();
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => current,
  );
}
