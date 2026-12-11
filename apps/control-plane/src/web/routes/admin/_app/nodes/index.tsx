import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, createFileRoute } from "@tanstack/react-router";
import type { ColumnDef, RowSelectionState } from "@tanstack/react-table";
import {
  FunnelXIcon,
  MoreHorizontalIcon,
  PencilIcon,
  PlusIcon,
  SearchIcon,
  ServerIcon,
  TerminalIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { useMemo, useState } from "react";
import { ConfirmAction } from "@/components/confirm-action";
import { DataTable, SortableHeader } from "@/components/data-table";
import { NodeBatchBar } from "@/components/node-batch-bar";
import { CreateNodeDialog, EditNodeDialog, ReinstallDialog } from "@/components/node-dialogs";
import { NodeStatusBadge } from "@/components/node-status-badge";
import { PageTitle } from "@/components/page-header";
import { QueryError } from "@/components/query-error";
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
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { toast } from "@/components/ui/toast";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useDialog } from "@/hooks/use-dialog";
import { ApiError, api, unwrap } from "@/lib/api";
import { formatBitrate, formatBytes, formatPercent } from "@/lib/format";
import { type NodeListItem, type NodeState, nodeState, nodeTrafficSummary, nodesQuery } from "@/lib/nodes";
import { formatTargetReferencedError } from "@/lib/outbounds";
import { pageTitle } from "@/lib/title";
import { m } from "@/paraglide/messages.js";

export const Route = createFileRoute("/admin/_app/nodes/")({
  head: () => ({ meta: [{ title: pageTitle(m.nav_nodes()) }] }),
  component: NodesPage,
});

type StatusFilter = "all" | NodeState;

function NodesPage() {
  const queryClient = useQueryClient();
  const { data, isPending, isError, refetch } = useQuery(nodesQuery);
  const [creating, setCreating] = useState(false);
  const [rowSelection, setRowSelection] = useState<RowSelectionState>({});
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const editing = useDialog<NodeListItem>();
  const reinstalling = useDialog<NodeListItem>();
  const deleting = useDialog<NodeListItem>();

  const remove = useMutation({
    mutationFn: (id: string) => unwrap(api.admin.nodes[":id"].$delete({ param: { id } })),
    onSuccess: async () => {
      toast.add({ type: "success", title: m.node_deleted() });
      await queryClient.invalidateQueries({ queryKey: ["admin", "nodes"] });
    },
    onError: (error) => {
      if (error instanceof ApiError && error.code === "node_referenced_by_outbound") {
        toast.add({ type: "error", title: formatTargetReferencedError(error, "node") });
        return;
      }
      toast.add({ type: "error", title: m.error_generic() });
    },
  });

  const filtered = useMemo(() => {
    if (!data) return [];
    const q = search.trim().toLowerCase();
    return data.filter((node) => {
      if (statusFilter !== "all" && nodeState(node) !== statusFilter) return false;
      if (!q) return true;
      return (
        node.name.toLowerCase().includes(q) ||
        (node.publicIpv4?.toLowerCase().includes(q) ?? false) ||
        (node.publicIpv6?.toLowerCase().includes(q) ?? false)
      );
    });
  }, [data, search, statusFilter]);

  const hasFilters = search.trim() !== "" || statusFilter !== "all";
  const nodeNames = new Map((data ?? []).map((n) => [n.id, n.name]));
  const selectedIds = filtered.filter((n) => rowSelection[n.id]).map((n) => n.id);

  const statusOptions: { value: StatusFilter; label: string }[] = [
    { value: "all", label: m.filter_all() },
    { value: "online", label: m.node_online() },
    { value: "offline", label: m.node_offline() },
    { value: "over_cap", label: m.node_over_cap() },
    { value: "pending", label: m.node_pending() },
  ];

  const renderRowMenu = (node: NodeListItem) => (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button variant="ghost" size="icon-sm" aria-label={m.actions()}>
            <MoreHorizontalIcon />
          </Button>
        }
      />
      <DropdownMenuContent align="end">
        <DropdownMenuItem onClick={() => editing.show(node)}>
          <PencilIcon />
          {m.node_edit()}
        </DropdownMenuItem>
        <DropdownMenuItem onClick={() => reinstalling.show(node)}>
          <TerminalIcon />
          {m.node_install_title()}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem variant="destructive" onClick={() => deleting.show(node)}>
          <Trash2Icon />
          {m.delete()}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );

  const columns: ColumnDef<NodeListItem>[] = [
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
        <Link to="/admin/nodes/$nodeId" params={{ nodeId: row.original.id }} className="font-medium hover:underline">
          {row.original.name}
        </Link>
      ),
    },
    { id: "state", header: m.node_status(), cell: ({ row }) => <NodeStatusBadge state={nodeState(row.original)} /> },
    {
      id: "ip",
      header: m.node_ip(),
      cell: ({ row }) => <NodeIpCell ipv4={row.original.publicIpv4} ipv6={row.original.publicIpv6} />,
    },
    {
      id: "cpu",
      accessorFn: (row) => (row.live.online && row.live.status ? row.live.status.cpu : -1),
      header: ({ column }) => <SortableHeader column={column} label={m.node_cpu()} />,
      cell: ({ row }) => (
        <span className="tabular-nums">
          {row.original.live.online && row.original.live.status ? formatPercent(row.original.live.status.cpu) : "—"}
        </span>
      ),
    },
    {
      id: "memory",
      header: m.node_memory(),
      meta: { className: "hidden lg:table-cell" },
      cell: ({ row }) => {
        const s = row.original.live.online ? row.original.live.status : null;
        return (
          <span className="text-xs tabular-nums">
            {s ? `${formatBytes(s.memory.used)} / ${formatBytes(s.memory.total)}` : "—"}
          </span>
        );
      },
    },
    {
      id: "net",
      header: m.node_network(),
      cell: ({ row }) => {
        const s = row.original.live.online ? row.original.live.status : null;
        return (
          <span className="text-xs tabular-nums">
            {s ? `↓ ${formatBitrate(s.net.rxBps)} ↑ ${formatBitrate(s.net.txBps)}` : "—"}
          </span>
        );
      },
    },
    {
      id: "traffic",
      accessorFn: (row) => (row.enrolled ? row.traffic.bytes : -1),
      header: ({ column }) => <SortableHeader column={column} label={m.node_traffic()} />,
      cell: ({ row }) => (
        <span className="text-xs tabular-nums">
          {row.original.enrolled ? nodeTrafficSummary(row.original.traffic) : "—"}
        </span>
      ),
    },
    {
      accessorKey: "agentVersion",
      header: m.node_agent_version(),
      meta: { className: "hidden 2xl:table-cell" },
      cell: ({ row }) => (
        <span className="font-mono text-xs text-muted-foreground">{row.original.agentVersion ?? "—"}</span>
      ),
    },
    {
      id: "actions",
      cell: ({ row }) => <div className="flex justify-end">{renderRowMenu(row.original)}</div>,
    },
  ];

  return (
    <div className="flex min-w-0 flex-col gap-4 pb-16">
      <PageTitle>{m.nav_nodes()}</PageTitle>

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
            <SelectTrigger className="w-36" aria-label={m.filter_status()}>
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
            {m.node_add()}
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
              <ServerIcon />
            </EmptyMedia>
            <EmptyTitle>{m.overview_empty_title()}</EmptyTitle>
          </EmptyHeader>
          <EmptyContent>
            <Button onClick={() => setCreating(true)}>
              <PlusIcon />
              {m.node_add()}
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
                }}
              >
                {m.filter_reset()}
              </Button>
            ) : undefined
          }
          renderMobileCard={(node, meta) => {
            const s = node.live.online ? node.live.status : null;
            return (
              <Card size="sm" className={meta.selected ? "ring-primary" : undefined}>
                <CardContent className="flex flex-col gap-3">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2.5">
                      <Checkbox
                        aria-label={m.batch_select_row({ name: node.name })}
                        checked={meta.selected}
                        onCheckedChange={(checked) => meta.onToggleSelect(Boolean(checked))}
                      />
                      <Link
                        to="/admin/nodes/$nodeId"
                        params={{ nodeId: node.id }}
                        className="truncate font-medium hover:underline"
                      >
                        {node.name}
                      </Link>
                      <NodeStatusBadge state={nodeState(node)} />
                    </div>
                    {renderRowMenu(node)}
                  </div>
                  <div className="grid grid-cols-2 gap-x-4 gap-y-1.5 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-muted-foreground">{m.node_ip()}</span>
                      <span className="truncate font-mono">{node.publicIpv4 ?? node.publicIpv6 ?? "—"}</span>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-muted-foreground">{m.node_cpu()}</span>
                      <span className="tabular-nums">{s ? formatPercent(s.cpu) : "—"}</span>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-muted-foreground">{m.node_traffic()}</span>
                      <span className="truncate tabular-nums">
                        {node.enrolled ? nodeTrafficSummary(node.traffic) : "—"}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-muted-foreground">{m.node_agent_version()}</span>
                      <span className="font-mono text-muted-foreground">{node.agentVersion ?? "—"}</span>
                    </div>
                  </div>
                </CardContent>
              </Card>
            );
          }}
        />
      )}

      <NodeBatchBar selectedIds={selectedIds} nodeNames={nodeNames} onClear={() => setRowSelection({})} />
      <CreateNodeDialog open={creating} onOpenChange={setCreating} />
      {editing.target && (
        <EditNodeDialog node={editing.target} open={editing.open} onOpenChange={editing.onOpenChange} />
      )}
      {reinstalling.target && (
        <ReinstallDialog
          nodeId={reinstalling.target.id}
          open={reinstalling.open}
          onOpenChange={reinstalling.onOpenChange}
        />
      )}
      {deleting.target && (
        <ConfirmAction
          open={deleting.open}
          onOpenChange={deleting.onOpenChange}
          title={m.node_delete_title()}
          description={m.node_delete_description({ name: deleting.target.name })}
          confirmLabel={m.delete()}
          onConfirm={() => remove.mutateAsync(deleting.target!.id)}
        />
      )}
    </div>
  );
}

function NodeIpCell({ ipv4, ipv6 }: { ipv4: string | null; ipv6: string | null }) {
  if (!ipv4 && !ipv6) return "—";
  if (ipv4 && ipv6) {
    return (
      <Tooltip>
        <TooltipTrigger render={<span className="inline-flex items-center gap-1.5" />}>
          <span className="font-mono text-xs">{ipv4}</span>
          <Badge variant="secondary">{m.node_ipv6()}</Badge>
        </TooltipTrigger>
        <TooltipContent>
          <div className="flex flex-col gap-0.5 font-mono">
            <span>
              {m.node_ipv4()}: {ipv4}
            </span>
            <span>
              {m.node_ipv6()}: {ipv6}
            </span>
          </div>
        </TooltipContent>
      </Tooltip>
    );
  }
  if (ipv4) return <span className="font-mono text-xs">{ipv4}</span>;
  return (
    <Tooltip>
      <TooltipTrigger render={<span className="inline-block max-w-44 truncate align-bottom font-mono text-xs" />}>
        {ipv6}
      </TooltipTrigger>
      <TooltipContent className="font-mono">{ipv6}</TooltipContent>
    </Tooltip>
  );
}
