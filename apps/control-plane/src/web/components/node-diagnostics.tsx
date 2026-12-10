import type {
  AsyncDiagnosticKind,
  DiagnosticResultMessage,
  LogsDiagnosticData,
  OutboundPingDiagnosticData,
  SelfCheckDiagnosticData,
  SpeedtestDiagnosticData,
  StreamingPlatform,
  StreamingUnlockDiagnosticData,
  SyncDiagnosticKind,
  UnlockStatus,
} from "@airnode/protocol";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ActivityIcon,
  CopyIcon,
  FileTextIcon,
  GaugeIcon,
  GlobeIcon,
  ServerOffIcon,
  ShieldAlertIcon,
  StethoscopeIcon,
  TerminalIcon,
} from "lucide-react";
import { useEffect, useState } from "react";
import { StatCard } from "@/components/stat-card";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ButtonGroup } from "@/components/ui/button-group";
import { Card, CardAction, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { toast } from "@/components/ui/toast";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { ApiError, api, unwrap } from "@/lib/api";
import { formatBitrate, formatBytes, formatDateTime } from "@/lib/format";
import type { NodeDetail } from "@/lib/nodes";
import { m } from "@/paraglide/messages.js";

const SPEEDTEST_MIN_REMAINING_BYTES = 200 * 1024 * 1024;

const PLATFORM_LABELS: Record<StreamingPlatform, string> = {
  netflix: "Netflix",
  disney: "Disney+",
  youtube: "YouTube",
  openai: "OpenAI",
  claude: "Claude",
  tiktok: "TikTok",
  gemini: "Gemini",
};

function diagnosticErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    switch (error.code) {
      case "diagnostic_busy":
        return m.diag_error_busy();
      case "diagnostic_timeout":
        return m.diag_error_timeout();
      case "node_offline":
        return m.diag_error_offline();
      case "diagnostics_unsupported":
        return m.diag_unsupported_description();
      case "outbound_not_found":
        return m.diag_error_outbound_not_found();
      case "xray_not_running":
        return m.diag_error_xray_not_running();
      case "node_over_cap":
        return m.diag_speedtest_over_cap();
      case "node_traffic_insufficient":
        return m.diag_speedtest_low_traffic();
    }
  }
  return m.error_generic();
}

function unlockStatusMeta(status: UnlockStatus): {
  label: string;
  variant: "success" | "warning" | "secondary" | "destructive";
} {
  switch (status) {
    case "native":
      return { label: m.diag_unlock_native(), variant: "success" };
    case "dns":
      return { label: m.diag_unlock_dns(), variant: "warning" };
    case "unavailable":
      return { label: m.diag_unlock_unavailable(), variant: "secondary" };
    case "failed":
      return { label: m.diag_unlock_failed(), variant: "destructive" };
  }
}

export function NodeDiagnosticsTab({ node }: { node: NodeDetail }) {
  const queryClient = useQueryClient();
  const [syncOutbound, setSyncOutbound] = useState("direct");
  const [asyncOutbound, setAsyncOutbound] = useState("direct");
  const [activeSyncKind, setActiveSyncKind] = useState<SyncDiagnosticKind | null>(null);
  const [logsResult, setLogsResult] = useState<DiagnosticResultMessage | null>(null);
  const [selfCheckResult, setSelfCheckResult] = useState<DiagnosticResultMessage | null>(null);
  const [pingResult, setPingResult] = useState<DiagnosticResultMessage | null>(null);
  const [activeJobId, setActiveJobId] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const outboundOptions = [
    { id: "direct", name: m.diag_outbound_direct() },
    ...node.boundOutbounds.map((o) => ({ id: o.id, name: o.name })),
  ];
  const outboundName = (tag?: string) =>
    !tag || tag === "direct" ? m.diag_outbound_direct() : (outboundOptions.find((o) => o.id === tag)?.name ?? tag);

  // 确保所选出站仍在节点绑定列表中
  useEffect(() => {
    if (syncOutbound !== "direct" && !node.boundOutbounds.some((o) => o.id === syncOutbound)) {
      setSyncOutbound("direct");
    }
    if (asyncOutbound !== "direct" && !node.boundOutbounds.some((o) => o.id === asyncOutbound)) {
      setAsyncOutbound("direct");
    }
  }, [node.boundOutbounds, syncOutbound, asyncOutbound]);

  const canRun = node.enrolled && node.live.online && node.diagnosticsSupported;

  // 页面加载时恢复当前/最近 10 分钟内的异步诊断任务
  const currentJobQuery = useQuery({
    queryKey: ["admin", "nodes", node.id, "diagnostics", "current"],
    queryFn: () => unwrap(api.admin.nodes[":id"].diagnostics.current.$get({ param: { id: node.id } })),
    enabled: canRun,
    refetchOnWindowFocus: false,
  });

  const polledJobId = activeJobId ?? currentJobQuery.data?.job?.jobId ?? null;
  const pollQuery = useQuery({
    queryKey: ["admin", "nodes", node.id, "diagnostics", polledJobId],
    queryFn: () =>
      unwrap(api.admin.nodes[":id"].diagnostics[":jobId"].$get({ param: { id: node.id, jobId: polledJobId! } })),
    enabled: canRun && polledJobId !== null,
    refetchInterval: (query) => {
      if (query.state.status === "error") return false;
      const status = query.state.data?.job?.status ?? currentJobQuery.data?.job?.status;
      return status === "running" ? 2000 : false;
    },
  });

  // 轮询到达终态后同步更新 current 缓存，避免切换标签页短暂闪现过期 running 状态
  useEffect(() => {
    const job = pollQuery.data?.job;
    if (job && job.status !== "running") {
      queryClient.setQueryData(["admin", "nodes", node.id, "diagnostics", "current"], { job });
    }
  }, [pollQuery.data?.job, node.id, queryClient]);

  const asyncJob = pollQuery.isError ? null : (pollQuery.data?.job ?? currentJobQuery.data?.job ?? null);
  const isAsyncRunning = asyncJob?.status === "running";

  useEffect(() => {
    if (!isAsyncRunning) return;
    setNowMs(Date.now());
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, [isAsyncRunning]);

  const runSync = useMutation({
    mutationFn: async (input: { kind: SyncDiagnosticKind; outboundTag?: string }) => {
      setActiveSyncKind(input.kind);
      return unwrap(
        api.admin.nodes[":id"].diagnostics.$post({
          param: { id: node.id },
          json: {
            kind: input.kind,
            ...(input.outboundTag ? { outboundTag: input.outboundTag } : {}),
          },
        }),
      );
    },
    onSuccess: (res) => {
      if (res.mode !== "sync") return;
      const result = res.result;
      if (result.kind === "xray_logs" || result.kind === "agent_logs") setLogsResult(result);
      else if (result.kind === "self_check") setSelfCheckResult(result);
      else if (result.kind === "outbound_ping") setPingResult(result);
    },
    onError: (error) => toast.add({ type: "error", title: diagnosticErrorMessage(error) }),
    onSettled: () => setActiveSyncKind(null),
  });

  const startAsync = useMutation({
    mutationFn: (input: { kind: AsyncDiagnosticKind; outboundTag: string }) =>
      unwrap(
        api.admin.nodes[":id"].diagnostics.$post({
          param: { id: node.id },
          json: { kind: input.kind, outboundTag: input.outboundTag },
        }),
      ),
    onSuccess: (res) => {
      if (res.mode !== "async") return;
      setActiveJobId(res.job.jobId);
      queryClient.setQueryData(["admin", "nodes", node.id, "diagnostics", res.job.jobId], { job: res.job });
      queryClient.setQueryData(["admin", "nodes", node.id, "diagnostics", "current"], { job: res.job });
    },
    onError: (error) => toast.add({ type: "error", title: diagnosticErrorMessage(error) }),
  });

  if (!node.enrolled || !node.live.online) {
    return (
      <Empty className="rounded-lg border py-12">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <ServerOffIcon />
          </EmptyMedia>
          <EmptyTitle>{m.diag_offline_title()}</EmptyTitle>
          <EmptyDescription>{m.diag_offline_description()}</EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  }

  if (!node.diagnosticsSupported) {
    return (
      <Alert>
        <ShieldAlertIcon />
        <AlertTitle>{m.diag_unsupported_title()}</AlertTitle>
        <AlertDescription>{m.diag_unsupported_description()}</AlertDescription>
      </Alert>
    );
  }

  const remainingTraffic =
    node.traffic.capBytes === null ? null : Math.max(0, node.traffic.capBytes - node.traffic.bytes);
  const speedtestDisabledReason = node.traffic.overCap
    ? m.diag_speedtest_over_cap()
    : remainingTraffic !== null && remainingTraffic < SPEEDTEST_MIN_REMAINING_BYTES
      ? m.diag_speedtest_low_traffic()
      : null;

  const runningSeconds = isAsyncRunning && asyncJob ? Math.max(0, Math.floor((nowMs - asyncJob.startedAt) / 1000)) : 0;

  return (
    <div className="flex min-w-0 flex-col gap-6">
      {/* 自检与日志 */}
      <Card>
        <CardHeader>
          <CardTitle>{m.diag_checks_and_logs()}</CardTitle>
          <CardAction>
            <ButtonGroup>
              <Button
                variant="outline"
                size="sm"
                disabled={runSync.isPending}
                onClick={() => runSync.mutate({ kind: "self_check" })}
              >
                {activeSyncKind === "self_check" ? <Spinner /> : <StethoscopeIcon />}
                {m.diag_self_check()}
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={runSync.isPending}
                onClick={() => runSync.mutate({ kind: "xray_logs" })}
              >
                {activeSyncKind === "xray_logs" ? <Spinner /> : <TerminalIcon />}
                {m.diag_xray_logs()}
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={runSync.isPending}
                onClick={() => runSync.mutate({ kind: "agent_logs" })}
              >
                {activeSyncKind === "agent_logs" ? <Spinner /> : <FileTextIcon />}
                {m.diag_agent_logs()}
              </Button>
            </ButtonGroup>
          </CardAction>
        </CardHeader>
        {(logsResult || selfCheckResult) && (
          <CardContent className="flex flex-col gap-4">
            {selfCheckResult && <SelfCheckView result={selfCheckResult} />}
            {logsResult && <LogsView result={logsResult} />}
          </CardContent>
        )}
      </Card>

      {/* 出站连通性 */}
      <Card>
        <CardHeader>
          <CardTitle>{m.diag_outbound_ping()}</CardTitle>
          <CardAction>
            <div className="flex flex-wrap items-center gap-2">
              <Select value={syncOutbound} onValueChange={(val) => val && setSyncOutbound(val)}>
                <SelectTrigger size="sm" className="w-44" aria-label={m.nav_outbounds()}>
                  <SelectValue>{outboundName(syncOutbound)}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {outboundOptions.map((o) => (
                    <SelectItem key={o.id} value={o.id}>
                      {o.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Button
                variant="outline"
                size="sm"
                disabled={runSync.isPending}
                onClick={() => runSync.mutate({ kind: "outbound_ping", outboundTag: syncOutbound })}
              >
                {activeSyncKind === "outbound_ping" ? <Spinner /> : <ActivityIcon />}
                {m.diag_ping_run()}
              </Button>
            </div>
          </CardAction>
        </CardHeader>
        {pingResult && (
          <CardContent>
            <OutboundPingView result={pingResult} outboundLabel={outboundName(pingResult.outboundTag)} />
          </CardContent>
        )}
      </Card>

      {/* 流媒体解锁与带宽测速 */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            {m.diag_async_card_title()}
            {isAsyncRunning && (
              <Badge variant="secondary">
                <Spinner className="size-3" />
                {m.diag_running({ seconds: String(runningSeconds) })}
              </Badge>
            )}
          </CardTitle>
          <CardAction>
            <div className="flex flex-wrap items-center gap-2">
              <Select
                disabled={isAsyncRunning || startAsync.isPending}
                value={asyncOutbound}
                onValueChange={(val) => val && setAsyncOutbound(val)}
              >
                <SelectTrigger size="sm" className="w-44" aria-label={m.nav_outbounds()}>
                  <SelectValue>{outboundName(asyncOutbound)}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {outboundOptions.map((o) => (
                    <SelectItem key={o.id} value={o.id}>
                      {o.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <div className="flex items-center gap-1.5">
                <Button
                  variant="outline"
                  size="sm"
                  disabled={isAsyncRunning || startAsync.isPending}
                  onClick={() => startAsync.mutate({ kind: "streaming_unlock", outboundTag: asyncOutbound })}
                >
                  {startAsync.isPending && startAsync.variables?.kind === "streaming_unlock" ? (
                    <Spinner />
                  ) : (
                    <GlobeIcon />
                  )}
                  {m.diag_streaming_unlock()}
                </Button>
                {speedtestDisabledReason ? (
                  <Tooltip>
                    <TooltipTrigger render={<span className="inline-flex" />}>
                      <Button variant="outline" size="sm" disabled>
                        <GaugeIcon />
                        {m.diag_speedtest()}
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent>{speedtestDisabledReason}</TooltipContent>
                  </Tooltip>
                ) : (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={isAsyncRunning || startAsync.isPending}
                    onClick={() => startAsync.mutate({ kind: "speedtest", outboundTag: asyncOutbound })}
                  >
                    {startAsync.isPending && startAsync.variables?.kind === "speedtest" ? <Spinner /> : <GaugeIcon />}
                    {m.diag_speedtest()}
                  </Button>
                )}
              </div>
            </div>
          </CardAction>
        </CardHeader>

        {asyncJob && (
          <CardContent className="flex flex-col gap-4">
            {asyncJob.status === "failed" && (
              <Alert variant="destructive">
                <ShieldAlertIcon />
                <AlertTitle>
                  {asyncJob.kind === "streaming_unlock" ? m.diag_streaming_unlock() : m.diag_speedtest()}
                </AlertTitle>
                <AlertDescription className="font-mono text-xs">{asyncJob.error ?? m.error_generic()}</AlertDescription>
              </Alert>
            )}

            {asyncJob.status === "done" && asyncJob.kind === "streaming_unlock" && asyncJob.data && (
              <StreamingUnlockView
                data={asyncJob.data as StreamingUnlockDiagnosticData}
                outboundLabel={outboundName(asyncJob.outboundTag)}
                durationMs={asyncJob.durationMs}
              />
            )}

            {asyncJob.status === "done" && asyncJob.kind === "speedtest" && asyncJob.data && (
              <SpeedtestView
                data={asyncJob.data as SpeedtestDiagnosticData}
                outboundLabel={outboundName(asyncJob.outboundTag)}
                durationMs={asyncJob.durationMs}
              />
            )}
          </CardContent>
        )}
      </Card>
    </div>
  );
}

function LogsView({ result }: { result: DiagnosticResultMessage }) {
  if (!result.ok || !result.data || !("lines" in result.data)) {
    return (
      <Alert variant="destructive">
        <AlertDescription className="font-mono text-xs">{result.error ?? m.error_generic()}</AlertDescription>
      </Alert>
    );
  }
  const data = result.data as LogsDiagnosticData;
  const title = result.kind === "xray_logs" ? m.diag_xray_logs() : m.diag_agent_logs();
  const copyLogs = async () => {
    try {
      await navigator.clipboard.writeText(data.lines);
      toast.add({ type: "success", title: m.diag_logs_copied() });
    } catch {
      toast.add({ type: "error", title: m.copy_failed() });
    }
  };
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="text-sm font-medium">{title}</span>
          <Badge variant="outline" className="tabular-nums">
            {formatBytes(data.bytes)}
          </Badge>
          {data.truncated && <Badge variant="secondary">{m.diag_logs_truncated()}</Badge>}
        </div>
        {data.lines && (
          <Button variant="ghost" size="sm" onClick={() => void copyLogs()}>
            <CopyIcon />
            {m.copy()}
          </Button>
        )}
      </div>
      <pre className="max-h-96 overflow-auto rounded-md border bg-muted/40 p-3 font-mono text-xs whitespace-pre-wrap break-all text-foreground">
        {data.lines || m.diag_logs_empty()}
      </pre>
    </div>
  );
}

function SelfCheckView({ result }: { result: DiagnosticResultMessage }) {
  if (!result.ok || !result.data || !("checkedAt" in result.data)) {
    return (
      <Alert variant="destructive">
        <AlertDescription className="font-mono text-xs">{result.error ?? m.error_generic()}</AlertDescription>
      </Alert>
    );
  }
  const data = result.data as SelfCheckDiagnosticData;
  const cfg = data.xray.configSummary;
  return (
    <div className="flex flex-col gap-4">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <StatCard
          title={m.diag_self_check_xray()}
          value={data.xray.running ? (data.xray.version ?? m.diag_self_check_ok()) : m.node_xray_stopped()}
        />
        <StatCard
          title={m.diag_self_check_clock_offset()}
          value={
            data.clockOffsetMs !== undefined ? `${data.clockOffsetMs >= 0 ? "+" : ""}${data.clockOffsetMs} ms` : "—"
          }
        />
        <StatCard
          title={m.diag_self_check_config()}
          value={m.diag_self_check_io({
            inbounds: String(cfg.inboundsCount),
            outbounds: String(cfg.outboundsCount),
          })}
          detail={m.diag_self_check_rules({
            rules: String(cfg.routingRulesCount),
            strategy: cfg.domainStrategy,
          })}
        />
        <StatCard
          title={m.diag_self_check_certs()}
          value={
            data.certificates.acme ? "ACME" : data.certificates.selfSigned ? m.diag_self_check_cert_self_signed() : "—"
          }
          {...(data.certificates.acme
            ? { detail: formatDateTime(data.certificates.acme.notAfter) }
            : data.certificates.selfSigned
              ? { detail: formatDateTime(data.certificates.selfSigned.notAfter) }
              : {})}
        />
      </div>

      {data.inbounds.length > 0 && (
        <div className="flex flex-col gap-2">
          <span className="text-xs font-medium text-muted-foreground">{m.diag_self_check_inbounds()}</span>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            {data.inbounds.map((ib) => (
              <div key={ib.tag} className="flex items-center justify-between gap-2 rounded-md border px-3 py-2 text-xs">
                <span className="font-mono">
                  {ib.protocol} · {ib.port}/{ib.network}
                </span>
                <Badge variant={ib.listening ? "success" : "destructive"}>
                  {ib.listening ? m.diag_self_check_listening() : m.diag_self_check_not_listening()}
                </Badge>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

function OutboundPingView({ result, outboundLabel }: { result: DiagnosticResultMessage; outboundLabel: string }) {
  if (!result.ok || !result.data || !("target" in result.data)) {
    return (
      <Alert variant="destructive">
        <AlertDescription className="font-mono text-xs">{result.error ?? m.error_generic()}</AlertDescription>
      </Alert>
    );
  }
  const data = result.data as OutboundPingDiagnosticData;
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant={data.reachable ? "success" : "destructive"}>
          {data.reachable ? m.diag_ping_reachable() : m.diag_ping_unreachable()}
        </Badge>
        <Badge variant="outline">{outboundLabel}</Badge>
        {data.statusCode && <Badge variant="secondary">HTTP {data.statusCode}</Badge>}
      </div>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
        <StatCard title={m.diag_ping_connect()} value={data.connectMs !== undefined ? `${data.connectMs} ms` : "—"} />
        <StatCard title={m.diag_ping_ttfb()} value={data.ttfbMs !== undefined ? `${data.ttfbMs} ms` : "—"} />
        <StatCard title={m.diag_ping_exit_ip()} value={data.exitIp ?? "—"} valueClassName="font-mono text-base" />
      </div>
      {data.error && (
        <Alert variant="destructive">
          <AlertDescription className="font-mono text-xs">{data.error}</AlertDescription>
        </Alert>
      )}
    </div>
  );
}

function StreamingUnlockView({
  data,
  outboundLabel,
  durationMs,
}: {
  data: StreamingUnlockDiagnosticData;
  outboundLabel: string;
  durationMs: number | null;
}) {
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="outline">{outboundLabel}</Badge>
        {data.exitIp && (
          <Badge variant="secondary" className="font-mono">
            {m.diag_ping_exit_ip()}: {data.exitIp}
          </Badge>
        )}
        {durationMs !== null && (
          <Badge variant="outline" className="tabular-nums">
            {(durationMs / 1000).toFixed(1)}s
          </Badge>
        )}
      </div>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
        {data.items.map((item) => {
          const meta = unlockStatusMeta(item.status);
          return (
            <div key={item.platform} className="flex flex-col gap-2 rounded-lg border p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium">{PLATFORM_LABELS[item.platform]}</span>
                {item.region && <span className="font-mono text-xs text-muted-foreground">{item.region}</span>}
              </div>
              <div className="flex items-center justify-between gap-2">
                <Badge variant={meta.variant}>{meta.label}</Badge>
                <span className="font-mono text-xs text-muted-foreground tabular-nums">{item.latencyMs} ms</span>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function SpeedtestView({
  data,
  outboundLabel,
  durationMs,
}: {
  data: SpeedtestDiagnosticData;
  outboundLabel: string;
  durationMs: number | null;
}) {
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="outline">{outboundLabel}</Badge>
        {data.exitIp && (
          <Badge variant="secondary" className="font-mono">
            {m.diag_ping_exit_ip()}: {data.exitIp}
          </Badge>
        )}
        {durationMs !== null && (
          <Badge variant="outline" className="tabular-nums">
            {(durationMs / 1000).toFixed(1)}s
          </Badge>
        )}
      </div>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <StatCard
          title={m.diag_speedtest_download()}
          value={`↓ ${formatBitrate(data.downloadBps)}`}
          detail={`${formatBytes(data.downloadBytes)} · ${(data.downloadMs / 1000).toFixed(1)}s`}
        />
        <StatCard
          title={m.diag_speedtest_upload()}
          value={`↑ ${formatBitrate(data.uploadBps)}`}
          detail={`${formatBytes(data.uploadBytes)} · ${(data.uploadMs / 1000).toFixed(1)}s`}
        />
        <StatCard title={m.diag_speedtest_total()} value={formatBytes(data.totalBytes)} detail={data.provider} />
      </div>
      {data.error && (
        <Alert variant="destructive">
          <AlertDescription className="font-mono text-xs">{data.error}</AlertDescription>
        </Alert>
      )}
    </div>
  );
}
