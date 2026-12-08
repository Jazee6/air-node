import { useQuery } from "@tanstack/react-query";
import { Link, createFileRoute } from "@tanstack/react-router";
import type { ColumnDef } from "@tanstack/react-table";
import { ArrowLeftIcon, ExternalLinkIcon, PencilIcon, RefreshCwIcon, ShieldAlertIcon, UserXIcon } from "lucide-react";
import { useState } from "react";
import { DataTable } from "@/components/data-table";
import { NodeStatusBadge } from "@/components/node-status-badge";
import { QueryError } from "@/components/query-error";
import { StatCard } from "@/components/stat-card";
import { UsageTrendCard } from "@/components/usage-trend";
import { UserDialog } from "@/components/user-dialogs";
import { UserStatusBadge } from "@/components/user-status-badge";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { ApiError } from "@/lib/api";
import { formatBytes, formatDateTime } from "@/lib/format";
import { type UserLive, userLiveQuery, userQuery } from "@/lib/usage";
import { type UserItem, portalUrl } from "@/lib/users";
import { m } from "@/paraglide/messages.js";
import { pageTitle } from "@/lib/title";
import { PageHeader } from "@/components/page-header";

export const Route = createFileRoute("/admin/_app/users/$userId")({
  head: () => ({ meta: [{ title: pageTitle(m.nav_users()) }] }),
  component: UserDetailPage,
});

function UserDetailPage() {
  const { userId } = Route.useParams();
  const { data, isError, error, refetch } = useQuery(userQuery(userId));

  if (error instanceof ApiError && error.status === 404) {
    return (
      <Empty className="flex-1">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <UserXIcon />
          </EmptyMedia>
          <EmptyTitle>{m.user_not_found()}</EmptyTitle>
        </EmptyHeader>
        <Button variant="outline" nativeButton={false} render={<Link to="/admin/users" />}>
          {m.back()}
        </Button>
      </Empty>
    );
  }
  if (isError) return <QueryError onRetry={() => void refetch()} className="flex-1" />;
  if (!data) {
    return (
      <div className="flex flex-col gap-4">
        <PageHeader>
          <Skeleton className="h-5 w-40" />
        </PageHeader>
        <Skeleton className="h-20 w-full" />
        <Skeleton className="h-64 w-full" />
      </div>
    );
  }
  return <UserView user={data} />;
}

function UserView({ user }: { user: UserItem }) {
  const [editing, setEditing] = useState(false);
  const live = useQuery(userLiveQuery(user.id));
  const liveBytes = live.data?.liveBytes ?? 0;
  const quota = user.quotaBytes === null ? m.user_quota_unlimited() : formatBytes(user.quotaBytes);

  return (
    <div className="flex min-w-0 flex-col gap-6">
      <PageHeader>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={m.back()}
          nativeButton={false}
          render={<Link to="/admin/users" />}
        >
          <ArrowLeftIcon />
        </Button>
        <h1 className="truncate font-heading text-base font-semibold">{user.name}</h1>
        <UserStatusBadge status={user.status} />
      </PageHeader>
      <div className="flex flex-wrap justify-end gap-2">
        <Button
          variant="outline"
          nativeButton={false}
          render={<a href={portalUrl(user.subscriptionToken)} target="_blank" rel="noreferrer" />}
        >
          <ExternalLinkIcon />
          {m.user_open_portal()}
        </Button>
        <Button variant="outline" onClick={() => setEditing(true)}>
          <PencilIcon />
          {m.user_edit()}
        </Button>
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard
          title={m.user_usage()}
          value={`${formatBytes(user.usageBytes)} / ${quota}`}
          detail={
            live.data && liveBytes > 0
              ? m.user_usage_with_live({ bytes: formatBytes(user.usageBytes + liveBytes) })
              : undefined
          }
        />
        <StatCard
          title={m.user_max_online_ips()}
          value={user.maxOnlineIps === null ? m.user_quota_unlimited() : String(user.maxOnlineIps)}
        />
        <StatCard title={m.user_expires_at()} value={user.expiresAt ? formatDateTime(user.expiresAt) : m.never()} />
        <StatCard title={m.portal_next_reset()} value={user.period.end ? formatDateTime(user.period.end) : m.never()} />
      </div>

      {live.data && live.data.nodes.some((n) => n.ipLimitCooldown !== null) && (
        <Alert>
          <ShieldAlertIcon />
          <AlertTitle>{m.user_ip_limit_cooldown_title()}</AlertTitle>
          <AlertDescription>
            {live.data.nodes
              .filter((n) => n.ipLimitCooldown !== null)
              .map((n) => (
                <p key={n.id}>
                  <Link to="/admin/nodes/$nodeId" params={{ nodeId: n.id }} className="font-medium hover:underline">
                    {n.name}
                  </Link>
                  {": "}
                  {m.user_ip_limit_cooldown_detail({
                    active: String(n.ipLimitCooldown!.activeIps),
                    limit: String(n.ipLimitCooldown!.limit),
                    until: formatDateTime(n.ipLimitCooldown!.until),
                  })}
                </p>
              ))}
          </AlertDescription>
        </Alert>
      )}

      <section className="flex min-w-0 flex-col gap-3">
        <div className="flex items-center justify-between gap-2">
          <h2 className="font-heading text-base font-semibold">{m.user_nodes_live()}</h2>
          <Button variant="outline" size="sm" disabled={live.isFetching} onClick={() => void live.refetch()}>
            {live.isFetching ? <Spinner /> : <RefreshCwIcon />}
            {m.refresh()}
          </Button>
        </div>
        {live.isError ? (
          <QueryError onRetry={() => void live.refetch()} className="border" />
        ) : live.data ? (
          <LiveTable nodes={live.data.nodes} />
        ) : (
          <Skeleton className="h-24 w-full" />
        )}
      </section>

      <UsageTrendCard title={m.usage_trend_user()} scope={{ userId: user.id }} metric="billed" />

      <UserDialog user={user} open={editing} onOpenChange={setEditing} />
    </div>
  );
}

function LiveTable({ nodes }: { nodes: UserLive["nodes"] }) {
  const columns: ColumnDef<UserLive["nodes"][number]>[] = [
    {
      accessorKey: "name",
      header: m.name(),
      cell: ({ row }) => (
        <Link to="/admin/nodes/$nodeId" params={{ nodeId: row.original.id }} className="font-medium hover:underline">
          {row.original.name}
        </Link>
      ),
    },
    {
      id: "online",
      header: m.node_status(),
      cell: ({ row }) => <NodeStatusBadge state={row.original.online ? "online" : "offline"} />,
    },
    {
      id: "ips",
      header: m.node_online_ips(),
      cell: ({ row }) => {
        const cooldown = row.original.ipLimitCooldown;
        return (
          <div className="flex flex-wrap items-center gap-2">
            <span>{row.original.onlineIps ?? "—"}</span>
            {cooldown && (
              <Badge variant="warning">
                {m.user_ip_limit_cooldown_badge()} ·{" "}
                {m.user_ip_limit_cooldown_detail({
                  active: String(cooldown.activeIps),
                  limit: String(cooldown.limit),
                  until: formatDateTime(cooldown.until),
                })}
              </Badge>
            )}
          </div>
        );
      },
    },
    {
      id: "live",
      header: m.user_live_usage(),
      cell: ({ row }) => (row.original.liveBytes === null ? "—" : formatBytes(row.original.liveBytes)),
    },
  ];
  return <DataTable columns={columns} data={nodes} />;
}
