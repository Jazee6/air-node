import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import {
  BoxesIcon,
  LayoutDashboardIcon,
  LogOutIcon,
  ServerIcon,
  SettingsIcon,
  SplitIcon,
  UsersIcon,
  WaypointsIcon,
} from "lucide-react";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar,
} from "@/components/ui/sidebar";
import { Spinner } from "@/components/ui/spinner";
import { api, unwrap } from "@/lib/api";
import { m } from "@/paraglide/messages.js";

export function AppSidebar() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { setOpenMobile } = useSidebar();
  const logout = useMutation({
    mutationFn: () => unwrap(api.auth.logout.$post()),
    onSettled: async () => {
      queryClient.clear();
      await navigate({ to: "/admin/login" });
    },
  });

  const groups = [
    {
      label: m.nav_group_management(),
      items: [
        { to: "/admin", label: m.nav_overview(), icon: LayoutDashboardIcon, exact: true },
        { to: "/admin/users", label: m.nav_users(), icon: UsersIcon, exact: false },
      ],
    },
    {
      label: m.nav_group_infrastructure(),
      items: [
        { to: "/admin/nodes", label: m.nav_nodes(), icon: ServerIcon, exact: false },
        { to: "/admin/node-groups", label: m.nav_node_groups(), icon: BoxesIcon, exact: false },
        { to: "/admin/outbounds", label: m.nav_outbounds(), icon: SplitIcon, exact: false },
      ],
    },
    {
      label: m.nav_group_system(),
      items: [{ to: "/admin/settings", label: m.nav_settings(), icon: SettingsIcon, exact: false }],
    },
  ] as const;

  const closeMobile = () => setOpenMobile(false);

  return (
    <Sidebar>
      <SidebarHeader>
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton size="lg" render={<Link to="/admin" onClick={closeMobile} />}>
              <div className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-primary text-primary-foreground">
                <WaypointsIcon className="size-4" />
              </div>
              <span className="truncate font-heading text-base font-semibold tracking-tight">{m.app_name()}</span>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarHeader>
      <SidebarContent>
        {groups.map((group) => (
          <SidebarGroup key={group.label}>
            <SidebarGroupLabel>{group.label}</SidebarGroupLabel>
            <SidebarGroupContent>
              <SidebarMenu>
                {group.items.map((item) => (
                  <SidebarMenuItem key={item.to}>
                    <Link to={item.to} activeOptions={{ exact: item.exact }} onClick={closeMobile}>
                      {({ isActive }) => (
                        <SidebarMenuButton isActive={isActive} render={<span />}>
                          <item.icon />
                          <span>{item.label}</span>
                        </SidebarMenuButton>
                      )}
                    </Link>
                  </SidebarMenuItem>
                ))}
              </SidebarMenu>
            </SidebarGroupContent>
          </SidebarGroup>
        ))}
      </SidebarContent>
      <SidebarFooter>
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton disabled={logout.isPending} onClick={() => logout.mutate()}>
              {logout.isPending ? <Spinner /> : <LogOutIcon />}
              <span>{m.logout()}</span>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarFooter>
    </Sidebar>
  );
}
