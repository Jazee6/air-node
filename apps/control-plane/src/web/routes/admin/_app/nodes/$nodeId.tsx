import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, createFileRoute, useNavigate } from "@tanstack/react-router";
import type { ColumnDef } from "@tanstack/react-table";
import {
  ArrowLeftIcon,
  CopyPlusIcon,
  PencilIcon,
  PlusIcon,
  ServerOffIcon,
  TerminalIcon,
  Trash2Icon,
} from "lucide-react";
import { useState } from "react";
import { ConfirmAction } from "@/components/confirm-action";
import { DataTable } from "@/components/data-table";
import { CloneInboundDialog, InboundDialog } from "@/components/inbound-dialogs";
import { RenameNodeDialog, ReinstallDialog } from "@/components/node-dialogs";
import { NodeStatusBadge } from "@/components/node-status-badge";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Skeleton } from "@/components/ui/skeleton";
import { toast } from "@/components/ui/toast";
import { useDialog } from "@/hooks/use-dialog";
import { ApiError, api, unwrap } from "@/lib/api";
import { formatBitrate, formatBytes, formatDateTime, formatDuration, formatPercent } from "@/lib/format";
import { type InboundItem, type NodeDetail, nodeQuery, nodeState } from "@/lib/nodes";
import { m } from "@/paraglide/messages.js";

export const Route = createFileRoute("/admin/_app/nodes/$nodeId")({
  component: NodeDetailPage,
});

function NodeDetailPage() {
  const { nodeId } = Route.useParams();
  const { data, isPending, error } = useQuery(nodeQuery(nodeId));

  if (error instanceof ApiError && error.status === 404) {
    return (
      <Empty className="flex-1">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <ServerOffIcon />
          </EmptyMedia>
          <EmptyTitle>{m.node_not_found()}</EmptyTitle>
        </EmptyHeader>
        <Button variant="outline" nativeButton={false} render={<Link to="/admin/nodes" />}>
          {m.back()}
        </Button>
      </Empty>
    );
  }
  if (isPending || !data) {
    return (
      <div className="flex flex-col gap-4">
        <Skeleton className="h-8 w-48" />
        <Skeleton className="h-28 w-full" />
        <Skeleton className="h-40 w-full" />
      </div>
    );
  }
  return <NodeView node={data} />;
}

function NodeView({ node }: { node: NodeDetail }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [renaming, setRenaming] = useState(false);
  const [reinstalling, setReinstalling] = useState(false);
  const state = nodeState(node);

  const remove = useMutation({
    mutationFn: () => unwrap(api.admin.nodes[":id"].$delete({ param: { id: node.id } })),
    onSuccess: async () => {
      toast.add({ type: "success", title: m.node_deleted() });
      queryClient.removeQueries({ queryKey: ["admin", "nodes", node.id] });
      await queryClient.invalidateQueries({ queryKey: ["admin", "nodes"] });
      await navigate({ to: "/admin/nodes" });
    },
    onError: () => toast.add({ type: "error", title: m.error_generic() }),
  });

  return (
    <div className="flex w-full max-w-5xl min-w-0 flex-col gap-8">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2">
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={m.back()}
            nativeButton={false}
            render={<Link to="/admin/nodes" />}
          >
            <ArrowLeftIcon />
          </Button>
          <h1 className="truncate font-heading text-xl font-semibold">{node.name}</h1>
          <NodeStatusBadge state={state} />
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" onClick={() => setRenaming(true)}>
            <PencilIcon />
            {m.node_rename()}
          </Button>
          <Button variant="outline" onClick={() => setReinstalling(true)}>
            <TerminalIcon />
            {m.node_install_title()}
          </Button>
          <ConfirmAction
            trigger={
              <Button variant="destructive">
                <Trash2Icon />
                {m.delete()}
              </Button>
            }
            title={m.node_delete_title()}
            description={m.node_delete_description({ name: node.name })}
            confirmLabel={m.delete()}
            onConfirm={() => remove.mutateAsync()}
          />
        </div>
      </div>

      {state === "pending" && (
        <Alert>
          <TerminalIcon />
          <AlertTitle>{m.node_pending_title()}</AlertTitle>
          <AlertDescription>{m.node_pending_description()}</AlertDescription>
        </Alert>
      )}
      {node.live.lastAck && !node.live.lastAck.ok && (
        <Alert variant="destructive">
          <AlertTitle>{m.node_apply_failed()}</AlertTitle>
          <AlertDescription>
            {node.live.lastAck.errors.map((e, i) => (
              <p key={i} className="font-mono text-xs break-all">
                {e.item}: {e.message}
              </p>
            ))}
          </AlertDescription>
        </Alert>
      )}

      {node.enrolled && <NodeOverview node={node} />}
      <InboundSection node={node} />

      <RenameNodeDialog nodeId={node.id} name={node.name} open={renaming} onOpenChange={setRenaming} />
      <ReinstallDialog nodeId={node.id} open={reinstalling} onOpenChange={setReinstalling} />
    </div>
  );
}

function Stat({ title, value, detail }: { title: string; value: string; detail?: string }) {
  return (
    <Card size="sm">
      <CardHeader>
        <CardDescription>{title}</CardDescription>
        <CardTitle className="text-lg tabular-nums">{value}</CardTitle>
      </CardHeader>
      {detail && <CardContent className="text-xs text-muted-foreground tabular-nums">{detail}</CardContent>}
    </Card>
  );
}

function NodeOverview({ node }: { node: NodeDetail }) {
  const s = node.live.online ? node.live.status : null;
  const info: [string, string][] = [
    [m.node_ip(), node.publicIp ?? "—"],
    [m.node_hostname(), node.hostname ?? "—"],
    [m.node_os(), [node.os, node.arch].filter(Boolean).join(" · ") || "—"],
    [m.node_agent_version(), node.agentVersion ?? "—"],
    [
      m.node_xray_version(),
      s ? (s.xray.running ? (s.xray.version ?? "—") : m.node_xray_stopped()) : (node.xrayVersion ?? "—"),
    ],
    [m.node_revision(), `${node.live.appliedRevision ?? "—"} / ${node.live.desiredRevision}`],
    [m.node_last_seen(), node.lastSeenAt ? formatDateTime(node.lastSeenAt) : m.never()],
  ];
  return (
    <section className="flex flex-col gap-4">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat title={m.node_cpu()} value={s ? formatPercent(s.cpu) : "—"} />
        <Stat
          title={m.node_memory()}
          value={s ? formatPercent((s.memory.used / Math.max(s.memory.total, 1)) * 100) : "—"}
          {...(s ? { detail: `${formatBytes(s.memory.used)} / ${formatBytes(s.memory.total)}` } : {})}
        />
        <Stat title={m.node_load()} value={s ? s.load.map((l) => l.toFixed(2)).join(" ") : "—"} />
        <Stat
          title={m.node_network()}
          value={s ? `↓ ${formatBitrate(s.net.rxBps)}` : "—"}
          {...(s ? { detail: `↑ ${formatBitrate(s.net.txBps)} · ${m.node_uptime()} ${formatDuration(s.uptime)}` } : {})}
        />
      </div>
      <dl className="grid grid-cols-1 gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
        {info.map(([label, value]) => (
          <div key={label} className="flex min-w-0 justify-between gap-4 border-b py-1.5">
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="truncate text-right">{value}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

function InboundSection({ node }: { node: NodeDetail }) {
  const queryClient = useQueryClient();
  const [creating, setCreating] = useState(false);
  const editing = useDialog<InboundItem>();
  const cloning = useDialog<InboundItem>();

  const remove = useMutation({
    mutationFn: (id: string) => unwrap(api.admin.inbounds[":id"].$delete({ param: { id } })),
    onSuccess: () => {
      toast.add({ type: "success", title: m.inbound_deleted() });
      return queryClient.invalidateQueries({ queryKey: ["admin", "nodes"] });
    },
    onError: () => toast.add({ type: "error", title: m.error_generic() }),
  });

  const columns: ColumnDef<InboundItem>[] = [
    {
      accessorKey: "name",
      header: m.name(),
      cell: ({ row }) => <span className="font-medium">{row.original.name}</span>,
    },
    { accessorKey: "port", header: m.inbound_port() },
    { id: "sni", header: m.inbound_server_names(), cell: ({ row }) => row.original.security.serverNames.join(", ") },
    { id: "target", header: m.inbound_target(), cell: ({ row }) => row.original.security.target },
    {
      id: "actions",
      cell: ({ row }) => (
        <div className="flex justify-end gap-1">
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={m.inbound_edit()}
            onClick={() => editing.show(row.original)}
          >
            <PencilIcon />
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={m.inbound_clone()}
            onClick={() => cloning.show(row.original)}
          >
            <CopyPlusIcon />
          </Button>
          <ConfirmAction
            trigger={
              <Button variant="ghost" size="icon-sm" aria-label={m.delete()}>
                <Trash2Icon />
              </Button>
            }
            title={m.inbound_delete_title()}
            description={m.inbound_delete_description({ name: row.original.name })}
            confirmLabel={m.delete()}
            onConfirm={() => remove.mutateAsync(row.original.id)}
          />
        </div>
      ),
    },
  ];

  return (
    <section className="flex min-w-0 flex-col gap-3">
      <div className="flex items-center justify-between gap-2">
        <h2 className="font-heading text-base font-semibold">{m.inbounds()}</h2>
        <Button variant="outline" onClick={() => setCreating(true)}>
          <PlusIcon />
          {m.inbound_add()}
        </Button>
      </div>
      <DataTable columns={columns} data={node.inbounds} />
      <InboundDialog nodeId={node.id} open={creating} onOpenChange={setCreating} />
      <InboundDialog
        nodeId={node.id}
        inbound={editing.target ?? undefined}
        open={editing.open}
        onOpenChange={editing.onOpenChange}
      />
      {cloning.target && (
        <CloneInboundDialog inbound={cloning.target} open={cloning.open} onOpenChange={cloning.onOpenChange} />
      )}
    </section>
  );
}
