import { useQuery } from "@tanstack/react-query";
import { Link, createFileRoute } from "@tanstack/react-router";
import type { ColumnDef } from "@tanstack/react-table";
import { PlusIcon, ServerIcon } from "lucide-react";
import { useState } from "react";
import { DataTable } from "@/components/data-table";
import { CreateNodeDialog } from "@/components/node-dialogs";
import { NodeStatusBadge } from "@/components/node-status-badge";
import { Button } from "@/components/ui/button";
import { Empty, EmptyContent, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Skeleton } from "@/components/ui/skeleton";
import { formatBitrate, formatBytes, formatPercent } from "@/lib/format";
import { type NodeListItem, nodeState, nodeTrafficSummary, nodesQuery } from "@/lib/nodes";
import { m } from "@/paraglide/messages.js";
import { pageTitle } from "@/lib/title";

export const Route = createFileRoute("/admin/_app/nodes/")({
  head: () => ({ meta: [{ title: pageTitle(m.nav_nodes()) }] }),
  component: NodesPage,
});

function NodesPage() {
  const { data, isPending } = useQuery(nodesQuery);
  const [creating, setCreating] = useState(false);

  const columns: ColumnDef<NodeListItem>[] = [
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
    { accessorKey: "publicIp", header: m.node_ip(), cell: ({ row }) => row.original.publicIp ?? "—" },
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
      <div className="flex items-center justify-between gap-2">
        <h1 className="font-heading text-xl font-semibold">{m.nav_nodes()}</h1>
        {data && data.length > 0 && (
          <Button onClick={() => setCreating(true)}>
            <PlusIcon />
            {m.node_add()}
          </Button>
        )}
      </div>
      {isPending || !data ? (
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
        <DataTable columns={columns} data={data} />
      )}
      <CreateNodeDialog open={creating} onOpenChange={setCreating} />
    </div>
  );
}
