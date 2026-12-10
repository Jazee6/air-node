import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, createFileRoute, useNavigate } from "@tanstack/react-router";
import type { ColumnDef } from "@tanstack/react-table";
import {
  ArrowLeftIcon,
  BanIcon,
  CheckCircle2Icon,
  ExternalLinkIcon,
  MoreHorizontalIcon,
  PencilIcon,
  RefreshCwIcon,
  RotateCcwKeyIcon,
  ShieldAlertIcon,
  Trash2Icon,
  UserXIcon,
} from "lucide-react";
import { useState } from "react";
import { ConfirmAction } from "@/components/confirm-action";
import { CopyButton } from "@/components/copy-field";
import { DataTable } from "@/components/data-table";
import { NodeStatusBadge } from "@/components/node-status-badge";
import { PageHeader } from "@/components/page-header";
import { QueryError } from "@/components/query-error";
import { StatCard } from "@/components/stat-card";
import { UsageTrendCard } from "@/components/usage-trend";
import { UserDialog } from "@/components/user-dialogs";
import { UserStatusBadge } from "@/components/user-status-badge";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Empty, EmptyContent, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { toast } from "@/components/ui/toast";
import { ApiError, api, unwrap } from "@/lib/api";
import { runUserBatch } from "@/lib/batch";
import { formatBytes, formatDateTime } from "@/lib/format";
import { pageTitle } from "@/lib/title";
import { type UserLive, userLiveQuery, userQuery } from "@/lib/usage";
import { type UserItem, nodeGroupsQuery, portalUrl, subscriptionUrl } from "@/lib/users";
import { m } from "@/paraglide/messages.js";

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
        <EmptyContent>
          <Button variant="outline" nativeButton={false} render={<Link to="/admin/users" />}>
            {m.back()}
          </Button>
        </EmptyContent>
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
        <Skeleton className="h-24 w-full rounded-xl" />
        <Skeleton className="h-64 w-full rounded-xl" />
      </div>
    );
  }
  return <UserView user={data} />;
}

function UserView({ user }: { user: UserItem }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const live = useQuery(userLiveQuery(user.id));
  const groups = useQuery(nodeGroupsQuery);
  const liveBytes = live.data?.liveBytes ?? 0;
  const quota = user.quotaBytes === null ? m.user_quota_unlimited() : formatBytes(user.quotaBytes);
  const groupNames = new Map((groups.data ?? []).map((g) => [g.id, g.name]));

  const toggleDisabled = useMutation({
    mutationFn: () => runUserBatch([user.id], { type: user.disabled ? "enable" : "disable" }),
    onSuccess: async (res) => {
      await queryClient.invalidateQueries({ queryKey: ["admin"] });
      if (res.failed.length === 0) {
        toast.add({ type: "success", title: user.disabled ? m.user_enabled() : m.user_disabled_done() });
      } else {
        toast.add({
          type: res.succeeded.length > 0 ? "warning" : "error",
          title:
            res.succeeded.length > 0
              ? m.batch_partial({ succeeded: String(res.succeeded.length), failed: String(res.failed.length) })
              : m.error_generic(),
        });
      }
    },
    onError: () => toast.add({ type: "error", title: m.error_generic() }),
  });

  const resetToken = useMutation({
    mutationFn: () => unwrap(api.admin.users[":id"]["reset-token"].$post({ param: { id: user.id } })),
    onSuccess: async () => {
      toast.add({ type: "success", title: m.user_token_reset_done() });
      await queryClient.invalidateQueries({ queryKey: ["admin"] });
    },
    onError: () => toast.add({ type: "error", title: m.error_generic() }),
  });

  const remove = useMutation({
    mutationFn: () => unwrap(api.admin.users[":id"].$delete({ param: { id: user.id } })),
    onSuccess: async () => {
      toast.add({ type: "success", title: m.user_deleted() });
      queryClient.removeQueries({ queryKey: ["admin", "users", user.id] });
      await queryClient.invalidateQueries({ queryKey: ["admin"] });
      await navigate({ to: "/admin/users" });
    },
    onError: () => toast.add({ type: "error", title: m.error_generic() }),
  });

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
        <h1 className="truncate font-heading text-base font-semibold tracking-tight">{user.name}</h1>
        <UserStatusBadge status={user.status} />
      </PageHeader>

      {/* 节点组、备注与主操作 */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 flex-col gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="mr-1 text-xs text-muted-foreground">{m.user_groups()}</span>
            {user.groupIds.length > 0 ? (
              user.groupIds.map((id) => (
                <Badge key={id} variant="secondary">
                  {groupNames.get(id) ?? id}
                </Badge>
              ))
            ) : (
              <span className="text-xs text-muted-foreground">{m.user_no_groups()}</span>
            )}
          </div>
          {user.note && <p className="text-sm text-muted-foreground">{user.note}</p>}
        </div>
        <div className="ml-auto flex shrink-0 items-center gap-2">
          <CopyButton value={subscriptionUrl(user.subscriptionToken)} label={m.user_copy_subscription()} />
          <Button variant="outline" size="sm" onClick={() => setEditing(true)}>
            <PencilIcon />
            {m.user_edit()}
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button variant="outline" size="icon-sm" aria-label={m.more_actions()}>
                  <MoreHorizontalIcon />
                </Button>
              }
            />
            <DropdownMenuContent align="end">
              <DropdownMenuItem
                render={<a href={portalUrl(user.subscriptionToken)} target="_blank" rel="noreferrer" />}
              >
                <ExternalLinkIcon />
                {m.user_open_portal()}
              </DropdownMenuItem>
              <DropdownMenuItem disabled={toggleDisabled.isPending} onClick={() => toggleDisabled.mutate()}>
                {toggleDisabled.isPending ? <Spinner /> : user.disabled ? <CheckCircle2Icon /> : <BanIcon />}
                {user.disabled ? m.user_enable() : m.user_disable()}
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => setResetting(true)}>
                <RotateCcwKeyIcon />
                {m.user_token_reset()}
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem variant="destructive" onClick={() => setDeleting(true)}>
                <Trash2Icon />
                {m.delete()}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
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
        <StatCard
          title={m.user_expires_at()}
          value={user.expiresAt ? formatDateTime(user.expiresAt) : m.never()}
          valueClassName="text-base"
        />
        <StatCard
          title={m.portal_next_reset()}
          value={user.period.end ? formatDateTime(user.period.end) : m.never()}
          valueClassName="text-base"
        />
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
          <QueryError onRetry={() => void live.refetch()} className="rounded-lg border" />
        ) : live.data ? (
          <LiveTable nodes={live.data.nodes} />
        ) : (
          <Skeleton className="h-24 w-full rounded-lg" />
        )}
      </section>

      <UsageTrendCard title={m.usage_trend_user()} scope={{ userId: user.id }} metric="billed" />

      <UserDialog user={user} open={editing} onOpenChange={setEditing} />
      <ConfirmAction
        open={resetting}
        onOpenChange={setResetting}
        title={m.user_token_reset_title()}
        description={m.user_token_reset_description({ name: user.name })}
        confirmLabel={m.user_token_reset()}
        onConfirm={() => resetToken.mutateAsync()}
      />
      <ConfirmAction
        open={deleting}
        onOpenChange={setDeleting}
        title={m.user_delete_title()}
        description={m.user_delete_description({ name: user.name })}
        confirmLabel={m.delete()}
        onConfirm={() => remove.mutateAsync()}
      />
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
            <span className="tabular-nums">{row.original.onlineIps ?? "—"}</span>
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
      cell: ({ row }) => (
        <span className="tabular-nums">
          {row.original.liveBytes === null ? "—" : formatBytes(row.original.liveBytes)}
        </span>
      ),
    },
  ];
  return <DataTable columns={columns} data={nodes} emptyTitle={m.user_live_empty()} />;
}
