import { useForm } from "@tanstack/react-form";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import * as v from "valibot";
import { MultiSelect } from "@/components/multi-select";
import { DateTimePicker } from "@/components/date-time-picker";
import {
  ResponsiveDialog,
  ResponsiveDialogBody,
  ResponsiveDialogCancel,
  ResponsiveDialogFooter,
} from "@/components/responsive-dialog";
import { Button } from "@/components/ui/button";
import { Field, FieldContent, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { InputGroup, InputGroupAddon, InputGroupInput, InputGroupText } from "@/components/ui/input-group";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { toast } from "@/components/ui/toast";
import { api, unwrap } from "@/lib/api";
import { GIB, type ResetCycle, type UserItem, nodeGroupsQuery } from "@/lib/users";
import { m } from "@/paraglide/messages.js";

type CycleType = ResetCycle["type"];

type Values = {
  name: string;
  quotaGiB: string;
  maxOnlineIps: string;
  cycleType: CycleType;
  cycleValue: string;
  expiresAt: string;
  disabled: boolean;
  groupIds: string[];
  note: string;
};

const pad = (n: number) => String(n).padStart(2, "0");

/** 毫秒时间戳 → datetime-local 输入框的值（本地时间） */
function toLocalInput(ms: number | string | null): string {
  if (ms === null) return "";
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function initialValues(user?: UserItem): Values {
  const cycle = user?.resetCycle ?? { type: "monthly" as const, day: 1 };
  return {
    name: user?.name ?? "",
    quotaGiB: user?.quotaBytes == null ? "" : String(+(user.quotaBytes / GIB).toFixed(3)),
    maxOnlineIps: user?.maxOnlineIps == null ? "" : String(user.maxOnlineIps),
    cycleType: cycle.type,
    cycleValue: cycle.type === "monthly" ? String(cycle.day) : cycle.type === "every" ? String(cycle.days) : "30",
    expiresAt: toLocalInput(user?.expiresAt ?? null),
    disabled: user?.disabled ?? false,
    groupIds: user?.groupIds ?? [],
    note: user?.note ?? "",
  };
}

const intIn = (min: number, max: number) => (s: string) => /^\d+$/.test(s) && Number(s) >= min && Number(s) <= max;

const schema = () =>
  v.pipe(
    v.object({
      name: v.pipe(
        v.string(),
        v.trim(),
        v.nonEmpty(m.name_required()),
        v.maxLength(64, m.validation_max_length({ max: "64" })),
      ),
      quotaGiB: v.pipe(
        v.string(),
        v.trim(),
        v.check((s) => s === "" || (/^\d+(\.\d+)?$/.test(s) && Number(s) >= 0), m.user_quota_invalid()),
      ),
      maxOnlineIps: v.pipe(
        v.string(),
        v.trim(),
        v.check((s) => s === "" || intIn(1, 1000)(s), m.user_max_online_ips_invalid()),
      ),
      cycleType: v.picklist(["monthly", "every", "never"]),
      cycleValue: v.string(),
      expiresAt: v.string(),
      disabled: v.boolean(),
      groupIds: v.array(v.string()),
      note: v.pipe(v.string(), v.maxLength(500, m.validation_max_length({ max: "500" }))),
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

function toInput(value: Values) {
  const resetCycle: ResetCycle =
    value.cycleType === "monthly"
      ? { type: "monthly", day: Number(value.cycleValue) }
      : value.cycleType === "every"
        ? { type: "every", days: Number(value.cycleValue) }
        : { type: "never" };
  return {
    name: value.name.trim(),
    quotaBytes: value.quotaGiB.trim() === "" ? null : Math.round(Number(value.quotaGiB) * GIB),
    maxOnlineIps: value.maxOnlineIps.trim() === "" ? null : Number(value.maxOnlineIps.trim()),
    resetCycle,
    expiresAt: value.expiresAt ? new Date(value.expiresAt).getTime() : null,
    disabled: value.disabled,
    note: value.note,
    groupIds: value.groupIds,
  };
}

/** 创建或编辑用户 */
export function UserDialog({
  user,
  open,
  onOpenChange,
}: {
  user?: UserItem;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <ResponsiveDialog open={open} onOpenChange={onOpenChange} title={user ? m.user_edit() : m.user_add()}>
      <UserForm key={user?.id ?? "new"} user={user} onDone={() => onOpenChange(false)} />
    </ResponsiveDialog>
  );
}

function UserForm({ user, onDone }: { user?: UserItem; onDone: () => void }) {
  const queryClient = useQueryClient();
  const groups = useQuery(nodeGroupsQuery);
  const form = useForm({
    defaultValues: initialValues(user),
    validators: { onSubmit: schema() },
    onSubmit: async ({ value }) => {
      const json = toInput(value);
      try {
        if (user) await unwrap(api.admin.users[":id"].$put({ param: { id: user.id }, json }));
        else await unwrap(api.admin.users.$post({ json }));
        await queryClient.invalidateQueries({ queryKey: ["admin"] });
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
          <form.Field name="name">
            {(field) => {
              const invalid = !field.state.meta.isValid;
              return (
                <Field data-invalid={invalid}>
                  <FieldLabel htmlFor="user-name">{m.name()}</FieldLabel>
                  <Input
                    id="user-name"
                    autoFocus={!user}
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
          <form.Field name="groupIds">
            {(field) => (
              <Field>
                <FieldLabel htmlFor="user-groups">{m.user_groups()}</FieldLabel>
                <MultiSelect
                  id="user-groups"
                  options={(groups.data ?? []).map((g) => ({ value: g.id, label: g.name }))}
                  value={field.state.value}
                  onChange={field.handleChange}
                  empty={m.node_group_empty_options()}
                />
              </Field>
            )}
          </form.Field>
          <div className="grid grid-cols-2 gap-4">
            <form.Field name="quotaGiB">
              {(field) => {
                const invalid = !field.state.meta.isValid;
                return (
                  <Field data-invalid={invalid}>
                    <FieldLabel htmlFor="user-quota">{m.user_quota()}</FieldLabel>
                    <InputGroup>
                      <InputGroupInput
                        id="user-quota"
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
            <form.Field name="maxOnlineIps">
              {(field) => {
                const invalid = !field.state.meta.isValid;
                return (
                  <Field data-invalid={invalid}>
                    <FieldLabel htmlFor="user-max-online-ips">{m.user_max_online_ips()}</FieldLabel>
                    <Input
                      id="user-max-online-ips"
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
          </div>
          <div className="grid grid-cols-2 gap-4">
            <form.Field name="cycleType">
              {(field) => (
                <Field>
                  <FieldLabel htmlFor="user-cycle">{m.user_reset_cycle()}</FieldLabel>
                  <Select
                    items={[
                      { value: "monthly", label: m.user_cycle_monthly() },
                      { value: "every", label: m.user_cycle_every() },
                      { value: "never", label: m.user_cycle_never() },
                    ]}
                    value={field.state.value}
                    onValueChange={(next) => next && field.handleChange(next as CycleType)}
                  >
                    <SelectTrigger id="user-cycle" className="w-full">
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
                          <FieldLabel htmlFor="user-cycle-value">
                            {cycleType === "monthly" ? m.user_cycle_day() : m.user_cycle_days()}
                          </FieldLabel>
                          <Input
                            id="user-cycle-value"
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
          <form.Field name="expiresAt">
            {(field) => (
              <Field>
                <FieldLabel htmlFor="user-expires">{m.user_expires_at()}</FieldLabel>
                <DateTimePicker
                  id="user-expires"
                  value={field.state.value}
                  onChange={field.handleChange}
                  placeholder={m.user_expires_pick()}
                />
              </Field>
            )}
          </form.Field>
          <form.Field name="note">
            {(field) => {
              const invalid = !field.state.meta.isValid;
              return (
                <Field data-invalid={invalid}>
                  <FieldLabel htmlFor="user-note">{m.user_note()}</FieldLabel>
                  <Textarea
                    id="user-note"
                    rows={2}
                    value={field.state.value}
                    onChange={(e) => field.handleChange(e.target.value)}
                    aria-invalid={invalid}
                  />
                  {invalid && <FieldError errors={field.state.meta.errors} />}
                </Field>
              );
            }}
          </form.Field>
          <form.Field name="disabled">
            {(field) => (
              <Field orientation="horizontal">
                <FieldContent>
                  <FieldLabel htmlFor="user-disabled">{m.user_disabled()}</FieldLabel>
                </FieldContent>
                <Switch
                  id="user-disabled"
                  checked={field.state.value}
                  onCheckedChange={(checked) => field.handleChange(checked)}
                />
              </Field>
            )}
          </form.Field>
        </FieldGroup>
      </ResponsiveDialogBody>
      <ResponsiveDialogFooter>
        <ResponsiveDialogCancel />
        <form.Subscribe selector={(s) => s.isSubmitting}>
          {(submitting) => (
            <Button type="submit" disabled={submitting}>
              {submitting && <Spinner />}
              {user ? m.save() : m.create()}
            </Button>
          )}
        </form.Subscribe>
      </ResponsiveDialogFooter>
    </form>
  );
}
