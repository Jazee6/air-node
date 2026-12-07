import "./styles.css";
import { MutationCache, QueryCache, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider, createRouter } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { Toaster } from "@/components/ui/toast";
import { TooltipProvider } from "@/components/ui/tooltip";
import { adminRewrite } from "./lib/admin-path.ts";
import { ApiError, authStateQuery } from "./lib/api.ts";
import { loadInstanceLocale } from "./lib/i18n.ts";
import { initTheme } from "./lib/theme.ts";
import { getLocale } from "./paraglide/runtime.js";
import { routeTree } from "./routeTree.gen.ts";

/**
 * 登录状态缓存 5 分钟（见 authStateQuery），期间会话可能已过期或被吊销：
 * 任何管理 API 返回 401 时，丢弃缓存的登录状态并回到登录页。
 */
function onApiError(error: unknown) {
  if (!(error instanceof ApiError) || error.status !== 401) return;
  queryClient.removeQueries({ queryKey: authStateQuery.queryKey });
  const path = router.state.location.pathname;
  if (path.startsWith("/admin") && path !== "/admin/login") void router.navigate({ to: "/admin/login" });
}

const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
  queryCache: new QueryCache({ onError: onApiError }),
  mutationCache: new MutationCache({ onError: onApiError }),
});

const router = createRouter({
  routeTree,
  context: { queryClient },
  defaultPreload: "intent",
  defaultPreloadStaleTime: 0,
  rewrite: adminRewrite,
});

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}

initTheme();
await loadInstanceLocale();
document.documentElement.lang = getLocale();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <Toaster>
          <RouterProvider router={router} />
        </Toaster>
      </TooltipProvider>
    </QueryClientProvider>
  </StrictMode>,
);
