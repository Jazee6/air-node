import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { BoxesIcon, LayoutDashboardIcon, LogOutIcon, ServerIcon, SettingsIcon, UsersIcon } from "lucide-react";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
} from "@/components/ui/sidebar";
import { api, unwrap } from "@/lib/api";
import { m } from "@/paraglide/messages.js";
import { LanguageSwitcher } from "./language-switcher.tsx";

export function AppSidebar() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const logout = useMutation({
    mutationFn: () => unwrap(api.auth.logout.$post()),
    onSettled: async () => {
      queryClient.clear();
      await navigate({ to: "/admin/login" });
    },
  });

  const items = [
    { to: "/admin", label: m.nav_overview(), icon: LayoutDashboardIcon, exact: true },
    { to: "/admin/users", label: m.nav_users(), icon: UsersIcon, exact: false },
    { to: "/admin/nodes", label: m.nav_nodes(), icon: ServerIcon, exact: false },
    { to: "/admin/node-groups", label: m.nav_node_groups(), icon: BoxesIcon, exact: false },
    { to: "/admin/settings", label: m.nav_settings(), icon: SettingsIcon, exact: false },
  ] as const;

  return (
    <Sidebar>
      <SidebarHeader>
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton size="lg" render={<Link to="/admin" />}>
              <span className="font-heading text-base font-semibold">{m.app_name()}</span>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarHeader>
      <SidebarContent>
        <SidebarGroup>
          <SidebarGroupContent>
            <SidebarMenu>
              {items.map((item) => (
                <SidebarMenuItem key={item.to}>
                  <Link to={item.to} activeOptions={{ exact: item.exact }}>
                    {({ isActive }) => (
                      <SidebarMenuButton isActive={isActive} render={<span />}>
                        <item.icon />
                        {item.label}
                      </SidebarMenuButton>
                    )}
                  </Link>
                </SidebarMenuItem>
              ))}
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>
      </SidebarContent>
      <SidebarFooter>
        <SidebarMenu>
          <SidebarMenuItem>
            <LanguageSwitcher />
          </SidebarMenuItem>
          <SidebarMenuItem>
            <SidebarMenuButton disabled={logout.isPending} onClick={() => logout.mutate()}>
              <LogOutIcon />
              {m.logout()}
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarFooter>
    </Sidebar>
  );
}
