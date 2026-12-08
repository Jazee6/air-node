import { useQuery } from "@tanstack/react-query";
import { Link, createFileRoute } from "@tanstack/react-router";
import type { ColumnDef, RowSelectionState } from "@tanstack/react-table";
import { PlusIcon, ServerIcon } from "lucide-react";
import { useState } from "react";
import { DataTable } from "@/components/data-table";
import { NodeBatchBar } from "@/components/node-batch-bar";
import { CreateNodeDialog } from "@/components/node-dialogs";
import { NodeStatusBadge } from "@/components/node-status-badge";
import { QueryError } from "@/components/query-error";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Empty, EmptyContent, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Skeleton } from "@/components/ui/skeleton";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { formatBitrate, formatBytes, formatPercent } from "@/lib/format";
import { type NodeListItem, nodeState, nodeTrafficSummary, nodesQuery } from "@/lib/nodes";
import { m } from "@/paraglide/messages.js";
import { pageTitle } from "@/lib/title";
import { PageTitle } from "@/components/page-header";

export const Route = createFileRoute("/admin/_app/nodes/")({
  head: () => ({ meta: [{ title: pageTitle(m.nav_nodes()) }] }),
  component: NodesPage,
});

function NodesPage() {
  const { data, isPending, isError, refetch } = useQuery(nodesQuery);
  const [creating, setCreating] = useState(false);
  const [rowSelection, setRowSelection] = useState<RowSelectionState>({});
  const nodeNames = new Map((data ?? []).map((n) => [n.id, n.name]));
  const selectedIds = (data ?? []).filter((n) => rowSelection[n.id]).map((n) => n.id);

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
      header: m.name(),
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
      header: m.node_cpu(),
      cell: ({ row }) =>
        row.original.live.online && row.original.live.status ? formatPercent(row.original.live.status.cpu) : "—",
    },
    {
      id: "memory",
      header: m.node_memory(),
      cell: ({ row }) => {
        const s = row.original.live.online ? row.original.live.status : null;
        return s ? `${formatBytes(s.memory.used)} / ${formatBytes(s.memory.total)}` : "—";
      },
    },
    {
      id: "net",
      header: m.node_network(),
      cell: ({ row }) => {
        const s = row.original.live.online ? row.original.live.status : null;
        return s ? `↓ ${formatBitrate(s.net.rxBps)} ↑ ${formatBitrate(s.net.txBps)}` : "—";
      },
    },
    {
      id: "traffic",
      header: m.node_traffic(),
      cell: ({ row }) => (row.original.enrolled ? nodeTrafficSummary(row.original.traffic) : "—"),
    },
    {
      accessorKey: "agentVersion",
      header: m.node_agent_version(),
      cell: ({ row }) => row.original.agentVersion ?? "—",
    },
  ];

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <PageTitle>{m.nav_nodes()}</PageTitle>
      {data && data.length > 0 && (
        <div className="flex flex-col gap-3">
          <div className="flex justify-end">
            <Button onClick={() => setCreating(true)}>
              <PlusIcon />
              {m.node_add()}
            </Button>
          </div>
          <NodeBatchBar selectedIds={selectedIds} nodeNames={nodeNames} onClear={() => setRowSelection({})} />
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
          data={data}
          getRowId={(row) => row.id}
          rowSelection={rowSelection}
          onRowSelectionChange={setRowSelection}
        />
      )}
      <CreateNodeDialog open={creating} onOpenChange={setCreating} />
    </div>
  );
}

function NodeIpCell({ ipv4, ipv6 }: { ipv4: string | null; ipv6: string | null }) {
  if (!ipv4 && !ipv6) return "—";
  if (ipv4 && ipv6) {
    return (
      <Tooltip>
        <TooltipTrigger render={<span className="inline-flex items-center gap-1.5" />}>
          <span className="font-mono">{ipv4}</span>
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
  if (ipv4) return <span className="font-mono">{ipv4}</span>;
  return (
    <Tooltip>
      <TooltipTrigger render={<span className="inline-block max-w-44 truncate align-bottom font-mono" />}>
        {ipv6}
      </TooltipTrigger>
      <TooltipContent className="font-mono">{ipv6}</TooltipContent>
    </Tooltip>
  );
}
