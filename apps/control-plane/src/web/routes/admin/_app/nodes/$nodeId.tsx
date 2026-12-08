import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, createFileRoute, useNavigate } from "@tanstack/react-router";
import type { ColumnDef } from "@tanstack/react-table";
import {
  ArrowLeftIcon,
  CopyPlusIcon,
  PencilIcon,
  PlusIcon,
  RefreshCwIcon,
  ServerOffIcon,
  ShieldAlertIcon,
  TerminalIcon,
  Trash2Icon,
} from "lucide-react";
import { useState } from "react";
import { AgentUpgradeNotice } from "@/components/agent-upgrade";
import { ConfirmAction } from "@/components/confirm-action";
import { DataTable } from "@/components/data-table";
import { CloneInboundDialog, InboundDialog } from "@/components/inbound-dialogs";
import { EditNodeDialog, ReinstallDialog } from "@/components/node-dialogs";
import { NodeDiagnosticsTab } from "@/components/node-diagnostics";
import { NodeStatusBadge } from "@/components/node-status-badge";
import { NodeTrafficSection } from "@/components/node-traffic";
import { NodeEventsSection, TuningSection } from "@/components/node-tuning";
import { QueryError } from "@/components/query-error";
import { RoutingRulesSection } from "@/components/routing-rules-section";
import { StatCard } from "@/components/stat-card";
import { UsageTrendCard } from "@/components/usage-trend";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { toast } from "@/components/ui/toast";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useDialog } from "@/hooks/use-dialog";
import { ApiError, api, unwrap } from "@/lib/api";
import { formatBitrate, formatBytes, formatDateTime, formatDuration, formatPercent } from "@/lib/format";
import { type InboundItem, type NodeDetail, inboundDetails, inboundKindLabel, nodeQuery, nodeState } from "@/lib/nodes";
import { chainReasonLabel, formatTargetReferencedError } from "@/lib/outbounds";
import { m } from "@/paraglide/messages.js";
import { pageTitle } from "@/lib/title";
import { PageHeader } from "@/components/page-header";

export const Route = createFileRoute("/admin/_app/nodes/$nodeId")({
  head: () => ({ meta: [{ title: pageTitle(m.nav_nodes()) }] }),
  component: NodeDetailPage,
});

function NodeDetailPage() {
  const { nodeId } = Route.useParams();
  const { data, isPending, isError, error, refetch } = useQuery(nodeQuery(nodeId));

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
  if (isError) return <QueryError onRetry={() => void refetch()} className="flex-1" />;
  if (isPending || !data) {
    return (
      <div className="flex flex-col gap-4">
        <PageHeader>
          <Skeleton className="h-5 w-40" />
        </PageHeader>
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
  const [editing, setEditing] = useState(false);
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
    onError: (error) => {
      if (error instanceof ApiError && error.code === "node_referenced_by_outbound") {
        toast.add({ type: "error", title: formatTargetReferencedError(error, "node") });
        return;
      }
      toast.add({ type: "error", title: m.error_generic() });
    },
  });

  const reissue = useMutation({
    mutationFn: () => unwrap(api.admin.nodes[":id"].certificate.$post({ param: { id: node.id } })),
    onSuccess: async ({ result }) => {
      const title =
        result === "started"
          ? m.node_certificate_reissue_started()
          : result === "in_progress"
            ? m.node_certificate_reissue_running()
            : m.node_certificate_not_needed();
      toast.add({ type: result === "not_needed" ? "info" : "success", title });
      await queryClient.invalidateQueries({ queryKey: ["admin", "nodes", node.id] });
    },
    onError: () => toast.add({ type: "error", title: m.error_generic() }),
  });
  const job = node.certificateJob;
  const issuing = job !== null && ["queued", "running", "waiting", "paused"].includes(job.status);

  return (
    <div className="flex min-w-0 flex-col gap-8">
      <PageHeader>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={m.back()}
          nativeButton={false}
          render={<Link to="/admin/nodes" />}
        >
          <ArrowLeftIcon />
        </Button>
        <h1 className="truncate font-heading text-base font-semibold">{node.name}</h1>
        <NodeStatusBadge state={state} />
      </PageHeader>
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="outline" onClick={() => setEditing(true)}>
          <PencilIcon />
          {m.node_edit()}
        </Button>
        <Button variant="outline" onClick={() => setReinstalling(true)}>
          <TerminalIcon />
          {m.node_install_title()}
        </Button>
        {node.dns && (
          <Button variant="outline" disabled={reissue.isPending || issuing} onClick={() => reissue.mutate()}>
            {reissue.isPending || issuing ? <Spinner /> : <RefreshCwIcon />}
            {issuing ? m.node_certificate_issuing() : m.node_certificate_reissue()}
          </Button>
        )}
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

      {job?.status === "errored" && (
        <Alert variant="destructive">
          <ShieldAlertIcon />
          <AlertTitle>{m.node_certificate_failed_title()}</AlertTitle>
          <AlertDescription>
            {job.error && <p className="font-mono text-xs break-all">{job.error}</p>}
            <p>{m.node_certificate_failed_description()}</p>
          </AlertDescription>
        </Alert>
      )}

      {node.enrolled && <AgentUpgradeNotice node={node} />}
      {node.v2OutboundsUnsupported && (
        <Alert>
          <ShieldAlertIcon />
          <AlertTitle>{m.node_v2_outbounds_unsupported_title()}</AlertTitle>
          <AlertDescription>{m.node_v2_outbounds_unsupported_description()}</AlertDescription>
        </Alert>
      )}
      {node.v2IpLimitUnsupported && (
        <Alert>
          <ShieldAlertIcon />
          <AlertTitle>{m.node_v2_ip_limit_unsupported_title()}</AlertTitle>
          <AlertDescription>{m.node_v2_ip_limit_unsupported_description()}</AlertDescription>
        </Alert>
      )}
      {node.ipLimitedUsers.length > 0 && (
        <Alert>
          <ShieldAlertIcon />
          <AlertTitle>{m.node_ip_limited_users_title()}</AlertTitle>
          <AlertDescription>
            {node.ipLimitedUsers.map((u) => (
              <p key={u.userId}>
                <Link to="/admin/users/$userId" params={{ userId: u.userId }} className="font-medium hover:underline">
                  {u.userName}
                </Link>
                {": "}
                {m.user_ip_limit_cooldown_detail({
                  active: String(u.activeIps),
                  limit: String(u.limit),
                  until: formatDateTime(u.until),
                })}
              </p>
            ))}
          </AlertDescription>
        </Alert>
      )}
      {node.chainWarnings.length > 0 && (
        <Alert variant="destructive">
          <ShieldAlertIcon />
          <AlertTitle>{m.node_chain_warnings_title()}</AlertTitle>
          <AlertDescription>
            {node.chainWarnings.map((w) => (
              <p key={w.outboundId}>
                {w.outboundName}: {chainReasonLabel(w.reason)}
              </p>
            ))}
          </AlertDescription>
        </Alert>
      )}
      <Tabs defaultValue="overview" className="gap-6">
        <TabsList variant="line">
          <TabsTrigger value="overview">{m.node_tab_overview()}</TabsTrigger>
          <TabsTrigger value="diagnostics">{m.node_tab_diagnostics()}</TabsTrigger>
        </TabsList>

        <TabsContent value="overview" className="flex min-w-0 flex-col gap-8">
          {node.enrolled && <NodeOverview node={node} />}
          {node.enrolled && <NodeTrafficSection node={node} />}
          {node.enrolled && <UsageTrendCard title={m.usage_trend_node()} scope={{ nodeId: node.id }} metric="raw" />}
          <InboundSection node={node} />
          <RoutingRulesSection nodeId={node.id} defaultOutboundId={node.defaultOutboundId} inbounds={node.inbounds} />
          {node.enrolled && <TuningSection node={node} />}
          {node.enrolled && <NodeEventsSection nodeId={node.id} />}
        </TabsContent>

        <TabsContent value="diagnostics" className="min-w-0">
          <NodeDiagnosticsTab node={node} />
        </TabsContent>
      </Tabs>

      <EditNodeDialog node={node} open={editing} onOpenChange={setEditing} />
      <ReinstallDialog nodeId={node.id} open={reinstalling} onOpenChange={setReinstalling} />
    </div>
  );
}

function NodeOverview({ node }: { node: NodeDetail }) {
  const s = node.live.online ? node.live.status : null;
  const info: { key: string; label: string; value: string; mono?: boolean; tooltip?: boolean }[] = [
    { key: "ipv4", label: m.node_ipv4(), value: node.publicIpv4 ?? "—", mono: node.publicIpv4 !== null },
    {
      key: "ipv6",
      label: m.node_ipv6(),
      value: node.publicIpv6 ?? "—",
      mono: node.publicIpv6 !== null,
      tooltip: node.publicIpv6 !== null,
    },
    { key: "hostname", label: m.node_hostname(), value: node.hostname ?? "—" },
    { key: "os", label: m.node_os(), value: [node.os, node.arch].filter(Boolean).join(" · ") || "—" },
    { key: "agent", label: m.node_agent_version(), value: node.agentVersion ?? "—" },
    { key: "xray", label: m.node_xray_version(), value: xrayVersionSummary(node, s) },
    {
      key: "onlineIps",
      label: m.node_online_ips(),
      value: s ? String(Object.values(s.onlineIps ?? {}).reduce((a, b) => a + b, 0)) : "—",
    },
    { key: "multiplier", label: m.node_traffic_multiplier(), value: `×${node.trafficMultiplier}` },
    {
      key: "revision",
      label: m.node_revision(),
      value: `${node.live.appliedRevision ?? "—"} / ${node.live.desiredRevision}`,
    },
    {
      key: "lastSeen",
      label: m.node_last_seen(),
      value: node.lastSeenAt ? formatDateTime(node.lastSeenAt) : m.never(),
    },
    ...(node.dns ? [{ key: "dnsHost", label: m.node_dns_hostname(), value: node.dns.hostname }] : []),
    ...(node.dns?.cdnHostname ? [{ key: "cdnHost", label: m.node_cdn_hostname(), value: node.dns.cdnHostname }] : []),
    ...(node.acmeCertificate
      ? [{ key: "acme", label: m.node_acme_certificate(), value: acmeSummary(node.acmeCertificate) }]
      : []),
    ...(node.certificate
      ? [{ key: "selfSigned", label: m.node_certificate(), value: node.certificate.fingerprintSha256 }]
      : []),
  ];
  return (
    <section className="flex flex-col gap-4">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <StatCard title={m.node_cpu()} value={s ? formatPercent(s.cpu) : "—"} />
        <StatCard
          title={m.node_memory()}
          value={s ? formatPercent((s.memory.used / Math.max(s.memory.total, 1)) * 100) : "—"}
          {...(s ? { detail: `${formatBytes(s.memory.used)} / ${formatBytes(s.memory.total)}` } : {})}
        />
        <StatCard title={m.node_load()} value={s ? s.load.map((l) => l.toFixed(2)).join(" ") : "—"} />
        <StatCard
          title={m.node_network()}
          value={s ? `↓ ${formatBitrate(s.net.rxBps)}` : "—"}
          {...(s ? { detail: `↑ ${formatBitrate(s.net.txBps)} · ${m.node_uptime()} ${formatDuration(s.uptime)}` } : {})}
        />
      </div>
      <dl className="grid grid-cols-1 gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
        {info.map(({ key, label, value, mono, tooltip }) => (
          <div key={key} className="flex min-w-0 justify-between gap-4 border-b py-1.5">
            <dt className="shrink-0 text-muted-foreground">{label}</dt>
            <dd className={`truncate text-right${mono ? " font-mono" : ""}`}>
              {tooltip ? (
                <Tooltip>
                  <TooltipTrigger render={<span className="inline-block max-w-full truncate align-bottom" />}>
                    {value}
                  </TooltipTrigger>
                  <TooltipContent className="font-mono">{value}</TooltipContent>
                </Tooltip>
              ) : (
                value
              )}
            </dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

/** 运行中的 Xray 版本（取自最新的 status：D1 中的版本只在 hello 时更新）；与目标版本不同时一并显示 */
function xrayVersionSummary(node: NodeDetail, s: NodeDetail["live"]["status"]): string {
  const running = s ? (s.xray.running ? s.xray.version : null) : node.xrayVersion;
  const stopped = s?.nodeTraffic?.overCap ? m.node_xray_over_cap() : m.node_xray_stopped();
  const current = s && !s.xray.running ? stopped : (running ?? "—");
  return running && running !== node.xrayTargetVersion
    ? `${current} · ${m.node_xray_target({ version: node.xrayTargetVersion })}`
    : current;
}

function acmeSummary(cert: NonNullable<NodeDetail["acmeCertificate"]>): string {
  return [
    cert.notAfter ? m.node_acme_expires({ date: formatDateTime(cert.notAfter) }) : null,
    cert.staging ? m.node_acme_staging() : null,
    cert.deployedAt ? null : m.node_acme_pending(),
  ]
    .filter(Boolean)
    .join(" · ");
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
    onError: (error) => {
      if (error instanceof ApiError && error.code === "inbound_referenced_by_outbound") {
        toast.add({ type: "error", title: formatTargetReferencedError(error, "inbound") });
        return;
      }
      toast.add({ type: "error", title: m.error_generic() });
    },
  });

  const columns: ColumnDef<InboundItem>[] = [
    {
      accessorKey: "name",
      header: m.name(),
      cell: ({ row }) => <span className="font-medium">{row.original.name}</span>,
    },
    { id: "kind", header: m.inbound_type(), cell: ({ row }) => inboundKindLabel(row.original.kind) },
    {
      accessorKey: "port",
      header: m.inbound_port(),
      cell: ({ row }) => `${row.original.port}/${row.original.network}`,
    },
    {
      id: "details",
      header: m.inbound_details(),
      cell: ({ row }) => <span className="font-mono text-xs">{inboundDetails(row.original)}</span>,
    },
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

  // TLS 入站依赖节点的自签证书；旧版 Agent 不上报时，这些入站不会出现在订阅中
  const missingCertificate = node.enrolled && !node.certificate && node.inbounds.some((i) => i.security.type === "tls");

  return (
    <section className="flex min-w-0 flex-col gap-3">
      {missingCertificate && (
        <Alert>
          <ShieldAlertIcon />
          <AlertTitle>{m.node_certificate_missing_title()}</AlertTitle>
          <AlertDescription>{m.node_certificate_missing_description()}</AlertDescription>
        </Alert>
      )}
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
