import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, createFileRoute } from "@tanstack/react-router";
import type { ColumnDef, RowSelectionState } from "@tanstack/react-table";
import { PencilIcon, PlusIcon, RotateCcwKeyIcon, Trash2Icon, UsersIcon } from "lucide-react";
import { useState } from "react";
import { ConfirmAction } from "@/components/confirm-action";
import { CopyButton } from "@/components/copy-field";
import { DataTable } from "@/components/data-table";
import { QueryError } from "@/components/query-error";
import { UserBatchBar } from "@/components/user-batch-bar";
import { UserDialog } from "@/components/user-dialogs";
import { UserStatusBadge } from "@/components/user-status-badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Empty, EmptyContent, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Skeleton } from "@/components/ui/skeleton";
import { toast } from "@/components/ui/toast";
import { useDialog } from "@/hooks/use-dialog";
import { api, unwrap } from "@/lib/api";
import { formatBytes, formatDateTime } from "@/lib/format";
import { type UserItem, nodeGroupsQuery, subscriptionUrl, usersQuery } from "@/lib/users";
import { m } from "@/paraglide/messages.js";
import { pageTitle } from "@/lib/title";
import { PageTitle } from "@/components/page-header";

export const Route = createFileRoute("/admin/_app/users/")({
  head: () => ({ meta: [{ title: pageTitle(m.nav_users()) }] }),
  component: UsersPage,
});

function UsersPage() {
  const queryClient = useQueryClient();
  const { data, isPending, isError, refetch } = useQuery(usersQuery);
  const groups = useQuery(nodeGroupsQuery);
  const [creating, setCreating] = useState(false);
  const [rowSelection, setRowSelection] = useState<RowSelectionState>({});
  const editing = useDialog<UserItem>();
  const groupNames = new Map((groups.data ?? []).map((g) => [g.id, g.name]));
  const userNames = new Map((data ?? []).map((u) => [u.id, u.name]));
  const selectedIds = (data ?? []).filter((u) => rowSelection[u.id]).map((u) => u.id);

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
      header: m.name(),
      cell: ({ row }) => (
        <Link to="/admin/users/$userId" params={{ userId: row.original.id }} className="font-medium hover:underline">
          {row.original.name}
        </Link>
      ),
    },
    { id: "status", header: m.user_status(), cell: ({ row }) => <UserStatusBadge status={row.original.status} /> },
    {
      id: "usage",
      header: m.user_usage(),
      cell: ({ row }) =>
        `${formatBytes(row.original.usageBytes)} / ${
          row.original.quotaBytes === null ? m.user_quota_unlimited() : formatBytes(row.original.quotaBytes)
        }`,
    },
    {
      id: "maxOnlineIps",
      header: m.user_max_online_ips(),
      cell: ({ row }) => (row.original.maxOnlineIps === null ? m.user_quota_unlimited() : row.original.maxOnlineIps),
    },
    {
      id: "expiresAt",
      header: m.user_expires_at(),
      cell: ({ row }) => (row.original.expiresAt ? formatDateTime(row.original.expiresAt) : m.never()),
    },
    {
      id: "groups",
      header: m.user_groups(),
      cell: ({ row }) => row.original.groupIds.map((id) => groupNames.get(id) ?? id).join(", ") || "—",
    },
    {
      id: "actions",
      cell: ({ row }) => (
        <div className="flex justify-end gap-1">
          <CopyButton value={subscriptionUrl(row.original.subscriptionToken)} label={m.user_copy_subscription()} />
          <Button variant="ghost" size="icon-sm" aria-label={m.user_edit()} onClick={() => editing.show(row.original)}>
            <PencilIcon />
          </Button>
          <ConfirmAction
            trigger={
              <Button variant="ghost" size="icon-sm" aria-label={m.user_token_reset()}>
                <RotateCcwKeyIcon />
              </Button>
            }
            title={m.user_token_reset_title()}
            description={m.user_token_reset_description({ name: row.original.name })}
            confirmLabel={m.user_token_reset()}
            onConfirm={() => resetToken.mutateAsync(row.original.id)}
          />
          <ConfirmAction
            trigger={
              <Button variant="ghost" size="icon-sm" aria-label={m.delete()}>
                <Trash2Icon />
              </Button>
            }
            title={m.user_delete_title()}
            description={m.user_delete_description({ name: row.original.name })}
            confirmLabel={m.delete()}
            onConfirm={() => remove.mutateAsync(row.original.id)}
          />
        </div>
      ),
    },
  ];

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <PageTitle>{m.nav_users()}</PageTitle>
      {data && data.length > 0 && (
        <div className="flex flex-col gap-3">
          <div className="flex justify-end">
            <Button onClick={() => setCreating(true)}>
              <PlusIcon />
              {m.user_add()}
            </Button>
          </div>
          <UserBatchBar selectedIds={selectedIds} userNames={userNames} onClear={() => setRowSelection({})} />
        </div>
      )}
      {isError ? (
        <QueryError onRetry={() => void refetch()} className="border" />
      ) : isPending || !data ? (
        <Skeleton className="h-40 w-full" />
      ) : data.length === 0 ? (
        <Empty className="border">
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
          data={data}
          getRowId={(row) => row.id}
          rowSelection={rowSelection}
          onRowSelectionChange={setRowSelection}
        />
      )}
      <UserDialog open={creating} onOpenChange={setCreating} />
      <UserDialog user={editing.target ?? undefined} open={editing.open} onOpenChange={editing.onOpenChange} />
    </div>
  );
}
