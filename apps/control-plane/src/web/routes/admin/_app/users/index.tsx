import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, createFileRoute } from "@tanstack/react-router";
import type { ColumnDef, RowSelectionState } from "@tanstack/react-table";
import {
  ExternalLinkIcon,
  FunnelXIcon,
  MoreHorizontalIcon,
  PencilIcon,
  PlusIcon,
  RotateCcwKeyIcon,
  SearchIcon,
  Trash2Icon,
  UsersIcon,
  XIcon,
} from "lucide-react";
import { useMemo, useState } from "react";
import { ConfirmAction } from "@/components/confirm-action";
import { CopyButton } from "@/components/copy-field";
import { DataTable, SortableHeader } from "@/components/data-table";
import { PageTitle } from "@/components/page-header";
import { QueryError } from "@/components/query-error";
import { UserBatchBar } from "@/components/user-batch-bar";
import { UserDialog } from "@/components/user-dialogs";
import { UserStatusBadge, userStatusLabel } from "@/components/user-status-badge";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Empty, EmptyContent, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from "@/components/ui/input-group";
import { Progress } from "@/components/ui/progress";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { toast } from "@/components/ui/toast";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useDialog } from "@/hooks/use-dialog";
import { api, unwrap } from "@/lib/api";
import { formatBytes, formatDateTime } from "@/lib/format";
import { pageTitle } from "@/lib/title";
import { type UserItem, type UserStatus, nodeGroupsQuery, portalUrl, subscriptionUrl, usersQuery } from "@/lib/users";
import { m } from "@/paraglide/messages.js";

export const Route = createFileRoute("/admin/_app/users/")({
  head: () => ({ meta: [{ title: pageTitle(m.nav_users()) }] }),
  component: UsersPage,
});

type StatusFilter = "all" | UserStatus;

function UsersPage() {
  const queryClient = useQueryClient();
  const { data, isPending, isError, refetch } = useQuery(usersQuery);
  const groups = useQuery(nodeGroupsQuery);
  const [creating, setCreating] = useState(false);
  const [rowSelection, setRowSelection] = useState<RowSelectionState>({});
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [groupFilter, setGroupFilter] = useState("all");
  const editing = useDialog<UserItem>();
  const resetting = useDialog<UserItem>();
  const deleting = useDialog<UserItem>();

  const groupNames = new Map((groups.data ?? []).map((g) => [g.id, g.name]));
  const userNames = new Map((data ?? []).map((u) => [u.id, u.name]));

  const filtered = useMemo(() => {
    if (!data) return [];
    const q = search.trim().toLowerCase();
    return data.filter((user) => {
      if (statusFilter !== "all" && user.status !== statusFilter) return false;
      if (groupFilter !== "all" && !user.groupIds.includes(groupFilter)) return false;
      if (!q) return true;
      return user.name.toLowerCase().includes(q) || user.note.toLowerCase().includes(q);
    });
  }, [data, search, statusFilter, groupFilter]);

  const selectedIds = filtered.filter((u) => rowSelection[u.id]).map((u) => u.id);

  const hasFilters = search.trim() !== "" || statusFilter !== "all" || groupFilter !== "all";

  const resetToken = useMutation({
    mutationFn: (id: string) => unwrap(api.admin.users[":id"]["reset-token"].$post({ param: { id } })),
    onSuccess: () => {
      toast.add({ type: "success", title: m.user_token_reset_done() });
      return queryClient.invalidateQueries({ queryKey: usersQuery.queryKey });
    },
    onError: () => toast.add({ type: "error", title: m.error_generic() }),
  });
  const remove = useMutation({
    mutationFn: (id: string) => unwrap(api.admin.users[":id"].$delete({ param: { id } })),
    onSuccess: () => {
      toast.add({ type: "success", title: m.user_deleted() });
      return queryClient.invalidateQueries({ queryKey: ["admin"] });
    },
    onError: () => toast.add({ type: "error", title: m.error_generic() }),
  });

  const statusOptions: { value: StatusFilter; label: string }[] = [
    { value: "all", label: m.filter_all() },
    { value: "active", label: userStatusLabel("active") },
    { value: "over_quota", label: userStatusLabel("over_quota") },
    { value: "expired", label: userStatusLabel("expired") },
    { value: "disabled", label: userStatusLabel("disabled") },
  ];

  const groupOptions = [
    { value: "all", label: m.filter_group() },
    ...(groups.data ?? []).map((g) => ({ value: g.id, label: g.name })),
  ];

  const renderRowActions = (user: UserItem) => (
    <div className="flex items-center justify-end gap-0.5">
      <CopyButton value={subscriptionUrl(user.subscriptionToken)} label={m.user_copy_subscription()} />
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button variant="ghost" size="icon-sm" aria-label={m.actions()}>
              <MoreHorizontalIcon />
            </Button>
          }
        />
        <DropdownMenuContent align="end">
          <DropdownMenuItem render={<a href={portalUrl(user.subscriptionToken)} target="_blank" rel="noreferrer" />}>
            <ExternalLinkIcon />
            {m.user_open_portal()}
          </DropdownMenuItem>
          <DropdownMenuItem onClick={() => editing.show(user)}>
            <PencilIcon />
            {m.user_edit()}
          </DropdownMenuItem>
          <DropdownMenuItem onClick={() => resetting.show(user)}>
            <RotateCcwKeyIcon />
            {m.user_token_reset()}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem variant="destructive" onClick={() => deleting.show(user)}>
            <Trash2Icon />
            {m.delete()}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );

  const columns: ColumnDef<UserItem>[] = [
    {
      id: "select",
      header: ({ table }) => (
        <Checkbox
          aria-label={m.batch_select_all()}
          checked={table.getIsAllRowsSelected()}
          indeterminate={table.getIsSomeRowsSelected() && !table.getIsAllRowsSelected()}
          onCheckedChange={(checked) => table.toggleAllRowsSelected(Boolean(checked))}
        />
      ),
      cell: ({ row }) => (
        <Checkbox
          aria-label={m.batch_select_row({ name: row.original.name })}
          checked={row.getIsSelected()}
          onCheckedChange={(checked) => row.toggleSelected(Boolean(checked))}
        />
      ),
    },
    {
      accessorKey: "name",
      header: ({ column }) => <SortableHeader column={column} label={m.name()} />,
      cell: ({ row }) => (
        <Link to="/admin/users/$userId" params={{ userId: row.original.id }} className="font-medium hover:underline">
          {row.original.name}
        </Link>
      ),
    },
    { id: "status", header: m.user_status(), cell: ({ row }) => <UserStatusBadge status={row.original.status} /> },
    {
      id: "usage",
      accessorFn: (row) => row.usageBytes,
      header: ({ column }) => <SortableHeader column={column} label={m.user_usage()} />,
      cell: ({ row }) => {
        const u = row.original;
        const pct =
          u.quotaBytes === null ? null : u.quotaBytes === 0 ? 100 : Math.min(100, (u.usageBytes / u.quotaBytes) * 100);
        return (
          <div className="flex min-w-36 flex-col gap-1">
            <span className="text-xs tabular-nums">
              {formatBytes(u.usageBytes)} /{" "}
              {u.quotaBytes === null ? m.user_quota_unlimited() : formatBytes(u.quotaBytes)}
            </span>
            {pct !== null && <Progress value={pct} className="h-1.5" />}
          </div>
        );
      },
    },
    {
      id: "maxOnlineIps",
      header: m.user_max_online_ips(),
      cell: ({ row }) => (
        <span className="tabular-nums">
          {row.original.maxOnlineIps === null ? m.user_quota_unlimited() : row.original.maxOnlineIps}
        </span>
      ),
    },
    {
      id: "expiresAt",
      accessorFn: (row) => (row.expiresAt ? new Date(row.expiresAt).getTime() : Number.MAX_SAFE_INTEGER),
      header: ({ column }) => <SortableHeader column={column} label={m.user_expires_at()} />,
      cell: ({ row }) => (
        <span className="text-muted-foreground tabular-nums">
          {row.original.expiresAt ? formatDateTime(row.original.expiresAt) : m.never()}
        </span>
      ),
    },
    {
      id: "groups",
      header: m.user_groups(),
      cell: ({ row }) => <GroupTags ids={row.original.groupIds} names={groupNames} />,
    },
    {
      id: "actions",
      cell: ({ row }) => renderRowActions(row.original),
    },
  ];

  return (
    <div className="flex min-w-0 flex-col gap-4 pb-16">
      <PageTitle>{m.nav_users()}</PageTitle>

      {data && data.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <InputGroup className="w-full sm:w-64">
            <InputGroupAddon align="inline-start">
              <SearchIcon />
            </InputGroupAddon>
            <InputGroupInput
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={m.search_placeholder()}
              aria-label={m.search_placeholder()}
            />
            {search && (
              <InputGroupAddon align="inline-end">
                <InputGroupButton size="icon-xs" aria-label={m.clear()} onClick={() => setSearch("")}>
                  <XIcon />
                </InputGroupButton>
              </InputGroupAddon>
            )}
          </InputGroup>
          <Select
            items={statusOptions}
            value={statusFilter}
            onValueChange={(next) => next && setStatusFilter(next as StatusFilter)}
          >
            <SelectTrigger className="w-32" aria-label={m.filter_status()}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {statusOptions.map((opt) => (
                <SelectItem key={opt.value} value={opt.value}>
                  {opt.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {(groups.data?.length ?? 0) > 0 && (
            <Select items={groupOptions} value={groupFilter} onValueChange={(next) => next && setGroupFilter(next)}>
              <SelectTrigger className="w-36" aria-label={m.filter_group()}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {groupOptions.map((opt) => (
                  <SelectItem key={opt.value} value={opt.value}>
                    {opt.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
          {hasFilters && (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={m.filter_reset()}
                    onClick={() => {
                      setSearch("");
                      setStatusFilter("all");
                      setGroupFilter("all");
                    }}
                  >
                    <FunnelXIcon />
                  </Button>
                }
              />
              <TooltipContent>{m.filter_reset()}</TooltipContent>
            </Tooltip>
          )}
          <Button className="ml-auto" onClick={() => setCreating(true)}>
            <PlusIcon />
            {m.user_add()}
          </Button>
        </div>
      )}

      {isError ? (
        <QueryError onRetry={() => void refetch()} className="rounded-lg border" />
      ) : isPending || !data ? (
        <Skeleton className="h-44 w-full rounded-lg" />
      ) : data.length === 0 ? (
        <Empty className="rounded-lg border py-12">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <UsersIcon />
            </EmptyMedia>
            <EmptyTitle>{m.user_empty()}</EmptyTitle>
          </EmptyHeader>
          <EmptyContent>
            <Button onClick={() => setCreating(true)}>
              <PlusIcon />
              {m.user_add()}
            </Button>
          </EmptyContent>
        </Empty>
      ) : (
        <DataTable
          columns={columns}
          data={filtered}
          getRowId={(row) => row.id}
          rowSelection={rowSelection}
          onRowSelectionChange={setRowSelection}
          emptyTitle={m.filter_no_results()}
          emptyAction={
            hasFilters ? (
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  setSearch("");
                  setStatusFilter("all");
                  setGroupFilter("all");
                }}
              >
                {m.filter_reset()}
              </Button>
            ) : undefined
          }
          renderMobileCard={(user, meta) => {
            const pct =
              user.quotaBytes === null
                ? null
                : user.quotaBytes === 0
                  ? 100
                  : Math.min(100, (user.usageBytes / user.quotaBytes) * 100);
            return (
              <Card size="sm" className={meta.selected ? "ring-primary" : undefined}>
                <CardContent className="flex flex-col gap-3">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2.5">
                      <Checkbox
                        aria-label={m.batch_select_row({ name: user.name })}
                        checked={meta.selected}
                        onCheckedChange={(checked) => meta.onToggleSelect(Boolean(checked))}
                      />
                      <Link
                        to="/admin/users/$userId"
                        params={{ userId: user.id }}
                        className="truncate font-medium hover:underline"
                      >
                        {user.name}
                      </Link>
                      <UserStatusBadge status={user.status} />
                    </div>
                    {renderRowActions(user)}
                  </div>
                  <div className="flex flex-col gap-1.5">
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <span className="text-muted-foreground">{m.user_usage()}</span>
                      <span className="tabular-nums">
                        {formatBytes(user.usageBytes)} /{" "}
                        {user.quotaBytes === null ? m.user_quota_unlimited() : formatBytes(user.quotaBytes)}
                      </span>
                    </div>
                    {pct !== null && <Progress value={pct} className="h-1.5" />}
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                    <GroupTags ids={user.groupIds} names={groupNames} />
                    <span className="tabular-nums">{user.expiresAt ? formatDateTime(user.expiresAt) : m.never()}</span>
                  </div>
                </CardContent>
              </Card>
            );
          }}
        />
      )}

      <UserBatchBar selectedIds={selectedIds} userNames={userNames} onClear={() => setRowSelection({})} />
      <UserDialog open={creating} onOpenChange={setCreating} />
      <UserDialog user={editing.target ?? undefined} open={editing.open} onOpenChange={editing.onOpenChange} />
      {resetting.target && (
        <ConfirmAction
          open={resetting.open}
          onOpenChange={resetting.onOpenChange}
          title={m.user_token_reset_title()}
          description={m.user_token_reset_description({ name: resetting.target.name })}
          confirmLabel={m.user_token_reset()}
          onConfirm={() => resetToken.mutateAsync(resetting.target!.id)}
        />
      )}
      {deleting.target && (
        <ConfirmAction
          open={deleting.open}
          onOpenChange={deleting.onOpenChange}
          title={m.user_delete_title()}
          description={m.user_delete_description({ name: deleting.target.name })}
          confirmLabel={m.delete()}
          onConfirm={() => remove.mutateAsync(deleting.target!.id)}
        />
      )}
    </div>
  );
}

function GroupTags({ ids, names }: { ids: string[]; names: Map<string, string> }) {
  if (ids.length === 0) return <span className="text-muted-foreground">—</span>;
  const resolved = ids.map((id) => names.get(id) ?? id);
  const visible = resolved.slice(0, 2);
  const rest = resolved.slice(2);
  return (
    <div className="flex flex-wrap items-center gap-1">
      {visible.map((name, i) => (
        <Badge key={ids[i]} variant="secondary">
          {name}
        </Badge>
      ))}
      {rest.length > 0 && (
        <Tooltip>
          <TooltipTrigger render={<Badge variant="outline">+{rest.length}</Badge>} />
          <TooltipContent>{rest.join(", ")}</TooltipContent>
        </Tooltip>
      )}
    </div>
  );
}
