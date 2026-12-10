import type { HelperItem, HelperItemState, TuningItem } from "@airnode/protocol";
import { queryOptions, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ColumnDef } from "@tanstack/react-table";
import { CircleCheckIcon, CircleSlashIcon, CircleXIcon, RefreshCwIcon, WaypointsIcon } from "lucide-react";
import type { ReactNode } from "react";
import { DataTable } from "@/components/data-table";
import { QueryError } from "@/components/query-error";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Field, FieldContent, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import { toast } from "@/components/ui/toast";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { api, unwrap } from "@/lib/api";
import { formatDateTime } from "@/lib/format";
import type { NodeDetail } from "@/lib/nodes";
import { m } from "@/paraglide/messages.js";
import { TUNING_ITEMS } from "../../shared/tuning.ts";

const ITEMS: Record<TuningItem, { label: () => string; description: () => string }> = {
  network: { label: m.node_tuning_network, description: m.node_tuning_network_description },
  resources: { label: m.node_tuning_resources, description: m.node_tuning_resources_description },
  timeSync: { label: m.node_tuning_time_sync, description: m.node_tuning_time_sync_description },
  firewall: { label: m.node_tuning_firewall, description: m.node_tuning_firewall_description },
};

type ShownState = HelperItemState | "pending";

const STATE_LABELS: Record<ShownState, () => string> = {
  on: m.node_tuning_state_on,
  off: m.node_tuning_state_off,
  unsupported: m.node_tuning_state_unsupported,
  failed: m.node_tuning_state_failed,
  pending: m.node_tuning_state_pending,
};

const STATE_ICONS: Record<Exclude<ShownState, "off">, ReactNode> = {
  on: <CircleCheckIcon />,
  unsupported: <CircleSlashIcon />,
  failed: <CircleXIcon />,
  pending: <Spinner />,
};

/** 调优项状态只用图标表示，文字放在 Tooltip 中；未启用时不显示 */
function StateIcon({ state }: { state: ShownState }) {
  if (state === "off") return null;
  return (
    <Tooltip>
      <TooltipTrigger
        render={<span role="img" tabIndex={0} aria-label={STATE_LABELS[state]()} />}
        className="inline-flex text-muted-foreground [&_svg]:size-4"
      >
        {STATE_ICONS[state]}
      </TooltipTrigger>
      <TooltipContent>{STATE_LABELS[state]()}</TooltipContent>
    </Tooltip>
  );
}

/** helper 的结果是否对应当前开关：generation 不同，或开关与结果不一致时视为应用中 */
function shownState(node: NodeDetail, item: TuningItem, result: HelperItem | undefined): ShownState | null {
  const helper = node.live.status?.helper;
  if (!helper || !result) return null;
  if (helper.generation !== node.tuningGeneration) return "pending";
  const enabled = node.tuning[item];
  if (enabled && result.state === "off") return "pending";
  if (!enabled && result.state === "on" && item !== "timeSync") return "pending";
  return result.state;
}

export function TuningSection({ node }: { node: NodeDetail }) {
  const queryClient = useQueryClient();
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["admin", "nodes", node.id] });
  const toggle = useMutation({
    mutationFn: (input: Partial<Record<TuningItem, boolean>>) =>
      unwrap(api.admin.nodes[":id"].tuning.$patch({ param: { id: node.id }, json: input })),
    onSuccess: refresh,
    onError: () => toast.add({ type: "error", title: m.error_generic() }),
  });
  const reapply = useMutation({
    mutationFn: () => unwrap(api.admin.nodes[":id"].tuning.reapply.$post({ param: { id: node.id } })),
    onSuccess: async () => {
      toast.add({ type: "success", title: m.node_tuning_reapplied() });
      await refresh();
    },
    onError: () => toast.add({ type: "error", title: m.error_generic() }),
  });
  const helper = node.live.status?.helper;

  return (
    <section className="flex min-w-0 flex-col gap-3">
      <div className="flex items-center justify-between gap-2">
        <h2 className="font-heading text-base font-semibold">{m.node_tuning()}</h2>
        <Button variant="outline" disabled={reapply.isPending} onClick={() => reapply.mutate()}>
          {reapply.isPending ? <Spinner /> : <RefreshCwIcon />}
          {m.node_tuning_reapply()}
        </Button>
      </div>
      {!helper && (
        <Alert>
          <AlertDescription>{m.node_tuning_unknown()}</AlertDescription>
        </Alert>
      )}
      {helper?.hopError && (
        <Alert variant="destructive">
          <WaypointsIcon />
          <AlertTitle>{m.node_hop_failed_title()}</AlertTitle>
          <AlertDescription>
            <p className="font-mono text-xs break-all">{helper.hopError}</p>
          </AlertDescription>
        </Alert>
      )}
      <FieldGroup>
        {TUNING_ITEMS.map((item) => {
          const result = helper?.items[item];
          const state = shownState(node, item, result);
          const detail = result?.message && state !== "pending" ? result.message : null;
          return (
            <Field key={item} orientation="horizontal">
              <FieldContent>
                <div className="flex flex-wrap items-center gap-2">
                  <FieldLabel htmlFor={`tuning-${item}`}>{ITEMS[item].label()}</FieldLabel>
                  {state && <StateIcon state={state} />}
                </div>
                <FieldDescription>{ITEMS[item].description()}</FieldDescription>
                {detail && <FieldDescription className="font-mono text-xs break-all">{detail}</FieldDescription>}
              </FieldContent>
              <Switch
                id={`tuning-${item}`}
                checked={node.tuning[item]}
                disabled={toggle.isPending}
                onCheckedChange={(checked) => toggle.mutate({ [item]: checked })}
              />
            </Field>
          );
        })}
      </FieldGroup>
    </section>
  );
}

const nodeEventsQuery = (id: string) =>
  queryOptions({
    queryKey: ["admin", "nodes", id, "events"],
    queryFn: () => unwrap(api.admin.nodes[":id"].events.$get({ param: { id } })),
    refetchInterval: 60_000,
  });

type NodeEvent = { id: string; type: string; createdAt: string };

function NodeEventBadge({ type }: { type: string }) {
  switch (type) {
    case "node.offline":
      return <Badge variant="destructive">{m.node_event_offline()}</Badge>;
    case "node.over_cap":
      return <Badge variant="destructive">{m.node_event_over_cap()}</Badge>;
    case "node.traffic_warning":
      return <Badge variant="warning">{m.node_event_traffic_warning()}</Badge>;
    case "node.cap_restored":
      return <Badge variant="success">{m.node_event_cap_restored()}</Badge>;
    case "certificate.failed":
      return <Badge variant="destructive">{m.node_event_certificate_failed()}</Badge>;
    case "node.online":
      return <Badge variant="success">{m.node_event_online()}</Badge>;
    case "user.ip_limit_exceeded":
      return <Badge variant="warning">{m.node_event_ip_limit_exceeded()}</Badge>;
    default:
      return <Badge variant="secondary">{type}</Badge>;
  }
}

export function NodeEventsSection({ nodeId }: { nodeId: string }) {
  const { data, isPending, isError, refetch } = useQuery(nodeEventsQuery(nodeId));
  const eventColumns: ColumnDef<NodeEvent>[] = [
    {
      id: "event",
      header: m.node_event(),
      cell: ({ row }) => <NodeEventBadge type={row.original.type} />,
    },
    {
      id: "time",
      header: m.node_event_time(),
      cell: ({ row }) => (
        <span className="text-muted-foreground tabular-nums">{formatDateTime(row.original.createdAt)}</span>
      ),
    },
  ];
  return (
    <section className="flex min-w-0 flex-col gap-3">
      <h2 className="font-heading text-base font-semibold">{m.node_events()}</h2>
      {isError ? (
        <QueryError onRetry={() => void refetch()} className="rounded-lg border" />
      ) : isPending || !data ? (
        <Skeleton className="h-32 w-full rounded-lg" />
      ) : (
        <DataTable columns={eventColumns} data={data} emptyTitle={m.node_events_empty()} />
      )}
    </section>
  );
}
