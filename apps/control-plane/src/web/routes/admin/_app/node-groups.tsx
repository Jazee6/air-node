import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import type { ColumnDef } from "@tanstack/react-table";
import { BoxesIcon, MoreHorizontalIcon, PencilIcon, PlusIcon, SearchIcon, Trash2Icon, XIcon } from "lucide-react";
import { useMemo, useState } from "react";
import { ConfirmAction } from "@/components/confirm-action";
import { DataTable, SortableHeader } from "@/components/data-table";
import { NodeGroupDialog } from "@/components/node-group-dialog";
import { PageTitle } from "@/components/page-header";
import { QueryError } from "@/components/query-error";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Empty, EmptyContent, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from "@/components/ui/input-group";
import { Skeleton } from "@/components/ui/skeleton";
import { toast } from "@/components/ui/toast";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useDialog } from "@/hooks/use-dialog";
import { api, unwrap } from "@/lib/api";
import { nodesOptionsQuery } from "@/lib/nodes";
import { pageTitle } from "@/lib/title";
import { type NodeGroupItem, nodeGroupsQuery } from "@/lib/users";
import { m } from "@/paraglide/messages.js";

export const Route = createFileRoute("/admin/_app/node-groups")({
  head: () => ({ meta: [{ title: pageTitle(m.nav_node_groups()) }] }),
  component: NodeGroupsPage,
});

function NodeGroupsPage() {
  const queryClient = useQueryClient();
  const { data, isPending, isError, refetch } = useQuery(nodeGroupsQuery);
  const nodes = useQuery(nodesOptionsQuery);
  const [creating, setCreating] = useState(false);
  const [search, setSearch] = useState("");
  const editing = useDialog<NodeGroupItem>();
  const deleting = useDialog<NodeGroupItem>();
  const nodeNames = new Map((nodes.data ?? []).map((n) => [n.id, n.name]));

  const filtered = useMemo(() => {
    if (!data) return [];
    const q = search.trim().toLowerCase();
    if (!q) return data;
    return data.filter((g) => g.name.toLowerCase().includes(q));
  }, [data, search]);

  const remove = useMutation({
    mutationFn: (id: string) => unwrap(api.admin["node-groups"][":id"].$delete({ param: { id } })),
    onSuccess: () => {
      toast.add({ type: "success", title: m.node_group_deleted() });
      return queryClient.invalidateQueries({ queryKey: ["admin"] });
    },
    onError: () => toast.add({ type: "error", title: m.error_generic() }),
  });

  const renderRowMenu = (group: NodeGroupItem) => (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button variant="ghost" size="icon-sm" aria-label={m.actions()}>
            <MoreHorizontalIcon />
          </Button>
        }
      />
      <DropdownMenuContent align="end">
        <DropdownMenuItem onClick={() => editing.show(group)}>
          <PencilIcon />
          {m.node_group_edit()}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem variant="destructive" onClick={() => deleting.show(group)}>
          <Trash2Icon />
          {m.delete()}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );

  const columns: ColumnDef<NodeGroupItem>[] = [
    {
      accessorKey: "name",
      header: ({ column }) => <SortableHeader column={column} label={m.name()} />,
      cell: ({ row }) => <span className="font-medium">{row.original.name}</span>,
    },
    {
      id: "nodes",
      header: m.nav_nodes(),
      cell: ({ row }) => <NodeTags ids={row.original.nodeIds} names={nodeNames} />,
    },
    {
      accessorKey: "userCount",
      header: ({ column }) => <SortableHeader column={column} label={m.node_group_users()} />,
      cell: ({ row }) => <span className="tabular-nums">{row.original.userCount}</span>,
    },
    {
      id: "actions",
      cell: ({ row }) => <div className="flex justify-end">{renderRowMenu(row.original)}</div>,
    },
  ];

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <PageTitle>{m.nav_node_groups()}</PageTitle>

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
          <Button className="ml-auto" onClick={() => setCreating(true)}>
            <PlusIcon />
            {m.node_group_add()}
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
        <DataTable
          columns={columns}
          data={filtered}
          emptyTitle={m.filter_no_results()}
          emptyAction={
            search ? (
              <Button variant="outline" size="sm" onClick={() => setSearch("")}>
                {m.filter_reset()}
              </Button>
            ) : undefined
          }
          renderMobileCard={(group) => (
            <Card size="sm">
              <CardContent className="flex flex-col gap-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate font-medium">{group.name}</span>
                  <div className="flex items-center gap-2">
                    <Badge variant="outline" className="tabular-nums">
                      {m.node_group_users()}: {group.userCount}
                    </Badge>
                    {renderRowMenu(group)}
                  </div>
                </div>
                <NodeTags ids={group.nodeIds} names={nodeNames} />
              </CardContent>
            </Card>
          )}
        />
      )}

      <NodeGroupDialog open={creating} onOpenChange={setCreating} />
      <NodeGroupDialog group={editing.target ?? undefined} open={editing.open} onOpenChange={editing.onOpenChange} />
      {deleting.target && (
        <ConfirmAction
          open={deleting.open}
          onOpenChange={deleting.onOpenChange}
          title={m.node_group_delete_title()}
          description={m.node_group_delete_description({ name: deleting.target.name })}
          confirmLabel={m.delete()}
          onConfirm={() => remove.mutateAsync(deleting.target!.id)}
        />
      )}
    </div>
  );
}

function NodeTags({ ids, names }: { ids: string[]; names: Map<string, string> }) {
  if (ids.length === 0) return <span className="text-muted-foreground">—</span>;
  const resolved = ids.map((id) => names.get(id) ?? id);
  const visible = resolved.slice(0, 3);
  const rest = resolved.slice(3);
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
