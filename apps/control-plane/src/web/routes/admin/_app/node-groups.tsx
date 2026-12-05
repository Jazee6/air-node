import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import type { ColumnDef } from "@tanstack/react-table";
import { BoxesIcon, PencilIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";
import { ConfirmAction } from "@/components/confirm-action";
import { DataTable } from "@/components/data-table";
import { NodeGroupDialog } from "@/components/node-group-dialog";
import { Button } from "@/components/ui/button";
import { Empty, EmptyContent, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Skeleton } from "@/components/ui/skeleton";
import { toast } from "@/components/ui/toast";
import { useDialog } from "@/hooks/use-dialog";
import { api, unwrap } from "@/lib/api";
import { nodesQuery } from "@/lib/nodes";
import { type NodeGroupItem, nodeGroupsQuery } from "@/lib/users";
import { m } from "@/paraglide/messages.js";
import { pageTitle } from "@/lib/title";

export const Route = createFileRoute("/admin/_app/node-groups")({
  head: () => ({ meta: [{ title: pageTitle(m.nav_node_groups()) }] }),
  component: NodeGroupsPage,
});

function NodeGroupsPage() {
  const queryClient = useQueryClient();
  const { data, isPending } = useQuery(nodeGroupsQuery);
  const nodes = useQuery(nodesQuery);
  const [creating, setCreating] = useState(false);
  const editing = useDialog<NodeGroupItem>();
  const nodeNames = new Map((nodes.data ?? []).map((n) => [n.id, n.name]));

  const remove = useMutation({
    mutationFn: (id: string) => unwrap(api.admin["node-groups"][":id"].$delete({ param: { id } })),
    onSuccess: () => {
      toast.add({ type: "success", title: m.node_group_deleted() });
      return queryClient.invalidateQueries({ queryKey: ["admin"] });
    },
    onError: () => toast.add({ type: "error", title: m.error_generic() }),
  });

  const columns: ColumnDef<NodeGroupItem>[] = [
    {
      accessorKey: "name",
      header: m.name(),
      cell: ({ row }) => <span className="font-medium">{row.original.name}</span>,
    },
    {
      id: "nodes",
      header: m.nav_nodes(),
      cell: ({ row }) => row.original.nodeIds.map((id) => nodeNames.get(id) ?? id).join(", ") || "—",
    },
    { accessorKey: "userCount", header: m.node_group_users() },
    {
      id: "actions",
      cell: ({ row }) => (
        <div className="flex justify-end gap-1">
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={m.node_group_edit()}
            onClick={() => editing.show(row.original)}
          >
            <PencilIcon />
          </Button>
          <ConfirmAction
            trigger={
              <Button variant="ghost" size="icon-sm" aria-label={m.delete()}>
                <Trash2Icon />
              </Button>
            }
            title={m.node_group_delete_title()}
            description={m.node_group_delete_description({ name: row.original.name })}
            confirmLabel={m.delete()}
            onConfirm={() => remove.mutateAsync(row.original.id)}
          />
        </div>
      ),
    },
  ];

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <div className="flex items-center justify-between gap-2">
        <h1 className="font-heading text-xl font-semibold">{m.nav_node_groups()}</h1>
        {data && data.length > 0 && (
          <Button onClick={() => setCreating(true)}>
            <PlusIcon />
            {m.node_group_add()}
          </Button>
        )}
      </div>
      {isPending || !data ? (
        <Skeleton className="h-40 w-full" />
      ) : data.length === 0 ? (
        <Empty className="border">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <BoxesIcon />
            </EmptyMedia>
            <EmptyTitle>{m.node_group_empty()}</EmptyTitle>
          </EmptyHeader>
          <EmptyContent>
            <Button onClick={() => setCreating(true)}>
              <PlusIcon />
              {m.node_group_add()}
            </Button>
          </EmptyContent>
        </Empty>
      ) : (
        <DataTable columns={columns} data={data} />
      )}
      <NodeGroupDialog open={creating} onOpenChange={setCreating} />
      <NodeGroupDialog group={editing.target ?? undefined} open={editing.open} onOpenChange={editing.onOpenChange} />
    </div>
  );
}
