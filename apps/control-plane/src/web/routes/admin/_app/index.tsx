import { useQuery } from "@tanstack/react-query";
import { Link, createFileRoute } from "@tanstack/react-router";
import { CalendarClockIcon, GaugeIcon, ServerIcon } from "lucide-react";
import type { ReactNode } from "react";
import { QueryError } from "@/components/query-error";
import { StatCard } from "@/components/stat-card";
import { UsageTrendCard } from "@/components/usage-trend";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Progress } from "@/components/ui/progress";
import { Skeleton } from "@/components/ui/skeleton";
import { formatBytes, formatDateTime } from "@/lib/format";
import { type Overview, overviewQuery } from "@/lib/usage";
import { m } from "@/paraglide/messages.js";
import { pageTitle } from "@/lib/title";
import { PageTitle } from "@/components/page-header";

export const Route = createFileRoute("/admin/_app/")({
  head: () => ({ meta: [{ title: pageTitle(m.nav_overview()) }] }),
  component: OverviewPage,
});

function OverviewPage() {
  return (
    <>
      <PageTitle>{m.nav_overview()}</PageTitle>
      <OverviewContent />
    </>
  );
}

function OverviewContent() {
  const { data, isError, refetch } = useQuery(overviewQuery);

  if (isError) return <QueryError onRetry={() => void refetch()} className="flex-1" />;
  if (!data) {
    return (
      <div className="flex flex-col gap-4">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <Skeleton className="h-20" />
          <Skeleton className="h-20" />
          <Skeleton className="h-20" />
        </div>
        <Skeleton className="h-64 w-full" />
      </div>
    );
  }
  if (data.nodes.total === 0) {
    return (
      <Empty className="flex-1">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <ServerIcon />
          </EmptyMedia>
          <EmptyTitle>{m.overview_empty_title()}</EmptyTitle>
        </EmptyHeader>
        <Button nativeButton={false} render={<Link to="/admin/nodes" />}>
          {m.node_add()}
        </Button>
      </Empty>
    );
  }
  return (
    <div className="flex min-w-0 flex-col gap-6">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <StatCard title={m.overview_nodes_online()} value={`${data.nodes.online} / ${data.nodes.enrolled}`} />
        <StatCard
          title={m.overview_today()}
          value={formatBytes(data.today.rawBytes)}
          detail={m.overview_today_billed({ bytes: formatBytes(data.today.billedBytes) })}
        />
        <StatCard title={m.overview_users_active()} value={`${data.users.active} / ${data.users.total}`} />
      </div>
      <UsageTrendCard title={m.usage_trend_all()} scope={{}} metric="raw" />
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <UserListCard title={m.overview_near_quota()} icon={<GaugeIcon />} users={data.nearQuota}>
          {(u) => (
            <Progress value={Math.min(100, (u.usageBytes / Math.max(1, u.quotaBytes ?? 1)) * 100)} className="w-28" />
          )}
        </UserListCard>
        <UserListCard title={m.overview_near_expiry()} icon={<CalendarClockIcon />} users={data.nearExpiry}>
          {(u) => <span className="text-muted-foreground tabular-nums">{formatDateTime(u.expiresAt)}</span>}
        </UserListCard>
      </div>
    </div>
  );
}

type OverviewUser = Overview["nearQuota"][number];

function UserListCard({
  title,
  icon,
  users,
  children,
}: {
  title: string;
  icon: ReactNode;
  users: OverviewUser[];
  children: (u: OverviewUser) => ReactNode;
}) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>{title}</CardTitle>
      </CardHeader>
      <CardContent>
        {users.length === 0 ? (
          <Empty className="p-4">
            <EmptyHeader>
              <EmptyMedia variant="icon">{icon}</EmptyMedia>
              <EmptyTitle className="text-sm">{m.overview_none()}</EmptyTitle>
            </EmptyHeader>
          </Empty>
        ) : (
          <ul className="flex flex-col text-sm">
            {users.map((u) => (
              <li key={u.id} className="flex items-center justify-between gap-4 border-b py-2 last:border-b-0">
                <Link
                  to="/admin/users/$userId"
                  params={{ userId: u.id }}
                  className="truncate font-medium hover:underline"
                >
                  {u.name}
                </Link>
                {children(u)}
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}
