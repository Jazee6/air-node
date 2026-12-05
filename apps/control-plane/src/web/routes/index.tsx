import { createFileRoute, notFound, redirect } from "@tanstack/react-router";
import { adminPath } from "@/lib/admin-path";

export const Route = createFileRoute("/")({
  beforeLoad: () => {
    // 不是经管理路径打开的页面不知道管理界面在哪里（ADR-0008）
    if (!adminPath) throw notFound();
    throw redirect({ to: "/admin" });
  },
});
