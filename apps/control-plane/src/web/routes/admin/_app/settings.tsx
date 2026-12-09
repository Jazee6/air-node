import { Link, Outlet, createFileRoute } from "@tanstack/react-router";
import { BellIcon, FileCodeIcon, RouteIcon, ShieldCheckIcon, ShieldIcon, SlidersHorizontalIcon } from "lucide-react";
import { PageTitle } from "@/components/page-header";
import { buttonVariants } from "@/components/ui/button";
import { pageTitle } from "@/lib/title";
import { m } from "@/paraglide/messages.js";

export const Route = createFileRoute("/admin/_app/settings")({
  head: () => ({ meta: [{ title: pageTitle(m.nav_settings()) }] }),
  component: SettingsLayout,
});

function SettingsLayout() {
  const items = [
    { to: "/admin/settings/general", label: m.settings_general(), icon: SlidersHorizontalIcon },
    { to: "/admin/settings/notifications", label: m.settings_notifications(), icon: BellIcon },
    { to: "/admin/settings/certificates", label: m.settings_certificates(), icon: ShieldCheckIcon },
    { to: "/admin/settings/routing", label: m.settings_routing(), icon: RouteIcon },
    { to: "/admin/settings/templates", label: m.settings_templates(), icon: FileCodeIcon },
    { to: "/admin/settings/security", label: m.settings_security(), icon: ShieldIcon },
  ] as const;

  return (
    <div className="flex min-w-0 flex-col gap-6 md:flex-row md:gap-10">
      <PageTitle>{m.nav_settings()}</PageTitle>
      <nav className="sticky top-14 z-10 -mx-4 -mt-5 flex shrink-0 gap-1 overflow-x-auto border-b border-border/60 px-4 py-2 app-blur [scrollbar-width:none] md:top-20 md:mx-0 md:mt-0 md:w-48 md:flex-col md:self-start md:overflow-visible md:border-b-0 md:bg-transparent md:px-0 md:py-0 md:backdrop-blur-none">
        {items.map((item) => (
          <Link
            key={item.to}
            to={item.to}
            className={buttonVariants({ variant: "ghost", className: "shrink-0 md:justify-start" })}
            activeProps={{ className: "bg-muted font-medium" }}
          >
            <item.icon />
            {item.label}
          </Link>
        ))}
      </nav>
      <div className="flex max-w-3xl min-w-0 flex-1 flex-col gap-8">
        <Outlet />
      </div>
    </div>
  );
}
