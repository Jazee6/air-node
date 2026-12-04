import { type PublicKeyCredentialCreationOptionsJSON, startRegistration } from "@simplewebauthn/browser";
import { useForm } from "@tanstack/react-form";
import { queryOptions, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import type { ColumnDef } from "@tanstack/react-table";
import type { InferResponseType } from "hono/client";
import { PlusIcon, Trash2Icon } from "lucide-react";
import { useMemo } from "react";
import * as v from "valibot";
import { ConfirmAction } from "@/components/confirm-action";
import { DataTable } from "@/components/data-table";
import { localeLabel } from "@/components/language-switcher";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
} from "@/components/ui/combobox";
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSet,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import { toast } from "@/components/ui/toast";
import { ApiError, api, authStateQuery, unwrap } from "@/lib/api";
import { describeUserAgent, formatDateTime } from "@/lib/format";
import { routingPolicyQuery } from "@/lib/nodes";
import { passkeyErrorMessage } from "@/lib/passkey";
import { m } from "@/paraglide/messages.js";
import type { RoutingPolicyInput } from "../../../../shared/routing-policy.ts";
import { LOCALES, type InstanceSettings, isValidTimeZone } from "../../../../shared/settings.ts";

const settingsQuery = queryOptions({
  queryKey: ["admin", "settings"],
  queryFn: () => unwrap(api.admin.settings.$get()),
});
const passkeysQuery = queryOptions({
  queryKey: ["admin", "passkeys"],
  queryFn: () => unwrap(api.admin.passkeys.$get()),
});
const sessionsQuery = queryOptions({
  queryKey: ["admin", "sessions"],
  queryFn: () => unwrap(api.admin.sessions.$get()),
});

export const Route = createFileRoute("/admin/_app/settings")({
  component: SettingsPage,
});

function SettingsPage() {
  return (
    <div className="flex w-full max-w-3xl min-w-0 flex-col gap-10">
      <InstanceSection />
      <RoutingPolicySection />
      <PasskeySection />
      <SessionSection />
    </div>
  );
}

function SectionSkeleton() {
  return (
    <div className="flex flex-col gap-3">
      <Skeleton className="h-5 w-32" />
      <Skeleton className="h-24 w-full" />
    </div>
  );
}

// ---------------- 实例设置 ----------------

function InstanceSection() {
  const { data, isPending } = useQuery(settingsQuery);
  if (isPending || !data) return <SectionSkeleton />;
  return <InstanceForm initial={data} />;
}

function InstanceForm({ initial }: { initial: InstanceSettings }) {
  const queryClient = useQueryClient();
  const timezones = useMemo(() => Intl.supportedValuesOf("timeZone"), []);
  const schema = v.object({
    timezone: v.pipe(v.string(), v.check(isValidTimeZone, m.settings_timezone_invalid())),
    defaultLocale: v.picklist(LOCALES),
  });

  const form = useForm({
    defaultValues: initial,
    validators: { onSubmit: schema },
    onSubmit: async ({ value }) => {
      try {
        const saved = await unwrap(api.admin.settings.$put({ json: value }));
        queryClient.setQueryData(settingsQuery.queryKey, saved);
        toast.add({ type: "success", title: m.saved() });
      } catch {
        toast.add({ type: "error", title: m.error_generic() });
      }
    },
  });

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void form.handleSubmit();
      }}
    >
      <FieldSet className="min-w-0">
        <FieldLegend>{m.settings_instance()}</FieldLegend>
        <FieldGroup>
          <form.Field name="timezone">
            {(field) => {
              const invalid = !field.state.meta.isValid;
              return (
                <Field data-invalid={invalid}>
                  <FieldLabel htmlFor={field.name}>{m.settings_timezone()}</FieldLabel>
                  <Combobox
                    items={timezones}
                    value={field.state.value}
                    onValueChange={(value) => field.handleChange(value ?? "")}
                  >
                    <ComboboxInput id={field.name} className="w-full sm:w-72" aria-invalid={invalid} />
                    <ComboboxContent>
                      <ComboboxEmpty>{m.settings_timezone_empty()}</ComboboxEmpty>
                      <ComboboxList>
                        {(tz: string) => (
                          <ComboboxItem key={tz} value={tz}>
                            {tz}
                          </ComboboxItem>
                        )}
                      </ComboboxList>
                    </ComboboxContent>
                  </Combobox>
                  {invalid && <FieldError errors={field.state.meta.errors} />}
                </Field>
              );
            }}
          </form.Field>
          <form.Field name="defaultLocale">
            {(field) => (
              <Field>
                <FieldLabel htmlFor={field.name}>{m.settings_default_locale()}</FieldLabel>
                <Select
                  items={LOCALES.map((l) => ({ value: l, label: localeLabel(l) }))}
                  value={field.state.value}
                  onValueChange={(value) => value && field.handleChange(value)}
                >
                  <SelectTrigger id={field.name} className="w-full sm:w-72">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {LOCALES.map((l) => (
                      <SelectItem key={l} value={l}>
                        {localeLabel(l)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
            )}
          </form.Field>
          <form.Subscribe selector={(s) => s.isSubmitting}>
            {(submitting) => (
              <Button type="submit" className="w-fit" disabled={submitting}>
                {submitting && <Spinner />}
                {m.save()}
              </Button>
            )}
          </form.Subscribe>
        </FieldGroup>
      </FieldSet>
    </form>
  );
}

// ---------------- 路由策略 ----------------

function RoutingPolicySection() {
  const { data, isPending } = useQuery(routingPolicyQuery);
  if (isPending || !data) return <SectionSkeleton />;
  return <RoutingPolicyForm initial={data} />;
}

function RoutingPolicyForm({ initial }: { initial: RoutingPolicyInput }) {
  const queryClient = useQueryClient();
  const form = useForm({
    defaultValues: initial,
    onSubmit: async ({ value }) => {
      try {
        const saved = await unwrap(api.admin["routing-policy"].$put({ json: value }));
        queryClient.setQueryData(routingPolicyQuery.queryKey, saved);
        toast.add({ type: "success", title: m.saved() });
      } catch {
        toast.add({ type: "error", title: m.error_generic() });
      }
    },
  });

  const toggle = (name: keyof RoutingPolicyInput, label: string, description: string) => (
    <form.Field name={name}>
      {(field) => (
        <Field orientation="horizontal">
          <FieldContent>
            <FieldLabel htmlFor={`routing-${name}`}>{label}</FieldLabel>
            <FieldDescription>{description}</FieldDescription>
          </FieldContent>
          <Switch id={`routing-${name}`} checked={field.state.value} onCheckedChange={(checked) => field.handleChange(checked)} />
        </Field>
      )}
    </form.Field>
  );

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void form.handleSubmit();
      }}
    >
      <FieldSet>
        <FieldLegend>{m.settings_routing()}</FieldLegend>
        <FieldGroup>
          {toggle("blockPrivate", m.routing_block_private(), m.routing_block_private_description())}
          {toggle("blockBittorrent", m.routing_block_bittorrent(), m.routing_block_bittorrent_description())}
          <form.Subscribe selector={(s) => s.isSubmitting}>
            {(submitting) => (
              <Button type="submit" className="w-fit" disabled={submitting}>
                {submitting && <Spinner />}
                {m.save()}
              </Button>
            )}
          </form.Subscribe>
        </FieldGroup>
      </FieldSet>
    </form>
  );
}

// ---------------- Passkey ----------------

type PasskeyRow = InferResponseType<typeof api.admin.passkeys.$get, 200>[number];

function PasskeySection() {
  const queryClient = useQueryClient();
  const { data, isPending } = useQuery(passkeysQuery);

  const remove = useMutation({
    mutationFn: (id: string) => unwrap(api.admin.passkeys[":id"].$delete({ param: { id } })),
    onSuccess: () => {
      toast.add({ type: "success", title: m.passkey_deleted() });
      return queryClient.invalidateQueries({ queryKey: passkeysQuery.queryKey });
    },
    onError: (error) =>
      toast.add({
        type: "error",
        title: error instanceof ApiError && error.code === "last_passkey" ? m.passkey_last() : m.error_generic(),
      }),
  });

  const columns: ColumnDef<PasskeyRow>[] = [
    { accessorKey: "name", header: m.name() },
    { accessorKey: "createdAt", header: m.passkey_created(), cell: ({ row }) => formatDateTime(row.original.createdAt) },
    {
      accessorKey: "lastUsedAt",
      header: m.passkey_last_used(),
      cell: ({ row }) => (row.original.lastUsedAt ? formatDateTime(row.original.lastUsedAt) : m.never()),
    },
    {
      id: "actions",
      cell: ({ row }) => (
        <div className="flex justify-end">
          <ConfirmAction
            trigger={
              <Button variant="ghost" size="icon-sm" aria-label={m.delete()} disabled={(data?.length ?? 0) <= 1}>
                <Trash2Icon />
              </Button>
            }
            title={m.passkey_delete_title()}
            description={m.passkey_delete_description({ name: row.original.name })}
            confirmLabel={m.delete()}
            onConfirm={() => remove.mutateAsync(row.original.id)}
          />
        </div>
      ),
    },
  ];

  return (
    <FieldSet className="min-w-0">
      <FieldLegend>{m.settings_passkeys()}</FieldLegend>
      {isPending || !data ? <Skeleton className="h-24 w-full" /> : <DataTable columns={columns} data={data} />}
      <AddPasskeyForm />
    </FieldSet>
  );
}

function AddPasskeyForm() {
  const queryClient = useQueryClient();
  const schema = v.object({
    name: v.pipe(v.string(), v.trim(), v.nonEmpty(m.passkey_name_required()), v.maxLength(64)),
  });
  const form = useForm({
    defaultValues: { name: "" },
    validators: { onSubmit: schema },
    onSubmit: async ({ value, formApi }) => {
      try {
        const { challengeId, options } = await unwrap(api.admin.passkeys.options.$post());
        const response = await startRegistration({ optionsJSON: options as PublicKeyCredentialCreationOptionsJSON });
        await unwrap(api.admin.passkeys.verify.$post({ json: { challengeId, name: value.name.trim(), response } }));
        formApi.reset();
        toast.add({ type: "success", title: m.passkey_added() });
        await queryClient.invalidateQueries({ queryKey: passkeysQuery.queryKey });
      } catch (error) {
        toast.add({ type: "error", title: passkeyErrorMessage(error) });
      }
    },
  });

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void form.handleSubmit();
      }}
    >
      <form.Field name="name">
        {(field) => {
          const invalid = !field.state.meta.isValid;
          return (
            <Field data-invalid={invalid}>
              <FieldLabel htmlFor={field.name} className="sr-only">
                {m.passkey_name()}
              </FieldLabel>
              <div className="flex flex-col gap-2 sm:flex-row">
                <Input
                  id={field.name}
                  className="sm:w-72"
                  placeholder={m.passkey_name()}
                  value={field.state.value}
                  onBlur={field.handleBlur}
                  onChange={(e) => field.handleChange(e.target.value)}
                  aria-invalid={invalid}
                />
                <form.Subscribe selector={(s) => s.isSubmitting}>
                  {(submitting) => (
                    <Button type="submit" variant="outline" disabled={submitting}>
                      {submitting ? <Spinner /> : <PlusIcon />}
                      {m.passkey_add()}
                    </Button>
                  )}
                </form.Subscribe>
              </div>
              {invalid && <FieldError errors={field.state.meta.errors} />}
            </Field>
          );
        }}
      </form.Field>
    </form>
  );
}

// ---------------- 会话 ----------------

type SessionRow = InferResponseType<typeof api.admin.sessions.$get, 200>[number];

function SessionSection() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const { data, isPending } = useQuery(sessionsQuery);

  const revoke = useMutation({
    mutationFn: async (row: SessionRow) => {
      await unwrap(api.admin.sessions[":id"].$delete({ param: { id: row.id } }));
      return row;
    },
    onSuccess: async (row) => {
      if (row.current) {
        queryClient.clear();
        await queryClient.invalidateQueries({ queryKey: authStateQuery.queryKey });
        await navigate({ to: "/admin/login" });
        return;
      }
      toast.add({ type: "success", title: m.session_revoked() });
      await queryClient.invalidateQueries({ queryKey: sessionsQuery.queryKey });
    },
    onError: () => toast.add({ type: "error", title: m.error_generic() }),
  });

  const columns: ColumnDef<SessionRow>[] = [
    {
      id: "device",
      header: m.session_device(),
      cell: ({ row }) => (
        <div className="flex items-center gap-2">
          {describeUserAgent(row.original.userAgent) ?? m.unknown_device()}
          {row.original.current && <Badge variant="secondary">{m.session_current()}</Badge>}
        </div>
      ),
    },
    { accessorKey: "createdAt", header: m.session_created(), cell: ({ row }) => formatDateTime(row.original.createdAt) },
    { accessorKey: "expiresAt", header: m.session_expires(), cell: ({ row }) => formatDateTime(row.original.expiresAt) },
    {
      id: "actions",
      cell: ({ row }) => (
        <div className="flex justify-end">
          <ConfirmAction
            trigger={
              <Button variant="ghost" size="sm">
                {m.revoke()}
              </Button>
            }
            title={m.session_revoke_title()}
            description={
              row.original.current ? m.session_revoke_current_description() : m.session_revoke_description()
            }
            confirmLabel={m.revoke()}
            onConfirm={() => revoke.mutateAsync(row.original)}
          />
        </div>
      ),
    },
  ];

  return (
    <FieldSet className="min-w-0">
      <FieldLegend>{m.settings_sessions()}</FieldLegend>
      {isPending || !data ? <Skeleton className="h-24 w-full" /> : <DataTable columns={columns} data={data} />}
    </FieldSet>
  );
}
