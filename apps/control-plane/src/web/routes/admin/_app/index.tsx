import { useQuery } from "@tanstack/react-query";
import { Link, createFileRoute } from "@tanstack/react-router";
import { AlertTriangleIcon, CalendarClockIcon, GaugeIcon, PlusIcon, ServerIcon } from "lucide-react";
import type { ReactNode } from "react";
import { agentReleaseQuery } from "@/components/agent-upgrade";
import { PageTitle } from "@/components/page-header";
import { QueryError } from "@/components/query-error";
import { StatCard } from "@/components/stat-card";
import { UsageTrendCard } from "@/components/usage-trend";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Empty, EmptyContent, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Progress } from "@/components/ui/progress";
import { Skeleton } from "@/components/ui/skeleton";
import { formatBytes, formatDateTime } from "@/lib/format";
import { pageTitle } from "@/lib/title";
import { type Overview, overviewQuery } from "@/lib/usage";
import { m } from "@/paraglide/messages.js";
import { agentUpgradable } from "../../../../shared/settings.ts";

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

type AttentionIssue = Overview["attentionNodes"][number]["issues"][number] | "agent_upgradable";

function issueBadge(issue: AttentionIssue, latestVersion?: string | null) {
  switch (issue) {
    case "apply_failed":
      return <Badge variant="destructive">{m.overview_issue_apply_failed()}</Badge>;
    case "cert_failed":
      return <Badge variant="destructive">{m.overview_issue_cert_failed()}</Badge>;
    case "over_cap":
      return <Badge variant="destructive">{m.overview_issue_over_cap()}</Badge>;
    case "offline":
      return <Badge variant="destructive">{m.overview_issue_offline()}</Badge>;
    case "pending":
      return <Badge variant="warning">{m.overview_issue_pending()}</Badge>;
    case "agent_upgradable":
      return <Badge variant="secondary">{m.overview_issue_agent_upgradable({ version: latestVersion ?? "" })}</Badge>;
  }
}

function OverviewContent() {
  const { data, isError, refetch } = useQuery(overviewQuery);
  const { data: release } = useQuery({ ...agentReleaseQuery, enabled: Boolean(data && data.nodes.enrolled > 0) });

  if (isError) return <QueryError onRetry={() => void refetch()} className="flex-1" />;
  if (!data) {
    return (
      <div className="flex flex-col gap-5">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <Skeleton className="h-24 rounded-xl" />
          <Skeleton className="h-24 rounded-xl" />
          <Skeleton className="h-24 rounded-xl" />
        </div>
        <Skeleton className="h-64 w-full rounded-xl" />
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          <Skeleton className="h-40 rounded-xl" />
          <Skeleton className="h-40 rounded-xl" />
        </div>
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
        <EmptyContent>
          <Button nativeButton={false} render={<Link to="/admin/nodes" />}>
            <PlusIcon />
            {m.node_add()}
          </Button>
        </EmptyContent>
      </Empty>
    );
  }

  // 合并后端聚合的节点异常与前端缓存的 Agent 可升级状态
  const latestVersion = release?.version ?? null;
  const attentionMap = new Map<string, { id: string; name: string; issues: AttentionIssue[] }>();
  for (const node of data.attentionNodes) {
    attentionMap.set(node.id, { id: node.id, name: node.name, issues: [...node.issues] });
  }
  if (latestVersion) {
    for (const node of data.onlineNodeVersions) {
      if (agentUpgradable(node.agentVersion, latestVersion)) {
        const existing = attentionMap.get(node.id);
        if (existing) existing.issues.push("agent_upgradable");
        else attentionMap.set(node.id, { id: node.id, name: node.name, issues: ["agent_upgradable"] });
      }
    }
  }
  const attentionNodes = [...attentionMap.values()];

  return (
    <div className="flex min-w-0 flex-col gap-6">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <StatCard
          title={m.overview_nodes_online()}
          value={`${data.nodes.online} / ${data.nodes.enrolled}`}
          to="/admin/nodes"
        />
        <StatCard
          title={m.overview_today()}
          value={formatBytes(data.today.rawBytes)}
          detail={m.overview_today_billed({ bytes: formatBytes(data.today.billedBytes) })}
        />
        <StatCard
          title={m.overview_users_active()}
          value={`${data.users.active} / ${data.users.total}`}
          to="/admin/users"
        />
      </div>

      {attentionNodes.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <AlertTriangleIcon className="size-4 text-warning" />
              {m.overview_attention()}
              <Badge variant="secondary" className="tabular-nums">
                {attentionNodes.length}
              </Badge>
            </CardTitle>
          </CardHeader>
          <CardContent>
            <ul className="flex flex-col text-sm">
              {attentionNodes.map((node) => (
                <li
                  key={node.id}
                  className="flex flex-wrap items-center justify-between gap-2 border-b py-2.5 first:pt-0 last:border-b-0 last:pb-0"
                >
                  <Link
                    to="/admin/nodes/$nodeId"
                    params={{ nodeId: node.id }}
                    className="truncate font-medium hover:underline"
                  >
                    {node.name}
                  </Link>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {node.issues.map((issue) => (
                      <span key={issue}>{issueBadge(issue, latestVersion)}</span>
                    ))}
                  </div>
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
      )}

      <UsageTrendCard title={m.usage_trend_all()} scope={{}} metric="raw" />

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <UserListCard title={m.overview_near_quota()} icon={<GaugeIcon />} users={data.nearQuota}>
          {(u) => {
            const pct = u.quotaBytes === 0 ? 100 : Math.min(100, (u.usageBytes / Math.max(1, u.quotaBytes ?? 1)) * 100);
            return (
              <div className="flex shrink-0 items-center gap-3">
                <span className="text-xs text-muted-foreground tabular-nums">
                  {formatBytes(u.usageBytes)} / {formatBytes(u.quotaBytes ?? 0)}
                </span>
                <Progress value={pct} className="w-20" />
              </div>
            );
          }}
        </UserListCard>
        <UserListCard title={m.overview_near_expiry()} icon={<CalendarClockIcon />} users={data.nearExpiry}>
          {(u) => (
            <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{formatDateTime(u.expiresAt)}</span>
          )}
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
          <Empty className="py-4">
            <EmptyHeader>
              <EmptyMedia variant="icon">{icon}</EmptyMedia>
              <EmptyTitle className="text-sm font-normal text-muted-foreground">{m.overview_none()}</EmptyTitle>
            </EmptyHeader>
          </Empty>
        ) : (
          <ul className="flex flex-col text-sm">
            {users.map((u) => (
              <li
                key={u.id}
                className="flex items-center justify-between gap-4 border-b py-2.5 first:pt-0 last:border-b-0 last:pb-0"
              >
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
