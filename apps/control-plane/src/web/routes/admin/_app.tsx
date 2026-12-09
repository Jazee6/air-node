import { Outlet, createFileRoute, redirect } from "@tanstack/react-router";
import { cn } from "cn";
import { useState } from "react";
import { AppSidebar } from "@/components/app-sidebar";
import { GithubIcon } from "@/components/github-icon";
import { PageHeaderSlot } from "@/components/page-header";
import { buttonVariants } from "@/components/ui/button";
import { SidebarInset, SidebarProvider, SidebarTrigger } from "@/components/ui/sidebar";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { authStateQuery } from "@/lib/api";
import { m } from "@/paraglide/messages.js";

const REPOSITORY_URL = "https://github.com/Jazee6/air-node";

export const Route = createFileRoute("/admin/_app")({
  beforeLoad: async ({ context }) => {
    const state = await context.queryClient.fetchQuery(authStateQuery);
    if (!state.initialized) throw redirect({ to: "/setup" });
    if (!state.authenticated) throw redirect({ to: "/admin/login" });
  },
  component: AdminLayout,
});

function AdminLayout() {
  const [headerSlot, setHeaderSlot] = useState<HTMLDivElement | null>(null);
  return (
    <SidebarProvider>
      <AppSidebar />
      <SidebarInset className="min-w-0">
        <header className="sticky top-0 z-10 border-b border-border/60 app-blur">
          <div className="mx-auto flex h-14 w-full max-w-6xl items-center gap-2 px-4 md:px-6">
            <SidebarTrigger className="-ml-1 shrink-0 md:hidden" />
            <div ref={setHeaderSlot} className="flex min-w-0 flex-1 items-center gap-2" />
            <Tooltip>
              <TooltipTrigger
                render={
                  <a
                    href={REPOSITORY_URL}
                    target="_blank"
                    rel="noreferrer"
                    aria-label={m.github_repo()}
                    className={cn(
                      buttonVariants({ variant: "ghost", size: "icon-sm" }),
                      "shrink-0 text-muted-foreground hover:text-foreground",
                    )}
                  />
                }
              >
                <GithubIcon />
              </TooltipTrigger>
              <TooltipContent side="bottom" align="end" className="font-mono">
                {__APP_VERSION__}
              </TooltipContent>
            </Tooltip>
          </div>
        </header>
        <PageHeaderSlot value={headerSlot}>
          <div className="mx-auto flex w-full max-w-6xl min-w-0 flex-1 flex-col gap-6 px-4 py-5 md:px-6 md:py-6">
            <Outlet />
          </div>
        </PageHeaderSlot>
      </SidebarInset>
    </SidebarProvider>
  );
}
