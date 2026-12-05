import { type QueryClient, focusManager } from "@tanstack/react-query";

/**
 * 刷新频率随窗口状态变化：窗口聚焦时加快；可见但未聚焦时保持常规频率；页面隐藏时停止轮询
 * （React Query 默认不在后台轮询）。重新聚焦时立即刷新一次已过期的查询。
 */
let focused = typeof document !== "undefined" && document.hasFocus();

export function setupRefresh(queryClient: QueryClient) {
  // React Query 的“聚焦”只跟随页面可见性：可见但未聚焦时仍要按常规频率轮询
  focusManager.setEventListener((setVisible) => {
    const onVisibility = () => setVisible(document.visibilityState === "visible");
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  });
  window.addEventListener("focus", () => {
    focused = true;
    // 刷新已过期的查询，以及按窗口状态轮询的查询：后者在失焦时可能已停止轮询，
    // 只有查询更新后才会重新计算轮询间隔。不取消进行中的请求（切换标签页时可见性事件也会触发刷新）
    void queryClient.refetchQueries(
      {
        type: "active",
        predicate: (q) => q.isStale() || q.observers.some((o) => typeof o.options.refetchInterval === "function"),
      },
      { cancelRefetch: false },
    );
  });
  window.addEventListener("blur", () => {
    focused = false;
  });
}

/** 轮询间隔：窗口聚焦时用 focusedMs，否则用 blurredMs（false 表示不轮询） */
export function pollEvery(focusedMs: number, blurredMs: number | false) {
  return () => (focused ? focusedMs : blurredMs);
}
