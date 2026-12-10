import { useForm } from "@tanstack/react-form";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { GaugeIcon, PencilIcon, ServerCrashIcon } from "lucide-react";
import { useState } from "react";
import * as v from "valibot";
import { LazyUsageChart } from "@/components/lazy-usage-chart";
import { QueryError } from "@/components/query-error";
import {
  ResponsiveDialog,
  ResponsiveDialogBody,
  ResponsiveDialogCancel,
  ResponsiveDialogFooter,
} from "@/components/responsive-dialog";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { ButtonGroup } from "@/components/ui/button-group";
import { Card, CardAction, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { InputGroup, InputGroupAddon, InputGroupInput, InputGroupText } from "@/components/ui/input-group";
import { Progress, ProgressLabel, ProgressValue } from "@/components/ui/progress";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { toast } from "@/components/ui/toast";
import { api, unwrap } from "@/lib/api";
import { formatBytes, formatDateTime } from "@/lib/format";
import { type NodeDetail, nodeTrafficDailyQuery, nodeTrafficSummary } from "@/lib/nodes";
import { type TrendRange, trendQuery } from "@/lib/usage";
import { GIB, type ResetCycle } from "@/lib/users";
import { m } from "@/paraglide/messages.js";
import { NODE_TRAFFIC_DIRECTIONS } from "../../shared/node-traffic.ts";

type Direction = (typeof NODE_TRAFFIC_DIRECTIONS)[number];
type CycleType = ResetCycle["type"];
type TrafficChartMode = "proxy" | "node";

const DIRECTION_LABELS: Record<Direction, () => string> = {
  out: m.node_traffic_direction_out,
  both: m.node_traffic_direction_both,
  max: m.node_traffic_direction_max,
};

/** 按计费方向折算每天的网卡流量（与节点流量的公式一致） */
function directed(rx: number, tx: number, direction: Direction): number {
  return direction === "out" ? tx : direction === "both" ? rx + tx : Math.max(rx, tx);
}

/** 节点合并流量区：本周期节点流量进度条 + 统一的「代理流量 / 节点流量」可切换趋势卡 */
export function NodeTrafficSection({ node }: { node: NodeDetail }) {
  const [editing, setEditing] = useState(false);
  const [calibrating, setCalibrating] = useState(false);
  const [chartMode, setChartMode] = useState<TrafficChartMode>("proxy");
  const [range, setRange] = useState<TrendRange>("30d");

  const proxyTrend = useQuery({ ...trendQuery({ nodeId: node.id }, range), enabled: chartMode === "proxy" });
  const dailyTraffic = useQuery({ ...nodeTrafficDailyQuery(node.id), enabled: chartMode === "node" });

  const t = node.traffic;
  const status = node.live.online ? node.live.status : null;
  const percent = t.capBytes === null ? null : Math.min(100, (t.bytes / Math.max(t.capBytes, 1)) * 100);
  const resetText = t.period.end === null ? null : m.node_traffic_resets({ date: formatDateTime(t.period.end) });
  const meta = [DIRECTION_LABELS[t.direction](), resetText].filter(Boolean).join(" · ");

  return (
    <section className="flex min-w-0 flex-col gap-4">
      {t.overCap && (
        <Alert variant="destructive">
          <ServerCrashIcon />
          <AlertTitle>{m.node_traffic_over_cap_title()}</AlertTitle>
          <AlertDescription>{m.node_traffic_over_cap_description()}</AlertDescription>
        </Alert>
      )}
      {status?.nodeTrafficError && (
        <Alert variant="destructive">
          <AlertTitle>{m.node_traffic_error_title()}</AlertTitle>
          <AlertDescription>
            <p className="font-mono text-xs break-all">{status.nodeTrafficError}</p>
            <p>{m.node_traffic_error_description()}</p>
          </AlertDescription>
        </Alert>
      )}
      {status && !status.nodeTraffic && !status.nodeTrafficError && (
        <Alert>
          <AlertDescription>{m.node_traffic_unsupported()}</AlertDescription>
        </Alert>
      )}

      <Card>
        <CardHeader>
          <CardTitle>{m.usage_trend_node()}</CardTitle>
          <CardAction>
            <ButtonGroup>
              <Button variant="outline" size="sm" onClick={() => setCalibrating(true)}>
                <GaugeIcon />
                {m.node_traffic_calibrate()}
              </Button>
              <Button variant="outline" size="sm" onClick={() => setEditing(true)}>
                <PencilIcon />
                {m.node_traffic_settings()}
              </Button>
            </ButtonGroup>
          </CardAction>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          {percent === null ? (
            <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-xs">
              <span className="font-medium text-foreground tabular-nums">
                {m.node_traffic()}: {formatBytes(t.bytes)} · {m.node_traffic_unlimited()}
              </span>
              <span className="text-muted-foreground">{meta}</span>
            </div>
          ) : (
            <div className="flex flex-col gap-1.5">
              <Progress value={percent}>
                <ProgressLabel className="text-xs tabular-nums">{nodeTrafficSummary(t)}</ProgressLabel>
                <ProgressValue className="text-xs">{() => `${percent.toFixed(0)}%`}</ProgressValue>
              </Progress>
              <p className="text-xs text-muted-foreground">{meta}</p>
            </div>
          )}
          <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-3">
            <Tabs value={chartMode} onValueChange={(v) => setChartMode(v as TrafficChartMode)}>
              <TabsList>
                <TabsTrigger value="proxy">{m.node_traffic_tab_proxy()}</TabsTrigger>
                <TabsTrigger value="node">{m.node_traffic_tab_node()}</TabsTrigger>
              </TabsList>
            </Tabs>
            {chartMode === "proxy" && (
              <Tabs value={range} onValueChange={(v) => setRange(v as TrendRange)}>
                <TabsList>
                  <TabsTrigger value="24h">{m.usage_range_24h()}</TabsTrigger>
                  <TabsTrigger value="30d">{m.usage_range_30d()}</TabsTrigger>
                </TabsList>
              </Tabs>
            )}
          </div>
          {chartMode === "proxy" ? (
            proxyTrend.isError ? (
              <QueryError onRetry={() => void proxyTrend.refetch()} />
            ) : proxyTrend.data ? (
              <LazyUsageChart
                points={proxyTrend.data.points.map((p) => ({ at: p.at, bytes: p.rawBytes }))}
                timeZone={proxyTrend.data.timezone}
                granularity={range === "24h" ? "hour" : "day"}
                label={m.usage_raw()}
              />
            ) : (
              <Skeleton className="h-48 w-full" />
            )
          ) : dailyTraffic.isError ? (
            <QueryError onRetry={() => void dailyTraffic.refetch()} />
          ) : dailyTraffic.data ? (
            <LazyUsageChart
              points={dailyTraffic.data.points.map((p) => ({ at: p.at, bytes: directed(p.rx, p.tx, t.direction) }))}
              timeZone={dailyTraffic.data.timezone}
              granularity="day"
              label={m.node_traffic()}
            />
          ) : (
            <Skeleton className="h-48 w-full" />
          )}
        </CardContent>
      </Card>

      <NodeTrafficDialog node={node} open={editing} onOpenChange={setEditing} />
      <CalibrateDialog node={node} open={calibrating} onOpenChange={setCalibrating} />
    </section>
  );
}

const intIn = (min: number, max: number) => (s: string) => /^\d+$/.test(s) && Number(s) >= min && Number(s) <= max;
const isGiB = (s: string) => /^\d+(\.\d+)?$/.test(s);

const settingsSchema = () =>
  v.pipe(
    v.object({
      capGiB: v.pipe(
        v.string(),
        v.trim(),
        v.check((s) => s === "" || (isGiB(s) && Number(s) > 0), m.node_traffic_invalid()),
      ),
      direction: v.picklist(NODE_TRAFFIC_DIRECTIONS),
      cycleType: v.picklist(["monthly", "every", "never"]),
      cycleValue: v.string(),
    }),
    v.forward(
      v.check(
        (x) =>
          x.cycleType === "never" ||
          (x.cycleType === "monthly" ? intIn(1, 31)(x.cycleValue) : intIn(1, 3650)(x.cycleValue)),
        m.user_cycle_invalid(),
      ),
      ["cycleValue"],
    ),
  );

type SettingsValues = v.InferInput<ReturnType<typeof settingsSchema>>;

function NodeTrafficDialog({
  node,
  open,
  onOpenChange,
}: {
  node: NodeDetail;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <ResponsiveDialog open={open} onOpenChange={onOpenChange} title={m.node_traffic_settings()}>
      <NodeTrafficForm node={node} onDone={() => onOpenChange(false)} />
    </ResponsiveDialog>
  );
}

function NodeTrafficForm({ node, onDone }: { node: NodeDetail; onDone: () => void }) {
  const queryClient = useQueryClient();
  const cycle = node.trafficResetCycle;
  const defaultValues: SettingsValues = {
    capGiB: node.trafficCapBytes === null ? "" : String(+(node.trafficCapBytes / GIB).toFixed(3)),
    direction: node.trafficDirection,
    cycleType: cycle.type,
    cycleValue: cycle.type === "monthly" ? String(cycle.day) : cycle.type === "every" ? String(cycle.days) : "30",
  };
  const form = useForm({
    defaultValues,
    validators: { onSubmit: settingsSchema() },
    onSubmit: async ({ value }) => {
      const resetCycle: ResetCycle =
        value.cycleType === "monthly"
          ? { type: "monthly", day: Number(value.cycleValue) }
          : value.cycleType === "every"
            ? { type: "every", days: Number(value.cycleValue) }
            : { type: "never" };
      const json = {
        capBytes: value.capGiB.trim() === "" ? null : Math.round(Number(value.capGiB) * GIB),
        direction: value.direction,
        resetCycle,
      };
      try {
        await unwrap(api.admin.nodes[":id"].traffic.$patch({ param: { id: node.id }, json }));
        await queryClient.invalidateQueries({ queryKey: ["admin", "nodes"] });
        toast.add({ type: "success", title: m.saved() });
        onDone();
      } catch {
        toast.add({ type: "error", title: m.error_generic() });
      }
    },
  });

  return (
    <form
      className="flex min-h-0 flex-1 flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        void form.handleSubmit();
      }}
    >
      <ResponsiveDialogBody>
        <FieldGroup>
          <form.Field name="capGiB">
            {(field) => {
              const invalid = !field.state.meta.isValid;
              return (
                <Field data-invalid={invalid}>
                  <FieldLabel htmlFor="node-traffic-cap">{m.node_traffic_cap()}</FieldLabel>
                  <InputGroup>
                    <InputGroupInput
                      id="node-traffic-cap"
                      inputMode="decimal"
                      placeholder={m.node_traffic_unlimited()}
                      value={field.state.value}
                      onBlur={field.handleBlur}
                      onChange={(e) => field.handleChange(e.target.value)}
                      aria-invalid={invalid}
                    />
                    <InputGroupAddon align="inline-end">
                      <InputGroupText>GiB</InputGroupText>
                    </InputGroupAddon>
                  </InputGroup>
                  {invalid && <FieldError errors={field.state.meta.errors} />}
                </Field>
              );
            }}
          </form.Field>
          <form.Field name="direction">
            {(field) => (
              <Field>
                <FieldLabel htmlFor="node-traffic-direction">{m.node_traffic_direction()}</FieldLabel>
                <Select
                  items={NODE_TRAFFIC_DIRECTIONS.map((d) => ({ value: d, label: DIRECTION_LABELS[d]() }))}
                  value={field.state.value}
                  onValueChange={(next) => next && field.handleChange(next as Direction)}
                >
                  <SelectTrigger id="node-traffic-direction" className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {NODE_TRAFFIC_DIRECTIONS.map((d) => (
                      <SelectItem key={d} value={d}>
                        {DIRECTION_LABELS[d]()}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
            )}
          </form.Field>
          <div className="grid grid-cols-2 gap-4">
            <form.Field name="cycleType">
              {(field) => (
                <Field>
                  <FieldLabel htmlFor="node-traffic-cycle">{m.user_reset_cycle()}</FieldLabel>
                  <Select
                    items={[
                      { value: "monthly", label: m.user_cycle_monthly() },
                      { value: "every", label: m.user_cycle_every() },
                      { value: "never", label: m.user_cycle_never() },
                    ]}
                    value={field.state.value}
                    onValueChange={(next) => next && field.handleChange(next as CycleType)}
                  >
                    <SelectTrigger id="node-traffic-cycle" className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="monthly">{m.user_cycle_monthly()}</SelectItem>
                      <SelectItem value="every">{m.user_cycle_every()}</SelectItem>
                      <SelectItem value="never">{m.user_cycle_never()}</SelectItem>
                    </SelectContent>
                  </Select>
                </Field>
              )}
            </form.Field>
            <form.Subscribe selector={(s) => s.values.cycleType}>
              {(cycleType) =>
                cycleType !== "never" && (
                  <form.Field name="cycleValue">
                    {(field) => {
                      const invalid = !field.state.meta.isValid;
                      return (
                        <Field data-invalid={invalid}>
                          <FieldLabel htmlFor="node-traffic-cycle-value">
                            {cycleType === "monthly" ? m.user_cycle_day() : m.user_cycle_days()}
                          </FieldLabel>
                          <Input
                            id="node-traffic-cycle-value"
                            inputMode="numeric"
                            value={field.state.value}
                            onBlur={field.handleBlur}
                            onChange={(e) => field.handleChange(e.target.value)}
                            aria-invalid={invalid}
                          />
                          {invalid && <FieldError errors={field.state.meta.errors} />}
                        </Field>
                      );
                    }}
                  </form.Field>
                )
              }
            </form.Subscribe>
          </div>
        </FieldGroup>
      </ResponsiveDialogBody>
      <ResponsiveDialogFooter>
        <ResponsiveDialogCancel />
        <form.Subscribe selector={(s) => s.isSubmitting}>
          {(submitting) => (
            <Button type="submit" disabled={submitting}>
              {submitting && <Spinner />}
              {m.save()}
            </Button>
          )}
        </form.Subscribe>
      </ResponsiveDialogFooter>
    </form>
  );
}

const calibrateSchema = () =>
  v.object({
    usedGiB: v.pipe(v.string(), v.trim(), v.check(isGiB, m.node_traffic_invalid())),
  });

function CalibrateDialog({
  node,
  open,
  onOpenChange,
}: {
  node: NodeDetail;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <ResponsiveDialog
      open={open}
      onOpenChange={onOpenChange}
      title={m.node_traffic_calibrate()}
      description={m.node_traffic_calibrate_description()}
    >
      <CalibrateForm node={node} onDone={() => onOpenChange(false)} />
    </ResponsiveDialog>
  );
}

function CalibrateForm({ node, onDone }: { node: NodeDetail; onDone: () => void }) {
  const queryClient = useQueryClient();
  const form = useForm({
    defaultValues: { usedGiB: String(+(node.traffic.bytes / GIB).toFixed(3)) },
    validators: { onSubmit: calibrateSchema() },
    onSubmit: async ({ value }) => {
      try {
        await unwrap(
          api.admin.nodes[":id"].traffic.calibration.$post({
            param: { id: node.id },
            json: { bytes: Math.round(Number(value.usedGiB) * GIB) },
          }),
        );
        await queryClient.invalidateQueries({ queryKey: ["admin", "nodes"] });
        toast.add({ type: "success", title: m.saved() });
        onDone();
      } catch {
        toast.add({ type: "error", title: m.error_generic() });
      }
    },
  });
  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        void form.handleSubmit();
      }}
    >
      <FieldGroup>
        <form.Field name="usedGiB">
          {(field) => {
            const invalid = !field.state.meta.isValid;
            return (
              <Field data-invalid={invalid}>
                <FieldLabel htmlFor="node-traffic-used">{m.node_traffic_used()}</FieldLabel>
                <InputGroup>
                  <InputGroupInput
                    id="node-traffic-used"
                    inputMode="decimal"
                    autoFocus
                    value={field.state.value}
                    onBlur={field.handleBlur}
                    onChange={(e) => field.handleChange(e.target.value)}
                    aria-invalid={invalid}
                  />
                  <InputGroupAddon align="inline-end">
                    <InputGroupText>GiB</InputGroupText>
                  </InputGroupAddon>
                </InputGroup>
                <FieldDescription>{DIRECTION_LABELS[node.traffic.direction]()}</FieldDescription>
                {invalid && <FieldError errors={field.state.meta.errors} />}
              </Field>
            );
          }}
        </form.Field>
      </FieldGroup>
      <ResponsiveDialogFooter>
        <ResponsiveDialogCancel />
        <form.Subscribe selector={(s) => s.isSubmitting}>
          {(submitting) => (
            <Button type="submit" disabled={submitting}>
              {submitting && <Spinner />}
              {m.save()}
            </Button>
          )}
        </form.Subscribe>
      </ResponsiveDialogFooter>
    </form>
  );
}
