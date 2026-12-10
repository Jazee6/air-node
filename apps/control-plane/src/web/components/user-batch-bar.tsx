import { useForm } from "@tanstack/react-form";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  BanIcon,
  CalendarClockIcon,
  CheckCircle2Icon,
  ChevronDownIcon,
  FolderMinusIcon,
  FolderPlusIcon,
  GaugeIcon,
  NetworkIcon,
  RotateCcwIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { useState } from "react";
import * as v from "valibot";
import { BatchResultDialog } from "@/components/batch-result-dialog";
import { ConfirmAction } from "@/components/confirm-action";
import { DateTimePicker } from "@/components/date-time-picker";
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
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { InputGroup, InputGroupAddon, InputGroupInput, InputGroupText } from "@/components/ui/input-group";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { toast } from "@/components/ui/toast";
import { runUserBatch } from "@/lib/batch";
import { GIB, nodeGroupsQuery } from "@/lib/users";
import { m } from "@/paraglide/messages.js";
import type { BatchResult, UserBatchAction } from "../../shared/batch.ts";

type DialogKind = "add_groups" | "remove_groups" | "renew" | "set_quota" | "set_max_online_ips" | null;

const intIn = (min: number, max: number) => (s: string) => /^\d+$/.test(s) && Number(s) >= min && Number(s) <= max;

export function UserBatchBar({
  selectedIds,
  userNames,
  onClear,
}: {
  selectedIds: string[];
  userNames: ReadonlyMap<string, string>;
  onClear: () => void;
}) {
  const queryClient = useQueryClient();
  const [dialog, setDialog] = useState<DialogKind>(null);
  const [result, setResult] = useState<BatchResult | null>(null);

  const run = useMutation({
    mutationFn: (action: UserBatchAction) => runUserBatch(selectedIds, action),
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
    onError: () => toast.add({ type: "error", title: m.error_generic() }),
  });

  const activeType = run.isPending ? run.variables?.type : null;

  if (selectedIds.length === 0 && !result) return null;

  return (
    <>
      {selectedIds.length > 0 && (
        <div className="fixed inset-x-4 bottom-4 z-20 mx-auto flex max-w-3xl flex-wrap items-center justify-between gap-2 rounded-xl border bg-popover/95 px-3.5 py-2.5 shadow-lg backdrop-blur-md">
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
              <Button
                variant="outline"
                size="sm"
                disabled={run.isPending}
                onClick={() => run.mutate({ type: "enable" })}
              >
                {activeType === "enable" ? <Spinner /> : <CheckCircle2Icon />}
                {m.batch_user_enable()}
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={run.isPending}
                onClick={() => run.mutate({ type: "disable" })}
              >
                {activeType === "disable" ? <Spinner /> : <BanIcon />}
                {m.batch_user_disable()}
              </Button>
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
                  {m.batch_user_add_groups()}
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => setDialog("remove_groups")}>
                  <FolderMinusIcon />
                  {m.batch_user_remove_groups()}
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem onClick={() => setDialog("renew")}>
                  <CalendarClockIcon />
                  {m.batch_user_renew()}
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => setDialog("set_quota")}>
                  <GaugeIcon />
                  {m.batch_user_set_quota()}
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => setDialog("set_max_online_ips")}>
                  <NetworkIcon />
                  {m.batch_user_set_max_online_ips()}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            <ConfirmAction
              trigger={
                <Button variant="outline" size="sm" disabled={run.isPending}>
                  {activeType === "reset_usage" ? <Spinner /> : <RotateCcwIcon />}
                  {m.batch_user_reset_usage()}
                </Button>
              }
              title={m.batch_user_reset_usage_title({ count: String(selectedIds.length) })}
              description={m.batch_user_reset_usage_description()}
              confirmLabel={m.batch_user_reset_usage()}
              variant="default"
              onConfirm={async () => {
                await run.mutateAsync({ type: "reset_usage" });
              }}
            />
            <ConfirmAction
              trigger={
                <Button variant="destructive" size="sm" disabled={run.isPending}>
                  {activeType === "delete" ? <Spinner /> : <Trash2Icon />}
                  {m.delete()}
                </Button>
              }
              title={m.batch_user_delete_title({ count: String(selectedIds.length) })}
              description={m.batch_user_delete_description()}
              confirmLabel={m.delete()}
              onConfirm={async () => {
                await run.mutateAsync({ type: "delete" });
              }}
            />
          </div>
        </div>
      )}

      <GroupsDialog
        mode={dialog === "add_groups" || dialog === "remove_groups" ? dialog : null}
        onClose={() => setDialog(null)}
        onSubmit={async (groupIds) => {
          await run.mutateAsync({ type: dialog as "add_groups" | "remove_groups", groupIds });
          setDialog(null);
        }}
      />
      <RenewDialog
        open={dialog === "renew"}
        onClose={() => setDialog(null)}
        onSubmit={async (action) => {
          await run.mutateAsync(action);
          setDialog(null);
        }}
      />
      <QuotaDialog
        open={dialog === "set_quota"}
        onClose={() => setDialog(null)}
        onSubmit={async (quotaBytes) => {
          await run.mutateAsync({ type: "set_quota", quotaBytes });
          setDialog(null);
        }}
      />
      <MaxOnlineIpsDialog
        open={dialog === "set_max_online_ips"}
        onClose={() => setDialog(null)}
        onSubmit={async (maxOnlineIps) => {
          await run.mutateAsync({ type: "set_max_online_ips", maxOnlineIps });
          setDialog(null);
        }}
      />
      <BatchResultDialog result={result} names={userNames} onClose={() => setResult(null)} />
    </>
  );
}

function GroupsDialog({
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
      title={mode === "remove_groups" ? m.batch_user_remove_groups() : m.batch_user_add_groups()}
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
                  <FieldLabel htmlFor="batch-user-groups">{m.user_groups()}</FieldLabel>
                  <MultiSelect
                    id="batch-user-groups"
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

function RenewDialog({
  open,
  onClose,
  onSubmit,
}: {
  open: boolean;
  onClose: () => void;
  onSubmit: (action: Extract<UserBatchAction, { type: "renew" | "renew_set" }>) => Promise<void>;
}) {
  const schema = v.pipe(
    v.object({
      mode: v.picklist(["extend", "set"]),
      days: v.string(),
      expiresAt: v.string(),
    }),
    v.forward(
      v.check((x) => x.mode !== "extend" || intIn(1, 3650)(x.days.trim()), m.batch_user_renew_days_invalid()),
      ["days"],
    ),
  );
  const form = useForm({
    defaultValues: { mode: "extend" as "extend" | "set", days: "30", expiresAt: "" },
    validators: { onSubmit: schema },
    onSubmit: async ({ value }) => {
      if (value.mode === "extend") {
        await onSubmit({ type: "renew", mode: "extend", days: Number(value.days.trim()) });
      } else {
        await onSubmit({ type: "renew_set", expiresAt: value.expiresAt ? new Date(value.expiresAt).getTime() : null });
      }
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
      title={m.batch_user_renew()}
    >
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          void form.handleSubmit();
        }}
      >
        <FieldGroup>
          <form.Field name="mode">
            {(field) => (
              <Field>
                <FieldLabel htmlFor="batch-renew-mode">{m.batch_user_renew_mode()}</FieldLabel>
                <Select
                  items={[
                    { value: "extend", label: m.batch_user_renew_extend() },
                    { value: "set", label: m.batch_user_renew_set() },
                  ]}
                  value={field.state.value}
                  onValueChange={(next) => next && field.handleChange(next as "extend" | "set")}
                >
                  <SelectTrigger id="batch-renew-mode" className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="extend">{m.batch_user_renew_extend()}</SelectItem>
                    <SelectItem value="set">{m.batch_user_renew_set()}</SelectItem>
                  </SelectContent>
                </Select>
              </Field>
            )}
          </form.Field>
          <form.Subscribe selector={(s) => s.values.mode}>
            {(mode) =>
              mode === "extend" ? (
                <form.Field name="days">
                  {(field) => {
                    const invalid = !field.state.meta.isValid;
                    return (
                      <Field data-invalid={invalid}>
                        <FieldLabel htmlFor="batch-renew-days">{m.batch_user_renew_days()}</FieldLabel>
                        <Input
                          id="batch-renew-days"
                          inputMode="numeric"
                          value={field.state.value}
                          onBlur={field.handleBlur}
                          onChange={(e) => field.handleChange(e.target.value)}
                          aria-invalid={invalid}
                        />
                        <FieldDescription>{m.batch_user_renew_extend_hint()}</FieldDescription>
                        {invalid && <FieldError errors={field.state.meta.errors} />}
                      </Field>
                    );
                  }}
                </form.Field>
              ) : (
                <form.Field name="expiresAt">
                  {(field) => (
                    <Field>
                      <FieldLabel htmlFor="batch-renew-expires">{m.user_expires_at()}</FieldLabel>
                      <DateTimePicker
                        id="batch-renew-expires"
                        value={field.state.value}
                        onChange={field.handleChange}
                        placeholder={m.user_expires_pick()}
                      />
                      <FieldDescription>{m.user_expires_hint()}</FieldDescription>
                    </Field>
                  )}
                </form.Field>
              )
            }
          </form.Subscribe>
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

function QuotaDialog({
  open,
  onClose,
  onSubmit,
}: {
  open: boolean;
  onClose: () => void;
  onSubmit: (quotaBytes: number | null) => Promise<void>;
}) {
  const schema = v.object({
    quotaGiB: v.pipe(
      v.string(),
      v.trim(),
      v.check((s) => s === "" || (/^\d+(\.\d+)?$/.test(s) && Number(s) >= 0), m.user_quota_invalid()),
    ),
  });
  const form = useForm({
    defaultValues: { quotaGiB: "" },
    validators: { onSubmit: schema },
    onSubmit: async ({ value }) => {
      const trimmed = value.quotaGiB.trim();
      await onSubmit(trimmed === "" ? null : Math.round(Number(trimmed) * GIB));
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
      title={m.batch_user_set_quota()}
    >
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          void form.handleSubmit();
        }}
      >
        <FieldGroup>
          <form.Field name="quotaGiB">
            {(field) => {
              const invalid = !field.state.meta.isValid;
              return (
                <Field data-invalid={invalid}>
                  <FieldLabel htmlFor="batch-quota">{m.user_quota()}</FieldLabel>
                  <InputGroup>
                    <InputGroupInput
                      id="batch-quota"
                      inputMode="decimal"
                      placeholder={m.user_quota_unlimited()}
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

function MaxOnlineIpsDialog({
  open,
  onClose,
  onSubmit,
}: {
  open: boolean;
  onClose: () => void;
  onSubmit: (maxOnlineIps: number | null) => Promise<void>;
}) {
  const schema = v.object({
    maxOnlineIps: v.pipe(
      v.string(),
      v.trim(),
      v.check((s) => s === "" || intIn(1, 1000)(s), m.user_max_online_ips_invalid()),
    ),
  });
  const form = useForm({
    defaultValues: { maxOnlineIps: "" },
    validators: { onSubmit: schema },
    onSubmit: async ({ value }) => {
      const trimmed = value.maxOnlineIps.trim();
      await onSubmit(trimmed === "" ? null : Number(trimmed));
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
      title={m.batch_user_set_max_online_ips()}
    >
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          void form.handleSubmit();
        }}
      >
        <FieldGroup>
          <form.Field name="maxOnlineIps">
            {(field) => {
              const invalid = !field.state.meta.isValid;
              return (
                <Field data-invalid={invalid}>
                  <FieldLabel htmlFor="batch-max-ips">{m.user_max_online_ips()}</FieldLabel>
                  <Input
                    id="batch-max-ips"
                    inputMode="numeric"
                    placeholder={m.user_quota_unlimited()}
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
