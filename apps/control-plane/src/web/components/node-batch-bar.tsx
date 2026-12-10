import { useForm } from "@tanstack/react-form";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowUpCircleIcon,
  ChevronDownIcon,
  FolderMinusIcon,
  FolderPlusIcon,
  RouteIcon,
  SlidersHorizontalIcon,
  XIcon,
} from "lucide-react";
import { useState } from "react";
import * as v from "valibot";
import { BatchResultDialog } from "@/components/batch-result-dialog";
import { ConfirmAction } from "@/components/confirm-action";
import { MultiSelect } from "@/components/multi-select";
import { ResponsiveDialog, ResponsiveDialogCancel, ResponsiveDialogFooter } from "@/components/responsive-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ButtonGroup } from "@/components/ui/button-group";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Field, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { toast } from "@/components/ui/toast";
import { ApiError } from "@/lib/api";
import { runNodeBatch } from "@/lib/batch";
import { outboundsQuery } from "@/lib/outbounds";
import { nodeGroupsQuery } from "@/lib/users";
import { m } from "@/paraglide/messages.js";
import type { BatchResult, NodeBatchAction } from "../../shared/batch.ts";

type DialogKind = "add_groups" | "remove_groups" | "set_default_outbound" | null;

export function NodeBatchBar({
  selectedIds,
  nodeNames,
  onClear,
}: {
  selectedIds: string[];
  nodeNames: ReadonlyMap<string, string>;
  onClear: () => void;
}) {
  const queryClient = useQueryClient();
  const [dialog, setDialog] = useState<DialogKind>(null);
  const [result, setResult] = useState<BatchResult | null>(null);

  const run = useMutation({
    mutationFn: (action: NodeBatchAction) => runNodeBatch(selectedIds, action),
    onSuccess: async (res) => {
      await queryClient.invalidateQueries({ queryKey: ["admin"] });
      onClear();
      if (res.failed.length === 0) {
        toast.add({ type: "success", title: m.batch_done({ succeeded: String(res.succeeded.length) }) });
      } else {
        toast.add({
          type: res.succeeded.length > 0 ? "warning" : "error",
          title:
            res.succeeded.length > 0
              ? m.batch_partial({ succeeded: String(res.succeeded.length), failed: String(res.failed.length) })
              : m.batch_all_failed({ failed: String(res.failed.length) }),
        });
        setResult(res);
      }
    },
    onError: (error) => {
      const msg =
        error instanceof ApiError && error.code === "release_unavailable"
          ? m.batch_node_release_unavailable()
          : m.error_generic();
      toast.add({ type: "error", title: msg });
    },
  });

  const activeType = run.isPending ? run.variables?.type : null;

  if (selectedIds.length === 0 && !result) return null;

  return (
    <>
      {selectedIds.length > 0 && (
        <div className="fixed inset-x-4 bottom-4 z-20 mx-auto flex max-w-2xl flex-wrap items-center justify-between gap-2 rounded-xl border bg-popover/95 px-3.5 py-2.5 shadow-lg backdrop-blur-md">
          <div className="flex items-center gap-1.5">
            <Badge variant="secondary" className="tabular-nums">
              {m.batch_selected({ count: String(selectedIds.length) })}
            </Badge>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={m.batch_clear()}
              onClick={onClear}
              disabled={run.isPending}
            >
              <XIcon />
            </Button>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <ButtonGroup>
              <ConfirmAction
                trigger={
                  <Button variant="outline" size="sm" disabled={run.isPending}>
                    {activeType === "upgrade_agent" ? <Spinner /> : <ArrowUpCircleIcon />}
                    {m.batch_node_upgrade_agent()}
                  </Button>
                }
                title={m.batch_node_upgrade_title({ count: String(selectedIds.length) })}
                description={m.batch_node_upgrade_description()}
                confirmLabel={m.batch_node_upgrade_agent()}
                variant="default"
                onConfirm={async () => {
                  await run.mutateAsync({ type: "upgrade_agent" });
                }}
              />
              <ConfirmAction
                trigger={
                  <Button variant="outline" size="sm" disabled={run.isPending}>
                    {activeType === "reapply_tuning" ? <Spinner /> : <SlidersHorizontalIcon />}
                    {m.batch_node_reapply_tuning()}
                  </Button>
                }
                title={m.batch_node_reapply_tuning_title({ count: String(selectedIds.length) })}
                description={m.batch_node_reapply_tuning_description()}
                confirmLabel={m.batch_node_reapply_tuning()}
                variant="default"
                onConfirm={async () => {
                  await run.mutateAsync({ type: "reapply_tuning" });
                }}
              />
            </ButtonGroup>
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button variant="outline" size="sm" disabled={run.isPending}>
                    {m.batch_more_actions()}
                    <ChevronDownIcon />
                  </Button>
                }
              />
              <DropdownMenuContent align="end">
                <DropdownMenuItem onClick={() => setDialog("add_groups")}>
                  <FolderPlusIcon />
                  {m.batch_node_add_groups()}
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => setDialog("remove_groups")}>
                  <FolderMinusIcon />
                  {m.batch_node_remove_groups()}
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem onClick={() => setDialog("set_default_outbound")}>
                  <RouteIcon />
                  {m.batch_node_set_default_outbound()}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>
      )}

      <NodeGroupsDialog
        mode={dialog === "add_groups" || dialog === "remove_groups" ? dialog : null}
        onClose={() => setDialog(null)}
        onSubmit={async (groupIds) => {
          await run.mutateAsync({ type: dialog as "add_groups" | "remove_groups", groupIds });
          setDialog(null);
        }}
      />
      <DefaultOutboundDialog
        open={dialog === "set_default_outbound"}
        onClose={() => setDialog(null)}
        onSubmit={async (defaultOutboundId) => {
          await run.mutateAsync({ type: "set_default_outbound", defaultOutboundId });
          setDialog(null);
        }}
      />
      <BatchResultDialog result={result} names={nodeNames} onClose={() => setResult(null)} />
    </>
  );
}

function NodeGroupsDialog({
  mode,
  onClose,
  onSubmit,
}: {
  mode: "add_groups" | "remove_groups" | null;
  onClose: () => void;
  onSubmit: (groupIds: string[]) => Promise<void>;
}) {
  const groups = useQuery({ ...nodeGroupsQuery, enabled: mode !== null });
  const schema = v.object({
    groupIds: v.pipe(v.array(v.string()), v.minLength(1, m.batch_groups_required())),
  });
  const form = useForm({
    defaultValues: { groupIds: [] as string[] },
    validators: { onSubmit: schema },
    onSubmit: async ({ value }) => {
      await onSubmit(value.groupIds);
      form.reset();
    },
  });

  return (
    <ResponsiveDialog
      open={mode !== null}
      onOpenChange={(open) => {
        if (!open) {
          form.reset();
          onClose();
        }
      }}
      title={mode === "remove_groups" ? m.batch_node_remove_groups() : m.batch_node_add_groups()}
    >
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          void form.handleSubmit();
        }}
      >
        <FieldGroup>
          <form.Field name="groupIds">
            {(field) => {
              const invalid = !field.state.meta.isValid;
              return (
                <Field data-invalid={invalid}>
                  <FieldLabel htmlFor="batch-node-groups">{m.nav_node_groups()}</FieldLabel>
                  <MultiSelect
                    id="batch-node-groups"
                    options={(groups.data ?? []).map((g) => ({ value: g.id, label: g.name }))}
                    value={field.state.value}
                    onChange={field.handleChange}
                    empty={m.node_group_empty_options()}
                  />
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
                {m.batch_apply()}
              </Button>
            )}
          </form.Subscribe>
        </ResponsiveDialogFooter>
      </form>
    </ResponsiveDialog>
  );
}

const DIRECT_VALUE = "__direct__";

function DefaultOutboundDialog({
  open,
  onClose,
  onSubmit,
}: {
  open: boolean;
  onClose: () => void;
  onSubmit: (defaultOutboundId: string | null) => Promise<void>;
}) {
  const outbounds = useQuery({ ...outboundsQuery, enabled: open });
  const items = [
    { value: DIRECT_VALUE, label: m.routing_action_direct() },
    ...(outbounds.data ?? []).map((o) => ({ value: o.id, label: o.name })),
  ];
  const form = useForm({
    defaultValues: { outboundId: DIRECT_VALUE },
    onSubmit: async ({ value }) => {
      await onSubmit(value.outboundId === DIRECT_VALUE ? null : value.outboundId);
      form.reset();
    },
  });

  return (
    <ResponsiveDialog
      open={open}
      onOpenChange={(next) => {
        if (!next) {
          form.reset();
          onClose();
        }
      }}
      title={m.batch_node_set_default_outbound()}
    >
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          void form.handleSubmit();
        }}
      >
        <FieldGroup>
          <form.Field name="outboundId">
            {(field) => (
              <Field>
                <FieldLabel htmlFor="batch-node-outbound">{m.node_default_outbound()}</FieldLabel>
                <Select
                  items={items}
                  value={field.state.value}
                  onValueChange={(next) => next && field.handleChange(next)}
                >
                  <SelectTrigger id="batch-node-outbound" className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {items.map((item) => (
                      <SelectItem key={item.value} value={item.value}>
                        {item.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
            )}
          </form.Field>
        </FieldGroup>
        <ResponsiveDialogFooter>
          <ResponsiveDialogCancel />
          <form.Subscribe selector={(s) => s.isSubmitting}>
            {(submitting) => (
              <Button type="submit" disabled={submitting}>
                {submitting && <Spinner />}
                {m.batch_apply()}
              </Button>
            )}
          </form.Subscribe>
        </ResponsiveDialogFooter>
      </form>
    </ResponsiveDialog>
  );
}
