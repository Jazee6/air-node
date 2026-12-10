import { ROUTING_PROTOCOLS, type RoutingProtocol, type RoutingRuleAction } from "@airnode/domain";
import { useForm } from "@tanstack/react-form";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ColumnDef } from "@tanstack/react-table";
import { ArrowDownIcon, ArrowUpIcon, PencilIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";
import * as v from "valibot";
import { ConfirmAction } from "@/components/confirm-action";
import { DataTable } from "@/components/data-table";
import { MultiSelect } from "@/components/multi-select";
import { QueryError } from "@/components/query-error";
import {
  ResponsiveDialog,
  ResponsiveDialogBody,
  ResponsiveDialogCancel,
  ResponsiveDialogFooter,
} from "@/components/responsive-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Field, FieldContent, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { toast } from "@/components/ui/toast";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useDialog } from "@/hooks/use-dialog";
import { ApiError, api, unwrap } from "@/lib/api";
import type { InboundItem } from "@/lib/nodes";
import {
  type OutboundItem,
  type RoutingRuleItem,
  formatCycleError,
  outboundsQuery,
  routingRulesQuery,
} from "@/lib/outbounds";
import { m } from "@/paraglide/messages.js";

function splitLines(raw: string): string[] {
  return raw
    .split(/[\r\n,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function summarizeMatch(rule: RoutingRuleItem, inboundNames: Map<string, string>): string {
  const parts: string[] = [];
  if (rule.match.domains?.length)
    parts.push(
      `${m.routing_match_domain({ count: String(rule.match.domains.length) })}: ${rule.match.domains.slice(0, 2).join(", ")}${rule.match.domains.length > 2 ? "…" : ""}`,
    );
  if (rule.match.ips?.length)
    parts.push(
      `${m.routing_match_ip({ count: String(rule.match.ips.length) })}: ${rule.match.ips.slice(0, 2).join(", ")}${rule.match.ips.length > 2 ? "…" : ""}`,
    );
  if (rule.match.ports) parts.push(`${m.routing_match_port()}: ${rule.match.ports}`);
  if (rule.match.protocols?.length) parts.push(`${m.routing_match_proto()}: ${rule.match.protocols.join(",")}`);
  if (rule.match.inboundIds?.length) {
    parts.push(
      `${m.routing_match_inbound()}: ${rule.match.inboundIds.map((id) => inboundNames.get(id) ?? id).join(", ")}`,
    );
  }
  return parts.join(" · ") || "—";
}

function actionLabel(rule: Pick<RoutingRuleItem, "action" | "outboundId">, outboundNames: Map<string, string>): string {
  if (rule.action === "direct") return m.routing_action_direct();
  if (rule.action === "block") return m.routing_action_block();
  return (rule.outboundId && outboundNames.get(rule.outboundId)) || rule.outboundId || m.routing_action_outbound();
}

export function RoutingRulesSection({
  nodeId,
  defaultOutboundId,
  inbounds,
}: {
  /** null 表示全局自定义规则；非空表示节点级路由策略与默认出站 */
  nodeId: string | null;
  defaultOutboundId?: string | null;
  inbounds?: readonly InboundItem[];
}) {
  const queryClient = useQueryClient();
  const rules = useQuery(routingRulesQuery(nodeId ?? undefined));
  const outbounds = useQuery(outboundsQuery);
  const [creating, setCreating] = useState(false);
  const editing = useDialog<RoutingRuleItem>();

  const outboundList = outbounds.data ?? [];
  const outboundNames = new Map(outboundList.map((o) => [o.id, o.name]));
  const inboundNames = new Map((inbounds ?? []).map((i) => [i.id, i.name]));
  const ruleList = rules.data ?? [];

  const setDefaultOutbound = useMutation({
    mutationFn: (nextId: string | null) =>
      unwrap(
        api.admin.nodes[":id"]["default-outbound"].$patch({
          param: { id: nodeId! },
          json: { defaultOutboundId: nextId },
        }),
      ),
    onSuccess: () => {
      toast.add({ type: "success", title: m.node_default_outbound_saved() });
      return queryClient.invalidateQueries({ queryKey: ["admin"] });
    },
    onError: (error) => {
      if (error instanceof ApiError && error.code === "routing_cycle") {
        toast.add({ type: "error", title: formatCycleError(error) });
        return;
      }
      toast.add({ type: "error", title: m.error_generic() });
    },
  });

  const toggleEnabled = useMutation({
    mutationFn: (rule: RoutingRuleItem) =>
      unwrap(
        api.admin["routing-rules"][":id"].$patch({
          param: { id: rule.id },
          json: {
            nodeId: rule.nodeId,
            name: rule.name,
            enabled: !rule.enabled,
            priority: rule.priority,
            match: {
              ...(rule.match.domains?.length ? { domains: rule.match.domains } : {}),
              ...(rule.match.ips?.length ? { ips: rule.match.ips } : {}),
              ...(rule.match.ports ? { ports: rule.match.ports } : {}),
              ...(rule.match.protocols?.length ? { protocols: rule.match.protocols as RoutingProtocol[] } : {}),
              ...(rule.match.inboundIds?.length ? { inboundIds: rule.match.inboundIds } : {}),
            },
            action: rule.action,
            outboundId: rule.outboundId,
          },
        }),
      ),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["admin"] }),
    onError: (error) => {
      if (error instanceof ApiError && error.code === "routing_cycle") {
        toast.add({ type: "error", title: formatCycleError(error) });
        return;
      }
      toast.add({ type: "error", title: m.error_generic() });
    },
  });

  const reorder = useMutation({
    mutationFn: (ids: string[]) => unwrap(api.admin["routing-rules"].reorder.$put({ json: { nodeId, ids } })),
    onSuccess: () => {
      toast.add({ type: "success", title: m.routing_rule_reordered() });
      return queryClient.invalidateQueries({ queryKey: ["admin"] });
    },
    onError: () => toast.add({ type: "error", title: m.error_generic() }),
  });

  const remove = useMutation({
    mutationFn: (id: string) => unwrap(api.admin["routing-rules"][":id"].$delete({ param: { id } })),
    onSuccess: () => {
      toast.add({ type: "success", title: m.routing_rule_deleted() });
      return queryClient.invalidateQueries({ queryKey: ["admin"] });
    },
    onError: () => toast.add({ type: "error", title: m.error_generic() }),
  });

  const move = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= ruleList.length) return;
    const ids = ruleList.map((r) => r.id);
    const [item] = ids.splice(index, 1);
    ids.splice(target, 0, item!);
    reorder.mutate(ids);
  };

  const isGlobal = nodeId === null;
  const columns: ColumnDef<RoutingRuleItem>[] = [
    {
      accessorKey: "name",
      header: m.name(),
      cell: ({ row }) => (
        <Tooltip>
          <TooltipTrigger
            render={
              <span
                className={isGlobal ? "block max-w-36 truncate font-medium" : "block max-w-48 truncate font-medium"}
              >
                {row.original.name}
              </span>
            }
          />
          <TooltipContent>{row.original.name}</TooltipContent>
        </Tooltip>
      ),
    },
    {
      id: "match",
      header: m.routing_rule_match(),
      cell: ({ row }) => {
        const summary = summarizeMatch(row.original, inboundNames);
        return (
          <Tooltip>
            <TooltipTrigger
              render={
                <span
                  className={
                    isGlobal
                      ? "block max-w-44 truncate font-mono text-xs text-muted-foreground"
                      : "block max-w-72 truncate font-mono text-xs text-muted-foreground"
                  }
                >
                  {summary}
                </span>
              }
            />
            <TooltipContent className="max-w-sm break-all font-mono text-xs">{summary}</TooltipContent>
          </Tooltip>
        );
      },
    },
    {
      id: "action",
      header: m.routing_rule_action(),
      cell: ({ row }) => (
        <Badge variant={row.original.action === "block" ? "destructive" : "secondary"}>
          {actionLabel(row.original, outboundNames)}
        </Badge>
      ),
    },
    {
      id: "enabled",
      header: m.routing_rule_enabled(),
      cell: ({ row }) => (
        <Switch
          size="sm"
          aria-label={row.original.name}
          checked={row.original.enabled}
          disabled={toggleEnabled.isPending}
          onCheckedChange={() => toggleEnabled.mutate(row.original)}
        />
      ),
    },
    {
      id: "actions",
      cell: ({ row }) => (
        <div className="flex justify-end gap-0.5">
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={m.routing_move_up()}
            disabled={row.index === 0 || reorder.isPending}
            onClick={() => move(row.index, -1)}
          >
            <ArrowUpIcon />
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={m.routing_move_down()}
            disabled={row.index === ruleList.length - 1 || reorder.isPending}
            onClick={() => move(row.index, 1)}
          >
            <ArrowDownIcon />
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={m.routing_rule_edit()}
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
            title={m.routing_rule_delete_title()}
            description={m.routing_rule_delete_description({ name: row.original.name })}
            confirmLabel={m.delete()}
            onConfirm={() => remove.mutateAsync(row.original.id)}
          />
        </div>
      ),
    },
  ];

  return (
    <section className="flex min-w-0 flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-heading text-base font-semibold">
          {nodeId ? m.routing_rules_node_title() : m.routing_rules_global_title()}
        </h2>
        <Button variant="outline" onClick={() => setCreating(true)}>
          <PlusIcon />
          {m.routing_rule_add()}
        </Button>
      </div>

      {nodeId !== null && (
        <Field className="max-w-sm">
          <FieldLabel>{m.node_default_outbound()}</FieldLabel>
          <Select
            disabled={setDefaultOutbound.isPending}
            value={defaultOutboundId ?? "__direct__"}
            onValueChange={(val) => setDefaultOutbound.mutate(val === "__direct__" || !val ? null : val)}
          >
            <SelectTrigger className="w-full">
              <SelectValue>
                {defaultOutboundId
                  ? (outboundNames.get(defaultOutboundId) ?? defaultOutboundId)
                  : m.routing_action_direct()}
              </SelectValue>
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="__direct__">{m.routing_action_direct()}</SelectItem>
              {outboundList.map((o) => (
                <SelectItem key={o.id} value={o.id}>
                  {o.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
      )}

      {rules.isError ? (
        <QueryError onRetry={() => void rules.refetch()} className="rounded-lg border" />
      ) : rules.isPending ? (
        <Skeleton className="h-32 w-full rounded-lg" />
      ) : (
        <DataTable columns={columns} data={ruleList} emptyTitle={m.routing_rule_empty()} />
      )}

      <RoutingRuleDialog
        nodeId={nodeId}
        inbounds={inbounds}
        outbounds={outboundList}
        nextPriority={(ruleList[ruleList.length - 1]?.priority ?? 0) + 10}
        open={creating}
        onOpenChange={setCreating}
      />
      <RoutingRuleDialog
        nodeId={nodeId}
        inbounds={inbounds}
        outbounds={outboundList}
        rule={editing.target ?? undefined}
        nextPriority={editing.target?.priority ?? 100}
        open={editing.open}
        onOpenChange={editing.onOpenChange}
      />
    </section>
  );
}

function RoutingRuleDialog({
  nodeId,
  inbounds,
  outbounds,
  rule,
  nextPriority,
  open,
  onOpenChange,
}: {
  nodeId: string | null;
  inbounds?: readonly InboundItem[];
  outbounds: readonly OutboundItem[];
  rule?: RoutingRuleItem;
  nextPriority: number;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <ResponsiveDialog
      open={open}
      onOpenChange={onOpenChange}
      title={rule ? m.routing_rule_edit() : m.routing_rule_add()}
    >
      <RoutingRuleForm
        key={rule?.id ?? "new"}
        nodeId={nodeId}
        inbounds={inbounds}
        outbounds={outbounds}
        rule={rule}
        nextPriority={nextPriority}
        onSaved={() => onOpenChange(false)}
      />
    </ResponsiveDialog>
  );
}

function RoutingRuleForm({
  nodeId,
  inbounds,
  outbounds,
  rule,
  nextPriority,
  onSaved,
}: {
  nodeId: string | null;
  inbounds?: readonly InboundItem[];
  outbounds: readonly OutboundItem[];
  rule?: RoutingRuleItem;
  nextPriority: number;
  onSaved: () => void;
}) {
  const queryClient = useQueryClient();
  // 全局规则禁止选 managed_chain（避免目标节点自环）
  const selectableOutbounds = nodeId === null ? outbounds.filter((o) => o.type !== "managed_chain") : outbounds;

  const schema = v.pipe(
    v.object({
      name: v.pipe(
        v.string(),
        v.trim(),
        v.nonEmpty(m.name_required()),
        v.maxLength(64, m.validation_max_length({ max: "64" })),
      ),
      enabled: v.boolean(),
      priority: v.pipe(v.string(), v.trim(), v.regex(/^\d+$/, m.validation_invalid_number())),
      domains: v.string(),
      ips: v.string(),
      ports: v.pipe(
        v.string(),
        v.trim(),
        v.check((s) => {
          if (!s) return true;
          return s.split(",").every((part) => {
            const match = /^(\d{1,5})(?:-(\d{1,5}))?$/.exec(part.trim());
            if (!match) return false;
            const a = Number(match[1]);
            const b = match[2] ? Number(match[2]) : a;
            return a >= 1 && a <= 65535 && b >= 1 && b <= 65535 && a <= b;
          });
        }, m.routing_rule_ports_invalid()),
      ),
      protocols: v.array(v.picklist(ROUTING_PROTOCOLS)),
      inboundIds: v.array(v.string()),
      action: v.picklist(["direct", "block", "outbound"] as const),
      outboundId: v.string(),
    }),
    v.forward(
      v.check(
        (val) =>
          splitLines(val.domains).length > 0 ||
          splitLines(val.ips).length > 0 ||
          val.ports.trim().length > 0 ||
          val.protocols.length > 0 ||
          val.inboundIds.length > 0,
        m.routing_rule_match_required(),
      ),
      ["domains"],
    ),
    v.forward(
      v.check((val) => val.action !== "outbound" || val.outboundId.length > 0, m.routing_select_outbound()),
      ["outboundId"],
    ),
  );

  const form = useForm({
    defaultValues: {
      name: rule?.name ?? "",
      enabled: rule?.enabled ?? true,
      priority: String(rule?.priority ?? nextPriority),
      domains: rule?.match.domains?.join("\n") ?? "",
      ips: rule?.match.ips?.join("\n") ?? "",
      ports: rule?.match.ports ?? "",
      protocols: (rule?.match.protocols ?? []) as RoutingProtocol[],
      inboundIds: rule?.match.inboundIds ?? [],
      action: (rule?.action ?? "outbound") as RoutingRuleAction,
      outboundId: rule?.outboundId ?? selectableOutbounds[0]?.id ?? "",
    },
    validators: { onSubmit: schema },
    onSubmit: async ({ value }) => {
      const domains = splitLines(value.domains);
      const ips = splitLines(value.ips);
      const ports = value.ports.trim();
      const json = {
        nodeId,
        name: value.name.trim(),
        enabled: value.enabled,
        priority: Number(value.priority.trim()),
        match: {
          ...(domains.length ? { domains } : {}),
          ...(ips.length ? { ips } : {}),
          ...(ports ? { ports } : {}),
          ...(value.protocols.length ? { protocols: value.protocols } : {}),
          ...(nodeId && value.inboundIds.length ? { inboundIds: value.inboundIds } : {}),
        },
        action: value.action,
        outboundId: value.action === "outbound" ? value.outboundId : null,
      };
      try {
        if (rule) {
          await unwrap(api.admin["routing-rules"][":id"].$patch({ param: { id: rule.id }, json }));
          toast.add({ type: "success", title: m.routing_rule_updated() });
        } else {
          await unwrap(api.admin["routing-rules"].$post({ json }));
          toast.add({ type: "success", title: m.routing_rule_created() });
        }
        await queryClient.invalidateQueries({ queryKey: ["admin"] });
        onSaved();
      } catch (error) {
        if (error instanceof ApiError) {
          if (error.code === "routing_cycle") {
            toast.add({ type: "error", title: formatCycleError(error) });
            return;
          }
          if (error.code === "too_many_rules") {
            toast.add({ type: "error", title: m.routing_too_many_rules() });
            return;
          }
        }
        toast.add({ type: "error", title: m.error_generic() });
      }
    },
  });

  const outboundNames = new Map(selectableOutbounds.map((o) => [o.id, o.name]));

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
          <div className="grid grid-cols-3 gap-3">
            <div className="col-span-2">
              <form.Field name="name">
                {(field) => {
                  const invalid = !field.state.meta.isValid;
                  return (
                    <Field data-invalid={invalid}>
                      <FieldLabel htmlFor="rule-name">{m.name()}</FieldLabel>
                      <Input
                        id="rule-name"
                        value={field.state.value}
                        onChange={(e) => field.handleChange(e.target.value)}
                        aria-invalid={invalid}
                      />
                      {invalid && <FieldError errors={field.state.meta.errors} />}
                    </Field>
                  );
                }}
              </form.Field>
            </div>
            <form.Field name="priority">
              {(field) => {
                const invalid = !field.state.meta.isValid;
                return (
                  <Field data-invalid={invalid}>
                    <FieldLabel htmlFor="rule-priority">{m.routing_rule_priority()}</FieldLabel>
                    <Input
                      id="rule-priority"
                      className="font-mono"
                      value={field.state.value}
                      onChange={(e) => field.handleChange(e.target.value)}
                      aria-invalid={invalid}
                    />
                    {invalid && <FieldError errors={field.state.meta.errors} />}
                  </Field>
                );
              }}
            </form.Field>
          </div>

          <form.Field name="domains">
            {(field) => {
              const invalid = !field.state.meta.isValid;
              return (
                <Field data-invalid={invalid}>
                  <FieldLabel htmlFor="rule-domains">{m.routing_rule_domains()}</FieldLabel>
                  <Textarea
                    id="rule-domains"
                    rows={3}
                    className="font-mono text-xs"
                    placeholder={"geosite:openai\ndomain:netflix.com"}
                    value={field.state.value}
                    onChange={(e) => field.handleChange(e.target.value)}
                    aria-invalid={invalid}
                  />
                  {invalid && <FieldError errors={field.state.meta.errors} />}
                </Field>
              );
            }}
          </form.Field>

          <form.Field name="ips">
            {(field) => (
              <Field>
                <FieldLabel htmlFor="rule-ips">{m.routing_rule_ips()}</FieldLabel>
                <Textarea
                  id="rule-ips"
                  rows={2}
                  className="font-mono text-xs"
                  placeholder={"geoip:cn\n1.1.1.1/32"}
                  value={field.state.value}
                  onChange={(e) => field.handleChange(e.target.value)}
                />
              </Field>
            )}
          </form.Field>

          <form.Field name="ports">
            {(field) => {
              const invalid = !field.state.meta.isValid;
              return (
                <Field data-invalid={invalid}>
                  <FieldLabel htmlFor="rule-ports">{m.routing_rule_ports()}</FieldLabel>
                  <Input
                    id="rule-ports"
                    className="font-mono"
                    placeholder="80,443,1000-2000"
                    value={field.state.value}
                    onChange={(e) => field.handleChange(e.target.value)}
                    aria-invalid={invalid}
                  />
                  {invalid && <FieldError errors={field.state.meta.errors} />}
                </Field>
              );
            }}
          </form.Field>

          <form.Field name="protocols">
            {(field) => (
              <Field>
                <FieldLabel>{m.routing_rule_protocols()}</FieldLabel>
                <MultiSelect
                  options={ROUTING_PROTOCOLS.map((p) => ({ value: p, label: p }))}
                  value={field.state.value}
                  onChange={(vals) => field.handleChange(vals as RoutingProtocol[])}
                  placeholder="http, tls, bittorrent"
                  empty="—"
                />
              </Field>
            )}
          </form.Field>

          {nodeId && inbounds && inbounds.length > 0 && (
            <form.Field name="inboundIds">
              {(field) => (
                <Field>
                  <FieldLabel>{m.routing_rule_inbounds()}</FieldLabel>
                  <MultiSelect
                    options={inbounds.map((i) => ({ value: i.id, label: `${i.name} (${i.port})` }))}
                    value={field.state.value}
                    onChange={(vals) => field.handleChange(vals)}
                    empty="—"
                  />
                </Field>
              )}
            </form.Field>
          )}

          <div className="grid grid-cols-2 gap-3">
            <form.Field name="action">
              {(field) => (
                <Field className="min-w-0">
                  <FieldLabel>{m.routing_rule_action()}</FieldLabel>
                  <Select value={field.state.value} onValueChange={(v) => field.handleChange(v as RoutingRuleAction)}>
                    <SelectTrigger className="w-full">
                      <SelectValue>
                        {field.state.value === "direct"
                          ? m.routing_action_direct()
                          : field.state.value === "block"
                            ? m.routing_action_block()
                            : m.routing_action_outbound()}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="outbound">{m.routing_action_outbound()}</SelectItem>
                      <SelectItem value="direct">{m.routing_action_direct()}</SelectItem>
                      <SelectItem value="block">{m.routing_action_block()}</SelectItem>
                    </SelectContent>
                  </Select>
                </Field>
              )}
            </form.Field>

            <form.Subscribe selector={(s) => s.values.action}>
              {(action) =>
                action === "outbound" && (
                  <form.Field name="outboundId">
                    {(field) => {
                      const invalid = !field.state.meta.isValid;
                      return (
                        <Field className="min-w-0" data-invalid={invalid}>
                          <FieldLabel>{m.nav_outbounds()}</FieldLabel>
                          <Select value={field.state.value} onValueChange={(v) => field.handleChange(v ?? "")}>
                            <SelectTrigger className="w-full" aria-invalid={invalid}>
                              <SelectValue>
                                {outboundNames.get(field.state.value) ?? m.routing_select_outbound()}
                              </SelectValue>
                            </SelectTrigger>
                            <SelectContent>
                              {selectableOutbounds.map((o) => (
                                <SelectItem key={o.id} value={o.id}>
                                  {o.name}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                          {invalid && <FieldError errors={field.state.meta.errors} />}
                        </Field>
                      );
                    }}
                  </form.Field>
                )
              }
            </form.Subscribe>
          </div>

          <form.Field name="enabled">
            {(field) => (
              <Field orientation="horizontal">
                <FieldContent>
                  <FieldLabel htmlFor="rule-enabled">{m.routing_rule_enabled()}</FieldLabel>
                </FieldContent>
                <Switch id="rule-enabled" checked={field.state.value} onCheckedChange={(v) => field.handleChange(v)} />
              </Field>
            )}
          </form.Field>
        </FieldGroup>
      </ResponsiveDialogBody>

      <ResponsiveDialogFooter>
        <ResponsiveDialogCancel />
        <form.Subscribe selector={(s) => s.isSubmitting}>
          {(isSubmitting) => (
            <Button type="submit" disabled={isSubmitting}>
              {isSubmitting && <Spinner />}
              {m.save()}
            </Button>
          )}
        </form.Subscribe>
      </ResponsiveDialogFooter>
    </form>
  );
}
